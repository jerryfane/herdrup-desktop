package siteproxy

import (
	"bytes"
	"compress/flate"
	"compress/gzip"
	"compress/zlib"
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"io"
	"net"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"
)

const (
	bootstrapPath            = "/_herdrup_start"
	cookieAPIPath            = "/_herdrup_cookies"
	cookieTokenHeader        = "X-Herdrup-Cookie-Token"
	maxCookieAssignmentBytes = 8 << 10  // 8 KiB max single document.cookie write
	maxProxyRequestBody      = 10 << 20 // 10 MiB (SITE-API.md)
	bodyUnitBytes            = 1 << 20  // Request bodies reserve memory in units of 1 MiB
	maxBodyUnits             = 32       // 32 MiB of request bodies per tab at once; further ones wait
	maxConcurrentConns       = 32       // Max concurrent TCP connections per per-tab loopback listener
	maxWSFrameBytes          = 4 << 20  // 4 MiB (SITE-API.md)
	htmlHeadInspectLimit     = 8 << 10  // Inspect up to 8 KiB prefix for <head>/<!doctype> before streaming
	readHeaderTimeout        = 5 * time.Second
	readBodyTimeout          = 15 * time.Second
	idleTimeout              = 30 * time.Second
	defaultShutdownWait      = 2 * time.Second
	defaultStartLinkTTL      = 30 * time.Second
)

// TabOptions configures one per-tab loopback listener.
type TabOptions struct {
	PaneID string
	SiteID string
	// AppOrigin is the exact origin of the hosting app window (e.g. "mygo://app"
	// or "http://127.0.0.1:5173"). Used for frame-ancestors and helper postMessage.
	AppOrigin string
	// InjectPicker enables the tiny passive helper in HTML responses for
	// Comment Mode, navigation reporting, and per-tab document.cookie access.
	InjectPicker bool
	// OnNavigate, when set, is called when a committing document navigation
	// (including helper-less JSON, plain text, image, 404, 500 responses) is
	// served by this TabProxy. loadID is a monotonically increasing per-tab
	// document load number also embedded in any injected helper script.
	OnNavigate func(tabID, path string, loadID uint64)
}

// TabHandle is the metadata returned to the UI when a local site tab is opened.
type TabHandle struct {
	TabID    string `json:"tabId"`
	PaneID   string `json:"paneId"`
	SiteID   string `json:"siteId"`
	StartURL string `json:"startUrl"`
	Origin   string `json:"origin"`
	Host     string `json:"host"`
	Port     int    `json:"port"`
}

// TabProxy is a per-tab loopback HTTP + WebSocket listener that proxies requests
// to one agent site through herdr's site.* API.
//
// Threat model & boundaries:
//   - Browser isolation: each tab gets its own random loopback port (distinct
//     origin). No browser session cookie is used because WebKit blocks cookies
//     in cross-site iframes. Only the one-time, expiring start address accepts a
//     cross-site frame navigation (Sec-Fetch-Mode: navigate, Sec-Fetch-Dest:
//     iframe|document) and responds with a tiny page that navigates via
//     location.replace() so all subsequent requests are same-origin.
//   - After bootstrap, HTTP requests must carry Sec-Fetch-Site: same-origin
//     (rejecting missing, none, same-site, and cross-site) plus exact Host and
//     non-foreign Origin (Origin: null is accepted only alongside
//     Sec-Fetch-Site: same-origin, as browsers send it on form POSTs under
//     no-referrer). This blocks external web pages, direct address-bar loads,
//     DNS rebinding, and other live-browser tabs on 127.0.0.1:<otherPort>
//     (which browsers label same-site, not same-origin). WebSocket upgrades
//     require exact Origin == this tab's origin (and Sec-Fetch-Site: same-origin
//     when sent by the engine).
//   - Cookie isolation: upstream Set-Cookie headers stay inside this tab's
//     in-memory jar and never reach the browser. Non-HttpOnly cookies are
//     exposed to the page's own document.cookie via a same-origin endpoint
//     protected by Sec-Fetch-Site: same-origin and a per-tab token; HttpOnly
//     cookies are never readable or writable by script.
//   - Local same-user processes: any local process running as the same OS user
//     can connect to 127.0.0.1:<port> and forge Host, Origin, and Sec-Fetch-Site
//     headers (and can already reach local loopback services directly). This
//     listener isolates browser origins, not same-user OS processes.
type TabProxy struct {
	id             string
	paneID         string
	siteID         string
	appOrigin      string
	upstreamOrigin string // "http://localhost:<upstreamPort>"
	host           string // "127.0.0.1:<port>"
	origin         string // "http://<host>"
	port           int
	startMu        sync.Mutex
	startToken     string
	startExpiresAt time.Time
	startUsed      bool
	cookieToken    string
	limits         []SiteHeader
	injectPick     bool
	onNavigate     func(tabID, path string, loadID uint64)
	docLoadSeq     atomic.Uint64
	jar            *tabCookieJar

	backend TabBackend
	ln      net.Listener
	srv     *http.Server

	ctx    context.Context
	cancel context.CancelFunc

	closeOnce sync.Once
	bodies    bodyBudget
	wsMu      sync.Mutex
	wsConns   map[*websocket.Conn]struct{}
}

// bodyBudget bounds the request bodies one tab holds in memory. A body that does not
// fit waits and holds nothing meanwhile, so smaller ones still pass: the server learns
// that a client gave up only once it reads the body, so a waiting request may be dead.
type bodyBudget struct {
	mu    sync.Mutex
	used  int
	freed chan struct{} // closed at the next release; nil while nobody waits
}

// acquire reserves n units, at most maxBodyUnits. It returns false when ctx ends first.
func (b *bodyBudget) acquire(ctx context.Context, n int) bool {
	for {
		b.mu.Lock()
		if b.used+n <= maxBodyUnits {
			b.used += n
			b.mu.Unlock()
			return true
		}
		if b.freed == nil {
			b.freed = make(chan struct{})
		}
		freed := b.freed
		b.mu.Unlock()
		select {
		case <-freed:
		case <-ctx.Done():
			return false
		}
	}
}

func (b *bodyBudget) release(n int) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.used -= n
	if b.freed != nil {
		close(b.freed)
		b.freed = nil
	}
}

// limitListener caps concurrent accepted TCP connections on the loopback listener.
type limitListener struct {
	net.Listener
	sem chan struct{}
}

func newLimitListener(ln net.Listener, max int) net.Listener {
	return &limitListener{Listener: ln, sem: make(chan struct{}, max)}
}

func (l *limitListener) Accept() (net.Conn, error) {
	l.sem <- struct{}{}
	c, err := l.Listener.Accept()
	if err != nil {
		<-l.sem
		return nil, err
	}
	return &limitConn{Conn: c, sem: l.sem}, nil
}

type limitConn struct {
	net.Conn
	sem  chan struct{}
	once sync.Once
}

func (c *limitConn) Close() error {
	err := c.Conn.Close()
	c.once.Do(func() { <-c.sem })
	return err
}

// NewTabProxy starts an ephemeral loopback listener on 127.0.0.1:0 for one tab of an agent's site.
func NewTabProxy(backend Backend, opts TabOptions) (*TabProxy, error) {
	if backend == nil {
		return nil, errors.New("siteproxy: nil backend")
	}
	return newTabProxy(backend, opts, resolveUpstreamOrigin(backend, opts.PaneID, opts.SiteID), "", nil)
}

// newTabProxy: cookieHost is the host of a public website, whose cookies may name a domain.
// limits are headers for every answer of the tab, also the proxy's own.
func newTabProxy(backend TabBackend, opts TabOptions, upstreamOrigin, cookieHost string, limits []SiteHeader) (*TabProxy, error) {
	if strings.TrimSpace(opts.PaneID) == "" || strings.TrimSpace(opts.SiteID) == "" {
		return nil, errors.New("siteproxy: pane_id and site_id are required")
	}
	appOrigin, err := validateAppOrigin(opts.AppOrigin)
	if err != nil {
		return nil, err
	}

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, fmt.Errorf("siteproxy: listen: %w", err)
	}
	port := ln.Addr().(*net.TCPAddr).Port

	tabTok := randomHex(12)
	startTok := randomHex(16)
	cookieTok := randomHex(16)
	host := net.JoinHostPort("127.0.0.1", strconv.Itoa(port))

	ctx, cancel := context.WithCancel(context.Background())
	p := &TabProxy{
		id:             "tab_" + tabTok,
		paneID:         opts.PaneID,
		siteID:         opts.SiteID,
		appOrigin:      appOrigin,
		upstreamOrigin: upstreamOrigin,
		host:           host,
		origin:         "http://" + host,
		port:           port,
		startToken:     startTok,
		startExpiresAt: time.Now().Add(defaultStartLinkTTL),
		cookieToken:    cookieTok,
		injectPick:     opts.InjectPicker,
		onNavigate:     opts.OnNavigate,
		jar:            newTabCookieJar(),
		backend:        backend,
		ln:             ln,
		ctx:            ctx,
		cancel:         cancel,
		wsConns:        make(map[*websocket.Conn]struct{}),
		limits:         limits,
	}

	p.jar.publicHost = cookieHost

	limitedLn := newLimitListener(ln, maxConcurrentConns)
	p.ln = limitedLn
	p.srv = &http.Server{
		Handler:           p,
		ReadHeaderTimeout: readHeaderTimeout,
		IdleTimeout:       idleTimeout,
	}
	go func() {
		_ = p.srv.Serve(limitedLn)
	}()
	return p, nil
}

func resolveUpstreamOrigin(backend Backend, paneID, siteID string) string {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	res, err := backend.ListSites(ctx, paneID)
	if err != nil {
		return ""
	}
	for _, s := range res.Sites {
		if s.ID == siteID {
			if s.HostLabel != "" {
				return "http://" + s.HostLabel
			}
			if s.Port > 0 {
				return fmt.Sprintf("http://localhost:%d", s.Port)
			}
		}
	}
	return ""
}

// Handle returns the public handle for the UI.
func (p *TabProxy) Handle() TabHandle {
	p.startMu.Lock()
	tok := p.startToken
	p.startMu.Unlock()
	return TabHandle{
		TabID:    p.id,
		PaneID:   p.paneID,
		SiteID:   p.siteID,
		StartURL: p.origin + bootstrapPath + "?t=" + tok + "&next=/",
		Origin:   p.origin,
		Host:     p.host,
		Port:     p.port,
	}
}

// RenewStartURL invalidates any previous start token immediately and returns a
// fresh single-use, short-lived start address for nextPath on this same TabProxy.
// Reload, Back, and typed paths use this instead of closing/reopening the tab,
// preserving the per-tab cookie jar, site permission, and owner_port grant.
func (p *TabProxy) RenewStartURL(nextPath string) string {
	clean := sanitizeNextPath(nextPath)
	tok := randomHex(16)
	p.startMu.Lock()
	p.startToken = tok
	p.startExpiresAt = time.Now().Add(defaultStartLinkTTL)
	p.startUsed = false
	p.startMu.Unlock()
	minLoadID := p.docLoadSeq.Load() + 1
	return p.origin + bootstrapPath + "?t=" + tok + "&next=" + url.QueryEscape(clean) + "&gen=" + strconv.FormatUint(minLoadID, 10)
}

// Close shuts down the loopback listener, drops all active HTTP/WS tunnels,
// and notifies herdr via site.close.
func (p *TabProxy) Close() error {
	var firstErr error
	p.closeOnce.Do(func() {
		p.cancel()
		p.wsMu.Lock()
		for c := range p.wsConns {
			_ = c.Close(websocket.StatusGoingAway, "tab closed")
		}
		p.wsConns = make(map[*websocket.Conn]struct{})
		p.wsMu.Unlock()

		shutCtx, shutCancel := context.WithTimeout(context.Background(), defaultShutdownWait)
		defer shutCancel()
		_ = p.srv.Shutdown(shutCtx)
		_ = p.ln.Close()

		closeCtx, closeCancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer closeCancel()
		if _, err := p.backend.CloseSite(closeCtx, p.paneID, p.siteID); err != nil {
			firstErr = err
		}
	})
	return firstErr
}

func (p *TabProxy) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	// Always set frame-ancestors first on every response.
	p.setBaseSecurityHeaders(w)

	// 0. Reject request smuggling / duplicate security headers (ATTACK-ios-code #7).
	if len(r.TransferEncoding) > 0 || len(r.Header.Values("Transfer-Encoding")) > 0 {
		http.Error(w, "transfer-encoding not allowed", http.StatusBadRequest)
		return
	}
	if len(r.Header.Values("Content-Length")) > 1 ||
		len(r.Header.Values("Host")) > 1 ||
		len(r.Header.Values("Origin")) > 1 ||
		len(r.Header.Values("Sec-Fetch-Site")) > 1 ||
		len(r.Header.Values("Sec-Fetch-Mode")) > 1 ||
		len(r.Header.Values("Sec-Fetch-Dest")) > 1 {
		http.Error(w, "duplicate request header", http.StatusBadRequest)
		return
	}

	// 1. Exact Host check (defeats DNS rebinding).
	if !strings.EqualFold(r.Host, p.host) {
		http.Error(w, "forbidden host", http.StatusForbidden)
		return
	}

	// 2. One-time bootstrap start address: the ONLY path accepted as cross-site.
	if r.URL.Path == bootstrapPath {
		p.handleBootstrap(w, r)
		return
	}

	// 3. WebSocket upgrade path: browsers always send Origin (Chromium omits
	// Sec-Fetch-Site on WebSocket upgrades, while WebKit sends same-origin).
	if isWebSocketUpgrade(r) {
		orig := strings.TrimSpace(r.Header.Get("Origin"))
		if orig == "" || strings.EqualFold(orig, "null") || !strings.EqualFold(orig, p.origin) {
			http.Error(w, "forbidden websocket origin", http.StatusForbidden)
			return
		}
		if sfs := strings.TrimSpace(r.Header.Get("Sec-Fetch-Site")); sfs != "" && !strings.EqualFold(sfs, "same-origin") {
			http.Error(w, "forbidden websocket fetch site", http.StatusForbidden)
			return
		}
		p.handleWebSocket(w, r)
		return
	}

	// 4. All non-bootstrap HTTP requests must come from this origin.
	if !p.fromThisOrigin(r) {
		http.Error(w, "forbidden fetch site", http.StatusForbidden)
		return
	}

	// 5. Refuse any foreign Origin header. Accept Origin: null ONLY alongside a real
	// Sec-Fetch-Site: same-origin (verified in step 4 above), which browsers
	// send on same-origin form POSTs when a page sets Referrer-Policy: no-referrer.
	if orig := strings.TrimSpace(r.Header.Get("Origin")); orig != "" {
		if !strings.EqualFold(orig, p.origin) && !strings.EqualFold(orig, "null") {
			http.Error(w, "forbidden origin", http.StatusForbidden)
			return
		}
	}

	// 6. Per-tab same-origin document.cookie endpoint (protected by steps 1, 4, 5
	// plus the per-tab secret token known only to the injected helper).
	if r.URL.Path == cookieAPIPath {
		p.handleCookieAPI(w, r)
		return
	}

	// 7. Standard streaming HTTP proxy path.
	p.handleHTTP(w, r)
}

// fromThisOrigin requires Sec-Fetch-Site: same-origin (never none, same-site or cross-site).
// WebKit sends no Sec-Fetch-* header at all on a synchronous XMLHttpRequest. Only when all of
// them are missing, the headers a page cannot forge decide: Origin is this origin, or it is
// absent (a same-origin GET) and Referer is on this origin. A foreign page always sends its
// own Origin or Referer, or neither, and is refused. A site with Referrer-Policy: no-referrer
// also sends neither; its cookie reads are known by the tab's token, which only a page of this
// origin can read, in a header no foreign page may send.
func (p *TabProxy) fromThisOrigin(r *http.Request) bool {
	if sfs := r.Header.Values("Sec-Fetch-Site"); len(sfs) > 0 {
		return strings.EqualFold(strings.TrimSpace(sfs[0]), "same-origin")
	}
	if len(r.Header.Values("Sec-Fetch-Mode")) > 0 || len(r.Header.Values("Sec-Fetch-Dest")) > 0 {
		return false
	}
	if orig := r.Header.Values("Origin"); len(orig) > 0 {
		return strings.EqualFold(strings.TrimSpace(orig[0]), p.origin)
	}
	if ref := r.Header.Values("Referer"); len(ref) > 0 {
		return len(ref) == 1 && strings.HasPrefix(strings.ToLower(ref[0]), strings.ToLower(p.origin)+"/")
	}
	return r.URL.Path == cookieAPIPath && p.hasCookieToken(r)
}

func (p *TabProxy) hasCookieToken(r *http.Request) bool {
	return subtle.ConstantTimeCompare([]byte(r.Header.Get(cookieTokenHeader)), []byte(p.cookieToken)) == 1
}

func (p *TabProxy) setBaseSecurityHeaders(w http.ResponseWriter) {
	w.Header().Set("Content-Security-Policy", "frame-ancestors "+p.appOrigin)
	for _, h := range p.limits {
		w.Header().Add(h.Name, h.Value)
	}
}

func (p *TabProxy) handleBootstrap(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if orig := strings.TrimSpace(r.Header.Get("Origin")); orig != "" {
		if strings.EqualFold(orig, "null") || (!strings.EqualFold(orig, p.appOrigin) && !strings.EqualFold(orig, p.origin)) {
			http.Error(w, "forbidden origin", http.StatusForbidden)
			return
		}
	}
	sfs := strings.ToLower(strings.TrimSpace(r.Header.Get("Sec-Fetch-Site")))
	mode := strings.ToLower(strings.TrimSpace(r.Header.Get("Sec-Fetch-Mode")))
	dest := strings.ToLower(strings.TrimSpace(r.Header.Get("Sec-Fetch-Dest")))
	if (sfs != "cross-site" && sfs != "same-site" && sfs != "same-origin") ||
		mode != "navigate" ||
		(dest != "iframe" && dest != "document") {
		http.Error(w, "forbidden bootstrap navigation", http.StatusForbidden)
		return
	}

	tok := r.URL.Query().Get("t")
	p.startMu.Lock()
	tokenMatch := subtle.ConstantTimeCompare([]byte(tok), []byte(p.startToken)) == 1
	expired := time.Now().After(p.startExpiresAt)
	alreadyUsed := p.startUsed
	if tokenMatch && !expired && !alreadyUsed {
		p.startUsed = true
	}
	p.startMu.Unlock()

	if !tokenMatch {
		http.Error(w, "invalid start token", http.StatusForbidden)
		return
	}
	if expired {
		http.Error(w, "start link expired", http.StatusForbidden)
		return
	}
	if alreadyUsed {
		http.Error(w, "start link already used", http.StatusForbidden)
		return
	}

	nextPath := sanitizeNextPath(r.URL.Query().Get("next"))
	nextJSON, _ := json.Marshal(nextPath)
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.Header().Set("Content-Security-Policy", "frame-ancestors "+p.appOrigin+"; default-src 'none'; script-src 'unsafe-inline'")
	w.WriteHeader(http.StatusOK)
	_, _ = fmt.Fprintf(w, "<!doctype html><meta charset=\"utf-8\"><script>location.replace(%s);</script>", string(nextJSON))
}

func (p *TabProxy) handleCookieAPI(w http.ResponseWriter, r *http.Request) {
	if !p.hasCookieToken(r) {
		http.Error(w, "forbidden cookie access", http.StatusForbidden)
		return
	}
	reqPath := sanitizeNextPath(r.URL.Query().Get("path"))
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")

	switch r.Method {
	case http.MethodGet:
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, p.jar.jsCookieHeader(reqPath, time.Now()))
	case http.MethodPost:
		orig := strings.TrimSpace(r.Header.Get("Origin"))
		if orig == "" || !strings.EqualFold(orig, p.origin) {
			http.Error(w, "forbidden origin", http.StatusForbidden)
			return
		}
		raw, err := io.ReadAll(io.LimitReader(r.Body, maxCookieAssignmentBytes+1))
		if err != nil {
			http.Error(w, "failed reading cookie", http.StatusBadRequest)
			return
		}
		if len(raw) > maxCookieAssignmentBytes {
			http.Error(w, "cookie too large", http.StatusRequestEntityTooLarge)
			return
		}
		p.jar.setFromJS(reqPath, string(raw), time.Now())
		w.WriteHeader(http.StatusNoContent)
	default:
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
	}
}

func (p *TabProxy) handleHTTP(w http.ResponseWriter, r *http.Request) {
	reqCtx, cancel := context.WithCancel(p.ctx)
	defer cancel()
	go func() {
		select {
		case <-r.Context().Done():
			cancel()
		case <-reqCtx.Done():
		}
	}()

	dest := requestDest(r)
	isDocLoad := isDocumentDest(dest)
	isDownload := r.URL.Query().Get("_herdrup_download") == "1"
	reqPath := r.URL.RequestURI()
	if isDownload {
		u := *r.URL
		q := u.Query()
		q.Del("_herdrup_download")
		u.RawQuery = q.Encode()
		reqPath = u.RequestURI()
	}
	// reportDoc tells the host about a page that replaces the document, also one
	// that this proxy writes itself, and returns its load number.
	reportDoc := func() uint64 {
		if !isDocLoad || isDownload || r.Method == http.MethodHead {
			return 0
		}
		w.Header().Set("Cache-Control", "no-store")
		id := p.docLoadSeq.Add(1)
		if p.onNavigate != nil {
			p.onNavigate(p.id, reqPath, id)
		}
		return id
	}
	headers := forwardRequestHeaders(r.Header, p.origin, p.upstreamOrigin, r.Method, isDocLoad)
	if jarCookies := p.jar.cookieHeader(r.URL.Path, time.Now()); jarCookies != "" {
		headers = append(headers, SiteHeader{Name: "cookie", Value: jarCookies})
	}
	var bodyB64 *string
	bodyUnits := 0

	if r.ContentLength != 0 && r.Method != http.MethodGet && r.Method != http.MethodHead {
		if r.ContentLength > maxProxyRequestBody {
			reportDoc()
			http.Error(w, "request body too large", http.StatusRequestEntityTooLarge)
			return
		}
		bodyUnits = int((r.ContentLength + bodyUnitBytes - 1) / bodyUnitBytes)
		if !p.bodies.acquire(reqCtx, bodyUnits) {
			http.Error(w, "request canceled", http.StatusServiceUnavailable)
			return
		}
		rc := http.NewResponseController(w)
		_ = rc.SetReadDeadline(time.Now().Add(readBodyTimeout))
		limited := io.LimitReader(r.Body, maxProxyRequestBody+1)
		rawBody, err := io.ReadAll(limited)
		_ = rc.SetReadDeadline(time.Time{})
		if err != nil {
			p.bodies.release(bodyUnits)
			if reqCtx.Err() == nil {
				reportDoc()
			}
			http.Error(w, "failed reading request body", http.StatusRequestTimeout)
			return
		}
		if len(rawBody) > maxProxyRequestBody {
			p.bodies.release(bodyUnits)
			reportDoc()
			http.Error(w, "request body too large", http.StatusRequestEntityTooLarge)
			return
		}
		if len(rawBody) > 0 {
			enc := base64.StdEncoding.EncodeToString(rawBody)
			bodyB64 = &enc
		}
	}

	stream, err := p.backend.HTTPStream(reqCtx, HTTPStreamParams{
		PaneID:     p.paneID,
		SiteID:     p.siteID,
		Method:     r.Method,
		Path:       reqPath,
		Headers:    headers,
		BodyBase64: bodyB64,
		Download:   isDownload,
		Dest:       dest,
	})
	// The site has the body once it answers: a long answer must not hold up other uploads.
	p.bodies.release(bodyUnits)
	if err != nil {
		// A canceled request is a load the browser gave up: the old page stays.
		if reqCtx.Err() == nil {
			reportDoc()
		}
		writeBackendError(w, err)
		return
	}
	defer stream.Close()

	opened := stream.Opened()
	// Never follow or proxy external redirects.
	if opened.ExternalRedirect != nil && *opened.ExternalRedirect != "" {
		reportDoc()
		p.writeExternalRedirectNotice(w, *opened.ExternalRedirect)
		return
	}

	contentType := ""
	contentEncoding := ""
	contentDisposition := ""
	csps := slices.Clone(w.Header().Values("Content-Security-Policy")) // the tab's own come first
	var setCookies []string
	for _, h := range opened.Headers {
		// Validate RFC 7230 token header name and value BEFORE strip-list check (ATTACK-ios-code #3).
		if !validHeaderName(h.Name) || !validHeaderValue(h.Value) {
			continue
		}
		lower := strings.ToLower(h.Name)
		switch lower {
		case "connection", "keep-alive", "transfer-encoding", "upgrade", "proxy-connection",
			"x-frame-options", "content-length":
			continue
		case "set-cookie":
			setCookies = append(setCookies, h.Value)
			continue
		case "content-security-policy":
			csps = append(csps, h.Value)
			continue
		case "content-type":
			contentType = h.Value
		case "content-encoding":
			contentEncoding = h.Value
		case "content-disposition":
			contentDisposition = h.Value
		}
		w.Header().Add(h.Name, h.Value)
	}
	p.jar.storeFromHeaders(r.URL.Path, setCookies, time.Now())

	// Default to same-origin Referrer-Policy when neither the tab nor upstream sets one:
	// keeps referrers off external origins without triggering Origin: null on form POSTs.
	if w.Header().Get("Referrer-Policy") == "" {
		w.Header().Set("Referrer-Policy", "same-origin")
	}

	status := opened.Status
	if status <= 0 {
		status = http.StatusOK
	}

	// Report committing document navigations (including helper-less JSON, plain
	// text, image, 404, 500 pages) so the host's history stays accurate without
	// relying on the helper script. Skip actual redirects, not displayed 3xx pages.
	isCommittingDoc := !isAttachmentDisposition(contentDisposition) && isCommittingDocStatus(status, w.Header())
	enc := strings.ToLower(strings.TrimSpace(contentEncoding))
	canDecodeEnc := enc == "" || enc == "identity" || enc == "gzip" || enc == "deflate"
	canInject := p.injectPick &&
		isDocLoad &&
		!isDownload &&
		r.Method != http.MethodHead &&
		canDecodeEnc &&
		isHTMLContentType(contentType) &&
		isCommittingDoc

	var loadID uint64
	if isCommittingDoc {
		loadID = reportDoc()
	}

	// Every document response (with or without helper, including redirects, JSON,
	// text, and images) must not be cached or stored in bfcache so each load
	// reaches the proxy and is recorded. Subresources keep their cache headers.
	if isDocLoad && !isDownload {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Del("ETag")
		w.Header().Del("Last-Modified")
	}

	scriptNonce := ""
	if canInject {
		scriptNonce = randomHex(16)
	}

	w.Header().Del("Content-Security-Policy")
	w.Header().Add("Content-Security-Policy", "frame-ancestors "+p.appOrigin)
	for _, csp := range csps {
		cleaned := stripFrameAncestors(csp)
		if cleaned == "" {
			continue
		}
		if canInject {
			cleaned = allowHelperInCSP(cleaned, scriptNonce, p.origin)
		}
		w.Header().Add("Content-Security-Policy", cleaned)
	}

	if canInject {
		if enc == "gzip" || enc == "deflate" {
			w.Header().Del("Content-Encoding")
		}
		p.streamHTMLWithHelper(reqCtx, w, stream, status, enc, scriptNonce, loadID)
		return
	}

	// Pure streaming path: raw bytes untouched (no decompression), flushes for SSE.
	flusher, canFlush := w.(http.Flusher)
	isSSE := strings.Contains(strings.ToLower(contentType), "text/event-stream")
	w.WriteHeader(status)
	if isSSE && canFlush {
		flusher.Flush()
	}

	for {
		frame, err := stream.NextFrame(reqCtx)
		if err != nil {
			return
		}
		switch frame.Type {
		case "chunk":
			chunk, err := base64.StdEncoding.DecodeString(frame.DataBase64)
			if err != nil {
				continue
			}
			if _, err := w.Write(chunk); err != nil {
				return
			}
			if canFlush {
				flusher.Flush()
			}
		case "end", "error":
			return
		}
	}
}

// streamHTMLWithHelper streams an HTML response (uncompressed, gzip, or deflate),
// injects the helper script right after <head> (or <!doctype ...> / byte 0) as
// soon as the initial prefix arrives, and streams all subsequent chunks live
// without buffering the full document.
func (p *TabProxy) streamHTMLWithHelper(
	ctx context.Context,
	w http.ResponseWriter,
	stream HTTPStream,
	status int,
	enc string,
	scriptNonce string,
	loadID uint64,
) {
	pr, pw := io.Pipe()
	go func() {
		defer pw.Close()
		for {
			frame, err := stream.NextFrame(ctx)
			if err != nil {
				if !errors.Is(err, io.EOF) {
					_ = pw.CloseWithError(err)
				}
				return
			}
			switch frame.Type {
			case "chunk":
				chunk, err := base64.StdEncoding.DecodeString(frame.DataBase64)
				if err != nil {
					continue
				}
				if _, err := pw.Write(chunk); err != nil {
					return
				}
			case "end":
				return
			case "error":
				if frame.Error != nil {
					_ = pw.CloseWithError(frame.Error)
				}
				return
			}
		}
	}()
	defer pr.Close()

	var reader io.Reader = pr
	var closeDec func()
	switch enc {
	case "gzip":
		gz, err := gzip.NewReader(pr)
		if err != nil {
			// Empty or malformed gzip body: finish cleanly.
			w.WriteHeader(status)
			return
		}
		reader = gz
		closeDec = func() { _ = gz.Close() }
	case "deflate":
		// RFC 7230 deflate is zlib-wrapped, though some servers send raw deflate.
		// Peek the first 2 bytes to choose zlib vs raw flate.
		var head [2]byte
		n, err := io.ReadFull(pr, head[:])
		if n == 0 && err != nil {
			w.WriteHeader(status)
			return
		}
		combined := io.MultiReader(bytes.NewReader(head[:n]), pr)
		if zr, zerr := zlib.NewReader(combined); zerr == nil {
			reader = zr
			closeDec = func() { _ = zr.Close() }
		} else {
			fr := flate.NewReader(io.MultiReader(bytes.NewReader(head[:n]), pr))
			reader = fr
			closeDec = func() { _ = fr.Close() }
		}
	}
	if closeDec != nil {
		defer closeDec()
	}

	helper := buildHelperScript(p.appOrigin, p.cookieToken, scriptNonce, loadID)
	flusher, canFlush := w.(http.Flusher)

	// Buffer only until we see <head...>, <html>, htmlHeadInspectLimit, or EOF,
	// so streaming SSR pages flush immediately after the head chunk.
	var prefix bytes.Buffer
	buf := make([]byte, 4096)
	wroteHeader := false

	flushPrefix := func() {
		if wroteHeader {
			return
		}
		wroteHeader = true
		out := injectHelperIntoPrefix(prefix.Bytes(), helper)
		w.WriteHeader(status)
		if len(out) > 0 {
			_, _ = w.Write(out)
		}
		if canFlush {
			flusher.Flush()
		}
	}

	for {
		n, err := reader.Read(buf)
		if n > 0 {
			if !wroteHeader {
				prefix.Write(buf[:n])
				if hasInjectionPoint(prefix.Bytes()) || prefix.Len() >= htmlHeadInspectLimit {
					flushPrefix()
				}
			} else {
				if _, werr := w.Write(buf[:n]); werr != nil {
					return
				}
				if canFlush {
					flusher.Flush()
				}
			}
		}
		if err != nil {
			if !wroteHeader {
				flushPrefix()
			}
			return
		}
	}
}

// requestDest returns the request's Sec-Fetch-Dest. When that is absent (some
// WebKit requests), a request whose Accept names text/html counts as a document,
// unless X-Requested-With or HX-Request says that a script made it.
func requestDest(r *http.Request) string {
	if dest := strings.ToLower(strings.TrimSpace(r.Header.Get("Sec-Fetch-Dest"))); dest != "" {
		return dest
	}
	if strings.TrimSpace(r.Header.Get("X-Requested-With")) == "" &&
		strings.TrimSpace(r.Header.Get("HX-Request")) == "" &&
		strings.Contains(strings.ToLower(r.Header.Get("Accept")), "text/html") {
		return "document"
	}
	return ""
}

// isDocumentDest reports whether a response for dest is a real frame/document load rather
// than a subresource or script-driven fetch (fetch, XMLHttpRequest, htmx, Turbo).
func isDocumentDest(dest string) bool {
	return dest == "iframe" || dest == "frame" || dest == "document"
}

func isAttachmentDisposition(cd string) bool {
	lower := strings.ToLower(strings.TrimSpace(cd))
	return lower == "attachment" || strings.HasPrefix(lower, "attachment;")
}

func isHTMLContentType(ct string) bool {
	lower := strings.ToLower(ct)
	return strings.Contains(lower, "text/html") || strings.Contains(lower, "application/xhtml+xml")
}

// hasInjectionPoint reports whether prefix already contains an opening <head...>
// tag where the helper script should be inserted immediately.
func hasInjectionPoint(prefix []byte) bool {
	return findHeadEndIndex(prefix) >= 0
}

// findHeadEndIndex finds the byte offset immediately after the first opening
// <head> or <head ...> tag, or -1 if not found.
func findHeadEndIndex(b []byte) int {
	lower := bytes.ToLower(b)
	idx := 0
	for {
		pos := bytes.Index(lower[idx:], []byte("<head"))
		if pos < 0 {
			return -1
		}
		pos += idx
		after := pos + len("<head")
		if after >= len(lower) {
			return -1
		}
		c := lower[after]
		if c == '>' {
			return after + 1
		}
		if c == ' ' || c == '\t' || c == '\r' || c == '\n' || c == '/' {
			end := bytes.IndexByte(lower[after:], '>')
			if end < 0 {
				return -1
			}
			return after + end + 1
		}
		idx = after
	}
}

// InsertAfterDoctype inserts snippet right after a leading <!doctype ...>
// (after optional UTF-8 BOM and ASCII whitespace), or right after the BOM at
// byte 0 when no doctype is present. Shared by siteproxy and app/desk_page_server.go.
func InsertAfterDoctype(raw, snippet []byte) []byte {
	start := 0
	if bytes.HasPrefix(raw, []byte{0xef, 0xbb, 0xbf}) {
		start = 3
	}
	pos := start
	for pos < len(raw) && (raw[pos] == ' ' || raw[pos] == '\t' || raw[pos] == '\r' || raw[pos] == '\n' || raw[pos] == '\f') {
		pos++
	}
	rest := raw[pos:]
	if len(rest) >= len("<!doctype") && bytes.EqualFold(rest[:len("<!doctype")], []byte("<!doctype")) {
		if end := bytes.IndexByte(rest, '>'); end >= 0 {
			ins := pos + end + 1
			out := make([]byte, 0, len(raw)+len(snippet))
			out = append(out, raw[:ins]...)
			out = append(out, snippet...)
			out = append(out, raw[ins:]...)
			return out
		}
	}
	out := make([]byte, 0, len(raw)+len(snippet))
	out = append(out, raw[:start]...)
	out = append(out, snippet...)
	out = append(out, raw[start:]...)
	return out
}

func injectHelperIntoPrefix(prefix []byte, helper []byte) []byte {
	if ins := findHeadEndIndex(prefix); ins >= 0 {
		out := make([]byte, 0, len(prefix)+len(helper))
		out = append(out, prefix[:ins]...)
		out = append(out, helper...)
		out = append(out, prefix[ins:]...)
		return out
	}
	return InsertAfterDoctype(prefix, helper)
}

// allowHelperInCSP adjusts an upstream Content-Security-Policy so that ONLY
// our per-response nonced helper script can run and call our same-origin cookie
// endpoint, without adding 'unsafe-inline' or weakening the site's policy.
func allowHelperInCSP(csp, nonce, tabOrigin string) string {
	if strings.TrimSpace(csp) == "" || nonce == "" {
		return csp
	}
	nonceToken := "'nonce-" + nonce + "'"
	policies := strings.Split(csp, ",")
	for i, pol := range policies {
		rawDirs := strings.Split(pol, ";")
		type dirEntry struct {
			name   string
			values []string
		}
		var dirs []dirEntry
		scriptIdx := -1
		scriptElemIdx := -1
		defaultIdx := -1
		connectIdx := -1
		for _, rd := range rawDirs {
			fields := strings.Fields(strings.TrimSpace(rd))
			if len(fields) == 0 {
				continue
			}
			name := strings.ToLower(fields[0])
			idx := len(dirs)
			dirs = append(dirs, dirEntry{name: name, values: fields[1:]})
			switch name {
			case "script-src":
				scriptIdx = idx
			case "script-src-elem":
				scriptElemIdx = idx
			case "default-src":
				defaultIdx = idx
			case "connect-src":
				connectIdx = idx
			}
		}

		// Determine effective script directive controlling inline <script>.
		effIdx := -1
		if scriptElemIdx >= 0 {
			effIdx = scriptElemIdx
		} else if scriptIdx >= 0 {
			effIdx = scriptIdx
		} else if defaultIdx >= 0 {
			effIdx = defaultIdx
		}
		if effIdx >= 0 && cspDirectiveBlocksInlineScript(dirs[effIdx].values) {
			if effIdx == defaultIdx {
				// Copy default-src into a new script-src with our nonce so we
				// don't widen other directives governed by default-src.
				vals := filterOutNone(dirs[defaultIdx].values)
				vals = append(vals, nonceToken)
				dirs = append(dirs, dirEntry{name: "script-src", values: vals})
			} else {
				vals := filterOutNone(dirs[effIdx].values)
				vals = append(vals, nonceToken)
				dirs[effIdx].values = vals
			}
		}

		// Ensure same-origin XHR to /_herdrup_cookies is permitted if connect-src
		// or default-src restricts connections without 'self'.
		effConn := connectIdx
		if effConn < 0 {
			effConn = defaultIdx
		}
		if effConn >= 0 && !cspAllowsSelf(dirs[effConn].values, tabOrigin) {
			if effConn == defaultIdx {
				vals := filterOutNone(dirs[defaultIdx].values)
				vals = append(vals, "'self'")
				dirs = append(dirs, dirEntry{name: "connect-src", values: vals})
			} else {
				vals := filterOutNone(dirs[effConn].values)
				vals = append(vals, "'self'")
				dirs[effConn].values = vals
			}
		}

		rebuilt := make([]string, 0, len(dirs))
		for _, d := range dirs {
			if len(d.values) == 0 {
				rebuilt = append(rebuilt, d.name)
			} else {
				rebuilt = append(rebuilt, d.name+" "+strings.Join(d.values, " "))
			}
		}
		policies[i] = strings.Join(rebuilt, "; ")
	}
	return strings.Join(policies, ", ")
}

func cspDirectiveBlocksInlineScript(vals []string) bool {
	hasUnsafeInline := false
	hasNonceOrHash := false
	for _, v := range vals {
		lv := strings.ToLower(v)
		if lv == "'unsafe-inline'" {
			hasUnsafeInline = true
		}
		if strings.HasPrefix(lv, "'nonce-") ||
			strings.HasPrefix(lv, "'sha256-") ||
			strings.HasPrefix(lv, "'sha384-") ||
			strings.HasPrefix(lv, "'sha512-") ||
			lv == "'strict-dynamic'" {
			hasNonceOrHash = true
		}
	}
	// If 'unsafe-inline' is present WITHOUT a nonce/hash/strict-dynamic,
	// inline scripts are already allowed and adding a nonce would disable
	// the site's own 'unsafe-inline' scripts.
	if hasUnsafeInline && !hasNonceOrHash {
		return false
	}
	return true
}

func cspAllowsSelf(vals []string, tabOrigin string) bool {
	for _, v := range vals {
		lv := strings.ToLower(v)
		if lv == "'self'" || lv == "*" || lv == "http:" || strings.EqualFold(v, tabOrigin) {
			return true
		}
	}
	return false
}

func filterOutNone(vals []string) []string {
	out := make([]string, 0, len(vals))
	for _, v := range vals {
		if strings.EqualFold(v, "'none'") {
			continue
		}
		out = append(out, v)
	}
	return out
}

func (p *TabProxy) writeExternalRedirectNotice(w http.ResponseWriter, targetURL string) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	safeURL, ok := sanitizeExternalRedirectURL(targetURL)
	if ok {
		w.Header().Set("X-Herdrup-External-Redirect", safeURL)
	}
	w.WriteHeader(http.StatusConflict)
	if !ok {
		_, _ = fmt.Fprint(w,
			"<!doctype html><meta charset=utf-8><title>External redirect blocked</title>"+
				"<body style=\"font-family:system-ui,sans-serif;background:#13162a;color:#eef0f7;padding:24px\">"+
				"<p>This site attempted to redirect to an unsupported address scheme.</p>"+
				"<p>External redirects are not proxied.</p></body>",
		)
		return
	}
	escaped := html.EscapeString(safeURL)
	_, _ = fmt.Fprintf(w,
		"<!doctype html><meta charset=utf-8><title>External redirect</title>"+
			"<body style=\"font-family:system-ui,sans-serif;background:#13162a;color:#eef0f7;padding:24px\">"+
			"<p>This site redirected outside the agent's server to <code>%s</code>.</p>"+
			"<p>External redirects are not proxied.</p></body>",
		escaped,
	)
}

func sanitizeExternalRedirectURL(raw string) (string, bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || strings.ContainsAny(trimmed, "\r\n\x00") {
		return "", false
	}
	u, err := url.Parse(trimmed)
	if err != nil || u.Host == "" {
		return "", false
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return "", false
	}
	return u.String(), true
}

func validHeaderName(name string) bool {
	if name == "" {
		return false
	}
	for i := 0; i < len(name); i++ {
		c := name[i]
		isAlpha := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')
		isDigit := c >= '0' && c <= '9'
		isTokenPunct := strings.IndexByte("!#$%&'*+-.^_`|~", c) >= 0
		if !isAlpha && !isDigit && !isTokenPunct {
			return false
		}
	}
	return true
}

func validHeaderValue(val string) bool {
	for i := 0; i < len(val); i++ {
		c := val[i]
		if c == '\r' || c == '\n' || c == 0 || (c < 0x20 && c != '\t') || c == 0x7f {
			return false
		}
	}
	return true
}

func (p *TabProxy) handleWebSocket(w http.ResponseWriter, r *http.Request) {
	subprotocols := parseSubprotocols(r.Header.Get("Sec-WebSocket-Protocol"))
	// site.ws.open already sets Host and Origin on the upstream upgrade (SITE-API.md),
	// so do not duplicate Origin in forwarded WS headers.
	wsHeaders := forwardRequestHeaders(r.Header, p.origin, "", r.Method, false)
	if jarCookies := p.jar.cookieHeader(r.URL.Path, time.Now()); jarCookies != "" {
		wsHeaders = append(wsHeaders, SiteHeader{Name: "cookie", Value: jarCookies})
	}

	tunnel, err := p.backend.OpenWS(p.ctx, WSOpenParams{
		PaneID:       p.paneID,
		SiteID:       p.siteID,
		Path:         r.URL.RequestURI(),
		Headers:      wsHeaders,
		Subprotocols: subprotocols,
	})
	if err != nil {
		writeBackendError(w, err)
		return
	}

	var acceptProtocols []string
	if proto := strings.TrimSpace(tunnel.Opened().Protocol); proto != "" {
		acceptProtocols = []string{proto}
	}

	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{
		Subprotocols:       acceptProtocols,
		InsecureSkipVerify: true, // Origin already strictly checked above!
	})
	if err != nil {
		_ = tunnel.Close()
		return
	}
	conn.SetReadLimit(maxWSFrameBytes)

	p.wsMu.Lock()
	p.wsConns[conn] = struct{}{}
	p.wsMu.Unlock()
	defer func() {
		p.wsMu.Lock()
		delete(p.wsConns, conn)
		p.wsMu.Unlock()
		_ = tunnel.Close()
		_ = conn.Close(websocket.StatusNormalClosure, "")
	}()

	wsCtx, wsCancel := context.WithCancel(p.ctx)
	defer wsCancel()

	// Pump upstream herdr -> browser WS.
	errCh := make(chan error, 2)
	go func() {
		for {
			frame, err := tunnel.ReadFrame(wsCtx)
			if err != nil {
				errCh <- err
				return
			}
			switch frame.Op {
			case "text":
				if err := conn.Write(wsCtx, websocket.MessageText, []byte(frame.Data)); err != nil {
					errCh <- err
					return
				}
			case "binary":
				var data []byte
				if frame.DataBase64 != nil {
					data, _ = base64.StdEncoding.DecodeString(*frame.DataBase64)
				}
				if err := conn.Write(wsCtx, websocket.MessageBinary, data); err != nil {
					errCh <- err
					return
				}
			case "ping":
				_ = conn.Ping(wsCtx)
			case "close":
				code := websocket.StatusNormalClosure
				if frame.Code >= 1000 && frame.Code <= 4999 {
					code = websocket.StatusCode(frame.Code)
				}
				_ = conn.Close(code, frame.Reason)
				errCh <- io.EOF
				return
			case "error":
				msg := "site closed"
				if frame.Error != nil && frame.Error.Message != "" {
					msg = frame.Error.Message
				}
				_ = conn.Close(websocket.StatusGoingAway, msg)
				errCh <- io.EOF
				return
			}
		}
	}()

	// Pump browser WS -> upstream herdr.
	go func() {
		for {
			typ, data, err := conn.Read(wsCtx)
			if err != nil {
				errCh <- err
				return
			}
			var frame WSFrame
			if typ == websocket.MessageText {
				frame = WSFrame{Op: "text", Data: string(data)}
			} else {
				enc := base64.StdEncoding.EncodeToString(data)
				frame = WSFrame{Op: "binary", DataBase64: &enc}
			}
			if err := tunnel.WriteFrame(wsCtx, frame); err != nil {
				errCh <- err
				return
			}
		}
	}()

	<-errCh
}

// Manager tracks open per-tab loopback proxies.
type Manager struct {
	mu   sync.Mutex
	tabs map[string]*TabProxy
}

func NewManager() *Manager {
	return &Manager{tabs: make(map[string]*TabProxy)}
}

func (m *Manager) OpenTab(backend Backend, opts TabOptions) (TabHandle, error) {
	proxy, err := NewTabProxy(backend, opts)
	if err != nil {
		return TabHandle{}, err
	}
	return m.register(proxy), nil
}

func (m *Manager) register(proxy *TabProxy) TabHandle {
	h := proxy.Handle()
	m.mu.Lock()
	m.tabs[h.TabID] = proxy
	m.mu.Unlock()
	return h
}

// RenewStartURL issues a fresh single-use, short-lived start address for
// nextPath on an existing open tab without closing it or dropping its cookies.
func (m *Manager) RenewStartURL(tabID, nextPath string) (string, error) {
	m.mu.Lock()
	proxy := m.tabs[tabID]
	m.mu.Unlock()
	if proxy == nil {
		return "", errors.New("siteproxy: tab not found")
	}
	return proxy.RenewStartURL(nextPath), nil
}

func (m *Manager) CloseTab(tabID string) error {
	m.mu.Lock()
	proxy := m.tabs[tabID]
	delete(m.tabs, tabID)
	m.mu.Unlock()
	if proxy == nil {
		return nil
	}
	return proxy.Close()
}

func (m *Manager) CloseAll() {
	m.mu.Lock()
	all := make([]*TabProxy, 0, len(m.tabs))
	for id, p := range m.tabs {
		all = append(all, p)
		delete(m.tabs, id)
	}
	m.mu.Unlock()
	for _, p := range all {
		_ = p.Close()
	}
}

func (m *Manager) ClosePane(paneID string) {
	paneID = strings.TrimSpace(paneID)
	if paneID == "" {
		return
	}
	m.mu.Lock()
	var matched []*TabProxy
	for id, p := range m.tabs {
		if p.paneID == paneID {
			matched = append(matched, p)
			delete(m.tabs, id)
		}
	}
	m.mu.Unlock()
	for _, p := range matched {
		_ = p.Close()
	}
}

func (m *Manager) IsAllowedURL(rawURL string) bool {
	u, err := url.Parse(rawURL)
	if err != nil || u.Scheme != "http" {
		return false
	}
	orig := "http://" + u.Host
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, p := range m.tabs {
		if strings.EqualFold(p.origin, orig) {
			return true
		}
	}
	return false
}

// --- Helpers ---

func randomHex(nBytes int) string {
	b := make([]byte, nBytes)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

func sanitizeNextPath(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" || !strings.HasPrefix(s, "/") || strings.HasPrefix(s, "//") {
		return "/"
	}
	if strings.ContainsRune(s, '\\') {
		return "/"
	}
	for i := 0; i < len(s); i++ {
		if s[i] < 0x20 || s[i] == 0x7f {
			return "/"
		}
	}
	return s
}

func validateAppOrigin(raw string) (string, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return "mygo://app", nil
	}
	if strings.ContainsAny(s, " \t\r\n;,*\x00") {
		return "", errors.New("siteproxy: invalid app_origin")
	}
	for i := 0; i < len(s); i++ {
		if s[i] < 0x20 || s[i] == 0x7f {
			return "", errors.New("siteproxy: invalid app_origin")
		}
	}
	u, err := url.Parse(s)
	if err != nil {
		return "", errors.New("siteproxy: invalid app_origin")
	}
	scheme := strings.ToLower(u.Scheme)
	switch scheme {
	case "http", "https", "mygo", "herdrup":
	default:
		return "", errors.New("siteproxy: unsupported app_origin scheme")
	}
	if u.Host == "" || u.User != nil || u.Path != "" || u.RawQuery != "" || u.Fragment != "" {
		return "", errors.New("siteproxy: app_origin must be scheme://host[:port]")
	}
	return scheme + "://" + u.Host, nil
}

func isCommittingDocStatus(status int, headers http.Header) bool {
	switch status {
	case http.StatusNoContent, http.StatusResetContent, http.StatusNotModified:
		return false
	case http.StatusMovedPermanently, http.StatusFound, http.StatusSeeOther,
		http.StatusTemporaryRedirect, http.StatusPermanentRedirect:
		return headers.Get("Location") == ""
	default:
		return status >= 200
	}
}

func isWebSocketUpgrade(r *http.Request) bool {
	return strings.EqualFold(strings.TrimSpace(r.Header.Get("Upgrade")), "websocket") &&
		strings.Contains(strings.ToLower(r.Header.Get("Connection")), "upgrade")
}

func parseSubprotocols(hdr string) []string {
	if strings.TrimSpace(hdr) == "" {
		return nil
	}
	parts := strings.Split(hdr, ",")
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		if s := strings.TrimSpace(p); s != "" {
			out = append(out, s)
		}
	}
	return out
}

func forwardRequestHeaders(hdr http.Header, tabOrigin, upstreamOrigin, method string, isDocLoad bool) []SiteHeader {
	var out []SiteHeader
	hasAcceptEncoding := false
	for k, vals := range hdr {
		lower := strings.ToLower(k)
		switch lower {
		case "host", "connection", "keep-alive", "transfer-encoding", "upgrade",
			"content-length", "sec-websocket-key", "sec-websocket-version", "sec-websocket-extensions",
			"sec-websocket-protocol", "sec-fetch-site", "sec-fetch-mode", "sec-fetch-dest", "sec-fetch-user",
			"origin", "referer", "cookie":
			continue
		case "accept-encoding":
			if isDocLoad {
				hasAcceptEncoding = true
				continue
			}
		case "if-none-match", "if-modified-since":
			if isDocLoad {
				continue
			}
		}
		for _, v := range vals {
			out = append(out, SiteHeader{Name: lower, Value: v})
		}
	}
	// Ask the upstream for identity or gzip only on document loads so HTML can be
	// decoded for helper injection instead of arriving as br/zstd. Non-document
	// fetches keep their original Accept-Encoding and stream byte-for-byte.
	if hasAcceptEncoding {
		out = append(out, SiteHeader{Name: "accept-encoding", Value: "gzip, identity"})
	}
	if upstreamOrigin != "" {
		orig := strings.TrimSpace(hdr.Get("Origin"))
		isMutating := method != http.MethodGet && method != http.MethodHead && method != http.MethodOptions
		if orig != "" || isMutating {
			out = append(out, SiteHeader{Name: "origin", Value: upstreamOrigin})
		}
		if ref := strings.TrimSpace(hdr.Get("Referer")); ref != "" {
			if rewritten, ok := rewriteRefererToUpstream(ref, tabOrigin, upstreamOrigin); ok {
				out = append(out, SiteHeader{Name: "referer", Value: rewritten})
			}
		}
	}
	return out
}

func rewriteRefererToUpstream(referer, tabOrigin, upstreamOrigin string) (string, bool) {
	u, err := url.Parse(referer)
	if err != nil || u.Scheme == "" || u.Host == "" {
		return "", false
	}
	refOrigin := strings.ToLower(u.Scheme) + "://" + strings.ToLower(u.Host)
	if !strings.EqualFold(refOrigin, tabOrigin) {
		return "", false
	}
	rest := u.RequestURI()
	if !strings.HasPrefix(rest, "/") {
		rest = "/" + rest
	}
	return upstreamOrigin + rest, true
}

// stripFrameAncestors removes every frame-ancestors directive from every
// comma-separated policy segment in an upstream Content-Security-Policy value.
func stripFrameAncestors(upstreamCSP string) string {
	trimmed := strings.TrimSpace(upstreamCSP)
	if trimmed == "" {
		return ""
	}
	policies := strings.Split(trimmed, ",")
	var keptPolicies []string
	for _, pol := range policies {
		directives := strings.Split(pol, ";")
		var keptDirectives []string
		for _, d := range directives {
			p := strings.TrimSpace(d)
			if p == "" {
				continue
			}
			fields := strings.Fields(p)
			if len(fields) > 0 && strings.EqualFold(fields[0], "frame-ancestors") {
				continue
			}
			keptDirectives = append(keptDirectives, p)
		}
		if len(keptDirectives) > 0 {
			keptPolicies = append(keptPolicies, strings.Join(keptDirectives, "; "))
		}
	}
	return strings.Join(keptPolicies, ", ")
}

func writeBackendError(w http.ResponseWriter, err error) {
	var wireErr *WireError
	if errors.As(err, &wireErr) {
		switch wireErr.Code {
		case "site_not_found", "site_closed":
			http.Error(w, wireErr.Message, http.StatusGone)
			return
		case "guest_forbidden", "guest_revoked", "owner_forbidden", "fence_denied", "federation_forbidden", "site_port_forbidden", "site_ws_unsupported":
			http.Error(w, wireErr.Message, http.StatusForbidden)
			return
		case "site_body_too_large":
			http.Error(w, wireErr.Message, http.StatusRequestEntityTooLarge)
			return
		case "site_limit_exceeded":
			http.Error(w, wireErr.Message, http.StatusTooManyRequests)
			return
		case "site_upstream_timeout":
			http.Error(w, wireErr.Message, http.StatusGatewayTimeout)
			return
		}
	}
	http.Error(w, "site unavailable", http.StatusBadGateway)
}

// buildHelperScript builds the injected <script> that runs at the top of <head>
// before page scripts:
//  1. Exposes non-HttpOnly cookies from this tab's per-tab jar on document.cookie
//     via synchronous same-origin XHR to /_herdrup_cookies with the per-tab token.
//  2. Handles the back command with an ack, and reports nav state changes, the
//     page leaving and frames inside it to appOrigin.
//  3. Resolves DOM element metadata for Comment Mode on a one-time nonce query
//     from appOrigin, and syncs phone-width scrollbar styling.
func buildHelperScript(appOrigin, cookieToken, scriptNonce string, loadID uint64) []byte {
	appOriginJSON, _ := json.Marshal(appOrigin)
	cookieTokenJSON, _ := json.Marshal(cookieToken)
	cookiePathJSON, _ := json.Marshal(cookieAPIPath)
	cookieHdrJSON, _ := json.Marshal(cookieTokenHeader)
	script := fmt.Sprintf(`<script nonce="%s">(function(){
if(window.__herdrupHelperInstalled)return;
try{Object.defineProperty(window,"__herdrupHelperInstalled",{value:true,writable:false,configurable:false});}catch(_){window.__herdrupHelperInstalled=true;}
const APP_ORIGIN=%s;
const COOKIE_TOKEN=%s;
const COOKIE_API=%s;
const COOKIE_HDR=%s;
const LOAD_ID=%d;
const NativeXHR=window.XMLHttpRequest;
const xhrOpen=NativeXHR&&NativeXHR.prototype.open;
const xhrSetHdr=NativeXHR&&NativeXHR.prototype.setRequestHeader;
const xhrSend=NativeXHR&&NativeXHR.prototype.send;
function readJarCookie(){
 if(!NativeXHR||!xhrOpen)return "";
 try{
  const x=new NativeXHR();
  xhrOpen.call(x,"GET",COOKIE_API+"?path="+encodeURIComponent(location.pathname||"/"),false);
  xhrSetHdr.call(x,COOKIE_HDR,COOKIE_TOKEN);
  xhrSend.call(x,null);
  return x.status===200?String(x.responseText||""):"";
 }catch(_){return "";}
}
function writeJarCookie(val){
 if(!NativeXHR||!xhrOpen)return;
 try{
  const x=new NativeXHR();
  xhrOpen.call(x,"POST",COOKIE_API+"?path="+encodeURIComponent(location.pathname||"/"),false);
  xhrSetHdr.call(x,COOKIE_HDR,COOKIE_TOKEN);
  xhrSetHdr.call(x,"Content-Type","text/plain; charset=utf-8");
  xhrSend.call(x,String(val==null?"":val));
 }catch(_){}
}
try{
 const desc={configurable:true,enumerable:true,get:readJarCookie,set:writeJarCookie};
 if(typeof Document!=="undefined"&&Document.prototype){
  Object.defineProperty(Document.prototype,"cookie",desc);
 }else{
  Object.defineProperty(document,"cookie",desc);
 }
}catch(_){}
document.addEventListener("load",function(ev){
 const f=ev.target;
 if(!f||(f.tagName!=="IFRAME"&&f.tagName!=="FRAME"&&f.tagName!=="OBJECT"&&f.tagName!=="EMBED"))return;
 let u=null;
 try{u=f.contentWindow.location;if(u.origin!==location.origin)return;}catch(_){
  try{u=new URL(f.src||f.data,location.href);if(u.origin!==location.origin)return;}catch(_){return;}
 }
 try{
  for(let w=window;w!==w.parent;w=w.parent){
   w.parent.postMessage({type:"herdrup-nested-path",path:String(u.pathname+u.search).slice(0,2048)},APP_ORIGIN==="*"?"*":APP_ORIGIN);
  }
 }catch(_){}
},true);
var isNested=false;
try{if(window.top&&window.parent!==window.top)isNested=true;}catch(_){isNested=true;}
try{if(window.parent&&window.parent!==window&&window.parent.location&&window.parent.location.origin===window.location.origin)isNested=true;}catch(_){}
if(isNested){
 try{window.top.postMessage({type:"herdrup-nested-load",loadId:LOAD_ID},APP_ORIGIN==="*"?"*":APP_ORIGIN);}catch(_){}
 return;
}
window.addEventListener("pagehide",function(){
 try{window.parent.postMessage({type:"herdrup-leaving",loadId:LOAD_ID},APP_ORIGIN==="*"?"*":APP_ORIGIN);}catch(_){}
});
function buildSelector(el){
 if(!el||el.nodeType!==1)return "";
 if(el.id)return "#"+el.id.slice(0,60);
 const parts=[];
 let cur=el;
 while(cur&&cur.nodeType===1&&parts.length<5){
  let s=cur.tagName.toLowerCase();
  if(cur.classList&&cur.classList.length){
   s+="."+Array.from(cur.classList).slice(0,2).join(".");
  }
  parts.unshift(s);
  cur=cur.parentElement;
 }
 return parts.join(" > ").slice(0,200);
}
function ackNav(ev){
 try{window.parent.postMessage({type:"herdrup-nav-ack",loadId:LOAD_ID},ev.origin);}catch(_){}
}
window.addEventListener("message",function(ev){
 if(ev.source!==window.parent)return;
 if(APP_ORIGIN!=="*"&&ev.origin!==APP_ORIGIN)return;
 const d=ev.data;
 if(!d)return;
 if(d.type==="herdrup-phone-width"){
  let st=document.getElementById("__herdrup_phone_sb");
  if(d.enabled){
   if(!st){
    st=document.createElement("style");
    st.id="__herdrup_phone_sb";
    st.textContent="html,body{scrollbar-width:none!important;}html::-webkit-scrollbar,body::-webkit-scrollbar{display:none!important;}";
    (document.head||document.documentElement).appendChild(st);
   }
  }else if(st){
   st.remove();
  }
  return;
 }
 if(d.type==="herdrup-nav-back"){
  ackNav(ev);
  history.back();
  return;
 }
 if(d.type!=="herdrup-pick-query"||typeof d.nonce!=="string")return;
 const el=document.elementFromPoint(Number(d.x)||0,Number(d.y)||0);
 const r=el?el.getBoundingClientRect():{left:0,top:0,width:0,height:0};
 const role=(el&&(el.getAttribute("role")||el.tagName.toLowerCase()))||"";
 const label=(el&&(el.getAttribute("aria-label")||el.getAttribute("alt")||el.textContent||""))||"";
 const text=(el&&(el.textContent||""))||"";
 window.parent.postMessage({
  type:"herdrup-pick-result",
  nonce:d.nonce,
  url_path:location.pathname+location.search,
  viewport:[window.innerWidth,window.innerHeight],
  selector:buildSelector(el),
  role:String(role).slice(0,40),
  label:String(label).trim().slice(0,80),
  text_excerpt:String(text).trim().slice(0,120),
  rect:[Math.round(r.left),Math.round(r.top),Math.round(r.width),Math.round(r.height)]
 },ev.origin);
});
function reportNav(kind){
 try{
  window.parent.postMessage({
   type:"herdrup-nav-state",
   kind:kind||"load",
   loadId:LOAD_ID,
   path:String(location.pathname+location.search+location.hash).slice(0,2048),
   canGoBack:history.length>1
  },APP_ORIGIN==="*"?"*":APP_ORIGIN);
 }catch(_){}
}
const origPush=history.pushState;
if(typeof origPush==="function"){
 history.pushState=function(){const res=origPush.apply(this,arguments);reportNav("push");return res;};
}
const origReplace=history.replaceState;
if(typeof origReplace==="function"){
 history.replaceState=function(){const res=origReplace.apply(this,arguments);reportNav("replace");return res;};
}
window.addEventListener("popstate",function(){reportNav("pop");});
window.addEventListener("hashchange",function(){reportNav("hash");});
reportNav("load");
let scrollPending=false;
window.addEventListener("scroll",function(){
 if(scrollPending)return;
 scrollPending=true;
 requestAnimationFrame(function(){
  scrollPending=false;
  try{window.parent.postMessage({type:"herdrup-page-scrolled"},APP_ORIGIN==="*"?"*":APP_ORIGIN);}catch(_){}
 });
},{passive:true,capture:true});
})();</script>`, scriptNonce, string(appOriginJSON), string(cookieTokenJSON), string(cookiePathJSON), string(cookieHdrJSON), loadID)
	return []byte(script)
}

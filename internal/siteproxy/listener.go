package siteproxy

import (
	"bytes"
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
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"
)

const (
	bootstrapPath          = "/_herdrup_start"
	maxProxyRequestBody    = 10 << 20 // 10 MiB (SITE-API.md)
	maxAggregateBodyBytes  = 32 << 20 // 32 MiB aggregate in-flight body cap across concurrent requests
	maxConcurrentConns     = 32       // Max concurrent TCP connections per per-tab loopback listener
	maxWSFrameBytes        = 4 << 20  // 4 MiB (SITE-API.md)
	maxHTMLInjectBytes     = 2 << 20  // Only inject picker helper into HTML <= 2 MiB
	readHeaderTimeout     = 5 * time.Second
	readBodyTimeout       = 15 * time.Second
	idleTimeout           = 30 * time.Second
	defaultShutdownWait   = 2 * time.Second
	defaultStartLinkTTL   = 30 * time.Second
)

// SecurityPolicy controls the loopback listener's defenses. Every field defaults
// to true in production; tests may flip individual flags to prove that a test
// fails when the corresponding protection is switched off.
type SecurityPolicy struct {
	CheckHost         bool
	CheckSecFetchSite bool
	CheckOrigin       bool
	OneTimeStart      bool
	FrameAncestors    bool
	NoReferrer        bool
}

// DefaultSecurityPolicy returns the full production defense set.
func DefaultSecurityPolicy() SecurityPolicy {
	return SecurityPolicy{
		CheckHost:         true,
		CheckSecFetchSite: true,
		CheckOrigin:       true,
		OneTimeStart:      true,
		FrameAncestors:    true,
		NoReferrer:        true,
	}
}

// TabOptions configures one per-tab loopback listener.
type TabOptions struct {
	PaneID string
	SiteID string
	// AppOrigin is the exact origin of the hosting app window (e.g. "mygo://app"
	// or "http://127.0.0.1:5173"). Used for frame-ancestors and picker postMessage.
	AppOrigin string
	// UseSubdomainHost selects <tok>.localhost:<port> instead of 127.0.0.1:<port>.
	// Per SPEC-step3-4 §9.11, macOS (darwin) ALWAYS uses 127.0.0.1 with no *.localhost.
	UseSubdomainHost bool
	// InjectPicker enables the tiny passive picker helper in HTML responses so
	// Comment Mode can resolve element metadata on OUR overlay click (one-time nonce).
	InjectPicker bool
	// Policy overrides defenses (for security proving tests only). Nil uses defaults.
	Policy *SecurityPolicy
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
//     non-foreign Origin. This blocks external web pages, direct address-bar
//     loads, DNS rebinding, and other live-browser tabs on 127.0.0.1:<otherPort>
//     (which browsers label same-site, not same-origin). WebSocket upgrades
//     require exact Origin == this tab's origin (and Sec-Fetch-Site: same-origin
//     when sent by the engine).
//   - Local same-user processes: any local process running as the same OS user
//     can connect to 127.0.0.1:<port> and forge Host, Origin, and Sec-Fetch-Site
//     headers (and can already reach local loopback services directly). This
//     listener isolates browser origins, not same-user OS processes.
type TabProxy struct {
	id             string
	paneID         string
	siteID         string
	appOrigin      string
	host           string // "127.0.0.1:<port>"
	origin         string // "http://<host>"
	port           int
	startToken     string
	startExpiresAt time.Time
	startUsed      atomic.Bool
	injectPick     bool
	policy         SecurityPolicy
	jar            *tabCookieJar

	backend Backend
	ln      net.Listener
	srv     *http.Server

	ctx    context.Context
	cancel context.CancelFunc

	closeOnce       sync.Once
	inFlightBody    atomic.Int64
	wsMu            sync.Mutex
	wsConns         map[*websocket.Conn]struct{}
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

// NewTabProxy starts an ephemeral loopback listener on 127.0.0.1:0 for one tab.
func NewTabProxy(backend Backend, opts TabOptions) (*TabProxy, error) {
	if backend == nil {
		return nil, errors.New("siteproxy: nil backend")
	}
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

	hostName := "127.0.0.1"
	if opts.UseSubdomainHost && runtime.GOOS != "darwin" {
		hostName = tabTok + ".localhost"
	}
	host := net.JoinHostPort(hostName, strconv.Itoa(port))

	policy := DefaultSecurityPolicy()
	if opts.Policy != nil {
		policy = *opts.Policy
	}

	ctx, cancel := context.WithCancel(context.Background())
	p := &TabProxy{
		id:             "tab_" + tabTok,
		paneID:         opts.PaneID,
		siteID:         opts.SiteID,
		appOrigin:      appOrigin,
		host:           host,
		origin:         "http://" + host,
		port:           port,
		startToken:     startTok,
		startExpiresAt: time.Now().Add(defaultStartLinkTTL),
		injectPick:     opts.InjectPicker,
		policy:         policy,
		jar:            newTabCookieJar(),
		backend:        backend,
		ln:             ln,
		ctx:            ctx,
		cancel:         cancel,
		wsConns:        make(map[*websocket.Conn]struct{}),
	}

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

// Handle returns the public handle for the UI.
func (p *TabProxy) Handle() TabHandle {
	return TabHandle{
		TabID:    p.id,
		PaneID:   p.paneID,
		SiteID:   p.siteID,
		StartURL: p.origin + bootstrapPath + "?t=" + p.startToken + "&next=/",
		Origin:   p.origin,
		Host:     p.host,
		Port:     p.port,
	}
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
	// Always set baseline security headers first (frame-ancestors + Referrer-Policy on every response).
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
	if p.policy.CheckHost && !strings.EqualFold(r.Host, p.host) {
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
		if p.policy.CheckOrigin {
			orig := strings.TrimSpace(r.Header.Get("Origin"))
			if orig == "" || strings.EqualFold(orig, "null") || !strings.EqualFold(orig, p.origin) {
				http.Error(w, "forbidden websocket origin", http.StatusForbidden)
				return
			}
		}
		if p.policy.CheckSecFetchSite {
			if sfs := strings.TrimSpace(r.Header.Get("Sec-Fetch-Site")); sfs != "" && !strings.EqualFold(sfs, "same-origin") {
				http.Error(w, "forbidden websocket fetch site", http.StatusForbidden)
				return
			}
		}
		p.handleWebSocket(w, r)
		return
	}

	// 4. All non-bootstrap HTTP requests require Sec-Fetch-Site: same-origin
	// (never missing, none, same-site, or cross-site).
	if p.policy.CheckSecFetchSite {
		sfs := strings.TrimSpace(r.Header.Get("Sec-Fetch-Site"))
		if !strings.EqualFold(sfs, "same-origin") {
			http.Error(w, "forbidden fetch site", http.StatusForbidden)
			return
		}
	}

	// 5. Refuse Origin: null and any foreign Origin header.
	if p.policy.CheckOrigin {
		if orig := strings.TrimSpace(r.Header.Get("Origin")); orig != "" {
			if strings.EqualFold(orig, "null") || !strings.EqualFold(orig, p.origin) {
				http.Error(w, "forbidden origin", http.StatusForbidden)
				return
			}
		}
	}

	// 6. Standard streaming HTTP proxy path.
	p.handleHTTP(w, r)
}

func (p *TabProxy) setBaseSecurityHeaders(w http.ResponseWriter) {
	if p.policy.NoReferrer {
		w.Header().Set("Referrer-Policy", "no-referrer")
	}
	if p.policy.FrameAncestors {
		w.Header().Set("Content-Security-Policy", "frame-ancestors "+p.appOrigin)
	}
}

func (p *TabProxy) handleBootstrap(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if p.policy.CheckOrigin {
		if orig := strings.TrimSpace(r.Header.Get("Origin")); orig != "" {
			if strings.EqualFold(orig, "null") || (!strings.EqualFold(orig, p.appOrigin) && !strings.EqualFold(orig, p.origin)) {
				http.Error(w, "forbidden origin", http.StatusForbidden)
				return
			}
		}
	}
	if p.policy.CheckSecFetchSite {
		sfs := strings.ToLower(strings.TrimSpace(r.Header.Get("Sec-Fetch-Site")))
		mode := strings.ToLower(strings.TrimSpace(r.Header.Get("Sec-Fetch-Mode")))
		dest := strings.ToLower(strings.TrimSpace(r.Header.Get("Sec-Fetch-Dest")))
		if (sfs != "cross-site" && sfs != "same-site" && sfs != "same-origin") ||
			mode != "navigate" ||
			(dest != "iframe" && dest != "document") {
			http.Error(w, "forbidden bootstrap navigation", http.StatusForbidden)
			return
		}
	}

	tok := r.URL.Query().Get("t")
	if subtle.ConstantTimeCompare([]byte(tok), []byte(p.startToken)) != 1 {
		http.Error(w, "invalid start token", http.StatusForbidden)
		return
	}
	if time.Now().After(p.startExpiresAt) {
		http.Error(w, "start link expired", http.StatusForbidden)
		return
	}
	if p.policy.OneTimeStart && !p.startUsed.CompareAndSwap(false, true) {
		http.Error(w, "start link already used", http.StatusForbidden)
		return
	}

	nextPath := sanitizeNextPath(r.URL.Query().Get("next"))
	nextJSON, _ := json.Marshal(nextPath)
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	if p.policy.FrameAncestors {
		w.Header().Set("Content-Security-Policy", "frame-ancestors "+p.appOrigin+"; default-src 'none'; script-src 'unsafe-inline'")
	} else {
		w.Header().Set("Content-Security-Policy", "default-src 'none'; script-src 'unsafe-inline'")
	}
	w.WriteHeader(http.StatusOK)
	_, _ = fmt.Fprintf(w, "<!doctype html><meta charset=\"utf-8\"><script>location.replace(%s);</script>", string(nextJSON))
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

	headers := forwardRequestHeaders(r.Header)
	if jarCookies := p.jar.cookieHeader(r.URL.Path, time.Now()); jarCookies != "" {
		headers = append(headers, SiteHeader{Name: "cookie", Value: jarCookies})
	}
	var bodyReader io.Reader
	var bodyB64 *string
	streamBody := false

	if r.Body != nil && r.Method != http.MethodGet && r.Method != http.MethodHead {
		if r.ContentLength > maxProxyRequestBody {
			http.Error(w, "request body too large", http.StatusRequestEntityTooLarge)
			return
		}
		rc := http.NewResponseController(w)
		_ = rc.SetReadDeadline(time.Now().Add(readBodyTimeout))
		limited := io.LimitReader(r.Body, maxProxyRequestBody+1)
		rawBody, err := io.ReadAll(limited)
		_ = rc.SetReadDeadline(time.Time{})
		if err != nil {
			http.Error(w, "failed reading request body", http.StatusRequestTimeout)
			return
		}
		if len(rawBody) > maxProxyRequestBody {
			http.Error(w, "request body too large", http.StatusRequestEntityTooLarge)
			return
		}
		if len(rawBody) > 0 {
			n := int64(len(rawBody))
			if p.inFlightBody.Add(n) > maxAggregateBodyBytes {
				p.inFlightBody.Add(-n)
				http.Error(w, "too many in-flight request bodies", http.StatusServiceUnavailable)
				return
			}
			defer p.inFlightBody.Add(-n)
			enc := base64.StdEncoding.EncodeToString(rawBody)
			bodyB64 = &enc
		}
	}

	isDownload := r.URL.Query().Get("_herdrup_download") == "1"
	reqPath := r.URL.RequestURI()
	if isDownload {
		u := *r.URL
		q := u.Query()
		q.Del("_herdrup_download")
		u.RawQuery = q.Encode()
		reqPath = u.RequestURI()
	}

	stream, err := p.backend.HTTPStream(reqCtx, HTTPStreamParams{
		PaneID:     p.paneID,
		SiteID:     p.siteID,
		Method:     r.Method,
		Path:       reqPath,
		Headers:    headers,
		BodyBase64: bodyB64,
		StreamBody: streamBody,
		Download:   isDownload,
	}, bodyReader)
	if err != nil {
		writeBackendError(w, err)
		return
	}
	defer stream.Close()

	opened := stream.Opened()
	// Never follow or proxy external redirects.
	if opened.ExternalRedirect != nil && *opened.ExternalRedirect != "" {
		p.writeExternalRedirectNotice(w, *opened.ExternalRedirect)
		return
	}

	contentType := ""
	contentEncoding := ""
	var upstreamCSPs []string
	var setCookies []string
	for _, h := range opened.Headers {
		// Validate RFC 7230 token header name and value BEFORE strip-list check (ATTACK-ios-code #3).
		if !validHeaderName(h.Name) || !validHeaderValue(h.Value) {
			continue
		}
		lower := strings.ToLower(h.Name)
		switch lower {
		case "connection", "keep-alive", "transfer-encoding", "upgrade", "proxy-connection",
			"x-frame-options", "referrer-policy", "content-length":
			continue
		case "set-cookie":
			setCookies = append(setCookies, h.Value)
			continue
		case "content-security-policy":
			upstreamCSPs = append(upstreamCSPs, h.Value)
			continue
		case "content-type":
			contentType = h.Value
		case "content-encoding":
			contentEncoding = h.Value
		}
		w.Header().Add(h.Name, h.Value)
	}
	p.jar.storeFromHeaders(r.URL.Path, setCookies, time.Now())

	// Enforce our Referrer-Policy and frame-ancestors on top of any upstream headers.
	if p.policy.NoReferrer {
		w.Header().Set("Referrer-Policy", "no-referrer")
	}
	w.Header().Del("Content-Security-Policy")
	if p.policy.FrameAncestors {
		w.Header().Add("Content-Security-Policy", "frame-ancestors "+p.appOrigin)
	}
	for _, uCSP := range upstreamCSPs {
		if cleaned := stripFrameAncestors(uCSP); cleaned != "" {
			w.Header().Add("Content-Security-Policy", cleaned)
		}
	}

	status := opened.Status
	if status <= 0 {
		status = http.StatusOK
	}

	// If HTML, uncompressed, and picker injection is enabled, buffer up to maxHTMLInjectBytes
	// and append the passive nonce-gated picker script before </body>.
	canInject := p.injectPick &&
		!isDownload &&
		contentEncoding == "" &&
		strings.Contains(strings.ToLower(contentType), "text/html") &&
		status >= 200 && status < 300

	if canInject {
		var buf bytes.Buffer
		tooBig := false
		for {
			frame, err := stream.NextFrame(reqCtx)
			if err != nil {
				if errors.Is(err, io.EOF) {
					break
				}
				if buf.Len() == 0 {
					writeBackendError(w, err)
					return
				}
				break
			}
			switch frame.Type {
			case "chunk":
				chunk, err := base64.StdEncoding.DecodeString(frame.DataBase64)
				if err != nil {
					continue
				}
				if !tooBig && buf.Len()+len(chunk) > maxHTMLInjectBytes {
					tooBig = true
					w.Header().Del("Content-Length")
					w.WriteHeader(status)
					_, _ = w.Write(buf.Bytes())
					buf.Reset()
					_, _ = w.Write(chunk)
				} else if tooBig {
					_, _ = w.Write(chunk)
				} else {
					buf.Write(chunk)
				}
			case "end":
				if !tooBig {
					out := injectPickerScript(buf.Bytes(), p.appOrigin)
					w.Header().Set("Content-Length", strconv.Itoa(len(out)))
					w.WriteHeader(status)
					_, _ = w.Write(out)
				}
				return
			case "error":
				if !tooBig && buf.Len() == 0 && frame.Error != nil {
					writeBackendError(w, frame.Error)
				}
				return
			}
		}
		if !tooBig {
			out := injectPickerScript(buf.Bytes(), p.appOrigin)
			w.Header().Set("Content-Length", strconv.Itoa(len(out)))
			w.WriteHeader(status)
			_, _ = w.Write(out)
		}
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
	wsHeaders := forwardRequestHeaders(r.Header)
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
	h := proxy.Handle()
	m.mu.Lock()
	m.tabs[h.TabID] = proxy
	m.mu.Unlock()
	return h, nil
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

// AllowedOrigins returns the currently registered loopback origins for
// OnWillFrameNavigate validation.
func (m *Manager) AllowedOrigins() []string {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]string, 0, len(m.tabs))
	for _, p := range m.tabs {
		out = append(out, p.origin)
	}
	return out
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

func forwardRequestHeaders(hdr http.Header) []SiteHeader {
	var out []SiteHeader
	for k, vals := range hdr {
		lower := strings.ToLower(k)
		switch lower {
		case "host", "connection", "keep-alive", "transfer-encoding", "upgrade",
			"content-length", "sec-websocket-key", "sec-websocket-version", "sec-websocket-extensions",
			"sec-websocket-protocol", "sec-fetch-site", "sec-fetch-mode", "sec-fetch-dest",
			"origin", "referer", "cookie":
			continue
		}
		for _, v := range vals {
			out = append(out, SiteHeader{Name: lower, Value: v})
		}
	}
	return out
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
		case "guest_forbidden", "guest_revoked", "owner_forbidden", "fence_denied", "federation_forbidden", "site_port_forbidden":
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

// injectPickerScript injects a tiny passive message listener into local site HTML
// so Comment Mode can resolve DOM element metadata strictly in answer to a
// one-time-nonce query from our own appOrigin.
func injectPickerScript(body []byte, appOrigin string) []byte {
	appOriginJSON, _ := json.Marshal(appOrigin)
	script := fmt.Sprintf(`<script>(function(){
const APP_ORIGIN=%s;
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
  history.back();
  return;
 }
 if(d.type==="herdrup-nav-reload"){
  location.reload();
  return;
 }
 if(d.type==="herdrup-nav-goto"&&typeof d.path==="string"&&d.path.startsWith("/")&&!d.path.startsWith("//")){
  location.assign(d.path);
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
function reportNav(){
 try{
  window.parent.postMessage({
   type:"herdrup-nav-state",
   path:String(location.pathname+location.search+location.hash).slice(0,2048),
   canGoBack:history.length>1
  },APP_ORIGIN==="*"?"*":APP_ORIGIN);
 }catch(_){}
}
const origPush=history.pushState;
if(typeof origPush==="function"){
 history.pushState=function(){const res=origPush.apply(this,arguments);reportNav();return res;};
}
const origReplace=history.replaceState;
if(typeof origReplace==="function"){
 history.replaceState=function(){const res=origReplace.apply(this,arguments);reportNav();return res;};
}
window.addEventListener("popstate",reportNav);
window.addEventListener("hashchange",reportNav);
reportNav();
let scrollPending=false;
window.addEventListener("scroll",function(){
 if(scrollPending)return;
 scrollPending=true;
 requestAnimationFrame(function(){
  scrollPending=false;
  try{window.parent.postMessage({type:"herdrup-page-scrolled"},APP_ORIGIN==="*"?"*":APP_ORIGIN);}catch(_){}
 });
},{passive:true,capture:true});
})();</script>`, string(appOriginJSON))

	lower := bytes.ToLower(body)
	if idx := bytes.LastIndex(lower, []byte("</body>")); idx >= 0 {
		out := make([]byte, 0, len(body)+len(script))
		out = append(out, body[:idx]...)
		out = append(out, script...)
		out = append(out, body[idx:]...)
		return out
	}
	return append(append([]byte(nil), body...), script...)
}

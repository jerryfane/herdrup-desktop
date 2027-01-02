package siteproxy

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"syscall"
	"time"
)

// OpenPublicTab binds one tab to one origin on the desktop, never on the
// agent. Only the path comes from the embedded document. As with local tabs,
// the app can navigate only to the registered loopback port, not the internet.
func (m *Manager) OpenPublicTab(origin string, opts TabOptions) (TabHandle, error) {
	u, err := url.Parse(origin)
	if err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Hostname() == "" ||
		u.User != nil || origin != u.Scheme+"://"+u.Host || strings.Contains(u.Host, "%") {
		return TabHandle{}, errors.New("enter an http or https website address")
	}
	if ip, err := netip.ParseAddr(u.Hostname()); err == nil && !publicIP(ip) {
		return TabHandle{}, errors.New("use localhost:PORT for a local site")
	}
	// Do not inherit system proxies or browser credentials.
	transport := &http.Transport{
		DialContext: PublicDialer().DialContext, TLSHandshakeTimeout: 10 * time.Second,
		ResponseHeaderTimeout: 20 * time.Second, IdleConnTimeout: idleTimeout,
		MaxConnsPerHost: maxConcurrentConns, ForceAttemptHTTP2: true,
	}
	proxy, err := newPublicTab(u, transport, opts)
	if err != nil {
		return TabHandle{}, err
	}
	return m.register(proxy), nil
}

// ErrNotPublic is the PublicDialer's refusal.
var ErrNotPublic = errors.New("not a public website address")

// PublicDialer connects only to addresses on the public internet. It checks the
// actual numeric destination of every connection, so a name that resolves to a
// private address, also after a DNS change, is refused.
func PublicDialer() *net.Dialer {
	return &net.Dialer{Timeout: 10 * time.Second, Control: func(_, addr string, _ syscall.RawConn) error {
		ap, err := netip.ParseAddrPort(addr)
		if err != nil || !publicIP(ap.Addr()) {
			return ErrNotPublic
		}
		return nil
	}}
}

// newPublicTab starts the tab of the website at origin, which is only a scheme and a host.
func newPublicTab(origin *url.URL, transport *http.Transport, opts TabOptions) (*TabProxy, error) {
	site := &publicSite{origin: origin.Scheme + "://" + origin.Host, transport: transport}
	opts.SiteID, opts.InjectPicker = site.origin, true
	return newTabProxy(site, opts, site.origin, strings.ToLower(origin.Hostname()), publicSiteHeaders)
}

var specialNetworks = [...]netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"), netip.MustParsePrefix("100.64.0.0/10"),
	netip.MustParsePrefix("192.0.0.0/24"), netip.MustParsePrefix("192.0.2.0/24"),
	netip.MustParsePrefix("198.18.0.0/15"), netip.MustParsePrefix("198.51.100.0/24"),
	netip.MustParsePrefix("203.0.113.0/24"), netip.MustParsePrefix("240.0.0.0/4"),
	netip.MustParsePrefix("2001::/23"), netip.MustParsePrefix("2001:db8::/32"),
	netip.MustParsePrefix("2002::/16"), netip.MustParsePrefix("3fff::/20"),
}

func publicIP(addr netip.Addr) bool {
	ip := addr.Unmap()
	if !ip.IsGlobalUnicast() || ip.IsPrivate() || ip.Zone() != "" ||
		(ip.Is6() && ip.As16()[0]&0xe0 != 0x20) {
		return false
	}
	for _, network := range specialNetworks {
		if network.Contains(ip) {
			return false
		}
	}
	return true
}

// publicSite is the TabBackend of one public website. The TabProxy treats it like
// any other site: what a preview may not do is refused or filtered here.
type publicSite struct {
	origin    string
	transport *http.Transport
}

const publicSiteCSP = "default-src 'self' data: blob:; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; worker-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'self'; form-action 'self'"

// publicSiteHeaders are the limits of a preview: the tab sends them with every answer.
var publicSiteHeaders = []SiteHeader{
	{Name: "Cache-Control", Value: "no-store"},
	{Name: "Referrer-Policy", Value: "no-referrer"},
	{Name: "Permissions-Policy", Value: "camera=(), microphone=(), geolocation=(), display-capture=(), payment=()"},
	{Name: "Content-Security-Policy", Value: publicSiteCSP},
}

func (s *publicSite) OpenWS(context.Context, WSOpenParams) (WSTunnel, error) {
	return nil, &WireError{Code: "site_ws_unsupported", Message: "Website previews do not support WebSockets."}
}

func (s *publicSite) CloseSite(context.Context, string, string) (CloseResult, error) {
	s.transport.CloseIdleConnections()
	return CloseResult{}, nil
}

// HTTPStream uses RoundTrip, not Client.Do: a redirect must not change the tab's
// origin or forward its cookies. It returns only content headers, never origin-wide
// policies, browser credentials, or permission to install service workers.
func (s *publicSite) HTTPStream(ctx context.Context, params HTTPStreamParams) (HTTPStream, error) {
	if params.Method != http.MethodGet && params.Method != http.MethodHead && params.Method != http.MethodPost {
		return refusePublic("Unsupported website request.", http.StatusMethodNotAllowed, nil), nil
	}
	if params.Dest == "serviceworker" {
		return refuseServiceWorker(), nil
	}
	var body io.Reader
	if params.BodyBase64 != nil {
		raw, err := base64.StdEncoding.DecodeString(*params.BodyBase64)
		if err != nil {
			return nil, err
		}
		body = bytes.NewReader(raw)
	}
	upstream, err := http.NewRequestWithContext(ctx, params.Method, s.origin+params.Path, body)
	if err != nil || upstream.URL.Scheme+"://"+upstream.URL.Host != s.origin || upstream.URL.User != nil {
		return refusePublic("Invalid website address.", http.StatusBadRequest, nil), nil
	}
	for _, h := range params.Headers {
		switch h.Name {
		case "service-worker":
			return refuseServiceWorker(), nil
		case "accept", "accept-language", "content-type", "range", "origin", "referer", "user-agent", "cookie":
			upstream.Header.Add(h.Name, h.Value)
		}
	}
	resp, err := s.transport.RoundTrip(upstream)
	if err != nil {
		if ctx.Err() != nil {
			return nil, err
		}
		return refusePublic("Couldn't load this website. Check the address or open it in a separate window.", http.StatusBadGateway, nil), nil
	}
	cookies := resp.Header.Values("Set-Cookie")
	headers := appendSiteHeaders(nil, "Set-Cookie", cookies)
	if loc := resp.Header.Get("Location"); loc != "" && resp.StatusCode >= 300 && resp.StatusCode < 400 {
		_ = resp.Body.Close()
		next, err := upstream.URL.Parse(loc)
		if err != nil || next.User != nil || next.Scheme+"://"+next.Host != s.origin || strings.HasPrefix(next.Path, "//") || strings.Contains(next.Path, `\`) {
			return refusePublic("This site redirects to another website. Open it in a separate window to continue.", http.StatusConflict, cookies), nil
		}
		next.Scheme, next.Host = "", ""
		if next.Path == "" {
			next.Path = "/"
		}
		headers = append(headers, SiteHeader{Name: "Location", Value: next.String()})
		return &publicStream{status: resp.StatusCode, headers: headers, body: http.NoBody}, nil
	}
	if isDocumentDest(params.Dest) && (resp.Header.Get("X-Frame-Options") != "" || strings.Contains(strings.ToLower(strings.Join(resp.Header.Values("Content-Security-Policy"), ";")), "frame-ancestors")) {
		_ = resp.Body.Close()
		return refusePublic("This website restricts embedded previews. Open it in a separate window to continue.", http.StatusForbidden, cookies), nil
	}
	for _, key := range []string{"Content-Type", "Content-Disposition", "Content-Language", "Content-Range", "Accept-Ranges", "X-Content-Type-Options", "Content-Security-Policy"} {
		headers = appendSiteHeaders(headers, key, resp.Header.Values(key))
	}
	return &publicStream{status: resp.StatusCode, headers: headers, body: resp.Body}, nil
}

func appendSiteHeaders(headers []SiteHeader, name string, values []string) []SiteHeader {
	for _, value := range values {
		headers = append(headers, SiteHeader{Name: name, Value: value})
	}
	return headers
}

// refusePublic answers with a line of text instead of the site. Cookies the site
// set with the refused response are kept.
func refusePublic(message string, status int, cookies []string) *publicStream {
	headers := []SiteHeader{
		{Name: "Content-Type", Value: "text/plain; charset=utf-8"},
		{Name: "X-Content-Type-Options", Value: "nosniff"},
	}
	return &publicStream{status: status, headers: appendSiteHeaders(headers, "Set-Cookie", cookies), body: io.NopCloser(strings.NewReader(message + "\n"))}
}

func refuseServiceWorker() *publicStream {
	return refusePublic("Service workers are unavailable in previews.", http.StatusForbidden, nil)
}

type publicStream struct {
	status  int
	headers []SiteHeader
	body    io.ReadCloser
	buf     []byte
}

func (s *publicStream) Opened() HTTPStreamOpened {
	return HTTPStreamOpened{Status: s.status, Headers: s.headers}
}

// NextFrame needs no context: the body ends with the one its request was made with.
func (s *publicStream) NextFrame(context.Context) (HTTPStreamFrame, error) {
	if s.buf == nil {
		s.buf = make([]byte, 32<<10)
	}
	for {
		n, err := s.body.Read(s.buf)
		if n > 0 {
			return HTTPStreamFrame{Type: "chunk", DataBase64: base64.StdEncoding.EncodeToString(s.buf[:n])}, nil
		}
		if errors.Is(err, io.EOF) {
			return HTTPStreamFrame{Type: "end"}, nil
		}
		if err != nil {
			return HTTPStreamFrame{}, err
		}
	}
}

func (s *publicStream) Close() error { return s.body.Close() }

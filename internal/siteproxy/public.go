package siteproxy

import (
	"context"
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
	// Check the actual numeric destination on every connection, including
	// after DNS changes. Do not inherit system proxies or browser credentials.
	dialer := net.Dialer{Timeout: 10 * time.Second, Control: func(_, addr string, _ syscall.RawConn) error {
		ap, err := netip.ParseAddrPort(addr)
		if err != nil || !publicIP(ap.Addr()) {
			return errors.New("not a public website address")
		}
		return nil
	}}
	transport := &http.Transport{
		DialContext: dialer.DialContext, TLSHandshakeTimeout: 10 * time.Second,
		ResponseHeaderTimeout: 20 * time.Second, IdleConnTimeout: idleTimeout,
		MaxConnsPerHost: maxConcurrentConns, ForceAttemptHTTP2: true,
	}
	opts.UpstreamHost, opts.SiteID = origin, origin
	proxy, err := newTabProxy(nil, transport, opts)
	if err != nil {
		return TabHandle{}, err
	}
	return m.register(proxy), nil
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

// Use RoundTrip, not Client.Do: a redirect must not change the tab's origin
// or forward its cookies. Return only content headers, never origin-wide
// policies, browser credentials, or permission to install service workers.
func (p *TabProxy) servePublic(ctx context.Context, w http.ResponseWriter, r *http.Request, headers []SiteHeader, reportDoc func() uint64) {
	fail := func(message string, code int) {
		reportDoc()
		http.Error(w, message, code)
	}
	if r.Method != http.MethodGet && r.Method != http.MethodHead && r.Method != http.MethodPost {
		fail("Unsupported website request.", http.StatusMethodNotAllowed)
		return
	}
	if r.ContentLength < 0 || r.ContentLength > maxProxyRequestBody {
		fail("Upload too large.", http.StatusRequestEntityTooLarge)
		return
	}
	if r.Header.Get("Service-Worker") != "" || r.Header.Get("Sec-Fetch-Dest") == "serviceworker" {
		fail("Service workers are unavailable in previews.", http.StatusForbidden)
		return
	}
	upstream, err := http.NewRequestWithContext(ctx, r.Method, p.upstreamOrigin+r.URL.RequestURI(), r.Body)
	if err != nil || upstream.URL.Scheme+"://"+upstream.URL.Host != p.upstreamOrigin || upstream.URL.User != nil {
		fail("Invalid website address.", http.StatusBadRequest)
		return
	}
	upstream.ContentLength = r.ContentLength
	for _, h := range headers {
		switch h.Name {
		case "accept", "accept-language", "content-type", "range", "origin", "referer", "user-agent", "cookie":
			upstream.Header.Add(h.Name, h.Value)
		}
	}
	resp, err := p.public.RoundTrip(upstream)
	if err != nil {
		if ctx.Err() == nil {
			fail("Couldn't load this website. Check the address or open it in a separate window.", http.StatusBadGateway)
		}
		return
	}
	defer resp.Body.Close()
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.Header().Set("Permissions-Policy", "camera=(), microphone=(), geolocation=(), display-capture=(), payment=()")
	w.Header().Add("Content-Security-Policy", "default-src 'self' data: blob:; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; worker-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'self'; form-action 'self'")
	p.jar.storeFromHeaders(r.URL.Path, resp.Header.Values("Set-Cookie"), time.Now())
	if loc := resp.Header.Get("Location"); loc != "" && resp.StatusCode >= 300 && resp.StatusCode < 400 {
		next, err := upstream.URL.Parse(loc)
		if err != nil || next.User != nil || next.Scheme+"://"+next.Host != p.upstreamOrigin || strings.HasPrefix(next.Path, "//") || strings.Contains(next.Path, `\`) {
			fail("This site redirects to another website. Open it in a separate window to continue.", http.StatusConflict)
			return
		}
		next.Scheme, next.Host = "", ""
		if next.Path == "" {
			next.Path = "/"
		}
		w.Header().Set("Location", next.String())
		w.WriteHeader(resp.StatusCode)
		return
	}
	if isDocumentLoadRequest(r) {
		if resp.Header.Get("X-Frame-Options") != "" || strings.Contains(strings.ToLower(strings.Join(resp.Header.Values("Content-Security-Policy"), ";")), "frame-ancestors") {
			fail("This website restricts embedded previews. Open it in a separate window to continue.", http.StatusForbidden)
			return
		}
	}
	for _, key := range []string{"Content-Type", "Content-Disposition", "Content-Language", "Content-Range", "Accept-Ranges", "X-Content-Type-Options", "Content-Security-Policy"} {
		for _, value := range resp.Header.Values(key) {
			w.Header().Add(key, value)
		}
	}
	if !isAttachmentDisposition(w.Header().Get("Content-Disposition")) && isCommittingDocStatus(resp.StatusCode, w.Header()) {
		if id := reportDoc(); id != 0 && isHTMLContentType(resp.Header.Get("Content-Type")) {
			p.writeHTMLWithHelper(w, resp.Body, resp.StatusCode, "", id)
			return
		}
	}
	w.WriteHeader(resp.StatusCode)
	_, _ = io.Copy(w, resp.Body)
}

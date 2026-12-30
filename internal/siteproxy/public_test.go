package siteproxy

import (
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"
)

// A server that reads the first cookie of a name gets the one set first, also after a refresh. When
// the jar is full, the one not set for longest goes.
func TestARefreshedCookieKeepsItsPlace(t *testing.T) {
	now := time.Now()
	jar := newTabCookieJar()
	jar.publicHost = "app.example.test"
	jar.storeFromHeaders("/", []string{"sid=h1; Path=/", "sid=p1; Domain=example.test; Path=/", "sid=h2; Path=/"}, now)
	if got := jar.cookieHeader("/", now); got != "sid=h2; sid=p1" {
		t.Errorf("after a refresh the page sent %q", got)
	}
	for i := range maxTabCookies - 1 {
		jar.storeFromHeaders("/", []string{fmt.Sprintf("c%d=1; Path=/", i)}, now)
	}
	if got := jar.cookieHeader("/", now); !strings.HasPrefix(got, "sid=h2; c0=1") {
		t.Errorf("a full jar dropped the wrong cookie: %.40q", got)
	}
}

// A site can hold a cookie of its own and one of its parent domain under one name:
// expiring either leaves the other, in both orders, and no other tab sees any.
func TestHostAndParentDomainCookiesAreSeparate(t *testing.T) {
	now := time.Now()
	const host, parent = "sid=host; Path=/", "sid=parent; Domain=.example.test; Path=/"
	const dropHost, dropParent = "sid=; Path=/; Max-Age=0", "sid=; Domain=example.test; Path=/; Max-Age=0"
	for _, c := range []struct {
		set  []string
		want string
	}{
		{[]string{host, parent, dropParent}, "sid=host"},
		{[]string{parent, host, dropParent}, "sid=host"},
		{[]string{host, parent, dropHost}, "sid=parent"},
		{[]string{parent, host, dropHost}, "sid=parent"},
	} {
		jar, other := newTabCookieJar(), newTabCookieJar()
		jar.publicHost, other.publicHost = "app.example.test", "app.example.test"
		jar.storeFromHeaders("/", c.set, now)
		if got := jar.cookieHeader("/", now); got != c.want {
			t.Errorf("%q left %q, want %q", c.set, got, c.want)
		}
		if got := other.cookieHeader("/", now); got != "" {
			t.Errorf("another tab sent %q", got)
		}
	}
	local := newTabCookieJar()
	local.storeFromHeaders("/", []string{"sid=a; Path=/", "sid=b; Domain=localhost; Path=/"}, now)
	if got := local.cookieHeader("/", now); got != "sid=b" {
		t.Errorf("a local page has one cookie of a name, got %q", got)
	}
}

func TestPublicPanelNavigation(t *testing.T) {
	const origin = "http://app.example.test"
	const download = `attachment; filename="report.csv"`
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/download":
			w.Header().Set("Content-Disposition", download)
			w.Header().Set("Content-Type", "text/csv")
			_, _ = io.WriteString(w, "a,b")
		case "/page":
			w.Header().Set("Content-Type", "text/html")
			w.Header().Set("Content-Security-Policy", "script-src 'self'")
			w.Header().Set("Strict-Transport-Security", "max-age=1")
			_, _ = io.WriteString(w, "<!doctype html><head></head><body>hello</body>")
		case "/framed":
			w.Header().Set("X-Frame-Options", "DENY")
			w.Header().Set("Set-Cookie", "seen=1; Path=/framed")
			_, _ = io.WriteString(w, "secret")
		case "/away":
			w.Header().Set("Location", "https://other.test/")
			w.WriteHeader(http.StatusFound)
		case "/echo":
			body, _ := io.ReadAll(r.Body)
			_, _ = fmt.Fprintf(w, "%s %s %q", r.Method, body, r.Header.Get("X-Private"))
		case "/login":
			w.Header().Add("Set-Cookie", "pref=one; Domain=.example.test; Path=/")
			w.Header().Add("Set-Cookie", "mode=two; Domain=app.example.test; Path=/")
			w.Header().Add("Set-Cookie", "other=three; Domain=unrelated.test; Path=/")
			w.Header().Set("Location", origin+"?ok=1")
			w.WriteHeader(http.StatusFound)
		default:
			w.Header().Set("Location", origin)
			w.WriteHeader(http.StatusFound)
		}
	}))
	defer server.Close()
	transport := &http.Transport{DialContext: func(ctx context.Context, network, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, network, server.Listener.Addr().String())
	}}
	docs := 0
	p, err := newPublicTab(&url.URL{Scheme: "http", Host: "app.example.test"}, transport, TabOptions{
		PaneID: "test", AppOrigin: "mygo://app", OnNavigate: func(string, string, uint64) { docs++ },
	})
	if err != nil {
		t.Fatal(err)
	}
	defer p.Close()
	do := func(method, path, body string, headers ...string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(method, p.origin+path, strings.NewReader(body))
		r.Header.Set("Sec-Fetch-Site", "same-origin")
		r.Header.Set("Sec-Fetch-Dest", "iframe")
		for i := 0; i < len(headers); i += 2 {
			r.Header.Set(headers[i], headers[i+1])
		}
		w := httptest.NewRecorder()
		p.ServeHTTP(w, r)
		return w
	}
	get := func(path string) *httptest.ResponseRecorder { return do(http.MethodGet, path, "") }
	for path, want := range map[string]string{"/login": "/?ok=1", "/logout": "/"} {
		if got := get(path).Header().Get("Location"); got != want {
			t.Errorf("%s redirected to %q, want %q", path, got, want)
		}
	}
	if got := p.jar.cookieHeader("/", time.Now()); got != "pref=one; mode=two" {
		t.Errorf("unexpected cookies on redirected request: %q", got)
	}
	w := get("/download")
	if w.Header().Get("Content-Disposition") != download || w.Body.String() != "a,b" || docs != 0 {
		t.Errorf("download lost its filename or changed history: %v, %d document loads", w.Header(), docs)
	}

	w = get("/page")
	csp := strings.Join(w.Header().Values("Content-Security-Policy"), " | ")
	if docs != 1 || !strings.Contains(w.Body.String(), "__herdrupHelperInstalled") || !strings.Contains(w.Body.String(), "hello") {
		t.Errorf("page without its helper or history: %d document loads, %q", docs, w.Body.String())
	}
	if !strings.Contains(csp, "frame-ancestors mygo://app") || !strings.Contains(csp, publicSiteCSP) || !strings.Contains(csp, "script-src 'self' 'nonce-") {
		t.Errorf("page policy is %q", csp)
	}
	if h := w.Header(); h.Get("Cache-Control") != "no-store" || h.Get("Referrer-Policy") != "no-referrer" || h.Get("Permissions-Policy") == "" || h.Get("Strict-Transport-Security") != "" {
		t.Errorf("page headers are %v", h)
	}

	docs = 0
	for _, c := range []struct {
		method, path, text string
		status             int
	}{
		{http.MethodGet, "/framed", "This website restricts embedded previews.", http.StatusForbidden},
		{http.MethodGet, "/away", "This site redirects to another website.", http.StatusConflict},
		{http.MethodPut, "/echo", "Unsupported website request.", http.StatusMethodNotAllowed},
		// Refused by the proxy itself, before the site is asked.
		{http.MethodPost, "/echo", "request body too large", http.StatusRequestEntityTooLarge},
	} {
		before, body := docs, ""
		if c.status == http.StatusRequestEntityTooLarge {
			body = strings.Repeat("x", maxProxyRequestBody+1)
		}
		w := do(c.method, c.path, body)
		if w.Code != c.status || !strings.HasPrefix(w.Body.String(), c.text) || w.Header().Get("Location") != "" || docs != before+1 {
			t.Errorf("%s %s answered %d %q with %d document loads", c.method, c.path, w.Code, w.Body.String(), docs-before)
		}
		if h := w.Header(); !strings.Contains(strings.Join(h.Values("Content-Security-Policy"), " | "), publicSiteCSP) || h.Get("Referrer-Policy") != "no-referrer" || h.Get("Permissions-Policy") == "" {
			t.Errorf("%s %s was refused without the limits of a preview: %v", c.method, c.path, h)
		}
	}
	if got := p.jar.cookieHeader("/framed", time.Now()); !strings.Contains(got, "seen=1") {
		t.Errorf("a refused page lost its cookie: %q", got)
	}
	if w := do(http.MethodGet, "/framed", "", "Sec-Fetch-Dest", "image"); w.Code != http.StatusOK || w.Body.String() != "secret" {
		t.Errorf("a picture was refused as a page: %d %q", w.Code, w.Body.String())
	}
	for _, h := range [][2]string{{"Service-Worker", "script"}, {"Sec-Fetch-Dest", "serviceworker"}} {
		if w := do(http.MethodGet, "/echo", "", h[0], h[1]); w.Code != http.StatusForbidden || !strings.HasPrefix(w.Body.String(), "Service workers") {
			t.Errorf("%s: %s answered %d %q", h[0], h[1], w.Code, w.Body.String())
		}
	}
	if w := do(http.MethodPost, "/echo", "a=1", "X-Private", "1"); w.Body.String() != `POST a=1 ""` {
		t.Errorf("form arrived as %q", w.Body.String())
	}
	if w := do(http.MethodGet, "/", "", "Connection", "Upgrade", "Upgrade", "websocket", "Origin", p.origin); w.Code != http.StatusForbidden || !strings.HasPrefix(w.Body.String(), "Website previews do not support WebSockets.") {
		t.Errorf("websocket answered %d %q", w.Code, w.Body.String())
	}
	server.Close()
	if w := get("/page"); w.Code != http.StatusBadGateway || !strings.HasPrefix(w.Body.String(), "Couldn't load this website.") {
		t.Errorf("an unreachable site answered %d %q", w.Code, w.Body.String())
	}
}

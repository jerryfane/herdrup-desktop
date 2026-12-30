package siteproxy

import (
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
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
	p, err := newTabProxy(nil, transport, TabOptions{PaneID: "test", SiteID: origin, UpstreamHost: origin, AppOrigin: "mygo://app"})
	if err != nil {
		t.Fatal(err)
	}
	defer p.Close()
	docs := 0
	get := func(path string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		p.servePublic(t.Context(), w, httptest.NewRequest(http.MethodGet, path, nil), nil, func() uint64 {
			docs++
			return uint64(docs)
		})
		return w
	}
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
}

package siteproxy

import (
	"context"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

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

package siteproxy

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

type stubBackend struct{}

func (stubBackend) ListSites(context.Context, string) (ListResult, error) {
	return ListResult{Type: "sites"}, nil
}
func (stubBackend) OpenPort(context.Context, string, uint16) (OpenPortResult, error) {
	return OpenPortResult{}, errors.New("unused")
}
func (stubBackend) HTTPStream(context.Context, HTTPStreamParams) (HTTPStream, error) {
	return nil, errors.New("unused")
}
func (stubBackend) OpenWS(context.Context, WSOpenParams) (WSTunnel, error) {
	return nil, errors.New("unused")
}
func (stubBackend) CloseSite(context.Context, string, string) (CloseResult, error) {
	return CloseResult{Type: "site_closed"}, nil
}

// slowUploads answers a request with a body only when the test lets it.
type slowUploads struct {
	stubBackend
	arrived chan int
	answer  chan struct{}
}

func (b slowUploads) HTTPStream(_ context.Context, params HTTPStreamParams) (HTTPStream, error) {
	if params.BodyBase64 != nil {
		b.arrived <- len(*params.BodyBase64)
		<-b.answer
	}
	return refusePublic("done", http.StatusOK, nil), nil
}

// Large uploads at the same time wait for room instead of failing, and one that
// is given up while it waits leaves nothing reserved.
func TestLargeUploadsWaitForRoom(t *testing.T) {
	b := slowUploads{arrived: make(chan int, 8), answer: make(chan struct{})}
	tp, err := NewTabProxy(b, TabOptions{PaneID: "w1:p1", SiteID: "site_1", AppOrigin: "mygo://app"})
	if err != nil {
		t.Fatal(err)
	}
	defer tp.Close()
	body := strings.Repeat("x", 9<<20)
	upload := func(ctx context.Context) <-chan int {
		done := make(chan int, 1)
		req := httptest.NewRequest(http.MethodPost, "http://"+tp.host+"/upload", strings.NewReader(body)).WithContext(ctx)
		req.Header.Set("Sec-Fetch-Site", "same-origin")
		go func() {
			rec := httptest.NewRecorder()
			tp.ServeHTTP(rec, req)
			done <- rec.Code
		}()
		return done
	}
	var running []<-chan int
	for range 3 {
		running = append(running, upload(context.Background()))
		<-b.arrived
	}
	ctx, giveUp := context.WithCancel(context.Background())
	givenUp := upload(ctx)
	select {
	case <-b.arrived:
		t.Fatal("a fourth upload of 9 MiB was held in memory with three others")
	case code := <-givenUp:
		t.Fatalf("a fourth upload answered %d instead of waiting", code)
	case <-time.After(50 * time.Millisecond):
	}
	giveUp()
	<-givenUp
	for range 3 {
		running = append(running, upload(context.Background()))
	}
	close(b.answer)
	for i, done := range running {
		if code := <-done; code != http.StatusOK {
			t.Errorf("upload %d answered %d", i+1, code)
		}
	}
	if left := tp.bodies.used; left != 0 {
		t.Errorf("%d units stay reserved after all uploads", left)
	}
}

// On a real connection the server does not notice that a client gave up before it
// reads the body: such an upload must not keep small requests waiting.
func TestGivenUpUploadLetsSmallRequestsPass(t *testing.T) {
	b := slowUploads{arrived: make(chan int, 8), answer: make(chan struct{})}
	tp, err := NewTabProxy(b, TabOptions{PaneID: "w1:p1", SiteID: "site_1", AppOrigin: "mygo://app"})
	if err != nil {
		t.Fatal(err)
	}
	defer tp.Close()
	answer := sync.OnceFunc(func() { close(b.answer) })
	defer answer()
	client := &http.Client{Transport: &http.Transport{}, Timeout: 20 * time.Second}
	defer client.CloseIdleConnections()
	upload := func(ctx context.Context, size int) <-chan error {
		done := make(chan error, 1)
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, tp.origin+"/upload", strings.NewReader(strings.Repeat("x", size)))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Sec-Fetch-Site", "same-origin")
		go func() {
			resp, err := client.Do(req)
			if err == nil {
				_ = resp.Body.Close()
				if resp.StatusCode != http.StatusOK {
					err = errors.New(resp.Status)
				}
			}
			done <- err
		}()
		return done
	}
	arrived := func(what string) {
		t.Helper()
		select {
		case <-b.arrived:
		case <-time.After(10 * time.Second):
			t.Fatalf("%s never reached the site", what)
		}
	}
	running := []<-chan error{}
	for range 3 {
		running = append(running, upload(context.Background(), maxProxyRequestBody))
		arrived("a large upload")
	}
	ctx, giveUp := context.WithCancel(context.Background())
	givenUp := upload(ctx, maxProxyRequestBody)
	time.Sleep(100 * time.Millisecond) // it reaches the server and waits there
	giveUp()
	if err := <-givenUp; !errors.Is(err, context.Canceled) {
		t.Fatalf("the fourth upload ended with %v before it was given up", err)
	}
	running = append(running, upload(context.Background(), 100))
	arrived("a small request behind an upload that was given up")
	answer()
	for i, done := range running {
		if err := <-done; err != nil {
			t.Errorf("request %d: %v", i+1, err)
		}
	}
}

func TestSecurityAudit_OriginNullDuplicateHeadersAndTransferEncoding(t *testing.T) {
	tp, err := NewTabProxy(stubBackend{}, TabOptions{
		PaneID:    "w1:p1",
		SiteID:    "site_1",
		AppOrigin: "mygo://app",
	})
	if err != nil {
		t.Fatalf("NewTabProxy: %v", err)
	}
	defer tp.Close()

	// 1a. Origin: null refused on bootstrap path.
	reqBoot := httptest.NewRequest(http.MethodGet, "http://"+tp.host+bootstrapPath+"?t="+tp.startToken, nil)
	reqBoot.Host = tp.host
	reqBoot.Header.Set("Origin", "null")
	reqBoot.Header.Set("Sec-Fetch-Site", "same-origin")
	reqBoot.Header.Set("Sec-Fetch-Mode", "navigate")
	reqBoot.Header.Set("Sec-Fetch-Dest", "iframe")
	recBoot := httptest.NewRecorder()
	tp.ServeHTTP(recBoot, reqBoot)
	if recBoot.Code != http.StatusForbidden {
		t.Fatalf("Origin: null on bootstrap -> %d, want 403", recBoot.Code)
	}
	if !strings.Contains(recBoot.Header().Get("Content-Security-Policy"), "frame-ancestors mygo://app") {
		t.Fatalf("missing frame-ancestors on error response for bootstrap")
	}

	// 1b. Origin: null refused when Sec-Fetch-Site is NOT same-origin.
	for _, sfs := range []string{"", "cross-site", "same-site", "none"} {
		req := httptest.NewRequest(http.MethodPost, "http://"+tp.host+"/submit", strings.NewReader("a=1"))
		req.Host = tp.host
		req.Header.Set("Origin", "null")
		if sfs != "" {
			req.Header.Set("Sec-Fetch-Site", sfs)
		}
		rec := httptest.NewRecorder()
		tp.ServeHTTP(rec, req)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("Origin: null with Sec-Fetch-Site=%q -> %d, want 403", sfs, rec.Code)
		}
	}

	// 1b2. WebKit sends no Sec-Fetch-* header on a synchronous XMLHttpRequest.
	for _, c := range []struct {
		name, method, path string
		headers            map[string]string
		want               bool
	}{
		{"get with own referer", "GET", "/", map[string]string{"Referer": tp.origin + "/a"}, true},
		{"post with own origin", "POST", "/", map[string]string{"Origin": tp.origin}, true},
		{"cookies by token only", "GET", cookieAPIPath, map[string]string{cookieTokenHeader: tp.cookieToken}, true},
		{"nothing", "GET", "/", nil, false},
		{"foreign referer", "GET", "/", map[string]string{"Referer": "http://127.0.0.1:1/"}, false},
		{"longer port in referer", "GET", "/", map[string]string{"Referer": tp.origin + "9/"}, false},
		{"foreign origin, own referer", "POST", "/", map[string]string{"Origin": "https://evil.example", "Referer": tp.origin + "/"}, false},
		{"null origin, own referer", "POST", "/", map[string]string{"Origin": "null", "Referer": tp.origin + "/"}, false},
		{"cross-site with own referer", "GET", "/", map[string]string{"Sec-Fetch-Site": "cross-site", "Referer": tp.origin + "/"}, false},
		{"mode without site", "GET", "/", map[string]string{"Sec-Fetch-Mode": "no-cors", "Referer": tp.origin + "/"}, false},
		{"token on another path", "GET", "/", map[string]string{cookieTokenHeader: tp.cookieToken}, false},
		{"wrong token", "GET", cookieAPIPath, map[string]string{cookieTokenHeader: "x"}, false},
	} {
		req := httptest.NewRequest(c.method, "http://"+tp.host+c.path, nil)
		for k, v := range c.headers {
			req.Header.Set(k, v)
		}
		if got := tp.fromThisOrigin(req); got != c.want {
			t.Errorf("%s: fromThisOrigin = %v, want %v", c.name, got, c.want)
		}
	}

	// 1c. Expired start link rejected with 403.
	tp.startExpiresAt = time.Now().Add(-time.Second)
	reqExp := httptest.NewRequest(http.MethodGet, "http://"+tp.host+bootstrapPath+"?t="+tp.startToken, nil)
	reqExp.Host = tp.host
	reqExp.Header.Set("Sec-Fetch-Site", "cross-site")
	reqExp.Header.Set("Sec-Fetch-Mode", "navigate")
	reqExp.Header.Set("Sec-Fetch-Dest", "iframe")
	recExp := httptest.NewRecorder()
	tp.ServeHTTP(recExp, reqExp)
	if recExp.Code != http.StatusForbidden {
		t.Fatalf("expired start link -> %d, want 403", recExp.Code)
	}

	// 2. Duplicate Origin / Sec-Fetch-Site / Content-Length refused with 400.
	for _, hdr := range []string{"Origin", "Sec-Fetch-Site", "Content-Length"} {
		req := httptest.NewRequest(http.MethodGet, "http://"+tp.host+"/", nil)
		req.Host = tp.host
		req.Header.Add(hdr, "same-origin")
		req.Header.Add(hdr, "cross-site")
		rec := httptest.NewRecorder()
		tp.ServeHTTP(rec, req)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("duplicate %s -> %d, want 400", hdr, rec.Code)
		}
	}

	// 3. Transfer-Encoding smuggling refused with 400.
	req := httptest.NewRequest(http.MethodPost, "http://"+tp.host+"/api", strings.NewReader("abc"))
	req.Host = tp.host
	req.Header.Set("Sec-Fetch-Site", "same-origin")
	req.TransferEncoding = []string{"chunked"}
	req.Header.Set("Transfer-Encoding", "chunked")
	rec := httptest.NewRecorder()
	tp.ServeHTTP(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("Transfer-Encoding -> %d, want 400", rec.Code)
	}
}

func TestSecurityAudit_HeaderValidationAndExternalRedirectSchemes(t *testing.T) {
	// Invalid header names/values must be dropped before strip-list check.
	if validHeaderName("Transfer-Encoding\r") || validHeaderName("Content-Length\n") || validHeaderName("Bad Name") || validHeaderName("") {
		t.Fatal("validHeaderName accepted invalid header name")
	}
	if !validHeaderName("X-Custom-Header") {
		t.Fatal("validHeaderName rejected valid token header")
	}
	if validHeaderValue("ok\r\nX-Injected: 1") || validHeaderValue("null\x00byte") {
		t.Fatal("validHeaderValue accepted CRLF or NUL")
	}

	// External redirect restricts to http/https only.
	for _, bad := range []string{"herdr://mcp-connect?x=1", "javascript:alert(1)", "tel:+12345", "file:///etc/passwd", "http://example.com\r\nEvil: 1"} {
		if _, ok := sanitizeExternalRedirectURL(bad); ok {
			t.Fatalf("sanitizeExternalRedirectURL accepted dangerous URL %q", bad)
		}
	}
	if u, ok := sanitizeExternalRedirectURL("https://example.com/docs?q=1"); !ok || u != "https://example.com/docs?q=1" {
		t.Fatalf("sanitizeExternalRedirectURL rejected valid https URL: %q, %v", u, ok)
	}

	// writeExternalRedirectNotice preserves frame-ancestors and omits X-Herdrup-External-Redirect for non-http(s).
	tp, err := NewTabProxy(stubBackend{}, TabOptions{PaneID: "w1:p1", SiteID: "site_1", AppOrigin: "mygo://app"})
	if err != nil {
		t.Fatalf("NewTabProxy: %v", err)
	}
	defer tp.Close()

	rec := httptest.NewRecorder()
	tp.setBaseSecurityHeaders(rec)
	tp.writeExternalRedirectNotice(rec, "herdr://mcp-connect?token=evil")
	if rec.Code != http.StatusConflict {
		t.Fatalf("status=%d, want 409", rec.Code)
	}
	if rec.Header().Get("X-Herdrup-External-Redirect") != "" {
		t.Fatalf("non-http(s) redirect leaked into header: %q", rec.Header().Get("X-Herdrup-External-Redirect"))
	}
	if !strings.Contains(rec.Header().Get("Content-Security-Policy"), "frame-ancestors mygo://app") {
		t.Fatal("missing frame-ancestors on external redirect notice")
	}

	// forwardRequestHeaders strips Content-Length and Cookie, rewrites Accept-Encoding,
	// and rewrites Origin and Referer to upstreamOrigin.
	h := http.Header{
		"Content-Length":  {"123"},
		"Cookie":          {"browser=leak"},
		"Accept-Encoding": {"gzip, deflate, br, zstd"},
		"Origin":          {"http://127.0.0.1:54321"},
		"Referer":         {"http://127.0.0.1:54321/admin/login/?next=/admin/"},
		"X-Test":          {"ok"},
	}
	fwd := forwardRequestHeaders(h, "http://127.0.0.1:54321", "http://localhost:8000", http.MethodPost, true)
	gotMap := map[string]string{}
	for _, fh := range fwd {
		if strings.EqualFold(fh.Name, "content-length") || strings.EqualFold(fh.Name, "cookie") {
			t.Fatalf("forwardRequestHeaders did not strip %s", fh.Name)
		}
		gotMap[strings.ToLower(fh.Name)] = fh.Value
	}
	if gotMap["accept-encoding"] != "gzip, identity" {
		t.Fatalf("accept-encoding = %q, want 'gzip, identity'", gotMap["accept-encoding"])
	}
	if gotMap["origin"] != "http://localhost:8000" {
		t.Fatalf("origin = %q, want 'http://localhost:8000'", gotMap["origin"])
	}
	if gotMap["referer"] != "http://localhost:8000/admin/login/?next=/admin/" {
		t.Fatalf("referer = %q, want rewritten upstream referer", gotMap["referer"])
	}
	_ = io.EOF
}

func TestSecurityAudit_SanitizeNextPathBackslashAndControls(t *testing.T) {
	bad := []string{
		`/\evil.com`,
		`/foo\bar`,
		"/a\x00b",
		"/a\x1fb",
		"/a\x7fb",
		"//evil.com",
	}
	for _, in := range bad {
		if got := sanitizeNextPath(in); got != "/" {
			t.Errorf("sanitizeNextPath(%q) = %q, want \"/\"", in, got)
		}
	}
	if got := sanitizeNextPath("/docs/page?x=1"); got != "/docs/page?x=1" {
		t.Errorf("sanitizeNextPath valid path = %q", got)
	}
}

func TestSecurityAudit_ValidateAppOrigin(t *testing.T) {
	badOrigins := []string{
		"*",
		"mygo://app; frame-ancestors *",
		"mygo://app, frame-ancestors *",
		"http://evil.com/path",
		"https://a b",
		"javascript:alert(1)",
		"mygo://app\r\nX-Injected: 1",
	}
	for _, bad := range badOrigins {
		tp, err := NewTabProxy(stubBackend{}, TabOptions{
			PaneID:    "w1:p1",
			SiteID:    "site_1",
			AppOrigin: bad,
		})
		if err == nil {
			_ = tp.Close()
			t.Errorf("NewTabProxy accepted invalid appOrigin %q", bad)
		}
	}
	for _, good := range []string{"", "mygo://app", "https://herdrup.app", "http://127.0.0.1:5173"} {
		tp, err := NewTabProxy(stubBackend{}, TabOptions{
			PaneID:    "w1:p1",
			SiteID:    "site_1",
			AppOrigin: good,
		})
		if err != nil {
			t.Errorf("NewTabProxy rejected valid appOrigin %q: %v", good, err)
			continue
		}
		_ = tp.Close()
	}
}

func TestSecurityAudit_CookieAPIGatingAndHttpOnlyProtection(t *testing.T) {
	tp, err := NewTabProxy(stubBackend{}, TabOptions{
		PaneID:    "w1:p1",
		SiteID:    "site_1",
		AppOrigin: "mygo://app",
	})
	if err != nil {
		t.Fatalf("NewTabProxy: %v", err)
	}
	defer tp.Close()

	tp.jar.storeFromHeaders("/", []string{
		"sessionid=secret; Path=/; HttpOnly",
		"csrftoken=tok123; Path=/",
		"admin_tok=adm456; Path=/admin",
	}, time.Now())

	// Missing cookie token -> 403.
	reqNoTok := httptest.NewRequest(http.MethodGet, "http://"+tp.host+cookieAPIPath+"?path=/", nil)
	reqNoTok.Host = tp.host
	reqNoTok.Header.Set("Sec-Fetch-Site", "same-origin")
	recNoTok := httptest.NewRecorder()
	tp.ServeHTTP(recNoTok, reqNoTok)
	if recNoTok.Code != http.StatusForbidden {
		t.Fatalf("missing cookie token -> %d, want 403", recNoTok.Code)
	}

	// Valid token GET / returns csrftoken only (never HttpOnly sessionid, never /admin cookie).
	reqGet := httptest.NewRequest(http.MethodGet, "http://"+tp.host+cookieAPIPath+"?path=/", nil)
	reqGet.Host = tp.host
	reqGet.Header.Set("Sec-Fetch-Site", "same-origin")
	reqGet.Header.Set(cookieTokenHeader, tp.cookieToken)
	recGet := httptest.NewRecorder()
	tp.ServeHTTP(recGet, reqGet)
	if recGet.Code != http.StatusOK {
		t.Fatalf("GET cookie API -> %d, want 200", recGet.Code)
	}
	if got := recGet.Body.String(); got != "csrftoken=tok123" {
		t.Fatalf("GET cookie API body = %q, want 'csrftoken=tok123'", got)
	}

	// POST tries to overwrite HttpOnly sessionid -> must be ignored; setting a normal cookie succeeds.
	reqPost := httptest.NewRequest(http.MethodPost, "http://"+tp.host+cookieAPIPath+"?path=/", strings.NewReader("sessionid=hacked; Path=/"))
	reqPost.Host = tp.host
	reqPost.Header.Set("Sec-Fetch-Site", "same-origin")
	reqPost.Header.Set("Origin", tp.origin)
	reqPost.Header.Set(cookieTokenHeader, tp.cookieToken)
	recPost := httptest.NewRecorder()
	tp.ServeHTTP(recPost, reqPost)
	if recPost.Code != http.StatusNoContent {
		t.Fatalf("POST cookie API -> %d, want 204", recPost.Code)
	}
	if got := tp.jar.cookieHeader("/", time.Now()); !strings.Contains(got, "sessionid=secret") {
		t.Fatalf("HttpOnly cookie was overwritten by JS! jar=%q", got)
	}

	reqPost2 := httptest.NewRequest(http.MethodPost, "http://"+tp.host+cookieAPIPath+"?path=/", strings.NewReader("theme=dark; Path=/"))
	reqPost2.Host = tp.host
	reqPost2.Header.Set("Sec-Fetch-Site", "same-origin")
	reqPost2.Header.Set("Origin", tp.origin)
	reqPost2.Header.Set(cookieTokenHeader, tp.cookieToken)
	recPost2 := httptest.NewRecorder()
	tp.ServeHTTP(recPost2, reqPost2)
	if recPost2.Code != http.StatusNoContent {
		t.Fatalf("POST cookie API 2 -> %d, want 204", recPost2.Code)
	}
	if got := tp.jar.jsCookieHeader("/", time.Now()); !strings.Contains(got, "theme=dark") || strings.Contains(got, "sessionid") {
		t.Fatalf("jsCookieHeader after JS write = %q", got)
	}
}

func TestAllowHelperInCSP(t *testing.T) {
	// 1. Strict script-src 'self' gets our nonce without adding unsafe-inline.
	got := allowHelperInCSP("default-src 'self'; script-src 'self'", "abc123", "http://127.0.0.1:9999")
	if !strings.Contains(got, "'nonce-abc123'") || strings.Contains(got, "'unsafe-inline'") {
		t.Fatalf("strict CSP = %q", got)
	}
	// 2. Policy with 'unsafe-inline' and no nonce/hash is NOT modified with a nonce (which would disable unsafe-inline).
	got2 := allowHelperInCSP("default-src 'self'; script-src 'self' 'unsafe-inline'", "abc123", "http://127.0.0.1:9999")
	if strings.Contains(got2, "'nonce-abc123'") {
		t.Fatalf("unsafe-inline CSP should not get nonce: %q", got2)
	}
	// 3. Policy with default-src 'none' gets script-src with nonce and connect-src 'self'.
	got3 := allowHelperInCSP("default-src 'none'", "abc123", "http://127.0.0.1:9999")
	if !strings.Contains(got3, "script-src 'nonce-abc123'") || !strings.Contains(got3, "connect-src 'self'") {
		t.Fatalf("default-src none CSP = %q", got3)
	}
}

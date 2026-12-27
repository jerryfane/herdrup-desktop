package siteproxy

import (
	"context"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestSecurityAudit_OriginNullDuplicateHeadersAndTransferEncoding(t *testing.T) {
	fake := NewFakeHerdr()
	tp, err := NewTabProxy(fake, TabOptions{
		PaneID:    "w1:p1",
		SiteID:    "site_1",
		AppOrigin: "mygo://app",
	})
	if err != nil {
		t.Fatalf("NewTabProxy: %v", err)
	}
	defer tp.Close()

	// 1. Origin: null refused on normal path and bootstrap path.
	for _, path := range []string{"/", bootstrapPath + "?t=" + tp.startToken} {
		req := httptest.NewRequest(http.MethodGet, "http://"+tp.host+path, nil)
		req.Host = tp.host
		req.Header.Set("Origin", "null")
		req.AddCookie(&http.Cookie{Name: tp.cookieName, Value: tp.cookieVal})
		rec := httptest.NewRecorder()
		tp.ServeHTTP(rec, req)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("Origin: null on %s -> %d, want 403", path, rec.Code)
		}
		if !strings.Contains(rec.Header().Get("Content-Security-Policy"), "frame-ancestors mygo://app") {
			t.Fatalf("missing frame-ancestors on error response for %s", path)
		}
	}

	// 2. Duplicate Origin / Sec-Fetch-Site / Content-Length refused with 400.
	for _, hdr := range []string{"Origin", "Sec-Fetch-Site", "Content-Length"} {
		req := httptest.NewRequest(http.MethodGet, "http://"+tp.host+"/", nil)
		req.Host = tp.host
		req.Header.Add(hdr, "same-origin")
		req.Header.Add(hdr, "cross-site")
		req.AddCookie(&http.Cookie{Name: tp.cookieName, Value: tp.cookieVal})
		rec := httptest.NewRecorder()
		tp.ServeHTTP(rec, req)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("duplicate %s -> %d, want 400", hdr, rec.Code)
		}
	}

	// 3. Transfer-Encoding smuggling refused with 400.
	req := httptest.NewRequest(http.MethodPost, "http://"+tp.host+"/api", strings.NewReader("abc"))
	req.Host = tp.host
	req.TransferEncoding = []string{"chunked"}
	req.Header.Set("Transfer-Encoding", "chunked")
	req.AddCookie(&http.Cookie{Name: tp.cookieName, Value: tp.cookieVal})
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
	fake := NewFakeHerdr()
	tp, err := NewTabProxy(fake, TabOptions{PaneID: "w1:p1", SiteID: "site_1", AppOrigin: "mygo://app"})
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

	// In-flight body cap rejects requests when aggregate cap is exceeded.
	tp.inFlightBody.Store(maxAggregateBodyBytes)
	req := httptest.NewRequest(http.MethodPost, "http://"+tp.host+"/upload", strings.NewReader("payload"))
	req.Host = tp.host
	req.AddCookie(&http.Cookie{Name: tp.cookieName, Value: tp.cookieVal})
	rec2 := httptest.NewRecorder()
	tp.ServeHTTP(rec2, req)
	if rec2.Code != http.StatusServiceUnavailable {
		t.Fatalf("in-flight body cap -> %d, want 503", rec2.Code)
	}
	tp.inFlightBody.Store(0)

	// forwardRequestHeaders strips Content-Length.
	h := http.Header{"Content-Length": {"123"}, "X-Test": {"ok"}}
	fwd := forwardRequestHeaders(h, tp.cookieName)
	for _, fh := range fwd {
		if strings.EqualFold(fh.Name, "content-length") {
			t.Fatal("forwardRequestHeaders did not strip content-length")
		}
	}
	_ = context.Background()
	_ = io.EOF
}

func TestSecurityAudit_FrameAncestorsMultiPolicyCSP(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Add("Content-Security-Policy", "default-src 'self', frame-ancestors *")
		w.Header().Add("Content-Security-Policy", "script-src 'self'; frame-ancestors https://evil.example, img-src data:")
		_, _ = w.Write([]byte("<html><body>ok</body></html>"))
	}))
	defer upstream.Close()
	port := uint16(upstream.Listener.Addr().(*net.TCPAddr).Port)

	fake := NewFakeHerdr()
	site := fake.RegisterSite("w1:p1", port, "vite", "process_tree")

	tp, err := NewTabProxy(fake, TabOptions{
		PaneID:    "w1:p1",
		SiteID:    site.ID,
		AppOrigin: "mygo://app",
	})
	if err != nil {
		t.Fatalf("NewTabProxy: %v", err)
	}
	defer tp.Close()

	req := httptest.NewRequest(http.MethodGet, "http://"+tp.host+"/", nil)
	req.Host = tp.host
	req.AddCookie(&http.Cookie{Name: tp.cookieName, Value: tp.cookieVal})
	rec := httptest.NewRecorder()
	tp.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("status=%d, want 200", rec.Code)
	}
	csps := rec.Header().Values("Content-Security-Policy")
	hasOwnFrameAncestors := false
	hasDefaultSrc := false
	for _, v := range csps {
		if strings.TrimSpace(v) == "frame-ancestors mygo://app" {
			hasOwnFrameAncestors = true
			continue
		}
		if strings.Contains(strings.ToLower(v), "frame-ancestors") {
			t.Fatalf("upstream CSP retained frame-ancestors directive: %q (all=%v)", v, csps)
		}
		if strings.Contains(v, "default-src 'self'") {
			hasDefaultSrc = true
		}
	}
	if !hasOwnFrameAncestors {
		t.Fatalf("expected dedicated 'frame-ancestors mygo://app' header, got %v", csps)
	}
	if !hasDefaultSrc {
		t.Fatalf("expected upstream default-src 'self' to be preserved, got %v", csps)
	}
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
	fake := NewFakeHerdr()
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
		tp, err := NewTabProxy(fake, TabOptions{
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
		tp, err := NewTabProxy(fake, TabOptions{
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

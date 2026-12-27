package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestInteractivePageServeAndHeaders(t *testing.T) {
	root := t.TempDir()
	outside := t.TempDir()
	if err := os.WriteFile(filepath.Join(outside, "secret.txt"), []byte("top-secret"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "index.html"), []byte("<!doctype html><html><head><title>Calc</title></head><body><script>window.ok=1</script></body></html>"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "app.js"), []byte("console.log('hi');"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, ".env"), []byte("API_KEY=123"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(outside, "secret.txt"), filepath.Join(root, "escape.txt")); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "script.sh"), []byte("#!/bin/sh\necho hi\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	d := newDesk(t.TempDir())
	handle, err := d.registerPage(root, "index.html", &localDirPageReader{root: root})
	if err != nil {
		t.Fatal(err)
	}

	for _, tc := range []struct {
		goos       string
		host       string
		wantOrigin string
	}{
		{"linux", handle.Token, "herdrup-page://" + handle.Token},
		{"darwin", handle.Token, "herdrup-page://" + handle.Token},
		{"windows", handle.Token + ".herdrup-page.localhost", "http://" + handle.Token + ".herdrup-page.localhost"},
		{"android", handle.Token + ".herdrup-page.localhost", "https://" + handle.Token + ".herdrup-page.localhost"},
	} {
		t.Run(tc.goos, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodGet, "/index.html", nil)
			req.Host = tc.host
			rec := httptest.NewRecorder()
			d.pageHandlerForOS(tc.goos).ServeHTTP(rec, req)
			if rec.Code != http.StatusOK {
				t.Fatalf("status = %d, want 200 (body=%q)", rec.Code, rec.Body.String())
			}
			csp := rec.Header().Get("Content-Security-Policy")
			for _, must := range []string{
				"default-src 'none'",
				"script-src " + tc.wantOrigin + " 'unsafe-inline' blob:",
				"connect-src 'none'",
				"frame-src 'none'",
				"worker-src 'none'",
				"object-src 'none'",
				"base-uri 'none'",
				"form-action 'none'",
				"webrtc 'block'",
			} {
				if !strings.Contains(csp, must) {
					t.Errorf("CSP %q missing %q", csp, must)
				}
			}
			if got := rec.Header().Get("X-Content-Type-Options"); got != "nosniff" {
				t.Errorf("X-Content-Type-Options = %q", got)
			}
			if got := rec.Header().Get("Referrer-Policy"); got != "no-referrer" {
				t.Errorf("Referrer-Policy = %q", got)
			}
			if got := rec.Header().Get("X-DNS-Prefetch-Control"); got != "off" {
				t.Errorf("X-DNS-Prefetch-Control = %q", got)
			}
			if got := rec.Header().Get("Access-Control-Allow-Origin"); got != "null" {
				t.Errorf("Access-Control-Allow-Origin = %q", got)
			}
			pp := rec.Header().Get("Permissions-Policy")
			for _, feat := range []string{"camera=()", "microphone=()", "geolocation=()", "display-capture=()", "usb=()", "serial=()", "bluetooth=()", "payment=()"} {
				if !strings.Contains(pp, feat) {
					t.Errorf("Permissions-Policy %q missing %q", pp, feat)
				}
			}
			body := rec.Body.String()
			hIdx := strings.Index(body, "RTCPeerConnection")
			pIdx := strings.Index(body, "window.ok=1")
			if hIdx < 0 || pIdx < 0 || hIdx > pIdx {
				t.Errorf("hardening script must be injected before page script (hIdx=%d, pIdx=%d)", hIdx, pIdx)
			}
		})
	}

	// Sibling JS asset loads cleanly without HTML injection.
	jsReq := httptest.NewRequest(http.MethodGet, "/app.js", nil)
	jsReq.Host = handle.Token
	jsRec := httptest.NewRecorder()
	d.pageHandlerForOS("linux").ServeHTTP(jsRec, jsReq)
	if jsRec.Code != http.StatusOK || jsRec.Body.String() != "console.log('hi');" {
		t.Fatalf("sibling js: code=%d body=%q", jsRec.Code, jsRec.Body.String())
	}

	// Traversal, dotfiles, symlinks outside root, unsupported extensions, unknown tokens all blocked.
	blocked := []struct {
		name string
		host string
		path string
	}{
		{"parent-traversal", handle.Token, "/../secret.txt"},
		{"encoded-traversal", handle.Token, "/%2e%2e/secret.txt"},
		{"dotfile", handle.Token, "/.env"},
		{"symlink-escape", handle.Token, "/escape.txt"},
		{"unsupported-ext", handle.Token, "/script.sh"},
		{"unknown-token", strings.Repeat("0", 32), "/index.html"},
	}
	for _, tc := range blocked {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodGet, tc.path, nil)
			req.Host = tc.host
			rec := httptest.NewRecorder()
			d.pageHandlerForOS("linux").ServeHTTP(rec, req)
			if rec.Code == http.StatusOK {
				t.Fatalf("%s unexpectedly succeeded with 200: %q", tc.name, rec.Body.String())
			}
			if rec.Header().Get("Access-Control-Allow-Origin") != "" {
				t.Errorf("%s leaked ACAO header on rejected response", tc.name)
			}
		})
	}

	// Closing the page revokes serving immediately.
	d.CloseInteractivePage(handle.Token)
	afterReq := httptest.NewRequest(http.MethodGet, "/index.html", nil)
	afterReq.Host = handle.Token
	afterRec := httptest.NewRecorder()
	d.pageHandlerForOS("linux").ServeHTTP(afterRec, afterReq)
	if afterRec.Code != http.StatusNotFound {
		t.Fatalf("after CloseInteractivePage status = %d, want 404", afterRec.Code)
	}
}

func TestInteractivePageFrameNavigationVeto(t *testing.T) {
	root := t.TempDir()
	d := newDesk(t.TempDir())
	handle, err := d.registerPage(root, "index.html", &localDirPageReader{root: root})
	if err != nil {
		t.Fatal(err)
	}

	allowed := []string{
		"about:blank",
		"about:srcdoc",
		"herdrup-page://" + handle.Token + "/index.html",
		"http://" + handle.Token + ".herdrup-page.localhost/index.html",
		"https://" + handle.Token + ".herdrup-page.localhost/index.html",
	}
	for _, u := range allowed {
		if !d.pageFrameNavAllowed(u) {
			t.Errorf("pageFrameNavAllowed(%q) = false, want true", u)
		}
	}

	denied := []string{
		"https://evil.example/?leak=1",
		"http://127.0.0.1:8080/exfil",
		"file:///etc/passwd",
		"javascript:alert(1)",
		"data:text/html,<script>alert(1)</script>",
		"ws://127.0.0.1:9999/",
		"wss://evil.example/",
		"herdrup-page://" + strings.Repeat("a", 32) + "/index.html",
		"http://" + handle.Token + ".herdrup-page.localhost:8080/index.html",
		"http://evil.herdrup-page.localhost/index.html",
		"mygo://localhost/",
	}
	for _, u := range denied {
		if d.pageFrameNavAllowed(u) {
			t.Errorf("pageFrameNavAllowed(%q) = true, want false", u)
		}
	}

	// After closing the page, its token URL is denied too.
	d.CloseInteractivePage(handle.Token)
	if d.pageFrameNavAllowed("herdrup-page://" + handle.Token + "/index.html") {
		t.Error("closed page token should be denied by pageFrameNavAllowed")
	}
}

func TestInteractivePageSection9Hardening(t *testing.T) {
	// Section 9.2: Linux < 2.56 may route subframe navigations through OnWillNavigate.
	// pageMainNavAllowed permits ONLY the app's own origin, active registered pages,
	// and about:blank/srcdoc; it denies localhost SSRF and external origins.
	root := t.TempDir()
	d := newDesk(t.TempDir())
	handle, err := d.registerPage(root, "index.html", &localDirPageReader{root: root})
	if err != nil {
		t.Fatal(err)
	}
	if !d.pageMainNavAllowed("mygo://localhost", "mygo://localhost/index.html") {
		t.Error("app origin should be allowed in pageMainNavAllowed")
	}
	if !d.pageMainNavAllowed("mygo://localhost", "herdrup-page://"+handle.Token+"/index.html") {
		t.Error("registered page token should be allowed in pageMainNavAllowed")
	}
	for _, blocked := range []string{
		"http://x.localhost:7700/secret",
		"http://127.0.0.1:6379/",
		"https://evil.example/?leak=1",
		"file:///etc/passwd",
	} {
		if d.pageMainNavAllowed("mygo://localhost", blocked) {
			t.Errorf("pageMainNavAllowed(%q) = true, want false", blocked)
		}
	}

	// Section 9.5: Windows must NOT apply network-blocking ContentRules on the shared main window.
	if shouldApplyPageContentRules("windows") {
		t.Error("shouldApplyPageContentRules(windows) = true, want false")
	}
	if shouldApplyPageContentRules("android") {
		t.Error("shouldApplyPageContentRules(android) = true, want false")
	}
	if !shouldApplyPageContentRules("linux") || !shouldApplyPageContentRules("darwin") {
		t.Error("shouldApplyPageContentRules should be true on linux and darwin")
	}

	// Section 9.1: injected hardening script guards contentWindow, contentDocument, and window.frames.
	for _, guard := range []string{"contentWindow", "contentDocument", `"frames"`, "RTCPeerConnection"} {
		if !strings.Contains(pageHardeningScript, guard) {
			t.Errorf("pageHardeningScript missing %s guard", guard)
		}
	}

	// Section 9.1, 9.2, 9.3, 9.4: verify vendored MyGo patches are present in source.
	linuxWeb, err := os.ReadFile(filepath.Join("..", "vendor", "github.com", "egoist", "mygo", "internal", "linux", "window_web.go"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(linuxWeb), `webkitSettingsSetJavascriptCanAccessClipboard(settings, false)`) {
		t.Error("Linux WebKitGTK must disable javascript-can-access-clipboard (section 9.3)")
	}
	if !strings.Contains(string(linuxWeb), `gObjectSetBool(settings, cs("enable-webrtc"), false, 0)`) {
		t.Error("Linux WebKitGTK must disable enable-webrtc (section 9.1)")
	}

	winEnv, err := os.ReadFile(filepath.Join("..", "vendor", "github.com", "egoist", "mygo", "internal", "windows", "webview2_env.go"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(winEnv), `--force-webrtc-ip-handling-policy=disable_non_proxied_udp`) {
		t.Error("Windows WebView2 must set --force-webrtc-ip-handling-policy=disable_non_proxied_udp (section 9.1)")
	}

	darwinWin, err := os.ReadFile(filepath.Join("..", "vendor", "github.com", "egoist", "mygo", "internal", "darwin", "window.go"))
	if err != nil {
		t.Fatal(err)
	}
	willIdx := strings.Index(string(darwinWin), "allow = w.h.WillNavigate(nav)")
	dlIdx := strings.Index(string(darwinWin), "WKNavigationActionPolicyDownload")
	if willIdx < 0 || dlIdx < 0 || willIdx > dlIdx {
		t.Errorf("macOS must check WillNavigate before WKNavigationActionPolicyDownload (section 9.4): willIdx=%d dlIdx=%d", willIdx, dlIdx)
	}

	mygoWin, err := os.ReadFile(filepath.Join("..", "vendor", "github.com", "egoist", "mygo", "window.go"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(mygoWin), "pageOrigin(nav.URL) == h.w.origin") {
		t.Error("mygo window.go must not skip OnWillNavigate for cross-origin Unasked navigations (section 9.2)")
	}
}

func TestInteractivePageContentRulesValidWebKitJSON(t *testing.T) {
	raw := interactivePageContentRulesJSON()
	var rules []struct {
		Trigger struct {
			URLFilter string `json:"url-filter"`
		} `json:"trigger"`
		Action struct {
			Type string `json:"type"`
		} `json:"action"`
	}
	if err := json.Unmarshal([]byte(raw), &rules); err != nil {
		t.Fatalf("invalid JSON: %v", err)
	}
	if len(rules) == 0 {
		t.Fatal("expected non-empty content rules")
	}
	for i, r := range rules {
		f := r.Trigger.URLFilter
		if f == "" || r.Action.Type != "block" {
			t.Errorf("rule %d invalid: %+v", i, r)
		}
		if strings.ContainsAny(f, "|{}") || strings.Contains(f, `\d`) {
			t.Errorf("rule %d uses regex syntax unsupported by WebKit content blockers: %q", i, f)
		}
	}
}

func TestIsBlockedPageRootDir(t *testing.T) {
	blocked := []string{
		"/",
		"/etc",
		"/etc/nginx",
		"/var/log",
		"/private/var/folders/x",
		"/Users/owner/.ssh",
		"/work/.git/hooks",
		"/proc/self",
	}
	for _, dir := range blocked {
		if !isBlockedPageRootDir(dir) {
			t.Errorf("isBlockedPageRootDir(%q) = false, want true", dir)
		}
	}
	allowed := []string{
		"/Users/owner/work/shop",
		"/home/dev/project/dist",
	}
	for _, dir := range allowed {
		if isBlockedPageRootDir(dir) {
			t.Errorf("isBlockedPageRootDir(%q) = true, want false", dir)
		}
	}
}

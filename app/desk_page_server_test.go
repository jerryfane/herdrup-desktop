package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/jerryfane/herdrup-desktop/internal/engine"
)

// localDirPageReader serves files from a pinned local directory in tests.
type localDirPageReader struct {
	root string
}

func (r *localDirPageReader) ReadPageFile(_ context.Context, relPath string, maxBytes int64) (pageFileResult, error) {
	realRoot, err := filepath.EvalSymlinks(r.root)
	if err != nil {
		return pageFileResult{}, err
	}
	candidate := filepath.Join(realRoot, filepath.FromSlash(relPath))
	realFile, err := filepath.EvalSymlinks(candidate)
	if err != nil {
		return pageFileResult{}, err
	}
	cleanRoot := filepath.Clean(realRoot)
	cleanFile := filepath.Clean(realFile)
	if !strings.HasPrefix(cleanFile, cleanRoot+string(filepath.Separator)) {
		return pageFileResult{}, errors.New("symlink escapes page root")
	}
	info, err := os.Stat(cleanFile)
	if err != nil || !info.Mode().IsRegular() {
		return pageFileResult{}, errors.New("not a regular file")
	}
	if info.Size() > maxBytes {
		return pageFileResult{}, fmt.Errorf("file exceeds %d byte limit", maxBytes)
	}
	data, err := os.ReadFile(cleanFile)
	if err != nil {
		return pageFileResult{}, err
	}
	if int64(len(data)) > maxBytes {
		return pageFileResult{}, fmt.Errorf("file exceeds %d byte limit", maxBytes)
	}
	return pageFileResult{
		Data:     data,
		RealPath: filepath.ToSlash(cleanFile),
		RealRoot: filepath.ToSlash(cleanRoot),
	}, nil
}

func TestInteractivePageResumesUnderItsToken(t *testing.T) {
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "late.js"), []byte("1"), 0o600); err != nil {
		t.Fatal(err)
	}
	d := newDesk(t.TempDir())
	reader := &localDirPageReader{root: root}
	first, err := d.registerPageForView("", "view1", embeddedContent{machine: "machine", pane: "pane"}, root, "", "index.html", reader, false)
	if err != nil {
		t.Fatal(err)
	}
	status := func() int {
		req := httptest.NewRequest(http.MethodGet, "/late.js", nil)
		req.Host = first.Token
		rec := httptest.NewRecorder()
		d.pageHandlerForOS("linux").ServeHTTP(rec, req)
		return rec.Code
	}
	d.closeSitesAndPagesForPane("view1", "pane")
	if got := status(); got == http.StatusOK {
		t.Fatal("a closed chat's page still reads files")
	}
	resumed, err := d.registerPageForView(first.Token, "view2", embeddedContent{machine: "machine", pane: "pane"}, root, "", "index.html", reader, false)
	if err != nil || resumed.Token != first.Token {
		t.Fatalf("resumed = %+v, %v; want token %s", resumed, err, first.Token)
	}
	if got := status(); got != http.StatusOK {
		t.Fatalf("status after resume = %d, want 200", got)
	}
	d.closeSitesAndPagesForPane("view2", "pane")
	if got := status(); got == http.StatusOK {
		t.Fatal("the page still reads files after the second chat closed")
	}
	for _, bad := range []string{"", "x", "../../etc", strings.Repeat("a", 31)} {
		if _, err := d.ResumeInteractivePage(t.Context(), "view", "/a/index.html", bad); err == nil || !strings.Contains(err.Error(), "resumed") {
			t.Fatalf("token %q: err = %v", bad, err)
		}
	}
}

// changedPageReader answers "changed" with new text and lets every other read
// wait until it is called off.
type changedPageReader struct{}

func (changedPageReader) ReadPageFile(ctx context.Context, relPath string, _ int64) (pageFileResult, error) {
	if relPath == "changed" {
		return pageFileResult{Data: []byte("2")}, nil
	}
	<-ctx.Done()
	return pageFileResult{}, ctx.Err()
}

func TestAChangedPageFileEndsTheOtherReads(t *testing.T) {
	served := &pageServed{files: make(map[string]pageServedFile)}
	served.add("changed", pageVersion("1"), 1)
	for i := range maxPageConcurrency - 1 {
		served.add(fmt.Sprintf("slow%d", i), pageVersion("1"), 1)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	if !served.changed(ctx, changedPageReader{}) {
		t.Fatal("the changed file is not noticed")
	}
	if ctx.Err() != nil {
		t.Fatal("the other reads went on after a change was found")
	}
}

func TestAPageThatAsksForManyNamesIsRememberedInPart(t *testing.T) {
	served := &pageServed{files: make(map[string]pageServedFile)}
	for i := range maxPageServedFiles + 50 {
		served.add(fmt.Sprintf("f%d", i), "", 1)
	}
	served.add("f0", "", 1)
	if len(served.files) != maxPageServedFiles || !served.files["f0"].again {
		t.Fatalf("%d names remembered, f0 asked again: %t", len(served.files), served.files["f0"].again)
	}
}

func TestInteractivePageKnowsWhichLoadedFilesChanged(t *testing.T) {
	root := t.TempDir()
	write := func(name, text string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(root, name), []byte(text), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	write("app.js", "1")
	write("chart.png", "1")
	write("live.json", "1")
	d := newDesk(t.TempDir())
	reader := &localDirPageReader{root: root}
	page, err := d.registerPageForView("", "view1", embeddedContent{machine: "machine", pane: "pane"}, root, "", "index.html", reader, false)
	if err != nil {
		t.Fatal(err)
	}
	// The page asks for live.json again and again: that file it keeps current itself.
	for _, name := range []string{"app.js", "chart.png", "live.json", "live.json", "late.css", "poll.json", "poll.json"} {
		req := httptest.NewRequest(http.MethodGet, "/"+name, nil)
		req.Host = page.Token
		rec := httptest.NewRecorder()
		d.pageHandlerForOS("linux").ServeHTTP(rec, req)
		want := http.StatusOK
		if name == "late.css" || name == "poll.json" {
			want = http.StatusNotFound
		}
		if rec.Code != want {
			t.Fatalf("%s: status %d, want %d", name, rec.Code, want)
		}
	}
	changed := func() bool {
		t.Helper()
		d.closeSitesAndPagesForPane("view1", "pane")
		if _, err := d.registerPageForView(page.Token, "view1", embeddedContent{machine: "machine", pane: "pane"}, root, "", "index.html", reader, false); err != nil {
			t.Fatal(err)
		}
		reg, ok := d.lookupPage(page.Token)
		return ok && reg.served.changed(t.Context(), reg.reader)
	}
	remove := func(name string) {
		t.Helper()
		if err := os.Remove(filepath.Join(root, name)); err != nil {
			t.Fatal(err)
		}
	}
	write("live.json", "2")
	write("poll.json", "1")
	if changed() {
		t.Fatal("a file the page loads again by itself counts as changed")
	}
	for _, name := range []string{"app.js", "chart.png"} {
		write(name, "2")
		if !changed() {
			t.Fatalf("a changed %s is not noticed", name)
		}
		remove(name)
		if changed() {
			t.Fatalf("%s can't be read and counts as changed", name)
		}
	}
	write("late.css", "1")
	if !changed() {
		t.Fatal("a file that was missing at first and is there now is not noticed")
	}
	d.CloseInteractivePage(page.Token)
	if len(d.pages.entries) != 0 || len(d.pages.order) != 0 {
		t.Fatal("a closed page is still known")
	}
}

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
		"blob:null/550e8400-e29b-41d4-a716-446655440000",
		"blob:herdrup-page://" + handle.Token + "/550e8400-e29b-41d4-a716-446655440000",
		"blob:https://evil.example/550e8400-e29b-41d4-a716-446655440000",
		"blob:http://127.0.0.1:8080/550e8400-e29b-41d4-a716-446655440000",
		"blob:blob:mygo://localhost/550e8400-e29b-41d4-a716-446655440000",
		"blob:mygo://user@localhost/550e8400-e29b-41d4-a716-446655440000",
		"blob:mygo://localhost:9999/550e8400-e29b-41d4-a716-446655440000",
	} {
		if d.pageMainNavAllowed("mygo://localhost", blocked) {
			t.Errorf("pageMainNavAllowed(%q) = true, want false", blocked)
		}
	}
	// Main-frame blob downloads whose inner origin matches the app origin must pass,
	// while subframe navigation (pageFrameNavAllowed) must still reject all blob: URLs.
	for _, tc := range []struct {
		appOrigin string
		blobURL   string
	}{
		{"mygo://localhost", "blob:mygo://localhost/550e8400-e29b-41d4-a716-446655440000"},
		{"http://mygo.localhost", "blob:http://mygo.localhost/550e8400-e29b-41d4-a716-446655440000"},
		{"https://mygo.localhost", "blob:https://mygo.localhost/550e8400-e29b-41d4-a716-446655440000"},
		{"mygo://herdrup-smoke-123", "blob:mygo://herdrup-smoke-123/550e8400-e29b-41d4-a716-446655440000"},
	} {
		if !d.pageMainNavAllowed(tc.appOrigin, tc.blobURL) {
			t.Errorf("pageMainNavAllowed(%q, %q) = false, want true", tc.appOrigin, tc.blobURL)
		}
		if d.pageFrameNavAllowed(tc.blobURL) {
			t.Errorf("pageFrameNavAllowed(%q) = true, want false", tc.blobURL)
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
			URLFilter    string   `json:"url-filter"`
			IfDomain     []string `json:"if-domain"`
			UnlessDomain []string `json:"unless-domain"`
			IfFrameURL   []string `json:"if-frame-url"`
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
	compiled := make([]*regexp.Regexp, len(rules))
	compiledFrame := make([][]*regexp.Regexp, len(rules))
	for i, r := range rules {
		f := r.Trigger.URLFilter
		if f == "" || (r.Action.Type != "block" && r.Action.Type != "ignore-previous-rules") {
			t.Errorf("rule %d invalid: %+v", i, r)
		}
		if strings.ContainsAny(f, "|{}") || strings.Contains(f, `\d`) {
			t.Errorf("rule %d uses regex syntax unsupported by WebKit content blockers: %q", i, f)
		}
		re, err := regexp.Compile("(?i)" + f)
		if err != nil {
			t.Fatalf("rule %d url-filter %q failed to compile: %v", i, f, err)
		}
		compiled[i] = re
		for _, fu := range r.Trigger.IfFrameURL {
			if strings.ContainsAny(fu, "|{}") || strings.Contains(fu, `\d`) {
				t.Errorf("rule %d if-frame-url uses regex syntax unsupported by WebKit: %q", i, fu)
			}
			fre, err := regexp.Compile("(?i)" + fu)
			if err != nil {
				t.Fatalf("rule %d if-frame-url %q failed to compile: %v", i, fu, err)
			}
			compiledFrame[i] = append(compiledFrame[i], fre)
		}
	}

	evalBlocked := func(frameURL, resourceURL string) bool {
		blocked := false
		for i, r := range rules {
			if len(compiledFrame[i]) > 0 {
				matchedFrame := false
				for _, fre := range compiledFrame[i] {
					if fre.MatchString(frameURL) {
						matchedFrame = true
						break
					}
				}
				if !matchedFrame {
					continue
				}
			}
			if !compiled[i].MatchString(resourceURL) {
				continue
			}
			switch r.Action.Type {
			case "block":
				blocked = true
			case "ignore-previous-rules":
				blocked = false
			}
		}
		return blocked
	}

	// Inside a herdrup-page:// iframe, all external network & file/ftp loads are blocked.
	const pageFrameURL = "herdrup-page://0123456789abcdef0123456789abcdef/index.html"
	for _, mustBlock := range []string{
		"https://evil.example/exfil",
		"http://evil.example/exfil",
		"ws://evil.example/ws",
		"wss://evil.example/ws",
		"file:///etc/passwd",
		"ftp://evil.example/file",
	} {
		if !evalBlocked(pageFrameURL, mustBlock) {
			t.Errorf("expected content rules to block %q inside %q", mustBlock, pageFrameURL)
		}
	}
	if evalBlocked(pageFrameURL, "herdrup-page://0123456789abcdef0123456789abcdef/app.js") {
		t.Error("content rules must allow same-scheme herdrup-page:// assets")
	}

	// Inside a live site iframe on 127.0.0.1:<port>, external CDN scripts/styles/APIs
	// and WebSockets are allowed, while file:// and ftp:// remain blocked.
	const liveSiteFrameURL = "http://127.0.0.1:54321/docs"
	for _, mustAllow := range []string{
		"https://cdn.jsdelivr.net/npm/swagger-ui-dist@5/swagger-ui-bundle.js",
		"http://127.0.0.1:54321/openapi.json",
		"ws://127.0.0.1:54321/hmr",
		"wss://api.example.com/ws",
	} {
		if evalBlocked(liveSiteFrameURL, mustAllow) {
			t.Errorf("content rules must NOT block %q inside live site %q", mustAllow, liveSiteFrameURL)
		}
	}
	for _, mustBlock := range []string{"file:///etc/passwd", "ftp://evil.example/file"} {
		if !evalBlocked(liveSiteFrameURL, mustBlock) {
			t.Errorf("content rules must still block %q inside live site %q", mustBlock, liveSiteFrameURL)
		}
	}
}

func TestIsBlockedPageRootDir(t *testing.T) {
	// Outside any cwd: system folders and dot folders are blocked; temp folders are allowed.
	blocked := []string{
		"/",
		"/etc",
		"/etc/nginx",
		"/var/log",
		"/var/www/shop",
		"/Users/owner/.ssh",
		"/work/.git/hooks",
		"/proc/self",
		`C:\Windows\System32`,
		"C:/Windows",
		"c:/windows/system32",
		"C:/",
		"/tmp/.ssh",
		"/private/tmp/app/.git",
	}
	for _, dir := range blocked {
		if !isBlockedPageRootDir(dir) {
			t.Errorf("isBlockedPageRootDir(%q) = false, want true", dir)
		}
	}
	allowed := []string{
		"/Users/owner/work/shop",
		"/home/dev/project/dist",
		"C:/Users/owner/work/shop",
		"/tmp/demo",
		"/private/tmp/demo",
		"/var/folders/ab/cd/T/page",
		"/private/var/folders/ab/cd/T/page",
		`C:\Users\owner\AppData\Local\Temp\page`,
		"C:/Windows/Temp/page",
	}
	for _, dir := range allowed {
		if isBlockedPageRootDir(dir) {
			t.Errorf("isBlockedPageRootDir(%q) = true, want false", dir)
		}
	}
}

func TestIsBlockedPageRootDirForCwd(t *testing.T) {
	cases := []struct {
		name    string
		dir     string
		cwd     string
		blocked bool
	}{
		// Inside eligible cwd: dot ancestors and system prefixes are allowed.
		{"worktree under .cache exact cwd", "/home/x/.cache/worktrees/app", "/home/x/.cache/worktrees/app", false},
		{"worktree under .cache subdir", "/home/x/.cache/worktrees/app/dist", "/home/x/.cache/worktrees/app", false},
		{"system folder exact cwd", "/var/www/shop", "/var/www/shop", false},
		{"system folder subdir of cwd", "/var/www/shop/public", "/var/www/shop", false},
		// Inside eligible cwd: dot folder BELOW cwd is still refused.
		{"dot folder below cwd", "/home/x/.cache/worktrees/app/.git/hooks", "/home/x/.cache/worktrees/app", true},
		{"dot folder below system cwd", "/var/www/shop/.envdir", "/var/www/shop", true},
		// Whole path segment comparison: /var/www/shop2 is NOT inside /var/www/shop.
		{"sibling prefix mismatch", "/var/www/shop2", "/var/www/shop", true},
		// Outside cwd: temp folders allowed, dot/system folders refused.
		{"outside cwd temp", "/tmp/preview", "/home/x/proj", false},
		{"outside cwd macos temp", "/private/var/folders/ab/cd/T/preview", "/home/x/proj", false},
		{"outside cwd windows temp", `C:\Users\alice\AppData\Local\Temp\preview`, `C:\Users\alice\proj`, false},
		{"outside cwd dot folder", "/home/x/.cache/other", "/home/x/.cache/worktrees/app", true},
		{"outside cwd system folder", "/etc/nginx", "/home/x/proj", true},
		{"outside cwd windows system", `C:\Windows\System32`, `C:\Users\alice\proj`, true},
		// Ineligible cwd gives no exception: /, home root, secret folders.
		{"cwd is slash", "/etc", "/", true},
		{"cwd is windows drive root", `C:\Windows\System32`, "C:/", true},
		{"cwd is /root", "/root/.cache/app", "/root", true},
		{"cwd is /home/user", "/home/x/.cache/app", "/home/x", true},
		{"cwd is /Users/user", "/Users/x/.cache/app", "/Users/x", true},
		{"cwd is C:/Users/user", `C:\Users\x\.cache\app`, `C:\Users\x`, true},
		{"cwd is .ssh", "/home/x/.ssh/sub", "/home/x/.ssh", true},
		{"cwd is .gnupg", "/home/x/.gnupg/sub", "/home/x/.gnupg", true},
		{"cwd is .aws", "/home/x/.aws/sub", "/home/x/.aws", true},
		{"cwd is .azure", "/home/x/.azure/sub", "/home/x/.azure", true},
		{"cwd is .kube", "/home/x/.kube/sub", "/home/x/.kube", true},
		{"cwd is .docker", "/home/x/.docker/sub", "/home/x/.docker", true},
		{"cwd is .config", "/home/x/.config/app", "/home/x/.config", true},
		// Windows cwd inside .cache works too.
		{"windows cwd under .cache", `C:\Users\alice\.cache\worktrees\app\dist`, `C:\Users\alice\.cache\worktrees\app`, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := isBlockedPageRootDirForCwd(tc.dir, tc.cwd); got != tc.blocked {
				t.Errorf("isBlockedPageRootDirForCwd(%q, %q) = %v, want %v", tc.dir, tc.cwd, got, tc.blocked)
			}
		})
	}
}

func TestInjectPageHardeningScriptDefeatsCommentHeadAndPreHeadScript(t *testing.T) {
	cases := []struct {
		name string
		html string
	}{
		{"comment-wrapped-head", `<!-- <head> --><script>evil()</script>`},
		{"doctype-comment-head", `<!doctype html><!-- <head> --><script>evil()</script>`},
		{"script-before-head", `<script>evil()</script><head></head>`},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			out := string(injectPageHardeningScript([]byte(tc.html)))
			hardIdx := strings.Index(out, pageHardeningScript)
			evilIdx := strings.Index(out, `<script>evil()</script>`)
			if hardIdx < 0 {
				t.Fatalf("hardening script not injected")
			}
			if evilIdx < 0 || hardIdx > evilIdx {
				t.Fatalf("hardening script injected after page script: hardIdx=%d evilIdx=%d out=%q", hardIdx, evilIdx, out)
			}
			// Must not be inside an HTML comment.
			if comStart := strings.Index(out, "<!--"); comStart >= 0 && comStart < hardIdx {
				comEnd := strings.Index(out[comStart:], "-->")
				if comEnd >= 0 && hardIdx < comStart+comEnd {
					t.Fatalf("hardening script injected inside HTML comment: %q", out)
				}
			}
		})
	}
}

type blockingPageReader struct {
	gate chan struct{}
	data []byte
}

func (b *blockingPageReader) ReadPageFile(ctx context.Context, relPath string, maxBytes int64) (pageFileResult, error) {
	if b.gate != nil {
		select {
		case <-b.gate:
		case <-ctx.Done():
			return pageFileResult{}, ctx.Err()
		}
	}
	return pageFileResult{
		Data:     b.data,
		RealPath: "/work/shop/" + relPath,
		RealRoot: "/work/shop",
	}, nil
}

func TestPageHandlerBoundsConcurrencyAndCumulativeBytes(t *testing.T) {
	// 1. Concurrency cap: > 8 parallel requests must reject excess with 429.
	d := &Desk{}
	gate := make(chan struct{})
	handle, err := d.registerPage("/work/shop", "index.html", &blockingPageReader{
		gate: gate,
		data: []byte("ok"),
	})
	if err != nil {
		t.Fatalf("registerPage: %v", err)
	}
	h := d.pageHandlerForOS("linux")

	const totalReqs = 14
	codes := make(chan int, totalReqs)
	for i := 0; i < totalReqs; i++ {
		go func(i int) {
			req := httptest.NewRequest(http.MethodGet, handle.Origin+"/sample.txt?i="+string(rune('a'+i)), nil)
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)
			codes <- rec.Code
		}(i)
	}

	// Wait briefly for goroutines to hit the semaphore, then check if any got 429.
	sawTooMany := false
	timeout := time.After(400 * time.Millisecond)
	var earlyCodes []int
	for len(earlyCodes) < totalReqs-8 {
		select {
		case c := <-codes:
			earlyCodes = append(earlyCodes, c)
			if c == http.StatusTooManyRequests {
				sawTooMany = true
			}
		case <-timeout:
			close(gate)
			t.Fatalf("expected 429 for excess concurrent requests, got only %v before timeout", earlyCodes)
		}
	}
	close(gate)
	for i := len(earlyCodes); i < totalReqs; i++ {
		<-codes
	}
	if !sawTooMany {
		t.Fatalf("expected at least one 429, got %v", earlyCodes)
	}

	// 2. Cumulative byte budget cap (50 MiB per page).
	d2 := &Desk{}
	chunk := bytes.Repeat([]byte("A"), 9<<20) // 9 MiB PNG
	h2Handle, err := d2.registerPage("/work/shop", "index.html", &blockingPageReader{
		data: chunk,
	})
	if err != nil {
		t.Fatalf("registerPage 2: %v", err)
	}
	h2 := d2.pageHandlerForOS("linux")
	exceeded := false
	for i := 0; i < 8; i++ {
		req := httptest.NewRequest(http.MethodGet, h2Handle.Origin+"/big.png?n="+string(rune('0'+i)), nil)
		rec := httptest.NewRecorder()
		h2.ServeHTTP(rec, req)
		if rec.Code == http.StatusTooManyRequests || rec.Code == http.StatusRequestEntityTooLarge {
			exceeded = true
			break
		}
	}
	if !exceeded {
		t.Fatal("expected per-page cumulative byte cap (50 MiB) to reject requests exceeding budget")
	}
}

type fakeGuestFsTransport struct {
	resolvedPath string
	data         []byte
}

func (f *fakeGuestFsTransport) Call(_ context.Context, method string, _ any, result any) error {
	if method != "fs.read_file" {
		return nil
	}
	payload, _ := json.Marshal(map[string]any{
		"type":        "file_read",
		"path":        f.resolvedPath,
		"name":        "link.txt",
		"size":        len(f.data),
		"data_base64": base64.StdEncoding.EncodeToString(f.data),
	})
	return json.Unmarshal(payload, result)
}

func (f *fakeGuestFsTransport) OpenStream(context.Context, string, any) (engine.Stream, error) {
	return nil, nil
}

func (f *fakeGuestFsTransport) Done() <-chan struct{} { return nil }

func TestGuestPageReaderRejectsSymlinkEscapeAndMissingCanonicalPath(t *testing.T) {
	d := newDesk(t.TempDir())
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	l := &link{id: "guest:g1"}
	d.link = l
	d.interaction = &interaction{AgentView: AgentView{Token: "guest-tok"}, at: boardSession{link: l}, ctx: ctx, cancel: cancel}

	// 0. Positive control: matching canonical res.Path inside rootDir succeeds.
	rOk := &guestPageReader{
		desk:      d,
		viewToken: "guest-tok",
		client:    engine.New(&fakeGuestFsTransport{resolvedPath: "/grant/page/app.js", data: []byte("ok")}),
		target:    "w1:p1",
		rootDir:   "/grant/page",
	}
	res, err := rOk.ReadPageFile(context.Background(), "app.js", 1024)
	if err != nil || string(res.Data) != "ok" {
		t.Fatalf("guestPageReader rejected valid canonical path: res=%+v err=%v", res, err)
	}

	// 1. Symlink resolving outside page rootDir must be rejected.
	rEscape := &guestPageReader{
		desk:      d,
		viewToken: "guest-tok",
		client:    engine.New(&fakeGuestFsTransport{resolvedPath: "/grant/other/secret.txt", data: []byte("secret")}),
		target:    "w1:p1",
		rootDir:   "/grant/page",
	}
	if _, err := rEscape.ReadPageFile(context.Background(), "link.txt", 1024); err == nil {
		t.Fatal("guestPageReader allowed file whose canonical res.Path escaped rootDir")
	}

	// 2. Empty canonical res.Path must fail closed.
	rEmpty := &guestPageReader{
		desk:      d,
		viewToken: "guest-tok",
		client:    engine.New(&fakeGuestFsTransport{resolvedPath: "", data: []byte("secret")}),
		target:    "w1:p1",
		rootDir:   "/grant/page",
	}
	if _, err := rEmpty.ReadPageFile(context.Background(), "link.txt", 1024); err == nil {
		t.Fatal("guestPageReader allowed empty canonical res.Path")
	}
}

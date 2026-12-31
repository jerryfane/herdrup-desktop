package main

import (
	"bytes"
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jerryfane/herdrup-desktop/internal/fakeherdr"
	"github.com/jerryfane/herdrup-desktop/internal/herdrapi"
)

func TestChatFileStreamsMediaServesRangesAndInvalidatesOnDetach(t *testing.T) {
	client := startLocalExecSSHForDesk(t, 0)

	cwd := t.TempDir()
	// 180 KiB payload (> 2 stream chunks of 64 KiB).
	payload := bytes.Repeat([]byte("0123456789abcdef"), 11520)
	if err := os.WriteFile(filepath.Join(cwd, "demo.mp4"), payload, 0o600); err != nil {
		t.Fatal(err)
	}

	d, token := deskWithOwnerView(t, client, cwd, true, false)

	var mu sync.Mutex
	var events []ChatFileProgress
	origEmit := emitChatFileProgress
	emitChatFileProgress = func(p ChatFileProgress) {
		mu.Lock()
		events = append(events, p)
		mu.Unlock()
	}
	t.Cleanup(func() { emitChatFileProgress = origEmit })

	got, err := d.ChatFile(context.Background(), token, "demo.mp4")
	if err != nil {
		t.Fatalf("ChatFile(demo.mp4): %v", err)
	}
	if got.Name != "demo.mp4" || got.Mime != "video/mp4" || got.Size != int64(len(payload)) {
		t.Fatalf("unexpected ChatFile meta: %+v", got)
	}
	if got.DataBase64 != "" {
		t.Fatalf("expected empty DataBase64 for streamed media, got %d bytes", len(got.DataBase64))
	}
	if got.MediaURL == "" {
		t.Fatal("expected non-empty MediaURL for streamed media")
	}

	mu.Lock()
	evCount := len(events)
	var sawDownloading, sawDone bool
	for _, ev := range events {
		if ev.Token == token && ev.Key == "demo.mp4" {
			if ev.State == "downloading" {
				sawDownloading = true
			}
			if ev.State == "done" && ev.Done == int64(len(payload)) {
				sawDone = true
			}
		}
	}
	mu.Unlock()
	if evCount < 2 || !sawDownloading || !sawDone {
		t.Fatalf("expected downloading + done progress events, got count=%d downloading=%v done=%v", evCount, sawDownloading, sawDone)
	}

	// Serve Range request (206 Partial Content) from the local media handler.
	reqPath := got.MediaURL[strings.LastIndex(got.MediaURL, "/"):]
	req := httptest.NewRequest(http.MethodGet, reqPath, nil)
	req.Header.Set("Range", "bytes=16-47")
	rec := httptest.NewRecorder()
	d.mediaHandler().ServeHTTP(rec, req)
	if rec.Code != http.StatusPartialContent {
		t.Fatalf("range status = %d, want 206", rec.Code)
	}
	if ct := rec.Header().Get("Content-Type"); ct != "video/mp4" {
		t.Fatalf("Content-Type = %q, want video/mp4", ct)
	}
	if !bytes.Equal(rec.Body.Bytes(), payload[16:48]) {
		t.Fatalf("range body mismatch: got %q want %q", rec.Body.Bytes(), payload[16:48])
	}

	// Partial directory must have no leftover temp files.
	if entries, err := os.ReadDir(d.chatMediaPartialDir()); err == nil && len(entries) != 0 {
		t.Fatalf("expected empty partial dir after completion, got %d files", len(entries))
	}

	// Connection change / detach must immediately invalidate the media URL.
	discard := d.gramDetachCache()
	discard.drop()
	rec2 := httptest.NewRecorder()
	d.mediaHandler().ServeHTTP(rec2, httptest.NewRequest(http.MethodGet, reqPath, nil))
	if rec2.Code != http.StatusNotFound {
		t.Fatalf("expected 404 after detach, got %d", rec2.Code)
	}
}

func TestChatFileCancelDeletesPartialMediaFile(t *testing.T) {
	client := startLocalExecSSHForDesk(t, 300*time.Millisecond)

	cwd := t.TempDir()
	payload := bytes.Repeat([]byte("a"), 128<<10)
	if err := os.WriteFile(filepath.Join(cwd, "slow.mp4"), payload, 0o600); err != nil {
		t.Fatal(err)
	}

	d, token := deskWithOwnerView(t, client, cwd, true, false)

	done := make(chan error, 1)
	go func() {
		_, err := d.ChatFile(context.Background(), token, "slow.mp4")
		done <- err
	}()

	time.Sleep(50 * time.Millisecond)
	d.CancelChatFilePreview(token, "slow.mp4")

	err := <-done
	if err == nil || !strings.Contains(strings.ToLower(err.Error()), "cancel") {
		t.Fatalf("expected cancel error, got %v", err)
	}
	if entries, err := os.ReadDir(d.chatMediaPartialDir()); err == nil && len(entries) != 0 {
		t.Fatalf("expected partial media file to be deleted on cancel, found %d entries", len(entries))
	}
}

func TestChatFileOversizedErrorNamesSize(t *testing.T) {
	client := startLocalExecSSHForDesk(t, 0)
	cwd := t.TempDir()
	over := bytes.Repeat([]byte("x"), maxChatTextFileBytes+2048)
	if err := os.WriteFile(filepath.Join(cwd, "huge.txt"), over, 0o600); err != nil {
		t.Fatal(err)
	}
	d, token := deskWithOwnerView(t, client, cwd, true, false)
	_, err := d.ChatFile(context.Background(), token, "huge.txt")
	if err == nil {
		t.Fatal("expected oversized error")
	}
	msg := err.Error()
	if !strings.Contains(msg, "huge.txt") || !strings.Contains(msg, "2.0 MB") {
		t.Fatalf("expected error to name file and size, got %q", msg)
	}
}

func TestGramAgentFilePreviewStreamsMediaAndServesRange(t *testing.T) {
	g := fakeherdr.NewGram("store-media")
	now := uint64(time.Now().UnixMilli())
	// 600 KiB video (> 1 Gram chunk of 512 KiB).
	video := bytes.Repeat([]byte("VIDEO-FRAME-DATA"), 38400)
	g.Add(herdrapi.GramMessageInfo{
		ID: "f-vid", Direction: herdrapi.GramDirectionAgentToOwner, From: "alpha", CreatedUnixMs: now,
		File: &herdrapi.GramFileInfo{Name: "capture.mp4", Mime: "video/mp4", Size: uint64(len(video))},
	}, video)

	d := gramDeskFor(t, g)
	mountTestAgents(t, d, []herdrapi.AgentInfo{{PaneID: "%1", Name: strPtr("alpha")}})
	view := openTestAgentView(t, d, "%1", "tok-media")
	ctx := context.Background()

	page, err := d.GramAgentFiles(ctx, view.Token, "", 24)
	if err != nil {
		t.Fatal(err)
	}
	if len(page.Items) != 1 || page.Items[0].PreviewKind != "media" || !page.Items[0].Previewable {
		t.Fatalf("unexpected media item listing: %+v", page.Items)
	}

	// Sample must never auto-download video.
	sample, err := d.GramAgentFileSample(ctx, view.Token, "f-vid")
	if err != nil || sample.Kind != "none" {
		t.Fatalf("media sample = %+v, err=%v; want none", sample, err)
	}

	cf, err := d.GramAgentFilePreview(ctx, view.Token, "f-vid")
	if err != nil {
		t.Fatalf("GramAgentFilePreview(f-vid): %v", err)
	}
	if cf.Name != "capture.mp4" || cf.Mime != "video/mp4" || cf.Size != int64(len(video)) {
		t.Fatalf("unexpected ChatFile: %+v", cf)
	}
	if cf.DataBase64 != "" || cf.MediaURL == "" {
		t.Fatalf("expected MediaURL without DataBase64, got base64=%d url=%q", len(cf.DataBase64), cf.MediaURL)
	}

	reqPath := cf.MediaURL[strings.LastIndex(cf.MediaURL, "/"):]
	req := httptest.NewRequest(http.MethodGet, reqPath, nil)
	req.Header.Set("Range", "bytes=0-31")
	rec := httptest.NewRecorder()
	d.mediaHandler().ServeHTTP(rec, req)
	if rec.Code != http.StatusPartialContent || !bytes.Equal(rec.Body.Bytes(), video[:32]) {
		t.Fatalf("media range serve failed: code=%d body=%q", rec.Code, rec.Body.Bytes())
	}

	// Eviction must skip a Gram media file still referenced by a live MediaURL.
	d.gramCache().Evict(1)
	recAfterEvict := httptest.NewRecorder()
	reqAfterEvict := httptest.NewRequest(http.MethodGet, reqPath, nil)
	reqAfterEvict.Header.Set("Range", "bytes=32-63")
	d.mediaHandler().ServeHTTP(recAfterEvict, reqAfterEvict)
	if recAfterEvict.Code != http.StatusPartialContent || !bytes.Equal(recAfterEvict.Body.Bytes(), video[32:64]) {
		t.Fatalf("gram media URL failed after cache Evict: code=%d body=%q", recAfterEvict.Code, recAfterEvict.Body.Bytes())
	}
}

func TestChatFileMediaCacheReusesStableKeyAndPinsAgainstEviction(t *testing.T) {
	client := startLocalExecSSHForDesk(t, 0)
	cwd := t.TempDir()
	payload := bytes.Repeat([]byte("0123456789abcdef"), 4096) // 64 KiB
	filePath := filepath.Join(cwd, "clip.mp4")
	if err := os.WriteFile(filePath, payload, 0o600); err != nil {
		t.Fatal(err)
	}

	d, token := deskWithOwnerView(t, client, cwd, true, false)

	first, err := d.ChatFile(context.Background(), token, "clip.mp4")
	if err != nil {
		t.Fatalf("first ChatFile: %v", err)
	}
	second, err := d.ChatFile(context.Background(), token, "clip.mp4")
	if err != nil {
		t.Fatalf("second ChatFile: %v", err)
	}

	entries, err := os.ReadDir(d.chatMediaCache().Root)
	if err != nil {
		t.Fatalf("ReadDir chat-media: %v", err)
	}
	if len(entries) != 1 {
		t.Fatalf("expected 1 stable cache entry across identical re-opens, got %d", len(entries))
	}

	// Eviction must not delete files referenced by live media URLs.
	d.chatMediaCache().Evict(1)
	for _, url := range []string{first.MediaURL, second.MediaURL} {
		reqPath := url[strings.LastIndex(url, "/"):]
		req := httptest.NewRequest(http.MethodGet, reqPath, nil)
		req.Header.Set("Range", "bytes=0-15")
		rec := httptest.NewRecorder()
		d.mediaHandler().ServeHTTP(rec, req)
		if rec.Code != http.StatusPartialContent || !bytes.Equal(rec.Body.Bytes(), payload[:16]) {
			t.Fatalf("media URL %s failed after Evict: code=%d", url, rec.Code)
		}
	}

	// Once unpinned (registry cleared), Evict reclaims the space.
	d.clearMediaRegistry()
	d.chatMediaCache().Evict(1)
	if got := d.chatMediaCache().TotalBytes(); got != 0 {
		t.Fatalf("expected unpinned cache to evict to 0 bytes, got %d", got)
	}
}

func TestChatFileMediaCacheHitTransfersZeroPayloadBytes(t *testing.T) {
	client := startLocalExecSSHForDesk(t, 0)
	cwd := t.TempDir()
	payload := bytes.Repeat([]byte("0123456789abcdef"), 12288) // 192 KiB (> 2 chunks)
	if err := os.WriteFile(filepath.Join(cwd, "hit.mp4"), payload, 0o600); err != nil {
		t.Fatal(err)
	}

	d, token := deskWithOwnerView(t, client, cwd, true, false)

	if _, err := d.ChatFile(context.Background(), token, "hit.mp4"); err != nil {
		t.Fatalf("initial ChatFile: %v", err)
	}

	var mu sync.Mutex
	var events []ChatFileProgress
	origEmit := emitChatFileProgress
	emitChatFileProgress = func(p ChatFileProgress) {
		mu.Lock()
		events = append(events, p)
		mu.Unlock()
	}
	t.Cleanup(func() { emitChatFileProgress = origEmit })

	second, err := d.ChatFile(context.Background(), token, "hit.mp4")
	if err != nil {
		t.Fatalf("second ChatFile (cache hit): %v", err)
	}
	if second.Size != int64(len(payload)) || second.MediaURL == "" {
		t.Fatalf("unexpected second ChatFile: %+v", second)
	}

	mu.Lock()
	defer mu.Unlock()
	var sawDone bool
	for _, ev := range events {
		if ev.State == "downloading" && ev.Done > 0 {
			t.Fatalf("cache hit transferred payload bytes: %+v", ev)
		}
		if ev.State == "done" && ev.Done == int64(len(payload)) {
			sawDone = true
		}
	}
	if !sawDone {
		t.Fatalf("expected done progress event on cache hit, got %+v", events)
	}
}

func TestMediaPinCapBoundsPinnedBytesAndReleasesOldestFirst(t *testing.T) {
	d := &Desk{dir: t.TempDir()}
	const chunkSize = 4 << 10
	const pinCap = 8 << 10
	d.media.maxPinnedBytes = pinCap

	cache := d.chatMediaCache()
	chunk := bytes.Repeat([]byte("M"), chunkSize)

	var urls []string
	var dirs []string
	for i, id := range []string{"m1", "m2", "m3", "m4"} {
		hit, ok := cache.StoreData(chunk, id, id+".mp4", "video/mp4")
		if !ok {
			t.Fatalf("StoreData(%s) failed", id)
		}
		// Ensure deterministic LRU order: m1 oldest .. m4 newest.
		at := time.Unix(1000+int64(i)*10, 0)
		_ = os.Chtimes(cache.Dir(id), at, at)

		u, err := d.registerMediaFile(hit.Path, hit.Name, hit.Mime, hit.Size)
		if err != nil {
			t.Fatalf("registerMediaFile(%s): %v", id, err)
		}
		urls = append(urls, u)
		dirs = append(dirs, cache.Dir(id))
		if pinned := d.mediaPinnedBytes(); pinned > pinCap {
			t.Fatalf("after registering %s, pinnedBytes=%d exceeds cap=%d", id, pinned, pinCap)
		}
	}

	// Oldest two (m1, m2) must have been unpinned; newest two (m3, m4) stay pinned.
	if d.isMediaDirPinned(dirs[0]) || d.isMediaDirPinned(dirs[1]) {
		t.Fatalf("expected oldest dirs m1/m2 to be unpinned beyond cap")
	}
	if !d.isMediaDirPinned(dirs[2]) || !d.isMediaDirPinned(dirs[3]) {
		t.Fatalf("expected newest dirs m3/m4 to stay pinned within cap")
	}

	// Evicting to pinCap removes the unpinned older files while keeping m3 and m4.
	cache.Evict(pinCap)
	if got := cache.TotalBytes(); got != pinCap {
		t.Fatalf("TotalBytes after Evict(pinCap) = %d, want %d", got, pinCap)
	}

	// Explicit ReleaseChatMedia unpins m3 and m4 and invalidates their URLs.
	d.ReleaseChatMedia([]string{urls[2], urls[3]})
	if pinned := d.mediaPinnedBytes(); pinned != 0 {
		t.Fatalf("pinnedBytes after ReleaseChatMedia = %d, want 0", pinned)
	}
	reqPath := urls[3][strings.LastIndex(urls[3], "/"):]
	rec := httptest.NewRecorder()
	d.mediaHandler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, reqPath, nil))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("expected 404 after ReleaseChatMedia, got %d", rec.Code)
	}
	cache.Evict(1)
	if got := cache.TotalBytes(); got != 0 {
		t.Fatalf("expected 0 cached bytes after releasing all pins and evicting, got %d", got)
	}
}

func TestLinuxMediaLoopbackRequiresSecretSupportsRangeAndReleases(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("loopback media server is Linux-only")
	}
	d := &Desk{dir: t.TempDir()}
	t.Cleanup(d.closeMediaServer)

	payload := bytes.Repeat([]byte("0123456789abcdef"), 64)
	filePath := filepath.Join(t.TempDir(), "clip.mp4")
	if err := os.WriteFile(filePath, payload, 0o600); err != nil {
		t.Fatal(err)
	}

	rawURL, err := d.registerMediaFile(filePath, "clip.mp4", "video/mp4", int64(len(payload)))
	if err != nil {
		t.Fatalf("registerMediaFile: %v", err)
	}
	parsed, err := url.Parse(rawURL)
	if err != nil {
		t.Fatalf("url.Parse(%q): %v", rawURL, err)
	}
	if parsed.Scheme != "http" || parsed.Hostname() != "127.0.0.1" || parsed.Port() == "" {
		t.Fatalf("expected http://127.0.0.1:<port>/... URL on Linux, got %q", rawURL)
	}
	parts := strings.Split(strings.TrimPrefix(parsed.Path, "/"), "/")
	if len(parts) != 2 || len(parts[0]) != 32 || len(parts[1]) != 32 {
		t.Fatalf("expected /<32-hex-secret>/<32-hex-token>, got %q", parsed.Path)
	}
	secret, token := parts[0], parts[1]
	base := "http://" + parsed.Host

	client := &http.Client{Timeout: 5 * time.Second}

	// Valid Range request returns 206 with exact slice and security headers.
	req, err := http.NewRequest(http.MethodGet, rawURL, nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Range", "bytes=16-47")
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("GET range: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusPartialContent {
		t.Fatalf("range status = %d, want 206", resp.StatusCode)
	}
	if !bytes.Equal(body, payload[16:48]) {
		t.Fatalf("range body mismatch: got %q want %q", body, payload[16:48])
	}
	if ct := resp.Header.Get("Content-Type"); ct != "video/mp4" {
		t.Fatalf("Content-Type = %q, want video/mp4", ct)
	}
	if nosniff := resp.Header.Get("X-Content-Type-Options"); nosniff != "nosniff" {
		t.Fatalf("X-Content-Type-Options = %q, want nosniff", nosniff)
	}

	// Even a misconfigured loopback listener must not accept a token alone.
	for _, path := range []string{"/" + token, "//" + token} {
		rec := httptest.NewRecorder()
		d.mediaLoopbackHandler("").ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
		if rec.Code != http.StatusNotFound {
			t.Fatalf("empty loopback secret: status = %d, want 404", rec.Code)
		}
	}

	// Wrong secret, missing secret, and extra path segments all 404.
	for _, bad := range []string{
		base + "/00000000000000000000000000000000/" + token,
		base + "/" + token,
		base + "/" + secret + "/" + token + "/extra",
	} {
		r, err := client.Get(bad)
		if err != nil {
			t.Fatalf("GET %s: %v", bad, err)
		}
		r.Body.Close()
		if r.StatusCode != http.StatusNotFound {
			t.Fatalf("GET %s status = %d, want 404", bad, r.StatusCode)
		}
	}

	// Non-GET/HEAD methods are rejected with 405.
	postResp, err := client.Post(rawURL, "application/octet-stream", nil)
	if err != nil {
		t.Fatalf("POST: %v", err)
	}
	postResp.Body.Close()
	if postResp.StatusCode != http.StatusMethodNotAllowed {
		t.Fatalf("POST status = %d, want 405", postResp.StatusCode)
	}

	// ReleaseChatMedia invalidates the loopback URL.
	d.ReleaseChatMedia([]string{rawURL})
	afterRelease, err := client.Get(rawURL)
	if err != nil {
		t.Fatalf("GET after release: %v", err)
	}
	afterRelease.Body.Close()
	if afterRelease.StatusCode != http.StatusNotFound {
		t.Fatalf("GET after release status = %d, want 404", afterRelease.StatusCode)
	}
}

func TestLinuxMediaDoesNotAcceptCustomScheme(t *testing.T) {
	if useCustomMediaScheme("linux") {
		t.Fatal("useCustomMediaScheme(linux) = true, want false")
	}
	if !useCustomMediaScheme("darwin") || !useCustomMediaScheme("windows") {
		t.Fatal("expected custom media scheme on darwin and windows")
	}
	cases := []struct {
		goos, addr, secret, tok, wantURL string
	}{
		{"linux", "127.0.0.1:41234", "sec123", "tok456", "http://127.0.0.1:41234/sec123/tok456"},
		{"darwin", "", "", "tok456", "herdrup-media://localhost/tok456"},
		{"windows", "", "", "tok456", "http://herdrup-media.localhost/tok456"},
		{"android", "", "", "tok456", "https://herdrup-media.localhost/tok456"},
	}
	for _, tc := range cases {
		gotURL := buildMediaURL(tc.goos, tc.addr, tc.secret, tc.tok)
		if gotURL != tc.wantURL {
			t.Fatalf("buildMediaURL(%q) = %q, want %q", tc.goos, gotURL, tc.wantURL)
		}
		if gotTok := parseMediaToken(tc.goos, tc.addr, tc.secret, gotURL); gotTok != tc.tok {
			t.Fatalf("parseMediaToken(%q, %q) = %q, want %q", tc.goos, gotURL, gotTok, tc.tok)
		}
	}
	if runtime.GOOS == "linux" {
		d := &Desk{dir: t.TempDir()}
		for _, custom := range []string{
			"herdrup-media://localhost/abcdef0123456789",
			"http://herdrup-media.localhost/abcdef0123456789",
		} {
			if got := d.mediaTokenFromURL(custom); got != "" {
				t.Fatalf("mediaTokenFromURL(%q) on linux = %q, want empty", custom, got)
			}
		}
	}
	// Shared handler check rejects non-GET/HEAD and nested paths for both handlers.
	d := &Desk{dir: t.TempDir()}
	for _, h := range []http.Handler{d.mediaHandler(), d.mediaLoopbackHandler("sec")} {
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/sec/tok", nil))
		if rec.Code != http.StatusMethodNotAllowed {
			t.Fatalf("POST status = %d, want 405", rec.Code)
		}
		rec404 := httptest.NewRecorder()
		h.ServeHTTP(rec404, httptest.NewRequest(http.MethodGet, "/sec/tok/extra", nil))
		if rec404.Code != http.StatusNotFound {
			t.Fatalf("nested path status = %d, want 404", rec404.Code)
		}
	}
}

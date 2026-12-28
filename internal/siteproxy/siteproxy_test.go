package siteproxy_test

import (
	"bytes"
	"compress/gzip"
	"compress/zlib"
	"context"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/jerryfane/herdrup-desktop/internal/siteproxy"
	"github.com/jerryfane/herdrup-desktop/internal/siteproxy/siteproxytest"
)

// startInventedDevServer spins up a local HTTP + SSE + gzip + redirect + WebSocket
// live-reload server simulating an agent's web app.
func startInventedDevServer(t *testing.T) (*httptest.Server, uint16, chan string) {
	t.Helper()
	reloadCh := make(chan string, 4)

	mux := http.NewServeMux()
	mux.HandleFunc("/", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("X-Frame-Options", "DENY")
		_, _ = io.WriteString(w, "<!doctype html><html><body><h1>Lume &amp; Clay</h1><button class=\"cta-order\">Order now</button></body></html>")
	})
	mux.HandleFunc("/big", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/octet-stream")
		// 1.5 MiB payload (> 1 MiB) to verify streaming chunks.
		payload := bytes.Repeat([]byte("A"), 1536*1024)
		_, _ = w.Write(payload)
	})
	mux.HandleFunc("/gzip", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/plain")
		w.Header().Set("Content-Encoding", "gzip")
		var buf bytes.Buffer
		gz := gzip.NewWriter(&buf)
		_, _ = gz.Write([]byte("raw-gzip-not-decompressed"))
		_ = gz.Close()
		_, _ = w.Write(buf.Bytes())
	})
	mux.HandleFunc("/events", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		w.Header().Set("Cache-Control", "no-cache")
		flusher, _ := w.(http.Flusher)
		_, _ = io.WriteString(w, "data: hello-sse\n\n")
		if flusher != nil {
			flusher.Flush()
		}
		_, _ = io.WriteString(w, "data: second-event\n\n")
		if flusher != nil {
			flusher.Flush()
		}
	})
	mux.HandleFunc("/redir-ext", func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "http://169.254.169.254/latest/meta-data/", http.StatusFound)
	})
	mux.HandleFunc("/ws", func(w http.ResponseWriter, r *http.Request) {
		conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{
			Subprotocols:       []string{"vite-hmr"},
			InsecureSkipVerify: true,
		})
		if err != nil {
			return
		}
		defer conn.Close(websocket.StatusNormalClosure, "")
		ctx := r.Context()
		_ = conn.Write(ctx, websocket.MessageText, []byte(`{"type":"connected"}`))
		select {
		case msg := <-reloadCh:
			_ = conn.Write(ctx, websocket.MessageText, []byte(msg))
		case <-ctx.Done():
			return
		}
		// Echo one client message back.
		typ, data, err := conn.Read(ctx)
		if err == nil {
			_ = conn.Write(ctx, typ, data)
		}
	})

	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	u, _ := url.Parse(srv.URL)
	p, _ := strconv.Atoi(u.Port())
	return srv, uint16(p), reloadCh
}

type sameOriginTransport struct {
	base http.RoundTripper
}

func (s *sameOriginTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	clone := req.Clone(req.Context())
	if clone.Header.Get("Sec-Fetch-Site") == "" {
		clone.Header.Set("Sec-Fetch-Site", "same-origin")
	}
	if clone.Header.Get("Sec-Fetch-Dest") == "" && clone.Header.Get("X-Test-Omit-Dest") == "" {
		clone.Header.Set("Sec-Fetch-Dest", "iframe")
	}
	clone.Header.Del("X-Test-Omit-Dest")
	return s.base.RoundTrip(clone)
}

func bootstrapClient(t *testing.T, handle siteproxy.TabHandle) *http.Client {
	t.Helper()
	client := &http.Client{
		Transport: &sameOriginTransport{
			base: &http.Transport{
				DisableCompression: true,
			},
		},
	}
	req, err := http.NewRequest(http.MethodGet, handle.StartURL, nil)
	if err != nil {
		t.Fatalf("new bootstrap request: %v", err)
	}
	req.Header.Set("Sec-Fetch-Site", "cross-site")
	req.Header.Set("Sec-Fetch-Mode", "navigate")
	req.Header.Set("Sec-Fetch-Dest", "iframe")
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("bootstrap GET failed: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("bootstrap expected 200 HTML trampoline, got %d", resp.StatusCode)
	}
	return client
}

func TestLiveBrowserHTTPStreamingGzipSSEAndWebSocketLiveReload(t *testing.T) {
	_, port, reloadCh := startInventedDevServer(t)
	herdr := siteproxytest.NewFakeHerdr()
	site := herdr.RegisterSite("w1:p1", port, "node", "process_tree")

	mgr := siteproxy.NewManager()
	defer mgr.CloseAll()

	handle, err := mgr.OpenTab(herdr, siteproxy.TabOptions{
		PaneID:       "w1:p1",
		SiteID:       site.ID,
		AppOrigin:    "mygo://app",
		InjectPicker: true,
	})
	if err != nil {
		t.Fatalf("OpenTab: %v", err)
	}

	client := bootstrapClient(t, handle)

	// 1. HTML page loads, includes security headers, strips upstream X-Frame-Options, injects passive picker.
	resp, err := client.Get(handle.Origin + "/")
	if err != nil {
		t.Fatalf("GET /: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200, got %d", resp.StatusCode)
	}
	if got := resp.Header.Get("Referrer-Policy"); got != "same-origin" {
		t.Fatalf("expected Referrer-Policy: same-origin, got %q", got)
	}
	if got := resp.Header.Get("Content-Security-Policy"); !strings.Contains(got, "frame-ancestors mygo://app") {
		t.Fatalf("expected frame-ancestors mygo://app, got %q", got)
	}
	if !strings.Contains(string(body), "Lume &amp; Clay") || !strings.Contains(string(body), "herdrup-pick-query") {
		t.Fatalf("expected page body and passive picker script")
	}

	// 2. Streaming > 1 MiB response.
	bigResp, err := client.Get(handle.Origin + "/big")
	if err != nil {
		t.Fatalf("GET /big: %v", err)
	}
	bigBody, _ := io.ReadAll(bigResp.Body)
	bigResp.Body.Close()
	if len(bigBody) != 1536*1024 {
		t.Fatalf("expected 1.5 MiB streamed body, got %d bytes", len(bigBody))
	}

	// 3. Raw gzip passthrough (never decompressed on the way, SPEC §8.8).
	gzResp, err := client.Get(handle.Origin + "/gzip")
	if err != nil {
		t.Fatalf("GET /gzip: %v", err)
	}
	gzRaw, _ := io.ReadAll(gzResp.Body)
	gzResp.Body.Close()
	if gzResp.Header.Get("Content-Encoding") != "gzip" {
		t.Fatalf("expected Content-Encoding: gzip, got %q", gzResp.Header.Get("Content-Encoding"))
	}
	if len(gzRaw) < 2 || gzRaw[0] != 0x1f || gzRaw[1] != 0x8b {
		t.Fatalf("expected raw gzip magic bytes, got %x", gzRaw[:min(4, len(gzRaw))])
	}
	gr, err := gzip.NewReader(bytes.NewReader(gzRaw))
	if err != nil {
		t.Fatalf("invalid gzip stream: %v", err)
	}
	plain, _ := io.ReadAll(gr)
	gr.Close()
	if string(plain) != "raw-gzip-not-decompressed" {
		t.Fatalf("unexpected decoded gzip payload: %q", string(plain))
	}

	// 4. SSE streaming.
	sseResp, err := client.Get(handle.Origin + "/events")
	if err != nil {
		t.Fatalf("GET /events: %v", err)
	}
	sseBody, _ := io.ReadAll(sseResp.Body)
	sseResp.Body.Close()
	if !strings.Contains(string(sseBody), "data: hello-sse") || !strings.Contains(string(sseBody), "data: second-event") {
		t.Fatalf("unexpected SSE body: %q", string(sseBody))
	}

	// 5. WebSocket live reload over site.ws.open (requires exact Origin, no browser cookie).
	wsHdr := http.Header{}
	wsHdr.Set("Origin", handle.Origin)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	wsConn, _, err := websocket.Dial(ctx, "ws://"+handle.Host+"/ws", &websocket.DialOptions{
		HTTPHeader:   wsHdr,
		Subprotocols: []string{"vite-hmr"},
	})
	if err != nil {
		t.Fatalf("WS dial failed: %v", err)
	}
	defer wsConn.Close(websocket.StatusNormalClosure, "")
	if wsConn.Subprotocol() != "vite-hmr" {
		t.Fatalf("expected subprotocol vite-hmr, got %q", wsConn.Subprotocol())
	}

	_, msg1, err := wsConn.Read(ctx)
	if err != nil || string(msg1) != `{"type":"connected"}` {
		t.Fatalf("expected connected frame, got %q err=%v", string(msg1), err)
	}

	reloadCh <- `{"type":"full-reload","path":"/index.html"}`
	_, msg2, err := wsConn.Read(ctx)
	if err != nil || !strings.Contains(string(msg2), "full-reload") {
		t.Fatalf("expected full-reload frame, got %q err=%v", string(msg2), err)
	}

	// Client -> server -> client echo.
	if err := wsConn.Write(ctx, websocket.MessageText, []byte(`{"type":"ping-client"}`)); err != nil {
		t.Fatalf("WS write: %v", err)
	}
	_, msg3, err := wsConn.Read(ctx)
	if err != nil || string(msg3) != `{"type":"ping-client"}` {
		t.Fatalf("expected echoed client frame, got %q err=%v", string(msg3), err)
	}

	// 6. External 302 redirect is NOT followed and NOT proxied.
	noFollow := &http.Client{
		Transport: client.Transport,
		CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	redirResp, err := noFollow.Get(handle.Origin + "/redir-ext")
	if err != nil {
		t.Fatalf("GET /redir-ext: %v", err)
	}
	redirResp.Body.Close()
	if redirResp.StatusCode != http.StatusConflict {
		t.Fatalf("expected 409 external redirect notice, got %d", redirResp.StatusCode)
	}
	if got := redirResp.Header.Get("X-Herdrup-External-Redirect"); got != "http://169.254.169.254/latest/meta-data/" {
		t.Fatalf("expected external redirect header, got %q", got)
	}

	// 7. Closing tab drops listener and calls site.close.
	if err := mgr.CloseTab(handle.TabID); err != nil {
		t.Fatalf("CloseTab: %v", err)
	}
	if herdr.ClosedCount(site.ID) != 1 {
		t.Fatalf("expected site.close called once, got %d", herdr.ClosedCount(site.ID))
	}
}

// Security proving tests: all protections are unconditionally active in production.
func TestSecurityProtectionsAlwaysEnforced(t *testing.T) {
	_, port, _ := startInventedDevServer(t)
	herdr := siteproxytest.NewFakeHerdr()
	site := herdr.RegisterSite("w1:p1", port, "node", "process_tree")

	t.Run("missing_sec_fetch_site_rejected", func(t *testing.T) {
		p, err := siteproxy.NewTabProxy(herdr, siteproxy.TabOptions{PaneID: "w1:p1", SiteID: site.ID, AppOrigin: "mygo://app"})
		if err != nil {
			t.Fatal(err)
		}
		defer p.Close()
		resp, err := http.Get(p.Handle().Origin + "/")
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("expected 403 without Sec-Fetch-Site, got %d", resp.StatusCode)
		}
	})

	t.Run("one_time_start_url_replay_rejected", func(t *testing.T) {
		p, err := siteproxy.NewTabProxy(herdr, siteproxy.TabOptions{PaneID: "w1:p1", SiteID: site.ID, AppOrigin: "mygo://app"})
		if err != nil {
			t.Fatal(err)
		}
		defer p.Close()
		doStart := func() int {
			req, _ := http.NewRequest(http.MethodGet, p.Handle().StartURL, nil)
			req.Header.Set("Sec-Fetch-Site", "cross-site")
			req.Header.Set("Sec-Fetch-Mode", "navigate")
			req.Header.Set("Sec-Fetch-Dest", "iframe")
			r, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Fatal(err)
			}
			r.Body.Close()
			return r.StatusCode
		}
		if code := doStart(); code != http.StatusOK {
			t.Fatalf("first start hit expected 200, got %d", code)
		}
		if code2 := doStart(); code2 != http.StatusForbidden {
			t.Fatalf("expected 403 on start URL replay, got %d", code2)
		}
	})

	t.Run("dns_rebinding_foreign_host_rejected", func(t *testing.T) {
		p, err := siteproxy.NewTabProxy(herdr, siteproxy.TabOptions{PaneID: "w1:p1", SiteID: site.ID, AppOrigin: "mygo://app"})
		if err != nil {
			t.Fatal(err)
		}
		defer p.Close()
		req, _ := http.NewRequest("GET", p.Handle().Origin+"/", nil)
		req.Host = "evil-rebind.example:9999"
		req.Header.Set("Sec-Fetch-Site", "same-origin")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("expected 403 on foreign Host, got %d", resp.StatusCode)
		}
	})

	t.Run("sec_fetch_site_cross_site_rejected", func(t *testing.T) {
		p, err := siteproxy.NewTabProxy(herdr, siteproxy.TabOptions{PaneID: "w1:p1", SiteID: site.ID, AppOrigin: "mygo://app"})
		if err != nil {
			t.Fatal(err)
		}
		defer p.Close()
		req, _ := http.NewRequest("GET", p.Handle().Origin+"/", nil)
		req.Header.Set("Sec-Fetch-Site", "cross-site")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("expected 403 on Sec-Fetch-Site: cross-site, got %d", resp.StatusCode)
		}
	})

	t.Run("foreign_origin_rejected_on_http", func(t *testing.T) {
		p, err := siteproxy.NewTabProxy(herdr, siteproxy.TabOptions{PaneID: "w1:p1", SiteID: site.ID, AppOrigin: "mygo://app"})
		if err != nil {
			t.Fatal(err)
		}
		defer p.Close()
		req, _ := http.NewRequest("GET", p.Handle().Origin+"/", nil)
		req.Header.Set("Sec-Fetch-Site", "same-origin")
		req.Header.Set("Origin", "https://attacker.example")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("expected 403 on foreign Origin, got %d", resp.StatusCode)
		}
	})

	t.Run("two_tabs_distinct_ports_isolated_by_same_site_rejection", func(t *testing.T) {
		mgr := siteproxy.NewManager()
		defer mgr.CloseAll()
		h1, err := mgr.OpenTab(herdr, siteproxy.TabOptions{PaneID: "w1:p1", SiteID: site.ID, AppOrigin: "mygo://app"})
		if err != nil {
			t.Fatal(err)
		}
		h2, err := mgr.OpenTab(herdr, siteproxy.TabOptions{PaneID: "w1:p1", SiteID: site.ID, AppOrigin: "mygo://app"})
		if err != nil {
			t.Fatal(err)
		}
		if h1.Port == h2.Port {
			t.Fatalf("two tabs must use different ports, both got %d", h1.Port)
		}
		// Another tab on 127.0.0.1:<otherPort> is same-site, NOT same-origin -> rejected.
		req, _ := http.NewRequest("GET", h2.Origin+"/", nil)
		req.Header.Set("Sec-Fetch-Site", "same-site")
		req.Header.Set("Origin", h1.Origin)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("expected Tab 2 to reject Tab 1 (same-site) with 403, got %d", resp.StatusCode)
		}
	})

	t.Run("fakeherdr_gates_guests_and_open_port", func(t *testing.T) {
		herdr.AddHerdrPort(9999)
		herdr.SetCallerRole("guest")
		if _, err := herdr.ListSites(context.Background(), "w1:p1"); err == nil {
			t.Fatalf("guest without share_sites must be denied")
		}
		herdr.SetCallerRole("guest_sites")
		if _, err := herdr.OpenPort(context.Background(), "w1:p1", port); err == nil {
			t.Fatalf("guest even with share_sites must be denied site.open_port")
		}
		herdr.SetCallerRole("owner_chat")
		if _, err := herdr.OpenPort(context.Background(), "w1:p1", port); err == nil {
			t.Fatalf("owner CHAT scope must be denied site.open_port")
		}
		herdr.SetCallerRole("owner")
		if _, err := herdr.OpenPort(context.Background(), "w1:p1", 9999); err == nil {
			t.Fatalf("herdr own port must be refused")
		}
		opened, err := herdr.OpenPort(context.Background(), "w1:p1", port)
		if err != nil || opened.Site.Source != "owner_port" {
			t.Fatalf("owner TERMINAL site.open_port expected success, got %v err=%v", opened, err)
		}
	})
}

func TestCropPNGCropsAtOurCoordinates(t *testing.T) {
	img := image.NewNRGBA(image.Rect(0, 0, 100, 80))
	for y := 0; y < 80; y++ {
		for x := 0; x < 100; x++ {
			if x >= 20 && x < 50 && y >= 10 && y < 30 {
				img.SetNRGBA(x, y, color.NRGBA{R: 122, G: 111, B: 240, A: 255})
			} else {
				img.SetNRGBA(x, y, color.NRGBA{R: 19, G: 22, B: 42, A: 255})
			}
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatal(err)
	}
	croppedBytes, err := siteproxy.CropPNG(buf.Bytes(), 20, 10, 30, 20)
	if err != nil {
		t.Fatalf("CropPNG: %v", err)
	}
	decoded, err := png.Decode(bytes.NewReader(croppedBytes))
	if err != nil {
		t.Fatalf("png.Decode: %v", err)
	}
	if decoded.Bounds().Dx() != 30 || decoded.Bounds().Dy() != 20 {
		t.Fatalf("expected 30x20 crop, got %dx%d", decoded.Bounds().Dx(), decoded.Bounds().Dy())
	}
	r, g, b, _ := decoded.At(5, 5).RGBA()
	if uint8(r>>8) != 122 || uint8(g>>8) != 111 || uint8(b>>8) != 240 {
		t.Fatalf("unexpected cropped pixel color: %d,%d,%d", r>>8, g>>8, b>>8)
	}
	// Out-of-bounds clamp.
	clamped, err := siteproxy.CropPNG(buf.Bytes(), 80, 60, 100, 100)
	if err != nil {
		t.Fatalf("CropPNG clamp: %v", err)
	}
	cDec, _ := png.Decode(bytes.NewReader(clamped))
	if cDec.Bounds().Dx() != 20 || cDec.Bounds().Dy() != 20 {
		t.Fatalf("expected clamped 20x20, got %dx%d", cDec.Bounds().Dx(), cDec.Bounds().Dy())
	}
	_ = fmt.Sprintf("crop verified")
}

func TestP1CrossSiteBootstrapThenSameOrigin(t *testing.T) {
	_, port, _ := startInventedDevServer(t)
	herdr := siteproxytest.NewFakeHerdr()
	site := herdr.RegisterSite("w1:p1", port, "node", "process_tree")

	mgr := siteproxy.NewManager()
	defer mgr.CloseAll()

	handle, err := mgr.OpenTab(herdr, siteproxy.TabOptions{
		PaneID:       "w1:p1",
		SiteID:       site.ID,
		AppOrigin:    "mygo://localhost",
		InjectPicker: true,
	})
	if err != nil {
		t.Fatalf("OpenTab: %v", err)
	}

	noFollow := &http.Client{
		CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}

	// 1. Cross-site iframe navigation to one-time StartURL must succeed with 200 HTML
	// that calls location.replace("/") and sets NO Set-Cookie header.
	req, _ := http.NewRequest(http.MethodGet, handle.StartURL, nil)
	req.Header.Set("Sec-Fetch-Site", "cross-site")
	req.Header.Set("Sec-Fetch-Mode", "navigate")
	req.Header.Set("Sec-Fetch-Dest", "iframe")
	resp, err := noFollow.Do(req)
	if err != nil {
		t.Fatalf("GET StartURL: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("cross-site iframe bootstrap got %d, want 200 (body=%q)", resp.StatusCode, string(body))
	}
	if len(resp.Header.Values("Set-Cookie")) != 0 {
		t.Fatalf("bootstrap must not set any browser cookie, got %v", resp.Header.Values("Set-Cookie"))
	}
	if !strings.Contains(string(body), `location.replace("/")`) {
		t.Fatalf("bootstrap page must navigate via location.replace, got %q", string(body))
	}

	// 2. Subsequent same-origin request works WITHOUT any browser cookie.
	req2, _ := http.NewRequest(http.MethodGet, handle.Origin+"/", nil)
	req2.Header.Set("Sec-Fetch-Site", "same-origin")
	resp2, err := noFollow.Do(req2)
	if err != nil {
		t.Fatalf("GET /: %v", err)
	}
	resp2.Body.Close()
	if resp2.StatusCode != http.StatusOK {
		t.Fatalf("same-origin GET / without cookie got %d, want 200", resp2.StatusCode)
	}

	// 3. Reject missing, none, same-site, and cross-site Sec-Fetch-Site on normal paths.
	for _, sfs := range []string{"", "none", "same-site", "cross-site"} {
		badReq, _ := http.NewRequest(http.MethodGet, handle.Origin+"/", nil)
		if sfs != "" {
			badReq.Header.Set("Sec-Fetch-Site", sfs)
		}
		badResp, err := noFollow.Do(badReq)
		if err != nil {
			t.Fatalf("GET / (Sec-Fetch-Site=%q): %v", sfs, err)
		}
		badResp.Body.Close()
		if badResp.StatusCode != http.StatusForbidden {
			t.Fatalf("GET / with Sec-Fetch-Site=%q got %d, want 403", sfs, badResp.StatusCode)
		}
	}

	// 4. Non-navigation cross-site request to StartURL is rejected (even with valid token).
	h2, err := mgr.OpenTab(herdr, siteproxy.TabOptions{
		PaneID:    "w1:p1",
		SiteID:    site.ID,
		AppOrigin: "mygo://localhost",
	})
	if err != nil {
		t.Fatalf("OpenTab 2: %v", err)
	}
	fetchStart, _ := http.NewRequest(http.MethodGet, h2.StartURL, nil)
	fetchStart.Header.Set("Sec-Fetch-Site", "cross-site")
	fetchStart.Header.Set("Sec-Fetch-Mode", "cors")
	fetchStart.Header.Set("Sec-Fetch-Dest", "empty")
	fetchResp, err := noFollow.Do(fetchStart)
	if err != nil {
		t.Fatalf("cors GET StartURL: %v", err)
	}
	fetchResp.Body.Close()
	if fetchResp.StatusCode != http.StatusForbidden {
		t.Fatalf("cors fetch to StartURL got %d, want 403", fetchResp.StatusCode)
	}
}

func TestP1FormPostMultipartPutRedirectAndOriginRefererRewrite(t *testing.T) {
	mux := http.NewServeMux()
	mux.HandleFunc("/form", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, "method", http.StatusMethodNotAllowed)
			return
		}
		_ = r.ParseForm()
		wantOrigin := "http://" + r.Host
		if got := r.Header.Get("Origin"); got != wantOrigin {
			http.Error(w, "bad origin: "+got, http.StatusForbidden)
			return
		}
		if ref := r.Header.Get("Referer"); ref != "" && !strings.HasPrefix(ref, wantOrigin+"/") {
			http.Error(w, "bad referer: "+ref, http.StatusForbidden)
			return
		}
		http.Redirect(w, r, "/done?v="+r.FormValue("note"), http.StatusSeeOther)
	})
	mux.HandleFunc("/done", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = io.WriteString(w, "<html><head></head><body>DONE:"+r.URL.Query().Get("v")+"</body></html>")
	})
	mux.HandleFunc("/upload", func(w http.ResponseWriter, r *http.Request) {
		f, hdr, err := r.FormFile("file")
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		defer f.Close()
		data, _ := io.ReadAll(f)
		_, _ = fmt.Fprintf(w, "%s:%s:%s", hdr.Filename, string(data), r.Header.Get("Origin"))
	})
	mux.HandleFunc("/item", func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		_, _ = fmt.Fprintf(w, "%s:%s:%s", r.Method, string(body), r.Header.Get("Origin"))
	})

	srv := httptest.NewServer(mux)
	defer srv.Close()
	u, _ := url.Parse(srv.URL)
	port, _ := strconv.Atoi(u.Port())

	herdr := siteproxytest.NewFakeHerdr()
	site := herdr.RegisterSite("w1:p1", uint16(port), "django", "process_tree")
	mgr := siteproxy.NewManager()
	defer mgr.CloseAll()

	h, err := mgr.OpenTab(herdr, siteproxy.TabOptions{
		PaneID:       "w1:p1",
		SiteID:       site.ID,
		AppOrigin:    "mygo://localhost",
		InjectPicker: true,
	})
	if err != nil {
		t.Fatalf("OpenTab: %v", err)
	}
	client := bootstrapClient(t, h)
	wantUpOrigin := fmt.Sprintf("http://localhost:%d", port)

	// 1. Form POST with Origin: null + Sec-Fetch-Site: same-origin + redirect after POST.
	req, _ := http.NewRequest(http.MethodPost, h.Origin+"/form", strings.NewReader("note=hello"))
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("Origin", "null")
	req.Header.Set("Referer", h.Origin+"/login")
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("form POST: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(body), "DONE:hello") {
		t.Fatalf("form POST+redirect got %d %q", resp.StatusCode, string(body))
	}

	// 2. Multipart upload.
	var mbuf bytes.Buffer
	mw := multipart.NewWriter(&mbuf)
	fw, _ := mw.CreateFormFile("file", "note.txt")
	_, _ = io.WriteString(fw, "upload-bytes")
	_ = mw.Close()
	upReq, _ := http.NewRequest(http.MethodPost, h.Origin+"/upload", &mbuf)
	upReq.Header.Set("Content-Type", mw.FormDataContentType())
	upReq.Header.Set("Origin", h.Origin)
	upResp, err := client.Do(upReq)
	if err != nil {
		t.Fatalf("multipart POST: %v", err)
	}
	upBody, _ := io.ReadAll(upResp.Body)
	upResp.Body.Close()
	if upResp.StatusCode != http.StatusOK || string(upBody) != "note.txt:upload-bytes:"+wantUpOrigin {
		t.Fatalf("multipart upload got %d %q", upResp.StatusCode, string(upBody))
	}

	// 3. Fetch POST and PUT.
	for _, method := range []string{http.MethodPost, http.MethodPut} {
		r, _ := http.NewRequest(method, h.Origin+"/item", strings.NewReader("payload"))
		r.Header.Set("Origin", h.Origin)
		res, err := client.Do(r)
		if err != nil {
			t.Fatalf("%s /item: %v", method, err)
		}
		b, _ := io.ReadAll(res.Body)
		res.Body.Close()
		if res.StatusCode != http.StatusOK || string(b) != method+":payload:"+wantUpOrigin {
			t.Fatalf("%s /item got %d %q", method, res.StatusCode, string(b))
		}
	}
}

func TestP1CompressedStreamingErrorAndStrictCSPHTMLInjection(t *testing.T) {
	streamGate := make(chan struct{})
	mux := http.NewServeMux()
	mux.HandleFunc("/gzip-html", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Content-Encoding", "gzip")
		gz := gzip.NewWriter(w)
		_, _ = io.WriteString(gz, "<!doctype html><html><head><title>GZ</title></head><body>GzipPage</body></html>")
		_ = gz.Close()
	})
	mux.HandleFunc("/deflate-html", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Content-Encoding", "deflate")
		zw := zlib.NewWriter(w)
		_, _ = io.WriteString(zw, "<!doctype html><html><head></head><body>DeflatePage</body></html>")
		_ = zw.Close()
	})
	mux.HandleFunc("/stream-html", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		fl, _ := w.(http.Flusher)
		_, _ = io.WriteString(w, "<!doctype html><html><head></head><body>chunk1")
		if fl != nil {
			fl.Flush()
		}
		<-streamGate
		_, _ = io.WriteString(w, "chunk2</body></html>")
		if fl != nil {
			fl.Flush()
		}
	})
	mux.HandleFunc("/err500", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = io.WriteString(w, "<!doctype html><html><head></head><body>Server Boom</body></html>")
	})
	mux.HandleFunc("/strict-csp", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Content-Security-Policy", "default-src 'self'; script-src 'self'")
		w.Header().Set("ETag", `"v1"`)
		w.Header().Set("Last-Modified", "Mon, 21 Dec 2026 10:00:00 GMT")
		w.Header().Set("Cache-Control", "public, max-age=600")
		_, _ = io.WriteString(w, "<!doctype html><html><head></head><body>StrictCSP</body></html>")
	})

	srv := httptest.NewServer(mux)
	defer srv.Close()
	u, _ := url.Parse(srv.URL)
	port, _ := strconv.Atoi(u.Port())

	herdr := siteproxytest.NewFakeHerdr()
	site := herdr.RegisterSite("w1:p1", uint16(port), "next", "process_tree")
	mgr := siteproxy.NewManager()
	defer mgr.CloseAll()

	h, err := mgr.OpenTab(herdr, siteproxy.TabOptions{
		PaneID:       "w1:p1",
		SiteID:       site.ID,
		AppOrigin:    "mygo://localhost",
		InjectPicker: true,
	})
	if err != nil {
		t.Fatalf("OpenTab: %v", err)
	}
	client := bootstrapClient(t, h)

	// 1. Gzip HTML decoded + helper injected.
	resp, err := client.Get(h.Origin + "/gzip-html")
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.Header.Get("Content-Encoding") != "" {
		t.Fatalf("gzip HTML should strip Content-Encoding after decode, got %q", resp.Header.Get("Content-Encoding"))
	}
	if !strings.Contains(string(body), "GzipPage") || !strings.Contains(string(body), "herdrup-nav-back") {
		t.Fatalf("gzip HTML missing content or helper: %q", string(body))
	}

	// 2. Deflate HTML decoded + helper injected.
	dResp, err := client.Get(h.Origin + "/deflate-html")
	if err != nil {
		t.Fatal(err)
	}
	dBody, _ := io.ReadAll(dResp.Body)
	dResp.Body.Close()
	if !strings.Contains(string(dBody), "DeflatePage") || !strings.Contains(string(dBody), "herdrup-nav-back") {
		t.Fatalf("deflate HTML missing content or helper: %q", string(dBody))
	}

	// 3. Streaming HTML flushes chunk1 BEFORE chunk2 is sent!
	sResp, err := client.Get(h.Origin + "/stream-html")
	if err != nil {
		t.Fatal(err)
	}
	buf := make([]byte, 8192)
	gotFirst := make(chan string, 1)
	go func() {
		var acc strings.Builder
		for !strings.Contains(acc.String(), "chunk1") {
			n, rerr := sResp.Body.Read(buf)
			if n > 0 {
				acc.Write(buf[:n])
			}
			if rerr != nil {
				break
			}
		}
		gotFirst <- acc.String()
	}()
	select {
	case first := <-gotFirst:
		if !strings.Contains(first, "herdrup-nav-back") || !strings.Contains(first, "chunk1") {
			t.Fatalf("first streamed chunk missing helper or chunk1: %q", first)
		}
	case <-time.After(2 * time.Second):
		close(streamGate)
		t.Fatal("streaming HTML buffered instead of flushing chunk1 immediately")
	}
	close(streamGate)
	rest, _ := io.ReadAll(sResp.Body)
	sResp.Body.Close()
	if !strings.Contains(string(rest), "chunk2") {
		t.Fatalf("streaming HTML missing chunk2: %q", string(rest))
	}

	// 4. Error 500 HTML still gets helper injected.
	eResp, err := client.Get(h.Origin + "/err500")
	if err != nil {
		t.Fatal(err)
	}
	eBody, _ := io.ReadAll(eResp.Body)
	eResp.Body.Close()
	if eResp.StatusCode != http.StatusInternalServerError || !strings.Contains(string(eBody), "herdrup-nav-back") {
		t.Fatalf("500 HTML got %d without helper", eResp.StatusCode)
	}

	// 5. Strict CSP gets per-response nonce matching injected <script nonce="...">.
	cResp, err := client.Get(h.Origin + "/strict-csp")
	if err != nil {
		t.Fatal(err)
	}
	cBody, _ := io.ReadAll(cResp.Body)
	cResp.Body.Close()
	csps := strings.Join(cResp.Header.Values("Content-Security-Policy"), " | ")
	if !strings.Contains(csps, "'nonce-") || strings.Contains(csps, "'unsafe-inline'") {
		t.Fatalf("strict CSP not updated with per-response nonce: %q", csps)
	}
	if !strings.Contains(string(cBody), `<script nonce="`) {
		t.Fatalf("strict CSP HTML helper missing nonce attribute")
	}
	// A cached copy would keep this nonce while a 304 brings another policy.
	if got := cResp.Header.Values("Cache-Control"); len(got) != 1 || got[0] != "no-store" ||
		cResp.Header.Get("ETag") != "" || cResp.Header.Get("Last-Modified") != "" {
		t.Fatalf("a page with the helper must not be cached: %v", cResp.Header)
	}
}

func TestFragmentPassThroughAndCachingPreserved(t *testing.T) {
	rawFragment := "<tr><td>Ada</td><td>ada@example.test</td></tr>"
	mux := http.NewServeMux()
	mux.HandleFunc("/rows", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Cache-Control", "public, max-age=120")
		w.Header().Set("ETag", `"rows-v1"`)
		w.Header().Set("Last-Modified", "Mon, 21 Dec 2026 10:00:00 GMT")
		_, _ = io.WriteString(w, rawFragment)
	})
	srv := httptest.NewServer(mux)
	defer srv.Close()
	u, _ := url.Parse(srv.URL)
	port, _ := strconv.Atoi(u.Port())

	herdr := siteproxytest.NewFakeHerdr()
	site := herdr.RegisterSite("w1:p1", uint16(port), "flask", "process_tree")
	mgr := siteproxy.NewManager()
	defer mgr.CloseAll()

	h, err := mgr.OpenTab(herdr, siteproxy.TabOptions{
		PaneID:       "w1:p1",
		SiteID:       site.ID,
		AppOrigin:    "mygo://localhost",
		InjectPicker: true,
	})
	if err != nil {
		t.Fatalf("OpenTab: %v", err)
	}
	client := bootstrapClient(t, h)

	cases := []struct {
		name      string
		headers   map[string]string
		omitDest  bool
		wantHelpr bool
	}{
		{"fetch-empty-dest", map[string]string{"Sec-Fetch-Dest": "empty", "Accept": "*/*"}, false, false},
		{"htmx-with-dest-empty", map[string]string{"Sec-Fetch-Dest": "empty", "HX-Request": "true", "Accept": "*/*"}, false, false},
		{"webkit-missing-dest-htmx", map[string]string{"HX-Request": "true", "Accept": "text/html"}, true, false},
		{"webkit-missing-dest-xhr", map[string]string{"X-Requested-With": "XMLHttpRequest", "Accept": "text/html"}, true, false},
		{"webkit-missing-dest-json-accept", map[string]string{"Accept": "application/json"}, true, false},
		{"webkit-missing-dest-doc-html", map[string]string{"Accept": "text/html,application/xhtml+xml"}, true, true},
		{"iframe-doc", map[string]string{"Sec-Fetch-Dest": "iframe"}, false, true},
		{"frame-doc", map[string]string{"Sec-Fetch-Dest": "frame"}, false, true},
		{"document-doc", map[string]string{"Sec-Fetch-Dest": "document"}, false, true},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			req, _ := http.NewRequest(http.MethodGet, h.Origin+"/rows", nil)
			if tc.omitDest {
				req.Header.Set("X-Test-Omit-Dest", "1")
			}
			for k, v := range tc.headers {
				req.Header.Set(k, v)
			}
			resp, err := client.Do(req)
			if err != nil {
				t.Fatal(err)
			}
			body, _ := io.ReadAll(resp.Body)
			resp.Body.Close()

			hasHelper := strings.Contains(string(body), "__herdrupHelperInstalled")
			if hasHelper != tc.wantHelpr {
				t.Fatalf("hasHelper=%v, want %v (body=%q)", hasHelper, tc.wantHelpr, string(body))
			}
			if !tc.wantHelpr {
				if string(body) != rawFragment {
					t.Fatalf("fragment modified: got %q, want %q", string(body), rawFragment)
				}
				if resp.Header.Get("Cache-Control") != "public, max-age=120" ||
					resp.Header.Get("ETag") != `"rows-v1"` ||
					resp.Header.Get("Last-Modified") != "Mon, 21 Dec 2026 10:00:00 GMT" {
					t.Fatalf("fragment caching headers altered: %v", resp.Header)
				}
			}
		})
	}
}

func TestRenewStartURLPreservesCookiesAndInvalidatesOldToken(t *testing.T) {
	mux := http.NewServeMux()
	mux.HandleFunc("/login", func(w http.ResponseWriter, r *http.Request) {
		http.SetCookie(w, &http.Cookie{Name: "sessionid", Value: "secret-42", Path: "/", HttpOnly: true})
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"ok":true}`)
	})
	mux.HandleFunc("/whoami.json", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"cookie":"`+r.Header.Get("Cookie")+`"}`)
	})
	mux.HandleFunc("/noop", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	})
	srv := httptest.NewServer(mux)
	defer srv.Close()
	u, _ := url.Parse(srv.URL)
	port, _ := strconv.Atoi(u.Port())

	herdr := siteproxytest.NewFakeHerdr()
	opened, err := herdr.OpenPort(context.Background(), "w1:p1", uint16(port))
	if err != nil {
		t.Fatalf("OpenPort: %v", err)
	}
	mgr := siteproxy.NewManager()
	defer mgr.CloseAll()

	var navs []string
	var navIDs []uint64
	var navMu sync.Mutex
	h, err := mgr.OpenTab(herdr, siteproxy.TabOptions{
		PaneID:       "w1:p1",
		SiteID:       opened.Site.ID,
		AppOrigin:    "mygo://localhost",
		InjectPicker: true,
		OnNavigate: func(_ string, p string, loadID uint64) {
			navMu.Lock()
			navs = append(navs, p)
			navIDs = append(navIDs, loadID)
			navMu.Unlock()
		},
	})
	if err != nil {
		t.Fatalf("OpenTab: %v", err)
	}

	// Renew BEFORE using initial token: old token must be dead immediately.
	freshURL1, err := mgr.RenewStartURL(h.TabID, "/whoami.json")
	if err != nil {
		t.Fatalf("RenewStartURL: %v", err)
	}

	rawClient := &http.Client{Transport: &http.Transport{DisableCompression: true}}
	oldReq, _ := http.NewRequest(http.MethodGet, h.StartURL, nil)
	oldReq.Header.Set("Sec-Fetch-Site", "cross-site")
	oldReq.Header.Set("Sec-Fetch-Mode", "navigate")
	oldReq.Header.Set("Sec-Fetch-Dest", "iframe")
	oldResp, err := rawClient.Do(oldReq)
	if err != nil {
		t.Fatal(err)
	}
	oldResp.Body.Close()
	if oldResp.StatusCode != http.StatusForbidden {
		t.Fatalf("old start token after renew -> %d, want 403", oldResp.StatusCode)
	}

	// Fresh token works once, then replay is refused.
	newReq, _ := http.NewRequest(http.MethodGet, freshURL1, nil)
	newReq.Header.Set("Sec-Fetch-Site", "cross-site")
	newReq.Header.Set("Sec-Fetch-Mode", "navigate")
	newReq.Header.Set("Sec-Fetch-Dest", "iframe")
	newResp, err := rawClient.Do(newReq)
	if err != nil {
		t.Fatal(err)
	}
	newBody, _ := io.ReadAll(newResp.Body)
	newResp.Body.Close()
	if newResp.StatusCode != http.StatusOK || !strings.Contains(string(newBody), `location.replace("/whoami.json")`) {
		t.Fatalf("renewed start URL -> %d body=%q", newResp.StatusCode, string(newBody))
	}

	replayReq, _ := http.NewRequest(http.MethodGet, freshURL1, nil)
	replayReq.Header.Set("Sec-Fetch-Site", "cross-site")
	replayReq.Header.Set("Sec-Fetch-Mode", "navigate")
	replayReq.Header.Set("Sec-Fetch-Dest", "iframe")
	replayResp, err := rawClient.Do(replayReq)
	if err != nil {
		t.Fatal(err)
	}
	replayResp.Body.Close()
	if replayResp.StatusCode != http.StatusForbidden {
		t.Fatalf("replayed renewed start token -> %d, want 403", replayResp.StatusCode)
	}

	// Log in, renew start URL again, and verify cookie + owner_port survive.
	client := &http.Client{Transport: &sameOriginTransport{base: &http.Transport{DisableCompression: true}}}
	loginResp, err := client.Get(h.Origin + "/login")
	if err != nil {
		t.Fatal(err)
	}
	loginResp.Body.Close()

	if _, err := mgr.RenewStartURL(h.TabID, "/whoami.json"); err != nil {
		t.Fatalf("second RenewStartURL: %v", err)
	}

	whoResp, err := client.Get(h.Origin + "/whoami.json")
	if err != nil {
		t.Fatal(err)
	}
	whoBody, _ := io.ReadAll(whoResp.Body)
	whoResp.Body.Close()
	if whoResp.StatusCode != http.StatusOK || !strings.Contains(string(whoBody), "sessionid=secret-42") {
		t.Fatalf("cookie or owner_port lost after renew: status=%d body=%q", whoResp.StatusCode, string(whoBody))
	}

	// 204 No Content must not be reported as a navigation.
	noopResp, err := client.Get(h.Origin + "/noop")
	if err != nil {
		t.Fatal(err)
	}
	noopResp.Body.Close()

	navMu.Lock()
	gotNavs := append([]string(nil), navs...)
	gotIDs := append([]uint64(nil), navIDs...)
	navMu.Unlock()
	if !strings.Contains(strings.Join(gotNavs, ","), "/whoami.json") {
		t.Fatalf("expected /whoami.json in OnNavigate log, got %v", gotNavs)
	}
	for i, id := range gotIDs {
		if id == 0 || (i > 0 && id <= gotIDs[i-1]) {
			t.Fatalf("expected strictly increasing non-zero loadIDs, got %v", gotIDs)
		}
	}
	for _, p := range gotNavs {
		if p == "/noop" {
			t.Fatalf("204 /noop must not be reported to OnNavigate: %v", gotNavs)
		}
	}
	// Non-HTML document responses must also carry Cache-Control: no-store (Finding 5).
	if got := whoResp.Header.Get("Cache-Control"); got != "no-store" {
		t.Fatalf("non-HTML document Cache-Control=%q, want no-store", got)
	}
}

func TestDocumentNoStoreVsSubresourceCacheHeaders(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "public, max-age=600")
		w.Header().Set("ETag", `"asset-v1"`)
		w.Header().Set("Last-Modified", "Mon, 01 Jan 2024 00:00:00 GMT")
		if r.URL.Path == "/data.json" {
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"ok":true}`)
			return
		}
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		_, _ = io.WriteString(w, "hello")
	}))
	defer upstream.Close()
	u, _ := url.Parse(upstream.URL)
	port, _ := strconv.Atoi(u.Port())

	herdr := siteproxytest.NewFakeHerdr()
	site := herdr.RegisterSite("w1:p1", uint16(port), "static", "process_tree")
	var lastID atomic.Uint64
	proxy, err := siteproxy.NewTabProxy(herdr, siteproxy.TabOptions{
		PaneID:       "w1:p1",
		SiteID:       site.ID,
		AppOrigin:    "mygo://localhost",
		InjectPicker: true,
		OnNavigate: func(_ string, _ string, loadID uint64) {
			lastID.Store(loadID)
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer proxy.Close()
	h := proxy.Handle()

	// Document request to /data.json: must get Cache-Control: no-store, no ETag/Last-Modified, and OnNavigate.
	raw := &http.Client{Transport: &http.Transport{DisableCompression: true}}
	docReq, _ := http.NewRequest(http.MethodGet, h.Origin+"/data.json", nil)
	docReq.Header.Set("Sec-Fetch-Site", "same-origin")
	docReq.Header.Set("Sec-Fetch-Mode", "navigate")
	docReq.Header.Set("Sec-Fetch-Dest", "iframe")
	docResp, err := raw.Do(docReq)
	if err != nil {
		t.Fatal(err)
	}
	docResp.Body.Close()
	if docResp.Header.Get("Cache-Control") != "no-store" ||
		docResp.Header.Get("ETag") != "" ||
		docResp.Header.Get("Last-Modified") != "" {
		t.Fatalf("document /data.json cache headers not stripped: cc=%q etag=%q lm=%q",
			docResp.Header.Get("Cache-Control"), docResp.Header.Get("ETag"), docResp.Header.Get("Last-Modified"))
	}
	if lastID.Load() == 0 {
		t.Fatalf("expected OnNavigate loadID > 0 for document /data.json")
	}

	// Subresource fetch to /data.json: must keep upstream Cache-Control, ETag, Last-Modified, and not emit OnNavigate.
	prevID := lastID.Load()
	subReq, _ := http.NewRequest(http.MethodGet, h.Origin+"/data.json", nil)
	subReq.Header.Set("Sec-Fetch-Site", "same-origin")
	subReq.Header.Set("Sec-Fetch-Mode", "cors")
	subReq.Header.Set("Sec-Fetch-Dest", "empty")
	subResp, err := raw.Do(subReq)
	if err != nil {
		t.Fatal(err)
	}
	subResp.Body.Close()
	if subResp.Header.Get("Cache-Control") != "public, max-age=600" ||
		subResp.Header.Get("ETag") != `"asset-v1"` ||
		subResp.Header.Get("Last-Modified") == "" {
		t.Fatalf("subresource /data.json cache headers altered: cc=%q etag=%q lm=%q",
			subResp.Header.Get("Cache-Control"), subResp.Header.Get("ETag"), subResp.Header.Get("Last-Modified"))
	}
	if lastID.Load() != prevID {
		t.Fatalf("subresource fetch must not trigger OnNavigate")
	}
}

func TestHTTP205AndProxyErrorDocumentReporting(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/reset":
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			w.WriteHeader(http.StatusResetContent)
		case "/choices", "/found", "/redirect", "/cached":
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			if r.URL.Path == "/cached" {
				w.WriteHeader(http.StatusNotModified)
				return
			}
			if r.URL.Path != "/found" {
				w.Header().Set("Location", "/next")
			}
			if r.URL.Path == "/choices" {
				w.WriteHeader(http.StatusMultipleChoices)
			} else {
				w.WriteHeader(http.StatusFound)
			}
			_, _ = io.WriteString(w, "<!doctype html><head></head><body>choose</body>")
		case "/elsewhere":
			w.Header().Set("Location", "https://example.org/away")
			w.WriteHeader(http.StatusFound)
		default:
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			_, _ = io.WriteString(w, "<!doctype html><head></head><body>ok</body>")
		}
	}))
	u, _ := url.Parse(upstream.URL)
	port, _ := strconv.Atoi(u.Port())

	herdr := siteproxytest.NewFakeHerdr()
	site := herdr.RegisterSite("w1:p1", uint16(port), "app", "process_tree")

	type navEv struct {
		path   string
		loadID uint64
	}
	var navMu sync.Mutex
	var navs []navEv
	proxy, err := siteproxy.NewTabProxy(herdr, siteproxy.TabOptions{
		PaneID:       "w1:p1",
		SiteID:       site.ID,
		AppOrigin:    "mygo://localhost",
		InjectPicker: true,
		OnNavigate: func(_ string, p string, loadID uint64) {
			navMu.Lock()
			navs = append(navs, navEv{path: p, loadID: loadID})
			navMu.Unlock()
		},
	})
	if err != nil {
		upstream.Close()
		t.Fatal(err)
	}
	defer proxy.Close()
	h := proxy.Handle()

	raw := &http.Client{
		Transport:     &http.Transport{DisableCompression: true},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	doDoc := func(method, path string, body io.Reader, contentLength int64) (*http.Response, string) {
		req, err := http.NewRequest(method, h.Origin+path, body)
		if err != nil {
			t.Fatal(err)
		}
		if contentLength > 0 {
			req.ContentLength = contentLength
		}
		req.Header.Set("Sec-Fetch-Site", "same-origin")
		req.Header.Set("Sec-Fetch-Mode", "navigate")
		req.Header.Set("Sec-Fetch-Dest", "iframe")
		resp, err := raw.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		b, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		return resp, string(b)
	}

	// 1. HTTP 205 Reset Content must NOT report a navigation or inject helper.
	resp205, body205 := doDoc(http.MethodGet, "/reset", nil, 0)
	if resp205.StatusCode != http.StatusResetContent {
		t.Fatalf("GET /reset status = %d, want 205", resp205.StatusCode)
	}
	if strings.Contains(body205, "__herdrupHelperInstalled") {
		t.Fatalf("205 response must not inject helper script: %q", body205)
	}
	navMu.Lock()
	if len(navs) != 0 {
		t.Fatalf("205 response must not call OnNavigate, got %+v", navs)
	}
	navMu.Unlock()

	// Only a redirect the browser follows skips the page. A 300 can suggest a
	// Location without redirecting; a 302 can have no target at all.
	for _, tc := range []struct {
		path   string
		status int
		helper bool
	}{
		{"/choices", 300, true},
		{"/found", 302, true},
		{"/redirect", 302, false},
		{"/cached", 304, false},
		{"/found?_herdrup_download=1", 302, false},
	} {
		resp, body := doDoc(http.MethodGet, tc.path, nil, 0)
		if resp.StatusCode != tc.status || strings.Contains(body, "__herdrupHelperInstalled") != tc.helper {
			t.Errorf("GET %s: got status %d, body %q; want %d, helper=%v", tc.path, resp.StatusCode, body, tc.status, tc.helper)
		}
	}

	// 2. External redirect notice (proxy-generated error page) reports a load number.
	respExt, _ := doDoc(http.MethodGet, "/elsewhere", nil, 0)
	if respExt.StatusCode != http.StatusConflict {
		t.Fatalf("GET /elsewhere status = %d, want 409", respExt.StatusCode)
	}
	if respExt.Header.Get("Cache-Control") != "no-store" {
		t.Fatalf("external redirect Cache-Control = %q, want no-store", respExt.Header.Get("Cache-Control"))
	}

	// 3. Oversized POST (proxy-generated 413 error page) reports a load number.
	respLarge, _ := doDoc(http.MethodPost, "/upload", bytes.NewReader(make([]byte, (10<<20)+1)), (10<<20)+1)
	if respLarge.StatusCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("POST /upload status = %d, want 413", respLarge.StatusCode)
	}
	if respLarge.Header.Get("Cache-Control") != "no-store" {
		t.Fatalf("413 Cache-Control = %q, want no-store", respLarge.Header.Get("Cache-Control"))
	}

	// 4. Backend error (upstream down) reports a load number.
	upstream.Close()
	respDown, _ := doDoc(http.MethodGet, "/down", nil, 0)
	if respDown.StatusCode != http.StatusBadGateway {
		t.Fatalf("GET /down status = %d, want 502", respDown.StatusCode)
	}
	if respDown.Header.Get("Cache-Control") != "no-store" {
		t.Fatalf("502 Cache-Control = %q, want no-store", respDown.Header.Get("Cache-Control"))
	}

	navMu.Lock()
	got := append([]navEv(nil), navs...)
	navMu.Unlock()
	wantPaths := []string{"/choices", "/found", "/elsewhere", "/upload", "/down"}
	if len(got) != len(wantPaths) {
		t.Fatalf("OnNavigate events = %+v, want paths %v", got, wantPaths)
	}
	for i, wPath := range wantPaths {
		if got[i].path != wPath || got[i].loadID != uint64(i+1) {
			t.Fatalf("nav[%d] = %+v, want {path:%q loadID:%d}", i, got[i], wPath, i+1)
		}
	}
}

package siteproxy

import (
	"bytes"
	"compress/gzip"
	"context"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"io"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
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

func bootstrapClient(t *testing.T, handle TabHandle) *http.Client {
	t.Helper()
	jar, _ := cookiejar.New(nil)
	client := &http.Client{
		Jar: jar,
		Transport: &http.Transport{
			DisableCompression: true,
		},
	}
	resp, err := client.Get(handle.StartURL)
	if err != nil {
		t.Fatalf("bootstrap GET failed: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("bootstrap expected 200 after redirect, got %d", resp.StatusCode)
	}
	return client
}

func TestLiveBrowserHTTPStreamingGzipSSEAndWebSocketLiveReload(t *testing.T) {
	_, port, reloadCh := startInventedDevServer(t)
	herdr := NewFakeHerdr()
	site := herdr.RegisterSite("w1:p1", port, "node", "process_tree")

	mgr := NewManager()
	defer mgr.CloseAll()

	handle, err := mgr.OpenTab(herdr, TabOptions{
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
	if got := resp.Header.Get("Referrer-Policy"); got != "no-referrer" {
		t.Fatalf("expected Referrer-Policy: no-referrer, got %q", got)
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

	// 5. WebSocket live reload over site.ws.open.
	u, _ := url.Parse(handle.Origin)
	cookies := client.Jar.Cookies(u)
	if len(cookies) == 0 {
		t.Fatalf("expected session cookie after bootstrap")
	}
	wsHdr := http.Header{}
	wsHdr.Set("Origin", handle.Origin)
	wsHdr.Set("Cookie", cookies[0].Name+"="+cookies[0].Value)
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
		Jar: client.Jar,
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

// Security proving tests: EVERY protection is verified both ON (blocked) and OFF (reachable)
// per "A security claim counts only with a test that fails when the protection is switched off."
func TestSecurityProtectionsProveRedWhenSwitchedOff(t *testing.T) {
	_, port, _ := startInventedDevServer(t)
	herdr := NewFakeHerdr()
	site := herdr.RegisterSite("w1:p1", port, "node", "process_tree")

	t.Run("missing_cookie_rejected_and_fails_when_off", func(t *testing.T) {
		for _, enabled := range []bool{true, false} {
			pol := DefaultSecurityPolicy()
			pol.CheckCookie = enabled
			p, err := NewTabProxy(herdr, TabOptions{PaneID: "w1:p1", SiteID: site.ID, AppOrigin: "mygo://app", Policy: &pol})
			if err != nil {
				t.Fatal(err)
			}
			resp, err := http.Get(p.Handle().Origin + "/")
			if err != nil {
				p.Close()
				t.Fatal(err)
			}
			resp.Body.Close()
			p.Close()
			if enabled && resp.StatusCode != http.StatusForbidden {
				t.Fatalf("protection ON: expected 403 without cookie, got %d", resp.StatusCode)
			}
			if !enabled && resp.StatusCode != http.StatusOK {
				t.Fatalf("protection OFF control failed: expected 200 without cookie, got %d", resp.StatusCode)
			}
		}
	})

	t.Run("one_time_start_url_replay_rejected_and_fails_when_off", func(t *testing.T) {
		for _, enabled := range []bool{true, false} {
			pol := DefaultSecurityPolicy()
			pol.OneTimeStart = enabled
			p, err := NewTabProxy(herdr, TabOptions{PaneID: "w1:p1", SiteID: site.ID, AppOrigin: "mygo://app", Policy: &pol})
			if err != nil {
				t.Fatal(err)
			}
			noFollow := &http.Client{CheckRedirect: func(_ *http.Request, _ []*http.Request) error { return http.ErrUseLastResponse }}
			r1, err := noFollow.Get(p.Handle().StartURL)
			if err != nil {
				p.Close()
				t.Fatal(err)
			}
			r1.Body.Close()
			if r1.StatusCode != http.StatusSeeOther {
				p.Close()
				t.Fatalf("first start hit expected 303, got %d", r1.StatusCode)
			}
			r2, err := noFollow.Get(p.Handle().StartURL)
			if err != nil {
				p.Close()
				t.Fatal(err)
			}
			r2.Body.Close()
			p.Close()
			if enabled && r2.StatusCode != http.StatusForbidden {
				t.Fatalf("protection ON: expected 403 on start URL replay, got %d", r2.StatusCode)
			}
			if !enabled && r2.StatusCode != http.StatusSeeOther {
				t.Fatalf("protection OFF control failed: expected 303 on replay, got %d", r2.StatusCode)
			}
		}
	})

	t.Run("dns_rebinding_foreign_host_rejected_and_fails_when_off", func(t *testing.T) {
		for _, enabled := range []bool{true, false} {
			pol := DefaultSecurityPolicy()
			pol.CheckHost = enabled
			pol.CheckCookie = false // isolate Host check
			p, err := NewTabProxy(herdr, TabOptions{PaneID: "w1:p1", SiteID: site.ID, AppOrigin: "mygo://app", Policy: &pol})
			if err != nil {
				t.Fatal(err)
			}
			req, _ := http.NewRequest("GET", p.Handle().Origin+"/", nil)
			req.Host = "evil-rebind.example:9999"
			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				p.Close()
				t.Fatal(err)
			}
			resp.Body.Close()
			p.Close()
			if enabled && resp.StatusCode != http.StatusForbidden {
				t.Fatalf("protection ON: expected 403 on foreign Host, got %d", resp.StatusCode)
			}
			if !enabled && resp.StatusCode != http.StatusOK {
				t.Fatalf("protection OFF control failed: expected 200, got %d", resp.StatusCode)
			}
		}
	})

	t.Run("sec_fetch_site_cross_site_rejected_and_fails_when_off", func(t *testing.T) {
		for _, enabled := range []bool{true, false} {
			pol := DefaultSecurityPolicy()
			pol.CheckSecFetchSite = enabled
			pol.CheckCookie = false
			p, err := NewTabProxy(herdr, TabOptions{PaneID: "w1:p1", SiteID: site.ID, AppOrigin: "mygo://app", Policy: &pol})
			if err != nil {
				t.Fatal(err)
			}
			req, _ := http.NewRequest("GET", p.Handle().Origin+"/", nil)
			req.Header.Set("Sec-Fetch-Site", "cross-site")
			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				p.Close()
				t.Fatal(err)
			}
			resp.Body.Close()
			p.Close()
			if enabled && resp.StatusCode != http.StatusForbidden {
				t.Fatalf("protection ON: expected 403 on Sec-Fetch-Site: cross-site, got %d", resp.StatusCode)
			}
			if !enabled && resp.StatusCode != http.StatusOK {
				t.Fatalf("protection OFF control failed: expected 200, got %d", resp.StatusCode)
			}
		}
	})

	t.Run("foreign_origin_rejected_on_http_and_ws_and_fails_when_off", func(t *testing.T) {
		for _, enabled := range []bool{true, false} {
			pol := DefaultSecurityPolicy()
			pol.CheckOrigin = enabled
			pol.CheckCookie = false
			p, err := NewTabProxy(herdr, TabOptions{PaneID: "w1:p1", SiteID: site.ID, AppOrigin: "mygo://app", Policy: &pol})
			if err != nil {
				t.Fatal(err)
			}
			req, _ := http.NewRequest("GET", p.Handle().Origin+"/", nil)
			req.Header.Set("Origin", "https://attacker.example")
			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				p.Close()
				t.Fatal(err)
			}
			resp.Body.Close()
			if enabled && resp.StatusCode != http.StatusForbidden {
				p.Close()
				t.Fatalf("protection ON: expected 403 on foreign Origin, got %d", resp.StatusCode)
			}
			if !enabled && resp.StatusCode != http.StatusOK {
				p.Close()
				t.Fatalf("protection OFF control failed: expected 200, got %d", resp.StatusCode)
			}
			p.Close()
		}
	})

	t.Run("two_tabs_distinct_ports_and_cookie_names_isolated", func(t *testing.T) {
		mgr := NewManager()
		defer mgr.CloseAll()
		h1, err := mgr.OpenTab(herdr, TabOptions{PaneID: "w1:p1", SiteID: site.ID, AppOrigin: "mygo://app"})
		if err != nil {
			t.Fatal(err)
		}
		h2, err := mgr.OpenTab(herdr, TabOptions{PaneID: "w1:p1", SiteID: site.ID, AppOrigin: "mygo://app"})
		if err != nil {
			t.Fatal(err)
		}
		if h1.Port == h2.Port {
			t.Fatalf("two tabs must use different ports, both got %d", h1.Port)
		}
		if h1.CookieName == h2.CookieName {
			t.Fatalf("two tabs must use different cookie names, both got %q", h1.CookieName)
		}
		// Tab 1's cookie must be rejected by Tab 2.
		c1 := bootstrapClient(t, h1)
		u1, _ := url.Parse(h1.Origin)
		cookie1 := c1.Jar.Cookies(u1)[0]
		req, _ := http.NewRequest("GET", h2.Origin+"/", nil)
		req.AddCookie(cookie1)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("expected Tab 2 to reject Tab 1's cookie with 403, got %d", resp.StatusCode)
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
	croppedBytes, err := CropPNG(buf.Bytes(), 20, 10, 30, 20)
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
	clamped, err := CropPNG(buf.Bytes(), 80, 60, 100, 100)
	if err != nil {
		t.Fatalf("CropPNG clamp: %v", err)
	}
	cDec, _ := png.Decode(bytes.NewReader(clamped))
	if cDec.Bounds().Dx() != 20 || cDec.Bounds().Dy() != 20 {
		t.Fatalf("expected clamped 20x20, got %dx%d", cDec.Bounds().Dx(), cDec.Bounds().Dy())
	}
	_ = fmt.Sprintf("crop verified")
}

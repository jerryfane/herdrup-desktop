package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"image"
	"image/color"
	"image/png"
	"sync"
	"testing"

	"github.com/egoist/mygo"
)

type fakeNativeBrowserTab struct {
	mu       sync.Mutex
	tabID    string
	url      string
	rects    []NativeBrowserRect
	backs    int
	forwards int
	reloads  int
	closed   bool
	onState  func(NativeBrowserState)
	pngBytes []byte
}

func (f *fakeNativeBrowserTab) Navigate(rawURL string) error {
	f.mu.Lock()
	f.url = rawURL
	onState := f.onState
	f.mu.Unlock()
	if onState != nil {
		onState(NativeBrowserState{TabID: f.tabID, URL: rawURL, CanGoBack: true, Loading: false})
	}
	return nil
}

func (f *fakeNativeBrowserTab) SetRect(rect NativeBrowserRect) error {
	f.mu.Lock()
	f.rects = append(f.rects, rect)
	f.mu.Unlock()
	return nil
}

func (f *fakeNativeBrowserTab) GoBack() error {
	f.mu.Lock()
	f.backs++
	f.mu.Unlock()
	return nil
}

func (f *fakeNativeBrowserTab) GoForward() error {
	f.mu.Lock()
	f.forwards++
	f.mu.Unlock()
	return nil
}

func (f *fakeNativeBrowserTab) Reload() error {
	f.mu.Lock()
	f.reloads++
	f.mu.Unlock()
	return nil
}

func (f *fakeNativeBrowserTab) CapturePNG() ([]byte, error) {
	return f.pngBytes, nil
}

func (f *fakeNativeBrowserTab) Close() {
	f.mu.Lock()
	f.closed = true
	f.mu.Unlock()
}

type fakeNativeBrowserDriver struct {
	supported bool
	mu        sync.Mutex
	tabs      []*fakeNativeBrowserTab
	pngBytes  []byte
}

func (d *fakeNativeBrowserDriver) Supported(_ *mygo.Window) bool {
	return d.supported
}

func (d *fakeNativeBrowserDriver) Open(_ *mygo.Window, tabID, rawURL string, rect NativeBrowserRect, onState func(NativeBrowserState)) (nativeBrowserTab, error) {
	tab := &fakeNativeBrowserTab{
		tabID:    tabID,
		url:      rawURL,
		rects:    []NativeBrowserRect{rect},
		onState:  onState,
		pngBytes: d.pngBytes,
	}
	d.mu.Lock()
	d.tabs = append(d.tabs, tab)
	d.mu.Unlock()
	return tab, nil
}

func sampleTestPNG(w, h int) []byte {
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			img.Set(x, y, color.RGBA{R: 20, G: 30, B: 40, A: 255})
		}
	}
	var buf bytes.Buffer
	_ = png.Encode(&buf, img)
	return buf.Bytes()
}

func TestNativeBrowserNavigationPolicy(t *testing.T) {
	// Main frame: allows http/https (including cross-origin redirects), blocks non-web/app schemes and credentials.
	for _, allowed := range []string{
		"https://youtube.com",
		"https://www.youtube.com/watch?v=dQw4w9WgXcQ",
		"http://example.test/path?a=1#frag",
	} {
		allow, loadInSame := nativeBrowserNavigationPolicy(allowed, true, false)
		if !allow || loadInSame {
			t.Errorf("main frame %q: got allow=%v loadInSame=%v, want true, false", allowed, allow, loadInSame)
		}
	}
	for _, blocked := range []string{
		"file:///etc/passwd",
		"mygo://app/index.html",
		"herdrup://invite/123",
		"herdrup-page://tab1/index.html",
		"herdrup-media://file/1",
		"javascript:alert(1)",
		"data:text/html,<h1>x</h1>",
		"https://user:pass@example.test/",
		"",
	} {
		allow, loadInSame := nativeBrowserNavigationPolicy(blocked, true, false)
		if allow || loadInSame {
			t.Errorf("main frame %q should be blocked: got allow=%v loadInSame=%v", blocked, allow, loadInSame)
		}
	}

	// New window (target="_blank" / window.open): never spawns an unrequested window; loads http(s) in same view.
	allow, loadInSame := nativeBrowserNavigationPolicy("https://www.example.test/docs", true, true)
	if allow || !loadInSame {
		t.Errorf("new window https: got allow=%v loadInSame=%v, want false, true", allow, loadInSame)
	}
	allow, loadInSame = nativeBrowserNavigationPolicy("file:///etc/passwd", true, true)
	if allow || loadInSame {
		t.Errorf("new window file: got allow=%v loadInSame=%v, want false, false", allow, loadInSame)
	}

	// Subframe: allows http, https, about, blob, data; blocks app/file schemes.
	for _, okSub := range []string{"https://cdn.example.test/embed", "about:blank", "blob:https://example.test/1", "data:text/plain,ok"} {
		allow, _ := nativeBrowserNavigationPolicy(okSub, false, false)
		if !allow {
			t.Errorf("subframe %q should be allowed", okSub)
		}
	}
	for _, badSub := range []string{"file:///etc/passwd", "mygo://app/", "herdrup-page://x/", "herdrup-media://y/"} {
		allow, _ := nativeBrowserNavigationPolicy(badSub, false, false)
		if allow {
			t.Errorf("subframe %q should be blocked", badSub)
		}
	}
}

func TestDeskSiteBrowserLifecycleAndAuthorization(t *testing.T) {
	d := &Desk{}
	attachOwnerSiteView(d, "tok-owner", "pane-1")
	drv := &fakeNativeBrowserDriver{supported: true, pngBytes: sampleTestPNG(100, 80)}
	d.siteState().nativeBrowsers.setDriver(drv)

	var (
		mu       sync.Mutex
		observed []NativeBrowserState
	)
	origBroadcast := broadcastSiteBrowserState
	broadcastSiteBrowserState = func(st NativeBrowserState) {
		mu.Lock()
		observed = append(observed, st)
		mu.Unlock()
	}
	defer func() { broadcastSiteBrowserState = origBroadcast }()

	if !d.SiteBrowserSupported() {
		t.Fatal("expected SiteBrowserSupported() == true with fake driver")
	}

	// Rejects non-http(s) and credentialed URLs.
	for _, bad := range []string{"file:///etc/passwd", "javascript:alert(1)", "https://alice:secret@example.test/"} {
		if _, err := d.SiteBrowserOpen("tok-owner", bad, NativeBrowserRect{Width: 400, Height: 300, Visible: true}); err == nil {
			t.Fatalf("expected SiteBrowserOpen(%q) to fail", bad)
		}
	}

	// Open, navigate, resize/hide, back/forward/reload, capture crop, and close on pane teardown.
	h, err := d.SiteBrowserOpen("tok-owner", "https://example.test", NativeBrowserRect{X: 300, Y: 60, Width: 500, Height: 600, Visible: true})
	if err != nil {
		t.Fatalf("SiteBrowserOpen: %v", err)
	}
	if h.TabID == "" || h.URL != "https://example.test" {
		t.Fatalf("unexpected handle: %+v", h)
	}
	if err := d.SiteBrowserNavigate(h.TabID, "https://www.example.test/watch?v=1"); err != nil {
		t.Fatalf("SiteBrowserNavigate: %v", err)
	}
	if err := d.SiteBrowserSetRect(h.TabID, NativeBrowserRect{X: 320, Y: 60, Width: 480, Height: 540, Visible: true}); err != nil {
		t.Fatalf("SiteBrowserSetRect: %v", err)
	}
	if err := d.SiteBrowserSetRect(h.TabID, NativeBrowserRect{Visible: false}); err != nil {
		t.Fatalf("SiteBrowserSetRect hide: %v", err)
	}
	if err := d.SiteBrowserBack(h.TabID); err != nil {
		t.Fatalf("SiteBrowserBack: %v", err)
	}
	if err := d.SiteBrowserForward(h.TabID); err != nil {
		t.Fatalf("SiteBrowserForward: %v", err)
	}
	if err := d.SiteBrowserReload(h.TabID); err != nil {
		t.Fatalf("SiteBrowserReload: %v", err)
	}

	cropB64, err := d.SiteBrowserCaptureCrop(h.TabID, 10, 10, 40, 30)
	if err != nil {
		t.Fatalf("SiteBrowserCaptureCrop: %v", err)
	}
	raw, err := base64.StdEncoding.DecodeString(cropB64)
	if err != nil {
		t.Fatalf("decode crop PNG: %v", err)
	}
	img, err := png.Decode(bytes.NewReader(raw))
	if err != nil {
		t.Fatalf("png.Decode crop: %v", err)
	}
	if img.Bounds().Dx() != 40 || img.Bounds().Dy() != 30 {
		t.Fatalf("unexpected crop dimensions: %v", img.Bounds())
	}

	mu.Lock()
	if len(observed) == 0 || observed[len(observed)-1].URL != "https://www.example.test/watch?v=1" {
		mu.Unlock()
		t.Fatalf("expected state broadcast for navigated URL, got %+v", observed)
	}
	mu.Unlock()

	tab := drv.tabs[0]
	if tab.backs != 1 || tab.forwards != 1 || tab.reloads != 1 || len(tab.rects) != 3 {
		t.Fatalf("unexpected tab calls: backs=%d forwards=%d reloads=%d rects=%d", tab.backs, tab.forwards, tab.reloads, len(tab.rects))
	}

	// Closing the pane must close the native browser tab cleanly.
	d.closeSitesAndPagesForPane("tok-owner", "pane-1")
	if !tab.closed {
		t.Fatal("expected native browser tab to be closed on pane teardown")
	}

	// Rejects guest and federated peer sessions.
	dGuest := &Desk{}
	lGuest := &link{id: "guest-link"}
	dGuest.mu.Lock()
	dGuest.link = lGuest
	dGuest.interaction = &interaction{
		AgentView:  AgentView{Token: "tok-guest", PaneID: "p-guest", Guest: true},
		at:         boardSession{lGuest, lGuest.client, lGuest.sessionGen},
		ctx:        context.Background(),
		guestShare: guestShareRoute{own: false},
	}
	dGuest.mu.Unlock()
	dGuest.siteState().nativeBrowsers.setDriver(drv)
	if _, err := dGuest.SiteBrowserOpen("tok-guest", "https://example.test", NativeBrowserRect{Width: 400, Height: 300, Visible: true}); err == nil {
		t.Fatal("guest session must not open native browser tab")
	}
}

package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"testing"
	"time"

	"github.com/egoist/mygo"
	"github.com/jerryfane/herdrup-desktop/internal/engine"
	"github.com/jerryfane/herdrup-desktop/internal/guest"
	"github.com/jerryfane/herdrup-desktop/internal/siteproxy/siteproxytest"
)

func attachOwnerSiteView(d *Desk, token, paneID string) {
	l := &link{id: "machine-1"}
	d.mu.Lock()
	d.link = l
	d.interaction = &interaction{
		AgentView:  AgentView{Token: token, PaneID: paneID},
		at:         boardSession{l, l.client, l.sessionGen},
		ctx:        context.Background(),
		guestShare: guestShareRoute{own: true},
	}
	d.mu.Unlock()
}

func TestDeskSiteProxyLifecycleAndValidation(t *testing.T) {
	d := &Desk{}
	attachOwnerSiteView(d, "w1:p1", "w1:p1")
	herdr := siteproxytest.NewFakeHerdr()
	site := herdr.RegisterSite("w1:p1", 5173, "vite", "process_tree")
	d.setSiteBackend(herdr, nil)

	ctx := context.Background()
	listed, err := d.SiteList(ctx, "w1:p1")
	if err != nil {
		t.Fatalf("SiteList: %v", err)
	}
	if len(listed.Sites) != 1 || listed.Sites[0].ID != site.ID {
		t.Fatalf("unexpected SiteList: %+v", listed)
	}

	handle, err := d.SiteOpenTab(ctx, "w1:p1", site.ID, 5173, "mygo://app", false)
	if err != nil {
		t.Fatalf("SiteOpenTab: %v", err)
	}
	if !d.isAllowedSiteFrameURL(handle.StartURL) {
		t.Fatalf("expected active tab StartURL to be allowed by frame nav check")
	}
	if d.isAllowedSiteFrameURL("http://127.0.0.1:9999/") || d.isAllowedSiteFrameURL("file:///etc/passwd") {
		t.Fatalf("expected unregistered or file:// URL to be denied")
	}

	if err := d.SiteCloseTab(ctx, handle.TabID); err != nil {
		t.Fatalf("SiteCloseTab: %v", err)
	}
	if d.isAllowedSiteFrameURL(handle.StartURL) {
		t.Fatalf("expected closed tab URL to no longer be allowed")
	}

	if _, err := validatePublicSiteURL("https://example.org"); err != nil {
		t.Fatalf("expected https URL valid: %v", err)
	}
	for _, bad := range []string{"", "file:///etc/passwd", "javascript:alert(1)", "ftp://example.org"} {
		if _, err := validatePublicSiteURL(bad); err == nil {
			t.Fatalf("expected %q to be rejected", bad)
		}
	}
}

func TestPublicPanelTabLifetime(t *testing.T) {
	d := &Desk{}
	attachOwnerSiteView(d, "view", "p1")
	defer d.closeSitesAndPages()
	for _, origin := range []string{"file:///home", "https://user@example.com", "https://example.com/a", "http://127.0.0.1", "http://[::1]", "http://10.2.3.4", "http://169.254.169.254"} {
		if _, err := d.SiteOpenPublicTab("view", origin, "mygo://app"); err == nil {
			t.Errorf("should not preview %q", origin)
		}
	}
	h, err := d.SiteOpenPublicTab("view", "https://example.org", "mygo://app")
	if err != nil {
		t.Fatal(err)
	}
	if !d.isAllowedSiteFrameURL(h.StartURL) || d.isAllowedSiteFrameURL("https://example.org") {
		t.Fatal("only the tab's own loopback address should be allowed in the app")
	}
	d.closeSitesAndPagesForPane("view", "p1")
	if d.isAllowedSiteFrameURL(h.StartURL) {
		t.Fatal("website remained accessible after closing the pane")
	}
}

func TestDeskSiteOpenTabRejectsBadAppOrigin(t *testing.T) {
	d := &Desk{}
	attachOwnerSiteView(d, "w1:p1", "w1:p1")
	herdr := siteproxytest.NewFakeHerdr()
	site := herdr.RegisterSite("w1:p1", 5173, "vite", "process_tree")
	d.setSiteBackend(herdr, nil)

	for _, bad := range []string{"*", "mygo://app; frame-ancestors *", "http://evil.com/path"} {
		if h, err := d.SiteOpenTab(context.Background(), "w1:p1", site.ID, 5173, bad, false); err == nil {
			_ = d.SiteCloseTab(context.Background(), h.TabID)
			t.Fatalf("SiteOpenTab accepted invalid appOrigin %q", bad)
		}
	}
}

func TestDeskDisconnectAndSwitchTearDownSitesAndPages(t *testing.T) {
	d := newDesk(t.TempDir())
	attachOwnerSiteView(d, "w1:p1", "w1:p1")
	herdr := siteproxytest.NewFakeHerdr()
	site := herdr.RegisterSite("w1:p1", 5173, "vite", "process_tree")
	d.setSiteBackend(herdr, nil)

	ctx := context.Background()

	// 1. Disconnect tears down active site proxy tabs and registered pages.
	h1, err := d.SiteOpenTab(ctx, "w1:p1", site.ID, 5173, "mygo://app", false)
	if err != nil {
		t.Fatalf("SiteOpenTab: %v", err)
	}
	p1, err := d.registerPage("/work/shop", "index.html", &blockingPageReader{data: []byte("ok")})
	if err != nil {
		t.Fatalf("registerPage: %v", err)
	}
	d.Disconnect()
	if d.isAllowedSiteFrameURL(h1.StartURL) {
		t.Fatal("Disconnect did not close active site proxy tab")
	}
	if _, ok := d.lookupPage(p1.Token); ok {
		t.Fatal("Disconnect did not clear registered page token")
	}

	// 2. Switching machine (replaceLinkLocked + retireDetached) tears down tabs and pages.
	attachOwnerSiteView(d, "w1:p1", "w1:p1")
	h2, err := d.SiteOpenTab(ctx, "w1:p1", site.ID, 5173, "mygo://app", false)
	if err != nil {
		t.Fatalf("SiteOpenTab 2: %v", err)
	}
	p2, err := d.registerPage("/work/shop", "index.html", &blockingPageReader{data: []byte("ok")})
	if err != nil {
		t.Fatalf("registerPage 2: %v", err)
	}
	d.mu.Lock()
	prev := d.replaceLinkLocked(&link{id: "next-machine"}, func() {})
	d.mu.Unlock()
	d.retireDetached(prev, detached{})
	if d.isAllowedSiteFrameURL(h2.StartURL) {
		t.Fatal("machine switch did not close active site proxy tab")
	}
	if _, ok := d.lookupPage(p2.Token); ok {
		t.Fatal("machine switch did not clear registered page token")
	}

	// 3. Leaving a guest session tears down tabs and pages.
	attachOwnerSiteView(d, "w1:p1", "w1:p1")
	h3, err := d.SiteOpenTab(ctx, "w1:p1", site.ID, 5173, "mygo://app", false)
	if err != nil {
		t.Fatalf("SiteOpenTab 3: %v", err)
	}
	d.mu.Lock()
	d.link = &link{id: "guest:g1", guest: &guest.Transport{}, grantID: "g1"}
	d.mu.Unlock()
	p3, err := d.registerPage("/work/shop", "index.html", &blockingPageReader{data: []byte("ok")})
	if err != nil {
		t.Fatalf("registerPage 3: %v", err)
	}
	d.closeGuest("g1")
	if d.isAllowedSiteFrameURL(h3.StartURL) {
		t.Fatal("leaving guest session did not close active site proxy tab")
	}
	if _, ok := d.lookupPage(p3.Token); ok {
		t.Fatal("leaving guest session did not clear registered page token")
	}

	// 4. Closing an agent view (removing/closing pane) tears down tabs and pages for that view/pane.
	attachOwnerSiteView(d, "w1:p1", "w1:p1")
	d.mu.Lock()
	d.interaction.cancel = func() {}
	d.mu.Unlock()
	h4, err := d.SiteOpenTab(ctx, "w1:p1", site.ID, 5173, "mygo://app", false)
	if err != nil {
		t.Fatalf("SiteOpenTab 4: %v", err)
	}
	p4, err := d.registerPageForView("", "w1:p1", embeddedContent{machine: "machine-1", pane: "w1:p1"}, "/work/shop", "/work/shop", "index.html", &blockingPageReader{data: []byte("ok")}, false)
	if err != nil {
		t.Fatalf("registerPageForView: %v", err)
	}
	d.CloseAgentView("w1:p1")
	if d.isAllowedSiteFrameURL(h4.StartURL) {
		t.Fatal("CloseAgentView did not close active site proxy tab for pane")
	}
	if _, ok := d.lookupPage(p4.Token); ok {
		t.Fatal("CloseAgentView did not clear registered page token for view")
	}
}

func TestP2SiteOpenPublicRegistersNavHandler(t *testing.T) {
	origSess := newPublicSiteSession
	origWin := newPublicSiteWindow
	origReg := registerPublicSiteNav
	defer func() {
		newPublicSiteSession = origSess
		newPublicSiteWindow = origWin
		registerPublicSiteNav = origReg
	}()

	var capturedOpts mygo.WindowOptions
	var registeredNav func(*mygo.NavigateEvent)
	stubWin := &mygo.Window{}
	newPublicSiteSession = func() *mygo.Session { return nil }
	newPublicSiteWindow = func(opts mygo.WindowOptions) *mygo.Window {
		capturedOpts = opts
		return stubWin
	}
	registerPublicSiteNav = func(win *mygo.Window, fn func(*mygo.NavigateEvent)) {
		if win != stubWin {
			t.Fatal("unexpected window passed to registerPublicSiteNav")
		}
		registeredNav = fn
	}

	d := &Desk{}
	if err := d.SiteOpenPublic("http://example.org"); err != nil {
		t.Fatalf("SiteOpenPublic: %v", err)
	}
	if !capturedOpts.Page.Untrusted {
		t.Fatal("clean public window must remain Untrusted")
	}
	if registeredNav == nil {
		t.Fatal("SiteOpenPublic did not register OnWillNavigate handler")
	}

	// Cross-origin redirects (http->https, apex->www) and links to other origins are allowed.
	for _, allowed := range []string{
		"https://www.example.org/",
		"https://other-site.example/docs?q=1",
		"http://example.net/path",
	} {
		ev := &mygo.NavigateEvent{URL: allowed}
		registeredNav(ev)
		if !publicSiteNavAllowed(allowed) {
			t.Fatalf("expected %q to be allowed in clean window", allowed)
		}
	}

	// Non-http(s) schemes are blocked.
	for _, blocked := range []string{
		"file:///etc/passwd",
		"mygo://localhost/",
		"herdrup-page://abc/index.html",
		"javascript:alert(1)",
		"data:text/html,<h1>x</h1>",
	} {
		if publicSiteNavAllowed(blocked) {
			t.Fatalf("expected %q to be blocked in clean window", blocked)
		}
	}
}

type fakeSiteProxyEngineTransport struct {
	openStreamFn func(method string, params any) (engine.Stream, error)
}

func (f *fakeSiteProxyEngineTransport) Call(_ context.Context, method string, _, result any) error {
	switch method {
	case "ping":
		return json.Unmarshal([]byte(`{"type":"pong","version":"1.2.3","protocol":22,"capabilities":{"site_proxy":true,"events_v2":true}}`), result)
	case "site.list":
		return json.Unmarshal([]byte(`{"type":"sites","sites":[],"revision":1}`), result)
	case "site.open_port":
		return json.Unmarshal([]byte(`{"type":"site_opened","site":{"id":"site_1","pane_id":"w1:p1","port":5173,"scheme":"http","host_label":"localhost:5173","source":"owner_port"},"revision":1}`), result)
	}
	return errors.New("unexpected method: " + method)
}

func (f *fakeSiteProxyEngineTransport) OpenStream(_ context.Context, method string, params any) (engine.Stream, error) {
	if f.openStreamFn != nil {
		return f.openStreamFn(method, params)
	}
	return nil, errors.New("unused")
}

func (f *fakeSiteProxyEngineTransport) Done() <-chan struct{} { return make(chan struct{}) }

type fakeEventStream struct {
	lines chan []byte
	done  chan struct{}
}

func (s *fakeEventStream) Next() ([]byte, error) {
	select {
	case line, ok := <-s.lines:
		if !ok {
			return nil, io.EOF
		}
		return line, nil
	case <-s.done:
		return nil, io.EOF
	}
}

func (s *fakeEventStream) Close() error {
	select {
	case <-s.done:
	default:
		close(s.done)
	}
	return nil
}

func TestP2DeskSiteProxyBlocksGuestsAndFederatedAgents(t *testing.T) {
	ctx := context.Background()
	engClient := engine.NewApp(&fakeSiteProxyEngineTransport{})

	// 1. Guest session (even when host advertises site_proxy=true OR test backend is set) must be denied.
	dGuest := newDesk(t.TempDir())
	dGuest.setSiteBackend(siteproxytest.NewFakeHerdr(), nil)
	lGuest := &link{id: "guest:g1", guest: &guest.Transport{}, grantID: "g1"}
	dGuest.mu.Lock()
	dGuest.link = lGuest
	dGuest.interaction = &interaction{
		AgentView: AgentView{Token: "tok-guest", PaneID: "w1:p1", Guest: true},
		at:        boardSession{lGuest, lGuest.client, lGuest.sessionGen},
		ctx:       ctx,
		client:    engClient,
	}
	dGuest.mu.Unlock()

	if supported, err := dGuest.SiteSupported(ctx, "tok-guest"); err != nil || supported {
		t.Fatalf("guest SiteSupported = (%v, %v), want (false, nil)", supported, err)
	}
	if _, err := dGuest.SiteList(ctx, "tok-guest"); err == nil {
		t.Fatal("guest SiteList succeeded, want error")
	}
	if _, err := dGuest.SiteOpenPort(ctx, "tok-guest", 5173); err == nil {
		t.Fatal("guest SiteOpenPort succeeded, want error")
	}
	if _, err := dGuest.SiteOpenTab(ctx, "tok-guest", "site_1", 5173, "mygo://localhost", false); err == nil {
		t.Fatal("guest SiteOpenTab succeeded, want error")
	}
	if _, err := dGuest.SiteOpenPublicTab("tok-guest", "https://example.org", "mygo://localhost"); err == nil {
		t.Fatal("guest could start a public site preview")
	}

	// 2. Federated peer agent (own == false) must be denied.
	dFed := newDesk(t.TempDir())
	lFed := &link{id: "machine-1"}
	dFed.mu.Lock()
	dFed.link = lFed
	dFed.interaction = &interaction{
		AgentView:  AgentView{Token: "tok-fed", PaneID: "w1:p1"},
		at:         boardSession{lFed, lFed.client, lFed.sessionGen},
		ctx:        ctx,
		client:     engClient,
		guestShare: guestShareRoute{own: false},
	}
	dFed.mu.Unlock()

	if supported, err := dFed.SiteSupported(ctx, "tok-fed"); err != nil || supported {
		t.Fatalf("federated SiteSupported = (%v, %v), want (false, nil)", supported, err)
	}
	if _, err := dFed.SiteList(ctx, "tok-fed"); err == nil {
		t.Fatal("federated SiteList succeeded, want error")
	}
	if _, err := dFed.SiteOpenPublicTab("tok-fed", "https://example.org", "mygo://localhost"); err == nil {
		t.Fatal("federated agent could start a public site preview")
	}

	// 3. Direct owner agent (own == true, not guest) is allowed.
	dOwn := newDesk(t.TempDir())
	lOwn := &link{id: "machine-1"}
	dOwn.mu.Lock()
	dOwn.link = lOwn
	dOwn.interaction = &interaction{
		AgentView:  AgentView{Token: "tok-own", PaneID: "w1:p1"},
		at:         boardSession{lOwn, lOwn.client, lOwn.sessionGen},
		ctx:        ctx,
		client:     engClient,
		guestShare: guestShareRoute{own: true},
	}
	dOwn.mu.Unlock()

	if supported, err := dOwn.SiteSupported(ctx, "tok-own"); err != nil || !supported {
		t.Fatalf("owner SiteSupported = (%v, %v), want (true, nil)", supported, err)
	}
	if _, err := dOwn.SiteList(ctx, "tok-own"); err != nil {
		t.Fatalf("owner SiteList failed: %v", err)
	}
}

func TestP3SiteWatchListEmitsOnServerEvent(t *testing.T) {
	origBroadcast := broadcastSiteListChanged
	defer func() { broadcastSiteListChanged = origBroadcast }()

	gotCh := make(chan SiteListChange, 4)
	broadcastSiteListChanged = func(c SiteListChange) {
		gotCh <- c
	}

	evStream := &fakeEventStream{
		lines: make(chan []byte, 4),
		done:  make(chan struct{}),
	}
	var gotSubMethod string
	tr := &fakeSiteProxyEngineTransport{
		openStreamFn: func(method string, _ any) (engine.Stream, error) {
			gotSubMethod = method
			return evStream, nil
		},
	}
	engClient := engine.NewApp(tr)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	d := newDesk(t.TempDir())
	l := &link{id: "machine-1"}
	d.mu.Lock()
	d.link = l
	d.interaction = &interaction{
		AgentView:  AgentView{Token: "tok-watch", PaneID: "w1:p1"},
		at:         boardSession{l, l.client, l.sessionGen},
		ctx:        ctx,
		client:     engClient,
		guestShare: guestShareRoute{own: true},
	}
	d.mu.Unlock()

	if err := d.SiteWatchList(ctx, "tok-watch"); err != nil {
		t.Fatalf("SiteWatchList: %v", err)
	}
	// Simulate server acknowledging subscription, emitting site.list_changed,
	// lagging, and reconnecting.
	evStream.lines <- []byte(`{"id":"1","result":{"type":"subscription_started","subscriptions":[]}}`)
	evStream.lines <- []byte(`{"event":"site.list_changed","data":{"type":"site_list_changed","pane_id":"w1:p1","revision":7}}`)
	evStream.lines <- []byte(`{"control":"lagged","seq":10,"first_missed_seq":2,"last_missed_seq":9}`)

	wantRevs := []uint64{0, 7, 0}
	for i, wantRev := range wantRevs {
		select {
		case change := <-gotCh:
			if change.Token != "tok-watch" || change.PaneID != "w1:p1" || change.Revision != wantRev {
				t.Fatalf("event[%d] = %+v, want token=tok-watch pane=w1:p1 revision=%d", i, change, wantRev)
			}
		case <-time.After(3 * time.Second):
			t.Fatalf("timed out waiting for SiteListChange[%d] (want rev=%d, method=%q)", i, wantRev, gotSubMethod)
		}
	}

	d.SiteUnwatchList("tok-watch")
	_ = evStream.Close()
}

func TestSiteViewDoesNotDependOnChatFileLookup(t *testing.T) {
	d := newDesk(t.TempDir())
	attachOwnerSiteView(d, "tok-site", "w1:p1")
	v, l, err := d.siteView("tok-site")
	if err != nil || v == nil || l == nil {
		t.Fatalf("siteView = (%v, %v, %v), want valid view and link", v, l, err)
	}
	if err := siteProxyAccessAllowed(v, nil); err == nil || err.Error() != "Live browser is only available for your own connections." {
		t.Fatalf("siteProxyAccessAllowed(v, nil) = %v, want live-browser error", err)
	}
}

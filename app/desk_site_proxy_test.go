package main

import (
	"context"
	"testing"

	"github.com/jerryfane/herdrup-desktop/internal/guest"
	"github.com/jerryfane/herdrup-desktop/internal/siteproxy"
)

func TestDeskSiteProxyLifecycleAndValidation(t *testing.T) {
	d := &Desk{}
	herdr := siteproxy.NewFakeHerdr()
	site := herdr.RegisterSite("w1:p1", 5173, "vite", "process_tree")
	d.SetSiteBackend(herdr, nil)

	ctx := context.Background()
	listed, err := d.SiteList(ctx, "w1:p1")
	if err != nil {
		t.Fatalf("SiteList: %v", err)
	}
	if len(listed.Sites) != 1 || listed.Sites[0].ID != site.ID {
		t.Fatalf("unexpected SiteList: %+v", listed)
	}

	handle, err := d.SiteOpenTab(ctx, "w1:p1", site.ID, "mygo://app")
	if err != nil {
		t.Fatalf("SiteOpenTab: %v", err)
	}
	if !d.IsAllowedSiteFrameURL(handle.StartURL) {
		t.Fatalf("expected active tab StartURL to be allowed by frame nav check")
	}
	if d.IsAllowedSiteFrameURL("http://127.0.0.1:9999/") || d.IsAllowedSiteFrameURL("file:///etc/passwd") {
		t.Fatalf("expected unregistered or file:// URL to be denied")
	}

	if err := d.SiteCloseTab(ctx, handle.TabID); err != nil {
		t.Fatalf("SiteCloseTab: %v", err)
	}
	if d.IsAllowedSiteFrameURL(handle.StartURL) {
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

func TestDeskSiteOpenTabRejectsBadAppOrigin(t *testing.T) {
	d := &Desk{}
	herdr := siteproxy.NewFakeHerdr()
	site := herdr.RegisterSite("w1:p1", 5173, "vite", "process_tree")
	d.SetSiteBackend(herdr, nil)

	for _, bad := range []string{"*", "mygo://app; frame-ancestors *", "http://evil.com/path"} {
		if h, err := d.SiteOpenTab(context.Background(), "w1:p1", site.ID, bad); err == nil {
			_ = d.SiteCloseTab(context.Background(), h.TabID)
			t.Fatalf("SiteOpenTab accepted invalid appOrigin %q", bad)
		}
	}
}

func TestDeskDisconnectAndSwitchTearDownSitesAndPages(t *testing.T) {
	d := newDesk(t.TempDir())
	herdr := siteproxy.NewFakeHerdr()
	site := herdr.RegisterSite("w1:p1", 5173, "vite", "process_tree")
	d.SetSiteBackend(herdr, nil)

	ctx := context.Background()

	// 1. Disconnect tears down active site proxy tabs and registered pages.
	h1, err := d.SiteOpenTab(ctx, "w1:p1", site.ID, "mygo://app")
	if err != nil {
		t.Fatalf("SiteOpenTab: %v", err)
	}
	p1, err := d.registerPage("/work/shop", "index.html", &blockingPageReader{data: []byte("ok")})
	if err != nil {
		t.Fatalf("registerPage: %v", err)
	}
	d.Disconnect()
	if d.IsAllowedSiteFrameURL(h1.StartURL) {
		t.Fatal("Disconnect did not close active site proxy tab")
	}
	if _, ok := d.lookupPage(p1.Token); ok {
		t.Fatal("Disconnect did not clear registered page token")
	}

	// 2. Switching machine (replaceLinkLocked + retireDetached) tears down tabs and pages.
	h2, err := d.SiteOpenTab(ctx, "w1:p1", site.ID, "mygo://app")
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
	if d.IsAllowedSiteFrameURL(h2.StartURL) {
		t.Fatal("machine switch did not close active site proxy tab")
	}
	if _, ok := d.lookupPage(p2.Token); ok {
		t.Fatal("machine switch did not clear registered page token")
	}

	// 3. Leaving a guest session tears down tabs and pages.
	d.mu.Lock()
	d.link = &link{id: "guest:g1", guest: &guest.Transport{}, grantID: "g1"}
	d.mu.Unlock()
	h3, err := d.SiteOpenTab(ctx, "w1:p1", site.ID, "mygo://app")
	if err != nil {
		t.Fatalf("SiteOpenTab 3: %v", err)
	}
	p3, err := d.registerPage("/work/shop", "index.html", &blockingPageReader{data: []byte("ok")})
	if err != nil {
		t.Fatalf("registerPage 3: %v", err)
	}
	d.closeGuest("g1")
	if d.IsAllowedSiteFrameURL(h3.StartURL) {
		t.Fatal("leaving guest session did not close active site proxy tab")
	}
	if _, ok := d.lookupPage(p3.Token); ok {
		t.Fatal("leaving guest session did not clear registered page token")
	}

	// 4. Closing an agent view (removing/closing pane) tears down tabs and pages for that view/pane.
	d.mu.Lock()
	d.interaction = &interaction{
		AgentView: AgentView{Token: "w1:p1", PaneID: "w1:p1"},
		cancel:    func() {},
	}
	d.mu.Unlock()
	h4, err := d.SiteOpenTab(ctx, "w1:p1", site.ID, "mygo://app")
	if err != nil {
		t.Fatalf("SiteOpenTab 4: %v", err)
	}
	p4, err := d.registerPageForView("w1:p1", "w1:p1", "/work/shop", "/work/shop", "index.html", &blockingPageReader{data: []byte("ok")})
	if err != nil {
		t.Fatalf("registerPageForView: %v", err)
	}
	d.CloseAgentView("w1:p1")
	if d.IsAllowedSiteFrameURL(h4.StartURL) {
		t.Fatal("CloseAgentView did not close active site proxy tab for pane")
	}
	if _, ok := d.lookupPage(p4.Token); ok {
		t.Fatal("CloseAgentView did not clear registered page token for view")
	}
}

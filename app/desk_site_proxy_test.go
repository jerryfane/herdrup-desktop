package main

import (
	"context"
	"testing"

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

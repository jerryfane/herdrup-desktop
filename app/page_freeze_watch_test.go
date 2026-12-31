package main

import (
	"context"
	"errors"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jerryfane/herdrup-desktop/internal/siteproxy/siteproxytest"
)

// watchFor runs w with quick checks until it ended a page, or for the given time.
func watchFor(t *testing.T, w freezeWatch, most time.Duration) (ends int) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), most)
	defer cancel()
	w.every, w.confirmWithin, w.limit = 2*time.Millisecond, 20*time.Millisecond, 3
	if w.ui == nil {
		w.ui = func() {}
	}
	w.end = func() { ends++; cancel() }
	w.run(ctx)
	return ends
}

func always() bool { return true }

func held(ctx context.Context) { <-ctx.Done() }

func TestFreezeWatchEndsAPageThatStopsAnswering(t *testing.T) {
	var probes atomic.Int32
	probe := func(ctx context.Context) {
		if probes.Add(1) > 3 {
			held(ctx)
		}
	}
	if ends := watchFor(t, freezeWatch{atRisk: always, probe: probe}, 5*time.Second); ends != 1 {
		t.Fatalf("ends = %d, want the frozen page ended", ends)
	}
	if n := probes.Load(); n != 4 {
		t.Errorf("%d probes, want one out at a time", n)
	}
}

func TestFreezeWatchLeavesAPageThatAnswers(t *testing.T) {
	if ends := watchFor(t, freezeWatch{atRisk: always, probe: func(context.Context) {}}, 100*time.Millisecond); ends != 0 {
		t.Fatal("ended a page that answers")
	}
}

func TestFreezeWatchLeavesThePageAloneWithNothingOpen(t *testing.T) {
	if ends := watchFor(t, freezeWatch{atRisk: func() bool { return false }, probe: held}, 100*time.Millisecond); ends != 0 {
		t.Fatal("ended the page with no agent content open")
	}
}

// A window thread held by the system answers for no page; the page itself is well.
func TestFreezeWatchDoesNotBlameThePageForAHeldWindow(t *testing.T) {
	free := make(chan struct{})
	probe := func(ctx context.Context) {
		select {
		case <-free:
		case <-ctx.Done():
		}
	}
	var once atomic.Bool
	ui := func() {
		time.Sleep(30 * time.Millisecond)
		if once.CompareAndSwap(false, true) {
			close(free)
		}
	}
	if ends := watchFor(t, freezeWatch{atRisk: always, probe: probe, ui: ui}, 200*time.Millisecond); ends != 0 {
		t.Fatal("ended a page whose window was held")
	}
	if !once.Load() {
		t.Fatal("never asked the window's thread")
	}
}

func TestStoppedPageOpensOnlyWhenAskedAgain(t *testing.T) {
	root := t.TempDir()
	d := newDesk(t.TempDir())
	reader := &localDirPageReader{root: root}
	openOn := func(at embeddedContent, entry string, asked bool) (string, error) {
		h, err := d.registerPageForView("", "view", at, root, "", entry, reader, asked)
		return h.Token, err
	}
	open := func(entry string, asked bool) (string, error) {
		return openOn(embeddedContent{machine: "one", pane: "pane"}, entry, asked)
	}
	closed, err := open("closed.html", false)
	if err != nil {
		t.Fatal(err)
	}
	d.CloseInteractivePage(closed)
	if _, err := open("frozen.html", false); err != nil {
		t.Fatal(err)
	}
	// The page runs on after its connection ended.
	d.clearPageRegistry()
	if !d.embedded.anyRunning() {
		t.Fatal("a page that runs on is no longer watched")
	}
	d.embedded.recover(time.Now())
	if d.embedded.anyRunning() {
		t.Fatal("pages still count as running in the new app page")
	}
	if _, err := open("closed.html", false); err != nil {
		t.Errorf("a page closed before the freeze: %v", err)
	}
	// The same pane id and path on another machine is another page.
	if _, err := openOn(embeddedContent{machine: "two", pane: "pane"}, "frozen.html", true); err != nil {
		t.Errorf("a page that never ran there: %v", err)
	}
	for range 2 {
		if _, err := open("frozen.html", false); !errors.Is(err, errPageStopped) {
			t.Errorf("reopened by itself: err = %v, want errPageStopped", err)
		}
	}
	if _, err := open("frozen.html", true); err != nil {
		t.Errorf("reopened by the user: %v", err)
	}
	if _, err := open("frozen.html", false); err != nil {
		t.Errorf("opened by itself after the user did: %v", err)
	}
}

func TestStoppedSiteOpensOnlyWhenAskedAgain(t *testing.T) {
	d := &Desk{}
	attachOwnerSiteView(d, "w1:p1", "w1:p1")
	herdr := siteproxytest.NewFakeHerdr()
	site := herdr.RegisterSite("w1:p1", 5173, "vite", "process_tree")
	d.setSiteBackend(herdr, nil)
	open := func(asked bool) error {
		_, err := d.SiteOpenTab(t.Context(), "w1:p1", site.ID, site.Port, "mygo://app", asked)
		return err
	}
	if err := open(false); err != nil {
		t.Fatal(err)
	}
	d.embedded.recover(time.Now())
	d.closeSitesAndPages()
	for range 2 {
		if err := open(false); !errors.Is(err, errPageStopped) {
			t.Errorf("reopened by itself: err = %v, want errPageStopped", err)
		}
	}
	stopped := site.ID
	site = herdr.RegisterSite("w1:p1", 5173, "vite", "process_tree")
	if site.ID == stopped {
		t.Fatal("the restarted server kept its id")
	}
	if err := open(false); !errors.Is(err, errPageStopped) {
		t.Errorf("reopened by itself after its server restarted: err = %v, want errPageStopped", err)
	}
	// The same pane id and port in another herdr session is another site.
	d.interaction.session = "work"
	if err := open(true); err != nil {
		t.Errorf("a site that never ran in that session: %v", err)
	}
	d.interaction.session = "default"
	if err := open(false); !errors.Is(err, errPageStopped) {
		t.Errorf("reopened by itself after the other session's: err = %v, want errPageStopped", err)
	}
	if err := open(true); err != nil {
		t.Errorf("reopened by the user: %v", err)
	}
	d.closeSitesAndPages()
}

func TestRecoveryPausesOnlyWhenTheAppKeepsEnding(t *testing.T) {
	var g embeddedGuard
	now := time.Now()
	// The user opens a freezing page again and again: the app comes back each time.
	for i := range 2 * maxPageRecoveries {
		g.started("tab", embeddedContent{pane: "pane", page: "/a.html"})
		if wait := g.recover(now.Add(time.Duration(i) * time.Second)); wait != 0 {
			t.Fatalf("recovery %d with a page open waits %s", i+1, wait)
		}
	}
	for i := range maxPageRecoveries {
		if wait := g.recover(now.Add(time.Duration(i) * time.Second)); wait != 0 {
			t.Fatalf("recovery %d waits %s", i+1, wait)
		}
	}
	if wait := g.recover(now.Add(10 * time.Second)); wait != pageRecoveryPause {
		t.Errorf("the app loads again and again: wait = %s", wait)
	}
	if wait := g.recover(now.Add(pageRecoveryWindow + time.Minute)); wait != 0 {
		t.Errorf("an end long after the others waits %s", wait)
	}
}

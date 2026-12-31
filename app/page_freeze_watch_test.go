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
	open := func(entry string) (string, error) {
		h, err := d.registerPageForView("", "view", "pane", root, "", entry, reader)
		return h.Token, err
	}
	closed, err := open("closed.html")
	if err != nil {
		t.Fatal(err)
	}
	d.CloseInteractivePage(closed)
	if _, err := open("frozen.html"); err != nil {
		t.Fatal(err)
	}
	// The page runs on after its connection ended.
	d.clearPageRegistry()
	if !d.embedded.anyRunning() {
		t.Fatal("a page that runs on is no longer watched")
	}
	if !d.embedded.recover(time.Now()) {
		t.Fatal("the app didn't load again")
	}
	if d.embedded.anyRunning() {
		t.Fatal("pages still count as running in the new app page")
	}
	if _, err := open("closed.html"); err != nil {
		t.Errorf("a page closed before the freeze: %v", err)
	}
	if _, err := open("frozen.html"); !errors.Is(err, errPageStopped) {
		t.Errorf("reopened by itself: err = %v, want errPageStopped", err)
	}
	if _, err := open("frozen.html"); err != nil {
		t.Errorf("reopened by the user: %v", err)
	}
}

func TestStoppedSiteOpensOnlyWhenAskedAgain(t *testing.T) {
	d := &Desk{}
	attachOwnerSiteView(d, "w1:p1", "w1:p1")
	herdr := siteproxytest.NewFakeHerdr()
	site := herdr.RegisterSite("w1:p1", 5173, "vite", "process_tree")
	d.setSiteBackend(herdr, nil)
	open := func() error {
		_, err := d.SiteOpenTab(t.Context(), "w1:p1", site.ID, "mygo://app")
		return err
	}
	if err := open(); err != nil {
		t.Fatal(err)
	}
	d.embedded.recover(time.Now())
	d.closeSitesAndPages()
	if err := open(); !errors.Is(err, errPageStopped) {
		t.Errorf("reopened by itself: err = %v, want errPageStopped", err)
	}
	if err := open(); err != nil {
		t.Errorf("reopened by the user: %v", err)
	}
	d.closeSitesAndPages()
}

func TestRecoveryStopsRepeating(t *testing.T) {
	var g embeddedGuard
	now := time.Now()
	for i := range maxPageRecoveries {
		if !g.recover(now.Add(time.Duration(i) * time.Second)) {
			t.Fatalf("recovery %d refused", i+1)
		}
	}
	if g.recover(now.Add(10 * time.Second)) {
		t.Error("the app loads again and again")
	}
	if !g.recover(now.Add(pageRecoveryWindow + time.Minute)) {
		t.Error("an end long after the others isn't recovered")
	}
}

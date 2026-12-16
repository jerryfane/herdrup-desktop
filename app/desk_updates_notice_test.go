package main

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"
)

func TestNewerVersionOrdersPreviewsAndReleases(t *testing.T) {
	for _, c := range []struct {
		current, candidate string
		want               bool
	}{
		{"0.1.0-preview.9", "0.1.0-preview.12", true}, // numbers by value, not text
		{"0.1.0-preview.12", "0.1.0-preview.9", false},
		{"0.1.0-preview.12", "0.1.0-preview.12", false},
		{"0.1.0-preview.12", "v0.1.0-preview.13", true},
		{"0.1.0-preview.12", "0.1.0", true}, // the release after its previews
		{"0.1.0", "0.1.0-preview.13", false},
		{"0.1.0", "0.2.0-preview.1", true},
		{"0.9.9", "0.10.0", true},
		{"1.0.0-beta.2", "1.0.0-beta.11", true},
		{"1.0.0-beta", "1.0.0-beta.1", true},
		{"1.0.0-1", "1.0.0-alpha", true}, // numbers below words
		{"0.1.0-preview.12", "garbage", false},
		{"dev", "0.1.0", false},
		// Numbers of any length (review of #167).
		{"1.0.0-9223372036854775808", "1.0.0-100000000000000000000", true},
		{"1.0.0", "9223372036854775808.0.0", true},
		{"1.0.0-preview.9", "1.0.0-preview.010", true},
	} {
		if got := newerVersion(c.current, c.candidate); got != c.want {
			t.Errorf("newerVersion(%q, %q) = %v, want %v", c.current, c.candidate, got, c.want)
		}
	}
}

// Owner 2026-11-08: an install that can't update itself (a .deb, a protected folder) was
// never told of new versions; it now hears of the latest release.
func TestAppUpdatePackageInstallHearsOfANewerRelease(t *testing.T) {
	h := newAppUpdateHarness(false)
	h.reason = func() (string, bool) { return "Installed by your package manager; update it there.", true }
	latest, latestErr, asked := "0.1.0-preview.6", error(nil), 0
	h.latest = func(context.Context, bool) (string, error) { asked++; return latest, latestErr }
	got := h.check(context.Background(), true)
	if got.Phase != "outdated" || got.Version != "0.1.0-preview.6" || got.Reason == "" || !got.Newer() {
		t.Fatalf("a newer release reads as %+v", got)
	}
	if h.install() == nil {
		t.Fatal("an install that can't update itself started installing")
	}
	latest = "0.1.0-preview.5"
	if got = h.check(context.Background(), true); got.Phase != "disabled" || got.Version != "" || got.Newer() {
		t.Fatalf("the running version reads as %+v", got)
	}
	latest, latestErr = "", errors.New("offline")
	if got = h.check(context.Background(), true); got.Phase != "failed" || got.Error != "offline" || got.Newer() {
		t.Fatalf("an unreadable release list reads as %+v, want a failed check", got)
	}
	// A development build installed where it can't write never asks GitHub (review of #167).
	h.release = func() bool { return false }
	before := asked
	if got = h.check(context.Background(), true); got.Phase != "disabled" || asked != before {
		t.Fatalf("a development build in a protected folder: %+v after %d requests", got, asked-before)
	}
	// Nor does a build that could write where it is (updates off in the build).
	h.release = func() bool { return true }
	h.reason = func() (string, bool) { return "This build can't update itself.", false }
	if got = h.check(context.Background(), true); got.Phase != "disabled" || asked != before {
		t.Fatalf("a build without updates: %+v after %d requests", got, asked-before)
	}
}

// Get previews shows wherever the app reads its releases (review of #1151): an up-to-date
// package install reads them though its phase is "disabled"; a kiosk, Store, development or
// unsigned build never does.
func TestAppReadsReleasesWhereGetPreviewsMeansSomething(t *testing.T) {
	if !newAppUpdateHarness(true).readsReleases() {
		t.Fatal("a build that updates itself does not read its releases")
	}
	h := newAppUpdateHarness(false)
	h.reason = func() (string, bool) { return "Installed by your package manager; update it there.", true }
	h.latest = func(context.Context, bool) (string, error) { return h.current, nil }
	if got := h.check(context.Background(), true); got.Phase != "disabled" || !h.readsReleases() {
		t.Fatalf("an up-to-date package install (%+v) does not read its releases", got)
	}
	h.release = func() bool { return false }
	if h.readsReleases() {
		t.Fatal("a development build in a protected folder reads releases")
	}
	h.release = func() bool { return true }
	h.reason = func() (string, bool) { return "This build can't update itself.", false }
	if h.readsReleases() {
		t.Fatal("a build without updates reads releases")
	}
}

func TestAppUpdateNoticesNewerVersionsAndWhoAsked(t *testing.T) {
	h := newAppUpdateHarness(true)
	type notice struct {
		version string
		auto    bool
	}
	var notices []notice
	h.noticed = func(s AppUpdateState, auto bool) { notices = append(notices, notice{s.Version, auto}) }
	h.check(context.Background(), true)
	h.fake.mu.Lock()
	h.fake.release = &appRelease{Version: "0.1.0-preview.6"}
	h.fake.mu.Unlock()
	h.check(context.Background(), true)
	h.check(context.Background(), false)
	want := []notice{{"0.1.0-preview.6", true}, {"0.1.0-preview.6", false}}
	if len(notices) != len(want) || notices[0] != want[0] || notices[1] != want[1] {
		t.Fatalf("notices %+v, want %+v (none while up to date)", notices, want)
	}
}

func TestAppUpdateIsAnnouncedOncePerVersionAcrossRestarts(t *testing.T) {
	dir := t.TempDir()
	d := newDesk(dir)
	if !d.markAppUpdateAnnounced("0.1.0-preview.13") {
		t.Fatal("a new version was not announced")
	}
	if d.markAppUpdateAnnounced("0.1.0-preview.13") || newDesk(dir).markAppUpdateAnnounced("0.1.0-preview.13") {
		t.Fatal("the same version was announced again")
	}
	if !newDesk(dir).markAppUpdateAnnounced("0.1.0-preview.14") {
		t.Fatal("the next version was not announced")
	}
}

// A laptop asleep past the hour: a timer would wait for awake time; the check
// is due by the clock as soon as the next tick comes.
func TestAppUpdateRunChecksWhenTheClockSaysItIsDue(t *testing.T) {
	h := newAppUpdateHarness(true)
	var mu sync.Mutex
	now := time.UnixMilli(1793108998000)
	h.now = func() time.Time { mu.Lock(); defer mu.Unlock(); return now }
	advance := func(d time.Duration) { mu.Lock(); now = now.Add(d); mu.Unlock() }
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go h.run(ctx, 0, time.Hour, 10*time.Minute, 5*time.Millisecond, nil)
	waitChecks := func(n int) {
		t.Helper()
		for deadline := time.Now().Add(5 * time.Second); h.fake.checkCount() < n; time.Sleep(time.Millisecond) {
			if time.Now().After(deadline) {
				t.Fatalf("%d checks, want %d", h.fake.checkCount(), n)
			}
		}
	}
	waitChecks(1)
	advance(50 * time.Minute)
	time.Sleep(50 * time.Millisecond)
	if n := h.fake.checkCount(); n != 1 {
		t.Fatalf("ticks checked %d times 50 minutes after the last check", n)
	}
	advance(20 * time.Minute) // asleep through the rest of the hour
	waitChecks(2)
}

// Coming back to the window, or waking the computer, checks once 10 minutes
// have passed (owner 2026-11-10: Preview 14 showed no notice until Check now),
// and not more often, so focus changes can't run into GitHub's rate limit.
func TestAppUpdateNudgeChecksSoonButNotOnEveryFocus(t *testing.T) {
	h := newAppUpdateHarness(true)
	var mu sync.Mutex
	now := time.UnixMilli(1793108998000)
	h.now = func() time.Time { mu.Lock(); defer mu.Unlock(); return now }
	advance := func(d time.Duration) { mu.Lock(); now = now.Add(d); mu.Unlock() }
	nudge := make(chan struct{})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go h.run(ctx, 0, time.Hour, 10*time.Minute, time.Hour, nudge)
	waitChecks := func(n int) {
		t.Helper()
		for deadline := time.Now().Add(5 * time.Second); h.fake.checkCount() < n; time.Sleep(time.Millisecond) {
			if time.Now().After(deadline) {
				t.Fatalf("%d checks, want %d", h.fake.checkCount(), n)
			}
		}
	}
	waitChecks(1)
	advance(5 * time.Minute)
	nudge <- struct{}{}
	time.Sleep(50 * time.Millisecond)
	if n := h.fake.checkCount(); n != 1 {
		t.Fatalf("a focus 5 minutes after a check checked again (%d checks)", n)
	}
	advance(6 * time.Minute)
	nudge <- struct{}{}
	waitChecks(2)
}

func TestTrayOffersANewerAppOnlyWhenThereIsOne(t *testing.T) {
	if got := trayToolTip(0, AppUpdateState{Phase: "upToDate"}); got != "herdrup" {
		t.Errorf("tooltip %q", got)
	}
	if got := trayToolTip(0, AppUpdateState{Phase: "available", Version: "0.1.0-preview.13"}); got != "herdrup · update available" {
		t.Errorf("tooltip %q", got)
	}
	d := newDesk(t.TempDir())
	if item := trayUpdateItem(d, nil, AppUpdateState{Phase: "upToDate"}); item != nil {
		t.Errorf("up to date offers %q", item.Label)
	}
	if item := trayUpdateItem(d, nil, AppUpdateState{Phase: "available", Version: "0.1.0-preview.13"}); item == nil || item.Label != "Update herdrup to 0.1.0-preview.13…" {
		t.Errorf("available offers %+v", item)
	}
	if item := trayUpdateItem(d, nil, AppUpdateState{Phase: "outdated", Version: "0.1.0-preview.13"}); item == nil || item.Label != "Download herdrup 0.1.0-preview.13…" {
		t.Errorf("outdated offers %+v", item)
	}
}

// The tray subscribes after checks may have run: its first state is the current one, so an
// update found before the tray existed shows at once (review of #167).
func TestTheTraySubscriptionStartsWithTheCurrentState(t *testing.T) {
	h := newAppUpdateHarness(true)
	h.fake.mu.Lock()
	h.fake.release = &appRelease{Version: "0.1.0-preview.13"}
	h.fake.mu.Unlock()
	h.check(context.Background(), true)
	updates := h.subscribe()
	select {
	case s := <-updates:
		if s.Version != "0.1.0-preview.13" {
			t.Fatalf("first state %+v", s)
		}
	default:
		t.Fatal("the subscription starts empty")
	}
	h.fake.mu.Lock()
	h.fake.release = &appRelease{Version: "0.1.0-preview.14"}
	h.fake.mu.Unlock()
	h.check(context.Background(), true)
	var last AppUpdateState
	for len(updates) > 0 {
		last = <-updates
	}
	if last.Version != "0.1.0-preview.14" {
		t.Fatalf("newest state %+v", last)
	}
}

// A notification click can come before the page exists: the request waits until shown.
func TestAppUpdatesRequestWaitsUntilThePageShowsIt(t *testing.T) {
	d := newDesk(t.TempDir())
	if d.AppUpdatesPending() {
		t.Fatal("pending before any request")
	}
	d.openAppUpdates()
	if !d.AppUpdatesPending() || !d.AppUpdatesPending() {
		t.Fatal("the request was not kept for the page")
	}
	d.AppUpdatesShown()
	if d.AppUpdatesPending() {
		t.Fatal("still pending after the page showed it")
	}
}

// Owner 2026-12-16: from 0.1.0 installs follow stable releases unless the
// owner turns on Get previews; the choice outlives a restart and sets the
// updater at launch.
func TestAppPreviewsChoiceIsKeptAndSetsTheUpdater(t *testing.T) {
	dir := t.TempDir()
	d := newDesk(dir)
	h := newAppUpdateHarness(true)
	d.appUpdates = h.appUpdates
	if on, err := d.GetAppPreviews(); on || err != nil {
		t.Fatalf("a new install gets previews: %v, %v", on, err)
	}
	if err := d.SetAppPreviews(true); err != nil {
		t.Fatal(err)
	}
	// Turning it on checks again, with prereleases.
	for deadline := time.Now().Add(5 * time.Second); h.fake.checkCount() == 0; time.Sleep(time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("turning previews on did not check again")
		}
	}
	h.waitPhase(t, "upToDate")
	h.fake.mu.Lock()
	checked := append([]bool(nil), h.fake.checked...)
	h.fake.mu.Unlock()
	if len(checked) != 1 || !checked[0] {
		t.Fatalf("checks with prereleases %v, want [true]", checked)
	}
	// An announcement keeps the choice.
	d.markAppUpdateAnnounced("0.1.1")

	restarted := newDesk(dir)
	after := newAppUpdateHarness(true)
	restarted.appUpdates = after.appUpdates
	restarted.followSavedAppPreviews()
	if on, err := restarted.GetAppPreviews(); !on || err != nil || !after.fake.prereleases || !after.followsPreviews() {
		t.Fatalf("after a restart: previews %v (%v), updater prereleases %v", on, err, after.fake.prereleases)
	}
	if err := restarted.SetAppPreviews(false); err != nil {
		t.Fatal(err)
	}
	after.waitPhase(t, "upToDate")
	again := newAppUpdateHarness(true)
	again.fake.prereleases = true
	fresh := newDesk(dir)
	fresh.appUpdates = again.appUpdates
	fresh.followSavedAppPreviews()
	if again.fake.prereleases {
		t.Fatal("turned off, previews were followed again after a restart")
	}
}

// An install that can't update itself asks GitHub for previews only when
// the owner chose them; a choice changed during a check asks again.
func TestAppUpdateLatestFollowsThePreviewsChoice(t *testing.T) {
	h := newAppUpdateHarness(false)
	h.reason = func() (string, bool) { return "Installed by your package manager; update it there.", true }
	var mu sync.Mutex
	var asked []bool
	block := make(chan struct{})
	h.latest = func(_ context.Context, previews bool) (string, error) {
		mu.Lock()
		asked = append(asked, previews)
		first := len(asked) == 1
		mu.Unlock()
		if first {
			<-block
		}
		if previews {
			return "0.1.1-preview.1", nil
		}
		return "0.1.0-preview.5", nil
	}
	done := make(chan AppUpdateState)
	go func() { done <- h.check(context.Background(), true) }()
	h.waitPhase(t, "checking")
	h.setPreviews(true)
	close(block)
	got := <-done
	if got.Phase != "outdated" || got.Version != "0.1.1-preview.1" {
		t.Fatalf("a check the choice changed under ends in %+v, want the preview", got)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(asked) != 2 || asked[0] || !asked[1] {
		t.Fatalf("asked GitHub with previews %v, want [false true]", asked)
	}
}

func TestLatestPublishedVersionPicksStableOrHighestPreview(t *testing.T) {
	var mu sync.Mutex
	var paths []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		paths = append(paths, r.URL.RequestURI())
		mu.Unlock()
		switch r.URL.Path {
		case "/releases/latest":
			_, _ = io.WriteString(w, `{"tag_name":"v0.1.0","prerelease":false}`)
		case "/releases":
			_, _ = io.WriteString(w, `[
				{"tag_name":"v0.3.0-preview.1","draft":true,"prerelease":true},
				{"tag_name":"v0.1.1-preview.9","prerelease":true},
				{"tag_name":"v0.1.1-preview.10","prerelease":true},
				{"tag_name":"desk-9.9.9","prerelease":false},
				{"tag_name":"v0.1.0","prerelease":false},
				{"tag_name":"v0.1.0-preview.14","prerelease":true}
			]`)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	defer func(api string) { appReleasesAPI = api }(appReleasesAPI)
	appReleasesAPI = srv.URL

	if got, err := latestPublishedVersion(context.Background(), false); got != "0.1.0" || err != nil {
		t.Fatalf("stable only: %q, %v, want 0.1.0", got, err)
	}
	if got, err := latestPublishedVersion(context.Background(), true); got != "0.1.1-preview.10" || err != nil {
		t.Fatalf("previews: %q, %v, want 0.1.1-preview.10 (highest, drafts and other tags left out)", got, err)
	}
	mu.Lock()
	defer mu.Unlock()
	want := []string{"/releases/latest", "/releases?per_page=100"}
	if len(paths) != len(want) || paths[0] != want[0] || paths[1] != want[1] {
		t.Fatalf("requests %v, want one a check: %v", paths, want)
	}
}

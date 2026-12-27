package main

// Herdrup Desktop updating itself from its signed GitHub releases
// (mygo.Updater; README.md, "App updates"). desk_updates.go is the other
// update: the herdr server's.

import (
	"context"
	"errors"
	"log"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"

	"github.com/egoist/mygo"
)

const (
	// The first automatic check waits for the app to settle after launch;
	// later ones run once appUpdateInterval has passed on the clock since the
	// last, which a computer asleep past it (a timer would not count the
	// sleep) makes due on waking. Coming back to the window, or waking the
	// computer, checks once appUpdateSoon has passed: a release is seen when
	// the owner next looks, not hours later (owner 2026-11-10: Preview 14
	// showed no notice until Check now). GitHub allows 60 unauthenticated
	// requests an hour, so at most one check every 10 minutes leaves room.
	appUpdateFirstCheck = time.Minute
	appUpdateInterval   = time.Hour
	appUpdateSoon       = 10 * time.Minute
	appUpdateTick       = 10 * time.Minute
	appUpdateTimeout    = time.Minute
)

// AppUpdateChanged is sent whenever the state of the app's own update
// changes: a check starts or ends, the download progresses, it installs.
var AppUpdateChanged = mygo.NewEvent[AppUpdateState]("app-update:changed")

// AppUpdateOpen asks the page to show Settings, App updates: a click on the
// update notification or the tray's update item.
var AppUpdateOpen = mygo.NewEvent[bool]("app-update:open")

// AppUpdateState is what Settings shows about updating Herdrup itself.
type AppUpdateState struct {
	// Current is the running version.
	Current string `json:"current"`
	// Phase is "disabled", "idle" (not checked yet), "checking", "upToDate",
	// "available", "failed" (the last check failed), "installing",
	// "restarting", or "outdated": a newer version is published, but this
	// install can't update itself (a package manager's, or a folder it can't
	// write), so it is downloaded from its release.
	Phase string `json:"phase"`
	// Reason says why the app cannot update itself, in "disabled" and
	// "outdated".
	Reason string `json:"reason"`
	// Version and Notes (Markdown) are the newer version's, in "available",
	// while it installs, and in "outdated" (Version only).
	Version string `json:"version"`
	Notes   string `json:"notes"`
	// Downloaded and Total are the bytes of the download, in "installing".
	Downloaded int64 `json:"downloaded"`
	Total      int64 `json:"total"`
	// Error is why the last check ("failed") or install ("available") failed.
	Error string `json:"error"`
	// CheckedAt is when the last check ended, in Unix milliseconds; 0 for
	// never.
	CheckedAt int64 `json:"checkedAt"`
}

// Newer reports whether s says a newer version is out: one this app can
// install, or one its package manager or release page has.
func (s AppUpdateState) Newer() bool {
	switch s.Phase {
	case "available", "installing", "restarting", "outdated":
		return s.Version != ""
	}
	return false
}

// appRelease is a newer version that appUpdater.Check found.
type appRelease struct {
	Version, Notes string
	Install        func(ctx context.Context, progress func(downloaded, total int64)) error
}

// appUpdater is mygo.Updater, replaced in tests.
type appUpdater interface {
	Enabled() bool
	// Check returns the newer version, or nil when the app is up to date.
	Check(ctx context.Context) (*appRelease, error)
	// SetPrereleases makes Check offer previews too, or stable releases only.
	SetPrereleases(on bool)
}

type mygoUpdater struct{}

func (mygoUpdater) Enabled() bool { return mygo.Updater.Enabled() }

func (mygoUpdater) SetPrereleases(on bool) { mygo.Updater.SetPrereleases(on) }

func (mygoUpdater) Check(ctx context.Context) (*appRelease, error) {
	up, err := mygo.Updater.Check(ctx)
	if err != nil || up == nil {
		return nil, err
	}
	return &appRelease{Version: up.Version, Notes: up.Notes, Install: up.Install}, nil
}

// offUpdater is the app updater of an app that something else updates: the
// device's system in kiosk mode (kiosk.go), the Microsoft Store for its
// package (store.go). It never updates or checks.
type offUpdater struct{}

func (offUpdater) Enabled() bool { return false }

func (offUpdater) Check(context.Context) (*appRelease, error) { return nil, nil }

func (offUpdater) SetPrereleases(bool) {}

// appUpdates checks for and installs new versions of the app. Checks and
// installs never overlap; mu guards state and release.
type appUpdates struct {
	updater appUpdater
	current string
	// reason says why a disabled updater is disabled, and whether the app
	// is installed where it can't write (external). A release (release) so
	// installed still learns of newer versions, from latest; a development
	// build never does (review of #167).
	reason  func() (reason string, external bool)
	release func() bool
	// latest is the newest published version, previews included when
	// previews is set (latestPublishedVersion).
	latest   func(ctx context.Context, previews bool) (string, error)
	publish  func(AppUpdateState)
	relaunch func()
	now      func() time.Time
	// noticed is told of each newer version a check finds, and whether the
	// check was automatic; it runs outside mu.
	noticed func(s AppUpdateState, auto bool)

	mu    sync.Mutex
	state AppUpdateState
	found *appRelease
	watch chan AppUpdateState
	// previews is the owner's "Get previews" choice (setPreviews): updates
	// follow previews too, not only stable releases.
	previews bool
}

// setPreviews follows previews too, or stable releases only, from the next
// check on, and reports whether that changed the choice. A check running
// meanwhile checks again (check).
func (u *appUpdates) setPreviews(on bool) bool {
	u.mu.Lock()
	defer u.mu.Unlock()
	changed := u.previews != on
	u.previews = on
	u.updater.SetPrereleases(on)
	return changed
}

// followsPreviews reports the choice setPreviews last made.
func (u *appUpdates) followsPreviews() bool {
	u.mu.Lock()
	defer u.mu.Unlock()
	return u.previews
}

func newAppUpdates() *appUpdates {
	var updater appUpdater = mygoUpdater{}
	reason := func() (string, bool) {
		exe, _ := os.Executable()
		return appUpdateDisabledReason(runtime.GOOS, exe)
	}
	switch {
	case kioskEnabled():
		// The device's system updates herdrup with itself (kiosk.go): no
		// self-update, and no GitHub release to download either.
		updater = offUpdater{}
		reason = func() (string, bool) { return kioskUpdateReason, false }
	case storeEnabled():
		// The Microsoft Store updates its package (store.go): the same.
		updater = offUpdater{}
		reason = func() (string, bool) { return storeUpdateReason, false }
	case runtime.GOOS == "android":
		// Google Play updates the Android package; self-update is not allowed.
		updater = offUpdater{}
		reason = func() (string, bool) { return "Google Play updates herdrup.", false }
	}
	return &appUpdates{
		updater: updater,
		current: mygo.App.Version(),
		reason:  reason,
		// mygo build sets production; mygo.Updater is off for the rest.
		release:  func() bool { return !mygo.IsDev() },
		latest:   latestPublishedVersion,
		publish:  func(s AppUpdateState) { _ = AppUpdateChanged.Broadcast(s) },
		relaunch: func() { mygo.App.Relaunch() },
		now:      time.Now,
	}
}

// snapshotLocked returns the state, first working out whether the app can
// update itself at all. u.mu must be held.
func (u *appUpdates) snapshotLocked() AppUpdateState {
	if u.state.Phase == "" {
		u.state = AppUpdateState{Current: u.current, Phase: "idle"}
		if !u.updater.Enabled() {
			u.state.Phase, u.state.Reason = "disabled", u.disabledReason()
		}
	}
	return u.state
}

func (u *appUpdates) disabledReason() string {
	reason, _ := u.reason()
	return reason
}

// readsReleases reports whether this build reads the app's GitHub releases at
// all, as check does: one that updates itself, or an install that updates
// elsewhere (a package manager's) and hears of newer releases. Kiosk, Store,
// development and unsigned builds never do.
func (u *appUpdates) readsReleases() bool {
	if u.updater.Enabled() {
		return true
	}
	_, external := u.reason()
	return external && u.release()
}

func (u *appUpdates) snapshot() AppUpdateState {
	u.mu.Lock()
	defer u.mu.Unlock()
	return u.snapshotLocked()
}

// setLocked publishes s as the state. u.mu must be held, which keeps the
// events in order.
func (u *appUpdates) setLocked(s AppUpdateState) {
	u.state = s
	u.publish(s)
	if u.watch != nil {
		// The newest state replaces one not read yet.
		select {
		case <-u.watch:
		default:
		}
		u.watch <- s
	}
}

// subscribe returns a channel that holds the newest state: the current one
// at once, then the newest after each change (the tray's). Call it once.
func (u *appUpdates) subscribe() <-chan AppUpdateState {
	u.mu.Lock()
	defer u.mu.Unlock()
	u.watch = make(chan AppUpdateState, 1)
	u.watch <- u.snapshotLocked()
	return u.watch
}

func busyAppUpdate(phase string) bool {
	return phase == "checking" || phase == "installing" || phase == "restarting"
}

// check asks for a newer version, unless a check or install is running,
// and returns the state it ends in. auto is a scheduled check, not one the
// user asked for. A check that the owner's previews choice (setPreviews)
// changed under asks again, so what it ends in follows the choice.
func (u *appUpdates) check(ctx context.Context, auto bool) AppUpdateState {
	u.mu.Lock()
	s := u.snapshotLocked()
	if busyAppUpdate(s.Phase) {
		u.mu.Unlock()
		return s
	}
	for {
		previews := u.previews
		enabled := u.updater.Enabled()
		reason, external := "", false
		if !enabled {
			reason, external = u.reason()
			if !external || !u.release() {
				u.found = nil
				s = AppUpdateState{Current: u.current, Phase: "disabled", Reason: reason}
				u.setLocked(s)
				u.mu.Unlock()
				return s
			}
		}
		s.Phase, s.Reason, s.Error = "checking", reason, ""
		u.setLocked(s)
		u.mu.Unlock()

		checkCtx, cancel := context.WithTimeout(ctx, appUpdateTimeout)
		next := AppUpdateState{Current: u.current}
		var release *appRelease
		if enabled {
			var err error
			release, err = u.updater.Check(checkCtx)
			switch {
			case errors.Is(err, mygo.ErrUpdatesDisabled):
				next = AppUpdateState{Current: u.current, Phase: "disabled", Reason: u.disabledReason()}
			case err != nil:
				// The update found before is dropped too: it could not download now.
				next.Phase, next.Error = "failed", plainUpdateError(err)
			case release == nil:
				next.Phase = "upToDate"
			default:
				next.Phase, next.Version, next.Notes = "available", release.Version, release.Notes
			}
		} else {
			// An install that updates elsewhere: say when a newer release is out, and
			// that the check failed when the latest release can't be read.
			latest, err := u.latest(checkCtx, previews)
			next.Reason = reason
			switch {
			case err != nil:
				next.Phase, next.Error = "failed", plainUpdateError(err)
			case newerVersion(u.current, latest):
				next.Phase, next.Version = "outdated", latest
			default:
				next.Phase = "disabled"
			}
		}
		cancel()

		u.mu.Lock()
		if u.previews != previews {
			s = u.state
			continue
		}
		next.CheckedAt = u.now().UnixMilli()
		u.found = release
		u.setLocked(next)
		u.mu.Unlock()
		if next.Newer() && u.noticed != nil {
			u.noticed(next, auto)
		}
		return next
	}
}

// install starts installing the version that the last check found, then
// relaunches the app into it. It returns at once; the state follows.
func (u *appUpdates) install() error {
	u.mu.Lock()
	defer u.mu.Unlock()
	release := u.found
	if u.state.Phase != "available" || release == nil {
		return errors.New("there is no update to install; check for updates first")
	}
	s := u.state
	s.Phase, s.Error, s.Downloaded, s.Total = "installing", "", 0, 0
	u.setLocked(s)
	go u.runInstall(release)
	return nil
}

func (u *appUpdates) runInstall(release *appRelease) {
	// The download is the user's choice: it outlives the Settings page that
	// asked for it, and ends with the app.
	lastPercent, lastBytes := -1, int64(-1)
	err := release.Install(context.Background(), func(downloaded, total int64) {
		// An event per percent, or per MiB while the size is unknown: the
		// callback runs for every read.
		percent := -1
		if total > 0 {
			percent = int(downloaded * 100 / total)
		}
		if percent >= 0 && percent == lastPercent || percent < 0 && lastBytes >= 0 && downloaded-lastBytes < 1<<20 {
			return
		}
		lastPercent, lastBytes = percent, downloaded
		u.mu.Lock()
		defer u.mu.Unlock()
		if u.state.Phase == "installing" {
			s := u.state
			s.Downloaded, s.Total = downloaded, total
			u.setLocked(s)
		}
	})
	u.mu.Lock()
	s := u.state
	if err != nil {
		s.Phase, s.Error = "available", plainUpdateError(err)
		u.setLocked(s)
		u.mu.Unlock()
		return
	}
	s.Phase = "restarting"
	u.setLocked(s)
	u.mu.Unlock()
	clearWebKitSandboxOff()
	u.relaunch()
}

// due reports whether interval has passed on the clock since the last
// check ended, or none has.
func (u *appUpdates) due(interval time.Duration) bool {
	u.mu.Lock()
	checked := u.state.CheckedAt
	u.mu.Unlock()
	return checked == 0 || u.now().UnixMilli()-checked >= interval.Milliseconds()
}

// run checks first after launch, then whenever interval has passed since
// the last check, looking every tick, and when nudged (the window gains
// focus, the system wakes) once soon has passed, until ctx ends. Smoke and
// reference builds never check: their captures must not depend on GitHub,
// and a check could show an update in them.
func (u *appUpdates) run(ctx context.Context, first, interval, soon, tick time.Duration, nudge <-chan struct{}) {
	if smokeEnabled() {
		return
	}
	timer := time.NewTimer(first)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return
	case <-timer.C:
	}
	u.check(ctx, true)
	ticker := time.NewTicker(tick)
	defer ticker.Stop()
	for {
		wait := interval
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		case <-nudge:
			wait = soon
		}
		if u.due(wait) {
			u.check(ctx, true)
		}
	}
}

// plainUpdateError drops the "mygo: " prefix of mygo.Updater's errors.
func plainUpdateError(err error) string {
	return strings.ReplaceAll(err.Error(), "mygo: ", "")
}

// appUpdateDisabledReason says why the app at exe cannot update itself,
// mirroring mygo.Updater.Enabled: it must be able to write next to its app
// bundle (macOS) or directory. Where it can, the build has no updates: a
// development build, or one made without update signing. external is an
// installed release that only can't write there (a package manager's, a
// protected folder): it still hears of newer releases.
func appUpdateDisabledReason(goos, exe string) (reason string, external bool) {
	if real, err := filepath.EvalSymlinks(exe); err == nil {
		exe = real
	}
	target := filepath.Dir(exe)
	if goos == "darwin" {
		target = filepath.Dir(filepath.Dir(filepath.Dir(exe)))
		if !strings.HasSuffix(target, ".app") {
			return "This build can't update itself.", false
		}
	}
	if probe, err := os.MkdirTemp(filepath.Dir(target), ".herdrup-update-"); err == nil {
		os.Remove(probe)
		return "This build can't update itself.", false
	}
	if goos == "linux" {
		return "Installed by your package manager; update it there.", true
	}
	return "herdrup can't write to the folder it's installed in, so it can't update itself.", true
}

// AppUpdate returns the state of the app's own update.
func (d *Desk) AppUpdate() AppUpdateState { return d.appUpdates.snapshot() }

// CheckAppUpdate checks for a newer version of the app now.
func (d *Desk) CheckAppUpdate(ctx context.Context) AppUpdateState {
	return d.appUpdates.check(ctx, false)
}

// InstallAppUpdate installs the newer version that the last check found
// and relaunches the app into it; AppUpdateChanged reports the progress.
func (d *Desk) InstallAppUpdate() error { return d.appUpdates.install() }

// openAppUpdates shows Settings, App updates in the page, once it can: the
// request waits in AppUpdatesPending until the page shows it (a notification
// click can launch the app before its window or page exists).
func (d *Desk) openAppUpdates() {
	d.mu.Lock()
	d.pendingAppUpdates = true
	d.mu.Unlock()
	_ = AppUpdateOpen.Broadcast(true)
}

// AppUpdatesPending reports an App updates request not yet shown.
func (d *Desk) AppUpdatesPending() bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.pendingAppUpdates
}

// AppUpdatesShown acknowledges that the page shows App updates.
func (d *Desk) AppUpdatesShown() {
	d.mu.Lock()
	d.pendingAppUpdates = false
	d.mu.Unlock()
}

// GetAppPreviews reports the "Get previews" switch of App updates: whether
// the app updates to previews too, not only to stable releases. Off until
// the owner turns it on.
func (d *Desk) GetAppPreviews() (bool, error) {
	file, err := d.readAppUpdateFile()
	return file.Previews, err
}

// AppReadsReleases reports whether this build follows the app's releases, so
// that the "Get previews" switch means something: App updates hides it
// otherwise. A package install that is up to date reads them too, though its
// phase is "disabled".
func (d *Desk) AppReadsReleases() bool {
	return d.appUpdates.readsReleases()
}

// SetAppPreviews turns updating to previews on or off, keeps the choice in
// app-update.json, and checks again when it changed, so App updates shows
// what the choice offers (a preview found before is dropped when it is off).
func (d *Desk) SetAppPreviews(on bool) error {
	if err := d.editAppUpdateFile(func(f *appUpdateFile) bool {
		changed := f.Previews != on
		f.Previews = on
		return changed
	}); err != nil {
		return err
	}
	if d.appUpdates.setPreviews(on) && !smokeEnabled() {
		go d.appUpdates.check(context.Background(), false)
	}
	return nil
}

// startAppUpdateChecks follows the releases the owner chose (stable ones,
// or previews too: GetAppPreviews) and checks for them in the background
// (never in smoke builds), also as the system wakes and the window gains
// focus (nudgeAppUpdates). A newer version found by a scheduled check is
// announced once, with a desktop notification.
func (d *Desk) startAppUpdateChecks() {
	d.followSavedAppPreviews()
	d.appUpdates.noticed = d.noticeAppUpdate
	mygo.Power.OnResume(d.nudgeAppUpdates)
	go d.appUpdates.run(context.Background(), appUpdateFirstCheck, appUpdateInterval, appUpdateSoon, appUpdateTick, d.appUpdateNudge)
}

// followSavedAppPreviews sets the updates to the saved previews choice:
// stable releases only when there is none or it can't be read.
func (d *Desk) followSavedAppPreviews() {
	previews, err := d.GetAppPreviews()
	if err != nil {
		log.Printf("app updates: %v; following stable releases", err)
	}
	d.appUpdates.setPreviews(previews)
}

// nudgeAppUpdates asks for a check if one is soon due; it never blocks.
func (d *Desk) nudgeAppUpdates() {
	select {
	case d.appUpdateNudge <- struct{}{}:
	default:
	}
}

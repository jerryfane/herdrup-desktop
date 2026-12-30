package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/jerryfane/herdrup-desktop/internal/bridge"
	"github.com/jerryfane/herdrup-desktop/internal/pairing"
)

// firstStepRelay counts one-time onboarding steps for new installs during
// their first 14 days (contract: SPEC-first-steps.md, MEASURING.md).
const firstStepRelay = "https://guest.herdrup.app/v1/first-step"

const (
	firstStepWindow      = 14 * 24 * time.Hour
	firstStepTimeout     = 10 * time.Second
	firstStepMaxAttempts = 5
)

const (
	stepOpened        = "opened"
	stepConnectTried  = "connect_tried"
	stepConnectFailed = "connect_failed"
	stepConnected     = "connected"
	stepAgentSeen     = "agent_seen"
	stepMessageSent   = "message_sent"
	stepPushAllowed   = "push_allowed"

	herdrOrdinary = "ordinary"
	herdrOurs     = "ours"

	reasonNoAnswer     = "no_answer"
	reasonLoginRefused = "login_refused"
	reasonHostKey      = "host_key"
	reasonHerdrMissing = "herdr_missing"
	reasonHerdrTooOld  = "herdr_too_old"
	reasonOther        = "other"
)

// firstStepURL is where first-step signals go. HERDRUP_FIRST_STEP_URL replaces
// the relay for tests; otherwise only release builds outside CI send
// (releaseTelemetry).
func firstStepURL() string {
	if url := os.Getenv("HERDRUP_FIRST_STEP_URL"); url != "" {
		return url
	}
	if !releaseTelemetry() {
		return ""
	}
	return firstStepRelay
}

// priorAppDataNames are files and folders written by earlier versions of this
// app in its user data directory. If any is present on the very first run of
// first-steps tracking, the install is an update of an existing install.
var priorAppDataNames = map[string]bool{
	"usage-ping.json":         true,
	"machines.json":           true,
	"machine.json":            true,
	"shared-connections.json": true,
	"guest-identity":          true,
	"guest-relabels.json":     true,
	"host-keys.json":          true,
	"notifications.json":      true,
	"voice.json":              true,
	"voice-key.json":          true,
	"prompts.json":            true,
	"terminals.json":          true,
	"open-folders.json":       true,
	"account-sync.json":       true,
	"sync-commit.json":        true,
	"sync-gone-shares.json":   true,
	"sync-sends":              true,
	"app-update.json":         true,
	"push-origins.json":       true,
	"saved-grams.json":        true,
	"web-approve-seq.json":    true,
	"crash-reports":           true,
	"cache":                   true,
	"account-refresh.lock":    true,
}

type firstStepPending struct {
	Step     string `json:"step"`
	Herdr    string `json:"herdr,omitempty"`
	Reason   string `json:"reason,omitempty"`
	Attempts int    `json:"attempts,omitempty"`
}

type firstStepsState struct {
	Existing  bool               `json:"existing,omitempty"`
	StartedAt int64              `json:"startedAt,omitempty"`
	MaxSeen   int64              `json:"maxSeen,omitempty"`
	Closed    bool               `json:"closed,omitempty"`
	Connected bool               `json:"connected,omitempty"`
	Sent      []string           `json:"sent,omitempty"`
	Exhausted []string           `json:"exhausted,omitempty"`
	Pending   []firstStepPending `json:"pending,omitempty"`
}

// firstStepBody is the exact JSON payload accepted by POST /v1/first-step.
type firstStepBody struct {
	V       int    `json:"v"`
	Install string `json:"install"`
	App     string `json:"app"`
	Version string `json:"version"`
	Build   string `json:"build"`
	Step    string `json:"step"`
	Herdr   string `json:"herdr,omitempty"`
	Reason  string `json:"reason,omitempty"`
}

// firstSteps records and sends one-time onboarding steps for brand-new
// installs within their first 14 days, under the same sharing switch and
// install ID as usagePing.
type firstSteps struct {
	dir     string
	path    string
	usage   *usagePing
	url     string
	app     string
	version string
	client  *http.Client
	now     func() time.Time

	mu        sync.Mutex
	uncertain bool
	cancel    context.CancelFunc
}

func newFirstSteps(dir string, usage *usagePing, app, version string) *firstSteps {
	return &firstSteps{
		dir:     dir,
		path:    filepath.Join(dir, "first-steps.json"),
		usage:   usage,
		app:     app,
		version: version,
		client:  &http.Client{Timeout: firstStepTimeout},
		now:     time.Now,
	}
}

func validFirstStep(step, herdr, reason string) bool {
	switch step {
	case stepOpened, stepConnectTried, stepAgentSeen, stepMessageSent, stepPushAllowed:
		return herdr == "" && reason == ""
	case stepConnected:
		return (herdr == herdrOrdinary || herdr == herdrOurs) && reason == ""
	case stepConnectFailed:
		if herdr != "" {
			return false
		}
		switch reason {
		case reasonNoAnswer, reasonLoginRefused, reasonHostKey, reasonHerdrMissing, reasonHerdrTooOld, reasonOther:
			return true
		}
		return false
	default:
		return false
	}
}

// firstStepFailureReason maps a connection or pairing error to the contract's
// fixed reason set. Never returns raw error text.
func firstStepFailureReason(err error) string {
	if err == nil {
		return reasonOther
	}
	var changed *bridge.HostKeyChangedError
	if errors.As(err, &changed) || errors.Is(err, pairing.ErrUnverified) {
		return reasonHostKey
	}
	if errors.Is(err, pairing.ErrRefused) || bridge.AuthFailed(err) {
		return reasonLoginRefused
	}
	if errors.Is(err, bridge.ErrHerdrNotInstalled) {
		return reasonHerdrMissing
	}
	if errors.Is(err, bridge.ErrHerdrIncompatible) {
		return reasonHerdrTooOld
	}
	var netErr net.Error
	if errors.Is(err, context.DeadlineExceeded) || errors.As(err, &netErr) || errors.Is(err, pairing.ErrUnreachable) {
		return reasonNoAnswer
	}
	return reasonOther
}

func (f *firstSteps) configured() bool {
	return f != nil && f.url != "" && f.app != "" && usagePingField.MatchString(f.version) && f.usage != nil
}

// start decides once on first launch whether this is a new install or an
// existing one. Call before crash.start() and usage.trigger() so fresh
// installs are not mistaken for existing ones.
func (f *firstSteps) start() {
	if !f.configured() {
		return
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	_, _ = f.ensureInitLocked()
}

func (f *firstSteps) hasPriorAppData() (prior bool, err error) {
	if f.usage != nil && f.usage.path != "" {
		if _, statErr := os.Stat(f.usage.path); statErr == nil {
			return true, nil
		} else if !errors.Is(statErr, os.ErrNotExist) {
			return false, statErr
		}
	}
	entries, err := os.ReadDir(f.dir)
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	for _, entry := range entries {
		name := entry.Name()
		if name == filepath.Base(f.path) {
			continue
		}
		if priorAppDataNames[name] || strings.HasPrefix(name, "sync-reset-") {
			return true, nil
		}
	}
	return false, nil
}

func (f *firstSteps) loadLocked() (firstStepsState, bool, error) {
	var state firstStepsState
	data, err := os.ReadFile(f.path)
	if errors.Is(err, os.ErrNotExist) {
		return state, false, nil
	}
	if err != nil {
		return state, false, err
	}
	if err := json.Unmarshal(data, &state); err != nil {
		return state, true, err
	}
	return state, true, nil
}

func (f *firstSteps) saveLocked(state firstStepsState) error {
	data, err := json.Marshal(state)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(f.path), 0o700); err != nil {
		return err
	}
	tmp := f.path + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	if err = os.Rename(tmp, f.path); err != nil {
		_ = os.Remove(tmp)
	}
	return err
}

// ensureInitLocked loads first-steps.json or decides new-vs-existing on the
// very first run. Any unreadable state fails closed (uncertain = true: not new,
// send nothing).
func (f *firstSteps) ensureInitLocked() (firstStepsState, bool) {
	if f.uncertain {
		return firstStepsState{Existing: true}, false
	}
	state, exists, err := f.loadLocked()
	if err != nil {
		f.uncertain = true
		return firstStepsState{Existing: true}, false
	}
	if exists {
		if !state.Existing && state.StartedAt <= 0 {
			f.uncertain = true
			return firstStepsState{Existing: true}, false
		}
		return state, true
	}
	prior, err := f.hasPriorAppData()
	if err != nil {
		f.uncertain = true
		return firstStepsState{Existing: true}, false
	}
	if prior {
		state = firstStepsState{Existing: true}
	} else {
		nowUnix := f.now().UTC().Unix()
		state = firstStepsState{StartedAt: nowUnix, MaxSeen: nowUnix}
	}
	if err := f.saveLocked(state); err != nil {
		f.uncertain = true
		return firstStepsState{Existing: true}, false
	}
	return state, true
}

func (f *firstSteps) windowOpenLocked(state *firstStepsState, now time.Time) (open bool, changed bool) {
	if state.Existing || state.Closed || state.StartedAt <= 0 {
		return false, false
	}
	nowUnix := now.UTC().Unix()
	if nowUnix > state.MaxSeen {
		state.MaxSeen = nowUnix
		changed = true
	}
	effective := max(state.MaxSeen, state.StartedAt)
	if effective-state.StartedAt >= int64(firstStepWindow/time.Second) {
		state.Closed = true
		state.Pending = nil
		return false, true
	}
	return true, changed
}

// setEnabled responds to the shared "Share anonymous usage" switch. Turning
// off cancels any in-flight send and clears any pending unsent steps so
// nothing is stored for sending while off or re-sent if switched back on. It
// returns why they could not be cleared.
func (f *firstSteps) setEnabled(on bool) error {
	if f == nil {
		return nil
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if on {
		return nil
	}
	if f.cancel != nil {
		f.cancel()
	}
	state, exists, err := f.loadLocked()
	if err != nil && exists {
		// A damaged file: whatever it held goes, and as before nothing is ever sent from it.
		return f.saveLocked(firstStepsState{Existing: true})
	}
	if err != nil || !exists || len(state.Pending) == 0 {
		return err
	}
	state.Pending = nil
	return f.saveLocked(state)
}

// record queues step for sending (if this is a new install within 14 days,
// sharing is on, and the step has not been sent yet) and triggers an
// asynchronous flush.
func (f *firstSteps) record(step, herdr, reason string) {
	if f.queue(step, herdr, reason) {
		go f.flush()
	}
}

// queue applies all local rules and saves any newly pending step without
// starting network I/O. It reports whether a flush should run.
func (f *firstSteps) queue(step, herdr, reason string) bool {
	if !f.configured() || !validFirstStep(step, herdr, reason) {
		return false
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	enabled, err := f.usage.enabled()
	if err != nil || !enabled {
		return false
	}
	state, ok := f.ensureInitLocked()
	if !ok {
		return false
	}
	// A repeated board update is not a new occasion to retry other steps.
	// Opening the app is: retry any steps left pending at the previous exit.
	duplicate := slices.Contains(state.Sent, step) || slices.Contains(state.Exhausted, step) || hasPendingStep(state.Pending, step)
	if step != stepOpened && (duplicate || (step == stepConnectFailed && state.Connected)) {
		return false
	}
	open, changed := f.windowOpenLocked(&state, f.now())
	if !open {
		if changed {
			_ = f.saveLocked(state)
		}
		return false
	}
	if step == stepConnected && !state.Connected {
		state.Connected = true
		changed = true
	}
	if !duplicate {
		state.Pending = append(state.Pending, firstStepPending{Step: step, Herdr: herdr, Reason: reason})
		changed = true
	}
	if changed {
		if err := f.saveLocked(state); err != nil {
			return false
		}
	}
	return len(state.Pending) > 0
}

func hasPendingStep(pending []firstStepPending, step string) bool {
	for _, item := range pending {
		if item.Step == step {
			return true
		}
	}
	return false
}

// flush tries once to send each pending step. If new steps are queued while a
// pass is running, another pass runs for those untried steps; any step that
// already failed in this run is not tried again until a later launch or step.
// Returns how many steps the relay accepted with 204 during this run.
func (f *firstSteps) flush() int {
	if !f.configured() {
		return 0
	}
	f.mu.Lock()
	if f.cancel != nil {
		f.mu.Unlock()
		return 0
	}
	state, ok := f.ensureInitLocked()
	if !ok {
		f.mu.Unlock()
		return 0
	}
	open, changed := f.windowOpenLocked(&state, f.now())
	if changed {
		_ = f.saveLocked(state)
	}
	if !open || len(state.Pending) == 0 {
		f.mu.Unlock()
		return 0
	}
	snapshot := slices.Clone(state.Pending)
	ctx, cancel := context.WithCancel(context.Background())
	f.cancel = cancel
	f.mu.Unlock()

	cleared := false
	defer func() {
		if cleared {
			return
		}
		f.mu.Lock()
		cancel()
		f.cancel = nil
		f.mu.Unlock()
	}()

	accepted := 0
	tried := make(map[string]bool, len(snapshot))
	for {
		stopped := false
		for _, item := range snapshot {
			if ctx.Err() != nil {
				stopped = true
				break
			}
			tried[item.Step] = true
			if item.Attempts >= firstStepMaxAttempts || !validFirstStep(item.Step, item.Herdr, item.Reason) {
				f.dropPending(item.Step)
				continue
			}
			install, enabled, err := f.usage.installID()
			if err != nil || !enabled || install == "" {
				stopped = true
				break
			}
			sent, networkErr := f.send(ctx, install, item)
			if sent {
				if f.markSent(item.Step) {
					accepted++
				}
				continue
			}
			if ctx.Err() != nil {
				stopped = true
				break
			}
			f.noteAttemptFailed(item.Step)
			if networkErr {
				stopped = true
				break
			}
		}

		f.mu.Lock()
		if stopped || ctx.Err() != nil {
			cancel()
			f.cancel = nil
			cleared = true
			f.mu.Unlock()
			return accepted
		}
		state, ok := f.ensureInitLocked()
		if !ok {
			cancel()
			f.cancel = nil
			cleared = true
			f.mu.Unlock()
			return accepted
		}
		open, changed := f.windowOpenLocked(&state, f.now())
		if changed {
			_ = f.saveLocked(state)
		}
		if !open {
			cancel()
			f.cancel = nil
			cleared = true
			f.mu.Unlock()
			return accepted
		}
		var next []firstStepPending
		for _, item := range state.Pending {
			if !tried[item.Step] {
				next = append(next, item)
			}
		}
		if len(next) == 0 {
			cancel()
			f.cancel = nil
			cleared = true
			f.mu.Unlock()
			return accepted
		}
		snapshot = next
		f.mu.Unlock()
	}
}

func (f *firstSteps) send(ctx context.Context, install string, item firstStepPending) (accepted bool, networkErr bool) {
	body, err := json.Marshal(firstStepBody{
		V:       1,
		Install: install,
		App:     f.app,
		Version: f.version,
		Build:   f.version,
		Step:    item.Step,
		Herdr:   item.Herdr,
		Reason:  item.Reason,
	})
	if err != nil {
		return false, false
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, f.url, bytes.NewReader(body))
	if err != nil {
		return false, false
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := f.client.Do(req)
	if err != nil {
		return false, true
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	return resp.StatusCode == http.StatusNoContent, false
}

func (f *firstSteps) markSent(step string) bool {
	enabled, err := f.usage.enabled()
	if err != nil || !enabled {
		return false
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	state, exists, err := f.loadLocked()
	if err != nil || !exists || state.Existing || state.Closed {
		return false
	}
	if !hasPendingStep(state.Pending, step) {
		return false
	}
	state.Pending = slices.DeleteFunc(state.Pending, func(p firstStepPending) bool { return p.Step == step })
	if !slices.Contains(state.Sent, step) {
		state.Sent = append(state.Sent, step)
	}
	return f.saveLocked(state) == nil
}

func (f *firstSteps) noteAttemptFailed(step string) {
	enabled, err := f.usage.enabled()
	if err != nil || !enabled {
		return
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	state, exists, err := f.loadLocked()
	if err != nil || !exists || state.Existing || state.Closed {
		return
	}
	changed := false
	kept := state.Pending[:0]
	for _, p := range state.Pending {
		if p.Step == step {
			p.Attempts++
			changed = true
			if p.Attempts >= firstStepMaxAttempts {
				state.Exhausted = append(state.Exhausted, step)
				continue
			}
		}
		kept = append(kept, p)
	}
	if changed {
		state.Pending = kept
		_ = f.saveLocked(state)
	}
}

func (f *firstSteps) dropPending(step string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	state, exists, err := f.loadLocked()
	if err != nil || !exists {
		return
	}
	before := len(state.Pending)
	state.Pending = slices.DeleteFunc(state.Pending, func(p firstStepPending) bool { return p.Step == step })
	if len(state.Pending) != before {
		_ = f.saveLocked(state)
	}
}

func (f *firstSteps) recordOpened()       { f.record(stepOpened, "", "") }
func (f *firstSteps) recordConnectTried() { f.record(stepConnectTried, "", "") }
func (f *firstSteps) recordConnectFailed(err error) {
	f.record(stepConnectFailed, "", firstStepFailureReason(err))
}
func (f *firstSteps) recordConnected(ordinary bool) {
	herdrKind := herdrOurs
	if ordinary {
		herdrKind = herdrOrdinary
	}
	f.record(stepConnected, herdrKind, "")
}
func (f *firstSteps) recordAgentSeen()   { f.record(stepAgentSeen, "", "") }
func (f *firstSteps) recordMessageSent() { f.record(stepMessageSent, "", "") }
func (f *firstSteps) recordPushAllowed() { f.record(stepPushAllowed, "", "") }

// NoteConnectTried reports that the user started pairing or adding a computer.
func (d *Desk) NoteConnectTried() {
	if d != nil && d.firstSteps != nil {
		d.firstSteps.recordConnectTried()
	}
}

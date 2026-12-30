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
	"sync"
	"time"

	"github.com/jerryfane/herdrup-desktop/internal/bridge"
	"github.com/jerryfane/herdrup-desktop/internal/pairing"
)

// firstStepRelay counts one-time onboarding steps for new installs during
// their first 14 days (docs/DESIGN.md, usage count).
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

// priorAppDataNames settle that an earlier version ran here: a saved or
// shared computer, the keys made for one, or what the app keeps without any.
// Most releases also left the usage count's file (usagePing.path), which
// hasPriorAppData reads first; Android's did so only from .35 on.
var priorAppDataNames = []string{
	"machines.json", "machine.json", "identities", "shared-connections.json", "guest-identity",
	"prompts.json", "notifications.json", "account-sync.json", "voice.json", "push-origins.json", "host-keys.json", "open-folders.json",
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
	for _, name := range priorAppDataNames {
		if _, statErr := os.Stat(filepath.Join(f.dir, name)); statErr == nil {
			return true, nil
		} else if !errors.Is(statErr, os.ErrNotExist) {
			return false, statErr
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

// queue applies all local rules and saves a newly pending step without
// starting network I/O. It reports whether it added one.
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
	if slices.Contains(state.Sent, step) || slices.Contains(state.Exhausted, step) || hasPendingStep(state.Pending, step) ||
		(step == stepConnectFailed && state.Connected) {
		return false
	}
	open, changed := f.windowOpenLocked(&state, f.now())
	if !open {
		if changed {
			_ = f.saveLocked(state)
		}
		return false
	}
	if step == stepConnected {
		state.Connected = true
	}
	state.Pending = append(state.Pending, firstStepPending{Step: step, Herdr: herdr, Reason: reason})
	return f.saveLocked(state) == nil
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

	accepted := 0
	tried := make(map[string]bool, len(snapshot))
	for len(snapshot) > 0 {
		sent, stopped := f.sendPass(ctx, snapshot, tried)
		accepted += sent
		snapshot = f.nextPass(stopped || ctx.Err() != nil, tried)
	}
	return accepted
}

// sendPass tries each step once. It reports how many the relay accepted, and
// whether the run must end: sharing went off, or the network does not answer.
func (f *firstSteps) sendPass(ctx context.Context, steps []firstStepPending, tried map[string]bool) (accepted int, stopped bool) {
	for _, item := range steps {
		if ctx.Err() != nil {
			return accepted, true
		}
		tried[item.Step] = true
		if item.Attempts >= firstStepMaxAttempts || !validFirstStep(item.Step, item.Herdr, item.Reason) {
			f.dropPending(item.Step)
			continue
		}
		install, enabled, err := f.usage.installID()
		if err != nil || !enabled || install == "" {
			return accepted, true
		}
		sent, networkErr := f.send(ctx, install, item)
		if sent {
			if f.markSent(item.Step) {
				accepted++
			}
			continue
		}
		if ctx.Err() != nil {
			return accepted, true
		}
		f.noteAttemptFailed(item.Step)
		if networkErr {
			return accepted, true
		}
	}
	return accepted, false
}

// nextPass returns the steps queued since the run began that it has not
// tried. With none left it ends the run, under the same lock: a step queued
// after that starts a run of its own.
func (f *firstSteps) nextPass(stopped bool, tried map[string]bool) []firstStepPending {
	f.mu.Lock()
	defer f.mu.Unlock()
	var next []firstStepPending
	if !stopped {
		if state, ok := f.ensureInitLocked(); ok {
			open, changed := f.windowOpenLocked(&state, f.now())
			if changed {
				_ = f.saveLocked(state)
			}
			if open {
				next = slices.DeleteFunc(state.Pending, func(p firstStepPending) bool { return tried[p.Step] })
			}
		}
	}
	if len(next) == 0 {
		f.cancel()
		f.cancel = nil
	}
	return next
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

// recordOpened also tries the steps an earlier launch left unsent, so it is
// for app start only: each call uses up one of their attempts.
func (f *firstSteps) recordOpened() {
	f.queue(stepOpened, "", "")
	go f.flush()
}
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

// NoteConnectTried reports that the user started pairing or adding a computer:
// the page says so when it opens the way to do it, finished or not.
func (d *Desk) NoteConnectTried() {
	d.firstSteps.recordConnectTried()
}

package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jerryfane/herdrup-desktop/internal/bridge"
	"github.com/jerryfane/herdrup-desktop/internal/pairing"
)

func testFirstSteps(t *testing.T, url string) (*firstSteps, *usagePing, *pingClock) {
	t.Helper()
	dir := t.TempDir()
	clock := &pingClock{t: time.Date(2026, 12, 28, 10, 0, 0, 0, time.UTC)}
	u := newUsagePing(filepath.Join(dir, "usage-ping.json"), "desktop-linux", "0.1.2-preview.35")
	u.url, u.now = url, clock.now
	f := newFirstSteps(dir, u, "desktop-linux", "0.1.2-preview.35")
	f.url, f.now = url, clock.now
	return f, u, clock
}

func readFirstStepsState(t *testing.T, f *firstSteps) firstStepsState {
	t.Helper()
	data, err := os.ReadFile(f.path)
	if err != nil {
		t.Fatal(err)
	}
	var state firstStepsState
	if err := json.Unmarshal(data, &state); err != nil {
		t.Fatal(err)
	}
	return state
}

func TestFirstStepsSendsExactContractBodiesAndSharesInstallID(t *testing.T) {
	stub, srv := newPingStub(t)
	f, u, _ := testFirstSteps(t, srv.URL+"/v1/first-step")
	f.start()

	if !f.queue(stepOpened, "", "") || f.flush() != 1 {
		t.Fatal("opened step was not accepted")
	}
	uState, _ := readPingState(t, u)
	if !installPattern.MatchString(uState.Install) {
		t.Fatalf("install ID %q is malformed", uState.Install)
	}
	wantOpened := fmt.Sprintf(
		`{"v":1,"install":%q,"app":"desktop-linux","version":"0.1.2-preview.35","build":"0.1.2-preview.35","step":"opened"}`,
		uState.Install,
	)
	if stub.count() != 1 || stub.body(0) != wantOpened {
		t.Fatalf("bodies = %q, want [%s]", stub.bodies, wantOpened)
	}
	if stub.requests[0] != "POST /v1/first-step" || stub.types[0] != "application/json" {
		t.Fatalf("request = %q Content-Type %q", stub.requests[0], stub.types[0])
	}

	// connect_failed carries reason and no herdr.
	if !f.queue(stepConnectFailed, "", reasonNoAnswer) || f.flush() != 1 {
		t.Fatal("connect_failed was not accepted")
	}
	wantFailed := fmt.Sprintf(
		`{"v":1,"install":%q,"app":"desktop-linux","version":"0.1.2-preview.35","build":"0.1.2-preview.35","step":"connect_failed","reason":"no_answer"}`,
		uState.Install,
	)
	if stub.body(1) != wantFailed {
		t.Fatalf("connect_failed body = %s, want %s", stub.body(1), wantFailed)
	}

	// connected carries herdr and no reason.
	if !f.queue(stepConnected, herdrOrdinary, "") || f.flush() != 1 {
		t.Fatal("connected was not accepted")
	}
	wantConnected := fmt.Sprintf(
		`{"v":1,"install":%q,"app":"desktop-linux","version":"0.1.2-preview.35","build":"0.1.2-preview.35","step":"connected","herdr":"ordinary"}`,
		uState.Install,
	)
	if stub.body(2) != wantConnected {
		t.Fatalf("connected body = %s, want %s", stub.body(2), wantConnected)
	}

	// Remaining steps share the exact same install ID and omit herdr/reason.
	for _, step := range []string{stepConnectTried, stepAgentSeen, stepMessageSent, stepPushAllowed} {
		if !f.queue(step, "", "") || f.flush() != 1 {
			t.Fatalf("step %q was not accepted", step)
		}
		got := stub.body(stub.count() - 1)
		if strings.Contains(got, `"herdr"`) || strings.Contains(got, `"reason"`) {
			t.Fatalf("step %q carried forbidden fields: %s", step, got)
		}
		if !strings.Contains(got, `"install":"`+uState.Install+`"`) {
			t.Fatalf("step %q did not reuse install ID: %s", step, got)
		}
	}

	// Duplicate steps never send again.
	if f.queue(stepOpened, "", "") || f.flush() != 0 || stub.count() != 7 {
		t.Fatalf("duplicate step sent again: count=%d", stub.count())
	}
}

func TestFirstStepsAndroidAppField(t *testing.T) {
	stub, srv := newPingStub(t)
	dir := t.TempDir()
	u := newUsagePing(filepath.Join(dir, "usage-ping.json"), usagePingApp("android"), "0.1.2-preview.35")
	f := newFirstSteps(dir, u, usagePingApp("android"), "0.1.2-preview.35")
	f.url = srv.URL + "/v1/first-step"
	f.start()

	if !f.queue(stepPushAllowed, "", "") || f.flush() != 1 {
		t.Fatal("android push_allowed was not accepted")
	}
	if !strings.Contains(stub.body(0), `"app":"android"`) || !strings.Contains(stub.body(0), `"step":"push_allowed"`) {
		t.Fatalf("android body = %s", stub.body(0))
	}
}

func TestFirstStepsValidatesSchemaStrictly(t *testing.T) {
	stub, srv := newPingStub(t)
	f, _, _ := testFirstSteps(t, srv.URL+"/v1/first-step")
	f.start()

	bad := []struct{ step, herdr, reason string }{
		{"unknown", "", ""},
		{stepOpened, herdrOurs, ""},
		{stepOpened, "", reasonOther},
		{stepConnected, "", ""},
		{stepConnected, "weird", ""},
		{stepConnected, herdrOurs, reasonOther},
		{stepConnectFailed, "", ""},
		{stepConnectFailed, "", "bogus_reason"},
		{stepConnectFailed, herdrOurs, reasonNoAnswer},
	}
	for _, tc := range bad {
		if f.queue(tc.step, tc.herdr, tc.reason) {
			t.Fatalf("accepted invalid step %+v", tc)
		}
	}
	if stub.count() != 0 {
		t.Fatalf("sent %d invalid requests", stub.count())
	}
}

func TestFirstStepsConnectFailedOnlyFirstAndOnlyBeforeConnected(t *testing.T) {
	// Case 1: connected first -> connect_failed is ignored.
	stub1, srv1 := newPingStub(t)
	f1, _, _ := testFirstSteps(t, srv1.URL+"/v1/first-step")
	f1.start()
	f1.queue(stepConnected, herdrOurs, "")
	f1.flush()
	f1.queue(stepConnectFailed, "", reasonHostKey)
	f1.flush()
	if stub1.count() != 1 || !strings.Contains(stub1.body(0), `"step":"connected"`) {
		t.Fatalf("connect_failed sent after connected: %q", stub1.bodies)
	}

	// Case 2: two failures -> only the first reason is kept and sent.
	stub2, srv2 := newPingStub(t)
	f2, _, _ := testFirstSteps(t, srv2.URL+"/v1/first-step")
	f2.start()
	f2.queue(stepConnectFailed, "", reasonLoginRefused)
	f2.queue(stepConnectFailed, "", reasonHerdrMissing)
	f2.flush()
	if stub2.count() != 1 || !strings.Contains(stub2.body(0), `"reason":"login_refused"`) {
		t.Fatalf("want only first failure reason login_refused, got %q", stub2.bodies)
	}
}

func TestFirstStepsUpdateOfExistingInstallSendsNothing(t *testing.T) {
	for _, existingFile := range []string{"usage-ping.json", "machines.json", "identities"} {
		t.Run(existingFile, func(t *testing.T) {
			stub, srv := newPingStub(t)
			f, _, _ := testFirstSteps(t, srv.URL+"/v1/first-step")
			if err := os.WriteFile(filepath.Join(f.dir, existingFile), []byte(`{}`), 0o600); err != nil {
				t.Fatal(err)
			}
			f.start()
			if f.queue(stepOpened, "", "") || f.flush() != 0 || stub.count() != 0 {
				t.Fatalf("existing install (%s) sent %d steps", existingFile, stub.count())
			}
			state := readFirstStepsState(t, f)
			if !state.Existing || state.StartedAt != 0 {
				t.Fatalf("state = %+v, want Existing=true StartedAt=0", state)
			}

			// Even if the prior file is removed later, the install never becomes new.
			_ = os.Remove(filepath.Join(f.dir, existingFile))
			fresh := newFirstSteps(f.dir, f.usage, f.app, f.version)
			fresh.url, fresh.now = f.url, f.now
			fresh.start()
			if fresh.queue(stepOpened, "", "") || fresh.flush() != 0 || stub.count() != 0 {
				t.Fatalf("existing install became new after removing %s", existingFile)
			}
		})
	}

	// Corrupt first-steps.json fails closed: not new, sends nothing.
	t.Run("corrupt state fails closed", func(t *testing.T) {
		stub, srv := newPingStub(t)
		f, _, _ := testFirstSteps(t, srv.URL+"/v1/first-step")
		if err := os.WriteFile(f.path, []byte(`{broken`), 0o600); err != nil {
			t.Fatal(err)
		}
		f.start()
		if f.queue(stepOpened, "", "") || f.flush() != 0 || stub.count() != 0 {
			t.Fatalf("corrupt state sent %d steps", stub.count())
		}
	})
}

func TestFirstStepsStopsAfter14DaysAndClockSetBackDoesNotReopen(t *testing.T) {
	stub, srv := newPingStub(t)
	f, u, clock := testFirstSteps(t, srv.URL+"/v1/first-step")
	f.start()

	// Day 0: works.
	if !f.queue(stepOpened, "", "") || f.flush() != 1 {
		t.Fatal("day 0 opened failed")
	}
	// Day 13: still within 14 days.
	clock.set(clock.now().Add(13 * 24 * time.Hour))
	if !f.queue(stepConnectTried, "", "") || f.flush() != 1 {
		t.Fatal("day 13 connect_tried failed")
	}
	// Day 14: closes permanently.
	clock.set(clock.now().Add(24 * time.Hour))
	if f.queue(stepAgentSeen, "", "") || f.flush() != 0 || stub.count() != 2 {
		t.Fatalf("day 14 sent step: count=%d", stub.count())
	}
	if state := readFirstStepsState(t, f); !state.Closed {
		t.Fatalf("expected state.Closed=true after 14 days, got %+v", state)
	}

	// Clock set back to day 2: must NOT reopen, even on a fresh process.
	clock.set(time.Date(2026, 12, 30, 10, 0, 0, 0, time.UTC))
	fresh := newFirstSteps(f.dir, u, f.app, f.version)
	fresh.url, fresh.now = f.url, clock.now
	fresh.start()
	if fresh.queue(stepAgentSeen, "", "") || fresh.flush() != 0 || stub.count() != 2 {
		t.Fatalf("clock set back reopened first steps: count=%d", stub.count())
	}
}

func TestFirstStepsSwitchOffAndOn(t *testing.T) {
	stub, srv := newPingStub(t)
	stub.status = http.StatusInternalServerError // keep step pending before switching off
	f, u, _ := testFirstSteps(t, srv.URL+"/v1/first-step")
	f.start()

	f.queue(stepOpened, "", "")
	if f.flush() != 0 {
		t.Fatal("500 should not count as sent")
	}
	if state := readFirstStepsState(t, f); len(state.Pending) != 1 {
		t.Fatalf("expected 1 pending step before off, got %+v", state.Pending)
	}

	// Switch off: clears pending, stores nothing while off, sends nothing.
	if err := u.setEnabled(false); err != nil {
		t.Fatal(err)
	}
	f.setEnabled(false)
	if state := readFirstStepsState(t, f); len(state.Pending) != 0 {
		t.Fatalf("pending not cleared on off: %+v", state.Pending)
	}
	stub.mu.Lock()
	stub.status = http.StatusNoContent
	stub.mu.Unlock()
	if f.queue(stepConnectTried, "", "") || f.flush() != 0 {
		t.Fatal("step queued or sent while off")
	}
	if state := readFirstStepsState(t, f); len(state.Pending) != 0 {
		t.Fatalf("step stored while off: %+v", state.Pending)
	}

	// Switch back on: old pending & steps from while off are NOT sent; new steps ARE sent with the new ID.
	if err := u.setEnabled(true); err != nil {
		t.Fatal(err)
	}
	f.setEnabled(true)
	if f.flush() != 0 {
		t.Fatal("steps from before/while off should not be sent after switching on")
	}
	beforeCount := stub.count()
	if !f.queue(stepAgentSeen, "", "") || f.flush() != 1 {
		t.Fatal("step after switching back on was not sent")
	}
	if stub.count() != beforeCount+1 || !strings.Contains(stub.body(stub.count()-1), `"step":"agent_seen"`) {
		t.Fatalf("unexpected bodies after switching on: %q", stub.bodies)
	}
}

func TestFirstStepsOfflineThenLaterAndRetryCap(t *testing.T) {
	stub, srv := newPingStub(t)
	stub.status = http.StatusServiceUnavailable
	f, _, _ := testFirstSteps(t, srv.URL+"/v1/first-step")
	f.start()

	// Offline / 503: queued and tried once, not in a loop.
	f.queue(stepOpened, "", "")
	if n := f.flush(); n != 0 {
		t.Fatalf("503 accepted %d steps", n)
	}
	if stub.count() != 1 {
		t.Fatalf("got %d attempts for one flush, want 1", stub.count())
	}
	// A 200 OK is also NOT 204, so it does not count as sent.
	stub.mu.Lock()
	stub.status = http.StatusOK
	stub.mu.Unlock()
	if n := f.flush(); n != 0 {
		t.Fatalf("200 OK accepted %d steps, want only 204", n)
	}

	// Relay comes back with 204: pending step is now delivered and marked sent.
	stub.mu.Lock()
	stub.status = http.StatusNoContent
	stub.mu.Unlock()
	if n := f.flush(); n != 1 {
		t.Fatalf("offline step not sent once back online: accepted=%d", n)
	}
	state := readFirstStepsState(t, f)
	if len(state.Pending) != 0 || len(state.Sent) != 1 || state.Sent[0] != stepOpened {
		t.Fatalf("unexpected state after recovery: %+v", state)
	}

	// Retry cap: a permanently failing step stops after firstStepMaxAttempts.
	stub.mu.Lock()
	stub.status = http.StatusInternalServerError
	stub.mu.Unlock()
	f.queue(stepConnectTried, "", "")
	before := stub.count()
	for range firstStepMaxAttempts + 3 {
		f.flush()
	}
	if got := stub.count() - before; got != firstStepMaxAttempts {
		t.Fatalf("retried %d times, want cap of %d", got, firstStepMaxAttempts)
	}
}

func TestFirstStepsRepeatedBoardsDoNotSpendOrResetRetryBudget(t *testing.T) {
	stub, srv := newPingStub(t)
	stub.status = http.StatusServiceUnavailable
	f, usage, clock := testFirstSteps(t, srv.URL+"/v1/first-step")
	f.start()
	f.queue(stepAgentSeen, "", "")
	f.flush()
	for range 40 {
		if f.queue(stepAgentSeen, "", "") {
			f.flush()
		}
		if n := stub.count(); n != 1 {
			t.Fatalf("repeated board snapshots caused %d attempts, want one", n)
		}
	}
	for range firstStepMaxAttempts - 1 {
		f.flush()
	}
	reopened := newFirstSteps(f.dir, usage, f.app, f.version)
	reopened.url, reopened.now = f.url, clock.now
	reopened.start()
	if reopened.queue(stepAgentSeen, "", "") {
		reopened.flush()
	}
	if n := stub.count(); n != firstStepMaxAttempts {
		t.Fatalf("restart reset the retry budget: %d attempts", n)
	}
}

// Opening the app sends what an earlier launch left; a step seen again does not.
func TestFirstStepsOpeningRetriesWhatWasLeft(t *testing.T) {
	stub, srv := newPingStub(t)
	stub.status = http.StatusServiceUnavailable
	f, usage, clock := testFirstSteps(t, srv.URL+"/v1/first-step")
	f.start()
	f.queue(stepOpened, "", "")
	f.queue(stepAgentSeen, "", "")
	f.flush()

	stub.mu.Lock()
	stub.status = http.StatusNoContent
	stub.mu.Unlock()
	reopened := newFirstSteps(f.dir, usage, f.app, f.version)
	reopened.url, reopened.now = f.url, clock.now
	reopened.start()
	if reopened.queue(stepOpened, "", "") {
		t.Fatal("a step already waiting was added again")
	}
	reopened.recordOpened()
	deadline := time.Now().Add(5 * time.Second)
	for len(readFirstStepsState(t, reopened).Sent) < 2 {
		if time.Now().After(deadline) {
			t.Fatalf("steps left by the earlier launch were not sent: %+v", readFirstStepsState(t, reopened))
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func TestFirstStepsCannotSaveOverDirectory(t *testing.T) {
	f, _, _ := testFirstSteps(t, "http://localhost")
	if err := os.Mkdir(f.path, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := f.saveLocked(firstStepsState{Existing: true}); err == nil {
		t.Fatal("reported success without persisting the existing-install decision")
	}
}

func TestFirstStepsDemoModeSendsNothing(t *testing.T) {
	stub, srv := newPingStub(t)
	d := newDesk(t.TempDir())
	t.Cleanup(d.Disconnect)
	d.usage.app, d.usage.version = "desktop-linux", "0.1.2-preview.35"
	d.firstSteps.app, d.firstSteps.version, d.firstSteps.url = "desktop-linux", "0.1.2-preview.35", srv.URL+"/v1/first-step"
	d.firstSteps.start()

	d.ConnectDemo()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if b := d.Board(); b != nil && b.Board.Total > 0 {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if b := d.Board(); b == nil || b.Board.Total == 0 {
		t.Fatal("demo board did not populate")
	}
	if _, err := d.OpenAgentView(AgentTarget{MachineID: demoMachineID, Session: demoSession, PaneID: "demo:p1"}, "tok-demo-1"); err != nil {
		t.Fatalf("OpenAgentView(demo:p1): %v", err)
	}
	if _, err := d.ChatPrompt(context.Background(), "tok-demo-1", "hello demo"); err != nil {
		t.Fatalf("ChatPrompt(demo): %v", err)
	}
	d.firstSteps.flush()
	if stub.count() != 0 {
		t.Fatalf("demo mode sent %d first-step requests: %q", stub.count(), stub.bodies)
	}
}

func TestFirstStepURLGate(t *testing.T) {
	savedSmoke, savedRelease, savedInTest := smoke, release, inTest
	t.Cleanup(func() { smoke, release, inTest = savedSmoke, savedRelease, savedInTest })
	t.Setenv("HERDRUP_FIRST_STEP_URL", "")
	t.Setenv("HERDRUP_REF_STATE", "")
	t.Setenv("HERDRUP_NO_TELEMETRY", "")
	t.Setenv("GITHUB_ACTIONS", "")
	t.Setenv("CI", "")

	release = "1"
	smoke = ""
	if got := firstStepURL(); got != "" {
		t.Fatalf("Go test binary got %q, want empty", got)
	}
	inTest = func() bool { return false }
	release = ""
	if got := firstStepURL(); got != "" {
		t.Fatalf("local build got %q, want empty", got)
	}
	release = "1"
	if got := firstStepURL(); got != firstStepRelay {
		t.Fatalf("release build got %q, want %q", got, firstStepRelay)
	}
	t.Setenv("CI", "true")
	if got := firstStepURL(); got != "" {
		t.Fatalf("CI build got %q, want empty", got)
	}
	t.Setenv("CI", "")
	t.Setenv("GITHUB_ACTIONS", "true")
	if got := firstStepURL(); got != "" {
		t.Fatalf("GITHUB_ACTIONS build got %q, want empty", got)
	}
	t.Setenv("GITHUB_ACTIONS", "")
	t.Setenv("HERDRUP_NO_TELEMETRY", "1")
	if got := firstStepURL(); got != "" {
		t.Fatalf("HERDRUP_NO_TELEMETRY=1 got %q, want empty", got)
	}
	t.Setenv("HERDRUP_NO_TELEMETRY", "")
	t.Setenv("HERDRUP_FIRST_STEP_URL", "http://127.0.0.1:9/v1/first-step")
	if got := firstStepURL(); got != "http://127.0.0.1:9/v1/first-step" {
		t.Fatalf("override got %q", got)
	}
}

func TestFirstStepFailureReasonMapping(t *testing.T) {
	cases := []struct {
		name string
		err  error
		want string
	}{
		{"host key changed", &bridge.HostKeyChangedError{HostPort: "box:22"}, reasonHostKey},
		{"auth refused", errors.New("ssh: unable to authenticate, attempted methods [none publickey]"), reasonLoginRefused},
		{"bad key", errors.New("read private key: invalid"), reasonLoginRefused},
		{"herdr missing", bridge.ErrHerdrNotInstalled, reasonHerdrMissing},
		{"herdr too old", bridge.ErrHerdrIncompatible, reasonHerdrTooOld},
		{"timeout", context.DeadlineExceeded, reasonNoAnswer},
		{"net op error", &net.OpError{Op: "dial", Net: "tcp", Err: errors.New("connection refused")}, reasonNoAnswer},
		{"dns error", &net.DNSError{Name: "box.example", Err: "no such host"}, reasonNoAnswer},
		{"pairing unreachable", pairing.ErrUnreachable, reasonNoAnswer},
		{"pairing declined", pairing.ErrRefused, reasonLoginRefused},
		{"pairing unverified", pairing.ErrUnverified, reasonHostKey},
		{"other", errors.New("something unexpected"), reasonOther},
		{"nil", nil, reasonOther},
	}
	for _, tc := range cases {
		if got := firstStepFailureReason(tc.err); got != tc.want {
			t.Errorf("%s: got %q, want %q", tc.name, got, tc.want)
		}
	}
}

// The handler returning doesn't mean the client has persisted the response.
func waitForFirstStepFlush(t *testing.T, f *firstSteps) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for {
		f.mu.Lock()
		active := f.cancel != nil
		f.mu.Unlock()
		if !active {
			return
		}
		if time.Now().After(deadline) {
			t.Fatal("first-step flush did not finish")
		}
		time.Sleep(time.Millisecond)
	}
}

func TestFirstStepsConcurrentRecordDuringFlush(t *testing.T) {
	firstStarted := make(chan struct{})
	releaseFirst := make(chan struct{})
	doneSecond := make(chan struct{})

	var mu sync.Mutex
	var steps []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body firstStepBody
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		mu.Lock()
		steps = append(steps, body.Step)
		n := len(steps)
		mu.Unlock()

		if n == 1 {
			close(firstStarted)
			<-releaseFirst
		}
		w.WriteHeader(http.StatusNoContent)
		if n == 2 {
			close(doneSecond)
		}
	}))
	t.Cleanup(srv.Close)

	f, _, _ := testFirstSteps(t, srv.URL+"/v1/first-step")
	f.start()

	f.recordConnected(true)
	select {
	case <-firstStarted:
	case <-time.After(2 * time.Second):
		t.Fatal("first step request did not start")
	}

	// Record a second step while the first send is still in flight.
	f.recordAgentSeen()
	close(releaseFirst)

	select {
	case <-doneSecond:
	case <-time.After(500 * time.Millisecond):
		mu.Lock()
		got := append([]string(nil), steps...)
		mu.Unlock()
		t.Fatalf("second step recorded during active flush was not sent; received %v", got)
	}
	waitForFirstStepFlush(t, f)
	if state := readFirstStepsState(t, f); len(state.Pending) != 0 {
		t.Fatalf("acknowledged steps still pending: %+v", state.Pending)
	}

	mu.Lock()
	got := append([]string(nil), steps...)
	mu.Unlock()
	if len(got) != 2 || got[0] != stepConnected || got[1] != stepAgentSeen {
		t.Fatalf("received steps = %v, want [%s %s]", got, stepConnected, stepAgentSeen)
	}
}

func TestFirstStepsFailedStepNotRetriedInSameRun(t *testing.T) {
	firstStarted := make(chan struct{})
	releaseFirst := make(chan struct{})
	doneSecond := make(chan struct{})

	var mu sync.Mutex
	counts := map[string]int{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body firstStepBody
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		mu.Lock()
		counts[body.Step]++
		c := counts[body.Step]
		mu.Unlock()

		if body.Step == stepConnected && c == 1 {
			close(firstStarted)
			<-releaseFirst
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		w.WriteHeader(http.StatusNoContent)
		if body.Step == stepAgentSeen {
			close(doneSecond)
		}
	}))
	t.Cleanup(srv.Close)

	f, _, _ := testFirstSteps(t, srv.URL+"/v1/first-step")
	f.start()

	f.recordConnected(true)
	select {
	case <-firstStarted:
	case <-time.After(2 * time.Second):
		t.Fatal("first step request did not start")
	}

	f.recordAgentSeen()
	close(releaseFirst)

	select {
	case <-doneSecond:
	case <-time.After(2 * time.Second):
		t.Fatal("second step was not sent after first step failed with 500")
	}

	waitForFirstStepFlush(t, f)

	mu.Lock()
	connectedCount := counts[stepConnected]
	agentSeenCount := counts[stepAgentSeen]
	mu.Unlock()
	if connectedCount != 1 {
		t.Fatalf("failed step %q attempted %d times in one run, want 1", stepConnected, connectedCount)
	}
	if agentSeenCount != 1 {
		t.Fatalf("new step %q attempted %d times, want 1", stepAgentSeen, agentSeenCount)
	}
}

func TestFirstStepsSwitchOffStopsPendingSecondPass(t *testing.T) {
	firstStarted := make(chan struct{})
	releaseFirst := make(chan struct{})
	t.Cleanup(func() { close(releaseFirst) })

	var mu sync.Mutex
	var steps []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body firstStepBody
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		mu.Lock()
		steps = append(steps, body.Step)
		n := len(steps)
		mu.Unlock()
		if n == 1 {
			close(firstStarted)
			select {
			case <-r.Context().Done():
				return
			case <-releaseFirst:
			}
		}
		w.WriteHeader(http.StatusNoContent)
	}))
	t.Cleanup(srv.Close)

	f, u, _ := testFirstSteps(t, srv.URL+"/v1/first-step")
	f.start()

	f.recordConnected(true)
	select {
	case <-firstStarted:
	case <-time.After(2 * time.Second):
		t.Fatal("first step request did not start")
	}

	// Queue another step while in flight, then switch off.
	f.recordAgentSeen()
	if err := u.setEnabled(false); err != nil {
		t.Fatal(err)
	}
	f.setEnabled(false)

	waitForFirstStepFlush(t, f)

	mu.Lock()
	got := append([]string(nil), steps...)
	mu.Unlock()
	if len(got) != 1 || got[0] != stepConnected {
		t.Fatalf("switch off allowed extra sends: %v", got)
	}
	if state := readFirstStepsState(t, f); len(state.Pending) != 0 {
		t.Fatalf("pending steps left after switch off: %+v", state.Pending)
	}
}

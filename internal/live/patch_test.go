package live

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/jerryfane/herdrup-desktop/internal/herdrapi"
)

func info(t *testing.T, js string) herdrapi.AgentInfo {
	t.Helper()
	var a herdrapi.AgentInfo
	if err := json.Unmarshal([]byte(js), &a); err != nil {
		t.Fatal(err)
	}
	return a
}

func line(event, data string) herdrapi.SubscriptionStreamEvent {
	return herdrapi.SubscriptionStreamEvent{Event: event, Data: json.RawMessage(data)}
}

func TestDecode(t *testing.T) {
	c, reload := Decode(line("pane.agent_status_changed", `{"pane_id":"p","agent_status":"blocked","input_pending":true,"input_prompt_kind":"permission","agent":"pi","turn":4,"turn_epoch":2}`))
	if reload || c == nil || c.Turn || c.PaneID != "p" || c.Status != "blocked" || !c.InputPending || c.PromptKind == nil || *c.PromptKind != "permission" || *c.Agent != "pi" || *c.TurnN != 4 || *c.TurnEpoch != 2 {
		t.Fatalf("status change: %+v %v", c, reload)
	}
	c, _ = Decode(line("pane_turn_completed", `{"pane":{"pane_id":"p","agent_status":"done","agent":"pi"},"turn":5,"turn_epoch":2,"completed_unix_ms":77,"outcome":"completed"}`))
	if c == nil || !c.Turn || c.PaneID != "p" || c.Status != "done" || c.InputPending || *c.TurnN != 5 || c.CompletedUnixMs != 77 {
		t.Fatalf("turn: %+v", c)
	}
	for _, k := range []string{"pane_created", "pane.closed", "pane_exited", "pane.agent_detected"} {
		if c, reload := Decode(line(k, `{}`)); c != nil || !reload {
			t.Errorf("%s: %v %v, want a reload", k, c, reload)
		}
	}
	if c, reload := Decode(line("layout_updated", `{}`)); c != nil || reload {
		t.Errorf("unknown kind: %v %v", c, reload)
	}
}

// Turn-origin brief: "Only my requests" filters a finished turn on the agent's
// last_completed_turn.turn_origin, so the pane.turn_completed event that both
// finishes the turn and triggers the alert must leave its origin on the row.
func TestAFinishedTurnKeepsItsOrigin(t *testing.T) {
	a := info(t, `{"pane_id":"p","agent_status":"working","agent":"pi","turn":4,"turn_epoch":2,"last_completed_turn":{"turn":4,"turn_epoch":2,"completed_unix_ms":10,"turn_origin":"mine"}}`)
	for _, want := range []string{"other", "mine", ""} {
		origin := ""
		if want != "" {
			origin = `,"turn_origin":"` + want + `"`
		}
		c, _ := Decode(line("pane.turn_completed", `{"pane":{"pane_id":"p","agent_status":"done","agent":"pi"},"turn":5,"turn_epoch":2,"completed_unix_ms":77,"outcome":"completed"`+origin+`}`))
		got := c.Apply(a, time.UnixMilli(80)).LastCompletedTurn
		if got == nil || got.Turn != 5 {
			t.Fatalf("%q: last turn %+v", want, got)
		}
		if (want == "" && got.TurnOrigin != nil) || (want != "" && (got.TurnOrigin == nil || string(*got.TurnOrigin) != want)) {
			t.Errorf("event origin %q left %v on the row", want, got.TurnOrigin)
		}
	}
}

func TestApplyStatusSetsSinceOnlyOnAChange(t *testing.T) {
	at := time.UnixMilli(5000)
	a := info(t, `{"pane_id":"p","agent_status":"working","status_since_unix_ms":10,"input_pending":true,"turn":1}`)
	same := Change{PaneID: "p", Status: "working"}.Apply(a, at)
	if *same.StatusSinceUnixMs != 10 || *same.InputPending || *same.Turn != 1 {
		t.Errorf("unchanged status: since %d pending %v turn %d", *same.StatusSinceUnixMs, *same.InputPending, *same.Turn)
	}
	n := uint64(2)
	moved := Change{PaneID: "p", Status: "blocked", InputPending: true, TurnN: &n}.Apply(a, at)
	if moved.AgentStatus != "blocked" || *moved.StatusSinceUnixMs != 5000 || !*moved.InputPending || *moved.Turn != 2 {
		t.Errorf("changed status: %+v", moved)
	}
	if *a.StatusSinceUnixMs != 10 || a.AgentStatus != "working" {
		t.Error("Apply changed the row it was given")
	}
}

func TestApplyTurn(t *testing.T) {
	at := time.UnixMilli(5000)
	a := info(t, `{"pane_id":"p","agent_status":"blocked","input_pending":true,"last_completed_turn":{"turn":1,"turn_epoch":1,"completed_unix_ms":40}}`)
	turn, epoch := uint64(3), uint64(1)
	// No status in the snapshot: the prompt stays, the turn moves, and a
	// missing completion time keeps the previous one.
	got := Change{Turn: true, PaneID: "p", TurnN: &turn, TurnEpoch: &epoch}.Apply(a, at)
	if got.AgentStatus != "blocked" || !*got.InputPending || *got.Turn != 3 || got.LastCompletedTurn.Turn != 3 || got.LastCompletedTurn.CompletedUnixMs != 40 {
		t.Errorf("turn without status: %+v %+v", got, got.LastCompletedTurn)
	}
	got = Change{Turn: true, PaneID: "p", Status: "done", TurnN: &turn, TurnEpoch: &epoch, CompletedUnixMs: 90}.Apply(a, at)
	if got.AgentStatus != "done" || *got.InputPending || got.LastCompletedTurn.CompletedUnixMs != 90 {
		t.Errorf("turn with status: %+v %+v", got, got.LastCompletedTurn)
	}
}

func TestEffectOf(t *testing.T) {
	agents := []herdrapi.AgentInfo{info(t, `{"pane_id":"a","agent_status":"idle"}`)}
	at := time.Now()
	if e, p := (Change{PaneID: "a", Status: "working"}).EffectOf(agents, at); e != Patch || p[0].AgentStatus != "working" || agents[0].AgentStatus != "idle" {
		t.Errorf("listed: %v %+v", e, p)
	}
	pi := "pi"
	if e, _ := (Change{PaneID: "b", Agent: &pi}).EffectOf(agents, at); e != ReloadUnlisted {
		t.Errorf("unlisted agent pane: %v", e)
	}
	if e, _ := (Change{PaneID: "b"}).EffectOf(agents, at); e != Ignore {
		t.Errorf("plain shell: %v", e)
	}
	if e, _ := (Change{Agent: &pi}).EffectOf(agents, at); e != Ignore {
		t.Errorf("no pane: %v", e)
	}
}

func TestLedgerKeepsChangesALateListWouldUndo(t *testing.T) {
	var l ledger
	at := time.UnixMilli(1)
	l.record(Change{PaneID: "a", Status: "working"}, at) // before the list started
	mark := l.mark()
	l.record(Change{PaneID: "a", Status: "blocked"}, at) // while it was in flight
	l.record(Change{PaneID: "zz", Status: "blocked"}, at)
	stale := []herdrapi.AgentInfo{info(t, `{"pane_id":"a","agent_status":"idle"}`)}
	l.settle(mark)
	got, complete := l.replay(stale, mark)
	if !complete || got[0].AgentStatus != "blocked" || len(got) != 1 {
		t.Fatalf("replayed %+v", got)
	}
	if len(l.entries) != 2 {
		t.Errorf("settle kept %d entries, want the 2 after the mark", len(l.entries))
	}
	for range ledgerCapacity + 10 {
		l.record(Change{PaneID: "a"}, at)
	}
	if len(l.entries) != ledgerCapacity || l.entries[len(l.entries)-1].index != l.mark() {
		t.Errorf("capacity: %d entries", len(l.entries))
	}
}

// #38: pane a went blocked while a list was in flight, then more changes
// came than the ledger keeps. The list cannot be brought up to date, so
// replay says so rather than return it with a's change lost.
func TestLedgerOverflowPastAMarkIsReported(t *testing.T) {
	var l ledger
	at := time.UnixMilli(1)
	mark := l.mark()
	l.record(Change{PaneID: "a", Status: "blocked"}, at)
	for range ledgerCapacity - 1 {
		l.record(Change{PaneID: "b", Status: "working"}, at)
	}
	stale := []herdrapi.AgentInfo{info(t, `{"pane_id":"a","agent_status":"working"}`)}
	if got, complete := l.replay(stale, mark); !complete || got[0].AgentStatus != "blocked" {
		t.Fatalf("at capacity: %+v complete=%v", got, complete)
	}
	l.record(Change{PaneID: "b", Status: "working"}, at) // a's change is dropped
	if _, complete := l.replay(stale, mark); complete {
		t.Fatal("replay is complete after a change past the mark was dropped")
	}
	// A list begun after the drop is unaffected.
	if _, complete := l.replay(stale, l.mark()); !complete {
		t.Fatal("a later list is reported incomplete")
	}
}

func TestUnlistedReloadsOncePerPaneUntilALaterListPublishes(t *testing.T) {
	u := unlistedReloads{}
	t0 := time.Unix(100, 0)
	if !u.request("p", t0) || u.request("p", t0.Add(time.Second)) {
		t.Fatal("second request for the same pane was allowed")
	}
	u.published(t0) // started at the same instant: not after the request
	if u.request("p", t0.Add(2*time.Second)) {
		t.Fatal("a list that did not start after the request answered it")
	}
	u.published(t0.Add(3 * time.Second))
	if !u.request("p", t0.Add(4*time.Second)) {
		t.Fatal("a later list did not clear the request")
	}
}

// What an agent needs before it takes a message comes with its status, goes
// with the next one that lacks it, and an older list doesn't undo either.
func TestSetupRequiredFollowsTheStatus(t *testing.T) {
	decode := func(event, data string) Change {
		c, _ := Decode(line(event, data))
		if c == nil {
			t.Fatalf("%s %s: no change", event, data)
		}
		return *c
	}
	blocked := decode("pane.agent_status_changed", `{"pane_id":"p1","workspace_id":"w","agent_status":"blocked","agent":"omp","setup_required":{"reason":"sign_in"}}`)
	other := decode("pane.agent_status_changed", `{"pane_id":"p1","workspace_id":"w","agent_status":"blocked","agent":"omp","setup_required":{}}`)
	idle := decode("pane.agent_status_changed", `{"pane_id":"p1","workspace_id":"w","agent_status":"idle","agent":"omp"}`)
	if blocked.Setup != "sign_in" || other.Setup != "setup" || idle.Setup != "" {
		t.Fatalf("setup = %q, %q, %q", blocked.Setup, other.Setup, idle.Setup)
	}
	agents := []herdrapi.AgentInfo{info(t, `{"pane_id":"p1","agent_status":"idle"}`)}
	var l ledger
	mark := l.mark()
	l.record(blocked, time.Now())
	if got := l.replaySetup(nil, agents, mark); got["p1"] != "sign_in" {
		t.Fatalf("after the sign-out = %v", got)
	}
	l.record(decode("pane.woke", `{"pane_id":"p1"}`), time.Now())
	if got := l.replaySetup(nil, agents, mark); got["p1"] != "sign_in" {
		t.Fatalf("an event without a status cleared it: %v", got)
	}
	l.record(idle, time.Now())
	if got := l.replaySetup(map[string]string{"p1": "sign_in"}, agents, mark); got["p1"] != "" {
		t.Fatalf("after the sign-in = %v", got)
	}
}

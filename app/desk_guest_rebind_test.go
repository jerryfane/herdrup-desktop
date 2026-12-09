package main

import (
	"context"
	"encoding/json"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jerryfane/herdrup-desktop/internal/fakeherdr"
	"github.com/jerryfane/herdrup-desktop/internal/guest"
)

// When an owner's shared agent pane is recreated in a new terminal (e.g.,
// term_old -> term_new), herdr rebinds the grant and returns the new
// agent.target (and agent.name) in every returning Noise handshake reply.
// Desktop must propagate the rebound target before agent.list matching runs,
// persist it to the share store, update live ConnState and GuestGramState,
// reject malformed targets without clobbering, and never resurrect a forgotten
// share.
func TestGuestRebindAgentTargetUpdatesLiveListingStoreAndGramHub(t *testing.T) {
	relay, err := fakeherdr.NewGuestRelay()
	if err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	curTerm := "term_660b000bf6726.9"
	curPane := "w1:p2"
	curName := "docs"
	relay.TerminalID, relay.AgentName = curTerm, curName
	relay.OwnerName, relay.MachineLabel, relay.GuestName = "Jerry", "studio", "visitor"
	relay.Gram = true
	relay.Handle = func(method string, raw json.RawMessage) (any, *fakeherdr.APIError) {
		mu.Lock()
		term, pane, name := curTerm, curPane, curName
		mu.Unlock()
		switch method {
		case "agent.list":
			return map[string]any{
				"type": "agent_list",
				"agents": []any{
					map[string]any{
						"terminal_id":  term,
						"pane_id":      pane,
						"name":         name,
						"agent":        "omp",
						"agent_status": "working",
					},
				},
			}, nil
		case "gram.list":
			return map[string]any{"messages": []any{}, "has_more": false}, nil
		default:
			return map[string]any{"type": "ok"}, nil
		}
	}
	base, err := relay.Listen("127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = relay.Close() })

	d := newDesk(t.TempDir())
	d.guestClock = guest.SystemClock
	t.Cleanup(d.Disconnect)

	access, err := d.AcceptGuestInvitation(context.Background(), relay.InviteLink(base, time.Now().Add(time.Hour)), "device")
	if err != nil {
		t.Fatal(err)
	}
	if access.AgentTarget != "term_660b000bf6726.9" {
		t.Fatalf("accepted target = %q, want term_660b000bf6726.9", access.AgentTarget)
	}
	id := access.ID()

	// Owner recreates the shared agent in a new terminal and renames it BEFORE
	// the guest reconnects. herdr has rebound the grant to the new terminal_id.
	mu.Lock()
	curTerm = "term_6622473518ae4.b"
	curPane = "w1:p9"
	curName = "docs-reborn"
	mu.Unlock()
	relay.TerminalID = "term_6622473518ae4.b"
	relay.AgentName = "docs-reborn"

	if err := d.ConnectGuest(id); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "connected with rebound agent matching agent.list", func() bool {
		s := d.State()
		return s.Phase == "connected" && s.Guest != nil
	})
	// Give the board publication right after connected state a moment to settle.
	waitFor(t, "board published for guest", func() bool {
		return d.Board() != nil && d.Board().MachineID == "guest:"+id
	})

	s := d.State()
	if s.Guest == nil {
		t.Fatal("state.Guest is nil")
	}
	if s.Guest.Availability != "" {
		t.Fatalf("Availability = %q, want \"\" (rebound agent must not show paused/unavailable)", s.Guest.Availability)
	}
	if s.Guest.Access.AgentTarget != "term_6622473518ae4.b" {
		t.Fatalf("state.Guest.Access.AgentTarget = %q, want term_6622473518ae4.b", s.Guest.Access.AgentTarget)
	}
	if s.Guest.Access.AgentName != "docs-reborn" {
		t.Fatalf("state.Guest.Access.AgentName = %q, want docs-reborn", s.Guest.Access.AgentName)
	}
	b := d.Board()
	if b == nil || len(b.Board.Sections) == 0 || len(b.Board.Sections[0].Rows) != 1 || b.Board.Sections[0].Rows[0].ID != "w1:p9" {
		t.Fatalf("board rows = %+v, want 1 row for rebound pane w1:p9", b)
	}

	saved, err := d.SharedConnections()
	if err != nil || len(saved) != 1 {
		t.Fatalf("SharedConnections = %+v, %v", saved, err)
	}
	if saved[0].AgentTarget != "term_6622473518ae4.b" {
		t.Fatalf("saved AgentTarget = %q, want term_6622473518ae4.b", saved[0].AgentTarget)
	}
	if saved[0].AgentName != "docs-reborn" {
		t.Fatalf("saved AgentName = %q, want docs-reborn", saved[0].AgentName)
	}

	// GuestGramHub grant metadata also reflects the rebound terminal and agent name.
	waitFor(t, "guest gram hub updated grant terminal", func() bool {
		snap := d.GuestGramState()
		return len(snap.Grants) == 1 && snap.Grants[0].Grant.Terminal == "term_6622473518ae4.b" && snap.Grants[0].Grant.Agent == "docs-reborn"
	})

	// Live rebind while already connected (next poll opens a fresh handshake
	// because MultiRequest is false): state, board, store, and gram hub all
	// follow without reconnecting.
	mu.Lock()
	curTerm = "term_live_rebind.7"
	curPane = "w2:p5"
	curName = "docs-live"
	mu.Unlock()
	relay.SetAgent("term_live_rebind.7", "docs-live")

	d.mu.Lock()
	activeLink := d.link
	d.mu.Unlock()
	activeLink.pollGuestStatus()

	waitFor(t, "live poll matched rebound terminal and published board", func() bool {
		s := d.State()
		b := d.Board()
		return s.Phase == "connected" && s.Guest != nil &&
			s.Guest.Availability == "" &&
			s.Guest.Access.AgentTarget == "term_live_rebind.7" &&
			s.Guest.Access.AgentName == "docs-live" &&
			b != nil && len(b.Board.Sections) > 0 && len(b.Board.Sections[0].Rows) == 1 &&
			b.Board.Sections[0].Rows[0].ID == "w2:p5"
	})
	saved, _ = d.SharedConnections()
	if len(saved) != 1 || saved[0].AgentTarget != "term_live_rebind.7" || saved[0].AgentName != "docs-live" {
		t.Fatalf("saved after live rebind = %+v", saved)
	}
	waitFor(t, "guest gram hub updated after live rebind", func() bool {
		snap := d.GuestGramState()
		return len(snap.Grants) == 1 && snap.Grants[0].Grant.Terminal == "term_live_rebind.7" && snap.Grants[0].Grant.Agent == "docs-live"
	})

	// Malformed target in a later handshake must not clobber valid saved or live target.
	relay.SetAgent("  \n", "bad\x00name")
	hellosBefore := len(relay.Hellos())
	activeLink.pollGuestStatus()
	waitFor(t, "malformed hello completed", func() bool { return len(relay.Hellos()) > hellosBefore })
	saved, _ = d.SharedConnections()
	if len(saved) != 1 || saved[0].AgentTarget != "term_live_rebind.7" || saved[0].AgentName != "docs-live" {
		t.Fatalf("malformed target clobbered saved share: %+v", saved)
	}
	if s := d.State(); s.Guest == nil || s.Guest.Access.AgentTarget != "term_live_rebind.7" {
		t.Fatalf("malformed target clobbered live state: %+v", s)
	}

	// Forgetting the share then receiving a late rebind must never resurrect it.
	if err := d.ForgetGuestConnection(id); err != nil {
		t.Fatal(err)
	}
	d.guestRebound(id, "term_zombie", "zombie")
	saved, err = d.SharedConnections()
	if err != nil || len(saved) != 0 {
		t.Fatalf("forgotten share resurrected: %+v, %v", saved, err)
	}
}

// A sibling grant running inside GuestGramHub also propagates its rebound
// agent target and name to the saved store and GuestGramState.
func TestGuestGramHubSiblingRebindUpdatesGrantAndStore(t *testing.T) {
	makeRelay := func(term, pane, name string) (*fakeherdr.GuestRelay, string) {
		r, err := fakeherdr.NewGuestRelay()
		if err != nil {
			t.Fatal(err)
		}
		r.TerminalID, r.AgentName = term, name
		r.OwnerName, r.MachineLabel, r.GuestName = "Jerry", "studio", "visitor"
		r.Gram = true
		r.Handle = func(method string, raw json.RawMessage) (any, *fakeherdr.APIError) {
			switch method {
			case "agent.list":
				return map[string]any{"type": "agent_list", "agents": []any{
					map[string]any{"terminal_id": r.TerminalID, "pane_id": pane, "name": r.AgentName, "agent": "omp", "agent_status": "working"},
				}}, nil
			case "gram.list":
				return map[string]any{"messages": []any{}, "has_more": false}, nil
			default:
				return map[string]any{"type": "ok"}, nil
			}
		}
		base, err := r.Listen("127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = r.Close() })
		return r, base
	}

	relayA, baseA := makeRelay("term_a", "w1:p1", "alpha")
	relayB, baseB := makeRelay("term_b_old", "w1:p2", "beta")

	d := newDesk(t.TempDir())
	d.guestClock = guest.SystemClock
	t.Cleanup(d.Disconnect)

	accA, err := d.AcceptGuestInvitation(context.Background(), relayA.InviteLink(baseA, time.Now().Add(time.Hour)), "device")
	if err != nil {
		t.Fatal(err)
	}
	accB, err := d.AcceptGuestInvitation(context.Background(), relayB.InviteLink(baseB, time.Now().Add(time.Hour)), "device")
	if err != nil {
		t.Fatal(err)
	}

	// Rebind sibling B before connecting guest A (which starts GuestGramHub for both A and B).
	relayB.SetAgent("term_b_new", "beta-reborn")

	if err := d.ConnectGuest(accA.ID()); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "sibling grant B rebound in GuestGramState", func() bool {
		snap := d.GuestGramState()
		for _, g := range snap.Grants {
			if g.Grant.ID == accB.ID() {
				return g.Grant.Terminal == "term_b_new" && g.Grant.Agent == "beta-reborn"
			}
		}
		return false
	})
	saved, err := d.SharedConnections()
	if err != nil {
		t.Fatal(err)
	}
	foundB := false
	for _, s := range saved {
		if s.ID() == accB.ID() {
			foundB = true
			if s.AgentTarget != "term_b_new" || s.AgentName != "beta-reborn" {
				t.Fatalf("saved sibling B = %+v, want term_b_new / beta-reborn", s)
			}
		}
	}
	if !foundB {
		t.Fatalf("sibling B missing from SharedConnections: %+v", saved)
	}
}

// Finding 1 (P1): An in-flight agent.list generated for term_old must NOT
// publish a false "paused" state or clear the board if a concurrent session
// rebinds the grant to term_new before the old list arrives; instead it must
// discard the overtaken list and immediately poll on term_new.
func TestGuestInFlightAgentListOvertakenByConcurrentRebindDoesNotPause(t *testing.T) {
	relay, err := fakeherdr.NewGuestRelay()
	if err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	curTerm, curPane, curName := "term_old", "w1:p1", "docs"
	relay.TerminalID, relay.AgentName = curTerm, curName
	relay.OwnerName, relay.MachineLabel, relay.GuestName = "Jerry", "studio", "visitor"
	relay.Gram = false

	var holdNextList atomic.Bool
	listHeld := make(chan struct{})
	releaseList := make(chan struct{})
	var holdOnce sync.Once

	relay.Handle = func(method string, raw json.RawMessage) (any, *fakeherdr.APIError) {
		mu.Lock()
		term, pane, name := curTerm, curPane, curName
		mu.Unlock()
		switch method {
		case "agent.list":
			res := map[string]any{
				"type": "agent_list",
				"agents": []any{
					map[string]any{
						"terminal_id":  term,
						"pane_id":      pane,
						"name":         name,
						"agent":        "omp",
						"agent_status": "working",
					},
				},
			}
			if holdNextList.Load() {
				holdOnce.Do(func() {
					close(listHeld)
					<-releaseList
				})
			}
			return res, nil
		default:
			return map[string]any{"type": "ok"}, nil
		}
	}
	base, err := relay.Listen("127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = relay.Close() })

	d := newDesk(t.TempDir())
	d.guestClock = guest.SystemClock
	t.Cleanup(d.Disconnect)

	access, err := d.AcceptGuestInvitation(context.Background(), relay.InviteLink(base, time.Now().Add(time.Hour)), "device")
	if err != nil {
		t.Fatal(err)
	}
	id := access.ID()

	if err := d.ConnectGuest(id); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "initial connected board for term_old", func() bool {
		b := d.Board()
		s := d.State()
		return s.Phase == "connected" && s.Guest != nil && s.Guest.Availability == "" &&
			b != nil && len(b.Board.Sections) > 0 && len(b.Board.Sections[0].Rows) == 1 &&
			b.Board.Sections[0].Rows[0].ID == "w1:p1"
	})

	// Record every board & state transition during the rebind race.
	var evMu sync.Mutex
	var sawPaused bool
	var sawEmptyBoard bool
	d.mu.Lock()
	d.onBoard = func(b BoardUpdate) {
		s := d.State()
		evMu.Lock()
		defer evMu.Unlock()
		rows := 0
		for _, sec := range b.Board.Sections {
			rows += len(sec.Rows)
		}
		if rows == 0 {
			sawEmptyBoard = true
		}
		if s.Phase == "connected" && s.Guest != nil && s.Guest.Availability == "paused" {
			sawPaused = true
		}
	}
	activeLink := d.link
	d.mu.Unlock()

	// Open an agent view so we can run a concurrent ping (GuestChatAvailable).
	view, err := d.OpenAgentView(AgentTarget{MachineID: "guest:" + id, PaneID: "w1:p1"}, "tok-race")
	if err != nil {
		t.Fatal(err)
	}

	// Trigger a status poll and hold its agent.list response generated for term_old.
	holdNextList.Store(true)
	activeLink.pollGuestStatus()
	select {
	case <-listHeld:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for held agent.list")
	}
	holdNextList.Store(false)

	// While that agent.list is in flight, the host rebinds to term_new and a
	// concurrent ping learns the new target.
	mu.Lock()
	curTerm, curPane, curName = "term_new", "w1:p9", "docs-reborn"
	mu.Unlock()
	relay.SetAgent("term_new", "docs-reborn")

	if _, err := d.GuestChatAvailable(context.Background(), view.Token); err != nil {
		t.Fatalf("concurrent GuestChatAvailable: %v", err)
	}
	waitFor(t, "state updated to term_new", func() bool {
		s := d.State()
		return s.Guest != nil && s.Guest.Access.AgentTarget == "term_new"
	})

	// Release the stale agent.list (carrying term_old).
	close(releaseList)

	// The desk must immediately re-poll and converge to w1:p9 without EVER
	// publishing a paused state or empty board.
	waitFor(t, "board converged to rebound pane w1:p9", func() bool {
		b := d.Board()
		return b != nil && len(b.Board.Sections) > 0 && len(b.Board.Sections[0].Rows) == 1 &&
			b.Board.Sections[0].Rows[0].ID == "w1:p9"
	})

	evMu.Lock()
	paused, empty := sawPaused, sawEmptyBoard
	evMu.Unlock()
	if paused {
		t.Fatalf("overtaken in-flight agent.list published false paused state")
	}
	if empty {
		t.Fatalf("overtaken in-flight agent.list published empty board")
	}
	if s := d.State(); s.Guest == nil || s.Guest.Availability != "" || s.Guest.Access.AgentTarget != "term_new" {
		t.Fatalf("final state = %+v, want connected non-paused on term_new", s)
	}
}

// Finding 1 (P1) — GuestMenuKey fallback: if the fallback agent.list ran on a
// session bound to term_old and was overtaken by a concurrent rebind to
// term_new, GuestMenuKey must retry on term_new instead of failing to match.
func TestGuestMenuKeyFallbackOvertakenByConcurrentRebind(t *testing.T) {
	relay, err := fakeherdr.NewGuestRelay()
	if err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	curTerm, curPane, curName := "term_old", "w1:p1", "docs"
	relay.TerminalID, relay.AgentName = curTerm, curName
	relay.OwnerName, relay.MachineLabel, relay.GuestName = "Jerry", "studio", "visitor"
	relay.OwnerOnlyAnswers = true

	var holdNextList atomic.Bool
	var sendKeysSeen atomic.Bool
	listHeld := make(chan struct{})
	releaseList := make(chan struct{})
	var holdOnce sync.Once
	relay.OnRequest = func(method string) {
		if method == "pane.send_keys" {
			sendKeysSeen.Store(true)
		} else if method == "agent.list" && sendKeysSeen.Load() {
			holdNextList.Store(true)
		}
	}

	relay.Handle = func(method string, raw json.RawMessage) (any, *fakeherdr.APIError) {
		mu.Lock()
		term, pane, name := curTerm, curPane, curName
		mu.Unlock()
		switch method {
		case "agent.list":
			res := map[string]any{
				"type": "agent_list",
				"agents": []any{
					map[string]any{
						"terminal_id":   term,
						"pane_id":       pane,
						"name":          name,
						"agent":         "omp",
						"agent_status":  "blocked",
						"input_pending": true,
					},
				},
			}
			if holdNextList.Load() {
				holdOnce.Do(func() {
					close(listHeld)
					<-releaseList
				})
			}
			return res, nil
		default:
			return map[string]any{"type": "ok"}, nil
		}
	}
	base, err := relay.Listen("127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = relay.Close() })

	d := newDesk(t.TempDir())
	d.guestClock = guest.SystemClock
	t.Cleanup(d.Disconnect)

	access, err := d.AcceptGuestInvitation(context.Background(), relay.InviteLink(base, time.Now().Add(time.Hour)), "device")
	if err != nil {
		t.Fatal(err)
	}
	id := access.ID()
	if err := d.ConnectGuest(id); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "initial board ready", func() bool {
		b := d.Board()
		return b != nil && len(b.Board.Sections) > 0 && len(b.Board.Sections[0].Rows) == 1
	})
	view, err := d.OpenAgentView(AgentTarget{MachineID: "guest:" + id, PaneID: "w1:p1"}, "tok-menu")
	if err != nil {
		t.Fatal(err)
	}

	replyCh := make(chan GuestMenuKeyReply, 1)
	errCh := make(chan error, 1)
	go func() {
		rep, err := d.GuestMenuKey(context.Background(), view.Token, "Enter")
		if err != nil {
			errCh <- err
			return
		}
		replyCh <- rep
	}()

	select {
	case <-listHeld:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for GuestMenuKey fallback agent.list")
	}
	holdNextList.Store(false)

	// Rebind while GuestMenuKey's fallback agent.list is held.
	mu.Lock()
	curTerm, curPane, curName = "term_new", "w1:p9", "docs-reborn"
	mu.Unlock()
	relay.SetAgent("term_new", "docs-reborn")
	if _, err := d.GuestChatAvailable(context.Background(), view.Token); err != nil {
		t.Fatalf("GuestChatAvailable: %v", err)
	}
	close(releaseList)

	select {
	case err := <-errCh:
		t.Fatalf("GuestMenuKey error: %v", err)
	case rep := <-replyCh:
		if !rep.OwnerAnswers {
			t.Fatalf("GuestMenuKey OwnerAnswers = false, want true (overtaken fallback list must retry on rebound target)")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for GuestMenuKey reply")
	}
}

// Finding 2 (P1): A delayed older hello reply (carrying term_old) arriving
// after a newer hello already rebound the grant to term_new must NEVER
// overwrite either the saved store or live state (across concurrent requests on
// the same transport or across foreground + GuestGramHub links).
func TestGuestDelayedHelloDoesNotOverwriteNewerRebindInStoreOrLiveState(t *testing.T) {
	relay, err := fakeherdr.NewGuestRelay()
	if err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	curTerm, curPane, curName := "term_old", "w1:p1", "docs-old"
	relay.TerminalID, relay.AgentName = curTerm, curName
	relay.OwnerName, relay.MachineLabel, relay.GuestName = "Jerry", "studio", "visitor"
	relay.Gram = true
	relay.Handle = func(method string, raw json.RawMessage) (any, *fakeherdr.APIError) {
		mu.Lock()
		term, pane, name := curTerm, curPane, curName
		mu.Unlock()
		switch method {
		case "agent.list":
			return map[string]any{
				"type": "agent_list",
				"agents": []any{
					map[string]any{
						"terminal_id":  term,
						"pane_id":      pane,
						"name":         name,
						"agent":        "omp",
						"agent_status": "working",
					},
				},
			}, nil
		case "gram.list":
			return map[string]any{"messages": []any{}, "has_more": false}, nil
		default:
			return map[string]any{"type": "ok"}, nil
		}
	}
	base, err := relay.Listen("127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = relay.Close() })

	d := newDesk(t.TempDir())
	d.guestClock = guest.SystemClock
	t.Cleanup(d.Disconnect)

	access, err := d.AcceptGuestInvitation(context.Background(), relay.InviteLink(base, time.Now().Add(time.Hour)), "device")
	if err != nil {
		t.Fatal(err)
	}
	id := access.ID()

	if err := d.ConnectGuest(id); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "initial connected", func() bool {
		b := d.Board()
		s := d.State()
		return s.Phase == "connected" && s.Guest != nil && b != nil && len(b.Board.Sections) > 0 && len(b.Board.Sections[0].Rows) == 1
	})
	view, err := d.OpenAgentView(AgentTarget{MachineID: "guest:" + id, PaneID: "w1:p1"}, "tok-hello-race")
	if err != nil {
		t.Fatal(err)
	}

	// Hold the next hello reply (which has already serialized term_old).
	heldOldHello := make(chan struct{})
	releaseOldHello := make(chan struct{})
	var holdOnce sync.Once
	relay.HoldReply(func() {
		holdOnce.Do(func() {
			close(heldOldHello)
			<-releaseOldHello
		})
	})

	// Start request 1 (ping), which starts its hello with term_old and blocks on holdReply.
	oldDone := make(chan error, 1)
	go func() {
		_, err := d.GuestChatAvailable(context.Background(), view.Token)
		oldDone <- err
	}()
	select {
	case <-heldOldHello:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for first hello to be held")
	}

	// Stop holding subsequent hellos, rebind the host to term_new, and start request 2 concurrently.
	// Because handshakes are serialized per grant, request 2 queues until request 1's handshake
	// finishes and applies term_old, then request 2 connects and applies term_new so request 1
	// can never roll back term_new.
	relay.HoldReply(nil)
	mu.Lock()
	curTerm, curPane, curName = "term_new", "w1:p9", "docs-new"
	mu.Unlock()
	relay.SetAgent("term_new", "docs-new")

	newDone := make(chan error, 1)
	go func() {
		_, err := d.GuestChatAvailable(context.Background(), view.Token)
		newDone <- err
	}()

	// Now release request 1's held hello reply (carrying term_old / docs-old).
	close(releaseOldHello)
	if err := <-oldDone; err != nil {
		t.Fatalf("first GuestChatAvailable: %v", err)
	}
	if err := <-newDone; err != nil {
		t.Fatalf("second GuestChatAvailable: %v", err)
	}
	waitFor(t, "live state rebound to term_new", func() bool {
		s := d.State()
		return s.Guest != nil && s.Guest.Access.AgentTarget == "term_new" && s.Guest.Access.AgentName == "docs-new"
	})

	// Neither saved store nor live state nor GuestGramHub may revert to term_old!
	saved, err := d.SharedConnections()
	if err != nil || len(saved) != 1 {
		t.Fatalf("SharedConnections = %+v, %v", saved, err)
	}
	if saved[0].AgentTarget != "term_new" || saved[0].AgentName != "docs-new" {
		t.Fatalf("delayed hello reverted saved share to %+v, want term_new / docs-new", saved[0])
	}
	if s := d.State(); s.Guest == nil || s.Guest.Access.AgentTarget != "term_new" || s.Guest.Access.AgentName != "docs-new" {
		t.Fatalf("delayed hello reverted live state to %+v, want term_new / docs-new", s)
	}
	snap := d.GuestGramState()
	if len(snap.Grants) != 1 || snap.Grants[0].Grant.Terminal != "term_new" || snap.Grants[0].Grant.Agent != "docs-new" {
		t.Fatalf("delayed hello reverted GuestGramState to %+v, want term_new / docs-new", snap.Grants)
	}
}

// Finding 4 (P2): Switching GuestGram recipients while guestRebound mutates
// hubLink.access under d.mu must be race-free under -race (no unlocked
// value-receiver Access.ID() copies).
func TestGuestGramHubRecipientSwitchAndRebindRaceFree(t *testing.T) {
	makeRelay := func(term, pane, name string) (*fakeherdr.GuestRelay, string) {
		r, err := fakeherdr.NewGuestRelay()
		if err != nil {
			t.Fatal(err)
		}
		r.TerminalID, r.AgentName = term, name
		r.OwnerName, r.MachineLabel, r.GuestName = "Jerry", "studio", "visitor"
		r.Gram = true
		r.Handle = func(method string, raw json.RawMessage) (any, *fakeherdr.APIError) {
			switch method {
			case "agent.list":
				return map[string]any{"type": "agent_list", "agents": []any{
					map[string]any{"terminal_id": term, "pane_id": pane, "name": name, "agent": "omp", "agent_status": "working"},
				}}, nil
			case "gram.list":
				return map[string]any{"messages": []any{}, "has_more": false}, nil
			default:
				return map[string]any{"type": "ok"}, nil
			}
		}
		base, err := r.Listen("127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = r.Close() })
		return r, base
	}

	relayA, baseA := makeRelay("term_a", "w1:p1", "alpha")
	relayB, baseB := makeRelay("term_b", "w1:p2", "beta")

	d := newDesk(t.TempDir())
	d.guestClock = guest.SystemClock
	t.Cleanup(d.Disconnect)

	accA, err := d.AcceptGuestInvitation(context.Background(), relayA.InviteLink(baseA, time.Now().Add(time.Hour)), "device")
	if err != nil {
		t.Fatal(err)
	}
	accB, err := d.AcceptGuestInvitation(context.Background(), relayB.InviteLink(baseB, time.Now().Add(time.Hour)), "device")
	if err != nil {
		t.Fatal(err)
	}
	if err := d.ConnectGuest(accA.ID()); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "both grants ready in guest gram hub", func() bool {
		snap := d.GuestGramState()
		if len(snap.Grants) != 2 {
			return false
		}
		for _, g := range snap.Grants {
			if !g.Grant.Gram {
				return false
			}
		}
		return true
	})

	if err := d.GuestGramSetRecipient(accA.ID()); err != nil {
		t.Fatal(err)
	}
	var done atomic.Bool
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		defer done.Store(true)
		for i := 0; i < 60; i++ {
			target := "term_a_1"
			name := "alpha-1"
			if i%2 == 1 {
				target = "term_a_2"
				name = "alpha-2"
			}
			d.guestRebound(accA.ID(), target, name)
		}
	}()
	go func() {
		defer wg.Done()
		for i := 0; !done.Load(); i++ {
			if i%2 == 0 {
				_ = d.GuestGramSetRecipient(accB.ID())
			} else {
				_ = d.GuestGramSetRecipient(accA.ID())
			}
		}
	}()
	wg.Wait()
}

// Regression test for P1 (live-rebind-on-reused-session):
// When a grant rebinds live on the host (term_old -> term_new) while a
// multi_request session is already open and parked, herdr reloads the grant
// per request so the reused session's agent.list returns [{terminal_id: term_new}]
// without a new hello. Desktop must confirm via a fresh admission instead of
// publishing a false "paused" state and empty board.
func TestGuestLiveRebindOnReusedMultiRequestSessionDoesNotPublishPaused(t *testing.T) {
	relay, err := fakeherdr.NewGuestRelay()
	if err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	curTerm, curPane, curName := "term_old", "w1:p1", "docs-old"
	relay.TerminalID, relay.AgentName = curTerm, curName
	relay.OwnerName, relay.MachineLabel, relay.GuestName = "Jerry", "studio", "visitor"
	relay.MultiRequest = true
	relay.Handle = func(method string, raw json.RawMessage) (any, *fakeherdr.APIError) {
		mu.Lock()
		term, pane, name := curTerm, curPane, curName
		mu.Unlock()
		switch method {
		case "agent.list":
			return map[string]any{
				"type": "agent_list",
				"agents": []any{
					map[string]any{
						"terminal_id":  term,
						"pane_id":      pane,
						"name":         name,
						"agent":        "omp",
						"agent_status": "working",
					},
				},
			}, nil
		default:
			return map[string]any{"type": "ok"}, nil
		}
	}
	base, err := relay.Listen("127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = relay.Close() })

	d := newDesk(t.TempDir())
	d.guestClock = guest.SystemClock
	t.Cleanup(d.Disconnect)

	access, err := d.AcceptGuestInvitation(context.Background(), relay.InviteLink(base, time.Now().Add(time.Hour)), "device")
	if err != nil {
		t.Fatal(err)
	}
	id := access.ID()
	if err := d.ConnectGuest(id); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "initial board ready on term_old", func() bool {
		b := d.Board()
		s := d.State()
		return s.Phase == "connected" && s.Guest != nil && s.Guest.Availability == "" &&
			b != nil && len(b.Board.Sections) > 0 && len(b.Board.Sections[0].Rows) == 1 && b.Board.Sections[0].Rows[0].ID == "w1:p1"
	})

	var evMu sync.Mutex
	var sawPaused bool
	var sawEmptyBoard bool
	var boardUpdates atomic.Int32
	d.mu.Lock()
	d.onBoard = func(b BoardUpdate) {
		boardUpdates.Add(1)
		s := d.State()
		evMu.Lock()
		defer evMu.Unlock()
		rows := 0
		for _, sec := range b.Board.Sections {
			rows += len(sec.Rows)
		}
		if rows == 0 {
			sawEmptyBoard = true
		}
		if s.Phase == "connected" && s.Guest != nil && s.Guest.Availability == "paused" {
			sawPaused = true
		}
	}
	activeLink := d.link
	d.mu.Unlock()

	// Rebind grant live on the host WITHOUT closing the parked multi-request session.
	mu.Lock()
	curTerm, curPane, curName = "term_new", "w1:p9", "docs-reborn"
	mu.Unlock()
	relay.SetAgent("term_new", "docs-reborn")

	// Trigger an immediate status poll on the parked multi-request session.
	activeLink.pollGuestStatus()

	waitFor(t, "board updates after poll", func() bool {
		return boardUpdates.Load() > 0
	})
	waitFor(t, "board converges to rebound pane w1:p9 without paused", func() bool {
		b := d.Board()
		s := d.State()
		return s.Phase == "connected" && s.Guest != nil && s.Guest.Access.AgentTarget == "term_new" &&
			b != nil && len(b.Board.Sections) > 0 && len(b.Board.Sections[0].Rows) == 1 && b.Board.Sections[0].Rows[0].ID == "w1:p9"
	})

	evMu.Lock()
	gotPaused, gotEmpty := sawPaused, sawEmptyBoard
	evMu.Unlock()
	if gotPaused {
		t.Fatal("observed false availability=\"paused\" during live rebind on reused multi_request session")
	}
	if gotEmpty {
		t.Fatal("observed false empty board during live rebind on reused multi_request session")
	}
	if s := d.State(); s.Guest == nil || s.Guest.Availability != "" || s.Guest.Access.AgentTarget != "term_new" || s.Guest.Access.AgentName != "docs-reborn" {
		t.Fatalf("final state = %+v, want connected/running on term_new/docs-reborn", s.Guest)
	}
	saved, err := d.SharedConnections()
	if err != nil || len(saved) != 1 || saved[0].AgentTarget != "term_new" || saved[0].AgentName != "docs-reborn" {
		t.Fatalf("saved connections = %+v, %v; want term_new/docs-reborn", saved, err)
	}

	// Empty-list check: when the shared agent genuinely disappears (agent.list
	// returns []), Desk publishes paused immediately without wasting an extra
	// fresh-admission connect.
	connectsBefore := len(relay.Connects())
	mu.Lock()
	curTerm, curPane, curName = "term_other", "w1:p99", "wrong-pane"
	mu.Unlock()
	activeLink.pollGuestStatus()
	waitFor(t, "genuinely empty agent.list publishes paused immediately", func() bool {
		s := d.State()
		return s.Phase == "connected" && s.Guest != nil && s.Guest.Availability == "paused"
	})
	if got := len(relay.Connects()) - connectsBefore; got != 0 {
		t.Fatalf("empty agent.list extra connects = %d, want 0", got)
	}
}

// Regression test for P1 (GuestMenuKey on reused multi_request session):
// When a grant rebinds live on a reused multi_request session before
// GuestMenuKey's fallback agent.list runs, GuestMenuKey sees a non-empty list
// missing its cached target, confirms once on a fresh session (updating
// AgentTarget), and accurately returns OwnerAnswers: true.
func TestGuestMenuKeyLiveRebindOnReusedMultiRequestSession(t *testing.T) {
	relay, err := fakeherdr.NewGuestRelay()
	if err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	curTerm, curPane, curName := "term_old", "w1:p1", "docs-old"
	relay.TerminalID, relay.AgentName = curTerm, curName
	relay.OwnerName, relay.MachineLabel, relay.GuestName = "Jerry", "studio", "visitor"
	relay.OwnerOnlyAnswers = true
	relay.MultiRequest = true
	relay.Handle = func(method string, raw json.RawMessage) (any, *fakeherdr.APIError) {
		mu.Lock()
		term, pane, name := curTerm, curPane, curName
		mu.Unlock()
		switch method {
		case "agent.list":
			return map[string]any{
				"type": "agent_list",
				"agents": []any{
					map[string]any{
						"terminal_id":   term,
						"pane_id":       pane,
						"name":          name,
						"agent":         "omp",
						"agent_status":  "blocked",
						"input_pending": true,
					},
				},
			}, nil
		default:
			return map[string]any{"type": "ok"}, nil
		}
	}
	base, err := relay.Listen("127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = relay.Close() })

	d := newDesk(t.TempDir())
	d.guestClock = guest.SystemClock
	t.Cleanup(d.Disconnect)

	access, err := d.AcceptGuestInvitation(context.Background(), relay.InviteLink(base, time.Now().Add(time.Hour)), "device")
	if err != nil {
		t.Fatal(err)
	}
	id := access.ID()
	if err := d.ConnectGuest(id); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "initial board ready", func() bool {
		b := d.Board()
		return b != nil && len(b.Board.Sections) > 0 && len(b.Board.Sections[0].Rows) == 1
	})
	view, err := d.OpenAgentView(AgentTarget{MachineID: "guest:" + id, PaneID: "w1:p1"}, "tok-menu-reuse")
	if err != nil {
		t.Fatal(err)
	}

	// Live rebind on host WITHOUT closing the parked multi_request session.
	mu.Lock()
	curTerm, curPane, curName = "term_new", "w1:p9", "docs-reborn"
	mu.Unlock()
	relay.SetAgent("term_new", "docs-reborn")

	rep, err := d.GuestMenuKey(context.Background(), view.Token, "Enter")
	if err != nil {
		t.Fatalf("GuestMenuKey: %v", err)
	}
	if !rep.OwnerAnswers {
		t.Fatal("GuestMenuKey OwnerAnswers = false, want true after live rebind on reused session")
	}
}

// Verifies that both real grant removal paths — explicit ForgetGuestConnection
// on a saved connected grant and account readback deletion (dropGoneShares via
// SyncMachines) — evict the grant's HelloOrder coordinator.
func TestRemoveGuestGrantEvictsHelloOrderAcrossAllPaths(t *testing.T) {
	hasOrder := func(d *Desk, id string) bool {
		d.guestOrdersMu.Lock()
		defer d.guestOrdersMu.Unlock()
		_, ok := d.guestOrders[id]
		return ok
	}

	t.Run("ForgetGuestConnection", func(t *testing.T) {
		relay, err := fakeherdr.NewGuestRelay()
		if err != nil {
			t.Fatal(err)
		}
		relay.TerminalID, relay.AgentName = "term_forget", "alpha"
		relay.OwnerName, relay.MachineLabel, relay.GuestName = "Jerry", "studio", "visitor"
		relay.Handle = func(method string, raw json.RawMessage) (any, *fakeherdr.APIError) {
			if method == "agent.list" {
				return map[string]any{
					"type": "agent_list",
					"agents": []any{
						map[string]any{"terminal_id": "term_forget", "pane_id": "w1:p1", "name": "alpha", "agent": "omp", "agent_status": "idle"},
					},
				}, nil
			}
			return map[string]any{"type": "ok"}, nil
		}
		base, err := relay.Listen("127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = relay.Close() })

		d := newDesk(t.TempDir())
		d.guestClock = guest.SystemClock
		t.Cleanup(d.Disconnect)

		access, err := d.AcceptGuestInvitation(context.Background(), relay.InviteLink(base, time.Now().Add(time.Hour)), "device")
		if err != nil {
			t.Fatal(err)
		}
		id := access.ID()
		if err := d.ConnectGuest(id); err != nil {
			t.Fatal(err)
		}
		waitFor(t, "connected grant populates HelloOrder", func() bool {
			return hasOrder(d, id) && d.State().Phase == "connected"
		})
		if err := d.ForgetGuestConnection(id); err != nil {
			t.Fatalf("ForgetGuestConnection: %v", err)
		}
		if grants, err := d.guestStore.List(); err != nil || len(grants) != 0 {
			t.Fatalf("grants after ForgetGuestConnection = %+v, %v; want empty", grants, err)
		}
		if hasOrder(d, id) {
			t.Fatal("expected ForgetGuestConnection to evict HelloOrder")
		}
	})

	t.Run("AccountReadbackDropGoneShares", func(t *testing.T) {
		w, srv, relay, _, _, access := acceptBound(t)
		shareID := relay.HostID() + "/" + access.GuestID
		d2 := shareDevice(t, srv)
		ctx := context.Background()
		if err := d2.SyncMachines(ctx); err != nil {
			t.Fatal(err)
		}
		if err := d2.OpenSyncedShare(ctx, shareID); err != nil {
			t.Fatal(err)
		}
		grantsBefore, err := d2.guestStore.List()
		if err != nil || len(grantsBefore) != 1 {
			t.Fatalf("grants after OpenSyncedShare = %+v, %v; want 1", grantsBefore, err)
		}
		grantID := grantsBefore[0].ID()
		waitFor(t, "opened synced share connected and populated HelloOrder", func() bool {
			d2.mu.Lock()
			live := d2.link != nil && d2.link.guest != nil
			d2.mu.Unlock()
			return live && hasOrder(d2, grantID)
		})

		// Queue an unrelated local change so SyncMachines pushes and enters the
		// readback path after the share is tombstoned on the server.
		if _, err := d2.SavePrompt(SavedPrompt{Nickname: "note", Text: "hello"}); err != nil {
			t.Fatal(err)
		}
		w.mu.Lock()
		w.afterPush = func() {
			w.afterPush = nil
			w.tombstone(shareID)
		}
		w.mu.Unlock()
		if err := d2.SyncMachines(ctx); err != nil {
			t.Fatalf("SyncMachines readback after tombstone: %v", err)
		}
		if grants, err := d2.guestStore.List(); err != nil || len(grants) != 0 {
			t.Fatalf("grants after readback dropGoneShares = %+v, %v; want empty", grants, err)
		}
		d2.mu.Lock()
		stillConnected := d2.link != nil && d2.link.guest != nil
		d2.mu.Unlock()
		if stillConnected {
			t.Fatal("expected readback dropGoneShares to close guest connection")
		}
		if hasOrder(d2, grantID) {
			t.Fatal("expected readback dropGoneShares to evict HelloOrder")
		}
	})
}

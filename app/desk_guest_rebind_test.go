package main

import (
	"context"
	"encoding/json"
	"sync"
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

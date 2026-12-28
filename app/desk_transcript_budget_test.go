package main

import (
	"context"
	"encoding/json"
	"sync"
	"testing"

	"github.com/jerryfane/herdrup-desktop/internal/fakeherdr"
)

// First paint stays small; older Inbox reads make more progress per round trip.
func TestTranscriptPagesCarryAByteBudgetOnlyWhereHerdrTakesOne(t *testing.T) {
	for _, supported := range []bool{true, false} {
		var mu sync.Mutex
		var sent []map[string]any
		d, _ := federatedDesk(t, func(s *fakeherdr.Server) {
			original := s.Handle
			s.Handle = func(method string, raw json.RawMessage) (any, *fakeherdr.APIError) {
				switch method {
				case "ping":
					return map[string]any{"type": "pong", "version": "0.9.6", "protocol": 22,
						"capabilities": map[string]bool{"api_bridge_multi": true, "events_v2": true, "agent_transcript": true, "transcript_max_bytes": supported}}, nil
				case "agent.transcript":
					var p map[string]any
					_ = json.Unmarshal(raw, &p)
					mu.Lock()
					sent = append(sent, p)
					mu.Unlock()
					return map[string]any{"type": "agent_transcript", "agent": "omp", "pane_id": "w1:p1", "session_id": "s", "after": "2", "entries": []any{}}, nil
				}
				return original(method, raw)
			}
		})
		waitFor(t, "a listed board", func() bool { b := d.Board(); return b != nil && b.ListedAt != "" })
		b := d.Board()
		if _, err := d.OpenAgentView(AgentTarget{MachineID: b.MachineID, Session: b.Session, PaneID: "w1:p1"}, "view"); err != nil {
			t.Fatal(err)
		}
		pages := []struct{ after, before, heldFrom, subagent string }{
			{}, {before: "older"}, {after: "2", heldFrom: "b1"}, {after: "2"}, {before: "older", subagent: "child"},
		}
		for _, page := range pages {
			if _, err := d.ChatTranscript(context.Background(), "view", page.after, page.before, page.subagent, page.heldFrom); err != nil {
				t.Fatal(err)
			}
		}
		mu.Lock()
		got := make([]any, len(sent))
		held := make([]any, len(sent))
		for i, p := range sent {
			got[i] = p["max_bytes"]
			held[i] = p["held_from"]
		}
		mu.Unlock()
		if len(got) != len(pages) {
			t.Fatalf("received %d page requests, want %d", len(got), len(pages))
		}
		if supported {
			older, ok := got[1].(float64)
			if !ok || older <= transcriptPageBytes || older > 256*1024 || got[0] != float64(transcriptPageBytes) || got[4] != got[0] {
				t.Fatalf("expected a larger bounded Inbox history budget only, got %v", got)
			}
		}
		for i, budget := range got {
			if (!supported || pages[i].after != "") && budget != nil {
				t.Fatalf("unexpected max_bytes for request %d: %v", i, budget)
			}
		}
		// herdr #430: every tail read says what the chat holds, "" for the whole session; the
		// newest and older pages carry no held_from.
		if wantHeld := []any{nil, nil, "b1", ""}; held[0] != wantHeld[0] || held[1] != wantHeld[1] || held[2] != wantHeld[2] || held[3] != wantHeld[3] {
			t.Fatalf("held_from newest/older/tail/tail-whole = %#v, want %#v", held, wantHeld)
		}
		d.Disconnect()
	}
}

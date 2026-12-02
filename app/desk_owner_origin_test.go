package main

import (
	"encoding/json"
	"testing"

	"github.com/jerryfane/herdrup-desktop/internal/fakeherdr"
)

// ownerOriginPing makes the fake's ping advertise (or not)
// capabilities.transcript_owner_origin.
func ownerOriginPing(advertised bool) func(*fakeherdr.Server) {
	return func(s *fakeherdr.Server) {
		original := s.Handle
		s.Handle = func(method string, raw json.RawMessage) (any, *fakeherdr.APIError) {
			if method == "ping" {
				return map[string]any{
					"type":     "pong",
					"version":  "0.9.6",
					"protocol": 22,
					"capabilities": map[string]bool{
						"api_bridge_multi":        true,
						"events_v2":               true,
						"agent_transcript":        true,
						"transcript_owner_origin": advertised,
					},
				}, nil
			}
			return original(method, raw)
		}
	}
}

// viewOwnerOrigin opens paneID's view and reads its JSON transcriptOwnerOrigin.
func viewOwnerOrigin(t *testing.T, d *Desk, paneID string) bool {
	t.Helper()
	b := d.Board()
	view, err := d.OpenAgentView(AgentTarget{MachineID: b.MachineID, Session: b.Session, PaneID: paneID}, "view-"+paneID)
	if err != nil {
		t.Fatal(err)
	}
	rawView, err := json.Marshal(view)
	if err != nil {
		t.Fatal(err)
	}
	var decoded map[string]any
	if err := json.Unmarshal(rawView, &decoded); err != nil {
		t.Fatal(err)
	}
	got, _ := decoded["transcriptOwnerOrigin"].(bool)
	return got
}

// A host advertising capabilities.transcript_owner_origin (herdr #630) marks
// the owner's app turns "mine"; the view says so only when the ping does.
func TestOpenAgentViewReportsTranscriptOwnerOriginFromCapabilities(t *testing.T) {
	for _, advertised := range []bool{true, false} {
		d, _ := federatedDesk(t, ownerOriginPing(advertised))
		waitFor(t, "a listed board", func() bool { b := d.Board(); return b != nil && b.ListedAt != "" })
		if got := viewOwnerOrigin(t, d, "w1:p1"); got != advertised {
			t.Fatalf("advertised=%v: AgentView transcriptOwnerOrigin=%v, want %v", advertised, got, advertised)
		}
	}
}

package main

import (
	"context"
	"encoding/json"
	"reflect"
	"strings"
	"testing"

	"github.com/jerryfane/herdrup-desktop/internal/fakeherdr"
)

// The origin-updates contract (owner 2026-12-03): an after page's
// origin_updates (herdrapi.TranscriptOriginUpdate) reach the chat
// (interactionModel.ts applyOriginUpdates) through ChatTranscript and
// TopicTranscript; a null origin (no mark) comes back without the field,
// which the chat reads as null, and a page without them comes back without
// origin_updates.
func TestTranscriptCarriesOriginUpdates(t *testing.T) {
	const updates = `[{"id":"u1","origin":"mine"},{"id":"u2","origin":"other"},{"id":"u3","origin":null}]`
	d, _ := federatedDesk(t, func(s *fakeherdr.Server) {
		original := s.Handle
		s.Handle = func(method string, raw json.RawMessage) (any, *fakeherdr.APIError) {
			switch method {
			case "ping":
				return map[string]any{"type": "pong", "version": "0.9.6", "protocol": 22,
					"capabilities": map[string]bool{"api_bridge_multi": true, "events_v2": true, "agent_transcript": true, "agent_transcript_topic": true}}, nil
			case "agent.transcript":
				var p map[string]any
				_ = json.Unmarshal(raw, &p)
				page := map[string]any{"type": "agent_transcript", "agent": "omp", "pane_id": "w1:p1", "session_id": "s", "after": "2", "entries": []any{}}
				if p["after"] != nil {
					page["origin_updates"] = json.RawMessage(updates)
				}
				return page, nil
			}
			return original(method, raw)
		}
	})
	waitFor(t, "a listed board", func() bool { b := d.Board(); return b != nil && b.ListedAt != "" })
	b := d.Board()
	if _, err := d.OpenAgentView(AgentTarget{MachineID: b.MachineID, Session: b.Session, PaneID: "w1:p1"}, "view"); err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	var want any
	if err := json.Unmarshal([]byte(`[{"id":"u1","origin":"mine"},{"id":"u2","origin":"other"},{"id":"u3"}]`), &want); err != nil {
		t.Fatal(err)
	}
	for name, read := range map[string]func() (string, error){
		"inbox": func() (string, error) { return d.ChatTranscript(ctx, "view", "1", "", "", "b0") },
		"topic": func() (string, error) { return d.TopicTranscript(ctx, "view", "t1", "1", "", "b0") },
	} {
		raw, err := read()
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		var page map[string]any
		if err := json.Unmarshal([]byte(raw), &page); err != nil {
			t.Fatal(err)
		}
		if !reflect.DeepEqual(page["origin_updates"], want) || page["session_id"] != "s" || page["after"] != "2" {
			t.Fatalf("%s: %s, want the page with origin_updates %s", name, raw, updates)
		}
	}
	raw, err := d.ChatTranscript(ctx, "view", "", "", "", "")
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(raw, "origin_updates") {
		t.Fatalf("a page without origin_updates came back with the field: %s", raw)
	}
	d.Disconnect()
}

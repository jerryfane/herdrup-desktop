package main

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/jerryfane/herdrup-desktop/internal/fakeherdr"
	"github.com/jerryfane/herdrup-desktop/internal/herdrapi"
)

func TestFlexIDUnmarshal(t *testing.T) {
	var msg herdrapi.ResponseResultGitmootMessage
	raw := `{"type":"gitmoot_message","id":702409,"thread_id":"701636","reply_to":702393,"from":"fleetup","to":"herdr-app","message":"hi","created_at":"2026-12-20 14:33:11","kind":"message"}`
	if err := json.Unmarshal([]byte(raw), &msg); err != nil {
		t.Fatalf("unmarshal failed: %v", err)
	}
	if string(msg.ID) != "702409" {
		t.Fatalf("want id 702409, got %q", msg.ID)
	}
	if msg.ThreadID == nil || string(*msg.ThreadID) != "701636" {
		t.Fatalf("want thread_id 701636, got %v", msg.ThreadID)
	}
	if msg.ReplyTo == nil || string(*msg.ReplyTo) != "702393" {
		t.Fatalf("want reply_to 702393, got %v", msg.ReplyTo)
	}
}

func TestGitmootMessageShowCapabilityAndFetch(t *testing.T) {
	d, _ := federatedDesk(t, func(s *fakeherdr.Server) {
		original := s.Handle
		s.Handle = func(method string, raw json.RawMessage) (any, *fakeherdr.APIError) {
			if method == "ping" {
				return map[string]any{
					"type":     "pong",
					"version":  "0.9.6",
					"protocol": 22,
					"capabilities": map[string]bool{
						"api_bridge_multi":     true,
						"events_v2":            true,
						"agent_transcript":     true,
						"gitmoot_message_show": true,
					},
				}, nil
			}
			if method == "gitmoot.message.show" {
				var p struct {
					ID     string `json:"id"`
					Target string `json:"target"`
				}
				_ = json.Unmarshal(raw, &p)
				// A restarted herdr knows the message only by the chat that shows it.
				if p.Target != "w1:p1" {
					return nil, &fakeherdr.APIError{Code: "gitmoot_message_unavailable", Message: "not associated with an open chat"}
				}
				if p.ID == "702409" {
					return map[string]any{
						"type":       "gitmoot_message",
						"id":         702409,
						"thread_id":  701636,
						"reply_to":   702393,
						"from":       "fleetup",
						"to":         "herdr-app",
						"message":    "FLEETUP: Both are rolled.",
						"created_at": "2026-12-20 14:33:11",
						"kind":       "message",
					}, nil
				}
				return nil, &fakeherdr.APIError{Code: "gitmoot_message_not_found", Message: "missing"}
			}
			return original(method, raw)
		}
	})

	waitFor(t, "a listed board", func() bool { b := d.Board(); return b != nil && b.ListedAt != "" })
	board := d.Board()
	target := AgentTarget{MachineID: board.MachineID, Session: board.Session, PaneID: "w1:p1"}
	view, err := d.OpenAgentView(target, "gm-view")
	if err != nil {
		t.Fatalf("OpenAgentView: %v", err)
	}
	if !view.GitmootMessageShow {
		t.Fatalf("expected AgentView.GitmootMessageShow=true when ping advertises gitmoot_message_show")
	}
	msg, err := d.GitmootMessageShow(context.Background(), view.Token, "702409")
	if err != nil {
		t.Fatalf("GitmootMessageShow: %v", err)
	}
	if msg.ID != "702409" || msg.From != "fleetup" || msg.ThreadID != "701636" || msg.ReplyTo != "702393" {
		t.Fatalf("unexpected message: %+v", msg)
	}
	if _, err := d.GitmootMessageShow(context.Background(), view.Token, "abc"); err == nil || !strings.Contains(err.Error(), "invalid_params") {
		t.Fatalf("expected invalid_params error, got %v", err)
	}
	if _, err := d.GitmootMessageShow(context.Background(), view.Token, "999999"); err == nil || !strings.Contains(err.Error(), "gitmoot_message_not_found") {
		t.Fatalf("expected gitmoot_message_not_found error, got %v", err)
	}
}

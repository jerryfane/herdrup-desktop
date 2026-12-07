package main

import (
	"context"
	"encoding/json"
	"strings"
	"sync"
	"testing"

	"github.com/jerryfane/herdrup-desktop/internal/fakeherdr"
)

func TestTranscriptCarriesReviews(t *testing.T) {
	d, _ := federatedDesk(t, func(s *fakeherdr.Server) {
		original := s.Handle
		s.Handle = func(method string, raw json.RawMessage) (any, *fakeherdr.APIError) {
			switch method {
			case "ping":
				return map[string]any{"type": "pong", "version": "0.9.9", "protocol": 22,
					"capabilities": map[string]bool{"api_bridge_multi": true, "events_v2": true, "agent_transcript": true, "agent_transcript_review": true}}, nil
			case "agent.transcript":
				return map[string]any{
					"type": "agent_transcript", "agent": "omp", "pane_id": "w1:p1", "session_id": "s", "after": "1", "entries": []any{},
					"reviews": []map[string]any{
						{
							"run_id": "local-review-herdr-698-1", "repo": "jerryfane/herdr", "pull_request": 698,
							"head_sha": "abc1234", "reviewer": "herdr-astra-review", "model": "m",
							"status": "running", "location": "remote", "sandbox": "gitmoot-omp-review-rust-v1",
							"requested_ms": 1000, "has_transcript": true,
						},
						{
							"run_id": "local-review-herdr-700-1", "repo": "jerryfane/herdr", "pull_request": 700,
							"reviewer": "herdr-kimi-review", "status": "blocked", "location": "local",
							"machine": "hetzner-1", "requested_ms": 500, "finished_ms": 900,
							"summary": "Blocked on CI.", "findings": 2, "has_transcript": false,
						},
					},
				}, nil
			}
			return original(method, raw)
		}
	})
	defer d.Disconnect()
	waitFor(t, "a listed board", func() bool { b := d.Board(); return b != nil && b.ListedAt != "" })
	b := d.Board()
	if _, err := d.OpenAgentView(AgentTarget{MachineID: b.MachineID, Session: b.Session, PaneID: "w1:p1"}, "view"); err != nil {
		t.Fatal(err)
	}
	raw, err := d.ChatTranscript(context.Background(), "view", "", "", "", "")
	if err != nil {
		t.Fatal(err)
	}
	var page struct {
		Reviews []struct {
			RunID         string  `json:"run_id"`
			Repo          string  `json:"repo"`
			PullRequest   uint64  `json:"pull_request"`
			Status        string  `json:"status"`
			Location      string  `json:"location"`
			Machine       *string `json:"machine"`
			Sandbox       *string `json:"sandbox"`
			Findings      *uint32 `json:"findings"`
			HasTranscript bool    `json:"has_transcript"`
		} `json:"reviews"`
	}
	if err := json.Unmarshal([]byte(raw), &page); err != nil {
		t.Fatal(err)
	}
	if len(page.Reviews) != 2 {
		t.Fatalf("got %d reviews, want 2: %s", len(page.Reviews), raw)
	}
	if page.Reviews[0].RunID != "local-review-herdr-698-1" || page.Reviews[0].Status != "running" || page.Reviews[0].Location != "remote" || !page.Reviews[0].HasTranscript {
		t.Fatalf("first review: %+v", page.Reviews[0])
	}
	if page.Reviews[1].Status != "blocked" || page.Reviews[1].Location != "local" || page.Reviews[1].Machine == nil || *page.Reviews[1].Machine != "hetzner-1" || page.Reviews[1].Findings == nil || *page.Reviews[1].Findings != 2 {
		t.Fatalf("second review: %+v", page.Reviews[1])
	}
}

func TestReviewTranscriptCapabilityGateAndErrors(t *testing.T) {
	// Without agent_transcript_review: never send agent.transcript with review.
	var mu sync.Mutex
	var transcriptCalls int
	d, _ := federatedDesk(t, func(s *fakeherdr.Server) {
		original := s.Handle
		s.Handle = func(method string, raw json.RawMessage) (any, *fakeherdr.APIError) {
			switch method {
			case "ping":
				return map[string]any{"type": "pong", "version": "0.9.8", "protocol": 22,
					"capabilities": map[string]bool{"api_bridge_multi": true, "events_v2": true, "agent_transcript": true}}, nil
			case "agent.transcript":
				mu.Lock()
				transcriptCalls++
				mu.Unlock()
				return map[string]any{"type": "agent_transcript", "agent": "omp", "pane_id": "w1:p1", "session_id": "parent-session", "after": "1", "entries": []any{}}, nil
			}
			return original(method, raw)
		}
	})
	waitFor(t, "a listed board", func() bool { b := d.Board(); return b != nil && b.ListedAt != "" })
	b := d.Board()
	if _, err := d.OpenAgentView(AgentTarget{MachineID: b.MachineID, Session: b.Session, PaneID: "w1:p1"}, "view"); err != nil {
		t.Fatal(err)
	}
	if _, err := d.ReviewTranscript(context.Background(), "view", "run-1", "", "", "", ""); err == nil || !strings.Contains(err.Error(), reviewUnsupported) {
		t.Fatalf("expected %q without capability, got %v", reviewUnsupported, err)
	}
	mu.Lock()
	calls := transcriptCalls
	mu.Unlock()
	if calls != 0 {
		t.Fatalf("sent %d agent.transcript requests without agent_transcript_review capability, want 0", calls)
	}
	d.Disconnect()

	// With agent_transcript_review: sends review param (without relay_entries), accepts matching session_id,
	// rejects mismatched session_id (downgraded server), and maps review_not_found / review_unavailable.
	var sent []map[string]any
	sessionToReturn := "run-1"
	var apiErrToReturn *fakeherdr.APIError
	d2, _ := federatedDesk(t, func(s *fakeherdr.Server) {
		original := s.Handle
		s.Handle = func(method string, raw json.RawMessage) (any, *fakeherdr.APIError) {
			switch method {
			case "ping":
				return map[string]any{"type": "pong", "version": "0.9.9", "protocol": 22,
					"capabilities": map[string]bool{"api_bridge_multi": true, "events_v2": true, "agent_transcript": true, "agent_transcript_review": true, "agent_transcript_topic": true, "transcript_relay_entries": true}}, nil
			case "agent.transcript":
				var p map[string]any
				_ = json.Unmarshal(raw, &p)
				mu.Lock()
				sent = append(sent, p)
				session := sessionToReturn
				errOut := apiErrToReturn
				mu.Unlock()
				if errOut != nil {
					return nil, errOut
				}
				return map[string]any{"type": "agent_transcript", "agent": "omp", "pane_id": "w1:p1", "session_id": session, "after": "a1", "entries": []any{}}, nil
			}
			return original(method, raw)
		}
	})
	defer d2.Disconnect()
	waitFor(t, "a listed board", func() bool { b := d2.Board(); return b != nil && b.ListedAt != "" })
	b2 := d2.Board()
	if _, err := d2.OpenAgentView(AgentTarget{MachineID: b2.MachineID, Session: b2.Session, PaneID: "w1:p1"}, "view2"); err != nil {
		t.Fatal(err)
	}
	raw, err := d2.ReviewTranscript(context.Background(), "view2", "run-1", "", "", "", "")
	if err != nil {
		t.Fatalf("matching review page failed: %v", err)
	}
	if !strings.Contains(raw, `"session_id":"run-1"`) {
		t.Fatalf("unexpected page: %s", raw)
	}
	mu.Lock()
	if len(sent) != 1 || sent[0]["review"] != "run-1" || sent[0]["relay_entries"] != nil || sent[0]["topic"] != nil {
		t.Fatalf("sent params = %v, want review=run-1, no topic and no relay_entries", sent)
	}
	// Downgraded server returns parent session_id instead of review run id.
	sessionToReturn = "parent-session"
	mu.Unlock()
	if _, err := d2.ReviewTranscript(context.Background(), "view2", "run-1", "", "", "", ""); err == nil || !strings.Contains(err.Error(), reviewUnsupported) {
		t.Fatalf("mismatched session_id: expected %q, got %v", reviewUnsupported, err)
	}
	// A review requested in a topic is paged within that topic (herdr finds it there).
	mu.Lock()
	sessionToReturn = "run-1"
	mu.Unlock()
	if _, err := d2.ReviewTranscript(context.Background(), "view2", "run-1", "t1", "", "", ""); err != nil {
		t.Fatalf("topic review page failed: %v", err)
	}
	mu.Lock()
	if last := sent[len(sent)-1]; last["review"] != "run-1" || last["topic"] != "t1" {
		t.Fatalf("topic review sent %v, want review=run-1 and topic=t1", last)
	}
	mu.Unlock()
	// Typed refusals.
	for _, tc := range []struct {
		code string
		want string
	}{
		{"review_not_found", reviewGone},
		{"review_unavailable", reviewUnavailable},
	} {
		mu.Lock()
		apiErrToReturn = &fakeherdr.APIError{Code: tc.code, Message: "refused"}
		mu.Unlock()
		if _, err := d2.ReviewTranscript(context.Background(), "view2", "run-1", "", "", "", ""); err == nil || err.Error() != tc.want {
			t.Fatalf("%s: got %v, want %q", tc.code, err, tc.want)
		}
	}
}

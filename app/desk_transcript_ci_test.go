package main

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/jerryfane/herdrup-desktop/internal/fakeherdr"
)

func TestTranscriptCarriesCiChecks(t *testing.T) {
	d, _ := federatedDesk(t, func(s *fakeherdr.Server) {
		original := s.Handle
		s.Handle = func(method string, raw json.RawMessage) (any, *fakeherdr.APIError) {
			switch method {
			case "ping":
				return map[string]any{"type": "pong", "version": "0.9.10", "protocol": 22,
					"capabilities": map[string]bool{
						"api_bridge_multi":       true,
						"events_v2":              true,
						"agent_transcript":       true,
						"agent_transcript_topic": true,
						"agent_transcript_ci":    true,
					}}, nil
			case "agent.transcript":
				return map[string]any{
					"type": "agent_transcript", "agent": "omp", "pane_id": "w1:p1", "session_id": "s", "after": "1", "entries": []any{},
					"ci_checks": []map[string]any{
						{
							"id": "pr:jerryfane/herdr#748", "kind": "pull_request", "repo": "jerryfane/herdr",
							"pull_request": 748, "title": "Track 1 CI checks", "branch": "feat/ci-checks",
							"head_sha": "ab36a121db524b211ceba6ab36fef0adf653faef", "pr_state": "open",
							"status": "running", "passed": 5, "failed": 0, "running": 2, "skipped": 0, "total": 7,
							"updated_ms": 2000, "fetched_ms": 2500,
							"url": "https://github.com/jerryfane/herdr/pull/748",
							"jobs": []map[string]any{
								{
									"name": "check (macos-latest)", "status": "running",
									"detail": "cargo test", "started_ms": 1500,
									"url": "https://github.com/jerryfane/herdr/actions/runs/99/job/101",
								},
							},
						},
						{
							"id": "run:jerryfane/herdr/555123", "kind": "workflow_run", "repo": "jerryfane/herdr",
							"run_id": 555123, "status": "failed", "passed": 1, "failed": 1, "running": 0, "skipped": 0, "total": 2,
							"rate_limited": true, "updated_ms": 1000,
							"url": "https://github.com/jerryfane/herdr/actions/runs/555123",
							"jobs": []map[string]any{
								{
									"name": "lint", "status": "failed", "conclusion": "failure",
									"started_ms": 800, "completed_ms": 950,
									"url": "https://github.com/jerryfane/herdr/actions/runs/555123/job/202",
								},
							},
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
	for _, call := range []struct {
		name string
		fn   func() (string, error)
	}{
		{"inbox", func() (string, error) { return d.ChatTranscript(context.Background(), "view", "", "", "", "") }},
		{"topic", func() (string, error) { return d.TopicTranscript(context.Background(), "view", "t1", "", "", "") }},
	} {
		t.Run(call.name, func(t *testing.T) {
			raw, err := call.fn()
			if err != nil {
				t.Fatal(err)
			}
			var page struct {
				CiChecks []struct {
					ID          string  `json:"id"`
					Kind        string  `json:"kind"`
					Repo        string  `json:"repo"`
					PullRequest *uint64 `json:"pull_request"`
					RunID       *uint64 `json:"run_id"`
					Status      string  `json:"status"`
					Passed      uint32  `json:"passed"`
					Failed      uint32  `json:"failed"`
					Running     uint32  `json:"running"`
					Total       uint32  `json:"total"`
					RateLimited *bool   `json:"rate_limited"`
					URL         *string `json:"url"`
					Jobs        []struct {
						Name       string  `json:"name"`
						Status     string  `json:"status"`
						Conclusion *string `json:"conclusion"`
						Detail     *string `json:"detail"`
						URL        *string `json:"url"`
					} `json:"jobs"`
				} `json:"ci_checks"`
			}
			if err := json.Unmarshal([]byte(raw), &page); err != nil {
				t.Fatal(err)
			}
			if len(page.CiChecks) != 2 {
				t.Fatalf("got %d ci_checks, want 2: %s", len(page.CiChecks), raw)
			}
			first := page.CiChecks[0]
			if first.ID != "pr:jerryfane/herdr#748" || first.Kind != "pull_request" || first.PullRequest == nil || *first.PullRequest != 748 || first.Status != "running" || first.Passed != 5 || first.Running != 2 || first.Total != 7 {
				t.Fatalf("first ci check: %+v", first)
			}
			if len(first.Jobs) != 1 || first.Jobs[0].Name != "check (macos-latest)" || first.Jobs[0].URL == nil || *first.Jobs[0].URL != "https://github.com/jerryfane/herdr/actions/runs/99/job/101" {
				t.Fatalf("first ci jobs: %+v", first.Jobs)
			}
			second := page.CiChecks[1]
			if second.Kind != "workflow_run" || second.RunID == nil || *second.RunID != 555123 || second.Status != "failed" || second.RateLimited == nil || !*second.RateLimited {
				t.Fatalf("second ci check: %+v", second)
			}
		})
	}
}

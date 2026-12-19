package main

import (
	"context"
	"encoding/json"
	"strings"
	"sync"
	"testing"

	"github.com/jerryfane/herdrup-desktop/internal/fakeherdr"
)

func boardRowHibernation(t *testing.T, b *BoardUpdate, paneID string) (hibernated bool, since uint64, wakeErr string) {
	t.Helper()
	raw, err := json.Marshal(b)
	if err != nil {
		t.Fatal(err)
	}
	var decoded struct {
		Board struct {
			Sections []struct {
				Rows []map[string]any `json:"rows"`
			} `json:"sections"`
		} `json:"board"`
	}
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatal(err)
	}
	for _, s := range decoded.Board.Sections {
		for _, r := range s.Rows {
			if r["id"] == paneID {
				hib, _ := r["hibernated"].(bool)
				if v, ok := r["hibernatedSinceUnixMs"].(float64); ok {
					since = uint64(v)
				}
				we, _ := r["wakeError"].(string)
				return hib, since, we
			}
		}
	}
	t.Fatalf("pane %s not found in board %s", paneID, raw)
	return false, 0, ""
}

func TestDeskHibernationListEventsAndWake(t *testing.T) {
	eventsCh := make(chan string, 8)
	var (
		mu       sync.Mutex
		subRaw   json.RawMessage
		wokeIDs  []string
		streamed bool
	)
	const sinceMs = uint64(1766060100000)

	d, _ := federatedDesk(t, func(s *fakeherdr.Server) {
		s.Handle = func(method string, raw json.RawMessage) (any, *fakeherdr.APIError) {
			switch method {
			case "ping":
				return map[string]any{
					"type":     "pong",
					"version":  "0.9.6",
					"protocol": 22,
					"capabilities": map[string]bool{
						"api_bridge_multi": true,
						"events_v2":        true,
						"pane_hibernation": true,
						"agent_transcript": true,
					},
				}, nil
			case "agent.list":
				return map[string]any{
					"type": "agent_list",
					"agents": []map[string]any{
						{
							"pane_id": "w1:p1", "terminal_id": "t1", "name": "tpow-gpu",
							"agent": "omp", "agent_status": "idle",
							"hibernated":               true,
							"hibernated_since_unix_ms": sinceMs,
						},
						{
							"pane_id": "w1:p2", "terminal_id": "t2", "name": "awake",
							"agent": "omp", "agent_status": "idle",
						},
					},
				}, nil
			case "pane.wake":
				var p struct {
					PaneID string `json:"pane_id"`
				}
				_ = json.Unmarshal(raw, &p)
				mu.Lock()
				wokeIDs = append(wokeIDs, p.PaneID)
				mu.Unlock()
				return map[string]any{"type": "ok"}, nil
			}
			return nil, &fakeherdr.APIError{Code: "unknown_method", Message: method}
		}
		s.Streams = map[string]fakeherdr.StreamFunc{
			"events.subscribe": func(ctx context.Context, id string, params json.RawMessage, emit func([]byte) error) {
				mu.Lock()
				subRaw = append(json.RawMessage(nil), params...)
				mu.Unlock()
				_ = emit([]byte(`{"id":` + mustJSON(id) + `,"ok":true,"result":{"type":"subscription_started","subscription_id":"sub1","seq":0}}`))
				for {
					select {
					case <-ctx.Done():
						return
					case line := <-eventsCh:
						if emit([]byte(line)) != nil {
							return
						}
					}
				}
			},
			"pane.stream": func(ctx context.Context, id string, params json.RawMessage, emit func([]byte) error) {
				mu.Lock()
				streamed = true
				mu.Unlock()
			},
		}
	})

	b := d.Board()
	if hib, since, we := boardRowHibernation(t, b, "w1:p1"); !hib || since != sinceMs || we != "" {
		t.Fatalf("w1:p1 initial = (%v, %d, %q), want (true, %d, \"\")", hib, since, we, sinceMs)
	}
	if hib, since, we := boardRowHibernation(t, b, "w1:p2"); hib || since != 0 || we != "" {
		t.Fatalf("w1:p2 initial = (%v, %d, %q), want (false, 0, \"\")", hib, since, we)
	}

	view, err := d.OpenAgentView(AgentTarget{MachineID: b.MachineID, Session: b.Session, PaneID: "w1:p1"}, "sleep-view")
	if err != nil {
		t.Fatalf("OpenAgentView: %v", err)
	}
	if !view.Hibernated || view.HibernatedSinceMs == nil || *view.HibernatedSinceMs != sinceMs {
		t.Fatalf("OpenAgentView hibernation = (%v, %v), want (true, %d)", view.Hibernated, view.HibernatedSinceMs, sinceMs)
	}

	if err := d.WakeAgent(context.Background(), "sleep-view"); err != nil {
		t.Fatalf("WakeAgent: %v", err)
	}
	mu.Lock()
	gotWoke := append([]string(nil), wokeIDs...)
	gotStreamed := streamed
	mu.Unlock()
	if len(gotWoke) != 1 || gotWoke[0] != "w1:p1" {
		t.Fatalf("pane.wake targets = %v, want [w1:p1]", gotWoke)
	}
	if gotStreamed {
		t.Fatalf("OpenAgentView + WakeAgent must not open pane.stream")
	}

	waitFor(t, "events.subscribe with hibernation events", func() bool {
		mu.Lock()
		defer mu.Unlock()
		return len(subRaw) > 0
	})
	mu.Lock()
	gotSub := string(subRaw)
	mu.Unlock()
	for _, ev := range []string{`"pane.hibernated"`, `"pane.woke"`, `"pane.wake_failed"`} {
		if !strings.Contains(gotSub, ev) {
			t.Fatalf("events.subscribe params = %s, missing %s", gotSub, ev)
		}
	}

	eventsCh <- `{"seq":1,"event":"pane.wake_failed","data":{"pane_id":"w1:p1","workspace_id":"w1","agent":"omp","error":"resume timed out","attempts":3}}`
	waitFor(t, "pane.wake_failed sets wakeError", func() bool {
		hib, _, we := boardRowHibernation(t, d.Board(), "w1:p1")
		return hib && we == "resume timed out"
	})

	eventsCh <- `{"seq":2,"event":"pane.woke","data":{"pane_id":"w1:p1","workspace_id":"w1","agent":"omp"}}`
	waitFor(t, "pane.woke clears hibernation and wakeError", func() bool {
		hib, since, we := boardRowHibernation(t, d.Board(), "w1:p1")
		return !hib && since == 0 && we == ""
	})

	eventsCh <- `{"seq":3,"event":"pane.hibernated","data":{"pane_id":"w1:p2","workspace_id":"w1","agent":"omp","hibernated_since_unix_ms":1766060200000}}`
	waitFor(t, "pane.hibernated marks w1:p2 sleeping", func() bool {
		hib, since, _ := boardRowHibernation(t, d.Board(), "w1:p2")
		return hib && since == 1766060200000
	})
}

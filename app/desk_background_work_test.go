package main

import (
	"context"
	"encoding/json"
	"strings"
	"sync"
	"testing"

	"github.com/jerryfane/herdrup-desktop/internal/fakeherdr"
)

func boardRowBackgroundWork(t *testing.T, b *BoardUpdate, paneID string) (int, bool) {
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
				v, ok := r["backgroundWork"]
				if !ok {
					return 0, false
				}
				return int(v.(float64)), true
			}
		}
	}
	t.Fatalf("pane %s not found in board %s", paneID, raw)
	return 0, false
}

func TestDeskBackgroundWorkFromListAndEvents(t *testing.T) {
	eventsCh := make(chan string, 4)
	var (
		subMu  sync.Mutex
		subRaw json.RawMessage
	)
	d, _ := federatedDesk(t, func(s *fakeherdr.Server) {
		s.Handle = func(method string, raw json.RawMessage) (any, *fakeherdr.APIError) {
			switch method {
			case "ping":
				return map[string]any{
					"type":     "pong",
					"version":  "0.9.6",
					"protocol": 22,
					"capabilities": map[string]bool{
						"api_bridge_multi":      true,
						"events_v2":             true,
						"agent_background_work": true,
					},
				}, nil
			case "agent.list":
				return map[string]any{
					"type": "agent_list",
					"agents": []map[string]any{
						{
							"pane_id": "w1:p1", "terminal_id": "t1", "name": "herdr-app",
							"agent": "omp", "agent_status": "idle",
							"background_work": map[string]int{"subagents": 2, "reviews": 1, "ci_checks": 0},
						},
						{
							"pane_id": "w1:p2", "terminal_id": "t2", "name": "agy",
							"agent": "agy", "agent_status": "idle",
							"background_work": map[string]int{"subagents": 0, "reviews": 0, "ci_checks": 1},
						},
						{
							"pane_id": "w1:p3", "terminal_id": "t3", "name": "quiet",
							"agent": "omp", "agent_status": "idle",
							"background_work": map[string]int{"subagents": 0, "reviews": 0, "ci_checks": 0},
						},
						{
							"pane_id": "w1:p4", "terminal_id": "t4", "name": "plain",
							"agent": "claude", "agent_status": "idle",
						},
						{
							"pane_id": "w1:p5", "terminal_id": "t5", "name": "busy",
							"agent": "omp", "agent_status": "working",
							"background_work": map[string]int{"subagents": 1, "reviews": 0, "ci_checks": 0},
						},
					},
				}, nil
			}
			return nil, &fakeherdr.APIError{Code: "unknown_method", Message: method}
		}
		s.Streams = map[string]fakeherdr.StreamFunc{
			"events.subscribe": func(ctx context.Context, id string, params json.RawMessage, emit func([]byte) error) {
				subMu.Lock()
				subRaw = append(json.RawMessage(nil), params...)
				subMu.Unlock()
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
		}
	})

	waitFor(t, "initial board with background work", func() bool {
		b := d.Board()
		return b != nil && b.ListedAt != ""
	})

	b := d.Board()
	if got, ok := boardRowBackgroundWork(t, b, "w1:p1"); !ok || got != 3 {
		t.Fatalf("w1:p1 backgroundWork = (%d, %v), want (3, true)", got, ok)
	}
	if got, ok := boardRowBackgroundWork(t, b, "w1:p2"); !ok || got != 1 {
		t.Fatalf("w1:p2 backgroundWork = (%d, %v), want (1, true)", got, ok)
	}
	if got, ok := boardRowBackgroundWork(t, b, "w1:p3"); ok {
		t.Fatalf("w1:p3 all-zero backgroundWork = (%d, %v), want omitted", got, ok)
	}
	if got, ok := boardRowBackgroundWork(t, b, "w1:p4"); ok {
		t.Fatalf("w1:p4 absent backgroundWork = (%d, %v), want omitted", got, ok)
	}
	if got, ok := boardRowBackgroundWork(t, b, "w1:p5"); !ok || got != 1 {
		t.Fatalf("w1:p5 working row backgroundWork = (%d, %v), want (1, true)", got, ok)
	}

	waitFor(t, "events.subscribe with agent.background_work_changed", func() bool {
		subMu.Lock()
		defer subMu.Unlock()
		return len(subRaw) > 0
	})
	subMu.Lock()
	gotSub := string(subRaw)
	subMu.Unlock()
	if !strings.Contains(gotSub, `"agent.background_work_changed"`) {
		t.Fatalf("events.subscribe params = %s, want agent.background_work_changed subscription", gotSub)
	}

	eventsCh <- `{"seq":1,"event":"agent.background_work_changed","data":{"pane_id":"w1:p1","background_work":{"subagents":0,"reviews":1,"ci_checks":1}}}`
	waitFor(t, "w1:p1 backgroundWork updated to 2", func() bool {
		got, ok := boardRowBackgroundWork(t, d.Board(), "w1:p1")
		return ok && got == 2
	})

	eventsCh <- `{"seq":2,"event":"agent.background_work_changed","data":{"pane_id":"w1:p1","background_work":null}}`
	waitFor(t, "w1:p1 backgroundWork cleared", func() bool {
		_, ok := boardRowBackgroundWork(t, d.Board(), "w1:p1")
		return !ok
	})
}

func TestDeskBackgroundWorkIgnoredWithoutCapability(t *testing.T) {
	var (
		subMu  sync.Mutex
		subRaw json.RawMessage
	)
	d, _ := federatedDesk(t, func(s *fakeherdr.Server) {
		s.Handle = func(method string, raw json.RawMessage) (any, *fakeherdr.APIError) {
			switch method {
			case "ping":
				return fakeherdr.Pong(true), nil
			case "agent.list":
				return map[string]any{
					"type": "agent_list",
					"agents": []map[string]any{
						{
							"pane_id": "w1:p1", "terminal_id": "t1", "name": "herdr-app",
							"agent": "omp", "agent_status": "idle",
							"background_work": map[string]int{"subagents": 2, "reviews": 0, "ci_checks": 0},
						},
					},
				}, nil
			}
			return nil, &fakeherdr.APIError{Code: "unknown_method", Message: method}
		}
		s.Streams = map[string]fakeherdr.StreamFunc{
			"events.subscribe": func(ctx context.Context, id string, params json.RawMessage, emit func([]byte) error) {
				subMu.Lock()
				subRaw = append(json.RawMessage(nil), params...)
				subMu.Unlock()
				_ = emit([]byte(`{"id":` + mustJSON(id) + `,"ok":true,"result":{"type":"subscription_started","subscription_id":"sub1","seq":0}}`))
				<-ctx.Done()
			},
		}
	})

	waitFor(t, "board listed without capability", func() bool {
		b := d.Board()
		return b != nil && b.ListedAt != ""
	})
	if got, ok := boardRowBackgroundWork(t, d.Board(), "w1:p1"); ok {
		t.Fatalf("without capability: w1:p1 backgroundWork = (%d, %v), want omitted", got, ok)
	}
	waitFor(t, "events.subscribe without capability", func() bool {
		subMu.Lock()
		defer subMu.Unlock()
		return len(subRaw) > 0
	})
	subMu.Lock()
	gotSub := string(subRaw)
	subMu.Unlock()
	if strings.Contains(gotSub, `"agent.background_work_changed"`) {
		t.Fatalf("without capability: events.subscribe params = %s, must not subscribe to agent.background_work_changed", gotSub)
	}
}

func mustJSON(v any) string {
	b, _ := json.Marshal(v)
	return string(b)
}

func boardFolderBackgroundWork(t *testing.T, b *BoardUpdate, folderID string) (int, map[string]int, bool) {
	t.Helper()
	raw, err := json.Marshal(b)
	if err != nil {
		t.Fatal(err)
	}
	var decoded struct {
		Board struct {
			Sections []struct {
				Items []struct {
					Kind   string         `json:"kind"`
					Folder map[string]any `json:"folder"`
				} `json:"items"`
			} `json:"sections"`
		} `json:"board"`
	}
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatal(err)
	}
	for _, s := range decoded.Board.Sections {
		for _, it := range s.Items {
			if it.Kind == "folder" && it.Folder != nil && it.Folder["id"] == folderID {
				v, ok := it.Folder["backgroundWork"]
				if !ok {
					return 0, nil, false
				}
				var bd map[string]int
				if rawBd, hasBd := it.Folder["backgroundWorkBreakdown"].(map[string]any); hasBd {
					bd = make(map[string]int, len(rawBd))
					for k, val := range rawBd {
						bd[k] = int(val.(float64))
					}
				}
				return int(v.(float64)), bd, true
			}
		}
	}
	return 0, nil, false
}

func TestDeskFolderBackgroundWorkSumAndLiveUpdate(t *testing.T) {
	eventsCh := make(chan string, 4)
	d, _ := federatedDesk(t, func(s *fakeherdr.Server) {
		s.Handle = func(method string, raw json.RawMessage) (any, *fakeherdr.APIError) {
			switch method {
			case "ping":
				return map[string]any{
					"type":     "pong",
					"version":  "0.9.6",
					"protocol": 22,
					"capabilities": map[string]bool{
						"api_bridge_multi":      true,
						"events_v2":             true,
						"agent_background_work": true,
						"agent_groups":          true,
					},
				}, nil
			case "agent.groups.get":
				return map[string]any{
					"type":     "agent_groups",
					"revision": 1,
					"stars":    []string{},
					"folders": []map[string]any{
						{"id": "f-agy", "name": "agy", "order": 0, "members": []string{"agy-a", "agy-b"}},
						{"id": "f-quiet", "name": "quiet", "order": 1, "members": []string{"quiet-a"}},
					},
				}, nil
			case "agent.list":
				return map[string]any{
					"type": "agent_list",
					"agents": []map[string]any{
						{
							"pane_id": "w1:p1", "terminal_id": "t1", "name": "agy-a",
							"agent": "agy", "agent_status": "idle",
							"background_work": map[string]int{"subagents": 2, "reviews": 1, "ci_checks": 0},
						},
						{
							"pane_id": "w1:p2", "terminal_id": "t2", "name": "agy-b",
							"agent": "omp", "agent_status": "blocked",
							"background_work": map[string]int{"subagents": 0, "reviews": 0, "ci_checks": 2},
						},
						{
							"pane_id": "w1:p3", "terminal_id": "t3", "name": "quiet-a",
							"agent": "omp", "agent_status": "idle",
						},
					},
				}, nil
			}
			return nil, &fakeherdr.APIError{Code: "unknown_method", Message: method}
		}
		s.Streams = map[string]fakeherdr.StreamFunc{
			"events.subscribe": func(ctx context.Context, id string, params json.RawMessage, emit func([]byte) error) {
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
		}
	})

	waitFor(t, "folder f-agy sums to 5", func() bool {
		b := d.Board()
		if b == nil {
			return false
		}
		total, bd, ok := boardFolderBackgroundWork(t, b, "f-agy")
		return ok && total == 5 && bd["subagents"] == 2 && bd["reviews"] == 1 && bd["ci_checks"] == 2
	})
	if total, _, ok := boardFolderBackgroundWork(t, d.Board(), "f-quiet"); ok {
		t.Fatalf("f-quiet backgroundWork = (%d, %v), want omitted", total, ok)
	}

	// Live update: agy-a drops from 3 to 1 (1 subagent) -> folder sum drops 5 -> 3.
	eventsCh <- `{"seq":1,"event":"agent.background_work_changed","data":{"pane_id":"w1:p1","background_work":{"subagents":1,"reviews":0,"ci_checks":0}}}`
	waitFor(t, "folder f-agy updates to 3", func() bool {
		total, bd, ok := boardFolderBackgroundWork(t, d.Board(), "f-agy")
		return ok && total == 3 && bd["subagents"] == 1 && bd["reviews"] == 0 && bd["ci_checks"] == 2
	})

	// Clear both members -> folder backgroundWork omitted.
	eventsCh <- `{"seq":2,"event":"agent.background_work_changed","data":{"pane_id":"w1:p1","background_work":null}}`
	eventsCh <- `{"seq":3,"event":"agent.background_work_changed","data":{"pane_id":"w1:p2","background_work":{"subagents":0,"reviews":0,"ci_checks":0}}}`
	waitFor(t, "folder f-agy backgroundWork cleared", func() bool {
		_, _, ok := boardFolderBackgroundWork(t, d.Board(), "f-agy")
		return !ok
	})
}

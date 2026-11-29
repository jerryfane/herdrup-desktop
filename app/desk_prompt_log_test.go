package main

import (
	"context"
	"encoding/json"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/jerryfane/herdrup-desktop/internal/fakeherdr"
	"github.com/jerryfane/herdrup-desktop/internal/herdrapi"
)

// promptLogFake is a herdr with prompt_log that records its prompt_log
// requests' params; pi's herdr (routed by machine) is too old for it.
type promptLogFake struct {
	mu     sync.Mutex
	lists  []herdrapi.PromptLogListParams
	marks  []herdrapi.PromptLogMarkReadParams
	topics []string // events.subscribe params, one per stream
	fire   chan struct{}
}

func promptLogDesk(t *testing.T) (*Desk, *promptLogFake) {
	t.Helper()
	f := &promptLogFake{fire: make(chan struct{})}
	d, _ := federatedDesk(t, func(s *fakeherdr.Server) {
		base := s.Handle
		s.Handle = func(method string, raw json.RawMessage) (any, *fakeherdr.APIError) {
			switch method {
			case "ping":
				pong := fakeherdr.Pong(true)
				pong["capabilities"].(map[string]bool)["prompt_log"] = true
				return pong, nil
			case "prompt_log.list":
				var p herdrapi.PromptLogListParams
				_ = json.Unmarshal(raw, &p)
				f.mu.Lock()
				f.lists = append(f.lists, p)
				f.mu.Unlock()
				if p.Machine != nil {
					return nil, &fakeherdr.APIError{Code: "unknown_method", Message: "prompt_log.list"}
				}
				return map[string]any{"type": "prompt_log_list", "open": 1, "unread": 1, "revision": 7, "entries": []any{
					map[string]any{"id": "p2", "pane_id": "w1:p1", "terminal_id": "t1", "author": "owner", "via": "chat", "state": "working",
						"needs_you": true, "read": false, "text": "fix the tests", "text_truncated": false, "created_unix_ms": 2000},
					map[string]any{"id": "p1", "pane_id": "w1:p1", "terminal_id": "t1", "author": "owner", "via": "terminal", "state": "replied",
						"needs_you": false, "read": false, "reply": "done", "text_truncated": false, "created_unix_ms": 1000, "replied_unix_ms": 1500},
				}}, nil
			case "prompt_log.mark_read":
				var p herdrapi.PromptLogMarkReadParams
				_ = json.Unmarshal(raw, &p)
				f.mu.Lock()
				f.marks = append(f.marks, p)
				f.mu.Unlock()
				return map[string]any{"type": "prompt_log_marked_read", "marked": 1, "revision": 8}, nil
			}
			return base(method, raw)
		}
		s.Streams = map[string]fakeherdr.StreamFunc{"events.subscribe": func(ctx context.Context, id string, params json.RawMessage, emit func([]byte) error) {
			f.mu.Lock()
			f.topics = append(f.topics, string(params))
			f.mu.Unlock()
			ack, _ := json.Marshal(map[string]any{"id": id, "result": map[string]any{"type": "subscription_started"}})
			if emit(ack) != nil {
				return
			}
			if strings.Contains(string(params), "prompt_log.changed") {
				select {
				case <-f.fire:
					line, _ := json.Marshal(map[string]any{"seq": 1, "event": "prompt_log_changed",
						"data": map[string]any{"type": "prompt_log_changed", "revision": 9}})
					_ = emit(line)
				case <-ctx.Done():
					return
				}
			}
			<-ctx.Done()
		}}
	})
	return d, f
}

// The connected herdr's log comes back with the board it was read on, its
// guests asked for as the page says, 200 at most; a saved machine whose
// herdr doesn't know the method is missing the feature, not failing.
func TestDeskPromptLogReadsEachMachine(t *testing.T) {
	d, f := promptLogDesk(t)
	board := d.Board()
	page, err := d.PromptLog(context.Background(), "", false)
	if err != nil {
		t.Fatal(err)
	}
	if page.MachineID != board.MachineID || page.Session != board.Session || page.Error != "" || page.MissingFeature {
		t.Fatalf("page %+v", page)
	}
	if page.Open != 1 || page.Unread != 1 || page.Revision != 7 || len(page.Entries) != 2 {
		t.Fatalf("page %+v", page)
	}
	if e := page.Entries[0]; e.ID != "p2" || e.State != herdrapi.PromptLogStateWorking || !e.NeedsYou || e.Text == nil || *e.Text != "fix the tests" {
		t.Fatalf("entry %+v", e)
	}
	if e := page.Entries[1]; e.Via != herdrapi.PromptLogViaTerminal || e.Reply == nil || *e.Reply != "done" || e.Text != nil {
		t.Fatalf("entry %+v", e)
	}
	remote, err := d.PromptLog(context.Background(), piID, true)
	if err != nil {
		t.Fatal(err)
	}
	if !remote.MissingFeature || remote.Error == "" || remote.Entries != nil {
		t.Fatalf("remote %+v", remote)
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if len(f.lists) != 2 {
		t.Fatalf("lists %+v", f.lists)
	}
	if p := f.lists[0]; p.Machine != nil || p.IncludeGuests || p.Limit == nil || *p.Limit != 200 || p.BeforeID != nil {
		t.Fatalf("local params %+v", p)
	}
	if p := f.lists[1]; p.Machine == nil || *p.Machine != piID || !p.IncludeGuests {
		t.Fatalf("remote params %+v", p)
	}
}

func TestDeskPromptLogMarkReadRoutesTheMachine(t *testing.T) {
	d, f := promptLogDesk(t)
	if err := d.PromptLogMarkRead(context.Background(), "", []string{"p1"}, false); err != nil {
		t.Fatal(err)
	}
	if err := d.PromptLogMarkRead(context.Background(), piID, nil, true); err != nil {
		t.Fatal(err)
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if len(f.marks) != 2 || f.marks[0].Machine != nil || !slices.Equal(f.marks[0].IDs, []string{"p1"}) || f.marks[0].All ||
		f.marks[1].Machine == nil || *f.marks[1].Machine != piID || !f.marks[1].All {
		t.Fatalf("marks %+v", f.marks)
	}
}

// A herdr without prompt_log is never asked: the page hides the feature.
func TestDeskPromptLogWithoutTheCapability(t *testing.T) {
	d, srv := federatedDesk(t, nil)
	page, err := d.PromptLog(context.Background(), "", false)
	if err != nil || !page.MissingFeature || page.MachineID == "" {
		t.Fatalf("page %+v, %v", page, err)
	}
	if err := d.PromptLogMarkRead(context.Background(), "", nil, true); err == nil {
		t.Fatal("mark read without prompt_log succeeded")
	}
	for _, r := range srv.Requests() {
		if strings.HasPrefix(r.Method, "prompt_log.") {
			t.Fatalf("asked %s", r.Method)
		}
	}
}

// prompt_log.changed comes on a stream of its own, never the board's (herdr
// refuses it to all but the owner), and reaches the page with its board.
func TestDeskPromptLogFollowsChanges(t *testing.T) {
	d, f := promptLogDesk(t)
	var mu sync.Mutex
	var got []PromptLogChange
	d.mu.Lock()
	d.publishPromptLog = func(c PromptLogChange) {
		mu.Lock()
		got = append(got, c)
		mu.Unlock()
	}
	d.mu.Unlock()
	waitFor(t, "the prompt log stream", func() bool {
		f.mu.Lock()
		defer f.mu.Unlock()
		return slices.ContainsFunc(f.topics, func(p string) bool { return strings.Contains(p, "prompt_log.changed") })
	})
	close(f.fire)
	waitFor(t, "the change", func() bool {
		mu.Lock()
		defer mu.Unlock()
		return len(got) > 0
	})
	board := d.Board()
	mu.Lock()
	if c := got[0]; c.MachineID != board.MachineID || c.Session != board.Session || c.Revision != 9 {
		t.Fatalf("change %+v", c)
	}
	mu.Unlock()
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, p := range f.topics {
		if strings.Contains(p, "prompt_log.changed") && strings.Count(p, `"type"`) != 1 {
			t.Fatalf("prompt log stream shares its subscription: %s", p)
		}
	}
}

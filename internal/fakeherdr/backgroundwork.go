package fakeherdr

import (
	"encoding/json"
	"sync"

	"github.com/jerryfane/herdrup-desktop/internal/herdrapi"
)

// BackgroundWork serves herdr's agent_background_work capability, attaches
// background_work counts to matching agents in agent.list, and formats
// agent.background_work_changed event lines for tests.
type BackgroundWork struct {
	mu     sync.Mutex
	counts map[string]herdrapi.AgentBackgroundWork
}

// NewBackgroundWork returns a BackgroundWork fixture seeded with initial
// per-pane counts.
func NewBackgroundWork(initial map[string]herdrapi.AgentBackgroundWork) *BackgroundWork {
	b := &BackgroundWork{counts: make(map[string]herdrapi.AgentBackgroundWork, len(initial))}
	for k, v := range initial {
		b.counts[k] = v
	}
	return b
}

// Set updates the background_work counts for paneID; passing nil removes it.
func (b *BackgroundWork) Set(paneID string, bw *herdrapi.AgentBackgroundWork) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if bw == nil {
		delete(b.counts, paneID)
		return
	}
	b.counts[paneID] = *bw
}

// EventLine returns a JSON-encoded agent.background_work_changed stream line.
func (b *BackgroundWork) EventLine(seq uint64, paneID string, bw *herdrapi.AgentBackgroundWork) []byte {
	line, _ := json.Marshal(map[string]any{
		"seq":   seq,
		"event": "agent.background_work_changed",
		"data": map[string]any{
			"pane_id":         paneID,
			"background_work": bw,
		},
	})
	return line
}

// Serve wraps next so ping advertises agent_background_work and agent.list
// attaches any configured background_work counts by pane_id.
func (b *BackgroundWork) Serve(next func(string, json.RawMessage) (any, *APIError)) func(string, json.RawMessage) (any, *APIError) {
	return func(method string, raw json.RawMessage) (any, *APIError) {
		value, err := next(method, raw)
		if err != nil {
			return value, err
		}
		switch method {
		case "ping":
			if m, ok := value.(map[string]any); ok {
				if caps, ok := m["capabilities"].(map[string]bool); ok {
					caps["agent_background_work"] = true
				}
			}
		case "agent.list":
			b.mu.Lock()
			if len(b.counts) == 0 {
				b.mu.Unlock()
				return value, nil
			}
			snapshot := make(map[string]herdrapi.AgentBackgroundWork, len(b.counts))
			for k, v := range b.counts {
				snapshot[k] = v
			}
			b.mu.Unlock()
			enc, merr := json.Marshal(value)
			if merr != nil {
				return value, nil
			}
			var decoded map[string]any
			if json.Unmarshal(enc, &decoded) != nil {
				return value, nil
			}
			if agents, ok := decoded["agents"].([]any); ok {
				for _, item := range agents {
					if a, ok := item.(map[string]any); ok {
						if pid, _ := a["pane_id"].(string); pid != "" {
							if bw, found := snapshot[pid]; found {
								a["background_work"] = bw
							}
						}
					}
				}
				return decoded, nil
			}
		}
		return value, nil
	}
}

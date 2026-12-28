package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jerryfane/herdrup-desktop/internal/fakeherdr"
)

func TestOrdinaryHerdrConnectsAndPollsTerminal(t *testing.T) {
	// Speed up polling intervals for a deterministic, fast test.
	origFast, origCalm, origNudge := panePollFastInterval, panePollCalmSteps, panePollNudgeDelay
	panePollFastInterval = 25 * time.Millisecond
	panePollCalmSteps = []time.Duration{40 * time.Millisecond, 60 * time.Millisecond, 80 * time.Millisecond}
	panePollNudgeDelay = 5 * time.Millisecond
	t.Cleanup(func() {
		panePollFastInterval = origFast
		panePollCalmSteps = origCalm
		panePollNudgeDelay = origNudge
	})

	var (
		mu          sync.Mutex
		screenRev   uint64 = 1
		screenText         = "$ ready\n"
		readCount   atomic.Int32
		sentInputs  []string
		eventsMu    sync.Mutex
		termEvents  []TerminalEvent
		eventNotify = make(chan struct{}, 32)
	)

	origEmit := emitTerminalEvent
	emitTerminalEvent = func(ev TerminalEvent) {
		eventsMu.Lock()
		termEvents = append(termEvents, ev)
		eventsMu.Unlock()
		select {
		case eventNotify <- struct{}{}:
		default:
		}
	}
	t.Cleanup(func() { emitTerminalEvent = origEmit })

	d, srv := federatedDesk(t, func(s *fakeherdr.Server) {
		s.OrdinaryHerdr = true
		s.Handle = func(method string, params json.RawMessage) (any, *fakeherdr.APIError) {
			switch method {
			case "ping":
				return map[string]any{
					"type": "pong", "version": "0.9.5", "protocol": 22,
					"capabilities": map[string]any{
						"live_handoff":                 true,
						"endpoint_protocol_generation": 1,
						"surface_interest":             true,
					},
				}, nil
			case "agent.list":
				return map[string]any{
					"type": "agent_list",
					"agents": []map[string]any{{
						"pane_id": "w1:p1",
						"name":    "atlas",
						"agent":   "omp",
						"status":  "idle",
						"cwd":     "/tmp/demo",
					}},
				}, nil
			case "pane.read":
				readCount.Add(1)
				mu.Lock()
				rev, txt := screenRev, screenText
				mu.Unlock()
				return map[string]any{
					"type": "pane_read",
					"read": map[string]any{
						"pane_id":      "w1:p1",
						"workspace_id": "w1",
						"tab_id":       "t1",
						"source":       "visible",
						"format":       "ansi",
						"revision":     rev,
						"text":         txt,
						"truncated":    false,
					},
				}, nil
			case "pane.send_text":
				var p struct {
					Text string `json:"text"`
				}
				_ = json.Unmarshal(params, &p)
				mu.Lock()
				sentInputs = append(sentInputs, p.Text)
				screenRev++
				screenText += p.Text
				mu.Unlock()
				return map[string]any{"type": "ok"}, nil
			default:
				return nil, &fakeherdr.APIError{
					Code:    "invalid_request",
					Message: "invalid request: unknown variant `" + method + "`",
				}
			}
		}
	})
	_ = srv

	b := d.Board()
	if b == nil || b.Board.Total == 0 {
		t.Fatal("expected agents on board from ordinary herdr")
	}
	st := d.State()
	if st.Phase != "connected" || !st.OrdinaryHerdr {
		t.Fatalf("state = %+v, want connected with OrdinaryHerdr=true", st)
	}

	// Agent without chat support opens with ChatUnsupported=true and ShareUnsupported=true.
	view, err := d.OpenAgentView(AgentTarget{MachineID: b.MachineID, Session: b.Session, PaneID: "w1:p1"}, "tok1")
	if err != nil {
		t.Fatalf("OpenAgentView failed: %v", err)
	}
	if !view.ChatUnsupported || !view.ShareUnsupported {
		t.Fatalf("got ChatUnsupported=%v ShareUnsupported=%v, want both true", view.ChatUnsupported, view.ShareUnsupported)
	}

	// StartTerminal falls back from unsupported pane.stream to pane.read polling.
	if err := d.StartTerminal("tok1", "stream1"); err != nil {
		t.Fatalf("StartTerminal failed on ordinary herdr: %v", err)
	}

	waitForFrames := func(want int) []TerminalEvent {
		t.Helper()
		deadline := time.After(2 * time.Second)
		for {
			eventsMu.Lock()
			n := len(termEvents)
			out := append([]TerminalEvent(nil), termEvents...)
			eventsMu.Unlock()
			if n >= want {
				return out
			}
			select {
			case <-eventNotify:
			case <-deadline:
				t.Fatalf("timed out waiting for %d terminal events, got %d", want, n)
			}
		}
	}

	// Initial reset frame arrives immediately with CRLF-normalized screen.
	evs := waitForFrames(1)
	if evs[0].Frame == nil || evs[0].Frame.Frame != "reset" || evs[0].Frame.DataB64 == nil {
		t.Fatalf("first event = %+v, want reset frame with data", evs[0])
	}
	decoded, _ := base64.StdEncoding.DecodeString(*evs[0].Frame.DataB64)
	if string(decoded) != "$ ready\r\n" {
		t.Fatalf("initial screen = %q, want %q", string(decoded), "$ ready\r\n")
	}

	// TerminalSize ignores unsupported pane.set_pty_size without error.
	if err := d.TerminalSize(context.Background(), "tok1", "stream1", 80, 24); err != nil {
		t.Fatalf("TerminalSize returned error on ordinary herdr: %v", err)
	}

	// Typing sends via pane.send_text and nudges the poller to emit the updated screen.
	if err := d.TerminalInput(context.Background(), "tok1", "stream1", "hi\n"); err != nil {
		t.Fatalf("TerminalInput failed: %v", err)
	}
	evs = waitForFrames(2)
	if evs[1].Frame == nil || evs[1].Frame.Frame != "data" || evs[1].Frame.DataB64 == nil {
		t.Fatalf("second event = %+v, want data redraw frame", evs[1])
	}
	decoded2, _ := base64.StdEncoding.DecodeString(*evs[1].Frame.DataB64)
	if !strings.Contains(string(decoded2), "hi") {
		t.Fatalf("updated screen %q did not include typed text", string(decoded2))
	}

	// Hiding the terminal pauses pane.read polling completely.
	d.SetTerminalVisible("tok1", "stream1", false)
	time.Sleep(60 * time.Millisecond)
	pausedAt := readCount.Load()
	time.Sleep(120 * time.Millisecond)
	if got := readCount.Load(); got != pausedAt {
		t.Fatalf("poller kept calling pane.read while hidden: before=%d after=%d", pausedAt, got)
	}

	// SettingsServerUpdate reports ordinaryHerdr=true cleanly.
	if err := d.OpenSettings(b.MachineID, b.Session, "set1"); err != nil {
		t.Fatalf("OpenSettings failed: %v", err)
	}
	raw, err := d.SettingsServerUpdate(context.Background(), "set1", true)
	if err != nil {
		t.Fatalf("SettingsServerUpdate failed: %v", err)
	}
	var upd serverUpdateState
	if err := json.Unmarshal([]byte(raw), &upd); err != nil {
		t.Fatalf("unmarshal update state: %v", err)
	}
	if !upd.OrdinaryHerdr || !upd.Known || upd.Version != "0.9.5" {
		t.Fatalf("update state = %+v, want OrdinaryHerdr=true Known=true Version=0.9.5", upd)
	}

	d.StopTerminal("tok1", "stream1")
}

func TestOrdinaryHerdrUpgradeWhileConnected(t *testing.T) {
	var upgraded atomic.Bool
	d, srv := federatedDesk(t, func(s *fakeherdr.Server) {
		s.OrdinaryHerdr = true
		s.Handle = func(method string, params json.RawMessage) (any, *fakeherdr.APIError) {
			switch method {
			case "ping":
				if upgraded.Load() {
					return map[string]any{
						"type": "pong", "version": "0.9.6", "protocol": 22,
						"capabilities": map[string]any{
							"api_bridge_multi": true,
							"server_update":    false,
						},
					}, nil
				}
				return map[string]any{
					"type": "pong", "version": "0.9.5", "protocol": 22,
					"capabilities": map[string]any{
						"live_handoff": true,
					},
				}, nil
			case "agent.list":
				return map[string]any{"type": "agent_list", "agents": []map[string]any{}}, nil
			default:
				return nil, &fakeherdr.APIError{
					Code:    "invalid_request",
					Message: "invalid request: unknown variant `" + method + "`",
				}
			}
		}
	})

	b := d.Board()
	if b == nil {
		t.Fatal("expected board")
	}
	if !d.State().OrdinaryHerdr {
		t.Fatalf("initial state = %+v, want OrdinaryHerdr=true", d.State())
	}
	if err := d.OpenSettings(b.MachineID, b.Session, "set-upg"); err != nil {
		t.Fatalf("OpenSettings: %v", err)
	}

	// Host upgrades to our fork while the app stays connected.
	srv.UpgradeToFork()
	upgraded.Store(true)

	raw, err := d.SettingsServerUpdate(context.Background(), "set-upg", true)
	if err != nil {
		t.Fatalf("SettingsServerUpdate: %v", err)
	}
	var upd serverUpdateState
	if err := json.Unmarshal([]byte(raw), &upd); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if upd.Version != "0.9.6" {
		t.Fatalf("version = %q, want 0.9.6", upd.Version)
	}
	if upd.OrdinaryHerdr {
		t.Fatalf("first refresh after upgrade still reported OrdinaryHerdr=true: %+v", upd)
	}
	if st := d.State(); st.OrdinaryHerdr {
		t.Fatalf("ConnState still has OrdinaryHerdr=true after upgrade refresh: %+v", st)
	}
}

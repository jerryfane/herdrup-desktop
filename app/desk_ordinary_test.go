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
	"github.com/jerryfane/herdrup-desktop/internal/herdrapi"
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

	// Initial reset frame arrives immediately with HostGrid=true and CRLF-normalized screen.
	evs := waitForFrames(1)
	if !evs[0].HostGrid || evs[0].Frame == nil || evs[0].Frame.Frame != "reset" || evs[0].Frame.DataB64 == nil {
		t.Fatalf("first event = %+v, want HostGrid=true reset frame with data", evs[0])
	}
	decoded, _ := base64.StdEncoding.DecodeString(*evs[0].Frame.DataB64)
	if string(decoded) != "$ ready\r\n" {
		t.Fatalf("initial screen = %q, want %q", string(decoded), "$ ready\r\n")
	}

	// TerminalSize is a no-op on polled streams because HostGrid=true already tells the client.
	if err := d.TerminalSize(context.Background(), "tok1", "stream1", 80, 24); err != nil {
		t.Fatalf("TerminalSize returned unexpected error on polled stream: %v", err)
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
	d.SetTerminalVisible("tok1", "stream1", false, 1)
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
							"agent_transcript": true,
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
	// The new watch publishes state and capabilities from one answer, and
	// Settings can be opened again on it.
	deadline := time.Now().Add(5 * time.Second)
	for d.State().OrdinaryHerdr {
		if time.Now().After(deadline) {
			t.Fatalf("ConnState still has OrdinaryHerdr=true after upgrade refresh: %+v", d.State())
		}
		time.Sleep(10 * time.Millisecond)
	}
	for {
		d.mu.Lock()
		caps := d.link.caps
		d.mu.Unlock()
		if herdrapi.CapabilityAgentTranscript.Supported(caps) {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("capabilities still from before the upgrade: %+v", caps)
		}
		time.Sleep(10 * time.Millisecond)
	}
	if err := d.OpenSettings(b.MachineID, b.Session, "set-after"); err != nil {
		t.Fatalf("OpenSettings after the upgrade: %v", err)
	}
	if _, err := d.SettingsServerUpdate(context.Background(), "set-after", true); err != nil {
		t.Fatalf("SettingsServerUpdate after the upgrade: %v", err)
	}
}

func TestOrdinaryHerdrPolledTerminalCarriesRemoteGrid(t *testing.T) {
	origFast, origCalm, origNudge := panePollFastInterval, panePollCalmSteps, panePollNudgeDelay
	panePollFastInterval = 25 * time.Millisecond
	panePollCalmSteps = []time.Duration{40 * time.Millisecond, 60 * time.Millisecond}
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
		paneWidth   uint16 = 120
		paneHeight  uint16 = 40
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

	d, _ := federatedDesk(t, func(s *fakeherdr.Server) {
		s.OrdinaryHerdr = true
		s.Handle = func(method string, params json.RawMessage) (any, *fakeherdr.APIError) {
			switch method {
			case "ping":
				return map[string]any{
					"type": "pong", "version": "0.9.5", "protocol": 22,
					"capabilities": map[string]any{"live_handoff": true},
				}, nil
			case "agent.list":
				return map[string]any{
					"type": "agent_list",
					"agents": []map[string]any{{
						"pane_id": "w1:p1", "name": "atlas", "agent": "omp", "status": "idle", "cwd": "/tmp/demo",
					}},
				}, nil
			case "pane.layout":
				mu.Lock()
				w, h := paneWidth, paneHeight
				mu.Unlock()
				return map[string]any{
					"type": "pane_layout",
					"layout": map[string]any{
						"workspace_id": "w1", "tab_id": "t1", "focused_pane_id": "w1:p1", "zoomed": false,
						"area":   map[string]any{"x": 0, "y": 0, "width": w, "height": h},
						"splits": []any{},
						"panes": []map[string]any{{
							"pane_id": "w1:p1", "focused": true,
							"rect": map[string]any{"x": 0, "y": 0, "width": w, "height": h},
						}},
					},
				}, nil
			case "pane.read":
				mu.Lock()
				rev, txt := screenRev, screenText
				mu.Unlock()
				return map[string]any{
					"type": "pane_read",
					"read": map[string]any{
						"pane_id": "w1:p1", "workspace_id": "w1", "tab_id": "t1",
						"source": "visible", "format": "ansi", "revision": rev, "text": txt, "truncated": false,
					},
				}, nil
			default:
				return nil, &fakeherdr.APIError{
					Code:    "invalid_request",
					Message: "invalid request: unknown variant `" + method + "`",
				}
			}
		}
	})

	b := d.Board()
	if _, err := d.OpenAgentView(AgentTarget{MachineID: b.MachineID, Session: b.Session, PaneID: "w1:p1"}, "tok-grid"); err != nil {
		t.Fatalf("OpenAgentView: %v", err)
	}
	if err := d.StartTerminal("tok-grid", "stream-grid"); err != nil {
		t.Fatalf("StartTerminal: %v", err)
	}
	defer d.StopTerminal("tok-grid", "stream-grid")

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

	evs := waitForFrames(1)
	f0 := evs[0].Frame
	if !evs[0].HostGrid || f0 == nil || f0.Frame != "reset" || f0.Cols == nil || f0.Rows == nil || *f0.Cols != 120 || *f0.Rows != 40 {
		t.Fatalf("reset event = %+v (frame=%+v), want HostGrid=true cols=120 rows=40", evs[0], f0)
	}

	// TerminalSize is a no-op on polled streams; HostGrid=true on the reset frame locks the grid.
	if err := d.TerminalSize(context.Background(), "tok-grid", "stream-grid", 80, 24); err != nil {
		t.Fatalf("TerminalSize returned unexpected error on polled stream: %v", err)
	}

	// When the remote pane resizes and redraws, a resize frame must precede the data frame.
	mu.Lock()
	paneWidth, paneHeight = 100, 30
	screenRev++
	screenText = "$ resized\n"
	mu.Unlock()

	evs = waitForFrames(3)
	if evs[1].Frame == nil || evs[1].Frame.Frame != "resize" || evs[1].Frame.Cols == nil || evs[1].Frame.Rows == nil || *evs[1].Frame.Cols != 100 || *evs[1].Frame.Rows != 30 {
		t.Fatalf("second frame = %+v, want resize 100x30", evs[1].Frame)
	}
	if evs[2].Frame == nil || evs[2].Frame.Frame != "data" {
		t.Fatalf("third frame = %+v, want data", evs[2].Frame)
	}
}

func TestOrdinaryHerdrSetTerminalVisibleIgnoresStaleHide(t *testing.T) {
	origFast, origCalm, origNudge := panePollFastInterval, panePollCalmSteps, panePollNudgeDelay
	panePollFastInterval = 25 * time.Millisecond
	panePollCalmSteps = []time.Duration{40 * time.Millisecond, 60 * time.Millisecond}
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

	d, _ := federatedDesk(t, func(s *fakeherdr.Server) {
		s.OrdinaryHerdr = true
		s.Handle = func(method string, params json.RawMessage) (any, *fakeherdr.APIError) {
			switch method {
			case "ping":
				return map[string]any{
					"type": "pong", "version": "0.9.5", "protocol": 22,
					"capabilities": map[string]any{"live_handoff": true},
				}, nil
			case "agent.list":
				return map[string]any{
					"type": "agent_list",
					"agents": []map[string]any{{
						"pane_id": "w1:p1", "name": "atlas", "agent": "omp", "status": "idle", "cwd": "/tmp/demo",
					}},
				}, nil
			case "pane.read":
				mu.Lock()
				rev, txt := screenRev, screenText
				mu.Unlock()
				return map[string]any{
					"type": "pane_read",
					"read": map[string]any{
						"pane_id": "w1:p1", "workspace_id": "w1", "tab_id": "t1",
						"source": "visible", "format": "ansi", "revision": rev, "text": txt, "truncated": false,
					},
				}, nil
			default:
				return nil, &fakeherdr.APIError{
					Code:    "invalid_request",
					Message: "invalid request: unknown variant `" + method + "`",
				}
			}
		}
	})

	b := d.Board()
	if _, err := d.OpenAgentView(AgentTarget{MachineID: b.MachineID, Session: b.Session, PaneID: "w1:p1"}, "tok-vis"); err != nil {
		t.Fatalf("OpenAgentView: %v", err)
	}
	if err := d.StartTerminal("tok-vis", "stream-vis"); err != nil {
		t.Fatalf("StartTerminal: %v", err)
	}
	defer d.StopTerminal("tok-vis", "stream-vis")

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

	waitForFrames(1)
	// Hide (seq 1) and show (seq 2) arrive out of order: show first, then stale hide.
	d.SetTerminalVisible("tok-vis", "stream-vis", true, 2)
	d.SetTerminalVisible("tok-vis", "stream-vis", false, 1)

	mu.Lock()
	screenRev++
	screenText = "$ still-alive\n"
	mu.Unlock()

	evs := waitForFrames(2)
	if evs[1].Frame == nil || evs[1].Frame.Frame != "data" {
		t.Fatalf("expected poller to keep running after stale hide, got %+v", evs[1])
	}
}

func TestOrdinaryHerdrReconnectPreservesFlag(t *testing.T) {
	d, _ := federatedDesk(t, func(s *fakeherdr.Server) {
		s.OrdinaryHerdr = true
		s.Handle = func(method string, params json.RawMessage) (any, *fakeherdr.APIError) {
			switch method {
			case "ping":
				return map[string]any{
					"type": "pong", "version": "0.9.5", "protocol": 22,
					"capabilities": map[string]any{"live_handoff": true},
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

	if !d.State().OrdinaryHerdr {
		t.Fatalf("initial state = %+v, want OrdinaryHerdr=true", d.State())
	}

	// Drop the underlying SSH connection so Desk.run enters error/connecting reconnect.
	d.mu.Lock()
	bc := d.link.client
	d.mu.Unlock()
	_ = bc.Close()

	deadline := time.Now().Add(3 * time.Second)
	sawDrop := false
	for time.Now().Before(deadline) {
		s := d.State()
		if s.Phase == "error" || s.Phase == "connecting" {
			sawDrop = true
			if !s.OrdinaryHerdr {
				t.Fatalf("reconnect state %+v lost OrdinaryHerdr=true", s)
			}
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if !sawDrop {
		t.Fatal("timed out waiting for reconnect state after closing SSH")
	}
}

func TestResolveRemotePaneGrid(t *testing.T) {
	mkList := func(paneID string, viewportRows uint64) *herdrapi.ResponseResultPaneList {
		return &herdrapi.ResponseResultPaneList{
			Panes: []herdrapi.PaneInfo{{
				PaneID: paneID,
				Scroll: &herdrapi.PaneScrollInfo{ViewportRows: viewportRows},
			}},
		}
	}
	mkLayout := func(paneID string, zoomed bool, focused string, areaW, areaH, rectW, rectH uint16) *herdrapi.ResponseResultPaneLayout {
		return &herdrapi.ResponseResultPaneLayout{
			Layout: herdrapi.PaneLayoutSnapshot{
				FocusedPaneID: focused,
				Zoomed:        zoomed,
				Area:          herdrapi.PaneLayoutRect{Width: areaW, Height: areaH},
				Panes: []herdrapi.PaneLayoutPane{{
					PaneID: paneID,
					Rect:   herdrapi.PaneLayoutRect{Width: rectW, Height: rectH},
				}},
			},
		}
	}

	cases := []struct {
		name     string
		list     *herdrapi.ResponseResultPaneList
		layout   *herdrapi.ResponseResultPaneLayout
		text     string
		wantCols uint16
		wantRows uint16
	}{
		{
			name:     "unsplit no client",
			list:     mkList("w1:p1", 40),
			layout:   mkLayout("w1:p1", false, "w1:p1", 120, 40, 120, 40),
			wantCols: 120, wantRows: 40,
		},
		{
			name:     "split down no client keeps 40 rows and area width 120",
			list:     mkList("w1:p1", 40),
			layout:   mkLayout("w1:p1", false, "w1:p1", 120, 40, 60, 20),
			wantCols: 120, wantRows: 40,
		},
		{
			name:     "split right no client keeps area width 120 when unresized",
			list:     mkList("w1:p1", 40),
			layout:   mkLayout("w1:p1", false, "w1:p1", 120, 40, 60, 40),
			wantCols: 120, wantRows: 40,
		},
		{
			name:     "split pane with borders uses rect width and viewport rows",
			list:     mkList("w1:p2", 38),
			layout:   mkLayout("w1:p2", false, "w1:p1", 120, 40, 60, 40),
			wantCols: 60, wantRows: 38,
		},
		{
			name:     "zoomed pane with client uses area width and viewport rows",
			list:     mkList("w1:p1", 47),
			layout:   mkLayout("w1:p1", true, "w1:p1", 134, 49, 67, 25),
			wantCols: 134, wantRows: 47,
		},
		{
			name:     "wide pane keeps its lines on their rows",
			list:     mkList("w1:p1", 49),
			layout:   mkLayout("w1:p1", false, "w1:p1", 624, 49, 624, 49),
			text:     strings.Repeat("x", 599),
			wantCols: 624, wantRows: 49,
		},
		{
			name:     "layout unavailable falls back to 120 cols instead of 80",
			list:     mkList("w1:p1", 40),
			layout:   nil,
			wantCols: 120, wantRows: 40,
		},
		{
			name:     "wide ansi line prevents under-estimating columns",
			list:     mkList("w1:p1", 23),
			layout:   mkLayout("w1:p1", false, "w1:p1", 120, 40, 120, 40),
			text:     "\x1b[32m" + strings.Repeat("x", 150) + "\x1b[0m\n",
			wantCols: 150, wantRows: 23,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			cols, rows := resolveRemotePaneGrid("w1:p1", tc.list, tc.layout, tc.text)
			if tc.name == "split pane with borders uses rect width and viewport rows" {
				cols, rows = resolveRemotePaneGrid("w1:p2", tc.list, tc.layout, tc.text)
			}
			if cols != tc.wantCols || rows != tc.wantRows {
				t.Fatalf("resolveRemotePaneGrid = %dx%d, want %dx%d", cols, rows, tc.wantCols, tc.wantRows)
			}
		})
	}
}

func TestOrdinaryHerdrNewLinkSameMachinePreservesFlag(t *testing.T) {
	d, _ := federatedDesk(t, func(s *fakeherdr.Server) {
		s.OrdinaryHerdr = true
		s.Handle = func(method string, params json.RawMessage) (any, *fakeherdr.APIError) {
			switch method {
			case "ping":
				return map[string]any{
					"type": "pong", "version": "0.9.5", "protocol": 22,
					"capabilities": map[string]any{"live_handoff": true},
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

	if !d.State().OrdinaryHerdr {
		t.Fatalf("initial state = %+v, want OrdinaryHerdr=true", d.State())
	}
	b := d.Board()
	if b == nil {
		t.Fatal("expected board")
	}

	// Verify Desk remembered ordinaryHerdr for this machine ID and carries it
	// onto a new link for the same machine, not a different machine.
	d.mu.Lock()
	sameKnown := d.ordinaryByMachine[b.MachineID]
	otherKnown := d.ordinaryByMachine["other-machine-id"]
	d.mu.Unlock()
	if !sameKnown {
		t.Fatalf("expected ordinaryByMachine[%q] = true", b.MachineID)
	}
	if otherKnown {
		t.Fatal("ordinaryByMachine leaked to an unrelated machine ID")
	}
}

func TestFormatPaneReadRedrawClearsBeforeLineAndStripsTrailingCR(t *testing.T) {
	got := formatPaneReadRedraw("171\r\n172\r\r\n173")
	if strings.Contains(got, "\x1b[K") {
		t.Fatalf("redraw used EL 0 after line (erases last cell of full-width lines): %q", got)
	}
	if !strings.Contains(got, "\x1b[2K171\r\n\x1b[2K172\r\n\x1b[2K173") {
		t.Fatalf("unexpected redraw sequence: %q", got)
	}
}

func TestOrdinaryHistoryFollowsShortLiveTail(t *testing.T) {
	// Stock 0.9.5: echo on line one, cursor on the empty second line.
	// Of 1,000 requested rows, only 999 have serialized ANSI lines.
	screen := strings.TrimSuffix(strings.Repeat("selected\r\n", 40), "\r\n")
	for _, offset := range []int{100, 980} {
		before := strings.Repeat("earlier\r\n", 998-offset)
		recent := before + screen + strings.Repeat("\r\nlater", offset-40) + "\r\nSHORT-LIVE"
		scroll := herdrapi.PaneScrollInfo{MaxOffsetFromBottom: 1362, OffsetFromBottom: uint64(offset), ViewportRows: 40}
		history, rows := extractOrdinaryScrollback(recent, screen, scroll)
		if rows != 998-offset || history != strings.TrimSuffix(before, "\r\n")+"\x1b[0m\r\n" {
			t.Errorf("offset %d: kept %d rows, want %d", offset, rows, 998-offset)
		}
	}
}

// A repeating screen the host shows from before the first returned row: a later
// copy of it must not make a row of the screen itself look like earlier output.
func TestOrdinaryHistoryLeavesOutAScreenThatBeginsBeforeTheWindow(t *testing.T) {
	line := func(n int) string { return []string{"a", "b", "c"}[(n+30)%3] }
	rows := func(from, to int) string {
		out := []string{}
		for n := from; n < to; n++ {
			out = append(out, line(n))
		}
		return strings.Join(out, "\r\n")
	}
	scroll := herdrapi.PaneScrollInfo{MaxOffsetFromBottom: 1362, OffsetFromBottom: 980, ViewportRows: 40}
	if history, n := extractOrdinaryScrollback(rows(0, 1000), rows(-20, 20), scroll); n != 0 {
		t.Fatalf("attached %d rows of the shown screen as earlier output: %q", n, history)
	}
}

func TestOrdinaryHistoryKeepsOutputBeforeOmittedBlanks(t *testing.T) {
	scroll := herdrapi.PaneScrollInfo{MaxOffsetFromBottom: 1381, ViewportRows: 40}
	recent := strings.Repeat("earlier\r\n", 938) + "last retained"
	history, rows := extractOrdinaryScrollback(recent, "", scroll)
	if rows != 939 || history != recent+"\x1b[0m\r\n" {
		t.Fatalf("cleared viewport after blank run: kept %d rows, want 939", rows)
	}
}

func TestOrdinaryHerdrScrollbackInitialAndOnDemandWithoutHostScroll(t *testing.T) {
	origFast, origCalm, origNudge := panePollFastInterval, panePollCalmSteps, panePollNudgeDelay
	panePollFastInterval = 25 * time.Millisecond
	panePollCalmSteps = []time.Duration{40 * time.Millisecond, 60 * time.Millisecond}
	panePollNudgeDelay = 5 * time.Millisecond
	t.Cleanup(func() {
		panePollFastInterval = origFast
		panePollCalmSteps = origCalm
		panePollNudgeDelay = origNudge
	})

	var (
		mu             sync.Mutex
		screenRev      uint64 = 1
		visibleText           = "LINE_04\nLINE_05\nLINE_06"
		recentText            = "LINE_01\nLINE_02\nLINE_03\nLINE_04\nLINE_05\nLINE_06"
		recentTrunc           = true
		maxScrollback  uint64 = 3
		offset         uint64
		viewportRows   uint64 = 3
		recentReads    atomic.Int32
		paneScrollHits atomic.Int32
		eventsMu       sync.Mutex
		termEvents     []TerminalEvent
		eventNotify    = make(chan struct{}, 32)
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

	d, _ := federatedDesk(t, func(s *fakeherdr.Server) {
		s.OrdinaryHerdr = true
		s.Handle = func(method string, params json.RawMessage) (any, *fakeherdr.APIError) {
			switch method {
			case "ping":
				return map[string]any{
					"type": "pong", "version": "0.9.5", "protocol": 22,
					"capabilities": map[string]any{"live_handoff": true},
				}, nil
			case "agent.list":
				return map[string]any{
					"type": "agent_list",
					"agents": []map[string]any{{
						"pane_id": "w1:p1", "name": "atlas", "agent": "omp", "status": "idle", "cwd": "/tmp/demo",
					}},
				}, nil
			case "pane.list":
				mu.Lock()
				ms, position, height := maxScrollback, offset, viewportRows
				mu.Unlock()
				return map[string]any{
					"type": "pane_list",
					"panes": []map[string]any{{
						"pane_id": "w1:p1", "workspace_id": "w1", "tab_id": "t1",
						"scroll": map[string]any{
							"offset_from_bottom":     position,
							"max_offset_from_bottom": ms,
							"viewport_rows":          height,
						},
					}},
				}, nil
			case "pane.scroll":
				paneScrollHits.Add(1)
				return nil, &fakeherdr.APIError{Code: "forbidden", Message: "must not move host viewport"}
			case "pane.read":
				var p struct {
					Source string  `json:"source"`
					Lines  *uint32 `json:"lines"`
				}
				_ = json.Unmarshal(params, &p)
				mu.Lock()
				rev := screenRev
				vis, rec, trunc := visibleText, recentText, recentTrunc
				mu.Unlock()
				if p.Source == "recent" {
					recentReads.Add(1)
					return map[string]any{
						"type": "pane_read",
						"read": map[string]any{
							"pane_id": "w1:p1", "workspace_id": "w1", "tab_id": "t1",
							"source": "recent", "format": "ansi", "revision": rev, "text": rec, "truncated": trunc,
						},
					}, nil
				}
				return map[string]any{
					"type": "pane_read",
					"read": map[string]any{
						"pane_id": "w1:p1", "workspace_id": "w1", "tab_id": "t1",
						"source": "visible", "format": "ansi", "revision": rev, "text": vis, "truncated": false,
					},
				}, nil
			default:
				return nil, &fakeherdr.APIError{
					Code:    "invalid_request",
					Message: "invalid request: unknown variant `" + method + "`",
				}
			}
		}
	})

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

	b := d.Board()
	if _, err := d.OpenAgentView(AgentTarget{MachineID: b.MachineID, Session: b.Session, PaneID: "w1:p1"}, "tok-hist1"); err != nil {
		t.Fatalf("OpenAgentView: %v", err)
	}
	if err := d.StartTerminal("tok-hist1", "stream-hist1"); err != nil {
		t.Fatalf("StartTerminal: %v", err)
	}

	// 1. Initial reset carries scrollback strictly above visible rows, plus truncated cap cursor.
	evs := waitForFrames(1)
	f0 := evs[0].Frame
	if f0 == nil || f0.HistoryB64 == nil {
		t.Fatalf("initial reset missing history_b64: %+v", f0)
	}
	histBytes, _ := base64.StdEncoding.DecodeString(*f0.HistoryB64)
	if got := string(histBytes); !strings.Contains(got, "LINE_01\r\nLINE_02\r\nLINE_03") || strings.Contains(got, "LINE_04") {
		t.Fatalf("initial history = %q, want LINE_01..03 without live LINE_04", got)
	}
	if f0.HistoryCursor == nil || *f0.HistoryCursor == "" {
		t.Fatalf("history cursor = %v, want non-empty truncated cursor", f0.HistoryCursor)
	}
	if recentReads.Load() != 1 {
		t.Fatalf("recent reads on open = %d, want 1", recentReads.Load())
	}

	// 2. Ordinary poll redraws do NOT perform repeated bulk recent reads.
	mu.Lock()
	screenRev++
	visibleText = "LINE_05\nLINE_06\nLINE_07"
	mu.Unlock()
	waitForFrames(2)
	if recentReads.Load() != 1 {
		t.Fatalf("ordinary poll triggered bulk recent read: count=%d, want 1", recentReads.Load())
	}

	// 3. Requesting past the 1,000-line server cap reports the limitation cleanly.
	limitPage, err := d.TerminalHistory(context.Background(), "tok-hist1", *f0.HistoryCursor)
	if err != nil || limitPage.Page != nil || !strings.Contains(limitPage.Unavailable, "1,000") {
		t.Fatalf("limit TerminalHistory = %+v, %v; want unavailable 1,000-line message", limitPage, err)
	}
	d.StopTerminal("tok-hist1", "stream-hist1")

	// 4. Opening with 0 scrollback (e.g. fresh shell or alternate screen) does zero recent reads;
	//    when scrollback later appears, poll advertises an on-demand cursor without bulk fetching.
	eventsMu.Lock()
	termEvents = nil
	eventsMu.Unlock()
	recentReads.Store(0)
	mu.Lock()
	maxScrollback = 0
	screenRev++
	visibleText = "ALT_1\nALT_2\nALT_3"
	mu.Unlock()

	if err := d.StartTerminal("tok-hist1", "stream-hist2"); err != nil {
		t.Fatalf("StartTerminal #2: %v", err)
	}
	defer d.StopTerminal("tok-hist1", "stream-hist2")
	evs = waitForFrames(1)
	if evs[0].Frame.HistoryB64 != nil || evs[0].Frame.HistoryCursor != nil {
		t.Fatalf("zero-scrollback reset unexpectedly carried history: %+v", evs[0].Frame)
	}
	if recentReads.Load() != 0 {
		t.Fatalf("zero-scrollback open called recent read %d times, want 0", recentReads.Load())
	}

	mu.Lock()
	maxScrollback = 3
	screenRev++
	visibleText = "OUT_04\nOUT_05\nOUT_06"
	recentText = "OUT_01\nOUT_02\nOUT_03\nOUT_04\nOUT_05\nOUT_06"
	recentTrunc = false
	mu.Unlock()
	evs = waitForFrames(2)
	if evs[1].Frame == nil || evs[1].Frame.HistoryCursor == nil || *evs[1].Frame.HistoryCursor == "" {
		t.Fatalf("data frame after scrollback appeared = %+v, want non-empty on-demand history cursor", evs[1].Frame)
	}
	if recentReads.Load() != 0 {
		t.Fatalf("ordinary poll called recent read %d times, want 0", recentReads.Load())
	}

	page, err := d.TerminalHistory(context.Background(), "tok-hist1", *evs[1].Frame.HistoryCursor)
	if err != nil || page.Unavailable != "" || page.Page == nil {
		t.Fatalf("on-demand TerminalHistory failed: %+v, %v", page, err)
	}
	onDemandBytes, _ := base64.StdEncoding.DecodeString(page.Page.HistoryB64)
	if got := string(onDemandBytes); !strings.Contains(got, "OUT_01\r\nOUT_02\r\nOUT_03") || strings.Contains(got, "OUT_04") {
		t.Fatalf("on-demand history = %q, want OUT_01..03 without live OUT_04", got)
	}
	if page.Page.Cursor != nil {
		t.Fatalf("non-truncated on-demand page should have nil cursor, got %q", *page.Page.Cursor)
	}
	if recentReads.Load() != 1 {
		t.Fatalf("on-demand recent reads = %d, want 1", recentReads.Load())
	}
	// New output at the same host scrollback limit still replaces the snapshot.
	mu.Lock()
	screenRev++
	visibleText = "OUT_05\nOUT_06\nOUT_07"
	recentText = "OUT_02\nOUT_03\nOUT_04\nOUT_05\nOUT_06\nOUT_07"
	mu.Unlock()
	evs = waitForFrames(3)
	next := evs[2].Frame.HistoryCursor
	if next == nil || recentReads.Load() != 1 {
		t.Fatalf("expected a fresh offer without background downloads, got %+v", evs[2].Frame)
	}
	fresh, err := d.TerminalHistory(context.Background(), "tok-hist1", *next)
	if err != nil || fresh.Page == nil {
		t.Fatalf("refresh: %+v, %v", fresh, err)
	}
	refreshed, _ := base64.StdEncoding.DecodeString(fresh.Page.HistoryB64)
	if string(refreshed) != "OUT_02\r\nOUT_03\r\nOUT_04\x1b[0m\r\n" {
		t.Fatalf("wrong refreshed history: %q", refreshed)
	}
	// The host has scrolled beyond the recent window. None of its later
	// output can be shown as scrollback before the current screen.
	mu.Lock()
	screenRev++
	maxScrollback, offset = 2041, 2041
	visibleText = "OUT_0001\nOUT_0002\nOUT_0003"
	recentText = "OUT_1081\nOUT_1082\nOUT_1083\nOUT_1084\nOUT_1085"
	recentTrunc = true
	mu.Unlock()
	evs = waitForFrames(4)
	next = evs[3].Frame.HistoryCursor
	if next == nil {
		t.Fatal("expected a history offer")
	}
	missing, err := d.TerminalHistory(context.Background(), "tok-hist1", *next)
	if err != nil || missing.Page != nil || missing.Unavailable == "" {
		t.Fatalf("unrelated rows before older host viewport: %+v, %v", missing, err)
	}
	if recentReads.Load() != 2 {
		t.Fatal("fetched newer rows for an out-of-range viewport")
	}
	d.StopTerminal("tok-hist1", "stream-hist2")

	reopen := func(id string) *herdrapi.PaneStreamFrame {
		t.Helper()
		eventsMu.Lock()
		termEvents = nil
		eventsMu.Unlock()
		if err := d.StartTerminal("tok-hist1", id); err != nil {
			t.Fatal(err)
		}
		frame := waitForFrames(1)[0].Frame
		d.StopTerminal("tok-hist1", id)
		return frame
	}
	// The first 20 rows of this 40-row screen fall outside recent. A
	// later complete copy must not be used to manufacture earlier rows.
	mu.Lock()
	screenRev++
	offset, viewportRows = 980, 40
	visibleText = strings.TrimSuffix(strings.Repeat("repeat\n", 40), "\n")
	recentText = strings.Repeat("later\n", 399) + visibleText + strings.Repeat("\nend", 561)
	mu.Unlock()
	partial := reopen("partial")
	if partial.HistoryB64 != nil {
		t.Fatal("attached unrelated output for a partly visible repeated screen")
	}

	// Both copies now fit; only the one at the reported position counts.
	mu.Lock()
	screenRev++
	offset = 500
	recentText = strings.Repeat("before\n", 460) + visibleText + "\n" + visibleText + strings.Repeat("\nend", 460)
	mu.Unlock()
	repeated := reopen("repeated")
	if repeated.HistoryB64 == nil {
		t.Fatal("lost history before a repeated screen")
	}
	data, _ := base64.StdEncoding.DecodeString(*repeated.HistoryB64)
	if string(data) != strings.Repeat("before\r\n", 459)+"before\x1b[0m\r\n" {
		t.Fatal("wrong history boundary for a repeated screen")
	}

	// Move between identical 40-row screens without changing the revision.
	// The initial truncated offer must not mask a changed host position.
	mu.Lock()
	recentText = strings.Repeat("first\n", 260) + visibleText + strings.Repeat("\nmiddle", 160) + "\n" + visibleText + strings.Repeat("\nend", 500)
	mu.Unlock()
	eventsMu.Lock()
	termEvents = nil
	eventsMu.Unlock()
	if err := d.StartTerminal("tok-hist1", "same-screen"); err != nil {
		t.Fatal(err)
	}
	offer := waitForFrames(1)[0].Frame.HistoryCursor
	if offer == nil {
		t.Fatal("missing initial history cursor")
	}
	mu.Lock()
	offset = 700
	mu.Unlock()
	older, err := d.TerminalHistory(context.Background(), "tok-hist1", *offer)
	if err != nil || older.Page == nil || older.Page.Rows != 260 || older.Page.Cursor == nil {
		t.Fatalf("history at the new host position: %+v, %v", older, err)
	}
	// Asked again from there, the same page must not come back once more.
	again, err := d.TerminalHistory(context.Background(), "tok-hist1", *older.Page.Cursor)
	d.StopTerminal("tok-hist1", "same-screen")
	if err != nil || again.Page != nil || !strings.Contains(again.Unavailable, "1,000") {
		t.Fatalf("history past the limit at the new position: %+v, %v", again, err)
	}

	// clear -x leaves the 40-row viewport empty. Stock herdr omits
	// those blank rows from the 1,000-row ANSI read.
	mu.Lock()
	screenRev++
	offset = 0
	visibleText = ""
	recentText = strings.Repeat("earlier\r\n", 959) + "last retained"
	mu.Unlock()
	blank := reopen("cleared")
	if blank.HistoryB64 == nil || blank.HistoryCursor == nil {
		t.Fatal("cleared screen lost retained history or its truncation boundary")
	}
	data, _ = base64.StdEncoding.DecodeString(*blank.HistoryB64)
	if string(data) != recentText+"\x1b[0m\r\n" {
		t.Fatal("cleared viewport did not keep all 960 earlier rows")
	}
	if paneScrollHits.Load() != 0 {
		t.Fatalf("pane.scroll was called %d times, must never move shared host viewport", paneScrollHits.Load())
	}
}

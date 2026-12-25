package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"sync"
	"time"

	"github.com/jerryfane/herdrup-desktop/internal/bridge"
	"github.com/jerryfane/herdrup-desktop/internal/engine"
	"github.com/jerryfane/herdrup-desktop/internal/herdr"
	"github.com/jerryfane/herdrup-desktop/internal/live"
)

const (
	demoMachineID = "demo"
	demoSession   = "demo"
	demoLabel     = "Demo workspace"
)

// ConnectDemo opens a self-contained offline demo workspace backed purely by
// in-memory invented sample data. It never touches machines.json, board cache,
// push registration, Gram storage, account sync, or the network.
func (d *Desk) ConnectDemo() {
	ctx, cancel := context.WithCancel(context.Background())
	tr := newDemoTransport(ctx)
	ec := engine.New(tr)
	l := &link{
		id:         demoMachineID,
		session:    demoSession,
		shareLabel: demoLabel,
		demo:       true,
		watch:      &boardWatch{session: demoSession, client: ec, ctx: ctx},
	}

	d.mu.Lock()
	prev := d.link
	if d.cancel != nil {
		d.cancel()
	}
	d.cancel = cancel
	d.link = l
	d.board, d.peers = nil, nil
	d.presence.show(nil, "", "")
	x := detached{composer: d.gramSwap(nil, ""), hub: d.detachGuestGram(), cache: d.gramDetachCache()}
	d.state = ConnState{Phase: "connecting", Machine: demoLabel, Demo: true}
	StateChanged.Broadcast(d.state)
	d.mu.Unlock()

	d.retireLinks(append(x.stop(), prev)...)
	x.remove()
	l.work.Go(func() { d.runDemo(ctx, l, ec) })
}

func (d *Desk) runDemo(ctx context.Context, l *link, ec *engine.Client) {
	groups := newGroupsStore(&openFolders{loaded: true, byKey: map[string][]string{}}, "", func() { d.republish(ctx, l) }, d.alert)
	groups.goWork = l.work.Go
	d.mu.Lock()
	if ctx.Err() != nil || d.link != l {
		d.mu.Unlock()
		return
	}
	l.groups = groups
	d.mu.Unlock()

	shown := false
	_ = live.Watch(ctx, ec, live.DefaultTiming, func(u live.Update) {
		if ctx.Err() != nil {
			return
		}
		if !shown {
			shown = true
			groups.attach(ec, u.Pong)
			d.setState(ctx, ConnState{
				Phase:   "connected",
				Machine: demoLabel,
				Demo:    true,
				Live:    u.Live,
				Herdr:   "offline demo",
			})
		}
		peers := engine.PeerSummaries(u.Agents)
		d.mu.Lock()
		if ctx.Err() != nil || d.link != l {
			d.mu.Unlock()
			return
		}
		l.agents, l.caps, l.transcriptAgy, l.transcriptImages, l.gitmootMessageShow, l.backgroundWork, d.peers =
			u.Agents, u.Pong.Capabilities, u.TranscriptAgy, u.TranscriptImages, u.GitmootMessageShow, u.BackgroundWork, peers
		boardView := groups.view()
		b := BoardUpdate{
			Board:     herdr.BuildBoard(u.Agents, boardView),
			ListedAt:  u.Listed.Format(time.RFC3339),
			Session:   demoSession,
			MachineID: demoMachineID,
		}
		d.syncInteractionScopeDirsLocked(l, boardView.Groups)
		// Publish in memory only — never persist demo state to d.boards cache,
		// push registration, Gram, or OS notifications.
		d.publishLocked(b)
	})
}

// demoTransport implements engine.Transport strictly in memory with invented
// sample agents, transcripts, an answerable question, and a local echo terminal.
type demoTransport struct {
	ctx       context.Context
	mu        sync.Mutex
	answered  bool
	entries   map[string][]map[string]any
	seq       map[string]uint64
	ptySubs   map[chan []byte]string
	eventSubs map[chan []byte]struct{}
	eventSeq  uint64
}

var demoQuestionOptions = []string{
	"Short bullet summary",
	"Detailed by component",
	"Keep existing draft",
}

func newDemoTransport(ctx context.Context) *demoTransport {
	now := time.Now().UnixMilli()
	return &demoTransport{
		ctx:       ctx,
		seq:       map[string]uint64{},
		ptySubs:   map[chan []byte]string{},
		eventSubs: map[chan []byte]struct{}{},
		entries: map[string][]map[string]any{
			"demo:p1": {
				{"kind": "user", "id": "du1", "ts_ms": now - 90_000, "author": "owner", "text": "Draft the release notes for v1.4.0 and highlight the Android updates."},
				{"kind": "step", "id": "ds1", "ts_ms": now - 82_000, "tool": "read", "intent": "Reading changelog draft", "detail": "docs/CHANGELOG.md", "status": "ok"},
				{"kind": "reply", "id": "dr1", "ts_ms": now - 70_000, "final": true, "text": "## Sample release notes\n\nThis is **offline demo data** — no live server or model is connected.\n\n| Area | Highlight |\n|---|---|\n| Mobile | Live agent chat and terminal over SSH |\n| Alerts | Tap a notification to open the right chat |\n| Pairing | Scan a QR code to link a machine |\n\n```sh\nherdr pair\n```"},
			},
			"demo:p2": {
				{"kind": "user", "id": "au1", "ts_ms": now - 140_000, "author": "owner", "text": "Run the API integration tests and summarize any slow cases."},
				{"kind": "step", "id": "as1", "ts_ms": now - 125_000, "tool": "bash", "intent": "Running sample test suite", "detail": "go test ./internal/api/...", "status": "ok"},
				{"kind": "reply", "id": "ar1", "ts_ms": now - 110_000, "final": true, "text": "All 24 sample checks passed in `1.8s`.\n\n- Auth middleware: `12ms`\n- Stream reconnect: `140ms`\n- Rate limiter: `85ms`\n\n*(Sample data in offline demo mode.)*"},
			},
			"demo:p3": {
				{"kind": "user", "id": "mu1", "ts_ms": now - 300_000, "author": "owner", "text": "Tighten the spacing on the phone empty state."},
				{"kind": "reply", "id": "mr1", "ts_ms": now - 260_000, "final": true, "text": "Updated padding and verified the layout at `360x780` and `412x915`.\n\n*(Sample data in offline demo mode.)*"},
			},
			"demo:p4": {
				{"kind": "user", "id": "bu1", "ts_ms": now - 600_000, "author": "owner", "text": "Check the release checksums."},
				{"kind": "reply", "id": "br1", "ts_ms": now - 580_000, "final": true, "text": "All sample artifacts matched `SHA256SUMS`. Ready for the next task.\n\n*(Sample data in offline demo mode.)*"},
			},
		},
	}
}

func (t *demoTransport) Done() <-chan struct{} { return t.ctx.Done() }

func (t *demoTransport) agentsLocked() []map[string]any {
	docsStatus := "working"
	docsTitle := "π > choose changelog style"
	if t.answered {
		docsStatus = "done"
		docsTitle = "release notes updated"
	}
	return []map[string]any{
		{
			"pane_id": "demo:p1", "terminal_id": "dt1", "workspace_id": "demo", "tab_id": "demo:t1",
			"focused": true, "revision": 4,
			"name": "docs-writer", "agent": "omp", "agent_status": docsStatus,
			"input_pending": !t.answered, "cwd": "/demo/docs",
			"terminal_title_stripped": docsTitle,
		},
		{
			"pane_id": "demo:p2", "terminal_id": "dt2", "workspace_id": "demo", "tab_id": "demo:t1",
			"focused": false, "revision": 7,
			"name": "api-server", "agent": "claude", "agent_status": "working",
			"cwd":                     "/demo/api",
			"terminal_title_stripped": "running sample checks",
		},
		{
			"pane_id": "demo:p3", "terminal_id": "dt3", "workspace_id": "demo", "tab_id": "demo:t2",
			"focused": false, "revision": 11,
			"name": "mobile-ui", "agent": "codex", "agent_status": "done",
			"cwd":                     "/demo/mobile",
			"terminal_title_stripped": "updated empty state spacing",
		},
		{
			"pane_id": "demo:p4", "terminal_id": "dt4", "workspace_id": "demo", "tab_id": "demo:t2",
			"focused": false, "revision": 2,
			"name": "build-runner", "agent": "omp", "agent_status": "idle",
			"cwd":                     "/demo/release",
			"terminal_title_stripped": "ready",
		},
	}
}

func (t *demoTransport) notifyBoardLocked() {
	t.eventSeq++
	ev, err := json.Marshal(map[string]any{
		"control": "lagged",
		"dropped": 0,
	})
	if err != nil {
		return
	}
	for ch := range t.eventSubs {
		select {
		case ch <- ev:
		default:
		}
	}
}

func (t *demoTransport) emitPTYLocked(pane string, frame map[string]any) {
	b, err := json.Marshal(frame)
	if err != nil {
		return
	}
	for ch, target := range t.ptySubs {
		if target != pane {
			continue
		}
		select {
		case ch <- b:
		default:
		}
	}
}

func (t *demoTransport) Call(ctx context.Context, method string, params, result any) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	var raw []byte
	if params != nil {
		var err error
		if raw, err = json.Marshal(params); err != nil {
			return err
		}
	}
	resp, apiErr := t.handle(method, raw)
	if apiErr != nil {
		return apiErr
	}
	if result == nil || resp == nil {
		return nil
	}
	b, err := json.Marshal(resp)
	if err != nil {
		return err
	}
	return json.Unmarshal(b, result)
}

func (t *demoTransport) handle(method string, raw []byte) (any, *bridge.APIError) {
	var p struct {
		Pane   string `json:"pane_id"`
		Target string `json:"target"`
		Text   string `json:"text"`
		Option string `json:"option"`
		Cols   int    `json:"cols"`
		Rows   int    `json:"rows"`
		After  string `json:"after"`
		Before string `json:"before"`
		Wait   *struct {
			Until []string `json:"until"`
		} `json:"wait"`
	}
	if len(raw) > 0 {
		if err := json.Unmarshal(raw, &p); err != nil {
			return nil, &bridge.APIError{Code: "invalid_request", Message: err.Error()}
		}
	}

	t.mu.Lock()
	defer t.mu.Unlock()

	switch method {
	case "ping":
		return map[string]any{
			"type":     "pong",
			"version":  "demo",
			"protocol": 22,
			"capabilities": map[string]bool{
				"events_v2":                true,
				"agent_transcript":         true,
				"agent_prompt":             true,
				"agent_answer":             true,
				"pane_send_bracketed_text": true,
			},
		}, nil
	case "agent.list":
		return map[string]any{"type": "agent_list", "agents": t.agentsLocked()}, nil
	case "agent.transcript":
		pane := p.Target
		entries := t.entries[pane]
		if p.Before != "" || p.After == fmt.Sprint(len(entries)) {
			entries = nil
		}
		page := map[string]any{
			"type":       "agent_transcript",
			"agent":      "omp",
			"pane_id":    pane,
			"session_id": "demo-" + pane,
			"after":      fmt.Sprint(len(t.entries[pane])),
			"entries":    entries,
		}
		if pane == "demo:p1" && !t.answered {
			page["pending_ask"] = map[string]any{
				"id":          "demo-q1",
				"answerable":  true,
				"dismissable": true,
				"questions": []any{
					map[string]any{
						"question": "How should I format the changelog?",
						"multi":    false,
						"options":  demoQuestionOptions,
					},
				},
			}
		}
		return page, nil
	case "agent.prompt":
		pane := p.Target
		cur := t.entries[pane]
		n := len(cur) + 1
		now := time.Now().UnixMilli()
		cur = append(cur,
			map[string]any{"kind": "user", "id": fmt.Sprintf("du-%d", n), "ts_ms": now, "author": "owner", "text": p.Text},
			map[string]any{"kind": "reply", "id": fmt.Sprintf("dr-%d", n), "ts_ms": now + 1, "final": true, "text": "Offline demo reply: your message was received locally. Connect a machine running `herdr` to talk to live agents."},
		)
		t.entries[pane] = cur
		delivery := "written_to_pty"
		if p.Wait != nil && len(p.Wait.Until) > 0 {
			delivery = "submitted"
		}
		return map[string]any{
			"type":     "agent_prompted",
			"agent":    map[string]any{"pane_id": pane, "agent": "omp", "agent_status": "idle"},
			"delivery": delivery,
		}, nil
	case "agent.answer":
		if p.Target != "demo:p1" || t.answered {
			return nil, &bridge.APIError{Code: "ask_not_pending", Message: "The question is no longer pending"}
		}
		now := time.Now().UnixMilli()
		t.entries["demo:p1"] = append(t.entries["demo:p1"],
			map[string]any{
				"kind": "ask", "id": "demo-q1", "ts_ms": now,
				"questions": []any{map[string]any{"question": "How should I format the changelog?", "multi": false, "options": demoQuestionOptions}},
				"answer":    []string{p.Option},
			},
			map[string]any{
				"kind": "reply", "id": "dr-answered", "ts_ms": now + 1, "final": true,
				"text": fmt.Sprintf("Got it — using **%s** for the sample changelog. *(Offline demo mode.)*", p.Option),
			},
		)
		t.answered = true
		t.notifyBoardLocked()
		return map[string]any{"type": "agent_answer", "status": "answered", "ask_id": "demo-q1", "option": p.Option, "pane_id": p.Target}, nil
	case "agent.dismiss_ask":
		if t.answered {
			return nil, &bridge.APIError{Code: "ask_not_pending", Message: "The question is no longer pending"}
		}
		now := time.Now().UnixMilli()
		t.entries["demo:p1"] = append(t.entries["demo:p1"], map[string]any{
			"kind": "ask", "id": "demo-q1", "ts_ms": now, "form_status": "cancelled",
			"questions": []any{map[string]any{"question": "How should I format the changelog?", "multi": false, "options": demoQuestionOptions}},
		})
		t.answered = true
		t.notifyBoardLocked()
		return map[string]any{"type": "ask_dismissed", "dismissed": true}, nil
	case "pane.send_text", "pane.send_bracketed_text":
		t.seq[p.Pane] += uint64(len(p.Text))
		t.emitPTYLocked(p.Pane, map[string]any{
			"stream":   "pane.bytes",
			"frame":    "data",
			"seq":      t.seq[p.Pane],
			"epoch":    1,
			"data_b64": base64.StdEncoding.EncodeToString([]byte(p.Text)),
		})
		return map[string]any{"type": "ok"}, nil
	case "pane.set_pty_size":
		t.emitPTYLocked(p.Pane, map[string]any{
			"stream": "pane.bytes",
			"frame":  "resize",
			"seq":    t.seq[p.Pane],
			"epoch":  1,
			"cols":   p.Cols,
			"rows":   p.Rows,
		})
		return map[string]any{"type": "pane_pty_size", "pane_id": p.Pane, "cols": p.Cols, "rows": p.Rows, "locked": true}, nil
	case "pane.history":
		return map[string]any{
			"type":        "pane_history",
			"pane_id":     p.Pane,
			"history_b64": base64.StdEncoding.EncodeToString([]byte("Sample terminal session started (offline demo)\r\n")),
			"cursor":      nil,
			"rows":        1,
		}, nil
	default:
		return nil, &bridge.APIError{Code: "unknown_method", Message: method}
	}
}

func (t *demoTransport) OpenStream(ctx context.Context, method string, params any) (engine.Stream, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	switch method {
	case "events.subscribe":
		ch := make(chan []byte, 32)
		ack, _ := json.Marshal(map[string]any{
			"result": map[string]any{
				"type":            "subscription_started",
				"subscription_id": "demo",
				"subscriptions":   1,
			},
		})
		ch <- ack
		closed := make(chan struct{})
		t.mu.Lock()
		t.eventSubs[ch] = struct{}{}
		t.mu.Unlock()
		go func() {
			ticker := time.NewTicker(20 * time.Second)
			defer ticker.Stop()
			for {
				select {
				case <-ctx.Done():
					return
				case <-closed:
					return
				case now := <-ticker.C:
					hb, _ := json.Marshal(map[string]any{"control": "heartbeat", "ts_ms": now.UnixMilli()})
					select {
					case ch <- hb:
					default:
					}
				}
			}
		}()
		return &demoStream{
			ctx:    ctx,
			ch:     ch,
			closed: closed,
			onClose: func() {
				t.mu.Lock()
				delete(t.eventSubs, ch)
				t.mu.Unlock()
			},
		}, nil
	case "pane.stream":
		var p struct {
			Pane string `json:"pane_id"`
		}
		if params != nil {
			b, _ := json.Marshal(params)
			_ = json.Unmarshal(b, &p)
		}
		ch := make(chan []byte, 64)
		t.mu.Lock()
		seq := t.seq[p.Pane]
		t.ptySubs[ch] = p.Pane
		t.mu.Unlock()
		seed := "\x1b[2J\x1b[H\x1b[1mherdrup offline demo terminal\x1b[0m\r\nNo server is connected — typed input is echoed locally.\r\n$ "
		started, _ := json.Marshal(map[string]any{"result": map[string]any{"type": "stream_started", "pane_id": p.Pane, "base_seq": seq, "epoch": 1, "cols": 80, "rows": 24}})
		reset, _ := json.Marshal(map[string]any{
			"stream": "pane.bytes", "frame": "reset", "seq": seq, "epoch": 1, "cols": 80, "rows": 24,
			"data_b64": base64.StdEncoding.EncodeToString([]byte(seed)),
		})
		ch <- started
		ch <- reset
		return &demoStream{
			ctx:    ctx,
			ch:     ch,
			closed: make(chan struct{}),
			onClose: func() {
				t.mu.Lock()
				delete(t.ptySubs, ch)
				t.mu.Unlock()
			},
		}, nil
	default:
		return nil, &bridge.APIError{Code: "unknown_method", Message: method}
	}
}

type demoStream struct {
	ctx     context.Context
	ch      chan []byte
	once    sync.Once
	closed  chan struct{}
	onClose func()
}

func (s *demoStream) Next() ([]byte, error) {
	select {
	case line := <-s.ch:
		return line, nil
	case <-s.ctx.Done():
		return nil, io.EOF
	case <-s.closed:
		return nil, io.EOF
	}
}

func (s *demoStream) Close() error {
	s.once.Do(func() {
		if s.onClose != nil {
			s.onClose()
		}
		close(s.closed)
	})
	return nil
}

// Compile-time check that demoTransport satisfies engine.Transport.
var _ engine.Transport = (*demoTransport)(nil)

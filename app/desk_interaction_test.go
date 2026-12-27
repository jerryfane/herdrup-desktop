package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jerryfane/herdrup-desktop/internal/fakeherdr"
	"github.com/jerryfane/herdrup-desktop/internal/herdrapi"
)

func TestAgentViewRejectsStaleWrites(t *testing.T) {
	var mu sync.Mutex
	var targets []string
	d, _ := federatedDesk(t, func(s *fakeherdr.Server) {
		original := s.Handle
		s.Handle = func(method string, raw json.RawMessage) (any, *fakeherdr.APIError) {
			if method == "agent.prompt" {
				var p struct {
					Target string `json:"target"`
				}
				_ = json.Unmarshal(raw, &p)
				mu.Lock()
				targets = append(targets, p.Target)
				mu.Unlock()
				return map[string]any{"type": "agent_prompted", "agent": map[string]any{"pane_id": p.Target}, "delivery": "submitted"}, nil
			}
			return original(method, raw)
		}
	})
	board := d.Board()
	target := AgentTarget{MachineID: board.MachineID, Session: board.Session, PaneID: "w1:p1"}
	if _, err := d.OpenAgentView(target, "first"); err != nil {
		t.Fatal(err)
	}
	if _, err := d.ChatPrompt(context.Background(), "first", "local prompt"); err != nil {
		t.Fatal(err)
	}
	target.PaneID = piID + "/w1:p1"
	if _, err := d.OpenAgentView(target, "second"); err != nil {
		t.Fatal(err)
	}
	if _, err := d.ChatPrompt(context.Background(), "first", "must not reach peer"); err == nil {
		t.Fatal("old view could send to newly selected agent")
	}
	if _, err := d.ChatPrompt(context.Background(), "second", "peer prompt"); err != nil {
		t.Fatal(err)
	}
	d.CloseAgentView("first") // a late close must not tear down the newer pane
	if _, err := d.ChatPrompt(context.Background(), "second", "still selected"); err != nil {
		t.Fatal(err)
	}
	d.Disconnect()
	if _, err := d.ChatPrompt(context.Background(), "second", "must not send after disconnect"); err == nil {
		t.Fatal("disconnected view accepted prompt")
	}
	mu.Lock()
	defer mu.Unlock()
	if len(targets) != 3 || targets[0] != "w1:p1" || targets[1] != piID+"/w1:p1" || targets[2] != targets[1] {
		t.Fatalf("wrong deliveries: %v", targets)
	}
}

func TestAgentViewCannotOpenForeignMachineOrMissingPane(t *testing.T) {
	d, _ := federatedDesk(t, nil)
	board := d.Board()
	for _, target := range []AgentTarget{
		{MachineID: "other", Session: board.Session, PaneID: "w1:p1"},
		{MachineID: board.MachineID, Session: "other", PaneID: "w1:p1"},
		{MachineID: board.MachineID, Session: board.Session, PaneID: "missing"},
	} {
		if _, err := d.OpenAgentView(target, "invalid"); err == nil {
			t.Fatalf("opened foreign target %+v", target)
		}
	}
}

func TestTerminalSurfaceRejectsStaleInputAndResize(t *testing.T) {
	d, _ := federatedDesk(t, func(s *fakeherdr.Server) {
		x := fakeherdr.NewInteraction()
		original := s.Handle
		s.Streams = map[string]fakeherdr.StreamFunc{"pane.stream": x.Stream}
		s.Handle = func(method string, params json.RawMessage) (any, *fakeherdr.APIError) {
			if value, err, ok := x.Handle(method, params); ok {
				return value, err
			}
			return original(method, params)
		}
	})
	b := d.Board()
	if _, err := d.OpenAgentView(AgentTarget{MachineID: b.MachineID, Session: b.Session, PaneID: "w1:p1"}, "view"); err != nil {
		t.Fatal(err)
	}
	if err := d.StartTerminal("view", "old"); err != nil {
		t.Fatal(err)
	}
	d.StopTerminal("view", "old")
	if err := d.StartTerminal("view", "new"); err != nil {
		t.Fatal(err)
	}
	defer d.StopTerminal("view", "new")
	if err := d.TerminalInput(context.Background(), "view", "old", "late Enter\r"); err == nil {
		t.Fatal("old surface could type into replacement")
	}
	if err := d.TerminalSize(context.Background(), "view", "old", 60, 20); err == nil {
		t.Fatal("old surface could resize replacement")
	}
	d.StopTerminal("view", "old")
	if err := d.TerminalInput(context.Background(), "view", "new", "current"); err != nil {
		t.Fatal(err)
	}
	if err := d.TerminalSize(context.Background(), "view", "new", 100, 30); err != nil {
		t.Fatal(err)
	}
}

func TestTerminalInputDirectEnterWithoutStream(t *testing.T) {
	var sent []string
	d, _ := federatedDesk(t, func(s *fakeherdr.Server) {
		inner := s.Handle
		s.Handle = func(method string, raw json.RawMessage) (any, *fakeherdr.APIError) {
			if method == "pane.send_text" {
				var p struct {
					PaneID string `json:"pane_id"`
					Text   string `json:"text"`
				}
				if err := json.Unmarshal(raw, &p); err == nil {
					sent = append(sent, p.PaneID+":"+p.Text)
				}
				return map[string]any{"type": "ok"}, nil
			}
			return inner(method, raw)
		}
	})
	b := d.Board()
	if _, err := d.OpenAgentView(AgentTarget{MachineID: b.MachineID, Session: b.Session, PaneID: "w1:p1"}, "view"); err != nil {
		t.Fatal(err)
	}
	defer d.CloseAgentView("view")
	if err := d.TerminalInput(context.Background(), "view", "", "\r"); err != nil {
		t.Fatalf("direct pane Enter without stream failed: %v", err)
	}
	if len(sent) != 1 || sent[0] != "w1:p1:\r" {
		t.Fatalf("pane.send_text calls = %v, want [w1:p1:\\r]", sent)
	}
}

func TestAgentViewAcceptsExplicitDefaultSession(t *testing.T) {
	d, _ := federatedDesk(t, nil)
	machine, err := d.Machine()
	if err != nil || machine == nil {
		t.Fatalf("saved machine: %v", err)
	}
	d.Disconnect()
	machine.Session = "default"
	if err := d.Connect(*machine, ""); err != nil {
		t.Fatal(err)
	}
	// Reconnecting shows the cached board at once (desk_board_cache.go); wait for the list.
	waitFor(t, "explicit default session board", func() bool { return d.Board() != nil && d.Board().ListedAt != "" })
	b := d.Board()
	for _, session := range []string{"", "default"} {
		view, err := d.OpenAgentView(AgentTarget{MachineID: b.MachineID, Session: session, PaneID: "w1:p1"}, "view")
		if err != nil {
			t.Fatalf("default session spelling %q rejected: %v", session, err)
		}
		if view.PaneID != "w1:p1" {
			t.Fatalf("wrong selected pane: %s", view.PaneID)
		}
		d.CloseAgentView("view")
	}
}

func TestPanePromptUncertaintyDoesNotOfferDuplicateSend(t *testing.T) {
	for _, code := range []string{"timeout", "agent_prompt_unverifiable", "agent_prompt_stalled", "agent_status_unobserved_after_submit", "agent_prompt_unsubmitted", "agent_not_ready"} {
		t.Run(code, func(t *testing.T) {
			d, _ := federatedDesk(t, func(s *fakeherdr.Server) {
				inner := s.Handle
				s.Handle = func(method string, raw json.RawMessage) (any, *fakeherdr.APIError) {
					if method == "agent.prompt" {
						return nil, &fakeherdr.APIError{Code: code, Message: "deliberate rejection"}
					}
					return inner(method, raw)
				}
			})
			b := d.Board()
			if _, err := d.OpenAgentView(AgentTarget{MachineID: b.MachineID, Session: b.Session, PaneID: "w1:p1"}, "view"); err != nil {
				t.Fatal(err)
			}
			raw, err := d.ChatPrompt(context.Background(), "view", "do not duplicate me")
			if code == "agent_not_ready" {
				if err == nil {
					t.Fatal("definite rejection consumed the draft")
				}
				return
			}
			if err != nil {
				t.Fatalf("possibly delivered prompt offered as retryable: %v", err)
			}
			var receipt struct {
				Delivery   string `json:"delivery"`
				Note       string `json:"note"`
				NeedsEnter bool   `json:"needsEnter"`
			}
			if err := json.Unmarshal([]byte(raw), &receipt); err != nil {
				t.Fatal(err)
			}
			if receipt.Delivery != "unconfirmed" {
				t.Fatalf("false confirmed delivery: %s", raw)
			}
			if code == "agent_prompt_unsubmitted" {
				if !receipt.NeedsEnter || receipt.Note != "Waiting for Enter in terminal" {
					t.Fatalf("agent_prompt_unsubmitted should signal needsEnter with waiting note, got: %s", raw)
				}
			} else if receipt.NeedsEnter {
				t.Fatalf("%s unexpectedly set needsEnter: %s", code, raw)
			}
		})
	}
}

func TestPaneAttachmentRetryKeepsReferencesWithoutReposting(t *testing.T) {
	g := fakeherdr.NewGram("pane-files")
	var mu sync.Mutex
	var prompts []string
	d, _ := federatedDesk(t, func(s *fakeherdr.Server) {
		inner := s.Handle
		s.Duplex = g.Duplex
		s.Handle = func(method string, raw json.RawMessage) (any, *fakeherdr.APIError) {
			if result, err, ok := g.Handle(method, raw); ok {
				return result, err
			}
			if method == "agent.list" {
				return map[string]any{"type": "agent_list", "agents": []any{map[string]any{"pane_id": "w1:p1", "name": "writer", "agent_status": "idle"}}}, nil
			}
			if method == "agent.prompt" {
				var p struct {
					Text   string `json:"text"`
					Target string `json:"target"`
				}
				if err := json.Unmarshal(raw, &p); err != nil {
					return nil, &fakeherdr.APIError{Code: "invalid_params", Message: err.Error()}
				}
				mu.Lock()
				prompts = append(prompts, p.Text)
				attempt := len(prompts)
				mu.Unlock()
				if attempt == 1 {
					return nil, &fakeherdr.APIError{Code: "agent_not_ready", Message: "try later"}
				}
				if attempt == 2 {
					return nil, &fakeherdr.APIError{Code: "timeout", Message: "written but receipt lost"}
				}
				return map[string]any{"type": "agent_prompted", "agent": map[string]any{"pane_id": p.Target}, "delivery": "submitted"}, nil
			}
			return inner(method, raw)
		}
	})
	paths := []string{filepath.Join(t.TempDir(), "notes.txt"), filepath.Join(t.TempDir(), "photo.png")}
	for _, path := range paths {
		if err := os.WriteFile(path, []byte("attachment bytes"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	d.openDialog = func(context.Context) ([]string, error) { return paths, nil }
	b := d.Board()
	view, err := d.OpenAgentView(AgentTarget{MachineID: b.MachineID, Session: b.Session, PaneID: "w1:p1"}, "view")
	if err != nil {
		t.Fatal(err)
	}
	picker, ok := any(d).(interface {
		PanePickFiles(context.Context, string, string) error
	})
	if !ok {
		t.Fatal("pane composer cannot attach files")
	}
	if err := picker.PanePickFiles(context.Background(), "view", ""); err != nil {
		t.Fatal(err)
	}
	if _, err := d.ChatPrompt(context.Background(), "view", "inspect both"); err == nil {
		t.Fatal("definite rejection lost")
	}
	if _, err := d.ChatPrompt(context.Background(), "view", "inspect both"); err != nil {
		t.Fatal(err)
	}
	if _, err := d.ChatPrompt(context.Background(), "view", "next message"); err != nil {
		t.Fatal(err)
	}
	messages := g.Messages()
	if len(messages) != 2 {
		t.Fatalf("retry duplicated files: %+v", messages)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(prompts) != 3 || prompts[0] != prompts[1] || prompts[2] != "next message" {
		t.Fatalf("prompt retention/consumption: %q", prompts)
	}
	for _, message := range messages {
		if message.To == nil || *message.To != view.Name || message.File == nil {
			t.Fatalf("wrong recipient or attachment: %+v", message)
		}
		if !strings.Contains(prompts[0], "herdr gram get-file "+message.ID+" -o /tmp/herdr-") {
			t.Fatalf("missing download reference for %s: %s", message.ID, prompts[0])
		}
	}
}

// A send with files goes to the agent its pane showed when it started: when
// the pane shows another before the files or the text are sent, nothing more
// goes to the new agent, and the draft and files stay. A retry posts every
// file again to the agent it now goes to, so its text never names files that
// agent never got.
func TestPaneAttachmentRecipientIsFixedWhenTheSendStarts(t *testing.T) {
	g := fakeherdr.NewGram("pane-files")
	var mu sync.Mutex
	var prompts []string
	var switchOnPost func()
	g.Fail = func(method string, _ json.RawMessage) *fakeherdr.APIError {
		if method != "gram.post" {
			return nil
		}
		mu.Lock()
		f := switchOnPost
		switchOnPost = nil
		mu.Unlock()
		if f != nil {
			f()
		}
		return nil
	}
	d, _ := federatedDesk(t, func(s *fakeherdr.Server) {
		inner := s.Handle
		s.Duplex = g.Duplex
		s.Handle = func(method string, raw json.RawMessage) (any, *fakeherdr.APIError) {
			if result, err, ok := g.Handle(method, raw); ok {
				return result, err
			}
			if method == "agent.list" {
				return map[string]any{"type": "agent_list", "agents": []any{map[string]any{"pane_id": "w1:p1", "name": "writer", "agent_status": "idle"}}}, nil
			}
			if method == "agent.prompt" {
				var p struct {
					Text   string `json:"text"`
					Target string `json:"target"`
				}
				if err := json.Unmarshal(raw, &p); err != nil {
					return nil, &fakeherdr.APIError{Code: "invalid_params", Message: err.Error()}
				}
				mu.Lock()
				prompts = append(prompts, p.Text)
				mu.Unlock()
				return map[string]any{"type": "agent_prompted", "agent": map[string]any{"pane_id": p.Target}, "delivery": "submitted"}, nil
			}
			return inner(method, raw)
		}
	})
	paths := []string{filepath.Join(t.TempDir(), "notes.txt"), filepath.Join(t.TempDir(), "photo.png")}
	for _, path := range paths {
		if err := os.WriteFile(path, []byte("attachment bytes"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	d.openDialog = func(context.Context) ([]string, error) { return paths, nil }
	b := d.Board()
	if _, err := d.OpenAgentView(AgentTarget{MachineID: b.MachineID, Session: b.Session, PaneID: "w1:p1"}, "view"); err != nil {
		t.Fatal(err)
	}
	if err := d.PanePickFiles(context.Background(), "view", ""); err != nil {
		t.Fatal(err)
	}
	v, err := d.agentView("view")
	if err != nil {
		t.Fatal(err)
	}
	// The pane shows another agent while the first file posts.
	mu.Lock()
	switchOnPost = func() {
		d.mu.Lock()
		v.recipient = "reader"
		d.mu.Unlock()
	}
	mu.Unlock()
	if _, err := d.ChatPrompt(context.Background(), "view", "inspect both"); err == nil {
		t.Fatal("the send went on after its pane showed another agent")
	}
	if messages := g.Messages(); len(messages) != 1 || messages[0].To == nil || *messages[0].To != "writer" {
		t.Fatalf("after the switch a file went on: %+v", messages)
	}
	if chips := v.composer.Snapshot().Chips; len(chips) != 2 {
		t.Fatalf("the files were not kept: %+v", chips)
	}
	mu.Lock()
	sent := len(prompts)
	mu.Unlock()
	if sent != 0 {
		t.Fatal("the text went to the new agent")
	}
	if _, err := d.ChatPrompt(context.Background(), "view", "inspect both"); err != nil {
		t.Fatal(err)
	}
	messages := g.Messages()
	var toReader []string
	for _, m := range messages {
		if m.To != nil && *m.To == "reader" {
			toReader = append(toReader, m.ID)
		}
	}
	mu.Lock()
	defer mu.Unlock()
	if len(toReader) != 2 || len(prompts) != 1 {
		t.Fatalf("the retry: files to reader %v, prompts %q", toReader, prompts)
	}
	for _, m := range messages {
		if refers := strings.Contains(prompts[0], "herdr gram get-file "+m.ID+" "); refers != (*m.To == "reader") {
			t.Fatalf("the retry's text and file %s (to %s): refers %v\n%s", m.ID, *m.To, refers, prompts[0])
		}
	}
}

func TestTerminalHistorySeparatesExpiredCursorFromTransportFailure(t *testing.T) {
	d, _ := federatedDesk(t, func(s *fakeherdr.Server) {
		original := s.Handle
		s.Handle = func(method string, raw json.RawMessage) (any, *fakeherdr.APIError) {
			if method != "pane.history" {
				value, err := original(method, raw)
				if method == "ping" && err == nil {
					value.(map[string]any)["capabilities"].(map[string]bool)["pane_history"] = true
				}
				return value, err
			}
			var p struct {
				Cursor string `json:"cursor"`
			}
			if err := json.Unmarshal(raw, &p); err != nil {
				return nil, &fakeherdr.APIError{Code: "invalid_request", Message: err.Error()}
			}
			if p.Cursor == "expired" {
				return nil, &fakeherdr.APIError{Code: "history_expired", Message: "cursor expired"}
			}
			return map[string]any{"type": "pane_history", "pane_id": "w1:p1", "history_b64": "b2xkDQo=", "cursor": nil, "rows": 1}, nil
		}
	})
	board := d.Board()
	if _, err := d.OpenAgentView(AgentTarget{MachineID: board.MachineID, Session: board.Session, PaneID: "w1:p1"}, "history"); err != nil {
		t.Fatal(err)
	}
	page, err := d.TerminalHistory(context.Background(), "history", "valid")
	if err != nil || page.Page == nil || page.Unavailable != "" {
		t.Fatalf("valid history was unavailable: %+v, %v", page, err)
	}
	page, err = d.TerminalHistory(context.Background(), "history", "expired")
	if err != nil || page.Page != nil || !strings.Contains(page.Unavailable, "history_expired") {
		t.Fatalf("expired cursor should stop paging, not request a transport retry: %+v, %v", page, err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	page, err = d.TerminalHistory(ctx, "history", "valid")
	if !errors.Is(err, context.Canceled) || page.Unavailable != "" {
		t.Fatalf("cancelled request was misclassified as a permanently expired cursor: %+v, %v", page, err)
	}
}

func TestTerminalHistoryStopsPagingOnUnsupportedDaemon(t *testing.T) {
	d, _ := federatedDesk(t, nil)
	board := d.Board()
	if _, err := d.OpenAgentView(AgentTarget{MachineID: board.MachineID, Session: board.Session, PaneID: "w1:p1"}, "history"); err != nil {
		t.Fatal(err)
	}
	page, err := d.TerminalHistory(context.Background(), "history", "old")
	if err != nil || page.Page != nil || !strings.Contains(page.Unavailable, "pane_history") {
		t.Fatalf("unsupported history should stop paging with a reason, not retry: %+v, %v", page, err)
	}
}

// Owner ChatPrompt returns as soon as the prompt is written to the terminal
// (Wait == nil) so the composer does not block for 1.2–6 s on herdr's status
// wait loop, then verifies submission in the background via agent.get and
// emits PromptSendSettled without hiding unsubmitted or unverified failures.
func TestChatPromptWaitsForTheAgentsStatus(t *testing.T) {
	var mu sync.Mutex
	mode := "submit" // "submit" | "unsubmitted" | "unverified" | "blocked"
	getCalls := 0
	d, _ := federatedDesk(t, func(s *fakeherdr.Server) {
		original := s.Handle
		s.Handle = func(method string, raw json.RawMessage) (any, *fakeherdr.APIError) {
			mu.Lock()
			m := mode
			mu.Unlock()
			switch method {
			case "agent.prompt":
				var p struct {
					Target string          `json:"target"`
					Wait   json.RawMessage `json:"wait"`
				}
				_ = json.Unmarshal(raw, &p)
				if len(p.Wait) > 0 && string(p.Wait) != "null" {
					t.Errorf("owner agent.prompt must not block on server wait, got wait=%s", string(p.Wait))
				}
				if m == "blocked" {
					return nil, &fakeherdr.APIError{Code: "agent_blocked", Message: "agent is waiting for an answer"}
				}
				return map[string]any{
					"type": "agent_prompted",
					"agent": map[string]any{
						"pane_id":      p.Target,
						"terminal_id":  "t-1",
						"agent":        "omp",
						"agent_status": "idle",
						"composer": map[string]any{
							"attempt_id": "att-1",
							"state":      "draft_present",
						},
					},
					"delivery": "written_to_pty",
				}, nil
			case "agent.get":
				mu.Lock()
				getCalls++
				n := getCalls
				mu.Unlock()
				composer := map[string]any{
					"attempt_id": "att-1",
					"state":      "draft_present",
				}
				if m == "submit" && n >= 2 {
					composer = map[string]any{
						"attempt_id": "att-1",
						"state":      "empty",
						"evidence": map[string]any{
							"frame_stable": true,
							"region":       "empty",
							"cursor":       "unavailable",
							"style":        "unavailable",
							"provenance":   "none",
						},
					}
				} else if m == "unverified" {
					composer = map[string]any{
						"attempt_id": "att-1",
						"state":      "unknown",
					}
				} else if m == "replaced" {
					composer = map[string]any{
						"attempt_id": "att-human",
						"state":      "draft_present",
					}
				}
				return map[string]any{
					"type": "agent_info",
					"agent": map[string]any{
						"pane_id":      "w1:p1",
						"terminal_id":  "t-1",
						"agent":        "omp",
						"agent_status": "idle",
						"composer":     composer,
					},
				}, nil
			}
			return original(method, raw)
		}
	})
	d.promptVerifyDelays = []time.Duration{5 * time.Millisecond, 5 * time.Millisecond, 5 * time.Millisecond}
	settled := make(chan PromptSendOutcome, 8)
	d.publishPromptSend = func(o PromptSendOutcome) { settled <- o }

	board := d.Board()
	if _, err := d.OpenAgentView(AgentTarget{MachineID: board.MachineID, Session: board.Session, PaneID: "w1:p1"}, "view"); err != nil {
		t.Fatal(err)
	}
	defer d.Disconnect()

	waitOutcome := func(t *testing.T) PromptSendOutcome {
		t.Helper()
		select {
		case o := <-settled:
			return o
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for PromptSendSettled")
			return PromptSendOutcome{}
		}
	}

	// 1. Happy path: immediate written_to_pty + verifying receipt, then background submitted.
	receipt, err := d.ChatPrompt(context.Background(), "view", "hello")
	if err != nil {
		t.Fatalf("ChatPrompt failed: %v", err)
	}
	var got struct {
		Delivery  string `json:"delivery"`
		Note      string `json:"note"`
		Verifying bool   `json:"verifying"`
		VerifyID  string `json:"verifyID"`
	}
	if err := json.Unmarshal([]byte(receipt), &got); err != nil {
		t.Fatalf("decode receipt %q: %v", receipt, err)
	}
	if got.Delivery != "written_to_pty" || !got.Verifying || got.VerifyID == "" || got.Note != "" {
		t.Fatalf("unexpected immediate receipt %s", receipt)
	}
	out := waitOutcome(t)
	if out.VerifyID != got.VerifyID || out.Delivery != "submitted" || out.NeedsEnter || out.Note != "" {
		t.Fatalf("unexpected submitted outcome %+v", out)
	}

	// 2. Real failure: prompt remains in composer -> NeedsEnter surfaced in background.
	mu.Lock()
	mode = "unsubmitted"
	getCalls = 0
	mu.Unlock()
	receipt, err = d.ChatPrompt(context.Background(), "view", "stuck")
	if err != nil {
		t.Fatalf("ChatPrompt stuck failed: %v", err)
	}
	out = waitOutcome(t)
	if out.Delivery != "unconfirmed" || !out.NeedsEnter || out.Note == "" {
		t.Fatalf("unsubmitted prompt must surface NeedsEnter, got %+v", out)
	}

	// 3. Unverified composer -> explicit unverified note surfaced after timeout.
	mu.Lock()
	mode = "unverified"
	getCalls = 0
	mu.Unlock()
	if _, err := d.ChatPrompt(context.Background(), "view", "unknown"); err != nil {
		t.Fatalf("ChatPrompt unknown failed: %v", err)
	}
	out = waitOutcome(t)
	if out.Delivery != "written_to_pty" || out.NeedsEnter || out.Note != "Sent to terminal; agent submission not verified" {
		t.Fatalf("unexpected unverified outcome %+v", out)
	}

	// 4. Replaced attempt id (e.g. human keystroke while stuck in composer) must NOT
	// be reported submitted — treat as unverified written_to_pty (#1291).
	mu.Lock()
	mode = "replaced"
	getCalls = 0
	mu.Unlock()
	if _, err := d.ChatPrompt(context.Background(), "view", "stuck-then-keystroke"); err != nil {
		t.Fatalf("ChatPrompt replaced failed: %v", err)
	}
	out = waitOutcome(t)
	if out.Delivery != "written_to_pty" || out.NeedsEnter || out.Note != "Sent to terminal; agent submission not verified" {
		t.Fatalf("replaced attempt must settle as unverified written_to_pty, got %+v", out)
	}

	// 5. Pre-write refusal fails synchronously with no background verification emitted.
	mu.Lock()
	mode = "blocked"
	mu.Unlock()
	if _, err := d.ChatPrompt(context.Background(), "view", "refused"); err == nil || !strings.Contains(err.Error(), "agent_blocked") {
		t.Fatalf("blocked prompt must fail synchronously, got err=%v", err)
	}
	select {
	case extra := <-settled:
		t.Fatalf("refused prompt must not emit PromptSendSettled, got %+v", extra)
	case <-time.After(30 * time.Millisecond):
	}
}

func TestClassifyComposerPromptZeroPromptedSnapshotDoesNotMisreportBusyAgent(t *testing.T) {
	// Parity with herdrup#1454: when an older server returns no echoed AgentInfo snapshot
	// (zero-value prompted), an already-working agent must NOT be treated as submitted.
	busy := herdrapi.AgentInfo{
		PaneID:         "w1:p1",
		TerminalID:     "t-1",
		AgentStatus:    herdrapi.AgentStatusWorking,
		StateChangeSeq: 9,
	}
	if verdict, _ := classifyComposerPrompt(herdrapi.AgentInfo{}, busy, false, false); verdict != promptVerifyPending {
		t.Fatalf("zero prompted + busy agent before timeout: want pending, got %v", verdict)
	}
	if verdict, _ := classifyComposerPrompt(herdrapi.AgentInfo{}, busy, false, true); verdict != promptVerifyWrittenToPTY {
		t.Fatalf("zero prompted + busy agent at timeout: want written_to_pty, got %v", verdict)
	}
	// With a real echoed idle snapshot, transitioning to working still confirms submitted.
	idle := herdrapi.AgentInfo{
		PaneID:         "w1:p1",
		TerminalID:     "t-1",
		AgentStatus:    herdrapi.AgentStatusIdle,
		StateChangeSeq: 8,
	}
	if verdict, _ := classifyComposerPrompt(idle, busy, false, false); verdict != promptVerifySubmitted {
		t.Fatalf("idle prompted + busy agent: want submitted, got %v", verdict)
	}
}

// The owner's Dismiss is agent.dismiss_ask on the open agent (herdr #484):
// herdr's refusals come back as codes for the page to word, and a herdr
// without ask_dismiss reads ask_unsupported, never a call it can't serve.
func TestChatDismissAskClosesTheOwnersAsk(t *testing.T) {
	var mu sync.Mutex
	var sent []map[string]any
	advertised := true
	d, _ := federatedDesk(t, func(s *fakeherdr.Server) {
		original := s.Handle
		s.Handle = func(method string, raw json.RawMessage) (any, *fakeherdr.APIError) {
			mu.Lock()
			defer mu.Unlock()
			switch method {
			case "ping":
				pong := fakeherdr.Pong(true)
				pong["capabilities"].(map[string]bool)["ask_dismiss"] = advertised
				return pong, nil
			case "agent.dismiss_ask":
				var p map[string]any
				_ = json.Unmarshal(raw, &p)
				sent = append(sent, p)
				if p["ask_id"] == "gone" {
					return nil, &fakeherdr.APIError{Code: "ask_not_pending", Message: "The question is no longer pending"}
				}
				if p["ask_id"] == "stuck" {
					return nil, &fakeherdr.APIError{Code: "not_cancelled", Message: "omp did not report the ask cancelled"}
				}
				return map[string]any{"type": "ask_dismissed", "dismissed": true}, nil
			}
			return original(method, raw)
		}
	})
	board := d.Board()
	if _, err := d.OpenAgentView(AgentTarget{MachineID: board.MachineID, Session: board.Session, PaneID: "w1:p1"}, "view"); err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	if reply, err := d.ChatDismissAsk(ctx, "view", "q1"); err != nil || !reply.Dismissed {
		t.Fatalf("dismiss: %+v, %v", reply, err)
	}
	if reply, err := d.ChatDismissAsk(ctx, "view", "gone"); err != nil || reply.Dismissed || reply.Code != "ask_not_pending" {
		t.Fatalf("dismiss of an answered ask: %+v, %v", reply, err)
	}
	if reply, err := d.ChatDismissAsk(ctx, "view", "stuck"); err != nil || reply.Code != "not_cancelled" || reply.Message == "" {
		t.Fatalf("a dismiss omp didn't confirm: %+v, %v", reply, err)
	}
	mu.Lock()
	got := append([]map[string]any(nil), sent...)
	mu.Unlock()
	if len(got) != 3 || got[0]["target"] != "w1:p1" || got[0]["ask_id"] != "q1" {
		t.Fatalf("herdr got %v", got)
	}
	d.Disconnect()

	// A herdr without ask_dismiss: no call goes out.
	mu.Lock()
	advertised, sent = false, nil
	mu.Unlock()
	old, _ := federatedDesk(t, func(s *fakeherdr.Server) {
		original := s.Handle
		s.Handle = func(method string, raw json.RawMessage) (any, *fakeherdr.APIError) {
			if method == "agent.dismiss_ask" {
				mu.Lock()
				sent = append(sent, nil)
				mu.Unlock()
			}
			return original(method, raw)
		}
	})
	board = old.Board()
	if _, err := old.OpenAgentView(AgentTarget{MachineID: board.MachineID, Session: board.Session, PaneID: "w1:p1"}, "view"); err != nil {
		t.Fatal(err)
	}
	if reply, err := old.ChatDismissAsk(ctx, "view", "q1"); err != nil || reply.Code != "ask_unsupported" {
		t.Fatalf("dismiss on a herdr without ask_dismiss: %+v, %v", reply, err)
	}
	if len(sent) != 0 {
		t.Fatal("a herdr without ask_dismiss was sent agent.dismiss_ask")
	}
}

// StartTerminal must start reading pane.stream and return without waiting on
// a slow OpenPaneInput duplex handshake, and TerminalInput must work right away
// via pane.send_text while pane.input.stream finishes opening in the background.
func TestStartTerminalDoesNotBlockOnOpenPaneInput(t *testing.T) {
	releaseDuplex := make(chan struct{})
	defer close(releaseDuplex)
	duplexStarted := make(chan struct{}, 1)
	var mu sync.Mutex
	var fallbackSent []string

	d, _ := federatedDesk(t, func(s *fakeherdr.Server) {
		x := fakeherdr.NewInteraction()
		original := s.Handle
		s.Streams = map[string]fakeherdr.StreamFunc{"pane.stream": x.Stream}
		s.Duplex = func(dctx context.Context, id, _ string, _ json.RawMessage, _ func() ([]byte, error), emit func([]byte) error) {
			select {
			case duplexStarted <- struct{}{}:
			default:
			}
			select {
			case <-releaseDuplex:
			case <-dctx.Done():
				return
			}
			b, _ := json.Marshal(map[string]any{"id": id, "result": map[string]string{"type": "ok"}})
			_ = emit(b)
		}
		s.Handle = func(method string, params json.RawMessage) (any, *fakeherdr.APIError) {
			if method == "ping" {
				pong := fakeherdr.Pong(true)
				pong["capabilities"].(map[string]bool)["pane_input_stream"] = true
				return pong, nil
			}
			if method == "pane.send_text" {
				var p struct {
					Text string `json:"text"`
				}
				_ = json.Unmarshal(params, &p)
				mu.Lock()
				fallbackSent = append(fallbackSent, p.Text)
				mu.Unlock()
				return map[string]any{"type": "ok"}, nil
			}
			if value, err, ok := x.Handle(method, params); ok {
				return value, err
			}
			return original(method, params)
		}
	})
	b := d.Board()
	if _, err := d.OpenAgentView(AgentTarget{MachineID: b.MachineID, Session: b.Session, PaneID: "w1:p1"}, "view"); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() {
		done <- d.StartTerminal("view", "s1")
	}()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("StartTerminal failed: %v", err)
		}
	case <-time.After(1500 * time.Millisecond):
		t.Fatal("StartTerminal blocked waiting on OpenPaneInput duplex handshake")
	}
	defer d.StopTerminal("view", "s1")

	if err := d.TerminalInput(context.Background(), "view", "s1", "hi"); err != nil {
		t.Fatalf("TerminalInput failed while pane.input.stream was still opening: %v", err)
	}
	mu.Lock()
	got := strings.Join(fallbackSent, "")
	mu.Unlock()
	if got != "hi" {
		t.Fatalf("fallback pane.send_text got %q, want %q", got, "hi")
	}
}

func TestChatPromptFlushesPipelinedPaneInput(t *testing.T) {
	var mu sync.Mutex
	var events []string
	twoChunksReceived := make(chan struct{})
	releaseAcks := make(chan struct{})

	d, _ := federatedDesk(t, func(s *fakeherdr.Server) {
		x := fakeherdr.NewInteraction()
		original := s.Handle
		s.Streams = map[string]fakeherdr.StreamFunc{"pane.stream": x.Stream}
		s.Duplex = func(dctx context.Context, id, _ string, _ json.RawMessage, read func() ([]byte, error), emit func([]byte) error) {
			b, _ := json.Marshal(map[string]any{"id": id, "result": map[string]string{"type": "ok"}})
			_ = emit(b)
			var seqs []uint64
			for i := 0; i < 2; i++ {
				line, err := read()
				if err != nil {
					return
				}
				var frame struct {
					Seq  uint64 `json:"seq"`
					Text string `json:"text"`
				}
				_ = json.Unmarshal(line, &frame)
				mu.Lock()
				events = append(events, fmt.Sprintf("paste:%d", len(frame.Text)))
				mu.Unlock()
				seqs = append(seqs, frame.Seq)
			}
			close(twoChunksReceived)
			select {
			case <-releaseAcks:
			case <-dctx.Done():
				return
			}
			for _, seq := range seqs {
				ack, _ := json.Marshal(map[string]any{"seq": seq, "ok": true})
				_ = emit(ack)
			}
		}
		s.Handle = func(method string, params json.RawMessage) (any, *fakeherdr.APIError) {
			if method == "ping" {
				pong := fakeherdr.Pong(true)
				pong["capabilities"].(map[string]bool)["pane_input_stream"] = true
				return pong, nil
			}
			if method == "agent.prompt" {
				var p struct {
					Text string `json:"text"`
				}
				_ = json.Unmarshal(params, &p)
				mu.Lock()
				events = append(events, "prompt:"+p.Text)
				mu.Unlock()
				return map[string]any{"type": "agent_prompted", "delivery": "submitted"}, nil
			}
			if value, err, ok := x.Handle(method, params); ok {
				return value, err
			}
			return original(method, params)
		}
	})
	b := d.Board()
	if _, err := d.OpenAgentView(AgentTarget{MachineID: b.MachineID, Session: b.Session, PaneID: "w1:p1"}, "view"); err != nil {
		t.Fatal(err)
	}
	if err := d.StartTerminal("view", "s1"); err != nil {
		t.Fatal(err)
	}
	defer d.StopTerminal("view", "s1")

	v, err := d.agentView("view")
	if err != nil {
		t.Fatal(err)
	}
	v.mu.Lock()
	input := v.input
	v.mu.Unlock()
	select {
	case <-input.StreamReady():
	case <-time.After(2 * time.Second):
		t.Fatal("pane.input.stream did not become ready on client")
	}

	// Send 12 KiB paste (pipelined as 8192 + 4096 frames on pane.input.stream; ACKs held).
	if err := d.TerminalInput(context.Background(), "view", "s1", strings.Repeat("A", 12*1024)); err != nil {
		t.Fatalf("TerminalInput failed: %v", err)
	}
	select {
	case <-twoChunksReceived:
	case <-time.After(2 * time.Second):
		t.Fatal("server did not receive both paste chunks")
	}

	promptDone := make(chan error, 1)
	go func() {
		_, err := d.ChatPrompt(context.Background(), "view", "next prompt")
		promptDone <- err
	}()

	// While paste ACKs are held, ChatPrompt must wait and NOT dispatch agent.prompt yet.
	select {
	case err := <-promptDone:
		t.Fatalf("ChatPrompt returned before pipelined paste ACKs arrived (err=%v)", err)
	case <-time.After(40 * time.Millisecond):
	}
	mu.Lock()
	mid := append([]string(nil), events...)
	mu.Unlock()
	if len(mid) != 2 || mid[0] != "paste:8192" || mid[1] != "paste:4096" {
		t.Fatalf("events while ACKs held = %v, want [paste:8192 paste:4096]", mid)
	}

	// Release paste ACKs -> ChatPrompt now dispatches agent.prompt strictly after both paste chunks.
	close(releaseAcks)
	select {
	case err := <-promptDone:
		if err != nil {
			t.Fatalf("ChatPrompt failed: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("ChatPrompt did not finish after paste ACKs arrived")
	}

	mu.Lock()
	final := append([]string(nil), events...)
	mu.Unlock()
	if len(final) != 3 || final[0] != "paste:8192" || final[1] != "paste:4096" || final[2] != "prompt:next prompt" {
		t.Fatalf("final events = %v, want [paste:8192 paste:4096 prompt:next prompt]", final)
	}
}

// Post-merge #1001 P1 #2: when chunk 2 of a pipelined 12 KiB paste is rejected
// and onSessionBroken clears p.session BEFORE Flush is called, BOTH ChatPrompt
// and streamless TerminalInput must fail with the latched delivery error and
// never send agent.prompt or pane.send_text until a healthy replacement session
// is established.
func TestDetachedRejectedPasteChunkBlocksChatPromptAndStreamlessTerminalInput(t *testing.T) {
	var mu sync.Mutex
	var hostRPCs []string
	var duplexConns int
	inputErrCh := make(chan string, 4)

	origEmit := emitTerminalEvent
	emitTerminalEvent = func(ev TerminalEvent) {
		if ev.InputError != "" {
			select {
			case inputErrCh <- ev.InputError:
			default:
			}
		}
		origEmit(ev)
	}
	defer func() { emitTerminalEvent = origEmit }()

	d, _ := federatedDesk(t, func(s *fakeherdr.Server) {
		x := fakeherdr.NewInteraction()
		original := s.Handle
		s.Streams = map[string]fakeherdr.StreamFunc{"pane.stream": x.Stream}
		s.Duplex = func(_ context.Context, id, _ string, _ json.RawMessage, read func() ([]byte, error), emit func([]byte) error) {
			mu.Lock()
			duplexConns++
			conn := duplexConns
			mu.Unlock()
			b, _ := json.Marshal(map[string]any{"id": id, "result": map[string]string{"type": "ok"}})
			_ = emit(b)
			if conn == 1 {
				// Chunk 1 (8 KiB): ACK.
				line1, err := read()
				if err != nil {
					return
				}
				var f1 struct {
					Seq uint64 `json:"seq"`
				}
				_ = json.Unmarshal(line1, &f1)
				ack1, _ := json.Marshal(map[string]any{"seq": f1.Seq, "ok": true})
				_ = emit(ack1)

				// Chunk 2 (4 KiB): reject so background ACK reader tears down and detaches p.session.
				line2, err := read()
				if err != nil {
					return
				}
				var f2 struct {
					Seq uint64 `json:"seq"`
				}
				_ = json.Unmarshal(line2, &f2)
				rej2, _ := json.Marshal(map[string]any{
					"seq":   f2.Seq,
					"ok":    false,
					"error": map[string]string{"code": "pane_not_found", "message": "pane gone"},
				})
				_ = emit(rej2)
				return
			}
			for {
				line, err := read()
				if err != nil {
					return
				}
				var f struct {
					Seq uint64 `json:"seq"`
				}
				if json.Unmarshal(line, &f) != nil {
					return
				}
				ack, _ := json.Marshal(map[string]any{"seq": f.Seq, "ok": true})
				if emit(ack) != nil {
					return
				}
			}
		}
		s.Handle = func(method string, params json.RawMessage) (any, *fakeherdr.APIError) {
			if method == "ping" {
				pong := fakeherdr.Pong(true)
				pong["capabilities"].(map[string]bool)["pane_input_stream"] = true
				return pong, nil
			}
			if method == "agent.prompt" {
				var p struct {
					Text string `json:"text"`
				}
				_ = json.Unmarshal(params, &p)
				mu.Lock()
				hostRPCs = append(hostRPCs, "agent.prompt:"+p.Text)
				mu.Unlock()
				return map[string]any{"type": "agent_prompted", "delivery": "submitted"}, nil
			}
			if method == "pane.send_text" {
				var p struct {
					Text string `json:"text"`
				}
				_ = json.Unmarshal(params, &p)
				mu.Lock()
				hostRPCs = append(hostRPCs, "pane.send_text:"+p.Text)
				mu.Unlock()
				return map[string]any{"type": "ok"}, nil
			}
			if value, err, ok := x.Handle(method, params); ok {
				return value, err
			}
			return original(method, params)
		}
	})

	b := d.Board()
	if _, err := d.OpenAgentView(AgentTarget{MachineID: b.MachineID, Session: b.Session, PaneID: "w1:p1"}, "view"); err != nil {
		t.Fatal(err)
	}
	if err := d.StartTerminal("view", "s1"); err != nil {
		t.Fatal(err)
	}

	v, err := d.agentView("view")
	if err != nil {
		t.Fatal(err)
	}
	v.mu.Lock()
	input1 := v.input
	v.mu.Unlock()
	select {
	case <-input1.StreamReady():
	case <-time.After(2 * time.Second):
		t.Fatal("initial pane.input.stream did not become ready")
	}

	// 12 KiB paste splits into 8 KiB (ACKed) + 4 KiB (rejected); pipelined Send returns nil.
	if err := d.TerminalInput(context.Background(), "view", "s1", strings.Repeat("A", 12*1024)); err != nil {
		t.Fatalf("pipelined TerminalInput failed: %v", err)
	}

	// Wait until onSessionBroken has detached p.session and emitted the async InputError.
	select {
	case msg := <-inputErrCh:
		if !strings.Contains(msg, "pane_not_found") {
			t.Fatalf("async InputError = %q, want pane_not_found", msg)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for chunk 2 rejection to detach session")
	}

	// Both ChatPrompt AND streamless TerminalInput must fail with the latched error and send nothing to the host.
	if _, err := d.ChatPrompt(context.Background(), "view", "must not run"); err == nil || !strings.Contains(err.Error(), "pane_not_found") {
		t.Fatalf("ChatPrompt after detached rejected chunk = %v, want pane_not_found", err)
	}
	if err := d.TerminalInput(context.Background(), "view", "", "\r"); err == nil || !strings.Contains(err.Error(), "pane_not_found") {
		t.Fatalf("streamless TerminalInput after detached rejected chunk = %v, want pane_not_found", err)
	}
	mu.Lock()
	blockedRPCs := append([]string(nil), hostRPCs...)
	mu.Unlock()
	if len(blockedRPCs) != 0 {
		t.Fatalf("host received out-of-stream writes despite rejected paste chunk: %v", blockedRPCs)
	}

	// Recover on a fresh healthy terminal session: both ChatPrompt and streamless TerminalInput work again.
	d.StopTerminal("view", "s1")
	if err := d.StartTerminal("view", "s2"); err != nil {
		t.Fatalf("recovery StartTerminal failed: %v", err)
	}
	defer d.StopTerminal("view", "s2")
	v.mu.Lock()
	input2 := v.input
	v.mu.Unlock()
	select {
	case <-input2.StreamReady():
	case <-time.After(2 * time.Second):
		t.Fatal("recovery pane.input.stream did not become ready")
	}

	if _, err := d.ChatPrompt(context.Background(), "view", "after recovery"); err != nil {
		t.Fatalf("ChatPrompt after recovery failed: %v", err)
	}
	if err := d.TerminalInput(context.Background(), "view", "", "\r"); err != nil {
		t.Fatalf("streamless TerminalInput after recovery failed: %v", err)
	}
	mu.Lock()
	recoveredRPCs := append([]string(nil), hostRPCs...)
	mu.Unlock()
	if len(recoveredRPCs) != 2 || recoveredRPCs[0] != "agent.prompt:after recovery" || recoveredRPCs[1] != "pane.send_text:\r" {
		t.Fatalf("recovered host RPCs = %v, want [agent.prompt:after recovery pane.send_text:\\r]", recoveredRPCs)
	}
}

// Whole-class fail-safe (Go desktop): stopping/replacing a terminal stream while
// pipelined paste chunks are still un-ACKed must emit InputError, latch the
// unconfirmed write error across the gap while v.input == nil so ChatPrompt and
// streamless TerminalInput cannot race onto the partial paste, and clear the
// fence once a fresh replacement StartTerminal succeeds.
func TestStopTerminalWithUnackedPasteBlocksPromptUntilRecovery(t *testing.T) {
	var mu sync.Mutex
	var hostRPCs []string
	var duplexConns int
	twoChunksReceived := make(chan struct{})
	inputErrCh := make(chan TerminalEvent, 4)

	origEmit := emitTerminalEvent
	emitTerminalEvent = func(ev TerminalEvent) {
		if ev.InputError != "" {
			select {
			case inputErrCh <- ev:
			default:
			}
		}
		origEmit(ev)
	}
	defer func() { emitTerminalEvent = origEmit }()

	d, _ := federatedDesk(t, func(s *fakeherdr.Server) {
		x := fakeherdr.NewInteraction()
		original := s.Handle
		s.Streams = map[string]fakeherdr.StreamFunc{"pane.stream": x.Stream}
		s.Duplex = func(dctx context.Context, id, _ string, _ json.RawMessage, read func() ([]byte, error), emit func([]byte) error) {
			mu.Lock()
			duplexConns++
			conn := duplexConns
			mu.Unlock()
			b, _ := json.Marshal(map[string]any{"id": id, "result": map[string]string{"type": "ok"}})
			_ = emit(b)
			if conn == 1 {
				for range 2 {
					if _, err := read(); err != nil {
						return
					}
				}
				close(twoChunksReceived)
				<-dctx.Done()
				return
			}
			for {
				line, err := read()
				if err != nil {
					return
				}
				var f struct {
					Seq uint64 `json:"seq"`
				}
				if json.Unmarshal(line, &f) != nil {
					return
				}
				ack, _ := json.Marshal(map[string]any{"seq": f.Seq, "ok": true})
				if emit(ack) != nil {
					return
				}
			}
		}
		s.Handle = func(method string, params json.RawMessage) (any, *fakeherdr.APIError) {
			if method == "ping" {
				pong := fakeherdr.Pong(true)
				pong["capabilities"].(map[string]bool)["pane_input_stream"] = true
				return pong, nil
			}
			if method == "agent.prompt" {
				var p struct {
					Text string `json:"text"`
				}
				_ = json.Unmarshal(params, &p)
				mu.Lock()
				hostRPCs = append(hostRPCs, "agent.prompt:"+p.Text)
				mu.Unlock()
				return map[string]any{"type": "agent_prompted", "delivery": "submitted"}, nil
			}
			if method == "pane.send_text" {
				var p struct {
					Text string `json:"text"`
				}
				_ = json.Unmarshal(params, &p)
				mu.Lock()
				hostRPCs = append(hostRPCs, "pane.send_text:"+p.Text)
				mu.Unlock()
				return map[string]any{"type": "ok"}, nil
			}
			if value, err, ok := x.Handle(method, params); ok {
				return value, err
			}
			return original(method, params)
		}
	})

	b := d.Board()
	if _, err := d.OpenAgentView(AgentTarget{MachineID: b.MachineID, Session: b.Session, PaneID: "w1:p1"}, "view"); err != nil {
		t.Fatal(err)
	}
	if err := d.StartTerminal("view", "s1"); err != nil {
		t.Fatal(err)
	}

	v, err := d.agentView("view")
	if err != nil {
		t.Fatal(err)
	}
	v.mu.Lock()
	input1 := v.input
	v.mu.Unlock()
	select {
	case <-input1.StreamReady():
	case <-time.After(2 * time.Second):
		t.Fatal("initial pane.input.stream did not become ready")
	}

	// Pipeline 12 KiB paste while server holds ACKs.
	if err := d.TerminalInput(context.Background(), "view", "s1", strings.Repeat("A", 12*1024)); err != nil {
		t.Fatalf("pipelined TerminalInput failed: %v", err)
	}
	select {
	case <-twoChunksReceived:
	case <-time.After(2 * time.Second):
		t.Fatal("server did not receive both pipelined paste chunks")
	}

	// StopTerminal (as on Refresh) closes s1 with un-ACKed frames -> must emit InputError and latch fence!
	d.StopTerminal("view", "s1")
	select {
	case ev := <-inputErrCh:
		if ev.StreamID != "s1" || !strings.Contains(ev.InputError, "unconfirmed") {
			t.Fatalf("StopTerminal InputError event = %+v, want streamID=s1 unconfirmed error", ev)
		}
	case <-time.After(time.Second):
		t.Fatal("StopTerminal did not emit InputError for un-ACKed pipelined paste")
	}

	// In the gap while v.input == nil (before replacement StartTerminal succeeds), ChatPrompt and
	// streamless TerminalInput MUST both fail safe instead of running onto the partial paste!
	if _, err := d.ChatPrompt(context.Background(), "view", "must not run in gap"); err == nil || !strings.Contains(err.Error(), "unconfirmed") {
		t.Fatalf("ChatPrompt in gap after StopTerminal = %v, want unconfirmed error", err)
	}
	if err := d.TerminalInput(context.Background(), "view", "", "\r"); err == nil || !strings.Contains(err.Error(), "unconfirmed") {
		t.Fatalf("streamless TerminalInput in gap after StopTerminal = %v, want unconfirmed error", err)
	}
	mu.Lock()
	gapRPCs := append([]string(nil), hostRPCs...)
	mu.Unlock()
	if len(gapRPCs) != 0 {
		t.Fatalf("host received writes in gap after un-ACKed StopTerminal: %v", gapRPCs)
	}

	// Explicit recovery onto healthy replacement stream s2 clears the fence so fresh sends succeed.
	if err := d.StartTerminal("view", "s2"); err != nil {
		t.Fatalf("recovery StartTerminal failed: %v", err)
	}
	defer d.StopTerminal("view", "s2")
	if _, err := d.ChatPrompt(context.Background(), "view", "after recovery"); err != nil {
		t.Fatalf("ChatPrompt after recovery failed: %v", err)
	}
	if err := d.TerminalInput(context.Background(), "view", "", "\r"); err != nil {
		t.Fatalf("streamless TerminalInput after recovery failed: %v", err)
	}
	mu.Lock()
	finalRPCs := append([]string(nil), hostRPCs...)
	mu.Unlock()
	if len(finalRPCs) != 2 || finalRPCs[0] != "agent.prompt:after recovery" || finalRPCs[1] != "pane.send_text:\r" {
		t.Fatalf("recovered host RPCs = %v, want [agent.prompt:after recovery pane.send_text:\\r]", finalRPCs)
	}
}

// Post-merge #1006 P1 #2 (review 18ef2b8608987186-1):
// Even when cancellation wakes the ACK reader with EOF before StopTerminal runs
// CloseUnconfirmed, the unconfirmed-write fence must remain latched across the
// stop gap so streamless Press Enter never reaches pane.send_text.
func TestStopTerminalCancelEOFBeforeCloseRetainsPasteFence(t *testing.T) {
	var mu sync.Mutex
	var hostRPCs []string
	chunk2Received := make(chan struct{})
	duplexExited := make(chan struct{})

	d, _ := federatedDesk(t, func(s *fakeherdr.Server) {
		x := fakeherdr.NewInteraction()
		original := s.Handle
		s.Streams = map[string]fakeherdr.StreamFunc{"pane.stream": x.Stream}
		s.Duplex = func(dctx context.Context, id, _ string, _ json.RawMessage, read func() ([]byte, error), emit func([]byte) error) {
			defer close(duplexExited)
			b, _ := json.Marshal(map[string]any{"id": id, "result": map[string]string{"type": "ok"}})
			_ = emit(b)
			// Chunk 1 (8 KiB): ACK cleanly.
			line1, err := read()
			if err != nil {
				return
			}
			var f1 struct {
				Seq uint64 `json:"seq"`
			}
			_ = json.Unmarshal(line1, &f1)
			ack1, _ := json.Marshal(map[string]any{"seq": f1.Seq, "ok": true})
			_ = emit(ack1)
			// Chunk 2 (4 KiB): receive, hold ACK until cancellation, then close duplex (EOF).
			if _, err := read(); err != nil {
				return
			}
			close(chunk2Received)
			<-dctx.Done()
		}
		s.Handle = func(method string, params json.RawMessage) (any, *fakeherdr.APIError) {
			if method == "ping" {
				pong := fakeherdr.Pong(true)
				pong["capabilities"].(map[string]bool)["pane_input_stream"] = true
				return pong, nil
			}
			if method == "pane.send_text" {
				var p struct {
					Text string `json:"text"`
				}
				_ = json.Unmarshal(params, &p)
				mu.Lock()
				hostRPCs = append(hostRPCs, "pane.send_text:"+p.Text)
				mu.Unlock()
				return map[string]any{"type": "ok"}, nil
			}
			if value, err, ok := x.Handle(method, params); ok {
				return value, err
			}
			return original(method, params)
		}
	})

	b := d.Board()
	if _, err := d.OpenAgentView(AgentTarget{MachineID: b.MachineID, Session: b.Session, PaneID: "w1:p1"}, "view"); err != nil {
		t.Fatal(err)
	}
	if err := d.StartTerminal("view", "s1"); err != nil {
		t.Fatal(err)
	}

	v, err := d.agentView("view")
	if err != nil {
		t.Fatal(err)
	}
	v.mu.Lock()
	input1 := v.input
	termCancel := v.terminalCancel
	v.mu.Unlock()
	select {
	case <-input1.StreamReady():
	case <-time.After(2 * time.Second):
		t.Fatal("initial pane.input.stream did not become ready")
	}

	// Pipeline 12 KiB paste: first 8 KiB ACKed, final 4 KiB unconfirmed.
	if err := d.TerminalInput(context.Background(), "view", "s1", strings.Repeat("A", 12*1024)); err != nil {
		t.Fatalf("pipelined TerminalInput failed: %v", err)
	}
	select {
	case <-chunk2Received:
	case <-time.After(2 * time.Second):
		t.Fatal("server did not receive chunk 2")
	}

	// Cancel the stream context FIRST and let the ACK reader observe EOF and detach the
	// session before StopTerminal calls CloseUnconfirmed.
	termCancel()
	select {
	case <-duplexExited:
	case <-time.After(2 * time.Second):
		t.Fatal("server duplex did not exit on cancellation")
	}
	// Flush unblocks immediately once readAcks handles EOF and detaches the session (returning nil on the buggy code, error on the fix).
	_ = input1.Flush(context.Background())

	d.StopTerminal("view", "s1")

	if err := d.TerminalInput(context.Background(), "view", "", "\r"); err == nil || !strings.Contains(err.Error(), "unconfirmed") {
		t.Fatalf("streamless Enter after StopTerminal cancel-EOF race = %v, want unconfirmed error", err)
	}
	mu.Lock()
	gotRPCs := append([]string(nil), hostRPCs...)
	mu.Unlock()
	if len(gotRPCs) != 0 {
		t.Fatalf("host received pane.send_text despite unconfirmed chunk 2: %v", gotRPCs)
	}
}

// Post-merge #1007 P1 #1 (review local-review-review-router-18ef2f2dfe025976-1):
// Desk.TerminalPressEnter with a ready streamID MUST:
// 1. Fence on acknowledged pipelined paste delivery (refusing and sending 0 CRs after a broken paste),
// 2. Reject stale streamIDs,
// 3. Bind cancellation to v.terminalCtx so StopTerminal/Refresh immediately unblocks a held Enter,
// 4. Succeed cleanly once a healthy replacement stream is active.
func TestTerminalPressEnterReadyStreamFencesBrokenPasteAndCancelsOnStop(t *testing.T) {
	var mu sync.Mutex
	var hostRPCs []string
	var duplexConns int
	holdSendText := false
	sendTextEntered := make(chan struct{})
	releaseSendText := make(chan struct{})
	chunk2Rejected := make(chan struct{})

	d, _ := federatedDesk(t, func(s *fakeherdr.Server) {
		x := fakeherdr.NewInteraction()
		original := s.Handle
		s.Streams = map[string]fakeherdr.StreamFunc{"pane.stream": x.Stream}
		s.Duplex = func(_ context.Context, id, _ string, _ json.RawMessage, read func() ([]byte, error), emit func([]byte) error) {
			mu.Lock()
			duplexConns++
			conn := duplexConns
			mu.Unlock()
			b, _ := json.Marshal(map[string]any{"id": id, "result": map[string]string{"type": "ok"}})
			_ = emit(b)
			for i := 0; ; i++ {
				line, err := read()
				if err != nil {
					return
				}
				var f struct {
					Seq uint64 `json:"seq"`
				}
				if json.Unmarshal(line, &f) != nil {
					return
				}
				if conn == 1 && i == 1 {
					rej, _ := json.Marshal(map[string]any{
						"seq":   f.Seq,
						"ok":    false,
						"error": map[string]string{"code": "pane_not_found", "message": "pane gone"},
					})
					_ = emit(rej)
					close(chunk2Rejected)
					return
				}
				ack, _ := json.Marshal(map[string]any{"seq": f.Seq, "ok": true})
				if emit(ack) != nil {
					return
				}
			}
		}
		s.Handle = func(method string, params json.RawMessage) (any, *fakeherdr.APIError) {
			if method == "ping" {
				pong := fakeherdr.Pong(true)
				pong["capabilities"].(map[string]bool)["pane_input_stream"] = true
				return pong, nil
			}
			if method == "pane.send_text" {
				var p struct {
					Text string `json:"text"`
				}
				_ = json.Unmarshal(params, &p)
				mu.Lock()
				hold := holdSendText
				if !hold {
					hostRPCs = append(hostRPCs, "pane.send_text:"+p.Text)
				}
				mu.Unlock()
				if hold {
					close(sendTextEntered)
					<-releaseSendText
				}
				return map[string]any{"type": "ok"}, nil
			}
			if value, err, ok := x.Handle(method, params); ok {
				return value, err
			}
			return original(method, params)
		}
	})
	defer close(releaseSendText)

	b := d.Board()
	if _, err := d.OpenAgentView(AgentTarget{MachineID: b.MachineID, Session: b.Session, PaneID: "w1:p1"}, "view"); err != nil {
		t.Fatal(err)
	}
	if err := d.StartTerminal("view", "s1"); err != nil {
		t.Fatal(err)
	}

	v, err := d.agentView("view")
	if err != nil {
		t.Fatal(err)
	}
	v.mu.Lock()
	input1 := v.input
	v.mu.Unlock()
	select {
	case <-input1.StreamReady():
	case <-time.After(2 * time.Second):
		t.Fatal("initial pane.input.stream did not become ready")
	}

	// 1. Pipeline 12 KiB paste on s1: chunk 1 ACKs, chunk 2 gets negative ACK (pane_not_found).
	if err := d.TerminalInput(context.Background(), "view", "s1", strings.Repeat("A", 12*1024)); err != nil {
		t.Fatalf("pipelined TerminalInput failed: %v", err)
	}
	select {
	case <-chunk2Rejected:
	case <-time.After(2 * time.Second):
		t.Fatal("server did not reject chunk 2")
	}

	// Ready-stream TerminalPressEnter(s1) MUST refuse with pane_not_found and send 0 CRs!
	if err := d.TerminalPressEnter(context.Background(), "view", "s1"); err == nil || !strings.Contains(err.Error(), "pane_not_found") {
		t.Fatalf("TerminalPressEnter on s1 after broken paste = %v, want pane_not_found", err)
	}
	// Stale streamID MUST fail without sending.
	if err := d.TerminalPressEnter(context.Background(), "view", "stale"); err == nil || !strings.Contains(err.Error(), "not connected") {
		t.Fatalf("TerminalPressEnter with stale streamID = %v, want not connected", err)
	}
	mu.Lock()
	afterFailRPCs := append([]string(nil), hostRPCs...)
	mu.Unlock()
	if len(afterFailRPCs) != 0 {
		t.Fatalf("host received CR despite broken paste / stale stream: %v", afterFailRPCs)
	}

	// 2. Replace s1 -> s2; hold pane.send_text("\r") and prove StopTerminal cancels TerminalPressEnter immediately!
	d.StopTerminal("view", "s1")
	if err := d.StartTerminal("view", "s2"); err != nil {
		t.Fatalf("StartTerminal s2 failed: %v", err)
	}
	mu.Lock()
	holdSendText = true
	mu.Unlock()

	enterErrCh := make(chan error, 1)
	go func() {
		enterErrCh <- d.TerminalPressEnter(context.Background(), "view", "s2")
	}()
	select {
	case <-sendTextEntered:
	case <-time.After(2 * time.Second):
		t.Fatal("TerminalPressEnter did not reach host pane.send_text")
	}

	d.StopTerminal("view", "s2")
	select {
	case err := <-enterErrCh:
		if err == nil {
			t.Fatal("TerminalPressEnter returned nil after StopTerminal canceled stream s2")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("StopTerminal did not cancel in-flight stream-bound TerminalPressEnter")
	}

	// 3. Recovery on healthy s3: TerminalPressEnter succeeds and delivers "\r".
	mu.Lock()
	holdSendText = false
	mu.Unlock()
	if err := d.StartTerminal("view", "s3"); err != nil {
		t.Fatalf("StartTerminal s3 failed: %v", err)
	}
	defer d.StopTerminal("view", "s3")
	if err := d.TerminalPressEnter(context.Background(), "view", "s3"); err != nil {
		t.Fatalf("TerminalPressEnter on healthy s3 failed: %v", err)
	}
	mu.Lock()
	finalRPCs := append([]string(nil), hostRPCs...)
	mu.Unlock()
	if len(finalRPCs) != 1 || finalRPCs[0] != "pane.send_text:\r" {
		t.Fatalf("recovered host RPCs = %v, want [pane.send_text:\\r]", finalRPCs)
	}
}

package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/jerryfane/herdrup-desktop/internal/herdrapi"
)

// TestDemoModeOfflineAndIsolated proves ConnectDemo:
// 1. Connects completely offline and publishes invented sample agents with Demo=true.
// 2. Supports opening an agent view, reading its transcript, answering its pending
//    question, sending a follow-up prompt, and opening its local echo terminal.
// 3. Never touches machines.json, never writes the board cache, never exposes a
//    push registration target, and never routes real push notifications into demo.
func TestDemoModeOfflineAndIsolated(t *testing.T) {
	dir := t.TempDir()
	d := newDesk(dir)
	t.Cleanup(d.Disconnect)

	// Pre-save a real machine to verify demo mode never mixes with or modifies it.
	keyPath := filepath.Join(dir, "real.key")
	if err := os.WriteFile(keyPath, []byte("dummy-key"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := d.SaveMachine(Machine{
		Nickname: "Real Server",
		Host:     "real.example.internal",
		Port:     22,
		User:     "alice",
		KeyPath:  keyPath,
		Session:  "default",
	}, ""); err != nil {
		t.Fatalf("SaveMachine: %v", err)
	}
	beforeMachines, err := os.ReadFile(filepath.Join(dir, "machines.json"))
	if err != nil {
		t.Fatalf("reading machines.json before demo: %v", err)
	}

	boardCh := make(chan BoardUpdate, 8)
	d.mu.Lock()
	d.onBoard = func(b BoardUpdate) {
		select {
		case boardCh <- b:
		default:
		}
	}
	d.mu.Unlock()

	d.ConnectDemo()

	var first BoardUpdate
	select {
	case first = <-boardCh:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for initial demo board")
	}
	if first.MachineID != demoMachineID || first.Session != demoSession {
		t.Fatalf("unexpected demo board identity: machineID=%q session=%q", first.MachineID, first.Session)
	}
	st := d.State()
	if st.Phase != "connected" || !st.Demo || st.Machine != demoLabel {
		t.Fatalf("unexpected demo ConnState: %+v", st)
	}

	// Verify machines.json is untouched and Machines() does not include demo.
	afterMachines, err := os.ReadFile(filepath.Join(dir, "machines.json"))
	if err != nil {
		t.Fatalf("reading machines.json after demo: %v", err)
	}
	if string(beforeMachines) != string(afterMachines) {
		t.Fatalf("ConnectDemo modified machines.json!\nbefore: %s\nafter:  %s", beforeMachines, afterMachines)
	}
	saved, err := d.Machines()
	if err != nil {
		t.Fatal(err)
	}
	for _, m := range saved {
		if m.ID == demoMachineID || strings.Contains(strings.ToLower(m.Nickname), "demo") {
			t.Fatalf("demo leaked into saved Machines(): %+v", m)
		}
	}

	// Verify board cache was NOT written for demo.
	if cached := d.boards.load(demoMachineID, demoSession); cached != nil {
		t.Fatalf("demo board unexpectedly persisted to board cache: %+v", cached)
	}

	// Verify push registration and push tap routing ignore demo completely.
	if pt := d.activePushTarget(); pt.client != nil || pt.targetID != "" {
		t.Fatalf("activePushTarget must be empty in demo mode, got %+v", pt)
	}
	if _, ok := d.routeMobilePushPayload(pushOpenPayload{PaneID: "demo:p1"}, false); ok {
		t.Fatalf("real push notification must never route into demo workspace")
	}

	// Verify opening docs-writer (demo:p1), reading transcript, answering question,
	// sending a prompt, and opening its local echo terminal.
	view, err := d.OpenAgentView(AgentTarget{MachineID: demoMachineID, Session: demoSession, PaneID: "demo:p1"}, "tok-demo-1")
	if err != nil {
		t.Fatalf("OpenAgentView(demo:p1): %v", err)
	}
	if view.Name != "docs-writer" {
		t.Fatalf("unexpected demo agent view name: %q", view.Name)
	}

	d.mu.Lock()
	ec := d.link.watch.client
	d.mu.Unlock()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	decodePage := func(raw json.RawMessage) (hasAsk bool, body string) {
		var p struct {
			PendingAsk json.RawMessage `json:"pending_ask"`
		}
		if err := json.Unmarshal(raw, &p); err != nil {
			t.Fatalf("unmarshal transcript page: %v", err)
		}
		return len(p.PendingAsk) > 0 && string(p.PendingAsk) != "null", string(raw)
	}

	trPage, err := ec.AgentTranscript(ctx, herdrapi.AgentTranscriptParams{Target: "demo:p1"})
	if err != nil {
		t.Fatalf("AgentTranscript: %v", err)
	}
	if hasAsk, _ := decodePage(trPage.Raw); !hasAsk {
		t.Fatal("expected initial pending_ask on demo:p1")
	}
	if _, err := d.ChatAnswer(ctx, "tok-demo-1", "demo-q1", demoQuestionOptions[0]); err != nil {
		t.Fatalf("ChatAnswer: %v", err)
	}
	trAfter, err := ec.AgentTranscript(ctx, herdrapi.AgentTranscriptParams{Target: "demo:p1"})
	if err != nil {
		t.Fatalf("AgentTranscript after answer: %v", err)
	}
	if hasAsk, _ := decodePage(trAfter.Raw); hasAsk {
		t.Fatal("expected pending_ask to clear after answering")
	}

	// Verify Desk.ChatPrompt settles immediately with delivery="submitted" (no failing agent.get polls).
	promptRaw, err := d.ChatPrompt(ctx, "tok-demo-1", "Hello demo")
	if err != nil {
		t.Fatalf("ChatPrompt: %v", err)
	}
	var promptResp struct {
		Delivery  string `json:"delivery"`
		Verifying bool   `json:"verifying"`
	}
	if err := json.Unmarshal([]byte(promptRaw), &promptResp); err != nil {
		t.Fatalf("unmarshal ChatPrompt response %q: %v", promptRaw, err)
	}
	if promptResp.Delivery != "submitted" || promptResp.Verifying {
		t.Fatalf("expected immediate delivery=submitted without verifying in demo mode, got %s", promptRaw)
	}
	trPrompted, err := ec.AgentTranscript(ctx, herdrapi.AgentTranscriptParams{Target: "demo:p1"})
	if err != nil {
		t.Fatalf("AgentTranscript after prompt: %v", err)
	}
	_, rawBody := decodePage(trPrompted.Raw)
	if !strings.Contains(rawBody, "Hello demo") || !strings.Contains(rawBody, "Offline demo reply") {
		t.Fatalf("expected demo prompt + reply in transcript, got: %s", rawBody)
	}

	ps, err := ec.PaneStream(ctx, herdrapi.PaneStreamParams{PaneID: "demo:p1"})
	if err != nil {
		t.Fatalf("PaneStream: %v", err)
	}
	defer ps.Close()
	frame, err := ps.Next()
	if err != nil {
		t.Fatalf("PaneStream reset frame: %v", err)
	}
	if frame.Frame != "reset" {
		t.Fatalf("expected reset frame, got %q", frame.Frame)
	}
	if err := ec.PaneSendText(ctx, "demo:p1", "echo hi\r"); err != nil {
		t.Fatalf("PaneSendText: %v", err)
	}
	echoFrame, err := ps.Next()
	if err != nil {
		t.Fatalf("PaneStream echo frame: %v", err)
	}
	if echoFrame.Frame != "data" || echoFrame.DataB64 == nil {
		t.Fatalf("expected data frame with data_b64 after send, got %+v", echoFrame)
	}
	echoBytes, err := base64.StdEncoding.DecodeString(*echoFrame.DataB64)
	if err != nil {
		t.Fatalf("decode echo data_b64: %v", err)
	}
	if got := string(echoBytes); got != "echo hi\r\n$ " {
		t.Fatalf("expected CR to echo as CRLF + prompt, got %q", got)
	}

	// Disconnect leaves Desk idle with Demo=false.
	d.Disconnect()
	if after := d.State(); after.Phase != "idle" || after.Demo {
		t.Fatalf("expected idle non-demo state after Disconnect, got %+v", after)
	}
}

// TestDemoModeDismissAsk verifies Desk.ChatDismissAsk works end-to-end against
// the offline demo transport (ask_dismiss capability advertised) and clears the
// pending question.
func TestDemoModeDismissAsk(t *testing.T) {
	d := newDesk(t.TempDir())
	t.Cleanup(d.Disconnect)

	boardCh := make(chan BoardUpdate, 8)
	d.mu.Lock()
	d.onBoard = func(b BoardUpdate) {
		select {
		case boardCh <- b:
		default:
		}
	}
	d.mu.Unlock()

	d.ConnectDemo()
	select {
	case <-boardCh:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for demo board")
	}

	if _, err := d.OpenAgentView(AgentTarget{MachineID: demoMachineID, Session: demoSession, PaneID: "demo:p1"}, "tok-demo-dismiss"); err != nil {
		t.Fatalf("OpenAgentView(demo:p1): %v", err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	dismissReply, err := d.ChatDismissAsk(ctx, "tok-demo-dismiss", "demo-q1")
	if err != nil {
		t.Fatalf("ChatDismissAsk: %v", err)
	}
	if !dismissReply.Dismissed || dismissReply.Code != "" {
		t.Fatalf("expected ChatDismissAsk to succeed, got %+v", dismissReply)
	}

	d.mu.Lock()
	ec := d.link.watch.client
	d.mu.Unlock()
	trDismissed, err := ec.AgentTranscript(ctx, herdrapi.AgentTranscriptParams{Target: "demo:p1"})
	if err != nil {
		t.Fatalf("AgentTranscript after dismiss: %v", err)
	}
	var page struct {
		PendingAsk json.RawMessage `json:"pending_ask"`
	}
	if err := json.Unmarshal(trDismissed.Raw, &page); err != nil {
		t.Fatalf("unmarshal transcript page: %v", err)
	}
	if len(page.PendingAsk) > 0 && string(page.PendingAsk) != "null" {
		t.Fatalf("expected pending_ask to clear after ChatDismissAsk, got %s", page.PendingAsk)
	}
}

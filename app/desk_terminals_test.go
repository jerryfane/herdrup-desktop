package main

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/jerryfane/herdrup-desktop/internal/fakeherdr"
	"github.com/jerryfane/herdrup-desktop/internal/herdr"
	"github.com/jerryfane/herdrup-desktop/internal/herdrapi"
)

func TestTerminalsListsOnlyPlainShellsInServerOrderWithLabelFallback(t *testing.T) {
	d, _ := federatedDesk(t, func(server *fakeherdr.Server) {
		previous := server.Handle
		server.Handle = func(method string, raw json.RawMessage) (any, *fakeherdr.APIError) {
			if method == "pane.list" {
				return map[string]any{
					"type": "pane_list",
					"panes": []any{
						map[string]any{"pane_id": "p-shell-2", "terminal_id": "t2", "workspace_id": "w1", "tab_id": "tab1", "label": "Build logs", "agent_status": "unknown", "focused": false, "revision": 1},
						map[string]any{"pane_id": "p-agent", "terminal_id": "t-agent", "workspace_id": "w1", "tab_id": "tab1", "label": "Claude", "agent": "claude", "agent_status": "idle", "focused": false, "revision": 1},
						map[string]any{"pane_id": "p-session", "terminal_id": "t-sess", "workspace_id": "w1", "tab_id": "tab1", "label": "Session only", "agent_session": map[string]any{"agent": "codex", "kind": "id", "source": "cli", "value": "abc"}, "agent_status": "idle", "focused": false, "revision": 1},
						map[string]any{"pane_id": "p-shell-1", "terminal_id": "t1", "workspace_id": "w2", "tab_id": "tab2", "agent_status": "unknown", "focused": true, "revision": 2},
						map[string]any{"pane_id": "p-shell-blank", "terminal_id": "t3", "workspace_id": "w2", "tab_id": "tab3", "label": "   ", "agent_status": "unknown", "focused": false, "revision": 3},
					},
				}, nil
			}
			return previous(method, raw)
		}
	})
	t.Cleanup(d.Disconnect)

	board := d.Board()
	got, err := d.Terminals(context.Background(), board.MachineID, board.Session)
	if err != nil {
		t.Fatal(err)
	}
	want := []TerminalPane{
		{PaneID: "p-shell-2", Label: "Build logs"},
		{PaneID: "p-shell-1", Label: "Terminal"},
		{PaneID: "p-shell-blank", Label: "Terminal"},
	}
	if !got.Supported {
		t.Fatalf("expected supported=true, got %+v", got)
	}
	if len(got.Panes) != len(want) {
		t.Fatalf("got %d terminals %+v, want %d %+v", len(got.Panes), got.Panes, len(want), want)
	}
	for i := range want {
		if got.Panes[i] != want[i] {
			t.Fatalf("terminal[%d] = %+v, want %+v", i, got.Panes[i], want[i])
		}
	}

	// Any listed plain-shell pane can be opened without local registration.
	target := AgentTarget{MachineID: board.MachineID, Session: board.Session, PaneID: "p-shell-1"}
	view, err := d.OpenTerminalView(context.Background(), target, "shell")
	if err != nil {
		t.Fatalf("open listed shell: %v", err)
	}
	if view.Name != "Terminal" || view.Heading != "Terminal" || view.PaneID != "p-shell-1" {
		t.Fatalf("unexpected view: %+v", view)
	}
	// #531: the page reads topicSessions' length; null kept the terminal from opening.
	if raw, _ := json.Marshal(view); !strings.Contains(string(raw), `"topicSessions":[]`) {
		t.Fatalf("a terminal's view must carry an empty topic list: %s", raw)
	}

	// Agent panes and unknown panes cannot be opened as plain terminals.
	for _, bad := range []string{"p-agent", "p-session", "no-such-pane"} {
		if _, err := d.OpenTerminalView(context.Background(), AgentTarget{MachineID: board.MachineID, Session: board.Session, PaneID: bad}, "bad"); err == nil {
			t.Fatalf("opened non-terminal pane %q", bad)
		}
	}
}

func TestTerminalsHidesListWhenPaneListUnsupported(t *testing.T) {
	d, _ := federatedDesk(t, func(server *fakeherdr.Server) {
		previous := server.Handle
		server.Handle = func(method string, raw json.RawMessage) (any, *fakeherdr.APIError) {
			if method == "pane.list" {
				return nil, &fakeherdr.APIError{Code: "unknown_method", Message: "unknown method pane.list"}
			}
			return previous(method, raw)
		}
	})
	t.Cleanup(d.Disconnect)

	board := d.Board()
	got, err := d.Terminals(context.Background(), board.MachineID, board.Session)
	if err != nil {
		t.Fatalf("unsupported pane.list returned error: %v", err)
	}
	if got.Supported || len(got.Panes) != 0 {
		t.Fatalf("expected unsupported empty list on unsupported server, got %+v", got)
	}
}

func TestCreateTerminalUsesLowestFreeServerLabelAndKeepsPaneOnRenameFailure(t *testing.T) {
	var renames []string
	failRename := false
	panes := []map[string]any{
		{"pane_id": "p1", "terminal_id": "t1", "workspace_id": "w1", "tab_id": "tab1", "label": "Terminal 1", "agent_status": "unknown", "focused": false, "revision": 1},
		{"pane_id": "p3", "terminal_id": "t3", "workspace_id": "w1", "tab_id": "tab1", "label": "Terminal 3", "agent": "claude", "agent_status": "idle", "focused": false, "revision": 1},
	}
	nextID := 10
	d, _ := federatedDesk(t, func(server *fakeherdr.Server) {
		previous := server.Handle
		server.Handle = func(method string, raw json.RawMessage) (any, *fakeherdr.APIError) {
			switch method {
			case "pane.split":
				nextID++
				id := "p-new-" + string(rune('0'+nextID-10))
				pane := map[string]any{"pane_id": id, "terminal_id": id, "workspace_id": "w1", "tab_id": "tab1", "agent_status": "unknown", "focused": true, "revision": 1}
				panes = append(panes, pane)
				return map[string]any{"type": "pane_info", "pane": pane}, nil
			case "pane.list":
				out := make([]any, len(panes))
				for i, p := range panes {
					out[i] = p
				}
				return map[string]any{"type": "pane_list", "panes": out}, nil
			case "pane.rename":
				var p struct {
					PaneID string `json:"pane_id"`
					Label  string `json:"label"`
				}
				_ = json.Unmarshal(raw, &p)
				renames = append(renames, p.PaneID+"="+p.Label)
				if failRename {
					return nil, &fakeherdr.APIError{Code: "permission_denied", Message: "rename refused"}
				}
				for _, pane := range panes {
					if pane["pane_id"] == p.PaneID {
						pane["label"] = p.Label
						return map[string]any{"type": "pane_info", "pane": pane}, nil
					}
				}
				return nil, &fakeherdr.APIError{Code: "not_found", Message: "missing"}
			}
			return previous(method, raw)
		}
	})
	t.Cleanup(d.Disconnect)

	board := d.Board()
	if err := d.OpenCreation(board.MachineID, board.Session, "c1"); err != nil {
		t.Fatal(err)
	}
	r1, err := d.CreateTerminal(context.Background(), "c1", "")
	if err != nil || r1.Phase != "started" || r1.Terminal == nil {
		t.Fatalf("create 1: %+v %v", r1, err)
	}
	if r1.Terminal.Label != "Terminal 2" {
		t.Fatalf("expected lowest free label Terminal 2, got %q (renames=%v)", r1.Terminal.Label, renames)
	}
	d.CloseCreation("c1")

	// Next create should pick Terminal 4 (1, 2, 3 are taken; 3 is on an agent pane).
	// When rename fails, the pane is kept and displays as "Terminal".
	failRename = true
	if err := d.OpenCreation(board.MachineID, board.Session, "c2"); err != nil {
		t.Fatal(err)
	}
	r2, err := d.CreateTerminal(context.Background(), "c2", "")
	if err != nil || r2.Phase != "started" || r2.Terminal == nil {
		t.Fatalf("create 2: %+v %v", r2, err)
	}
	if r2.Terminal.Label != "Terminal" {
		t.Fatalf("expected fallback label Terminal on rename failure, got %q", r2.Terminal.Label)
	}
	if len(renames) != 2 || !strings.HasSuffix(renames[1], "=Terminal 4") {
		t.Fatalf("expected rename attempt to Terminal 4, got %v", renames)
	}
}

func TestLegacyTerminalsMigrationRenamesOnlyEmptyLabelLivePanesThenDropsStore(t *testing.T) {
	var renames []string
	panes := []map[string]any{
		{"pane_id": "p-empty", "terminal_id": "t1", "workspace_id": "w1", "tab_id": "tab1", "agent_status": "unknown", "focused": false, "revision": 1},
		{"pane_id": "p-labeled", "terminal_id": "t2", "workspace_id": "w1", "tab_id": "tab1", "label": "Server Name", "agent_status": "unknown", "focused": false, "revision": 1},
		{"pane_id": "p-fail", "terminal_id": "t3", "workspace_id": "w1", "tab_id": "tab1", "agent_status": "unknown", "focused": false, "revision": 1},
	}
	d, _ := federatedDesk(t, func(server *fakeherdr.Server) {
		previous := server.Handle
		server.Handle = func(method string, raw json.RawMessage) (any, *fakeherdr.APIError) {
			switch method {
			case "pane.list":
				out := make([]any, len(panes))
				for i, p := range panes {
					out[i] = p
				}
				return map[string]any{"type": "pane_list", "panes": out}, nil
			case "pane.rename":
				var p struct {
					PaneID string `json:"pane_id"`
					Label  string `json:"label"`
				}
				_ = json.Unmarshal(raw, &p)
				renames = append(renames, p.PaneID+"="+p.Label)
				if p.PaneID == "p-fail" {
					return nil, &fakeherdr.APIError{Code: "permission_denied", Message: "cannot rename"}
				}
				for _, pane := range panes {
					if pane["pane_id"] == p.PaneID {
						pane["label"] = p.Label
						return map[string]any{"type": "pane_info", "pane": pane}, nil
					}
				}
				return nil, &fakeherdr.APIError{Code: "not_found", Message: "missing"}
			}
			return previous(method, raw)
		}
	})
	t.Cleanup(d.Disconnect)

	board := d.Board()
	scope := terminalScope(board.MachineID, board.Session)
	legacy := map[string][]legacySavedTerminal{
		scope: {
			{PaneID: "p-empty", Label: "Build logs"},
			{PaneID: "p-labeled", Label: "Old Local Name"},
			{PaneID: "p-gone", Label: "Dead Shell"},
			{PaneID: "p-fail", Label: "Failing Name"},
		},
	}
	raw, err := json.Marshal(legacy)
	if err != nil {
		t.Fatal(err)
	}
	legacyPath := filepath.Join(d.dir, "terminals.json")
	if err := os.WriteFile(legacyPath, raw, 0600); err != nil {
		t.Fatal(err)
	}

	got, err := d.Terminals(context.Background(), board.MachineID, board.Session)
	if err != nil {
		t.Fatal(err)
	}
	if len(renames) != 2 || renames[0] != "p-empty=Build logs" || renames[1] != "p-fail=Failing Name" {
		t.Fatalf("unexpected migration renames: %v", renames)
	}
	if len(got.Panes) != 3 || got.Panes[0].Label != "Build logs" || got.Panes[1].Label != "Server Name" || got.Panes[2].Label != "Terminal" {
		t.Fatalf("unexpected terminals after migration: %+v", got)
	}
	if _, err := os.Stat(legacyPath); !os.IsNotExist(err) {
		t.Fatalf("expected legacy terminals.json to be deleted, stat err=%v", err)
	}

	// Second call must not retry migration.
	if _, err := d.Terminals(context.Background(), board.MachineID, board.Session); err != nil {
		t.Fatal(err)
	}
	if len(renames) != 2 {
		t.Fatalf("migration retried on second load: %v", renames)
	}
}

func TestCreateTerminalRefusesWhenPaneListUnsupported(t *testing.T) {
	splitCalls := 0
	d, _ := federatedDesk(t, func(server *fakeherdr.Server) {
		previous := server.Handle
		server.Handle = func(method string, raw json.RawMessage) (any, *fakeherdr.APIError) {
			switch method {
			case "pane.list":
				return nil, &fakeherdr.APIError{Code: "unknown_method", Message: "unknown method pane.list"}
			case "pane.split":
				splitCalls++
				return map[string]any{"type": "pane_info", "pane": map[string]any{"pane_id": "p-orphan"}}, nil
			}
			return previous(method, raw)
		}
	})
	t.Cleanup(d.Disconnect)

	board := d.Board()
	if err := d.OpenCreation(board.MachineID, board.Session, "c-unsupported"); err != nil {
		t.Fatal(err)
	}
	res, err := d.CreateTerminal(context.Background(), "c-unsupported", "")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if res.Phase != "failed" {
		t.Fatalf("expected failed phase when pane.list unsupported, got %+v", res)
	}
	if splitCalls != 0 {
		t.Fatalf("expected 0 pane.split calls when pane.list unsupported, got %d", splitCalls)
	}
}

func TestRenameAndCloseTerminalRejectAgentPane(t *testing.T) {
	var mutated []string
	d, _ := federatedDesk(t, func(server *fakeherdr.Server) {
		previous := server.Handle
		server.Handle = func(method string, raw json.RawMessage) (any, *fakeherdr.APIError) {
			switch method {
			case "pane.list":
				return map[string]any{
					"type": "pane_list",
					"panes": []any{
						map[string]any{"pane_id": "p-shell", "label": "Shell", "agent_status": "unknown", "focused": false, "revision": 1},
						map[string]any{"pane_id": "p-agent", "label": "Claude", "agent": "claude", "agent_status": "idle", "focused": false, "revision": 1},
					},
				}, nil
			case "pane.rename":
				mutated = append(mutated, "rename")
				return map[string]any{"type": "pane_info", "pane": map[string]any{"pane_id": "p-agent"}}, nil
			case "pane.close":
				mutated = append(mutated, "close")
				return map[string]any{"type": "ok"}, nil
			}
			return previous(method, raw)
		}
	})
	t.Cleanup(d.Disconnect)

	board := d.Board()
	agentTarget := AgentTarget{MachineID: board.MachineID, Session: board.Session, PaneID: "p-agent"}
	if err := d.RenameTerminal(context.Background(), agentTarget, "Hijacked"); err == nil {
		t.Fatal("RenameTerminal accepted an agent pane")
	}
	if err := d.CloseTerminal(context.Background(), agentTarget); err == nil {
		t.Fatal("CloseTerminal accepted an agent pane")
	}
	if len(mutated) != 0 {
		t.Fatalf("agent pane received mutations %v", mutated)
	}
}

func TestLegacyTerminalsMigrationSkipsAgentPanes(t *testing.T) {
	var renames []string
	panes := []map[string]any{
		{"pane_id": "p-shell", "agent_status": "unknown", "focused": false, "revision": 1},
		{"pane_id": "p-agent", "agent": "claude", "agent_status": "idle", "focused": false, "revision": 1},
	}
	d, _ := federatedDesk(t, func(server *fakeherdr.Server) {
		previous := server.Handle
		server.Handle = func(method string, raw json.RawMessage) (any, *fakeherdr.APIError) {
			switch method {
			case "pane.list":
				out := make([]any, len(panes))
				for i, p := range panes {
					out[i] = p
				}
				return map[string]any{"type": "pane_list", "panes": out}, nil
			case "pane.rename":
				var p struct {
					PaneID string `json:"pane_id"`
					Label  string `json:"label"`
				}
				_ = json.Unmarshal(raw, &p)
				renames = append(renames, p.PaneID+"="+p.Label)
				return map[string]any{"type": "pane_info", "pane": map[string]any{"pane_id": p.PaneID, "label": p.Label}}, nil
			}
			return previous(method, raw)
		}
	})
	t.Cleanup(d.Disconnect)

	board := d.Board()
	scope := terminalScope(board.MachineID, board.Session)
	raw, err := json.Marshal(map[string][]legacySavedTerminal{
		scope: {
			{PaneID: "p-shell", Label: "Build logs"},
			{PaneID: "p-agent", Label: "Terminal 1"},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(d.dir, "terminals.json"), raw, 0600); err != nil {
		t.Fatal(err)
	}

	if _, err := d.Terminals(context.Background(), board.MachineID, board.Session); err != nil {
		t.Fatal(err)
	}
	if len(renames) != 1 || renames[0] != "p-shell=Build logs" {
		t.Fatalf("expected only plain shell to be migrated, got renames=%v", renames)
	}
}

func TestTerminalRenameCloseAndWriteAuthority(t *testing.T) {
	d, fixture, starts := creationDesk(t, false)
	result, err := d.CreateTerminal(context.Background(), "create", "")
	if err != nil || result.Phase != "started" || result.Terminal == nil {
		t.Fatalf("create: %+v %v", result, err)
	}
	board := d.Board()
	target := AgentTarget{MachineID: board.MachineID, Session: board.Session, PaneID: result.Terminal.PaneID}
	if err := d.RenameTerminal(context.Background(), target, "Build logs"); err != nil {
		t.Fatal(err)
	}
	if labels := creationState(t, fixture)["labels"].(map[string]string); labels[target.PaneID] != "Build logs" {
		t.Fatalf("pane name did not reach daemon: %+v", labels)
	}
	if starts.Load() != 0 {
		t.Fatal("plain terminal started an agent")
	}
	listed, err := d.Terminals(context.Background(), target.MachineID, target.Session)
	if err != nil || !listed.Supported || len(listed.Panes) != 1 || listed.Panes[0].Label != "Build logs" || listed.Panes[0].PaneID != target.PaneID {
		t.Fatalf("listed: %+v %v", listed, err)
	}
	if _, err := d.OpenTerminalView(context.Background(), target, "shell"); err != nil {
		t.Fatal(err)
	}
	if err := d.CloseTerminal(context.Background(), target); err != nil {
		t.Fatal(err)
	}
	if _, err := d.ChatPrompt(context.Background(), "shell", "must not reach closed pane"); err == nil {
		t.Fatal("closed terminal retained write authority")
	}
	after, err := d.Terminals(context.Background(), target.MachineID, target.Session)
	if err != nil || len(after.Panes) != 0 {
		t.Fatalf("closed pane still listed: %+v %v", after, err)
	}
}

func TestPlainTerminalWritesWithoutSubmittingAndSurfacesErrors(t *testing.T) {
	fixture := fakeherdr.NewCreation(nil)
	writes := make(chan string, 4)
	d, _ := federatedDesk(t, func(server *fakeherdr.Server) {
		previous := server.Handle
		server.Handle = func(method string, raw json.RawMessage) (any, *fakeherdr.APIError) {
			if method == "pane.send_text" {
				var p struct {
					Text string `json:"text"`
				}
				if err := json.Unmarshal(raw, &p); err != nil {
					panic(err)
				}
				writes <- p.Text
				return map[string]any{"type": "ok"}, nil
			}
			if method == "pane.close" {
				return map[string]any{"type": "pane_info"}, nil
			}
			if method == "pane.rename" {
				return nil, &fakeherdr.APIError{Code: "permission_denied", Message: "rename refused"}
			}
			if value, err, handled := fixture.Handle(method, raw); handled {
				return value, err
			}
			return previous(method, raw)
		}
	})
	t.Cleanup(d.Disconnect)
	board := d.Board()
	if err := d.OpenCreation(board.MachineID, board.Session, "terminal"); err != nil {
		t.Fatal(err)
	}
	result, err := d.CreateTerminal(context.Background(), "terminal", "")
	if err != nil || result.Terminal == nil {
		t.Fatalf("create: %+v %v", result, err)
	}
	if result.Terminal.Label != "Terminal" {
		t.Fatalf("expected fallback label on refused rename during create, got %q", result.Terminal.Label)
	}
	target := AgentTarget{MachineID: board.MachineID, Session: board.Session, PaneID: result.Terminal.PaneID}
	if _, err := d.OpenTerminalView(context.Background(), target, "shell"); err != nil {
		t.Fatal(err)
	}
	if err := d.RenameTerminal(context.Background(), target, "Not saved"); err == nil {
		t.Fatal("rename refusal was hidden")
	}
	unchanged, err := d.Terminals(context.Background(), target.MachineID, target.Session)
	if err != nil || len(unchanged.Panes) != 1 || unchanged.Panes[0].Label != "Terminal" {
		t.Fatalf("refused rename changed label: %+v %v", unchanged, err)
	}
	receipt, err := d.ChatPrompt(context.Background(), "shell", "printf hello")
	if err != nil || !strings.Contains(receipt, `"delivery":"written"`) {
		t.Fatalf("write: %s %v", receipt, err)
	}
	select {
	case text := <-writes:
		if text != "printf hello" {
			t.Fatalf("shell input was submitted or altered: %q", text)
		}
	default:
		t.Fatal("terminal received no text")
	}
	if err := d.CloseTerminal(context.Background(), target); err == nil {
		t.Fatal("unexpected close reply accepted")
	}
	stillThere, err := d.Terminals(context.Background(), target.MachineID, target.Session)
	if err != nil || len(stillThere.Panes) != 1 || stillThere.Panes[0].PaneID != target.PaneID {
		t.Fatalf("failed close dropped pane from server list: %+v %v", stillThere, err)
	}
}

func TestTerminalCreationRejectsClosedScope(t *testing.T) {
	d, fixture, _ := creationDesk(t, false)
	d.CloseCreation("create")
	if _, err := d.CreateTerminal(context.Background(), "create", ""); err == nil {
		t.Fatal("closed scope created terminal")
	}
	if state := creationState(t, fixture); strings.Contains(state["calls"].(string), "pane.split") {
		t.Fatalf("closed scope reached daemon: %+v", state)
	}
}

func TestToolTerminalsCoexistWithPrimaryView(t *testing.T) {
	d, _, _ := creationDesk(t, false)
	board := d.Board()
	r1, err := d.CreateTerminal(context.Background(), "create", "")
	if err != nil || r1.Phase != "started" || r1.Terminal == nil {
		t.Fatalf("create 1: %+v %v", r1, err)
	}
	d.CloseCreation("create")
	if err := d.OpenCreation(board.MachineID, board.Session, "create2"); err != nil {
		t.Fatalf("open creation 2: %v", err)
	}
	r2, err := d.CreateTerminal(context.Background(), "create2", "")
	if err != nil || r2.Phase != "started" || r2.Terminal == nil {
		t.Fatalf("create 2: %+v %v", r2, err)
	}
	d.CloseCreation("create2")

	primaryTarget := AgentTarget{MachineID: board.MachineID, Session: board.Session, PaneID: r1.Terminal.PaneID}
	if _, err := d.OpenTerminalView(context.Background(), primaryTarget, "primary-view"); err != nil {
		t.Fatalf("open primary: %v", err)
	}

	t1Target := AgentTarget{MachineID: board.MachineID, Session: board.Session, PaneID: r1.Terminal.PaneID}
	t2Target := AgentTarget{MachineID: board.MachineID, Session: board.Session, PaneID: r2.Terminal.PaneID}
	toolTok1 := toolTerminalTokenPrefix + "one"
	toolTok2 := toolTerminalTokenPrefix + "two"

	v1, err := d.OpenTerminalView(context.Background(), t1Target, toolTok1)
	if err != nil || v1.PaneID != r1.Terminal.PaneID {
		t.Fatalf("open tool 1: %+v %v", v1, err)
	}
	v2, err := d.OpenTerminalView(context.Background(), t2Target, toolTok2)
	if err != nil || v2.PaneID != r2.Terminal.PaneID {
		t.Fatalf("open tool 2: %+v %v", v2, err)
	}

	if _, err := d.agentView("primary-view"); err != nil {
		t.Fatalf("primary view was replaced by tool terminals: %v", err)
	}
	tv1, err := d.terminalView(toolTok1)
	if err != nil || tv1.PaneID != r1.Terminal.PaneID {
		t.Fatalf("terminalView 1: %v %+v", err, tv1)
	}
	tv2, err := d.terminalView(toolTok2)
	if err != nil || tv2.PaneID != r2.Terminal.PaneID {
		t.Fatalf("terminalView 2: %v %+v", err, tv2)
	}

	d.CloseAgentView(toolTok1)
	if _, err := d.terminalView(toolTok1); err == nil {
		t.Fatal("closed tool 1 still resolved")
	}
	if _, err := d.terminalView(toolTok2); err != nil {
		t.Fatalf("closing tool 1 broke tool 2: %v", err)
	}
	if _, err := d.agentView("primary-view"); err != nil {
		t.Fatalf("closing tool 1 broke primary view: %v", err)
	}

	d.CloseAgentView("primary-view")
	if _, err := d.terminalView(toolTok2); err == nil {
		t.Fatal("tool 2 survived primary view close")
	}
}

func TestTerminalPaneCwdAndAgentScopeDirs(t *testing.T) {
	strPtr := func(s string) *string { return &s }

	p1 := terminalPaneFromInfo(herdrapi.PaneInfo{PaneID: "p1", Cwd: strPtr("/a/b"), ForegroundCwd: strPtr("/a/b/sub")})
	if p1.Cwd != "/a/b" || p1.ForegroundCwd != "/a/b/sub" {
		t.Fatalf("expected both cwd and foregroundCwd preserved, got cwd=%q fg=%q", p1.Cwd, p1.ForegroundCwd)
	}
	p2 := terminalPaneFromInfo(herdrapi.PaneInfo{PaneID: "p2", Cwd: strPtr(" /a/b ")})
	if p2.Cwd != "/a/b" || p2.ForegroundCwd != "" {
		t.Fatalf("expected trimmed cwd and empty foregroundCwd, got cwd=%q fg=%q", p2.Cwd, p2.ForegroundCwd)
	}
	p3 := terminalPaneFromInfo(herdrapi.PaneInfo{PaneID: "p3"})
	if p3.Cwd != "" || p3.ForegroundCwd != "" {
		t.Fatalf("expected empty cwds when omitted, got cwd=%q fg=%q", p3.Cwd, p3.ForegroundCwd)
	}

	agents := []herdrapi.AgentInfo{
		{PaneID: "a1", Name: strPtr("alpha"), Cwd: strPtr("/work/alpha")},
		{PaneID: "a2", Name: strPtr("beta"), Cwd: strPtr("/work/beta")},
		{PaneID: "a3", Name: strPtr("gamma"), Cwd: strPtr("/work/alpha")},
		{PaneID: "a4", Name: strPtr("other"), Cwd: strPtr("/work/other")},
		{PaneID: "peer/a5", Name: strPtr("delta"), Cwd: strPtr("/work/peer"), MachineID: strPtr("peer-host")},
		{PaneID: "peer/a6", Name: strPtr("beta"), Cwd: strPtr("/work/peer-beta"), MachineID: strPtr("peer-host")},
	}
	groups := &herdr.Groups{
		Folders: []herdrapi.AgentGroupFolder{
			{ID: "f1", Name: "Team", Members: []string{"alpha", "beta", "gamma", "delta"}},
		},
	}
	got := agentScopeDirs(agents[0], agents, groups)
	want := []string{"/work/alpha", "/work/beta"}
	if len(got) != len(want) || got[0] != want[0] || got[1] != want[1] {
		t.Fatalf("agentScopeDirs = %v, want %v", got, want)
	}
	// A federated agent never mixes local folder siblings into its scope dirs.
	peerGot := agentScopeDirs(agents[4], agents, groups)
	if len(peerGot) != 1 || peerGot[0] != "/work/peer" {
		t.Fatalf("peer agentScopeDirs = %v, want [/work/peer]", peerGot)
	}
}

func TestSyncInteractionScopeDirsEmitsOnlyOnChange(t *testing.T) {
	strPtr := func(s string) *string { return &s }
	l := &link{
		agents: []herdrapi.AgentInfo{
			{PaneID: "a1", Name: strPtr("alpha"), Cwd: strPtr("/work/alpha")},
			{PaneID: "a2", Name: strPtr("beta"), Cwd: strPtr("/work/beta")},
			{PaneID: "peer/a3", Name: strPtr("gamma"), Cwd: strPtr("/work/peer"), MachineID: strPtr("peer-host")},
		},
	}
	d := &Desk{
		interaction: &interaction{
			AgentView: AgentView{
				Token:     "tok-1",
				PaneID:    "a1",
				ScopeDirs: []string{"/work/alpha"},
			},
			at: boardSession{link: l},
		},
	}

	// Same dirs (folder doc still nil) -> no change.
	d.syncInteractionScopeDirsLocked(l, nil)
	if got := d.interaction.ScopeDirs; len(got) != 1 || got[0] != "/work/alpha" {
		t.Fatalf("expected unchanged scopeDirs, got %v", got)
	}

	// Folder doc loads with same-machine sibling beta and federated peer gamma -> updates to [alpha, beta].
	doc := &herdr.Groups{
		Folders: []herdrapi.AgentGroupFolder{
			{ID: "f1", Name: "Team", Members: []string{"alpha", "beta", "gamma"}},
		},
	}
	d.syncInteractionScopeDirsLocked(l, doc)
	want := []string{"/work/alpha", "/work/beta"}
	if got := d.interaction.ScopeDirs; len(got) != len(want) || got[0] != want[0] || got[1] != want[1] {
		t.Fatalf("expected updated scopeDirs %v, got %v", want, got)
	}
}

func TestCreateTerminalPassesCwdAndSurfacesSplitRefusal(t *testing.T) {
	var splitParams []map[string]any
	d, _ := federatedDesk(t, func(server *fakeherdr.Server) {
		previous := server.Handle
		server.Handle = func(method string, raw json.RawMessage) (any, *fakeherdr.APIError) {
			switch method {
			case "pane.list":
				return map[string]any{"type": "pane_list", "panes": []any{}}, nil
			case "pane.split":
				var params map[string]any
				_ = json.Unmarshal(raw, &params)
				splitParams = append(splitParams, params)
				if params["cwd"] == "/missing/dir" {
					return nil, &fakeherdr.APIError{Code: "pane_split_failed", Message: "cwd does not exist: /missing/dir"}
				}
				pane := map[string]any{"pane_id": "p-new", "terminal_id": "t-new", "workspace_id": "w1", "tab_id": "tab1", "agent_status": "unknown", "focused": true, "revision": 1}
				if c, ok := params["cwd"]; ok {
					pane["cwd"] = c
				}
				return map[string]any{"type": "pane_info", "pane": pane}, nil
			case "pane.rename":
				return map[string]any{"type": "pane_info", "pane": map[string]any{"pane_id": "p-new", "label": "Terminal 1"}}, nil
			}
			return previous(method, raw)
		}
	})
	t.Cleanup(d.Disconnect)
	board := d.Board()

	// Passing a cwd forwards it to pane.split and preserves it on the returned terminal.
	if err := d.OpenCreation(board.MachineID, board.Session, "c-cwd"); err != nil {
		t.Fatal(err)
	}
	r1, err := d.CreateTerminal(context.Background(), "c-cwd", " /work/project ")
	if err != nil || r1.Phase != "started" || r1.Terminal == nil || r1.Terminal.Cwd != "/work/project" {
		t.Fatalf("create with cwd: %+v %v", r1, err)
	}
	if splitParams[0]["cwd"] != "/work/project" {
		t.Fatalf("expected pane.split cwd=/work/project, got %+v", splitParams[0])
	}
	d.CloseCreation("c-cwd")

	// Empty cwd (sidebar New terminal) omits cwd from pane.split.
	if err := d.OpenCreation(board.MachineID, board.Session, "c-empty"); err != nil {
		t.Fatal(err)
	}
	r2, err := d.CreateTerminal(context.Background(), "c-empty", "")
	if err != nil || r2.Phase != "started" {
		t.Fatalf("create without cwd: %+v %v", r2, err)
	}
	if _, hasCwd := splitParams[1]["cwd"]; hasCwd {
		t.Fatalf("expected pane.split without cwd, got %+v", splitParams[1])
	}
	d.CloseCreation("c-empty")

	// Refused missing folder returns failed phase with herdr's message.
	if err := d.OpenCreation(board.MachineID, board.Session, "c-bad"); err != nil {
		t.Fatal(err)
	}
	r3, err := d.CreateTerminal(context.Background(), "c-bad", "/missing/dir")
	if err != nil || r3.Phase != "failed" || !strings.Contains(r3.Message, "/missing/dir") {
		t.Fatalf("expected failed phase with refusal message, got %+v %v", r3, err)
	}
	d.CloseCreation("c-bad")
}

func TestMountInteractionLockedCopiesAgentViewUnderLock(t *testing.T) {
	strPtr := func(s string) *string { return &s }
	l := &link{
		agents: []herdrapi.AgentInfo{
			{PaneID: "a1", Name: strPtr("alpha"), Cwd: strPtr("/work/alpha")},
			{PaneID: "a2", Name: strPtr("beta"), Cwd: strPtr("/work/beta")},
		},
	}
	doc := &herdr.Groups{
		Folders: []herdrapi.AgentGroupFolder{
			{ID: "f1", Name: "Team", Members: []string{"alpha", "beta"}},
		},
	}
	d := &Desk{}
	done := make(chan struct{})
	d.interaction = &interaction{
		cancel: func() {
			// Concurrent scope-dir update right after mountInteractionLocked unlocks d.mu.
			go func() {
				defer close(done)
				d.mu.Lock()
				d.syncInteractionScopeDirsLocked(l, doc)
				d.mu.Unlock()
			}()
			// Give the goroutine a moment to mutate v.ScopeDirs before mount returns.
			<-done
		},
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	v := &interaction{
		AgentView: AgentView{
			Token:     "tok-new",
			PaneID:    "a1",
			ScopeDirs: []string{"/work/alpha"},
		},
		at:     boardSession{link: l},
		ctx:    ctx,
		cancel: cancel,
	}
	d.mu.Lock()
	got := d.mountInteractionLocked(v)
	if len(got.ScopeDirs) != 1 || got.ScopeDirs[0] != "/work/alpha" {
		t.Fatalf("mountInteractionLocked returned post-unlock ScopeDirs %v, want [/work/alpha]", got.ScopeDirs)
	}
}

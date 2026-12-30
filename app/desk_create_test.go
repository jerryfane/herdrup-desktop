package main

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jerryfane/herdrup-desktop/internal/fakeherdr"
)

func creationDesk(t *testing.T, uncertain bool) (*Desk, *fakeherdr.Creation, *atomic.Int32) {
	t.Helper()
	fixture := fakeherdr.NewCreation(nil)
	starts := &atomic.Int32{}
	d, _ := federatedDesk(t, func(server *fakeherdr.Server) {
		previous := server.Handle
		server.Handle = func(method string, raw json.RawMessage) (any, *fakeherdr.APIError) {
			if method == "agent.start" {
				starts.Add(1)
				if uncertain {
					return map[string]any{"type": "ok"}, nil
				}
			}
			if value, err, handled := fixture.Handle(method, raw); handled {
				return value, err
			}
			return previous(method, raw)
		}
	})
	board := d.Board()
	if err := d.OpenCreation(board.MachineID, board.Session, "create"); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { d.CloseCreation("create") })
	return d, fixture, starts
}

func creationState(t *testing.T, fixture *fakeherdr.Creation) map[string]any {
	t.Helper()
	value, err, _ := fixture.Handle("fixture.creation.state", json.RawMessage(`{}`))
	if err != nil {
		t.Fatal(err)
	}
	return value.(map[string]any)
}

func TestCreatedAgentOpensBeforeRosterRefreshWithoutInventingAgents(t *testing.T) {
	d, fixture, _ := creationDesk(t, false)
	result, err := d.CreateAgent(context.Background(), "create", "/home/ci/My Project", "omp", "", "")
	if err != nil || result.Phase != "started" || result.Name != "my-project" {
		t.Fatalf("creation: %+v %v", result, err)
	}
	board := d.Board()
	target := AgentTarget{MachineID: board.MachineID, Session: board.Session, PaneID: result.PaneID}
	view, err := d.OpenAgentView(target, "created")
	if err != nil || view.Name != "my-project" || view.Harness != "omp" {
		t.Fatalf("newly registered agent: %+v %v", view, err)
	}
	target.PaneID = "not-created"
	if _, err := d.OpenAgentView(target, "forged"); err == nil {
		t.Fatal("an arbitrary unlisted pane was accepted")
	}
	d.CloseCreation("create")
	target.PaneID = result.PaneID
	if _, err := d.OpenAgentView(target, "closed"); err == nil {
		t.Fatal("closed creation still authorized an absent roster entry")
	}
	state := creationState(t, fixture)
	if len(state["panes"].([]string)) != 1 {
		t.Fatalf("success closed the running pane: %+v", state)
	}
}

func TestANamedAgentStartsUnderItsNameAndLabelsItsPane(t *testing.T) {
	d, fixture, _ := creationDesk(t, false)
	result, err := d.CreateAgent(context.Background(), "create", "/home/ci/My Project", "omp", "", "  Board Pack ")
	if err != nil || result.Phase != "started" || result.Name != "board-pack" {
		t.Fatalf("creation: %+v %v", result, err)
	}
	board := d.Board()
	view, err := d.OpenAgentView(AgentTarget{MachineID: board.MachineID, Session: board.Session, PaneID: result.PaneID}, "named")
	if err != nil || view.Name != "board-pack" {
		t.Fatalf("named agent: %+v %v", view, err)
	}
	if labels := creationState(t, fixture)["labels"].(map[string]string); labels[result.PaneID] != "Board Pack" {
		t.Fatalf("pane label: %+v", labels)
	}
}

// #1389: the label is the pane's only; refused or unanswered, the agent runs and the dialog hears it.
func TestANamedAgentWhoseLabelFailsStartsAndSaysSo(t *testing.T) {
	previousWait := paneLabelWait
	paneLabelWait = 200 * time.Millisecond
	t.Cleanup(func() { paneLabelWait = previousWait })
	for _, held := range []bool{false, true} {
		t.Run(fmt.Sprintf("held=%v", held), func(t *testing.T) {
			fixture := fakeherdr.NewCreation(nil)
			release := make(chan struct{})
			d, _ := federatedDesk(t, func(server *fakeherdr.Server) {
				previous := server.Handle
				server.Handle = func(method string, raw json.RawMessage) (any, *fakeherdr.APIError) {
					if method == "pane.rename" {
						if held {
							<-release
						}
						return nil, &fakeherdr.APIError{Code: "invalid_label", Message: "label refused"}
					}
					if value, err, handled := fixture.Handle(method, raw); handled {
						return value, err
					}
					return previous(method, raw)
				}
			})
			t.Cleanup(func() { close(release) })
			board := d.Board()
			if err := d.OpenCreation(board.MachineID, board.Session, "create"); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { d.CloseCreation("create") })
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			result, err := d.CreateAgent(ctx, "create", "/home/ci/My Project", "omp", "", "Board Pack")
			if err != nil || result.Phase != "started" || result.PaneID == "" || result.Message != "Agent started, but its label was not confirmed" {
				t.Fatalf("creation: %+v %v", result, err)
			}
			if ctx.Err() != nil {
				t.Fatal("the start waited for the label past its own limit")
			}
		})
	}
}

func TestAnUnnamedAgentLeavesItsPaneUnlabelled(t *testing.T) {
	d, fixture, _ := creationDesk(t, false)
	result, err := d.CreateAgent(context.Background(), "create", "/home/ci/My Project", "omp", "", "   ")
	if err != nil || result.Phase != "started" || result.Name != "my-project" {
		t.Fatalf("creation: %+v %v", result, err)
	}
	if labels := creationState(t, fixture)["labels"].(map[string]string); len(labels) != 0 {
		t.Fatalf("an unnamed agent's pane was labelled: %+v", labels)
	}
}

// One input names the same agent from the desktop app and the web (and
// herdrup's AgentName): agentActionsModel.test.ts reads the same cases.
func TestAgentNamesNormalizeAsTheWebDoes(t *testing.T) {
	data, err := os.ReadFile("../test/fixtures/agent-names.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases [][2]string
	if err := json.Unmarshal(data, &cases); err != nil {
		t.Fatal(err)
	}
	for _, c := range cases {
		if got := normalizeAgentName(c[0]); got != c[1] {
			t.Errorf("normalizeAgentName(%q) = %q, want %q", c[0], got, c[1])
		}
	}
}

func TestAgentCreationCleansOnlyDefinitivelyRefusedPane(t *testing.T) {
	d, fixture, _ := creationDesk(t, false)
	result, err := d.CreateAgent(context.Background(), "create", "/reject", "claude", "", "")
	if err != nil || result.Phase != "failed" || !strings.Contains(result.Message, "another folder") {
		t.Fatalf("refusal: %+v %v", result, err)
	}
	if state := creationState(t, fixture); len(state["panes"].([]string)) != 0 {
		t.Fatalf("refused start left an empty pane: %+v", state)
	}
	result, err = d.CreateAgent(context.Background(), "create", "/home/ci/working", "claude", "", "")
	if err != nil || result.Phase != "started" {
		t.Fatalf("definitive failure could not be retried safely: %+v %v", result, err)
	}
}

func TestAgentCreationUncertainStartNeitherClosesNorRepeats(t *testing.T) {
	d, fixture, starts := creationDesk(t, true)
	result, err := d.CreateAgent(context.Background(), "create", "/home/ci/project", "claude", "", "")
	if err != nil || result.Phase != "uncertain" || result.PaneID == "" {
		t.Fatalf("uncertain start misreported: %+v %v", result, err)
	}
	if _, err := d.CreateAgent(context.Background(), "create", "/home/ci/project", "claude", "", ""); err == nil {
		t.Fatal("uncertain start offered an unsafe retry")
	}
	state := creationState(t, fixture)
	if starts.Load() != 1 || len(state["panes"].([]string)) != 1 || strings.Contains(state["calls"].(string), "pane.close") {
		t.Fatalf("uncertain start mutated twice or closed the pane: starts=%d %+v", starts.Load(), state)
	}
}

func TestAgentCreationRejectsClosedScopeBeforeCreatingPane(t *testing.T) {
	d, fixture, _ := creationDesk(t, false)
	d.CloseCreation("create")
	if _, err := d.CreateAgent(context.Background(), "create", "/home/ci/project", "claude", "", ""); err == nil {
		t.Fatal("closed dialog started a pane")
	}
	if state := creationState(t, fixture); len(state["panes"].([]string)) != 0 || strings.Contains(state["calls"].(string), "pane.split") {
		t.Fatalf("closed scope reached the daemon: %+v", state)
	}
}

func TestAgentCreationStartsUnderChosenAccount(t *testing.T) {
	fixture := fakeherdr.NewCreation(nil)
	var mu sync.Mutex
	var starts []map[string]any
	accounts := true
	d, _ := federatedDesk(t, func(server *fakeherdr.Server) {
		previous := server.Handle
		server.Handle = func(method string, raw json.RawMessage) (any, *fakeherdr.APIError) {
			mu.Lock()
			switch method {
			case "accounts.list":
				if !accounts {
					mu.Unlock()
					return nil, &fakeherdr.APIError{Code: "unknown_method", Message: method}
				}
				mu.Unlock()
				return map[string]any{"type": "accounts_list", "accounts": []any{map[string]any{"id": "claude-work", "kind": "claude", "label": "work", "config_dir": "/home/ci/.claude", "active": true}}}, nil
			case "agent.start":
				var params map[string]any
				_ = json.Unmarshal(raw, &params)
				starts = append(starts, params)
			}
			mu.Unlock()
			if value, err, handled := fixture.Handle(method, raw); handled {
				return value, err
			}
			return previous(method, raw)
		}
	})
	board := d.Board()
	open := func(token string) {
		if err := d.OpenCreation(board.MachineID, board.Session, token); err != nil {
			t.Fatal(err)
		}
	}
	open("first")
	listed, err := d.CreationAccounts(context.Background(), "first")
	if err != nil || !strings.Contains(listed, `"id":"claude-work"`) {
		t.Fatalf("creation accounts: %s %v", listed, err)
	}
	result, err := d.CreateAgent(context.Background(), "first", "/home/ci/work", "claude", " claude-work ", "")
	if err != nil || result.Phase != "started" {
		t.Fatalf("account start: %+v %v", result, err)
	}
	d.CloseCreation("first")
	open("second")
	mu.Lock()
	accounts = false
	mu.Unlock()
	if listed, err := d.CreationAccounts(context.Background(), "second"); err != nil || listed != `{"accounts":[]}` {
		t.Fatalf("host without accounts.list: %s %v", listed, err)
	}
	if result, err := d.CreateAgent(context.Background(), "second", "/home/ci/default", "codex", "", ""); err != nil || result.Phase != "started" {
		t.Fatalf("default start: %+v %v", result, err)
	}
	d.CloseCreation("second")
	var sent []any
	mu.Lock()
	for _, start := range starts {
		sent = append(sent, start["account"])
	}
	mu.Unlock()
	// Each start is tried twice: the fixture shell is still initializing first.
	if len(sent) != 4 || sent[0] != "claude-work" || sent[1] != "claude-work" || sent[2] != nil || sent[3] != nil {
		t.Fatalf("account on the wire: %v", sent)
	}
}

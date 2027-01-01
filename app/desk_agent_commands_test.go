package main

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/jerryfane/herdrup-desktop/internal/fakeherdr"
)

// A host that serves "/" commands: the view says so, the list and a run reach
// herdr for that pane, and a refusal keeps herdr's code. A host without them
// is never asked.
func TestAgentCommands(t *testing.T) {
	for _, capable := range []bool{true, false} {
		asked := make(chan string, 8)
		d, _ := federatedDesk(t, func(s *fakeherdr.Server) {
			original := s.Handle
			s.Handle = func(method string, raw json.RawMessage) (any, *fakeherdr.APIError) {
				var p struct{ Target, Command string }
				switch method {
				case "ping":
					return map[string]any{"type": "pong", "version": "0.9.6", "protocol": 22, "capabilities": map[string]bool{
						"api_bridge_multi": true, "events_v2": true, "agent_transcript": true, "agent_commands": capable,
					}}, nil
				case "agent.commands.list":
					_ = json.Unmarshal(raw, &p)
					asked <- p.Target
					return map[string]any{
						"type":     "agent_commands",
						"commands": []any{map[string]any{"name": "compact", "kind": "run", "interrupts": true, "options": []any{map[string]any{"name": "remote"}}}},
						"models":   []any{map[string]any{"id": "anthropic/claude-opus-5-6", "name": "Opus 5.6", "provider": "anthropic", "provider_name": "Claude", "thinking": []string{"low", "high"}}},
						"current":  map[string]any{"model": "anthropic/claude-opus-5-6"}, "signed_in": true,
					}, nil
				case "agent.commands.run":
					_ = json.Unmarshal(raw, &p)
					asked <- p.Target
					if p.Command != "/effort high" {
						return nil, &fakeherdr.APIError{Code: "agent_not_ready", Message: "a question is open"}
					}
					return map[string]any{"type": "agent_command_run", "status": "done", "output": "Effort: high", "current": map[string]any{"thinking": "high"}}, nil
				}
				return original(method, raw)
			}
		})
		waitFor(t, "a listed board", func() bool { b := d.Board(); return b != nil && b.ListedAt != "" })
		board := d.Board()
		view, err := d.OpenAgentView(AgentTarget{MachineID: board.MachineID, Session: board.Session, PaneID: "w1:p1"}, "commands-view")
		if err != nil {
			t.Fatal(err)
		}
		if view.AgentCommands != capable {
			t.Fatalf("AgentCommands = %v with capability %v", view.AgentCommands, capable)
		}
		list, err := d.AgentCommands(context.Background(), view.Token)
		if !capable {
			if err == nil || len(asked) != 0 {
				t.Fatalf("host without commands was asked (%d) or answered: %v", len(asked), err)
			}
			continue
		}
		if err != nil {
			t.Fatal(err)
		}
		if len(list.Commands) != 1 || !list.Commands[0].Interrupts || list.Commands[0].Options[0].Name != "remote" || list.Models[0].ProviderName != "Claude" || !list.SignedIn {
			t.Fatalf("list = %+v", list)
		}
		run, err := d.RunAgentCommand(context.Background(), view.Token, "/effort high")
		if err != nil || run.Status != "done" || run.Output != "Effort: high" || run.Current.Thinking != "high" {
			t.Fatalf("run = %+v, %v", run, err)
		}
		if _, err := d.RunAgentCommand(context.Background(), view.Token, "/compact"); err == nil || !strings.Contains(err.Error(), "agent_not_ready") {
			t.Fatalf("refused run = %v", err)
		}
		for len(asked) > 0 {
			if target := <-asked; target != "w1:p1" {
				t.Fatalf("target = %q", target)
			}
		}
	}
}

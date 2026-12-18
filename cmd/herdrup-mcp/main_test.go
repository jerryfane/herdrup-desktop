package main

import (
	"bytes"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/jerryfane/herdrup-desktop/internal/fakeherdr"
)

func TestCLIJoinSharesAndServeGuestOnly(t *testing.T) {
	dir := t.TempDir()

	relay, err := fakeherdr.NewGuestRelay()
	if err != nil {
		t.Fatal(err)
	}
	relay.TerminalID = "%12"
	relay.AgentName = "CLI Guest"
	relay.OwnerName = "Alice"
	relay.MachineLabel = "Alice Host"
	relay.GuestName = "Colleague"
	relay.MultiRequest = true
	relay.Handle = func(method string, _ json.RawMessage) (any, *fakeherdr.APIError) {
			if method == "agent.list" {
				return map[string]any{
					"type": "agent_list",
					"agents": []map[string]any{{
						"pane_id":       "%12",
						"terminal_id":   "%12",
						"workspace_id":  "w1",
						"tab_id":        "t1",
						"name":          "CLI Guest",
						"agent":         "omp",
						"agent_status":  "idle",
						"guest_running": true,
						"focused":       false,
						"revision":      1,
					}},
				}, nil
			}
			return nil, &fakeherdr.APIError{Code: "unknown_method", Message: method}
		}
	addr, err := relay.Listen("127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer relay.Close()

	// 1. shares before join -> empty list.
	var out, errBuf bytes.Buffer
	if err := run([]string{"--data-dir", dir, "shares", "--json"}, strings.NewReader(""), &out, &errBuf); err != nil {
		t.Fatalf("shares (empty): %v (%s)", err, errBuf.String())
	}
	if strings.TrimSpace(out.String()) != "[]" {
		t.Fatalf("expected [], got %q", out.String())
	}

	// 2. join <invite>
	out.Reset()
	errBuf.Reset()
	invite := relay.InviteLink(addr, time.Now().Add(time.Hour))
	if err := run([]string{"--data-dir", dir, "join", "--json", invite}, strings.NewReader(""), &out, &errBuf); err != nil {
		t.Fatalf("join: %v (%s)", err, errBuf.String())
	}
	var joined map[string]any
	if err := json.Unmarshal(out.Bytes(), &joined); err != nil {
		t.Fatalf("decode join output: %v (%s)", err, out.String())
	}
	if joined["owner"] != "Alice" || joined["machine_label"] != "Alice Host" {
		t.Fatalf("unexpected join result: %+v", joined)
	}

	// 3. shares after join -> 1 share.
	out.Reset()
	errBuf.Reset()
	if err := run([]string{"--data-dir", dir, "shares", "--json"}, strings.NewReader(""), &out, &errBuf); err != nil {
		t.Fatalf("shares: %v (%s)", err, errBuf.String())
	}
	var shares []map[string]any
	if err := json.Unmarshal(out.Bytes(), &shares); err != nil || len(shares) != 1 {
		t.Fatalf("unexpected shares output: %q (%v)", out.String(), err)
	}

	// 4. serve (default subcommand) handles initialize + list_agents.
	out.Reset()
	errBuf.Reset()
	stdin := `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05"}}` + "\n" +
		`{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"list_agents","arguments":{}}}` + "\n"
	if err := run([]string{"--data-dir", dir}, strings.NewReader(stdin), &out, &errBuf); err != nil {
		t.Fatalf("serve: %v (%s)", err, errBuf.String())
	}
	lines := strings.Split(strings.TrimSpace(out.String()), "\n")
	if len(lines) != 2 {
		t.Fatalf("got %d lines, want 2:\n%s", len(lines), out.String())
	}
	if !strings.Contains(lines[1], "CLI Guest") {
		t.Fatalf("list_agents response missing CLI Guest: %s", lines[1])
	}
}

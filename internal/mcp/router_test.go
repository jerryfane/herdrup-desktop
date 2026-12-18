package mcp

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/json"
	"encoding/pem"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jerryfane/herdrup-desktop/internal/bridge"
	"github.com/jerryfane/herdrup-desktop/internal/fakeherdr"
	"golang.org/x/crypto/ssh"
)

// callMCP runs a single JSON-RPC tools/call (or arbitrary method) through srv
// and returns the decoded response object.
func callMCP(t *testing.T, srv *Server, method string, params any) map[string]any {
	t.Helper()
	req := map[string]any{
		"jsonrpc": "2.0",
		"id":      1,
		"method":  method,
	}
	if params != nil {
		req["params"] = params
	}
	raw, err := json.Marshal(req)
	if err != nil {
		t.Fatal(err)
	}
	var out bytes.Buffer
	if err := srv.Serve(context.Background(), bytes.NewReader(append(raw, '\n')), &out); err != nil {
		t.Fatalf("Serve(%s): %v", method, err)
	}
	var resp map[string]any
	if err := json.Unmarshal(bytes.TrimSpace(out.Bytes()), &resp); err != nil {
		t.Fatalf("decode response for %s: %v (%s)", method, err, out.String())
	}
	return resp
}

func callTool(t *testing.T, srv *Server, name string, args any) (string, bool) {
	t.Helper()
	resp := callMCP(t, srv, "tools/call", map[string]any{
		"name":      name,
		"arguments": args,
	})
	if resp["error"] != nil {
		t.Fatalf("tools/call %s returned RPC error: %v", name, resp["error"])
	}
	res := resp["result"].(map[string]any)
	isErr, _ := res["isError"].(bool)
	content := res["content"].([]any)
	text := content[0].(map[string]any)["text"].(string)
	return text, isErr
}

// TestZeroMachinesAndZeroShares verifies herdrup-mcp starts, initializes, and
// serves list_agents cleanly with zero SSH machines and zero guest shares.
func TestZeroMachinesAndZeroShares(t *testing.T) {
	dir := t.TempDir()
	router := NewRouter(RouterOptions{DataDir: dir, PollInterval: 20 * time.Millisecond})
	defer router.Close()
	srv := NewServer(ServerInfo{Name: "herdrup-mcp", Version: "test"})
	router.RegisterTools(srv)

	initResp := callMCP(t, srv, "initialize", map[string]any{"protocolVersion": ProtocolVersion})
	if initResp["error"] != nil {
		t.Fatalf("initialize failed: %v", initResp["error"])
	}

	text, isErr := callTool(t, srv, "list_agents", map[string]any{})
	if isErr {
		t.Fatalf("list_agents returned error with no machines: %s", text)
	}
	var got ListAgentsResult
	if err := json.Unmarshal([]byte(text), &got); err != nil {
		t.Fatalf("decode list_agents: %v", err)
	}
	if len(got.Agents) != 0 || len(got.Errors) != 0 {
		t.Fatalf("expected empty agents and no errors, got %+v", got)
	}
}

// TestGuestOnlyEndToEnd exercises a guest-only user (ZERO saved SSH machines)
// against the fake guest relay:
//
//	join -> shares -> initialize -> list_agents -> read_agent -> send_message -> wait_for_reply
func TestGuestOnlyEndToEnd(t *testing.T) {
	dir := t.TempDir()

	var mu sync.Mutex
	status := "idle"
	pollCount := 0
	entries := []map[string]any{
		{"kind": "user", "id": "u1", "author": "guest", "text": "initial question", "ts_ms": 1000},
		{"kind": "reply", "id": "r1", "final": true, "text": "initial reply", "ts_ms": 1100},
	}
	var gotPrompt string

	relay, err := fakeherdr.NewGuestRelay()
	if err != nil {
		t.Fatal(err)
	}
	relay.TerminalID = "%42"
	relay.AgentName = "Shared Helper"
	relay.OwnerName = "Alice"
	relay.MachineLabel = "Alice Studio"
	relay.GuestName = "Bob"
	relay.MultiRequest = true
	relay.Handle = func(method string, params json.RawMessage) (any, *fakeherdr.APIError) {
			mu.Lock()
			defer mu.Unlock()
			switch method {
			case "agent.list":
				if status == "working" {
					pollCount++
					if pollCount >= 2 {
						status = "idle"
						entries = append(entries, map[string]any{
							"kind":  "reply",
							"id":    "r2",
							"final": true,
							"text":  "Done! Answered: " + gotPrompt,
							"ts_ms": 2000,
						})
					}
				}
				return map[string]any{
					"type": "agent_list",
					"agents": []map[string]any{{
						"pane_id":       "%42",
						"terminal_id":   "%42",
						"workspace_id":  "w1",
						"tab_id":        "t1",
						"name":          "Shared Helper",
						"agent":         "omp",
						"agent_status":  status,
						"guest_running": true,
						"focused":       false,
						"revision":      1,
					}},
				}, nil
			case "agent.transcript":
				return map[string]any{
					"type":       "agent_transcript",
					"pane_id":    "%42",
					"agent":      "omp",
					"session_id": "sess-1",
					"after":      "cur-2",
					"entries":    entries,
				}, nil
			case "agent.prompt":
				var p struct {
					Target string `json:"target"`
					Text   string `json:"text"`
				}
				_ = json.Unmarshal(params, &p)
				gotPrompt = p.Text
				status = "working"
				pollCount = 0
				entries = append(entries, map[string]any{
					"kind":   "user",
					"id":     "u2",
					"author": "guest",
					"text":   p.Text,
					"ts_ms":  1500,
				})
				return map[string]any{
					"type":     "agent_prompted",
					"delivery": "submitted",
				}, nil
			default:
				return nil, &fakeherdr.APIError{Code: "unknown_method", Message: method}
			}
		}
	addr, err := relay.Listen("127.0.0.1:0")
	if err != nil {
		t.Fatalf("relay.Listen: %v", err)
	}
	defer relay.Close()

	inviteLink := relay.InviteLink(addr, time.Now().Add(time.Hour))

	// 1. Join via CLI helper (no desktop app running, no machines.json).
	access, fp, err := JoinGuest(context.Background(), dir, inviteLink, JoinOptions{DeviceName: "bob-laptop"})
	if err != nil {
		t.Fatalf("JoinGuest: %v", err)
	}
	if access.OwnerName != "Alice" || access.MachineLabel != "Alice Studio" || fp == "" {
		t.Fatalf("unexpected joined access: %+v fp=%q", access, fp)
	}

	// 2. Verify shares list sees the saved share.
	shares, err := ListShares(dir)
	if err != nil || len(shares) != 1 || shares[0].ID() != access.ID() {
		t.Fatalf("ListShares = %+v, %v", shares, err)
	}

	// 3. Start MCP server with zero machines configured.
	router := NewRouter(RouterOptions{DataDir: dir, PollInterval: 20 * time.Millisecond})
	defer router.Close()
	srv := NewServer(ServerInfo{Name: "herdrup-mcp", Version: "test"})
	router.RegisterTools(srv)

	if resp := callMCP(t, srv, "initialize", map[string]any{"protocolVersion": ProtocolVersion}); resp["error"] != nil {
		t.Fatalf("initialize: %v", resp["error"])
	}

	// 4. list_agents returns the guest agent.
	listText, isErr := callTool(t, srv, "list_agents", map[string]any{})
	if isErr {
		t.Fatalf("list_agents error: %s", listText)
	}
	var listed ListAgentsResult
	if err := json.Unmarshal([]byte(listText), &listed); err != nil {
		t.Fatal(err)
	}
	if len(listed.Agents) != 1 {
		t.Fatalf("got %d agents, want 1: %+v", len(listed.Agents), listed)
	}
	ag := listed.Agents[0]
	if ag.Kind != "guest" || ag.Owner != "Alice" || !strings.HasPrefix(ag.Agent, "guest:") {
		t.Fatalf("unexpected guest agent summary: %+v", ag)
	}

	// 5. read_agent returns initial transcript.
	readText, isErr := callTool(t, srv, "read_agent", map[string]any{"agent": ag.Agent, "limit": 10})
	if isErr {
		t.Fatalf("read_agent error: %s", readText)
	}
	var readRes ReadAgentResult
	if err := json.Unmarshal([]byte(readText), &readRes); err != nil {
		t.Fatal(err)
	}
	if readRes.Source != "transcript" || len(readRes.Entries) != 2 || readRes.Entries[1].Text != "initial reply" {
		t.Fatalf("unexpected read_agent result: %+v", readRes)
	}

	// 6. send_message sends via guest.Transport + engine.Client.AgentPrompt.
	sendText, isErr := callTool(t, srv, "send_message", map[string]any{
		"agent":   ag.Agent,
		"message": "please check the build",
	})
	if isErr {
		t.Fatalf("send_message error: %s", sendText)
	}
	var sendRes SendMessageResult
	if err := json.Unmarshal([]byte(sendText), &sendRes); err != nil {
		t.Fatal(err)
	}
	if sendRes.Delivery != "submitted" {
		t.Fatalf("send_message delivery = %q, want submitted", sendRes.Delivery)
	}

	// 7. wait_for_reply blocks while working and returns the final reply once idle.
	waitText, isErr := callTool(t, srv, "wait_for_reply", map[string]any{
		"agent":           ag.Agent,
		"timeout_seconds": 10,
	})
	if isErr {
		t.Fatalf("wait_for_reply error: %s", waitText)
	}
	var waitRes WaitForReplyResult
	if err := json.Unmarshal([]byte(waitText), &waitRes); err != nil {
		t.Fatal(err)
	}
	if waitRes.TimedOut || waitRes.Status != "idle" || waitRes.Reply != "Done! Answered: Bob (via HerdrUp): please check the build" {
		t.Fatalf("unexpected wait_for_reply result: %+v", waitRes)
	}

	// Verify the relay actually received agent.prompt through the guest gate.
	foundPrompt := false
	for _, c := range relay.Calls() {
		if c.Method == "agent.prompt" {
			foundPrompt = true
		}
	}
	if !foundPrompt {
		t.Fatalf("relay did not record agent.prompt call: %+v", relay.Calls())
	}
}

// TestGuestSendRefusal verifies that when a guest share refuses sending (e.g.
// guest_forbidden / read-only scope), send_message returns that refusal as an
// error and never bypasses guest restrictions.
func TestGuestSendRefusal(t *testing.T) {
	dir := t.TempDir()

	relay, err := fakeherdr.NewGuestRelay()
	if err != nil {
		t.Fatal(err)
	}
	relay.TerminalID = "%7"
	relay.AgentName = "Read-Only Agent"
	relay.OwnerName = "Alice"
	relay.MachineLabel = "Alice Studio"
	relay.GuestName = "Bob"
	relay.MultiRequest = true
	relay.Handle = func(method string, _ json.RawMessage) (any, *fakeherdr.APIError) {
			switch method {
			case "agent.list":
				return map[string]any{
					"type": "agent_list",
					"agents": []map[string]any{{
						"pane_id":       "%7",
						"terminal_id":   "%7",
						"workspace_id":  "w1",
						"tab_id":        "t1",
						"name":          "Read-Only Agent",
						"agent":         "omp",
						"agent_status":  "idle",
						"guest_running": true,
						"focused":       false,
						"revision":      1,
					}},
				}, nil
			case "agent.prompt":
				return nil, &fakeherdr.APIError{Code: "guest_forbidden", Message: "this guest share does not allow sending prompts"}
			default:
				return nil, &fakeherdr.APIError{Code: "unknown_method", Message: method}
			}
		}
	addr, err := relay.Listen("127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer relay.Close()

	inviteLink := relay.InviteLink(addr, time.Now().Add(time.Hour))
	if _, _, err := JoinGuest(context.Background(), dir, inviteLink, JoinOptions{}); err != nil {
		t.Fatal(err)
	}

	router := NewRouter(RouterOptions{DataDir: dir, PollInterval: 20 * time.Millisecond})
	defer router.Close()
	srv := NewServer(ServerInfo{Name: "herdrup-mcp", Version: "test"})
	router.RegisterTools(srv)

	listText, isErr := callTool(t, srv, "list_agents", map[string]any{})
	if isErr {
		t.Fatalf("list_agents: %s", listText)
	}
	var listed ListAgentsResult
	_ = json.Unmarshal([]byte(listText), &listed)
	if len(listed.Agents) != 1 {
		t.Fatalf("expected 1 guest agent, got %+v", listed)
	}

	sendText, isErr := callTool(t, srv, "send_message", map[string]any{
		"agent":   listed.Agents[0].Agent,
		"message": "should be refused",
	})
	if !isErr {
		t.Fatalf("expected send_message to return refusal error, got success: %s", sendText)
	}
	if !strings.Contains(sendText, "does not allow sending") && !strings.Contains(sendText, "guest_forbidden") {
		t.Fatalf("expected refusal reason in error, got: %s", sendText)
	}
}

// TestOwnAndGuestRouting exercises both an own SSH machine (via fakeherdr.Server)
// and a guest share (via fakeherdr.GuestRelay) in the same MCP server.
func TestOwnAndGuestRouting(t *testing.T) {
	dir := t.TempDir()

	// --- Set up fake own SSH machine ---
	_, hostPriv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	hostSigner, err := ssh.NewSignerFromKey(hostPriv)
	if err != nil {
		t.Fatal(err)
	}
	clientPub, clientPriv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	sshClientPub, err := ssh.NewPublicKey(clientPub)
	if err != nil {
		t.Fatal(err)
	}
	pemBlock, err := ssh.MarshalPrivateKey(clientPriv, "")
	if err != nil {
		t.Fatal(err)
	}
	keyPath := filepath.Join(dir, "id_ed25519")
	if err := os.WriteFile(keyPath, pem.EncodeToMemory(pemBlock), 0o600); err != nil {
		t.Fatal(err)
	}

	var ownMu sync.Mutex
	ownReply := "own initial"
	ownSrv := &fakeherdr.Server{
		HostKey:    hostSigner,
		Authorized: sshClientPub,
		Handle: func(method string, params json.RawMessage) (any, *fakeherdr.APIError) {
			ownMu.Lock()
			defer ownMu.Unlock()
			switch method {
			case "ping":
				return map[string]any{
					"type":         "pong",
					"version":      "0.9.5",
					"protocol":     22,
					"capabilities": map[string]bool{"agent_transcript": true},
				}, nil
			case "agent.list":
				return map[string]any{
					"type": "agent_list",
					"agents": []map[string]any{{
						"pane_id":      "w1:p1",
						"terminal_id":  "%1",
						"workspace_id": "w1",
						"tab_id":       "t1",
						"name":         "Own Coder",
						"agent":        "omp",
						"agent_status": "idle",
						"cwd":          "/home/dev/project",
						"focused":      true,
						"revision":     1,
					}},
				}, nil
			case "agent.transcript":
				return map[string]any{
					"type":       "agent_transcript",
					"pane_id":    "w1:p1",
					"agent":      "omp",
					"session_id": "own-sess",
					"after":      "c1",
					"entries": []map[string]any{
						{"kind": "reply", "id": "r1", "final": true, "text": ownReply, "ts_ms": 100},
					},
				}, nil
			case "agent.prompt":
				var p struct {
					Text string `json:"text"`
				}
				_ = json.Unmarshal(params, &p)
				ownReply = "own got: " + p.Text
				return map[string]any{"type": "agent_prompted", "delivery": "submitted"}, nil
			default:
				return nil, &fakeherdr.APIError{Code: "unknown_method", Message: method}
			}
		},
	}
	ownAddr, err := ownSrv.Listen("127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ownSrv.Close()

	host, portStr, _ := net.SplitHostPort(ownAddr)
	port, _ := strconv.Atoi(portStr)
	if err := bridge.NewFilePinStore(filepath.Join(dir, "host-keys.json")).SetPin(ownAddr, bridge.Fingerprint(hostSigner.PublicKey())); err != nil {
		t.Fatal(err)
	}
	machinesJSON, _ := json.Marshal(machineStoreFile{
		Active: "dev@" + ownAddr,
		Machines: []SavedMachine{{
			Nickname: "Dev Box",
			Host:     host,
			Port:     port,
			User:     "dev",
			KeyPath:  keyPath,
		}},
	})
	if err := os.WriteFile(filepath.Join(dir, "machines.json"), machinesJSON, 0o600); err != nil {
		t.Fatal(err)
	}

	// --- Set up fake guest share ---
	var guestMu sync.Mutex
	guestReply := "guest initial"
	relay, err := fakeherdr.NewGuestRelay()
	if err != nil {
		t.Fatal(err)
	}
	relay.TerminalID = "%99"
	relay.AgentName = "Colleague Agent"
	relay.OwnerName = "Carol"
	relay.MachineLabel = "Carol Mac"
	relay.GuestName = "Dev"
	relay.MultiRequest = true
	relay.Handle = func(method string, params json.RawMessage) (any, *fakeherdr.APIError) {
			guestMu.Lock()
			defer guestMu.Unlock()
			switch method {
			case "agent.list":
				return map[string]any{
					"type": "agent_list",
					"agents": []map[string]any{{
						"pane_id":       "%99",
						"terminal_id":   "%99",
						"workspace_id":  "w1",
						"tab_id":        "t1",
						"name":          "Colleague Agent",
						"agent":         "omp",
						"agent_status":  "idle",
						"guest_running": true,
						"focused":       false,
						"revision":      1,
					}},
				}, nil
			case "agent.transcript":
				return map[string]any{
					"type":       "agent_transcript",
					"pane_id":    "%99",
					"agent":      "omp",
					"session_id": "g-sess",
					"after":      "g1",
					"entries": []map[string]any{
						{"kind": "reply", "id": "gr1", "final": true, "text": guestReply, "ts_ms": 200},
					},
				}, nil
			case "agent.prompt":
				var p struct {
					Text string `json:"text"`
				}
				_ = json.Unmarshal(params, &p)
				guestReply = "guest got: " + p.Text
				return map[string]any{"type": "agent_prompted", "delivery": "submitted"}, nil
			default:
				return nil, &fakeherdr.APIError{Code: "unknown_method", Message: method}
			}
		}
	relayAddr, err := relay.Listen("127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer relay.Close()
	if _, _, err := JoinGuest(context.Background(), dir, relay.InviteLink(relayAddr, time.Now().Add(time.Hour)), JoinOptions{}); err != nil {
		t.Fatal(err)
	}

	// --- Run MCP router over both ---
	router := NewRouter(RouterOptions{DataDir: dir, PollInterval: 20 * time.Millisecond})
	defer router.Close()
	srv := NewServer(ServerInfo{Name: "herdrup-mcp", Version: "test"})
	router.RegisterTools(srv)

	listText, isErr := callTool(t, srv, "list_agents", map[string]any{})
	if isErr {
		t.Fatalf("list_agents: %s", listText)
	}
	var listed ListAgentsResult
	if err := json.Unmarshal([]byte(listText), &listed); err != nil {
		t.Fatal(err)
	}
	if len(listed.Agents) != 2 || len(listed.Errors) != 0 {
		t.Fatalf("want 2 agents and 0 errors, got %+v", listed)
	}

	var ownID, guestID string
	for _, a := range listed.Agents {
		switch a.Kind {
		case "own":
			ownID = a.Agent
			if a.Machine != "Dev Box" || a.Cwd != "/home/dev/project" {
				t.Fatalf("unexpected own agent: %+v", a)
			}
		case "guest":
			guestID = a.Agent
			if a.Owner != "Carol" || a.Machine != "Carol Mac" {
				t.Fatalf("unexpected guest agent: %+v", a)
			}
		}
	}
	if ownID == "" || guestID == "" {
		t.Fatalf("missing own (%q) or guest (%q) agent", ownID, guestID)
	}

	// Send and wait on own agent.
	if txt, isErr := callTool(t, srv, "send_message", map[string]any{"agent": ownID, "message": "hello own"}); isErr {
		t.Fatalf("send own: %s", txt)
	}
	waitOwn, isErr := callTool(t, srv, "wait_for_reply", map[string]any{"agent": ownID, "timeout_seconds": 5})
	if isErr {
		t.Fatalf("wait own: %s", waitOwn)
	}
	var ownWaitRes WaitForReplyResult
	_ = json.Unmarshal([]byte(waitOwn), &ownWaitRes)
	if ownWaitRes.Reply != "own got: hello own" {
		t.Fatalf("own reply = %q", ownWaitRes.Reply)
	}

	// Send and wait on guest agent.
	if txt, isErr := callTool(t, srv, "send_message", map[string]any{"agent": guestID, "message": "hello guest"}); isErr {
		t.Fatalf("send guest: %s", txt)
	}
	waitGuest, isErr := callTool(t, srv, "wait_for_reply", map[string]any{"agent": guestID, "timeout_seconds": 5})
	if isErr {
		t.Fatalf("wait guest: %s", waitGuest)
	}
	var guestWaitRes WaitForReplyResult
	_ = json.Unmarshal([]byte(waitGuest), &guestWaitRes)
	if guestWaitRes.Reply != "guest got: Dev (via HerdrUp): hello guest" {
		t.Fatalf("guest reply = %q", guestWaitRes.Reply)
	}
}

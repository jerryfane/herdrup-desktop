package mcp

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jerryfane/herdrup-desktop/internal/account"
	"github.com/jerryfane/herdrup-desktop/internal/bridge"
	"github.com/jerryfane/herdrup-desktop/internal/fakeaccount"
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

// startOwnMachine serves srv over SSH and saves it in dir as the user's own
// machine. It returns the machine's ID.
func startOwnMachine(t *testing.T, dir string, srv *fakeherdr.Server) string {
	t.Helper()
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
	srv.HostKey, srv.Authorized = hostSigner, sshClientPub
	addr, err := srv.Listen("127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = srv.Close() })

	host, portStr, _ := net.SplitHostPort(addr)
	port, _ := strconv.Atoi(portStr)
	if err := bridge.NewFilePinStore(filepath.Join(dir, "host-keys.json")).SetPin(addr, bridge.Fingerprint(hostSigner.PublicKey())); err != nil {
		t.Fatal(err)
	}
	machinesJSON, _ := json.Marshal(machineStoreFile{
		Active: "dev@" + addr,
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
	return "dev@" + addr
}

// TestOwnAndGuestRouting exercises both an own SSH machine (via fakeherdr.Server)
// and a guest share (via fakeherdr.GuestRelay) in the same MCP server.
func TestOwnAndGuestRouting(t *testing.T) {
	dir := t.TempDir()

	// --- Set up fake own SSH machine ---
	var ownMu sync.Mutex
	ownReply := "own initial"
	ownSrv := &fakeherdr.Server{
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
	startOwnMachine(t, dir, ownSrv)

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

// ownMachineRouter serves one own machine whose agent answers handle's
// methods, with an MCP server that has already read from it once.
func ownMachineRouter(t *testing.T, handle func(srv *fakeherdr.Server, method string) (any, *fakeherdr.APIError)) (*fakeherdr.Server, *Router, *Server, string) {
	t.Helper()
	dir := t.TempDir()
	fake := &fakeherdr.Server{}
	fake.Handle = func(method string, _ json.RawMessage) (any, *fakeherdr.APIError) {
		if result, apiErr := handle(fake, method); result != nil || apiErr != nil {
			return result, apiErr
		}
		switch method {
		case "ping":
			return map[string]any{
				"type":         "pong",
				"version":      "0.9.5",
				"protocol":     22,
				"capabilities": map[string]bool{"agent_transcript": true},
			}, nil
		case "agent.list":
			return ownAgentWithStatus("idle"), nil
		case "agent.transcript":
			return map[string]any{
				"type":       "agent_transcript",
				"pane_id":    "w1:p1",
				"agent":      "omp",
				"session_id": "own-sess",
				"after":      "c1",
				"entries": []map[string]any{
					{"kind": "reply", "id": "r1", "final": true, "text": "all done", "ts_ms": 100},
				},
			}, nil
		case "agent.prompt":
			return map[string]any{"type": "agent_prompted", "delivery": "submitted"}, nil
		default:
			return nil, &fakeherdr.APIError{Code: "unknown_method", Message: method}
		}
	}
	id := startOwnMachine(t, dir, fake)
	router := NewRouter(RouterOptions{DataDir: dir, PollInterval: 20 * time.Millisecond})
	t.Cleanup(router.Close)
	srv := NewServer(ServerInfo{Name: "herdrup-mcp", Version: "test"})
	router.RegisterTools(srv)
	agent := formatOwnAgentID(id, "w1:p1")
	if text, isErr := callTool(t, srv, "read_agent", map[string]any{"agent": agent}); isErr {
		t.Fatalf("first read: %s", text)
	}
	return fake, router, srv, agent
}

func ownAgentWithStatus(status string) map[string]any {
	return map[string]any{
		"type": "agent_list",
		"agents": []map[string]any{{
			"pane_id":      "w1:p1",
			"terminal_id":  "%1",
			"workspace_id": "w1",
			"tab_id":       "t1",
			"name":         "Own Coder",
			"agent":        "omp",
			"agent_status": status,
			"focused":      true,
			"revision":     1,
		}},
	}
}

func noOverride(*fakeherdr.Server, string) (any, *fakeherdr.APIError) { return nil, nil }

// waitOwnEnded waits until the router's own connections have ended.
func waitOwnEnded(t *testing.T, router *Router) {
	t.Helper()
	router.mu.Lock()
	defer router.mu.Unlock()
	for id, c := range router.own {
		select {
		case <-c.client.Done():
		case <-time.After(10 * time.Second):
			t.Fatalf("connection to %s did not end", id)
		}
	}
}

func TestOwnMachineRedialsAfterDrop(t *testing.T) {
	for _, tool := range []struct {
		name string
		args map[string]any
	}{
		{"list_agents", map[string]any{}},
		{"read_agent", map[string]any{}},
		{"send_message", map[string]any{"message": "hello"}},
		{"wait_for_reply", map[string]any{"timeout_seconds": 10}},
	} {
		t.Run(tool.name, func(t *testing.T) {
			fake, router, srv, agent := ownMachineRouter(t, noOverride)
			fake.DropConns()
			waitOwnEnded(t, router)

			if tool.name != "list_agents" {
				tool.args["agent"] = agent
			}
			text, isErr := callTool(t, srv, tool.name, tool.args)
			if isErr || strings.Contains(text, `"errors"`) {
				t.Fatalf("%s after a dropped connection: %s", tool.name, text)
			}
			if got := fake.Conns(); got != 2 {
				t.Fatalf("connections = %d, want 2", got)
			}
		})
	}
}

// A connection that drops while wait_for_reply polls does not end the wait.
func TestWaitForReplySurvivesDrop(t *testing.T) {
	var mu sync.Mutex
	polls := 0
	_, _, srv, agent := ownMachineRouter(t, func(fake *fakeherdr.Server, method string) (any, *fakeherdr.APIError) {
		if method != "agent.list" {
			return nil, nil
		}
		mu.Lock()
		defer mu.Unlock()
		polls++
		switch polls {
		case 1:
			return ownAgentWithStatus("working"), nil
		case 2:
			fake.DropConns()
		}
		return ownAgentWithStatus("idle"), nil
	})

	text, isErr := callTool(t, srv, "wait_for_reply", map[string]any{"agent": agent, "timeout_seconds": 10})
	if isErr {
		t.Fatalf("wait_for_reply: %s", text)
	}
	var got WaitForReplyResult
	if err := json.Unmarshal([]byte(text), &got); err != nil {
		t.Fatal(err)
	}
	if got.Status != "idle" || got.Reply != "all done" || got.TimedOut {
		t.Fatalf("wait_for_reply = %+v", got)
	}
}

// waitForReply calls wait_for_reply and decodes its result.
func waitForReply(t *testing.T, srv *Server, agent string, seconds int) (got WaitForReplyResult, text string) {
	t.Helper()
	text, isErr := callTool(t, srv, "wait_for_reply", map[string]any{"agent": agent, "timeout_seconds": seconds})
	if isErr {
		t.Fatalf("wait_for_reply: %s", text)
	}
	if err := json.Unmarshal([]byte(text), &got); err != nil {
		t.Fatal(err)
	}
	return got, text
}

// A connection that drops during the final read, or a machine that is away
// for a moment, does not cost the caller the reply.
func TestWaitForReplyRidesOutAnOutage(t *testing.T) {
	for _, tc := range []struct {
		name, method string
		away         bool // no new connection for a while after the drop
	}{
		{"drop during the reply", "agent.transcript", false},
		{"away during a poll", "agent.list", true},
		{"away during the reply", "agent.transcript", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var mu sync.Mutex
			armed := false
			struck := make(chan struct{})
			fake, _, srv, agent := ownMachineRouter(t, func(fake *fakeherdr.Server, method string) (any, *fakeherdr.APIError) {
				mu.Lock()
				defer mu.Unlock()
				if armed && method == tc.method {
					armed = false
					if tc.away {
						_ = fake.Close()
					}
					fake.DropConns()
					close(struck)
				}
				return nil, nil
			})
			back := make(chan error, 1)
			go func() {
				<-struck
				if !tc.away {
					back <- nil
					return
				}
				time.Sleep(150 * time.Millisecond)
				_, err := fake.Listen(strings.TrimSuffix(strings.TrimPrefix(agent, "own:dev@"), ":w1:p1"))
				back <- err
			}()
			mu.Lock()
			armed = true
			mu.Unlock()

			got, text := waitForReply(t, srv, agent, 20)
			if err := <-back; err != nil {
				t.Fatal(err)
			}
			if got.Status != "idle" || got.Reply != "all done" || strings.Contains(text, "reply_error") || got.TimedOut {
				t.Fatalf("wait_for_reply = %s", text)
			}
		})
	}
}

// A machine that stays away ends the wait at its own time limit, with the
// last known status and why there is no reply.
func TestWaitForReplyTimesOutDuringAnOutage(t *testing.T) {
	_, _, srv, agent := ownMachineRouter(t, func(fake *fakeherdr.Server, method string) (any, *fakeherdr.APIError) {
		if method != "agent.list" {
			return nil, nil
		}
		// This poll is answered; the machine is gone before the next one.
		_ = fake.Close()
		time.AfterFunc(10*time.Millisecond, fake.DropConns)
		return ownAgentWithStatus("working"), nil
	})
	if got, text := waitForReply(t, srv, agent, 1); got.Status != "working" || !got.TimedOut || !strings.Contains(text, "reply_error") {
		t.Fatalf("wait_for_reply = %s; want a timeout that says why the reply is missing", text)
	}
}

// Waiting longer does not change what the machine itself answers.
func TestWaitForReplyEndsOnAnAnsweredError(t *testing.T) {
	t.Run("herdr error", func(t *testing.T) {
		_, _, srv, agent := ownMachineRouter(t, func(_ *fakeherdr.Server, method string) (any, *fakeherdr.APIError) {
			if method == "agent.list" {
				return nil, &fakeherdr.APIError{Code: "internal", Message: "list failed"}
			}
			return nil, nil
		})
		text, isErr := callTool(t, srv, "wait_for_reply", map[string]any{"agent": agent, "timeout_seconds": 5})
		if !isErr || !strings.Contains(text, "list failed") {
			t.Fatalf("wait_for_reply = %s; want herdr's error", text)
		}
	})
	t.Run("reply of another type", func(t *testing.T) {
		fake, _, srv, agent := ownMachineRouter(t, func(_ *fakeherdr.Server, method string) (any, *fakeherdr.APIError) {
			if method == "agent.list" {
				return map[string]any{"type": "something_else"}, nil
			}
			return nil, nil
		})
		text, isErr := callTool(t, srv, "wait_for_reply", map[string]any{"agent": agent, "timeout_seconds": 5})
		if !isErr || !strings.Contains(text, "something_else") {
			t.Fatalf("wait_for_reply = %s; want what herdr answered", text)
		}
		if got := fake.Conns(); got != 1 {
			t.Fatalf("connections = %d, want the first one kept", got)
		}
	})
	t.Run("changed host key", func(t *testing.T) {
		_, router, srv, agent := ownMachineRouter(t, func(fake *fakeherdr.Server, method string) (any, *fakeherdr.APIError) {
			if method == "agent.list" {
				fake.DropConns()
			}
			return nil, nil
		})
		addr := strings.TrimSuffix(strings.TrimPrefix(agent, "own:dev@"), ":w1:p1")
		if err := bridge.NewFilePinStore(filepath.Join(router.dataDir, "host-keys.json")).SetPin(addr, "another key"); err != nil {
			t.Fatal(err)
		}
		text, isErr := callTool(t, srv, "wait_for_reply", map[string]any{"agent": agent, "timeout_seconds": 5})
		if !isErr || !strings.Contains(text, "refusing to connect") {
			t.Fatalf("wait_for_reply = %s; want the host key refusal", text)
		}
	})
}

// A reply that could not be read is not an empty reply.
func TestWaitForReplyReportsAnUnreadableReply(t *testing.T) {
	var mu sync.Mutex
	broken := false
	_, _, srv, agent := ownMachineRouter(t, func(_ *fakeherdr.Server, method string) (any, *fakeherdr.APIError) {
		mu.Lock()
		defer mu.Unlock()
		if method == "agent.transcript" && broken {
			return nil, &fakeherdr.APIError{Code: "transcript_failed", Message: "transcript file is gone"}
		}
		return nil, nil
	})
	mu.Lock()
	broken = true
	mu.Unlock()

	text, isErr := callTool(t, srv, "wait_for_reply", map[string]any{"agent": agent, "timeout_seconds": 10})
	if isErr {
		t.Fatalf("wait_for_reply: %s", text)
	}
	var got map[string]any
	if err := json.Unmarshal([]byte(text), &got); err != nil {
		t.Fatal(err)
	}
	if reason, _ := got["reply_error"].(string); got["status"] != "idle" || !strings.Contains(reason, "transcript file is gone") {
		t.Fatalf("wait_for_reply = %s; want status idle and why the reply is missing", text)
	}
}

// max_chars never cuts through a character, which would arrive as U+FFFD.
func TestReadAgentCutsBetweenCharacters(t *testing.T) {
	long := strings.Repeat("é", 200) + "x" // 401 bytes: the last 256 start inside an é
	want := strings.Repeat("é", 127) + "x"
	for _, source := range []string{"transcript", "screen"} {
		t.Run(source, func(t *testing.T) {
			_, _, srv, agent := ownMachineRouter(t, func(_ *fakeherdr.Server, method string) (any, *fakeherdr.APIError) {
				switch {
				case method == "agent.transcript" && source == "screen":
					return nil, &fakeherdr.APIError{Code: "unsupported", Message: "no transcript"}
				case method == "agent.transcript":
					return map[string]any{
						"type": "agent_transcript", "pane_id": "w1:p1", "agent": "omp", "session_id": "own-sess", "after": "c1",
						"entries": []map[string]any{{"kind": "reply", "id": "r1", "final": true, "text": long, "ts_ms": 100}},
					}, nil
				case method == "agent.read":
					return map[string]any{"type": "pane_read", "read": map[string]any{
						"format": "text", "pane_id": "w1:p1", "revision": 1, "source": "recent", "tab_id": "t1",
						"text": long, "truncated": false, "workspace_id": "w1",
					}}, nil
				}
				return nil, nil
			})
			text, isErr := callTool(t, srv, "read_agent", map[string]any{"agent": agent, "max_chars": 256})
			if isErr {
				t.Fatalf("read_agent: %s", text)
			}
			var res ReadAgentResult
			if err := json.Unmarshal([]byte(text), &res); err != nil {
				t.Fatal(err)
			}
			got := res.Text
			if source == "transcript" && len(res.Entries) == 1 {
				got = res.Entries[0].Text
			}
			if res.Source != source || got != want || !res.Truncated {
				t.Fatalf("source %q, truncated %v, text %q; want %q", res.Source, res.Truncated, got, want)
			}
		})
	}
}

// A message whose answer was lost may have arrived, so it is reported as
// failed and never sent again. The next call works.
func TestSendMessageNotResentAfterLostAnswer(t *testing.T) {
	var mu sync.Mutex
	prompts := 0
	_, router, srv, agent := ownMachineRouter(t, func(fake *fakeherdr.Server, method string) (any, *fakeherdr.APIError) {
		if method == "agent.prompt" {
			mu.Lock()
			prompts++
			mu.Unlock()
			fake.DropConns()
		}
		return nil, nil
	})

	if text, isErr := callTool(t, srv, "send_message", map[string]any{"agent": agent, "message": "hello"}); !isErr {
		t.Fatalf("send_message with a lost answer succeeded: %s", text)
	}
	waitOwnEnded(t, router)
	if text, isErr := callTool(t, srv, "read_agent", map[string]any{"agent": agent}); isErr {
		t.Fatalf("read_agent after the drop: %s", text)
	}
	mu.Lock()
	defer mu.Unlock()
	if prompts != 1 {
		t.Fatalf("message sent %d times, want 1", prompts)
	}
}

func TestConcurrentCallsRedialOnce(t *testing.T) {
	fake, router, _, agent := ownMachineRouter(t, noOverride)
	fake.DropConns()
	waitOwnEnded(t, router)

	args, _ := json.Marshal(map[string]any{"agent": agent})
	errs := make(chan error, 8)
	for range cap(errs) {
		go func() {
			_, err := router.handleReadAgent(context.Background(), args)
			errs <- err
		}()
	}
	for range cap(errs) {
		if err := <-errs; err != nil {
			t.Errorf("read_agent: %v", err)
		}
	}
	if got := fake.Conns(); got != 2 {
		t.Fatalf("connections = %d, want 2: one before the drop, one after", got)
	}
}

var errTestSecretNotFound = errors.New("secret not found")

type memSecrets struct {
	mu   sync.Mutex
	data map[string][]byte
}

func newMemSecrets() *memSecrets {
	return &memSecrets{data: map[string][]byte{}}
}

func (m *memSecrets) Get(key string) ([]byte, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	v, ok := m.data[key]
	if !ok {
		return nil, errTestSecretNotFound
	}
	return append([]byte(nil), v...), nil
}

func (m *memSecrets) Set(key string, value []byte) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.data[key] = append([]byte(nil), value...)
	return nil
}

func (m *memSecrets) Delete(key string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.data, key)
	return nil
}

type fakeAccountEnv struct {
	service *fakeaccount.Service
	server  *httptest.Server

	mu            sync.Mutex
	statementReqs int
}

func startFakeAccountEnv(t *testing.T) *fakeAccountEnv {
	t.Helper()
	fa := fakeaccount.New()
	env := &fakeAccountEnv{service: fa}
	env.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if fa.Serve(w, r) {
			return
		}
		if r.URL.Path == "/v1/statements" && r.Method == http.MethodPost {
			auth := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
			if !strings.HasPrefix(auth, "a1.") {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusUnauthorized)
				_ = json.NewEncoder(w).Encode(map[string]string{"error": "unauthorized"})
				return
			}
			var body struct {
				Hosts []string `json:"hosts"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			env.mu.Lock()
			env.statementReqs++
			reqNum := env.statementReqs
			env.mu.Unlock()
			out := make([]map[string]string, 0, len(body.Hosts))
			for _, h := range body.Hosts {
				out = append(out, map[string]string{
					"host": h,
					"jws":  fmt.Sprintf("%s.%d.%s", fa.Account, reqNum, h),
				})
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"statements": out,
				"exp":        time.Now().Unix() + 600,
			})
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	t.Cleanup(env.server.Close)
	return env
}

func (e *fakeAccountEnv) asked() int {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.statementReqs
}

func seedSavedSession(t *testing.T, secrets *memSecrets, accountID, refreshToken string) {
	t.Helper()
	raw, err := json.Marshal(map[string]string{
		"refresh_token": refreshToken,
		"account_id":    accountID,
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := secrets.Set(account.SecretKey, raw); err != nil {
		t.Fatal(err)
	}
}

func newAccountRelay(t *testing.T, wantAccount string) (*fakeherdr.GuestRelay, string, *string) {
	t.Helper()
	var mu sync.Mutex
	var gotPrompt string
	entries := []map[string]any{
		{"kind": "reply", "id": "r1", "final": true, "text": "account share ready", "ts_ms": 1000},
	}

	relay, err := fakeherdr.NewGuestRelay()
	if err != nil {
		t.Fatal(err)
	}
	relay.TerminalID = "%77"
	relay.AgentName = "Account Shared Agent"
	relay.OwnerName = "Dana"
	relay.MachineLabel = "Dana Studio"
	relay.GuestName = "Eli"
	relay.MultiRequest = true
	relay.Accounts = true
	relay.CheckStatement = func(jws string, _ []byte) (string, time.Time, string) {
		parts := strings.Split(jws, ".")
		if len(parts) != 3 || parts[0] != wantAccount {
			return "", time.Time{}, "statement_invalid"
		}
		return parts[0], time.Now().Add(600 * time.Second), ""
	}
	relay.Handle = func(method string, params json.RawMessage) (any, *fakeherdr.APIError) {
		mu.Lock()
		defer mu.Unlock()
		switch method {
		case "agent.list":
			return map[string]any{
				"type": "agent_list",
				"agents": []map[string]any{{
					"pane_id":       "%77",
					"terminal_id":   "%77",
					"workspace_id":  "w1",
					"tab_id":        "t1",
					"name":          "Account Shared Agent",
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
				"pane_id":    "%77",
				"agent":      "omp",
				"session_id": "sess-acct",
				"after":      "cur-1",
				"entries":    entries,
			}, nil
		case "agent.prompt":
			var p struct {
				Text string `json:"text"`
			}
			_ = json.Unmarshal(params, &p)
			gotPrompt = p.Text
			entries = append(entries, map[string]any{
				"kind":  "reply",
				"id":    "r2",
				"final": true,
				"text":  "acct reply: " + p.Text,
				"ts_ms": 2000,
			})
			return map[string]any{"type": "agent_prompted", "delivery": "submitted"}, nil
		default:
			return nil, &fakeherdr.APIError{Code: "unknown_method", Message: method}
		}
	}
	addr, err := relay.Listen("127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = relay.Close() })
	return relay, addr, &gotPrompt
}

// TestAccountBoundShareEndToEnd verifies that herdrup-mcp reuses the desktop's
// saved account session (refresh token in the credential store) to join, list,
// read, and send messages to an account-bound guest share without the desktop
// app running.
func TestAccountBoundShareEndToEnd(t *testing.T) {
	dir := t.TempDir()
	acctEnv := startFakeAccountEnv(t)
	initialRefresh := acctEnv.service.AddDevice(fakeaccount.Device{
		ID:       "dev-1",
		Name:     "Eli Mac",
		Platform: "macos",
	})
	secrets := newMemSecrets()
	seedSavedSession(t, secrets, acctEnv.service.Account, initialRefresh)

	relay, addr, gotPrompt := newAccountRelay(t, acctEnv.service.Account)
	invite := relay.InviteLink(addr, time.Now().Add(time.Hour))

	// 1. Join an account-capable invite while signed in -> binds to the account.
	joinStore := account.NewSecretsStore(secrets, errTestSecretNotFound)
	joinClient := account.New(acctEnv.server.URL, "macos", joinStore, acctEnv.server.Client())
	access, _, err := JoinGuest(context.Background(), dir, invite, JoinOptions{
		DeviceName: "eli-mac",
		Statements: NewAccountStatementSource(joinClient),
	})
	if err != nil {
		t.Fatalf("JoinGuest(account): %v", err)
	}
	if !access.AccountBound || access.Account != acctEnv.service.Account || relay.Bound() != acctEnv.service.Account {
		t.Fatalf("expected account-bound share for %q, got access=%+v relay.Bound=%q", acctEnv.service.Account, access, relay.Bound())
	}
	// Verify refresh token rotated and persisted to the shared credential store.
	savedAfterJoin, err := secrets.Get(account.SecretKey)
	if err != nil || strings.Contains(string(savedAfterJoin), initialRefresh) {
		t.Fatalf("expected rotated refresh token persisted in store, err=%v raw=%s", err, string(savedAfterJoin))
	}

	// 2. Start a fresh Router reading the rotated session from the same store
	// (simulating herdrup-mcp serve running without Herdrup Desktop).
	serveStore := account.NewSecretsStore(secrets, errTestSecretNotFound)
	serveClient := account.New(acctEnv.server.URL, "macos", serveStore, acctEnv.server.Client())
	router := NewRouter(RouterOptions{
		DataDir:         dir,
		GuestStatements: NewAccountStatementSource(serveClient),
		PollInterval:    20 * time.Millisecond,
	})
	defer router.Close()
	srv := NewServer(ServerInfo{Name: "herdrup-mcp", Version: "test"})
	router.RegisterTools(srv)

	// 3. list_agents succeeds with the account statement.
	listText, isErr := callTool(t, srv, "list_agents", map[string]any{})
	if isErr {
		t.Fatalf("list_agents error: %s", listText)
	}
	var listed ListAgentsResult
	if err := json.Unmarshal([]byte(listText), &listed); err != nil {
		t.Fatalf("decode list_agents: %v", err)
	}
	if len(listed.Agents) != 1 || len(listed.Errors) != 0 {
		t.Fatalf("want 1 agent and 0 errors, got %+v", listed)
	}
	agentID := listed.Agents[0].Agent
	if listed.Agents[0].Kind != "guest" || listed.Agents[0].Name != "Account Shared Agent" {
		t.Fatalf("unexpected agent: %+v", listed.Agents[0])
	}

	// 4. send_message succeeds over the account-bound transport.
	sendText, isErr := callTool(t, srv, "send_message", map[string]any{
		"agent":   agentID,
		"message": "ping from account mcp",
	})
	if isErr {
		t.Fatalf("send_message error: %s", sendText)
	}
	if *gotPrompt != "Eli (via HerdrUp): ping from account mcp" {
		t.Fatalf("relay received %q, want Eli (via HerdrUp): ping from account mcp", *gotPrompt)
	}

	// 5. read_agent returns the updated transcript.
	readText, isErr := callTool(t, srv, "read_agent", map[string]any{"agent": agentID})
	if isErr {
		t.Fatalf("read_agent error: %s", readText)
	}
	if !strings.Contains(readText, "acct reply: Eli (via HerdrUp): ping from account mcp") {
		t.Fatalf("read_agent missing reply: %s", readText)
	}
}

// TestAccountBoundShareMissingSessionGivesClearError verifies that when a saved
// share is account-bound and no desktop account session is present, MCP tools
// return ErrAccountSignInRequired without attempting to bypass account checks.
func TestAccountBoundShareMissingSessionGivesClearError(t *testing.T) {
	dir := t.TempDir()
	acctEnv := startFakeAccountEnv(t)
	refreshTok := acctEnv.service.AddDevice(fakeaccount.Device{
		ID:       "dev-2",
		Name:     "Eli Mac",
		Platform: "macos",
	})
	signedInSecrets := newMemSecrets()
	seedSavedSession(t, signedInSecrets, acctEnv.service.Account, refreshTok)

	relay, addr, _ := newAccountRelay(t, acctEnv.service.Account)
	invite := relay.InviteLink(addr, time.Now().Add(time.Hour))

	joinStore := account.NewSecretsStore(signedInSecrets, errTestSecretNotFound)
	joinClient := account.New(acctEnv.server.URL, "macos", joinStore, acctEnv.server.Client())
	access, _, err := JoinGuest(context.Background(), dir, invite, JoinOptions{
		DeviceName: "eli-mac",
		Statements: NewAccountStatementSource(joinClient),
	})
	if err != nil || !access.AccountBound {
		t.Fatalf("setup JoinGuest: access=%+v err=%v", access, err)
	}
	hellosAfterJoin := len(relay.Hellos())

	// Router with an empty credential store (user never signed in on this computer).
	emptyStore := account.NewSecretsStore(newMemSecrets(), errTestSecretNotFound)
	signedOutClient := account.New(acctEnv.server.URL, "macos", emptyStore, acctEnv.server.Client())
	router := NewRouter(RouterOptions{
		DataDir:         dir,
		GuestStatements: NewAccountStatementSource(signedOutClient),
		PollInterval:    20 * time.Millisecond,
	})
	defer router.Close()
	srv := NewServer(ServerInfo{Name: "herdrup-mcp", Version: "test"})
	router.RegisterTools(srv)

	// list_agents reports the clear sign-in error for the account-bound share.
	listText, isErr := callTool(t, srv, "list_agents", map[string]any{})
	if isErr {
		t.Fatalf("list_agents should report per-share error in errors[], got tool error: %s", listText)
	}
	var listed ListAgentsResult
	if err := json.Unmarshal([]byte(listText), &listed); err != nil {
		t.Fatalf("decode list_agents: %v", err)
	}
	if len(listed.Agents) != 0 || len(listed.Errors) != 1 || listed.Errors[0].Message != ErrAccountSignInRequired.Error() {
		t.Fatalf("want 1 ErrAccountSignInRequired error, got %+v", listed)
	}

	// Direct tool calls return the exact clear error.
	agentID := formatGuestAgentID(access.ID(), access.AgentTarget)
	for _, tc := range []struct {
		tool string
		args map[string]any
	}{
		{"send_message", map[string]any{"agent": agentID, "message": "hello"}},
		{"read_agent", map[string]any{"agent": agentID}},
		{"wait_for_reply", map[string]any{"agent": agentID, "timeout_seconds": 1}},
	} {
		text, isErr := callTool(t, srv, tc.tool, tc.args)
		if !isErr || text != ErrAccountSignInRequired.Error() {
			t.Fatalf("%s: got isErr=%v text=%q; want isErr=true text=%q", tc.tool, isErr, text, ErrAccountSignInRequired.Error())
		}
	}

	// Confirm no hello was sent to the relay while signed out.
	if got := len(relay.Hellos()); got != hellosAfterJoin {
		t.Fatalf("expected no relay hellos while signed out, got %d new hellos", got-hellosAfterJoin)
	}
}

// TestJoinAccountInviteKeepModes verifies JoinGuest's --keep modes ("auto",
// "account", "device") for account-capable and plain invitations.
func TestJoinAccountInviteKeepModes(t *testing.T) {
	acctEnv := startFakeAccountEnv(t)
	emptyStore := account.NewSecretsStore(newMemSecrets(), errTestSecretNotFound)
	signedOutSrc := NewAccountStatementSource(account.New(acctEnv.server.URL, "linux", emptyStore, acctEnv.server.Client()))

	// 1. keep=account while signed out -> ErrAccountSignInRequired.
	relay1, addr1, _ := newAccountRelay(t, acctEnv.service.Account)
	_, _, err := JoinGuest(context.Background(), t.TempDir(), relay1.InviteLink(addr1, time.Now().Add(time.Hour)), JoinOptions{
		Keep:       "account",
		Statements: signedOutSrc,
	})
	if !errors.Is(err, ErrAccountSignInRequired) {
		t.Fatalf("keep=account signed out: got %v, want ErrAccountSignInRequired", err)
	}

	// 2. keep=auto while signed out -> falls back to device-bound share.
	relay2, addr2, _ := newAccountRelay(t, acctEnv.service.Account)
	acc2, _, err := JoinGuest(context.Background(), t.TempDir(), relay2.InviteLink(addr2, time.Now().Add(time.Hour)), JoinOptions{
		Keep:       "auto",
		Statements: signedOutSrc,
	})
	if err != nil || acc2.AccountBound {
		t.Fatalf("keep=auto signed out: access=%+v err=%v; want device-bound success", acc2, err)
	}

	// 3. keep=device while signed in -> redeems as device-bound without asking for statements.
	signedInSecrets := newMemSecrets()
	refreshTok := acctEnv.service.AddDevice(fakeaccount.Device{ID: "dev-3", Name: "Box", Platform: "linux"})
	seedSavedSession(t, signedInSecrets, acctEnv.service.Account, refreshTok)
	signedInSrc := NewAccountStatementSource(account.New(acctEnv.server.URL, "linux", account.NewSecretsStore(signedInSecrets, errTestSecretNotFound), acctEnv.server.Client()))

	relay3, addr3, _ := newAccountRelay(t, acctEnv.service.Account)
	askedBefore := acctEnv.asked()
	acc3, _, err := JoinGuest(context.Background(), t.TempDir(), relay3.InviteLink(addr3, time.Now().Add(time.Hour)), JoinOptions{
		Keep:       "device",
		Statements: signedInSrc,
	})
	if err != nil || acc3.AccountBound || acctEnv.asked() != askedBefore {
		t.Fatalf("keep=device signed in: access=%+v err=%v asked=%d", acc3, err, acctEnv.asked()-askedBefore)
	}

	// 4. keep=account on a plain (non-account) invite -> clear error.
	plainRelay, err := fakeherdr.NewGuestRelay()
	if err != nil {
		t.Fatal(err)
	}
	plainRelay.TerminalID, plainRelay.AgentName = "%1", "Plain"
	plainRelay.OwnerName, plainRelay.MachineLabel, plainRelay.GuestName = "A", "M", "G"
	plainAddr, err := plainRelay.Listen("127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = plainRelay.Close() })
	_, _, err = JoinGuest(context.Background(), t.TempDir(), plainRelay.InviteLink(plainAddr, time.Now().Add(time.Hour)), JoinOptions{
		Keep:       "account",
		Statements: signedInSrc,
	})
	if err == nil || !strings.Contains(err.Error(), "does not support HerdrUp account binding") {
		t.Fatalf("keep=account on plain invite: got %v", err)
	}
}

package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"

	"github.com/jerryfane/herdrup-desktop/internal/account"
	"github.com/jerryfane/herdrup-desktop/internal/bridge"
	"github.com/jerryfane/herdrup-desktop/internal/engine"
	"github.com/jerryfane/herdrup-desktop/internal/herdrapi"
)

// fakeMCPTransport implements engine.Transport for testing mcp.grant.* and agent.list RPCs.
type fakeMCPTransport struct {
	mu          sync.Mutex
	mcpGrants   bool
	hostID      string
	nodePub     string
	relayURL    string
	agents      []herdrapi.AgentInfo
	nextGrant   int
	created     []herdrapi.McpGrantCreateParams
	revoked     []string
	activeGrant map[string]bool
	onCall      func(method string)
}

func (f *fakeMCPTransport) Call(_ context.Context, method string, params any, out any) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.onCall != nil {
		f.onCall(method)
	}
	var resp any
	switch method {
	case "ping":
		resp = map[string]any{
			"type":     "pong",
			"version":  "0.12.0",
			"protocol": 1,
			"capabilities": map[string]any{
				"mcp_grants": f.mcpGrants,
			},
		}
	case "agent.list":
		resp = map[string]any{
			"type":   "agent_list",
			"agents": f.agents,
		}
	case "mcp.grant.create":
		raw, _ := json.Marshal(params)
		var p herdrapi.McpGrantCreateParams
		_ = json.Unmarshal(raw, &p)
		f.created = append(f.created, p)
		f.nextGrant++
		gid := fmt.Sprintf("grant-%s-%d", f.hostID, f.nextGrant)
		if f.activeGrant == nil {
			f.activeGrant = make(map[string]bool)
		}
		f.activeGrant[gid] = true
		resp = herdrapi.ResponseResultMcpGrantCreated{
			Type:        "mcp_grant_created",
			GrantID:     gid,
			Fingerprint: "SHA256:abcdef0123456789",
			HostID:      f.hostID,
			NodePub:     f.nodePub,
			RelayURL:    f.relayURL,
			Agents:      p.Agents,
		}
	case "mcp.grant.revoke":
		raw, _ := json.Marshal(params)
		var p herdrapi.McpGrantRevokeParams
		_ = json.Unmarshal(raw, &p)
		if !f.activeGrant[p.GrantID] {
			return &bridge.APIError{Code: "mcp_grant_not_found", Message: "no MCP grant"}
		}
		delete(f.activeGrant, p.GrantID)
		f.revoked = append(f.revoked, p.GrantID)
		resp = herdrapi.ResponseResultMcpGrantRevoked{
			Type:          "mcp_grant_revoked",
			GrantID:       p.GrantID,
			Revoked:       true,
			ClosedStreams: 0,
		}
	default:
		return &bridge.APIError{Code: "unsupported", Message: method}
	}
	data, err := json.Marshal(resp)
	if err != nil {
		return err
	}
	return json.Unmarshal(data, out)
}

func (f *fakeMCPTransport) OpenStream(context.Context, string, any) (engine.Stream, error) {
	return nil, fmt.Errorf("not implemented")
}

func (f *fakeMCPTransport) Done() <-chan struct{} {
	return make(chan struct{})
}

// setupMCPTestDesk creates a Desk with a signed-in account (backed by a fake
// AccountService) and a configurable fake MCP gateway HTTP server.
func setupMCPTestDesk(t *testing.T, machines []Machine, transports map[string]*fakeMCPTransport, gwHandler http.HandlerFunc) (*Desk, *int) {
	t.Helper()

	var refreshCalls int
	var refreshMu sync.Mutex
	acctSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/v1/health":
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "features": []string{"mcp_connections"}})
		case "/v1/auth/refresh":
			refreshMu.Lock()
			refreshCalls++
			n := refreshCalls
			refreshMu.Unlock()
			_ = json.NewEncoder(w).Encode(map[string]any{
				"account_id":         "acct-1",
				"access_token":       fmt.Sprintf("a1.%022d.%043d", n, n),
				"access_expires_in":  3600,
				"refresh_token":      fmt.Sprintf("r1.%022d.%043d", n, n+1),
				"refresh_expires_in": 86400,
			})
		default:
			w.WriteHeader(404)
		}
	}))
	t.Cleanup(acctSrv.Close)

	gwSrv := httptest.NewServer(gwHandler)
	t.Cleanup(gwSrv.Close)

	prevBase := mcpGatewayHTTPBase
	prevClient := mcpGatewayHTTPClient
	mcpGatewayHTTPBase = gwSrv.URL
	mcpGatewayHTTPClient = gwSrv.Client()
	t.Cleanup(func() {
		mcpGatewayHTTPBase = prevBase
		mcpGatewayHTTPClient = prevClient
	})

	prevPublish := publishMCPConnectLink
	publishMCPConnectLink = func() {}
	t.Cleanup(func() { publishMCPConnectLink = prevPublish })

	mem := newMemSecrets()
	store := account.NewSecretsStore(mem, errMemSecretNotFound)
	rawSession, _ := json.Marshal(map[string]any{
		"account_id":    "acct-1",
		"refresh_token": fmt.Sprintf("r1.%022d.%043d", 0, 1),
	})
	_ = store.Set(rawSession)

	acctClient := account.New(acctSrv.URL, "linux", store, acctSrv.Client())
	d := &Desk{
		dir:          t.TempDir(),
		account:      acctClient,
		accountStore: store,
		mcpClientFor: func(_ context.Context, m Machine) (*engine.Client, func(), error) {
			tr, ok := transports[machineID(m)]
			if !ok {
				return nil, nil, fmt.Errorf("no transport for %s", machineID(m))
			}
			return engine.New(tr), func() {}, nil
		},
	}
	if err := d.store(machineStore{Machines: machines}); err != nil {
		t.Fatal(err)
	}
	return d, &refreshCalls
}

type memSecrets struct {
	mu   sync.Mutex
	data map[string][]byte
}

var errMemSecretNotFound = fmt.Errorf("not found")

func newMemSecrets() *memSecrets { return &memSecrets{data: map[string][]byte{}} }
func (m *memSecrets) Set(key string, val []byte) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.data[key] = append([]byte(nil), val...)
	return nil
}
func (m *memSecrets) Get(key string) ([]byte, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	v, ok := m.data[key]
	if !ok {
		return nil, errMemSecretNotFound
	}
	return append([]byte(nil), v...), nil
}
func (m *memSecrets) Delete(key string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.data, key)
	return nil
}

func testNodePub(seed byte) string {
	b := make([]byte, 32)
	for i := range b {
		b[i] = seed + byte(i)
	}
	return base64.RawURLEncoding.EncodeToString(b)
}

func TestMCPConnectAllowlist(t *testing.T) {
	good := "herdrup://mcp-connect?gateway=" + url.QueryEscape("https://mcp.herdrup.app") + "&request=req_abc-123"
	link, matched, err := ParseMCPConnectLink(good)
	if !matched || err != nil || link.Gateway != "https://mcp.herdrup.app" || link.RequestID != "req_abc-123" {
		t.Fatalf("valid link failed: matched=%v err=%v link=%+v", matched, err, link)
	}

	winGood := "herdrup://mcp-connect/?gateway=" + url.QueryEscape("https://mcp.herdrup.app/") + "&request=req_abc-123"
	link, matched, err = ParseMCPConnectLink(winGood)
	if !matched || err != nil || link.Gateway != "https://mcp.herdrup.app" {
		t.Fatalf("windows link failed: matched=%v err=%v link=%+v", matched, err, link)
	}

	if _, matched, err := ParseMCPConnectLink("herdrup://pair#abc"); matched || err != nil {
		t.Fatalf("non-mcp link should not match: matched=%v err=%v", matched, err)
	}

	badGateways := []string{
		"http://mcp.herdrup.app",
		"https://evil.example",
		"https://mcp.herdrup.app.evil.com",
		"https://mcp.herdrup.app:8443",
		"https://mcp.herdrup.app/extra",
		"https://user@mcp.herdrup.app",
		"",
	}
	for _, gw := range badGateways {
		if _, err := ValidateMCPGateway(gw); err == nil {
			t.Errorf("ValidateMCPGateway(%q) = nil, want error", gw)
		}
		u := "herdrup://mcp-connect?gateway=" + url.QueryEscape(gw) + "&request=req1"
		if _, matched, err := ParseMCPConnectLink(u); !matched || err == nil {
			t.Errorf("ParseMCPConnectLink(%q) = matched:%v err:%v, want matched:true err!=nil", u, matched, err)
		}
	}
}

func TestMCPConnectApproveHappyPath(t *testing.T) {
	m1 := Machine{Nickname: "Work Mac", Host: "work.local", Port: 22, User: "alice", KeyPath: "/tmp/k"}
	m2 := Machine{Nickname: "Linux Box", Host: "linux.local", Port: 22, User: "alice", KeyPath: "/tmp/k"}
	tr1 := &fakeMCPTransport{mcpGrants: true, hostID: "host-1", nodePub: testNodePub(1), relayURL: "https://guest.herdrup.app/"}
	tr2 := &fakeMCPTransport{mcpGrants: true, hostID: "host-2", nodePub: testNodePub(2), relayURL: "https://guest.herdrup.app"}

	var gotApprove struct {
		Code     string                     `json:"code"`
		Label    string                     `json:"label"`
		Machines []mcpApproveMachinePayload `json:"machines"`
	}
	var gotAuth string
	d, _ := setupMCPTestDesk(t, []Machine{m1, m2}, map[string]*fakeMCPTransport{
		machineID(m1): tr1,
		machineID(m2): tr2,
	}, func(w http.ResponseWriter, r *http.Request) {
		gotAuth = r.Header.Get("Authorization")
		if r.Method != http.MethodPost || r.URL.Path != "/v1/mcp/requests/req-1/approve" {
			w.WriteHeader(404)
			return
		}
		_ = json.NewDecoder(r.Body).Decode(&gotApprove)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true}`))
	})

	devPub := testNodePub(99)
	res, err := d.MCPConnectApprove(context.Background(), "https://mcp.herdrup.app", "req-1", "ABCD-2345", "Claude Desktop", devPub, []MCPConnectSelection{
		{MachineID: machineID(m1), Agents: []string{"term-1", "term-2"}},
		{MachineID: machineID(m2), Agents: []string{"term-9"}},
	})
	if err != nil {
		t.Fatalf("approve error: %v", err)
	}
	if !res.Approved || res.WrongCode || res.NotPending {
		t.Fatalf("unexpected approve result: %+v", res)
	}
	if !strings.HasPrefix(gotAuth, "Bearer a1.") {
		t.Fatalf("missing bearer header: %q", gotAuth)
	}
	if gotApprove.Code != "ABCD-2345" || gotApprove.Label != "Claude Desktop" {
		t.Fatalf("unexpected approve body: %+v", gotApprove)
	}
	if len(gotApprove.Machines) != 2 {
		t.Fatalf("got %d machines, want 2: %+v", len(gotApprove.Machines), gotApprove.Machines)
	}
	if gotApprove.Machines[0].HostID != "host-1" || gotApprove.Machines[0].NodePub != tr1.nodePub ||
		gotApprove.Machines[0].RelayURL != "https://guest.herdrup.app" || gotApprove.Machines[0].GrantID != "grant-host-1-1" ||
		gotApprove.Machines[0].MachineLabel != "Work Mac" || gotApprove.Machines[0].AgentCount != 2 {
		t.Fatalf("machine[0] mismatch: %+v", gotApprove.Machines[0])
	}
	if gotApprove.Machines[1].HostID != "host-2" || gotApprove.Machines[1].NodePub != tr2.nodePub ||
		gotApprove.Machines[1].GrantID != "grant-host-2-1" || gotApprove.Machines[1].AgentCount != 1 {
		t.Fatalf("machine[1] mismatch: %+v", gotApprove.Machines[1])
	}
	if len(tr1.revoked) != 0 || len(tr2.revoked) != 0 {
		t.Fatalf("happy path should not revoke grants: tr1=%v tr2=%v", tr1.revoked, tr2.revoked)
	}
}

func TestMCPConnectApproveWrongCodeRevokesGrants(t *testing.T) {
	m1 := Machine{Nickname: "Work Mac", Host: "work.local", Port: 22, User: "alice", KeyPath: "/tmp/k"}
	tr1 := &fakeMCPTransport{mcpGrants: true, hostID: "host-1", nodePub: testNodePub(1), relayURL: "https://guest.herdrup.app"}

	d, _ := setupMCPTestDesk(t, []Machine{m1}, map[string]*fakeMCPTransport{machineID(m1): tr1}, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusForbidden)
		_, _ = w.Write([]byte(`{"error":"wrong_code","attempts_left":3}`))
	})

	res, err := d.MCPConnectApprove(context.Background(), "https://mcp.herdrup.app", "req-2", "XXXX-YYYY", "Claude", testNodePub(99), []MCPConnectSelection{
		{MachineID: machineID(m1), Agents: []string{"term-1"}},
	})
	if err != nil {
		t.Fatalf("wrong_code should return structured result, not error: %v", err)
	}
	if res.Approved || !res.WrongCode || res.AttemptsLeft != 3 || res.Denied {
		t.Fatalf("unexpected wrong_code result: %+v", res)
	}
	if len(tr1.revoked) != 1 || tr1.revoked[0] != "grant-host-1-1" {
		t.Fatalf("expected created grant to be revoked on wrong_code, got %v", tr1.revoked)
	}
}

func TestMCPConnectApprove409RevokesGrants(t *testing.T) {
	m1 := Machine{Nickname: "Work Mac", Host: "work.local", Port: 22, User: "alice", KeyPath: "/tmp/k"}
	tr1 := &fakeMCPTransport{mcpGrants: true, hostID: "host-1", nodePub: testNodePub(1), relayURL: "https://guest.herdrup.app"}

	d, _ := setupMCPTestDesk(t, []Machine{m1}, map[string]*fakeMCPTransport{machineID(m1): tr1}, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusConflict)
		_, _ = w.Write([]byte(`{"error":"not_pending"}`))
	})

	res, err := d.MCPConnectApprove(context.Background(), "https://mcp.herdrup.app", "req-3", "ABCD-2345", "Claude", testNodePub(99), []MCPConnectSelection{
		{MachineID: machineID(m1), Agents: []string{"term-1"}},
	})
	if err != nil {
		t.Fatalf("409 should return structured result, not error: %v", err)
	}
	if res.Approved || !res.NotPending {
		t.Fatalf("unexpected 409 result: %+v", res)
	}
	if len(tr1.revoked) != 1 || tr1.revoked[0] != "grant-host-1-1" {
		t.Fatalf("expected created grant to be revoked on 409, got %v", tr1.revoked)
	}
}

func TestMCPConnectRevokeCallsGrantRevokeBeforeDelete(t *testing.T) {
	m1 := Machine{Nickname: "Work Mac", Host: "work.local", Port: 22, User: "alice", KeyPath: "/tmp/k"}
	var order []string
	var orderMu sync.Mutex
	record := func(step string) {
		orderMu.Lock()
		order = append(order, step)
		orderMu.Unlock()
	}

	tr1 := &fakeMCPTransport{
		mcpGrants:   true,
		hostID:      "host-1",
		nodePub:     testNodePub(1),
		relayURL:    "https://guest.herdrup.app",
		activeGrant: map[string]bool{"grant-abc": true},
		onCall: func(method string) {
			if method == "mcp.grant.revoke" {
				record("rpc:mcp.grant.revoke")
			}
		},
	}

	d, _ := setupMCPTestDesk(t, []Machine{m1}, map[string]*fakeMCPTransport{machineID(m1): tr1}, func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodDelete && r.URL.Path == "/v1/mcp/connections/cid-1" {
			record("http:DELETE")
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"ok":true}`))
			return
		}
		w.WriteHeader(404)
	})

	err := d.MCPConnectionRevoke(context.Background(), "cid-1", []MCPConnectionMachine{
		{HostID: "host-1", MachineLabel: "Work Mac", GrantID: "grant-abc", AgentCount: 1},
	})
	if err != nil {
		t.Fatalf("revoke error: %v", err)
	}
	if len(order) != 2 || order[0] != "rpc:mcp.grant.revoke" || order[1] != "http:DELETE" {
		t.Fatalf("expected mcp.grant.revoke before DELETE, got order %v", order)
	}
}

func TestMCPConnectListAgentsFiltersCapabilityAnd401Refreshes(t *testing.T) {
	m1 := Machine{Nickname: "Capable", Host: "cap.local", Port: 22, User: "alice", KeyPath: "/tmp/k"}
	m2 := Machine{Nickname: "Old", Host: "old.local", Port: 22, User: "alice", KeyPath: "/tmp/k"}
	name1 := "Builder"
	tr1 := &fakeMCPTransport{
		mcpGrants: true,
		hostID:    "host-1",
		agents:    []herdrapi.AgentInfo{{TerminalID: "t1", PaneID: "p1", Name: &name1}},
	}
	tr2 := &fakeMCPTransport{
		mcpGrants: false,
		hostID:    "host-2",
		agents:    []herdrapi.AgentInfo{{TerminalID: "t2", PaneID: "p2"}},
	}

	var attempts int
	d, refreshes := setupMCPTestDesk(t, []Machine{m1, m2}, map[string]*fakeMCPTransport{
		machineID(m1): tr1,
		machineID(m2): tr2,
	}, func(w http.ResponseWriter, r *http.Request) {
		attempts++
		w.Header().Set("Content-Type", "application/json")
		if attempts == 1 {
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"error":"invalid_token"}`))
			return
		}
		_, _ = w.Write([]byte(`[{"cid":"c1","label":"Claude","client_name":"Claude","machines":[],"created_ms":1,"last_used_ms":2}]`))
	})

	listed, err := d.MCPConnectListAgents(context.Background())
	if err != nil {
		t.Fatalf("MCPConnectListAgents: %v", err)
	}
	if len(listed) != 1 || listed[0].MachineLabel != "Capable" || len(listed[0].Agents) != 1 || listed[0].Agents[0].TerminalID != "t1" {
		t.Fatalf("unexpected listed agents: %+v", listed)
	}

	conns, err := d.MCPConnectionsList(context.Background())
	if err != nil {
		t.Fatalf("MCPConnectionsList after 401 refresh: %v", err)
	}
	if len(conns) != 1 || conns[0].CID != "c1" || attempts != 2 || *refreshes != 2 {
		t.Fatalf("expected 401 refresh retry: conns=%+v attempts=%d refreshes=%d", conns, attempts, *refreshes)
	}
}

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
	grants      []herdrapi.McpGrantInfo
	nextGrant   int
	created     []herdrapi.McpGrantCreateParams
	updated     []herdrapi.McpGrantUpdateParams
	updatedRaw  []string
	revoked     []string
	activeGrant map[string]bool
	revokeErr   error
	updateErr   error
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
		if f.revokeErr != nil {
			return f.revokeErr
		}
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
	case "mcp.grant.list":
		resp = herdrapi.ResponseResultMcpGrantList{
			Type:     "mcp_grant_list",
			Grants:   f.grants,
			RelayURL: f.relayURL,
		}
	case "mcp.grant.update":
		if f.updateErr != nil {
			return f.updateErr
		}
		raw, _ := json.Marshal(params)
		f.updatedRaw = append(f.updatedRaw, string(raw))
		var p herdrapi.McpGrantUpdateParams
		_ = json.Unmarshal(raw, &p)
		f.updated = append(f.updated, p)
		idx := -1
		for i := range f.grants {
			if f.grants[i].GrantID == p.GrantID {
				idx = i
				break
			}
		}
		if idx < 0 {
			return &bridge.APIError{Code: "mcp_grant_not_found", Message: "no MCP grant"}
		}
		if f.grants[idx].Revoked {
			return &bridge.APIError{Code: "guest_revoked", Message: "MCP grant is revoked"}
		}
		if p.Agents != nil {
			f.grants[idx].Agents = *p.Agents
		}
		if p.Label != nil {
			f.grants[idx].Label = *p.Label
		}
		resp = herdrapi.ResponseResultMcpGrantUpdated{
			Type:  "mcp_grant_updated",
			Grant: f.grants[idx],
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

func TestMCPConnectRevokeSkipsDeleteWhenMachineUnreachableAndRetries(t *testing.T) {
	m1 := Machine{Nickname: "Work Mac", Host: "work.local", Port: 22, User: "alice", KeyPath: "/tmp/k"}
	m2 := Machine{Nickname: "Linux Box", Host: "linux.local", Port: 22, User: "alice", KeyPath: "/tmp/k"}
	tr1 := &fakeMCPTransport{
		mcpGrants:   true,
		hostID:      "host-1",
		activeGrant: map[string]bool{"grant-1": true},
	}
	tr2 := &fakeMCPTransport{
		mcpGrants:   true,
		hostID:      "host-2",
		activeGrant: map[string]bool{"grant-2": true},
	}

	var mu sync.Mutex
	m2Reachable := false
	deleteCalls := 0

	transports := map[string]*fakeMCPTransport{
		machineID(m1): tr1,
		machineID(m2): tr2,
	}
	d, _ := setupMCPTestDesk(t, []Machine{m1, m2}, transports, func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodDelete && r.URL.Path == "/v1/mcp/connections/cid-retry" {
			mu.Lock()
			deleteCalls++
			mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"ok":true}`))
			return
		}
		w.WriteHeader(404)
	})
	origClientFor := d.mcpClientFor
	d.mcpClientFor = func(ctx context.Context, m Machine) (*engine.Client, func(), error) {
		mu.Lock()
		ok2 := m2Reachable
		mu.Unlock()
		if machineID(m) == machineID(m2) && !ok2 {
			return nil, nil, fmt.Errorf("ssh dial timeout")
		}
		return origClientFor(ctx, m)
	}

	connMachines := []MCPConnectionMachine{
		{HostID: "host-1", MachineLabel: "Work Mac", GrantID: "grant-1", AgentCount: 1},
		{HostID: "host-2", MachineLabel: "Linux Box", GrantID: "grant-2", AgentCount: 1},
	}

	// Attempt 1: m2 is unreachable -> error names Linux Box, NO DELETE sent.
	err := d.MCPConnectionRevoke(context.Background(), "cid-retry", connMachines)
	if err == nil {
		t.Fatal("expected error when Linux Box is unreachable, got nil")
	}
	if !strings.Contains(err.Error(), "Linux Box") {
		t.Fatalf("expected error to name Linux Box, got: %v", err)
	}
	if deleteCalls != 0 {
		t.Fatalf("expected 0 DELETE calls while machine unreachable, got %d", deleteCalls)
	}

	// Attempt 2: m2 becomes reachable -> m1 already revoked (mcp_grant_not_found counts as success),
	// m2 revokes grant-2, then DELETE succeeds.
	mu.Lock()
	m2Reachable = true
	mu.Unlock()

	if err := d.MCPConnectionRevoke(context.Background(), "cid-retry", connMachines); err != nil {
		t.Fatalf("retry revoke failed: %v", err)
	}
	if deleteCalls != 1 {
		t.Fatalf("expected 1 DELETE call after retry succeeded, got %d", deleteCalls)
	}
	if len(tr2.revoked) != 1 || tr2.revoked[0] != "grant-2" {
		t.Fatalf("expected grant-2 revoked on retry, got %v", tr2.revoked)
	}
}

func TestMCPConnectApproveRollbackFailureReported(t *testing.T) {
	m1 := Machine{Nickname: "Work Mac", Host: "work.local", Port: 22, User: "alice", KeyPath: "/tmp/k"}
	tr1 := &fakeMCPTransport{
		mcpGrants: true,
		hostID:    "host-1",
		nodePub:   testNodePub(1),
		relayURL:  "https://guest.herdrup.app",
		revokeErr: fmt.Errorf("ssh session dropped"),
	}

	mode := "wrong_code"
	d, _ := setupMCPTestDesk(t, []Machine{m1}, map[string]*fakeMCPTransport{machineID(m1): tr1}, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if mode == "wrong_code" {
			w.WriteHeader(http.StatusForbidden)
			_, _ = w.Write([]byte(`{"error":"wrong_code","attempts_left":4}`))
			return
		}
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = w.Write([]byte(`{"error":"boom"}`))
	})

	// Case 1: wrong_code with rollback failure surfaces machine + grant in Problem.
	res, err := d.MCPConnectApprove(context.Background(), "https://mcp.herdrup.app", "req-rb1", "ABCD2345", "Claude", testNodePub(99), []MCPConnectSelection{
		{MachineID: machineID(m1), Agents: []string{"term-1"}},
	})
	if err != nil {
		t.Fatalf("wrong_code should return structured result: %v", err)
	}
	if !res.WrongCode || !strings.Contains(res.Problem, "Work Mac") || !strings.Contains(res.Problem, "grant-host-1-1") {
		t.Fatalf("expected rollback warning naming Work Mac and grant-host-1-1, got: %+v", res)
	}

	// Case 2: 500 error with rollback failure folds machine + grant into returned error.
	mode = "500"
	_, err = d.MCPConnectApprove(context.Background(), "https://mcp.herdrup.app", "req-rb2", "ABCD2345", "Claude", testNodePub(99), []MCPConnectSelection{
		{MachineID: machineID(m1), Agents: []string{"term-1"}},
	})
	if err == nil || !strings.Contains(err.Error(), "Work Mac") || !strings.Contains(err.Error(), "grant-host-1-2") {
		t.Fatalf("expected error naming Work Mac and grant-host-1-2, got: %v", err)
	}
}

// The person reads the machine's name in full; herdr and the gateway get it as they take it.
func TestMCPConnectSendsALabelHerdrTakes(t *testing.T) {
	longNick := "My Very Long\u200b Production Workstation Name " + strings.Repeat("x", 40)
	m1 := Machine{Nickname: longNick, Host: "work.local", Port: 22, User: "alice", KeyPath: "/tmp/k"}
	tr1 := &fakeMCPTransport{
		mcpGrants: true,
		hostID:    "host-1",
		nodePub:   testNodePub(1),
		relayURL:  "https://guest.herdrup.app",
		agents:    []herdrapi.AgentInfo{{TerminalID: "term-1", PaneID: "p1"}},
	}

	var gotApprove struct {
		Machines []mcpApproveMachinePayload `json:"machines"`
	}
	d, _ := setupMCPTestDesk(t, []Machine{m1}, map[string]*fakeMCPTransport{machineID(m1): tr1}, func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewDecoder(r.Body).Decode(&gotApprove)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true}`))
	})

	listed, err := d.MCPConnectListAgents(context.Background())
	if err != nil || len(listed) != 1 {
		t.Fatalf("list agents: %v, %+v", err, listed)
	}
	_, err = d.MCPConnectApprove(context.Background(), "https://mcp.herdrup.app", "req-lbl", "ABCD2345", "Claude", testNodePub(99), []MCPConnectSelection{
		{MachineID: machineID(m1), Agents: []string{"term-1"}},
	})
	if err != nil {
		t.Fatalf("approve: %v", err)
	}
	if sent := gotApprove.Machines[0].MachineLabel; listed[0].MachineLabel != longNick || sent != shareLabel(longNick) || sent == longNick {
		t.Fatalf("labels: list=%q approve=%q", listed[0].MachineLabel, sent)
	}
}

func TestMCPConnectionGrantCountsAndEditState(t *testing.T) {
	m1 := Machine{Nickname: "Work Mac", Host: "work.local", Port: 22, User: "alice", KeyPath: "/tmp/k"}
	m2 := Machine{Nickname: "Linux Box", Host: "linux.local", Port: 22, User: "alice", KeyPath: "/tmp/k"}
	m3 := Machine{Nickname: "Build Box", Host: "build.local", Port: 22, User: "alice", KeyPath: "/tmp/k"}

	nameA := "Builder"
	nameB := "Reviewer"
	tr1 := &fakeMCPTransport{
		mcpGrants: true,
		hostID:    "host-1",
		relayURL:  "https://guest.herdrup.app",
		agents: []herdrapi.AgentInfo{
			{TerminalID: "term-1", PaneID: "p1", Name: &nameA},
			{TerminalID: "term-2", PaneID: "p2", Name: &nameB},
		},
		grants: []herdrapi.McpGrantInfo{
			{
				GrantID:      "g1",
				Label:        "Claude",
				MachineLabel: "Work Mac",
				Agents: []herdrapi.McpAgentTarget{
					{TerminalID: "term-1"},
					{TerminalID: "term-gone"},
				},
			},
		},
	}
	tr3 := &fakeMCPTransport{
		mcpGrants: true,
		hostID:    "host-3",
		relayURL:  "https://guest.herdrup.app",
		grants: []herdrapi.McpGrantInfo{
			{
				GrantID:      "g3",
				Label:        "Claude",
				MachineLabel: "Build Box",
				Revoked:      true,
			},
		},
	}

	d, _ := setupMCPTestDesk(t, []Machine{m1, m2, m3}, map[string]*fakeMCPTransport{
		machineID(m1): tr1,
		machineID(m3): tr3,
	}, func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(200)
	})
	origClientFor := d.mcpClientFor
	d.mcpClientFor = func(ctx context.Context, m Machine) (*engine.Client, func(), error) {
		if machineID(m) == machineID(m2) {
			return nil, nil, fmt.Errorf("ssh dial timeout")
		}
		return origClientFor(ctx, m)
	}
	d.rememberMCPHostMachine("host-2", machineID(m2))

	// 1. Grant counts return live counts for reachable machines and skip offline m2.
	counts, err := d.MCPConnectionGrantCounts(context.Background())
	if err != nil {
		t.Fatalf("MCPConnectionGrantCounts: %v", err)
	}
	if counts["g1"].AgentCount != 2 || counts["g1"].Revoked {
		t.Fatalf("unexpected g1 summary: %+v", counts["g1"])
	}
	if !counts["g3"].Revoked {
		t.Fatalf("expected g3 revoked: %+v", counts["g3"])
	}
	if _, ok := counts["g2"]; ok {
		t.Fatalf("expected offline g2 absent from counts")
	}

	// 2. Edit state returns active + gone agent on m1, offline on m2, revoked on m3.
	states, err := d.MCPConnectionEditState(context.Background(), []MCPConnectionMachine{
		{HostID: "host-1", MachineLabel: "Work Mac", GrantID: "g1", AgentCount: 99},
		{HostID: "host-2", MachineLabel: "Linux Box", GrantID: "g2", AgentCount: 3},
		{HostID: "host-3", MachineLabel: "Build Box", GrantID: "g3", AgentCount: 1},
	})
	if err != nil {
		t.Fatalf("MCPConnectionEditState: %v", err)
	}
	if len(states) != 3 {
		t.Fatalf("expected 3 states, got %d", len(states))
	}

	// m1: term-1, term-2 (active) + term-gone (Gone: true), granted=[term-1, term-gone]
	s1 := states[0]
	if s1.Offline || s1.Revoked || s1.MachineID != machineID(m1) {
		t.Fatalf("unexpected m1 state: %+v", s1)
	}
	if len(s1.Agents) != 3 || !s1.Agents[2].Gone || s1.Agents[2].TerminalID != "term-gone" {
		t.Fatalf("expected term-gone marked Gone, got: %+v", s1.Agents)
	}
	if len(s1.GrantedTerminalIDs) != 2 {
		t.Fatalf("expected 2 granted IDs, got: %+v", s1.GrantedTerminalIDs)
	}

	// m2: offline, gateway count preserved
	s2 := states[1]
	if !s2.Offline || s2.Revoked || s2.GatewayAgentCount != 3 {
		t.Fatalf("expected m2 offline with gateway count 3, got: %+v", s2)
	}

	// m3: revoked
	s3 := states[2]
	if !s3.Revoked || s3.Offline {
		t.Fatalf("expected m3 revoked, got: %+v", s3)
	}
}

func TestMCPConnectionUpdateAgentsPartialEmptyAndRevoked(t *testing.T) {
	m1 := Machine{Nickname: "Work Mac", Host: "work.local", Port: 22, User: "alice", KeyPath: "/tmp/k"}
	m2 := Machine{Nickname: "Linux Box", Host: "linux.local", Port: 22, User: "alice", KeyPath: "/tmp/k"}
	m3 := Machine{Nickname: "Revoked Box", Host: "revoked.local", Port: 22, User: "alice", KeyPath: "/tmp/k"}

	tr1 := &fakeMCPTransport{
		mcpGrants: true,
		hostID:    "host-1",
		grants: []herdrapi.McpGrantInfo{
			{GrantID: "g1", Label: "Claude", Agents: []herdrapi.McpAgentTarget{{TerminalID: "term-1"}}},
		},
	}
	tr2 := &fakeMCPTransport{
		mcpGrants: true,
		hostID:    "host-2",
		updateErr: fmt.Errorf("ssh connection dropped"),
		grants: []herdrapi.McpGrantInfo{
			{GrantID: "g2", Label: "Claude", Agents: []herdrapi.McpAgentTarget{{TerminalID: "term-2"}}},
		},
	}
	tr3 := &fakeMCPTransport{
		mcpGrants: true,
		hostID:    "host-3",
		grants: []herdrapi.McpGrantInfo{
			{GrantID: "g3", Label: "Claude", Revoked: true},
		},
	}

	d, _ := setupMCPTestDesk(t, []Machine{m1, m2, m3}, map[string]*fakeMCPTransport{
		machineID(m1): tr1,
		machineID(m2): tr2,
		machineID(m3): tr3,
	}, func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(200)
	})

	// Partial failure + revoked meanwhile: m1 updates to 2 agents, m2 fails, m3 reports Revoked.
	results, err := d.MCPConnectionUpdateAgents(context.Background(), []MCPGrantAgentUpdate{
		{MachineID: machineID(m1), MachineLabel: "Work Mac", GrantID: "g1", Agents: []string{"term-1", "term-2"}},
		{MachineID: machineID(m2), MachineLabel: "Linux Box", GrantID: "g2", Agents: []string{"term-2"}},
		{MachineID: machineID(m3), MachineLabel: "Revoked Box", GrantID: "g3", Agents: []string{"term-3"}},
	})
	if err != nil {
		t.Fatalf("MCPConnectionUpdateAgents: %v", err)
	}
	if len(results) != 3 {
		t.Fatalf("expected 3 results, got %d", len(results))
	}
	if !results[0].OK || results[0].AgentCount != 2 {
		t.Fatalf("expected m1 OK with 2 agents, got %+v", results[0])
	}
	if results[1].OK || results[1].Revoked || !strings.Contains(results[1].Error, "ssh connection dropped") {
		t.Fatalf("expected m2 partial failure, got %+v", results[1])
	}
	if results[2].OK || !results[2].Revoked {
		t.Fatalf("expected m3 revoked, got %+v", results[2])
	}

	// Empty allowlist: must marshal `"agents":[]` (not omit `"agents"`) so herdr clears the grant.
	emptyRes, err := d.MCPConnectionUpdateAgents(context.Background(), []MCPGrantAgentUpdate{
		{MachineID: machineID(m1), MachineLabel: "Work Mac", GrantID: "g1", Agents: []string{}},
	})
	if err != nil {
		t.Fatalf("empty update: %v", err)
	}
	if !emptyRes[0].OK || emptyRes[0].AgentCount != 0 {
		t.Fatalf("expected empty update OK with 0 agents, got %+v", emptyRes[0])
	}
	lastRaw := tr1.updatedRaw[len(tr1.updatedRaw)-1]
	if !strings.Contains(lastRaw, `"agents":[]`) {
		t.Fatalf("expected empty agents slice to marshal as \"agents\":[], got %s", lastRaw)
	}
}

func TestMCPConnectionEditStateCachedOwnerMissingIsRevokedEvenWithOfflinePeer(t *testing.T) {
	m1 := Machine{Nickname: "Work Mac", Host: "work.local", Port: 22, User: "alice", KeyPath: "/tmp/k"}
	m2 := Machine{Nickname: "Offline Box", Host: "offline.local", Port: 22, User: "alice", KeyPath: "/tmp/k"}

	// m1 answers and does NOT have grant g1; m2 is unreachable.
	tr1 := &fakeMCPTransport{
		mcpGrants: true,
		hostID:    "host-1",
		relayURL:  "https://guest.herdrup.app",
		grants:    nil,
	}

	d, _ := setupMCPTestDesk(t, []Machine{m1, m2}, map[string]*fakeMCPTransport{
		machineID(m1): tr1,
	}, func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(200)
	})
	origClientFor := d.mcpClientFor
	d.mcpClientFor = func(ctx context.Context, m Machine) (*engine.Client, func(), error) {
		if machineID(m) == machineID(m2) {
			return nil, nil, fmt.Errorf("ssh dial timeout")
		}
		return origClientFor(ctx, m)
	}
	d.rememberMCPHostMachine("host-1", machineID(m1))

	states, err := d.MCPConnectionEditState(context.Background(), []MCPConnectionMachine{
		{HostID: "host-1", MachineLabel: "Work Mac", GrantID: "g1", AgentCount: 1},
		{HostID: "host-unknown", MachineLabel: "Unknown Box", GrantID: "g-unknown", AgentCount: 1},
	})
	if err != nil {
		t.Fatalf("MCPConnectionEditState: %v", err)
	}
	if len(states) != 2 {
		t.Fatalf("expected 2 states, got %d", len(states))
	}
	// Cached owner m1 answered without g1 -> Revoked, NOT Offline.
	if !states[0].Revoked || states[0].Offline {
		t.Fatalf("expected cached owner missing grant to be Revoked (not Offline), got %+v", states[0])
	}
	// Unknown owner with an offline peer -> Offline, NOT Revoked.
	if !states[1].Offline || states[1].Revoked {
		t.Fatalf("expected unknown owner with offline peer to be Offline, got %+v", states[1])
	}
}

func TestMCPConnectionEditStateAndUpdatePreserveSessionPins(t *testing.T) {
	m1 := Machine{Nickname: "Work Mac", Host: "work.local", Port: 22, User: "alice", KeyPath: "/tmp/k"}
	pin1 := "sess-pin-1"
	pin2 := "sess-pin-2"
	nameA := "Builder"
	nameB := "Reviewer"
	nameC := "Deploy"

	tr1 := &fakeMCPTransport{
		mcpGrants: true,
		hostID:    "host-1",
		relayURL:  "https://guest.herdrup.app",
		agents: []herdrapi.AgentInfo{
			{TerminalID: "term-1", PaneID: "p1", Name: &nameA},
			{TerminalID: "term-2", PaneID: "p2", Name: &nameB},
			{TerminalID: "term-3", PaneID: "p3", Name: &nameC},
		},
		grants: []herdrapi.McpGrantInfo{
			{
				GrantID:      "g1",
				Label:        "Claude",
				MachineLabel: "Work Mac",
				Agents: []herdrapi.McpAgentTarget{
					{TerminalID: "term-1", AgentSession: &pin1},
					{TerminalID: "term-1", AgentSession: &pin2},
					{TerminalID: "term-2"},
				},
			},
		},
	}

	d, _ := setupMCPTestDesk(t, []Machine{m1}, map[string]*fakeMCPTransport{
		machineID(m1): tr1,
	}, func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(200)
	})

	states, err := d.MCPConnectionEditState(context.Background(), []MCPConnectionMachine{
		{HostID: "host-1", MachineLabel: "Work Mac", GrantID: "g1", AgentCount: 2},
	})
	if err != nil {
		t.Fatalf("MCPConnectionEditState: %v", err)
	}
	if len(states) != 1 {
		t.Fatalf("expected 1 state, got %d", len(states))
	}
	if len(states[0].GrantedTerminalIDs) != 2 {
		t.Fatalf("expected deduplicated GrantedTerminalIDs [term-1 term-2], got %+v", states[0].GrantedTerminalIDs)
	}
	wantTargets := []MCPAgentTarget{
		{TerminalID: "term-1", AgentSession: "sess-pin-1"},
		{TerminalID: "term-1", AgentSession: "sess-pin-2"},
		{TerminalID: "term-2"},
	}
	if len(states[0].GrantedTargets) != len(wantTargets) {
		t.Fatalf("expected %d GrantedTargets, got %+v", len(wantTargets), states[0].GrantedTargets)
	}
	for i, w := range wantTargets {
		if states[0].GrantedTargets[i] != w {
			t.Fatalf("GrantedTargets[%d] = %+v, want %+v", i, states[0].GrantedTargets[i], w)
		}
	}

	// Saving with an added agent preserves both pins on term-1 and leaves term-2/term-3 unpinned.
	updateTargets := append(append([]MCPAgentTarget{}, states[0].GrantedTargets...), MCPAgentTarget{TerminalID: "term-3"})
	res, err := d.MCPConnectionUpdateAgents(context.Background(), []MCPGrantAgentUpdate{
		{
			MachineID:    machineID(m1),
			MachineLabel: "Work Mac",
			GrantID:      "g1",
			Agents:       []string{"term-1", "term-2", "term-3"},
			Targets:      updateTargets,
		},
	})
	if err != nil {
		t.Fatalf("MCPConnectionUpdateAgents: %v", err)
	}
	if len(res) != 1 || !res[0].OK || res[0].AgentCount != 4 {
		t.Fatalf("expected OK with 4 target entries, got %+v", res)
	}
	lastRaw := tr1.updatedRaw[len(tr1.updatedRaw)-1]
	var sent herdrapi.McpGrantUpdateParams
	if err := json.Unmarshal([]byte(lastRaw), &sent); err != nil {
		t.Fatalf("unmarshal sent update: %v (%s)", err, lastRaw)
	}
	if sent.Agents == nil || len(*sent.Agents) != 4 {
		t.Fatalf("expected 4 targets sent, got %+v (%s)", sent.Agents, lastRaw)
	}
	got := *sent.Agents
	if got[0].TerminalID != "term-1" || got[0].AgentSession == nil || *got[0].AgentSession != "sess-pin-1" {
		t.Fatalf("target[0] lost pin: %+v", got[0])
	}
	if got[1].TerminalID != "term-1" || got[1].AgentSession == nil || *got[1].AgentSession != "sess-pin-2" {
		t.Fatalf("target[1] lost pin: %+v", got[1])
	}
	if got[2].TerminalID != "term-2" || got[2].AgentSession != nil {
		t.Fatalf("target[2] unexpected: %+v", got[2])
	}
	if got[3].TerminalID != "term-3" || got[3].AgentSession != nil {
		t.Fatalf("target[3] unexpected: %+v", got[3])
	}

	// Empty Targets slice (non-nil) must still marshal `"agents":[]` even if Agents is non-empty.
	emptyRes, err := d.MCPConnectionUpdateAgents(context.Background(), []MCPGrantAgentUpdate{
		{
			MachineID:    machineID(m1),
			MachineLabel: "Work Mac",
			GrantID:      "g1",
			Agents:       []string{},
			Targets:      []MCPAgentTarget{},
		},
	})
	if err != nil {
		t.Fatalf("empty targets update: %v", err)
	}
	if !emptyRes[0].OK || emptyRes[0].AgentCount != 0 {
		t.Fatalf("expected empty targets OK with 0 agents, got %+v", emptyRes[0])
	}
	lastRaw = tr1.updatedRaw[len(tr1.updatedRaw)-1]
	if !strings.Contains(lastRaw, `"agents":[]`) {
		t.Fatalf("expected empty targets to marshal \"agents\":[], got %s", lastRaw)
	}
}

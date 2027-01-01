package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jerryfane/herdrup-desktop/internal/bridge"
	"github.com/jerryfane/herdrup-desktop/internal/herdrapi"
)

var (
	addOwn   = Machine{Nickname: "Work Mac", Host: "work.test", User: "u"}
	addOther = Machine{Nickname: "Linux Box", Host: "linux.test", User: "u"}
	addKey   = testNodePub(77)
)

// addGateway is a gateway with one connection, "conn-1", on addOwn.
type addGateway struct {
	mu     sync.Mutex
	conn   MCPConnection
	posted []mcpApproveMachinePayload
	// refuse answers an add with this code; lose makes the add and answers 500.
	// With both, the first add is lost and the next one refused.
	refuse string
	lose   bool
	// onAdd runs before an add is answered, onList after the list is made.
	onAdd    func()
	onList   func()
	listDown bool
}

func (g *addGateway) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	g.mu.Lock()
	defer g.mu.Unlock()
	switch {
	case r.Method == http.MethodGet && r.URL.Path == "/v1/mcp/connections":
		if g.listDown {
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		raw, _ := json.Marshal([]MCPConnection{g.conn})
		if g.onList != nil {
			g.onList()
		}
		_, _ = w.Write(raw)
	case r.Method == http.MethodPost && r.URL.Path == "/v1/mcp/connections/conn-1/machines":
		if g.onAdd != nil {
			g.onAdd()
		}
		if g.refuse != "" && (!g.lose || g.posted != nil) {
			w.WriteHeader(http.StatusConflict)
			_ = json.NewEncoder(w).Encode(map[string]string{"error": g.refuse})
			return
		}
		var body struct {
			Machines []mcpApproveMachinePayload `json:"machines"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		g.posted = body.Machines
		for _, m := range body.Machines {
			g.conn.Machines = slices.DeleteFunc(g.conn.Machines, func(c MCPConnectionMachine) bool {
				return c.GrantID == m.GrantID || c.GrantID == m.ReplacesGrantID
			})
			g.conn.Machines = append(g.conn.Machines, MCPConnectionMachine{HostID: m.HostID, MachineLabel: m.MachineLabel, GrantID: m.GrantID, AgentCount: m.AgentCount})
		}
		if g.lose {
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		_, _ = w.Write([]byte(`{"ok":true}`))
	case r.Method == http.MethodDelete:
		id := strings.TrimPrefix(r.URL.Path, "/v1/mcp/connections/conn-1/machines/")
		g.conn.Machines = slices.DeleteFunc(g.conn.Machines, func(c MCPConnectionMachine) bool { return c.GrantID == id })
		_, _ = w.Write([]byte(`{"ok":true}`))
	default:
		w.WriteHeader(http.StatusNotFound)
	}
}

func addDesk(t *testing.T, other *fakeMCPTransport) (*Desk, *addGateway, *fakeMCPTransport) {
	t.Helper()
	gw := &addGateway{conn: MCPConnection{
		CID: "conn-1", Label: "Claude", DevicePub: addKey, CanEditMachines: true,
		Machines: []MCPConnectionMachine{{HostID: "host-own", MachineLabel: "Work Mac", GrantID: "g-own", AgentCount: 1}},
	}}
	own := &fakeMCPTransport{
		mcpGrants: true, keepsGrants: true, hostID: "host-own", nodePub: testNodePub(1),
		agents:      []herdrapi.AgentInfo{{TerminalID: "t1", Name: strPtr("Builder")}},
		grants:      []herdrapi.McpGrantInfo{{GrantID: "g-own", DevicePub: addKey, Agents: []herdrapi.McpAgentTarget{{TerminalID: "t1"}}}},
		activeGrant: map[string]bool{"g-own": true},
	}
	d, _ := setupMCPTestDesk(t, []Machine{addOwn, addOther}, map[string]*fakeMCPTransport{
		machineID(addOwn): own, machineID(addOther): other,
	}, gw.ServeHTTP)
	return d, gw, own
}

func addableBox() *fakeMCPTransport {
	return &fakeMCPTransport{
		mcpGrants: true, keepsGrants: true, hostID: "host-box", nodePub: testNodePub(2),
		agents: []herdrapi.AgentInfo{{TerminalID: "b1", Name: strPtr("Reviewer")}},
	}
}

func liveGrants(f *fakeMCPTransport) (ids []string) {
	for _, g := range f.grants {
		if !g.Revoked {
			ids = append(ids, g.GrantID)
		}
	}
	return ids
}

func addBox(d *Desk, id string) error {
	return d.MCPConnectionAddMachines(context.Background(), "conn-1", "", []MCPConnectSelection{{MachineID: id, Agents: []string{"b1"}}})
}

func TestMCPConnectionAddMachine(t *testing.T) {
	direct := func(box *fakeMCPTransport) (*fakeMCPTransport, string) { return box, machineID(addOther) }
	behind := func(box *fakeMCPTransport) (*fakeMCPTransport, string) {
		return &fakeMCPTransport{
			mcpGrants: true, hostID: "host-hub",
			agents: []herdrapi.AgentInfo{{TerminalID: "box/b1", Name: strPtr("box/Reviewer"), MachineID: strPtr("box"), MachineLabel: strPtr("Linux Box")}},
			inner:  map[string]*fakeMCPTransport{"box": box},
		}, machineID(addOther) + "/box"
	}
	for name, setup := range map[string]func(*fakeMCPTransport) (*fakeMCPTransport, string){"saved": direct, "behind a hub": behind} {
		t.Run(name, func(t *testing.T) {
			box := addableBox()
			other, id := setup(box)
			d, gw, own := addDesk(t, other)
			view, err := d.MCPConnectionEditState(context.Background(), gw.conn.Machines)
			if err != nil {
				t.Fatal(err)
			}
			if len(view.Machines) != 1 || view.DevicePub != addKey {
				t.Fatalf("view %+v", view)
			}
			if slices.ContainsFunc(view.Others, func(m MCPConnectMachineAgents) bool { return m.MachineID == machineID(addOwn) }) ||
				!slices.ContainsFunc(view.Others, func(m MCPConnectMachineAgents) bool { return m.MachineID == id && len(m.Agents) == 1 }) {
				t.Fatalf("others %+v", view.Others)
			}

			if err := addBox(d, id); err != nil {
				t.Fatal(err)
			}
			if len(box.created) != 1 || box.created[0].DevicePub != addKey || box.created[0].Label != "Claude" ||
				len(box.created[0].Agents) != 1 || box.created[0].Agents[0].TerminalID != "b1" {
				t.Fatalf("created %+v", box.created)
			}
			if live := liveGrants(box); len(gw.posted) != 1 || len(live) != 1 || gw.posted[0].GrantID != live[0] ||
				gw.posted[0].HostID != "host-box" || gw.posted[0].MachineLabel != "Linux Box" || gw.posted[0].ReplacesGrantID != "" {
				t.Fatalf("gateway was told %+v, live %v", gw.posted, live)
			}
			if got := liveGrants(own); !slices.Equal(got, []string{"g-own"}) {
				t.Fatalf("the connection's own machine has %v", got)
			}
			if left, _ := d.readMCPAdds(); len(left) != 0 {
				t.Fatalf("unfinished %+v", left)
			}
			// A second add would end the grant the connection uses by now.
			if err := addBox(d, id); err == nil || len(box.created) != 1 {
				t.Fatalf("added twice: %v, %d grants", err, len(box.created))
			}
		})
	}
}

// Its old grant is gone: the gateway swaps it, instead of refusing the machine.
func TestMCPConnectionAddMachineReplacesARevokedGrant(t *testing.T) {
	box := addableBox()
	box.grants = []herdrapi.McpGrantInfo{{GrantID: "g-dead", DevicePub: addKey, Revoked: true}}
	d, gw, _ := addDesk(t, box)
	gw.conn.Machines = append(gw.conn.Machines, MCPConnectionMachine{HostID: "host-box", MachineLabel: "Linux Box", GrantID: "g-dead"})
	view, err := d.MCPConnectionEditState(context.Background(), gw.conn.Machines)
	if err != nil {
		t.Fatal(err)
	}
	if s := view.Machines[1]; !s.Revoked || !s.InOthers || len(view.Others) != 1 {
		t.Fatalf("view %+v", view)
	}
	if err := addBox(d, machineID(addOther)); err != nil {
		t.Fatal(err)
	}
	if len(gw.posted) != 1 || gw.posted[0].ReplacesGrantID != "g-dead" {
		t.Fatalf("gateway was told %+v", gw.posted)
	}
}

func TestMCPConnectionAddMachineRefusedRevokesTheGrant(t *testing.T) {
	box := addableBox()
	d, gw, own := addDesk(t, box)
	gw.refuse = "connection_ended"
	if err := addBox(d, machineID(addOther)); !errors.Is(err, errMCPConnectionEnded) {
		t.Fatalf("got %v", err)
	}
	if len(box.created) != 1 || len(liveGrants(box)) != 0 || len(liveGrants(own)) != 1 {
		t.Fatalf("created %d, live %v, own %v", len(box.created), liveGrants(box), liveGrants(own))
	}
	if left, _ := d.readMCPAdds(); len(left) != 0 {
		t.Fatalf("unfinished %+v", left)
	}

	// A machine that is gone when it is undone is cleaned up later.
	box.revokeErr = errors.New("connection lost")
	err := addBox(d, machineID(addOther))
	if !errors.Is(err, errMCPConnectionEnded) || !strings.Contains(err.Error(), "Linux Box") {
		t.Fatalf("got %v", err)
	}
	box.revokeErr = nil
	d.settleMCPAdds()
	if left, _ := d.readMCPAdds(); len(left) != 0 || len(liveGrants(box)) != 0 || len(liveGrants(own)) != 1 {
		t.Fatalf("unfinished %+v, live %v, own %v", left, liveGrants(box), liveGrants(own))
	}
}

// The gateway made the change but its answer was lost: the grant is in use.
func TestMCPConnectionAddMachineKeepsTheGrantOfALostAnswer(t *testing.T) {
	for name, second := range map[string]string{"both lost": "", "second refused": "rate_limited"} {
		t.Run(name, func(t *testing.T) {
			box := addableBox()
			d, gw, _ := addDesk(t, box)
			gw.lose, gw.refuse = true, second
			if err := addBox(d, machineID(addOther)); err != nil {
				t.Error(err)
			}
			if live := liveGrants(box); len(live) != 1 || gw.conn.Machines[1].GrantID != live[0] {
				t.Fatalf("live %v, gateway has %+v", live, gw.conn.Machines)
			}
			if left, _ := d.readMCPAdds(); len(left) != 0 {
				t.Fatalf("unfinished %+v", left)
			}
		})
	}
}

// Another device shares the same machine at the same time: its grant ends ours,
// and undoing ours must leave it, also before the gateway knows it.
func TestMCPConnectionAddMachineUndoLeavesAnotherDevicesGrant(t *testing.T) {
	for name, listed := range map[string]bool{"added": true, "being added": false} {
		t.Run(name, func(t *testing.T) {
			box := addableBox()
			d, gw, _ := addDesk(t, box)
			gw.refuse = "duplicate_host"
			var theirs herdrapi.ResponseResultMcpGrantCreated
			gw.onAdd = func() {
				if err := box.Call(context.Background(), "mcp.grant.create", herdrapi.McpGrantCreateParams{DevicePub: addKey}, &theirs); err != nil {
					t.Error(err)
				}
				if listed {
					gw.conn.Machines = append(gw.conn.Machines, MCPConnectionMachine{HostID: "host-box", GrantID: theirs.GrantID})
				}
			}
			if err := addBox(d, machineID(addOther)); err == nil || !strings.Contains(err.Error(), "another device") {
				t.Fatalf("got %v", err)
			}
			if live := liveGrants(box); !slices.Equal(live, []string{theirs.GrantID}) {
				t.Fatalf("live %v, want %s", live, theirs.GrantID)
			}
			if left, _ := d.readMCPAdds(); len(left) != 0 {
				t.Fatalf("unfinished %+v", left)
			}
		})
	}
}

// Without the gateway's list nobody knows whether the grant is in use: it stays
// until the list is there.
func TestMCPConnectionAddMachineUndoWaitsForTheList(t *testing.T) {
	box := addableBox()
	d, gw, _ := addDesk(t, box)
	gw.refuse = "too_many_machines"
	gw.onAdd = func() { gw.listDown = true }
	if err := addBox(d, machineID(addOther)); err == nil || !strings.Contains(err.Error(), "Linux Box") {
		t.Fatalf("got %v", err)
	}
	if live := liveGrants(box); len(live) != 1 {
		t.Fatalf("live %v", live)
	}
	gw.listDown = false
	d.settleMCPAdds()
	if left, _ := d.readMCPAdds(); len(left) != 0 || len(liveGrants(box)) != 0 {
		t.Fatalf("unfinished %+v, live %v", left, liveGrants(box))
	}
}

// The app stopped after the grant was made, before it knew the grant's ID.
func TestMCPAddsSettleAfterACrash(t *testing.T) {
	for name, tc := range map[string]struct {
		setup      func(d *Desk, gw *addGateway, box *fakeMCPTransport)
		live, left int
	}{
		"not in use": {func(*Desk, *addGateway, *fakeMCPTransport) {}, 0, 0},
		"in use since the grants were listed": {func(_ *Desk, gw *addGateway, box *fakeMCPTransport) {
			box.onCall = func(method string) {
				if method == "mcp.grant.list" {
					gw.mu.Lock()
					defer gw.mu.Unlock()
					gw.conn.Machines = append(gw.conn.Machines, MCPConnectionMachine{HostID: "host-box", GrantID: "g-box"})
				}
			}
		}, 1, 0},
		"the account changed": {func(d *Desk, gw *addGateway, _ *fakeMCPTransport) {
			gw.onList = func() { _ = d.account.SignOut(context.Background()) }
		}, 1, 1},
	} {
		t.Run(name, func(t *testing.T) {
			box := addableBox()
			box.grants = []herdrapi.McpGrantInfo{{GrantID: "g-box", DevicePub: addKey}}
			box.activeGrant = map[string]bool{"g-box": true}
			d, gw, _ := addDesk(t, box)
			if err := d.writeMCPAdds([]mcpAddRecord{{Account: "acct-1", CID: "conn-1", DevicePub: addKey, Machine: machineID(addOther)}}); err != nil {
				t.Fatal(err)
			}
			tc.setup(d, gw, box)
			d.settleMCPAdds()
			if left, _ := d.readMCPAdds(); len(left) != tc.left || len(liveGrants(box)) != tc.live {
				t.Fatalf("unfinished %+v, live %v", left, liveGrants(box))
			}
		})
	}
}

// The cleanup waits for a slow machine: an add gives up with its caller, and
// another cleanup does not wait at all.
func TestMCPConnectionAddMachineDoesNotWaitOutTheCleanup(t *testing.T) {
	box := addableBox()
	d, _, _ := addDesk(t, box)
	if err := d.writeMCPAdds([]mcpAddRecord{{Account: "acct-1", CID: "conn-1", DevicePub: addKey, Machine: machineID(addOther)}}); err != nil {
		t.Fatal(err)
	}
	asked, answer := make(chan struct{}), make(chan struct{})
	var once sync.Once
	box.onCall = func(string) {
		once.Do(func() { close(asked) })
		<-answer
	}
	settled := make(chan struct{})
	go func() { d.settleMCPAdds(); close(settled) }()
	<-asked
	skipped := make(chan struct{})
	go func() { d.settleMCPAdds(); close(skipped) }()
	select {
	case <-skipped:
	case <-time.After(5 * time.Second):
		t.Error("another cleanup waits for the one that runs")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	added := make(chan error, 1)
	go func() {
		added <- d.MCPConnectionAddMachines(ctx, "conn-1", "", []MCPConnectSelection{{MachineID: machineID(addOther), Agents: []string{"b1"}}})
	}()
	select {
	case err := <-added:
		if err == nil || !strings.Contains(err.Error(), "still being finished") {
			t.Errorf("got %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Error("the add still waits for the cleanup")
	}
	close(answer)
	<-settled
	// It works once the cleanup is over.
	if err := addBox(d, machineID(addOther)); err != nil {
		t.Fatal(err)
	}
}

func TestMCPConnectionRemoveMachine(t *testing.T) {
	box := addableBox()
	d, gw, own := addDesk(t, box)
	if err := addBox(d, machineID(addOther)); err != nil {
		t.Fatal(err)
	}
	removed := gw.conn.Machines[1]
	for range 2 { // the second finds nothing left to do
		if err := d.MCPConnectionRemoveMachine(context.Background(), "conn-1", removed); err != nil {
			t.Fatal(err)
		}
	}
	if len(liveGrants(box)) != 0 || len(liveGrants(own)) != 1 || len(gw.conn.Machines) != 1 {
		t.Fatalf("live %v, own %v, gateway has %+v", liveGrants(box), liveGrants(own), gw.conn.Machines)
	}
}

func TestMCPConnectCountsSleepingAgents(t *testing.T) {
	asleep := &herdrapi.AgentArchivedInfo{}
	hub := &fakeMCPTransport{
		mcpGrants: true,
		agents: []herdrapi.AgentInfo{
			{TerminalID: "h1", Name: strPtr("Awake")},
			{TerminalID: "h2", Name: strPtr("Asleep"), Archived: asleep},
			{TerminalID: "box/b1", MachineID: strPtr("box"), MachineLabel: strPtr("Box"), Archived: asleep},
			{TerminalID: "box/b2", MachineID: strPtr("box"), MachineLabel: strPtr("Box"), Archived: asleep},
		},
		grants: []herdrapi.McpGrantInfo{{GrantID: "g1", Agents: []herdrapi.McpAgentTarget{{TerminalID: "h2"}}}},
		inner:  map[string]*fakeMCPTransport{"box": {mcpGrants: true}},
	}
	m := Machine{Host: "hub.test", User: "u", Nickname: "Hub"}
	d, _ := setupMCPTestDesk(t, []Machine{m}, map[string]*fakeMCPTransport{machineID(m): hub}, nil)
	listed, err := d.MCPConnectListAgents(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(listed) != 2 || len(listed[0].Agents) != 1 || listed[0].Asleep != 1 ||
		listed[1].MachineLabel != "Box" || len(listed[1].Agents) != 0 || listed[1].Asleep != 2 || listed[1].Unavailable != "" {
		t.Fatalf("listed %+v", listed)
	}
	// One the connection may already use stays in its list, by name.
	view, err := d.MCPConnectionEditState(context.Background(), []MCPConnectionMachine{{HostID: "h", MachineLabel: "Hub", GrantID: "g1"}})
	if err != nil {
		t.Fatal(err)
	}
	if s := view.Machines[0]; len(s.Agents) != 2 || s.Agents[1].Name != "Asleep" || !s.Agents[1].Asleep || s.Agents[1].Gone || s.Asleep != 0 {
		t.Fatalf("edit state %+v", s)
	}
}

// The box is saved too but off the network: only the hub knows that its herdr is
// too old, and that is the thing to fix.
func TestMCPConnectSaysUpdateWhenOnlyTheHubKnows(t *testing.T) {
	hubM := Machine{Host: "hub.test", User: "u", Nickname: "Hub"}
	boxM := Machine{Host: "box.test", User: "u", Nickname: "Box"}
	hub := &fakeMCPTransport{
		mcpGrants: true,
		agents:    []herdrapi.AgentInfo{{TerminalID: "box.test/b1", MachineID: strPtr("box.test"), MachineLabel: strPtr("Box")}},
		inner: map[string]*fakeMCPTransport{"box.test": {
			listErr: &bridge.APIError{Code: "invalid_request", Message: "invalid request: unknown variant `mcp.grant.list`, expected one of `ping`"},
		}},
	}
	d, _ := setupMCPTestDesk(t, []Machine{hubM, boxM}, map[string]*fakeMCPTransport{
		machineID(hubM): hub, machineID(boxM): {pingErr: errors.New("connection refused")},
	}, nil)
	listed, err := d.MCPConnectListAgents(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(listed) != 2 || listed[1].MachineLabel != "Box" || listed[1].Unavailable != mcpUnavailableUpdateHerdr {
		t.Fatalf("listed %+v", listed)
	}
	view, err := d.MCPConnectionEditState(context.Background(), []MCPConnectionMachine{{HostID: "host-box", MachineLabel: "Box", GrantID: "g1"}})
	if err != nil {
		t.Fatal(err)
	}
	if s := view.Machines[0]; !s.Offline || s.Unavailable != mcpUnavailableUpdateHerdr || len(view.Others) != 1 {
		t.Fatalf("view %+v", view)
	}
}

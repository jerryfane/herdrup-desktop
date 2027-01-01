package main

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/jerryfane/herdrup-desktop/internal/bridge"
	"github.com/jerryfane/herdrup-desktop/internal/herdrapi"
)

var (
	routesHub  = Machine{Nickname: "Hub", Host: "hub.test", User: "u"}
	routesHub2 = Machine{Nickname: "Hub 2", Host: "hub2.test", User: "u"}
	routesBox  = Machine{Nickname: "Box", Host: "box.test", User: "u"}
	routesConn = []MCPConnectionMachine{{HostID: "host-x", MachineLabel: "Box", GrantID: "g1", AgentCount: 1}}

	errNoGrantCalls = &bridge.APIError{Code: "invalid_request", Message: "invalid request: unknown variant `mcp.grant.list`, expected one of `ping`"}
	errInnerGone    = &bridge.APIError{Code: "machine_not_found", Message: "no saved SSH machine is connected"}
)

func routesAgent(innerID, origin string) herdrapi.AgentInfo {
	return herdrapi.AgentInfo{TerminalID: innerID + "/t1", MachineID: strPtr(innerID), MachineLabel: strPtr(innerID), OriginMachineID: strPtr(origin)}
}

// holdingGrant has g1 live; it lists it and can revoke it.
func holdingGrant() *fakeMCPTransport {
	return &fakeMCPTransport{mcpGrants: true, activeGrant: map[string]bool{"g1": true},
		grants: []herdrapi.McpGrantInfo{{GrantID: "g1", Agents: []herdrapi.McpAgentTarget{{TerminalID: "t1"}}}}}
}

func routesDesk(t *testing.T, transports map[string]*fakeMCPTransport, saved ...Machine) (*Desk, *bool) {
	t.Helper()
	deleted := new(bool)
	d, _ := setupMCPTestDesk(t, saved, transports, func(w http.ResponseWriter, r *http.Request) {
		*deleted = r.Method == http.MethodDelete
		_, _ = w.Write([]byte(`{"ok":true}`))
	})
	return d, deleted
}

func routesEditState(t *testing.T, d *Desk) MCPMachineGrantEditState {
	t.Helper()
	view, err := d.MCPConnectionEditState(context.Background(), routesConn)
	if err != nil || len(view.Machines) != 1 {
		t.Fatalf("edit state %+v, %v", view, err)
	}
	return view.Machines[0]
}

func TestMCPConnectFindsAGrantOnAMachineWithoutAgents(t *testing.T) {
	quiet := holdingGrant()
	d, deleted := routesDesk(t, map[string]*fakeMCPTransport{
		machineID(routesHub): {mcpGrants: true, inner: map[string]*fakeMCPTransport{"quiet": quiet}},
	}, routesHub)
	if s := routesEditState(t, d); s.Revoked || s.Offline || s.MachineID != machineID(routesHub)+"/quiet" {
		t.Fatalf("edit state %+v", s)
	}
	d.mcpHostMachines = nil
	if err := d.MCPConnectionRevoke(context.Background(), "cid", routesConn); err != nil {
		t.Fatal(err)
	}
	if quiet.activeGrant["g1"] || !*deleted {
		t.Fatalf("grant live: %v, connection deleted: %v", quiet.activeGrant["g1"], *deleted)
	}
}

func TestMCPConnectKeepsAConnectionWhenNotEveryMachineWasAsked(t *testing.T) {
	for name, hub := range map[string]*fakeMCPTransport{
		"agents not listed":   {mcpGrants: true, agentsErr: errors.New("timed out")},
		"machines not listed": {mcpGrants: true, statusErr: errors.New("timed out")},
		"quiet machine offline": {mcpGrants: true, inner: map[string]*fakeMCPTransport{
			"quiet": {listErr: errInnerGone, revokeErr: errInnerGone}}},
	} {
		t.Run(name, func(t *testing.T) {
			d, deleted := routesDesk(t, map[string]*fakeMCPTransport{machineID(routesHub): hub}, routesHub)
			if s := routesEditState(t, d); s.Revoked || !s.Offline {
				t.Fatalf("edit state %+v", s)
			}
			if err := d.MCPConnectionRevoke(context.Background(), "cid", routesConn); err == nil || *deleted {
				t.Fatalf("revoke: %v, connection deleted: %v", err, *deleted)
			}
		})
	}
}

func TestMCPConnectOldHerdrBehindHubHoldsNoGrant(t *testing.T) {
	d, deleted := routesDesk(t, map[string]*fakeMCPTransport{machineID(routesHub): {
		mcpGrants: true,
		agents:    []herdrapi.AgentInfo{routesAgent("old", "origin-old")},
		inner:     map[string]*fakeMCPTransport{"old": {listErr: errNoGrantCalls, revokeErr: errNoGrantCalls}},
	}}, routesHub)
	if s := routesEditState(t, d); !s.Revoked || s.Offline {
		t.Fatalf("edit state %+v", s)
	}
	if err := d.MCPConnectionRevoke(context.Background(), "cid", routesConn); err != nil || !*deleted {
		t.Fatalf("revoke: %v, connection deleted: %v", err, *deleted)
	}
}

func TestMCPConnectKeepsTheDirectRoute(t *testing.T) {
	setup := func(t *testing.T) (*Desk, *fakeMCPTransport, *fakeMCPTransport) {
		box := holdingGrant()
		hub := &fakeMCPTransport{mcpGrants: true, agents: []herdrapi.AgentInfo{routesAgent("box", "origin-box")}, inner: map[string]*fakeMCPTransport{"box": box}}
		d, _ := routesDesk(t, map[string]*fakeMCPTransport{machineID(routesHub): hub, machineID(routesBox): box}, routesHub, routesBox)
		return d, hub, box
	}
	t.Run("the edit sheet", func(t *testing.T) {
		d, _, _ := setup(t)
		d.rememberMCPHostMachine("host-x", machineID(routesBox))
		if s := routesEditState(t, d); s.MachineID != machineID(routesBox) {
			t.Fatalf("edit state %+v", s)
		}
		d.rememberMCPHostMachine("host-x", machineID(routesHub)+"/box")
		if got := d.lookupMCPHostMachine("host-x"); got != machineID(routesBox) {
			t.Fatalf("remembered %q", got)
		}
	})
	t.Run("the hub is down", func(t *testing.T) {
		d, hub, box := setup(t)
		d.rememberMCPHostMachine("host-x", machineID(routesHub)+"/box")
		hub.pingErr = errors.New("timed out")
		if err := d.MCPConnectionRevoke(context.Background(), "cid", routesConn); err != nil || box.activeGrant["g1"] {
			t.Fatalf("revoke: %v, grant live: %v", err, box.activeGrant["g1"])
		}
	})
}

// Every machine behind the hub holds its answer until all three were asked.
func TestMCPConnectAsksMachinesBehindHubTogether(t *testing.T) {
	for name, call := range map[string]func(*Desk) error{
		"edit state": func(d *Desk) error { _, err := d.MCPConnectionEditState(context.Background(), routesConn); return err },
		"counts":     func(d *Desk) error { _, err := d.MCPConnectionGrantCounts(context.Background()); return err },
		"revoke":     func(d *Desk) error { return d.MCPConnectionRevoke(context.Background(), "cid", routesConn) },
	} {
		t.Run(name, func(t *testing.T) {
			asked, all := make(chan struct{}, 3), make(chan struct{})
			go func() {
				for range 3 {
					<-asked
				}
				close(all)
			}()
			meet := func(string) {
				asked <- struct{}{}
				select {
				case <-all:
				case <-time.After(2 * time.Second):
					t.Error("asked one after another")
				}
			}
			hub := &fakeMCPTransport{mcpGrants: true, inner: map[string]*fakeMCPTransport{}}
			for _, id := range []string{"a", "b", "c"} {
				hub.agents = append(hub.agents, routesAgent(id, "origin-"+id))
				hub.inner[id] = &fakeMCPTransport{onCall: meet}
			}
			d, _ := routesDesk(t, map[string]*fakeMCPTransport{machineID(routesHub): hub}, routesHub)
			if err := call(d); err != nil {
				t.Fatal(err)
			}
		})
	}
}

func TestMCPConnectListsTheRouteThatWorks(t *testing.T) {
	hub := func(id string, box *fakeMCPTransport) *fakeMCPTransport {
		return &fakeMCPTransport{mcpGrants: true, agents: []herdrapi.AgentInfo{routesAgent(id, "origin-box")}, inner: map[string]*fakeMCPTransport{id: box}}
	}
	check := func(t *testing.T, d *Desk, want string) {
		t.Helper()
		listed, err := d.MCPConnectListAgents(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		var got []string
		for _, m := range listed {
			if m.MachineLabel != "Hub" && m.MachineLabel != "Hub 2" {
				got = append(got, m.MachineID+" "+m.Unavailable)
			}
		}
		if len(got) != 1 || got[0] != want+" " {
			t.Fatalf("listed %q, want only %q", got, want)
		}
	}
	t.Run("second hub", func(t *testing.T) {
		d, _ := routesDesk(t, map[string]*fakeMCPTransport{
			machineID(routesHub):  hub("one", &fakeMCPTransport{listErr: errInnerGone}),
			machineID(routesHub2): hub("two", &fakeMCPTransport{}),
		}, routesHub, routesHub2)
		check(t, d, machineID(routesHub2)+"/two")
	})
	t.Run("saved machine offline", func(t *testing.T) {
		d, _ := routesDesk(t, map[string]*fakeMCPTransport{
			machineID(routesHub): hub("box", &fakeMCPTransport{}),
		}, routesBox, routesHub)
		d.mobilePush.originToMachine = map[string]string{"origin-box": machineID(routesBox)}
		check(t, d, machineID(routesHub)+"/box")
	})
}

func TestMCPConnectFailedPingIsNotAnOldHerdr(t *testing.T) {
	d, _ := routesDesk(t, map[string]*fakeMCPTransport{machineID(routesHub): {mcpGrants: true, pingErr: errors.New("timed out")}}, routesHub)
	listed, err := d.MCPConnectListAgents(context.Background())
	if err != nil || len(listed) != 1 || listed[0].Unavailable != mcpUnavailableUnreachable {
		t.Fatalf("listed %+v, %v", listed, err)
	}

	f := setupShare(t)
	f.mcp.pingErr = errors.New("timed out")
	if got := f.shareFar(t); got.ShareURL != "" || got.ShareReason == "" || strings.Contains(strings.ToLower(got.ShareReason), "update") {
		t.Fatalf("answer %+v", got)
	}
}

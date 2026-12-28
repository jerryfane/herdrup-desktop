package bridge_test

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/jerryfane/herdrup-desktop/internal/bridge"
	"github.com/jerryfane/herdrup-desktop/internal/fakeherdr"
)

func TestOrdinaryHerdrFallbackRememberAndRecover(t *testing.T) {
	var upgraded atomic.Bool
	m := startMachine(t, func(s *fakeherdr.Server) {
		s.OrdinaryHerdr = true
		s.Handle = func(method string, params json.RawMessage) (any, *fakeherdr.APIError) {
			if method == "ping" {
				if upgraded.Load() {
					return map[string]any{
						"type": "pong", "version": "0.9.6", "protocol": 22,
						"capabilities": map[string]any{"api_bridge_multi": true},
					}, nil
				}
				return map[string]any{
					"type": "pong", "version": "0.9.5", "protocol": 22,
					"capabilities": map[string]any{"live_handoff": true, "endpoint_protocol_generation": 1},
				}, nil
			}
			return echoHandler(method, params)
		}
	})

	ctx := context.Background()
	c := m.dial(t)

	// 1. First call discovers missing api-bridge ("unknown command: api-bridge", exit 2)
	//    and transparently succeeds over remote-api-bridge.
	var pong struct {
		Version string `json:"version"`
	}
	if err := c.Call(ctx, "ping", nil, &pong); err != nil {
		t.Fatalf("first ping on ordinary herdr failed: %v", err)
	}
	if pong.Version != "0.9.5" {
		t.Fatalf("got version %q, want 0.9.5", pong.Version)
	}
	if !c.UsingRemoteBridge() {
		t.Fatal("expected UsingRemoteBridge() == true after fallback")
	}

	// 2. Subsequent calls and streams go directly to remote-api-bridge without trying api-bridge.
	beforeCmds := len(m.srv.Commands())
	var res struct{ Method string }
	if err := c.Call(ctx, "agent.list", nil, &res); err != nil {
		t.Fatalf("agent.list on ordinary herdr failed: %v", err)
	}
	if res.Method != "agent.list" {
		t.Fatalf("got %q, want agent.list", res.Method)
	}
	st, err := c.OpenStream(ctx, "events.subscribe", nil)
	if err != nil {
		t.Fatalf("OpenStream on ordinary herdr failed: %v", err)
	}
	if _, err := st.Next(); err != nil {
		t.Fatalf("OpenStream Next failed: %v", err)
	}
	_ = st.Close()
	for _, cmd := range m.srv.Commands()[beforeCmds:] {
		if strings.Contains(cmd, " api-bridge") {
			t.Fatalf("unexpected api-bridge call after fallback was learned: %q", cmd)
		}
	}

	// 3. Reconnecting to the same host remembers remote-api-bridge per host (zero api-bridge calls).
	_ = c.Close()
	beforeReconnect := len(m.srv.Commands())
	c2 := m.dial(t)
	if !c2.UsingRemoteBridge() {
		t.Fatal("expected reconnected client to remember remote-api-bridge per host")
	}
	// Ping first: any other first call probes with a ping in the background, which
	// could still be on its way when the host is upgraded below.
	if err := c2.Call(ctx, "ping", nil, &pong); err != nil {
		t.Fatalf("ping after reconnect failed: %v", err)
	}
	if err := c2.Call(ctx, "agent.list", nil, &res); err != nil {
		t.Fatalf("agent.list after reconnect failed: %v", err)
	}
	for _, cmd := range m.srv.Commands()[beforeReconnect:] {
		if strings.Contains(cmd, " api-bridge") {
			t.Fatalf("reconnected client should remember remote-api-bridge, got %q", cmd)
		}
	}

	// 4. After the host updates to our fork, ping advertises api_bridge_multi and
	//    the client returns to the fork's api-bridge path automatically.
	m.srv.UpgradeToFork()
	upgraded.Store(true)
	// The ping opens the api-bridge channel in the background, so that command
	// can come before or after the next call: count it from here.
	beforeUpgrade := len(m.srv.Commands())
	if err := c2.Call(ctx, "ping", nil, &pong); err != nil {
		t.Fatalf("ping after upgrade failed: %v", err)
	}
	if pong.Version != "0.9.6" {
		t.Fatalf("got version %q after upgrade, want 0.9.6", pong.Version)
	}
	if c2.UsingRemoteBridge() {
		t.Fatal("expected UsingRemoteBridge() == false after host updated to fork")
	}
	beforeForkCalls := len(m.srv.Commands())
	if err := c2.Call(ctx, "agent.list", nil, &res); err != nil {
		t.Fatalf("agent.list after upgrade failed: %v", err)
	}
	sawAPIBridge := false
	for _, cmd := range m.srv.Commands()[beforeForkCalls:] {
		if strings.Contains(cmd, "remote-api-bridge") {
			t.Fatalf("still used remote-api-bridge after upgrade: %q", cmd)
		}
	}
	for _, cmd := range m.srv.Commands()[beforeUpgrade:] {
		if strings.Contains(cmd, " api-bridge") {
			sawAPIBridge = true
		}
	}
	if !sawAPIBridge {
		t.Fatalf("expected api-bridge after upgrade, commands: %q", m.srv.Commands()[beforeUpgrade:])
	}
}

func TestForkHostNeverUsesRemoteBridgeForNormalCalls(t *testing.T) {
	m := startMachine(t, nil)
	c := m.dial(t)
	ctx := context.Background()
	for _, method := range []string{"ping", "agent.list", "pane.list"} {
		var res struct{ Method string }
		if err := c.Call(ctx, method, nil, &res); err != nil {
			t.Fatalf("%s failed: %v", method, err)
		}
	}
	if c.UsingRemoteBridge() {
		t.Fatal("fork host should not use remote-api-bridge")
	}
	for _, cmd := range m.srv.Commands() {
		if strings.Contains(cmd, "remote-api-bridge") {
			t.Fatalf("fork host unexpectedly ran remote-api-bridge: %q", cmd)
		}
	}
}

func TestOtherErrorsAreNotMistakenForMissingAPIBridge(t *testing.T) {
	// Not installed (exit 127) must stay ErrHerdrNotInstalled and never fall back.
	m := startMachine(t, func(s *fakeherdr.Server) { s.NotInstalled = true })
	c := m.dial(t)
	err := c.Call(context.Background(), "ping", nil, nil)
	if !errors.Is(err, bridge.ErrHerdrNotInstalled) {
		t.Fatalf("got %v, want ErrHerdrNotInstalled", err)
	}
	if c.UsingRemoteBridge() {
		t.Fatal("NotInstalled must not mark remote-api-bridge")
	}
	for _, cmd := range m.srv.Commands() {
		if strings.Contains(cmd, "remote-api-bridge") {
			t.Fatalf("NotInstalled must not try remote-api-bridge: %q", cmd)
		}
	}
}

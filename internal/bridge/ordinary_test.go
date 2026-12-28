package bridge_test

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"sync/atomic"
	"testing"
	"time"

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

	// 3. Reconnecting starts fresh and learns remote-api-bridge on its first ping,
	//    then uses it directly for subsequent calls.
	_ = c.Close()
	c2 := m.dial(t)
	if err := c2.Call(ctx, "ping", nil, &pong); err != nil {
		t.Fatalf("ping after reconnect failed: %v", err)
	}
	if !c2.UsingRemoteBridge() {
		t.Fatal("expected reconnected client to learn remote-api-bridge on first ping")
	}
	beforeReconnect := len(m.srv.Commands())
	if err := c2.Call(ctx, "agent.list", nil, &res); err != nil {
		t.Fatalf("agent.list after reconnect failed: %v", err)
	}
	for _, cmd := range m.srv.Commands()[beforeReconnect:] {
		if strings.Contains(cmd, " api-bridge") {
			t.Fatalf("reconnected client should use remote-api-bridge after ping, got %q", cmd)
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

func TestTwoUsersSameHostDoNotShareRemoteBridge(t *testing.T) {
	var upgraded atomic.Bool
	m := startMachine(t, func(s *fakeherdr.Server) {
		s.OrdinaryHerdr = true
		s.Handle = func(method string, params json.RawMessage) (any, *fakeherdr.APIError) {
			if method == "ping" {
				return fakeherdr.Pong(upgraded.Load()), nil
			}
			return echoHandler(method, params)
		}
	})
	ctx := context.Background()
	c1 := m.dial(t)
	if err := c1.Call(ctx, "ping", nil, nil); err != nil {
		t.Fatalf("c1 ping: %v", err)
	}
	if !c1.UsingRemoteBridge() {
		t.Fatal("c1 should use remote-api-bridge")
	}
	_ = c1.Close()

	// Another user (or upgraded herdr) on the same host:port must not inherit c1's flag.
	m.srv.UpgradeToFork()
	upgraded.Store(true)
	before := len(m.srv.Commands())
	c2 := m.dial(t)
	if c2.UsingRemoteBridge() {
		t.Fatal("c2 inherited remote-api-bridge from another connection to the same host:port")
	}
	if err := c2.Call(ctx, "ping", nil, nil); err != nil {
		t.Fatalf("c2 ping: %v", err)
	}
	for _, cmd := range m.srv.Commands()[before:] {
		if strings.Contains(cmd, "remote-api-bridge") {
			t.Fatalf("c2 unexpectedly used remote-api-bridge: %q", cmd)
		}
	}
}

func TestOpenStreamCloseDuringOrdinaryFallback(t *testing.T) {
	m := startMachine(t, func(s *fakeherdr.Server) {
		s.OrdinaryHerdr = true
		s.Events = func(ctx context.Context, _ func([]byte) error) {
			<-ctx.Done()
		}
	})
	for i := range 20 {
		c := m.dial(t)
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		st, err := c.OpenStream(ctx, "events.subscribe", nil)
		if err != nil {
			cancel()
			_ = c.Close()
			t.Fatalf("OpenStream: %v", err)
		}
		if i == 0 {
			// Deterministic case: Close runs before Next sees the missing api-bridge.
			_ = st.Close()
		}
		done := make(chan error, 1)
		go func() {
			for {
				if _, err := st.Next(); err != nil {
					done <- err
					return
				}
			}
		}()
		if i > 0 {
			_ = st.Close()
		}
		select {
		case <-done:
		case <-time.After(500 * time.Millisecond):
			cancel()
			_ = c.Close()
			t.Fatalf("iter %d: Stream.Next remained blocked 500ms after Close", i)
		}
		cancel()
		_ = c.Close()
	}
}

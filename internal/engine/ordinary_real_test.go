package engine_test

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/binary"
	"encoding/pem"
	"errors"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"

	"github.com/jerryfane/herdrup-desktop/internal/bridge"
	"github.com/jerryfane/herdrup-desktop/internal/engine"
	"github.com/jerryfane/herdrup-desktop/internal/herdrapi"
)

// TestRealOrdinaryHerdrBinary runs our real bridge + engine client end-to-end
// against a real ordinary herdr binary (e.g. herdrdev/herdr v0.9.5) pointed to
// by ORDINARY_HERDR_BIN. Skipped when the env var is unset.
func TestRealOrdinaryHerdrBinary(t *testing.T) {
	bin := strings.TrimSpace(os.Getenv("ORDINARY_HERDR_BIN"))
	if bin == "" {
		t.Skip("ORDINARY_HERDR_BIN is not set")
	}
	absBin, err := filepath.Abs(bin)
	if err != nil {
		t.Fatalf("resolve ORDINARY_HERDR_BIN: %v", err)
	}
	info, err := os.Stat(absBin)
	if err != nil || info.IsDir() {
		t.Fatalf("ORDINARY_HERDR_BIN %q is not a file: %v", absBin, err)
	}

	tmp := t.TempDir()
	binDir := filepath.Join(tmp, "bin")
	cfgDir := filepath.Join(tmp, "cfg", "herdr")
	stateDir := filepath.Join(tmp, "state")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(cfgDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(stateDir, 0o755); err != nil {
		t.Fatal(err)
	}
	// Expose the target binary as `herdr` on PATH inside our isolated SSH env.
	if err := os.Symlink(absBin, filepath.Join(binDir, "herdr")); err != nil {
		t.Fatal(err)
	}
	cfgPath := filepath.Join(cfgDir, "config.toml")
	if err := os.WriteFile(cfgPath, []byte("[experimental]\nallow_nested = true\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	sockPath := filepath.Join(tmp, "herdr.sock")
	clientSockPath := filepath.Join(tmp, "herdr-client.sock")

	isoEnv := []string{
		"PATH=" + binDir + ":/usr/local/bin:/usr/bin:/bin",
		"HOME=" + tmp,
		"TERM=xterm-256color",
		"SHELL=/bin/sh",
		"XDG_CONFIG_HOME=" + filepath.Join(tmp, "cfg"),
		"XDG_STATE_HOME=" + stateDir,
		"HERDR_CONFIG_PATH=" + cfgPath,
		"HERDR_SOCKET_PATH=" + sockPath,
		"HERDR_CLIENT_SOCKET_PATH=" + clientSockPath,
	}

	// Start the isolated ordinary herdr server.
	srvCmd := exec.Command(absBin, "server")
	srvCmd.Env = isoEnv
	if err := srvCmd.Start(); err != nil {
		t.Fatalf("start ordinary herdr server: %v", err)
	}
	t.Cleanup(func() {
		stop := exec.Command(absBin, "server", "stop")
		stop.Env = isoEnv
		_ = stop.Run()
		done := make(chan error, 1)
		go func() { done <- srvCmd.Wait() }()
		select {
		case <-done:
		case <-time.After(3 * time.Second):
			_ = srvCmd.Process.Kill()
			<-done
		}
	})

	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		if _, err := os.Stat(sockPath); err == nil {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if _, err := os.Stat(sockPath); err != nil {
		t.Fatalf("herdr server socket %s never appeared", sockPath)
	}

	// Start a local SSH server that runs commands in isoEnv (just like SSH to a remote host).
	host, port, clientKey := startLocalExecSSH(t, isoEnv)
	pins := memPins{}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	bc, err := bridge.Dial(ctx, bridge.Config{
		Host: host, Port: port, User: "tester", KeyPEM: clientKey, Pins: pins,
	})
	if err != nil {
		t.Fatalf("bridge.Dial: %v", err)
	}
	defer bc.Close()
	c := engine.New(engine.Bridge(bc))

	// 1. Connect + Ping: must fall back from missing api-bridge to remote-api-bridge.
	pong, err := c.Ping(ctx)
	if err != nil {
		t.Fatalf("Ping: %v", err)
	}
	if !bc.UsingRemoteBridge() {
		t.Fatal("expected bridge.Client to use remote-api-bridge for ordinary herdr")
	}
	if pong.Version == "" || pong.Protocol == 0 {
		t.Fatalf("unexpected pong: %+v", pong)
	}
	t.Logf("connected to ordinary herdr %s (protocol %d)", pong.Version, pong.Protocol)
	if pong.Capabilities != nil {
		if pong.Capabilities.APIBridgeMulti || pong.Capabilities.EventsV2 ||
			pong.Capabilities.AgentTranscript || pong.Capabilities.ServerUpdate ||
			pong.Capabilities.AgentGroups || pong.Capabilities.AgentAvatar ||
			pong.Capabilities.AgentAnswer || pong.Capabilities.PaneHistory {
			t.Fatalf("ordinary herdr unexpectedly advertised fork capabilities: %+v", pong.Capabilities)
		}
	}

	// 2. Create a workspace so we have a live pane to inspect and drive.
	if err := bc.Call(ctx, "workspace.create", map[string]any{"cwd": tmp}, nil); err != nil {
		t.Fatalf("workspace.create: %v", err)
	}

	// 3. Agent list + pane list + session.snapshot (state).
	agents, err := c.AgentList(ctx, herdrapi.AgentListParams{})
	if err != nil {
		t.Fatalf("AgentList: %v", err)
	}
	t.Logf("agent.list returned %d agents", len(agents.Agents))

	panes, err := c.PaneList(ctx)
	if err != nil {
		t.Fatalf("PaneList: %v", err)
	}
	if len(panes.Panes) == 0 {
		t.Fatal("pane.list returned 0 panes after workspace.create")
	}
	paneID := panes.Panes[0].PaneID
	if paneID == "" || panes.Panes[0].WorkspaceID == "" || panes.Panes[0].TabID == "" {
		t.Fatalf("pane.list missing expected fields: %+v", panes.Panes[0])
	}

	var snap struct {
		Type     string `json:"type"`
		Snapshot struct {
			Version  string `json:"version"`
			Protocol int    `json:"protocol"`
		} `json:"snapshot"`
	}
	if err := bc.Call(ctx, "session.snapshot", nil, &snap); err != nil {
		t.Fatalf("session.snapshot: %v", err)
	}
	if snap.Type != "session_snapshot" || snap.Snapshot.Version == "" {
		t.Fatalf("unexpected session.snapshot: %+v", snap)
	}

	// 4. Read the screen via pane.read (visible ANSI).
	ansi := herdrapi.ReadFormatAnsi
	initial, err := c.PaneRead(ctx, herdrapi.PaneReadParams{
		PaneID: paneID, Source: herdrapi.ReadSourceVisible, Format: &ansi,
	})
	if err != nil {
		t.Fatalf("PaneRead: %v", err)
	}
	if initial.Read.PaneID != paneID || initial.Read.WorkspaceID == "" || initial.Read.TabID == "" {
		t.Fatalf("PaneRead missing expected fields: %+v", initial.Read)
	}

	// 5. Send text and keys, then confirm output appears on screen via pane.read.
	const marker = "ORDINARY_HERDR_OK_42"
	if err := c.PaneSendText(ctx, paneID, "echo "+marker); err != nil {
		t.Fatalf("PaneSendText: %v", err)
	}
	if err := bc.Call(ctx, "pane.send_keys", map[string]any{"pane_id": paneID, "keys": []string{"Enter"}}, nil); err != nil {
		t.Fatalf("pane.send_keys: %v", err)
	}
	seen := false
	readDeadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(readDeadline) {
		r, err := c.PaneRead(ctx, herdrapi.PaneReadParams{
			PaneID: paneID, Source: herdrapi.ReadSourceVisible, Format: &ansi,
		})
		if err == nil && strings.Contains(r.Read.Text, marker) {
			seen = true
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
	if !seen {
		t.Fatalf("screen did not show %q after pane.send_text + pane.send_keys", marker)
	}

	// 6. Missing fork methods must be reported as *engine.ErrUnsupported (missing, not an unexpected error).
	assertUnsupported := func(name string, err error) {
		t.Helper()
		var u *engine.ErrUnsupported
		if !errors.As(err, &u) {
			t.Errorf("%s: got %T (%v), want *engine.ErrUnsupported", name, err, err)
		}
	}
	_, err = c.PaneStream(ctx, herdrapi.PaneStreamParams{PaneID: paneID})
	assertUnsupported("pane.stream", err)
	_, err = c.GramList(ctx, herdrapi.GramListParams{})
	assertUnsupported("gram.list", err)
	_, err = c.AgentTranscript(ctx, herdrapi.AgentTranscriptParams{Target: paneID})
	assertUnsupported("agent.transcript", err)
	_, err = c.UpdateCheck(ctx)
	assertUnsupported("server.update_check", err)
	err = c.PaneSize(ctx, herdrapi.PaneSetPtySizeParams{PaneID: &paneID, Cols: 80, Rows: 24})
	assertUnsupported("pane.set_pty_size", err)

	// 6b. Split and zoom: verify pane.list scroll.viewport_rows stays accurate
	// even when pane.layout rect shrinks on split without an attached client,
	// and pane.layout reports zoomed=true with the full area when zoomed.
	if err := bc.Call(ctx, "pane.split", map[string]any{"pane_id": paneID, "direction": "down"}, nil); err != nil {
		t.Fatalf("pane.split: %v", err)
	}
	splitPanes, err := c.PaneList(ctx)
	if err != nil {
		t.Fatalf("PaneList after split: %v", err)
	}
	if len(splitPanes.Panes) < 2 {
		t.Fatalf("expected >=2 panes after split, got %d", len(splitPanes.Panes))
	}
	var p1Viewport uint64
	for _, p := range splitPanes.Panes {
		if p.PaneID == paneID && p.Scroll != nil {
			p1Viewport = p.Scroll.ViewportRows
		}
	}
	if p1Viewport == 0 {
		t.Fatalf("pane.list missing scroll.viewport_rows for %s after split", paneID)
	}
	splitLayout, err := c.PaneLayout(ctx, paneID)
	if err != nil {
		t.Fatalf("PaneLayout after split: %v", err)
	}
	if splitLayout.Layout.Area.Width == 0 || len(splitLayout.Layout.Panes) < 2 {
		t.Fatalf("unexpected split layout: %+v", splitLayout.Layout)
	}
	if err := bc.Call(ctx, "pane.zoom", map[string]any{"pane_id": paneID}, nil); err != nil {
		t.Fatalf("pane.zoom: %v", err)
	}
	zoomLayout, err := c.PaneLayout(ctx, paneID)
	if err != nil {
		t.Fatalf("PaneLayout after zoom: %v", err)
	}
	if !zoomLayout.Layout.Zoomed || zoomLayout.Layout.FocusedPaneID != paneID {
		t.Fatalf("expected zoomed=true focused=%s, got zoomed=%v focused=%s", paneID, zoomLayout.Layout.Zoomed, zoomLayout.Layout.FocusedPaneID)
	}

	// 7. Reconnect to the same host: first ping learns remote-api-bridge cleanly.
	bc2, err := bridge.Dial(ctx, bridge.Config{
		Host: host, Port: port, User: "tester", KeyPEM: clientKey, Pins: pins,
	})
	if err != nil {
		t.Fatalf("second bridge.Dial: %v", err)
	}
	defer bc2.Close()
	c2 := engine.New(engine.Bridge(bc2))
	if _, err := c2.Ping(ctx); err != nil {
		t.Fatalf("second Ping: %v", err)
	}
	if !bc2.UsingRemoteBridge() {
		t.Fatal("expected reconnected client to learn remote-api-bridge on first ping")
	}
}

func startLocalExecSSH(t *testing.T, env []string) (host string, port int, clientKeyPEM []byte) {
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
	pemBlock, err := ssh.MarshalPrivateKey(clientPriv, "")
	if err != nil {
		t.Fatal(err)
	}
	clientKeyPEM = pem.EncodeToMemory(pemBlock)
	authPub, err := ssh.NewPublicKey(clientPub)
	if err != nil {
		t.Fatal(err)
	}

	cfg := &ssh.ServerConfig{
		PublicKeyCallback: func(_ ssh.ConnMetadata, key ssh.PublicKey) (*ssh.Permissions, error) {
			if string(key.Marshal()) == string(authPub.Marshal()) {
				return &ssh.Permissions{}, nil
			}
			return nil, errors.New("unauthorized")
		},
	}
	cfg.AddHostKey(hostSigner)

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })

	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			go serveLocalSSH(conn, cfg, env)
		}
	}()

	addr := ln.Addr().(*net.TCPAddr)
	return addr.IP.String(), addr.Port, clientKeyPEM
}

func serveLocalSSH(nc net.Conn, cfg *ssh.ServerConfig, env []string) {
	defer nc.Close()
	sc, chans, reqs, err := ssh.NewServerConn(nc, cfg)
	if err != nil {
		return
	}
	defer sc.Close()
	go ssh.DiscardRequests(reqs)
	for newChan := range chans {
		if newChan.ChannelType() != "session" {
			_ = newChan.Reject(ssh.UnknownChannelType, "unsupported")
			continue
		}
		ch, chReqs, err := newChan.Accept()
		if err != nil {
			continue
		}
		go func(ch ssh.Channel, reqs <-chan *ssh.Request) {
			defer ch.Close()
			for req := range reqs {
				if req.Type != "exec" || len(req.Payload) < 4 {
					if req.WantReply {
						_ = req.Reply(false, nil)
					}
					continue
				}
				n := binary.BigEndian.Uint32(req.Payload[:4])
				if int(4+n) > len(req.Payload) {
					if req.WantReply {
						_ = req.Reply(false, nil)
					}
					continue
				}
				cmdline := string(req.Payload[4 : 4+n])
				if req.WantReply {
					_ = req.Reply(true, nil)
				}
				cmd := exec.Command("/bin/sh", "-c", cmdline)
				cmd.Env = env
				cmd.Stdin = ch
				cmd.Stdout = ch
				cmd.Stderr = ch.Stderr()
				exitCode := uint32(0)
				if err := cmd.Run(); err != nil {
					var ee *exec.ExitError
					if errors.As(err, &ee) {
						exitCode = uint32(ee.ExitCode())
					} else {
						exitCode = 1
					}
				}
				var status [4]byte
				binary.BigEndian.PutUint32(status[:], exitCode)
				_, _ = ch.SendRequest("exit-status", false, status[:])
				_ = ch.CloseWrite()
				return
			}
		}(ch, chReqs)
	}
}

type memPins map[string]string

func (m memPins) Pin(addr string) (string, bool, error) { fp, ok := m[addr]; return fp, ok, nil }
func (m memPins) SetPin(addr, fp string) error          { m[addr] = fp; return nil }

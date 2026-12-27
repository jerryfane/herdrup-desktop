package main

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/binary"
	"encoding/pem"
	"errors"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/jerryfane/herdrup-desktop/internal/bridge"
	"github.com/jerryfane/herdrup-desktop/internal/herdrapi"
	"golang.org/x/crypto/ssh"
)

func startLocalExecSSHForDesk(t *testing.T, delay time.Duration) *bridge.Client {
	t.Helper()
	_, hostPriv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	hostKey, err := ssh.NewSignerFromKey(hostPriv)
	if err != nil {
		t.Fatal(err)
	}
	_, clientPriv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	clientSigner, err := ssh.NewSignerFromKey(clientPriv)
	if err != nil {
		t.Fatal(err)
	}
	block, err := ssh.MarshalPrivateKey(clientPriv, "")
	if err != nil {
		t.Fatal(err)
	}

	srvCfg := &ssh.ServerConfig{
		PublicKeyCallback: func(_ ssh.ConnMetadata, key ssh.PublicKey) (*ssh.Permissions, error) {
			if bytes.Equal(key.Marshal(), clientSigner.PublicKey().Marshal()) {
				return &ssh.Permissions{}, nil
			}
			return nil, errors.New("unauthorized")
		},
	}
	srvCfg.AddHostKey(hostKey)

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })

	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func(c net.Conn) {
				sc, chans, reqs, err := ssh.NewServerConn(c, srvCfg)
				if err != nil {
					_ = c.Close()
					return
				}
				defer sc.Close()
				go ssh.DiscardRequests(reqs)
				for nc := range chans {
					if nc.ChannelType() != "session" {
						_ = nc.Reject(ssh.UnknownChannelType, "only sessions")
						continue
					}
					go func(nc ssh.NewChannel) {
						ch, creqs, err := nc.Accept()
						if err != nil {
							return
						}
						defer ch.Close()
						for req := range creqs {
							if req.Type != "exec" {
								_ = req.Reply(false, nil)
								continue
							}
							var payload struct{ Command string }
							if err := ssh.Unmarshal(req.Payload, &payload); err != nil {
								_ = req.Reply(false, nil)
								return
							}
							_ = req.Reply(true, nil)
							go ssh.DiscardRequests(creqs)
							if delay > 0 {
								time.Sleep(delay)
							}
							cmd := exec.Command("/bin/sh", "-c", payload.Command)
							cmd.Stdin = ch
							cmd.Stdout = ch
							cmd.Stderr = ch.Stderr()
							err = cmd.Run()
							code := 0
							if err != nil {
								var exitErr *exec.ExitError
								if errors.As(err, &exitErr) {
									code = exitErr.ExitCode()
								} else {
									code = 1
								}
							}
							_, _ = ch.SendRequest("exit-status", false, binary.BigEndian.AppendUint32(nil, uint32(code)))
							return
						}
					}(nc)
				}
			}(c)
		}
	}()

	host, portStr, _ := net.SplitHostPort(ln.Addr().String())
	port, _ := strconv.Atoi(portStr)
	client, err := bridge.Dial(context.Background(), bridge.Config{
		Host:   host,
		Port:   port,
		User:   "dev",
		KeyPEM: pem.EncodeToMemory(block),
		Pins:   bridge.NewFilePinStore(filepath.Join(t.TempDir(), "pins.json")),
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = client.Close() })
	return client
}

func deskWithOwnerView(t *testing.T, client *bridge.Client, cwd string, own bool, guest bool) (*Desk, string) {
	t.Helper()
	d := newDesk(t.TempDir())
	viewCtx, viewCancel := context.WithCancel(context.Background())
	t.Cleanup(viewCancel)

	cwdCopy := cwd
	l := &link{
		id:         "dev@127.0.0.1:22",
		session:    "default",
		sessionGen: 1,
		client:     client,
		agents: []herdrapi.AgentInfo{
			{PaneID: "w1:p1", Cwd: &cwdCopy},
		},
	}
	if guest {
		l.client = nil
	}
	token := "view-tok-1"
	v := &interaction{
		AgentView: AgentView{
			Token:  token,
			PaneID: "w1:p1",
			Guest:  guest,
		},
		at:         boardSession{l, l.client, l.sessionGen},
		ctx:        viewCtx,
		cancel:     viewCancel,
		guestShare: guestShareRoute{own: own},
		cwd:        cwd,
	}
	d.mu.Lock()
	d.link = l
	d.interaction = v
	d.mu.Unlock()
	return d, token
}

func TestChatFileOwnerReadsRegularFilesAndImages(t *testing.T) {
	client := startLocalExecSSHForDesk(t, 0)

	base := t.TempDir()
	// Simulate a worktree cwd inside a hidden parent directory like /root/.cache/worktrees/repo.
	cwd := filepath.Join(base, ".cache", "worktrees", "repo")
	if err := os.MkdirAll(filepath.Join(cwd, "src"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(cwd, "docs"), 0o755); err != nil {
		t.Fatal(err)
	}
	outside := filepath.Join(base, "artifacts")
	if err := os.MkdirAll(outside, 0o755); err != nil {
		t.Fatal(err)
	}

	tsBody := []byte("export const answer = 42;\n")
	mdBody := []byte("# Heading\n\nBody text.\n")
	htmlBody := []byte("<!doctype html><h1>Hi</h1>")
	makeBody := []byte("all:\n\techo ok\n")
	pngBody := append([]byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'}, []byte("fake-png-chunks")...)
	jpgBody := []byte{0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10}
	gifBody := []byte("GIF89a\x01\x00\x01\x00")
	webpBody := []byte("RIFF\x10\x00\x00\x00WEBPdata")

	for path, body := range map[string][]byte{
		filepath.Join(cwd, "src", "hello.ts"):       tsBody,
		filepath.Join(cwd, "docs", "guide.md"):      mdBody,
		filepath.Join(cwd, "preview.html"):          htmlBody,
		filepath.Join(cwd, "Makefile"):              makeBody,
		filepath.Join(cwd, ".env"):                  []byte("SECRET=1\n"),
		filepath.Join(outside, "combo-preview.png"): pngBody,
		filepath.Join(outside, "photo.jpg"):         jpgBody,
		filepath.Join(outside, "anim.gif"):          gifBody,
		filepath.Join(outside, "pic.webp"):          webpBody,
	} {
		if err := os.WriteFile(path, body, 0o644); err != nil {
			t.Fatal(err)
		}
	}

	d, token := deskWithOwnerView(t, client, cwd, true, false)

	cases := []struct {
		req      string
		wantName string
		wantMime string
		wantBody []byte
	}{
		{"src/hello.ts", "hello.ts", "text/typescript", tsBody},
		{"./docs/guide.md", "guide.md", "text/markdown", mdBody},
		{"preview.html", "preview.html", "text/html", htmlBody},
		{"Makefile", "Makefile", "text/plain", makeBody},
		// Absolute path inside cwd whose parent has .cache must still work.
		{filepath.Join(cwd, "src", "hello.ts"), "hello.ts", "text/typescript", tsBody},
		// Real absolute artifact paths outside cwd for owner.
		{filepath.Join(outside, "combo-preview.png"), "combo-preview.png", "image/png", pngBody},
		{filepath.Join(outside, "photo.jpg"), "photo.jpg", "image/jpeg", jpgBody},
		{filepath.Join(outside, "anim.gif"), "anim.gif", "image/gif", gifBody},
		{filepath.Join(outside, "pic.webp"), "pic.webp", "image/webp", webpBody},
	}

	for _, tc := range cases {
		got, err := d.ChatFile(context.Background(), token, tc.req)
		if err != nil {
			t.Fatalf("ChatFile(%q): %v", tc.req, err)
		}
		if got.Name != tc.wantName || got.Mime != tc.wantMime || got.Size != int64(len(tc.wantBody)) {
			t.Fatalf("ChatFile(%q) meta = %+v, want name=%q mime=%q size=%d", tc.req, got, tc.wantName, tc.wantMime, len(tc.wantBody))
		}
		raw, err := base64.StdEncoding.DecodeString(got.DataBase64)
		if err != nil || !bytes.Equal(raw, tc.wantBody) {
			t.Fatalf("ChatFile(%q) bytes mismatch (err=%v)", tc.req, err)
		}
	}

	// Dotfile inside cwd is still rejected even when cwd itself is under .cache.
	if _, err := d.ChatFile(context.Background(), token, ".env"); err == nil {
		t.Fatalf("expected .env inside cwd to be rejected")
	}
	if _, err := d.ChatFile(context.Background(), token, filepath.Join(cwd, ".env")); err == nil {
		t.Fatalf("expected absolute .env inside cwd to be rejected")
	}
}

func TestChatFileRejectsSecurityViolations(t *testing.T) {
	client := startLocalExecSSHForDesk(t, 0)

	base := t.TempDir()
	cwd := filepath.Join(base, "work")
	outside := filepath.Join(base, "outside")
	hiddenOutside := filepath.Join(base, ".hidden")
	if err := os.MkdirAll(filepath.Join(cwd, "src"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(cwd, ".git"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(outside, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(hiddenOutside, 0o755); err != nil {
		t.Fatal(err)
	}

	for p, b := range map[string][]byte{
		filepath.Join(cwd, "src", "ok.ts"):       []byte("const x = 1;\n"),
		filepath.Join(cwd, ".git", "config"):     []byte("[core]\n"),
		filepath.Join(cwd, "credentials.json"):   []byte(`{"token":"x"}`),
		filepath.Join(cwd, "secrets.yaml"):       []byte("api_key: x\n"),
		filepath.Join(cwd, "id_rsa.txt"):         []byte("private"),
		filepath.Join(cwd, "cert.pem"):           []byte("-----BEGIN"),
		filepath.Join(cwd, "icon.svg"):           []byte("<svg></svg>"),
		filepath.Join(cwd, "fake.png"):           []byte("not actually a png"),
		filepath.Join(cwd, "binary.txt"):         []byte("abc\x00def"),
		filepath.Join(cwd, "big.txt"):            bytes.Repeat([]byte("a"), maxChatTextFileBytes+1),
		filepath.Join(outside, "escaped.txt"):    []byte("outside"),
		filepath.Join(hiddenOutside, "note.txt"): []byte("hidden"),
	} {
		if err := os.WriteFile(p, b, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	// Direct symlink file inside cwd.
	if err := os.Symlink(filepath.Join(cwd, "src", "ok.ts"), filepath.Join(cwd, "link.ts")); err != nil {
		t.Fatal(err)
	}
	// Symlinked directory inside cwd pointing outside cwd.
	if err := os.Symlink(outside, filepath.Join(cwd, "escape_dir")); err != nil {
		t.Fatal(err)
	}

	d, token := deskWithOwnerView(t, client, cwd, true, false)

	rejected := []struct {
		name string
		path string
	}{
		{"empty", ""},
		{"whitespace", "   "},
		{"line suffix", "src/ok.ts:12"},
		{"line col suffix", "src/ok.ts:12:4"},
		{"hash line suffix", "src/ok.ts#L12"},
		{"file url", "file:///etc/passwd"},
		{"https url", "https://example.com/a.md"},
		{"data url", "data:text/plain,hello"},
		{"home relative", "~/notes.md"},
		{"dotdot relative", "../outside/escaped.txt"},
		{"dotdot nested", "src/../../outside/escaped.txt"},
		{"dotfile git", ".git/config"},
		{"secret credentials", "credentials.json"},
		{"secret yaml", "secrets.yaml"},
		{"secret id_rsa", "id_rsa.txt"},
		{"disallowed pem", "cert.pem"},
		{"system etc", "/etc/hosts"},
		{"hidden outside dir", filepath.Join(hiddenOutside, "note.txt")},
		{"direct symlink", "link.ts"},
		{"symlink dir escape", "escape_dir/escaped.txt"},
		{"disguised png", "fake.png"},
		{"binary nul text", "binary.txt"},
		{"oversized text", "big.txt"},
	}

	for _, tc := range rejected {
		if _, err := d.ChatFile(context.Background(), token, tc.path); err == nil {
			t.Errorf("%s (%q): expected rejection, got nil error", tc.name, tc.path)
		}
	}
}

func TestChatFileRejectsGuestFederatedStaleAndCancelled(t *testing.T) {
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "readme.md"), []byte("# ok\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	// 1. Guest view must be refused.
	guestDesk, guestTok := deskWithOwnerView(t, nil, root, false, true)
	if _, err := guestDesk.ChatFile(context.Background(), guestTok, "readme.md"); err == nil {
		t.Fatalf("expected guest view to be rejected")
	}

	// 2. Federated peer view must be refused.
	client := startLocalExecSSHForDesk(t, 0)
	fedDesk, fedTok := deskWithOwnerView(t, client, root, false, false)
	if _, err := fedDesk.ChatFile(context.Background(), fedTok, "readme.md"); err == nil || !strings.Contains(strings.ToLower(err.Error()), "federated") {
		t.Fatalf("expected federated peer error, got %v", err)
	}

	// 3. Stale token or closed view must be refused.
	d, tok := deskWithOwnerView(t, client, root, true, false)
	if _, err := d.ChatFile(context.Background(), "wrong-token", "readme.md"); err == nil {
		t.Fatalf("expected wrong token to be rejected")
	}
	d.CloseAgentView(tok)
	if _, err := d.ChatFile(context.Background(), tok, "readme.md"); err == nil {
		t.Fatalf("expected closed view to be rejected")
	}

	// 4. Closing the view while the SSH read is in flight cancels and refuses stale result.
	slowClient := startLocalExecSSHForDesk(t, 300*time.Millisecond)
	slowDesk, slowTok := deskWithOwnerView(t, slowClient, root, true, false)
	go func() {
		time.Sleep(40 * time.Millisecond)
		slowDesk.CloseAgentView(slowTok)
	}()
	if _, err := slowDesk.ChatFile(context.Background(), slowTok, "readme.md"); err == nil {
		t.Fatalf("expected in-flight read cancelled by view close to fail")
	}
}

func TestChatFileStatAndRange(t *testing.T) {
	client := startLocalExecSSHForDesk(t, 0)
	cwd := t.TempDir()
	pdfBody := []byte("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n")
	svgBody := []byte(`<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>`)
	if err := os.WriteFile(filepath.Join(cwd, "report.pdf"), pdfBody, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(cwd, "chart.svg"), svgBody, 0o644); err != nil {
		t.Fatal(err)
	}

	d, token := deskWithOwnerView(t, client, cwd, true, false)

	st, err := d.ChatFileStat(context.Background(), token, "report.pdf")
	if err != nil {
		t.Fatalf("ChatFileStat(report.pdf): %v", err)
	}
	if st.Name != "report.pdf" || st.Mime != "application/pdf" || st.Size != int64(len(pdfBody)) || st.Version == "" {
		t.Fatalf("unexpected stat: %+v", st)
	}

	r1, err := d.ChatFileRange(context.Background(), token, "report.pdf", 0, 10, st.Version)
	if err != nil {
		t.Fatalf("ChatFileRange(0, 10): %v", err)
	}
	b1, err := base64.StdEncoding.DecodeString(r1.DataBase64)
	if err != nil || string(b1) != string(pdfBody[:10]) || r1.EOF {
		t.Fatalf("r1 mismatch: got %q eof=%v err=%v", string(b1), r1.EOF, err)
	}

	r2, err := d.ChatFileRange(context.Background(), token, "report.pdf", 10, 100, st.Version)
	if err != nil {
		t.Fatalf("ChatFileRange(10, 100): %v", err)
	}
	b2, err := base64.StdEncoding.DecodeString(r2.DataBase64)
	if err != nil || string(b2) != string(pdfBody[10:]) || !r2.EOF {
		t.Fatalf("r2 mismatch: got %q eof=%v err=%v", string(b2), r2.EOF, err)
	}

	// Offset past EOF returns empty slice with eof=true.
	r3, err := d.ChatFileRange(context.Background(), token, "report.pdf", 9999, 10, st.Version)
	if err != nil || r3.DataBase64 != "" || !r3.EOF {
		t.Fatalf("past-EOF range mismatch: %+v err=%v", r3, err)
	}

	// Changing the file invalidates the version token.
	if err := os.WriteFile(filepath.Join(cwd, "report.pdf"), append(pdfBody, '\n'), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := d.ChatFileRange(context.Background(), token, "report.pdf", 0, 10, st.Version); err == nil || err.Error() != "file_changed" {
		t.Fatalf("expected file_changed error, got %v", err)
	}

	// SVG is now allowed in ChatFile.
	svgRes, err := d.ChatFile(context.Background(), token, "chart.svg")
	if err != nil || svgRes.Mime != "image/svg+xml" {
		t.Fatalf("ChatFile(chart.svg): res=%+v err=%v", svgRes, err)
	}
}

func TestGuestChatFileRangeUnsupportedDoesNotRedownloadWholeFile(t *testing.T) {
	pngBody := append([]byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'}, bytes.Repeat([]byte{0x42}, 64)...)
	d, view := connectGuestToolsDesk(t, true, false, map[string][]byte{"photo.png": pngBody}, nil)

	// Older herdr without fs_read_range must not download the whole file inside ChatFileStat or ChatFileRange;
	// instead it reports fs_read_range_unsupported so the caller uses a single ChatFile read.
	if _, err := d.ChatFileStat(context.Background(), view.Token, "photo.png"); err == nil || !strings.Contains(err.Error(), "fs_read_range_unsupported") {
		t.Fatalf("ChatFileStat without fs_read_range: err = %v, want fs_read_range_unsupported", err)
	}
	if _, err := d.ChatFileRange(context.Background(), view.Token, "photo.png", 0, 32, ""); err == nil || !strings.Contains(err.Error(), "fs_read_range_unsupported") {
		t.Fatalf("ChatFileRange without fs_read_range: err = %v, want fs_read_range_unsupported", err)
	}
	// Single ChatFile read still works cleanly.
	cf, err := d.ChatFile(context.Background(), view.Token, "photo.png")
	if err != nil {
		t.Fatalf("ChatFile(photo.png): %v", err)
	}
	raw, err := base64.StdEncoding.DecodeString(cf.DataBase64)
	if err != nil || !bytes.Equal(raw, pngBody) {
		t.Fatalf("ChatFile(photo.png) bytes mismatch (err=%v len=%d)", err, len(raw))
	}
}

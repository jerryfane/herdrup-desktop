package bridge_test

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/jerryfane/herdrup-desktop/internal/bridge"
	"golang.org/x/crypto/ssh"
)

type execSSHServer struct {
	ln          net.Listener
	host        string
	port        int
	keyPEM      []byte
	pins        *bridge.FilePinStore
	env         []string
	delay       time.Duration
	stdoutBytes atomic.Int64
}

type countingWriter struct {
	w interface{ Write([]byte) (int, error) }
	n *atomic.Int64
}

func (c countingWriter) Write(p []byte) (int, error) {
	n, err := c.w.Write(p)
	c.n.Add(int64(n))
	return n, err
}

func startExecSSHServer(t *testing.T, env []string, delay time.Duration) *execSSHServer {
	t.Helper()
	hostKey, _ := newSigner(t)
	clientSigner, pemKey := newSigner(t)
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

	s := &execSSHServer{
		ln:     ln,
		keyPEM: pemKey,
		pins:   bridge.NewFilePinStore(filepath.Join(t.TempDir(), "pins.json")),
		env:    env,
		delay:  delay,
	}
	host, portStr, _ := net.SplitHostPort(ln.Addr().String())
	port, _ := strconv.Atoi(portStr)
	s.host = host
	s.port = port

	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go s.serveConn(c, srvCfg)
		}
	}()
	return s
}

func (s *execSSHServer) dial(t *testing.T) *bridge.Client {
	t.Helper()
	c, err := bridge.Dial(context.Background(), bridge.Config{
		Host:   s.host,
		Port:   s.port,
		User:   "dev",
		KeyPEM: s.keyPEM,
		Pins:   s.pins,
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = c.Close() })
	return c
}

func (s *execSSHServer) serveConn(c net.Conn, cfg *ssh.ServerConfig) {
	sc, chans, reqs, err := ssh.NewServerConn(c, cfg)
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

				ctx, cancel := context.WithCancel(context.Background())
				if s.delay > 0 {
					timer := time.NewTimer(s.delay)
					select {
					case <-timer.C:
					case <-ctx.Done():
						timer.Stop()
						cancel()
						return
					}
				}
				cmd := exec.CommandContext(ctx, "/bin/sh", "-c", payload.Command)
				if len(s.env) > 0 {
					cmd.Env = s.env
				}
				cmd.Stdin = ch
				cmd.Stdout = countingWriter{w: ch, n: &s.stdoutBytes}
				cmd.Stderr = ch.Stderr()
				err = cmd.Run()
				cancel()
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
}

func TestReadFileRegularRelativeAndShellMetacharacters(t *testing.T) {
	srv := startExecSSHServer(t, nil, 0)
	c := srv.dial(t)

	root := t.TempDir()
	realRoot, err := filepath.EvalSymlinks(root)
	if err != nil {
		t.Fatal(err)
	}
	sub := filepath.Join(root, "src")
	if err := os.MkdirAll(sub, 0o755); err != nil {
		t.Fatal(err)
	}
	want := []byte("hello from ssh\nline 2\n")
	if err := os.WriteFile(filepath.Join(sub, "note.md"), want, 0o644); err != nil {
		t.Fatal(err)
	}
	// File containing shell metacharacters must never execute as shell syntax.
	pwnPath := filepath.Join(root, "pwned")
	trickyName := "$(touch pwned); 'quoted' \"name\".txt"
	trickyBody := []byte("safe literal bytes")
	if err := os.WriteFile(filepath.Join(root, trickyName), trickyBody, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "empty.txt"), nil, 0o644); err != nil {
		t.Fatal(err)
	}

	res, err := c.ReadFile(context.Background(), root, "src/note.md", 1024)
	if err != nil {
		t.Fatalf("ReadFile relative: %v", err)
	}
	if res.RealCwd != realRoot {
		t.Fatalf("RealCwd = %q, want %q", res.RealCwd, realRoot)
	}
	if res.RealPath != filepath.Join(realRoot, "src", "note.md") {
		t.Fatalf("RealPath = %q, want %q", res.RealPath, filepath.Join(realRoot, "src", "note.md"))
	}
	if !bytes.Equal(res.Data, want) {
		t.Fatalf("Data = %q, want %q", res.Data, want)
	}

	trickyRes, err := c.ReadFile(context.Background(), root, trickyName, 1024)
	if err != nil {
		t.Fatalf("ReadFile metacharacters: %v", err)
	}
	if !bytes.Equal(trickyRes.Data, trickyBody) {
		t.Fatalf("tricky Data = %q, want %q", trickyRes.Data, trickyBody)
	}
	if _, err := os.Stat(pwnPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("shell metacharacter filename executed command (stat err=%v)", err)
	}

	emptyRes, err := c.ReadFile(context.Background(), "", filepath.Join(root, "empty.txt"), 1024)
	if err != nil {
		t.Fatalf("ReadFile empty: %v", err)
	}
	if len(emptyRes.Data) != 0 {
		t.Fatalf("expected 0 bytes for empty file, got %d", len(emptyRes.Data))
	}
}

func TestReadFileRejectsSymlinkNonRegularTooLargeAndMissing(t *testing.T) {
	srv := startExecSSHServer(t, nil, 0)
	c := srv.dial(t)

	root := t.TempDir()
	realFile := filepath.Join(root, "real.txt")
	if err := os.WriteFile(realFile, []byte("0123456789"), 0o644); err != nil {
		t.Fatal(err)
	}
	linkFile := filepath.Join(root, "link.txt")
	if err := os.Symlink(realFile, linkFile); err != nil {
		t.Fatal(err)
	}
	dirPath := filepath.Join(root, "subdir")
	if err := os.Mkdir(dirPath, 0o755); err != nil {
		t.Fatal(err)
	}
	fifoPath := filepath.Join(root, "pipe.txt")
	if err := syscall.Mkfifo(fifoPath, 0o600); err != nil {
		t.Fatal(err)
	}

	if _, err := c.ReadFile(context.Background(), root, "link.txt", 1024); !errors.Is(err, bridge.ErrFileSymlink) {
		t.Fatalf("symlink err = %v, want ErrFileSymlink", err)
	}
	if _, err := c.ReadFile(context.Background(), root, "subdir", 1024); !errors.Is(err, bridge.ErrFileNotRegular) {
		t.Fatalf("dir err = %v, want ErrFileNotRegular", err)
	}
	fifoCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if _, err := c.ReadFile(fifoCtx, root, "pipe.txt", 1024); !errors.Is(err, bridge.ErrFileNotRegular) {
		t.Fatalf("fifo err = %v, want ErrFileNotRegular", err)
	}
	if _, err := c.ReadFile(context.Background(), root, "real.txt", 5); !errors.Is(err, bridge.ErrFileTooLarge) {
		t.Fatalf("oversized err = %v, want ErrFileTooLarge", err)
	}
	if _, err := c.ReadFile(context.Background(), root, "missing.txt", 1024); !errors.Is(err, bridge.ErrFileNotFound) {
		t.Fatalf("missing err = %v, want ErrFileNotFound", err)
	}
	if _, err := c.ReadFile(context.Background(), filepath.Join(root, "no-such-dir"), "real.txt", 1024); !errors.Is(err, bridge.ErrFileInvalidCwd) {
		t.Fatalf("invalid cwd err = %v, want ErrFileInvalidCwd", err)
	}
	if _, err := c.ReadFile(context.Background(), "", "relative.txt", 1024); !errors.Is(err, bridge.ErrFileInvalidCwd) {
		t.Fatalf("relative without cwd err = %v, want ErrFileInvalidCwd", err)
	}
	if _, err := c.ReadFile(context.Background(), root, "bad\nname.txt", 1024); !errors.Is(err, bridge.ErrFileInvalidPath) {
		t.Fatalf("newline path err = %v, want ErrFileInvalidPath", err)
	}
}

func TestReadFileWithoutPythonRefusesUnsafeFallback(t *testing.T) {
	srv := startExecSSHServer(t, []string{"PATH=" + t.TempDir()}, 0)
	c := srv.dial(t)
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "hello.txt"), []byte("hello"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := c.ReadFile(context.Background(), root, "hello.txt", 1024); err == nil || !strings.Contains(err.Error(), "Python 3") {
		t.Fatalf("want actionable Python requirement, got %v", err)
	}
}

func TestReadFileCancellationAndTimeout(t *testing.T) {
	srv := startExecSSHServer(t, nil, 500*time.Millisecond)
	c := srv.dial(t)

	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "a.txt"), []byte("ok"), 0o644); err != nil {
		t.Fatal(err)
	}

	cancelled, cancelNow := context.WithCancel(context.Background())
	cancelNow()
	if _, err := c.ReadFile(cancelled, root, "a.txt", 1024); !errors.Is(err, context.Canceled) {
		t.Fatalf("pre-cancelled err = %v, want context.Canceled", err)
	}

	timeoutCtx, cancelTimeout := context.WithTimeout(context.Background(), 60*time.Millisecond)
	defer cancelTimeout()
	if _, err := c.ReadFile(timeoutCtx, root, "a.txt", 1024); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("timeout err = %v, want context.DeadlineExceeded", err)
	}
}

func TestReadFileToStreamsProgressAndReportsSizeOnTooLarge(t *testing.T) {
	srv := startExecSSHServer(t, nil, 0)
	c := srv.dial(t)

	root := t.TempDir()
	// 200 KiB payload (> 3 chunks of 64 KiB) to verify multi-chunk streaming and progress.
	payload := bytes.Repeat([]byte("0123456789abcdef"), 12800)
	if err := os.WriteFile(filepath.Join(root, "clip.mp4"), payload, 0o600); err != nil {
		t.Fatal(err)
	}

	var out bytes.Buffer
	var progressCalls int
	var lastDone, lastTotal int64
	meta, err := c.ReadFileTo(context.Background(), root, "clip.mp4", 100<<20, &out, nil, func(done, total int64) {
		progressCalls++
		lastDone, lastTotal = done, total
	})
	if err != nil {
		t.Fatalf("ReadFileTo error: %v", err)
	}
	if meta.Size != int64(len(payload)) || !bytes.Equal(out.Bytes(), payload) {
		t.Fatalf("streamed bytes mismatch: meta=%+v got=%d want=%d", meta, out.Len(), len(payload))
	}
	if progressCalls < 2 || lastDone != int64(len(payload)) || lastTotal != int64(len(payload)) {
		t.Fatalf("unexpected progress: calls=%d last=(%d/%d)", progressCalls, lastDone, lastTotal)
	}

	// Over limit returns FileTooLargeError carrying the exact file size.
	var empty bytes.Buffer
	_, err = c.ReadFileTo(context.Background(), root, "clip.mp4", 1024, &empty, nil, nil)
	var tooLarge *bridge.FileTooLargeError
	if !errors.As(err, &tooLarge) || !errors.Is(err, bridge.ErrFileTooLarge) {
		t.Fatalf("expected FileTooLargeError, got %v", err)
	}
	if tooLarge.Size != int64(len(payload)) || tooLarge.Limit != 1024 {
		t.Fatalf("tooLarge = %+v, want Size=%d Limit=1024", tooLarge, len(payload))
	}
}

func TestReadFileToHeaderCallbackSkipsPayloadTransfer(t *testing.T) {
	srv := startExecSSHServer(t, nil, 0)
	c := srv.dial(t)

	root := t.TempDir()
	realRoot, err := filepath.EvalSymlinks(root)
	if err != nil {
		t.Fatal(err)
	}
	payload := bytes.Repeat([]byte("0123456789abcdef"), 16384) // 256 KiB
	clipPath := filepath.Join(root, "cached.mp4")
	if err := os.WriteFile(clipPath, payload, 0o600); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(clipPath)
	if err != nil {
		t.Fatal(err)
	}

	var dst bytes.Buffer
	var progressCalls int
	var gotHeader bridge.ReadFileMeta
	meta, err := c.ReadFileTo(context.Background(), root, "cached.mp4", 100<<20, &dst, func(h bridge.ReadFileMeta) (bool, error) {
		gotHeader = h
		return false, nil
	}, func(_, _ int64) {
		progressCalls++
	})
	if err != nil {
		t.Fatalf("ReadFileTo skip error: %v", err)
	}
	wantPath := filepath.Join(realRoot, "cached.mp4")
	if gotHeader.RealPath != wantPath || gotHeader.Size != int64(len(payload)) || gotHeader.ModTimeNs != info.ModTime().UnixNano() {
		t.Fatalf("unexpected header: %+v", gotHeader)
	}
	if meta != gotHeader {
		t.Fatalf("returned meta = %+v, want %+v", meta, gotHeader)
	}
	if dst.Len() != 0 {
		t.Fatalf("expected 0 payload bytes written on header skip, got %d", dst.Len())
	}
	if progressCalls != 0 {
		t.Fatalf("expected 0 progress callbacks on header skip, got %d", progressCalls)
	}
	if sent := srv.stdoutBytes.Load(); sent >= 1024 {
		t.Fatalf("expected only header bytes over SSH on skip, got %d bytes", sent)
	}
}

func TestReadFileAllowsGrowingFileMidRead(t *testing.T) {
	srv := startExecSSHServer(t, nil, 0)
	c := srv.dial(t)

	root := t.TempDir()
	logPath := filepath.Join(root, "build.log")
	base := bytes.Repeat([]byte("log-line-0123456\n"), 64*1024) // ~1 MiB
	if err := os.WriteFile(logPath, base, 0o600); err != nil {
		t.Fatal(err)
	}

	stop := make(chan struct{})
	writerDone := make(chan struct{})
	go func() {
		defer close(writerDone)
		f, err := os.OpenFile(logPath, os.O_WRONLY|os.O_APPEND, 0o600)
		if err != nil {
			return
		}
		defer f.Close()
		line := []byte("appended-line\n")
		for {
			select {
			case <-stop:
				return
			default:
				_, _ = f.Write(line)
				time.Sleep(50 * time.Microsecond)
			}
		}
	}()
	defer func() {
		close(stop)
		<-writerDone
	}()

	const limit = 2 << 20
	for i := range 20 {
		res, err := c.ReadFile(context.Background(), root, "build.log", limit)
		if err != nil {
			t.Fatalf("ReadFile growing log iteration %d failed: %v", i, err)
		}
		if len(res.Data) < len(base) || int64(len(res.Data)) > limit {
			t.Fatalf("iteration %d: len(Data)=%d, want in [%d, %d]", i, len(res.Data), len(base), limit)
		}
		if !bytes.HasPrefix(res.Data, base[:64]) {
			t.Fatalf("iteration %d: unexpected prefix %q", i, res.Data[:64])
		}
	}
}

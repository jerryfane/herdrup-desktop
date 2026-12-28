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
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jerryfane/herdrup-desktop/internal/bridge"
	"golang.org/x/crypto/ssh"
)

type limitedSSHServer struct {
	ln          net.Listener
	host        string
	port        int
	keyPEM      []byte
	pins        *bridge.FilePinStore
	maxSessions int32
	active      atomic.Int32
	peak        atomic.Int32
	rejected    atomic.Int32
	holdCh      chan struct{}
	execDelay   time.Duration
}

func startLimitedSSHServer(t *testing.T, maxSessions int, execDelay time.Duration) *limitedSSHServer {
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

	s := &limitedSSHServer{
		ln:          ln,
		keyPEM:      pemKey,
		pins:        bridge.NewFilePinStore(filepath.Join(t.TempDir(), "pins.json")),
		maxSessions: int32(maxSessions),
		execDelay:   execDelay,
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

func (s *limitedSSHServer) dial(t *testing.T) *bridge.Client {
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

func (s *limitedSSHServer) serveConn(c net.Conn, cfg *ssh.ServerConfig) {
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
		cur := s.active.Add(1)
		if cur > s.maxSessions {
			s.active.Add(-1)
			s.rejected.Add(1)
			_ = nc.Reject(ssh.ConnectionFailed, "open failed")
			continue
		}
		for {
			p := s.peak.Load()
			if cur <= p || s.peak.CompareAndSwap(p, cur) {
				break
			}
		}
		go func(nc ssh.NewChannel) {
			defer s.active.Add(-1)
			ch, creqs, err := nc.Accept()
			if err != nil {
				return
			}
			defer ch.Close()
			for req := range creqs {
				if req.Type != "exec" {
					if req.WantReply {
						_ = req.Reply(false, nil)
					}
					continue
				}
				if len(req.Payload) < 4 {
					_ = req.Reply(false, nil)
					return
				}
				cmdLen := int(req.Payload[0])<<24 | int(req.Payload[1])<<16 | int(req.Payload[2])<<8 | int(req.Payload[3])
				if len(req.Payload) < 4+cmdLen {
					_ = req.Reply(false, nil)
					return
				}
				cmd := string(req.Payload[4 : 4+cmdLen])
				_ = req.Reply(true, nil)
				if s.holdCh != nil {
					eof := make(chan struct{})
					go func() {
						var buf [64]byte
						for {
							if _, err := ch.Read(buf[:]); err != nil {
								close(eof)
								return
							}
						}
					}()
					select {
					case <-s.holdCh:
					case <-eof:
					}
					_, _ = ch.SendRequest("exit-status", false, []byte{0, 0, 0, 0})
					return
				}
				if s.execDelay > 0 {
					time.Sleep(s.execDelay)
				}
				// Run the real command locally so ReadFile / ReadFileRange work end-to-end.
				runLocalExec(ch, cmd)
				return
			}
		}(nc)
	}
}

func runLocalExec(ch ssh.Channel, command string) {
	cmd := exec.Command("/bin/sh", "-c", command)
	cmd.Stdin = ch
	cmd.Stdout = ch
	cmd.Stderr = ch.Stderr()
	err := cmd.Run()
	code := uint32(0)
	if err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			code = uint32(exitErr.ExitCode())
		} else {
			code = 1
		}
	}
	var status [4]byte
	binary.BigEndian.PutUint32(status[:], code)
	_, _ = ch.SendRequest("exit-status", false, status[:])
}

func TestSessionLimitBoundedFileQueue(t *testing.T) {
	dir := t.TempDir()
	filePath := filepath.Join(dir, "sample.txt")
	if err := os.WriteFile(filePath, []byte("hello bounded ssh file queue\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	srv := startLimitedSSHServer(t, 10, 20*time.Millisecond)
	client := srv.dial(t)

	// Launch 14 concurrent file range reads on a MaxSessions=10 server.
	// With a bounded file queue (~3 channels), all 14 must succeed and peak
	// concurrent SSH channels must stay well below 10 (leaving room for terminals/chat).
	const total = 14
	var wg sync.WaitGroup
	errs := make(chan error, total)
	for i := 0; i < total; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			res, err := client.ReadFileRange(ctx, dir, "sample.txt", 0, 1024, "")
			if err != nil {
				errs <- err
				return
			}
			if string(res.Data) != "hello bounded ssh file queue\n" {
				errs <- errors.New("unexpected content: " + string(res.Data))
			}
		}()
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatalf("concurrent ReadFileRange failed: %v", err)
	}
	// Client limits in-flight file channels to 3; allow +1 on server side for
	// asynchronous CHANNEL_CLOSE teardown overlap while still staying well under 10.
	if peak := srv.peak.Load(); peak > 4 {
		t.Fatalf("peak concurrent SSH file channels = %d, want <= 4", peak)
	}
	if rej := srv.rejected.Load(); rej != 0 {
		t.Fatalf("unexpected SSH rejections = %d, want 0", rej)
	}
}

func TestSessionLimitRetryAndUnsentPreserved(t *testing.T) {
	// Fill all 10 sessions with held OpenDuplex channels; verify:
	// 1. An 11th OpenDuplex waits and succeeds once a slot frees.
	// 2. When all 10 stay occupied past the caller's deadline, it fails with Unsent (ErrNotSent + DeadlineExceeded).
	srv := startLimitedSSHServer(t, 10, 0)
	srv.holdCh = make(chan struct{})
	defer close(srv.holdCh)

	client := srv.dial(t)

	held := make([]*bridge.Duplex, 0, 10)
	for i := 0; i < 10; i++ {
		d, err := client.OpenDuplex(context.Background())
		if err != nil {
			t.Fatalf("open held channel %d: %v", i, err)
		}
		held = append(held, d)
	}
	defer func() {
		for _, d := range held {
			if d != nil {
				_ = d.Close()
			}
		}
	}()

	// Case 1: Deadline expires while all 10 are held -> must preserve Unsent + DeadlineExceeded.
	shortCtx, cancelShort := context.WithTimeout(context.Background(), 120*time.Millisecond)
	defer cancelShort()
	_, err := client.OpenDuplex(shortCtx)
	if err == nil {
		t.Fatal("expected error when all 10 sessions stay occupied")
	}
	if !errors.Is(err, bridge.ErrNotSent) {
		t.Fatalf("expected ErrNotSent (Unsent), got: %v", err)
	}
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("expected context.DeadlineExceeded, got: %v", err)
	}
	if srv.rejected.Load() == 0 {
		t.Fatal("expected at least one SSH channel rejection from server")
	}

	// Case 2: Release one held channel after 60 ms -> 11th OpenDuplex retries and succeeds.
	firstHeld := held[0]
	go func() {
		time.Sleep(60 * time.Millisecond)
		_ = firstHeld.Close()
	}()
	retryCtx, cancelRetry := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancelRetry()
	d11, err := client.OpenDuplex(retryCtx)
	if err != nil {
		t.Fatalf("11th OpenDuplex should succeed after retry, got: %v", err)
	}
	_ = d11.Close()
}

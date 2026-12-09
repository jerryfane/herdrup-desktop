package guest

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/flynn/noise"
)

// Regression test for P1 (handshake-arrival-inversion):
// Connection A starts dialing first and stalls before the host evaluates its
// hello, while connection B connects and finishes with term_old. The host then
// rebinds to term_new before A's hello is evaluated. The transport MUST apply
// A's newer host observation (term_new) rather than discarding it because A
// began dialing before B.
func TestHandshakeArrivalInversionDoesNotDiscardNewerHostObservation(t *testing.T) {
	host, err := noise.DH25519.GenerateKeypair(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	identity, err := LoadIdentity(filepath.Join(t.TempDir(), "identity"))
	if err != nil {
		t.Fatal(err)
	}
	hostID := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{7}, 16))

	var stateMu sync.Mutex
	curTarget, curName := "term_old", "Worker Old"

	var connects atomic.Int32
	conn1Accepted := make(chan struct{})
	releaseConn1 := make(chan struct{})

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := connects.Add(1)
		socket, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer socket.CloseNow()
		ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
		defer cancel()

		// Connection 1 stalls BEFORE the host evaluates its hello.
		if n == 1 {
			close(conn1Accepted)
			select {
			case <-releaseConn1:
			case <-ctx.Done():
				return
			}
		}

		handshake, err := noise.NewHandshakeState(noise.Config{
			CipherSuite:   cipherSuite,
			Pattern:       noise.HandshakeIK,
			Prologue:      []byte("herdr-guest/1:" + hostID),
			StaticKeypair: host,
		})
		if err != nil {
			t.Error(err)
			return
		}
		_, encrypted, err := socket.Read(ctx)
		if err != nil {
			return
		}
		if _, _, _, err := handshake.ReadMessage(nil, encrypted); err != nil {
			t.Error(err)
			return
		}

		// Snapshot host grant state at host evaluation time.
		stateMu.Lock()
		target, name := curTarget, curName
		stateMu.Unlock()

		replyPayload, _ := json.Marshal(map[string]any{
			"ok":       true,
			"guest_id": "grant-1",
			"agent":    map[string]string{"target": target, "name": name},
			"features": map[string]bool{"multi_request": false},
		})
		msg, receive, send, err := handshake.WriteMessage(nil, replyPayload)
		if err != nil {
			t.Error(err)
			return
		}
		if err := socket.Write(ctx, websocket.MessageBinary, msg); err != nil {
			return
		}
		var line []byte
		for !bytes.Contains(line, []byte{'\n'}) {
			_, encrypted, err := socket.Read(ctx)
			if err != nil {
				return
			}
			plain, err := receive.Decrypt(nil, nil, encrypted)
			if err != nil {
				t.Error(err)
				return
			}
			line = append(line, plain...)
		}
		reply, err := send.Encrypt(nil, nil, []byte(`{"result":{"type":"pong"}}`+"\n"))
		if err != nil {
			t.Error(err)
			return
		}
		_ = socket.Write(ctx, websocket.MessageBinary, reply)
		_ = socket.Close(websocket.StatusNormalClosure, "")
	}))
	defer server.Close()

	var obsMu sync.Mutex
	lastTarget, lastName := "term_old", "Worker Old"
	access := Access{
		GuestID:     "grant-1",
		AgentTarget: "term_old",
		AgentName:   "Worker Old",
		Endpoint:    Endpoint{Relay: server.URL, HostID: hostID, HostPublicKey: host.Public},
	}
	transport := NewTransport(access, identity, SystemClock, nil, nil, func(target, name string) {
		obsMu.Lock()
		lastTarget = target
		if name != "" {
			lastName = name
		}
		obsMu.Unlock()
	}, nil)
	defer transport.Close()

	ctx := context.Background()
	doneA := make(chan error, 1)
	go func() {
		var pong map[string]any
		doneA <- transport.Call(ctx, "ping", nil, &pong)
	}()

	select {
	case <-conn1Accepted:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for connection A")
	}

	// Start connection B concurrently while A is stalled before host hello evaluation.
	doneB := make(chan error, 1)
	go func() {
		var pong map[string]any
		doneB <- transport.Call(ctx, "ping", nil, &pong)
	}()

	// Wait briefly for B if unserialized; on serialized handshakes B queues behind A.
	var bErr error
	bFinishedEarly := false
	select {
	case bErr = <-doneB:
		bFinishedEarly = true
	case <-time.After(150 * time.Millisecond):
	}

	// Host rebinds to term_new, then connection A proceeds to host hello evaluation.
	stateMu.Lock()
	curTarget, curName = "term_new", "Worker New"
	stateMu.Unlock()
	close(releaseConn1)

	if err := <-doneA; err != nil {
		t.Fatalf("call A: %v", err)
	}
	if !bFinishedEarly {
		bErr = <-doneB
	}
	if bErr != nil {
		t.Fatalf("call B: %v", bErr)
	}

	obsMu.Lock()
	gotTarget, gotName := lastTarget, lastName
	obsMu.Unlock()
	if gotTarget != "term_new" || gotName != "Worker New" {
		t.Fatalf("final observed target/name = (%q, %q), want (term_new, Worker New)", gotTarget, gotName)
	}
}

// Verifies that cancelling a waiter blocked on HelloOrder's per-grant gate
// returns promptly without dialing, and cancelling the active handshake holder
// releases the gate cleanly so a subsequent waiter (even on a second Transport
// sharing the same HelloOrder) succeeds without deadlock.
func TestHelloOrderCancellationOfWaiterAndHolderReleasesGateCleanly(t *testing.T) {
	host, err := noise.DH25519.GenerateKeypair(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	identity, err := LoadIdentity(filepath.Join(t.TempDir(), "identity"))
	if err != nil {
		t.Fatal(err)
	}
	hostID := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{8}, 16))

	var connects atomic.Int32
	conn1Stalled := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := connects.Add(1)
		socket, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer socket.CloseNow()
		ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
		defer cancel()

		handshake, err := noise.NewHandshakeState(noise.Config{
			CipherSuite:   cipherSuite,
			Pattern:       noise.HandshakeIK,
			Prologue:      []byte("herdr-guest/1:" + hostID),
			StaticKeypair: host,
		})
		if err != nil {
			t.Error(err)
			return
		}
		_, encrypted, err := socket.Read(ctx)
		if err != nil {
			return
		}
		if _, _, _, err := handshake.ReadMessage(nil, encrypted); err != nil {
			t.Error(err)
			return
		}

		if n == 1 {
			// Hold connection 1 mid-handshake until the client cancels it.
			close(conn1Stalled)
			_, _, _ = socket.Read(ctx)
			return
		}

		replyPayload, _ := json.Marshal(map[string]any{
			"ok":       true,
			"guest_id": "grant-1",
			"agent":    map[string]string{"target": "term_after_cancel", "name": "Worker OK"},
			"features": map[string]bool{"multi_request": false},
		})
		msg, receive, send, err := handshake.WriteMessage(nil, replyPayload)
		if err != nil {
			t.Error(err)
			return
		}
		if err := socket.Write(ctx, websocket.MessageBinary, msg); err != nil {
			return
		}
		var line []byte
		for !bytes.Contains(line, []byte{'\n'}) {
			_, encrypted, err := socket.Read(ctx)
			if err != nil {
				return
			}
			plain, err := receive.Decrypt(nil, nil, encrypted)
			if err != nil {
				t.Error(err)
				return
			}
			line = append(line, plain...)
		}
		reply, err := send.Encrypt(nil, nil, []byte(`{"result":{"type":"pong"}}`+"\n"))
		if err != nil {
			t.Error(err)
			return
		}
		_ = socket.Write(ctx, websocket.MessageBinary, reply)
		_ = socket.Close(websocket.StatusNormalClosure, "")
	}))
	defer server.Close()

	sharedOrder := NewHelloOrder("term_old", "Worker Old")
	access := Access{
		GuestID:     "grant-1",
		AgentTarget: "term_old",
		AgentName:   "Worker Old",
		Endpoint:    Endpoint{Relay: server.URL, HostID: hostID, HostPublicKey: host.Public},
	}
	var heardTarget string
	t1 := NewTransport(access, identity, SystemClock, nil, nil, nil, sharedOrder)
	defer t1.Close()
	t2 := NewTransport(access, identity, SystemClock, nil, nil, func(target, _ string) {
		heardTarget = target
	}, sharedOrder)
	defer t2.Close()

	// 1. Holder A acquires the shared gate and stalls mid-handshake.
	ctxA, cancelA := context.WithCancel(context.Background())
	defer cancelA()
	doneA := make(chan error, 1)
	go func() {
		var pong map[string]any
		doneA <- t1.Call(ctxA, "ping", nil, &pong)
	}()
	select {
	case <-conn1Stalled:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for holder A to reach handshake")
	}

	// 2. Waiter B queues on the shared gate and is cancelled while waiting.
	ctxB, cancelB := context.WithCancel(context.Background())
	doneB := make(chan error, 1)
	go func() {
		var pong map[string]any
		doneB <- t2.Call(ctxB, "ping", nil, &pong)
	}()
	time.Sleep(30 * time.Millisecond)
	cancelB()
	select {
	case err := <-doneB:
		if err == nil {
			t.Fatal("cancelled waiter B succeeded unexpectedly")
		}
	case <-time.After(3 * time.Second):
		t.Fatal("cancelled waiter B did not unblock")
	}
	if n := connects.Load(); n != 1 {
		t.Fatalf("cancelled waiter dialed server: connects = %d, want 1", n)
	}

	// 3. Waiter C queues on t2; cancelling holder A must release the gate so C succeeds.
	doneC := make(chan error, 1)
	go func() {
		var pong map[string]any
		doneC <- t2.Call(context.Background(), "ping", nil, &pong)
	}()
	time.Sleep(30 * time.Millisecond)
	cancelA()

	select {
	case err := <-doneA:
		if err == nil {
			t.Fatal("cancelled holder A succeeded unexpectedly")
		}
	case <-time.After(3 * time.Second):
		t.Fatal("cancelled holder A did not return")
	}
	select {
	case err := <-doneC:
		if err != nil {
			t.Fatalf("waiter C after holder cancel failed: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("waiter C deadlocked after holder A was cancelled")
	}
	if heardTarget != "term_after_cancel" {
		t.Fatalf("heardTarget = %q, want term_after_cancel", heardTarget)
	}
	if n := connects.Load(); n != 2 {
		t.Fatalf("connects = %d, want 2 (A and C only)", n)
	}
}

// Regression test for P1 (stalled-stream-handshake-blocks-grant):
// When OpenStream stalls during dial/Noise admission on an unbounded lifetime
// context, its admission timeout must abort the stalled handshake and release
// the per-grant HelloOrder gate so a concurrent healthy request (agent.list)
// dials and succeeds promptly, while a healthy stream stays open past the
// admission timeout.
func TestStalledStreamHandshakeTimesOutAndUnblocksConcurrentRequests(t *testing.T) {
	host, err := noise.DH25519.GenerateKeypair(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	identity, err := LoadIdentity(filepath.Join(t.TempDir(), "identity"))
	if err != nil {
		t.Fatal(err)
	}
	hostID := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{9}, 16))

	var connects atomic.Int32
	conn1Stalled := make(chan struct{})
	conn1Closed := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := connects.Add(1)
		socket, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer socket.CloseNow()
		ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
		defer cancel()

		handshake, err := noise.NewHandshakeState(noise.Config{
			CipherSuite:   cipherSuite,
			Pattern:       noise.HandshakeIK,
			Prologue:      []byte("herdr-guest/1:" + hostID),
			StaticKeypair: host,
		})
		if err != nil {
			t.Error(err)
			return
		}
		_, encrypted, err := socket.Read(ctx)
		if err != nil {
			return
		}
		if _, _, _, err := handshake.ReadMessage(nil, encrypted); err != nil {
			t.Error(err)
			return
		}

		if n == 1 {
			// Stall mid-handshake without replying or closing until the client aborts.
			close(conn1Stalled)
			_, _, _ = socket.Read(ctx)
			close(conn1Closed)
			return
		}

		replyPayload, _ := json.Marshal(map[string]any{
			"ok":       true,
			"guest_id": "grant-stream-timeout",
			"agent":    map[string]string{"target": "term_ok", "name": "Worker OK"},
			"features": map[string]bool{"multi_request": false},
		})
		msg, receive, send, err := handshake.WriteMessage(nil, replyPayload)
		if err != nil {
			t.Error(err)
			return
		}
		if err := socket.Write(ctx, websocket.MessageBinary, msg); err != nil {
			return
		}
		var line []byte
		for !bytes.Contains(line, []byte{'\n'}) {
			_, encrypted, err := socket.Read(ctx)
			if err != nil {
				return
			}
			plain, err := receive.Decrypt(nil, nil, encrypted)
			if err != nil {
				t.Error(err)
				return
			}
			line = append(line, plain...)
		}
		reply, err := send.Encrypt(nil, nil, []byte(`{"result":{"type":"agent_list","agents":[]}}`+"\n"))
		if err != nil {
			t.Error(err)
			return
		}
		_ = socket.Write(ctx, websocket.MessageBinary, reply)
		if n == 3 {
			// Healthy stream: hold past helloTimeout before sending a second frame to prove
			// the admission timeout is detached once admitted.
			select {
			case <-time.After(650 * time.Millisecond):
			case <-ctx.Done():
				return
			}
			second, err := send.Encrypt(nil, nil, []byte(`{"stream":"pane.bytes","frame":"after_timeout"}`+"\n"))
			if err != nil {
				t.Error(err)
				return
			}
			_ = socket.Write(ctx, websocket.MessageBinary, second)
			_, _, _ = socket.Read(ctx)
			return
		}
		_ = socket.Close(websocket.StatusNormalClosure, "")
	}))
	defer server.Close()

	sharedOrder := NewHelloOrder("term_old", "Worker Old")
	access := Access{
		GuestID:     "grant-stream-timeout",
		AgentTarget: "term_old",
		AgentName:   "Worker Old",
		Endpoint:    Endpoint{Relay: server.URL, HostID: hostID, HostPublicKey: host.Public},
	}
	t1 := NewTransport(access, identity, SystemClock, nil, nil, nil, sharedOrder)
	t1.helloTimeout = 500 * time.Millisecond
	defer t1.Close()
	t2 := NewTransport(access, identity, SystemClock, nil, nil, nil, sharedOrder)
	t2.helloTimeout = 500 * time.Millisecond
	defer t2.Close()

	// 1. OpenStream with an unbounded lifetime context stalls mid-handshake.
	streamDone := make(chan error, 1)
	go func() {
		s, err := t1.OpenStream(context.Background(), "pane.stream", map[string]string{"pane_id": "p1"})
		if s != nil {
			_ = s.Close()
		}
		streamDone <- err
	}()
	select {
	case <-conn1Stalled:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for stalled stream handshake")
	}

	// 2. Concurrent healthy agent.list on the same grant must NOT time out waiting on the stalled stream.
	callCtx, cancelCall := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancelCall()
	var listResp map[string]any
	if err := t2.Call(callCtx, "agent.list", nil, &listResp); err != nil {
		t.Fatalf("healthy agent.list blocked by stalled stream handshake: %v (connects=%d)", err, connects.Load())
	}
	select {
	case err := <-streamDone:
		if err == nil {
			t.Fatal("stalled stream unexpectedly succeeded")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("stalled stream did not fail after admission timeout")
	}
	select {
	case <-conn1Closed:
	case <-time.After(2 * time.Second):
		t.Fatal("stalled stream socket was not closed on admission timeout")
	}
	if n := connects.Load(); n != 2 {
		t.Fatalf("connects = %d, want 2", n)
	}

	// 3. Allowed path: a healthy stream opened with helloTimeout=80ms stays alive past 160ms
	// and still closes when its lifetime context is cancelled.
	lifeCtx, cancelLife := context.WithCancel(context.Background())
	defer cancelLife()
	s, err := t1.OpenStream(lifeCtx, "pane.stream", map[string]string{"pane_id": "p1"})
	if err != nil {
		t.Fatalf("healthy OpenStream failed: %v", err)
	}
	defer s.Close()
	if _, err := s.Next(); err != nil {
		t.Fatalf("healthy stream first line: %v", err)
	}
	line2, err := s.Next()
	if err != nil {
		t.Fatalf("healthy stream closed prematurely by admission timeout: %v", err)
	}
	if !bytes.Contains(line2, []byte("after_timeout")) {
		t.Fatalf("healthy stream second line = %q, want after_timeout", string(line2))
	}
	cancelLife()
	if _, err := s.Next(); err == nil {
		t.Fatal("stream did not close after lifetime context cancellation")
	}
}

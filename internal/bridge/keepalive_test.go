package bridge

import (
	"errors"
	"net"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type fakeKeepAliveEnv struct {
	mu      sync.Mutex
	cur     time.Time
	ticks   chan time.Time
	afterCh chan chan time.Time
	checked chan struct{}
	done    chan struct{}
	closed  atomic.Int32
	closedC chan struct{}

	lastInbound atomic.Int64
	clientConn  *activityConn
	peerConn    net.Conn
}

func newFakeKeepAliveEnv(t *testing.T) *fakeKeepAliveEnv {
	t.Helper()
	c1, c2 := net.Pipe()
	t.Cleanup(func() {
		_ = c1.Close()
		_ = c2.Close()
	})
	env := &fakeKeepAliveEnv{
		cur:      time.Unix(1_700_000_000, 0),
		ticks:    make(chan time.Time),
		afterCh:  make(chan chan time.Time, 8),
		checked:  make(chan struct{}, 16),
		done:     make(chan struct{}),
		closedC:  make(chan struct{}),
		peerConn: c2,
	}
	env.lastInbound.Store(env.cur.UnixNano())
	env.clientConn = &activityConn{
		Conn:        c1,
		lastInbound: &env.lastInbound,
		now:         env.now,
	}
	return env
}

func (e *fakeKeepAliveEnv) now() time.Time {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.cur
}

func (e *fakeKeepAliveEnv) advance(d time.Duration) time.Time {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.cur = e.cur.Add(d)
	return e.cur
}

func (e *fakeKeepAliveEnv) feedInbound(t *testing.T, data []byte) {
	t.Helper()
	errCh := make(chan error, 1)
	go func() {
		_, err := e.peerConn.Write(data)
		errCh <- err
	}()
	buf := make([]byte, len(data))
	if _, err := e.clientConn.Read(buf); err != nil {
		t.Fatalf("activityConn.Read: %v", err)
	}
	if err := <-errCh; err != nil {
		t.Fatalf("peerConn.Write: %v", err)
	}
}

func (e *fakeKeepAliveEnv) hooks(sendProbe func() error) keepAliveHooks {
	return keepAliveHooks{
		interval:  keepAliveInterval,
		timeout:   keepAliveTimeout,
		maxMissed: keepAliveMaxMissed,
		now:       e.now,
		newTicker: func(time.Duration) (<-chan time.Time, func()) {
			return e.ticks, func() {}
		},
		after: func(time.Duration) <-chan time.Time {
			ch := make(chan time.Time, 1)
			e.afterCh <- ch
			return ch
		},
		sendProbe: sendProbe,
		closeConn: func() {
			if e.closed.Add(1) == 1 {
				close(e.closedC)
			}
		},
		lastInbound: func() time.Time {
			ts := time.Unix(0, e.lastInbound.Load())
			e.checked <- struct{}{}
			return ts
		},
		done: e.done,
	}
}

func waitTimer(t *testing.T, ch <-chan chan time.Time) chan time.Time {
	t.Helper()
	select {
	case timer := <-ch:
		return timer
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for keepalive timeout timer")
		return nil
	}
}

func waitSignal(t *testing.T, ch <-chan struct{}, what string) {
	t.Helper()
	select {
	case <-ch:
	case <-time.After(2 * time.Second):
		t.Fatalf("timed out waiting for %s", what)
	}
}

func TestKeepAliveSaturatedDownloadWithLateRepliesDoesNotClose(t *testing.T) {
	env := newFakeKeepAliveEnv(t)
	var probes atomic.Int32
	probeStarted := make(chan struct{}, 4)
	probeReply := make(chan error, 4)

	exited := make(chan struct{})
	go func() {
		defer close(exited)
		runKeepAlive(env.hooks(func() error {
			probes.Add(1)
			probeStarted <- struct{}{}
			return <-probeReply
		}))
	}()

	// Phase 1: continuous inbound traffic across 6 intervals (90s) skips probing entirely.
	for range 6 {
		env.advance(5 * time.Second)
		env.feedInbound(t, []byte("chunk-bytes"))
		env.advance(10 * time.Second)
		env.ticks <- env.now()
		waitSignal(t, env.checked, "inbound check on active tick")
	}
	if got := probes.Load(); got != 0 {
		t.Fatalf("probes sent during active inbound traffic = %d, want 0", got)
	}
	if env.closed.Load() != 0 {
		t.Fatalf("connection closed during active inbound traffic")
	}

	// Phase 2: brief idle triggers a probe whose reply is late, while download
	// resumes during the timeout window. Must not close.
	env.advance(keepAliveInterval)
	env.ticks <- env.now()
	waitSignal(t, env.checked, "inbound check before probe")
	waitSignal(t, probeStarted, "probe after idle interval")
	timer := waitTimer(t, env.afterCh)

	// Inbound data arrives before the probe timeout fires; reply is still stuck.
	env.advance(5 * time.Second)
	env.feedInbound(t, []byte("resumed-download-chunk"))
	env.advance(5 * time.Second)
	timer <- env.now()
	waitSignal(t, env.checked, "inbound check on timeout")

	// Next tick arrives while inbound traffic is still active and probe 1 is still late.
	env.advance(5 * time.Second)
	env.feedInbound(t, []byte("more-download-bytes"))
	env.advance(10 * time.Second)
	env.ticks <- env.now()
	waitSignal(t, env.checked, "inbound check with late probe")

	// Late reply finally arrives.
	probeReply <- nil
	// One more active tick to synchronize with the loop.
	env.advance(5 * time.Second)
	env.feedInbound(t, []byte("final-chunk"))
	env.advance(10 * time.Second)
	env.ticks <- env.now()
	waitSignal(t, env.checked, "inbound check after late reply")

	if env.closed.Load() != 0 {
		t.Fatalf("connection closed during saturated download with late keepalive reply")
	}
	if got := probes.Load(); got != 1 {
		t.Fatalf("probes sent = %d, want 1", got)
	}

	close(env.done)
	waitSignal(t, exited, "runKeepAlive exit")
}

func TestKeepAliveDeadLinkClosesAfterConsecutiveMisses(t *testing.T) {
	env := newFakeKeepAliveEnv(t)
	var probes atomic.Int32
	probeStarted := make(chan struct{}, 2)
	unblockProbe := make(chan struct{})
	t.Cleanup(func() { close(unblockProbe) })

	exited := make(chan struct{})
	go func() {
		defer close(exited)
		runKeepAlive(env.hooks(func() error {
			probes.Add(1)
			probeStarted <- struct{}{}
			<-unblockProbe
			return errors.New("closed")
		}))
	}()

	// Miss 1: idle for keepAliveInterval, probe never answers, timeout fires.
	env.advance(keepAliveInterval)
	env.ticks <- env.now()
	waitSignal(t, env.checked, "tick 1 check")
	waitSignal(t, probeStarted, "probe 1 start")
	timer1 := waitTimer(t, env.afterCh)
	env.advance(keepAliveTimeout)
	timer1 <- env.now()
	waitSignal(t, env.checked, "timeout 1 check")

	// Must NOT close after a single missed keepalive.
	if env.closed.Load() != 0 {
		t.Fatalf("connection closed after only 1 missed keepalive")
	}

	// Miss 2: still no inbound traffic and no reply -> must close.
	env.advance(keepAliveInterval - keepAliveTimeout)
	env.ticks <- env.now()
	waitSignal(t, env.checked, "tick 2 check")
	timer2 := waitTimer(t, env.afterCh)
	env.advance(keepAliveTimeout)
	timer2 <- env.now()
	waitSignal(t, env.checked, "timeout 2 check")

	waitSignal(t, env.closedC, "dead link close")
	waitSignal(t, exited, "runKeepAlive exit")
	if got := probes.Load(); got != 1 {
		t.Fatalf("probes sent = %d, want 1 (in-flight probe reused without piling up)", got)
	}
}

func TestKeepAliveSingleMissThenReplyResets(t *testing.T) {
	env := newFakeKeepAliveEnv(t)
	probeStarted := make(chan struct{}, 2)
	probeReply := make(chan error)

	exited := make(chan struct{})
	go func() {
		defer close(exited)
		runKeepAlive(env.hooks(func() error {
			probeStarted <- struct{}{}
			return <-probeReply
		}))
	}()

	// First miss.
	env.advance(keepAliveInterval)
	env.ticks <- env.now()
	waitSignal(t, env.checked, "tick 1 check")
	waitSignal(t, probeStarted, "probe 1 start")
	timer1 := waitTimer(t, env.afterCh)
	env.advance(keepAliveTimeout)
	timer1 <- env.now()
	waitSignal(t, env.checked, "timeout 1 check")
	if env.closed.Load() != 0 {
		t.Fatalf("closed on first miss")
	}

	// Late reply arrives before the second miss, resetting the counter.
	probeReply <- nil

	// Advance until probe 2 starts (proving probe 1's late reply was drained).
	var timer2 chan time.Time
	for {
		env.advance(keepAliveInterval)
		env.ticks <- env.now()
		waitSignal(t, env.checked, "tick after late reply")
		timer2 = waitTimer(t, env.afterCh)
		select {
		case <-probeStarted:
			goto probe2Started
		case <-time.After(20 * time.Millisecond):
		}
	}
probe2Started:
	// Second isolated miss must still not close.
	env.advance(keepAliveTimeout)
	timer2 <- env.now()
	waitSignal(t, env.checked, "timeout 2 check")
	if env.closed.Load() != 0 {
		t.Fatalf("closed on isolated miss after prior late reply reset")
	}

	probeReply <- nil
	close(env.done)
	waitSignal(t, exited, "runKeepAlive exit")
}

func TestKeepAliveTransportErrorClosesImmediately(t *testing.T) {
	env := newFakeKeepAliveEnv(t)
	exited := make(chan struct{})
	go func() {
		defer close(exited)
		runKeepAlive(env.hooks(func() error {
			return errors.New("ssh: eof")
		}))
	}()

	env.advance(keepAliveInterval)
	env.ticks <- env.now()

	select {
	case <-env.closedC:
	case <-time.After(2 * time.Second):
		t.Fatal("transport error from probe did not close connection")
	}
	select {
	case <-exited:
	case <-time.After(2 * time.Second):
		t.Fatal("runKeepAlive did not exit after transport error")
	}
}

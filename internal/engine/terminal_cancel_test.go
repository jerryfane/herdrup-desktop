package engine

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"runtime"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"
)

// A cancelled send closes the captured duplex stream, and Close permanently
// ends PaneInput so no later Send can write or replay after the view closes.
type cancelledInputDuplex struct {
	cancel     context.CancelFunc
	writeBlock chan struct{}
	closed     chan struct{}
	writes     atomic.Int32
	reads      atomic.Int32
	once       sync.Once
}

func (d *cancelledInputDuplex) WriteLine([]byte) error {
	if d.writes.Add(1) == 1 {
		// Initial pane.input.stream open request.
		return nil
	}
	d.cancel()
	<-d.writeBlock
	return errors.New("write aborted")
}
func (d *cancelledInputDuplex) CloseWrite() error { return nil }
func (d *cancelledInputDuplex) Next() ([]byte, error) {
	if d.reads.Add(1) == 1 {
		return []byte(`{"id":"desktop:input","result":{"type":"ok"}}`), nil
	}
	<-d.writeBlock
	return nil, io.EOF
}
func (d *cancelledInputDuplex) Close() error {
	d.once.Do(func() {
		close(d.writeBlock)
		d.closed <- struct{}{}
	})
	return nil
}

type cancelTestTransport struct {
	duplex Duplex
}

func (t *cancelTestTransport) Call(_ context.Context, method string, _, result any) error {
	if method == "ping" {
		return json.Unmarshal([]byte(`{"type":"pong","version":"0.9.5","protocol_version":1,"capabilities":{"pane_input_stream":true}}`), result)
	}
	return errors.New("unexpected call: " + method)
}
func (t *cancelTestTransport) OpenStream(context.Context, string, any) (Stream, error) {
	return nil, errors.New("unused")
}
func (t *cancelTestTransport) Done() <-chan struct{} { return nil }
func (t *cancelTestTransport) OpenDuplex(context.Context) (Duplex, error) {
	return t.duplex, nil
}

func TestTerminalCancellationClosesCapturedStream(t *testing.T) {
	previous := runtime.GOMAXPROCS(1)
	defer runtime.GOMAXPROCS(previous)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	stream := &cancelledInputDuplex{
		cancel:     cancel,
		writeBlock: make(chan struct{}),
		closed:     make(chan struct{}, 2),
	}
	input := New(&cancelTestTransport{duplex: stream}).OpenPaneInput(context.Background(), "w1:p1", nil)
	if err := input.Send(ctx, "pending input"); err == nil {
		t.Fatal("cancelled input reported success")
	}
	select {
	case <-stream.closed:
	case <-time.After(time.Second):
		t.Fatal("cancellation did not close the captured stream")
	}
	input.Close()
	if err := input.Send(context.Background(), "must not replay"); err == nil {
		t.Fatal("closed terminal accepted input")
	}
}

// Verify that Ping capability is cached on Client so OpenPaneInput does not pay
// an uncached Ping round-trip on every open/reconnect.
type pingCountingTransport struct {
	mu    sync.Mutex
	pings int
}

func (t *pingCountingTransport) Call(_ context.Context, method string, _, result any) error {
	if method == "ping" {
		t.mu.Lock()
		t.pings++
		t.mu.Unlock()
		raw := []byte(`{"type":"pong","version":"0.9.5","protocol_version":1,"capabilities":{"pane_input_stream":true}}`)
		return json.Unmarshal(raw, result)
	}
	return errors.New("unexpected call: " + method)
}
func (t *pingCountingTransport) OpenStream(context.Context, string, any) (Stream, error) {
	return nil, errors.New("unused")
}
func (t *pingCountingTransport) Done() <-chan struct{} { return nil }
func (t *pingCountingTransport) OpenDuplex(context.Context) (Duplex, error) {
	return nil, errors.New("no duplex")
}

func TestOpenPaneInputCachesPingCapability(t *testing.T) {
	tr := &pingCountingTransport{}
	c := New(tr)
	for range 3 {
		in := c.OpenPaneInput(context.Background(), "w1:p1", nil)
		in.Close()
	}
	tr.mu.Lock()
	defer tr.mu.Unlock()
	if tr.pings != 1 {
		t.Fatalf("OpenPaneInput issued %d ping calls across 3 opens, want 1 cached ping", tr.pings)
	}
}

// Post-merge #982 F3: when the ACK stall watchdog closes a silent duplex stream
// and Close() immediately wakes Next() with EOF, the EOF reader must NEVER win
// the one-shot failure notification and swallow the stall timeout error.
type stallEOFDuplex struct {
	writes       atomic.Int32
	reads        atomic.Int32
	closed       chan struct{}
	eofSent      chan struct{}
	releaseClose chan struct{}
	once         sync.Once
}

func (d *stallEOFDuplex) WriteLine([]byte) error {
	d.writes.Add(1)
	return nil
}
func (d *stallEOFDuplex) CloseWrite() error { return nil }
func (d *stallEOFDuplex) Next() ([]byte, error) {
	if d.reads.Add(1) == 1 {
		return []byte(`{"id":"desktop:input","result":{"type":"ok"}}`), nil
	}
	<-d.closed
	close(d.eofSent)
	return nil, io.EOF
}
func (d *stallEOFDuplex) Close() error {
	d.once.Do(func() {
		close(d.closed)
		select {
		case <-d.eofSent:
		case <-time.After(500 * time.Millisecond):
		}
		<-d.releaseClose
	})
	return nil
}

func TestTerminalInputStallIsNotSwallowedByCloseEOF(t *testing.T) {
	prevTimeout := paneInputAckTimeout
	paneInputAckTimeout = 20 * time.Millisecond
	defer func() { paneInputAckTimeout = prevTimeout }()

	stream := &stallEOFDuplex{
		closed:       make(chan struct{}),
		eofSent:      make(chan struct{}),
		releaseClose: make(chan struct{}),
	}
	var releaseOnce sync.Once
	release := func() { releaseOnce.Do(func() { close(stream.releaseClose) }) }
	gotErr := make(chan error, 1)
	onErr := func(err error) {
		select {
		case gotErr <- err:
		default:
		}
	}
	client := New(&cancelTestTransport{duplex: stream})
	input := client.OpenPaneInput(context.Background(), "w1:p1", onErr)
	defer input.Close()
	defer release()

	if err := input.Send(context.Background(), "cmd\r"); err != nil {
		t.Fatalf("Send failed: %v", err)
	}

	select {
	case err := <-gotErr:
		if !errors.Is(err, errInputAckTimeout) {
			t.Fatalf("onError received %v, want %v", err, errInputAckTimeout)
		}
	case <-time.After(time.Second):
		t.Fatal("ACK stall timeout error was swallowed by Close()/EOF race")
	}
	release()
}

type reopenRecoveryDuplex struct {
	mu                sync.Mutex
	conn              int
	rejectAt          int
	eofAt             int
	unsupportedOpen   bool
	reads             int
	frames            chan uint64
	closed            chan struct{}
	once              sync.Once
}

func (d *reopenRecoveryDuplex) WriteLine(line []byte) error {
	var frame struct {
		Seq uint64 `json:"seq"`
	}
	if json.Unmarshal(line, &frame) == nil && frame.Seq > 0 {
		d.frames <- frame.Seq
	}
	return nil
}
func (d *reopenRecoveryDuplex) CloseWrite() error { return nil }
func (d *reopenRecoveryDuplex) Next() ([]byte, error) {
	d.mu.Lock()
	d.reads++
	r := d.reads
	d.mu.Unlock()
	if r == 1 {
		if d.unsupportedOpen {
			return []byte(`{"id":"desktop:input","error":{"code":"unknown_method","message":"unknown method pane.input.stream"}}`), nil
		}
		return []byte(`{"id":"desktop:input","result":{"type":"ok"}}`), nil
	}
	select {
	case seq := <-d.frames:
		if d.eofAt > 0 && int(seq) == d.eofAt {
			return nil, io.EOF
		}
		if d.rejectAt > 0 && int(seq) == d.rejectAt {
			return json.Marshal(map[string]any{
				"seq":   seq,
				"ok":    false,
				"error": map[string]string{"code": "pane_not_found", "message": "pane gone"},
			})
		}
		return json.Marshal(map[string]any{"seq": seq, "ok": true})
	case <-d.closed:
		return nil, io.EOF
	}
}
func (d *reopenRecoveryDuplex) Close() error {
	d.once.Do(func() { close(d.closed) })
	return nil
}

type reopenRecoveryTransport struct {
	mu                sync.Mutex
	conns             int
	eofAt1            bool
	failOpen          bool
	unsupportedReopen bool
	allowReopen       chan struct{}
}

func (t *reopenRecoveryTransport) openAttempts() int {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.conns
}

func (t *reopenRecoveryTransport) setFailOpen(v bool) {
	t.mu.Lock()
	t.failOpen = v
	t.mu.Unlock()
}

func (t *reopenRecoveryTransport) Call(_ context.Context, method string, _, result any) error {
	if method == "ping" {
		return json.Unmarshal([]byte(`{"type":"pong","version":"0.9.5","protocol_version":1,"capabilities":{"pane_input_stream":true}}`), result)
	}
	return errors.New("unexpected call: " + method)
}
func (t *reopenRecoveryTransport) OpenStream(context.Context, string, any) (Stream, error) {
	return nil, errors.New("unused")
}
func (t *reopenRecoveryTransport) Done() <-chan struct{} { return nil }
func (t *reopenRecoveryTransport) OpenDuplex(ctx context.Context) (Duplex, error) {
	t.mu.Lock()
	t.conns++
	conn := t.conns
	failOpen := t.failOpen
	unsupportedReopen := t.unsupportedReopen
	eofAt1 := t.eofAt1
	allowReopen := t.allowReopen
	t.mu.Unlock()
	if conn > 1 {
		if allowReopen != nil {
			select {
			case <-allowReopen:
			case <-ctx.Done():
				return nil, ctx.Err()
			}
		}
		if failOpen {
			return nil, errors.New("host temporarily rejecting duplex channels")
		}
	}
	rejectAt := 0
	eofAt := 0
	if conn == 1 {
		if eofAt1 {
			eofAt = 2
		} else {
			rejectAt = 2
		}
	}
	return &reopenRecoveryDuplex{
		conn:            conn,
		rejectAt:        rejectAt,
		eofAt:           eofAt,
		unsupportedOpen: conn > 1 && unsupportedReopen,
		frames:          make(chan uint64, 8),
		closed:          make(chan struct{}),
	}, nil
}

// Post-merge #1001 P1 #2: PaneInput latches a rejected chunk's error across
// session teardown so repeated Flush calls fail until a fresh healthy duplex
// session installs and clears the latched failure.
func TestPaneInputFlushLatchesBrokenErrorAcrossDetachUntilNewSession(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		tr := &reopenRecoveryTransport{
			allowReopen: make(chan struct{}),
		}
		gotErr := make(chan error, 1)
		input := New(tr).OpenPaneInput(context.Background(), "w1:p1", func(err error) {
			select {
			case gotErr <- err:
			default:
			}
		})
		defer func() {
			input.Close()
			synctest.Wait()
		}()

		// 12 KiB paste -> chunk 1 ACKs, chunk 2 is rejected -> onSessionBroken clears p.session.
		if err := input.Send(context.Background(), string(make([]byte, 12*1024))); err != nil {
			t.Fatalf("pipelined Send failed: %v", err)
		}
		synctest.Wait()

		select {
		case err := <-gotErr:
			if err == nil {
				t.Fatal("expected non-nil rejection error")
			}
		default:
			t.Fatal("chunk 2 rejection error was not delivered")
		}

		// Both consecutive Flush calls must fail with the latched error while detached.
		for i := 1; i <= 2; i++ {
			if err := input.Flush(context.Background()); err == nil {
				t.Fatalf("Flush #%d returned nil after detached chunk rejection", i)
			}
		}

		// Advance past the initial reopen delay; reopen starts and blocks on allowReopen.
		time.Sleep(defaultPaneInputReopenDelay)
		synctest.Wait()
		if got := tr.openAttempts(); got != 2 {
			t.Fatalf("open attempts = %d, want 2", got)
		}
		if err := input.Flush(context.Background()); err == nil {
			t.Fatal("Flush returned nil before replacement session finished installing")
		}

		// Allow background reopen to complete handshake and install a fresh healthy session.
		// synctest.Wait guarantees installation settled, so Flush succeeds on the first call.
		close(tr.allowReopen)
		synctest.Wait()
		if err := input.Flush(context.Background()); err != nil {
			t.Fatalf("Flush failed after healthy replacement session installed: %v", err)
		}
	})
}

// Post-merge #1002 P1: after an unacknowledged paste chunk breaks the duplex
// stream, a transient reopen failure must rearm the reopen timer with bounded
// backoff so recovery clears brokenErr and unblocks Flush without requiring a
// terminal keystroke.
func TestPaneInputFlushRecoversAfterTransientReopenFailure(t *testing.T) {
	t.Run("rearms_after_transient_failure_and_recovers_without_keystroke", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			tr := &reopenRecoveryTransport{
				eofAt1:   true,
				failOpen: true,
			}
			gotErr := make(chan error, 1)
			input := New(tr).OpenPaneInput(context.Background(), "w1:p1", func(err error) {
				select {
				case gotErr <- err:
				default:
				}
			})
			defer func() {
				input.Close()
				synctest.Wait()
			}()

			// 1. Pipelined 12 KiB Send: chunk 1 ACKs, chunk 2 hits EOF -> onSessionBroken latches brokenErr.
			if err := input.Send(context.Background(), string(make([]byte, 12*1024))); err != nil {
				t.Fatalf("pipelined Send failed: %v", err)
			}
			synctest.Wait()

			select {
			case err := <-gotErr:
				if err == nil {
					t.Fatal("expected non-nil EOF delivery error")
				}
			default:
				t.Fatal("chunk 2 EOF error was not delivered")
			}
			if err := input.Flush(context.Background()); err == nil {
				t.Fatal("Flush returned nil while brokenErr should block ChatPrompt/streamless Enter")
			}

			// 2. First scheduled reopen (after 2s) fails transiently while host is still down.
			time.Sleep(defaultPaneInputReopenDelay)
			synctest.Wait()
			if got := tr.openAttempts(); got != 2 {
				t.Fatalf("open attempts after first reopen delay = %d, want 2", got)
			}

			// 3. Fence stays latched while host is down (no healthy session installed).
			if err := input.Flush(context.Background()); err == nil {
				t.Fatal("Flush dropped error fence after failed reopen")
			}

			// 4. Host comes back up; backoff is now 4s (2 * defaultPaneInputReopenDelay).
			// Halfway through backoff (2s), fence still holds until the rearmed timer installs a session.
			tr.setFailOpen(false)
			time.Sleep(defaultPaneInputReopenDelay)
			synctest.Wait()
			if got := tr.openAttempts(); got != 2 {
				t.Fatalf("open attempts before doubled backoff elapsed = %d, want 2", got)
			}
			if err := input.Flush(context.Background()); err == nil {
				t.Fatal("Flush dropped error fence before rearmed reopen installed a session")
			}

			// Advance past the remaining 2s of the 4s backoff: rearmed reopen runs automatically,
			// installs a healthy replacement session, and clears brokenErr WITHOUT any keystroke.
			time.Sleep(defaultPaneInputReopenDelay)
			synctest.Wait()
			if got := tr.openAttempts(); got != 3 {
				t.Fatalf("open attempts after rearmed backoff = %d, want 3", got)
			}

			// 5. Next Flush succeeds on the very first call (unblocking ChatPrompt/streamless Enter).
			if err := input.Flush(context.Background()); err != nil {
				t.Fatalf("Flush still failed after rearmed reopen installed healthy session: %v", err)
			}

			// Verify the recovered duplex session delivers and flushes fresh input cleanly.
			if err := input.Send(context.Background(), "fresh"); err != nil {
				t.Fatalf("Send on recovered session failed: %v", err)
			}
			if err := input.Flush(context.Background()); err != nil {
				t.Fatalf("Flush on recovered session failed: %v", err)
			}
		})
	})

	t.Run("close_cancels_armed_reopen_timer", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			tr := &reopenRecoveryTransport{
				eofAt1:   true,
				failOpen: true,
			}
			input := New(tr).OpenPaneInput(context.Background(), "w1:p1", nil)

			if err := input.Send(context.Background(), string(make([]byte, 12*1024))); err != nil {
				t.Fatalf("pipelined Send failed: %v", err)
			}
			synctest.Wait()

			// Let the first reopen fail so a rearmed 4s timer is actively pending.
			time.Sleep(defaultPaneInputReopenDelay)
			synctest.Wait()
			if got := tr.openAttempts(); got != 2 {
				t.Fatalf("open attempts = %d, want 2", got)
			}

			// Close cancels the rearmed reopen timer cleanly (synctest verifies no goroutine/timer leaks).
			input.Close()
			time.Sleep(2 * defaultPaneInputReopenMax)
			synctest.Wait()
			if got := tr.openAttempts(); got != 2 {
				t.Fatalf("reopen ran after Close(): attempts = %d, want 2", got)
			}
		})
	})

	t.Run("permanent_unsupported_does_not_loop_timers", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			tr := &reopenRecoveryTransport{
				eofAt1:            true,
				unsupportedReopen: true,
			}
			input := New(tr).OpenPaneInput(context.Background(), "w1:p1", nil)
			defer func() {
				input.Close()
				synctest.Wait()
			}()

			if err := input.Send(context.Background(), string(make([]byte, 12*1024))); err != nil {
				t.Fatalf("pipelined Send failed: %v", err)
			}
			synctest.Wait()

			// First scheduled reopen gets unknown_method (permanent unsupported).
			time.Sleep(defaultPaneInputReopenDelay)
			synctest.Wait()
			if got := tr.openAttempts(); got != 2 {
				t.Fatalf("open attempts = %d, want 2", got)
			}

			// Advancing well past max backoff must not loop additional reopen timers.
			time.Sleep(3 * defaultPaneInputReopenMax)
			synctest.Wait()
			if got := tr.openAttempts(); got != 2 {
				t.Fatalf("unsupported reopen looped timers: attempts = %d, want 2", got)
			}
		})
	})
}

func TestPaneInputCloseUnconfirmedReportsOutstandingAndBlocksFlush(t *testing.T) {
	t.Run("unacked_pipelined_frames_report_unconfirmed_and_latch_for_flush", func(t *testing.T) {
		stream := &stallEOFDuplex{
			closed:       make(chan struct{}),
			eofSent:      make(chan struct{}),
			releaseClose: make(chan struct{}),
		}
		close(stream.releaseClose)
		input := New(&cancelTestTransport{duplex: stream}).OpenPaneInput(context.Background(), "w1:p1", nil)

		if err := input.Send(context.Background(), "partial-paste"); err != nil {
			t.Fatalf("pipelined Send failed: %v", err)
		}
		err := input.CloseUnconfirmed()
		if !errors.Is(err, errInputStreamClosed) {
			t.Fatalf("CloseUnconfirmed() = %v, want %v", err, errInputStreamClosed)
		}
		if flushErr := input.Flush(context.Background()); !errors.Is(flushErr, errInputStreamClosed) {
			t.Fatalf("Flush() after CloseUnconfirmed() = %v, want %v", flushErr, errInputStreamClosed)
		}
	})

	t.Run("clean_close_with_all_frames_acked_returns_nil", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			tr := &reopenRecoveryTransport{}
			input := New(tr).OpenPaneInput(context.Background(), "w1:p1", nil)
			if err := input.Send(context.Background(), "ok"); err != nil {
				t.Fatalf("Send failed: %v", err)
			}
			if err := input.Flush(context.Background()); err != nil {
				t.Fatalf("Flush failed: %v", err)
			}
			if err := input.CloseUnconfirmed(); err != nil {
				t.Fatalf("CloseUnconfirmed() after all ACKs = %v, want nil", err)
			}
			synctest.Wait()
		})
	})
}

type ctxCancelEOFDuplex struct {
	ctx        context.Context
	reads      atomic.Int32
	frames     chan uint64
	closed     chan struct{}
	once       sync.Once
}

func (d *ctxCancelEOFDuplex) WriteLine(line []byte) error {
	var frame struct {
		Seq uint64 `json:"seq"`
	}
	if json.Unmarshal(line, &frame) == nil && frame.Seq > 0 {
		d.frames <- frame.Seq
	}
	return nil
}
func (d *ctxCancelEOFDuplex) CloseWrite() error { return nil }
func (d *ctxCancelEOFDuplex) Next() ([]byte, error) {
	if d.reads.Add(1) == 1 {
		return []byte(`{"id":"desktop:input","result":{"type":"ok"}}`), nil
	}
	select {
	case seq := <-d.frames:
		if seq == 1 {
			return json.Marshal(map[string]any{"seq": seq, "ok": true})
		}
		// Hold ACK for seq 2 until parent context cancels or duplex closes.
		select {
		case <-d.ctx.Done():
			return nil, io.EOF
		case <-d.closed:
			return nil, io.EOF
		}
	case <-d.ctx.Done():
		return nil, io.EOF
	case <-d.closed:
		return nil, io.EOF
	}
}
func (d *ctxCancelEOFDuplex) Close() error {
	d.once.Do(func() { close(d.closed) })
	return nil
}

// laggingCancelCtx is a cancellable parent context whose cancellation reaches
// derived contexts only when propagate is called. It holds open the window in
// which a real parent has closed its Done channel but not yet cancelled its
// children, so a stream watching the parent reports EOF first (#1075).
type laggingCancelCtx struct {
	context.Context
	done     chan struct{}
	mu       sync.Mutex
	children []func()
}

func newLaggingCancelCtx() *laggingCancelCtx {
	return &laggingCancelCtx{Context: context.Background(), done: make(chan struct{})}
}

func (c *laggingCancelCtx) Done() <-chan struct{} { return c.done }
func (c *laggingCancelCtx) Err() error {
	select {
	case <-c.done:
		return context.Canceled
	default:
		return nil
	}
}

// AfterFunc makes context.WithCancel(c) defer child cancellation to propagate.
func (c *laggingCancelCtx) AfterFunc(f func()) func() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.children = append(c.children, f)
	return func() bool { return false }
}

func (c *laggingCancelCtx) cancel() { close(c.done) }

func (c *laggingCancelCtx) propagate() {
	c.mu.Lock()
	children := c.children
	c.children = nil
	c.mu.Unlock()
	for _, f := range children {
		f()
	}
}

// Post-merge #1006 P1 #2 (review 18ef2b8608987186-1):
// When cancellation wakes the ACK reader with EOF before CloseUnconfirmed is called,
// onSessionBroken must still latch brokenErr under the same lock as detachment (while
// suppressing reopen and async error notification) so Flush and CloseUnconfirmed never
// return nil with unacknowledged frames.
func TestPaneInputCancelledDuplexRetainsUnacknowledgedDelivery(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx := newLaggingCancelCtx()
		stream := &ctxCancelEOFDuplex{
			ctx:    ctx,
			frames: make(chan uint64, 4),
			closed: make(chan struct{}),
		}
		var notified atomic.Int32
		input := New(&cancelTestTransport{duplex: stream}).OpenPaneInput(ctx, "w1:p1", func(error) {
			notified.Add(1)
		})

		// 12 KiB paste: chunk 1 (8 KiB) ACKs, chunk 2 (4 KiB) remains unacknowledged.
		if err := input.Send(context.Background(), string(make([]byte, 12*1024))); err != nil {
			t.Fatalf("pipelined Send failed: %v", err)
		}
		synctest.Wait()

		// Cancel parent context BEFORE calling CloseUnconfirmed so readAcks sees EOF first,
		// and before the cancellation has reached PaneInput's derived context.
		ctx.cancel()
		synctest.Wait()

		if got := notified.Load(); got != 0 {
			t.Fatalf("onInputError called %d times on canceled context, want 0", got)
		}
		ctx.propagate()
		synctest.Wait()
		if err := input.Flush(context.Background()); err == nil {
			t.Fatal("Flush returned nil after canceled duplex EOF with unacknowledged frame")
		}
		if err := input.CloseUnconfirmed(); err == nil {
			t.Fatal("CloseUnconfirmed returned nil after canceled duplex EOF with unacknowledged frame")
		}
		synctest.Wait()
	})
}

type blockingFallbackTransport struct {
	entered chan struct{}
	release chan struct{}
}

func (t *blockingFallbackTransport) Call(_ context.Context, method string, _, result any) error {
	if method == "ping" {
		return json.Unmarshal([]byte(`{"type":"pong","version":"0.9.5","protocol_version":1,"capabilities":{"pane_input_stream":false}}`), result)
	}
	if method == "pane.send_text" {
		close(t.entered)
		<-t.release
		return context.Canceled
	}
	return errors.New("unexpected call: " + method)
}
func (t *blockingFallbackTransport) OpenStream(context.Context, string, any) (Stream, error) {
	return nil, errors.New("unused")
}
func (t *blockingFallbackTransport) Done() <-chan struct{} { return nil }

// Post-merge #1006 P1 #2 (review 18ef2b8608987186-1):
// Calling CloseUnconfirmed while a fallback pane.send_text RPC is actively in flight must
// immediately report and latch an unconfirmed-delivery error rather than returning nil before
// the canceled fallback RPC unwinds.
func TestPaneInputCloseUnconfirmedCapturesRunningFallback(t *testing.T) {
	tr := &blockingFallbackTransport{
		entered: make(chan struct{}),
		release: make(chan struct{}),
	}
	input := New(tr).OpenPaneInput(context.Background(), "w1:p1", nil)

	sendDone := make(chan error, 1)
	go func() {
		sendDone <- input.Send(context.Background(), "in-flight fallback write")
	}()

	select {
	case <-tr.entered:
	case <-time.After(time.Second):
		t.Fatal("fallback pane.send_text did not start")
	}

	closeErr := input.CloseUnconfirmed()
	if closeErr == nil {
		close(tr.release)
		<-sendDone
		t.Fatal("CloseUnconfirmed returned nil while fallback pane.send_text was actively in flight")
	}
	close(tr.release)
	select {
	case <-sendDone:
	case <-time.After(time.Second):
		t.Fatal("fallback Send did not unwind")
	}
	if flushErr := input.Flush(context.Background()); flushErr == nil {
		t.Fatal("Flush returned nil after CloseUnconfirmed captured an in-flight fallback write")
	}
}

type writeCancelDetachDuplex struct {
	writes          atomic.Int32
	reads           atomic.Int32
	chunk1Sent      chan uint64
	chunk1Acked     chan struct{}
	chunk2Entered   chan struct{}
	releaseChunk2   chan struct{}
	closed          chan struct{}
	eofReturned     chan struct{}
	once            sync.Once
	chunk2Once      sync.Once
	eofOnce         sync.Once
	ackedOnce       sync.Once
}

func (d *writeCancelDetachDuplex) WriteLine(line []byte) error {
	switch d.writes.Add(1) {
	case 1:
		// Initial pane.input.stream open handshake.
		return nil
	case 2:
		// Chunk 1 (8 KiB): pass seq to Next() and wait until readAcks has taken
		// its ACK, so lastAcked == 1 before chunk 2 enters WriteLine.
		var frame struct {
			Seq uint64 `json:"seq"`
		}
		_ = json.Unmarshal(line, &frame)
		d.chunk1Sent <- frame.Seq
		<-d.chunk1Acked
		return nil
	case 3:
		// Chunk 2 (4 KiB): block inside WriteLine until the test releases it,
		// so the write-cancel callback closes the session and readAcks detaches
		// it BEFORE WriteLine unwinds.
		d.chunk2Once.Do(func() { close(d.chunk2Entered) })
		<-d.releaseChunk2
		return errors.New("write aborted")
	default:
		// Background reopen (after paneInputReopenDelay) reuses the test duplex;
		// reject it cleanly without double-closing chunk2Entered.
		return errors.New("stream closed")
	}
}
func (d *writeCancelDetachDuplex) CloseWrite() error { return nil }
func (d *writeCancelDetachDuplex) Next() ([]byte, error) {
	switch d.reads.Add(1) {
	case 1:
		return []byte(`{"id":"desktop:input","result":{"type":"ok"}}`), nil
	case 2:
		seq := <-d.chunk1Sent
		ack, _ := json.Marshal(map[string]any{"seq": seq, "ok": true})
		return ack, nil
	default:
		// Reading again means the ACK was taken. Had chunk 2 started earlier, a
		// cancel could close the session first and readAcks would return on the
		// ACK without ever reading EOF.
		d.ackedOnce.Do(func() { close(d.chunk1Acked) })
		<-d.closed
		d.eofOnce.Do(func() { close(d.eofReturned) })
		return nil, io.EOF
	}
}
func (d *writeCancelDetachDuplex) Close() error {
	d.once.Do(func() { close(d.closed) })
	return nil
}

// Post-merge #1007 P1 #2 (review local-review-review-router-18ef2f2dfe025976-1):
// When caller cancellation fires the write-cancel callback while chunk 2 of a
// paste is blocked inside WriteLine, s.close() must latch its unconfirmed-delivery
// error on the session before readAcks wakes on EOF and detaches s — so
// CloseUnconfirmed() (called by Desk.StopTerminal BEFORE WriteLine returns)
// never returns nil and Flush() remains fenced.
func TestPaneInputWriteCancelCallbackDetachRetainsUnconfirmedError(t *testing.T) {
	stream := &writeCancelDetachDuplex{
		chunk1Sent:    make(chan uint64, 1),
		chunk1Acked:   make(chan struct{}),
		chunk2Entered: make(chan struct{}),
		releaseChunk2: make(chan struct{}),
		closed:        make(chan struct{}),
		eofReturned:   make(chan struct{}),
	}
	var releaseOnce sync.Once
	releaseChunk2 := func() { releaseOnce.Do(func() { close(stream.releaseChunk2) }) }
	defer releaseChunk2()

	input := New(&cancelTestTransport{duplex: stream}).OpenPaneInput(context.Background(), "w1:p1", nil)

	sendCtx, sendCancel := context.WithCancel(context.Background())
	defer sendCancel()
	sendDone := make(chan error, 1)
	go func() {
		sendDone <- input.Send(sendCtx, string(make([]byte, 12*1024)))
	}()

	// Wait until chunk 1 (8 KiB) has been ACKed and chunk 2 (4 KiB) is blocked in WriteLine.
	select {
	case <-stream.chunk2Entered:
	case <-time.After(2 * time.Second):
		t.Fatal("chunk 2 did not enter WriteLine")
	}

	// Cancel the caller request context -> triggers context.AfterFunc -> s.close(),
	// waking readAcks with io.EOF while WriteLine is STILL blocked!
	sendCancel()
	select {
	case <-stream.eofReturned:
	case <-time.After(2 * time.Second):
		t.Fatal("write-cancel callback did not wake readAcks with EOF")
	}

	// Wait deterministically for readAcks -> onSessionBroken to detach p.session
	// while WriteLine is STILL blocked.
	deadline := time.Now().Add(2 * time.Second)
	for {
		input.stateMu.Lock()
		detached := input.session == nil
		input.stateMu.Unlock()
		if detached {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("readAcks did not detach closed session before WriteLine returned")
		}
		runtime.Gosched()
	}

	// Desk.StopTerminal calls CloseUnconfirmed() BEFORE WriteLine unwinds -> MUST NOT return nil!
	closeErr := input.CloseUnconfirmed()
	if closeErr == nil {
		t.Fatal("CloseUnconfirmed returned nil after write-cancel callback closed session and readAcks detached it before WriteLine returned")
	}

	// Now let WriteLine unwind and verify Send and Flush both report errors.
	releaseChunk2()
	select {
	case err := <-sendDone:
		if err == nil {
			t.Fatal("canceled Send returned nil")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("Send did not unwind after releasing WriteLine")
	}
	if flushErr := input.Flush(context.Background()); flushErr == nil {
		t.Fatal("Flush returned nil after unconfirmed write-cancel teardown")
	}
}

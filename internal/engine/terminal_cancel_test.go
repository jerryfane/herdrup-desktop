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
	mu       sync.Mutex
	conn     int
	rejectAt int
	reads    int
	frames   chan uint64
	closed   chan struct{}
	once     sync.Once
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
		return []byte(`{"id":"desktop:input","result":{"type":"ok"}}`), nil
	}
	select {
	case seq := <-d.frames:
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
	mu          sync.Mutex
	conns       int
	allowReopen chan struct{}
	reopened    chan struct{}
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
	t.mu.Unlock()
	if conn > 1 {
		select {
		case <-t.allowReopen:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
		select {
		case t.reopened <- struct{}{}:
		default:
		}
	}
	rejectAt := 0
	if conn == 1 {
		rejectAt = 2
	}
	return &reopenRecoveryDuplex{
		conn:     conn,
		rejectAt: rejectAt,
		frames:   make(chan uint64, 8),
		closed:   make(chan struct{}),
	}, nil
}

// Post-merge #1001 P1 #2: PaneInput latches a rejected chunk's error across
// session teardown so repeated Flush calls fail until a fresh healthy duplex
// session installs and clears the latched failure.
func TestPaneInputFlushLatchesBrokenErrorAcrossDetachUntilNewSession(t *testing.T) {
	prevDelay := paneInputReopenDelay
	paneInputReopenDelay = 15 * time.Millisecond
	defer func() { paneInputReopenDelay = prevDelay }()

	tr := &reopenRecoveryTransport{
		allowReopen: make(chan struct{}),
		reopened:    make(chan struct{}, 1),
	}
	gotErr := make(chan error, 1)
	input := New(tr).OpenPaneInput(context.Background(), "w1:p1", func(err error) {
		select {
		case gotErr <- err:
		default:
		}
	})
	defer input.Close()

	// 12 KiB paste -> chunk 1 ACKs, chunk 2 is rejected -> onSessionBroken clears p.session.
	if err := input.Send(context.Background(), string(make([]byte, 12*1024))); err != nil {
		t.Fatalf("pipelined Send failed: %v", err)
	}
	select {
	case err := <-gotErr:
		if err == nil {
			t.Fatal("expected non-nil rejection error")
		}
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for chunk 2 rejection")
	}

	// Both consecutive Flush calls must fail with the latched error while detached.
	for i := 1; i <= 2; i++ {
		err := input.Flush(context.Background())
		if err == nil {
			t.Fatalf("Flush #%d returned nil after detached chunk rejection", i)
		}
	}

	// Allow background reopen to install a fresh healthy session; Flush clears and succeeds.
	close(tr.allowReopen)
	select {
	case <-tr.reopened:
	case <-time.After(time.Second):
		t.Fatal("timed out waiting for healthy replacement session")
	}
	deadline := time.Now().Add(time.Second)
	for {
		if err := input.Flush(context.Background()); err == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("Flush stayed broken after healthy replacement session installed: %v", input.Flush(context.Background()))
		}
		time.Sleep(10 * time.Millisecond)
	}
}

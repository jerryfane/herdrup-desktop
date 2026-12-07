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
	input := New(&cancelTestTransport{duplex: stream}).OpenPaneInput(context.Background(), "w1:p1")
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
		in := c.OpenPaneInput(context.Background(), "w1:p1")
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
	writes  atomic.Int32
	reads   atomic.Int32
	closed  chan struct{}
	eofSent chan struct{}
	once    sync.Once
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
		// Give readAcks a moment after receiving EOF to race s.fail(nil).
		time.Sleep(5 * time.Millisecond)
	})
	return nil
}

func TestTerminalInputStallIsNotSwallowedByCloseEOF(t *testing.T) {
	prevTimeout := paneInputAckTimeout
	paneInputAckTimeout = 20 * time.Millisecond
	defer func() { paneInputAckTimeout = prevTimeout }()

	stream := &stallEOFDuplex{
		closed:  make(chan struct{}),
		eofSent: make(chan struct{}),
	}
	gotErr := make(chan error, 1)
	onErr := func(err error) {
		select {
		case gotErr <- err:
		default:
		}
	}
	client := New(&cancelTestTransport{duplex: stream})
	var input *PaneInput
	if opener, ok := any(client).(interface {
		OpenPaneInput(context.Context, string, ...func(error)) *PaneInput
	}); ok {
		input = opener.OpenPaneInput(context.Background(), "w1:p1", onErr)
	} else {
		input = client.OpenPaneInput(context.Background(), "w1:p1")
		if obs, ok := any(input).(interface{ SetOnError(func(error)) }); ok {
			obs.SetOnError(onErr)
		}
	}
	defer input.Close()

	if err := input.Send(context.Background(), "cmd\r"); err != nil {
		t.Fatalf("Send failed: %v", err)
	}

	select {
	case err := <-gotErr:
		if err == nil {
			t.Fatal("onError received nil error, want ACK timeout")
		}
	case <-time.After(time.Second):
		t.Fatal("ACK stall timeout error was swallowed by Close()/EOF race")
	}
}

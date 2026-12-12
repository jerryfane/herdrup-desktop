package engine_test

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jerryfane/herdrup-desktop/internal/engine"
	"github.com/jerryfane/herdrup-desktop/internal/fakeherdr"
)

// A bracketed write is one pane.send_bracketed_text (herdr #517), with no
// check of its own first: a herdr without the method refuses it, which
// reads as *ErrUnsupported and writes nothing, and one with it takes it.
func TestBracketedWriteIsOneCallOfItsOwnMethod(t *testing.T) {
	ok := func(string, json.RawMessage) (any, *fakeherdr.APIError) { return map[string]string{"type": "ok"}, nil }
	older := &fakeherdr.PaneWrites{}
	_, c := start(t, map[string]bool{"api_bridge_multi": true}, older.Serve(ok), nil)
	var unsupported *engine.ErrUnsupported
	if err := c.PaneSendBracketedText(ctx(t), "w1:p1", "a\nb"); !errors.As(err, &unsupported) || unsupported.Method != "pane.send_bracketed_text" {
		t.Fatalf("on a herdr without the method: %v, want ErrUnsupported", err)
	}
	if got := older.Writes(); len(got) != 0 {
		t.Fatalf("a herdr without the method wrote %+v", got)
	}
	writes := &fakeherdr.PaneWrites{Bracketed: true}
	_, c = start(t, map[string]bool{"api_bridge_multi": true}, writes.Serve(ok), nil)
	if err := c.PaneSendBracketedText(ctx(t), "w1:p1", "a\nb"); err != nil {
		t.Fatal(err)
	}
	if got := writes.Writes(); len(got) != 1 || got[0] != (fakeherdr.PaneWrite{Pane: "w1:p1", Text: "a\nb", Bracketed: true}) {
		t.Fatalf("writes %+v, want one bracketed write", got)
	}
}

// PaneInput preserves UTF-8 boundaries, never replays an already-written frame
// whose ack was lost, and recovers via pane.send_text fallback instead of
// permanently bricking subsequent keystrokes.
func TestTerminalInputPreservesUnicodeAndRecoversAfterLostAck(t *testing.T) {
	var mu sync.Mutex
	var received strings.Builder
	var fallbackTexts []string
	streamEnded := make(chan struct{})
	var opens int
	_, client := start(t, map[string]bool{"pane_input_stream": true}, func(method string, raw json.RawMessage) (any, *fakeherdr.APIError) {
		if method == "pane.send_text" {
			var p struct {
				Text string `json:"text"`
			}
			_ = json.Unmarshal(raw, &p)
			mu.Lock()
			fallbackTexts = append(fallbackTexts, p.Text)
			mu.Unlock()
			return map[string]string{"type": "ok"}, nil
		}
		return nil, &fakeherdr.APIError{Code: "unknown_method", Message: method}
	}, func(s *fakeherdr.Server) {
		s.Duplex = func(_ context.Context, id, method string, _ json.RawMessage, read func() ([]byte, error), emit func([]byte) error) {
			mu.Lock()
			opens++
			reopen := opens > 1
			mu.Unlock()
			if reopen {
				return // keep the background reopen from taking the next keystroke off the fallback path
			}
			b, _ := json.Marshal(map[string]any{"id": id, "result": map[string]string{"type": "ok"}})
			_ = emit(b)
			for {
				line, err := read()
				if err != nil {
					return
				}
				var frame struct {
					Seq  uint64 `json:"seq"`
					Text string `json:"text"`
				}
				if json.Unmarshal(line, &frame) != nil {
					return
				}
				mu.Lock()
				received.WriteString(frame.Text)
				mu.Unlock()
				if frame.Text == "\r" {
					close(streamEnded)
					return
				} // delivered, but the connection closed without sending an ack
				b, _ = json.Marshal(map[string]any{"seq": frame.Seq, "ok": true})
				if emit(b) != nil {
					return
				}
			}
		}
	})
	broken := make(chan error, 1)
	input := client.OpenPaneInput(context.Background(), "w1:p1", func(err error) {
		select {
		case broken <- err:
		default:
		}
	})
	defer input.Close()
	text := strings.Repeat("a", 8191) + "界🙂\n" + strings.Repeat("z", 9000)
	if err := input.Send(context.Background(), text); err != nil {
		t.Fatal(err)
	}
	if err := input.Send(context.Background(), "\r"); err != nil {
		t.Fatalf("pipelined write failed before stream ended: %v", err)
	}
	select {
	case <-streamEnded:
	case <-time.After(3 * time.Second):
		t.Fatal("server never received \\r")
	}
	// The background ACK reader reports the unacknowledged \r once it observes EOF and has
	// detached the broken stream. A keystroke sent before then races that teardown (#1062).
	select {
	case err := <-broken:
		if !strings.Contains(err.Error(), "input delivery unconfirmed") {
			t.Fatalf("stream teardown reported %v, want unconfirmed delivery", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("lost-ack stream teardown was never reported")
	}
	if err := input.Send(context.Background(), "next"); err != nil {
		t.Fatalf("recovered PaneInput rejected subsequent keystroke: %v", err)
	}
	mu.Lock()
	defer mu.Unlock()
	if strings.Join(fallbackTexts, "") != "next" {
		t.Fatalf("next keystroke did not fall back to pane.send_text; fallback=%q", fallbackTexts)
	}
	if received.String() != text+"\r" {
		t.Fatalf("delivered stream data changed: got %d bytes, want %d", received.Len(), len(text)+1)
	}
	for _, fb := range fallbackTexts {
		if fb == "\r" {
			t.Fatalf("already-written \\r frame was replayed via fallback: %v", fallbackTexts)
		}
	}
}

// PaneInput.Send must pipeline frames without blocking on per-keystroke server ACKs,
// and the 5s stall watchdog must tear down a wedged stream so later input recovers
// via pane.send_text instead of permanently locking out typing.
func TestTerminalInputPipelinesAndRecoversFromAckStall(t *testing.T) {
	var mu sync.Mutex
	var streamGot []string
	var fallbackGot []string
	holdAcks := make(chan struct{})
	allThreeReceived := make(chan struct{})
	_, client := start(t, map[string]bool{"pane_input_stream": true}, func(method string, raw json.RawMessage) (any, *fakeherdr.APIError) {
		if method == "pane.send_text" {
			var p struct {
				Text string `json:"text"`
			}
			_ = json.Unmarshal(raw, &p)
			mu.Lock()
			fallbackGot = append(fallbackGot, p.Text)
			mu.Unlock()
			return map[string]string{"type": "ok"}, nil
		}
		return nil, &fakeherdr.APIError{Code: "unknown_method", Message: method}
	}, func(s *fakeherdr.Server) {
		s.Duplex = func(dctx context.Context, id, _ string, _ json.RawMessage, read func() ([]byte, error), emit func([]byte) error) {
			b, _ := json.Marshal(map[string]any{"id": id, "result": map[string]string{"type": "ok"}})
			_ = emit(b)
			for {
				line, err := read()
				if err != nil {
					return
				}
				var frame struct {
					Seq  uint64 `json:"seq"`
					Text string `json:"text"`
				}
				if json.Unmarshal(line, &frame) != nil {
					return
				}
				mu.Lock()
				streamGot = append(streamGot, frame.Text)
				n := len(streamGot)
				mu.Unlock()
				if n == 3 {
					close(allThreeReceived)
					// Wedge without ACKing so the 5s stall watchdog tears down this stream.
					select {
					case <-holdAcks:
					case <-dctx.Done():
					}
					return
				}
				// Intentionally do NOT send ACKs for frames 1..3 yet to prove Send does not block on ACK!
			}
		}
	})
	defer close(holdAcks)

	input := client.OpenPaneInput(context.Background(), "w1:p1", nil)
	defer input.Close()

	// All 3 keystrokes must complete well under 1s even though zero ACKs have been returned.
	startTime := time.Now()
	for _, key := range []string{"a", "b", "c"} {
		sendCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		err := input.Send(sendCtx, key)
		cancel()
		if err != nil {
			t.Fatalf("pipelined Send(%q) failed while ACK held: %v", key, err)
		}
	}
	if elapsed := time.Since(startTime); elapsed > 1500*time.Millisecond {
		t.Fatalf("3 pipelined sends took %v; expected non-blocking pipelining", elapsed)
	}

	select {
	case <-allThreeReceived:
	case <-time.After(3 * time.Second):
		t.Fatal("server never received all 3 pipelined frames")
	}

	// Wait past the 5s ACK stall watchdog so the wedged stream is torn down,
	// then verify the next keystroke succeeds via pane.send_text fallback.
	time.Sleep(5400 * time.Millisecond)
	if err := input.Send(context.Background(), "d"); err != nil {
		t.Fatalf("Send after stall watchdog failed: %v", err)
	}
	mu.Lock()
	defer mu.Unlock()
	if strings.Join(streamGot, "") != "abc" {
		t.Fatalf("stream received %q, want %q", strings.Join(streamGot, ""), "abc")
	}
	if strings.Join(fallbackGot, "") != "d" {
		t.Fatalf("fallback received %q, want %q (watchdog did not tear down stalled stream)", strings.Join(fallbackGot, ""), "d")
	}
}

func TestFederatedTerminalUsesOrderedTextFallback(t *testing.T) {
	var delivered []string
	_, client := start(t, map[string]bool{"pane_input_stream": true}, func(method string, raw json.RawMessage) (any, *fakeherdr.APIError) {
		if method != "pane.send_text" {
			return nil, &fakeherdr.APIError{Code: "unknown_method", Message: method}
		}
		var p struct {
			Pane string `json:"pane_id"`
			Text string `json:"text"`
		}
		_ = json.Unmarshal(raw, &p)
		if p.Pane != "peer/w1:p1" {
			t.Errorf("wrong pane %q", p.Pane)
		}
		delivered = append(delivered, p.Text)
		return map[string]string{"type": "ok"}, nil
	}, nil)
	input := client.OpenPaneInput(context.Background(), "peer/w1:p1", nil)
	defer input.Close()
	for _, text := range []string{"first", "\r", "second"} {
		if err := input.Send(context.Background(), text); err != nil {
			t.Fatal(err)
		}
	}
	if strings.Join(delivered, "") != "first\rsecond" {
		t.Fatalf("input out of order: %q", delivered)
	}
}

type failingWriteDuplex struct {
	mu     sync.Mutex
	writes int
	reads  int
	closed chan struct{}
	once   sync.Once
}

func (d *failingWriteDuplex) WriteLine([]byte) error {
	d.mu.Lock()
	d.writes++
	n := d.writes
	d.mu.Unlock()
	if n == 1 {
		return nil // pane.input.stream open request
	}
	return errors.New("broken pipe after partial write")
}

func (d *failingWriteDuplex) CloseWrite() error { return nil }

func (d *failingWriteDuplex) Next() ([]byte, error) {
	d.mu.Lock()
	d.reads++
	n := d.reads
	d.mu.Unlock()
	if n == 1 {
		return []byte(`{"id":"desktop:input","result":{"type":"ok"}}`), nil
	}
	<-d.closed
	return nil, errors.New("stream closed")
}

func (d *failingWriteDuplex) Close() error {
	d.once.Do(func() { close(d.closed) })
	return nil
}

type failingWriteTransport struct {
	mu            sync.Mutex
	duplex        *failingWriteDuplex
	fallbackTexts []string
}

func (t *failingWriteTransport) Call(_ context.Context, method string, params, result any) error {
	if method == "ping" {
		return json.Unmarshal([]byte(`{"type":"pong","version":"0.9.5","protocol_version":1,"capabilities":{"pane_input_stream":true}}`), result)
	}
	if method == "pane.send_text" {
		raw, _ := json.Marshal(params)
		var p struct {
			Text string `json:"text"`
		}
		_ = json.Unmarshal(raw, &p)
		t.mu.Lock()
		t.fallbackTexts = append(t.fallbackTexts, p.Text)
		t.mu.Unlock()
		return json.Unmarshal([]byte(`{"type":"ok"}`), result)
	}
	return errors.New("unexpected call: " + method)
}

func (t *failingWriteTransport) OpenStream(context.Context, string, any) (engine.Stream, error) {
	return nil, errors.New("unused")
}

func (t *failingWriteTransport) Done() <-chan struct{} { return nil }

func (t *failingWriteTransport) OpenDuplex(context.Context) (engine.Duplex, error) {
	return t.duplex, nil
}

// F1: A WriteLine error on pane.input.stream is delivery-uncertain and must
// NEVER be replayed via pane.send_text; subsequent input after teardown may use
// pane.send_text safely.
func TestTerminalInputNeverReplaysDeliveryUncertainWriteLineError(t *testing.T) {
	tr := &failingWriteTransport{
		duplex: &failingWriteDuplex{closed: make(chan struct{})},
	}
	client := engine.New(tr)
	input := client.OpenPaneInput(context.Background(), "w1:p1", nil)
	defer input.Close()

	err := input.Send(context.Background(), "rm -rf tmp\r")
	if err == nil {
		t.Fatal("Send succeeded after WriteLine error; must return a delivery-uncertain error without replay")
	}
	if !strings.Contains(strings.ToLower(err.Error()), "uncertain") {
		t.Fatalf("error = %q, want delivery-uncertain wording", err.Error())
	}

	tr.mu.Lock()
	replayed := append([]string(nil), tr.fallbackTexts...)
	tr.mu.Unlock()
	if len(replayed) != 0 {
		t.Fatalf("delivery-uncertain WriteLine payload was replayed via pane.send_text: %v", replayed)
	}

	// Subsequent fresh input (proven not written to the torn-down duplex) must still work via fallback.
	if err := input.Send(context.Background(), "pwd\r"); err != nil {
		t.Fatalf("subsequent Send after broken duplex teardown failed: %v", err)
	}
	tr.mu.Lock()
	defer tr.mu.Unlock()
	if strings.Join(tr.fallbackTexts, "") != "pwd\r" {
		t.Fatalf("fallback texts = %v, want only [\"pwd\\r\"]", tr.fallbackTexts)
	}
}

// F2: A negative ACK (e.g. pane_not_found / ok:false) from the background ACK
// reader must surface to the caller without replaying the rejected input.
func TestTerminalInputSurfacesNegativeAckWithoutReplay(t *testing.T) {
	var mu sync.Mutex
	var fallbackTexts []string
	_, client := start(t, map[string]bool{"pane_input_stream": true}, func(method string, raw json.RawMessage) (any, *fakeherdr.APIError) {
		if method == "pane.send_text" {
			var p struct {
				Text string `json:"text"`
			}
			_ = json.Unmarshal(raw, &p)
			mu.Lock()
			fallbackTexts = append(fallbackTexts, p.Text)
			mu.Unlock()
			return map[string]string{"type": "ok"}, nil
		}
		return nil, &fakeherdr.APIError{Code: "unknown_method", Message: method}
	}, func(s *fakeherdr.Server) {
		s.Duplex = func(_ context.Context, id, _ string, _ json.RawMessage, read func() ([]byte, error), emit func([]byte) error) {
			b, _ := json.Marshal(map[string]any{"id": id, "result": map[string]string{"type": "ok"}})
			_ = emit(b)
			line, err := read()
			if err != nil {
				return
			}
			var frame struct {
				Seq uint64 `json:"seq"`
			}
			_ = json.Unmarshal(line, &frame)
			rej, _ := json.Marshal(map[string]any{
				"seq":   frame.Seq,
				"ok":    false,
				"error": map[string]string{"code": "pane_not_found", "message": "pane gone"},
			})
			_ = emit(rej)
		}
	})

	gotErr := make(chan error, 1)
	onErr := func(err error) {
		select {
		case gotErr <- err:
		default:
		}
	}
	input := client.OpenPaneInput(context.Background(), "w1:p1", onErr)
	defer input.Close()

	if err := input.Send(context.Background(), "cmd\r"); err != nil {
		t.Fatalf("initial Send failed: %v", err)
	}

	select {
	case err := <-gotErr:
		if err == nil || !strings.Contains(err.Error(), "pane_not_found") {
			t.Fatalf("surfaced error = %v, want pane_not_found", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("negative ACK (pane_not_found) was discarded and never surfaced")
	}

	mu.Lock()
	defer mu.Unlock()
	if len(fallbackTexts) != 0 {
		t.Fatalf("rejected input was replayed via pane.send_text: %v", fallbackTexts)
	}
}

func TestPaneInputFlushWaitsForPipelinedAcksAndSurfacesRejection(t *testing.T) {
	t.Run("waits_for_all_chunks", func(t *testing.T) {
		releaseAck := make(chan struct{})
		twoFramesReceived := make(chan struct{})
		_, client := start(t, map[string]bool{"pane_input_stream": true}, nil, func(s *fakeherdr.Server) {
			s.Duplex = func(_ context.Context, id, _ string, _ json.RawMessage, read func() ([]byte, error), emit func([]byte) error) {
				b, _ := json.Marshal(map[string]any{"id": id, "result": map[string]string{"type": "ok"}})
				_ = emit(b)
				var seqs []uint64
				for i := 0; i < 2; i++ {
					line, err := read()
					if err != nil {
						return
					}
					var frame struct {
						Seq uint64 `json:"seq"`
					}
					_ = json.Unmarshal(line, &frame)
					seqs = append(seqs, frame.Seq)
				}
				close(twoFramesReceived)
				<-releaseAck
				for _, seq := range seqs {
					ack, _ := json.Marshal(map[string]any{"seq": seq, "ok": true})
					_ = emit(ack)
				}
			}
		})

		input := client.OpenPaneInput(context.Background(), "w1:p1", nil)
		defer input.Close()

		// 12 KiB splits into two 8 KiB + 4 KiB pipelined frames on pane.input.stream.
		if err := input.Send(context.Background(), strings.Repeat("A", 12*1024)); err != nil {
			t.Fatalf("Send failed: %v", err)
		}
		select {
		case <-twoFramesReceived:
		case <-time.After(2 * time.Second):
			t.Fatal("server did not receive both pipelined paste chunks")
		}

		flushed := make(chan error, 1)
		go func() { flushed <- input.Flush(context.Background()) }()

		select {
		case err := <-flushed:
			t.Fatalf("Flush returned before pipelined paste chunks were ACKed (err=%v)", err)
		case <-time.After(40 * time.Millisecond):
		}

		close(releaseAck)
		select {
		case err := <-flushed:
			if err != nil {
				t.Fatalf("Flush failed after ACKs arrived: %v", err)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("Flush did not return after ACKs arrived")
		}
	})

	t.Run("surfaces_negative_ack", func(t *testing.T) {
		releaseRej := make(chan struct{})
		frameReceived := make(chan struct{})
		_, client := start(t, map[string]bool{"pane_input_stream": true}, nil, func(s *fakeherdr.Server) {
			s.Duplex = func(_ context.Context, id, _ string, _ json.RawMessage, read func() ([]byte, error), emit func([]byte) error) {
				b, _ := json.Marshal(map[string]any{"id": id, "result": map[string]string{"type": "ok"}})
				_ = emit(b)
				line, err := read()
				if err != nil {
					return
				}
				var frame struct {
					Seq uint64 `json:"seq"`
				}
				_ = json.Unmarshal(line, &frame)
				close(frameReceived)
				<-releaseRej
				rej, _ := json.Marshal(map[string]any{
					"seq":   frame.Seq,
					"ok":    false,
					"error": map[string]string{"code": "pane_not_found", "message": "pane gone"},
				})
				_ = emit(rej)
			}
		})

		input := client.OpenPaneInput(context.Background(), "w1:p1", nil)
		defer input.Close()

		if err := input.Send(context.Background(), "partial"); err != nil {
			t.Fatalf("Send failed: %v", err)
		}
		<-frameReceived

		flushed := make(chan error, 1)
		go func() { flushed <- input.Flush(context.Background()) }()
		select {
		case err := <-flushed:
			t.Fatalf("Flush returned before negative ACK arrived (err=%v)", err)
		case <-time.After(20 * time.Millisecond):
		}
		close(releaseRej)

		select {
		case err := <-flushed:
			if err == nil || !strings.Contains(err.Error(), "pane_not_found") {
				t.Fatalf("Flush error = %v, want pane_not_found", err)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("Flush did not return after negative ACK")
		}
	})
}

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
	input := client.OpenPaneInput(context.Background(), "w1:p1")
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
	// Give the background ACK reader a moment to observe EOF and tear down the broken stream.
	deadline := time.Now().Add(2 * time.Second)
	for {
		if err := input.Send(context.Background(), "next"); err != nil {
			t.Fatalf("recovered PaneInput rejected subsequent keystroke: %v", err)
		}
		mu.Lock()
		gotFallback := strings.Join(fallbackTexts, "")
		mu.Unlock()
		if strings.Contains(gotFallback, "next") {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("next keystroke did not fall back to pane.send_text; fallback=%q", gotFallback)
		}
		time.Sleep(20 * time.Millisecond)
	}
	mu.Lock()
	defer mu.Unlock()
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

	input := client.OpenPaneInput(context.Background(), "w1:p1")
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
	input := client.OpenPaneInput(context.Background(), "peer/w1:p1")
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

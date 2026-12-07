package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jerryfane/herdrup-desktop/internal/fakeherdr"
	"github.com/jerryfane/herdrup-desktop/internal/herdrapi"
)

func TestTerminalFrameBatcherCoalescesBurstAndPreservesOrder(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	reads := make(chan paneStreamRead, 128)
	var mu sync.Mutex
	var events []TerminalEvent
	done := make(chan struct{})
	go func() {
		defer close(done)
		runPaneStreamBatcher(ctx, reads, "tok", "s1", 25*time.Millisecond, 64*1024, func(ev TerminalEvent) {
			mu.Lock()
			events = append(events, ev)
			mu.Unlock()
		})
	}()

	var expected strings.Builder
	for i := 1; i <= 40; i++ {
		chunk := "line-" + string(rune('a'+(i%26))) + "\n"
		expected.WriteString(chunk)
		b64 := base64.StdEncoding.EncodeToString([]byte(chunk))
		reads <- paneStreamRead{frame: &herdrapi.PaneStreamFrame{
			Stream:  herdrapi.PaneStreamTag,
			Frame:   herdrapi.PaneStreamFrameData,
			Epoch:   1,
			Seq:     uint64(i * 10),
			DataB64: &b64,
		}}
	}
	// Wait for the batch flush timer to fire.
	deadline := time.Now().Add(time.Second)
	for {
		mu.Lock()
		var combined strings.Builder
		var lastSeq uint64
		count := len(events)
		for _, ev := range events {
			if ev.Frame != nil && ev.Frame.DataB64 != nil {
				raw, err := base64.StdEncoding.DecodeString(*ev.Frame.DataB64)
				if err != nil {
					mu.Unlock()
					t.Fatalf("bad base64 in batched frame: %v", err)
				}
				combined.Write(raw)
				if ev.Frame.Seq < lastSeq {
					mu.Unlock()
					t.Fatalf("non-monotonic seq %d < %d", ev.Frame.Seq, lastSeq)
				}
				lastSeq = ev.Frame.Seq
			}
		}
		got := combined.String()
		mu.Unlock()
		if got == expected.String() {
			if count > 4 {
				t.Fatalf("40 rapid burst frames produced %d broadcasts, expected coalescing (<=4)", count)
			}
			if lastSeq != 400 {
				t.Fatalf("final seq = %d, want 400", lastSeq)
			}
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for batched output; got %d bytes want %d bytes across %d events", len(got), expected.Len(), count)
		}
		time.Sleep(10 * time.Millisecond)
	}
	close(reads)
	<-done
}

func TestStartTerminalSilenceWatchdogTriggersReconnect(t *testing.T) {
	prevSilence := paneStreamSilenceTimeout
	prevEmit := emitTerminalEvent
	paneStreamSilenceTimeout = 80 * time.Millisecond
	defer func() {
		paneStreamSilenceTimeout = prevSilence
		emitTerminalEvent = prevEmit
	}()

	gotEvent := make(chan TerminalEvent, 4)
	emitTerminalEvent = func(ev TerminalEvent) {
		select {
		case gotEvent <- ev:
		default:
		}
	}

	d, _ := federatedDesk(t, func(s *fakeherdr.Server) {
		s.Streams = map[string]fakeherdr.StreamFunc{
			"pane.stream": func(ctx context.Context, id string, _ json.RawMessage, emit func([]byte) error) {
				ack, _ := json.Marshal(map[string]any{"id": id, "result": map[string]string{"type": "stream_started"}})
				_ = emit(ack)
				// Stay silent past paneStreamSilenceTimeout to simulate a wedged stream.
				<-ctx.Done()
			},
		}
	})
	b := d.Board()
	if _, err := d.OpenAgentView(AgentTarget{MachineID: b.MachineID, Session: b.Session, PaneID: "w1:p1"}, "view"); err != nil {
		t.Fatal(err)
	}
	if err := d.StartTerminal("view", "s-watchdog"); err != nil {
		t.Fatal(err)
	}
	defer d.StopTerminal("view", "s-watchdog")

	select {
	case ev := <-gotEvent:
		if !ev.Reconnect || !strings.Contains(ev.Error, "stream_stalled") {
			t.Fatalf("watchdog event = %+v, want Reconnect=true with stream_stalled", ev)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("pane.stream silence watchdog never fired")
	}
}

// F2: A negative ACK on pane.input.stream must emit a TerminalEvent carrying
// inputError to the active terminal without replaying input or closing the output stream.
func TestDeskTerminalNegativeAckEmitsInputErrorWithoutReplay(t *testing.T) {
	prevEmit := emitTerminalEvent
	defer func() { emitTerminalEvent = prevEmit }()

	gotEvent := make(chan TerminalEvent, 8)
	emitTerminalEvent = func(ev TerminalEvent) {
		select {
		case gotEvent <- ev:
		default:
		}
	}

	duplexReady := make(chan struct{})
	var mu sync.Mutex
	var fallbackTexts []string

	d, _ := federatedDesk(t, func(s *fakeherdr.Server) {
		original := s.Handle
		s.Streams = map[string]fakeherdr.StreamFunc{
			"pane.stream": func(ctx context.Context, id string, _ json.RawMessage, emit func([]byte) error) {
				ack, _ := json.Marshal(map[string]any{"id": id, "result": map[string]string{"type": "stream_started"}})
				_ = emit(ack)
				<-ctx.Done()
			},
		}
		s.Duplex = func(_ context.Context, id, _ string, _ json.RawMessage, read func() ([]byte, error), emit func([]byte) error) {
			ack, _ := json.Marshal(map[string]any{"id": id, "result": map[string]string{"type": "ok"}})
			_ = emit(ack)
			close(duplexReady)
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
		s.Handle = func(method string, params json.RawMessage) (any, *fakeherdr.APIError) {
			if method == "ping" {
				pong := fakeherdr.Pong(true)
				pong["capabilities"].(map[string]bool)["pane_input_stream"] = true
				return pong, nil
			}
			if method == "pane.send_text" {
				var p struct {
					Text string `json:"text"`
				}
				_ = json.Unmarshal(params, &p)
				mu.Lock()
				fallbackTexts = append(fallbackTexts, p.Text)
				mu.Unlock()
				return map[string]any{"type": "ok"}, nil
			}
			return original(method, params)
		}
	})

	b := d.Board()
	if _, err := d.OpenAgentView(AgentTarget{MachineID: b.MachineID, Session: b.Session, PaneID: "w1:p1"}, "view"); err != nil {
		t.Fatal(err)
	}
	if err := d.StartTerminal("view", "s-negack"); err != nil {
		t.Fatal(err)
	}
	defer d.StopTerminal("view", "s-negack")

	select {
	case <-duplexReady:
	case <-time.After(3 * time.Second):
		t.Fatal("pane.input.stream never opened")
	}
	// Give installStream a brief moment to publish the open session.
	time.Sleep(30 * time.Millisecond)

	if err := d.TerminalInput(context.Background(), "view", "s-negack", "cmd\r"); err != nil {
		t.Fatalf("TerminalInput failed: %v", err)
	}

	deadline := time.After(2 * time.Second)
	for {
		select {
		case ev := <-gotEvent:
			raw, _ := json.Marshal(ev)
			if strings.Contains(string(raw), "pane_not_found") {
				if ev.Error != "" {
					t.Fatalf("negative ACK set output stream Error=%q, want inputError only", ev.Error)
				}
				mu.Lock()
				defer mu.Unlock()
				if len(fallbackTexts) != 0 {
					t.Fatalf("negative ACK replayed input via pane.send_text: %v", fallbackTexts)
				}
				return
			}
		case <-deadline:
			t.Fatal("negative ACK never emitted a TerminalEvent with pane_not_found")
		}
	}
}

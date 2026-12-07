package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/jerryfane/herdrup-desktop/internal/engine"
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

	v, err := d.agentView("view")
	if err != nil {
		t.Fatal(err)
	}
	v.mu.Lock()
	input := v.input
	v.mu.Unlock()
	select {
	case <-input.StreamReady():
	case <-time.After(3 * time.Second):
		t.Fatal("pane.input.stream never installed")
	}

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

// Post-merge #985 F4: StartTerminal must release v.mu while awaiting the initial
// pane.stream ACK so StopTerminal interrupts a hung open immediately instead of
// deadlocking on v.mu.
func TestStopTerminalInterruptsBlockedInitialPaneStreamOpen(t *testing.T) {
	streamEntered := make(chan struct{}, 1)
	releaseBlocked := make(chan struct{})
	defer close(releaseBlocked)
	var calls atomic.Int32

	d, _ := federatedDesk(t, func(s *fakeherdr.Server) {
		s.Streams = map[string]fakeherdr.StreamFunc{
			"pane.stream": func(ctx context.Context, id string, _ json.RawMessage, emit func([]byte) error) {
				if calls.Add(1) == 1 {
					select {
					case streamEntered <- struct{}{}:
					default:
					}
					// Hang before sending stream_started ACK until cancelled or test exits.
					select {
					case <-ctx.Done():
					case <-releaseBlocked:
					}
					return
				}
				ack, _ := json.Marshal(map[string]any{"id": id, "result": map[string]string{"type": "stream_started"}})
				_ = emit(ack)
				<-ctx.Done()
			},
		}
	})

	b := d.Board()
	if _, err := d.OpenAgentView(AgentTarget{MachineID: b.MachineID, Session: b.Session, PaneID: "w1:p1"}, "view"); err != nil {
		t.Fatal(err)
	}

	startErr := make(chan error, 1)
	go func() {
		startErr <- d.StartTerminal("view", "s-hung")
	}()

	select {
	case <-streamEntered:
	case <-time.After(2 * time.Second):
		t.Fatal("StartTerminal never reached pane.stream handler")
	}

	stopDone := make(chan struct{})
	go func() {
		d.StopTerminal("view", "s-hung")
		close(stopDone)
	}()

	select {
	case <-stopDone:
	case <-time.After(500 * time.Millisecond):
		t.Fatal("StopTerminal blocked while StartTerminal awaited initial pane.stream ACK")
	}

	select {
	case err := <-startErr:
		if err == nil {
			t.Fatal("cancelled StartTerminal unexpectedly succeeded")
		}
	case <-time.After(500 * time.Millisecond):
		t.Fatal("StartTerminal did not abort promptly after StopTerminal cancelled it")
	}

	// Replacement StartTerminal on the same view must now succeed cleanly.
	if err := d.StartTerminal("view", "s-replacement"); err != nil {
		t.Fatalf("replacement StartTerminal after cancelling hung open failed: %v", err)
	}
	defer d.StopTerminal("view", "s-replacement")
}

// Post-merge #986 F3 (#987): a late canceled StartTerminal must not disown a replacement
// started with the same streamID, and duplicate concurrent starts with the same streamID join.
func TestStartTerminalCanceledOpenCannotDisownSameIDReplacement(t *testing.T) {
	var calls atomic.Int32
	firstEntered := make(chan struct{}, 1)
	releaseFirst := make(chan struct{})
	defer close(releaseFirst)

	d, _ := federatedDesk(t, func(s *fakeherdr.Server) {
		inner := s.Handle
		s.Handle = func(method string, raw json.RawMessage) (any, *fakeherdr.APIError) {
			if method == "pane.send_text" {
				return map[string]string{"type": "ok"}, nil
			}
			return inner(method, raw)
		}
		s.Streams = map[string]fakeherdr.StreamFunc{
			"pane.stream": func(ctx context.Context, id string, _ json.RawMessage, emit func([]byte) error) {
				if calls.Add(1) == 1 {
					select {
					case firstEntered <- struct{}{}:
					default:
					}
					<-releaseFirst
					return
				}
				ack, _ := json.Marshal(map[string]any{"id": id, "result": map[string]string{"type": "stream_started"}})
				_ = emit(ack)
				<-ctx.Done()
			},
		}
	})

	b := d.Board()
	if _, err := d.OpenAgentView(AgentTarget{MachineID: b.MachineID, Session: b.Session, PaneID: "w1:p1"}, "view"); err != nil {
		t.Fatal(err)
	}

	firstDone := make(chan error, 1)
	go func() { firstDone <- d.StartTerminal("view", "same-id") }()
	select {
	case <-firstEntered:
	case <-time.After(2 * time.Second):
		t.Fatal("first StartTerminal never reached pane.stream")
	}

	// Stop cancels first open, then replacement immediately starts with the SAME streamID while first is still unwinding.
	d.StopTerminal("view", "same-id")
	if err := d.StartTerminal("view", "same-id"); err != nil {
		t.Fatalf("replacement StartTerminal with same ID failed: %v", err)
	}
	defer d.StopTerminal("view", "same-id")

	// Let canceled first StartTerminal finish unwinding; it must NOT clear replacement ownership.
	releaseFirst <- struct{}{}
	select {
	case <-firstDone:
	case <-time.After(2 * time.Second):
		t.Fatal("first StartTerminal did not finish")
	}

	// Duplicate StartTerminal with same ID succeeds, and TerminalInput stays connected.
	if err := d.StartTerminal("view", "same-id"); err != nil {
		t.Fatalf("duplicate StartTerminal on live stream failed: %v", err)
	}
	if err := d.TerminalInput(context.Background(), "view", "same-id", "ok"); err != nil {
		t.Fatalf("TerminalInput after canceled old open unwound failed: %v", err)
	}
}

type blockingOpenStreamTransport struct {
	entered   chan struct{}
	release   chan struct{}
	retErr    error
	openCalls atomic.Int32
}

func (b *blockingOpenStreamTransport) Call(context.Context, string, any, any) error {
	return context.Canceled
}

func (b *blockingOpenStreamTransport) OpenStream(context.Context, string, any) (engine.Stream, error) {
	b.openCalls.Add(1)
	select {
	case b.entered <- struct{}{}:
	default:
	}
	<-b.release
	if b.retErr != nil {
		return nil, b.retErr
	}
	return nil, context.Canceled
}

func (b *blockingOpenStreamTransport) Done() <-chan struct{} { return nil }

// Post-merge #988 F3 (#990): a duplicate StartTerminal joined onto an in-flight opening must
// return promptly when StopTerminal cancels that opening, even if the original transport call is still stalled.
func TestJoinedStartTerminalReturnsPromptlyWhenStopped(t *testing.T) {
	d, _ := federatedDesk(t, nil)
	b := d.Board()
	if _, err := d.OpenAgentView(AgentTarget{MachineID: b.MachineID, Session: b.Session, PaneID: "w1:p1"}, "view"); err != nil {
		t.Fatal(err)
	}
	v, err := d.agentView("view")
	if err != nil {
		t.Fatal(err)
	}

	synctest.Test(t, func(t *testing.T) {
		tr := &blockingOpenStreamTransport{
			entered: make(chan struct{}, 1),
			release: make(chan struct{}),
		}
		viewCtx, viewCancel := context.WithCancel(context.Background())
		defer viewCancel()
		v.mu.Lock()
		origCtx := v.ctx
		v.ctx = viewCtx
		v.client = engine.New(tr)
		v.mu.Unlock()
		defer func() {
			v.mu.Lock()
			v.ctx = origCtx
			v.mu.Unlock()
		}()

		firstDone := make(chan error, 1)
		go func() { firstDone <- d.StartTerminal("view", "join-id") }()
		<-tr.entered

		joinedDone := make(chan error, 1)
		go func() { joinedDone <- d.StartTerminal("view", "join-id") }()
		// Wait until both goroutines are durably blocked (first in OpenStream, duplicate on the join).
		synctest.Wait()

		d.StopTerminal("view", "join-id")
		synctest.Wait()

		select {
		case err := <-joinedDone:
			if err == nil {
				t.Fatal("joined StartTerminal unexpectedly succeeded after StopTerminal")
			}
		default:
			t.Fatal("joined StartTerminal stayed blocked after StopTerminal cancelled opening")
		}
		if got := tr.openCalls.Load(); got != 1 {
			t.Fatalf("OpenStream calls = %d, want 1", got)
		}
		close(tr.release)
		<-firstDone
	})
}

// Post-merge #991 F2 (#992) + #993 F4: when a StartTerminal open fails with a transport refusal (no StopTerminal),
// a joined duplicate StartTerminal must receive that real refusal error rather than context.Canceled,
// verified deterministically with testing/synctest and a single OpenStream call assertion.
func TestJoinedStartTerminalReceivesRealTransportRefusalError(t *testing.T) {
	wantErr := context.DeadlineExceeded // distinct sentinel error != context.Canceled
	d, _ := federatedDesk(t, nil)
	b := d.Board()
	if _, err := d.OpenAgentView(AgentTarget{MachineID: b.MachineID, Session: b.Session, PaneID: "w1:p1"}, "view"); err != nil {
		t.Fatal(err)
	}
	v, err := d.agentView("view")
	if err != nil {
		t.Fatal(err)
	}

	synctest.Test(t, func(t *testing.T) {
		tr := &blockingOpenStreamTransport{
			entered: make(chan struct{}, 1),
			release: make(chan struct{}),
			retErr:  wantErr,
		}
		viewCtx, viewCancel := context.WithCancel(context.Background())
		defer viewCancel()
		v.mu.Lock()
		origCtx := v.ctx
		v.ctx = viewCtx
		v.client = engine.New(tr)
		v.mu.Unlock()
		defer func() {
			v.mu.Lock()
			v.ctx = origCtx
			v.mu.Unlock()
		}()

		firstDone := make(chan error, 1)
		go func() { firstDone <- d.StartTerminal("view", "err-id") }()
		<-tr.entered

		joinedDone := make(chan error, 1)
		go func() { joinedDone <- d.StartTerminal("view", "err-id") }()
		// Deterministically wait until the duplicate has entered the join select.
		synctest.Wait()

		// Release transport with the real refusal error (NO StopTerminal call).
		close(tr.release)
		if got := <-firstDone; got != wantErr {
			t.Fatalf("first StartTerminal err = %v, want %v", got, wantErr)
		}
		if got := <-joinedDone; got != wantErr {
			t.Fatalf("joined StartTerminal err = %v, want %v", got, wantErr)
		}
		if got := tr.openCalls.Load(); got != 1 {
			t.Fatalf("OpenStream calls = %d, want 1", got)
		}
	})
}

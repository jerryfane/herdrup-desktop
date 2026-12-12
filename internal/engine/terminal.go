package engine

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/jerryfane/herdrup-desktop/internal/bridge"
	"github.com/jerryfane/herdrup-desktop/internal/herdrapi"
)

const (
	defaultPaneInputAckTimeout  = 5 * time.Second
	defaultPaneInputReopenDelay = 2 * time.Second
	defaultPaneInputReopenMax   = 30 * time.Second
)

var (
	paneInputAckTimeout  = defaultPaneInputAckTimeout
	paneInputReopenDelay = defaultPaneInputReopenDelay
	paneInputReopenMax   = defaultPaneInputReopenMax
	errInputAckTimeout   = errors.New("input delivery unconfirmed: timed out waiting for acknowledgement")
	errInputStreamClosed = errors.New("input delivery unconfirmed: input stream closed")
)

func (c *Client) PaneSendText(ctx context.Context, pane, text string) error {
	_, err := c.do(ctx, "pane.send_text", herdrapi.PaneSendTextParams{PaneID: pane, Text: text, InputSource: c.inputSource()})
	return err
}

// PaneSendBracketedText writes text as one bracketed paste
// (pane.send_bracketed_text, herdr #517), so a line break in it does not
// run the text before it. It is one ordinary call: a herdr without the
// method refuses it (*ErrUnsupported when its pong says so or it answers
// unknown_method or an unknown variant, else invalid_request), and one
// whose pane's program has bracketed paste off answers
// bracketed_paste_unavailable; either way nothing was written.
func (c *Client) PaneSendBracketedText(ctx context.Context, pane, text string) error {
	_, err := c.do(ctx, "pane.send_bracketed_text", herdrapi.PaneSendBracketedTextParams{PaneID: pane, Text: text, InputSource: c.inputSource()})
	return err
}

func (c *Client) PaneSize(ctx context.Context, p herdrapi.PaneSetPtySizeParams) error {
	_, err := c.do(ctx, "pane.set_pty_size", p)
	return err
}

// PaneInput is bound to one pane and session. When pane.input.stream is open,
// Send writes frames without blocking on per-keystroke acknowledgements while a
// background reader tracks ACKs and tears down stalled or broken streams. Bytes
// already attempted on a broken duplex stream are NEVER replayed via
// pane.send_text (returning an explicit delivery-uncertain error instead); only
// subsequent input with no open duplex session falls back to pane.send_text
// while pane.input.stream reopens in the background with bounded backoff.
// Negative ACKs and ACK timeouts surface via the onError callback passed at
// construction without replaying. Only Close permanently ends a PaneInput.
type PaneInput struct {
	c            *Client
	pane         string
	parentCtx    context.Context
	lifeCtx      context.Context
	lifeCancel   context.CancelFunc
	ackTimeout   time.Duration
	onInputError func(error)
	readyCh      chan struct{}
	readyOnce    sync.Once

	sendMu sync.Mutex

	stateMu           sync.Mutex
	session           *paneInputSession
	brokenErr         error
	fallbackInFlight  bool
	closed            bool
	reopening         bool
	streamUnsupported bool
	reopenBackoff     time.Duration
	nextReopenAt      time.Time
	reopenTimer       *time.Timer
	reopenTimerGen    uint64
}

func newPaneInput(ctx context.Context, c *Client, pane string, onError func(error)) *PaneInput {
	if ctx == nil {
		ctx = context.Background()
	}
	lifeCtx, lifeCancel := context.WithCancel(ctx)
	return &PaneInput{
		c:            c,
		pane:         pane,
		parentCtx:    ctx,
		lifeCtx:      lifeCtx,
		lifeCancel:   lifeCancel,
		ackTimeout:   paneInputAckTimeout,
		onInputError: onError,
		readyCh:      make(chan struct{}),
	}
}

// StreamReady returns a channel closed once the initial duplex input stream has
// been installed.
func (p *PaneInput) StreamReady() <-chan struct{} {
	return p.readyCh
}

func (c *Client) OpenPaneInput(ctx context.Context, pane string, onError func(error)) *PaneInput {
	p := newPaneInput(ctx, c, pane, onError)
	if p.tryOpenStream(p.lifeCtx) == streamOpenUnsupported {
		p.stateMu.Lock()
		p.streamUnsupported = true
		p.stateMu.Unlock()
	}
	return p
}

// OpenPaneInputAsync returns a usable PaneInput immediately and opens
// pane.input.stream in the background so StartTerminal never blocks on it.
// Keystrokes sent before the stream finishes opening fall back to
// pane.send_text in strict order.
func (c *Client) OpenPaneInputAsync(ctx context.Context, pane string, onError func(error)) *PaneInput {
	p := newPaneInput(ctx, c, pane, onError)
	p.openAsync()
	return p
}

func (p *PaneInput) canOpenStream() bool {
	if p.c == nil || strings.Contains(p.pane, "/") {
		return false
	}
	_, ok := p.c.t.(Duplexer)
	return ok
}

func (p *PaneInput) bumpReopenBackoffLocked() {
	if p.reopenBackoff == 0 {
		p.reopenBackoff = paneInputReopenDelay
	} else {
		p.reopenBackoff = min(p.reopenBackoff*2, paneInputReopenMax)
	}
	p.nextReopenAt = time.Now().Add(p.reopenBackoff)
}

type streamOpenResult int

const (
	streamOpenInstalled streamOpenResult = iota
	streamOpenSkipped
	streamOpenTransient
	streamOpenUnsupported
	streamOpenCanceled
)

func (p *PaneInput) stopReopenTimerLocked() {
	p.reopenTimerGen++
	if p.reopenTimer != nil {
		p.reopenTimer.Stop()
		p.reopenTimer = nil
	}
}

func (p *PaneInput) scheduleReopenLocked() {
	if !p.canOpenStream() || p.closed || p.session != nil || p.reopening || p.streamUnsupported || p.lifeCtx.Err() != nil {
		return
	}
	delay := time.Until(p.nextReopenAt)
	if delay < 0 {
		delay = 0
	}
	p.stopReopenTimerLocked()
	gen := p.reopenTimerGen
	p.reopenTimer = time.AfterFunc(delay, func() {
		p.onReopenTimer(gen)
	})
}

func (p *PaneInput) onReopenTimer(gen uint64) {
	p.stateMu.Lock()
	if p.closed || p.session != nil || p.reopening || p.streamUnsupported || p.reopenTimerGen != gen || p.lifeCtx.Err() != nil {
		p.stateMu.Unlock()
		return
	}
	p.reopenTimer = nil
	if time.Now().Before(p.nextReopenAt) {
		p.scheduleReopenLocked()
		p.stateMu.Unlock()
		return
	}
	p.startOpenLocked()
	p.stateMu.Unlock()
}

func (p *PaneInput) startOpenLocked() {
	p.reopening = true
	p.stopReopenTimerLocked()
	go func() {
		res := p.tryOpenStream(p.lifeCtx)
		p.stateMu.Lock()
		p.reopening = false
		switch res {
		case streamOpenUnsupported:
			p.streamUnsupported = true
		case streamOpenTransient:
			if !p.closed && p.session == nil && p.lifeCtx.Err() == nil {
				p.bumpReopenBackoffLocked()
				if p.brokenErr != nil {
					p.scheduleReopenLocked()
				}
			}
		}
		p.stateMu.Unlock()
	}()
}

func (p *PaneInput) latchBrokenErrLocked(err error) {
	if err == nil || p.session != nil {
		return
	}
	if p.brokenErr == nil {
		p.brokenErr = err
	}
	if !p.closed && p.lifeCtx.Err() == nil && p.reopenTimer == nil && !p.reopening {
		p.scheduleReopenLocked()
	}
}

func (p *PaneInput) openAsync() {
	if !p.canOpenStream() {
		return
	}
	p.stateMu.Lock()
	if p.closed || p.session != nil || p.reopening || p.streamUnsupported || p.lifeCtx.Err() != nil || time.Now().Before(p.nextReopenAt) {
		p.stateMu.Unlock()
		return
	}
	p.startOpenLocked()
	p.stateMu.Unlock()
}

func (p *PaneInput) tryOpenStream(ctx context.Context) streamOpenResult {
	if !p.canOpenStream() {
		return streamOpenUnsupported
	}
	if ctx.Err() != nil {
		return streamOpenCanceled
	}
	dx := p.c.t.(Duplexer)
	pong, err := p.c.probe(ctx)
	if err != nil {
		if ctx.Err() != nil {
			return streamOpenCanceled
		}
		var unsupported *ErrUnsupported
		if errors.As(err, &unsupported) {
			return streamOpenUnsupported
		}
		return streamOpenTransient
	}
	if pong.Capabilities == nil || !pong.Capabilities.PaneInputStream {
		return streamOpenUnsupported
	}
	opening, cancel := context.WithCancel(ctx)
	timer := time.AfterFunc(10*time.Second, cancel)
	d, err := dx.OpenDuplex(opening)
	if err != nil {
		timer.Stop()
		cancel()
		if ctx.Err() != nil {
			return streamOpenCanceled
		}
		var unsupported *ErrUnsupported
		if errors.As(err, &unsupported) {
			return streamOpenUnsupported
		}
		return streamOpenTransient
	}
	// herdr's schema does not list pane.input.stream's open params (herdr
	// src/api/schema/panes.rs PaneInputStreamParams at bbfb1b3); the stream's
	// input_source applies to every frame written on it.
	params := struct {
		PaneID      string                `json:"pane_id"`
		InputSource *herdrapi.InputSource `json:"input_source,omitempty"`
	}{p.pane, p.c.inputSource()}
	line, _ := json.Marshal(map[string]any{"id": "desktop:input", "method": "pane.input.stream", "params": params})
	var unsupported bool
	err = d.WriteLine(line)
	if err == nil {
		var ack []byte
		ack, err = d.Next()
		if err == nil {
			var r struct {
				Result struct {
					Type string `json:"type"`
				} `json:"result"`
				Error *bridge.APIError `json:"error"`
			}
			if json.Unmarshal(ack, &r) != nil {
				err = errors.New("input stream refused")
			} else if r.Error != nil {
				unsupported = isUnknownMethod(r.Error, "pane.input.stream")
				err = r.Error
			} else if r.Result.Type != "ok" {
				err = errors.New("input stream refused")
			}
		}
	}
	if !timer.Stop() || err != nil {
		cancel()
		_ = d.Close()
		if unsupported {
			return streamOpenUnsupported
		}
		if ctx.Err() != nil {
			return streamOpenCanceled
		}
		return streamOpenTransient
	}
	if p.installStream(&inputDuplex{Duplex: d, cancel: cancel}) {
		return streamOpenInstalled
	}
	return streamOpenSkipped
}

func (p *PaneInput) installStream(d Duplex) bool {
	p.stateMu.Lock()
	if p.closed || p.session != nil {
		p.stateMu.Unlock()
		_ = d.Close()
		return false
	}
	p.stopReopenTimerLocked()
	timeout := p.ackTimeout
	if timeout <= 0 {
		timeout = paneInputAckTimeout
	}
	s := newPaneInputSession(d, timeout, p.onSessionBroken, p.onSessionAck)
	p.session = s
	p.brokenErr = nil
	p.stateMu.Unlock()
	go s.readAcks()
	p.readyOnce.Do(func() { close(p.readyCh) })
	return true
}

func (p *PaneInput) onSessionBroken(s *paneInputSession, err error) {
	latchErr := err
	if latchErr == nil {
		latchErr = s.unconfirmedError()
	}
	p.stateMu.Lock()
	closed := p.closed
	// A stream torn down by the caller's cancellation can report EOF before
	// that cancellation has propagated to lifeCtx: a parent closes its Done
	// channel before it cancels its children (#1075).
	canceled := p.lifeCtx.Err() != nil || p.parentCtx.Err() != nil
	if p.session == s {
		p.session = nil
		if latchErr != nil && p.brokenErr == nil {
			p.brokenErr = latchErr
		}
		if !closed && !canceled {
			p.bumpReopenBackoffLocked()
			p.scheduleReopenLocked()
		}
	}
	p.stateMu.Unlock()
	if !closed && !canceled && err != nil && p.onInputError != nil {
		p.onInputError(err)
	}
}

func (p *PaneInput) onSessionAck(s *paneInputSession) {
	p.stateMu.Lock()
	if p.session == s {
		p.reopenBackoff = 0
		p.nextReopenAt = time.Time{}
	}
	p.stateMu.Unlock()
}

type inputDuplex struct {
	Duplex
	cancel context.CancelFunc
}

func (d *inputDuplex) Close() error { d.cancel(); return d.Duplex.Close() }

type paneInputSession struct {
	stream     Duplex
	ackTimeout time.Duration
	onBroken   func(*paneInputSession, error)
	onAck      func(*paneInputSession)

	mu          sync.Mutex
	seq         uint64
	lastSent    uint64
	lastAcked   uint64
	flushWaiter chan struct{}
	timer       *time.Timer
	timerGen    uint64
	closed      bool
	failed      bool
	failErr     error
}

func newPaneInputSession(stream Duplex, ackTimeout time.Duration, onBroken func(*paneInputSession, error), onAck func(*paneInputSession)) *paneInputSession {
	return &paneInputSession{
		stream:     stream,
		ackTimeout: ackTimeout,
		onBroken:   onBroken,
		onAck:      onAck,
	}
}

func (s *paneInputSession) wakeFlusherLocked() {
	if s.flushWaiter != nil {
		close(s.flushWaiter)
		s.flushWaiter = nil
	}
}

func (s *paneInputSession) armTimerLocked() {
	if s.timer != nil {
		s.timer.Stop()
	}
	s.timerGen++
	gen := s.timerGen
	s.timer = time.AfterFunc(s.ackTimeout, func() { s.onStall(gen) })
}

func (s *paneInputSession) onStall(gen uint64) {
	s.mu.Lock()
	if s.closed || s.failed || s.timerGen != gen || s.lastAcked >= s.lastSent {
		s.mu.Unlock()
		return
	}
	onBroken, needClose := s.failLocked(errInputAckTimeout)
	s.mu.Unlock()
	if onBroken != nil {
		onBroken(s, errInputAckTimeout)
	}
	if needClose {
		_ = s.stream.Close()
	}
}

func (s *paneInputSession) write(ctx context.Context, part string) (attempted bool, err error) {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return false, errors.New("input stream closed")
	}
	s.seq++
	seq := s.seq
	if seq > s.lastSent {
		s.lastSent = seq
	}
	if s.timer == nil && s.lastAcked < s.lastSent {
		s.armTimerLocked()
	}
	s.mu.Unlock()

	frame, _ := json.Marshal(struct {
		Seq  uint64 `json:"seq"`
		Text string `json:"text"`
		Ack  bool   `json:"ack"`
	}{seq, part, true})
	stop := context.AfterFunc(ctx, func() { _ = s.close() })
	err = s.stream.WriteLine(frame)
	stop()
	return true, err
}

func (s *paneInputSession) readAcks() {
	for {
		line, err := s.stream.Next()
		if err != nil {
			s.mu.Lock()
			var failErr error
			if !s.closed && s.lastAcked < s.lastSent {
				failErr = fmt.Errorf("input delivery unconfirmed: %w", err)
			}
			onBroken, needClose := s.failLocked(failErr)
			s.mu.Unlock()
			if onBroken != nil {
				onBroken(s, failErr)
			}
			if needClose {
				_ = s.stream.Close()
			}
			return
		}
		var ack struct {
			Seq   uint64           `json:"seq"`
			OK    bool             `json:"ok"`
			Error *bridge.APIError `json:"error"`
		}
		if uerr := json.Unmarshal(line, &ack); uerr != nil {
			s.fail(fmt.Errorf("input stream protocol error: %w", uerr))
			return
		}
		if !ack.OK || ack.Error != nil {
			var rejErr error
			if ack.Error != nil {
				rejErr = ack.Error
			} else {
				rejErr = errors.New("terminal input rejected")
			}
			s.fail(rejErr)
			return
		}
		s.mu.Lock()
		if s.closed {
			s.mu.Unlock()
			return
		}
		if ack.Seq > s.lastAcked {
			s.lastAcked = ack.Seq
		}
		if s.lastAcked >= s.lastSent {
			if s.timer != nil {
				s.timer.Stop()
				s.timer = nil
				s.timerGen++
			}
			s.wakeFlusherLocked()
		} else if s.timer != nil {
			s.armTimerLocked()
		}
		s.mu.Unlock()
		if s.onAck != nil {
			s.onAck(s)
		}
	}
}

func (s *paneInputSession) unconfirmedError() error {
	s.mu.Lock()
	err := s.failErr
	s.mu.Unlock()
	return err
}

func (s *paneInputSession) failLocked(err error) (onBroken func(*paneInputSession, error), needClose bool) {
	if s.failed {
		return nil, false
	}
	s.failed = true
	if s.failErr == nil {
		if err != nil {
			s.failErr = err
		} else if s.lastAcked < s.lastSent {
			s.failErr = errInputStreamClosed
		}
	}
	needClose = !s.closed
	s.closed = true
	if s.timer != nil {
		s.timer.Stop()
		s.timer = nil
		s.timerGen++
	}
	s.wakeFlusherLocked()
	return s.onBroken, needClose
}

func (s *paneInputSession) fail(err error) {
	s.mu.Lock()
	onBroken, needClose := s.failLocked(err)
	s.mu.Unlock()
	if onBroken != nil {
		onBroken(s, err)
	}
	if needClose {
		_ = s.stream.Close()
	}
}

func (s *paneInputSession) close() error {
	s.mu.Lock()
	if s.failErr == nil && s.lastAcked < s.lastSent {
		s.failErr = errInputStreamClosed
	}
	unconfirmed := s.failErr
	if s.closed {
		s.mu.Unlock()
		return unconfirmed
	}
	s.closed = true
	if s.timer != nil {
		s.timer.Stop()
		s.timer = nil
		s.timerGen++
	}
	s.wakeFlusherLocked()
	s.mu.Unlock()
	_ = s.stream.Close()
	return unconfirmed
}

func (s *paneInputSession) flush(ctx context.Context) error {
	for {
		s.mu.Lock()
		if s.failErr != nil {
			err := s.failErr
			s.mu.Unlock()
			return err
		}
		if s.lastAcked >= s.lastSent {
			s.mu.Unlock()
			return nil
		}
		if s.closed {
			s.mu.Unlock()
			return errInputStreamClosed
		}
		ch := s.flushWaiter
		if ch == nil {
			ch = make(chan struct{})
			s.flushWaiter = ch
		}
		s.mu.Unlock()
		select {
		case <-ch:
		case <-ctx.Done():
			s.mu.Lock()
			if s.flushWaiter == ch {
				s.flushWaiter = nil
			}
			s.mu.Unlock()
			return ctx.Err()
		}
	}
}

// Flush waits for every in-flight pipelined pane.input.stream frame to be
// acknowledged before another pane write path (such as agent.prompt or
// streamless pane.send_text) mutates the same pane. Returns a latched delivery
// error if the prior duplex session broke with unacknowledged writes until a
// replacement healthy session is installed.
func (p *PaneInput) Flush(ctx context.Context) error {
	p.sendMu.Lock()
	defer p.sendMu.Unlock()
	p.stateMu.Lock()
	s := p.session
	brokenErr := p.brokenErr
	p.stateMu.Unlock()
	if s == nil {
		return brokenErr
	}
	return s.flush(ctx)
}

// CloseUnconfirmed permanently ends the PaneInput and returns any latched or
// in-flight unacknowledged write error (including un-ACKed pipelined frames
// or an in-flight fallback pane.send_text still outstanding at close time).
// Keeps s attached across s.close() so a concurrent Flush never observes
// session == nil && brokenErr == nil.
func (p *PaneInput) CloseUnconfirmed() error {
	p.stateMu.Lock()
	p.closed = true
	p.stopReopenTimerLocked()
	s := p.session
	fallbackActive := p.fallbackInFlight
	p.stateMu.Unlock()
	if p.lifeCancel != nil {
		p.lifeCancel()
	}
	var sessErr error
	if s != nil {
		sessErr = s.close()
	}
	p.stateMu.Lock()
	if p.brokenErr == nil {
		if sessErr != nil {
			p.brokenErr = sessErr
		} else if fallbackActive {
			p.brokenErr = errInputStreamClosed
		}
	}
	if p.session == s {
		p.session = nil
	}
	err := p.brokenErr
	p.stateMu.Unlock()
	return err
}

func (p *PaneInput) Close() {
	_ = p.CloseUnconfirmed()
}

func (p *PaneInput) Send(ctx context.Context, text string) error {
	if !utf8.ValidString(text) {
		return errors.New("terminal input is not UTF-8")
	}
	p.sendMu.Lock()
	defer p.sendMu.Unlock()

	p.stateMu.Lock()
	closed := p.closed
	p.stateMu.Unlock()
	if closed {
		return errors.New("terminal input closed")
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}

	callCtx := ctx
	if p.lifeCtx != nil {
		var cancel context.CancelFunc
		callCtx, cancel = context.WithCancel(ctx)
		stopLife := context.AfterFunc(p.lifeCtx, cancel)
		defer func() {
			stopLife()
			cancel()
		}()
	}

	usedStream := false
	usedFallback := false
	for len(text) > 0 {
		// At most 48 KiB even when every byte is JSON-escaped. Never split UTF-8.
		n := min(len(text), 8*1024)
		for n < len(text) && !utf8.RuneStart(text[n]) {
			n--
		}
		part := text[:n]
		text = text[n:]

		p.stateMu.Lock()
		if p.closed {
			if (usedStream || usedFallback) && p.brokenErr == nil {
				p.brokenErr = errInputStreamClosed
			}
			p.stateMu.Unlock()
			return errors.New("terminal input closed")
		}
		s := p.session
		p.stateMu.Unlock()

		if s != nil {
			attempted, err := s.write(callCtx, part)
			if err == nil {
				usedStream = true
				continue
			}
			var deliveryErr error
			if attempted || usedStream {
				cause := err
				if callCtx.Err() != nil {
					cause = callCtx.Err()
				}
				deliveryErr = fmt.Errorf("input delivery uncertain; not resent: %w", cause)
				// Latch before detaching s so CloseUnconfirmed never observes
				// session == nil && brokenErr == nil in the handoff gap.
				p.stateMu.Lock()
				if p.brokenErr == nil {
					p.brokenErr = deliveryErr
				}
				p.stateMu.Unlock()
			}
			s.fail(nil)
			if deliveryErr != nil {
				p.stateMu.Lock()
				p.latchBrokenErrLocked(deliveryErr)
				p.stateMu.Unlock()
				return deliveryErr
			}
			if callCtx.Err() != nil {
				return callCtx.Err()
			}
			// s was already closed before any bytes of this Send were written
			// to the duplex stream; fall through to pane.send_text.
		} else if usedStream {
			deliveryErr := errors.New("input delivery uncertain; not resent: input stream closed")
			p.stateMu.Lock()
			p.latchBrokenErrLocked(deliveryErr)
			p.stateMu.Unlock()
			return deliveryErr
		}

		p.openAsync()
		if p.c == nil {
			return errors.New("terminal input stream unavailable")
		}
		p.stateMu.Lock()
		if p.closed {
			if (usedStream || usedFallback) && p.brokenErr == nil {
				p.brokenErr = errInputStreamClosed
			}
			p.stateMu.Unlock()
			return errors.New("terminal input closed")
		}
		if callCtx.Err() != nil {
			if (usedStream || usedFallback) && p.brokenErr == nil {
				p.brokenErr = fmt.Errorf("input delivery unconfirmed: %w", callCtx.Err())
			}
			p.stateMu.Unlock()
			return callCtx.Err()
		}
		p.fallbackInFlight = true
		p.stateMu.Unlock()
		err := p.c.PaneSendText(callCtx, p.pane, part)
		p.stateMu.Lock()
		p.fallbackInFlight = false
		if err != nil && p.brokenErr == nil && (p.closed || p.lifeCtx.Err() != nil) {
			p.brokenErr = fmt.Errorf("input delivery unconfirmed: %w", err)
		}
		p.stateMu.Unlock()
		if err != nil {
			return err
		}
		usedFallback = true
	}
	return nil
}

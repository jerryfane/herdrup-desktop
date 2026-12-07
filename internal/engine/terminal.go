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
// Negative ACKs and ACK timeouts surface via SetOnError without replaying.
// Only Close permanently ends a PaneInput.
type PaneInput struct {
	c          *Client
	pane       string
	lifeCtx    context.Context
	lifeCancel context.CancelFunc
	ackTimeout time.Duration

	sendMu sync.Mutex

	stateMu          sync.Mutex
	session          *paneInputSession
	closed           bool
	reopening        bool
	reopenBackoff    time.Duration
	nextReopenAt     time.Time
	reopenTimer      *time.Timer
	onInputError     func(error)
	lastErr          error
	lastErrDelivered bool
}

func newPaneInput(ctx context.Context, c *Client, pane string) *PaneInput {
	if ctx == nil {
		ctx = context.Background()
	}
	lifeCtx, lifeCancel := context.WithCancel(ctx)
	return &PaneInput{
		c:          c,
		pane:       pane,
		lifeCtx:    lifeCtx,
		lifeCancel: lifeCancel,
		ackTimeout: paneInputAckTimeout,
	}
}

// SetOnError registers a callback notified when the background ACK reader
// receives a negative ACK or times out on unconfirmed frames.
func (p *PaneInput) SetOnError(fn func(error)) {
	p.stateMu.Lock()
	p.onInputError = fn
	var pending error
	if fn != nil && p.lastErr != nil && !p.lastErrDelivered && !p.closed {
		pending = p.lastErr
		p.lastErrDelivered = true
	}
	p.stateMu.Unlock()
	if pending != nil {
		fn(pending)
	}
}

// LastError returns the most recent asynchronous input error observed by the
// background ACK reader or stall watchdog.
func (p *PaneInput) LastError() error {
	p.stateMu.Lock()
	defer p.stateMu.Unlock()
	return p.lastErr
}

func (c *Client) OpenPaneInput(ctx context.Context, pane string) *PaneInput {
	p := newPaneInput(ctx, c, pane)
	p.tryOpenStream(p.lifeCtx)
	return p
}

// OpenPaneInputAsync returns a usable PaneInput immediately and opens
// pane.input.stream in the background so StartTerminal never blocks on it.
// Keystrokes sent before the stream finishes opening fall back to
// pane.send_text in strict order.
func (c *Client) OpenPaneInputAsync(ctx context.Context, pane string) *PaneInput {
	p := newPaneInput(ctx, c, pane)
	p.startOpenAsync(false)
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

func (p *PaneInput) stopReopenTimerLocked() {
	if p.reopenTimer != nil {
		p.reopenTimer.Stop()
		p.reopenTimer = nil
	}
}

func (p *PaneInput) scheduleReopenLocked() {
	if !p.canOpenStream() || p.closed || p.session != nil || p.reopening {
		return
	}
	delay := time.Until(p.nextReopenAt)
	if delay < 0 {
		delay = 0
	}
	p.stopReopenTimerLocked()
	p.reopenTimer = time.AfterFunc(delay, func() {
		p.startOpenAsync(true)
	})
}

func (p *PaneInput) startOpenAsync(respectBackoff bool) {
	if !p.canOpenStream() {
		return
	}
	now := time.Now()
	p.stateMu.Lock()
	if p.closed || p.session != nil || p.reopening || (respectBackoff && now.Before(p.nextReopenAt)) {
		p.stateMu.Unlock()
		return
	}
	p.reopening = true
	p.stopReopenTimerLocked()
	p.stateMu.Unlock()
	go func() {
		opened := p.tryOpenStream(p.lifeCtx)
		p.stateMu.Lock()
		p.reopening = false
		if !opened && !p.closed && p.session == nil {
			p.bumpReopenBackoffLocked()
		}
		p.stateMu.Unlock()
	}()
}

func (p *PaneInput) tryOpenStream(ctx context.Context) bool {
	if !p.canOpenStream() || ctx.Err() != nil {
		return false
	}
	dx := p.c.t.(Duplexer)
	pong, err := p.c.probe(ctx)
	if err != nil || pong.Capabilities == nil || !pong.Capabilities.PaneInputStream {
		return false
	}
	opening, cancel := context.WithCancel(ctx)
	timer := time.AfterFunc(10*time.Second, cancel)
	d, err := dx.OpenDuplex(opening)
	if err != nil {
		timer.Stop()
		cancel()
		return false
	}
	// herdr's schema does not list pane.input.stream's open params (herdr
	// src/api/schema/panes.rs PaneInputStreamParams at bbfb1b3); the stream's
	// input_source applies to every frame written on it.
	params := struct {
		PaneID      string                `json:"pane_id"`
		InputSource *herdrapi.InputSource `json:"input_source,omitempty"`
	}{p.pane, p.c.inputSource()}
	line, _ := json.Marshal(map[string]any{"id": "desktop:input", "method": "pane.input.stream", "params": params})
	err = d.WriteLine(line)
	if err == nil {
		var ack []byte
		ack, err = d.Next()
		if err == nil {
			var r struct {
				Result struct {
					Type string `json:"type"`
				} `json:"result"`
			}
			if json.Unmarshal(ack, &r) != nil || r.Result.Type != "ok" {
				err = errors.New("input stream refused")
			}
		}
	}
	if !timer.Stop() || err != nil {
		cancel()
		_ = d.Close()
		return false
	}
	return p.installStream(&inputDuplex{Duplex: d, cancel: cancel})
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
	p.stateMu.Unlock()
	go s.readAcks()
	return true
}

func (p *PaneInput) onSessionBroken(s *paneInputSession, err error) {
	p.stateMu.Lock()
	closed := p.closed
	var cb func(error)
	if p.session == s {
		p.session = nil
		if !closed {
			p.bumpReopenBackoffLocked()
			p.scheduleReopenLocked()
		}
	}
	if !closed && err != nil {
		p.lastErr = err
		if p.onInputError != nil {
			cb = p.onInputError
			p.lastErrDelivered = true
		} else {
			p.lastErrDelivered = false
		}
	}
	p.stateMu.Unlock()
	if cb != nil {
		cb(err)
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

func (p *PaneInput) maybeReopenAsync() {
	p.startOpenAsync(true)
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

	mu         sync.Mutex
	seq        uint64
	lastSent   uint64
	lastAcked  uint64
	timer      *time.Timer
	timerGen   uint64
	closed     bool
	brokenOnce sync.Once
}

func newPaneInputSession(stream Duplex, ackTimeout time.Duration, onBroken func(*paneInputSession, error), onAck func(*paneInputSession)) *paneInputSession {
	return &paneInputSession{
		stream:     stream,
		ackTimeout: ackTimeout,
		onBroken:   onBroken,
		onAck:      onAck,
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
	if s.closed || s.timerGen != gen || s.lastAcked >= s.lastSent {
		s.mu.Unlock()
		return
	}
	s.timer = nil
	s.mu.Unlock()
	s.fail(errors.New("input delivery unconfirmed: timed out waiting for acknowledgement"))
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
	stop := context.AfterFunc(ctx, func() { s.close() })
	err = s.stream.WriteLine(frame)
	stop()
	return true, err
}

func (s *paneInputSession) readAcks() {
	for {
		line, err := s.stream.Next()
		if err != nil {
			s.mu.Lock()
			unconfirmed := !s.closed && s.lastAcked < s.lastSent
			s.mu.Unlock()
			if unconfirmed {
				s.fail(fmt.Errorf("input delivery unconfirmed: %w", err))
			} else {
				s.fail(nil)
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
		} else if s.timer != nil {
			s.armTimerLocked()
		}
		s.mu.Unlock()
		if s.onAck != nil {
			s.onAck(s)
		}
	}
}

func (s *paneInputSession) fail(err error) {
	s.close()
	s.brokenOnce.Do(func() {
		if s.onBroken != nil {
			s.onBroken(s, err)
		}
	})
}

func (s *paneInputSession) close() {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	s.closed = true
	if s.timer != nil {
		s.timer.Stop()
		s.timer = nil
		s.timerGen++
	}
	s.mu.Unlock()
	_ = s.stream.Close()
}

func (p *PaneInput) Close() {
	p.stateMu.Lock()
	p.closed = true
	p.stopReopenTimerLocked()
	s := p.session
	p.session = nil
	p.stateMu.Unlock()
	if p.lifeCancel != nil {
		p.lifeCancel()
	}
	if s != nil {
		s.close()
	}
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
			s.fail(nil)
			if attempted || usedStream {
				cause := err
				if callCtx.Err() != nil {
					cause = callCtx.Err()
				}
				return fmt.Errorf("input delivery uncertain; not resent: %w", cause)
			}
			if callCtx.Err() != nil {
				return callCtx.Err()
			}
			// s was already closed before any bytes of this Send were written
			// to the duplex stream; fall through to pane.send_text.
		} else if usedStream {
			return errors.New("input delivery uncertain; not resent: input stream closed")
		}

		p.maybeReopenAsync()
		if p.c == nil {
			return errors.New("terminal input stream unavailable")
		}
		if err := p.c.PaneSendText(callCtx, p.pane, part); err != nil {
			return err
		}
	}
	return nil
}

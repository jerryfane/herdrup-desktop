package engine

import (
	"context"
	"encoding/json"
	"errors"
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
// background reader tracks ACKs and tears down stalled or broken streams. A
// broken stream never permanently bricks PaneInput: subsequent input falls back
// to pane.send_text and transparently reopens pane.input.stream with bounded
// backoff. Only Close permanently ends a PaneInput.
type PaneInput struct {
	c          *Client
	pane       string
	lifeCtx    context.Context
	lifeCancel context.CancelFunc
	ackTimeout time.Duration

	sendMu sync.Mutex

	stateMu       sync.Mutex
	session       *paneInputSession
	closed        bool
	reopening     bool
	reopenBackoff time.Duration
	nextReopenAt  time.Time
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
	if p.canOpenStream() {
		p.stateMu.Lock()
		p.reopening = true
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

func (p *PaneInput) onSessionBroken(s *paneInputSession) {
	p.stateMu.Lock()
	if p.session == s {
		p.session = nil
		p.bumpReopenBackoffLocked()
	}
	p.stateMu.Unlock()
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
	if !p.canOpenStream() {
		return
	}
	now := time.Now()
	p.stateMu.Lock()
	if p.closed || p.session != nil || p.reopening || now.Before(p.nextReopenAt) {
		p.stateMu.Unlock()
		return
	}
	p.reopening = true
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

type inputDuplex struct {
	Duplex
	cancel context.CancelFunc
}

func (d *inputDuplex) Close() error { d.cancel(); return d.Duplex.Close() }

type paneInputSession struct {
	stream     Duplex
	ackTimeout time.Duration
	onBroken   func(*paneInputSession)
	onAck      func(*paneInputSession)

	mu        sync.Mutex
	seq       uint64
	lastSent  uint64
	lastAcked uint64
	timer     *time.Timer
	timerGen  uint64
	closed    bool
}

func newPaneInputSession(stream Duplex, ackTimeout time.Duration, onBroken, onAck func(*paneInputSession)) *paneInputSession {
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
	s.fail()
}

func (s *paneInputSession) write(ctx context.Context, part string) error {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return errors.New("input stream closed")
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
	err := s.stream.WriteLine(frame)
	stop()
	return err
}

func (s *paneInputSession) readAcks() {
	for {
		line, err := s.stream.Next()
		if err != nil {
			s.fail()
			return
		}
		var ack struct {
			Seq   uint64           `json:"seq"`
			OK    bool             `json:"ok"`
			Error *bridge.APIError `json:"error"`
		}
		if json.Unmarshal(line, &ack) != nil || !ack.OK || ack.Error != nil {
			s.fail()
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

func (s *paneInputSession) fail() {
	s.close()
	if s.onBroken != nil {
		s.onBroken(s)
	}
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
			err := s.write(callCtx, part)
			if err == nil {
				continue
			}
			s.fail()
			if callCtx.Err() != nil {
				return callCtx.Err()
			}
			if p.c == nil {
				return err
			}
			if fbErr := p.c.PaneSendText(callCtx, p.pane, part); fbErr != nil {
				return fbErr
			}
			continue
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

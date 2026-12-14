package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os/exec"
	"path/filepath"
	"runtime"
	"sync"
	"time"

	"github.com/egoist/mygo"
)

// dictationFinishWait bounds how long Finish waits for the helper to
// transcribe the speech it captured before the stop.
const dictationFinishWait = 1500 * time.Millisecond

type DictationEvent struct {
	Token string   `json:"token"`
	State string   `json:"state"`
	Text  *string  `json:"text,omitempty"`
	Level *float64 `json:"level,omitempty"`
	Error string   `json:"error,omitempty"`
}

var DictationChanged = mygo.NewEvent[DictationEvent]("dictation:changed")

// DictationResult is what a finished dictation heard.
type DictationResult struct {
	// Text is the final transcript, or the last partial one when the helper
	// did not finish in time.
	Text string `json:"text"`
	// Final: the helper transcribed everything captured before the stop.
	Final bool `json:"final"`
}

type dictationSession struct {
	token   string
	cancel  context.CancelFunc
	control io.WriteCloser
	done    chan struct{}
	// result is written by listen and read once done is closed.
	result DictationResult
}

// Dictation runs one bundled, offline-only microphone recognizer. It has no
// provider selection, URL, API key, network client or cloud fallback.
type Dictation struct {
	mu     sync.Mutex
	active *dictationSession
}

func (d *Dictation) Start(token, locale string) error {
	if token == "" || len(token) > 128 {
		return errors.New("invalid dictation identity")
	}
	resources, err := mygo.App.Path(mygo.PathResources)
	if err != nil {
		return err
	}
	executable := "herdrup-speech"
	if runtime.GOOS == "windows" {
		executable += ".exe"
	}
	return d.launch(token, filepath.Join(resources, executable), filepath.Join(resources, "ggml-tiny.bin"), locale)
}

// launch starts the speech helper at path with args for token.
func (d *Dictation) launch(token, path string, args ...string) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.active != nil {
		return errors.New("dictation is already active")
	}
	ctx, cancel := context.WithCancel(context.Background())
	cmd := exec.CommandContext(ctx, path, args...)
	// The helper's stderr is model diagnostics; all actionable errors arrive as
	// structured events. Never retain audio or recognized text in a diagnostic log.
	cmd.Stderr = io.Discard
	output, err := cmd.StdoutPipe()
	if err != nil {
		cancel()
		return err
	}
	control, err := cmd.StdinPipe()
	if err != nil {
		cancel()
		return err
	}
	if err := cmd.Start(); err != nil {
		cancel()
		control.Close()
		return fmt.Errorf("on-device dictation could not start; reinstall herdrup to restore its speech engine: %w", err)
	}
	session := &dictationSession{token: token, cancel: cancel, control: control, done: make(chan struct{})}
	d.active = session
	go d.listen(ctx, session, cmd, output)
	return nil
}

func (d *Dictation) listen(ctx context.Context, session *dictationSession, cmd *exec.Cmd, output io.Reader) {
	scanner := bufio.NewScanner(output)
	scanner.Buffer(make([]byte, 64*1024), 16*1024*1024)
	reportedError := false
	for scanner.Scan() {
		var event DictationEvent
		if err := json.Unmarshal(scanner.Bytes(), &event); err != nil {
			DictationChanged.Broadcast(DictationEvent{Token: session.token, State: "error", Error: "The offline speech engine returned an invalid response."})
			reportedError = true
			session.cancel()
			break
		}
		if ctx.Err() != nil {
			break
		}
		event.Token = session.token
		if event.Text != nil {
			session.result.Text = *event.Text
		}
		if event.State == "final" {
			session.result.Final = true
		}
		DictationChanged.Broadcast(event)
		if event.State == "error" {
			reportedError = true
			session.cancel()
			break
		}
	}
	scanErr := scanner.Err()
	err := cmd.Wait()
	session.control.Close()
	if ctx.Err() == nil && !reportedError && (err != nil || scanErr != nil) {
		DictationChanged.Broadcast(DictationEvent{Token: session.token, State: "error", Error: "On-device dictation stopped unexpectedly. Tap the microphone to try again."})
	}
	session.cancel()
	d.mu.Lock()
	if d.active == session {
		d.active = nil
	}
	d.mu.Unlock()
	close(session.done)
	DictationChanged.Broadcast(DictationEvent{Token: session.token, State: "stopped"})
}

// Finish ends capture and waits, at most dictationFinishWait, for the helper
// to transcribe the speech captured before it, as SpeechDictator.stop waits
// for the recognizer's final. A helper still transcribing then is killed and
// the last partial result is returned, not final.
func (d *Dictation) Finish(token string) DictationResult {
	d.mu.Lock()
	session := d.active
	if session == nil || session.token != token {
		d.mu.Unlock()
		return DictationResult{}
	}
	// A failed write closes the pipe all the same, which the helper takes as stop.
	_, _ = io.WriteString(session.control, "finish\n")
	session.control.Close()
	d.mu.Unlock()
	timer := time.NewTimer(dictationFinishWait)
	defer timer.Stop()
	select {
	case <-session.done:
	case <-timer.C:
		session.cancel()
		<-session.done
	}
	return session.result
}

// Stop drops the capture at once and keeps the last partial result: killing
// inference releases the microphone immediately, and no late result can
// overwrite text typed after it. Finish waits for the final result instead.
func (d *Dictation) Stop(token string) {
	d.mu.Lock()
	session := d.active
	if session == nil || session.token != token {
		d.mu.Unlock()
		return
	}
	session.cancel()
	session.control.Close()
	d.mu.Unlock()
	<-session.done
}

func (d *Dictation) stopAll() {
	d.mu.Lock()
	session := d.active
	d.mu.Unlock()
	if session != nil {
		d.Stop(session.token)
	}
}

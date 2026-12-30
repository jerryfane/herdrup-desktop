package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/egoist/mygo"
)

// dictationFinishWait bounds how long Finish waits for the on-device helper
// to transcribe the speech it captured before the stop.
const dictationFinishWait = 1500 * time.Millisecond

// openRouterFinishWait bounds how long Finish waits for an OpenRouter
// dictation: the helper hands over its recording, then the upload runs
// within its own timeout (openRouterTotalTimeout).
const openRouterFinishWait = openRouterTotalTimeout + 5*time.Second

type DictationEvent struct {
	Token string `json:"token"`
	// State is "recording", "transcribing" (OpenRouter: the recording is
	// being uploaded), "final", "stopped" or "error".
	State string   `json:"state"`
	Text  *string  `json:"text,omitempty"`
	Level *float64 `json:"level,omitempty"`
	Error string   `json:"error,omitempty"`
}

var DictationChanged = mygo.NewEvent[DictationEvent]("dictation:changed")

// sendDictationEvent broadcasts DictationChanged; tests record it.
var sendDictationEvent = func(event DictationEvent) { _ = DictationChanged.Broadcast(event) }

// DictationResult is what a finished dictation heard.
type DictationResult struct {
	// Text is the final transcript, or the last partial one when the helper
	// did not finish in time.
	Text string `json:"text"`
	// Final: the helper transcribed everything captured before the stop.
	Final bool `json:"final"`
}

// DictationVocabulary is what the page knows a dictation may name, for the
// OpenRouter prompt (VoiceContext): the agent dictated to, the topic, and
// other known terms (agent names and aliases) in priority order.
type DictationVocabulary struct {
	ActiveAgent string   `json:"activeAgent"`
	Topic       string   `json:"topic"`
	Terms       []string `json:"terms"`
}

// helperEvent is a line of the helper: a DictationEvent, or, from a
// capture-only helper on finish, the recording as a base64 WAV, which never
// reaches the page.
type helperEvent struct {
	DictationEvent
	Samples int    `json:"samples"`
	Data    string `json:"data"`
}

type dictationSession struct {
	token   string
	plan    dictationPlan
	cancel  context.CancelFunc
	control io.WriteCloser
	done    chan struct{}
	// finishing: Finish asked for the result.
	finishing atomic.Bool
	// audio and samples are the capture-only helper's recording, written
	// and read by listen only.
	audio   string
	samples int
	// result is written by listen and read once done is closed.
	result DictationResult
}

// Dictation runs the bundled microphone helper. On-device (the default) it
// recognizes offline with TinyASR when the language's pack is present, or
// whisper as the fallback while the pack downloads in the background; with
// OpenRouter chosen in Settings, Voice (voice is set), the helper records for
// OpenRouter while running local recognition in parallel for live partial text,
// and Finish uploads the recording to OpenRouter with the person's own key so
// its final transcript replaces the preview.
type Dictation struct {
	voice   *Voice
	dataDir string
	packs   *tinyASRPackStore

	mu     sync.Mutex
	active *dictationSession
}

func (d *Dictation) packStore() *tinyASRPackStore {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.packs != nil {
		return d.packs
	}
	dir := d.dataDir
	if dir == "" {
		dir, _ = mygo.App.Path(mygo.PathUserData)
	}
	if dir == "" {
		return nil
	}
	d.packs = newTinyASRPackStore(dir)
	return d.packs
}

// helperArgs builds the helper's arguments and optional context env vars for
// one dictation session, and kicks off a background pack download on the first
// on-device dictation when the language has a pack that is not yet on disk.
func (d *Dictation) helperArgs(plan dictationPlan, model, locale string, vocabulary DictationVocabulary) (args []string, env []string) {
	if plan.engine == voiceEngineOpenRouter {
		args = append(args, "--capture")
	}
	if store := d.packStore(); store != nil {
		if packPath, vadPath, lang, ok := store.ready(locale); ok {
			args = append(args, "--tinyasr", packPath, vadPath, "--tinyasr-lang", lang)
		} else if plan.engine == voiceEngineOnDevice {
			store.ensureAsync(locale)
		}
	}
	args = append(args, model, locale)
	title := strings.TrimSpace(strings.TrimSpace(vocabulary.ActiveAgent) + " " + strings.TrimSpace(vocabulary.Topic))
	if title != "" {
		env = append(env, "HERDRUP_SPEECH_CONTEXT_TITLE="+title)
	}
	if len(plan.terms) > 0 {
		env = append(env, "HERDRUP_SPEECH_CONTEXT_TERMS="+strings.Join(plan.terms, ", "))
	}
	return args, env
}

// Start starts dictation token and returns its engine: "on_device" or
// "openrouter".
func (d *Dictation) Start(token, locale string, vocabulary DictationVocabulary) (string, error) {
	if token == "" || len(token) > 128 {
		return "", errors.New("invalid dictation identity")
	}
	plan := dictationPlan{
		engine: voiceEngineOnDevice,
		terms:  mergedVoiceTerms(vocabulary.ActiveAgent, vocabulary.Topic, nil, vocabulary.Terms, voiceVocabularyMaxTerms),
	}
	if d.voice != nil {
		var err error
		if plan, err = d.voice.dictationPlan(vocabulary); err != nil {
			return "", err
		}
	}
	resources, err := mygo.App.Path(mygo.PathResources)
	if err != nil {
		return "", err
	}
	executable := "herdrup-speech"
	if runtime.GOOS == "windows" {
		executable += ".exe"
	}
	helper := filepath.Join(resources, executable)
	model := filepath.Join(resources, "ggml-tiny.bin")
	args, env := d.helperArgs(plan, model, locale, vocabulary)
	return plan.engine, d.launchEnv(token, plan, env, helper, args...)
}

// launch starts the speech helper at path with args for token.
func (d *Dictation) launch(token string, plan dictationPlan, path string, args ...string) error {
	return d.launchEnv(token, plan, nil, path, args...)
}

func (d *Dictation) launchEnv(token string, plan dictationPlan, extraEnv []string, path string, args ...string) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.active != nil {
		return errors.New("dictation is already active")
	}
	ctx, cancel := context.WithCancel(context.Background())
	cmd := exec.CommandContext(ctx, path, args...)
	if len(extraEnv) > 0 {
		cmd.Env = append(os.Environ(), extraEnv...)
	}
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
	if err := withoutWebKitSandboxOff(cmd.Start); err != nil {
		cancel()
		control.Close()
		if plan.engine == voiceEngineOpenRouter {
			return fmt.Errorf("dictation could not start; reinstall herdrup to restore its microphone helper: %w", err)
		}
		return fmt.Errorf("on-device dictation could not start; reinstall herdrup to restore its speech engine: %w", err)
	}
	session := &dictationSession{token: token, plan: plan, cancel: cancel, control: control, done: make(chan struct{})}
	d.active = session
	go d.listen(ctx, session, cmd, output)
	return nil
}

func (d *Dictation) listen(ctx context.Context, session *dictationSession, cmd *exec.Cmd, output io.Reader) {
	scanner := bufio.NewScanner(output)
	// The capture-only helper's recording is one line: 120 s are 5.2 MB in base64.
	scanner.Buffer(make([]byte, 64*1024), 16*1024*1024)
	openRouter := session.plan.engine == voiceEngineOpenRouter
	reportedError := false
	for scanner.Scan() {
		var line helperEvent
		if err := json.Unmarshal(scanner.Bytes(), &line); err != nil {
			problem := "The offline speech engine returned an invalid response."
			if openRouter {
				problem = "The microphone helper returned an invalid response."
			}
			sendDictationEvent(DictationEvent{Token: session.token, State: "error", Error: problem})
			reportedError = true
			session.cancel()
			break
		}
		if ctx.Err() != nil {
			break
		}
		if line.State == "audio" {
			if openRouter {
				session.audio, session.samples = line.Data, line.Samples
			}
			continue
		}
		event := line.DictationEvent
		event.Token = session.token
		if !openRouter {
			if event.Text != nil {
				session.result.Text = *event.Text
			}
			if event.State == "final" {
				session.result.Final = true
			}
		}
		sendDictationEvent(event)
		if event.State == "error" {
			reportedError = true
			session.cancel()
			break
		}
	}
	scanErr := scanner.Err()
	err := cmd.Wait()
	session.control.Close()
	if ctx.Err() == nil && !reportedError {
		switch {
		case err != nil || scanErr != nil || (openRouter && session.finishing.Load() && session.audio == ""):
			problem := "On-device dictation stopped unexpectedly. Tap the microphone to try again."
			if openRouter {
				problem = "Dictation stopped unexpectedly. Tap the microphone to try again."
			}
			sendDictationEvent(DictationEvent{Token: session.token, State: "error", Error: problem})
		case openRouter && session.finishing.Load():
			d.transcribe(ctx, session)
		}
	}
	session.cancel()
	d.mu.Lock()
	if d.active == session {
		d.active = nil
	}
	d.mu.Unlock()
	// Before done: Finish and Stop return after the session's last event.
	sendDictationEvent(DictationEvent{Token: session.token, State: "stopped"})
	close(session.done)
}

// transcribe uploads the capture-only helper's recording to OpenRouter and
// sends its transcript as final, or its error. Stop cancels it (ctx) and
// then nothing is sent.
func (d *Dictation) transcribe(ctx context.Context, session *dictationSession) {
	var text string
	var err error
	if session.samples < openRouterMinSamples {
		err = openRouterFailure(openRouterAudioTooShort)
	} else {
		plan := session.plan
		text, err = plan.client.transcribe(ctx, session.audio, plan.key, plan.model, plan.terms)
	}
	session.audio = ""
	if ctx.Err() != nil {
		return
	}
	if err != nil {
		sendDictationEvent(DictationEvent{Token: session.token, State: "error", Error: err.Error()})
		return
	}
	session.result = DictationResult{Text: text, Final: true}
	sendDictationEvent(DictationEvent{Token: session.token, State: "final", Text: &text})
}

// Finish ends capture and waits for the result. On-device it waits at most
// dictationFinishWait for the helper to transcribe the speech captured
// before it, as SpeechDictator.stop waits for the recognizer's final; a
// helper still transcribing then is killed and the last partial result is
// returned, not final. With OpenRouter it sends "transcribing" and waits for
// the upload (openRouterFinishWait).
func (d *Dictation) Finish(token string) DictationResult {
	d.mu.Lock()
	session := d.active
	if session == nil || session.token != token {
		d.mu.Unlock()
		return DictationResult{}
	}
	session.finishing.Store(true)
	wait := dictationFinishWait
	if session.plan.engine == voiceEngineOpenRouter {
		wait = openRouterFinishWait
		// Before the finish, so it precedes the upload's final or error.
		sendDictationEvent(DictationEvent{Token: token, State: "transcribing"})
	}
	// A failed write closes the pipe all the same, which the helper takes as stop.
	_, _ = io.WriteString(session.control, "finish\n")
	session.control.Close()
	d.mu.Unlock()
	timer := time.NewTimer(wait)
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
// An OpenRouter upload in flight is cancelled.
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

// stopRecording is stopAll for herdrup losing the foreground: a recording
// stops, but a dictation already finishing (its OpenRouter upload, or the
// helper's last transcript) goes on and still sends its final or error.
func (d *Dictation) stopRecording() {
	d.mu.Lock()
	session := d.active
	d.mu.Unlock()
	if session != nil && !session.finishing.Load() {
		d.Stop(session.token)
	}
}

func (d *Dictation) stopAll() {
	d.mu.Lock()
	session := d.active
	d.mu.Unlock()
	if session != nil {
		d.Stop(session.token)
	}
}

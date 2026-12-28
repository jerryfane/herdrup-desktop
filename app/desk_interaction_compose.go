package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"path/filepath"
	"strings"
	"time"
	"unicode"

	"github.com/egoist/mygo"
	"github.com/jerryfane/herdrup-desktop/internal/bridge"
	"github.com/jerryfane/herdrup-desktop/internal/engine"
	"github.com/jerryfane/herdrup-desktop/internal/gramstore"
	"github.com/jerryfane/herdrup-desktop/internal/herdrapi"
)

// PromptSendSettled reports the background verification outcome for an owner
// prompt send that returned immediately once written to the terminal PTY.
var PromptSendSettled = mygo.NewEvent[PromptSendOutcome]("prompt-send:settled")

// PromptSendOutcome is one PromptSendSettled event.
type PromptSendOutcome struct {
	Token      string `json:"token"`
	VerifyID   string `json:"verifyID"`
	Delivery   string `json:"delivery"`
	Note       string `json:"note,omitempty"`
	NeedsEnter bool   `json:"needsEnter,omitempty"`
}

// defaultPromptVerifyDelays spaces 5 background agent.get probes over 6 s
// (0.4 s, 1.2 s, 2.5 s, 4.0 s, 6.0 s) so verification detects unsubmitted
// prompts without blocking the composer or hammering herdr's main loop.
var defaultPromptVerifyDelays = []time.Duration{
	400 * time.Millisecond,
	800 * time.Millisecond,
	1300 * time.Millisecond,
	1500 * time.Millisecond,
	2000 * time.Millisecond,
}

type PaneAttachments struct {
	Token string           `json:"token"`
	Scope string           `json:"scope"`
	Files []GramAttachment `json:"files"`
	Note  string           `json:"note"`
}

var PaneAttachmentsChanged = mygo.NewEvent[PaneAttachments]("pane:attachments")

func (d *Desk) newPaneComposer(v *interaction) *gramstore.Composer {
	return d.newScopedPaneComposer(v, "")
}

func (d *Desk) newScopedPaneComposer(v *interaction, scope string) *gramstore.Composer {
	upload := func(ctx context.Context, a gramstore.Attachment, progress func(int64, int64)) (string, error) {
		if _, err := d.paneRecipient(v); err != nil {
			return "", err
		}
		ctx, cancel := viewRequest(ctx, v.ctx)
		defer cancel()
		return uploadComposerFile(ctx, v.client, a, progress)
	}
	discard := func(id string) {
		_, _ = v.client.GramUploadDiscard(v.ctx, herdrapi.GramUploadDiscardParams{UploadID: id})
	}
	c := gramstore.NewComposer(upload, discard, func(string) { d.publishPaneAttachmentsFor(v, scope, "") })
	context.AfterFunc(v.ctx, c.Close)
	return c
}

// composerFor returns the composer for scope ("" for Inbox, topicID for a
// topic), creating it lazily when create is true.
func (d *Desk) composerFor(v *interaction, scope string, create bool) *gramstore.Composer {
	if scope == "" {
		return v.composer
	}
	v.mu.Lock()
	defer v.mu.Unlock()
	if c := v.topicComposers[scope]; c != nil {
		return c
	}
	if !create {
		return nil
	}
	if v.topicComposers == nil {
		v.topicComposers = map[string]*gramstore.Composer{}
	}
	c := d.newScopedPaneComposer(v, scope)
	v.topicComposers[scope] = c
	return c
}

func (d *Desk) publishPaneAttachmentsFor(v *interaction, scope, note string) {
	if _, err := d.agentView(v.Token); err != nil {
		return
	}
	files := make([]GramAttachment, 0)
	if c := d.composerFor(v, scope, false); c != nil {
		for _, chip := range c.Snapshot().Chips {
			files = append(files, gramChip(chip))
		}
	}
	PaneAttachmentsChanged.Broadcast(PaneAttachments{Token: v.Token, Scope: scope, Files: files, Note: note})
}

// PanePickFiles stages the files the owner picks in scope ("" for Inbox, or a
// topicID). Page calls run concurrently, in no order, so each attachment call
// names its scope itself.
func (d *Desk) PanePickFiles(ctx context.Context, token, scope string) error {
	v, err := d.agentView(token)
	if err != nil {
		return err
	}
	if _, err := d.paneRecipient(v); err != nil {
		return err
	}
	if !v.sendMu.TryLock() {
		return gramstore.ErrSending
	}
	defer v.sendMu.Unlock()
	c := d.composerFor(v, scope, true)
	paths, err := d.openDialog(ctx)
	if err != nil {
		return err
	}
	if _, err = d.agentView(token); err != nil {
		return err
	}
	_, note := d.gramStage(c, paths)
	d.publishPaneAttachmentsFor(v, scope, note)
	return nil
}

// PaneAttachFiles uses the same staging path as the picker for native file drops.
func (d *Desk) PaneAttachFiles(token, scope string, paths []string) error {
	v, err := d.agentView(token)
	if err != nil {
		return err
	}
	if _, err := d.paneRecipient(v); err != nil {
		return err
	}
	if !v.sendMu.TryLock() {
		return gramstore.ErrSending
	}
	defer v.sendMu.Unlock()
	_, note := d.gramStage(d.composerFor(v, scope, true), paths)
	d.publishPaneAttachmentsFor(v, scope, note)
	return nil
}

// PaneAttachBytes stages in-memory bytes (for example a cropped comment screenshot)
// onto the pane composer using the same staging and upload path as clipboard paste.
// Returns the sanitized filename staged on the composer.
func (d *Desk) PaneAttachBytes(token, scope, name, mediaType, dataBase64 string) (string, error) {
	v, err := d.agentView(token)
	if err != nil {
		return "", err
	}
	if _, err := d.paneRecipient(v); err != nil {
		return "", err
	}
	if !v.sendMu.TryLock() {
		return "", gramstore.ErrSending
	}
	defer v.sendMu.Unlock()
	if len(dataBase64) == 0 {
		return "", errors.New("attachment data is empty")
	}
	if base64.StdEncoding.DecodedLen(len(dataBase64)) > gramstore.MaxFileBytes {
		return "", errors.New("attachment exceeds maximum allowed size")
	}
	data, err := base64.StdEncoding.DecodeString(dataBase64)
	if err != nil {
		return "", errors.New("attachment data is not valid base64")
	}
	if len(data) == 0 || len(data) > gramstore.MaxFileBytes {
		return "", errors.New("attachment exceeds maximum allowed size")
	}
	cleanName := strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f {
			return -1
		}
		return r
	}, name)
	cleanMediaType := strings.TrimSpace(strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f {
			return -1
		}
		return r
	}, mediaType))
	if cleanMediaType == "" {
		cleanMediaType = "application/octet-stream"
	}
	c := d.composerFor(v, scope, true)
	if c.Room() == 0 {
		return "", errors.New("attachment composer is full")
	}
	a, err := gramstore.StageBytes(cleanName, cleanMediaType, data)
	if err != nil {
		return "", err
	}
	c.Add([]gramstore.Attachment{a})
	if !c.Has(a.Path) {
		return "", errors.New("the attachment composer closed or filled before attach completed")
	}
	d.publishPaneAttachmentsFor(v, scope, "")
	return a.Name, nil
}

func (d *Desk) PaneRemoveAttachment(token, scope, path string) error {
	v, err := d.agentView(token)
	if err != nil {
		return err
	}
	if !v.sendMu.TryLock() {
		return gramstore.ErrSending
	}
	defer v.sendMu.Unlock()
	return d.composerFor(v, scope, true).Remove(path)
}

// PaneStagedImage is GramStagedImage for a picture attached in an agent's
// chat, or in the topic scope names.
func (d *Desk) PaneStagedImage(token, scope, path string) (string, error) {
	v, err := d.agentView(token)
	if err != nil {
		return "", err
	}
	return stagedImage(d.composerFor(v, scope, true), path)
}

func (d *Desk) PaneRetryAttachment(token, scope, path string) error {
	v, err := d.agentView(token)
	if err != nil {
		return err
	}
	d.composerFor(v, scope, true).Retry(path)
	return nil
}

// promptWait is native submitPrompt's wait (HerdrApp.swift: waitUntil
// anyAgentStatus, timeoutMs 6000). Without it herdr answers every prompt
// written_to_pty, unverified, and the composer warned on every send.
var promptWait = func() herdrapi.AgentPromptWaitOptions {
	timeout := uint64(6000)
	return herdrapi.AgentPromptWaitOptions{TimeoutMs: &timeout, Until: []herdrapi.AgentStatus{
		herdrapi.AgentStatusWorking, herdrapi.AgentStatusIdle, herdrapi.AgentStatusBlocked,
		herdrapi.AgentStatusDone, herdrapi.AgentStatusUnknown}}
}()

// unwritten refuses a draft before anything reached the terminal, so the
// composer keeps it. A draft with a line break, written raw to a plain
// terminal, would run the text before the break.
type unwritten string

func (e unwritten) Error() string { return string(e) }

const (
	errTerminalLineBreak    unwritten = "Write one line at a time: a line break would run the text before it."
	errTerminalPasteRefused unwritten = "This program can't take a pasted block. Write one line at a time."
	errTerminalNotSent      unwritten = "Nothing was sent. Your draft is kept."
	errTerminalTooLong      unwritten = "Nothing was sent: this draft is too long to send. Your draft is kept."
)

// writeToTerminal writes a draft to a plain terminal without running it. One
// line goes as it is. A draft with a line break goes as one bracketed paste
// (pane.send_bracketed_text), and where it can't, not at all.
func writeToTerminal(ctx context.Context, v *interaction, text string) error {
	target, err := v.viewTarget()
	if err != nil {
		return err
	}
	if !strings.ContainsAny(text, "\r\n") {
		return v.client.PaneSendText(ctx, target, text)
	}
	return bracketedWriteError(v.client.PaneSendBracketedText(ctx, target, text))
}

// bracketedWriteError is the composer's reason for a bracketed write that
// herdr refused, writing nothing, so the draft is kept: a herdr without the
// method (it refuses it with invalid_request or unknown_method, which the
// engine may have read as *ErrUnsupported), or a program with bracketed
// paste off. Other errors pass through, a write never sent
// (bridge.ErrNotSent) for writeKept.
func bracketedWriteError(err error) error {
	var unsupported *engine.ErrUnsupported
	var api *bridge.APIError
	switch {
	case errors.As(err, &api) && api.Code == "bracketed_paste_unavailable":
		return errTerminalPasteRefused
	case errors.As(err, &api) && (api.Code == "invalid_request" || api.Code == "unknown_method"),
		errors.As(err, &unsupported):
		return errTerminalLineBreak
	}
	return err
}

// writeKept is the error a plain terminal's write that failed with nothing
// written fails the send with, so the composer keeps the draft and shows
// it; nil when the write may have reached the terminal. A refusal before
// anything reached it (unwritten, *ErrUnsupported) is itself. A write
// never sent (bridge.ErrNotSent), one line or a block alike, is
// errTerminalTooLong for a request too large to send
// (bridge.ErrRequestTooLarge), else errTerminalNotSent, whatever the cause
// (the transport, the channel, a cancellation: a page that closed the view
// shows nothing); its error is logged.
func writeKept(err error) error {
	var unsupported *engine.ErrUnsupported
	var kept unwritten
	switch {
	case errors.As(err, &unsupported), errors.As(err, &kept):
		return err
	case !errors.Is(err, bridge.ErrNotSent):
		return nil
	}
	log.Printf("terminal write: %v", err)
	if errors.Is(err, bridge.ErrRequestTooLarge) {
		return errTerminalTooLong
	}
	return errTerminalNotSent
}

type promptVerifyVerdict uint8

const (
	promptVerifyPending promptVerifyVerdict = iota
	promptVerifySubmitted
	promptVerifyUnsubmitted
	promptVerifyWrittenToPTY
)

func composerAttemptID(c *herdrapi.ComposerInfo) string {
	if c == nil || c.AttemptID == nil {
		return ""
	}
	return *c.AttemptID
}

func composerStableEmpty(c *herdrapi.ComposerInfo) bool {
	return c != nil && c.Evidence != nil &&
		c.Evidence.FrameStable &&
		c.Evidence.Region == herdrapi.ComposerRegionEvidenceEmpty &&
		c.Evidence.Cursor != herdrapi.ComposerCursorEvidenceConflict &&
		c.Evidence.Style != herdrapi.ComposerStyleEvidenceConflict
}

func composerSubmitAbandoned(c *herdrapi.ComposerInfo) bool {
	return c != nil && c.SubmitAbandoned != nil && *c.SubmitAbandoned
}

func samePromptAgent(a, b herdrapi.AgentInfo) bool {
	if a.TerminalID != "" && b.TerminalID != "" && a.TerminalID != b.TerminalID {
		return false
	}
	if a.Agent != nil && b.Agent != nil && *a.Agent != *b.Agent {
		return false
	}
	return true
}

// classifyComposerPrompt mirrors herdr's observe_prompt_effect classification
// against an agent.get snapshot for an already-written prompt attempt.
func classifyComposerPrompt(
	prompted, current herdrapi.AgentInfo,
	composerObserved, timedOut bool,
) (verdict promptVerifyVerdict, nextComposerObserved bool) {
	nextComposerObserved = composerObserved
	if !samePromptAgent(prompted, current) {
		return promptVerifyWrittenToPTY, nextComposerObserved
	}
	attemptID := composerAttemptID(prompted.Composer)
	currentAttemptID := composerAttemptID(current.Composer)
	sameAttempt := attemptID != "" && currentAttemptID == attemptID
	composerMatches := sameAttempt && current.Composer != nil && current.Composer.State == herdrapi.ComposerStateDraftPresent
	if composerMatches {
		nextComposerObserved = true
	}
	if sameAttempt && composerStableEmpty(current.Composer) &&
		!composerSubmitAbandoned(prompted.Composer) && !composerSubmitAbandoned(current.Composer) &&
		(nextComposerObserved || current.Composer.State == herdrapi.ComposerStateEmpty) {
		return promptVerifySubmitted, nextComposerObserved
	}
	// A newer write attempt took over the composer (e.g. a human keystroke
	// changed input_source): herdr treats a different attempt as no evidence
	// of submission, never as proof of submission (#1291).
	if attemptID != "" && currentAttemptID != "" && currentAttemptID != attemptID {
		return promptVerifyWrittenToPTY, nextComposerObserved
	}
	// Without attempt-bound composer evidence (older herdr or harness without
	// composer detection), an observed transition into working relative to a
	// non-empty echoed agent snapshot confirms the turn (herdrup#1454 parity).
	if attemptID == "" && prompted.AgentStatus != "" && current.AgentStatus == herdrapi.AgentStatusWorking &&
		(prompted.AgentStatus != herdrapi.AgentStatusWorking || current.StateChangeSeq > prompted.StateChangeSeq) {
		return promptVerifySubmitted, nextComposerObserved
	}
	if !timedOut {
		return promptVerifyPending, nextComposerObserved
	}
	if composerMatches {
		return promptVerifyUnsubmitted, nextComposerObserved
	}
	return promptVerifyWrittenToPTY, nextComposerObserved
}

// verifyPromptSend watches an owner prompt that was already written to the PTY
// and emits PromptSendSettled once submission is confirmed or the 6 s window
// expires (surfacing NeedsEnter when the prompt stayed unsubmitted in the
// agent's composer).
func (d *Desk) verifyPromptSend(v *interaction, target, verifyID string, prompted herdrapi.AgentInfo) {
	delays := d.promptVerifyDelays
	if len(delays) == 0 {
		delays = defaultPromptVerifyDelays
	}
	publish := d.publishPromptSend
	if publish == nil {
		return
	}
	composerObserved := prompted.Composer != nil && prompted.Composer.State == herdrapi.ComposerStateDraftPresent
	emit := func(delivery, note string, needsEnter bool) {
		if v.ctx.Err() != nil {
			return
		}
		publish(PromptSendOutcome{
			Token:      v.Token,
			VerifyID:   verifyID,
			Delivery:   delivery,
			Note:       note,
			NeedsEnter: needsEnter,
		})
	}
	for i, delay := range delays {
		timer := time.NewTimer(delay)
		select {
		case <-v.ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
		probeCtx, cancel := context.WithTimeout(v.ctx, 3*time.Second)
		res, err := v.client.AgentGet(probeCtx, herdrapi.AgentTarget{Target: target})
		cancel()
		if v.ctx.Err() != nil {
			return
		}
		last := i == len(delays)-1
		if err != nil {
			if last {
				emit(string(herdrapi.AgentPromptDeliveryWrittenToPTY), "Sent to terminal; agent submission not verified", false)
				return
			}
			continue
		}
		var verdict promptVerifyVerdict
		verdict, composerObserved = classifyComposerPrompt(prompted, res.Agent, composerObserved, last)
		switch verdict {
		case promptVerifySubmitted:
			emit(string(herdrapi.AgentPromptDeliverySubmitted), "", false)
			return
		case promptVerifyUnsubmitted:
			emit("unconfirmed", "Waiting for Enter in terminal", true)
			return
		case promptVerifyWrittenToPTY:
			emit(string(herdrapi.AgentPromptDeliveryWrittenToPTY), "Sent to terminal; agent submission not verified", false)
			return
		}
	}
}

// Delivery uncertainty consumes the draft, just as native PromptRejection does:
// resending a timeout or a lost response can duplicate a PTY write.
func submitPanePrompt(ctx context.Context, v *interaction, text string) (string, error) {
	return (*Desk)(nil).submitPanePrompt(ctx, v, text)
}

func (d *Desk) submitPanePrompt(ctx context.Context, v *interaction, text string) (string, error) {
	delivery, note := "submitted", ""
	needsEnter := false
	verifying := false
	verifyID := ""
	var writeErr error
	var promptedAgent herdrapi.AgentInfo
	ownerAsyncVerify := d != nil && v.at.link != nil && v.at.link.guest == nil
	target, err := v.viewTarget()
	if err != nil {
		return "", err
	}
	if err := v.withFencedPaneWrite(ctx, func() error {
		if v.PlainTerminal {
			writeErr = writeToTerminal(ctx, v, text)
			delivery, note = "written", "Written to terminal; press Enter to run it."
			return writeKept(writeErr)
		}
		params := herdrapi.AgentPromptParams{Target: target, Text: text}
		if !ownerAsyncVerify {
			params.Wait = &promptWait
		}
		result, err := v.client.AgentPrompt(ctx, params)
		writeErr = err
		promptedAgent = result.Agent
		if result.Delivery != nil {
			delivery = string(*result.Delivery)
		} else if ownerAsyncVerify && err == nil {
			delivery = string(herdrapi.AgentPromptDeliveryWrittenToPTY)
		}
		if err == nil && !v.PlainTerminal && v.at.link != nil && !v.at.link.demo {
			d.firstSteps.recordMessageSent()
		}
		if err == nil && ownerAsyncVerify && delivery != string(herdrapi.AgentPromptDeliverySubmitted) {
			if v0, _ := classifyComposerPrompt(promptedAgent, promptedAgent, false, false); v0 == promptVerifySubmitted {
				delivery = string(herdrapi.AgentPromptDeliverySubmitted)
			} else {
				verifying = true
				verifyID = fmt.Sprintf("pv-%d", d.promptVerifySeq.Add(1))
			}
		} else if delivery == string(herdrapi.AgentPromptDeliveryWrittenToPTY) {
			note = "Sent to terminal; agent submission not verified" // HerdrApp.swift submitPrompt
		}
		return nil
	}); err != nil {
		return "", err
	}
	if writeErr != nil {
		var api *bridge.APIError
		if errors.As(writeErr, &api) {
			switch api.Code {
			case "agent_prompt_unsubmitted":
				delivery, note, needsEnter = "unconfirmed", "Waiting for Enter in terminal", true
			case "timeout", "agent_prompt_unverifiable", "agent_prompt_stalled", "agent_status_unobserved_after_submit":
				delivery, note = "unconfirmed", "Couldn't confirm delivery — check the terminal before sending again."
			default:
				return "", writeErr
			}
		} else {
			delivery, note = "unconfirmed", "Couldn't confirm delivery — check the terminal before sending again."
		}
	}
	if verifying {
		go d.verifyPromptSend(v, target, verifyID, promptedAgent)
	}
	raw, err := json.Marshal(struct {
		Delivery   string `json:"delivery"`
		Note       string `json:"note,omitempty"`
		NeedsEnter bool   `json:"needsEnter,omitempty"`
		Verifying  bool   `json:"verifying,omitempty"`
		VerifyID   string `json:"verifyID,omitempty"`
	}{delivery, note, needsEnter, verifying, verifyID})
	return string(raw), err
}

func paneAttachmentPrompt(text string, files []gramstore.Attachment) string {
	paths := make([]string, len(files))
	for i, file := range files {
		ext := strings.Map(func(r rune) rune {
			if unicode.IsLetter(r) || unicode.IsNumber(r) {
				return r
			}
			return -1
		}, strings.ToLower(strings.TrimPrefix(filepath.Ext(file.Name), ".")))
		stem := "file"
		if file.IsImage {
			stem = "photo"
		}
		paths[i] = "/tmp/herdr-" + stem + "-" + file.MessageID
		if ext != "" {
			paths[i] += "." + ext
		}
	}
	reference := ""
	if len(files) == 1 {
		file := files[0]
		noun := "File " + file.Name
		if file.IsImage {
			noun = "Photo"
		}
		reference = fmt.Sprintf("[%s attached via Herdr Gram message %s. Download it with `herdr gram get-file %s -o %s`, then inspect %s.]", noun, file.MessageID, file.MessageID, paths[0], paths[0])
	} else {
		lines := make([]string, len(files))
		for i, file := range files {
			lines[i] = fmt.Sprintf("`herdr gram get-file %s -o %s`  (%s)", file.MessageID, paths[i], file.Name)
		}
		reference = fmt.Sprintf("[%d files attached via Herdr Gram. Download them with:\n%s\nthen inspect %s.]", len(files), strings.Join(lines, "\n"), strings.Join(paths, ", "))
	}
	if strings.TrimSpace(text) == "" {
		return reference
	}
	return text + "\n\n" + reference
}

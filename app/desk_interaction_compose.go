package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"path/filepath"
	"strings"
	"unicode"

	"github.com/egoist/mygo"
	"github.com/jerryfane/herdrup-desktop/internal/bridge"
	"github.com/jerryfane/herdrup-desktop/internal/engine"
	"github.com/jerryfane/herdrup-desktop/internal/gramstore"
	"github.com/jerryfane/herdrup-desktop/internal/herdrapi"
)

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

// activeComposer returns the composer for the view's currently active scope
// (Inbox or the open topic) and that scope string.
func (d *Desk) activeComposer(v *interaction) (string, *gramstore.Composer) {
	v.mu.Lock()
	scope := v.composerScope
	v.mu.Unlock()
	return scope, d.composerFor(v, scope, true)
}

// topicComposer returns the composer to send attachments from for topicID.
// Once PaneSetComposerScope has scoped the view, each topic has its own
// isolated composer (never leaking Inbox or another topic's files).
func (d *Desk) topicComposer(v *interaction, topicID string) *gramstore.Composer {
	v.mu.Lock()
	scoped := v.composerScoped
	v.mu.Unlock()
	if !scoped {
		return v.composer
	}
	return d.composerFor(v, topicID, false)
}

// PaneSetComposerScope switches which conversation ("" for Inbox, or a
// topicID) the pane composer attaches files to, and publishes that scope's
// currently staged files.
func (d *Desk) PaneSetComposerScope(token, scope string) error {
	v, err := d.agentView(token)
	if err != nil {
		return err
	}
	v.mu.Lock()
	v.composerScope = scope
	v.composerScoped = true
	v.mu.Unlock()
	d.publishPaneAttachmentsFor(v, scope, "")
	return nil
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

func (d *Desk) PanePickFiles(ctx context.Context, token string) error {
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
	scope, c := d.activeComposer(v)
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
func (d *Desk) PaneAttachFiles(token string, paths []string) error {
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
	scope, c := d.activeComposer(v)
	_, note := d.gramStage(c, paths)
	d.publishPaneAttachmentsFor(v, scope, note)
	return nil
}

func (d *Desk) PaneRemoveAttachment(token, path string) error {
	v, err := d.agentView(token)
	if err != nil {
		return err
	}
	if !v.sendMu.TryLock() {
		return gramstore.ErrSending
	}
	defer v.sendMu.Unlock()
	_, c := d.activeComposer(v)
	return c.Remove(path)
}

func (d *Desk) PaneRetryAttachment(token, path string) error {
	v, err := d.agentView(token)
	if err != nil {
		return err
	}
	_, c := d.activeComposer(v)
	c.Retry(path)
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

// Delivery uncertainty consumes the draft, just as native PromptRejection does:
// resending a timeout or a lost response can duplicate a PTY write.
func submitPanePrompt(ctx context.Context, v *interaction, text string) (string, error) {
	delivery, note := "submitted", ""
	needsEnter := false
	var writeErr error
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
		result, err := v.client.AgentPrompt(ctx, herdrapi.AgentPromptParams{Target: target, Text: text, Wait: &promptWait})
		writeErr = err
		if result.Delivery != nil {
			delivery = string(*result.Delivery)
		}
		if delivery == string(herdrapi.AgentPromptDeliveryWrittenToPTY) {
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
	raw, err := json.Marshal(struct {
		Delivery   string `json:"delivery"`
		Note       string `json:"note,omitempty"`
		NeedsEnter bool   `json:"needsEnter,omitempty"`
	}{delivery, note, needsEnter})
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

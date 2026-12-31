package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/jerryfane/herdrup-desktop/internal/bridge"
	"github.com/jerryfane/herdrup-desktop/internal/engine"
	"github.com/jerryfane/herdrup-desktop/internal/herdrapi"
)

// TerminalPane is a plain shell pane on the connected herdr session, read from pane.list.
type TerminalPane struct {
	PaneID        string `json:"paneID"`
	Label         string `json:"label"`
	Cwd           string `json:"cwd,omitempty"`
	ForegroundCwd string `json:"foregroundCwd,omitempty"`
}

// TerminalList is the plain-shell panes on a session and whether the server
// supports pane.list. When Supported is false, callers hide terminal listing
// and creation.
type TerminalList struct {
	Panes     []TerminalPane `json:"panes"`
	Supported bool           `json:"supported"`
}

type TerminalCreationResult struct {
	Phase    string        `json:"phase"`
	Terminal *TerminalPane `json:"terminal,omitempty"`
	Message  string        `json:"message"`
}

type legacySavedTerminal struct {
	PaneID string `json:"paneID"`
	Label  string `json:"label"`
}

func terminalScope(machineID, session string) string { return machineID + "\x00" + sessionKey(session) }

func hasAgentSession(s *herdrapi.AgentSessionInfo) bool {
	if s == nil {
		return false
	}
	return strings.TrimSpace(s.Agent) != "" ||
		strings.TrimSpace(s.Value) != "" ||
		strings.TrimSpace(string(s.Kind)) != "" ||
		strings.TrimSpace(s.Source) != ""
}

func isPlainTerminalPane(p herdrapi.PaneInfo) bool {
	if p.Agent != nil && strings.TrimSpace(*p.Agent) != "" {
		return false
	}
	if hasAgentSession(p.AgentSession) {
		return false
	}
	return strings.TrimSpace(p.PaneID) != ""
}

func terminalPaneLabel(label *string) string {
	if label != nil {
		if trimmed := strings.TrimSpace(*label); trimmed != "" {
			return trimmed
		}
	}
	return "Terminal"
}

func trimOptString(s *string) string {
	if s == nil {
		return ""
	}
	return strings.TrimSpace(*s)
}

func terminalPaneFromInfo(p herdrapi.PaneInfo) TerminalPane {
	return TerminalPane{
		PaneID:        p.PaneID,
		Label:         terminalPaneLabel(p.Label),
		Cwd:           trimOptString(p.Cwd),
		ForegroundCwd: trimOptString(p.ForegroundCwd),
	}
}

func plainTerminalPanes(panes []herdrapi.PaneInfo) []TerminalPane {
	result := make([]TerminalPane, 0, len(panes))
	for _, p := range panes {
		if !isPlainTerminalPane(p) {
			continue
		}
		result = append(result, terminalPaneFromInfo(p))
	}
	return result
}

func nextFreeTerminalLabel(panes []herdrapi.PaneInfo) string {
	used := make(map[int]bool, len(panes))
	for _, p := range panes {
		if p.Label == nil {
			continue
		}
		label := strings.TrimSpace(*p.Label)
		if !strings.HasPrefix(label, "Terminal ") {
			continue
		}
		if n, err := strconv.Atoi(strings.TrimPrefix(label, "Terminal ")); err == nil && n > 0 {
			used[n] = true
		}
	}
	n := 1
	for used[n] {
		n++
	}
	return fmt.Sprintf("Terminal %d", n)
}

func (d *Desk) legacyTerminalsPath() string {
	return filepath.Join(d.dir, "terminals.json")
}

// migrateLegacyTerminals performs a one-shot migration from the obsolete
// device-local terminals.json for scope: any saved terminal whose pane still
// exists in panes with an empty server label is renamed via pane.rename, then
// the scope (and file once empty) is removed. Failures are logged and never
// retried.
func (d *Desk) migrateLegacyTerminals(ctx context.Context, client *engine.Client, scope string, panes []herdrapi.PaneInfo) {
	path := d.legacyTerminalsPath()
	if _, err := os.Stat(path); errors.Is(err, os.ErrNotExist) {
		return
	}
	d.terminalsMigMu.Lock()
	defer d.terminalsMigMu.Unlock()

	data, err := os.ReadFile(path)
	if err != nil {
		if !errors.Is(err, os.ErrNotExist) {
			log.Printf("terminals migration: read %s: %v", path, err)
			_ = os.Remove(path)
		}
		return
	}
	var scopes map[string][]legacySavedTerminal
	if err := json.Unmarshal(data, &scopes); err != nil {
		log.Printf("terminals migration: parse %s: %v", path, err)
		_ = os.Remove(path)
		return
	}
	if len(scopes) == 0 {
		_ = os.Remove(path)
		return
	}
	entries, hasScope := scopes[scope]
	if !hasScope {
		return
	}
	byID := make(map[string]int, len(panes))
	for i, p := range panes {
		byID[p.PaneID] = i
	}
	for _, entry := range entries {
		savedLabel := strings.TrimSpace(entry.Label)
		if entry.PaneID == "" || savedLabel == "" {
			continue
		}
		idx, ok := byID[entry.PaneID]
		if !ok || !isPlainTerminalPane(panes[idx]) {
			continue
		}
		if panes[idx].Label != nil && strings.TrimSpace(*panes[idx].Label) != "" {
			continue
		}
		if err := client.PaneRename(ctx, entry.PaneID, savedLabel); err != nil {
			log.Printf("terminals migration: rename pane %s to %q: %v", entry.PaneID, savedLabel, err)
			continue
		}
		labelCopy := savedLabel
		panes[idx].Label = &labelCopy
	}

	delete(scopes, scope)
	if len(scopes) == 0 {
		if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
			log.Printf("terminals migration: remove %s: %v", path, err)
		}
		return
	}
	next, err := json.MarshalIndent(scopes, "", "  ")
	if err != nil {
		log.Printf("terminals migration: marshal remaining scopes: %v", err)
		_ = os.Remove(path)
		return
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, next, 0600); err != nil {
		log.Printf("terminals migration: write %s: %v", tmp, err)
		_ = os.Remove(path)
		return
	}
	if err := os.Rename(tmp, path); err != nil {
		log.Printf("terminals migration: replace %s: %v", path, err)
		_ = os.Remove(tmp)
		_ = os.Remove(path)
	}
}

func (d *Desk) terminalClient(target AgentTarget) (*engine.Client, boardSession, error) {
	client, at, err := d.herdrClient()
	if err != nil {
		return nil, at, err
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	if !d.currentLocked(at) || at.link.id != target.MachineID || sessionKey(at.link.session) != sessionKey(target.Session) {
		return nil, at, ErrSessionChanged
	}
	return client, at, nil
}

func (d *Desk) findPlainTerminal(ctx context.Context, client *engine.Client, paneID string) (TerminalPane, error) {
	listed, err := client.PaneList(ctx)
	if err != nil {
		return TerminalPane{}, err
	}
	for _, term := range plainTerminalPanes(listed.Panes) {
		if term.PaneID == paneID {
			return term, nil
		}
	}
	return TerminalPane{}, errors.New("terminal pane not found")
}

func (d *Desk) Terminals(ctx context.Context, machineID, session string) (TerminalList, error) {
	client, at, err := d.terminalClient(AgentTarget{MachineID: machineID, Session: session})
	if err != nil {
		return TerminalList{}, err
	}
	d.mu.Lock()
	if !d.currentLocked(at) {
		d.mu.Unlock()
		return TerminalList{}, ErrSessionChanged
	}
	lifetime := at.link.lifetime()
	d.mu.Unlock()
	ctx, cancel := viewRequest(ctx, lifetime)
	defer cancel()

	listed, err := client.PaneList(ctx)
	if err != nil {
		var unsupported *engine.ErrUnsupported
		if errors.As(err, &unsupported) {
			return TerminalList{Panes: []TerminalPane{}, Supported: false}, nil
		}
		return TerminalList{}, err
	}
	d.migrateLegacyTerminals(ctx, client, terminalScope(machineID, session), listed.Panes)
	return TerminalList{Panes: plainTerminalPanes(listed.Panes), Supported: true}, nil
}

func (d *Desk) CreateTerminal(ctx context.Context, token, cwd string) (TerminalCreationResult, error) {
	v, err := d.creationView(token)
	if err != nil {
		return TerminalCreationResult{}, err
	}
	if !v.mu.TryLock() {
		return TerminalCreationResult{}, errors.New("creation is already in progress")
	}
	defer v.mu.Unlock()
	if v.used {
		return TerminalCreationResult{}, errors.New("this creation request was already sent; inspect its result before creating another")
	}
	ctx, cancel := viewRequest(ctx, v.ctx)
	defer cancel()
	if err := ctx.Err(); err != nil {
		return TerminalCreationResult{}, err
	}
	v.used = true
	var existing []herdrapi.PaneInfo
	if listed, listErr := v.client.PaneList(ctx); listErr == nil {
		existing = listed.Panes
	} else {
		var unsupported *engine.ErrUnsupported
		if errors.As(listErr, &unsupported) {
			v.used = false
			return TerminalCreationResult{Phase: "failed", Message: listErr.Error()}, nil
		}
		log.Printf("create terminal: pane.list for next label: %v", listErr)
	}
	var cwdPtr *string
	if trimmed := strings.TrimSpace(cwd); trimmed != "" {
		cwdPtr = &trimmed
	}
	pane, err := v.client.SplitPane(ctx, cwdPtr)
	if err != nil {
		var api *bridge.APIError
		var unsupported *engine.ErrUnsupported
		if errors.As(err, &api) || errors.As(err, &unsupported) {
			v.used = false
			return TerminalCreationResult{Phase: "failed", Message: err.Error()}, nil
		}
		return TerminalCreationResult{Phase: "uncertain", Message: "The new-terminal result is unknown. Inspect the original machine before creating another: " + err.Error()}, nil
	}
	label := nextFreeTerminalLabel(existing)
	if renameErr := v.labelPane(ctx, pane.PaneID, label); renameErr != nil {
		log.Printf("create terminal: rename pane %s to %q: %v", pane.PaneID, label, renameErr)
	} else {
		pane.Label = &label
	}
	term := terminalPaneFromInfo(pane)
	return TerminalCreationResult{Phase: "started", Terminal: &term}, nil
}

const toolTerminalTokenPrefix = "tool-terminal:"

func (d *Desk) OpenTerminalView(ctx context.Context, target AgentTarget, token string) (AgentView, error) {
	if token == "" || len(token) > 128 {
		return AgentView{}, errors.New("invalid view token")
	}
	client, at, err := d.terminalClient(target)
	if err != nil {
		return AgentView{}, err
	}
	d.mu.Lock()
	if !d.currentLocked(at) {
		d.mu.Unlock()
		return AgentView{}, ErrSessionChanged
	}
	lifetime := at.link.lifetime()
	d.mu.Unlock()
	reqCtx, reqCancel := viewRequest(ctx, lifetime)
	defer reqCancel()

	found, err := d.findPlainTerminal(reqCtx, client, target.PaneID)
	if err != nil {
		return AgentView{}, err
	}

	d.mu.Lock()
	if !d.currentLocked(at) {
		d.mu.Unlock()
		return AgentView{}, ErrSessionChanged
	}
	viewCtx, cancel := context.WithCancel(at.link.lifetime())
	// TopicSessions is a list, never null: the page reads its length (#531).
	v := &interaction{AgentView: AgentView{Token: token, PaneID: found.PaneID, Name: found.Label, Heading: found.Label, Group: "terminal", Status: "Terminal", PlainTerminal: true, TopicSessions: []TopicSession{}}, at: at, session: at.link.session, ctx: viewCtx, cancel: cancel, client: client}
	if strings.HasPrefix(token, toolTerminalTokenPrefix) {
		return d.mountToolTerminalLocked(v), nil
	}
	return d.mountInteractionLocked(v), nil
}

func (d *Desk) RenameTerminal(ctx context.Context, target AgentTarget, label string) error {
	label = strings.TrimSpace(label)
	if label == "" {
		return errors.New("terminal label is empty")
	}
	client, at, err := d.terminalClient(target)
	if err != nil {
		return err
	}
	d.mu.Lock()
	if !d.currentLocked(at) {
		d.mu.Unlock()
		return ErrSessionChanged
	}
	lifetime := at.link.lifetime()
	d.mu.Unlock()
	ctx, cancel := viewRequest(ctx, lifetime)
	defer cancel()
	if _, err := d.findPlainTerminal(ctx, client, target.PaneID); err != nil {
		return err
	}
	return client.PaneRename(ctx, target.PaneID, label)
}

func (d *Desk) CloseTerminal(ctx context.Context, target AgentTarget) error {
	client, at, err := d.terminalClient(target)
	if err != nil {
		return err
	}
	d.mu.Lock()
	if !d.currentLocked(at) {
		d.mu.Unlock()
		return ErrSessionChanged
	}
	lifetime := at.link.lifetime()
	d.mu.Unlock()
	ctx, cancel := viewRequest(ctx, lifetime)
	defer cancel()
	if _, err := d.findPlainTerminal(ctx, client, target.PaneID); err != nil {
		return err
	}
	if err := client.PaneClose(ctx, target.PaneID); err != nil {
		return err
	}
	d.cancelTerminalViews(target.PaneID, at)
	return nil
}

func (d *Desk) cancelTerminalViews(paneID string, at boardSession) {
	d.mu.Lock()
	var canceled []*interaction
	if v := d.interaction; v != nil && v.PlainTerminal && v.PaneID == paneID && v.at == at {
		canceled = append(canceled, v)
		d.interaction = nil
	}
	for tok, v := range d.toolTerminals {
		if v.PaneID == paneID && v.at == at {
			canceled = append(canceled, v)
			delete(d.toolTerminals, tok)
		}
	}
	d.mu.Unlock()
	for _, v := range canceled {
		v.cancel()
	}
}

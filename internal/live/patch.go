package live

import (
	"encoding/json"
	"slices"
	"strings"
	"time"

	"github.com/jerryfane/herdrup-desktop/internal/herdrapi"
)

// Patching listed rows from the event stream instead of re-listing, as
// herdrup does (HerdrKit AgentStatusStream.swift: AgentInfo.applying,
// effect(of:), UnlistedPaneReloads, AgentLiveUpdateLedger).

// PaneToolRequested is one decoded pane.tool_requested event from herdr.
type PaneToolRequested struct {
	PaneID     string `json:"pane_id"`
	Tool       string `json:"tool"`
	Path       string `json:"path,omitempty"`
	TerminalID string `json:"terminal_id,omitempty"`
	// URL is the page a browser request names; empty from servers that send none.
	URL           string `json:"url,omitempty"`
	RequestedAtMs int64  `json:"requested_at_ms"`
}

// DecodeToolRequested decodes one pane.tool_requested event line.
// Unknown tools, missing pane_id, or preview without an absolute path return nil.
func DecodeToolRequested(e herdrapi.SubscriptionStreamEvent) *PaneToolRequested {
	if strings.ReplaceAll(e.Event, ".", "_") != "pane_tool_requested" {
		return nil
	}
	var p PaneToolRequested
	if json.Unmarshal(e.Data, &p) != nil {
		return nil
	}
	p.PaneID = strings.TrimSpace(p.PaneID)
	if p.PaneID == "" {
		return nil
	}
	switch p.Tool {
	case "preview":
		p.Path = strings.TrimSpace(p.Path)
		if p.Path == "" || !strings.HasPrefix(p.Path, "/") {
			return nil
		}
		p.TerminalID, p.URL = "", ""
	case "terminal":
		p.TerminalID = strings.TrimSpace(p.TerminalID)
		p.Path, p.URL = "", ""
	case "browser":
		p.URL = strings.TrimSpace(p.URL)
		p.Path, p.TerminalID = "", ""
	case "files", "prompts":
		p.Path, p.TerminalID, p.URL = "", "", ""
	default:
		return nil
	}
	if p.RequestedAtMs < 0 {
		return nil
	}
	return &p
}

// AgentFilesChanged is one decoded agent.files_changed event from herdr.
type AgentFilesChanged struct {
	PaneID   string `json:"pane_id"`
	Revision uint64 `json:"revision"`
}

// DecodeAgentFilesChanged decodes one agent.files_changed event line.
func DecodeAgentFilesChanged(e herdrapi.SubscriptionStreamEvent) *AgentFilesChanged {
	if strings.ReplaceAll(e.Event, ".", "_") != "agent_files_changed" {
		return nil
	}
	var p AgentFilesChanged
	if json.Unmarshal(e.Data, &p) != nil {
		return nil
	}
	p.PaneID = strings.TrimSpace(p.PaneID)
	if p.PaneID == "" {
		return nil
	}
	return &p
}

// Change is a status change or a finished turn for one pane.
type Change struct {
	// Turn is true for pane.turn_completed, false for
	// pane.agent_status_changed.
	Turn   bool
	PaneID string
	// Status is "" when a finished turn's snapshot carries none.
	Status       herdrapi.AgentStatus
	InputPending bool
	PromptKind   *herdrapi.InputPromptKind
	// Agent is the pane's agent; nil for a plain shell.
	Agent     *string
	TurnN     *uint64
	TurnEpoch *uint64
	// CompletedUnixMs is the finished turn's time, 0 when absent.
	CompletedUnixMs uint64
	// TurnOrigin is who started the finished turn: mine, other, or nil when
	// herdr does not know (or is older than turn origins).
	TurnOrigin *herdrapi.TurnOrigin
	// BackgroundWorkChanged is true for agent.background_work_changed.
	BackgroundWorkChanged bool
	// BackgroundWork holds the running background work counts (zero when null or all zeros).
	BackgroundWork herdrapi.AgentBackgroundWork
	// HibernatedChanged is true for pane.hibernated and pane.woke.
	HibernatedChanged bool
	Hibernated        bool
	HibernatedSinceMs *uint64
	// WakeFailed is true for pane.wake_failed.
	WakeFailed   bool
	WakeError    string
	WakeAttempts int
	// Setup is why the agent takes no message, "" when it takes them
	// (carriesSetup).
	Setup string
}

// carriesSetup reports whether c says what the agent needs before it takes a
// message: a status change does, and a finished turn with the pane's state.
func (c Change) carriesSetup() bool {
	return !c.BackgroundWorkChanged && !c.HibernatedChanged && !c.WakeFailed && (!c.Turn || c.Status != "")
}

// Effect is what one stream line does to the listed agents.
type Effect int

const (
	// Ignore: a heartbeat, an unknown kind, or a pane with no agent.
	Ignore Effect = iota
	// Patch: the line changed a listed row.
	Patch
	// Reload: panes appeared or went away, or events were missed.
	Reload
	// ReloadUnlisted: an agent pane the list does not show yet; reload,
	// once per pane until a later list publishes.
	ReloadUnlisted
)

// Decode reads one stream event: a Change for a status or turn event, or
// whether the event means the panes changed (reload). Both spellings of a
// kind ("pane.created", "pane_created") are accepted.
func Decode(e herdrapi.SubscriptionStreamEvent) (c *Change, reload bool) {
	switch strings.ReplaceAll(e.Event, ".", "_") {
	case "pane_agent_status_changed":
		var p herdrapi.EventDataPaneAgentStatusChanged
		if json.Unmarshal(e.Data, &p) != nil {
			return nil, false
		}
		return &Change{
			PaneID: p.PaneID, Status: p.AgentStatus, InputPending: p.InputPending != nil && *p.InputPending,
			PromptKind: p.InputPromptKind, Agent: p.Agent, TurnN: p.Turn, TurnEpoch: p.TurnEpoch,
			Setup: setupOf(e.Data),
		}, false
	case "pane_turn_completed":
		var p herdrapi.EventDataPaneTurnCompleted
		if json.Unmarshal(e.Data, &p) != nil {
			return nil, false
		}
		turn, epoch := p.Turn, p.TurnEpoch
		return &Change{
			Turn: true, PaneID: p.Pane.PaneID, Status: p.Pane.AgentStatus,
			InputPending: p.Pane.InputPending != nil && *p.Pane.InputPending,
			PromptKind:   p.Pane.InputPromptKind, Agent: p.Pane.Agent,
			TurnN: &turn, TurnEpoch: &epoch, CompletedUnixMs: p.CompletedUnixMs, TurnOrigin: p.TurnOrigin,
			Setup: setupOf(e.Data),
		}, false
	case "agent_background_work_changed":
		var p struct {
			PaneID         string                        `json:"pane_id"`
			BackgroundWork *herdrapi.AgentBackgroundWork `json:"background_work"`
		}
		if json.Unmarshal(e.Data, &p) != nil || p.PaneID == "" {
			return nil, false
		}
		var bw herdrapi.AgentBackgroundWork
		if p.BackgroundWork != nil {
			bw = *p.BackgroundWork
		}
		return &Change{
			BackgroundWorkChanged: true,
			PaneID:                p.PaneID,
			BackgroundWork:        bw,
		}, false
	case "pane_hibernated":
		var p struct {
			PaneID            string  `json:"pane_id"`
			Agent             *string `json:"agent"`
			HibernatedSinceMs *uint64 `json:"hibernated_since_unix_ms"`
		}
		if json.Unmarshal(e.Data, &p) != nil || p.PaneID == "" {
			return nil, false
		}
		return &Change{
			HibernatedChanged: true,
			PaneID:            p.PaneID,
			Agent:             p.Agent,
			Hibernated:        true,
			HibernatedSinceMs: p.HibernatedSinceMs,
		}, false
	case "pane_woke":
		var p struct {
			PaneID string  `json:"pane_id"`
			Agent  *string `json:"agent"`
		}
		if json.Unmarshal(e.Data, &p) != nil || p.PaneID == "" {
			return nil, false
		}
		return &Change{
			HibernatedChanged: true,
			PaneID:            p.PaneID,
			Agent:             p.Agent,
			Hibernated:        false,
		}, false
	case "pane_wake_failed":
		var p struct {
			PaneID   string  `json:"pane_id"`
			Agent    *string `json:"agent"`
			Error    string  `json:"error"`
			Attempts int     `json:"attempts"`
		}
		if json.Unmarshal(e.Data, &p) != nil || p.PaneID == "" {
			return nil, false
		}
		return &Change{
			WakeFailed:   true,
			PaneID:       p.PaneID,
			Agent:        p.Agent,
			WakeError:    p.Error,
			WakeAttempts: p.Attempts,
		}, false
	case "pane_created", "pane_closed", "pane_exited", "pane_agent_detected":
		return nil, true
	}
	return nil, false
}

// setupOf is the setup_required of a status event, or of the pane a finished
// turn carries: the pinned herdr schema has neither yet.
func setupOf(data json.RawMessage) string {
	var p struct {
		SetupRequired *herdrapi.AgentSetupRequired `json:"setup_required"`
		Pane          struct {
			SetupRequired *herdrapi.AgentSetupRequired `json:"setup_required"`
		} `json:"pane"`
	}
	if json.Unmarshal(data, &p) != nil {
		return ""
	}
	if need := p.SetupRequired.Need(); need != "" {
		return need
	}
	return p.Pane.SetupRequired.Need()
}

// Apply returns a with c applied. at stands in for the status-change time,
// which the event does not carry, and is used only when the status really
// changes, so an event the row already reflects leaves its age alone.
func (c Change) Apply(a herdrapi.AgentInfo, at time.Time) herdrapi.AgentInfo {
	if c.BackgroundWorkChanged || c.HibernatedChanged || c.WakeFailed {
		return a
	}
	setStatus := func() {
		if c.Status == a.AgentStatus {
			return
		}
		a.AgentStatus = c.Status
		ms := uint64(max(0, at.UnixMilli()))
		a.StatusSinceUnixMs = &ms
	}
	pending := c.InputPending
	if !c.Turn {
		setStatus()
		a.InputPending, a.InputPromptKind = &pending, c.PromptKind
		if c.TurnN != nil {
			a.Turn = c.TurnN
		}
		if c.TurnEpoch != nil {
			a.TurnEpoch = c.TurnEpoch
		}
		return a
	}
	if c.Status != "" {
		// A snapshot with a status is the pane's whole state, its input
		// prompt included: a turn that finished done ends a blocked prompt.
		setStatus()
		a.InputPending, a.InputPromptKind = &pending, c.PromptKind
	}
	a.Turn, a.TurnEpoch = c.TurnN, c.TurnEpoch
	done := c.CompletedUnixMs
	if done == 0 && a.LastCompletedTurn != nil {
		done = a.LastCompletedTurn.CompletedUnixMs
	}
	a.LastCompletedTurn = &herdrapi.LastCompletedTurn{Turn: *c.TurnN, TurnEpoch: *c.TurnEpoch, CompletedUnixMs: done, TurnOrigin: c.TurnOrigin}
	return a
}

// ApplyTo returns agents with c applied to its pane's row, or nil when no
// row has the pane.
func (c Change) ApplyTo(agents []herdrapi.AgentInfo, at time.Time) []herdrapi.AgentInfo {
	if c.PaneID == "" {
		return nil
	}
	i := slices.IndexFunc(agents, func(a herdrapi.AgentInfo) bool { return a.PaneID == c.PaneID })
	if i < 0 {
		return nil
	}
	next := slices.Clone(agents)
	next[i] = c.Apply(agents[i], at)
	return next
}

// EffectOf is what c does to agents: Patch (with the patched list), or
// ReloadUnlisted for an agent pane the list lacks, or Ignore for a pane
// with no agent (agent.list never lists a plain shell).
func (c Change) EffectOf(agents []herdrapi.AgentInfo, at time.Time) (Effect, []herdrapi.AgentInfo) {
	if patched := c.ApplyTo(agents, at); patched != nil {
		return Patch, patched
	}
	if c.PaneID == "" || c.Agent == nil {
		return Ignore, nil
	}
	return ReloadUnlisted, nil
}

// unlistedReloads allows one reload per unlisted pane until a list that
// started after the request publishes.
type unlistedReloads map[string]time.Time

func (u unlistedReloads) request(pane string, now time.Time) bool {
	if _, ok := u[pane]; ok {
		return false
	}
	u[pane] = now
	return true
}

// published forgets every request made before the list that started at
// start, which answered them.
func (u unlistedReloads) published(start time.Time) {
	for p, at := range u {
		if at.Before(start) {
			delete(u, p)
		}
	}
}

// ledgerCapacity bounds the ledger when lists keep failing.
const ledgerCapacity = 256

// ledger keeps the changes that arrived while an agent.list was in flight,
// so its possibly older snapshot cannot undo them. Take mark when a list
// starts; when it publishes, settle through the mark, then replay the rest
// onto the list.
type ledger struct {
	entries []ledgerEntry
	counter uint64
	// evicted is the index of the newest change dropped for capacity.
	evicted uint64
}

type ledgerEntry struct {
	index uint64
	c     Change
	at    time.Time
}

func (l *ledger) mark() uint64 { return l.counter }

func (l *ledger) record(c Change, at time.Time) {
	l.counter++
	l.entries = append(l.entries, ledgerEntry{l.counter, c, at})
	if n := len(l.entries) - ledgerCapacity; n > 0 {
		l.evicted = l.entries[n-1].index
		l.entries = slices.Delete(l.entries, 0, n)
	}
}

// replay applies every change recorded after mark, in arrival order;
// changes for panes absent from agents are skipped. complete is false
// when a change recorded after mark was dropped for capacity: the list
// cannot be brought up to date, and publishing it could undo that change
// (#38).
func (l *ledger) replay(agents []herdrapi.AgentInfo, mark uint64) (_ []herdrapi.AgentInfo, complete bool) {
	if l.evicted > mark {
		return agents, false
	}
	for _, e := range l.entries {
		if e.index <= mark {
			continue
		}
		if e.c.BackgroundWorkChanged || e.c.HibernatedChanged || e.c.WakeFailed {
			continue
		}
		if next := e.c.ApplyTo(agents, e.at); next != nil {
			agents = next
		}
	}
	return agents, true
}

// replayBackgroundWork applies any agent.background_work_changed events
// recorded after mark onto bg for panes present in agents.
func (l *ledger) replayBackgroundWork(bg map[string]herdrapi.AgentBackgroundWork, agents []herdrapi.AgentInfo, mark uint64) map[string]herdrapi.AgentBackgroundWork {
	for _, e := range l.entries {
		if e.index <= mark || !e.c.BackgroundWorkChanged {
			continue
		}
		if !slices.ContainsFunc(agents, func(a herdrapi.AgentInfo) bool { return a.PaneID == e.c.PaneID }) {
			continue
		}
		bg = setBackgroundWork(bg, e.c.PaneID, e.c.BackgroundWork)
	}
	return bg
}

func setBackgroundWork(bg map[string]herdrapi.AgentBackgroundWork, paneID string, bw herdrapi.AgentBackgroundWork) map[string]herdrapi.AgentBackgroundWork {
	if bw.Total() <= 0 {
		if bg != nil {
			delete(bg, paneID)
			if len(bg) == 0 {
				return nil
			}
		}
		return bg
	}
	if bg == nil {
		bg = make(map[string]herdrapi.AgentBackgroundWork)
	}
	bg[paneID] = bw
	return bg
}

// replayHibernation applies any pane.hibernated, pane.woke and pane.wake_failed
// events recorded after mark onto hib and wakeFailed for panes present in agents.
func (l *ledger) replayHibernation(
	hib map[string]herdrapi.PaneHibernation,
	wakeFailed map[string]string,
	agents []herdrapi.AgentInfo,
	mark uint64,
) (map[string]herdrapi.PaneHibernation, map[string]string) {
	// Drop stale wake errors for panes that are no longer hibernated or no longer listed.
	for paneID := range wakeFailed {
		if !slices.ContainsFunc(agents, func(a herdrapi.AgentInfo) bool { return a.PaneID == paneID }) || !hib[paneID].Hibernated {
			delete(wakeFailed, paneID)
		}
	}
	if len(wakeFailed) == 0 {
		wakeFailed = nil
	}
	for _, e := range l.entries {
		if e.index <= mark || (!e.c.HibernatedChanged && !e.c.WakeFailed) {
			continue
		}
		if !slices.ContainsFunc(agents, func(a herdrapi.AgentInfo) bool { return a.PaneID == e.c.PaneID }) {
			continue
		}
		if e.c.HibernatedChanged {
			hib = setHibernation(hib, e.c.PaneID, e.c.Hibernated, e.c.HibernatedSinceMs)
			wakeFailed = clearWakeFailed(wakeFailed, e.c.PaneID)
		} else if e.c.WakeFailed {
			wakeFailed = setWakeFailed(wakeFailed, e.c.PaneID, e.c.WakeError)
		}
	}
	return hib, wakeFailed
}

func setHibernation(hib map[string]herdrapi.PaneHibernation, paneID string, hibernated bool, since *uint64) map[string]herdrapi.PaneHibernation {
	if !hibernated {
		if hib != nil {
			delete(hib, paneID)
			if len(hib) == 0 {
				return nil
			}
		}
		return hib
	}
	if hib == nil {
		hib = make(map[string]herdrapi.PaneHibernation)
	}
	hib[paneID] = herdrapi.PaneHibernation{Hibernated: true, HibernatedSinceMs: since}
	return hib
}

// replaySetup applies the changes recorded after mark that carry what an
// agent needs, for panes present in agents.
func (l *ledger) replaySetup(setup map[string]string, agents []herdrapi.AgentInfo, mark uint64) map[string]string {
	for _, e := range l.entries {
		if e.index > mark && e.c.carriesSetup() && slices.ContainsFunc(agents, func(a herdrapi.AgentInfo) bool { return a.PaneID == e.c.PaneID }) {
			setup = setSetup(setup, e.c.PaneID, e.c.Setup)
		}
	}
	return setup
}

func setSetup(setup map[string]string, paneID, need string) map[string]string {
	if need == "" {
		delete(setup, paneID)
		return setup
	}
	if setup == nil {
		setup = make(map[string]string)
	}
	setup[paneID] = need
	return setup
}

func setWakeFailed(wf map[string]string, paneID, msg string) map[string]string {
	if wf == nil {
		wf = make(map[string]string)
	}
	if msg == "" {
		msg = "wake failed"
	}
	wf[paneID] = msg
	return wf
}

func clearWakeFailed(wf map[string]string, paneID string) map[string]string {
	if wf != nil {
		delete(wf, paneID)
		if len(wf) == 0 {
			return nil
		}
	}
	return wf
}

// settle forgets the changes recorded at or before mark.
func (l *ledger) settle(mark uint64) {
	l.entries = slices.DeleteFunc(l.entries, func(e ledgerEntry) bool { return e.index <= mark })
}

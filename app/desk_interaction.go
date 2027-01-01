package main

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"net/url"
	"path"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"github.com/egoist/mygo"
	"github.com/jerryfane/herdrup-desktop/internal/bridge"
	"github.com/jerryfane/herdrup-desktop/internal/engine"
	"github.com/jerryfane/herdrup-desktop/internal/gramstore"
	"github.com/jerryfane/herdrup-desktop/internal/herdr"
	"github.com/jerryfane/herdrup-desktop/internal/herdrapi"
)

// AgentView identifies one mounted detail view, not just a pane name. All writes
// require its token, and its lifetime ends on any connection/session change.
type AgentView struct {
	Token             string  `json:"token"`
	PaneID            string  `json:"paneID"`
	Name              string  `json:"name"`
	Harness           string  `json:"harness"`
	Heading           string  `json:"heading"`
	Group             string  `json:"group"`
	Status            string  `json:"status"`
	StatusSinceUnixMs *uint64 `json:"statusSinceUnixMs,omitempty"`
	// Hibernated is true when the pane is sleeping (capabilities.pane_hibernation).
	Hibernated bool `json:"hibernated,omitempty"`
	// HibernatedSinceMs is when the pane was hibernated, in unix milliseconds.
	HibernatedSinceMs *uint64 `json:"hibernatedSinceUnixMs,omitempty"`
	// WakeError is the last pane.wake_failed error while sleeping.
	WakeError string `json:"wakeError,omitempty"`
	Guest     bool   `json:"guest"`
	GuestGram bool   `json:"guestGram"`
	// GuestOwner names who shared a guest's agent: the question banner and
	// the answer card wait for them when the host keeps answers for the owner
	// (herdrup GuestPaneView.swift:557-575, ChatView.swift:1755-1758).
	GuestOwner string `json:"guestOwner,omitempty"`
	// GuestSelf is the name a guest's prompts carry: the chat names other
	// people's prompts, never the reader's own (ChatView.swift byline).
	GuestSelf     string `json:"guestSelf,omitempty"`
	PlainTerminal bool   `json:"plainTerminal"`
	// AskForm: the host answers omp's HTML-form asks (capabilities.ask_form).
	// A guest's gate advertises no capabilities, so for a guest herdr's
	// form_answerable on the pending ask decides alone.
	AskForm bool `json:"askForm"`
	// ChatUnsupported is true when the host's capabilities are known and do
	// not advertise agent_transcript (e.g. ordinary herdr), so agents open
	// directly in the terminal without attempting agent.transcript.
	ChatUnsupported bool `json:"chatUnsupported,omitempty"`
	// ShareUnsupported is true when the host runs ordinary herdr without
	// guest sharing support, so Share actions are hidden.
	ShareUnsupported bool `json:"shareUnsupported,omitempty"`
	// TranscriptAgy: the host serves Antigravity CLI (agy) transcripts
	// (capabilities.agent_transcript && capabilities.transcript_agy).
	TranscriptAgy bool `json:"transcriptAgy,omitempty"`
	// TranscriptClaude: the host serves Claude Code (claude) transcripts
	// (capabilities.agent_transcript && capabilities.transcript_claude).
	TranscriptClaude bool `json:"transcriptClaude,omitempty"`
	// TranscriptCodex: the host serves Codex (codex) transcripts
	// (capabilities.agent_transcript && capabilities.transcript_codex).
	TranscriptCodex bool `json:"transcriptCodex,omitempty"`
	// TopicTranscriptUnsupported: the host's capabilities are known and do
	// not advertise agent_transcript_topic, so topic conversations are unavailable.
	TopicTranscriptUnsupported bool `json:"topicTranscriptUnsupported,omitempty"`
	// TranscriptOwnerOrigin: the host marks the owner's app turns origin
	// "mine" (capabilities.transcript_owner_origin, herdr #630), so a turn
	// is the owner's app send only when marked. False for a guest (herdr never
	// tells guests), for a federated peer's pane (the peer serves its
	// transcript, and the host's ping does not describe the peer) and for
	// hosts whose ping does not advertise it.
	TranscriptOwnerOrigin bool `json:"transcriptOwnerOrigin,omitempty"`
	// TranscriptImages: the host serves `agent.transcript.image`
	// (capabilities.transcript_images, herdr#896).
	TranscriptImages bool `json:"transcriptImages,omitempty"`
	// GitmootMessageShow: the host serves `gitmoot.message.show`
	// (capabilities.gitmoot_message_show, herdr#943). Never true for guests.
	GitmootMessageShow bool `json:"gitmootMessageShow,omitempty"`
	// AgentCommands: the host serves `agent.commands.list` and `agent.commands.run`
	// (capabilities.agent_commands, herdr#1321) for this agent. Never true for guests, nor for
	// a federated peer's pane, which the host's ping does not describe.
	AgentCommands bool `json:"agentCommands,omitempty"`
	// SetupRequired is why the agent takes no message (herdr.Row); never set
	// for guests.
	SetupRequired string `json:"setupRequired,omitempty"`
	// AgentSignin: the host serves `agent.signin.*` (capabilities.agent_signin,
	// herdr#1320) for this agent. Never true for guests, nor for a federated
	// peer's pane, which herdr refuses.
	AgentSignin bool `json:"agentSignin,omitempty"`
	// TopicSessions: the topics the agent's session file already holds
	// (topic_sessions, read from disk): the page offers Topics before or
	// without a list answer (herdrup #745 topicsAvailable), and lists them
	// until the agent's first list answers.
	TopicSessions []TopicSession `json:"topicSessions"`
	// Cwd is the agent's working directory; omitted for guests and plain terminals.
	Cwd string `json:"cwd,omitempty"`
	// ScopeDirs holds the agent's working directory and, when the agent belongs
	// to a HerdrUp agent folder, the working directories of the other agents in
	// that folder. Used client-side to scope the terminal toolbar; omitted for
	// guests and plain terminals.
	ScopeDirs []string `json:"scopeDirs,omitempty"`
}

// TopicSession is one topic as the agent's session file records it: its id,
// its newest title and when it started (0 when the file doesn't say).
type TopicSession struct {
	TopicID   string `json:"topicID"`
	Title     string `json:"title"`
	CreatedMs uint64 `json:"createdMs"`
}

// topicSessions are an agent's topic_sessions as the page lists them, one
// without an id left out; never null (the page reads a list).
func topicSessions(sessions []herdrapi.AgentTopicSession) []TopicSession {
	out := []TopicSession{}
	for _, s := range sessions {
		if s.TopicID == "" {
			continue
		}
		session := TopicSession{TopicID: s.TopicID}
		if s.Title != nil {
			session.Title = *s.Title
		}
		if s.CreatedUnixMs != nil {
			session.CreatedMs = *s.CreatedUnixMs
		}
		out = append(out, session)
	}
	return out
}

type terminalOpening struct {
	stopped chan struct{}
	done    chan struct{}
	err     error
}

type interaction struct {
	AgentView
	at                  boardSession
	session             string // herdr session of the agent
	ctx                 context.Context
	cancel              context.CancelFunc
	client              *engine.Client
	mu                  sync.Mutex
	stream              *engine.PaneStream
	input               *engine.PaneInput
	unconfirmedInputErr error
	terminalOpen        *terminalOpening
	terminalCancel      context.CancelFunc
	terminalID          string
	terminalCtx         context.Context
	pollVisible         *atomic.Bool
	pollNudge           chan struct{}
	pollVisSeq          uint64
	pollLastText        string
	checkedFiles        map[string]string // file path asked for -> version whose resolved path was checked
	composer            *gramstore.Composer
	topicComposers      map[string]*gramstore.Composer
	recipient           string
	gramTarget          gramAgentTarget
	gramAttachments     map[string]bool // guarded by mu; IDs listed for this view only
	sendMu              sync.Mutex
	guestShare          guestShareRoute
	// pageBudget: herdr takes agent.transcript max_bytes (read with the view's link, under d.mu).
	pageBudget bool
	// topics is the agent's Topics watch (desk_topics.go).
	topics topicsState
	// folderMember: the view is a folder guest's, onto memberTerminal, the
	// terminal id the member had when it opened (agent.terminal_id). A pane
	// address can pass to another agent; herdr resolves a folder guest's
	// target by terminal id too, under the live folder scope, so every read
	// and write names the terminal (viewTarget).
	folderMember   bool
	memberTerminal string
	cwd            string
}

// viewTarget is the target every herdr call of the view names, reads
// (transcript, agent.read, topics list, pane stream, history, size) and
// writes (prompt, answer, topics, menu keys, terminal text) alike: the pane
// for the owner and a single-agent guest, the member's terminal for a folder
// guest. A folder member without a terminal id is neither read nor written:
// its pane address may name another agent by then. No view call names
// v.PaneID directly.
func (v *interaction) viewTarget() (string, error) {
	if !v.folderMember {
		return v.PaneID, nil
	}
	if v.memberTerminal == "" {
		return "", errNoMemberTerminal
	}
	return v.memberTerminal, nil
}

var errNoMemberTerminal = errors.New("this shared agent has no terminal id to read or write; reopen it from the folder")

type TerminalEvent struct {
	Token      string                    `json:"token"`
	StreamID   string                    `json:"streamID"`
	Frame      *herdrapi.PaneStreamFrame `json:"frame,omitempty"`
	Error      string                    `json:"error,omitempty"`
	InputError string                    `json:"inputError,omitempty"`
	// Reconnect: herdr ended the stream on purpose (stream_stalled,
	// stream_failed; herdr #410) and expects the app to open a new one.
	Reconnect bool `json:"reconnect,omitempty"`
	// HostGrid: true when the host owns the terminal grid (e.g. ordinary herdr
	// polled via pane.read without pane.set_pty_size). Sent on the polled reset
	// frame so the client locks to the host's grid as data.
	HostGrid bool `json:"hostGrid,omitempty"`
}

// streamEndedForReconnect reports whether herdr ended a pane stream on
// purpose for a slow or failed reader, asking the app to reconnect (#410).
func streamEndedForReconnect(err error) bool {
	var api *bridge.APIError
	return errors.As(err, &api) && (api.Code == "stream_stalled" || api.Code == "stream_failed")
}

var TerminalChanged = mygo.NewEvent[TerminalEvent]("terminal:changed")

// AgentScopeDirsUpdate delivers updated terminal-toolbar scope directories for
// the currently open agent view when the folder document or agent list changes.
type AgentScopeDirsUpdate struct {
	Token     string   `json:"token"`
	ScopeDirs []string `json:"scopeDirs,omitempty"`
}

var AgentScopeDirsChanged = mygo.NewEvent[AgentScopeDirsUpdate]("agent:scope-dirs")

// agentScopeDirs collects the agent's cwd and, when the agent belongs to a
// HerdrUp agent folder on the same machine, the cwds of the other same-machine
// agents in that folder.
func agentScopeDirs(agent herdrapi.AgentInfo, agents []herdrapi.AgentInfo, groups *herdr.Groups) []string {
	var dirs []string
	seen := make(map[string]struct{})
	add := func(raw *string) {
		if raw == nil {
			return
		}
		trimmed := strings.TrimSpace(*raw)
		if trimmed == "" {
			return
		}
		if _, ok := seen[trimmed]; ok {
			return
		}
		seen[trimmed] = struct{}{}
		dirs = append(dirs, trimmed)
	}
	add(agent.Cwd)
	localAgent := agent.MachineID == nil || strings.TrimSpace(*agent.MachineID) == ""
	if localAgent && groups != nil && agent.Name != nil {
		if name := strings.TrimSpace(*agent.Name); name != "" {
			if folder := herdr.FolderOf(*groups, name); folder != nil {
				for _, member := range folder.Members {
					for _, other := range agents {
						if other.MachineID != nil && strings.TrimSpace(*other.MachineID) != "" {
							continue
						}
						if other.Name != nil && strings.TrimSpace(*other.Name) == member {
							add(other.Cwd)
						}
					}
				}
			}
		}
	}
	return dirs
}

// syncInteractionScopeDirsLocked recomputes the open agent view's folder scope
// directories and broadcasts an update only when the list actually changed.
// d.mu must be held.
func (d *Desk) syncInteractionScopeDirsLocked(l *link, doc *herdr.Groups) {
	v := d.interaction
	if v == nil || v.at.link != l || v.Guest {
		return
	}
	i := slices.IndexFunc(l.agents, func(a herdrapi.AgentInfo) bool { return a.PaneID == v.PaneID })
	if i < 0 {
		return
	}
	next := agentScopeDirs(l.agents[i], l.agents, doc)
	if slices.Equal(v.ScopeDirs, next) {
		return
	}
	v.ScopeDirs = next
	AgentScopeDirsChanged.Broadcast(AgentScopeDirsUpdate{Token: v.Token, ScopeDirs: next})
}

func (d *Desk) OpenAgentView(target AgentTarget, token string) (AgentView, error) {
	if token == "" || len(token) > 128 {
		return AgentView{}, errors.New("invalid view token")
	}
	d.mu.Lock()
	l := d.link
	if l == nil || (l.client == nil && l.guest == nil && !l.demo) || l.lifetime() == nil || l.id != target.MachineID || sessionKey(l.session) != sessionKey(target.Session) {
		d.mu.Unlock()
		return AgentView{}, errors.New("agent belongs to another connection or session")
	}
	i := slices.IndexFunc(l.agents, func(a herdrapi.AgentInfo) bool { return a.PaneID == target.PaneID })
	var agent herdrapi.AgentInfo
	if i >= 0 {
		agent = l.agents[i]
	} else if created := d.creation; created != nil && d.currentLocked(created.at) && created.ctx.Err() == nil &&
		created.created != nil && created.created.PaneID == target.PaneID {
		agent = *created.created
	} else {
		d.mu.Unlock()
		return AgentView{}, errors.New("agent is no longer on this board")
	}
	at := boardSession{l, l.client, l.sessionGen}
	client, err := l.engineLocked()
	if err != nil {
		d.mu.Unlock()
		return AgentView{}, err
	}
	ctx, cancel := context.WithCancel(l.lifetime())
	name := herdr.DisplayName(agent)
	harness := ""
	if agent.Agent != nil {
		harness = *agent.Agent
	}
	parts := []string{name}
	if harness != "" && harness != name {
		parts = append(parts, harness)
	}
	if dir := herdr.WorkingDirectory(agent); dir != "" {
		folder := path.Base(dir)
		if folder != "" && folder != "/" && folder != "." && !slices.Contains(parts, folder) {
			parts = append(parts, folder)
		}
	}
	group := herdr.GroupOf(agent, true)
	// The machine as its guests see it (link.shareLabel), not the
	// connection's user@host that ConnState.Machine shows. Its own says
	// the connected host serves the transcript itself: a federated peer's
	// pane is served by that peer, which the host's ping does not describe.
	share := linkShareRoute(l, agent, name)
	access := l.access.Load()
	hib := l.hibernation[agent.PaneID]
	wakeErr := l.wakeFailed[agent.PaneID]
	v := &interaction{
		AgentView: AgentView{
			Token: token, PaneID: agent.PaneID, Name: name, Harness: harness,
			Heading: strings.Join(parts, " · "), Group: group.Key(), Status: group.Label(),
			StatusSinceUnixMs: agent.StatusSinceUnixMs,
			Hibernated:        hib.Hibernated,
			HibernatedSinceMs: hib.HibernatedSinceMs,
			WakeError:         wakeErr,
			Guest:             l.guest != nil, GuestGram: l.guest != nil && l.guest.Features().Gram,
			GuestOwner: guestOwner(l), GuestSelf: guestSelf(l),
			AskForm:          l.guest != nil || herdrapi.CapabilityAskForm.Supported(l.caps),
			ChatUnsupported:  l.guest == nil && l.caps != nil && !herdrapi.CapabilityAgentTranscript.Supported(l.caps),
			ShareUnsupported: l.guest == nil && l.client != nil && l.client.UsingRemoteBridge(),
			TranscriptAgy: l.guest == nil &&
				herdrapi.CapabilityAgentTranscript.Supported(l.caps) &&
				l.transcriptAgy,
			TranscriptClaude: l.guest == nil &&
				herdrapi.CapabilityAgentTranscript.Supported(l.caps) &&
				l.transcriptClaude,
			TranscriptCodex: l.guest == nil &&
				herdrapi.CapabilityAgentTranscript.Supported(l.caps) &&
				l.transcriptCodex,
			TopicTranscriptUnsupported: l.guest == nil && l.caps != nil && herdrapi.CapabilityAgentTopics.Supported(l.caps) && !herdrapi.CapabilityAgentTranscriptTopic.Supported(l.caps),
			TranscriptOwnerOrigin:      share.own && herdrapi.CapabilityTranscriptOwnerOrigin.Supported(l.caps),
			TranscriptImages:           l.guest == nil && herdrapi.CapabilityAgentTranscript.Supported(l.caps) && l.transcriptImages,
			GitmootMessageShow:         l.guest == nil && l.gitmootMessageShow,
			AgentCommands:              share.own && l.agentCommands,
			SetupRequired:              l.setupRequired[agent.PaneID],
			AgentSignin:                share.own && l.agentSignin,
			TopicSessions:              topicSessions(agent.TopicSessions),
			Cwd: func() string {
				if l.guest != nil || agent.Cwd == nil {
					return ""
				}
				return strings.TrimSpace(*agent.Cwd)
			}(),
			ScopeDirs: func() []string {
				if l.guest != nil {
					return nil
				}
				var doc *herdr.Groups
				if l.groups != nil {
					doc = l.groups.document()
				}
				return agentScopeDirs(agent, l.agents, doc)
			}(),
		},
		at: at, session: l.session, ctx: ctx, cancel: cancel, client: client,
		guestShare:     share,
		pageBudget:     l.guest == nil && herdrapi.CapabilityTranscriptMaxBytes.Supported(l.caps),
		folderMember:   l.guest != nil && access != nil && access.IsFolder(),
		memberTerminal: agent.TerminalID,
	}
	if agent.Name != nil {
		v.recipient = strings.TrimSpace(*agent.Name)
	}
	v.gramTarget = gramAgentTarget{routingName: v.recipient, pane: agent.PaneID}
	if agent.MachineID != nil {
		v.gramTarget.machineID = strings.TrimSpace(*agent.MachineID)
	}
	if agent.MachineLabel != nil {
		v.gramTarget.machineLabel = strings.TrimSpace(*agent.MachineLabel)
	}
	if agent.Cwd != nil {
		v.cwd = *agent.Cwd
	}
	return d.mountInteractionLocked(v), nil
}

// mountInteractionLocked publishes the view and releases d.mu.
func (d *Desk) mountInteractionLocked(v *interaction) AgentView {
	v.composer = d.newPaneComposer(v)
	old := d.interaction
	d.interaction = v
	tools := d.drainToolTerminalsLocked()
	view := v.AgentView
	d.mu.Unlock()
	if old != nil {
		old.cancel()
		d.closeSitesAndPagesForPane(old.Token, old.PaneID)
	}
	for _, tv := range tools {
		tv.cancel()
	}
	return view
}

// mountToolTerminalLocked registers a Chat Tools shell view alongside d.interaction
// without cancelling the open agent view, and releases d.mu.
func (d *Desk) mountToolTerminalLocked(v *interaction) AgentView {
	if d.toolTerminals == nil {
		d.toolTerminals = make(map[string]*interaction)
	}
	old := d.toolTerminals[v.Token]
	d.toolTerminals[v.Token] = v
	view := v.AgentView
	d.mu.Unlock()
	if old != nil {
		old.cancel()
		d.closeSitesAndPagesForPane(old.Token, old.PaneID)
	}
	return view
}

func (d *Desk) drainToolTerminalsLocked() []*interaction {
	if len(d.toolTerminals) == 0 {
		return nil
	}
	tools := make([]*interaction, 0, len(d.toolTerminals))
	for tok, tv := range d.toolTerminals {
		tools = append(tools, tv)
		delete(d.toolTerminals, tok)
	}
	return tools
}

func (d *Desk) agentView(token string) (*interaction, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	v := d.interaction
	if v == nil || v.Token != token || !d.currentLocked(v.at) || v.ctx.Err() != nil {
		return nil, errors.New("agent view changed; request was not sent")
	}
	return v, nil
}

func (d *Desk) terminalView(token string) (*interaction, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	v := d.interaction
	if v == nil || v.Token != token {
		v = d.toolTerminals[token]
	}
	if v == nil || !d.currentLocked(v.at) || v.ctx.Err() != nil {
		return nil, errors.New("agent view changed; request was not sent")
	}
	return v, nil
}

func (d *Desk) CloseAgentView(token string) {
	d.mu.Lock()
	if tv, ok := d.toolTerminals[token]; ok {
		delete(d.toolTerminals, token)
		d.mu.Unlock()
		tv.cancel()
		return
	}
	v := d.interaction
	var tools []*interaction
	if v != nil && v.Token == token {
		d.interaction = nil
		tools = d.drainToolTerminalsLocked()
	} else {
		v = nil
	}
	d.mu.Unlock()
	if v != nil {
		v.cancel()
		d.closeSitesAndPagesForPane(v.Token, v.PaneID)
	}
	for _, tv := range tools {
		tv.cancel()
	}
}

func viewRequest(parent, view context.Context) (context.Context, context.CancelFunc) {
	ctx, cancel := context.WithCancel(parent)
	stop := context.AfterFunc(view, cancel)
	return ctx, func() { stop(); cancel() }
}

const (
	defaultPaneStreamSilenceTimeout = 35 * time.Second
	defaultTerminalBatchWindow      = 12 * time.Millisecond
	defaultTerminalBatchMaxBytes    = 64 * 1024
)

var (
	paneStreamSilenceTimeout = defaultPaneStreamSilenceTimeout
	terminalBatchWindow      = defaultTerminalBatchWindow
	terminalBatchMaxBytes    = defaultTerminalBatchMaxBytes
	emitTerminalEvent        = func(ev TerminalEvent) { _ = TerminalChanged.Broadcast(ev) }
	// Adaptive polling cadence when pane.stream is unsupported (ordinary herdr).
	panePollFastInterval = 350 * time.Millisecond
	panePollCalmSteps    = []time.Duration{
		500 * time.Millisecond,
		1000 * time.Millisecond,
		1500 * time.Millisecond,
		2500 * time.Millisecond,
	}
	panePollNudgeDelay = 80 * time.Millisecond
)

func (v *interaction) nudgePoll() {
	v.mu.Lock()
	ch := v.pollNudge
	v.mu.Unlock()
	if ch == nil {
		return
	}
	select {
	case ch <- struct{}{}:
	default:
	}
}

// normalizePaneReadANSI converts bare LF to CRLF so xterm starts every line
// at column 0 when rendering a pane.read ANSI snapshot.
func normalizePaneReadANSI(text string) string {
	text = strings.ReplaceAll(text, "\r\n", "\n")
	return strings.ReplaceAll(text, "\n", "\r\n")
}

// formatPaneReadRedraw redraws the visible screen in place without resetting
// xterm state. Clearing each line with EL 2 before writing avoids erasing the
// final cell of a full-width line (where xterm has pending wrap) and avoids
// bare trailing CR wiping the line before EL 0.
func formatPaneReadRedraw(text string) string {
	text = strings.ReplaceAll(text, "\r\n", "\n")
	lines := strings.Split(text, "\n")
	var b strings.Builder
	b.Grow(len(text) + len(lines)*6 + 20)
	b.WriteString("\x1b[?25l\x1b[H")
	for i, line := range lines {
		if i > 0 {
			b.WriteString("\r\n")
		}
		b.WriteString("\x1b[2K")
		b.WriteString(strings.TrimRight(line, "\r"))
	}
	b.WriteString("\x1b[J\x1b[?25h")
	return b.String()
}

const (
	defaultRemotePaneCols          = 120
	maxRemotePaneCols              = 1000 // the limits of TerminalSize
	maxRemotePaneRows              = 500
	ordinaryHistoryMaxLines        = uint32(1000)
	ordinaryHistoryRecentCursor    = "ordinary:recent"
	ordinaryHistoryTruncatedPrefix = "ordinary:truncated:"
	ordinaryHistoryLimitMessage    = "This version of herdr only provides the last 1,000 lines."
)

// maxVisibleANSICols returns the maximum visible column width across lines of
// an ANSI-formatted pane.read snapshot (skipping CSI/OSC/ESC sequences),
// capped at maxRemotePaneCols.
func maxVisibleANSICols(text string) uint16 {
	var maxCols, cur int
	i := 0
	for i < len(text) {
		b := text[i]
		if b == '\r' {
			i++
			continue
		}
		if b == '\n' {
			if cur > maxCols {
				maxCols = cur
			}
			cur = 0
			i++
			continue
		}
		if b == 0x1b {
			i = skipANSISequence(text, i)
			continue
		}
		if b < 0x20 || b == 0x7f {
			i++
			continue
		}
		r, size := utf8.DecodeRuneInString(text[i:])
		i += size
		if r >= 0x1100 {
			cur += 2
		} else {
			cur++
		}
	}
	if cur > maxCols {
		maxCols = cur
	}
	if maxCols > maxRemotePaneCols {
		maxCols = maxRemotePaneCols
	}
	return uint16(maxCols)
}

// resolveRemotePaneGrid computes the remote pane's terminal grid from
// pane.list (scroll.viewport_rows), pane.layout (area/rect/zoomed), and the
// visible ANSI text. Rows always come from scroll.viewport_rows when present
// because pane.layout rect reflects split geometry rather than the pane's PTY
// size (especially when zoomed or split without an attached client). Columns
// never go below the real width: use layout.area.width when zoomed or when
// viewport_rows >= rect.height (an unresized split pane), fall back to
// defaultRemotePaneCols (120) when layout has no width, and never go below the
// widest visible line in text.
func resolveRemotePaneGrid(paneID string, list *herdrapi.ResponseResultPaneList, layout *herdrapi.ResponseResultPaneLayout, text string) (uint16, uint16) {
	var rows, cols uint16
	if list != nil {
		for _, p := range list.Panes {
			if p.PaneID == paneID && p.Scroll != nil && p.Scroll.ViewportRows > 0 {
				vr := p.Scroll.ViewportRows
				if vr > maxRemotePaneRows {
					vr = maxRemotePaneRows
				}
				rows = uint16(vr)
				break
			}
		}
	}
	var rectW, rectH, areaW, areaH uint16
	var zoomedFocused bool
	if layout != nil {
		areaW, areaH = layout.Layout.Area.Width, layout.Layout.Area.Height
		zoomedFocused = layout.Layout.Zoomed && layout.Layout.FocusedPaneID == paneID
		for _, p := range layout.Layout.Panes {
			if p.PaneID == paneID {
				rectW, rectH = p.Rect.Width, p.Rect.Height
				break
			}
		}
	}
	if rows == 0 {
		if zoomedFocused && areaH > 0 {
			rows = areaH
		} else if rectH > 0 {
			rows = rectH
		} else if areaH > 0 {
			rows = areaH
		}
	}
	if zoomedFocused && areaW > 0 {
		cols = areaW
	} else if rows > 0 && rectH > 0 && rows >= rectH && areaW > rectW {
		cols = areaW
	} else if rectW > 0 {
		cols = rectW
	} else if areaW > 0 {
		cols = areaW
	}
	if rows > 0 && cols == 0 {
		cols = defaultRemotePaneCols
	}
	if lineCols := maxVisibleANSICols(text); lineCols > cols {
		cols = lineCols
	}
	if cols > maxRemotePaneCols {
		cols = maxRemotePaneCols
	}
	return cols, rows
}

func skipANSISequence(s string, i int) int {
	i++
	if i == len(s) {
		return i
	}
	switch s[i] {
	case '[':
		i++
		for i < len(s) && (s[i] < 0x40 || s[i] > 0x7e) {
			i++
		}
		return min(i+1, len(s))
	case ']':
		i++
		for i < len(s) {
			if s[i] == 0x07 {
				return i + 1
			}
			if s[i] == 0x1b && i+1 < len(s) && s[i+1] == '\\' {
				return i + 2
			}
			i++
		}
		return i
	default:
		return i + 1
	}
}

func blankANSILine(s string) bool {
	for len(s) > 0 {
		s = strings.TrimLeft(s, " \t\r")
		if len(s) == 0 {
			return true
		}
		if s[0] != 0x1b {
			return false
		}
		s = s[skipANSISequence(s, 0):]
	}
	return true
}

func splitNormalizedLines(text string) []string {
	text = strings.ReplaceAll(text, "\r\n", "\n")
	if text == "" {
		return nil
	}
	lines := strings.Split(text, "\n")
	for i, line := range lines {
		lines[i] = strings.TrimRight(line, "\r")
	}
	return lines
}

func trimTrailingBlankLines(lines []string) []string {
	end := len(lines)
	for end > 0 && blankANSILine(lines[end-1]) {
		end--
	}
	return lines[:end]
}

func equalLineSlice(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

// Recent ends at the live cursor or last content row, not necessarily
// the physical bottom. Even a one-row live tail must leave a history row.
func outsideOrdinaryHistory(scroll herdrapi.PaneScrollInfo) bool {
	return scroll.OffsetFromBottom >= uint64(ordinaryHistoryMaxLines)-1
}

// Stock herdr omits empty trailing rows from both ANSI reads. The start of
// the live screen is therefore between (limit - height) and (returned - 1),
// capped by the actual scrollback depth. Subtract the host offset to locate
// the viewed screen. Only consider that narrow band, never a later copy. The
// screen can begin at or before the first returned row: then nothing earlier
// is known, and a copy further down must not stand in for it.
func extractOrdinaryScrollback(recentText, visibleText string, scroll herdrapi.PaneScrollInfo) (string, int) {
	const limit = int(ordinaryHistoryMaxLines)
	if outsideOrdinaryHistory(scroll) || scroll.ViewportRows == 0 || scroll.ViewportRows > uint64(limit) {
		return "", 0
	}
	visible := trimTrailingBlankLines(splitNormalizedLines(visibleText))
	recent := trimTrailingBlankLines(splitNormalizedLines(recentText))
	height, offset := int(scroll.ViewportRows), int(scroll.OffsetFromBottom)
	if len(recent) == 0 || len(visible) > height {
		return "", 0
	}
	depth := int(min(scroll.MaxOffsetFromBottom, uint64(limit)))
	first := min(depth, limit-height) - offset
	last := min(depth, len(recent)-1) - offset
	if offset == 0 && len(visible) > 0 {
		// At the live tail the visible prefix gives an exact boundary.
		first = len(recent) - len(visible)
		last = min(first, depth)
	} else if offset == 0 || last < first {
		// A cleared screen reserves its entire grid in the window. Blank
		// rows at the end of retained history can also be absent.
		first = min(first, len(recent))
		last = first
	}
	for start := max(first, 1-height); start <= last; start++ {
		end := min(start+height, len(recent))
		above := min(max(-start, 0), len(visible))
		if !equalLineSlice(trimTrailingBlankLines(recent[max(start, 0):end]), visible[above:]) {
			continue
		}
		if start <= 0 {
			return "", 0
		}
		return strings.Join(recent[:start], "\r\n") + "\x1b[0m\r\n", start
	}
	return "", 0
}

// ordinaryTruncatedCursor marks a page that reached the server's line limit,
// with the host position it was read at: only a move from there can show more.
func ordinaryTruncatedCursor(scroll herdrapi.PaneScrollInfo) string {
	return fmt.Sprintf("%s%d:%d:%d", ordinaryHistoryTruncatedPrefix, scroll.MaxOffsetFromBottom, scroll.OffsetFromBottom, scroll.ViewportRows)
}

// fetchRemotePaneGrid queries the remote pane's real grid size and scrollback
// depth from pane.list (scroll.viewport_rows, scroll.max_offset_from_bottom)
// and pane.layout (area/rect/zoomed).
func fetchRemotePaneGrid(ctx context.Context, client *engine.Client, paneID, text string) (uint16, uint16, herdrapi.PaneScrollInfo) {
	var listPtr *herdrapi.ResponseResultPaneList
	if list, err := client.PaneList(ctx); err == nil {
		listPtr = &list
	}
	var layoutPtr *herdrapi.ResponseResultPaneLayout
	if layout, err := client.PaneLayout(ctx, paneID); err == nil {
		layoutPtr = &layout
	}
	cols, rows := resolveRemotePaneGrid(paneID, listPtr, layoutPtr, text)
	return cols, rows, paneScrollInfo(listPtr, paneID)
}

func paneScrollInfo(list *herdrapi.ResponseResultPaneList, paneID string) herdrapi.PaneScrollInfo {
	if list != nil {
		for _, p := range list.Panes {
			if p.PaneID == paneID && p.Scroll != nil {
				return *p.Scroll
			}
		}
	}
	return herdrapi.PaneScrollInfo{}
}

// startPaneReadPoller polls pane.read (visible ANSI) when pane.stream is not
// supported by the server. It emits the initial screen as a reset frame (with
// any initial scrollback snapshot), then redraws in place only when revision or
// text changes, slows down calmly when idle, wakes promptly on input via nudge,
// and pauses completely while visible is false. It never performs bulk recent
// reads during polling; if scrollback appears later, it advertises an on-demand
// history cursor for TerminalHistory.
func startPaneReadPoller(
	ctx context.Context,
	client *engine.Client,
	paneID string,
	initial herdrapi.ResponseResultPaneRead,
	initCols, initRows uint16,
	initHistory, initCursor string,
	token, streamID string,
	visible *atomic.Bool,
	nudge <-chan struct{},
	onSnapshot func(text string),
	emit func(TerminalEvent),
) {
	// Read once here: the poller outlives its caller, tests set these.
	fastInterval, calmSteps, nudgeDelay := panePollFastInterval, panePollCalmSteps, panePollNudgeDelay
	var seq uint64 = 1
	lastRev := initial.Read.Revision
	lastText := initial.Read.Text
	curCols, curRows := initCols, initRows
	initData := base64.StdEncoding.EncodeToString([]byte(normalizePaneReadANSI(lastText)))
	resetFrame := &herdrapi.PaneStreamFrame{
		Stream:  herdrapi.PaneStreamTag,
		Frame:   herdrapi.PaneStreamFrameReset,
		Epoch:   1,
		Seq:     seq,
		DataB64: &initData,
	}
	if initHistory != "" {
		h := base64.StdEncoding.EncodeToString([]byte(initHistory))
		resetFrame.HistoryB64 = &h
	}
	if initCursor != "" {
		c := initCursor
		resetFrame.HistoryCursor = &c
	}
	if curCols > 0 && curRows > 0 {
		c, r := curCols, curRows
		resetFrame.Cols = &c
		resetFrame.Rows = &r
	}
	// Emit the initial reset frame synchronously before StartTerminal returns
	// so the client learns hostGrid=true before its first fit/resize pass.
	emit(TerminalEvent{
		Token:    token,
		StreamID: streamID,
		Frame:    resetFrame,
		HostGrid: true,
	})

	go func() {
		idleStep := 0
		nextDelay := fastInterval
		format := herdrapi.ReadFormatAnsi

		for {
			if ctx.Err() != nil {
				return
			}
			// Pause polling completely while the terminal is not visible.
			if !visible.Load() {
				select {
				case <-ctx.Done():
					return
				case <-nudge:
					if visible.Load() {
						idleStep = 0
						nextDelay = fastInterval
					} else {
						continue
					}
				}
			} else {
				timer := time.NewTimer(nextDelay)
				nudged := false
				select {
				case <-ctx.Done():
					timer.Stop()
					return
				case <-nudge:
					timer.Stop()
					nudged = true
				case <-timer.C:
				}
				if nudged {
					if !visible.Load() {
						continue
					}
					idleStep = 0
					if nudgeDelay > 0 {
						settle := time.NewTimer(nudgeDelay)
						select {
						case <-ctx.Done():
							settle.Stop()
							return
						case <-settle.C:
						}
					}
				}
			}

			if ctx.Err() != nil || !visible.Load() {
				continue
			}

			rctx, cancel := context.WithTimeout(ctx, 10*time.Second)
			res, err := client.PaneRead(rctx, herdrapi.PaneReadParams{
				PaneID: paneID,
				Source: herdrapi.ReadSourceVisible,
				Format: &format,
			})
			cancel()
			if ctx.Err() != nil {
				return
			}
			if err != nil {
				var api *bridge.APIError
				if errors.As(err, &api) && (api.Code == "pane_not_found" || api.Code == "agent_not_found") {
					emit(TerminalEvent{
						Token:    token,
						StreamID: streamID,
						Frame: &herdrapi.PaneStreamFrame{
							Stream: herdrapi.PaneStreamTag,
							Frame:  herdrapi.PaneStreamFrameExited,
							Epoch:  1,
							Seq:    seq + 1,
						},
					})
					return
				}
				// Transient read error: step back calmly.
				if idleStep < len(calmSteps)-1 {
					idleStep++
				}
				nextDelay = calmSteps[idleStep]
				continue
			}

			if res.Read.Revision != lastRev || res.Read.Text != lastText {
				gctx, gcancel := context.WithTimeout(ctx, 5*time.Second)
				newCols, newRows, scroll := fetchRemotePaneGrid(gctx, client, paneID, res.Read.Text)
				gcancel()
				if ctx.Err() != nil {
					return
				}
				if newCols > 0 && newRows > 0 && (newCols != curCols || newRows != curRows) {
					curCols, curRows = newCols, newRows
					seq++
					c, r := curCols, curRows
					emit(TerminalEvent{
						Token:    token,
						StreamID: streamID,
						Frame: &herdrapi.PaneStreamFrame{
							Stream: herdrapi.PaneStreamTag,
							Frame:  herdrapi.PaneStreamFrameResize,
							Epoch:  1,
							Seq:    seq,
							Cols:   &c,
							Rows:   &r,
						},
					})
				}
				lastRev = res.Read.Revision
				lastText = res.Read.Text
				onSnapshot(lastText)
				seq++
				data := base64.StdEncoding.EncodeToString([]byte(formatPaneReadRedraw(lastText)))
				dataFrame := &herdrapi.PaneStreamFrame{
					Stream:  herdrapi.PaneStreamTag,
					Frame:   herdrapi.PaneStreamFrameData,
					Epoch:   1,
					Seq:     seq,
					DataB64: &data,
				}
				// A snapshot is not a page: output can move more rows off screen
				// even after the host's scrollback has reached its limit.
				if scroll.MaxOffsetFromBottom > 0 {
					c := ordinaryHistoryRecentCursor
					dataFrame.HistoryCursor = &c
				}
				emit(TerminalEvent{
					Token:    token,
					StreamID: streamID,
					Frame:    dataFrame,
				})
				idleStep = 0
				nextDelay = fastInterval
			} else {
				if idleStep < len(calmSteps) {
					nextDelay = calmSteps[idleStep]
					if idleStep < len(calmSteps)-1 {
						idleStep++
					}
				}
			}
		}
	}()
}

type paneStreamRead struct {
	frame *herdrapi.PaneStreamFrame
	err   error
}

// startPaneStreamPump starts draining stream immediately (with a silence
// watchdog exceeding herdr's 20s heartbeat) and batches bursty data frames on
// a short cadence so heavy PTY output never floods mygo's shared IPC outbox.
func startPaneStreamPump(ctx context.Context, stream *engine.PaneStream, token, streamID string, emit func(TerminalEvent)) {
	silenceTimeout := paneStreamSilenceTimeout
	batchWindow := terminalBatchWindow
	batchMaxBytes := terminalBatchMaxBytes

	reads := make(chan paneStreamRead, 64)
	go func() {
		defer close(reads)
		defer stream.Close()
		for {
			var timedOut atomic.Bool
			var watchdog *time.Timer
			if silenceTimeout > 0 {
				watchdog = time.AfterFunc(silenceTimeout, func() {
					timedOut.Store(true)
					_ = stream.Close()
				})
			}
			frame, err := stream.Next()
			if watchdog != nil {
				watchdog.Stop()
			}
			if ctx.Err() != nil {
				return
			}
			if err != nil {
				if timedOut.Load() {
					err = &engine.StreamError{
						Method: "pane.stream",
						APIError: &bridge.APIError{
							Code:    "stream_stalled",
							Message: "terminal stream timed out waiting for server activity",
						},
					}
				}
				select {
				case reads <- paneStreamRead{err: err}:
				case <-ctx.Done():
				}
				return
			}
			select {
			case reads <- paneStreamRead{frame: frame}:
			case <-ctx.Done():
				return
			}
		}
	}()

	go runPaneStreamBatcher(ctx, reads, token, streamID, batchWindow, batchMaxBytes, emit)
}

func runPaneStreamBatcher(
	ctx context.Context,
	reads <-chan paneStreamRead,
	token, streamID string,
	window time.Duration,
	maxBytes int,
	emit func(TerminalEvent),
) {
	var (
		pending      []byte
		pendingEpoch uint64
		pendingSeq   uint64
		pendingLag   bool
		hasPending   bool
		lastEmit     time.Time
		timer        *time.Timer
		timerCh      <-chan time.Time
	)

	stopTimer := func() {
		if timer != nil {
			if !timer.Stop() {
				select {
				case <-timer.C:
				default:
				}
			}
			timer = nil
			timerCh = nil
		}
	}

	flush := func() {
		stopTimer()
		if !hasPending {
			return
		}
		encoded := base64.StdEncoding.EncodeToString(pending)
		frame := &herdrapi.PaneStreamFrame{
			Stream:  herdrapi.PaneStreamTag,
			Frame:   herdrapi.PaneStreamFrameData,
			Epoch:   pendingEpoch,
			Seq:     pendingSeq,
			DataB64: &encoded,
			Lagged:  pendingLag,
		}
		if maxBytes > 0 && cap(pending) > 2*maxBytes {
			pending = nil
		} else {
			pending = pending[:0]
		}
		pendingLag = false
		hasPending = false
		lastEmit = time.Now()
		emit(TerminalEvent{Token: token, StreamID: streamID, Frame: frame})
	}

	defer stopTimer()

	for {
		select {
		case <-ctx.Done():
			return
		case <-timerCh:
			timer = nil
			timerCh = nil
			if ctx.Err() != nil {
				return
			}
			flush()
		case item, ok := <-reads:
			if !ok || ctx.Err() != nil {
				return
			}
			if item.err != nil {
				flush()
				emit(TerminalEvent{
					Token:     token,
					StreamID:  streamID,
					Error:     item.err.Error(),
					Reconnect: streamEndedForReconnect(item.err),
				})
				return
			}
			f := item.frame
			if f == nil {
				continue
			}
			if window <= 0 || f.Frame != herdrapi.PaneStreamFrameData || f.DataB64 == nil {
				flush()
				emit(TerminalEvent{Token: token, StreamID: streamID, Frame: f})
				continue
			}
			now := time.Now()
			if !hasPending && (lastEmit.IsZero() || now.Sub(lastEmit) >= window) {
				lastEmit = now
				emit(TerminalEvent{Token: token, StreamID: streamID, Frame: f})
				continue
			}
			raw, err := base64.StdEncoding.DecodeString(*f.DataB64)
			if err != nil {
				flush()
				lastEmit = now
				emit(TerminalEvent{Token: token, StreamID: streamID, Frame: f})
				continue
			}
			if hasPending && f.Epoch != pendingEpoch {
				flush()
			}
			if !hasPending {
				pendingEpoch = f.Epoch
				hasPending = true
			}
			pendingSeq = f.Seq
			pendingLag = pendingLag || f.Lagged
			pending = append(pending, raw...)
			if maxBytes > 0 && len(pending) >= maxBytes {
				flush()
				continue
			}
			if timer == nil {
				delay := window - now.Sub(lastEmit)
				if delay <= 0 {
					flush()
				} else {
					timer = time.NewTimer(delay)
					timerCh = timer.C
				}
			}
		}
	}
}

func (d *Desk) StartTerminal(token, streamID string) (retErr error) {
	if streamID == "" || len(streamID) > 128 {
		return errors.New("invalid terminal identity")
	}
	v, err := d.terminalView(token)
	if err != nil {
		return err
	}
	v.mu.Lock()
	if v.ctx.Err() != nil {
		v.mu.Unlock()
		return errors.New("agent view changed; request was not sent")
	}
	if v.terminalOpen != nil && v.terminalID == streamID {
		open := v.terminalOpen
		viewCtx := v.ctx
		v.mu.Unlock()
		select {
		case <-open.done:
			return open.err
		case <-open.stopped:
			return context.Canceled
		case <-viewCtx.Done():
			return viewCtx.Err()
		}
	}
	if v.terminalID != "" || v.stream != nil || v.pollVisible != nil {
		same := (v.stream != nil || v.pollVisible != nil) && v.terminalID == streamID
		v.mu.Unlock()
		if same {
			return nil
		}
		return errors.New("another terminal surface is already open")
	}
	paneID, err := v.viewTarget()
	if err != nil {
		v.mu.Unlock()
		return err
	}
	ctx, cancel := context.WithCancel(v.ctx)
	open := &terminalOpening{stopped: make(chan struct{}), done: make(chan struct{})}
	v.terminalOpen = open
	v.terminalID = streamID
	v.terminalCancel = cancel
	client := v.client
	v.mu.Unlock()
	defer func() {
		open.err = retErr
		close(open.done)
	}()

	history := uint64(1000)
	stream, err := client.PaneStream(ctx, herdrapi.PaneStreamParams{PaneID: paneID, ScrollbackLines: &history, ViewerID: &streamID})
	var pollInitial *herdrapi.ResponseResultPaneRead
	var pollCols, pollRows uint16
	var pollScroll herdrapi.PaneScrollInfo
	var pollInitHistory, pollInitCursor string
	if err != nil {
		var unsupported *engine.ErrUnsupported
		if errors.As(err, &unsupported) {
			format := herdrapi.ReadFormatAnsi
			readRes, readErr := client.PaneRead(ctx, herdrapi.PaneReadParams{
				PaneID: paneID,
				Source: herdrapi.ReadSourceVisible,
				Format: &format,
			})
			if readErr == nil {
				pollInitial = &readRes
				pollCols, pollRows, pollScroll = fetchRemotePaneGrid(ctx, client, paneID, readRes.Read.Text)
				if outsideOrdinaryHistory(pollScroll) {
					pollInitCursor = ordinaryHistoryRecentCursor
				} else if pollScroll.MaxOffsetFromBottom > 0 {
					lines := ordinaryHistoryMaxLines
					recentRes, recentErr := client.PaneRead(ctx, herdrapi.PaneReadParams{
						PaneID: paneID,
						Source: herdrapi.ReadSourceRecent,
						Format: &format,
						Lines:  &lines,
					})
					if recentErr == nil {
						pollInitHistory, _ = extractOrdinaryScrollback(recentRes.Read.Text, readRes.Read.Text, pollScroll)
						if pollInitHistory == "" {
							pollInitCursor = ordinaryHistoryRecentCursor
						} else if recentRes.Read.Truncated {
							pollInitCursor = ordinaryTruncatedCursor(pollScroll)
						}
					} else {
						pollInitCursor = ordinaryHistoryRecentCursor
					}
				}
				err = nil
			} else {
				err = readErr
			}
		}
	}
	if err != nil {
		v.mu.Lock()
		if v.terminalOpen == open {
			v.terminalOpen = nil
			v.terminalID = ""
			v.terminalCtx = nil
			v.terminalCancel = nil
		}
		v.mu.Unlock()
		cancel()
		return err
	}

	v.mu.Lock()
	if v.ctx.Err() != nil || v.terminalOpen != open || ctx.Err() != nil {
		if v.terminalOpen == open {
			v.terminalOpen = nil
			v.terminalID = ""
			v.terminalCtx = nil
			v.terminalCancel = nil
		}
		v.mu.Unlock()
		cancel()
		if stream != nil {
			_ = stream.Close()
		}
		if cerr := ctx.Err(); cerr != nil {
			return cerr
		}
		return context.Canceled
	}
	v.terminalOpen = nil
	v.stream = stream
	v.terminalCtx = ctx
	v.unconfirmedInputErr = nil
	var pollVisible *atomic.Bool
	var pollNudge chan struct{}
	if pollInitial != nil {
		pollVisible = &atomic.Bool{}
		pollVisible.Store(true)
		pollNudge = make(chan struct{}, 1)
		v.pollVisible = pollVisible
		v.pollNudge = pollNudge
		v.pollVisSeq = 0
		v.pollLastText = pollInitial.Read.Text
	} else {
		v.pollVisible = nil
		v.pollNudge = nil
		v.pollVisSeq = 0
		v.pollLastText = ""
	}
	v.input = client.OpenPaneInputAsync(ctx, paneID, func(err error) {
		if ctx.Err() != nil {
			return
		}
		emitTerminalEvent(TerminalEvent{
			Token:      token,
			StreamID:   streamID,
			InputError: err.Error(),
		})
	})
	v.mu.Unlock()
	if pollInitial != nil {
		onSnapshot := func(text string) {
			v.mu.Lock()
			if v.terminalID == streamID {
				v.pollLastText = text
			}
			v.mu.Unlock()
		}
		startPaneReadPoller(ctx, client, paneID, *pollInitial, pollCols, pollRows, pollInitHistory, pollInitCursor, token, streamID, pollVisible, pollNudge, onSnapshot, emitTerminalEvent)
	} else {
		// Start draining pane.stream immediately before opening pane.input.stream,
		// and open pane.input.stream asynchronously so StartTerminal never blocks on it.
		startPaneStreamPump(ctx, stream, token, streamID, emitTerminalEvent)
	}
	return nil
}

// SetTerminalVisible pauses or resumes pane.read polling when the terminal
// surface is hidden or shown. Calls with a sequence number older than or equal
// to the last applied call for this stream are ignored so out-of-order hides
// cannot freeze a visible terminal. No-op for streaming terminals.
func (d *Desk) SetTerminalVisible(token, streamID string, visible bool, seq uint64) {
	v, err := d.terminalView(token)
	if err != nil {
		return
	}
	v.mu.Lock()
	if v.terminalID != streamID || v.pollVisible == nil {
		v.mu.Unlock()
		return
	}
	if seq > 0 && seq <= v.pollVisSeq {
		v.mu.Unlock()
		return
	}
	if seq > 0 {
		v.pollVisSeq = seq
	}
	prev := v.pollVisible.Swap(visible)
	nudge := v.pollNudge
	v.mu.Unlock()
	if visible && !prev && nudge != nil {
		select {
		case nudge <- struct{}{}:
		default:
		}
	}
}

func (d *Desk) StopTerminal(token, streamID string) {
	v, err := d.terminalView(token)
	if err != nil {
		return
	}
	var unconfirmed error
	v.mu.Lock()
	if v.terminalID != streamID {
		v.mu.Unlock()
		return
	}
	if v.input != nil {
		unconfirmed = v.input.CloseUnconfirmed()
		if unconfirmed != nil && v.unconfirmedInputErr == nil {
			v.unconfirmedInputErr = unconfirmed
		}
		v.input = nil
	}
	if v.terminalCancel != nil {
		v.terminalCancel()
		v.terminalCancel = nil
	}
	if v.terminalOpen != nil {
		close(v.terminalOpen.stopped)
		v.terminalOpen = nil
	}
	v.stream = nil
	v.pollVisible = nil
	v.pollNudge = nil
	v.pollLastText = ""
	v.terminalID, v.terminalCtx = "", nil
	v.mu.Unlock()
	if unconfirmed != nil {
		emitTerminalEvent(TerminalEvent{
			Token:      token,
			StreamID:   streamID,
			InputError: unconfirmed.Error(),
		})
	}
}

// withFencedPaneWrite flushes any active pipelined pane.input.stream writes
// (and respects any unconfirmed write error latched when the previous stream
// closed before a healthy replacement stream started) before invoking an
// out-of-stream pane write (agent.prompt or fenced pane.send_text). If the
// flush fails or ctx is canceled, write is not called and the error is returned.
func (v *interaction) withFencedPaneWrite(ctx context.Context, write func() error) error {
	v.mu.Lock()
	input := v.input
	unconfirmed := v.unconfirmedInputErr
	v.mu.Unlock()
	if input != nil {
		if err := input.Flush(ctx); err != nil {
			return err
		}
	} else if unconfirmed != nil {
		return unconfirmed
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	return write()
}

func (d *Desk) fencedTerminalText(ctx context.Context, token, streamID, text string) error {
	v, err := d.terminalView(token)
	if err != nil {
		return err
	}
	if v.Guest {
		return errors.New("terminal input is not available")
	}
	parentCtx := v.ctx
	if streamID != "" {
		v.mu.Lock()
		terminalCtx := v.terminalCtx
		if streamID != v.terminalID {
			terminalCtx = nil
		}
		v.mu.Unlock()
		if terminalCtx == nil {
			return errors.New("terminal input is not connected")
		}
		parentCtx = terminalCtx
	}
	ctx, cancel := viewRequest(ctx, parentCtx)
	defer cancel()
	target, err := v.viewTarget()
	if err != nil {
		return err
	}
	ctx, timeout := context.WithTimeout(ctx, 30*time.Second)
	defer timeout()
	err = v.withFencedPaneWrite(ctx, func() error {
		return v.client.PaneSendText(ctx, target, text)
	})
	if err == nil {
		v.nudgePoll()
	}
	return err
}

// TerminalPressEnter sends an explicit fenced CR (\r) for ChatView's inline
// Press Enter action. When streamID is non-empty, it binds cancellation to that
// terminal stream (so StopTerminal/Refresh cancels it promptly) while still
// fencing on acknowledged pipelined paste delivery via withFencedPaneWrite.
func (d *Desk) TerminalPressEnter(ctx context.Context, token, streamID string) error {
	return d.fencedTerminalText(ctx, token, streamID, "\r")
}

func (d *Desk) TerminalInput(ctx context.Context, token, streamID, text string) error {
	v, err := d.terminalView(token)
	if err != nil {
		return err
	}
	if len(text) > 256*1024 {
		return errors.New("paste exceeds 256 KiB; paste smaller sections")
	}
	if streamID == "" {
		return d.fencedTerminalText(ctx, token, "", text)
	}
	v.mu.Lock()
	input := v.input
	terminalCtx := v.terminalCtx
	if streamID != v.terminalID {
		input = nil
	}
	v.mu.Unlock()
	if input == nil {
		return errors.New("terminal input is not connected")
	}
	ctx, cancel := viewRequest(ctx, terminalCtx)
	defer cancel()
	ctx, timeout := context.WithTimeout(ctx, 30*time.Second)
	defer timeout()
	err = input.Send(ctx, text)
	if err == nil {
		v.nudgePoll()
	}
	return err
}

func (d *Desk) TerminalSize(ctx context.Context, token, streamID string, cols, rows int) error {
	v, err := d.terminalView(token)
	if err != nil {
		return err
	}
	if cols < 2 || cols > maxRemotePaneCols || rows < 1 || rows > maxRemotePaneRows {
		return errors.New("invalid terminal size")
	}
	v.mu.Lock()
	terminalCtx := v.terminalCtx
	polled := v.pollVisible != nil
	if streamID != v.terminalID {
		terminalCtx = nil
	}
	v.mu.Unlock()
	if terminalCtx == nil {
		return errors.New("terminal surface changed")
	}
	if polled {
		return nil
	}
	target, err := v.viewTarget()
	if err != nil {
		return err
	}
	ctx, cancel := viewRequest(ctx, terminalCtx)
	defer cancel()
	return v.client.PaneSize(ctx, herdrapi.PaneSetPtySizeParams{PaneID: &target, Cols: uint16(cols), Rows: uint16(rows), Lock: true, ViewerID: &streamID})
}

// TerminalHistoryPage distinguishes an expired/unsupported server cursor from a
// transport failure. Only the latter may be retried with the same cursor.
type TerminalHistoryPage struct {
	Page        *herdrapi.ResponseResultPaneHistory `json:"page,omitempty"`
	Unavailable string                              `json:"unavailable,omitempty"`
}

func (d *Desk) TerminalHistory(ctx context.Context, token, cursor string) (TerminalHistoryPage, error) {
	v, err := d.terminalView(token)
	if err != nil {
		return TerminalHistoryPage{}, err
	}
	target, err := v.viewTarget()
	if err != nil {
		return TerminalHistoryPage{}, err
	}
	v.mu.Lock()
	polled := v.pollVisible != nil
	visibleText := v.pollLastText
	v.mu.Unlock()
	if polled && (cursor == ordinaryHistoryRecentCursor || strings.HasPrefix(cursor, ordinaryHistoryTruncatedPrefix)) {
		ctx, cancel := viewRequest(ctx, v.ctx)
		defer cancel()
		// Stock revision is always zero. Moving between identical screens
		// does not trigger a redraw, so a poll's offset is not authoritative.
		list, err := v.client.PaneList(ctx)
		if err != nil {
			return TerminalHistoryPage{}, err
		}
		current := paneScrollInfo(&list, target)
		if outsideOrdinaryHistory(current) || cursor == ordinaryTruncatedCursor(current) {
			return TerminalHistoryPage{Unavailable: ordinaryHistoryLimitMessage}, nil
		}
		format := herdrapi.ReadFormatAnsi
		lines := ordinaryHistoryMaxLines
		recentRes, readErr := v.client.PaneRead(ctx, herdrapi.PaneReadParams{
			PaneID: target,
			Source: herdrapi.ReadSourceRecent,
			Format: &format,
			Lines:  &lines,
		})
		var apiError *bridge.APIError
		if errors.As(readErr, &apiError) {
			return TerminalHistoryPage{Unavailable: apiError.Error()}, nil
		}
		var unsupported *engine.ErrUnsupported
		if errors.As(readErr, &unsupported) {
			return TerminalHistoryPage{Unavailable: unsupported.Error()}, nil
		}
		if readErr != nil {
			return TerminalHistoryPage{}, readErr
		}
		historyANSI, historyRows := extractOrdinaryScrollback(recentRes.Read.Text, visibleText, current)
		if historyRows == 0 {
			return TerminalHistoryPage{Unavailable: "No earlier output matches the current screen."}, nil
		}
		var nextCursor *string
		if recentRes.Read.Truncated {
			c := ordinaryTruncatedCursor(current)
			nextCursor = &c
		}
		page := herdrapi.ResponseResultPaneHistory{
			PaneID:     target,
			HistoryB64: base64.StdEncoding.EncodeToString([]byte(historyANSI)),
			Cursor:     nextCursor,
			Rows:       uint32(historyRows),
		}
		return TerminalHistoryPage{Page: &page}, nil
	}
	ctx, cancel := viewRequest(ctx, v.ctx)
	defer cancel()
	page, err := v.client.PaneHistory(ctx, herdrapi.PaneHistoryParams{PaneID: target, Cursor: cursor})
	var apiError *bridge.APIError
	if errors.As(err, &apiError) {
		return TerminalHistoryPage{Unavailable: apiError.Error()}, nil
	}
	var unsupported *engine.ErrUnsupported
	if errors.As(err, &unsupported) {
		return TerminalHistoryPage{Unavailable: unsupported.Error()}, nil
	}
	if err != nil {
		return TerminalHistoryPage{}, err
	}
	return TerminalHistoryPage{Page: &page}, nil
}

// Keep first paint small on slow links. Once the Inbox is open, fetch more history
// per round trip: finding one prompt can otherwise take many pages of tool output.
const transcriptPageBytes = 32 * 1024
const inboxHistoryBytes = 256 * 1024

// ChatTranscript returns protocol JSON so unknown transcript variants survive the
// binding generator; the frontend renders them as explicit unsupported entries.
// heldFrom goes with after: the before cursor of the oldest page the chat holds, "" when it holds
// the session from its start, so herdr re-sends changed origin marks for the history the reader
// scrolled in too (herdr #430). Older servers ignore it.
func (d *Desk) ChatTranscript(ctx context.Context, token, after, before, subagent, heldFrom string) (string, error) {
	return d.transcript(ctx, token, after, before, subagent, "", heldFrom, "")
}

// topicGone is herdrup #745's words for a topic transcript herdr can't find
// (ChatModel topicNotFound).
const topicGone = "This topic's conversation can't be found."

// Review transcript refusal messages (ChatView.swift / herdrup #1115, #1121).
const (
	reviewUnsupported = "This server can't show a review's conversation."
	reviewGone        = "This review's conversation can't be found."
	reviewUnavailable = "gitmoot can't read this review's conversation right now."
)

// ReviewTranscript is ChatTranscript for one gitmoot review run's conversation
// (herdr #698 agent.transcript review). A server without agent_transcript_review
// would ignore review and page the agent's own conversation instead, so review
// is refused here rather than sent; a returned page whose session_id differs
// from review is refused for the same reason (herdrup #1121). topic is the topic
// whose conversation requested the review, empty for the Inbox: herdr finds a
// review in the conversation it was requested from.
func (d *Desk) ReviewTranscript(ctx context.Context, token, review, topic, after, before, heldFrom string) (string, error) {
	if review == "" {
		return "", errors.New("no review")
	}
	return d.transcript(ctx, token, after, before, "", review, heldFrom, topic)
}

// TopicTranscript is ChatTranscript for one of an omp agent's topics (herdr
// #475 agent.transcript topic). A server without agent_transcript_topic
// would page the agent's main conversation instead, so topic is refused
// here rather than sent.
func (d *Desk) TopicTranscript(ctx context.Context, token, topic, after, before, heldFrom string) (string, error) {
	if topic == "" {
		return "", errors.New("no topic")
	}
	return d.transcript(ctx, token, after, before, "", "", heldFrom, topic)
}

func (d *Desk) transcript(ctx context.Context, token, after, before, subagent, review, heldFrom, topic string) (string, error) {
	v, err := d.agentView(token)
	if err != nil {
		return "", err
	}
	target, err := v.viewTarget()
	if err != nil {
		return "", err
	}
	ctx, cancel := viewRequest(ctx, v.ctx)
	defer cancel()
	p := herdrapi.AgentTranscriptParams{Target: target}
	if after != "" {
		p.After = &after
		p.HeldFrom = &heldFrom
	}
	if before != "" {
		p.Before = &before
	}
	if subagent != "" {
		p.Subagent = &subagent
	}
	if review != "" {
		if ok, _ := v.client.Supports(ctx, herdrapi.CapabilityAgentTranscriptReview); !ok {
			return "", errors.New(reviewUnsupported)
		}
		p.Review = &review
	}
	if topic != "" {
		if ok, _ := v.client.Supports(ctx, herdrapi.CapabilityAgentTranscriptTopic); !ok {
			return "", errors.New("This server can't show a topic's conversation.")
		}
		p.Topic = &topic
	}
	if after == "" && v.pageBudget {
		budget := uint32(transcriptPageBytes)
		if before != "" && topic == "" && subagent == "" && review == "" {
			budget = inboxHistoryBytes
		}
		p.MaxBytes = &budget
	}
	// Handovers between the Inbox and its topics as `relay` entries (herdr #521), drawn as
	// chatRelay.ts's "From Inbox" / "From topic <title>" rows. Only where herdr serves them: an
	// older one keeps today's user/note shape. A subagent's or review's page has no handovers.
	if subagent == "" && review == "" {
		if ok, _ := v.client.Supports(ctx, herdrapi.CapabilityTranscriptRelayEntries); ok {
			p.RelayEntries = new(true)
		}
	}
	page, err := v.client.AgentTranscript(ctx, p)
	if apiErr := (*bridge.APIError)(nil); errors.As(err, &apiErr) {
		switch {
		case topic != "" && apiErr.Code == "topic_not_found":
			return "", errors.New(topicGone)
		case review != "" && apiErr.Code == "review_not_found":
			return "", errors.New(reviewGone)
		case review != "" && apiErr.Code == "review_unavailable":
			return "", errors.New(reviewUnavailable)
		}
	}
	if err != nil {
		return "", err
	}
	// A review's page carries its run id as session_id. A page with any other
	// session_id came from a server that ignored `review` (e.g. a downgraded
	// daemon) and is the agent's own conversation: never return it as the review's.
	if review != "" && page.SessionID != review {
		return "", errors.New(reviewUnsupported)
	}
	if _, err = d.agentView(token); err != nil {
		return "", err
	}
	return string(page.Raw), nil
}

func (d *Desk) ChatPrompt(ctx context.Context, token, text string) (string, error) {
	v, err := d.agentView(token)
	if err != nil {
		return "", err
	}
	if !v.sendMu.TryLock() {
		return "", gramstore.ErrSending
	}
	defer v.sendMu.Unlock()
	defer v.at.link.pollGuestStatus()
	ctx, cancel := viewRequest(ctx, v.ctx)
	defer cancel()
	if len(v.composer.Snapshot().Chips) == 0 {
		if strings.TrimSpace(text) == "" {
			return "", errors.New("prompt is empty")
		}
		return d.submitPanePrompt(ctx, v, text)
	}
	return d.sendAttachedWith(ctx, v, v.composer, text, func(prompt string) (string, error) { return d.submitPanePrompt(ctx, v, prompt) })
}

// sendAttachedWith is a send with one scoped composer's files, to the Inbox
// (ChatPrompt) or one of its topics (TopicsSend): each file is posted to the
// agent as a Gram, then submit sends text with the files named in it
// (paneAttachmentPrompt). The files leave once submit reports the message
// reached (or may have reached) the agent; a rejection keeps them for a retry
// without posting their Grams twice. The recipient is fixed when the send
// starts: if v's pane shows another agent before a Gram or the text goes, the
// send fails and keeps the draft and files. v.sendMu is held.
func (d *Desk) sendAttachedWith(ctx context.Context, v *interaction, composer *gramstore.Composer, text string, submit func(prompt string) (string, error)) (string, error) {
	chips := composer.Snapshot().Chips
	recipient, err := d.paneRecipient(v)
	if err != nil {
		return "", err
	}
	stillRecipient := func() error {
		now, err := d.paneRecipient(v)
		if err != nil {
			return err
		}
		if now != recipient {
			return errPaneRecipientChanged
		}
		return nil
	}
	paths := make([]string, len(chips))
	for i, chip := range chips {
		paths[i] = chip.Path
	}
	post := func(ctx context.Context, _ string, a *gramstore.Attachment) (string, error) {
		if err := stillRecipient(); err != nil {
			return "", err
		}
		if v.at.link.guest != nil {
			return v.at.link.guest.GramPost(ctx, herdrapi.GramPostParams{
				Text: "Attachment from " + v.at.link.access.Load().GuestName + ".", To: &recipient,
				File: &herdrapi.GramFileUpload{UploadID: a.UploadID, Name: a.Name, Mime: a.Mime},
			})
		}
		result, err := v.client.GramPost(ctx, herdrapi.GramPostParams{
			Text: "Attachment from the terminal composer.", To: &recipient,
			File: &herdrapi.GramFileUpload{UploadID: a.UploadID, Name: a.Name, Mime: a.Mime},
		})
		if err != nil {
			return "", err
		}
		return result.Message.ID, nil
	}
	var receipt string
	err = composer.SendPrompt(ctx, recipient, paths, post, func(files []gramstore.Attachment) (bool, error) {
		if err := stillRecipient(); err != nil {
			return false, err
		}
		var submitErr error
		receipt, submitErr = submit(paneAttachmentPrompt(text, files))
		return submitErr == nil, submitErr
	})
	return receipt, err
}

// errPaneRecipientChanged: the agent a send with files started for is no
// longer the one its pane shows; its files went to no one else.
var errPaneRecipientChanged = errors.New("The agent in this pane changed while sending. Your message and files are kept; send again.")

type ChatAnswerReply struct {
	Status  herdrapi.AgentAnswerStatus `json:"status,omitempty"`
	Code    string                     `json:"code,omitempty"`
	Message string                     `json:"message,omitempty"`
	// OwnerAnswers: a guest's host keeps answers for the owner (an older
	// herdr's guest_forbidden); the page waits for the owner from then on
	// (herdrup ChatView.swift:153-155).
	OwnerAnswers bool `json:"ownerAnswers,omitempty"`
}

func (d *Desk) ChatAnswer(ctx context.Context, token, askID, option string) (ChatAnswerReply, error) {
	v, err := d.agentView(token)
	if err != nil {
		return ChatAnswerReply{}, err
	}
	ctx, cancel := viewRequest(ctx, v.ctx)
	defer cancel()
	defer v.at.link.pollGuestStatus()
	target, err := v.viewTarget()
	if err != nil {
		return ChatAnswerReply{}, err
	}
	params := herdrapi.AgentAnswerParams{Target: target, AskID: askID, Option: option}
	var result herdrapi.ResponseResultAgentAnswer
	if guestLink := v.at.link.guest; guestLink != nil {
		result, err = guestLink.AgentAnswer(ctx, params)
	} else {
		result, err = v.client.AgentAnswer(ctx, params)
	}
	if err != nil {
		var api *bridge.APIError
		if errors.As(err, &api) {
			return ChatAnswerReply{Code: api.Code, Message: api.Message, OwnerAnswers: v.Guest && api.Code == guestForbidden}, nil
		}
		return ChatAnswerReply{}, err
	}
	return ChatAnswerReply{Status: result.Status}, nil
}

type ChatAnswerFormReply struct {
	// Status: answered once the tool result matched; sent_unconfirmed when
	// the keys went in but no result arrived in time (Answers then empty).
	Status  herdrapi.AgentAnswerStatus `json:"status,omitempty"`
	Answers []herdrapi.AskFormAnswer   `json:"answers,omitempty"`
	Code    string                     `json:"code,omitempty"`
	Message string                     `json:"message,omitempty"`
	// OwnerAnswers: as ChatAnswerReply's.
	OwnerAnswers bool `json:"ownerAnswers,omitempty"`
}

// ChatAnswerForm answers an omp HTML-form ask with agent.answer_form; values
// holds only the fields that differ from the agent's recommendation.
func (d *Desk) ChatAnswerForm(ctx context.Context, token, askID string, values map[string]herdrapi.AskFormValue) (ChatAnswerFormReply, error) {
	v, err := d.agentView(token)
	if err != nil {
		return ChatAnswerFormReply{}, err
	}
	ctx, cancel := viewRequest(ctx, v.ctx)
	defer cancel()
	defer v.at.link.pollGuestStatus()
	target, err := v.viewTarget()
	if err != nil {
		return ChatAnswerFormReply{}, err
	}
	params := herdrapi.AgentAnswerFormParams{Target: target, AskID: askID, Values: values}
	var result herdrapi.ResponseResultAskFormAnswered
	if guestLink := v.at.link.guest; guestLink != nil {
		result, err = guestLink.AgentAnswerForm(ctx, params)
	} else {
		result, err = v.client.AgentAnswerForm(ctx, params)
	}
	if err != nil {
		var api *bridge.APIError
		if errors.As(err, &api) {
			return ChatAnswerFormReply{Code: api.Code, Message: api.Message, OwnerAnswers: v.Guest && api.Code == guestForbidden}, nil
		}
		var unsupported *engine.ErrUnsupported
		if errors.As(err, &unsupported) {
			return ChatAnswerFormReply{Code: "ask_unsupported", Message: unsupported.Error()}, nil
		}
		return ChatAnswerFormReply{}, err
	}
	return ChatAnswerFormReply{Status: result.Status, Answers: result.Answers}, nil
}

// ChatDismissReply is how a Dismiss ended: Dismissed once herdr confirmed
// the ask cancelled, else herdr's refusal (Code ask_not_pending or
// ask_mismatch: the ask is already gone, nothing was sent to the pane).
type ChatDismissReply struct {
	Dismissed bool   `json:"dismissed,omitempty"`
	Code      string `json:"code,omitempty"`
	Message   string `json:"message,omitempty"`
}

// ChatDismissAsk closes the agent's pending ask as cancelled with
// agent.dismiss_ask (herdr #484), owner or guest; the page offers it only
// where the ask is dismissable for this caller.
func (d *Desk) ChatDismissAsk(ctx context.Context, token, askID string) (ChatDismissReply, error) {
	v, err := d.agentView(token)
	if err != nil {
		return ChatDismissReply{}, err
	}
	ctx, cancel := viewRequest(ctx, v.ctx)
	defer cancel()
	defer v.at.link.pollGuestStatus()
	target, err := v.viewTarget()
	if err != nil {
		return ChatDismissReply{}, err
	}
	params := herdrapi.AgentDismissAskParams{Target: target, AskID: askID}
	var result herdrapi.ResponseResultAskDismissed
	if guestLink := v.at.link.guest; guestLink != nil {
		result, err = guestLink.AgentDismissAsk(ctx, params)
	} else {
		result, err = v.client.AgentDismissAsk(ctx, params)
	}
	if err != nil {
		var api *bridge.APIError
		if errors.As(err, &api) {
			return ChatDismissReply{Code: api.Code, Message: api.Message}, nil
		}
		var unsupported *engine.ErrUnsupported
		if errors.As(err, &unsupported) {
			return ChatDismissReply{Code: "ask_unsupported", Message: unsupported.Error()}, nil
		}
		return ChatDismissReply{}, err
	}
	return ChatDismissReply{Dismissed: result.Dismissed}, nil
}

// OpenExternalURL deliberately excludes executable/file URLs from model output.
func (d *Desk) OpenExternalURL(raw string) error {
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "https" && u.Scheme != "http" && u.Scheme != "mailto") {
		return errors.New("HerdrUp opens only web and e-mail links.")
	}
	return mygoOpenExternal(raw)
}

// ReadAgentText powers the native pane menu's Copy screen / Copy recent output.
func (d *Desk) ReadAgentText(ctx context.Context, token string, recent bool) (string, error) {
	v, err := d.agentView(token)
	if err != nil {
		return "", err
	}
	target, err := v.viewTarget()
	if err != nil {
		return "", err
	}
	ctx, cancel := viewRequest(ctx, v.ctx)
	defer cancel()
	source := herdrapi.ReadSourceVisible
	if recent {
		source = herdrapi.ReadSourceRecentUnwrapped
	}
	format := herdrapi.ReadFormatText
	var result herdrapi.ResponseResultPaneRead
	if v.PlainTerminal {
		result, err = v.client.PaneRead(ctx, herdrapi.PaneReadParams{PaneID: target, Source: source, Format: &format})
	} else {
		result, err = v.client.AgentRead(ctx, herdrapi.AgentReadParams{Target: target, Source: source, Format: &format})
	}
	if err != nil {
		return "", err
	}
	if _, err := d.agentView(token); err != nil {
		return "", err
	}
	return result.Read.Text, nil
}

// WakeAgent wakes a hibernated agent via pane.wake without attaching its PTY.
func (d *Desk) WakeAgent(ctx context.Context, token string) error {
	v, err := d.agentView(token)
	if err != nil {
		return err
	}
	target, err := v.viewTarget()
	if err != nil {
		return err
	}
	ctx, cancel := viewRequest(ctx, v.ctx)
	defer cancel()
	return v.client.PaneWake(ctx, target)
}

// ChatMenuChoice identifies a snapshot of a message, not a mutable transcript row.
type ChatMenuChoice struct {
	ID   string `json:"id"`
	Item string `json:"item"`
}

var ChatMenuChosen = mygo.NewEvent[ChatMenuChoice]("chat:menu")

// ChatMenu uses an OS menu so transcript polling cannot replace an open menu.
func (d *Desk) ChatMenu(ctx context.Context, id string, offersMarkdown bool) {
	labels := []string{"Copy"}
	if offersMarkdown {
		labels = append(labels, "Copy as Markdown")
	}
	labels = append(labels, "Select Text")
	items := make([]*mygo.MenuItem, 0, len(labels))
	for _, label := range labels {
		items = append(items, &mygo.MenuItem{Label: label, Click: func(*mygo.MenuItem, *mygo.Window) {
			ChatMenuChosen.Broadcast(ChatMenuChoice{ID: id, Item: label})
		}})
	}
	mygo.NewMenu(items).Popup(mygo.CallerWindow(ctx))
}

// GitmootMessage is one full message returned by `gitmoot.message.show` (herdr#943).
type GitmootMessage struct {
	ID        string `json:"id"`
	ThreadID  string `json:"thread_id,omitempty"`
	ReplyTo   string `json:"reply_to,omitempty"`
	From      string `json:"from"`
	To        string `json:"to"`
	Message   string `json:"message"`
	CreatedAt string `json:"created_at"`
	Kind      string `json:"kind"`
}

// GitmootMessageShow fetches one full Gitmoot message by ID for an owner view
// when the connected server advertises `capabilities.gitmoot_message_show`.
// Shared guest views never call `gitmoot.message.show`.
func (d *Desk) GitmootMessageShow(ctx context.Context, token, id string) (*GitmootMessage, error) {
	v, err := d.agentView(token)
	if err != nil {
		return nil, err
	}
	if v.Guest {
		return nil, errors.New("Full Gitmoot messages aren't available in shared views.")
	}
	trimmed := strings.TrimSpace(id)
	if trimmed == "" {
		return nil, errors.New("invalid_params: missing message id")
	}
	for i := 0; i < len(trimmed); i++ {
		if trimmed[i] < '0' || trimmed[i] > '9' {
			return nil, errors.New("invalid_params: message id must be digits")
		}
	}
	target, err := v.viewTarget()
	if err != nil {
		return nil, err
	}
	ctx, cancel := viewRequest(ctx, v.ctx)
	defer cancel()
	if !v.client.SupportsGitmootMessageShow(ctx) {
		return nil, errors.New("This server doesn't support loading full Gitmoot messages.")
	}
	res, err := v.client.GitmootMessageShow(ctx, herdrapi.GitmootMessageShowParams{ID: trimmed, Target: target})
	if err != nil {
		return nil, err
	}
	out := &GitmootMessage{
		ID:        string(res.ID),
		From:      res.From,
		To:        res.To,
		Message:   res.Message,
		CreatedAt: res.CreatedAt,
		Kind:      res.Kind,
	}
	if res.ThreadID != nil && *res.ThreadID != "" {
		out.ThreadID = string(*res.ThreadID)
	}
	if res.ReplyTo != nil && *res.ReplyTo != "" {
		out.ReplyTo = string(*res.ReplyTo)
	}
	return out, nil
}

// Package live keeps a machine's agents current: one agent.list, then the
// rows events_v2 events patch, and a re-list when the panes change.
package live

import (
	"context"
	"encoding/json"
	"maps"
	"slices"
	"strings"
	"time"

	"github.com/jerryfane/herdrup-desktop/internal/engine"
	"github.com/jerryfane/herdrup-desktop/internal/herdrapi"
)

// Timing of the watcher. Tests shorten these.
type Timing struct {
	// Backstop re-lists even when no event arrived.
	Backstop time.Duration
	// Poll is the re-list interval on a herdr without events_v2.
	Poll time.Duration
	// Silence is how long a stream may go without a line (herdr sends a
	// heartbeat every 15 s) before it is reopened.
	Silence time.Duration
	// Reconnect spaces the reopening of a stream that ended.
	Reconnect engine.Backoff
}

// DefaultTiming matches the iOS app.
var DefaultTiming = Timing{
	Backstop: 30 * time.Second,
	Poll:     5 * time.Second,
	Silence:  45 * time.Second,
}

// Update is what the watcher reports after each agent.list and each row
// an event patched.
type Update struct {
	// Agents is the latest agent.list with every live change since applied.
	Agents []herdrapi.AgentInfo
	// BackgroundWork maps pane_id to running background work counts when the
	// server advertises capabilities.agent_background_work. Nil otherwise.
	BackgroundWork map[string]herdrapi.AgentBackgroundWork
	// Hibernation maps pane_id to hibernation state when hibernated.
	Hibernation map[string]herdrapi.PaneHibernation
	// WakeFailed maps pane_id to the last pane.wake_failed error while sleeping.
	WakeFailed map[string]string
	// SetupRequired maps pane_id to why the agent takes no message
	// (herdrapi.AgentSetupRequired.Need) while it takes none.
	SetupRequired map[string]string
	Pong          herdrapi.ResponseResultPong
	// TranscriptAgy is capabilities.transcript_agy from the same ping
	// (read from raw JSON until the pinned herdr schema carries it).
	TranscriptAgy bool
	// TranscriptClaude is capabilities.transcript_claude from the same ping.
	TranscriptClaude bool
	// TranscriptCodex is capabilities.transcript_codex from the same ping.
	TranscriptCodex bool
	// TranscriptImages is capabilities.transcript_images from the same ping (herdr#896).
	TranscriptImages bool
	// GitmootMessageShow is capabilities.gitmoot_message_show from the same ping (herdr#943).
	GitmootMessageShow bool
	// AgentCommands is capabilities.agent_commands from the same ping (herdr#1321).
	AgentCommands bool
	// AgentSignin is capabilities.agent_signin from the same ping (herdr#1320).
	AgentSignin bool
	// GramReply is capabilities.gram_reply from the same ping (herdr#808).
	GramReply bool
	// PaneShowTool is capabilities.pane_show_tool from the same ping.
	PaneShowTool bool
	// SiteProxy is capabilities.site_proxy from the same ping (herdr#1056).
	SiteProxy bool
	// AgentFiles is capabilities.agent_files from the same ping.
	AgentFiles bool
	Live       bool // true when events_v2 drives updates, false when polling
	Listed     time.Time
	// Lifecycle alerts come from actual stream events, never a pane merely
	// disappearing from a filtered list or an unavailable federation peer.
	ExitedPaneID   string
	FinishedPaneID string
	// ToolRequested is non-nil when an agent requested opening a Chat tool.
	ToolRequested *PaneToolRequested
	// AgentFilesChanged is non-nil when an agent's file list changed.
	AgentFilesChanged *AgentFilesChanged
}

// Watch lists agents and keeps them current, calling update after every
// list and every patch. A status or turn event patches its listed row with
// no request; panes appearing or going away, missed events, a reopened
// stream and an agent pane the list lacks re-list, one list in flight and
// at most one queued (herdrup receiveLiveEvent and requestRosterReload).
// It returns when ctx ends or the connection fails.
func Watch(ctx context.Context, c *engine.Client, t Timing, update func(Update)) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()

	pong, err := c.Ping(ctx)
	if err != nil {
		return err
	}
	transcriptAgy := c.CachedTranscriptAgy()
	transcriptClaude := c.CachedTranscriptClaude()
	transcriptCodex := c.CachedTranscriptCodex()
	transcriptImages := c.CachedTranscriptImages()
	gitmootMessageShow := c.CachedGitmootMessageShow()
	agentCommands := c.CachedAgentCommands()
	agentSignin := c.CachedAgentSignin()
	gramReply := c.CachedGramReply()
	agentBgWork := c.CachedAgentBackgroundWork()
	paneShowTool := c.CachedPaneShowTool()
	agentFiles := c.CachedAgentFiles()
	paneHibernation := c.CachedPaneHibernation()
	siteProxy := c.CachedSiteProxy()
	live := herdrapi.CapabilityEventsV2.Supported(pong.Capabilities)

	type listed struct {
		res         herdrapi.ResponseResultAgentList
		bgWork      map[string]herdrapi.AgentBackgroundWork
		hibernation map[string]herdrapi.PaneHibernation
		setup       map[string]string
		err         error
		mark        uint64
		start       time.Time
	}
	var (
		agents      []herdrapi.AgentInfo
		bgWork      map[string]herdrapi.AgentBackgroundWork
		hibernation map[string]herdrapi.PaneHibernation
		wakeFailed  map[string]string
		setup       map[string]string
		changes     ledger
		unlisted    = unlistedReloads{}
		loading     bool
		queued      bool
		results     = make(chan listed, 1)
	)
	// snapshot is every Update's common part: the agents and their counts as
	// they stand, and the ping's capabilities, which every update carries
	// (Desk treats each update's capability fields as authoritative).
	snapshot := func(at time.Time) Update {
		return Update{
			Agents:             agents,
			BackgroundWork:     maps.Clone(bgWork),
			Hibernation:        maps.Clone(hibernation),
			WakeFailed:         maps.Clone(wakeFailed),
			SetupRequired:      maps.Clone(setup),
			Pong:               pong,
			TranscriptAgy:      transcriptAgy,
			TranscriptClaude:   transcriptClaude,
			TranscriptCodex:    transcriptCodex,
			TranscriptImages:   transcriptImages,
			GitmootMessageShow: gitmootMessageShow,
			AgentCommands:      agentCommands,
			AgentSignin:        agentSignin,
			GramReply:          gramReply,
			PaneShowTool:       paneShowTool,
			SiteProxy:          siteProxy,
			AgentFiles:         agentFiles,
			Live:               live,
			Listed:             at,
		}
	}
	load := func() {
		loading = true
		mark, start := changes.mark(), time.Now()
		go func() {
			res, bg, hib, setup, err := c.AgentListWithExtras(ctx, herdrapi.AgentListParams{})
			results <- listed{res, bg, hib, setup, err, mark, start}
		}()
	}
	reload := func() {
		if loading {
			queued = true
			return
		}
		load()
	}
	publish := func(r listed) error {
		loading = false
		if r.err != nil {
			return r.err
		}
		changes.settle(r.mark)
		replayed, complete := changes.replay(r.res.Agents, r.mark)
		if !complete {
			// More changes came while the list was out than the ledger
			// keeps: the rows patched live stand, and a list begun now
			// replaces this one (#38).
			queued = false
			load()
			return nil
		}
		agents = replayed
		if agentBgWork {
			bgWork = changes.replayBackgroundWork(r.bgWork, agents, r.mark)
		} else {
			bgWork = nil
		}
		hibernation, wakeFailed = changes.replayHibernation(r.hibernation, wakeFailed, agents, r.mark)
		setup = changes.replaySetup(r.setup, agents, r.mark)
		unlisted.published(r.start)
		update(snapshot(time.Now()))
		if queued {
			queued = false
			load()
		}
		return nil
	}
	load()
	if err := publish(<-results); err != nil {
		return err
	}

	stream := make(chan streamMsg)
	streamErr := make(chan error, 1)
	if live {
		go func() { streamErr <- follow(ctx, c, t, agentBgWork, paneShowTool, paneHibernation, agentFiles, stream) }()
	}
	interval := t.Poll
	if live {
		interval = t.Backstop
	}
	tick := time.NewTicker(interval)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-c.Done():
			return engine.ErrDisconnected
		case err := <-streamErr:
			return err
		case r := <-results:
			if err := publish(r); err != nil {
				return err
			}
		case <-tick.C:
			reload()
		case m := <-stream:
			if m.toolRequested != nil {
				if paneShowTool {
					u := snapshot(m.at)
					u.ToolRequested = m.toolRequested
					update(u)
				}
				continue
			}
			if m.agentFilesChanged != nil {
				if agentFiles {
					u := snapshot(m.at)
					u.AgentFilesChanged = m.agentFilesChanged
					update(u)
				}
				continue
			}
			if m.exitedPaneID != "" {
				u := snapshot(m.at)
				u.ExitedPaneID = m.exitedPaneID
				update(u)
			}
			if m.change == nil {
				if m.reload {
					reload()
				}
				continue
			}
			if m.change.BackgroundWorkChanged {
				if !agentBgWork {
					continue
				}
				changes.record(*m.change, m.at)
				if slices.ContainsFunc(agents, func(a herdrapi.AgentInfo) bool { return a.PaneID == m.change.PaneID }) {
					bgWork = setBackgroundWork(bgWork, m.change.PaneID, m.change.BackgroundWork)
					update(snapshot(m.at))
				}
				continue
			}
			if m.change.HibernatedChanged {
				changes.record(*m.change, m.at)
				if slices.ContainsFunc(agents, func(a herdrapi.AgentInfo) bool { return a.PaneID == m.change.PaneID }) {
					hibernation = setHibernation(hibernation, m.change.PaneID, m.change.Hibernated, m.change.HibernatedSinceMs)
					wakeFailed = clearWakeFailed(wakeFailed, m.change.PaneID)
					update(snapshot(m.at))
				}
				continue
			}
			if m.change.WakeFailed {
				changes.record(*m.change, m.at)
				if slices.ContainsFunc(agents, func(a herdrapi.AgentInfo) bool { return a.PaneID == m.change.PaneID }) {
					wakeFailed = setWakeFailed(wakeFailed, m.change.PaneID, m.change.WakeError)
					update(snapshot(m.at))
				}
				continue
			}
			changes.record(*m.change, m.at)
			switch effect, patched := m.change.EffectOf(agents, m.at); effect {
			case Patch:
				finished := ""
				if m.change.Turn {
					for _, a := range agents {
						if a.PaneID != m.change.PaneID || a.Archived != nil {
							continue
						}
						last := a.LastCompletedTurn
						if last == nil || *m.change.TurnEpoch > last.TurnEpoch || (*m.change.TurnEpoch == last.TurnEpoch && *m.change.TurnN > last.Turn) {
							finished = a.PaneID
						}
						break
					}
				}
				agents = patched
				if m.change.carriesSetup() {
					setup = setSetup(setup, m.change.PaneID, m.change.Setup)
				}
				u := snapshot(m.at)
				u.FinishedPaneID = finished
				update(u)
			case ReloadUnlisted:
				if unlisted.request(m.change.PaneID, m.at) {
					reload()
				}
			}
		}
	}
}

// streamMsg is one thing the stream says: a change, or that the agents
// must be re-listed.
type streamMsg struct {
	change            *Change
	reload            bool
	at                time.Time
	exitedPaneID      string
	toolRequested     *PaneToolRequested
	agentFilesChanged *AgentFilesChanged
}

// follow keeps an events.subscribe open (engine.Subscribe) and passes on
// every status change and finished turn, and a re-list for a lifecycle
// event, a lag notice and a reopened stream, since events may have been
// missed while it was down. The watcher lists itself, so Subscribe's own
// re-lists are off.
func follow(ctx context.Context, c *engine.Client, t Timing, agentBgWork, paneShowTool, paneHibernation, agentFiles bool, out chan<- streamMsg) error {
	send := func(m streamMsg) {
		m.at = time.Now()
		select {
		case out <- m:
		case <-ctx.Done():
		}
	}
	opts := engine.SubscribeOptions{Silence: t.Silence, Backoff: t.Reconnect, NoList: true}
	if agentBgWork || paneShowTool || paneHibernation || agentFiles {
		opts.Subscriptions = engine.BoardSubscriptionsFor(agentBgWork, paneShowTool, paneHibernation, agentFiles)
	}
	first := true
	return c.Subscribe(ctx, opts, func(e engine.Event) {
		switch e.Kind {
		case engine.EventStarted:
			// A reopened stream may have missed events. The first one too when
			// background work is followed: herdr sends a count only when it
			// changes, and it may have counted between the first list and this
			// subscription.
			if !first || agentBgWork {
				send(streamMsg{reload: true})
			}
			first = false
		case engine.EventLine:
			if e.Line == nil {
				return
			}
			if paneShowTool {
				if req := DecodeToolRequested(*e.Line); req != nil {
					send(streamMsg{toolRequested: req})
					return
				}
			}
			if agentFiles {
				if ch := DecodeAgentFilesChanged(*e.Line); ch != nil {
					send(streamMsg{agentFilesChanged: ch})
					return
				}
			}
			change, reload := Decode(*e.Line)
			exited := ""
			if strings.ReplaceAll(e.Line.Event, ".", "_") == "pane_exited" {
				var p herdrapi.EventDataPaneExited
				if json.Unmarshal(e.Line.Data, &p) == nil {
					exited = p.PaneID
				}
			}
			if change != nil || reload {
				send(streamMsg{change: change, reload: reload, exitedPaneID: exited})
			}
		case engine.EventLagged:
			send(streamMsg{reload: true})
		}
	})
}

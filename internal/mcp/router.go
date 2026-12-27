package mcp

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/jerryfane/herdrup-desktop/internal/bridge"
	"github.com/jerryfane/herdrup-desktop/internal/engine"
	"github.com/jerryfane/herdrup-desktop/internal/guest"
	"github.com/jerryfane/herdrup-desktop/internal/herdr"
	"github.com/jerryfane/herdrup-desktop/internal/herdrapi"
)

const (
	// DefaultPollInterval is the minimum and default polling interval for wait_for_reply.
	DefaultPollInterval = 2 * time.Second
	DefaultWaitTimeout  = 300
	MaxWaitTimeout      = 1800
	DefaultReadLimit    = 20
	MaxReadLimit        = 200
	DefaultReadMaxChars = 16000
	MaxReadMaxChars     = 100000
)

// promptWait matches app/desk_interaction_compose.go:193-198 so send_message
// sends the identical agent.prompt request as Herdrup Desktop's composer.
var promptWait = func() herdrapi.AgentPromptWaitOptions {
	timeout := uint64(6000)
	return herdrapi.AgentPromptWaitOptions{
		TimeoutMs: &timeout,
		Until: []herdrapi.AgentStatus{
			herdrapi.AgentStatusWorking,
			herdrapi.AgentStatusIdle,
			herdrapi.AgentStatusBlocked,
			herdrapi.AgentStatusDone,
			herdrapi.AgentStatusUnknown,
		},
	}
}()

// RouterOptions configures a Router.
type RouterOptions struct {
	// DataDir is the Herdrup Desktop user-data directory (machines.json,
	// host-keys.json, shared-connections.json, guest-identity).
	DataDir string
	// GuestClock overrides guest.SystemClock (for tests).
	GuestClock guest.Clock
	// GuestStatements supplies account statements for account-bound shares, if any.
	GuestStatements guest.StatementSource
	// PollInterval overrides DefaultPollInterval for wait_for_reply (tests only;
	// zero uses DefaultPollInterval = 2s).
	PollInterval time.Duration
}

type ownConn struct {
	machine SavedMachine
	bridge  *bridge.Client
	client  *engine.Client
}

type guestConn struct {
	access    guest.Access
	transport *guest.Transport
	client    *engine.Client
	order     *guest.HelloOrder
}

// Router routes MCP tool calls to the user's own Herdr machines (internal/bridge
// + internal/engine) and saved guest shares (internal/guest + internal/engine).
type Router struct {
	dataDir      string
	guestStore   *guest.Store
	guestClock   guest.Clock
	statements   guest.StatementSource
	pollInterval time.Duration

	mu     sync.Mutex
	own    map[string]*ownConn
	guests map[string]*guestConn
	// dialing holds one slot per own machine: whoever fills it dials, the
	// others wait and share the result.
	dialing map[string]chan struct{}
}

// NewRouter creates a Router backed by opts.DataDir.
func NewRouter(opts RouterOptions) *Router {
	clock := opts.GuestClock
	if clock == nil {
		clock = guest.SystemClock
	}
	poll := opts.PollInterval
	if poll <= 0 {
		poll = DefaultPollInterval
	}
	statements := opts.GuestStatements
	if statements == nil {
		statements = StatementSourceForDir(opts.DataDir)
	}
	return &Router{
		dataDir:      opts.DataDir,
		guestStore:   GuestStore(opts.DataDir),
		guestClock:   clock,
		statements:   statements,
		pollInterval: poll,
		own:          map[string]*ownConn{},
		guests:       map[string]*guestConn{},
		dialing:      map[string]chan struct{}{},
	}
}

// Close closes all cached SSH and guest transports.
func (r *Router) Close() {
	r.mu.Lock()
	own := r.own
	guests := r.guests
	r.own = map[string]*ownConn{}
	r.guests = map[string]*guestConn{}
	r.mu.Unlock()

	for _, c := range own {
		_ = c.bridge.Close()
	}
	for _, g := range guests {
		_ = g.transport.Close()
	}
}

// RegisterTools registers list_agents, read_agent, send_message, and
// wait_for_reply on srv.
func (r *Router) RegisterTools(srv *Server) {
	srv.RegisterTool(Tool{
		Name:        "list_agents",
		Description: "List every Herdr agent you can reach: your own agents on saved machines and guest agents shared with you. Returns stable agent IDs for use with read_agent, send_message, and wait_for_reply.",
		InputSchema: json.RawMessage(`{"type":"object","properties":{},"additionalProperties":false}`),
	}, r.handleListAgents)

	srv.RegisterTool(Tool{
		Name:        "read_agent",
		Description: "Read recent transcript turns or screen output from an own or guest agent.",
		InputSchema: json.RawMessage(`{"type":"object","properties":{"agent":{"type":"string","description":"Stable agent ID from list_agents (own:<machine>:<pane> or guest:<share>:<pane>)."},"limit":{"type":"integer","description":"Maximum number of recent transcript entries to return (default 20, max 200).","minimum":1,"maximum":200},"max_chars":{"type":"integer","description":"Maximum total characters to return (default 16000, max 100000).","minimum":256,"maximum":100000}},"required":["agent"],"additionalProperties":false}`),
	}, r.handleReadAgent)

	srv.RegisterTool(Tool{
		Name:        "send_message",
		Description: "Send a prompt to an own or guest agent using the same method and identity as Herdrup Desktop.",
		InputSchema: json.RawMessage(`{"type":"object","properties":{"agent":{"type":"string","description":"Stable agent ID from list_agents (own:<machine>:<pane> or guest:<share>:<pane>)."},"message":{"type":"string","description":"Prompt text to send to the agent."}},"required":["agent","message"],"additionalProperties":false}`),
	}, r.handleSendMessage)

	srv.RegisterTool(Tool{
		Name:        "wait_for_reply",
		Description: "Wait until an own or guest agent finishes its current turn (status returns to idle/done/blocked) and return its latest reply. If reply_error is set, the reply could not be read: try read_agent.",
		InputSchema: json.RawMessage(`{"type":"object","properties":{"agent":{"type":"string","description":"Stable agent ID from list_agents (own:<machine>:<pane> or guest:<share>:<pane>)."},"timeout_seconds":{"type":"integer","description":"Maximum seconds to wait (default 300, max 1800).","minimum":1,"maximum":1800}},"required":["agent"],"additionalProperties":false}`),
	}, r.handleWaitForReply)
}

// AgentSummary is one entry returned by list_agents.
type AgentSummary struct {
	Agent   string `json:"agent"`
	Kind    string `json:"kind"` // "own" or "guest"
	Machine string `json:"machine"`
	Owner   string `json:"owner,omitempty"`
	Share   string `json:"share,omitempty"`
	PaneID  string `json:"pane_id"`
	Name    string `json:"name"`
	Status  string `json:"status"`
	Cwd     string `json:"cwd,omitempty"`
	Title   string `json:"title,omitempty"`
	Running *bool  `json:"running,omitempty"`
}

// ListError reports a machine or share that could not be reached during list_agents.
type ListError struct {
	Kind    string `json:"kind"`
	Target  string `json:"target"`
	Message string `json:"message"`
}

// ListAgentsResult is the JSON payload returned by list_agents.
type ListAgentsResult struct {
	Agents []AgentSummary `json:"agents"`
	Errors []ListError    `json:"errors,omitempty"`
}

func (r *Router) handleListAgents(ctx context.Context, _ json.RawMessage) (CallToolResult, error) {
	out := ListAgentsResult{Agents: []AgentSummary{}}

	// 1. Own agents (optional: zero saved machines is normal and not an error).
	machines, err := LoadMachines(r.dataDir)
	if err != nil {
		out.Errors = append(out.Errors, ListError{Kind: "own", Target: "machines.json", Message: err.Error()})
	} else {
		for _, m := range machines {
			client, err := r.ownClient(ctx, m)
			if err != nil {
				out.Errors = append(out.Errors, ListError{Kind: "own", Target: m.ID(), Message: err.Error()})
				continue
			}
			list, err := client.AgentList(ctx, herdrapi.AgentListParams{})
			if err != nil {
				r.dropOwn(m.ID(), client)
				out.Errors = append(out.Errors, ListError{Kind: "own", Target: m.ID(), Message: err.Error()})
				continue
			}
			for _, a := range list.Agents {
				if a.Archived != nil {
					continue
				}
				out.Agents = append(out.Agents, ownAgentSummary(m, a))
			}
		}
	}

	// 2. Guest agents (from saved shared-connections.json via internal/guest).
	shares, err := r.guestStore.List()
	if err != nil {
		out.Errors = append(out.Errors, ListError{Kind: "guest", Target: "shared-connections.json", Message: err.Error()})
	} else if len(shares) > 0 {
		identity, idErr := guest.ExistingIdentity(GuestIdentityPath(r.dataDir))
		if idErr != nil {
			out.Errors = append(out.Errors, ListError{Kind: "guest", Target: "guest-identity", Message: idErr.Error()})
		} else {
			for _, access := range shares {
				agents, err := r.listGuestShareAgents(ctx, access, identity)
				if err != nil {
					out.Errors = append(out.Errors, ListError{Kind: "guest", Target: access.ID(), Message: err.Error()})
					continue
				}
				out.Agents = append(out.Agents, agents...)
			}
		}
	}

	return JSONResult(out)
}

func ownAgentSummary(m SavedMachine, a herdrapi.AgentInfo) AgentSummary {
	cwd := ""
	if a.Cwd != nil {
		cwd = *a.Cwd
	}
	title := ""
	if a.Title != nil {
		title = *a.Title
	} else if a.TerminalTitleStripped != nil {
		title = *a.TerminalTitleStripped
	} else if a.TerminalTitle != nil {
		title = *a.TerminalTitle
	}
	return AgentSummary{
		Agent:   formatOwnAgentID(m.ID(), a.PaneID),
		Kind:    "own",
		Machine: m.Label(),
		PaneID:  a.PaneID,
		Name:    herdr.DisplayName(a),
		Status:  string(a.AgentStatus),
		Cwd:     cwd,
		Title:   title,
	}
}

func guestAgentSummary(access guest.Access, a herdrapi.AgentInfo, running bool) AgentSummary {
	target := a.PaneID
	if access.IsFolder() && a.TerminalID != "" {
		target = a.TerminalID
	}
	title := ""
	if a.Title != nil {
		title = *a.Title
	} else if a.TerminalTitleStripped != nil {
		title = *a.TerminalTitleStripped
	}
	rCopy := running
	return AgentSummary{
		Agent:   formatGuestAgentID(access.ID(), target),
		Kind:    "guest",
		Machine: access.MachineLabel,
		Owner:   access.OwnerName,
		Share:   access.ID(),
		PaneID:  target,
		Name:    herdr.DisplayName(a),
		Status:  string(a.AgentStatus),
		Title:   title,
		Running: &rCopy,
	}
}

func formatOwnAgentID(machineID, paneID string) string {
	return "own:" + machineID + ":" + paneID
}

func formatGuestAgentID(shareID, target string) string {
	return "guest:" + shareID + ":" + target
}

type resolvedAgent struct {
	kind    string // "own" or "guest"
	machine *SavedMachine
	access  *guest.Access
	target  string // pane_id (or terminal_id for folder share)
	client  *engine.Client
}

func (r *Router) resolveAgent(ctx context.Context, agentID string) (*resolvedAgent, error) {
	switch {
	case strings.HasPrefix(agentID, "own:"):
		rest := strings.TrimPrefix(agentID, "own:")
		machines, err := LoadMachines(r.dataDir)
		if err != nil {
			return nil, err
		}
		for _, m := range machines {
			prefix := m.ID() + ":"
			if strings.HasPrefix(rest, prefix) {
				pane := strings.TrimPrefix(rest, prefix)
				if pane == "" {
					return nil, fmt.Errorf("invalid agent id %q: missing pane id", agentID)
				}
				client, err := r.ownClient(ctx, m)
				if err != nil {
					return nil, err
				}
				mCopy := m
				return &resolvedAgent{kind: "own", machine: &mCopy, target: pane, client: client}, nil
			}
		}
		return nil, fmt.Errorf("unknown own agent %q (machine not found in saved machines)", agentID)

	case strings.HasPrefix(agentID, "guest:"):
		rest := strings.TrimPrefix(agentID, "guest:")
		shareID, target, ok := strings.Cut(rest, ":")
		if !ok || shareID == "" || target == "" {
			return nil, fmt.Errorf("invalid guest agent id %q", agentID)
		}
		shares, err := r.guestStore.List()
		if err != nil {
			return nil, err
		}
		var access *guest.Access
		for _, item := range shares {
			if item.ID() == shareID {
				c := item
				access = &c
				break
			}
		}
		if access == nil {
			return nil, fmt.Errorf("unknown guest share %q", shareID)
		}
		identity, err := guest.ExistingIdentity(GuestIdentityPath(r.dataDir))
		if err != nil {
			return nil, err
		}
		gc, err := r.guestClient(*access, identity)
		if err != nil {
			return nil, err
		}
		return &resolvedAgent{kind: "guest", access: access, target: target, client: gc.client}, nil

	default:
		return nil, fmt.Errorf("invalid agent id %q: expected own:<machine>:<pane> or guest:<share>:<pane>", agentID)
	}
}

// ownClient returns the client for m, dialing when there is no connection or
// the last one has ended.
func (r *Router) ownClient(ctx context.Context, m SavedMachine) (*engine.Client, error) {
	id := m.ID()
	r.mu.Lock()
	if client := r.liveOwn(id); client != nil {
		r.mu.Unlock()
		return client, nil
	}
	slot := r.dialing[id]
	if slot == nil {
		slot = make(chan struct{}, 1)
		r.dialing[id] = slot
	}
	r.mu.Unlock()

	select {
	case slot <- struct{}{}:
		defer func() { <-slot }()
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	r.mu.Lock()
	client := r.liveOwn(id)
	r.mu.Unlock()
	if client != nil {
		return client, nil
	}

	if m.KeyPath == "" {
		return nil, fmt.Errorf("machine %s has no SSH keyPath configured (password-only machines are not supported by herdrup-mcp)", id)
	}
	pem, err := os.ReadFile(m.KeyPath)
	if err != nil {
		return nil, fmt.Errorf("read SSH key for %s: %w", id, err)
	}
	bc, err := bridge.Dial(ctx, bridge.Config{
		Host:              m.Host,
		Port:              m.Port,
		User:              m.User,
		KeyPEM:            pem,
		Session:           m.Session,
		Pins:              PinsFor(r.dataDir, m),
		HostKeyAlgorithms: HostKeyAlgorithms(m),
	})
	if err != nil {
		return nil, err
	}
	ec := engine.New(engine.Bridge(bc))
	r.mu.Lock()
	r.own[id] = &ownConn{machine: m, bridge: bc, client: ec}
	r.mu.Unlock()
	return ec, nil
}

// liveOwn returns the cached client for id, or nil when there is none or its
// connection has ended. r.mu must be held.
func (r *Router) liveOwn(id string) *engine.Client {
	c := r.own[id]
	if c == nil {
		return nil
	}
	select {
	case <-c.client.Done():
		return nil
	default:
		return c.client
	}
}

// dropOwn closes client's connection. It leaves a newer connection to the
// same machine alone.
func (r *Router) dropOwn(id string, client *engine.Client) {
	r.mu.Lock()
	c := r.own[id]
	if c == nil || c.client != client {
		r.mu.Unlock()
		return
	}
	delete(r.own, id)
	r.mu.Unlock()
	_ = c.bridge.Close()
}

// refresh gives ra, an own agent, a live client again: wait_for_reply holds
// ra far longer than a connection may last.
func (r *Router) refresh(ctx context.Context, ra *resolvedAgent) error {
	client, err := r.ownClient(ctx, *ra.machine)
	if err != nil {
		return err
	}
	ra.client = client
	return nil
}

// outageError is a read that failed because the user's own machine could not
// be reached: the same read may work a moment later.
type outageError struct{ error }

func (e *outageError) Unwrap() error { return e.error }

// asOutage marks err as an outageError unless asking again would give the
// same answer.
func asOutage(err error) error {
	if err == nil || answered(err) {
		return err
	}
	return &outageError{err}
}

// answered reports an error that a new connection does not change: herdr's
// own answer, a refused login, a file here that cannot be read, or a reply
// this version cannot decode.
func answered(err error) bool {
	var (
		api         *bridge.APIError
		unsupported *engine.ErrUnsupported
		file        *fs.PathError
		syntax      *json.SyntaxError
		mismatch    *json.UnmarshalTypeError
	)
	return errors.As(err, &api) || errors.As(err, &unsupported) || bridge.Permanent(err) ||
		errors.As(err, &file) || errors.As(err, &syntax) || errors.As(err, &mismatch)
}

// repeatRead runs read with a live ra.client, and once more on a new
// connection when the first one dropped under it. read must change nothing
// on the machine. Guest transports dial for themselves.
func (r *Router) repeatRead(ctx context.Context, ra *resolvedAgent, read func() error) error {
	if ra.kind != "own" {
		return read()
	}
	if err := r.refresh(ctx, ra); err != nil {
		return asOutage(err)
	}
	err := read()
	if err == nil || ctx.Err() != nil || answered(err) {
		return err
	}
	r.dropOwn(ra.machine.ID(), ra.client)
	if err := r.refresh(ctx, ra); err != nil {
		return asOutage(err)
	}
	return asOutage(read())
}

func (r *Router) guestClient(access guest.Access, identity guest.Identity) (*guestConn, error) {
	id := access.ID()
	r.mu.Lock()
	if existing, ok := r.guests[id]; ok {
		r.mu.Unlock()
		return existing, nil
	}
	r.mu.Unlock()

	order := guest.NewHelloOrder(access.AgentTarget, access.AgentName)
	transport := guest.NewTransport(
		access,
		identity,
		r.guestClock,
		r.statements,
		func(label string) {
			_ = r.guestStore.Relabel(id, label, r.guestClock.Now())
		},
		func(target, name string) {
			_ = r.guestStore.Rebind(id, target, name)
		},
		order,
	)
	transport.SetFolderHandler(func(info guest.FolderInfo) {
		_ = r.guestStore.UpdateFolder(id, info)
	})
	ec := engine.New(transport)
	gc := &guestConn{access: access, transport: transport, client: ec, order: order}

	r.mu.Lock()
	if existing, ok := r.guests[id]; ok {
		r.mu.Unlock()
		_ = transport.Close()
		return existing, nil
	}
	r.guests[id] = gc
	r.mu.Unlock()
	return gc, nil
}

func (r *Router) listGuestShareAgents(ctx context.Context, access guest.Access, identity guest.Identity) ([]AgentSummary, error) {
	gc, err := r.guestClient(access, identity)
	if err != nil {
		return nil, err
	}
	result, running, folder, err := gc.client.GuestAgentListWithFolder(ctx)
	if err != nil {
		return nil, formatGuestError(err)
	}
	if folder != nil {
		_ = r.guestStore.UpdateFolder(access.ID(), guest.FolderInfo{ID: folder.ID, Name: folder.Name, Deleted: folder.Deleted})
		if folder.Deleted {
			return nil, nil
		}
	}
	if access.IsFolder() || folder != nil {
		out := make([]AgentSummary, 0, len(result.Agents))
		for i, a := range result.Agents {
			run := i >= len(running) || running[i]
			out = append(out, guestAgentSummary(access, a, run))
		}
		return out, nil
	}
	// Single-agent share: match the granted target (or first listed agent if rebound).
	for i, a := range result.Agents {
		if a.TerminalID == access.AgentTarget || a.PaneID == access.AgentTarget || len(result.Agents) == 1 {
			run := i >= len(running) || running[i]
			return []AgentSummary{guestAgentSummary(access, a, run)}, nil
		}
	}
	return nil, nil
}

// TranscriptTurn is a simplified, readable transcript entry returned by read_agent.
type TranscriptTurn struct {
	Type string `json:"type"`
	Text string `json:"text"`
	TsMs uint64 `json:"ts_ms,omitempty"`
}

// ReadAgentResult is the JSON payload returned by read_agent.
type ReadAgentResult struct {
	Agent     string           `json:"agent"`
	Source    string           `json:"source"` // "transcript" or "screen"
	Cursor    string           `json:"cursor,omitempty"`
	Entries   []TranscriptTurn `json:"entries,omitempty"`
	Text      string           `json:"text,omitempty"`
	Truncated bool             `json:"truncated,omitempty"`
}

func (r *Router) handleReadAgent(ctx context.Context, raw json.RawMessage) (CallToolResult, error) {
	var args struct {
		Agent    string `json:"agent"`
		Limit    int    `json:"limit"`
		MaxChars int    `json:"max_chars"`
	}
	if err := json.Unmarshal(raw, &args); err != nil {
		return CallToolResult{}, fmt.Errorf("invalid arguments: %w", err)
	}
	if args.Agent == "" {
		return CallToolResult{}, errors.New("agent is required")
	}
	if args.Limit <= 0 {
		args.Limit = DefaultReadLimit
	}
	if args.Limit > MaxReadLimit {
		args.Limit = MaxReadLimit
	}
	if args.MaxChars <= 0 {
		args.MaxChars = DefaultReadMaxChars
	}
	if args.MaxChars > MaxReadMaxChars {
		args.MaxChars = MaxReadMaxChars
	}

	ra, err := r.resolveAgent(ctx, args.Agent)
	if err != nil {
		return CallToolResult{}, err
	}
	res, err := r.readAgent(ctx, args.Agent, ra, args.Limit, args.MaxChars)
	if err != nil {
		return CallToolResult{}, formatGuestError(err)
	}
	return JSONResult(res)
}

func (r *Router) readAgent(ctx context.Context, agentID string, ra *resolvedAgent, limit, maxChars int) (res ReadAgentResult, err error) {
	err = r.repeatRead(ctx, ra, func() error {
		res, err = readAgentOnce(ctx, agentID, ra, limit, maxChars)
		return err
	})
	return res, err
}

func readAgentOnce(ctx context.Context, agentID string, ra *resolvedAgent, limit, maxChars int) (ReadAgentResult, error) {
	page, err := ra.client.AgentTranscript(ctx, herdrapi.AgentTranscriptParams{Target: ra.target})
	if err == nil {
		var parsed herdrapi.ResponseResultAgentTranscript
		if uerr := json.Unmarshal(page.Raw, &parsed); uerr != nil {
			return ReadAgentResult{}, fmt.Errorf("decode transcript: %w", uerr)
		}
		turns := extractTurns(parsed.Entries)
		truncated := false
		if len(turns) > limit {
			turns = turns[len(turns)-limit:]
			truncated = true
		}
		turns, charTrunc := boundTurnsByChars(turns, maxChars)
		return ReadAgentResult{
			Agent:     agentID,
			Source:    "transcript",
			Cursor:    parsed.After,
			Entries:   turns,
			Truncated: truncated || charTrunc,
		}, nil
	}

	// Only fall back to agent.read when the server does not support agent_transcript.
	var unsupported *engine.ErrUnsupported
	var apiErr *bridge.APIError
	canFallback := errors.As(err, &unsupported) || (errors.As(err, &apiErr) && (apiErr.Code == "unsupported" || apiErr.Code == "method_not_found" || apiErr.Code == "not_available"))
	if !canFallback {
		return ReadAgentResult{}, err
	}

	readRes, rerr := ra.client.AgentRead(ctx, herdrapi.AgentReadParams{Target: ra.target})
	if rerr != nil {
		return ReadAgentResult{}, rerr
	}
	text := readRes.Read.Text
	truncated := false
	if len(text) > maxChars {
		text = tail(text, maxChars)
		truncated = true
	}
	return ReadAgentResult{
		Agent:     agentID,
		Source:    "screen",
		Text:      text,
		Truncated: truncated,
	}, nil
}

func extractTurns(entries []herdrapi.TranscriptEntry) []TranscriptTurn {
	turns := make([]TranscriptTurn, 0, len(entries))
	for _, e := range entries {
		switch v := e.Value.(type) {
		case herdrapi.TranscriptEntryUser:
			turns = append(turns, TranscriptTurn{Type: "user", Text: v.Text, TsMs: v.TsMs})
		case herdrapi.TranscriptEntryReply:
			turns = append(turns, TranscriptTurn{Type: "reply", Text: v.Text, TsMs: v.TsMs})
		case herdrapi.TranscriptEntryRelay:
			turns = append(turns, TranscriptTurn{Type: "relay", Text: v.Text, TsMs: v.TsMs})
		case herdrapi.TranscriptEntryNote:
			text := v.Body
			if v.Title != "" {
				text = v.Title + ": " + text
			}
			turns = append(turns, TranscriptTurn{Type: "note", Text: text, TsMs: v.TsMs})
		case herdrapi.TranscriptEntrySummary:
			turns = append(turns, TranscriptTurn{Type: "summary", Text: v.Text, TsMs: v.TsMs})
		case herdrapi.TranscriptEntryTurnEnd:
			if v.Error != nil && *v.Error != "" {
				turns = append(turns, TranscriptTurn{Type: "error", Text: *v.Error, TsMs: v.TsMs})
			}
		}
	}
	return turns
}

// tail returns at most the last n bytes of s, which is longer, from the
// start of a character.
func tail(s string, n int) string {
	start := len(s) - n
	for start < len(s) && !utf8.RuneStart(s[start]) {
		start++
	}
	return s[start:]
}

func boundTurnsByChars(turns []TranscriptTurn, maxChars int) ([]TranscriptTurn, bool) {
	if len(turns) == 0 || maxChars <= 0 {
		return turns, false
	}
	total := 0
	keepFrom := len(turns)
	for i := len(turns) - 1; i >= 0; i-- {
		n := len(turns[i].Text)
		if total+n > maxChars {
			if keepFrom == len(turns) {
				// Always keep at least the latest turn, tail-truncated to maxChars.
				t := turns[i]
				if len(t.Text) > maxChars {
					t.Text = tail(t.Text, maxChars)
				}
				return []TranscriptTurn{t}, true
			}
			return turns[keepFrom:], true
		}
		total += n
		keepFrom = i
	}
	return turns, false
}

// SendMessageResult is the JSON payload returned by send_message.
type SendMessageResult struct {
	Agent    string `json:"agent"`
	Delivery string `json:"delivery"`
	Note     string `json:"note,omitempty"`
}

func (r *Router) handleSendMessage(ctx context.Context, raw json.RawMessage) (CallToolResult, error) {
	var args struct {
		Agent   string `json:"agent"`
		Message string `json:"message"`
	}
	if err := json.Unmarshal(raw, &args); err != nil {
		return CallToolResult{}, fmt.Errorf("invalid arguments: %w", err)
	}
	if args.Agent == "" {
		return CallToolResult{}, errors.New("agent is required")
	}
	if strings.TrimSpace(args.Message) == "" {
		return CallToolResult{}, errors.New("message is required")
	}

	ra, err := r.resolveAgent(ctx, args.Agent)
	if err != nil {
		return CallToolResult{}, err
	}
	// Identical call to Herdrup Desktop's submitPanePrompt (app/desk_interaction_compose.go:288):
	// uses the exact same engine.Client.AgentPrompt over the SSH bridge (own) or
	// guest.Transport with the user's guest.Identity (guest).
	res, err := ra.client.AgentPrompt(ctx, herdrapi.AgentPromptParams{
		Target: ra.target,
		Text:   args.Message,
		Wait:   &promptWait,
	})
	if err != nil {
		return CallToolResult{}, formatGuestError(err)
	}
	delivery := "submitted"
	note := ""
	if res.Delivery != nil {
		delivery = string(*res.Delivery)
	}
	if delivery == string(herdrapi.AgentPromptDeliveryWrittenToPTY) {
		note = "Sent to terminal; agent submission not verified"
	}
	return JSONResult(SendMessageResult{
		Agent:    args.Agent,
		Delivery: delivery,
		Note:     note,
	})
}

// WaitForReplyResult is the JSON payload returned by wait_for_reply.
type WaitForReplyResult struct {
	Agent  string `json:"agent"`
	Status string `json:"status"`
	Reply  string `json:"reply"`
	// ReplyError says why the reply could not be read; Reply is then empty.
	ReplyError string `json:"reply_error,omitempty"`
	TimedOut   bool   `json:"timed_out,omitempty"`
	Cursor     string `json:"cursor,omitempty"`
}

func (r *Router) handleWaitForReply(ctx context.Context, raw json.RawMessage) (CallToolResult, error) {
	var args struct {
		Agent          string `json:"agent"`
		TimeoutSeconds int    `json:"timeout_seconds"`
	}
	if err := json.Unmarshal(raw, &args); err != nil {
		return CallToolResult{}, fmt.Errorf("invalid arguments: %w", err)
	}
	if args.Agent == "" {
		return CallToolResult{}, errors.New("agent is required")
	}
	if args.TimeoutSeconds <= 0 {
		args.TimeoutSeconds = DefaultWaitTimeout
	}
	if args.TimeoutSeconds > MaxWaitTimeout {
		args.TimeoutSeconds = MaxWaitTimeout
	}

	ra, err := r.resolveAgent(ctx, args.Agent)
	if err != nil {
		return CallToolResult{}, err
	}

	waitCtx, cancel := context.WithTimeout(ctx, time.Duration(args.TimeoutSeconds)*time.Second)
	defer cancel()

	var lastStatus herdrapi.AgentStatus
	// A machine that cannot be reached is a missed poll, not the end of the
	// wait: ask again, less and less often, until the time is up.
	outage := engine.Backoff{Initial: r.pollInterval}
	for {
		pause := r.pollInterval
		var lost *outageError
		status, err := r.agentStatus(waitCtx, ra)
		if err == nil {
			lastStatus = status
			if status != herdrapi.AgentStatusWorking {
				res, err := r.waitResult(ctx, args.Agent, ra, status, false)
				if !errors.As(err, &lost) || waitCtx.Err() != nil {
					return JSONResult(res)
				}
			}
		} else if !errors.As(err, &lost) && waitCtx.Err() == nil {
			return CallToolResult{}, formatGuestError(err)
		}
		if lost != nil {
			pause = outage.Next()
		} else {
			outage.Reset()
		}

		timer := time.NewTimer(pause)
		select {
		case <-waitCtx.Done():
			timer.Stop()
			if errors.Is(waitCtx.Err(), context.DeadlineExceeded) {
				res, _ := r.waitResult(ctx, args.Agent, ra, lastStatus, true)
				return JSONResult(res)
			}
			return CallToolResult{}, waitCtx.Err()
		case <-timer.C:
		}
	}
}

func (r *Router) agentStatus(ctx context.Context, ra *resolvedAgent) (herdrapi.AgentStatus, error) {
	if ra.kind == "own" {
		var list herdrapi.ResponseResultAgentList
		err := r.repeatRead(ctx, ra, func() (err error) {
			list, err = ra.client.AgentList(ctx, herdrapi.AgentListParams{})
			return err
		})
		if err != nil {
			return "", err
		}
		for _, a := range list.Agents {
			if a.PaneID == ra.target || a.TerminalID == ra.target {
				return a.AgentStatus, nil
			}
		}
		return "", fmt.Errorf("agent %s not found on machine", ra.target)
	}
	list, _, _, err := ra.client.GuestAgentListWithFolder(ctx)
	if err != nil {
		return "", err
	}
	for _, a := range list.Agents {
		if a.TerminalID == ra.target || a.PaneID == ra.target || (!ra.access.IsFolder() && len(list.Agents) == 1) {
			return a.AgentStatus, nil
		}
	}
	return "", fmt.Errorf("shared agent %s not found", ra.target)
}

// waitResult is wait_for_reply's answer: the agent's status with its latest
// reply, or with why that could not be read. That error is also returned.
func (r *Router) waitResult(ctx context.Context, agentID string, ra *resolvedAgent, status herdrapi.AgentStatus, timedOut bool) (WaitForReplyResult, error) {
	out := WaitForReplyResult{Agent: agentID, Status: string(status), TimedOut: timedOut}
	reply, cursor, err := r.latestReply(ctx, agentID, ra)
	if err != nil {
		out.ReplyError = formatGuestError(err).Error()
	}
	out.Reply, out.Cursor = reply, cursor
	return out, err
}

func (r *Router) latestReply(ctx context.Context, agentID string, ra *resolvedAgent) (reply, cursor string, err error) {
	readCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	res, err := r.readAgent(readCtx, agentID, ra, DefaultReadLimit, DefaultReadMaxChars)
	if err != nil {
		return "", "", err
	}
	if res.Source == "screen" {
		return res.Text, "", nil
	}
	for i := len(res.Entries) - 1; i >= 0; i-- {
		if res.Entries[i].Type == "reply" {
			return res.Entries[i].Text, res.Cursor, nil
		}
	}
	if len(res.Entries) > 0 {
		return res.Entries[len(res.Entries)-1].Text, res.Cursor, nil
	}
	return "", res.Cursor, nil
}

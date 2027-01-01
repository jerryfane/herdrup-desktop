package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/egoist/mygo"
	"github.com/jerryfane/herdrup-desktop/internal/account"
	"github.com/jerryfane/herdrup-desktop/internal/bridge"
	"github.com/jerryfane/herdrup-desktop/internal/engine"
	"github.com/jerryfane/herdrup-desktop/internal/gramstore"
	"github.com/jerryfane/herdrup-desktop/internal/guest"
	"github.com/jerryfane/herdrup-desktop/internal/herdr"
	"github.com/jerryfane/herdrup-desktop/internal/herdrapi"
	"github.com/jerryfane/herdrup-desktop/internal/live"
)

// Machine is a saved connection. It holds no secret: the key stays in its
// file and a password is never written down.
type Machine struct {
	Nickname string `json:"nickname"`
	Host     string `json:"host"`
	Port     int    `json:"port"`
	User     string `json:"user"`
	KeyPath  string `json:"keyPath"`
	Session  string `json:"session"`
	// Paired hosts prefer the plain ed25519/RSA keys advertised by herdr pair,
	// rather than an unrelated ECDSA key or certificate served by the same sshd.
	Paired bool `json:"paired,omitempty"`
	// HostKeyType is the type of a Paired machine's pinned host key when
	// another device's approval pinned it (pair-v1): ed25519 or ECDSA. A
	// connection offers only that type and its certificate form
	// (hostKeyAlgorithms). "" is herdr pair's own key.
	HostKeyType string `json:"hostKeyType,omitempty"`
	// HostKeyPin is that pinned key's fingerprint (bridge.Fingerprint),
	// kept in the profile rather than with the pins this computer trusts
	// on first use: the machine's connections check it (pinsFor), and it is
	// saved with the profile in one write.
	HostKeyPin string `json:"hostKeyPin,omitempty"`
	// SyncID is the machine's id in the HerdrUp account's hosts (a lowercase
	// UUID), "" until it first synced (desk_account_sync.go).
	SyncID string `json:"syncId,omitempty"`
	// LocalID is this device's own id for the saved profile (32 hex digits),
	// given when it is saved (or first read without one) and never reused: a
	// profile saved later at the same user@host:port gets another. A live
	// link knows its profile by it (desk_guest_relabel.go).
	LocalID string `json:"localId,omitempty"`
	// LabelRev is the revision of the machine's invite label (inviteLabel)
	// for its guests: the unix ms of the rename that set it, never below
	// the one before, 0 until a rename (desk_guest_relabel.go). Herdr keeps
	// it on each share and invite (guest_relabel_rev), so an older relabel
	// never overwrites a newer one.
	LabelRev uint64 `json:"labelRev,omitempty"`
}

// SavedMachine is one machine in the saved set.
type SavedMachine struct {
	// ID is user@host:port, which identifies a machine in the set.
	ID string `json:"id"`
	Machine
	// Active marks the machine the desk connects to.
	Active bool `json:"active"`
}

// MachinePatch is an edit of a saved profile: the fields its editor
// changed, each nil where the editor left the field as it opened.
// EditMachine applies it to the profile as saved when the edit lands, so a
// change saved since the editor opened to a field it left alone (another
// device's rename through the account, a session switch) is kept.
type MachinePatch struct {
	Nickname *string `json:"nickname,omitempty"`
	Host     *string `json:"host,omitempty"`
	Port     *int    `json:"port,omitempty"`
	User     *string `json:"user,omitempty"`
	KeyPath  *string `json:"keyPath,omitempty"`
	Session  *string `json:"session,omitempty"`
}

// over is m with p's fields in place of its own.
func (p MachinePatch) over(m Machine) Machine {
	for _, f := range []struct{ to, from *string }{{&m.Nickname, p.Nickname}, {&m.Host, p.Host}, {&m.User, p.User}, {&m.KeyPath, p.KeyPath}, {&m.Session, p.Session}} {
		if f.from != nil {
			*f.to = *f.from
		}
	}
	if p.Port != nil {
		m.Port = *p.Port
	}
	return m
}

// machineID identifies m in the saved set. The session is not part of it:
// it is the session last chosen on that machine.
func machineID(m Machine) string {
	port := m.Port
	if port == 0 {
		port = 22
	}
	return m.User + "@" + net.JoinHostPort(m.Host, strconv.Itoa(port))
}

// machineStore is machines.json: every saved machine and the active one.
type machineStore struct {
	Active   string    `json:"active"`
	Machines []Machine `json:"machines"`
}

func (s *machineStore) find(id string) int {
	for i, m := range s.Machines {
		if machineID(m) == id {
			return i
		}
	}
	return -1
}

// ConnState is the connection as the window shows it.
type ConnState struct {
	// Phase is "idle", "connecting", "connected" or "error".
	Phase   string `json:"phase"`
	Message string `json:"message"`
	Machine string `json:"machine"`
	// Herdr is the version and protocol of the connected herdr.
	Herdr string `json:"herdr"`
	// Live is true when events_v2 drives updates, false when polling.
	Live bool `json:"live"`
	// OrdinaryHerdr is true when the connected host runs upstream herdr
	// without our fork's api-bridge (connected via remote-api-bridge).
	OrdinaryHerdr bool `json:"ordinaryHerdr,omitempty"`
	// Demo is true while the app is showing the offline sample workspace.
	Demo  bool             `json:"demo,omitempty"`
	Guest *GuestConnection `json:"guest,omitempty"`
}

// BoardUpdate is a new status board.
type BoardUpdate struct {
	Board    herdr.Board `json:"board"`
	ListedAt string      `json:"listedAt"`
	// Session is the herdr session the board shows, "" for the default.
	// The page forgets photos that failed when it changes (#42).
	Session string `json:"session"`
	// MachineID identifies the saved SSH connection that owns this board.
	MachineID string `json:"machineID"`
}

// PaneToolRequested is broadcast when an agent asks to open a Chat tool
// (herdr pane.tool_requested, gated by capabilities.pane_show_tool).
type PaneToolRequested struct {
	MachineID     string `json:"machineID"`
	Session       string `json:"session"`
	PaneID        string `json:"paneID"`
	Tool          string `json:"tool"`
	Path          string `json:"path,omitempty"`
	TerminalID    string `json:"terminalID,omitempty"`
	URL           string `json:"url,omitempty"`
	RequestedAtMs int64  `json:"requestedAtMs"`
}

// paneToolRequested is what the page is told of an agent's request on a machine.
func paneToolRequested(machineID, session string, req *live.PaneToolRequested) PaneToolRequested {
	return PaneToolRequested{
		MachineID:     machineID,
		Session:       session,
		PaneID:        req.PaneID,
		Tool:          req.Tool,
		Path:          req.Path,
		TerminalID:    req.TerminalID,
		URL:           req.URL,
		RequestedAtMs: req.RequestedAtMs,
	}
}

// AgentFilesChanged is broadcast when an agent's named/sent file list changes
// (herdr agent.files_changed, gated by capabilities.agent_files).
type AgentFilesChanged struct {
	MachineID string `json:"machineID"`
	Session   string `json:"session"`
	PaneID    string `json:"paneID"`
	Revision  uint64 `json:"revision"`
}

var (
	// BoardChanged is sent after every agent.list.
	BoardChanged = mygo.NewEvent[BoardUpdate]("board:changed")
	// StateChanged is sent when the connection changes.
	StateChanged = mygo.NewEvent[ConnState]("state:changed")
	// MachineStatusChanged is sent with the saved machines' statuses when
	// SetMachineFederation has re-read them.
	MachineStatusChanged = mygo.NewEvent[[]SavedMachineStatus]("machine-status:changed")
	// PaneToolRequestedEvent is sent when an agent asks to open a Chat tool.
	PaneToolRequestedEvent = mygo.NewEvent[PaneToolRequested]("pane:tool-requested")
	// AgentFilesChangedEvent is sent when an agent's file list changed.
	AgentFilesChangedEvent = mygo.NewEvent[AgentFilesChanged]("agent:files-changed")
)

// storeLock serialises reads and writes of the desk's files (machines.json,
// prompts.json, account-sync.json). It is one slot: a wait for it can end
// with a ctx (LockCtx, LockBestEffort), leaving nothing behind.
type storeLock struct {
	once sync.Once
	slot chan struct{}
	// replayed is whether this hold has replayed a commit record a failure
	// left (Desk.replayCommit): once per hold. Only the holder touches it.
	replayed bool
}

func (l *storeLock) ch() chan struct{} {
	l.once.Do(func() { l.slot = make(chan struct{}, 1) })
	return l.slot
}

func (l *storeLock) Lock() {
	l.ch() <- struct{}{}
	l.held()
}

func (l *storeLock) Unlock() { <-l.ch() }

// held begins a hold: it replays afresh.
func (l *storeLock) held() { l.replayed = false }

// LockCtx takes the lock for work done for ctx: true (held) only while ctx
// lives, so the caller need not ask ctx again; false (not held) once ctx
// ended, before or during the wait.
func (l *storeLock) LockCtx(ctx context.Context) bool {
	select {
	case l.ch() <- struct{}{}:
	case <-ctx.Done():
		return false
	}
	if ctx.Err() != nil {
		l.Unlock()
		return false
	}
	l.held()
	return true
}

// TryLock takes the lock if it is free; false (not held) when it is not.
func (l *storeLock) TryLock() bool {
	select {
	case l.ch() <- struct{}{}:
		l.held()
		return true
	default:
		return false
	}
}

// LockBestEffort takes the lock for writing down what already happened
// (an answer the service gave a round that may have ended since): a free
// lock is taken even once ctx ended, and a held one is waited for only
// while ctx lives; false (not held) when the wait ended first, and the
// caller keeps the work for later.
func (l *storeLock) LockBestEffort(ctx context.Context) bool {
	if l.TryLock() {
		return true
	}
	select {
	case l.ch() <- struct{}{}:
		l.held()
		return true
	case <-ctx.Done():
		return false
	}
}

// Desk keeps a set of saved machines, connects to the active one and keeps
// its board current. One machine is connected at a time.
type Desk struct {
	dir string // per-user data directory

	storeMu storeLock // serialises reads and writes of the desk's files
	// stageMachines writes machines.json's next content beside it
	// (stageFile), and commitMachines puts that in place (commitFile); nil
	// is the default. Replaced in tests.
	stageMachines  func(path string, data []byte) (tmp string, err error)
	commitMachines func(tmp, path string) (published bool, err error)
	notifications  notificationSettings
	pairingMu      sync.Mutex

	// undurable: machines.json as read may not survive a crash, a label
	// revision in it included, so no relabel goes out and no invite of the
	// machine opens (desk_guest_relabel.go). Set at start (nothing synced
	// yet) and by a store that failed; cleared by a store, or a sync of the
	// folder, that fully succeeded (settle). Owned by storeMu: read and
	// written only while holding it.
	undurable bool

	guestAcceptMu sync.Mutex
	guestStore    *guest.Store
	guestOrdersMu sync.Mutex
	guestOrders   map[string]*guest.HelloOrder
	// inviteTransport fetches short invite links' sealed invites; nil is
	// http.DefaultTransport. Replaced in tests.
	inviteTransport http.RoundTripper
	// guestClock times a guest's relay backoff and status poll
	// (desk_guest.go); replaced in tests.
	guestClock guest.Clock
	pins       *bridge.FilePinStore
	// account is the HerdrUp account session (desk_account.go); its
	// refresh token lives in accountStore, the system credential store.
	account      *account.Client
	accountStore *account.SecretsStore
	accountSync  accountSync
	accountEnrol accountEnrol
	// statements are the account's statements for the guest shares bound
	// to it (guestStatements).
	statements *account.StatementCache
	// webApproval is the browser approval this computer is running (web
	// owner access, desk_web_access.go); guarded by mu.
	webApproval *webApproval
	// pairApproval is the pair request from another device this computer
	// is approving (desk_pair_approve.go); guarded by mu.
	pairApproval *pairApproval
	// pairRequest is this computer's request to be paired from another
	// device (desk_pair_request.go); guarded by mu.
	pairRequest *pairRequest
	// pairStartMu holds one PairRequestStart's ask to the service and its
	// install here at a time, so they are in the service's order.
	pairStartMu sync.Mutex
	// openBrowser opens a URL in the system browser; replaced in tests.
	openBrowser func(string) error
	// signinReturn awaits the page an agent's sign-in ends on
	// (desk_agent_signin.go).
	signinReturn signinReturn
	// publishTopics sends a Topics update to the page (broadcastTopics); a
	// test sets its own recorder before a view opens.
	publishTopics func(TopicsUpdate)
	// publishPromptLog sends PromptLogChanged to the page, under d.mu; a
	// test sets its own recorder before connecting.
	publishPromptLog func(PromptLogChange)
	// publishPromptSend sends PromptSendSettled to the page when background
	// verification of an owner prompt send finishes; replaced in tests.
	publishPromptSend func(PromptSendOutcome)
	// publishPushStillRegistered sends PushStillRegisteredEvent to the page.
	publishPushStillRegistered func(PushStillRegistered)
	// promptVerifySeq mints unique IDs for background prompt verifications.
	promptVerifySeq atomic.Uint64
	// promptVerifyDelays overrides defaultPromptVerifyDelays in tests.
	promptVerifyDelays []time.Duration

	// shareLinksMu guards share-links.json (desk_share_link.go).
	shareLinksMu       sync.Mutex
	shareLinksCleaning atomic.Bool

	// mcpAddsMu is held while machines are added to a connection, and guards
	// mcp-adds.json (desk_mcp_machines.go).
	mcpAddsMu storeLock

	mu                 sync.Mutex
	pendingGuestInvite string
	// pairingLink is a herdrup://pair# link the system opened, until it is
	// paired or discarded (desk_pairing.go); its token never leaves Go.
	pairingLink pairingLink
	// pendingMCPConnect is a herdrup://mcp-connect link the system opened,
	// until the page takes it (desk_mcp_connect.go).
	pendingMCPConnect *mcpConnectPending
	// mcpHostMachines remembers host_id -> machineID (saved or hub/inner) for MCP grants.
	mcpHostMachines map[string]string
	// mcpMachineLabels remembers combined hub/inner machineID -> display label.
	mcpMachineLabels map[string]string
	// mcpClientFor overrides ownerClient in tests for MCP grant RPCs.
	mcpClientFor func(ctx context.Context, m Machine) (*engine.Client, func(), error)
	state        ConnState
	board        *BoardUpdate
	// peers are the federation peers of board's agents.
	peers          []engine.PeerSummary
	cancel         context.CancelFunc
	link           *link   // the current connection; nil when disconnected
	retiring       []*link // links detached outside Disconnect whose work is still draining
	interaction    *interaction
	toolTerminals  map[string]*interaction
	settings       *settingsSession
	creation       *creationSession
	terminalsMigMu sync.Mutex
	updates        map[string]*serverUpdate
	appUpdates     *appUpdates // the app's own updates (desk_updates_app.go)
	// onBoard observes boards for the CI smoke capture.
	onBoard func(BoardUpdate)
	// presence takes the agents needing you to the tray and notifications
	// (presence.go, tray.go).
	presence     *presence
	pendingAgent *AgentTarget
	// pendingAppUpdates is an App updates request (the update notification's
	// or the tray's) the page has not shown yet.
	pendingAppUpdates bool
	// appUpdateNudge asks the app-update loop for a check if one is soon due
	// (nudgeAppUpdates: the window gains focus, the system wakes).
	appUpdateNudge chan struct{}
	// openFolders keeps the folders open on this device; alert shows a
	// folder save that failed.
	openFolders *openFolders
	alert       func(string)
	// failure shows an agent action that failed (AlertAgentFailure).
	failure func(title, detail string)

	avatars  avatarStore  // desk_avatars.go
	sessions sessionWatch // desk_sessions.go

	gram gramDesk // desk_gram.go
	// guestGram is the combined guest Gram while a shared agent shows
	// (desk_guest_gram_hub.go), nil otherwise.
	guestGram atomic.Pointer[guestGramHub]
	// guestGramSettingUp, when set before the first guest connects, runs as a
	// shared agent found to share Gram is set up, before its Gram exists; tests
	// hold that moment open. Never changed once a hub runs.
	guestGramSettingUp func(grant string)
	// guestRosterWant is the shares whose agents the guest home lists live
	// beside the open one (GuestRosterWatch, desk_guest_roster.go), kept
	// across hubs; guestRosterMu guards it.
	guestRosterMu   sync.Mutex
	guestRosterWant []string
	// gramListed, when set before the first head load, runs as each head
	// load's list is answered (or fails), before saved copies' files expire
	// by it; tests hold that moment open.
	gramListed func()
	// gramRename moves downloads aside (gramDetachCache); nil is os.Rename.
	// Tests make it fail. Set under d.mu.
	gramRename func(oldpath, newpath string) error
	// gramCacheGen counts the download cache's claims and detaches, made
	// under d.mu: a delete in place outside it checks that no later change
	// took the cache (gramDiscard.drop).
	gramCacheGen atomic.Uint64
	// saved is this device's saved Gram messages, read on first use.
	saved     *gramstore.Saved
	savedOnce sync.Once
	// cacheDir holds downloaded Gram files; "" is <dir>/cache.
	cacheDir string
	// media serves cached audio/video preview files over the herdrup-media:// scheme.
	media mediaRegistry
	// pages serves sandboxed interactive agent HTML pages over herdrup-page://<tok>/.
	pages pageRegistry
	// embedded guards the app against what runs in its page (page_freeze_watch.go).
	embedded embeddedGuard
	// previewCancels tracks in-flight preview downloads so the UI can cancel them.
	previewCancels previewCancelRegistry
	// The system's file dialogs, opener and clipboard (mygo), replaced in
	// tests.
	openDialog     func(ctx context.Context) ([]string, error)
	saveDialog     func(ctx context.Context, name string) (string, error)
	// On a phone a file made first is handed to the system (desk_export.go).
	phone     bool
	saveCopy  func(path, name string) error
	shareFile func(path string) error
	exports   exportRegistry
	openPath       func(path string) error
	writeClipboard func(text string)
	// usage is the anonymous daily usage count (usage_ping.go). It sends
	// nothing until main gives it a URL.
	usage *usagePing
	// firstSteps is the one-time onboarding step signal (first_steps.go),
	// under the same switch and install ID as usage.
	firstSteps *firstSteps
	// crash is the opt-in crash reports (crash_reports.go), under the same switch.
	crash *crashReporter
	// boards is the last listed board per machine and session, shown while
	// connecting (desk_board_cache.go).
	boards boardCache
	// ordinaryByMachine remembers the last known ordinary-herdr state per
	// machine id so reconnects and new links to the same machine preserve it
	// without duplicating state in the frontend. Guarded by d.mu.
	ordinaryByMachine map[string]bool
	// mobilePush manages Android FCM enrollment and herdr device registration.
	mobilePush mobilePush
}

// boardWatch is one board watch, installed whole: the session it
// addresses, its client (whose ping it has cached) and its lifetime. A
// session switch moves link.session on and ends ctx before the next watch
// replaces the record.
type boardWatch struct {
	session string
	client  *engine.Client
	ctx     context.Context
}

// link is the connection to the active machine. Its fields are guarded by
// Desk.mu, but work, which has its own lock.
type link struct {
	id            string // machineID of the machine
	demo          bool   // true for offline in-memory demo workspace (never saved or synced)
	agentActionID uint64 // rotated when the client or watch changes
	// session is the herdr session the board shows. Switching it keeps the
	// SSH connection.
	session string
	// shareLabel names the machine to the guests of its agents' shares
	// (guest.invite.create's machine_label, shown on the invite page and
	// under SHARED WITH YOU): the saved machine's nickname, else its host,
	// never user@host:port, as herdr takes it (inviteLabel), as saved in
	// the profile it was started with, then as each publishLabel reads it
	// (desk_guest_relabel.go). A share view's preview; an invite of the
	// machine takes the label publishLabel verifies. A guest's link has its
	// access's label.
	shareLabel string
	// sentRev is the label revision herdr has taken on this SSH connection
	// (0 at each connect); sendingRev, the one sent and not yet answered.
	// A herdr with guest_relabel_rev is owed a saved revision above both.
	sentRev, sendingRev uint64
	// legacyOn: this SSH connection's first list read the link's profile,
	// so a herdr without guest_relabel_rev may be sent a rename made from
	// then on (legacyPending: exact label and revision saved locally);
	// false, and zero, at each connect.
	legacyOn      bool
	legacyPending shownLabel
	// profile is the local id (Machine.LocalID) of the saved profile the
	// link was started with; "" when that id was not stored (load): the
	// link then relabels nothing and opens no invite of its machine for
	// its run (desk_guest_relabel.go).
	profile string
	// relabelVia is the route a machine-wide relabel takes now: the SSH
	// connection's view whose list reported its capabilities, and that
	// connection's lifetime. A session switch keeps it (unlike caps and
	// the board watch); zero while not connected. A relabel takes it when
	// scheduled (desk_guest_relabel.go).
	relabelVia relabelRoute
	// relabels counts the relabels scheduled and not yet ended.
	relabels atomic.Int32
	// sessionGen counts session switches, so a read begun on one session
	// is not taken for the session it switched back to.
	sessionGen  uint64
	client      *bridge.Client // nil until connected
	guest       *guest.Transport
	guestClient *engine.Client
	// access is a guest link's share (nil for owner links). The Access it
	// points to never changes once stored: writers store a changed copy
	// (setAccess), so any goroutine may Load it, with or without Desk.mu,
	// and read one whole share; a rebind (guestRebound) can land while a
	// Gram poll reads it.
	access atomic.Pointer[guest.Access]
	// grantID is the immutable guest grant ID (access.ID()); "" for owner links.
	grantID string
	// agentsRev is the guest HelloOrder AgentRev that produced agents.
	agentsRev uint64
	// folderListed: an agent list has given this folder share's folder
	// metadata (guestFolderUpdated). From then on only lists change it; a
	// hello's, which can be older than the list (another session's), is
	// only the seed before the first list. Guarded by Desk.mu.
	folderListed bool
	// guestPoll wakes a guest's status poll (runGuest) after a send, an
	// answer or a menu key; nil for the owner.
	guestPoll chan struct{}
	// guestKeyTaken: the host took one of this guest's menu keys, so it is
	// not a host that keeps answers for the owner (GuestMenuKey).
	guestKeyTaken atomic.Bool
	// restart ends the current watch so the next one addresses session.
	restart context.CancelFunc
	// guestCtx is a guest link's lifetime (runGuest); an owner link's is
	// its watch's (lifetime).
	guestCtx context.Context
	// watch is the current board watch: the prompt log reads with its
	// client (desk_prompt_log.go). nil for a guest link.
	watch *boardWatch
	// agents are the latest list the board was built from, and groups the
	// session's folders and stars.
	agents []herdrapi.AgentInfo
	groups *groupsStore
	// needing are the panes that needed you in the watch's last list, nil
	// before its first: startedNeedingYou's baseline.
	needing map[string]bool
	// caps are the watched herdr's capabilities from its ping, nil before
	// the first list: the agent menus' agent_avatar and
	// agent_session_transfer (desk_agent_actions.go).
	caps *herdrapi.ServerCapabilities
	// transcriptAgy is capabilities.transcript_agy from the same ping
	// (read outside the pinned herdr schema until the pin carries it).
	transcriptAgy bool
	// transcriptClaude is capabilities.transcript_claude from the same ping.
	transcriptClaude bool
	// transcriptCodex is capabilities.transcript_codex from the same ping.
	transcriptCodex bool
	// transcriptImages is capabilities.transcript_images from the same ping (herdr#896).
	transcriptImages bool
	// gitmootMessageShow is capabilities.gitmoot_message_show from the same ping (herdr#943).
	gitmootMessageShow bool
	// agentCommands is capabilities.agent_commands from the same ping (herdr#1321).
	agentCommands bool
	// agentSignin is capabilities.agent_signin from the same ping (herdr#1320).
	agentSignin bool
	// backgroundWork maps pane_id to running background work counts from
	// agent.list / agent.background_work_changed when the server advertises
	// capabilities.agent_background_work.
	backgroundWork map[string]herdrapi.AgentBackgroundWork
	// hibernation maps pane_id to hibernation state (sleeping) when the
	// server reports hibernated panes or pane.hibernated/pane.woke events.
	hibernation map[string]herdrapi.PaneHibernation
	// wakeFailed maps pane_id to the last pane.wake_failed error while sleeping.
	wakeFailed map[string]string
	// setupRequired maps pane_id to why the agent takes no message, while it
	// takes none.
	setupRequired map[string]string
	// gram is the Gram state of a shared agent in the combined guest Gram
	// (guestGramHub); nil for the connection Desk.gram follows. cancelGram
	// ends that shared agent's reads.
	gram       *gramDesk
	cancelGram context.CancelFunc
	// work is the link's background work, which Disconnect waits for.
	work linkWork
}

// setAccess stores a copy of l's share changed by edit. The caller holds
// Desk.mu, which orders the writers: the load, copy and store are not one
// atomic step.
func (l *link) setAccess(edit func(*guest.Access)) {
	next := *l.access.Load()
	edit(&next)
	l.access.Store(&next)
}

// lifetime is the context the link's current work runs for: an owner
// link's board watch's, which ends when the session or connection is
// replaced, else a guest link's; nil before either starts. Desk.mu held.
func (l *link) lifetime() context.Context {
	if l.watch != nil {
		return l.watch.ctx
	}
	return l.guestCtx
}

// disconnectWait bounds how long Disconnect waits for a link's background
// work to end.
const disconnectWait = 5 * time.Second

// linkWork is a link's background work: its watch, Gram polls, refreshes and
// downloads, each of which can write to the desk's directory. Disconnect
// waits for it (a test's TempDir cleanup met such writes, #540), but only so
// long: work still running at the bound (a stalled network call) may write
// after. Work can start while that wait runs (a refresh queued behind a load
// that just ended), so this is a guarded count, not a WaitGroup: once sealed,
// Go starts nothing.
type linkWork struct {
	mu      sync.Mutex
	running int
	closing bool
	// idle is closed as the running work ends after Seal; nil until a Wait
	// waits.
	idle chan struct{}
}

// Go runs f on a goroutine of its own as the link's work, unless the link is
// closing: false then, and f does not run.
func (w *linkWork) Go(f func()) bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closing {
		return false
	}
	w.running++
	go func() {
		defer w.done()
		f()
	}()
	return true
}

func (w *linkWork) done() {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.running--
	if w.running == 0 && w.idle != nil {
		close(w.idle)
		w.idle = nil
	}
}

// Seal refuses further work.
func (w *linkWork) Seal() {
	w.mu.Lock()
	w.closing = true
	w.mu.Unlock()
}

// Wait waits for the running work of a sealed link to end, at most bound;
// false when some still runs.
func (w *linkWork) Wait(bound time.Duration) bool {
	w.mu.Lock()
	if w.running == 0 {
		w.mu.Unlock()
		return true
	}
	if w.idle == nil {
		w.idle = make(chan struct{})
	}
	idle := w.idle
	w.mu.Unlock()
	timer := time.NewTimer(bound)
	defer timer.Stop()
	select {
	case <-idle:
		return true
	case <-timer.C:
		return false
	}
}

// closeLinks seals every link, so none starts work while another drains,
// then waits for their work, all within bound; false when some still runs.
func closeLinks(links []*link, bound time.Duration) bool {
	for _, l := range links {
		l.work.Seal()
	}
	deadline := time.Now().Add(bound)
	idle := true
	for _, l := range links {
		idle = l.work.Wait(time.Until(deadline)) && idle
	}
	return idle
}

// goLinkWork runs f as l's tracked work, or on a plain goroutine when l is
// nil (pure unit tests without a link).
func goLinkWork(l *link, f func()) bool {
	if l == nil {
		go f()
		return true
	}
	return l.work.Go(f)
}

// bgWork tracks non-link background work (such as syncMachinesSoon) so
// Disconnect can wait for in-flight runs without racing concurrent Adds.
type bgWork struct {
	mu      sync.Mutex
	running int
	idle    chan struct{}
}

func (w *bgWork) Add() {
	w.mu.Lock()
	w.running++
	w.mu.Unlock()
}

func (w *bgWork) Done() {
	w.mu.Lock()
	w.running--
	if w.running == 0 && w.idle != nil {
		close(w.idle)
		w.idle = nil
	}
	w.mu.Unlock()
}

func (w *bgWork) Wait() {
	for {
		w.mu.Lock()
		if w.running == 0 {
			w.mu.Unlock()
			return
		}
		if w.idle == nil {
			w.idle = make(chan struct{})
		}
		idle := w.idle
		w.mu.Unlock()
		<-idle
	}
}

func (w *bgWork) WaitBound(bound time.Duration) bool {
	w.mu.Lock()
	if w.running == 0 {
		w.mu.Unlock()
		return true
	}
	if w.idle == nil {
		w.idle = make(chan struct{})
	}
	idle := w.idle
	w.mu.Unlock()
	if bound <= 0 {
		return false
	}
	timer := time.NewTimer(bound)
	defer timer.Stop()
	select {
	case <-idle:
		return true
	case <-timer.C:
		return false
	}
}

func newDesk(dir string) *Desk {
	d := &Desk{
		dir: dir, state: ConnState{Phase: "idle"},
		openFolders: &openFolders{path: filepath.Join(dir, "open-folders.json")},
		guestStore:  guest.StoreForDir(dir),
		guestClock:  guest.SystemClock,
		pins:        bridge.NewFilePinStore(filepath.Join(dir, "host-keys.json")),
		alert:       alertGroups,
		failure:     alertAgentFailure,
		openDialog:  mygoOpenDialog, saveDialog: mygoSaveDialog, openPath: mygoOpenPath, writeClipboard: mygoWriteText,
		phone: onPhone(), saveCopy: mygoSaveCopy, shareFile: mygoShareFile,
		presence:       newPresence(),
		appUpdates:     newAppUpdates(),
		appUpdateNudge: make(chan struct{}, 1),
		usage:          newUsagePing(filepath.Join(dir, "usage-ping.json"), usagePingApp(runtime.GOOS), mygo.App.Version()),
		boards:         boardCache{dir: filepath.Join(dir, "cache", "boards")},
		accountSync:    accountSync{turn: make(chan struct{}, 1)},
	}
	d.account, d.accountStore = newAccountClient(runtime.GOOS, dir)
	d.statements = account.NewStatementCache(d.account)
	d.openBrowser = mygoOpenExternal
	d.publishTopics = broadcastTopics
	d.publishPromptLog = func(c PromptLogChange) { _ = PromptLogChanged.Broadcast(c) }
	d.publishPromptSend = func(o PromptSendOutcome) { _ = PromptSendSettled.Broadcast(o) }
	d.firstSteps = newFirstSteps(dir, d.usage, usagePingApp(runtime.GOOS), mygo.App.Version())
	d.crash = newCrashReporter(filepath.Join(dir, "crash-reports"), d.usage, mygo.App.Version())
	d.publishPushStillRegistered = func(p PushStillRegistered) { _ = PushStillRegisteredEvent.Broadcast(p) }
	saved := func(path string) bool { _, err := os.Stat(path); return !errors.Is(err, os.ErrNotExist) }
	d.mobilePush.setOriginsPath(filepath.Join(dir, "push-origins.json"), saved(d.machinesPath()) || saved(d.legacyMachinePath()))
	d.undurable = true
	return d
}

func (d *Desk) machinesPath() string { return filepath.Join(d.dir, "machines.json") }

// legacyMachinePath is the single machine saved before the desk kept a set.
func (d *Desk) legacyMachinePath() string { return filepath.Join(d.dir, "machine.json") }

// load reads the saved machines. Before machines.json exists it imports the
// single machine.json as the active machine. A merge's commit a failure
// left is finished first (replayCommit). Every profile read without a local
// id is given one, and an older build's relabel queue is folded in
// (tagProfiles, desk_guest_relabel.go), both stored at once. When that
// store fails, the machines go as read: a local id is only ever one that
// is stored, and the next load tries again. The queue goes once what is
// read is durable (Desk.undurable), so its fold can't be lost after.
// d.storeMu must be held.
func (d *Desk) load() (machineStore, error) {
	st, err := d.readMachines()
	if err != nil {
		return st, err
	}
	tagged := st
	tagged.Machines = slices.Clone(st.Machines)
	changed, queued := d.tagProfiles(&tagged)
	if changed { // the store syncs the folder too
		if err := d.store(tagged); err != nil {
			log.Printf("saved machines: storing their local ids and label revisions: %v", err)
			return st, nil
		}
	} else {
		d.syncStored()
	}
	if queued && !d.undurable {
		d.retireRelabelQueue()
	}
	d.mobilePush.reconcileSaved(tagged.Machines)
	return tagged, nil
}

// syncStored retries, while machines.json may not be durable
// (Desk.undurable), the sync of its folder that makes it so. d.storeMu
// must be held.
func (d *Desk) syncStored() {
	if !d.undurable {
		return
	}
	err := syncDir(d.dir)
	if err != nil {
		log.Printf("saved machines: syncing their folder: %v", err)
	}
	d.settle(err == nil)
}

// settle records whether machines.json is durable now (Desk.undurable).
// Once it becomes so, sharing resumes: the live link publishes its label
// again (publishLabel: a send owed while it was not goes now). The send is
// the link's background work, so Disconnect drains it and no relabel reads
// or rewrites machines.json after it (#763); with no live link there is
// nothing to publish. It starts from a goroutine of its own, since the
// caller may hold d.mu. d.storeMu must be held.
func (d *Desk) settle(durable bool) {
	recovered := d.undurable && durable
	d.undurable = !durable
	if recovered {
		go func() {
			d.mu.Lock()
			l := d.link
			d.mu.Unlock()
			if l != nil {
				l.work.Go(func() { _, _ = d.publishLabel(context.Background(), l, publishCause{}) })
			}
		}()
	}
}

// readMachines is load's read, as the file holds them.
func (d *Desk) readMachines() (machineStore, error) {
	var st machineStore
	if err := d.replayCommit(); err != nil {
		return st, err
	}
	data, err := os.ReadFile(d.machinesPath())
	if err == nil {
		err = json.Unmarshal(data, &st)
		return st, err
	}
	if !errors.Is(err, fs.ErrNotExist) {
		return st, err
	}
	data, err = os.ReadFile(d.legacyMachinePath())
	if errors.Is(err, fs.ErrNotExist) {
		return st, nil
	}
	if err != nil {
		return st, err
	}
	var m Machine
	if err := json.Unmarshal(data, &m); err != nil {
		return st, err
	}
	if m.Port == 0 {
		m.Port = 22
	}
	return machineStore{Active: machineID(m), Machines: []Machine{m}}, nil
}

// store writes the saved machines (atomically, after any commit a failure
// left). d.storeMu must be held. machine.json is left as it was, so an
// older build still finds its machine. A failure, even after the file is
// in place (its folder's sync), leaves the store not durable
// (Desk.undurable); a success makes it so.
func (d *Desk) store(st machineStore) error {
	_, err := d.storeInstalled(st)
	return err
}

// storeInstalled is store, also reporting whether the supplied machines.json
// snapshot was renamed into place on disk (even if syncDir then failed).
func (d *Desk) storeInstalled(st machineStore) (installed bool, err error) {
	defer func() { d.settle(err == nil) }()
	if err := d.replayCommit(); err != nil {
		return false, err
	}
	data, err := encodeMachines(st)
	if err != nil {
		return false, err
	}
	tmp, err := d.stageMachinesFile(data)
	if err != nil {
		return false, err
	}
	return d.commitMachinesFile(tmp)
}

// stageMachinesFile is stageFile for machines.json (stageMachines).
func (d *Desk) stageMachinesFile(data []byte) (tmp string, err error) {
	stage := d.stageMachines
	if stage == nil {
		stage = stageFile
	}
	return stage(d.machinesPath(), data)
}

// commitMachinesFile is commitFile for machines.json (commitMachines).
func (d *Desk) commitMachinesFile(tmp string) (published bool, err error) {
	commit := d.commitMachines
	if commit == nil {
		commit = commitFile
	}
	return commit(tmp, d.machinesPath())
}

// encodeMachines is machines.json's content for st.
func encodeMachines(st machineStore) ([]byte, error) {
	if st.Machines == nil {
		st.Machines = []Machine{}
	}
	return json.MarshalIndent(st, "", "  ")
}

// writeFileAtomic replaces path with data: stageFile, then commitFile. A
// reader finds the old file or the new one, never a torn one; a failure
// before the rename leaves the old one. An error after it (the folder's
// sync) means the new file is in place but may not outlive a crash.
func writeFileAtomic(path string, data []byte) error {
	tmp, err := stageFile(path, data)
	if err != nil {
		return err
	}
	_, err = commitFile(tmp, path)
	return err
}

// stageFile writes data to a temp file beside path, synced, for
// commitFile: path is untouched. On an error nothing is left behind.
func stageFile(path string, data []byte) (tmp string, err error) {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return "", err
	}
	tmp = path + ".tmp"
	f, err := os.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
	if err != nil {
		return "", err
	}
	_, err = f.Write(data)
	if err == nil {
		err = f.Sync()
	}
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		_ = os.Remove(tmp)
		return "", err
	}
	return tmp, nil
}

// commitFile renames tmp (stageFile's) over path and syncs the folder
// (syncDir). published is whether the rename was done: a failure before it
// leaves the old file (and removes tmp), and an error after it (the
// folder's sync) means the new file is in place but may not outlive a
// crash.
func commitFile(tmp, path string) (published bool, err error) {
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return false, err
	}
	return true, syncDir(filepath.Dir(path))
}

// syncDir makes the names written in dir durable (an fsync of the folder).
// A system that doesn't sync folders is not an error (dirSyncUnsupported);
// any other failure, to open the folder or to sync it, is. A var, so a
// test can fail it.
var syncDir = func(dir string) error {
	if runtime.GOOS == "windows" {
		return nil // a folder can't be opened for a sync there
	}
	folder, err := os.Open(dir)
	if err != nil {
		return err
	}
	err = folder.Sync()
	if closeErr := folder.Close(); err == nil {
		err = closeErr
	}
	if dirSyncUnsupported(err) {
		return nil
	}
	return err
}

// dirSyncUnsupported is whether err is how a system says it doesn't sync a
// folder: EINVAL, or ENOTSUP and its kin (errors.ErrUnsupported).
func dirSyncUnsupported(err error) bool {
	return errors.Is(err, errors.ErrUnsupported) || errors.Is(err, syscall.EINVAL)
}

// Machine returns the active saved machine, if any.
func (d *Desk) Machine() (*Machine, error) {
	d.storeMu.Lock()
	defer d.storeMu.Unlock()
	st, err := d.load()
	if err != nil {
		return nil, err
	}
	i := st.find(st.Active)
	if st.Active == "" || i < 0 {
		return nil, nil
	}
	return &st.Machines[i], nil
}

// Machines returns every saved machine, in the order they were added.
func (d *Desk) Machines() ([]SavedMachine, error) {
	d.storeMu.Lock()
	defer d.storeMu.Unlock()
	st, err := d.load()
	if err != nil {
		return nil, err
	}
	out := make([]SavedMachine, 0, len(st.Machines))
	for _, m := range st.Machines {
		id := machineID(m)
		out = append(out, SavedMachine{ID: id, Machine: m, Active: st.Active != "" && id == st.Active})
	}
	return out, nil
}

// SaveMachine updates the saved profile without opening a connection. A running
// connection keeps its existing credentials until the user reconnects.
func (d *Desk) SaveMachine(m Machine, replacing string) error {
	return d.saveMachine(m, replacing, true)
}

// saveMachine is SaveMachine. fromPage: m is the page's, which may set
// none of the host key fields (keptKeys); a QR re-pairing, which pins
// anew, passes false.
func (d *Desk) saveMachine(m Machine, replacing string, fromPage bool) error {
	if err := cleanMachine(&m); err != nil {
		return err
	}
	d.storeMu.Lock()
	defer d.storeMu.Unlock()
	st, err := d.load()
	if err != nil {
		return err
	}
	index := st.find(replacing)
	if replacing != "" && index < 0 {
		return errors.New("the saved host no longer exists")
	}
	return d.putMachineLocked(st, m, index, fromPage)
}

// What an edit says when the profile its editor opened isn't there to
// patch: removed since, or not one that can be told apart.
var (
	errHostGone      = errors.New("This host is no longer saved, so this edit can't be saved. Close the editor to discard it.")
	errHostAmbiguous = errors.New("This host changed since this editor opened and can't be told apart from another. Close the editor and edit it again.")
)

// edited is the index of the saved profile an edit names: the one whose
// local id is localID, which an address change keeps; else, for a profile
// the editor read without one, the one at the address id. errHostGone
// when it was removed, errHostAmbiguous when several share the local id or
// none is at the address id (moved or removed: without a local id it
// can't be told which).
func (s *machineStore) edited(localID, id string) (int, error) {
	if localID == "" {
		if i := s.find(id); i >= 0 {
			return i, nil
		}
		return -1, errHostAmbiguous
	}
	index := -1
	for i, m := range s.Machines {
		if m.LocalID != localID {
			continue
		}
		if index >= 0 {
			return -1, errHostAmbiguous
		}
		index = i
	}
	if index < 0 {
		return -1, errHostGone
	}
	return index, nil
}

// EditMachine applies patch to a saved profile without opening a
// connection: the profile localID names (its own id, which an address
// change keeps), else, for one the page read without it, the one at the
// address id. The profile is read, patched, checked as SaveMachine checks
// a whole one (cleanMachine; no other profile at its address; host key
// fields kept only at the same address, keptKeys) and written under
// d.storeMu, the lock account sync and a session switch commit under, so
// neither can land between that read and the write and be undone by it.
func (d *Desk) EditMachine(localID, id string, patch MachinePatch) error {
	_, err := d.editMachine(localID, id, patch, false)
	return err
}

// editMachine is EditMachine. row: an edit begun from a pairing result
// row's menu (EditPairedMachine), refused when its profile isn't there:
// saved is false, without an error, and nothing changes.
func (d *Desk) editMachine(localID, id string, patch MachinePatch, row bool) (saved bool, err error) {
	d.storeMu.Lock()
	defer d.storeMu.Unlock()
	st, err := d.load()
	if err != nil {
		return false, err
	}
	index, err := st.edited(localID, id)
	if err != nil {
		if row {
			return false, nil
		}
		return false, err
	}
	m := patch.over(st.Machines[index])
	if err := cleanMachine(&m); err != nil {
		return false, err
	}
	if err := d.putMachineLocked(st, m, index, true); err != nil {
		return false, err
	}
	return true, nil
}

// keptKeys gives m, a machine as the page sent it, the host key fields
// (Paired, HostKeyType, HostKeyPin) of old, the saved profile it replaces
// (nil: none), never the page's: a profile at old's dialled address keeps
// them; one at another address, or a new one, has none, and its host is
// negotiated and pinned as any machine's is.
func keptKeys(m *Machine, old *Machine) {
	m.Paired, m.HostKeyType, m.HostKeyPin = false, "", ""
	if old != nil && sameDialAddress(*old, *m) {
		m.Paired, m.HostKeyType, m.HostKeyPin = old.Paired, old.HostKeyType, old.HostKeyPin
	}
}

// sameDialAddress is whether a and b dial the same endpoint: the host as
// SSH dials it, byte for byte ("pi" may resolve through a search domain,
// "pi." doesn't; a scoped IPv6 zone's case may matter), and the port, 0
// being 22. Account deduplication (sameHostPort) folds more than that.
func sameDialAddress(a, b Machine) bool {
	port := func(p int) int {
		if p == 0 {
			return 22
		}
		return p
	}
	return a.Host == b.Host && port(a.Port) == port(b.Port)
}

// cleanMachine puts m in the form every save writes (text trimmed, the
// key path's ~ expanded, port 0 as 22) and refuses it without a host or a
// user, or with an invalid session name.
func cleanMachine(m *Machine) error {
	m.Nickname = strings.TrimSpace(m.Nickname)
	m.Host = strings.TrimSpace(m.Host)
	m.User = strings.TrimSpace(m.User)
	m.KeyPath = expandHome(strings.TrimSpace(m.KeyPath))
	if m.Port == 0 {
		m.Port = 22
	}
	if m.Host == "" || m.User == "" {
		return errors.New("host and user are required")
	}
	if !bridge.ValidSession(m.Session) {
		return fmt.Errorf("invalid herdr session name %q", m.Session)
	}
	return nil
}

// putMachineLocked writes m (cleanMachine's) over st's profile at index,
// or as a new profile when index is -1, refusing it at another profile's
// address id, and publishes it: the live link's label, the board cache,
// the account sync. fromPage is saveMachine's. d.storeMu must be held.
func (d *Desk) putMachineLocked(st machineStore, m Machine, index int, fromPage bool) error {
	id := machineID(m)
	if duplicate := st.find(id); duplicate >= 0 && duplicate != index {
		return errors.New("that host and user are already saved")
	}
	var replacing string
	var cause publishCause
	if index < 0 {
		// A new profile never takes another's id, even one the page held,
		// nor a label revision: it gets its own id.
		m.LocalID, m.LabelRev = newLocalID(), 0
		if fromPage {
			keptKeys(&m, nil)
		}
		st.Machines = append(st.Machines, m)
	} else {
		// The page doesn't hold the sync id: an edit keeps the machine's, its
		// local id and its label revision.
		old := st.Machines[index]
		replacing = machineID(old)
		m.SyncID, m.LocalID, m.LabelRev = old.SyncID, old.LocalID, old.LabelRev
		if fromPage {
			keptKeys(&m, &old)
		}
		// A change of the machine's invite label (its nickname, or its host
		// while it has none) names it anew to its existing shares' guests
		// (desk_guest_relabel.go), at a new label revision.
		if inviteLabel(old) != inviteLabel(m) {
			m.LabelRev = nextLabelRev(old.LabelRev)
			cause.renamed = m.LocalID
		}
		st.Machines[index] = m
		if st.Active == replacing {
			st.Active = id
		}
	}
	installed, err := d.storeInstalled(st)
	if installed {
		// The live link shows its profile as saved now, and records any legacy
		// online-rename provenance even when syncDir failed (d.undurable keeps
		// it from sending until durable); when durable, a label its guests
		// don't have yet goes to them (publishLabel).
		_, _ = d.publishLabelLocked(nil, st, cause)
	}
	if err != nil {
		return err
	}
	if replacing != "" && replacing != id {
		d.boards.forget(replacing)
	}
	d.boards.allow(id)
	d.syncMachinesSoon()
	return nil
}

// SelectMachine makes a saved machine the active one and connects to it,
// replacing any current connection. password is used only when the
// machine has no key file. An activation still pending for this machine
// (ActivateAgent needed this password) connects to its session, saved as
// ActivateAgent would have.
func (d *Desk) SelectMachine(id, password string) error {
	_, err := d.selectMachine(id, password, nil)
	return err
}

// selectMachine is SelectMachine, only while the saved machine is still
// the one want accepts (nil: any), checked under d.storeMu: selected is
// false, and nothing changes, when it isn't.
func (d *Desk) selectMachine(id, password string, want func(Machine) bool) (selected bool, err error) {
	d.storeMu.Lock()
	st, err := d.load()
	if err != nil {
		d.storeMu.Unlock()
		return false, err
	}
	i := st.find(id)
	if want != nil && (i < 0 || !want(st.Machines[i])) {
		d.storeMu.Unlock()
		return false, nil
	}
	if i < 0 {
		d.storeMu.Unlock()
		return false, fmt.Errorf("no saved machine %q", id)
	}
	m := st.Machines[i]
	if m.KeyPath == "" && password == "" {
		d.storeMu.Unlock()
		return false, errors.New("a password is required")
	}
	d.mu.Lock()
	if p := d.pendingAgent; p != nil && p.MachineID == id {
		m.Session = p.Session
		st.Machines[i].Session = p.Session
	}
	d.mu.Unlock()
	st.Active = id
	err = d.store(st)
	d.storeMu.Unlock()
	if err != nil {
		return false, err
	}
	d.start(m, password)
	return true, nil
}

// RemoveMachine forgets a saved machine. Removing the active machine
// disconnects it and leaves no machine active.
func (d *Desk) RemoveMachine(id string) error {
	_, err := d.removeMachine(id, nil)
	return err
}

// removeMachine is RemoveMachine, only while the saved machine is the one
// want accepts (nil: any), checked under d.storeMu: removed is false, and
// nothing changes, when it isn't (or, with want nil, when id is saved no
// more).
func (d *Desk) removeMachine(id string, want func(Machine) bool) (removed bool, err error) {
	d.storeMu.Lock()
	st, err := d.load()
	if err != nil {
		d.storeMu.Unlock()
		return false, err
	}
	i := st.find(id)
	if i < 0 || (want != nil && !want(st.Machines[i])) {
		d.storeMu.Unlock()
		return false, nil
	}
	removedMachine := st.Machines[i]
	syncID := removedMachine.SyncID
	if syncID != "" {
		// Pushed as a tombstone on the next sync, so the account's other
		// devices drop it too. Kept before the machine goes: a removal the
		// account would never hear of is refused instead.
		state, err := d.loadSyncState()
		if err != nil {
			d.storeMu.Unlock()
			return false, err
		}
		if !slices.Contains(state.Deletes, syncID) {
			state.Deletes = append(state.Deletes, syncID)
			if err := d.storeSyncState(state); err != nil {
				d.storeMu.Unlock()
				return false, err
			}
		}
	}
	st.Machines = append(st.Machines[:i], st.Machines[i+1:]...)
	wasActive := st.Active == id
	if wasActive {
		st.Active = ""
	}
	err = d.store(st)
	if err == nil {
		// Within storeMu, as the save paths' allow: the cache's eligibility ends as the saved
		// machines do, whatever order a concurrent save and this removal run in.
		d.boards.forget(id)
	}
	d.storeMu.Unlock()
	if err != nil {
		return false, err
	}
	var pushClient *engine.Client
	d.mu.Lock()
	connected := d.link != nil && d.link.id == id
	if connected && d.link.watch != nil {
		pushClient = d.link.watch.client
	}
	d.mu.Unlock()
	if pushClient != nil {
		d.unregisterMobilePush(pushClient, pushTargetID(removedMachine), id, pushMachineLabel(removedMachine))
	} else {
		d.unregisterOfflineOwnerMachine(removedMachine)
	}
	if wasActive || connected {
		d.Disconnect()
	}
	if syncID != "" {
		d.syncMachinesSoon()
	}
	return true, nil
}

// Sessions lists the herdr sessions on the connected machine. A herdr
// without named sessions has only the default one.
func (d *Desk) Sessions(ctx context.Context) ([]bridge.Session, error) {
	d.mu.Lock()
	var c *bridge.Client
	if d.link != nil {
		c = d.link.client
	}
	d.mu.Unlock()
	if c == nil {
		return nil, errors.New("not connected")
	}
	return c.ListSessions(ctx)
}

// SelectSession switches the active machine to another herdr session and
// remembers it. A connected machine keeps its SSH connection; only the
// board changes. The window is sent an empty board at once, with no
// ListedAt, so it stops showing the old session's agents before the new
// session's list arrives.
func (d *Desk) SelectSession(name string) error {
	return d.selectSession(name, nil)
}

// selectSession is SelectSession. When at is not nil the switch is made
// only if the board still shows the link and session generation at names;
// that is checked under d.storeMu and d.mu and they are held until the
// switch is saved and made, so no other switch can come in between.
func (d *Desk) selectSession(name string, at *boardSession) error {
	if !bridge.ValidSession(name) {
		return fmt.Errorf("invalid herdr session name %q", name)
	}
	d.storeMu.Lock()
	defer d.storeMu.Unlock()
	d.mu.Lock()
	if at != nil && !d.currentLocked(*at) {
		d.mu.Unlock()
		return nil
	}
	st, err := d.load()
	if err != nil {
		d.mu.Unlock()
		return err
	}
	i := st.find(st.Active)
	if st.Active == "" || i < 0 {
		d.mu.Unlock()
		return errors.New("no active machine")
	}
	st.Machines[i].Session = name
	if err := d.store(st); err != nil {
		d.mu.Unlock()
		return err
	}
	l := d.link
	if l == nil || l.id != st.Active || l.session == name {
		d.mu.Unlock()
		return nil
	}
	from := l.session
	l.session = name
	// A board of the new session seen in the last minute stands in until
	// its list arrives, as herdrup's SessionSwitchCache does.
	seeded := d.sessionSwitched(from, name, d.board, time.Now())
	l.sessionGen++
	if d.settings != nil {
		d.settings.cancel()
	}
	d.board, d.peers = nil, nil
	if l.restart != nil {
		l.restart()
	}
	// Under d.mu, like every board publish, so the new session's first
	// board cannot be overtaken by this cleared one.
	l.agents, l.groups = nil, nil
	cleared := BoardUpdate{Board: herdr.BuildBoard(nil, herdr.View{}), Session: name, MachineID: l.id}
	if seeded != nil {
		cleared.Board = *seeded
	}
	BoardChanged.Broadcast(cleared)
	d.presence.show(needingRows(cleared.Board), l.id, name)
	observe := d.onBoard
	d.mu.Unlock()
	if observe != nil {
		observe(cleared)
	}
	return nil
}

// State returns the current connection state.
func (d *Desk) State() ConnState {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.state
}

// Board returns the latest board, or nil before the first list.
func (d *Desk) Board() *BoardUpdate {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.board
}

// Connect saves the machine and connects to it, replacing any current
// connection. password is used only when the machine has no key file.
func (d *Desk) Connect(m Machine, password string) error {
	m.Nickname = strings.TrimSpace(m.Nickname)
	m.Host = strings.TrimSpace(m.Host)
	m.User = strings.TrimSpace(m.User)
	m.KeyPath = expandHome(strings.TrimSpace(m.KeyPath))
	if m.Port == 0 {
		m.Port = 22
	}
	switch {
	case m.Host == "" || m.User == "":
		return errors.New("host and user are required")
	case m.KeyPath == "" && password == "":
		return errors.New("a key file or a password is required")
	case !bridge.ValidSession(m.Session):
		return fmt.Errorf("invalid herdr session name %q", m.Session)
	}
	saved, err := d.remember(m)
	if err != nil {
		return err
	}
	d.start(saved, password)
	return nil
}

// retireLinks seals links that were detached outside Disconnect and keeps any
// whose background work is still running so Disconnect drains them too.
func (d *Desk) retireLinks(links ...*link) {
	var active []*link
	for _, l := range links {
		if l == nil {
			continue
		}
		l.work.Seal()
		if !l.work.Wait(0) {
			active = append(active, l)
		}
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	kept := d.retiring[:0]
	for _, l := range d.retiring {
		if !l.work.Wait(0) {
			kept = append(kept, l)
		}
	}
	d.retiring = append(kept, active...)
}

// Disconnect closes the connection and forgets its board. It waits for the
// connection's background work to end, at most 5 s, so none of it writes to
// this device's files afterwards; work still running then (a stalled
// network call) may yet write later. A connection made while it waits keeps
// its Gram, its download cache and its state.
func (d *Desk) Disconnect() {
	d.mu.Lock()
	x := d.endLocked()
	retiring := d.retiring
	d.retiring = nil
	d.mu.Unlock()
	closed := append(retiring, x.stop()...)
	if x.link != nil {
		closed = append(closed, x.link)
	}
	deadline := time.Now().Add(disconnectWait)
	if !closeLinks(closed, time.Until(deadline)) {
		log.Printf("disconnect: the connection's background work still runs after %s", disconnectWait)
	}
	if !d.accountSync.background.WaitBound(time.Until(deadline)) {
		log.Printf("disconnect: account sync background work still runs after %s", disconnectWait)
	}
	d.closeSitesAndPages()
	x.remove()
}

// endLocked ends the current connection; d.mu must be held. The link, its
// board and its state go (idle, published with it: a connection made after
// publishes its own state after it), and everything else the connection
// owned is detached, its Gram, the combined guest Gram and the download
// cache's claim, so a connection made once d.mu is free installs its own.
// The caller ends what it returns once d.mu is free, draining it or not.
func (d *Desk) endLocked() detached {
	x := detached{link: d.link}
	if d.cancel != nil {
		d.cancel()
		d.cancel = nil
	}
	d.link = nil
	d.board, d.peers = nil, nil
	d.presence.show(nil, "", "")
	d.state = ConnState{Phase: "idle"}
	StateChanged.Broadcast(d.state)
	d.clearPageRegistry()
	x.composer = d.gramSwap(nil, "")
	x.hub = d.detachGuestGram()
	x.cache = d.gramDetachCache()
	return x
}

// detached is what a connection change took out of use under d.mu, together
// with d.link: Desk state a connection owns goes in and out only there. Its
// caller ends it once d.mu is free.
type detached struct {
	link     *link // the ended connection's (endLocked), nil otherwise
	composer *gramstore.Composer
	hub      *guestGramHub
	cache    gramDiscard
}

// stop closes the old composer and stops the old combined guest Gram,
// returning its links, whose work may still be ending.
func (x detached) stop() []*link {
	if x.composer != nil {
		x.composer.Close()
	}
	if x.hub == nil {
		return nil
	}
	return x.hub.stop()
}

// remove deletes the downloads taken off the cache.
func (x detached) remove() { x.cache.drop() }

// remember saves m, replacing the saved machine with its ID, and makes it
// the active machine. saved is m as saved, with the fields the page doesn't
// hold (sync and local ids, label revision) kept from the machine it
// replaced.
func (d *Desk) remember(m Machine) (saved Machine, err error) {
	d.storeMu.Lock()
	defer d.storeMu.Unlock()
	st, err := d.load()
	if err != nil {
		return m, err
	}
	id := machineID(m)
	if i := st.find(id); i >= 0 {
		// The page doesn't hold the sync id: a reconnect keeps the machine's,
		// its local id and its label revision (bumping above the profile floor
		// if its invite label changed).
		old := st.Machines[i]
		m.SyncID, m.LocalID, m.LabelRev = old.SyncID, old.LocalID, old.LabelRev
		if inviteLabel(old) != inviteLabel(m) {
			m.LabelRev = nextLabelRev(old.LabelRev)
		}
		st.Machines[i] = m
	} else {
		m.LocalID, m.LabelRev = newLocalID(), 0
		st.Machines = append(st.Machines, m)
	}
	st.Active = id
	if err := d.store(st); err != nil {
		return m, err
	}
	d.boards.allow(id)
	d.syncMachinesSoon()
	return m, nil
}

// replaceLinkLocked cancels any active connection, installs l, and clears live
// board, peer, and presence state. Caller holds d.mu and must retire prev after
// unlocking (via retireDetached).
func (d *Desk) replaceLinkLocked(l *link, cancel context.CancelFunc) *link {
	prev := d.link
	if d.cancel != nil {
		d.cancel()
	}
	d.cancel = cancel
	d.link = l
	d.board, d.peers = nil, nil
	d.presence.show(nil, "", "")
	d.clearPageRegistry()
	return prev
}

func (d *Desk) retireDetached(prev *link, x detached) {
	d.closeSitesAndPages()
	d.retireLinks(append(x.stop(), prev)...)
	x.remove()
}

// setOrdinaryLocked records whether machine is running ordinary herdr.
func (d *Desk) setOrdinaryLocked(machine string, ordinary bool) {
	if machine == "" {
		return
	}
	if d.ordinaryByMachine == nil {
		d.ordinaryByMachine = make(map[string]bool)
	}
	d.ordinaryByMachine[machine] = ordinary
}

// ordinaryHerdr reports whether machine was last seen running ordinary herdr.
func (d *Desk) ordinaryHerdr(machine string) bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.ordinaryByMachine[machine]
}

// start connects to m, replacing any current connection. The link knows
// its profile by m's local id, and names the machine to guests by m until
// its connection reads the profile as saved then (desk_guest_relabel.go).
func (d *Desk) start(m Machine, password string) {
	ctx, cancel := context.WithCancel(context.Background())
	l := &link{id: machineID(m), profile: m.LocalID, session: m.Session, shareLabel: inviteLabel(m)}
	d.mu.Lock()
	prev := d.replaceLinkLocked(l, cancel)
	// Gram belongs to the connection, its downloads to the machine, and the
	// combined guest Gram ends: all of it changes with d.link, so a
	// Disconnect detaches either none of it or all of it.
	x := detached{composer: d.gramSwap(l, m.Host), hub: d.detachGuestGram(), cache: d.gramClaimCache(l.id)}
	// The machine's last listed board shows until its first list arrives
	// (slow-network fix 4); unlisted, so the page knows it is not current.
	if cached := d.boards.load(l.id, l.session); cached != nil {
		d.publishLocked(*cached)
	} else {
		d.mu.Unlock()
	}
	d.retireDetached(prev, x)
	l.work.Go(func() { d.run(ctx, l, m, password) })
}

// run connects and watches until ctx ends, reconnecting with backoff.
func (d *Desk) run(ctx context.Context, l *link, m Machine, password string) {
	label := m.User + "@" + m.Host
	if m.Port != 22 {
		label = m.User + "@" + net.JoinHostPort(m.Host, strconv.Itoa(m.Port))
	}
	backoff := 2 * time.Second
	for ctx.Err() == nil {
		d.setState(ctx, ConnState{Phase: "connecting", Machine: label, OrdinaryHerdr: d.ordinaryHerdr(l.id)})
		listed, err := d.session(ctx, l, m, password, label)
		if ctx.Err() != nil {
			return
		}
		if listed {
			backoff = 2 * time.Second
		} else {
			d.firstSteps.recordConnectFailed(err)
		}
		permanent := bridge.Permanent(err)
		msg := err.Error()
		if !permanent {
			msg += fmt.Sprintf(" — retrying in %s", backoff)
		}
		d.setState(ctx, ConnState{Phase: "error", Machine: label, Message: msg, OrdinaryHerdr: d.ordinaryHerdr(l.id)})
		if permanent {
			return
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(backoff):
		}
		backoff = min(backoff*2, 30*time.Second)
	}
}

// session runs one connection. listed reports whether a board arrived.
// Switching session (SelectSession) restarts the watch on a view of the
// same connection.
func (d *Desk) session(ctx context.Context, l *link, m Machine, password, label string) (listed bool, err error) {
	cfg := bridge.Config{
		Host: m.Host, Port: m.Port, User: m.User, Session: m.Session,
		Pins: d.pinsFor(m), HostKeyAlgorithms: bridge.HostKeyAlgorithms(m.Paired, m.HostKeyType),
	}
	if m.KeyPath != "" {
		if cfg.KeyPEM, err = os.ReadFile(m.KeyPath); err != nil {
			return false, err
		}
	} else {
		cfg.Password = password
	}
	c, err := dialWithPinFallback(ctx, cfg)
	if err != nil {
		return false, err
	}
	defer c.Close()
	d.mu.Lock()
	// A confirmation opened on the previous SSH connection cannot write to
	// this client's server, even when the link and session are unchanged.
	l.agentActionID = agentLinkIDs.Add(1)
	l.client, l.sentRev, l.sendingRev, l.legacyOn, l.legacyPending = c, 0, 0, false, shownLabel{}
	d.mu.Unlock()
	// relabeled: this SSH connection's first list published the link's
	// label (desk_guest_relabel.go); a session switch keeps it.
	relabeled := false
	sctx, stopSessions := context.WithCancel(ctx)
	defer stopSessions()
	l.work.Go(func() { d.watchSessions(sctx, l, c) })
	l.work.Go(func() { d.watchGram(sctx, l) })
	defer func() {
		d.mu.Lock()
		l.agentActionID = agentLinkIDs.Add(1)
		l.client, l.restart, l.relabelVia = nil, nil, relabelRoute{}
		d.mu.Unlock()
	}()
	for {
		wctx, restart := context.WithCancel(ctx)
		d.mu.Lock()
		l.restart = restart
		name := l.session
		d.mu.Unlock()
		view, err := c.ForSession(name)
		if err != nil {
			restart()
			return listed, err
		}
		ec := engine.New(engine.Bridge(view))
		groups := newGroupsStore(d.openFolders, openFoldersKey(m.Host, m.Port, name),
			func() { d.republish(wctx, l) }, d.alert)
		groups.goWork = l.work.Go
		d.mu.Lock()
		// A replaced watch may use the same SSH client but a different
		// session/view; confirmations from its predecessor are stale.
		l.agentActionID = agentLinkIDs.Add(1)
		// A new watch, on a new connection or session, starts from a new
		// baseline: what needs you as it connects is not news.
		l.watch, l.groups, l.agents, l.needing, l.caps, l.transcriptAgy, l.transcriptClaude, l.transcriptCodex, l.transcriptImages, l.gitmootMessageShow, l.backgroundWork = &boardWatch{session: name, client: ec, ctx: wctx}, groups, nil, nil, nil, false, false, false, false, false, nil
		l.agentCommands = false
		l.agentSignin, l.setupRequired = false, nil
		d.mu.Unlock()
		d.syncMobilePushAsync()
		d.resolvePendingPushTap()
		shown := false
		err = live.Watch(wctx, ec, live.DefaultTiming, func(u live.Update) {
			if u.ToolRequested != nil {
				d.mu.Lock()
				current := wctx.Err() == nil && d.link == l
				d.mu.Unlock()
				if current {
					PaneToolRequestedEvent.Broadcast(paneToolRequested(l.id, name, u.ToolRequested))
				}
				return
			}
			if u.AgentFilesChanged != nil {
				d.mu.Lock()
				current := wctx.Err() == nil && d.link == l
				d.mu.Unlock()
				if current {
					AgentFilesChangedEvent.Broadcast(AgentFilesChanged{
						MachineID: l.id,
						Session:   name,
						PaneID:    u.AgentFilesChanged.PaneID,
						Revision:  u.AgentFilesChanged.Revision,
					})
				}
				return
			}
			if u.ExitedPaneID != "" {
				d.mu.Lock()
				if wctx.Err() == nil {
					for _, a := range l.agents {
						if a.PaneID == u.ExitedPaneID && a.Archived == nil {
							d.presence.notifyEvent(a, l.id, l.session, "dies")
							break
						}
					}
				}
				d.mu.Unlock()
				return
			}
			// The connection's first list, before any board offers an
			// invite: the profile as saved now names the machine, and its
			// label goes on the connection's capability and lifetime
			// (desk_guest_relabel.go). The wait for the store ends with the
			// watch, which then publishes nothing.
			if !relabeled {
				d.mu.Lock()
				if wctx.Err() == nil {
					l.relabelVia = relabelRoute{view: view, caps: u.Pong.Capabilities, ctx: sctx}
				}
				d.mu.Unlock()
				_, _ = d.publishLabel(wctx, l, publishCause{firstList: true})
				relabeled = wctx.Err() == nil
			}
			if !shown {
				shown, listed = true, true
				groups.attach(ec, u.Pong)
				if herdrapi.CapabilityPromptLog.Supported(u.Pong.Capabilities) {
					l.work.Go(func() { d.followPromptLog(wctx, l, ec) })
				}
				ordinary := view.UsingRemoteBridge()
				d.mu.Lock()
				d.setOrdinaryLocked(l.id, ordinary)
				d.mu.Unlock()
				d.firstSteps.recordConnected(ordinary)
				d.setState(wctx, ConnState{
					Phase: "connected", Machine: label, Live: u.Live,
					OrdinaryHerdr: ordinary,
					Herdr:         fmt.Sprintf("herdr %s · protocol %d", u.Pong.Version, u.Pong.Protocol),
				})
			}
			// The first list loads the folders, later ones refresh them at
			// most once a minute, never holding up the list.
			l.work.Go(func() { groups.refresh(wctx, false) })
			peers := engine.PeerSummaries(u.Agents)
			d.mu.Lock()
			if wctx.Err() != nil { // replaced by a newer connection or session
				d.mu.Unlock()
				return
			}
			l.agents, l.caps, l.transcriptAgy, l.transcriptClaude, l.transcriptCodex, l.transcriptImages, l.gitmootMessageShow, l.backgroundWork, l.hibernation, l.wakeFailed, d.peers = u.Agents, u.Pong.Capabilities, u.TranscriptAgy, u.TranscriptClaude, u.TranscriptCodex, u.TranscriptImages, u.GitmootMessageShow, u.BackgroundWork, u.Hibernation, u.WakeFailed, peers
			l.agentCommands = u.AgentCommands
			l.agentSignin, l.setupRequired = u.AgentSignin, u.SetupRequired
			l.relabelVia = relabelRoute{view: view, caps: u.Pong.Capabilities, ctx: sctx}
			var started []herdrapi.AgentInfo
			l.needing, started = startedNeedingYou(l.needing, u.Agents)
			d.presence.notify(started, l.id, l.session)
			if u.FinishedPaneID != "" {
				for _, a := range u.Agents {
					if a.PaneID == u.FinishedPaneID {
						d.presence.notifyEvent(a, l.id, l.session, "finishes")
						break
					}
				}
			}
			boardView := groups.view()
			boardView.BackgroundWork = u.BackgroundWork
			boardView.Hibernation = u.Hibernation
			boardView.WakeFailed = u.WakeFailed
			boardView.SetupRequired = u.SetupRequired
			b := BoardUpdate{Board: herdr.BuildBoard(u.Agents, boardView), ListedAt: u.Listed.Format(time.RFC3339), Session: l.session, MachineID: l.id}
			d.syncInteractionScopeDirsLocked(l, boardView.Groups)
			d.publishLocked(b)
			if b.Board.Total > 0 {
				d.firstSteps.recordAgentSeen()
			}
			d.boards.store(b)
			for _, a := range u.Agents {
				if (a.MachineID == nil || *a.MachineID == "") && a.OriginMachineID != nil && *a.OriginMachineID != "" {
					d.mobilePush.noteOriginMachine(l.id, *a.OriginMachineID)
					break
				}
			}
			d.gramRoster(l, u.Agents, u.Pong.Capabilities, u.GramReply)
			d.resolvePendingPushTap()
		})
		switched := ctx.Err() == nil && wctx.Err() != nil
		restart()
		if !switched {
			return listed, err
		}
	}
}

// publishLocked shows b and unlocks d.mu. Broadcast only queues the
// message, so it runs under d.mu: a Disconnect, new Connect or session
// switch cannot slip in between the caller's check and the publish and be
// overtaken by this stale board.
func (d *Desk) publishLocked(b BoardUpdate) {
	d.board = &b
	BoardChanged.Broadcast(b)
	d.presence.show(needingRows(b.Board), b.MachineID, b.Session)
	observe := d.onBoard
	d.mu.Unlock()
	if observe != nil {
		observe(b)
	}
}

// republish rebuilds the board of watch ctx from its last list, after its
// folders, stars or open folders changed.
func (d *Desk) republish(ctx context.Context, l *link) {
	d.mu.Lock()
	if ctx.Err() != nil || d.link != l || l.groups == nil || d.board == nil {
		d.mu.Unlock()
		return
	}
	boardView := l.groups.view()
	boardView.BackgroundWork = l.backgroundWork
	boardView.Hibernation = l.hibernation
	boardView.WakeFailed = l.wakeFailed
	boardView.SetupRequired = l.setupRequired
	d.syncInteractionScopeDirsLocked(l, boardView.Groups)
	d.publishLocked(BoardUpdate{Board: herdr.BuildBoard(l.agents, boardView), ListedAt: d.board.ListedAt, Session: l.session, MachineID: l.id})
}

// setState publishes s unless ctx, the connection it describes, has been
// replaced. Connections are replaced under d.mu, and the publish happens
// under it too, so a replaced connection never overtakes its successor.
func (d *Desk) setState(ctx context.Context, s ConnState) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if ctx.Err() != nil {
		return
	}
	d.state = s
	StateChanged.Broadcast(s)
}

// entriesNamed lists the entries of dir whose names start with prefix and
// end with suffix, as paths, sorted. dir is read as it is, never as a
// pattern (filepath.Glob): a user's path may hold [, * or ?.
func entriesNamed(dir, prefix, suffix string) []string {
	entries, _ := os.ReadDir(dir)
	var out []string
	for _, e := range entries {
		if n := e.Name(); len(n) >= len(prefix)+len(suffix) && strings.HasPrefix(n, prefix) && strings.HasSuffix(n, suffix) {
			out = append(out, filepath.Join(dir, n))
		}
	}
	return out
}

func expandHome(p string) string {
	if p == "~" || strings.HasPrefix(p, "~/") || strings.HasPrefix(p, `~\`) {
		if home, err := os.UserHomeDir(); err == nil {
			return filepath.Join(home, p[1:])
		}
	}
	return p
}

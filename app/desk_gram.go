package main

import (
	"bytes"
	"cmp"
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"image"
	_ "image/gif"
	"image/jpeg"
	_ "image/png"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/egoist/mygo"
	"github.com/jerryfane/herdrup-desktop/internal/bridge"
	"github.com/jerryfane/herdrup-desktop/internal/engine"
	"github.com/jerryfane/herdrup-desktop/internal/gramstore"
	"github.com/jerryfane/herdrup-desktop/internal/guest"
	"github.com/jerryfane/herdrup-desktop/internal/herdr"
	"github.com/jerryfane/herdrup-desktop/internal/herdrapi"
)

// Gram, the owner's message channel with the agents, as herdrup's GramView
// drives it (App/GramView.swift) over HerdrKit's GramInbox: a list held
// between loads with its digest, polled while the page shows, the unread
// badge polled while it does not, optimistic posts, delete tombstones and
// reads that an older answer cannot undo. The page draws GramSnapshot and
// is told of every change by GramChanged.

// Gram timing, as herdrup's: the inbox every 6 s while Gram shows and every
// 30 s after a failed load (pollLoop), the badge every 15 s while it does
// not (HerdrApp), and a refresh acknowledgement for 3 s.
var (
	gramPollVisible             = 6 * time.Second
	gramPollPendingNotification = 1500 * time.Millisecond
	gramPollFailing             = 30 * time.Second
	gramPollBadge               = 15 * time.Second
	gramAckFor                  = 3 * time.Second
	// gramWaitStep and gramWaitSteps bound how long an older-page fetch
	// waits for a head load to finish (herdrup waitWhile: 2 s).
	gramWaitStep  = 100 * time.Millisecond
	gramWaitSteps = 20
)

// Page sizes (GramView.pageSize, maxRefreshLimit).
const (
	gramPageSize        = 40
	gramMaxRefreshLimit = 500
)

// Banner texts, exactly herdrup's.
const (
	gramUnavailableNow    = "Gram is unavailable right now."
	gramRefreshFailed     = "Refresh failed. Showing the last loaded messages."
	gramNotDeployed       = "Gram isn't available on this server yet."
	gramNotDeployedOrLost = "Gram isn't available on this server yet, or the messages couldn't load."
	gramOlderFailed       = "Couldn't load older messages."
)

// GramFile is an attachment's metadata as a row shows it.
type GramFile struct {
	Name string `json:"name"`
	Mime string `json:"mime"`
	Size uint64 `json:"size"`
	// SizeLabel is herdrup's displaySize: "N B", "N KB" or "N.N MB".
	SizeLabel string `json:"sizeLabel"`
	IsImage   bool   `json:"isImage"`
	// Preview is an image the feed fetches on its own (GramImage): at most
	// 8 MiB.
	Preview bool `json:"preview"`
}

// GramReplyPreview is the quoted parent message preview attached to a reply.
type GramReplyPreview struct {
	ID          string `json:"id"`
	From        string `json:"from"`
	TextExcerpt string `json:"textExcerpt"`
	HasFile     bool   `json:"hasFile"`
}

// GramNotification is the daemon-reported delivery/notification state for an
// owner-sent Gram (herdr#808).
type GramNotification struct {
	Status        string `json:"status"`
	Target        string `json:"target,omitempty"`
	Via           string `json:"via,omitempty"`
	Detail        string `json:"detail,omitempty"`
	UpdatedUnixMs uint64 `json:"updatedUnixMs"`
}

// GramMessage is one row of the feed.
type GramMessage struct {
	ID string `json:"id"`
	// FromAgent is an agent's message to you; false for your own post.
	FromAgent bool `json:"fromAgent"`
	// From is the sender's routing name, which a reply is addressed to.
	From string `json:"from"`
	// Name is the sender's bare agent name, as the sender line and the
	// avatar show it.
	Name string `json:"name"`
	// SenderName is the sender with a federated alias read as its machine
	// label.
	SenderName string `json:"senderName"`
	// Machine is the sender's machine for "name · machine": its label or
	// alias, else this connection's machine; "" for your own posts.
	Machine string `json:"machine"`
	// To is the agent your post was addressed to; "" for the queue.
	To string `json:"to,omitempty"`
	// GrabbedBy is the agent that claimed your queue post.
	GrabbedBy     string `json:"grabbedBy,omitempty"`
	Text          string `json:"text"`
	CreatedUnixMs uint64 `json:"createdUnixMs"`
	// Unread is an agent's message you have not read.
	Unread      bool      `json:"unread"`
	File        *GramFile `json:"file,omitempty"`
	ExpiredFile *GramFile `json:"expiredFile,omitempty"`
	// AttachmentPreview is the attachment in a one-line preview: its name,
	// or "<name> (expired)".
	AttachmentPreview string `json:"attachmentPreview,omitempty"`
	Saved             bool   `json:"saved"`
	// Pending is your post before a list has shown it.
	Pending bool `json:"pending"`
	// StatusVerb and StatusRest are your post's status line, the verb in
	// semibold: "Grabbed" "by X", "Delivered" "to X" or "Unclaimed" "in
	// the shared queue".
	StatusVerb string `json:"statusVerb,omitempty"`
	StatusRest string `json:"statusRest,omitempty"`
	// ReplyTo is the parent message id when this message is a reply.
	ReplyTo      string            `json:"replyTo,omitempty"`
	ReplyPreview *GramReplyPreview `json:"replyPreview,omitempty"`
	Notification *GramNotification `json:"notification,omitempty"`
	// ReplyTarget is the server-computed live agent target hint for replying
	// to this message; empty when the sender has no live agent target.
	ReplyTarget string `json:"replyTarget,omitempty"`
	// ReplyRefused is a message herdr refuses every reply to from this
	// session, so the page offers no Reply on it.
	ReplyRefused bool `json:"replyRefused,omitempty"`
}

// GramAgent is an agent that has written in Gram, for the @ list and the
// agents sheet.
type GramAgent struct {
	// From is the routing name a post to it is addressed to.
	From    string `json:"from"`
	Name    string `json:"name"`
	Machine string `json:"machine"`
}

// GramAttachment is a staged file's chip.
type GramAttachment struct {
	Path    string `json:"path"`
	Name    string `json:"name"`
	Mime    string `json:"mime"`
	IsImage bool   `json:"isImage"`
	Size    int64  `json:"size"`
	// State is the chip's state: ready, waiting, uploading, uploaded,
	// uploadFailed, sending, sent or failed.
	State string `json:"state"`
	// Label is the chip's status line, e.g. "42% · 3.1 MB".
	Label string `json:"label"`
	// Fraction is a running upload's share when Determinate.
	Fraction      float64 `json:"fraction"`
	Determinate   bool    `json:"determinate"`
	Indeterminate bool    `json:"indeterminate"`
	Failed        bool    `json:"failed"`
	// Thumbnail is an optional small data: URL preview for staged image attachments.
	Thumbnail string `json:"thumbnail,omitempty"`
}

// GramSnapshot is Gram as the page draws it.
type GramSnapshot struct {
	// Phase is "idle" (no connection), "loading", "loaded" or
	// "unavailable". A list already held is shown, never a spinner.
	Phase string `json:"phase"`
	// Unavailable is the unavailable state's text.
	Unavailable string `json:"unavailable,omitempty"`
	// Messages are newest first: your posts not listed yet, then the
	// held list, without deleted ones.
	Messages    []GramMessage `json:"messages"`
	UnreadCount int           `json:"unreadCount"`
	// HeadSeq increments on every completed head-load attempt (changed, unchanged,
	// or failed), never on badge-only polls, so the page knows when an opening
	// head attempt settled.
	HeadSeq int `json:"headSeq"`
	// HasMore reports older messages beyond those held.
	HasMore      bool `json:"hasMore"`
	LoadingOlder bool `json:"loadingOlder"`
	// OlderError is the sentinel's failure, "Couldn't load older messages."
	OlderError string `json:"olderError,omitempty"`
	// Status is the banner over the composer. StatusKind lets the combined
	// guest feed rank failures above acknowledgements without parsing text.
	Status         string `json:"status,omitempty"`
	StatusKind     string `json:"statusKind,omitempty"` // action, refresh or ack
	Refreshing     bool   `json:"refreshing"`
	MarkingAllRead bool   `json:"markingAllRead"`
	// Agents have written in Gram, most recent first.
	Agents []GramAgent `json:"agents"`
	// Saved are this device's saved messages, newest first.
	Saved []gramstore.SavedGram `json:"saved"`
	// LocalMachine labels this connection's machine.
	LocalMachine string           `json:"localMachine"`
	Attachments  []GramAttachment `json:"attachments"`
	Sending      bool             `json:"sending"`
	// SendProgress is the byte share of the uploads a send waits on, when
	// SendProgressShown.
	SendProgress      float64 `json:"sendProgress"`
	SendProgressShown bool    `json:"sendProgressShown"`
	// DraftPosted counts posts that carried the draft's text; the page
	// clears its draft when it moves.
	DraftPosted int  `json:"draftPosted"`
	Visible     bool `json:"visible"`
	// GramReplySupported reports whether the connected owner daemon advertises
	// capabilities.gram_reply (always false in guest mode or on older daemons).
	GramReplySupported bool `json:"gramReplySupported"`
}

// GramUploadProgress is a staged file's upload moving.
type GramUploadProgress struct {
	Path string `json:"path"`
	// Fraction is the share sent, 0 when not measurable.
	Fraction float64 `json:"fraction"`
	// State is the chip state (GramAttachment.State); "removed" once the
	// file left the composer.
	State string `json:"state"`
	Label string `json:"label"`
}

// GramDownloadProgress is a file download moving: State "downloading",
// "done" or "failed".
type GramDownloadProgress struct {
	ID    string `json:"id"`
	Done  uint64 `json:"done"`
	Size  uint64 `json:"size"`
	State string `json:"state"`
	// Label is "<done> of <size>".
	Label string `json:"label"`
}

// AvatarFace is a Gram sender's avatar: the roster agent's, else the
// initial tile of its bare name.
type AvatarFace struct {
	Avatar  herdr.Avatar `json:"avatar"`
	Initial string       `json:"initial"`
	Tint    int          `json:"tint"`
}

var (
	// GramChanged is sent with the snapshot whenever Gram changes.
	GramChanged = mygo.NewEvent[GramSnapshot]("gram:changed")
	// GramUploadChanged is sent as a staged file's upload moves, at most
	// once per percent.
	GramUploadChanged = mygo.NewEvent[GramUploadProgress]("gram:upload")
	// GramDownloadChanged is sent as a file download moves.
	GramDownloadChanged = mygo.NewEvent[GramDownloadProgress]("gram:download")
)

// gramDesk is Gram's state for one connection. Its fields are guarded by
// mu, which is never held while d.mu is taken.
type gramDesk struct {
	mu sync.Mutex
	// link is the connection the state belongs to; nil when disconnected.
	link *link
	// ctx ends when the state is reset, stopping its downloads.
	ctx    context.Context
	cancel context.CancelFunc
	// epoch counts resets, so a download finishing late is not kept.
	epoch int
	// scope counts a folder share's member-set changes (gramRetireScope): a
	// list asked under an earlier scope was authorized for other terminals,
	// so its answer is dropped.
	scope int
	// revoked: the host answered a shared agent's list that the share is
	// gone (guest.ErrRevoked, gramAnswer); watchGram hands back on it.
	revoked bool
	machine string // the connection's machine, for local senders
	// roster is the connection's agent list (desk.go session, gramRoster),
	// for the agents a message can go to beyond the ones that wrote.
	roster []herdrapi.AgentInfo
	// rosterMarksGram: the roster's herdr marks each federated agent's
	// gram_reachable (capabilities.gram_reachable).
	rosterMarksGram bool
	// replySupported: the connected owner herdr advertises capabilities.gram_reply.
	replySupported bool

	inbox gramstore.Inbox
	// pending are your posts not yet in a list; pendingExtras carries their
	// herdr#808 fields until the list holds them; deleted are tombstones of
	// confirmed deletes until a list also omits them.
	pending       []herdrapi.GramMessageInfo
	pendingExtras map[string]herdrapi.GramMessageExtras
	deleted       map[string]bool

	phase       string
	unavailable string
	// The banner's slots, in herdrup's precedence.
	sendError, markAllNote, refreshAck, refreshNote string
	ackToken                                        int
	failures                                        int
	loading, refreshQueued, refreshing              bool
	loadingOlder                                    bool
	olderError                                      string
	pageSlot                                        chan struct{}
	markingAll                                      bool
	markingRead                                     map[string]bool
	badge                                           int
	headSeq                                         int
	visible                                         bool
	wake                                            chan struct{}
	rearm                                           chan struct{}
	pendingWakeAt                                   time.Time
	notificationBaseline                            bool
	notificationNewest                              uint64
	notificationIDs                                 map[string]bool

	composer *gramstore.Composer
	// lastUpload is the last upload event per path, to send one a percent.
	lastUpload map[string]GramUploadProgress
	flights    map[string]*gramFlight
	// slots bound the feed's own image fetches (GramImagePreview).
	slots chan struct{}

	ec        *engine.Client
	ecClient  *bridge.Client
	ecSession string

	// hub is the combined guest Gram this shared agent's state belongs to;
	// nil for Desk.gram. prefix ("<grant>\x1f") goes before its message ids
	// in snapshots and the saved list, so the calls that take one find it.
	hub    *guestGramHub
	prefix string
	// pollVisible and pollBadge override gramPollVisible and gramPollBadge
	// (a shared agent's, guestGramPolls); zero keeps them. requestCost is
	// the spacing of relay requests on a host without session reuse (each is
	// a connect); nextRequest is the next one's turn (pacedLister), so a walk
	// of many pages spreads out rather than bursting.
	pollVisible, pollBadge time.Duration
	requestCost            time.Duration
	nextRequest            time.Time

	// onPublish observes snapshots, for tests.
	onPublish func(GramSnapshot)
}

func (g *gramDesk) init() {
	if g.wake == nil {
		g.wake = make(chan struct{}, 1)
		g.rearm = make(chan struct{}, 1)
		g.pageSlot = make(chan struct{}, 1)
		g.slots = make(chan struct{}, 2)
	}
}

// gramReset starts Gram afresh for l (nil when disconnected), on machine.
// The held list, the composer and the downloads in flight belong to the
// previous connection and are dropped.
func (d *Desk) gramReset(l *link, machine string) {
	if old := d.gramSwap(l, machine); old != nil {
		old.Close()
	}
}

// gramSwap is gramReset but for closing the previous composer, which it
// returns (nil when there was none). A connection change runs it under d.mu,
// with d.link (detached): d.mu comes before a gramDesk's mu, never under it.
func (d *Desk) gramSwap(l *link, machine string) *gramstore.Composer {
	g := d.gramFor(l)
	g.mu.Lock()
	defer g.mu.Unlock()
	g.init()
	if g.cancel != nil {
		g.cancel()
	}
	old := g.composer
	g.link, g.machine, g.roster, g.rosterMarksGram, g.replySupported = l, machine, nil, false, false
	g.ctx, g.cancel = context.WithCancel(context.Background())
	g.epoch++
	g.revoked = false
	g.inbox = gramstore.Inbox{}
	g.pending, g.pendingExtras, g.deleted, g.markingRead = nil, map[string]herdrapi.GramMessageExtras{}, map[string]bool{}, map[string]bool{}
	g.pendingWakeAt = time.Time{}
	g.notificationBaseline, g.notificationNewest, g.notificationIDs = false, 0, nil
	g.phase, g.unavailable = "loading", ""
	g.sendError, g.markAllNote, g.refreshAck, g.refreshNote = "", "", "", ""
	g.ackToken++
	g.failures, g.badge = 0, 0
	g.loading, g.refreshQueued, g.refreshing, g.markingAll = false, false, false, false
	g.loadingOlder, g.olderError = false, ""
	g.flights, g.lastUpload = map[string]*gramFlight{}, map[string]GramUploadProgress{}
	g.ec, g.ecClient, g.ecSession = nil, nil, ""
	g.composer = nil
	if l != nil {
		g.composer = d.newGramComposer(l)
	} else {
		g.phase = "idle"
	}
	d.publishGramLocked(g)
	return old
}

// gramRoster gives Gram l's latest agent list and its herdr's capabilities,
// for the agents a message can go to. It republishes only when that list or
// reply capability changed. d.mu must not be held.
func (d *Desk) gramRoster(l *link, agents []herdrapi.AgentInfo, caps *herdrapi.ServerCapabilities, replySupported bool) {
	g := d.gramFor(l)
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.link != l {
		return
	}
	marks := caps != nil && caps.GramReachable
	reply := l != nil && l.guest == nil && replySupported
	before := g.agentsLocked()
	replyChanged := g.replySupported != reply
	g.roster, g.rosterMarksGram, g.replySupported = agents, marks, reply
	if replyChanged || !slices.Equal(before, g.agentsLocked()) {
		d.publishGramLocked(g)
	}
}

// agentsLocked are the agents a message can go to (gramRecipients): the ones
// that wrote, newest first, then the rest. A sender herdr would refuse
// (removed, archived, its machine away or not relayed to) keeps its messages
// but is not offered. g.mu must be held.
func (g *gramDesk) agentsLocked() []GramAgent {
	agents := []GramAgent{}
	rest := gramRecipients(g.roster, g.machine, g.rosterMarksGram)
	seen := map[string]bool{}
	for _, m := range g.visibleLocked() {
		if m.Direction != herdrapi.GramDirectionAgentToOwner || seen[m.From] {
			continue
		}
		seen[m.From] = true
		a, ok := gramstore.AgentForSender(m.From, g.roster)
		if !ok {
			continue
		}
		if i := slices.IndexFunc(rest, func(r GramAgent) bool { return a.Name != nil && r.From == *a.Name }); i >= 0 {
			agents = append(agents, rest[i])
			rest = slices.Delete(rest, i, i+1)
		}
	}
	return append(agents, rest...)
}

// gramRecipients are the roster agents a gram.post to: names: every named,
// unarchived agent here, and every named agent of a reachable federated
// machine (herdr is_live_agent_name) whose Gram relay this herdr allows.
// That last part is known only when marks (capabilities.gram_reachable):
// then an agent marked gram_reachable false is left out; an older herdr's
// federated agents are all offered, and herdr refuses a post it can't relay.
// Each is addressed by its agent name, which for a federated agent is
// "<machine>/<name>" (gramstore.AgentForSender), and shown with its bare
// name and machine, local ones on machine.
func gramRecipients(roster []herdrapi.AgentInfo, machine string, marks bool) []GramAgent {
	out := []GramAgent{}
	for _, a := range roster {
		if a.Name == nil || *a.Name == "" || a.Archived != nil {
			continue
		}
		agent := GramAgent{From: *a.Name, Name: gramstore.AgentName(*a.Name), Machine: machine}
		if a.MachineID != nil {
			if a.Reachability == nil || *a.Reachability != herdrapi.ReachabilityReachable {
				continue
			}
			if gramRelayDenied(a, marks) {
				continue
			}
			agent.Machine = *a.MachineID
			if a.MachineLabel != nil && *a.MachineLabel != "" {
				agent.Machine = *a.MachineLabel
			}
		}
		out = append(out, agent)
	}
	return out
}

// gramRelayDenied: herdr, advertising capabilities.gram_reachable (marks),
// says a gram.post can't name federated agent a (gram_reachable false).
func gramRelayDenied(a herdrapi.AgentInfo, marks bool) bool {
	return marks && a.MachineID != nil && a.GramReachable != nil && !*a.GramReachable
}

// gramEngine is an engine client on the current session of l. A shared
// agent's link (the agent page's, or one of the combined guest Gram's) has
// its own guest client.
func (d *Desk) gramEngine(l *link) (*engine.Client, error) {
	d.mu.Lock()
	if l != nil && l.guest != nil && (d.link == l || l.gram != nil) {
		if !l.guest.Features().Gram {
			d.mu.Unlock()
			return nil, errors.New("Gram is not enabled for this shared agent")
		}
		if l.gram != nil && l.gramRevoked() {
			d.mu.Unlock()
			return nil, guest.ErrRevoked
		}
		client, err := l.engineLocked()
		d.mu.Unlock()
		return client, err
	}
	var c *bridge.Client
	var session string
	if d.link == l && l != nil {
		c, session = l.client, l.session
	}
	d.mu.Unlock()
	if c == nil {
		return nil, errNotConnected
	}
	g := d.gramFor(l)
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.link == l && g.ec != nil && g.ecClient == c && g.ecSession == session {
		return g.ec, nil
	}
	view, err := c.ForSession(session)
	if err != nil {
		return nil, err
	}
	ec := engine.New(engine.Bridge(view))
	if g.link == l {
		g.ec, g.ecClient, g.ecSession = ec, c, session
	}
	return ec, nil
}

// gramLink is the connection the owner's Gram state belongs to, or
// errNotConnected.
func (d *Desk) gramLink() (*link, error) {
	g := &d.gram
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.link == nil {
		return nil, errNotConnected
	}
	return g.link, nil
}

// visibleLocked is the feed: pending posts, then the held list without
// them, without deleted messages. g.mu must be held.
func (g *gramDesk) visibleLocked() []herdrapi.GramMessageInfo {
	pendingIDs := make(map[string]bool, len(g.pending))
	out := make([]herdrapi.GramMessageInfo, 0, len(g.pending)+len(g.inbox.Messages()))
	for _, m := range g.pending {
		pendingIDs[m.ID] = true
		if !g.deleted[m.ID] {
			out = append(out, m)
		}
	}
	for _, m := range g.inbox.Messages() {
		if !pendingIDs[m.ID] && !g.deleted[m.ID] {
			out = append(out, m)
		}
	}
	return out
}

func (g *gramDesk) findLocked(id string) (herdrapi.GramMessageInfo, bool) {
	for _, m := range g.visibleLocked() {
		if m.ID == id {
			return m, true
		}
	}
	return herdrapi.GramMessageInfo{}, false
}

func gramFile(f *herdrapi.GramFileInfo) *GramFile {
	if f == nil {
		return nil
	}
	image := strings.HasPrefix(strings.ToLower(f.Mime), "image/")
	return &GramFile{Name: f.Name, Mime: f.Mime, Size: f.Size, SizeLabel: gramstore.DisplaySize(f.Size),
		IsImage: image, Preview: image && f.Size <= gramPreviewMaxBytes}
}

func (g *gramDesk) extraLocked(id string) herdrapi.GramMessageExtras {
	if ex, ok := g.pendingExtras[id]; ok {
		return ex
	}
	ex, _ := g.inbox.Extra(id)
	return ex
}

func (g *gramDesk) hasPendingNotificationLocked() bool {
	if g.link == nil || g.link.guest != nil {
		return false
	}
	for _, m := range g.visibleLocked() {
		if m.Direction == herdrapi.GramDirectionAgentToOwner {
			continue
		}
		if ex := g.extraLocked(m.ID); ex.Notification != nil && ex.Notification.Status == "pending" {
			return true
		}
	}
	return false
}

func gramRow(m herdrapi.GramMessageInfo, local string, saved, pending bool, extra herdrapi.GramMessageExtras) GramMessage {
	r := GramMessage{
		ID: m.ID, FromAgent: m.Direction == herdrapi.GramDirectionAgentToOwner, From: m.From,
		Name: gramstore.AgentName(m.From), SenderName: gramstore.SenderName(m), Text: m.Text,
		CreatedUnixMs: m.CreatedUnixMs, Unread: gramstore.IsUnread(m), File: gramFile(m.File),
		AttachmentPreview: gramstore.AttachmentPreview(m), Saved: saved, Pending: pending,
		ReplyTo: extra.ReplyTo, ReplyTarget: extra.ReplyTarget,
		ReplyRefused: extra.ReplyAllowed != nil && !*extra.ReplyAllowed,
	}
	if extra.ReplyPreview != nil {
		r.ReplyPreview = &GramReplyPreview{
			ID:          extra.ReplyPreview.ID,
			From:        extra.ReplyPreview.From,
			TextExcerpt: extra.ReplyPreview.TextExcerpt,
			HasFile:     extra.ReplyPreview.HasFile,
		}
	}
	if extra.Notification != nil {
		r.Notification = &GramNotification{
			Status:        extra.Notification.Status,
			Target:        extra.Notification.Target,
			Via:           extra.Notification.Via,
			Detail:        extra.Notification.Detail,
			UpdatedUnixMs: extra.Notification.UpdatedUnixMs,
		}
	}
	if m.File == nil {
		r.ExpiredFile = gramFile(m.ExpiredFile)
	}
	if m.To != nil {
		r.To = *m.To
	}
	if m.GrabbedBy != nil {
		r.GrabbedBy = *m.GrabbedBy
	}
	if r.FromAgent {
		r.Machine = gramstore.SenderMachine(m)
		if r.Machine == "" {
			r.Machine = local
		}
		return r
	}
	switch {
	case r.GrabbedBy != "":
		r.StatusVerb, r.StatusRest = "Grabbed", "by "+gramstore.AgentName(r.GrabbedBy)
	case r.To != "":
		r.StatusVerb, r.StatusRest = "Delivered", "to "+gramstore.AgentName(r.To)
	default:
		r.StatusVerb, r.StatusRest = "Unclaimed", "in the shared queue"
	}
	return r
}

// snapshotLocked builds g's snapshot. g.mu must be held.
func (d *Desk) snapshotLocked(g *gramDesk) GramSnapshot {
	saved := d.savedGrams()
	ids := saved.IDs()
	s := GramSnapshot{
		Phase: g.phase, Unavailable: g.unavailable, UnreadCount: g.badge, HeadSeq: g.headSeq, HasMore: g.inbox.HasMore(),
		LoadingOlder: g.loadingOlder, OlderError: g.olderError, Refreshing: g.refreshing,
		MarkingAllRead: g.markingAll, Saved: saved.List(), LocalMachine: g.machine, Visible: g.visible,
		GramReplySupported: g.link != nil && g.link.guest == nil && g.replySupported,
		Messages:           []GramMessage{}, Agents: []GramAgent{}, Attachments: []GramAttachment{},
	}
	if s.Phase == "" {
		s.Phase = "idle"
	}
	switch {
	case g.sendError != "":
		s.Status, s.StatusKind = g.sendError, "action"
	case g.markAllNote != "":
		s.Status, s.StatusKind = g.markAllNote, "action"
	case g.refreshNote != "":
		s.Status, s.StatusKind = g.refreshNote, "refresh"
	case g.refreshAck != "":
		s.Status, s.StatusKind = g.refreshAck, "ack"
	}
	pendingIDs := map[string]bool{}
	for _, m := range g.pending {
		pendingIDs[m.ID] = true
	}
	for _, m := range g.visibleLocked() {
		row := gramRow(m, g.machine, ids[g.prefix+m.ID], pendingIDs[m.ID], g.extraLocked(m.ID))
		row.ID = g.prefix + row.ID
		s.Messages = append(s.Messages, row)
	}
	s.Agents = g.agentsLocked()
	if g.composer != nil {
		st := g.composer.Snapshot()
		s.Sending, s.DraftPosted = st.Sending, st.DraftPosted
		s.SendProgress, s.SendProgressShown = st.Progress, st.ProgressOK
		for _, c := range st.Chips {
			s.Attachments = append(s.Attachments, gramChip(c))
		}
	}
	return s
}

func gramChip(c gramstore.Chip) GramAttachment {
	f, ok := c.State.Progress()
	return GramAttachment{
		Path: c.Path, Name: c.Name, Mime: c.Mime, IsImage: c.IsImage, Size: c.Size,
		State: string(c.State.Kind), Label: c.State.Label(c.Size), Fraction: f, Determinate: ok,
		Indeterminate: c.State.Indeterminate(), Failed: c.State.Failed(),
		Thumbnail: attachmentThumbnailDataURL(c.Path, c.Mime, c.IsImage, c.Size),
	}
}

var (
	attachmentThumbMu    sync.Mutex
	attachmentThumbCache = map[string]string{}
)

const (
	attachmentThumbMaxPx       = 160
	attachmentThumbMaxFileSize = 25 << 20
	attachmentThumbRawFallback = 512 << 10
)

// readFileUpTo reads the file at path, or returns nil when it holds more than
// limit bytes now: it can have grown since its size was taken.
func readFileUpTo(path string, limit int64) ([]byte, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, limit+1))
	if err != nil || int64(len(data)) > limit {
		return nil, err
	}
	return data, nil
}

func attachmentThumbnailDataURL(path, mime string, isImage bool, size int64) string {
	if !isImage || path == "" || size <= 0 || size > attachmentThumbMaxFileSize {
		return ""
	}
	baseMime := strings.ToLower(strings.TrimSpace(strings.Split(mime, ";")[0]))
	if strings.Contains(baseMime, "svg") {
		return ""
	}
	key := fmt.Sprintf("%s\x00%d", path, size)
	attachmentThumbMu.Lock()
	if cached, ok := attachmentThumbCache[key]; ok {
		attachmentThumbMu.Unlock()
		return cached
	}
	attachmentThumbMu.Unlock()

	raw, err := readFileUpTo(path, attachmentThumbMaxFileSize)
	if err != nil || len(raw) == 0 {
		return ""
	}

	var dataURL string
	if src, _, err := image.Decode(bytes.NewReader(raw)); err == nil {
		b := src.Bounds()
		w, h := b.Dx(), b.Dy()
		if w > 0 && h > 0 {
			outW, outH := w, h
			if w > attachmentThumbMaxPx || h > attachmentThumbMaxPx {
				if w >= h {
					outW = attachmentThumbMaxPx
					outH = max(1, h*attachmentThumbMaxPx/w)
				} else {
					outH = attachmentThumbMaxPx
					outW = max(1, w*attachmentThumbMaxPx/h)
				}
			}
			dst := image.NewRGBA(image.Rect(0, 0, outW, outH))
			for y := 0; y < outH; y++ {
				sy := b.Min.Y + y*h/outH
				for x := 0; x < outW; x++ {
					sx := b.Min.X + x*w/outW
					dst.Set(x, y, src.At(sx, sy))
				}
			}
			var buf bytes.Buffer
			if err := jpeg.Encode(&buf, dst, &jpeg.Options{Quality: 82}); err == nil {
				dataURL = "data:image/jpeg;base64," + base64.StdEncoding.EncodeToString(buf.Bytes())
			}
		}
	} else if len(raw) <= attachmentThumbRawFallback && strings.HasPrefix(baseMime, "image/") {
		dataURL = "data:" + baseMime + ";base64," + base64.StdEncoding.EncodeToString(raw)
	}

	if dataURL != "" {
		attachmentThumbMu.Lock()
		if len(attachmentThumbCache) >= 64 {
			clear(attachmentThumbCache)
		}
		attachmentThumbCache[key] = dataURL
		attachmentThumbMu.Unlock()
	}
	return dataURL
}

// publishGramLocked sends g's snapshot: Desk.gram's to the page as
// GramChanged, a shared agent's to the combined guest Gram (guestGramHub),
// which sends every shared agent's. g.mu must be held, so a later change
// cannot be overtaken by an earlier one.
func (d *Desk) publishGramLocked(g *gramDesk) {
	s := d.snapshotLocked(g)
	if g.hub != nil {
		g.hub.update(g, s)
		return
	}
	GramChanged.Broadcast(s)
	if g.onPublish != nil {
		g.onPublish(s)
	}
}

// gramFor is the Gram state l's requests belong to: a shared agent's in the
// combined guest Gram, else Desk.gram.
func (d *Desk) gramFor(l *link) *gramDesk {
	if l != nil && l.gram != nil {
		return l.gram
	}
	return &d.gram
}

// GramState returns the owner's Gram as the page draws it (GuestGramState
// has the shared agents').
func (d *Desk) GramState() GramSnapshot {
	g := &d.gram
	g.mu.Lock()
	defer g.mu.Unlock()
	return d.snapshotLocked(g)
}

// GramSetVisible tells the owner's Gram whether its page shows. While it
// shows the inbox is polled every 6 s (30 s after a failure); while it does
// not, the unread badge every 15 s, and staged uploads nothing waits on pause.
func (d *Desk) GramSetVisible(visible bool) { d.gramSetVisibleOn(&d.gram, visible) }

func (d *Desk) gramSetVisibleOn(g *gramDesk, visible bool) {
	g.mu.Lock()
	g.init()
	was := g.visible
	g.visible = visible
	c := g.composer
	if was != visible {
		d.publishGramLocked(g)
	}
	g.mu.Unlock()
	if was == visible {
		return
	}
	if c != nil {
		if visible {
			c.Resume()
		} else {
			c.Pause()
		}
	}
	select {
	case g.wake <- struct{}{}:
	default:
	}
}

// sharesGram reports whether hub link l's owner still shares its Gram.
func (l *link) sharesGram() bool {
	return !l.gramRevoked() && l.guest.Features().Gram
}

// gramRevoked reports whether hub link l's host said the share is gone.
func (l *link) gramRevoked() bool {
	l.gram.mu.Lock()
	defer l.gram.mu.Unlock()
	return l.gram.revoked
}

// watchGram polls Gram for connection ctx of l until it ends, or, for a
// shared agent in the combined guest Gram, until its owner stops sharing
// Gram or the agent (the hub then asks again: guestGramHub.run).
func (d *Desk) watchGram(ctx context.Context, l *link) {
	g := d.gramFor(l)
	// A hub link's discovery (guestGramHub.discoverGram) has just read them.
	membersAt := time.Now()
	for {
		if l.gram != nil && !l.sharesGram() {
			return
		}
		g.mu.Lock()
		if g.link != l {
			g.mu.Unlock()
			return
		}
		visible, wake, rearm := g.visible, g.wake, g.rearm
		pollVisible, pollBadge := cmp.Or(g.pollVisible, gramPollVisible), cmp.Or(g.pollBadge, gramPollBadge)
		g.pendingWakeAt = time.Time{}
		g.mu.Unlock()
		// A shared folder in the combined guest Gram has no roster poll of
		// its own: its members are read here, at most every
		// guestFolderMembersEvery, before its Gram, so one that left takes
		// its rows and its place as recipient even when the Gram read fails.
		if l.gram != nil && time.Since(membersAt) >= guestFolderMembersEvery {
			membersAt = time.Now()
			d.guestGram.Load().refreshFolderMembers(ctx, l)
		}
		var wait time.Duration
		if visible {
			d.gramLoad(ctx, l)
			g.mu.Lock()
			wait = pollVisible
			if g.failures > 0 {
				wait = max(pollVisible, gramPollFailing)
			} else if g.hasPendingNotificationLocked() {
				wait = min(pollVisible, gramPollPendingNotification)
			}
			g.mu.Unlock()
		} else {
			// A wake (Gram opening, the guest acting) interrupts the badge's
			// read: a paced walk of every page can take minutes, and the
			// visible head load goes first.
			if d.gramBadgeUntilWake(ctx, l, wake) {
				continue
			}
			wait = pollBadge
		}
		// The poll's admission may have said the owner stopped sharing.
		if l.gram != nil && !l.sharesGram() {
			return
		}
		// A shared agent without session reuse polls no sooner than its next
		// relay request turn (pacedLister); a wake (the guest acting) goes at once.
		g.mu.Lock()
		wait = max(wait, time.Until(g.nextRequest))
		deadline := time.Now().Add(wait)
		if !g.pendingWakeAt.IsZero() && g.pendingWakeAt.Before(deadline) {
			deadline = g.pendingWakeAt
		}
		g.mu.Unlock()
		timer := time.NewTimer(max(0, time.Until(deadline)))
	waitLoop:
		for {
			select {
			case <-ctx.Done():
				timer.Stop()
				return
			case <-wake:
				timer.Stop()
				break waitLoop
			case <-rearm:
				g.mu.Lock()
				want := g.pendingWakeAt
				g.mu.Unlock()
				if !want.IsZero() && want.Before(deadline) {
					deadline = want
					if !timer.Stop() {
						select {
						case <-timer.C:
						default:
						}
					}
					timer.Reset(max(0, time.Until(deadline)))
				}
			case <-timer.C:
				break waitLoop
			}
		}
	}
}

// gramBadgeUntilWake reads the badge until done or woken; true when a wake
// came (it is consumed: the caller polls again at once).
func (d *Desk) gramBadgeUntilWake(ctx context.Context, l *link, wake <-chan struct{}) bool {
	bctx, cancel := context.WithCancel(ctx)
	woke := make(chan bool, 1)
	go func() {
		select {
		case <-wake:
			cancel()
			woke <- true
		case <-bctx.Done():
			woke <- false
		}
	}()
	d.gramBadge(bctx, l)
	cancel()
	return <-woke
}

// gramBadge reads the unread count while Gram does not show: an
// unconditional unread_only list, counted by the daemon's unread_count.
func (d *Desk) gramBadge(ctx context.Context, l *link) {
	g := d.gramFor(l)
	g.mu.Lock()
	scope := g.scope
	g.mu.Unlock()
	answer, err := d.gramAnswer(ctx, l, herdrapi.GramListParams{UnreadOnly: true})
	if err != nil {
		return
	}
	n, ok := answer.BadgeCount()
	g.mu.Lock()
	defer g.mu.Unlock()
	if !ok || g.link != l || g.scope != scope {
		return
	}
	d.gramNotificationsLocked(g, answer.Messages)
	if g.badge == n {
		return
	}
	g.badge = n
	d.publishGramLocked(g)
}

// gramRetireScope ends what l's Gram read under a folder share's previous
// members (guestGramHub.setFolderMembers): its rows go at once, so a reload
// that then fails never shows them again; an answer to a list asked before
// is dropped (g.scope, and the inbox generation for older pages); and the
// watch reads it again now. It reports whether it retired (and published)
// anything: false when l's Gram belongs to no link of l's.
func (d *Desk) gramRetireScope(l *link) bool {
	g := d.gramFor(l)
	g.mu.Lock()
	if g.link != l {
		g.mu.Unlock()
		return false
	}
	g.scope++
	g.inbox.Retire()
	g.pending, g.pendingExtras, g.deleted = nil, map[string]herdrapi.GramMessageExtras{}, map[string]bool{}
	g.badge, g.olderError, g.refreshNote = 0, "", ""
	g.phase, g.unavailable = "loading", ""
	d.publishGramLocked(g)
	wake := g.wake
	g.mu.Unlock()
	select {
	case wake <- struct{}{}:
	default:
	}
	return true
}

type gramOutcome int

const (
	gramUnchanged gramOutcome = iota
	gramUpdated
	gramFailed
)

// gramLoad is one head load, unless one is already running.
func (d *Desk) gramLoad(ctx context.Context, l *link) gramOutcome {
	g := d.gramFor(l)
	g.mu.Lock()
	if g.link != l || g.loading {
		g.mu.Unlock()
		return gramUnchanged
	}
	g.loading = true
	return d.gramLoadLocked(ctx, l)
}

// gramLoadLocked runs a head load that has set g.loading, entered with
// g.mu held; it returns with g.mu released. The list asked for covers what
// is held (a changed answer replaces it), conditional on the held digest.
func (d *Desk) gramLoadLocked(ctx context.Context, l *link) (outcome gramOutcome) {
	g := d.gramFor(l)
	if g.inbox.HasLoaded() && g.phase == "loading" {
		g.phase = "loaded"
	}
	if !g.inbox.HasLoaded() && len(g.visibleLocked()) == 0 {
		g.phase = "loading"
	}
	asked, scope := g.inbox.ReadStamp(), g.scope
	params := herdrapi.GramListParams{Limit: new(uint64(min(max(gramPageSize, len(g.inbox.Messages())), gramMaxRefreshLimit)))}
	if digest := g.inbox.ConditionalDigest(); digest != "" {
		params.IfUnchangedDigest = new(digest)
	}
	d.publishGramLocked(g)
	g.mu.Unlock()

	answer, err := d.gramAnswer(ctx, l, params)
	if d.gramListed != nil {
		d.gramListed()
	}
	if err == nil {
		if _, xerr := d.savedGrams().ExpireFiles(savedIDs(g.prefix, answer.Messages)); xerr != nil {
			d.alertSaved(xerr)
		}
	}

	g.mu.Lock()
	queued := false
	defer func() {
		g.mu.Unlock()
		// Refused once the link is closing: its Gram is gone.
		if queued {
			l.work.Go(func() { d.gramRefresh(context.WithoutCancel(ctx), l) })
		}
	}()
	if g.link != l {
		return gramUnchanged
	}
	g.loading = false
	queued, g.refreshQueued = g.refreshQueued, false
	if g.scope != scope {
		// Asked under a folder share's previous members: dropped, and the
		// watch reads it again now (a wake while this was out found it
		// loading).
		select {
		case g.wake <- struct{}{}:
		default:
		}
		d.publishGramLocked(g)
		return gramFailed
	}
	if err != nil {
		g.failures++
		g.headSeq++
		empty := len(g.visibleLocked()) == 0
		var api *bridge.APIError
		switch {
		case errors.As(err, &api) && api.Code == "gram_unavailable" && empty:
			g.phase, g.unavailable = "unavailable", gramNotDeployed
		case errors.As(err, &api) && api.Code == "gram_unavailable":
			g.refreshNote = gramUnavailableNow
		case empty:
			g.phase, g.unavailable = "unavailable", gramNotDeployedOrLost
		default:
			g.refreshNote = gramRefreshFailed
		}
		d.publishGramLocked(g)
		return gramFailed
	}
	if !answer.Unchanged {
		d.gramNotificationsLocked(g, answer.Messages)
	}
	changed := g.inbox.Apply(answer, asked)
	g.phase, g.unavailable, g.refreshNote, g.failures = "loaded", "", "", 0
	g.headSeq++
	if changed {
		// A head load that replaced the list ends an older page's failure: its
		// Retry no longer applies (herdrup#702 @bb941f79, one paging error a feed).
		g.olderError = ""
	}
	if !changed && answer.Unchanged {
		d.publishGramLocked(g)
		return gramUnchanged
	}
	g.badge = g.inbox.UnreadCount()
	server := map[string]bool{}
	for _, m := range g.inbox.Messages() {
		server[m.ID] = true
	}
	g.pending = slices.DeleteFunc(g.pending, func(m herdrapi.GramMessageInfo) bool {
		if server[m.ID] {
			delete(g.pendingExtras, m.ID)
			return true
		}
		return false
	})
	for id := range g.deleted {
		if !server[id] {
			delete(g.deleted, id)
		}
	}
	d.publishGramLocked(g)
	return gramUpdated
}

// ack shows a refresh acknowledgement, cleared after 3 s unless it is
// replaced first or does not expire. g.mu must be held.
func (d *Desk) ackLocked(l *link, text string, expiring bool) {
	g := d.gramFor(l)
	g.refreshAck = text
	if text == "" || !expiring {
		return
	}
	g.ackToken++
	token := g.ackToken
	time.AfterFunc(gramAckFor, func() {
		g.mu.Lock()
		defer g.mu.Unlock()
		if g.link == l && g.ackToken == token && g.refreshAck == text {
			g.refreshAck = ""
			d.publishGramLocked(g)
		}
	})
}

// GramRefresh loads the inbox now, as Refresh does: never dropped (a tap
// during a load runs after it, "Refreshing…" meanwhile) and acknowledged
// "Up to date" or "Refreshed"; a failure shows its own note.
func (d *Desk) GramRefresh(ctx context.Context) error {
	l, err := d.gramLink()
	if err != nil {
		return err
	}
	d.gramRefresh(ctx, l)
	return nil
}

func (d *Desk) gramRefresh(ctx context.Context, l *link) {
	g := d.gramFor(l)
	g.mu.Lock()
	if g.link != l {
		g.mu.Unlock()
		return
	}
	if g.loading {
		g.refreshQueued = true
		d.ackLocked(l, "Refreshing…", false)
		d.publishGramLocked(g)
		g.mu.Unlock()
		return
	}
	g.loading, g.refreshing = true, true
	outcome := d.gramLoadLocked(ctx, l)
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.link != l {
		return
	}
	g.refreshing = false
	switch outcome {
	case gramUnchanged:
		d.ackLocked(l, "Up to date", true)
	case gramUpdated:
		d.ackLocked(l, "Refreshed", true)
	default:
		d.ackLocked(l, "", true)
	}
	d.publishGramLocked(g)
}

// GramLoadOlder fetches the page older than everything held, as the feed's
// top sentinel does, and reports whether the list grew. A page built on a
// cursor a head load has since replaced is dropped and asked for once more.
func (d *Desk) GramLoadOlder(ctx context.Context) (bool, error) {
	l, err := d.gramLink()
	if err != nil {
		return false, err
	}
	return d.gramLoadOlder(ctx, l)
}

func (d *Desk) gramLoadOlder(ctx context.Context, l *link) (bool, error) {
	g := d.gramFor(l)
	select {
	case g.pageSlot <- struct{}{}:
	case <-ctx.Done():
		return false, ctx.Err()
	}
	defer func() { <-g.pageSlot }()
	g.mu.Lock()
	g.loadingOlder, g.olderError = true, ""
	d.publishGramLocked(g)
	g.mu.Unlock()
	defer func() {
		g.mu.Lock()
		if g.link == l {
			g.loadingOlder = false
			d.publishGramLocked(g)
		}
		g.mu.Unlock()
	}()
	for range 2 {
		for range gramWaitSteps {
			g.mu.Lock()
			busy := g.loading
			g.mu.Unlock()
			if !busy {
				break
			}
			time.Sleep(gramWaitStep)
		}
		g.mu.Lock()
		cursor, generation, asked := g.inbox.NextCursor(), g.inbox.Generation(), g.inbox.ReadStamp()
		g.mu.Unlock()
		if cursor == "" {
			return false, nil
		}
		answer, err := d.gramAnswer(ctx, l, herdrapi.GramListParams{Limit: new(uint64(gramPageSize)), BeforeID: &cursor})
		if err != nil {
			if ctx.Err() != nil {
				return false, err
			}
			g.mu.Lock()
			if g.link == l {
				g.olderError = gramOlderFailed
			}
			g.mu.Unlock()
			return false, err
		}
		g.mu.Lock()
		if g.link != l {
			g.mu.Unlock()
			return false, nil
		}
		grew := g.inbox.AppendPage(answer, generation, asked)
		stale := g.inbox.Generation() != generation
		g.mu.Unlock()
		if grew {
			if _, err := d.savedGrams().ExpireFiles(savedIDs(g.prefix, answer.Messages)); err != nil {
				d.alertSaved(err)
			}
			return true, nil
		}
		if !stale {
			return false, nil
		}
	}
	return false, nil
}

// GramMarkRead marks an unread message read once it shows; the local copy
// flips only after herdr confirms.
func (d *Desk) GramMarkRead(ctx context.Context, id string) error {
	l, id, err := d.gramLinkFor(id)
	if err != nil {
		return err
	}
	g := d.gramFor(l)
	g.mu.Lock()
	m, ok := g.findLocked(id)
	if !ok || !gramstore.IsUnread(m) || g.markingRead[id] {
		g.mu.Unlock()
		return nil
	}
	g.markingRead[id] = true
	g.mu.Unlock()
	err = d.gramRead(ctx, l, id)
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.link != l {
		return err
	}
	delete(g.markingRead, id)
	if err != nil {
		return err // left unread; the next poll shows it again
	}
	g.inbox.MarkRead(id)
	g.badge = g.inbox.UnreadCount()
	d.publishGramLocked(g)
	return nil
}

// GramMarkAllRead marks every unread message read, older than the held
// list too: the ids come from an unread_only list, each marked by its own
// gram.mark_read, in two passes so an id another mark had in flight is
// tried again. Failures are reported as "N of M could not be marked read."
// A list that failed part-way still marks what it and the held list show,
// and says some may still be unread; the badge then never drops below what
// is known to remain.
func (d *Desk) GramMarkAllRead(ctx context.Context) error {
	l, err := d.gramLink()
	if err != nil {
		return err
	}
	return d.gramMarkAllRead(ctx, l)
}

func (d *Desk) gramMarkAllRead(ctx context.Context, l *link) error {
	g := d.gramFor(l)
	g.mu.Lock()
	if g.markingAll {
		g.mu.Unlock()
		return nil
	}
	g.markingAll, g.markAllNote = true, ""
	d.publishGramLocked(g)
	g.mu.Unlock()
	defer func() {
		g.mu.Lock()
		if g.link == l {
			g.markingAll = false
			d.publishGramLocked(g)
		}
		g.mu.Unlock()
	}()
	answer, listErr := d.gramAnswer(ctx, l, herdrapi.GramListParams{UnreadOnly: true})
	var pending []string
	for _, m := range answer.Messages {
		if gramstore.IsUnread(m) {
			pending = append(pending, m.ID)
		}
	}
	if listErr != nil {
		g.mu.Lock()
		for _, m := range g.inbox.Messages() {
			if gramstore.IsUnread(m) && !slices.Contains(pending, m.ID) {
				pending = append(pending, m.ID)
			}
		}
		g.mu.Unlock()
	}
	marked := map[string]bool{}
	attempted, failed := 0, 0
	for range 2 {
		var inFlight []string
		for _, id := range pending {
			g.mu.Lock()
			if g.link != l {
				g.mu.Unlock()
				return errNotConnected
			}
			if g.markingRead[id] {
				inFlight = append(inFlight, id)
				g.mu.Unlock()
				continue
			}
			if i := slices.IndexFunc(g.inbox.Messages(), func(m herdrapi.GramMessageInfo) bool { return m.ID == id }); i >= 0 && !gramstore.IsUnread(g.inbox.Messages()[i]) {
				g.mu.Unlock()
				continue
			}
			g.markingRead[id] = true
			attempted++
			g.mu.Unlock()
			err := d.gramRead(ctx, l, id)
			g.mu.Lock()
			if err == nil {
				marked[id] = true
				g.inbox.MarkRead(id)
			} else {
				failed++
			}
			delete(g.markingRead, id)
			g.mu.Unlock()
		}
		pending = inFlight
		if len(pending) == 0 {
			break
		}
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.link != l {
		return errNotConnected
	}
	for id := range marked {
		g.inbox.MarkRead(id)
	}
	if listErr == nil {
		g.badge = g.inbox.UnreadCount()
	} else {
		// Unread beyond what was listed are not known gone.
		g.badge = max(g.badge-len(marked), g.inbox.UnreadCount())
		g.markAllNote = "Couldn't list every unread message. Some may still be unread."
	}
	if failed > 0 {
		g.markAllNote = strings.TrimSpace(g.markAllNote + " " + fmt.Sprintf("%d of %d could not be marked read.", failed, attempted))
	}
	return nil
}

// GramDelete deletes a message for good. The row goes at once and stays
// gone until a list agrees; its downloaded file goes with it.
func (d *Desk) GramDelete(ctx context.Context, id string) error {
	l, id, err := d.gramLinkFor(id)
	if err != nil {
		return err
	}
	ec, err := d.gramEngine(l)
	if err == nil {
		err = ec.GramDelete(ctx, herdrapi.GramDeleteParams{ID: id})
	}
	g := d.gramFor(l)
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.link != l {
		return err
	}
	if err != nil {
		var api *bridge.APIError
		if errors.As(err, &api) {
			g.sendError = "Couldn't delete: " + api.Message
		} else {
			g.sendError = "Couldn't delete. Try again."
		}
		d.publishGramLocked(g)
		return err
	}
	g.deleted[id] = true
	g.inbox.Remove(id)
	g.pending = slices.DeleteFunc(g.pending, func(m herdrapi.GramMessageInfo) bool { return m.ID == id })
	delete(g.pendingExtras, id)
	d.gramCache().Remove(g.prefix + id)
	d.publishGramLocked(g)
	return nil
}

// savedGrams is this device's saved messages.
func (d *Desk) savedGrams() *gramstore.Saved {
	d.savedOnce.Do(func() {
		d.saved = gramstore.NewSaved(filepath.Join(d.dir, "saved-grams.json"))
	})
	return d.saved
}

func (d *Desk) alertSaved(err error) {
	if d.alert != nil {
		go d.alert("Couldn't update the saved messages: " + err.Error())
	}
}

// GramSetSaved saves a copy of a message on this device, or forgets it. A
// shared agent's is saved under its "<grant>\x1f<id>", as its snapshot names it.
func (d *Desk) GramSetSaved(id string, saved bool) error {
	if !saved {
		if _, err := d.savedGrams().Remove(id); err != nil {
			return err
		}
		d.republishSaved(id)
		return nil
	}
	l, raw, err := d.gramLinkFor(id)
	if err != nil && !strings.Contains(id, guestGramSep) {
		l, raw, err = nil, id, nil // the owner's Gram, also while disconnected
	}
	if err != nil {
		return err
	}
	g := d.gramFor(l)
	g.mu.Lock()
	defer g.mu.Unlock()
	m, ok := g.findLocked(raw)
	if !ok {
		return fmt.Errorf("no gram message %q", id)
	}
	m.ID = g.prefix + m.ID
	if _, err := d.savedGrams().Save(m, gramstore.SenderName(m)); err != nil {
		return err
	}
	d.publishGramLocked(g)
	return nil
}

// republishSaved shows a saved list change on the Gram the id belongs to.
func (d *Desk) republishSaved(id string) {
	var g *gramDesk
	if l, _, err := d.gramLinkFor(id); err == nil {
		g = d.gramFor(l)
	} else {
		g = &d.gram
	}
	g.mu.Lock()
	d.publishGramLocked(g)
	g.mu.Unlock()
}

// GramSaved returns this device's saved messages, newest first.
func (d *Desk) GramSaved() []gramstore.SavedGram { return d.savedGrams().List() }

// GramSenderAvatar is the avatar of a Gram sender's routing name: the
// roster agent it names (a federated name on its own machine), with the
// roster row's initial and tint (its display name), else the initial tile of
// its bare name. A photo is fetched with AvatarImage.
func (d *Desk) GramSenderAvatar(name string) AvatarFace {
	bare := gramstore.AgentName(name)
	face := AvatarFace{Avatar: herdr.Avatar{Kind: "initial"}, Initial: herdr.Initial(bare), Tint: herdr.TintIndex(bare)}
	d.mu.Lock()
	var agents []herdrapi.AgentInfo
	if d.link != nil {
		agents = d.link.agents
	}
	d.mu.Unlock()
	if a, ok := gramstore.AgentForSender(name, agents); ok {
		title := herdr.DisplayName(a)
		face = AvatarFace{Avatar: herdr.AvatarOf(a), Initial: herdr.Initial(title), Tint: herdr.TintIndex(title)}
	}
	return face
}

// GramCopyText puts text on the clipboard (a message's Copy, a code
// block's Copy).
func (d *Desk) GramCopyText(text string) { d.writeClipboard(text) }

// GramMenuChoice is the item chosen from a message's context menu.
type GramMenuChoice struct {
	ID   string `json:"id"`
	Item string `json:"item"`
}

// GramMenuChosen is sent when an item of a message's context menu is
// chosen; the page acts on it (Save to Files needs its call for the save
// dialog's window).
var GramMenuChosen = mygo.NewEvent[GramMenuChoice]("gram:menu")

// GramMenu shows a message's context menu (right-click) with items, the
// page's labels in its order, and reports the one chosen through
// GramMenuChosen. It reports whether there was a menu to show.
func (d *Desk) GramMenu(ctx context.Context, id string, items []string) bool {
	if len(items) == 0 {
		return false
	}
	entries := make([]*mygo.MenuItem, 0, len(items))
	for _, label := range items {
		entries = append(entries, &mygo.MenuItem{Label: label, Click: func(*mygo.MenuItem, *mygo.Window) {
			GramMenuChosen.Broadcast(GramMenuChoice{ID: id, Item: label})
		}})
	}
	mygo.NewMenu(entries).Popup(mygo.CallerWindow(ctx))
	return true
}

// savedIDs are messages as the saved list names them: a shared agent's under
// its "<grant>\x1f<id>" (GramSetSaved), the owner's as they are.
func savedIDs(prefix string, ms []herdrapi.GramMessageInfo) []herdrapi.GramMessageInfo {
	if prefix == "" {
		return ms
	}
	out := make([]herdrapi.GramMessageInfo, len(ms))
	for i, m := range ms {
		m.ID = prefix + m.ID
		out[i] = m
	}
	return out
}

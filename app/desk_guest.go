package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"slices"
	"strings"
	"time"

	"github.com/egoist/mygo"
	"github.com/jerryfane/herdrup-desktop/internal/account"
	"github.com/jerryfane/herdrup-desktop/internal/engine"
	"github.com/jerryfane/herdrup-desktop/internal/guest"
	"github.com/jerryfane/herdrup-desktop/internal/herdr"
	"github.com/jerryfane/herdrup-desktop/internal/herdrapi"
	"github.com/jerryfane/herdrup-desktop/internal/live"
)

// GuestInvitation contains display information, not the invitation bearer.
type GuestInvitation struct {
	MachineLabel string    `json:"machineLabel"`
	OwnerName    string    `json:"ownerName"`
	AgentName    string    `json:"agentName"`
	FolderID     string    `json:"folderID,omitempty"`
	FolderName   string    `json:"folderName,omitempty"`
	GuestName    string    `json:"guestName"`
	Expires      time.Time `json:"expires"`
	Fingerprint  string    `json:"fingerprint"`
	// Account is an invitation whose host takes HerdrUp accounts (its
	// acct): the guest may keep the share on the account
	// (AcceptGuestInvitation's keep).
	Account bool `json:"account"`
}
type GuestConnection struct {
	Access      guest.Access   `json:"access"`
	Features    guest.Features `json:"features"`
	Fingerprint string         `json:"fingerprint"`
	// Availability classifies an "error" phase as herdrup's guest home does
	// (App/GuestHomeView.swift 346-356): "offline" when the relay reports the
	// machine offline, "lost" when the owner no longer shares the agent, ""
	// otherwise. "reconnecting" goes with a "connecting" or "connected" phase
	// instead: the relay refuses this network's connects (429 rate_limited)
	// and the guest waits to try again (Message says how long). "paused" goes
	// with "connected": the owner's agent is not running or not listed
	// (App/GuestPaneView.swift:737-753).
	Availability string `json:"availability,omitempty"`
	// PausedPanes lists pane_ids inside a dynamic folder share that herdr
	// currently marks guest_running=false (so the guest sidebar dims only
	// those rows without pausing the whole folder).
	PausedPanes []string `json:"pausedPanes,omitempty"`
	// OwnerScope is a web owner link's admitted grant scope, "chat" or
	// "terminal" (herdr owner_gate.rs): only "terminal" types into the
	// terminal. The browser Desk sets it; a guest's share never has one.
	OwnerScope string `json:"ownerScope,omitempty"`
}

var GuestInvitationOpened = mygo.NewEvent[bool]("guest-invitation:opened")

// queueGuestInvitation keeps an app link the system opened with herdrup for
// the page, as herdrup://guest-invite#<payload> whichever spelling it came in.
func (d *Desk) queueGuestInvitation(text string) bool {
	link, ok := guest.AppLink(text)
	if !ok {
		return false
	}
	d.mu.Lock()
	d.pendingGuestInvite = link
	d.mu.Unlock()
	GuestInvitationOpened.Broadcast(true)
	return true
}

// TakeGuestInvitation hands a launch URL to the page once, without persisting it.
func (d *Desk) TakeGuestInvitation() string {
	d.mu.Lock()
	defer d.mu.Unlock()
	text := d.pendingGuestInvite
	d.pendingGuestInvite = ""
	return text
}

func (d *Desk) guestIdentity() (guest.Identity, error) {
	return d.guestStore.DeviceIdentity()
}

// InspectGuestInvitation reads an invitation for review. A short link's sealed
// invite is fetched from its relay first, so this can fail with
// guest.ErrInviteRevoked or the retryable guest.ErrInviteUnreachable.
func (d *Desk) InspectGuestInvitation(ctx context.Context, text string) (GuestInvitation, error) {
	invite, err := guest.Resolve(ctx, text, time.Now(), d.inviteTransport)
	if err != nil {
		return GuestInvitation{}, err
	}
	identity, err := d.guestIdentity()
	if err != nil {
		return GuestInvitation{}, err
	}
	return GuestInvitation{
		MachineLabel: invite.MachineLabel,
		OwnerName:    invite.OwnerName,
		AgentName:    invite.DisplayTitle(),
		FolderID:     invite.FolderID,
		FolderName:   invite.FolderName,
		GuestName:    invite.GuestName,
		Expires:      invite.Expires,
		Fingerprint:  identity.Fingerprint(),
		Account:      invite.Account,
	}, nil
}

// guestStatements gives a bound share's statements, from the signed-in
// account's cache; nil on a desk without an account client.
func (d *Desk) guestStatements() guest.StatementSource {
	if d.statements == nil {
		return nil
	}
	return guestStatementSource{d.statements}
}

// guestStatementSource is the account's StatementCache as a guest's
// statements: each one live while the sign-in it was issued in is the
// current one, and signed out is guest.ErrAccountRequired.
type guestStatementSource struct{ cache *account.StatementCache }

func (g guestStatementSource) Statement(ctx context.Context, host string, minLeft time.Duration) (guest.Statement, error) {
	got, err := g.cache.Get(ctx, host, minLeft)
	if errors.Is(err, account.ErrSignedOut) {
		return guest.Statement{}, guest.ErrAccountRequired
	}
	if err != nil {
		return guest.Statement{}, err
	}
	return guest.Statement{JWS: got.JWS, Exp: got.Exp, Live: func() bool { return g.cache.Live(got) }, Account: got.Account()}, nil
}

func (g guestStatementSource) Drop(host, jws string) { g.cache.Drop(host, jws) }

// SharedConnections is every grant this device holds, in their order, each
// naming its machine as its host's latest hello did: the label on the
// host's grant a hello named last (guest.Access.NamedAt), whichever grant
// comes first, as a sibling opened since may hold an older name until its
// own hello. Each grant keeps its own label saved; only the copies
// returned are named so. A bound grant says how its item stands in its
// account (guest.Access.AccountShare).
func (d *Desk) SharedConnections() ([]guest.Access, error) {
	list, err := d.guestStore.List()
	if err != nil {
		return nil, err
	}
	return d.withAccountShares(sharedConnectionsOf(list))
}

// sharedConnectionsOf is SharedConnections' naming of held, in place.
func sharedConnectionsOf(held []guest.Access) []guest.Access {
	latest := map[string]guest.Access{}
	for _, g := range held {
		if had, ok := latest[g.Endpoint.HostID]; !ok || g.NamedAt().After(had.NamedAt()) {
			latest[g.Endpoint.HostID] = g
		}
	}
	for i, g := range held {
		held[i].MachineLabel = latest[g.Endpoint.HostID].MachineLabel
	}
	return held
}

// AcceptGuestInvitation redeems an invitation, keeping the share as keep
// says (herdrup#700): "account" binds an invitation whose host takes
// accounts (GuestInvitation.Account) to the signed-in HerdrUp account (the
// redemption carries its statement), and a share the host bound goes to
// the shares of the account it was bound to (Access.Account: the
// admitted statement's), for every device of it; "device" keeps it on
// this device only, as any other invitation is. A bound share's write is
// sent at once, one sync round within acceptShareWait, and the access says
// how it stands (Access.AccountShare): confirmed only once the account
// holds it, refused with why, else queued for the next sync.
func (d *Desk) AcceptGuestInvitation(ctx context.Context, text, keep string) (guest.Access, error) {
	if keep != "account" && keep != "device" {
		return guest.Access{}, fmt.Errorf("unknown way to keep a share: %q", keep)
	}
	d.guestAcceptMu.Lock()
	defer d.guestAcceptMu.Unlock()
	invite, err := guest.Resolve(ctx, text, time.Now(), d.inviteTransport)
	if err != nil {
		return guest.Access{}, err
	}
	var bind guest.StatementSource
	if keep == "account" && invite.Account {
		cur, _ := d.account.Current()
		if bind = d.guestStatements(); cur == nil || bind == nil {
			return guest.Access{}, account.ErrSignedOut
		}
	}
	identity, err := d.guestIdentity()
	if err != nil {
		return guest.Access{}, err
	}
	device, err := os.Hostname()
	if err != nil || device == "" {
		device = "Desktop"
	}
	access, err := guest.Accept(ctx, invite, identity, device, time.Now(), bind)
	if err != nil {
		return guest.Access{}, err
	}
	// A successful redemption is irrevocable. Save even if the dialog's context
	// was cancelled immediately after the authenticated reply arrived.
	if err := d.guestStore.Save(access); err != nil {
		return guest.Access{}, fmt.Errorf("Access was accepted but could not be saved: %w. Keep this device's guest identity and ask the owner for a new invitation", err)
	}
	d.syncGuestGram()
	if access.AccountBound {
		if err := d.noteShare(access, false); err != nil {
			return guest.Access{}, fmt.Errorf("Access was accepted and saved on this device, but could not be added to your HerdrUp account: %w", err)
		}
		d.confirmShare()
		// If the accept's own sync removed the grant (the share was deleted
		// from the account meanwhile), report that distinctly even if saving
		// sync state or recording the durable marker failed; never claim
		// confirmed or saved.
		list, listErr := d.guestStore.List()
		gone, goneErr := d.boundShareGone(access.Account, access.ShareID())
		if (listErr == nil && !slices.ContainsFunc(list, func(g guest.Access) bool { return g.ID() == access.ID() })) || (goneErr == nil && gone) {
			access.AccountShare = shareRemoved
			access.AccountShareProblem = ""
			return access, nil
		}
		// Unread, the access says nothing of the account (no AccountShare),
		// never that it holds the share.
		if listErr == nil {
			if told, err := d.withAccountShares([]guest.Access{access}); err == nil && len(told) > 0 {
				access = told[0]
			}
		}
	}
	return access, nil
}

// guestOrder returns the shared HelloOrder for grant id so foreground and
// GuestGramHub transports serialize and order hello observations for the same
// grant.
func (d *Desk) guestOrder(id, target, name string) *guest.HelloOrder {
	d.guestOrdersMu.Lock()
	defer d.guestOrdersMu.Unlock()
	if d.guestOrders == nil {
		d.guestOrders = map[string]*guest.HelloOrder{}
	}
	o := d.guestOrders[id]
	if o == nil {
		o = guest.NewHelloOrder(target, name)
		d.guestOrders[id] = o
	}
	return o
}

func (d *Desk) dropGuestOrder(id string) {
	d.guestOrdersMu.Lock()
	delete(d.guestOrders, id)
	d.guestOrdersMu.Unlock()
}

// removeGuestGrant deletes grant id from the guest store and evicts its shared
// HelloOrder coordinator so all removal paths (explicit forget and account
// share reconciliation) clean up consistently.
func (d *Desk) removeGuestGrant(id string) error {
	if err := d.guestStore.Remove(id); err != nil {
		return err
	}
	d.dropGuestOrder(id)
	return nil
}

func (d *Desk) ConnectGuest(id string) error {
	list, err := d.guestStore.List()
	if err != nil {
		return err
	}
	var access *guest.Access
	for _, item := range list {
		if item.ID() == id {
			copy := item
			access = &copy
			break
		}
	}
	if access == nil {
		return errors.New("This shared connection is no longer saved")
	}
	if access.AccountBound {
		acct := access.Account
		if acct == "" {
			if cur, _ := d.account.Current(); cur != nil {
				acct = cur.AccountID
			}
		}
		gone, err := d.boundShareGone(acct, access.ShareID())
		if err != nil {
			return err
		}
		if gone {
			return errShareGone
		}
	}
	identity, err := guest.ExistingIdentity(guest.IdentityPath(d.dir))
	if err != nil {
		return err
	}
	transport := guest.NewTransport(*access, identity, d.guestClock, d.guestStatements(), func(label string) { d.guestRelabeled(id, label) }, func(target, name string) { d.guestRebound(id, target, name) }, d.guestOrder(id, access.AgentTarget, access.AgentName))
	transport.SetFolderHandler(func(info guest.FolderInfo) { d.guestFolderUpdated(id, info, false) })
	ctx, cancel := context.WithCancel(context.Background())
	l := &link{id: "guest:" + id, grantID: id, shareLabel: access.MachineLabel, guest: transport, guestClient: engine.New(transport), guestPoll: make(chan struct{}, 1), guestCtx: ctx}
	l.access.Store(access)
	d.mu.Lock()
	prev := d.replaceLinkLocked(l, cancel)
	// A guest's Gram is every shared agent's at once (desk_guest_gram_hub.go),
	// installed with the link as start does the owner's: the owner's Gram
	// ends and the downloads become this connection's.
	x := detached{composer: d.gramSwap(nil, ""), cache: d.gramClaimCache(l.id)}
	hub := d.installGuestGram()
	d.mu.Unlock()
	d.retireDetached(prev, x)
	hub.sync()
	if !l.work.Go(func() {
		defer cancel()
		d.runGuest(ctx, l, identity.Fingerprint())
	}) {
		cancel()
		_ = l.guest.Close()
	}
	return nil
}

// ForgetGuestConnection lets go of a grant on this device. A bound one
// leaves the account's shares too (noteShare), so every device of the
// account lets it go.
func (d *Desk) ForgetGuestConnection(id string) error {
	list, err := d.guestStore.List()
	if err != nil {
		return err
	}
	var removedAccess *guest.Access
	if i := slices.IndexFunc(list, func(a guest.Access) bool { return a.ID() == id }); i >= 0 {
		cp := list[i]
		removedAccess = &cp
		if list[i].AccountBound {
			if err := d.noteShare(list[i], true); err != nil {
				return err
			}
			d.syncMachinesSoon()
		}
	}
	if err := d.removeGuestGrant(id); err != nil {
		return err
	}
	var pushClient *engine.Client
	d.mu.Lock()
	if d.link != nil && d.link.guest != nil && d.link.grantID == id {
		pushClient = d.link.guestClient
	}
	d.mu.Unlock()
	label := "the shared agent"
	if removedAccess != nil && removedAccess.MachineLabel != "" {
		label = removedAccess.MachineLabel
	}
	if pushClient != nil {
		d.unregisterMobilePush(pushClient, "guest:"+id, "", label)
	} else if removedAccess != nil {
		access := *removedAccess
		d.unregisterOfflineGuestShare(id, label, func(ctx context.Context) (*engine.Client, func(), error) {
			identity, err := guest.ExistingIdentity(guest.IdentityPath(d.dir))
			if err != nil {
				return nil, nil, err
			}
			tr := guest.NewTransport(access, identity, d.guestClock, d.guestStatements(), nil, nil, nil)
			return engine.New(tr), func() { _ = tr.Close() }, nil
		})
	}
	d.closeGuest(id)
	return nil
}

// closeGuest ends this device's use of a grant it let go: the connection,
// when it is the open one, and its Gram.
func (d *Desk) closeGuest(id string) {
	d.finishGuests([]detached{d.detachGuest(id)})
}

// detachGuest ends grant id's connection when it is the open one, as
// Disconnect ends it without waiting for its work: the half of closeGuest
// under d.mu, which a caller holding d.storeMu may take. finishGuests ends
// the rest once d.storeMu is free.
func (d *Desk) detachGuest(id string) detached {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.link != nil && d.link.guest != nil && d.link.grantID == id {
		return d.endLocked()
	}
	return detached{}
}

// finishGuests ends what detachGuest took out of use (xs), and brings the
// guest Gram to the grants still saved.
func (d *Desk) finishGuests(xs []detached) {
	if len(xs) == 0 {
		return
	}
	d.syncGuestGram()
	var retired []*link
	endedConn := false
	for _, x := range xs {
		retired = append(retired, x.stop()...)
		if x.link != nil {
			endedConn = true
			retired = append(retired, x.link)
		}
		x.remove()
	}
	if endedConn {
		d.closeSitesAndPages()
	}
	d.retireLinks(retired...)
}

// relayBusyMessage says that the relay refused this network's connects for now
// (guest.ErrRateLimited) and when the next try is.
func relayBusyMessage(wait time.Duration) string {
	return fmt.Sprintf("The relay is receiving too many connections from this network. Trying again in %d s.", int((wait+time.Second-1)/time.Second))
}

// guestAvailability is GuestConnection.Availability for a failed listing
// (App/GuestHomeView.swift 346-356).
func guestAvailability(err error) string {
	switch {
	case errors.Is(err, guest.ErrRevoked):
		return "lost"
	case errors.Is(err, guest.ErrHostOffline):
		return "offline"
	case errors.Is(err, guest.ErrRateLimited):
		return "reconnecting"
	}
	return ""
}

// guestStatusPoll is how often a guest lists the shared agent. Every guest
// request is its own relay connect, and the relay allows a network 30 a
// minute for this list, the chat's poll (src/chatPoll.ts) and Gram's
// (desk_gram.go) together: the list waits 15 s, and a send, an answer or a
// menu key asks again at once (pollGuestStatus).
const guestStatusPoll = 15 * time.Second

// guestStatusFastPoll is the wait while the agent on screen works, as often
// as its chat reads (src/chatPoll.ts CHAT_POLL_FAST_MS), so its page stops
// saying "Working" soon after the answer. Only on a host with multi_request:
// there a list is no relay connect of its own.
const guestStatusFastPoll = 3 * time.Second

// guestStatusWait is the wait after a list that l published.
func (d *Desk) guestStatusWait(l *link) time.Duration {
	d.mu.Lock()
	defer d.mu.Unlock()
	if v := d.interaction; v != nil && v.at.link == l && l.guest.Features().MultiRequest {
		for _, a := range l.agents {
			if a.PaneID == v.PaneID && a.AgentStatus == herdrapi.AgentStatusWorking {
				return guestStatusFastPoll
			}
		}
	}
	return guestStatusPoll
}

// pollGuestStatus has a guest's status poll list the agent now; nothing for
// the owner.
func (l *link) pollGuestStatus() {
	select {
	case l.guestPoll <- struct{}{}:
	default:
	}
}

type guestAgentMatch struct {
	agent        herdrapi.AgentInfo
	running      bool
	matched      bool
	isFolder     bool
	folder       *herdrapi.GuestFolderInfo
	agents       []herdrapi.AgentInfo
	runningSlice []bool
	hibernation  map[string]herdrapi.PaneHibernation
	overtaken    bool
	rev          uint64
}

// listGuestAgent fetches the shared guest's agent list while guarding against
// concurrent rebinds (bounded overtaken-revision retries) and performing one
// bounded fresh-admission confirmation when a non-empty list misses the cached
// target (e.g. a live rebind on a reused multi_request session). For dynamic
// folder shares (`herdr#870`), returns all live folder members and folder
// metadata directly. Callers own publication and menu interpretation.
func (d *Desk) listGuestAgent(ctx context.Context, l *link) (guestAgentMatch, error) {
	const maxOvertakenRetries = 3
	overtakenRetries := 0
	confirmedFresh := false
	forceFresh := false
	for {
		var callRev uint64
		callCtx := guest.WithCallRev(ctx, &callRev)
		if forceFresh {
			callCtx = guest.WithFreshSession(callCtx)
			forceFresh = false
		}
		result, running, folder, hibernation, err := l.guestClient.GuestAgentListWithExtras(callCtx)
		if err != nil {
			return guestAgentMatch{}, err
		}
		d.syncMobilePushIfNewClientAsync()
		d.mu.Lock()
		currentRev := l.guest.AgentRev()
		// Under d.mu with the rev: a rebind stores the target under it.
		access := l.access.Load()
		d.mu.Unlock()
		target := access.AgentTarget
		accessFolder := access.IsFolder()
		if folder != nil || accessFolder || l.guest.Features().Folder {
			return guestAgentMatch{
				isFolder:     true,
				folder:       folder,
				agents:       result.Agents,
				runningSlice: running,
				hibernation:  hibernation,
				rev:          callRev,
			}, nil
		}
		if callRev == 0 || callRev != currentRev {
			if overtakenRetries < maxOvertakenRetries {
				overtakenRetries++
				continue
			}
			return guestAgentMatch{overtaken: true, rev: callRev}, nil
		}
		for i, agent := range result.Agents {
			if agent.TerminalID == target || agent.PaneID == target {
				return guestAgentMatch{agent: agent, running: running[i], matched: true, hibernation: hibernation, rev: callRev}, nil
			}
		}
		if len(result.Agents) > 0 && !confirmedFresh {
			confirmedFresh = true
			forceFresh = true
			continue
		}
		return guestAgentMatch{rev: callRev}, nil
	}
}

// folderShareAgents is what a dynamic folder share's guest may see from one listing (`herdr#870`): the
// listed members and the pane_ids herdr reports paused, or nothing at all when the folder is deleted
// (by the reply or the saved share) or the reply carries no metadata for the shared folder. A folder
// listing is never read as a single-agent one, so an odd reply fails closed to an empty folder, not
// stale or extra rows.
func folderShareAgents(res guestAgentMatch, folderID string, savedDeleted bool) (agents []herdrapi.AgentInfo, paused []string, deleted bool) {
	if res.folder == nil || res.folder.ID != folderID {
		return nil, nil, savedDeleted
	}
	if res.folder.Deleted {
		return nil, nil, true
	}
	for i, a := range res.agents {
		if i < len(res.runningSlice) && !res.runningSlice[i] {
			paused = append(paused, a.PaneID)
		}
	}
	return res.agents, paused, false
}

func (d *Desk) runGuest(ctx context.Context, l *link, fingerprint string) {
	defer l.guest.Close()
	stop := context.AfterFunc(ctx, func() { _ = l.guest.Close() })
	defer stop()
	publishState := func(phase, message, availability string) {
		access := *l.access.Load()
		d.setState(ctx, ConnState{Phase: phase, Machine: access.MachineLabel, Message: message, Guest: &GuestConnection{Access: access, Features: l.guest.Features(), Fingerprint: fingerprint, Availability: availability}})
	}
	publishState("connecting", "", "")
	listed := false
	toolWatchStarted := false
	startToolWatch := func() {
		if toolWatchStarted {
			return
		}
		toolWatchStarted = true
		l.work.Go(func() { d.followGuestToolRequests(ctx, l) })
	}
	recheckRetries := 0
	for ctx.Err() == nil {
		wait := guestStatusPoll
		// Numbered before it is sent: a folder's members apply in the
		// order asked (folderRosterRequest).
		roster := d.guestGram.Load().beginFolderRoster(l.grantID)
		res, err := d.listGuestAgent(ctx, l)
		if ctx.Err() != nil {
			return
		}
		if errors.Is(err, guest.ErrRateLimited) {
			recheckRetries = 0
			// Not an error: the transport connects again when its backoff
			// ends, and the agent's page stays open meanwhile.
			wait = max(wait, l.guest.RateLimitedUntil().Sub(d.guestClock.Now()))
			phase := "connecting"
			if listed {
				phase = "connected"
			}
			publishState(phase, relayBusyMessage(wait), guestAvailability(err))
		} else if err != nil {
			recheckRetries = 0
			publishState("error", err.Error(), guestAvailability(err))
			if errors.Is(err, guest.ErrRevoked) {
				return
			}
		} else if res.overtaken {
			recheckRetries = 0
		} else if res.isFolder {
			recheckRetries = 0
			if res.folder != nil {
				d.guestFolderUpdated(l.grantID, guest.FolderInfo{ID: res.folder.ID, Name: res.folder.Name, Deleted: res.folder.Deleted}, true)
			}
			// The guest Gram of this grant is authorized for the members
			// this list gave: a changed set retires what it read before.
			roster.observe(folderGramMembers(l.access.Load().FolderID, res.agents, res.folder), res.folder)
			features := l.guest.Features()
			d.mu.Lock()
			if ctx.Err() != nil || d.link != l {
				d.mu.Unlock()
				return
			}
			access := *l.access.Load()
			agents, pausedPanes, deleted := folderShareAgents(res, access.FolderID, access.FolderDeleted)
			availability := ""
			if deleted {
				availability = "deleted"
			}
			listed = true
			l.agents = agents
			l.agentsRev = res.rev
			d.state = ConnState{
				Phase:   "connected",
				Machine: access.MachineLabel,
				Guest: &GuestConnection{
					Access:       access,
					Features:     features,
					Fingerprint:  fingerprint,
					Availability: availability,
					PausedPanes:  pausedPanes,
				},
			}
			l.hibernation = res.hibernation
			StateChanged.Broadcast(d.state)
			d.publishLocked(BoardUpdate{Board: herdr.BuildBoard(agents, herdr.View{Hibernation: res.hibernation}), ListedAt: time.Now().Format(time.RFC3339), MachineID: l.id})
			d.resolvePendingPushTap()
			startToolWatch()
		} else {
			features := l.guest.Features()
			d.mu.Lock()
			if ctx.Err() != nil || d.link != l {
				d.mu.Unlock()
				return
			}
			if res.rev == 0 || res.rev != l.guest.AgentRev() {
				// Overtaken between listGuestAgent returning and publication.
				d.mu.Unlock()
				if recheckRetries < 3 {
					recheckRetries++
					continue
				}
				recheckRetries = 0
			} else {
				recheckRetries = 0
				agents := make([]herdrapi.AgentInfo, 0, 1)
				// Paused while the shared agent is missing or not running
				// (App/GuestPaneView.swift:737-753).
				availability := "paused"
				if res.matched {
					agents = append(agents, res.agent)
					if res.running {
						availability = ""
					}
				}
				listed = true
				l.agents = agents
				l.agentsRev = res.rev
				l.hibernation = res.hibernation
				if len(agents) > 0 {
					l.setAccess(func(a *guest.Access) { a.AgentName = herdr.DisplayName(agents[0]) })
				}
				access := *l.access.Load()
				d.state = ConnState{Phase: "connected", Machine: access.MachineLabel, Guest: &GuestConnection{Access: access, Features: features, Fingerprint: fingerprint, Availability: availability}}
				StateChanged.Broadcast(d.state)
				d.publishLocked(BoardUpdate{Board: herdr.BuildBoard(agents, herdr.View{Hibernation: res.hibernation}), ListedAt: time.Now().Format(time.RFC3339), MachineID: l.id})
				d.resolvePendingPushTap()
				startToolWatch()
			}
		}
		if err == nil {
			wait = d.guestStatusWait(l)
		}
		select {
		case <-ctx.Done():
			return
		case <-l.guestPoll:
		case <-d.guestClock.After(wait):
		}
	}
}

// guestRelabeled keeps the machine name a hello reply gave share id (its
// owner may have renamed the machine, herdr #519), and when: saved with the
// share, so SHARED WITH YOU names the machine as its latest hello did, and
// on the share's open link, whose connection state names it (published at
// once when connected, else by the state the link's next list publishes),
// so the open page's header and the list show it.
func (d *Desk) guestRelabeled(id, label string) {
	if err := d.guestStore.Relabel(id, label, time.Now()); err != nil {
		log.Printf("guest relabel: %s: %v", id, err)
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	l := d.link
	if l == nil || l.guest == nil || l.grantID != id || l.guestCtx.Err() != nil || l.access.Load().MachineLabel == label {
		return
	}
	l.setAccess(func(a *guest.Access) { a.MachineLabel = label })
	l.shareLabel = label
	if s := d.state; s.Phase == "connected" && s.Guest != nil && s.Guest.Access.ID() == id {
		g := *s.Guest
		g.Access.MachineLabel, s.Machine, s.Guest = label, label, &g
		d.state = s
		StateChanged.Broadcast(s)
	}
}

// guestRebound keeps the shared agent's current target (and name, when valid)
// from a validated returning hello reply (herdr rebinds the grant when the
// owner recreates the agent's pane): persisted on the saved share if it still
// exists (never resurrecting a forgotten share), updated on the open link and
// combined guest Gram hub before agent.list matching runs, and published in
// ConnState when already connected. Transport hello validation and store write
// validation enforce target/name invariants; HelloOrder serializes concurrent
// calls per grant.
func (d *Desk) guestRebound(id, target, name string) {
	if err := d.guestStore.Rebind(id, target, name); err != nil {
		log.Printf("guest rebind: %s: %v", id, err)
	}
	h := d.guestGram.Load()
	var hubLink *link
	if h != nil {
		hubLink = h.link(id)
	}
	d.mu.Lock()
	rebind := func(a *guest.Access) {
		a.AgentTarget = target
		if name != "" {
			a.AgentName = name
		}
	}
	if hubLink != nil && hubLink.guestCtx.Err() == nil {
		hubLink.setAccess(rebind)
	}
	l := d.link
	if l != nil && l.guest != nil && l.grantID == id && l.guestCtx.Err() == nil {
		prev := l.access.Load()
		if prev.AgentTarget != target || (name != "" && prev.AgentName != name) {
			l.setAccess(rebind)
			access := l.access.Load()
			if s := d.state; s.Phase == "connected" && s.Guest != nil && s.Guest.Access.ID() == id {
				g := *s.Guest
				g.Access.AgentTarget = access.AgentTarget
				g.Access.AgentName = access.AgentName
				s.Guest = &g
				d.state = s
				StateChanged.Broadcast(s)
			}
		}
	}
	d.mu.Unlock()
	if h != nil {
		h.rebindGrant(id, target, name)
	}
}

// guestFolderUpdated keeps a dynamic folder share's live folder metadata
// (rename, deleted state) in sync across the open link, ConnState and, from
// an agent list (listed), the saved store (`herdr#870`). The list is the
// authority: a hello's metadata (not listed) can come from another session
// begun before the list was read, so it only seeds the link until the first
// list and is never saved (Accept and Open saved the folder admitted).
func (d *Desk) guestFolderUpdated(id string, info guest.FolderInfo, listed bool) {
	if listed {
		// Deferred first, so it runs after d.mu is released; lists come
		// one at a time (runGuest), so the store keeps their order.
		defer func() {
			if err := d.guestStore.UpdateFolder(id, info); err != nil {
				log.Printf("guest folder update: %s: %v", id, err)
			}
		}()
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	l := d.link
	if l == nil || l.guest == nil || l.grantID != id || l.guestCtx.Err() != nil || l.access.Load().FolderID != info.ID || (!listed && l.folderListed) {
		return
	}
	if listed {
		l.folderListed = true
	}
	prev := l.access.Load()
	nextName := strings.TrimSpace(info.Name)
	if nextName == "" {
		nextName = prev.DisplayTitle()
	}
	if nextName == "" {
		nextName = info.ID
	}
	changed := prev.FolderID != info.ID ||
		prev.FolderName != nextName ||
		prev.FolderDeleted != info.Deleted ||
		prev.AgentName != nextName ||
		prev.AgentTarget != ""
	if !changed {
		return
	}
	l.setAccess(func(a *guest.Access) {
		a.FolderID = info.ID
		a.FolderName = nextName
		a.FolderDeleted = info.Deleted
		a.AgentName = nextName
		a.AgentTarget = ""
	})
	if s := d.state; s.Phase == "connected" && s.Guest != nil && s.Guest.Access.ID() == id {
		g := *s.Guest
		g.Access = *l.access.Load()
		if info.Deleted {
			g.Availability = "deleted"
		} else if g.Availability == "deleted" {
			g.Availability = ""
		}
		s.Guest = &g
		d.state = s
		StateChanged.Broadcast(s)
	}
}

// GuestChat is what one fresh pong says about a shared agent's page: whether
// it offers Chat (the host's transcript capability) and whether the chat has
// the owner's up arrow. The arrow is the browser's owner link's alone, where
// the same pong says herdr records the browser's prompts as the owner's
// (src/web/desk.ts guestChatAvailable); a desktop guest's never has it.
type GuestChat struct {
	Available                  bool `json:"available"`
	OwnerOrigin                bool `json:"ownerOrigin"`
	TranscriptAgy              bool `json:"transcriptAgy,omitempty"`
	TranscriptClaude           bool `json:"transcriptClaude,omitempty"`
	TranscriptCodex            bool `json:"transcriptCodex,omitempty"`
	TopicTranscriptUnsupported bool `json:"topicTranscriptUnsupported,omitempty"`
	// TranscriptOwnerOrigin: an owner link's pong advertises
	// transcript_owner_origin (herdr #630, told to owner browsers, never to
	// guests), as AgentView.TranscriptOwnerOrigin; a desktop guest's never has it.
	TranscriptOwnerOrigin bool `json:"transcriptOwnerOrigin,omitempty"`
	TranscriptImages      bool `json:"transcriptImages,omitempty"`
	// TranscriptWebImages: the host fetches a reply's pictures from the web
	// (capabilities.transcript_web_images). Only browsers ask it to: this app
	// fetches them itself (Desk.ChatWebImage).
	TranscriptWebImages bool `json:"transcriptWebImages,omitempty"`
	GitmootMessageShow  bool `json:"gitmootMessageShow,omitempty"`
	AgentCommands       bool `json:"agentCommands,omitempty"`
	AgentSignin         bool `json:"agentSignin,omitempty"`
	PaneShowTool        bool `json:"paneShowTool,omitempty"`
	GuestTools          bool `json:"guestTools,omitempty"`
}

// GuestChatAvailable follows the authenticated host's transcript capability.
func (d *Desk) GuestChatAvailable(ctx context.Context, token string) (GuestChat, error) {
	v, err := d.agentView(token)
	if err != nil {
		return GuestChat{}, err
	}
	if !v.Guest {
		return GuestChat{}, errors.New("This is not a shared agent")
	}
	ctx, cancel := viewRequest(ctx, v.ctx)
	defer cancel()
	pong, err := v.client.Ping(ctx)
	caps := pong.Capabilities
	return GuestChat{
		Available:                  err == nil && caps != nil && caps.AgentTranscript,
		TranscriptAgy:              err == nil && caps != nil && caps.AgentTranscript && v.client.CachedTranscriptAgy(),
		TranscriptClaude:           err == nil && caps != nil && caps.AgentTranscript && v.client.CachedTranscriptClaude(),
		TranscriptCodex:            err == nil && caps != nil && caps.AgentTranscript && v.client.CachedTranscriptCodex(),
		TopicTranscriptUnsupported: err == nil && caps != nil && caps.AgentTopics && !caps.AgentTranscriptTopic,
		TranscriptImages:           err == nil && caps != nil && caps.AgentTranscript && v.client.CachedTranscriptImages(),
		PaneShowTool:               err == nil && v.client.CachedPaneShowTool(),
		GuestTools:                 err == nil && v.client.CachedGuestTools(),
	}, err
}

// followGuestToolRequests subscribes to pane.tool_requested and agent.files_changed
// on a guest link when the host advertises those capabilities and events_v2.
func (d *Desk) followGuestToolRequests(ctx context.Context, l *link) {
	if l.guestClient == nil {
		return
	}
	pong, err := l.guestClient.Ping(ctx)
	if err != nil || ctx.Err() != nil {
		return
	}
	if !herdrapi.CapabilityEventsV2.Supported(pong.Capabilities) {
		return
	}
	wantTools := l.guestClient.CachedPaneShowTool()
	wantFiles := l.guestClient.CachedAgentFiles()
	if !wantTools && !wantFiles {
		return
	}
	var subs []herdrapi.Subscription
	if wantTools {
		subs = append(subs, engine.PaneToolRequestedSubscription())
	}
	if wantFiles {
		subs = append(subs, engine.AgentFilesChangedSubscription())
	}
	opts := engine.SubscribeOptions{
		Subscriptions: subs,
		Silence:       live.DefaultTiming.Silence,
		Backoff:       live.DefaultTiming.Reconnect,
		NoList:        true,
	}
	_ = l.guestClient.Subscribe(ctx, opts, func(e engine.Event) {
		if e.Kind != engine.EventLine || e.Line == nil {
			return
		}
		if wantTools {
			if req := live.DecodeToolRequested(*e.Line); req != nil {
				d.mu.Lock()
				granted := ctx.Err() == nil && d.link == l && slices.ContainsFunc(l.agents, func(a herdrapi.AgentInfo) bool {
					return a.PaneID == req.PaneID
				})
				d.mu.Unlock()
				if granted {
					PaneToolRequestedEvent.Broadcast(paneToolRequested(l.id, "", req))
				}
				return
			}
		}
		if wantFiles {
			if ch := live.DecodeAgentFilesChanged(*e.Line); ch != nil {
				d.mu.Lock()
				granted := ctx.Err() == nil && d.link == l && slices.ContainsFunc(l.agents, func(a herdrapi.AgentInfo) bool {
					return a.PaneID == ch.PaneID
				})
				d.mu.Unlock()
				if granted {
					AgentFilesChangedEvent.Broadcast(AgentFilesChanged{
						MachineID: l.id,
						Session:   "",
						PaneID:    ch.PaneID,
						Revision:  ch.Revision,
					})
				}
			}
		}
	})
}

func (d *Desk) paneRecipient(v *interaction) (string, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if !d.currentLocked(v.at) || v.ctx.Err() != nil {
		return "", ErrSessionChanged
	}
	if v.at.link.guest != nil {
		if !v.at.link.guest.Features().Gram && (v.client == nil || !v.client.CachedGuestTools()) {
			return "", errors.New("The owner has not shared this agent's Gram or attachments")
		}
		// A single-agent share's gate takes only its agent's name; a
		// folder share's member is posted to by the terminal ID it was
		// opened on (viewTarget), while it is still listed, so a member
		// that has or takes the name, or a later agent in its pane, never
		// gets it.
		if v.folderMember {
			if v.memberTerminal != "" && slices.ContainsFunc(v.at.link.agents, func(a herdrapi.AgentInfo) bool { return a.TerminalID == v.memberTerminal }) {
				return v.memberTerminal, nil
			}
			return "", errors.New("The shared agent is not available for attachments")
		}
		for _, agent := range v.at.link.agents {
			if agent.PaneID == v.PaneID && agent.Name != nil && strings.TrimSpace(*agent.Name) != "" {
				return *agent.Name, nil
			}
		}
		return "", errors.New("The shared agent is not available for attachments")
	}
	if v.recipient == "" {
		return "", errors.New("choose a named agent to attach files")
	}
	return v.recipient, nil
}

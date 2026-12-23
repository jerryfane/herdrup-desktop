package main

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/egoist/mygo"
	"github.com/jerryfane/herdrup-desktop/internal/guest"
	"github.com/jerryfane/herdrup-desktop/internal/herdr"
	"github.com/jerryfane/herdrup-desktop/internal/herdrapi"
)

// Every share on a guest's machines live at once, as herdrup's
// SharedMachineHomeView keeps one polling GuestHomeView per share
// (App/SharedMachineHomeView.swift): the guest home names the shares it
// shows besides the open one (GuestRosterWatch), and each is listed on its
// combined guest Gram link (desk_guest_gram_hub.go), never the open share's,
// whose own poll (runGuest) feeds its page. Their listings are published
// together as GuestRosterChanged.

// GuestRosterShare is one background share's latest listing.
type GuestRosterShare struct {
	// ID is the grant's id (guest.Access.ID).
	ID string `json:"id"`
	// Phase is "loading" until the share is first listed, then "listed",
	// or "error" while it can't be (Message says why).
	Phase string `json:"phase"`
	// Availability is GuestConnection.Availability's: "offline", "lost",
	// "reconnecting" (the relay's 429; the last board stays), "paused" (a
	// single agent not running or not listed), "deleted" (a folder share's
	// folder), or "".
	Availability string `json:"availability,omitempty"`
	Message      string `json:"message,omitempty"`
	// Folder is a dynamic folder share (`herdr#870`), FolderName its
	// folder's name as last listed.
	Folder     bool   `json:"folder,omitempty"`
	FolderName string `json:"folderName,omitempty"`
	// Board is the share's agents as last listed: its one agent, or a
	// folder's members. Absent until the first listing.
	Board *herdr.Board `json:"board,omitempty"`
	// PausedPanes are the folder members herdr marks guest_running=false.
	PausedPanes []string `json:"pausedPanes,omitempty"`
	ListedAt    string   `json:"listedAt,omitempty"`
}

// GuestRosterSnapshot is every share the guest home watches, in the order
// it named them.
type GuestRosterSnapshot struct {
	Shares []GuestRosterShare `json:"shares"`
}

var GuestRosterChanged = mygo.NewEvent[GuestRosterSnapshot]("guest-roster:changed")

// guestRosterPoll is how often a background share is listed, twice the open
// share's wait (guestStatusPoll): every relay connect counts against the
// network's 30 a minute.
var guestRosterPoll = 30 * time.Second

// guestRosterWait is a background share's wait between listings. A host
// with multi_request reuses its session; on every other host each listing
// is a relay connect, so those shares space out by how many there are
// (singles): together at most about 6 connects a minute, beside the open
// share's 4 and Gram's 12 (guestGramPolls).
func guestRosterWait(multi bool, singles int) time.Duration {
	if multi {
		return guestRosterPoll
	}
	return max(guestRosterPoll, time.Duration(singles)*guestRosterPoll/3)
}

// rosterWatch is one background share's listing loop and what it found.
type rosterWatch struct {
	link     *link
	ctx      context.Context
	cancel   context.CancelFunc
	share    GuestRosterShare
	nextPoll time.Time
}

// rosterCached retains a share's last listing and next-poll deadline while the
// Agents list is hidden (tab switch or hidden window) so showing it again keeps
// the last rows and honours the poll cooldown.
type rosterCached struct {
	link     *link
	share    GuestRosterShare
	nextPoll time.Time
}

// GuestRosterWatch lists the named shares live while the guest home shows
// them (ids: grant ids; none stops every listing). A share this device
// doesn't hold, and the open share, are never listed here.
func (d *Desk) GuestRosterWatch(ids []string) {
	d.guestRosterMu.Lock()
	d.guestRosterWant = slices.Clone(ids)
	d.guestRosterMu.Unlock()
	if h := d.guestGram.Load(); h != nil {
		h.reconcileRoster()
	}
}

// GuestRosterState returns the watched shares' latest listings.
func (d *Desk) GuestRosterState() GuestRosterSnapshot {
	if h := d.guestGram.Load(); h != nil {
		return h.rosterSnapshot()
	}
	return GuestRosterSnapshot{Shares: []GuestRosterShare{}}
}

// reconcileRoster starts a listing for each wanted share the hub holds a
// link for, and ends the others'.
func (h *guestGramHub) reconcileRoster() {
	d := h.d
	d.guestRosterMu.Lock()
	want := slices.Clone(d.guestRosterWant)
	d.guestRosterMu.Unlock()
	var started []*rosterWatch
	h.mu.Lock()
	if h.ctx.Err() != nil {
		h.mu.Unlock()
		return
	}
	if h.liveShares == nil {
		h.liveShares = map[string]*rosterWatch{}
	}
	keep := map[string]bool{}
	order := make([]string, 0, len(want))
	for _, id := range want {
		l := h.links[id]
		if l == nil || keep[id] {
			continue
		}
		keep[id] = true
		order = append(order, id)
		if w := h.liveShares[id]; w != nil && w.link == l {
			continue
		}
		if old := h.liveShares[id]; old != nil {
			old.cancel()
		}
		access := l.access.Load()
		ctx, cancel := context.WithCancel(l.guestCtx)
		w := &rosterWatch{link: l, ctx: ctx, cancel: cancel, share: GuestRosterShare{ID: id, Phase: "loading", Folder: access.IsFolder()}}
		if access.IsFolder() {
			w.share.FolderName = access.DisplayTitle()
		}
		if cached, ok := h.rosterCache[id]; ok && cached.link == l {
			w.share = cached.share
			w.nextPoll = cached.nextPoll
		}
		h.liveShares[id] = w
		started = append(started, w)
	}
	for id, w := range h.liveShares {
		if !keep[id] {
			if h.links[id] == w.link {
				if h.rosterCache == nil {
					h.rosterCache = map[string]rosterCached{}
				}
				h.rosterCache[id] = rosterCached{link: w.link, share: w.share, nextPoll: w.nextPoll}
			}
			w.cancel()
			delete(h.liveShares, id)
		}
	}
	for id, cached := range h.rosterCache {
		if h.links[id] != cached.link {
			delete(h.rosterCache, id)
		}
	}
	h.liveOrder = order
	h.mu.Unlock()
	for _, w := range started {
		// Refused once Disconnect closed the link: nothing lists it.
		if !w.link.work.Go(func() { h.watchRoster(w) }) {
			w.cancel()
		}
	}
	h.publishRoster()
}

// watchRoster lists one background share until it is no longer watched,
// its grant goes, or its owner revokes it. While it is the open share,
// runGuest lists it instead.
func (h *guestGramHub) watchRoster(w *rosterWatch) {
	d := h.d
	defer w.cancel()
	h.mu.Lock()
	nextPoll := w.nextPoll
	h.mu.Unlock()
	if !nextPoll.IsZero() {
		if initialWait := nextPoll.Sub(d.guestClock.Now()); initialWait > 0 {
			select {
			case <-w.ctx.Done():
				return
			case <-d.guestClock.After(initialWait):
			}
		}
	}
	for w.ctx.Err() == nil {
		wait := h.rosterWait(w.link)
		if !d.foregroundGrant(w.link.grantID) {
			var stop bool
			if wait, stop = h.pollRoster(w, wait); stop {
				return
			}
			h.mu.Lock()
			if h.liveShares[w.link.grantID] == w {
				w.nextPoll = d.guestClock.Now().Add(wait)
			}
			h.mu.Unlock()
		}
		select {
		case <-w.ctx.Done():
			return
		case <-d.guestClock.After(wait):
		}
	}
}

// foregroundGrant reports whether grant id is the open share.
func (d *Desk) foregroundGrant(id string) bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.link != nil && d.link.guest != nil && d.link.grantID == id
}

// rosterWait is guestRosterWait for l among the watched shares.
func (h *guestGramHub) rosterWait(l *link) time.Duration {
	h.mu.Lock()
	singles := 0
	for _, w := range h.liveShares {
		if !w.link.guest.Features().MultiRequest {
			singles++
		}
	}
	h.mu.Unlock()
	return guestRosterWait(l.guest.Features().MultiRequest, singles)
}

// pollRoster lists w's share once and publishes what it found, returning
// the wait before the next listing (the relay's backoff after a 429) and
// whether to stop (the share was revoked or the watch ended). A folder's
// members also scope its Gram, as every reader of them does
// (beginFolderRoster).
func (h *guestGramHub) pollRoster(w *rosterWatch, wait time.Duration) (time.Duration, bool) {
	d, l, ctx := h.d, w.link, w.ctx
	var roster folderRosterRequest
	if l.access.Load().IsFolder() {
		roster = h.beginFolderRoster(l.grantID)
	}
	list, running, folder, hibernation, err := l.guestClient.GuestAgentListWithExtras(ctx)
	if ctx.Err() != nil {
		return wait, true
	}
	switch {
	case errors.Is(err, guest.ErrRateLimited):
		wait = max(wait, l.guest.RateLimitedUntil().Sub(d.guestClock.Now()))
		h.setRoster(w, func(s *GuestRosterShare) {
			s.Availability = guestAvailability(err)
			s.Message = fmt.Sprintf("The relay is receiving too many connections from this network. Trying again in %d s.", int((wait+time.Second-1)/time.Second))
		})
		return wait, false
	case err != nil:
		h.setRoster(w, func(s *GuestRosterShare) {
			s.Phase, s.Availability, s.Message = "error", guestAvailability(err), err.Error()
		})
		return wait, errors.Is(err, guest.ErrRevoked)
	}
	// Under d.mu, as a rebind (guestRebound) stores the target under it.
	d.mu.Lock()
	access := *l.access.Load()
	d.mu.Unlock()
	listed := GuestRosterShare{ID: l.grantID, Phase: "listed", ListedAt: time.Now().Format(time.RFC3339)}
	var agents []herdrapi.AgentInfo
	if access.IsFolder() || folder != nil {
		if access.IsFolder() {
			roster.observe(folderGramMembers(access.FolderID, list.Agents, folder), folder)
		}
		var deleted bool
		agents, listed.PausedPanes, deleted = folderShareAgents(guestAgentMatch{folder: folder, agents: list.Agents, runningSlice: running}, access.FolderID, access.FolderDeleted)
		listed.Folder, listed.FolderName = true, access.DisplayTitle()
		if folder != nil && folder.ID == access.FolderID && strings.TrimSpace(folder.Name) != "" {
			listed.FolderName = folder.Name
		}
		if deleted {
			listed.Availability = "deleted"
		}
	} else {
		// Paused while the shared agent is missing or not running, as the
		// open share's (runGuest).
		listed.Availability = "paused"
		for i, agent := range list.Agents {
			if agent.TerminalID == access.AgentTarget || agent.PaneID == access.AgentTarget {
				agents = []herdrapi.AgentInfo{agent}
				if i < len(running) && running[i] {
					listed.Availability = ""
				}
				break
			}
		}
	}
	board := herdr.BuildBoard(agents, herdr.View{Hibernation: hibernation})
	listed.Board = &board
	h.setRoster(w, func(s *GuestRosterShare) { *s = listed })
	return wait, false
}

// setRoster changes w's listing, while it is still watched, and publishes.
func (h *guestGramHub) setRoster(w *rosterWatch, change func(*GuestRosterShare)) {
	h.mu.Lock()
	current := h.liveShares[w.link.grantID] == w
	if current {
		change(&w.share)
	}
	h.mu.Unlock()
	if current {
		h.publishRoster()
	}
}

func (h *guestGramHub) rosterSnapshot() GuestRosterSnapshot {
	h.mu.Lock()
	defer h.mu.Unlock()
	s := GuestRosterSnapshot{Shares: make([]GuestRosterShare, 0, len(h.liveOrder))}
	for _, id := range h.liveOrder {
		if w := h.liveShares[id]; w != nil {
			s.Shares = append(s.Shares, w.share)
		}
	}
	return s
}

func (h *guestGramHub) publishRoster() {
	if h.d.guestGram.Load() != h {
		return
	}
	GuestRosterChanged.Broadcast(h.rosterSnapshot())
}

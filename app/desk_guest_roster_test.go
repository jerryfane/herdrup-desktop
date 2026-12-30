package main

import (
	"context"
	"encoding/json"
	"errors"
	"path/filepath"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/jerryfane/herdrup-desktop/internal/engine"
	"github.com/jerryfane/herdrup-desktop/internal/fakeherdr"
	"github.com/jerryfane/herdrup-desktop/internal/guest"
	"github.com/jerryfane/herdrup-desktop/internal/herdr"
)

// fastRoster lists background shares every 20 ms for the test.
func fastRoster(t *testing.T) {
	t.Helper()
	was := guestRosterPoll
	guestRosterPoll = 20 * time.Millisecond
	t.Cleanup(func() { guestRosterPoll = was })
}

func rosterShare(s GuestRosterSnapshot, id string) (GuestRosterShare, bool) {
	for _, share := range s.Shares {
		if share.ID == id {
			return share, true
		}
	}
	return GuestRosterShare{}, false
}

func rosterRows(b *herdr.Board) []herdr.Row {
	if b == nil {
		return nil
	}
	var rows []herdr.Row
	for _, s := range b.Sections {
		rows = append(rows, s.Rows...)
	}
	return append(rows, b.Archived...)
}

// grantIDs is each saved share's grant id by its agent.
func grantIDs(t *testing.T, d *Desk) map[string]string {
	t.Helper()
	list, err := d.guestStore.List()
	if err != nil {
		t.Fatal(err)
	}
	ids := map[string]string{}
	for _, a := range list {
		ids[a.AgentName] = a.ID()
	}
	return ids
}

func relayOf(fx *fakeherdr.GuestShares, agent string) *fakeherdr.GuestRelay {
	for _, g := range fx.Grants {
		if g.Agent == agent {
			return g.Relay
		}
	}
	return nil
}

// Waits until the hub's own first listing of every share (discoverGram) is
// done, so the connects a test counts are the roster's.
func waitGramDiscovered(t *testing.T, d *Desk, n int) {
	t.Helper()
	waitFor(t, "every share discovered", func() bool {
		ready := 0
		for _, g := range d.GuestGramState().Grants {
			if g.Grant.Ready {
				ready++
			}
		}
		return ready == n
	})
}

// herdrup's SharedMachineHomeView: every share on a shared machine is live at
// once. The guest home's background shares are listed together, each on its
// own link, beside the open one (which only its own poll lists), and keep
// being listed while shown; hidden, they stop.
func TestGuestRosterListsEveryShownShareLiveAndStopsWhenHidden(t *testing.T) {
	fastRoster(t)
	d, fx, market := guestGramFixtureOf(t, "market|Jerry|hetzner|;noted|Jerry|hetzner|;gw|Jerry|hetzner|;ledger|Alex|lab-box|")
	waitGramDiscovered(t, d, 4)
	ids := grantIDs(t, d)
	background := []string{"noted", "gw", "ledger"}
	d.GuestRosterWatch([]string{ids["noted"], ids["gw"], market, ids["ledger"]})
	waitFor(t, "the three background shares listed", func() bool {
		s := d.GuestRosterState()
		for _, agent := range background {
			share, ok := rosterShare(s, ids[agent])
			rows := rosterRows(share.Board)
			if !ok || share.Phase != "listed" || share.Availability != "" || len(rows) != 1 || rows[0].Name != agent || rows[0].Badge != "working" {
				return false
			}
		}
		return true
	})
	if got := d.GuestRosterState().Shares; len(got) != 4 || got[0].ID != ids["noted"] || got[3].ID != ids["ledger"] {
		t.Fatalf("shares not in the order asked: %+v", got)
	}
	// The open share is runGuest's to list: the roster never lists it.
	if open, _ := rosterShare(d.GuestRosterState(), market); open.Phase != "loading" || open.Board != nil {
		t.Fatalf("the open share was listed in the background: %+v", open)
	}
	// Live: each background share is listed again and again while shown.
	before := map[string]int{}
	for _, agent := range background {
		before[agent] = len(relayOf(fx, agent).Connects())
	}
	waitFor(t, "every background share listed again", func() bool {
		for _, agent := range background {
			if len(relayOf(fx, agent).Connects()) < before[agent]+2 {
				return false
			}
		}
		return true
	})

	d.GuestRosterWatch(nil)
	if s := d.GuestRosterState(); len(s.Shares) != 0 {
		t.Fatalf("hidden, the roster still has %+v", s.Shares)
	}
	// Any listing in flight as it was hidden ends; then none follows.
	time.Sleep(5 * guestRosterPoll)
	for _, agent := range background {
		before[agent] = len(relayOf(fx, agent).Connects())
	}
	time.Sleep(10 * guestRosterPoll)
	for _, agent := range background {
		if n := len(relayOf(fx, agent).Connects()); n != before[agent] {
			t.Fatalf("%s: %d relay connects after the guest home was hidden", agent, n-before[agent])
		}
	}
}

// countingClock is the wall clock, counting the short waits asked of it: the
// roster's, at 20 ms (fastRoster); every other guest wait is seconds.
type countingClock struct {
	mu    sync.Mutex
	short int
}

func (c *countingClock) Now() time.Time { return time.Now() }

func (c *countingClock) After(d time.Duration) <-chan time.Time {
	if d < time.Second {
		c.mu.Lock()
		c.short++
		c.mu.Unlock()
	}
	return time.After(d)
}

func (c *countingClock) shortWaits() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.short
}

// The relay's 429 is no storm: the background share keeps its last listing,
// says it is reconnecting, and waits out the relay's backoff before it lists
// again.
func TestGuestRosterBacksOffWhileTheRelayRateLimits(t *testing.T) {
	fastRoster(t)
	clock := &countingClock{}
	d, fx, _ := guestGramFixtureOf(t, "market|Jerry|hetzner|;noted|Jerry|hetzner|", func(d *Desk) { d.guestClock = clock })
	waitGramDiscovered(t, d, 2)
	noted := grantIDs(t, d)["noted"]
	relay := relayOf(fx, "noted")
	// One more connect this minute: the roster's first listing; the next is refused.
	relay.LimitConnects(len(relay.Connects()) + 1)
	d.GuestRosterWatch([]string{noted})
	waitFor(t, "noted reconnecting after the relay's 429", func() bool {
		share, _ := rosterShare(d.GuestRosterState(), noted)
		return share.Availability == "reconnecting"
	})
	share, _ := rosterShare(d.GuestRosterState(), noted)
	if share.Phase != "listed" || len(rosterRows(share.Board)) != 1 || share.Message == "" {
		t.Fatalf("the rate-limited share lost its listing: %+v", share)
	}
	waits := clock.shortWaits()
	time.Sleep(15 * guestRosterPoll)
	if n := clock.shortWaits() - waits; n != 0 {
		t.Fatalf("the roster polled %d more times during the relay's backoff", n)
	}
	refused := 0
	for _, c := range relay.Connects() {
		if c.Refused {
			refused++
		}
	}
	if refused != 1 {
		t.Fatalf("%d refused connects, want 1", refused)
	}
}

// rosterHost answers a folder share's guest agent.list: its members (raw,
// guest_running included) and the folder's metadata, or err.
type rosterHost struct {
	mu      sync.Mutex
	members []map[string]any
	folder  map[string]any
	err     error
}

func (r *rosterHost) set(folder map[string]any, members ...map[string]any) {
	r.mu.Lock()
	r.folder, r.members = folder, members
	r.mu.Unlock()
}

func (r *rosterHost) Call(_ context.Context, method string, _, result any) error {
	if method != "agent.list" {
		return errors.New("unexpected " + method)
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.err != nil {
		return r.err
	}
	b, _ := json.Marshal(map[string]any{"type": "agent_list", "agents": r.members, "folder": r.folder})
	return json.Unmarshal(b, result)
}

func (r *rosterHost) OpenStream(context.Context, string, any) (engine.Stream, error) {
	return nil, errors.New("no streams")
}

func (r *rosterHost) Done() <-chan struct{} { return nil }

// rosterHub is a combined guest hub holding one saved folder share, g1,
// whose agent list host answers.
func rosterHub(t *testing.T, host *rosterHost) (*Desk, *guestGramHub) {
	t.Helper()
	d := newDesk(t.TempDir())
	identity, err := guest.LoadIdentity(filepath.Join(t.TempDir(), "identity"))
	if err != nil {
		t.Fatal(err)
	}
	access := guest.Access{GuestID: "g1", AgentName: "AI Bros", FolderID: "fld_ai", FolderName: "AI Bros", MachineLabel: "hetzner", OwnerName: "Jerry"}
	transport := guest.NewTransport(access, identity, d.guestClock, nil, nil, nil, guest.NewHelloOrder("", ""))
	t.Cleanup(func() { _ = transport.Close() })
	hubCtx, stop := context.WithCancel(context.Background())
	ctx, cancel := context.WithCancel(hubCtx)
	l := &link{id: "guest-gram:g1", grantID: "g1", guest: transport, guestClient: engine.New(host), guestCtx: ctx, cancelGram: cancel}
	l.access.Store(&access)
	h := &guestGramHub{d: d, ctx: hubCtx, cancel: stop, links: map[string]*link{"g1": l}, grants: map[string]GuestGramGrant{"g1": {ID: "g1", Folder: true}},
		snaps: map[string]GramSnapshot{}, rosterSent: map[string]uint64{}, rosterApplied: map[string]uint64{}, liveShares: map[string]*rosterWatch{}}
	d.guestGram.Store(h)
	t.Cleanup(func() {
		stop()
		l.work.Seal()
		l.work.Wait(time.Second)
	})
	return d, h
}

func member(terminal, pane, name, status string, running bool) map[string]any {
	return map[string]any{"terminal_id": terminal, "pane_id": pane, "name": name, "agent": "omp", "agent_status": status, "guest_running": running}
}

// A background folder share publishes its members live (status, paused
// ones, the folder's name), follows them as they change, and scopes its Gram
// by them; revoked, it says so and stops.
func TestGuestRosterPublishesAFolderSharesMembersLive(t *testing.T) {
	fastRoster(t)
	host := &rosterHost{}
	folder := map[string]any{"id": "fld_ai", "name": "AI Bros", "deleted": false}
	host.set(folder, member("t-a", "w1:p1", "alpha", "blocked", true), member("t-b", "w1:p2", "beta", "idle", false))
	d, h := rosterHub(t, host)
	d.GuestRosterWatch([]string{"g1"})
	waitFor(t, "the folder's two members", func() bool {
		share, _ := rosterShare(d.GuestRosterState(), "g1")
		return len(rosterRows(share.Board)) == 2
	})
	share, _ := rosterShare(d.GuestRosterState(), "g1")
	rows := rosterRows(share.Board)
	names := []string{rows[0].Name, rows[1].Name}
	slices.Sort(names)
	if !share.Folder || share.FolderName != "AI Bros" || share.Phase != "listed" || !slices.Equal(names, []string{"alpha", "beta"}) || !slices.Equal(share.PausedPanes, []string{"w1:p2"}) {
		t.Fatalf("folder share %+v rows %+v", share, rows)
	}
	for _, r := range rows {
		if r.Name == "alpha" && r.Badge != "waiting" {
			t.Fatalf("alpha's badge %q, want waiting", r.Badge)
		}
	}
	h.mu.Lock()
	members := h.grants["g1"].Members
	h.mu.Unlock()
	if len(members) != 2 {
		t.Fatalf("the folder's Gram scope: %+v", members)
	}

	// Renamed, and beta left: the next listing shows it.
	host.set(map[string]any{"id": "fld_ai", "name": "AI Bros 2", "deleted": false}, member("t-a", "w1:p1", "alpha", "working", true))
	waitFor(t, "beta gone and the folder renamed", func() bool {
		share, _ := rosterShare(d.GuestRosterState(), "g1")
		rows := rosterRows(share.Board)
		return share.FolderName == "AI Bros 2" && len(rows) == 1 && rows[0].Name == "alpha" && rows[0].Badge == "working"
	})

	host.mu.Lock()
	host.err = guest.ErrRevoked
	host.mu.Unlock()
	waitFor(t, "the revoked share marked lost", func() bool {
		share, _ := rosterShare(d.GuestRosterState(), "g1")
		return share.Phase == "error" && share.Availability == "lost"
	})
}

func TestGuestRosterRetainsLastListingAndCooldownAcrossHideShow(t *testing.T) {
	was := guestRosterPoll
	guestRosterPoll = 5 * time.Second
	t.Cleanup(func() { guestRosterPoll = was })

	d, fx, _ := guestGramFixtureOf(t, "market|Jerry|hetzner|;noted|Jerry|hetzner|")
	waitGramDiscovered(t, d, 2)
	ids := grantIDs(t, d)

	d.GuestRosterWatch([]string{ids["noted"]})
	waitFor(t, "noted listed", func() bool {
		share, ok := rosterShare(d.GuestRosterState(), ids["noted"])
		return ok && share.Phase == "listed" && len(rosterRows(share.Board)) == 1
	})
	connectsBefore := len(relayOf(fx, "noted").Connects())

	// Hide the Agents list (tab switch or window hide), then show it again right away.
	d.GuestRosterWatch(nil)
	d.GuestRosterWatch([]string{ids["noted"]})

	share, ok := rosterShare(d.GuestRosterState(), ids["noted"])
	if !ok || share.Phase != "listed" || len(rosterRows(share.Board)) != 1 {
		t.Fatalf("re-showing Agents list wiped last listing: %+v", share)
	}
	time.Sleep(100 * time.Millisecond)
	if got := len(relayOf(fx, "noted").Connects()); got != connectsBefore {
		t.Fatalf("re-showing Agents list re-connected within cooldown: connects %d -> %d", connectsBefore, got)
	}
}

// The owner recreates a background share's agent in a new terminal while the
// share's multi_request session is parked: herdr lists the new terminal on
// that session without a new hello. The roster lists the running agent, never
// as paused, instead of missing it until the session is too old to reuse.
func TestGuestRosterFollowsALiveRebindOnAReusedSession(t *testing.T) {
	fastRoster(t)
	relay, err := fakeherdr.NewGuestRelay()
	if err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	term, pane := "term_old", "w1:p1"
	relay.TerminalID, relay.AgentName = term, "docs"
	relay.OwnerName, relay.MachineLabel, relay.GuestName = "Jerry", "studio", "visitor"
	relay.MultiRequest = true
	relay.Handle = func(method string, _ json.RawMessage) (any, *fakeherdr.APIError) {
		if method != "agent.list" {
			return map[string]any{"type": "ok"}, nil
		}
		mu.Lock()
		defer mu.Unlock()
		return map[string]any{"type": "agent_list", "agents": []any{
			map[string]any{"terminal_id": term, "pane_id": pane, "name": "docs", "agent": "omp", "agent_status": "working"},
		}}, nil
	}
	base, err := relay.Listen("127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = relay.Close() })
	d, _, _ := guestGramFixtureOf(t, "market|Jerry|hetzner|")
	access, err := d.AcceptGuestInvitation(context.Background(), relay.InviteLink(base, time.Now().Add(time.Hour)), "device")
	if err != nil {
		t.Fatal(err)
	}
	id := access.ID()
	listedOn := func(want string) func() bool {
		return func() bool {
			share, _ := rosterShare(d.GuestRosterState(), id)
			if share.Availability == "paused" {
				t.Fatalf("the running agent was listed as paused: %+v", share)
			}
			rows := rosterRows(share.Board)
			return share.Phase == "listed" && len(rows) == 1 && rows[0].ID == want
		}
	}
	d.GuestRosterWatch([]string{id})
	waitFor(t, "the agent listed in its first terminal", listedOn("w1:p1"))

	mu.Lock()
	term, pane = "term_new", "w1:p9"
	relay.SetAgent("term_new", "docs")
	mu.Unlock()
	waitFor(t, "the agent listed in its new terminal", listedOn("w1:p9"))
}

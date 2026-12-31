package main

import (
	"encoding/json"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jerryfane/herdrup-desktop/internal/fakeherdr"
	"github.com/jerryfane/herdrup-desktop/internal/guest"
	"github.com/jerryfane/herdrup-desktop/internal/herdrapi"
)

// The guest's status poll says the shared agent is paused when the host
// lists it with guest_running false or not at all, and running again when it
// is back (App/GuestPaneView.swift:737-753); a host older than guest_running
// leaves it out, which is running (Wire.swift:360-361).
func TestGuestStatusPollFollowsPausedShare(t *testing.T) {
	for _, older := range []bool{true, false} {
		owner := &guestOwnerHost{status: "working", seq: 1}
		var gone atomic.Bool
		relay, err := fakeherdr.NewGuestRelay()
		if err != nil {
			t.Fatal(err)
		}
		relay.NoGuestRunning = older
		relay.Handle = func(method string, raw json.RawMessage) (any, *fakeherdr.APIError) {
			if method == "agent.list" && gone.Load() {
				return map[string]any{"type": "agent_list", "agents": []any{}}, nil
			}
			return owner.handle(method, raw)
		}
		d, _ := openGuestAgent(t, relay, guest.SystemClock)
		expect := func(what, want string) {
			t.Helper()
			d.mu.Lock()
			l := d.link
			d.mu.Unlock()
			l.pollGuestStatus()
			waitFor(t, what, func() bool {
				s := d.State()
				return s.Phase == "connected" && s.Guest != nil && s.Guest.Availability == want
			})
		}
		if older {
			expect("an older host's agent to count as running", "")
			continue
		}
		expect("the running agent", "")
		relay.Pause(true)
		expect("guest_running false to pause", "paused")
		relay.Pause(false)
		expect("guest_running true to resume", "")
		gone.Store(true)
		expect("a missing agent to pause", "paused")
		gone.Store(false)
		expect("the agent listed again to resume", "")
	}
}

// fastPollClock lets the fast status wait pass at once and every other wait take its time.
type fastPollClock struct{ guest.Clock }

func (c fastPollClock) After(d time.Duration) <-chan time.Time {
	if d == guestStatusFastPoll {
		d = 10 * time.Millisecond
	}
	return c.Clock.After(d)
}

// While the agent on screen works, its status is asked again as often as its chat reads, so the
// page does not say "Working" for 15 s after the answer; only where a list is no relay connect.
func TestGuestStatusPollIsFastWhileTheOpenAgentWorks(t *testing.T) {
	for _, multi := range []bool{true, false} {
		owner := &guestOwnerHost{status: "working", seq: 1}
		relay, err := fakeherdr.NewGuestRelay()
		if err != nil {
			t.Fatal(err)
		}
		relay.MultiRequest = multi
		relay.Handle = owner.handle
		d, _ := openGuestAgent(t, relay, fastPollClock{guest.SystemClock})
		d.mu.Lock()
		l := d.link
		d.mu.Unlock()
		want := guestStatusPoll
		if multi {
			want = guestStatusFastPoll
		}
		if got := d.guestStatusWait(l); got != want {
			t.Fatalf("multi_request %v: a working agent's wait is %v, want %v", multi, got, want)
		}
		if !multi {
			continue
		}
		l.pollGuestStatus() // the wait before the page opened is still the slow one
		time.Sleep(200 * time.Millisecond)
		owner.mu.Lock()
		owner.status, owner.seq = "idle", 2
		owner.mu.Unlock()
		waitFor(t, "the finished agent without another kick", func() bool {
			d.mu.Lock()
			defer d.mu.Unlock()
			return len(l.agents) == 1 && l.agents[0].AgentStatus == herdrapi.AgentStatusIdle
		})
		if got := d.guestStatusWait(l); got != guestStatusPoll {
			t.Fatalf("an idle agent's wait is %v", got)
		}
	}
}

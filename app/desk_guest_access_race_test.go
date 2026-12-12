package main

import (
	"context"
	"strconv"
	"testing"

	"github.com/jerryfane/herdrup-desktop/internal/engine"
	"github.com/jerryfane/herdrup-desktop/internal/guest"
)

// Run under -race (CI does). A returning hello rebinds the share
// (guestRebound) on the combined guest Gram's link while that link's Gram
// poll asks whether the share is a folder's (refreshFolderMembers), which
// holds no Desk.mu. The reader never synchronizes with the writer, so on code
// that changes the link's Access in place any rebind and any read are
// unordered, whatever the timing: the race detector reports the pair.
func TestGuestReboundRacesHubAccessReadsSafely(t *testing.T) {
	const rounds = 2000
	d := newDesk(t.TempDir())
	access := guest.Access{GuestID: "g", AgentTarget: "term_0", AgentName: "alpha"}
	id := access.ID()
	l := &link{id: "guest-gram:" + id, grantID: id, guestClient: engine.New(&folderRoster{}), guestCtx: context.Background()}
	l.access.Store(&access)
	h := &guestGramHub{d: d, links: map[string]*link{id: l}}
	d.guestGram.Store(h)
	done := make(chan struct{})
	go func() {
		defer close(done)
		for i := range rounds {
			n := strconv.Itoa(i + 1)
			d.guestRebound(id, "term_"+n, "alpha"+n)
		}
	}()
	ctx := context.Background()
	for range rounds {
		h.refreshFolderMembers(ctx, l)
	}
	<-done
	if got := l.access.Load(); got.AgentTarget != "term_"+strconv.Itoa(rounds) || got.AgentName != "alpha"+strconv.Itoa(rounds) {
		t.Fatalf("hub link access after rebinds = %q / %q, want the last rebind", got.AgentTarget, got.AgentName)
	}
}

package main

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jerryfane/herdrup-desktop/internal/fakeherdr"
	"github.com/jerryfane/herdrup-desktop/internal/guest"
	"github.com/jerryfane/herdrup-desktop/internal/herdrapi"
)

// guestOwnerHost is the owner's herdr behind a fake guest relay: one omp
// agent waiting on a select menu until a committing key or an answer moves
// it on, as detection would.
type guestOwnerHost struct {
	mu      sync.Mutex
	status  string
	seq     int
	answers []map[string]any
	keys    [][]string
	// lagging: after a committing key detection has not caught up, so the
	// agent still lists as blocked at the same sequence, and the relay's gate
	// refuses further keys until state_change_seq moves (herdr #352 guest_gate).
	lagging bool
	// prompt is the blocked agent input_prompt_kind; empty lists select.
	prompt string
}

func (h *guestOwnerHost) handle(method string, raw json.RawMessage) (any, *fakeherdr.APIError) {
	h.mu.Lock()
	defer h.mu.Unlock()
	agent := map[string]any{"terminal_id": "t2", "pane_id": "w1:p2", "name": "docs", "agent": "omp", "agent_status": h.status, "state_change_seq": h.seq}
	if h.status == "blocked" {
		kind := h.prompt
		if kind == "" {
			kind = "select"
		}
		agent["input_pending"], agent["input_prompt_kind"] = true, kind
	}
	switch method {
	case "agent.list":
		return map[string]any{"type": "agent_list", "agents": []any{agent}}, nil
	case "agent.answer":
		var p map[string]any
		_ = json.Unmarshal(raw, &p)
		h.answers = append(h.answers, p)
		return map[string]any{"type": "agent_answer", "status": "answered"}, nil
	case "agent.answer_form":
		var p map[string]any
		_ = json.Unmarshal(raw, &p)
		h.answers = append(h.answers, p)
		return map[string]any{"type": "ask_form_answered", "status": "answered", "answers": []any{map[string]any{"name": "where", "question": "Where to build", "answer": "Apex"}}}, nil
	case "agent.dismiss_ask":
		var p map[string]any
		_ = json.Unmarshal(raw, &p)
		h.answers = append(h.answers, p)
		if p["ask_id"] != "q1" {
			return nil, &fakeherdr.APIError{Code: "ask_mismatch", Message: "Another question is pending now"}
		}
		return map[string]any{"type": "ask_dismissed", "dismissed": true}, nil
	case "pane.send_keys":
		var p struct {
			PaneID string   `json:"pane_id"`
			Keys   []string `json:"keys"`
		}
		_ = json.Unmarshal(raw, &p)
		if p.PaneID != "w1:p2" {
			return nil, &fakeherdr.APIError{Code: "pane_not_found", Message: p.PaneID}
		}
		h.keys = append(h.keys, p.Keys)
		if p.Keys[len(p.Keys)-1] == "enter" && !h.lagging {
			h.status, h.seq = "working", h.seq+1
		}
		return map[string]any{"type": "ok"}, nil
	case "agent.transcript":
		page := map[string]any{"type": "agent_transcript", "agent": "omp", "pane_id": "w1:p2", "session_id": "s1", "after": "c1", "entries": []any{}}
		if h.status == "working" {
			page["working"] = map[string]any{"intent": "Reading"}
		}
		return page, nil
	}
	return nil, &fakeherdr.APIError{Code: "unknown_method", Message: method}
}

func (h *guestOwnerHost) sent() ([]map[string]any, [][]string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.answers, h.keys
}

// openGuestAgent redeems the relay's invitation, connects the share and
// opens its agent page, as a guest does from the invite link; clock times
// the guest's status poll and relay backoff.
func openGuestAgent(t *testing.T, relay *fakeherdr.GuestRelay, clock guest.Clock) (*Desk, AgentView) {
	t.Helper()
	relay.TerminalID, relay.AgentName = "t2", "docs"
	relay.OwnerName, relay.MachineLabel, relay.GuestName = "Jerry", "studio", "visitor"
	base, err := relay.Listen("127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = relay.Close() })
	d := newDesk(t.TempDir())
	d.guestClock = clock
	t.Cleanup(d.Disconnect)
	access, err := d.AcceptGuestInvitation(context.Background(), relay.InviteLink(base, time.Now().Add(time.Hour)), "device")
	if err != nil {
		t.Fatal(err)
	}
	if err := d.ConnectGuest(access.ID()); err != nil {
		t.Fatal(err)
	}
	var view AgentView
	waitFor(t, "the shared agent's page", func() bool {
		view, err = d.OpenAgentView(AgentTarget{MachineID: "guest:" + access.ID(), PaneID: "w1:p2"}, "guest-view")
		return err == nil
	})
	if !view.Guest || view.GuestOwner != "Jerry" {
		t.Fatalf("guest view %+v", view)
	}
	return d, view
}

// A guest answers as the owner does (herdrup f2df68b ChatView.swift
// canAnswer, GuestPaneView.swift sendMenuKey): the chat's answer and the
// menu keys go through the guest link to the granted agent, in order.
func TestGuestAnswersAndMenuKeysGoThroughTheGuestLink(t *testing.T) {
	owner := &guestOwnerHost{status: "blocked", seq: 4}
	relay, err := fakeherdr.NewGuestRelay()
	if err != nil {
		t.Fatal(err)
	}
	relay.Handle = owner.handle
	d, view := openGuestAgent(t, relay, guest.SystemClock)
	ctx := context.Background()

	reply, err := d.ChatAnswer(ctx, view.Token, "q1", "Yes")
	if err != nil || reply.Status != "answered" || reply.Code != "" || reply.OwnerAnswers {
		t.Fatalf("guest answer: %+v, %v", reply, err)
	}
	for _, key := range []string{"Down", "Enter"} {
		if _, err := d.GuestMenuKey(ctx, view.Token, key); err != nil {
			t.Fatalf("menu key %s: %v", key, err)
		}
	}
	answers, keys := owner.sent()
	if want := []map[string]any{{"target": "w1:p2", "ask_id": "q1", "option": "Yes"}}; !reflect.DeepEqual(answers, want) {
		t.Errorf("owner's herdr got answers %v, want %v", answers, want)
	}
	if want := [][]string{{"down"}, {"enter"}}; !reflect.DeepEqual(keys, want) {
		t.Errorf("owner's herdr got keys %v, want %v", keys, want)
	}

	// Enter chose and the agent moved on: herdr refuses the next key, and
	// that refusal is the race it looks like, not an older host.
	if _, err := d.GuestMenuKey(ctx, view.Token, "Down"); err != nil {
		t.Fatalf("key after the menu closed: %v", err)
	}
	// Only the bar's keys leave the page; nothing types text.
	if _, err := d.GuestMenuKey(ctx, view.Token, "a"); err == nil {
		t.Error("a text key was sent as a menu key")
	}
	if _, keys := owner.sent(); len(keys) != 2 {
		t.Errorf("refused keys reached the pane: %v", keys)
	}
}

// A guest answers an omp HTML form as it answers a question: agent.answer_form
// goes through the guest link with the guest's values, and the owner's
// herdr's answers come back.
func TestGuestFormAnswerGoesThroughTheGuestLink(t *testing.T) {
	owner := &guestOwnerHost{status: "blocked", seq: 4}
	relay, err := fakeherdr.NewGuestRelay()
	if err != nil {
		t.Fatal(err)
	}
	relay.Handle = owner.handle
	d, view := openGuestAgent(t, relay, guest.SystemClock)
	if !view.AskForm {
		t.Fatalf("a guest's page must leave forms to form_answerable: %+v", view)
	}
	reply, err := d.ChatAnswerForm(context.Background(), view.Token, "q1", map[string]herdrapi.AskFormValue{"where": {Options: []string{"apex"}}})
	if err != nil || reply.Status != "answered" || len(reply.Answers) != 1 || reply.Answers[0].Answer != "Apex" || reply.OwnerAnswers {
		t.Fatalf("guest form answer: %+v, %v", reply, err)
	}
	answers, _ := owner.sent()
	want := []map[string]any{{"target": "w1:p2", "ask_id": "q1", "values": map[string]any{"where": map[string]any{"options": []any{"apex"}}}}}
	if !reflect.DeepEqual(answers, want) {
		t.Errorf("owner's herdr got %v, want %v", answers, want)
	}
}

// A guest dismisses where it may answer (herdr #484): straight to the relay,
// past the gate's pong (which lists no ask_dismiss), and herdr's refusal
// comes back as its code for the page to word.
func TestGuestDismissGoesThroughTheGuestLink(t *testing.T) {
	owner := &guestOwnerHost{status: "blocked", seq: 4}
	relay, err := fakeherdr.NewGuestRelay()
	if err != nil {
		t.Fatal(err)
	}
	relay.Handle = owner.handle
	d, view := openGuestAgent(t, relay, guest.SystemClock)
	ctx := context.Background()
	if reply, err := d.ChatDismissAsk(ctx, view.Token, "q1"); err != nil || !reply.Dismissed || reply.Code != "" {
		t.Fatalf("guest dismiss: %+v, %v", reply, err)
	}
	if reply, err := d.ChatDismissAsk(ctx, view.Token, "q0"); err != nil || reply.Dismissed || reply.Code != "ask_mismatch" {
		t.Fatalf("dismiss of a replaced ask: %+v, %v", reply, err)
	}
	answers, _ := owner.sent()
	want := []map[string]any{{"target": "w1:p2", "ask_id": "q1"}, {"target": "w1:p2", "ask_id": "q0"}}
	if !reflect.DeepEqual(answers, want) {
		t.Errorf("owner's herdr got %v, want %v", answers, want)
	}
	// A host that keeps answers for the owner keeps dismissing for them too.
	relay.OwnerOnlyAnswers = true
	if reply, err := d.ChatDismissAsk(ctx, view.Token, "q1"); err != nil || reply.Code != "guest_forbidden" {
		t.Fatalf("dismiss on an owner-answers host: %+v, %v", reply, err)
	}
}

// A herdr older than guest answers refuses both with guest_forbidden: the
// page learns the host keeps answers for the owner and waits for them
// (ChatView.swift:153-155, GuestPaneView.swift:806-808).
func TestGuestOnAnOlderHostWaitsForTheOwner(t *testing.T) {
	owner := &guestOwnerHost{status: "blocked", seq: 4}
	relay, err := fakeherdr.NewGuestRelay()
	if err != nil {
		t.Fatal(err)
	}
	relay.Handle, relay.OwnerOnlyAnswers = owner.handle, true
	d, view := openGuestAgent(t, relay, guest.SystemClock)
	ctx := context.Background()

	reply, err := d.ChatAnswer(ctx, view.Token, "q1", "Yes")
	if err != nil || reply.Code != "guest_forbidden" || !reply.OwnerAnswers {
		t.Fatalf("answer on an older host: %+v, %v", reply, err)
	}
	// A refused key while the agent is still blocked on it says the same
	// (GuestPaneView.sendMenuKey: refresh, then isBlocked).
	if reply, err := d.GuestMenuKey(ctx, view.Token, "Enter"); err != nil || !reply.OwnerAnswers {
		t.Fatalf("menu key on an older host: %+v, %v", reply, err)
	}
	if reply, err := d.ChatAnswerForm(ctx, view.Token, "q1", nil); err != nil || reply.Code != "guest_forbidden" || !reply.OwnerAnswers {
		t.Fatalf("form answer on an older host: %+v, %v", reply, err)
	}
	if answers, keys := owner.sent(); len(answers) != 0 || len(keys) != 0 {
		t.Errorf("an older host passed a guest's answer on: %v %v", answers, keys)
	}
}

// A refused key on an agent that no longer waits (its menu closed, the key
// raced it) learns nothing about the host.
func TestGuestKeyRefusedWhenNoLongerBlockedLearnsNothing(t *testing.T) {
	owner := &guestOwnerHost{status: "working", seq: 5}
	relay, err := fakeherdr.NewGuestRelay()
	if err != nil {
		t.Fatal(err)
	}
	relay.Handle = owner.handle
	d, view := openGuestAgent(t, relay, guest.SystemClock)
	if reply, err := d.GuestMenuKey(context.Background(), view.Token, "Down"); err != nil || reply.OwnerAnswers {
		t.Fatalf("a key refused by an agent that moved on: %+v, %v", reply, err)
	}
	if _, keys := owner.sent(); len(keys) != 0 {
		t.Errorf("the refused key reached the pane: %v", keys)
	}
}

// A current host pauses a guest's keys after a committing one until the
// agent's state moves on, while agent.list can still show the old menu
// (herdr #352 guest_gate). Once this page has seen a guest key go through,
// that refusal is the pause, not a host that keeps answers for the owner
// (PR #90 review): Enter then a quick Down must not stop the guest answering.
func TestGuestKeyAfterACommitIsNotAnOlderHost(t *testing.T) {
	owner := &guestOwnerHost{status: "blocked", seq: 4, lagging: true}
	relay, err := fakeherdr.NewGuestRelay()
	if err != nil {
		t.Fatal(err)
	}
	relay.Handle = owner.handle
	d, view := openGuestAgent(t, relay, guest.SystemClock)
	ctx := context.Background()
	if _, err := d.GuestMenuKey(ctx, view.Token, "Enter"); err != nil {
		t.Fatalf("committing key: %v", err)
	}
	if reply, err := d.GuestMenuKey(ctx, view.Token, "Down"); err != nil || reply.OwnerAnswers {
		t.Fatalf("key during herdr's pause read as an older host: %+v, %v", reply, err)
	}
	if reply, err := d.ChatAnswer(ctx, view.Token, "q1", "Yes"); err != nil || reply.OwnerAnswers {
		t.Fatalf("answer after the pause read as an older host: %+v, %v", reply, err)
	}
	if _, keys := owner.sent(); !reflect.DeepEqual(keys, [][]string{{"enter"}}) {
		t.Errorf("the refused key reached the pane: %v", keys)
	}
}

// herdr takes no guest keys on a free-text prompt (guest_gate.rs
// awaits_menu_input), and its guest view hides the prompt kind, so that
// refusal reads as an older host here as in native (GuestPaneView
// isBlocked): the keys hide. The chat's answer still goes through and says
// otherwise.
func TestGuestKeyOnAFreeTextPromptReadsAsNative(t *testing.T) {
	owner := &guestOwnerHost{status: "blocked", seq: 4, prompt: "free_text"}
	relay, err := fakeherdr.NewGuestRelay()
	if err != nil {
		t.Fatal(err)
	}
	relay.Handle = owner.handle
	d, view := openGuestAgent(t, relay, guest.SystemClock)
	ctx := context.Background()
	if reply, err := d.GuestMenuKey(ctx, view.Token, "Down"); err != nil || !reply.OwnerAnswers {
		t.Fatalf("key on a free-text prompt: %+v, %v", reply, err)
	}
	if reply, err := d.ChatAnswer(ctx, view.Token, "q1", "Yes"); err != nil || reply.OwnerAnswers || reply.Status != "answered" {
		t.Fatalf("answer on the same host: %+v, %v", reply, err)
	}
}

// Disconnect must wait for ConnectGuest's runGuest goroutine (and any
// hello-time guestRelabeled store write) to finish before returning, so
// tearing down the Desk's data directory never races a late relabel write.
func TestGuestDisconnectDrainsRunGuestBeforeCleanup(t *testing.T) {
	owner := &guestOwnerHost{status: "blocked", seq: 4}
	relay, err := fakeherdr.NewGuestRelay()
	if err != nil {
		t.Fatal(err)
	}
	relay.Handle = owner.handle
	relay.TerminalID, relay.AgentName = "t2", "docs"
	relay.OwnerName, relay.MachineLabel, relay.GuestName = "Jerry", "studio", "visitor"
	base, err := relay.Listen("127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = relay.Close() })

	dir := t.TempDir()
	d := newDesk(dir)
	d.guestClock = guest.SystemClock
	access, err := d.AcceptGuestInvitation(context.Background(), relay.InviteLink(base, time.Now().Add(time.Hour)), "device")
	if err != nil {
		t.Fatal(err)
	}
	if err := d.ConnectGuest(access.ID()); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "the shared agent's page", func() bool {
		_, err := d.OpenAgentView(AgentTarget{MachineID: "guest:" + access.ID(), PaneID: "w1:p2"}, "guest-view")
		return err == nil
	})
	d.mu.Lock()
	l := d.link
	d.mu.Unlock()
	if l == nil {
		t.Fatal("expected active guest link")
	}
	if l.work.Wait(0) {
		t.Fatal("runGuest is not tracked in link.work; Disconnect will not wait for it to drain")
	}
	d.Disconnect()
	if !l.work.Wait(0) {
		t.Fatal("link.work still active after Disconnect returned")
	}
	if err := os.RemoveAll(dir); err != nil {
		t.Fatalf("RemoveAll after Disconnect: %v", err)
	}
}

// A folder guest's writes name the member's terminal id, never its pane
// address (review-1101 P1-1): herdr resolves a folder grant's target by
// terminal id under the live folder scope, and the pane can hold another
// member by the time it reads the request. A member opened without a terminal
// id is not written at all.
func TestFolderGuestWritesNameTheMemberTerminal(t *testing.T) {
	owner := &guestOwnerHost{status: "blocked", seq: 4}
	relay, err := fakeherdr.NewGuestRelay()
	if err != nil {
		t.Fatal(err)
	}
	relay.Handle = owner.handle
	var mu sync.Mutex
	var targets []string
	relay.OnParams = func(method string, raw json.RawMessage) {
		var p struct {
			Target string `json:"target"`
			PaneID string `json:"pane_id"`
		}
		_ = json.Unmarshal(raw, &p)
		switch method {
		case "agent.prompt", "agent.answer", "agent.dismiss_ask":
			mu.Lock()
			targets = append(targets, method+" "+p.Target)
			mu.Unlock()
		case "pane.send_keys":
			mu.Lock()
			targets = append(targets, method+" "+p.PaneID)
			mu.Unlock()
		}
	}
	d, _ := openGuestAgent(t, relay, guest.SystemClock)
	ctx := context.Background()
	// The share is a folder's: the view opened now is onto its member t2.
	d.mu.Lock()
	folder := *d.link.access.Load()
	folder.FolderID, folder.FolderName = "f1", "Studio"
	d.link.access.Store(&folder)
	d.mu.Unlock()
	view, err := d.OpenAgentView(AgentTarget{MachineID: "guest:" + folder.ID(), PaneID: "w1:p2"}, "folder-view")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := d.ChatAnswer(ctx, view.Token, "q1", "Yes"); err != nil {
		t.Fatal(err)
	}
	if _, err := d.ChatDismissAsk(ctx, view.Token, "q1"); err != nil {
		t.Fatal(err)
	}
	if _, err := d.GuestMenuKey(ctx, view.Token, "Down"); err != nil {
		t.Fatal(err)
	}
	_, _ = d.ChatPrompt(ctx, view.Token, "hi")
	mu.Lock()
	got := slices.Clone(targets)
	mu.Unlock()
	if want := []string{"agent.answer t2", "agent.dismiss_ask t2", "pane.send_keys t2", "agent.prompt t2"}; !slices.Equal(got, want) {
		t.Fatalf("folder guest writes named %v, want %v", got, want)
	}

	// A member listed without a terminal id: nothing is sent by its pane.
	v, err := d.agentView(view.Token)
	if err != nil {
		t.Fatal(err)
	}
	d.mu.Lock()
	v.memberTerminal = ""
	d.mu.Unlock()
	if _, err := d.ChatPrompt(ctx, view.Token, "hi"); !errors.Is(err, errNoMemberTerminal) {
		t.Fatalf("prompt without a member terminal: %v", err)
	}
	if _, err := d.ChatAnswer(ctx, view.Token, "q1", "Yes"); !errors.Is(err, errNoMemberTerminal) {
		t.Fatalf("answer without a member terminal: %v", err)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(targets) != len(got) {
		t.Fatalf("writes reached the relay without a member terminal: %v", targets[len(got):])
	}
}

// A folder guest's view reads its member by terminal id as it writes it
// (review-1101 r2 P1-1): after alpha (t2) leaves w1:p2 and beta takes it, a
// transcript, screen read, topics list, terminal stream, history or resize
// sent by the pane address would show beta's data under alpha's heading. Every
// call the view makes names t2; with no terminal id the view refuses them all
// and the relay hears none.
func TestFolderGuestViewReadsAndWritesOnlyByTerminal(t *testing.T) {
	owner := &guestOwnerHost{status: "blocked", seq: 4}
	relay, err := fakeherdr.NewGuestRelay()
	if err != nil {
		t.Fatal(err)
	}
	relay.Handle = owner.handle
	relay.Streams = map[string]fakeherdr.StreamFunc{"pane.stream": fakeherdr.NewInteraction().Stream}
	var mu sync.Mutex
	var named []string
	relay.OnParams = func(method string, raw json.RawMessage) {
		var p map[string]any
		_ = json.Unmarshal(raw, &p)
		for _, k := range []string{"target", "pane_id"} {
			if s, ok := p[k].(string); ok {
				mu.Lock()
				named = append(named, method+" "+s)
				mu.Unlock()
			}
		}
	}
	d, _ := openGuestAgent(t, relay, guest.SystemClock)
	ctx := context.Background()
	d.mu.Lock()
	folder := *d.link.access.Load()
	folder.FolderID, folder.FolderName = "f1", "Studio"
	d.link.access.Store(&folder)
	d.mu.Unlock()
	view, err := d.OpenAgentView(AgentTarget{MachineID: "guest:" + folder.ID(), PaneID: "w1:p2"}, "folder-view")
	if err != nil {
		t.Fatal(err)
	}
	v, err := d.agentView(view.Token)
	if err != nil {
		t.Fatal(err)
	}
	every := func() []error {
		var errs []error
		_, err := d.ChatTranscript(ctx, view.Token, "", "", "", "")
		errs = append(errs, err)
		_, err = d.ReadAgentText(ctx, view.Token, false)
		errs = append(errs, err)
		_, err = d.TerminalHistory(ctx, view.Token, "")
		errs = append(errs, err)
		errs = append(errs, d.StartTerminal(view.Token, "s1"))
		errs = append(errs, d.TerminalSize(ctx, view.Token, "s1", 80, 24))
		d.StopTerminal(view.Token, "s1")
		_, err = d.ChatAnswer(ctx, view.Token, "q1", "Yes")
		errs = append(errs, err)
		_, err = d.ChatPrompt(ctx, view.Token, "hi")
		errs = append(errs, err)
		d.topicsReadOnce(v)
		return errs
	}
	every()
	mu.Lock()
	got := slices.Clone(named)
	mu.Unlock()
	methods := map[string]bool{}
	for _, call := range got {
		method, target, _ := strings.Cut(call, " ")
		methods[method] = true
		if target != "t2" {
			t.Errorf("folder view call %q names %q, want the member terminal t2", method, target)
		}
	}
	// pane.history stays unsent: the gate's pong does not offer it, and the
	// refusal below shows it is gated by the terminal too.
	for _, m := range []string{"agent.transcript", "agent.read", "pane.stream", "pane.set_pty_size", "agent.answer", "agent.prompt", "agent.topics.list"} {
		if !methods[m] {
			t.Errorf("folder view never called %s (heard %v)", m, got)
		}
	}

	d.mu.Lock()
	v.memberTerminal = ""
	d.mu.Unlock()
	for i, err := range every() {
		// Call 4, the resize, finds no terminal surface open: its stream
		// was refused first.
		if i == 4 && err != nil {
			continue
		}
		if !errors.Is(err, errNoMemberTerminal) {
			t.Errorf("call %d without a member terminal: %v, want errNoMemberTerminal", i, err)
		}
	}
	v.topics.mu.Lock()
	problem := v.topics.last.Problem
	v.topics.mu.Unlock()
	if problem != errNoMemberTerminal.Error() {
		t.Errorf("topics without a member terminal shows %q", problem)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(named) != len(got) {
		t.Fatalf("calls reached the relay without a member terminal: %v", named[len(got):])
	}
}

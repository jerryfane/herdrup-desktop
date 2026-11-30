package main

import (
	"context"
	"encoding/json"
	"errors"
	"reflect"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/jerryfane/herdrup-desktop/internal/bridge"
	"github.com/jerryfane/herdrup-desktop/internal/engine"
	"github.com/jerryfane/herdrup-desktop/internal/fakeherdr"
	"github.com/jerryfane/herdrup-desktop/internal/herdrapi"
)

// The Topics switch (herdr #489, herdrup #788): Turn on/off topics follows
// Restart agent for an omp agent on a server with agent_topics_switch that
// reports topics_enabled, and asks for the other state.
func TestTopicsSwitchInTheAgentRowMenu(t *testing.T) {
	omp := func(enabled *bool) herdrapi.AgentInfo {
		return herdrapi.AgentInfo{PaneID: "w1:p2", TerminalID: "t2", Name: new("docs"), Agent: new("omp"), TopicsEnabled: enabled}
	}
	on, off := true, false
	caps := &herdrapi.ServerCapabilities{AgentTopicsSwitch: true}
	labels := func(a herdrapi.AgentInfo, caps *herdrapi.ServerCapabilities) []string {
		return menuLabels(agentRowMenu(agentMenuInput{Info: a, Caps: caps}))
	}
	if got, want := labels(omp(&off), caps), []string{"Stop agent", "Rename", "Restart agent", "Turn on topics", "Archive"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("topics off: %q, want %q", got, want)
	}
	if got := labels(omp(&on), caps); !slices.Contains(got, "Turn off topics") || slices.Contains(got, "Turn on topics") {
		t.Fatalf("topics on: %q", got)
	}
	for name, menu := range map[string][]string{
		"no agent_topics_switch":  labels(omp(&off), &herdrapi.ServerCapabilities{AgentTopics: true}),
		"no ping yet":             labels(omp(&off), nil),
		"no topics_enabled":       labels(omp(nil), caps),
		"not omp":                 labels(herdrapi.AgentInfo{PaneID: "w1:p1", Agent: new("claude"), TopicsEnabled: &off}, caps),
		"omp-like harness prefix": labels(herdrapi.AgentInfo{PaneID: "w1:p1", Agent: new("ompish"), TopicsEnabled: &off}, caps),
	} {
		if slices.ContainsFunc(menu, func(l string) bool { return l == "Turn on topics" || l == "Turn off topics" }) {
			t.Errorf("%s: %q offers the switch", name, menu)
		}
	}
	for enabled, want := range map[bool]bool{false: true, true: false} {
		entries := agentRowMenu(agentMenuInput{Info: omp(&enabled), Caps: caps})
		i := slices.IndexFunc(entries, func(e menuEntry) bool { return e.Action != nil && e.Action.Kind == "topics" })
		if i < 0 {
			t.Fatalf("topics_enabled %v: no switch", enabled)
		}
		if a := entries[i].Action; a.Enable != want || a.PaneID != "w1:p2" || a.Title != "docs" || entries[i].Icon != "rectangle.stack" {
			t.Errorf("topics_enabled %v: %+v icon %q; want Enable %v", enabled, a, entries[i].Icon, want)
		}
	}
}

// suggestionsDesk opens w1:p1 (an omp agent) on a fake herdr whose topics
// fixture is set up by configure (Suggestions on unless configure says
// otherwise) and whose pong pong edits last, with a one-message Inbox, and
// records what the page is sent.
func suggestionsDesk(t *testing.T, configure func(*fakeherdr.Topics), pong func(map[string]any)) (*Desk, *fakeherdr.Topics, func() []TopicsUpdate) {
	t.Helper()
	var mu sync.Mutex
	var updates []TopicsUpdate
	fixture := fakeherdr.NewTopics()
	fixture.Turn, fixture.SwitchDelay, fixture.Suggestions = 50*time.Millisecond, 10*time.Millisecond, true
	if configure != nil {
		configure(fixture)
	}
	d, _ := federatedDesk(t, func(s *fakeherdr.Server) {
		base, events := s.Handle, s.Events
		served := fixture.Serve(func(method string, raw json.RawMessage) (any, *fakeherdr.APIError) {
			switch method {
			case "agent.list":
				return map[string]any{"type": "agent_list", "agents": []any{map[string]any{"pane_id": "w1:p1", "agent": "omp", "agent_status": "idle"}}}, nil
			case "agent.transcript":
				return map[string]any{"type": "agent_transcript", "agent": "omp", "pane_id": "w1:p1", "session_id": "inbox", "after": "a1",
					"entries": []any{map[string]any{"kind": "user", "id": "u1", "ts_ms": 1, "author": "owner", "text": "Review the workspace."}}}, nil
			case "ping":
				p := fakeherdr.Pong(true)
				p["capabilities"].(map[string]bool)["agent_transcript"] = true
				return p, nil
			}
			return base(method, raw)
		})
		s.Handle = func(method string, raw json.RawMessage) (any, *fakeherdr.APIError) {
			value, err := served(method, raw)
			if method == "ping" && pong != nil {
				pong(value.(map[string]any))
			}
			return value, err
		}
		s.Events = func(ctx context.Context, emit func([]byte) error) {
			if events != nil {
				go events(ctx, emit)
			}
			fixture.Events(ctx, emit)
		}
	})
	// This Desk's own recorder, set before the view opens: a late publish
	// of its watch lands here, never in another test's.
	d.publishTopics = func(u TopicsUpdate) {
		mu.Lock()
		updates = append(updates, withLists(u))
		mu.Unlock()
	}
	board := d.Board()
	if _, err := d.OpenAgentView(AgentTarget{MachineID: board.MachineID, Session: board.Session, PaneID: "w1:p1"}, "view"); err != nil {
		t.Fatal(err)
	}
	return d, fixture, func() []TopicsUpdate {
		mu.Lock()
		defer mu.Unlock()
		return slices.Clone(updates)
	}
}

func suggestionIDs(u TopicsUpdate) []string {
	var ids []string
	for _, s := range u.Suggestions {
		ids = append(ids, s.SuggestionID)
	}
	return ids
}

// inboxSuggestion reads the Inbox's newest page and returns its
// topic_suggestion entry id, as the page gets it.
func inboxSuggestion(t *testing.T, d *Desk, id string) map[string]any {
	t.Helper()
	raw, err := d.ChatTranscript(context.Background(), "view", "", "", "", "")
	if err != nil {
		t.Fatal(err)
	}
	var page struct {
		Entries []map[string]any `json:"entries"`
	}
	if err := json.Unmarshal([]byte(raw), &page); err != nil {
		t.Fatal(err)
	}
	for _, e := range page.Entries {
		if e["kind"] == "topic_suggestion" && e["id"] == id {
			return e
		}
	}
	t.Fatalf("no topic_suggestion %s in %s", id, raw)
	return nil
}

// The agent's suggestions end to end (herdr #490, herdrup #788): the list
// carries them and offers Organise, the Inbox's transcript carries their
// entries through the app's decoding, Start opens a topic, Not now sets one
// aside, Organise proposes more, and each refusal reads in the app's words.
func TestTopicSuggestionsStartNotNowAndOrganise(t *testing.T) {
	d, _, updates := suggestionsDesk(t, nil, nil)
	ctx := context.Background()
	if err := d.TopicsFollow("view", true); err != nil {
		t.Fatal(err)
	}
	last := func() TopicsUpdate { u := updates(); return u[len(u)-1] }
	waitFor(t, "the first list", func() bool { u := updates(); return len(u) > 0 && last().Loaded })
	first := last()
	if !first.SuggestionsServed || !slices.Equal(suggestionIDs(first), []string{"sg1"}) || first.Suggestions[0].Title != "Workspace review" ||
		!slices.Equal(first.Suggestions[0].MessageIDs, []string{"u1", "r1", "n1"}) || first.RequestedMs <= 0 {
		t.Fatalf("first list %+v; want sg1 served with its three messages", first)
	}
	if e := inboxSuggestion(t, d, "sg1"); e["state"] != "open" || e["title"] != "Workspace review" || e["message_count"] != float64(3) {
		t.Fatalf("open entry %v", e)
	}

	queued, err := d.TopicsOrganise(ctx, "view")
	if err != nil || queued {
		t.Fatalf("organise: %v, %v; want started at once", queued, err)
	}
	if _, err := d.TopicsOrganise(ctx, "view"); err == nil || err.Error() != "The agent is already organising." {
		t.Fatalf("second organise: %v", err)
	}
	waitFor(t, "Organise's proposals", func() bool { return len(last().Suggestions) == 3 })

	topicID, err := d.TopicsAcceptSuggestion(ctx, "view", "sg1")
	if err != nil || topicID == "" {
		t.Fatalf("start: %q, %v", topicID, err)
	}
	waitFor(t, "the started topic listed and sg1 no longer open", func() bool {
		u := last()
		return !slices.Contains(suggestionIDs(u), "sg1") && slices.ContainsFunc(u.Topics, func(x herdrapi.AgentTopicInfo) bool {
			return x.TopicID == topicID && x.Title == "Workspace review"
		})
	})
	if e := inboxSuggestion(t, d, "sg1"); e["state"] != "accepted" || e["topic_id"] != topicID || e["by"] != "owner" {
		t.Fatalf("accepted entry %v; want topic %s", e, topicID)
	}
	if again, err := d.TopicsAcceptSuggestion(ctx, "view", "sg1"); err != nil || again != topicID {
		t.Fatalf("a second Start: %q, %v; want the same topic", again, err)
	}

	if err := d.TopicsDismissSuggestion(ctx, "view", "sg2"); err != nil {
		t.Fatal(err)
	}
	if e := inboxSuggestion(t, d, "sg2"); e["state"] != "dismissed" {
		t.Fatalf("dismissed entry %v", e)
	}
	if err := d.TopicsDismissSuggestion(ctx, "view", "sg1"); err == nil || err.Error() != "Someone already started that topic." {
		t.Fatalf("Not now after Start: %v", err)
	}
	if _, err := d.TopicsAcceptSuggestion(ctx, "view", "sg9"); err == nil || err.Error() != "That suggestion is gone." {
		t.Fatalf("a missing suggestion: %v", err)
	}
	waitFor(t, "only sg3 open", func() bool { return slices.Equal(suggestionIDs(last()), []string{"sg3"}) })
}

// The Inbox follows the list as Topics does while the agent's suggestions are
// served (iOS ChatView): Organise's proposals arrive with Topics never shown,
// and the watch stops with the Inbox and with the view.
func TestTopicsInboxFollowsServedSuggestions(t *testing.T) {
	d, _, updates := suggestionsDesk(t, nil, nil)
	ctx := context.Background()
	last := func() TopicsUpdate { u := updates(); return u[len(u)-1] }
	if err := d.TopicsFollowInbox("view", true); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "the first list", func() bool { u := updates(); return len(u) > 0 && last().SuggestionsServed })
	if _, err := d.TopicsOrganise(ctx, "view"); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "Organise's proposals without Topics shown", func() bool { return len(last().Suggestions) == 3 })

	following := func() bool {
		v, err := d.agentView("view")
		if err != nil {
			return false
		}
		v.topics.mu.Lock()
		defer v.topics.mu.Unlock()
		return v.topics.cancel != nil
	}
	if !following() {
		t.Fatal("the open Inbox on served suggestions does not follow the list")
	}
	if err := d.TopicsFollowInbox("view", false); err != nil {
		t.Fatal(err)
	}
	if following() {
		t.Fatal("the closed Inbox still follows the list")
	}
	if _, err := d.TopicsOrganise(ctx, "view"); err != nil {
		t.Fatal(err)
	}
	time.Sleep(300 * time.Millisecond)
	// Organise's own read lists the 3 open; its proposals a turn later are
	// not read without a follower.
	if n := len(last().Suggestions); n != 3 {
		t.Fatalf("%d suggestions listed after the Inbox closed; want the 3 before Organise's proposals", n)
	}

	if err := d.TopicsFollowInbox("view", true); err != nil || !following() {
		t.Fatalf("reopened Inbox: following %v, %v", following(), err)
	}
	v, _ := d.agentView("view")
	d.CloseAgentView("view")
	v.topics.mu.Lock()
	cancel := v.topics.cancel
	v.topics.mu.Unlock()
	if v.ctx.Err() == nil || cancel == nil {
		t.Fatalf("view closed: ctx %v; the follower's context is the view's", v.ctx.Err())
	}
}

// Organise shows only where both say so: the server advertises
// agent_topic_suggestions and the agent's list carries `suggestions`. An
// omp without them answers topics_unsupported; a server without the
// capability is never asked.
func TestTopicSuggestionsNeedTheCapabilityAndTheAgentsList(t *testing.T) {
	ctx := context.Background()
	t.Run("an omp without suggestions", func(t *testing.T) {
		d, _, updates := suggestionsDesk(t, func(f *fakeherdr.Topics) { f.WithoutSuggestions("w1:p1") }, nil)
		if err := d.TopicsRefresh(ctx, "view"); err != nil {
			t.Fatal(err)
		}
		waitFor(t, "the list", func() bool { u := updates(); return len(u) > 0 && u[len(u)-1].Loaded })
		if u := updates()[len(updates())-1]; !u.Offered || u.SuggestionsServed || len(u.Suggestions) != 0 {
			t.Fatalf("list %+v; want topics without suggestions", u)
		}
		if _, err := d.TopicsOrganise(ctx, "view"); err == nil || err.Error() != "This agent has no topics." {
			t.Fatalf("organise: %v", err)
		}
	})
	t.Run("a server without agent_topic_suggestions", func(t *testing.T) {
		d, _, updates := suggestionsDesk(t, nil, func(p map[string]any) {
			delete(p["capabilities"].(map[string]bool), "agent_topic_suggestions")
		})
		if err := d.TopicsRefresh(ctx, "view"); err != nil {
			t.Fatal(err)
		}
		waitFor(t, "the list", func() bool { u := updates(); return len(u) > 0 && u[len(u)-1].Loaded })
		if u := updates()[len(updates())-1]; u.SuggestionsServed {
			t.Fatalf("list %+v offers Organise on a server without the capability", u)
		}
		if _, err := d.TopicsOrganise(ctx, "view"); err == nil || err.Error() != "This server doesn't suggest topics." {
			t.Fatalf("organise: %v", err)
		}
	})
}

// The owner's switch: set_enabled restarts the agent onto the topics build,
// a second call changes nothing, and a server without the switch refuses
// before sending. Its refusals complete "Couldn't turn on topics: …".
func TestTopicsSetEnabled(t *testing.T) {
	ctx := context.Background()
	switched := make(chan struct{}, 4)
	d, _, _ := suggestionsDesk(t, func(f *fakeherdr.Topics) {
		f.TurnOff("w1:p1")
		f.OnSwitch = func() { switched <- struct{}{} }
	}, nil)
	if _, err := d.TopicsOrganise(ctx, "view"); err == nil || err.Error() != "Topics are off for this agent." {
		t.Fatalf("organise with topics off: %v", err)
	}
	got, err := d.TopicsSetEnabled(ctx, "w1:p1", true, false)
	if err != nil || got != (TopicsSwitched{Changed: true, TopicsEnabled: true}) {
		t.Fatalf("turn on: %+v, %v", got, err)
	}
	select {
	case <-switched:
	default:
		t.Fatal("the switch did not restart the agent")
	}
	if got, err := d.TopicsSetEnabled(ctx, "w1:p1", true, false); err != nil || got != (TopicsSwitched{Changed: false, TopicsEnabled: true}) {
		t.Fatalf("turn on again: %+v, %v; want unchanged", got, err)
	}
	if _, err := d.TopicsOrganise(ctx, "view"); err != nil {
		t.Fatalf("organise with topics on: %v", err)
	}
}

func TestTopicsSetEnabledRefusals(t *testing.T) {
	plain, _, _ := suggestionsDesk(t, func(f *fakeherdr.Topics) { f.Suggestions = false }, nil)
	if _, err := plain.TopicsSetEnabled(context.Background(), "w1:p1", true, false); err == nil || err.Error() != "this server has no Topics switch." {
		t.Fatalf("a server without agent_topics_switch: %v", err)
	}
	for _, c := range []struct {
		err  error
		want string
	}{
		{&bridge.APIError{Code: "topics_build_missing", Message: "x"}, "this server has no omp build with topics."},
		{&bridge.APIError{Code: "not_omp", Message: "x"}, "only omp agents have topics."},
		{&bridge.APIError{Code: "guest_forbidden", Message: "x"}, "only the owner can switch topics."},
		{&bridge.APIError{Code: "agent_directory_unavailable", Message: "x"}, "the agent's folder is not available."},
		{&bridge.APIError{Code: "no_resumable_session", Message: "no session to resume"}, "no session to resume"},
		{&engine.ErrUnsupported{Method: "agent.topics.set_enabled", Capability: herdrapi.CapabilityAgentTopicsSwitch}, "this server has no Topics switch."},
		{errors.New("broken pipe"), "couldn't reach the server."},
	} {
		if got := topicsSwitchProblem(c.err); got != c.want {
			t.Errorf("%v: %q, want %q", c.err, got, c.want)
		}
	}
}

// Create N topics starts the ticked proposals and sets the rest aside; one
// someone settled first is skipped, not reported (TopicsModel.settleProposals).
func TestTopicsSettleSuggestions(t *testing.T) {
	d, _, updates := suggestionsDesk(t, nil, nil)
	ctx := context.Background()
	if _, err := d.TopicsOrganise(ctx, "view"); err != nil {
		t.Fatal(err)
	}
	if err := d.TopicsFollow("view", true); err != nil {
		t.Fatal(err)
	}
	last := func() TopicsUpdate { u := updates(); return u[len(u)-1] }
	waitFor(t, "three proposals", func() bool { u := updates(); return len(u) > 0 && len(last().Suggestions) == 3 })
	if _, err := d.TopicsAcceptSuggestion(ctx, "view", "sg2"); err != nil {
		t.Fatal(err)
	}
	problem, err := d.TopicsSettleSuggestions(ctx, "view", []string{"sg1", "sg2"}, []string{"sg3"})
	if err != nil || problem != "" {
		t.Fatalf("settle: %q, %v; want sg2 (already started) skipped", problem, err)
	}
	if e := inboxSuggestion(t, d, "sg1"); e["state"] != "accepted" {
		t.Fatalf("sg1 %v", e)
	}
	if e := inboxSuggestion(t, d, "sg3"); e["state"] != "dismissed" {
		t.Fatalf("sg3 %v", e)
	}
	waitFor(t, "no proposals left", func() bool { return len(last().Suggestions) == 0 })
	if problem, _ := d.TopicsSettleSuggestions(ctx, "view", nil, []string{"sg1", "sg9"}); problem != "" {
		t.Fatalf("setting a started or missing one aside: %q; want skipped", problem)
	}
}

func TestTopicsSettleSuggestionsOnAnOmpWithoutThem(t *testing.T) {
	d, _, updates := suggestionsDesk(t, func(f *fakeherdr.Topics) { f.WithoutSuggestions("w1:p1") }, nil)
	before := len(updates())
	if problem, err := d.TopicsSettleSuggestions(context.Background(), "view", []string{"sg1"}, []string{"sg2"}); err != nil || problem != "This agent has no topics." {
		t.Fatalf("settle on an omp without suggestions: %q, %v", problem, err)
	}
	// The settle reads the list again in the background; let it publish
	// before the test ends, so it never overlaps the next test's hooks.
	waitFor(t, "the read after the settle", func() bool { return len(updates()) > before })
}

// Two different refusals in one settle: the first is the one reported, and
// someone else's earlier Start (already_accepted) is not a refusal.
func TestTopicsSettleSuggestionsReportsTheFirstRefusal(t *testing.T) {
	d, _, updates := suggestionsDesk(t, func(f *fakeherdr.Topics) {
		f.Refuse = map[string]*fakeherdr.APIError{
			"sg1": {Code: "already_accepted", Message: "started"},
			"sg2": {Code: "topic_rejected", Message: "busy"},
			"sg3": {Code: "topics_disabled", Message: "off"},
		}
	}, nil)
	before := len(updates())
	if problem, err := d.TopicsSettleSuggestions(context.Background(), "view", []string{"sg1", "sg2"}, []string{"sg3"}); err != nil || problem != "The agent refused: busy" {
		t.Fatalf("settle with two refusals: %q, %v; want the first", problem, err)
	}
	waitFor(t, "the read after the settle", func() bool { return len(updates()) > before })
}

// An open Inbox whose first lists fail for a passing reason (an omp agent
// that didn't answer in time, then one whose topics are not reachable yet)
// asks again on topicsRetry's schedule, then follows the served suggestions.
func TestTopicsInboxAsksAgainAfterAFailedList(t *testing.T) {
	saved := topicsRetry
	topicsRetry = []time.Duration{20 * time.Millisecond}
	t.Cleanup(func() { topicsRetry = saved })
	failures := []string{"topics_timeout", "topics_unreachable"}
	d, _, updates := suggestionsDesk(t, func(f *fakeherdr.Topics) {
		f.ListFail = func() string {
			if len(failures) == 0 {
				return ""
			}
			code := failures[0]
			failures = failures[1:]
			return code
		}
	}, nil)
	if err := d.TopicsFollowInbox("view", true); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "the list after two failed reads", func() bool {
		u := updates()
		return len(u) >= 3 && u[0].Problem != "" && u[len(u)-1].Problem == "" && u[len(u)-1].SuggestionsServed
	})
	v, err := d.agentView("view")
	if err != nil {
		t.Fatal(err)
	}
	// One next read, the follower's backstop: the retry's 20 ms went with the
	// failures.
	waitFor(t, "the follower's backstop as the next read", func() bool {
		v.topics.mu.Lock()
		defer v.topics.mu.Unlock()
		return v.topics.cancel != nil && v.topics.next != nil && time.Until(v.topics.nextAt) > topicsBackstop-10*time.Second
	})
}

// Closing the view drops a pending retry at once, not when it fires.
func TestTopicsClosingTheViewDropsTheInboxRetry(t *testing.T) {
	saved := topicsRetry
	topicsRetry = []time.Duration{time.Hour}
	t.Cleanup(func() { topicsRetry = saved })
	d, _, updates := suggestionsDesk(t, func(f *fakeherdr.Topics) {
		f.ListFail = func() string { return "topics_unreachable" }
	}, nil)
	if err := d.TopicsFollowInbox("view", true); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "the failed list", func() bool {
		u := updates()
		return len(u) > 0 && u[0].Problem != ""
	})
	v, err := d.agentView("view")
	if err != nil {
		t.Fatal(err)
	}
	retrying := func() bool {
		v.topics.mu.Lock()
		defer v.topics.mu.Unlock()
		return v.topics.next != nil
	}
	waitFor(t, "the retry armed", retrying)
	d.CloseAgentView("view")
	waitFor(t, "the retry dropped", func() bool { return !retrying() })
}

// herdrup #793: when_idle schedules a switch on a busy agent instead of
// interrupting its turn; TopicsCancelPendingSwitch drops the pending switch;
// servers without agent_topics_switch_when_idle never receive when_idle.
func TestTopicsSetEnabledWhenIdleAndCancelPending(t *testing.T) {
	ctx := context.Background()
	switched := make(chan struct{}, 4)
	d, _, _ := suggestionsDesk(t, func(f *fakeherdr.Topics) {
		f.TurnOff("w1:p1")
		f.SetBusy("w1:p1", true)
		f.OnSwitch = func() { switched <- struct{}{} }
	}, nil)
	got, err := d.TopicsSetEnabled(ctx, "w1:p1", true, true)
	if err != nil || got != (TopicsSwitched{Changed: false, TopicsEnabled: false, Scheduled: true}) {
		t.Fatalf("when_idle on busy agent: %+v, %v; want scheduled without restart", got, err)
	}
	select {
	case <-switched:
		t.Fatal("when_idle on a busy agent must not restart immediately")
	default:
	}
	// Cancel pending switch sends current state (false) and clears pending without restart.
	cancelled, err := d.TopicsCancelPendingSwitch(ctx, "w1:p1", false)
	if err != nil || cancelled != (TopicsSwitched{Changed: false, TopicsEnabled: false, Scheduled: false}) {
		t.Fatalf("cancel pending switch: %+v, %v", cancelled, err)
	}
	// Switch now (whenIdle=false) restarts immediately even while busy.
	now, err := d.TopicsSetEnabled(ctx, "w1:p1", true, false)
	if err != nil || now != (TopicsSwitched{Changed: true, TopicsEnabled: true, Scheduled: false}) {
		t.Fatalf("switch now on busy agent: %+v, %v", now, err)
	}
	select {
	case <-switched:
	default:
		t.Fatal("switch now did not restart the agent")
	}

	// Older server without agent_topics_switch_when_idle: menu shows no pending UI,
	// and when_idle is omitted so switch happens immediately.
	oldDesk, _, _ := suggestionsDesk(t, func(f *fakeherdr.Topics) {
		f.TurnOff("w1:p1")
		f.SetBusy("w1:p1", true)
		f.NoWhenIdle = true
	}, nil)
	oldGot, err := oldDesk.TopicsSetEnabled(ctx, "w1:p1", true, true)
	if err != nil || oldGot != (TopicsSwitched{Changed: true, TopicsEnabled: true, Scheduled: false}) {
		t.Fatalf("server without when_idle capability: %+v, %v", oldGot, err)
	}
}

// herdrup #793: row menu marks busy agents for when_idle confirmation and
// replaces Turn on/off topics with pending status + Cancel pending switch
// when topics_switch_pending is set on a server supporting when_idle.
func TestAgentRowMenuTopicsWhenIdleAndPending(t *testing.T) {
	caps := &herdrapi.ServerCapabilities{AgentTopicsSwitch: true, AgentTopicsSwitchWhenIdle: true}
	off := false
	busy := herdrapi.AgentInfo{PaneID: "w1:p1", Name: new("docs"), Agent: new("omp"), AgentStatus: herdrapi.AgentStatusWorking, TopicsEnabled: &off}
	entries := agentRowMenu(agentMenuInput{Info: busy, Caps: caps})
	var topicEntry *menuEntry
	for i := range entries {
		if entries[i].Action != nil && entries[i].Action.Kind == "topics" {
			topicEntry = &entries[i]
		}
	}
	if topicEntry == nil || !topicEntry.Action.Busy || !topicEntry.Action.WhenIdleSupported || !topicEntry.Action.Enable {
		t.Fatalf("busy agent menu entry: %+v", topicEntry)
	}

	// Pending switch on a server with when_idle: disabled label + Cancel pending switch.
	pending := busy
	pending.TopicsSwitchPending = new(true)
	pendingEntries := agentRowMenu(agentMenuInput{Info: pending, Caps: caps})
	labels := menuLabels(pendingEntries)
	if !slices.Contains(labels, "[Topics switch pending]") || !slices.Contains(labels, "Cancel pending switch") {
		t.Fatalf("pending menu labels %q; want [Topics switch pending] and Cancel pending switch", labels)
	}
	var cancelEntry *menuEntry
	for i := range pendingEntries {
		if pendingEntries[i].Label == "Cancel pending switch" {
			cancelEntry = &pendingEntries[i]
		}
	}
	if cancelEntry == nil || cancelEntry.Action == nil || !cancelEntry.Action.CancelsPending || cancelEntry.Action.Enable != false {
		t.Fatalf("cancel pending entry: %+v", cancelEntry)
	}

	// Without agent_topics_switch_when_idle, pending UI never shows.
	oldCaps := &herdrapi.ServerCapabilities{AgentTopicsSwitch: true}
	oldLabels := menuLabels(agentRowMenu(agentMenuInput{Info: pending, Caps: oldCaps}))
	if slices.Contains(oldLabels, "[Topics switch pending]") || !slices.Contains(oldLabels, "Turn on topics") {
		t.Fatalf("old server pending labels %q; want Turn on topics without pending UI", oldLabels)
	}
}

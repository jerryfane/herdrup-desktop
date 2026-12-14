package herdr

import (
	"reflect"
	"strconv"
	"strings"
	"testing"

	"github.com/jerryfane/herdrup-desktop/internal/herdrapi"
)

func folder(id, name string, order int64, members ...string) herdrapi.AgentGroupFolder {
	return herdrapi.AgentGroupFolder{ID: id, Name: name, Order: order, Members: members}
}

// items flattens a board to "section: item item…", an agent as its id
// (with * when starred and >folder when indented) and a folder as
// [id open|closed count/summary].
func items(b Board) []string {
	var out []string
	for _, s := range b.Sections {
		line := s.Key + "(" + strconv.Itoa(s.AgentCount) + "):"
		for _, it := range s.Items {
			switch it.Kind {
			case "agent":
				line += " " + it.Row.ID
				if it.Row.Starred {
					line += "*"
				}
				if it.Row.FolderID != "" {
					line += ">" + it.Row.FolderID
				}
			case "folder":
				state := "closed"
				if it.Folder.Open {
					state = "open"
				}
				line += " [" + it.Folder.ID + " " + state + " " + it.Folder.Count + "/" + it.Folder.Summary + "]"
			}
		}
		out = append(out, line)
	}
	for _, f := range b.EmptyFolders {
		out = append(out, "empty: "+f.ID+" "+f.Summary)
	}
	return out
}

func roster(t *testing.T) []herdrapi.AgentInfo {
	return []herdrapi.AgentInfo{
		agent(t, `{"pane_id":"b1","name":"rev","agent_status":"blocked","last_completed_turn":{"completed_unix_ms":9}}`),
		agent(t, `{"pane_id":"b2","name":"efm","agent_status":"blocked","last_completed_turn":{"completed_unix_ms":8}}`),
		agent(t, `{"pane_id":"w1","name":"web","agent_status":"working","last_completed_turn":{"completed_unix_ms":7}}`),
		agent(t, `{"pane_id":"w2","name":"api","agent_status":"working","last_completed_turn":{"completed_unix_ms":6}}`),
		agent(t, `{"pane_id":"i1","name":"doc","agent_status":"idle","last_completed_turn":{"completed_unix_ms":5}}`),
		agent(t, `{"pane_id":"i2","agent_status":"idle","last_completed_turn":{"completed_unix_ms":4}}`),
	}
}

func TestPlainListWithoutGroups(t *testing.T) {
	b := BuildBoard(roster(t), View{})
	want := []string{"needsYou(2): b1 b2", "working(2): w1 w2", "idle(2): i1 i2"}
	if got := items(b); !reflect.DeepEqual(got, want) {
		t.Errorf("got %q, want %q", got, want)
	}
	if len(b.EmptyFolders) != 0 || b.EmptyFolders == nil {
		t.Errorf("empty folders %v, want [] (not null)", b.EmptyFolders)
	}
}

func TestFolderLayoutMatchesHerdrup(t *testing.T) {
	g := &Groups{
		Revision: 3,
		Stars:    []string{"api", "efm"},
		Folders: []herdrapi.AgentGroupFolder{
			// Listed first but ordered second.
			folder("f2", "Later", 1, "doc", "web"),
			folder("f1", "Review", 0, "rev", "api", "web"), // web also in f2: f1 wins (order first)
			folder("f3", "Gone", 2, "nobody"),
		},
	}
	b := BuildBoard(roster(t), View{Groups: g, Open: map[string]bool{"f1": true}})
	want := []string{
		// Starred loose efm first, then folder f1 (its most urgent is rev,
		// needs you), open: its members starred-first per section:
		// rev (needsYou), then api* (starred, working) before web.
		"needsYou(4): b2* [f1 open 3 agents/rev needs you] b1>f1 w2*>f1 w1>f1",
		// f2 holds only doc now (web went to f1): it sits in idle, closed.
		"idle(2): [f2 closed 1 agent/idle] i2",
		"empty: f3 empty",
	}
	if got := items(b); !reflect.DeepEqual(got, want) {
		t.Errorf("got\n%q\nwant\n%q", got, want)
	}
	// Rows keep every agent of the section, those in folders included.
	if n := len(b.Sections[0].Rows); n != 2 {
		t.Errorf("needsYou rows %d, want 2", n)
	}
	if b.Total != 6 || b.NeedsYou != 2 {
		t.Errorf("total %d needsYou %d", b.Total, b.NeedsYou)
	}
}

// herdrup #597 (057f506) AgentGroupsTests.testFolderSortsByItsMostRecentAgentAmongTheOtherAgents:
// starred first; then newest first, a folder at its newest agent; a tie puts the folder first.
func TestFolderSortsByItsMostRecentAgent(t *testing.T) {
	idle := func(name string, ms int) herdrapi.AgentInfo {
		return agent(t, `{"pane_id":"p-`+name+`","name":"`+name+`","agent_status":"idle","last_completed_turn":{"completed_unix_ms":`+strconv.Itoa(ms)+`}}`)
	}
	infos := []herdrapi.AgentInfo{idle("fresh", 900), idle("mid", 500), idle("old", 100),
		idle("docs-a", 300), idle("docs-b", 600), idle("ops-a", 50), idle("pinned", 10), idle("tie", 600)}
	g := &Groups{Stars: []string{"pinned"}, Folders: []herdrapi.AgentGroupFolder{
		folder("f-docs", "Docs", 0, "docs-a", "docs-b"),
		folder("f-ops", "Ops", 1, "ops-a"),
	}}
	b := BuildBoard(infos, View{Groups: g, Open: map[string]bool{"f-docs": true}})
	want := []string{"idle(8): p-pinned* p-fresh [f-docs open 2 agents/idle] p-docs-b>f-docs p-docs-a>f-docs p-tie p-mid p-old [f-ops closed 1 agent/idle]"}
	if got := items(b); !reflect.DeepEqual(got, want) {
		t.Errorf("got\n%q\nwant\n%q", got, want)
	}
}

func TestFolderSummaryLines(t *testing.T) {
	for _, tc := range []struct {
		groups []Group
		want   string
	}{
		{nil, "empty"},
		{[]Group{Idle}, "idle"},
		{[]Group{Working, Working, Idle}, "2 working"},
		{[]Group{NeedsYou}, "a needs you"},
		{[]Group{NeedsYou, NeedsYou}, "a and b need you"},
		{[]Group{NeedsYou, NeedsYou, NeedsYou, Stopped}, "3 need you · d stopped"},
		{[]Group{Stopped, Stopped, Working}, "a and b stopped"},
	} {
		var ms []member
		for i, g := range tc.groups {
			ms = append(ms, member{row: Row{Title: string(rune('a' + i))}, group: g})
		}
		s := summarise(folder("f", "F", 0), ms, false)
		if s.Summary != tc.want {
			t.Errorf("%v: %q, want %q", tc.groups, s.Summary, tc.want)
		}
	}
	s := summarise(folder("f", "F", 0), []member{{row: Row{ID: "1"}, group: NeedsYou}, {row: Row{ID: "2"}, group: Stopped}, {row: Row{ID: "3"}, group: NeedsYou}, {row: Row{ID: "4"}, group: Idle}, {row: Row{ID: "5"}, group: Idle}}, true)
	if s.Waiting != 2 || s.Stopped != 1 || s.Count != "5 agents" || len(s.Picture) != 4 || s.Picture[3].ID != "4" {
		t.Errorf("summary %+v", s)
	}
}

func TestSearchOpensEveryFolderAndHidesEmptyOnes(t *testing.T) {
	g := &Groups{Folders: []herdrapi.AgentGroupFolder{
		folder("f1", "Review", 0, "rev", "web"),
		folder("f3", "Gone", 1, "nobody"),
	}}
	b := BuildBoard(roster(t), View{Groups: g, Query: "WE"})
	want := []string{"working(1): [f1 open 1 agent/1 working] w1>f1"}
	if got := items(b); !reflect.DeepEqual(got, want) {
		t.Errorf("got %q, want %q", got, want)
	}
	if b.Total != 6 || b.NeedsYou != 2 {
		t.Errorf("search changed the totals: %d %d", b.Total, b.NeedsYou)
	}
}

func TestMatches(t *testing.T) {
	federated := []string{"Studio Mac/render", "studio/render", "π > baking lights"}
	for q, want := range map[string]bool{
		"studio mac": true, "STUDIO/": true, "baking": true,
		"render π": false, "deploy": false, "": true,
	} {
		if got := Matches(federated, q); got != want {
			t.Errorf("Matches(%q) = %v", q, got)
		}
	}
	if Matches(nil, "a") || !Matches(nil, "") {
		t.Error("an empty match list")
	}
}

func TestEdits(t *testing.T) {
	base := Groups{Revision: 4, Stars: []string{"a"}, Folders: []herdrapi.AgentGroupFolder{
		folder("x", "X", 0, "a", "b"),
		folder("y", "Y", 5, "c"),
	}}
	snapshot := clone(base)
	apply := func(e Edit) Groups {
		t.Helper()
		out := e.Apply(base)
		if !GroupsEqual(base, snapshot) {
			t.Fatalf("%+v changed the document it was applied to", e)
		}
		return out
	}
	if g := apply(Edit{Kind: EditSetStar, Name: "a", Star: true}); !reflect.DeepEqual(g.Stars, []string{"a"}) {
		t.Errorf("star twice: %q", g.Stars)
	}
	if g := apply(Edit{Kind: EditSetStar, Name: "a"}); len(g.Stars) != 0 {
		t.Errorf("unstar: %q", g.Stars)
	}
	if g := apply(Edit{Kind: EditMove, Name: "a", Folder: "y"}); !reflect.DeepEqual(g.Folders[0].Members, []string{"b"}) || !reflect.DeepEqual(g.Folders[1].Members, []string{"c", "a"}) {
		t.Errorf("move: %+v", g.Folders)
	}
	if g := apply(Edit{Kind: EditMove, Name: "a", Folder: "gone"}); !GroupsEqual(g, base) {
		t.Errorf("move to a missing folder changed %+v", g)
	}
	if g := apply(Edit{Kind: EditRemoveFromFolder, Name: "b"}); !reflect.DeepEqual(g.Folders[0].Members, []string{"a"}) {
		t.Errorf("remove: %+v", g.Folders)
	}
	g := apply(Edit{Kind: EditAddFolder, Folder: "z", Text: "Z", Name: "c"})
	if z := g.Folders[2]; z.ID != "z" || z.Order != 6 || !reflect.DeepEqual(z.Members, []string{"c"}) || len(g.Folders[1].Members) != 0 {
		t.Errorf("add folder: %+v", g.Folders)
	}
	if g := apply(Edit{Kind: EditRenameFolder, Folder: "y", Text: "Why"}); g.Folders[1].Name != "Why" {
		t.Errorf("rename: %+v", g.Folders)
	}
	if g := apply(Edit{Kind: EditDeleteFolder, Folder: "x"}); len(g.Folders) != 1 || g.Folders[0].ID != "y" {
		t.Errorf("delete: %+v", g.Folders)
	}
	g = apply(Edit{Kind: EditMoveFolder, Folder: "y", By: -1})
	if g.Folders[0].ID != "y" || g.Folders[0].Order != 0 || g.Folders[1].Order != 1 {
		t.Errorf("move up: %+v", g.Folders)
	}
	if g := apply(Edit{Kind: EditMoveFolder, Folder: "y", By: 1}); !GroupsEqual(g, base) {
		t.Errorf("moving the last folder down changed %+v", g)
	}
}

func TestFolderNameAndID(t *testing.T) {
	if got := FolderName("  \n "); got != "" {
		t.Errorf("blank: %q", got)
	}
	long := strings.Repeat("é", 70)
	if got := FolderName("  " + long + " "); got != strings.Repeat("é", 64) {
		t.Errorf("long: %d runes", len([]rune(got)))
	}
	id := NewFolderID()
	if len(id) != 12 || strings.Trim(id, "0123456789abcdef") != "" || id == NewFolderID() {
		t.Errorf("id %q", id)
	}
}

// The Idle disclosure's background count follows the same membership as its agent count: an idle
// agent in a folder that sits under Working is not Idle's (#1052 review P1); a closed folder's
// idle members still are.
func TestIdleBackgroundCountFollowsSectionMembership(t *testing.T) {
	a := func(name, status string) herdrapi.AgentInfo {
		return agent(t, `{"pane_id":"p-`+name+`","name":"`+name+`","agent_status":"`+status+`"}`)
	}
	infos := []herdrapi.AgentInfo{a("busy", "working"), a("mixed-idle", "idle"), a("quiet", "idle"),
		a("loose-bg", "idle"), a("docs-bg", "idle"), a("docs-plain", "idle")}
	g := &Groups{Folders: []herdrapi.AgentGroupFolder{
		folder("f-mixed", "Mixed", 0, "busy", "mixed-idle"),
		folder("f-docs", "Docs", 1, "docs-bg", "docs-plain"),
	}}
	bg := map[string]herdrapi.AgentBackgroundWork{
		"p-mixed-idle": {Subagents: 1, Reviews: 1, CIChecks: 1},
		"p-loose-bg":   {Reviews: 2},
		"p-docs-bg":    {CIChecks: 1},
	}
	for _, open := range []map[string]bool{nil, {"f-mixed": true, "f-docs": true}} {
		b := BuildBoard(infos, View{Groups: g, Open: open, BackgroundWork: bg})
		counts := map[string][2]int{}
		for _, s := range b.Sections {
			counts[s.Key] = [2]int{s.AgentCount, s.BackgroundWorkCount}
		}
		// Idle: quiet, loose-bg and the closed-or-open Docs folder's two; background: loose-bg, docs-bg.
		if got, want := counts["idle"], [2]int{4, 2}; got != want {
			t.Errorf("open=%v idle (agents, background) = %v, want %v", open, got, want)
		}
	}
}

func TestFolderBackgroundWorkSummation(t *testing.T) {
	a := func(name, status string) herdrapi.AgentInfo {
		return agent(t, `{"pane_id":"p-`+name+`","name":"`+name+`","agent_status":"`+status+`"}`)
	}
	archived := agent(t, `{"pane_id":"p-arch","name":"agy-arch","agent_status":"idle","archived":{"at":"2026-12-10T10:00:00Z","by":"owner"}}`)
	infos := []herdrapi.AgentInfo{
		a("agy-a", "idle"),
		a("agy-b", "blocked"),
		a("agy-working", "working"),
		archived,
		a("other-a", "idle"),
		a("loose-a", "idle"),
		a("quiet-1", "idle"),
	}
	g := &Groups{Folders: []herdrapi.AgentGroupFolder{
		folder("f-agy", "agy", 0, "agy-a", "agy-b", "agy-working", "agy-arch"),
		folder("f-other", "other", 1, "other-a"),
		folder("f-quiet", "quiet", 2, "quiet-1"),
		folder("f-empty", "empty", 3, "nobody"),
	}}
	bg := map[string]herdrapi.AgentBackgroundWork{
		"p-agy-a":       {Subagents: 2, Reviews: 1, CIChecks: 0},
		"p-agy-b":       {Subagents: 0, Reviews: 0, CIChecks: 2},
		"p-agy-working": {Subagents: 4, Reviews: 0, CIChecks: 0}, // working: excluded
		"p-arch":        {Subagents: 5, Reviews: 0, CIChecks: 0}, // archived: excluded
		"p-other-a":     {Subagents: 3, Reviews: 0, CIChecks: 0}, // other folder
		"p-loose-a":     {Reviews: 2},                            // loose agent
	}
	findFolder := func(b Board, id string) *Folder {
		for _, s := range b.Sections {
			for _, it := range s.Items {
				if it.Kind == "folder" && it.Folder != nil && it.Folder.ID == id {
					return it.Folder
				}
			}
		}
		for i := range b.EmptyFolders {
			if b.EmptyFolders[i].ID == id {
				return &b.EmptyFolders[i]
			}
		}
		return nil
	}
	for _, open := range []map[string]bool{nil, {"f-agy": true, "f-other": true, "f-quiet": true}} {
		b := BuildBoard(infos, View{Groups: g, Open: open, BackgroundWork: bg})
		agy := findFolder(b, "f-agy")
		if agy == nil {
			t.Fatalf("open=%v missing f-agy", open)
		}
		wantBreakdown := herdrapi.BackgroundWorkTotals{Subagents: 2, Reviews: 1, CIChecks: 2}
		if agy.BackgroundWork != 5 || agy.BackgroundWorkBreakdown == nil || *agy.BackgroundWorkBreakdown != wantBreakdown {
			t.Errorf("open=%v f-agy = (%d, %+v), want (5, %+v)", open, agy.BackgroundWork, agy.BackgroundWorkBreakdown, wantBreakdown)
		}
		other := findFolder(b, "f-other")
		if other == nil || other.BackgroundWork != 3 || other.BackgroundWorkBreakdown == nil || other.BackgroundWorkBreakdown.Subagents != 3 {
			t.Errorf("open=%v f-other = %+v, want total 3 / 3 subagents", open, other)
		}
		quiet := findFolder(b, "f-quiet")
		if quiet == nil || quiet.BackgroundWork != 0 || quiet.BackgroundWorkBreakdown != nil {
			t.Errorf("open=%v f-quiet = (%d, %+v), want (0, nil)", open, quiet.BackgroundWork, quiet.BackgroundWorkBreakdown)
		}
		empty := findFolder(b, "f-empty")
		if empty == nil || empty.BackgroundWork != 0 || empty.BackgroundWorkBreakdown != nil {
			t.Errorf("open=%v f-empty = (%d, %+v), want (0, nil)", open, empty.BackgroundWork, empty.BackgroundWorkBreakdown)
		}
	}

	// sumFolderBackgroundWork derives total solely from component breakdowns (single source of truth).
	gotTotal, gotBD := sumFolderBackgroundWork([]member{
		{row: Row{Badge: "none", BackgroundWork: 99, BackgroundWorkBreakdown: &herdrapi.AgentBackgroundWork{Subagents: 2, Reviews: 1}}},
		{row: Row{Badge: "waiting", BackgroundWork: 0, BackgroundWorkBreakdown: &herdrapi.AgentBackgroundWork{CIChecks: 1}}},
		{row: Row{Badge: "working", BackgroundWork: 5, BackgroundWorkBreakdown: &herdrapi.AgentBackgroundWork{Subagents: 5}}},
		{row: Row{Badge: "none", BackgroundWork: 7}},
	})
	wantBD := herdrapi.BackgroundWorkTotals{Subagents: 2, Reviews: 1, CIChecks: 1}
	if gotTotal != 4 || gotBD == nil || *gotBD != wantBD {
		t.Errorf("sumFolderBackgroundWork single-source = (%d, %+v), want (4, %+v)", gotTotal, gotBD, wantBD)
	}

	// Members' counts are uint32 on the wire; their sum must not wrap to 0
	// and drop the folder's mark.
	half := uint32(1 << 31)
	gotTotal, gotBD = sumFolderBackgroundWork([]member{
		{row: Row{Badge: "none", BackgroundWorkBreakdown: &herdrapi.AgentBackgroundWork{Subagents: half}}},
		{row: Row{Badge: "none", BackgroundWorkBreakdown: &herdrapi.AgentBackgroundWork{Subagents: half}}},
	})
	wantBD = herdrapi.BackgroundWorkTotals{Subagents: 1 << 32}
	if gotTotal != 1<<32 || gotBD == nil || *gotBD != wantBD {
		t.Errorf("sumFolderBackgroundWork past uint32 = (%d, %+v), want (%d, %+v)", gotTotal, gotBD, 1<<32, wantBD)
	}
}

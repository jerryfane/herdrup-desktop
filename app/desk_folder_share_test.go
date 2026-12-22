package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/jerryfane/herdrup-desktop/internal/account"
	"github.com/jerryfane/herdrup-desktop/internal/guest"
	"github.com/jerryfane/herdrup-desktop/internal/herdr"
	"github.com/jerryfane/herdrup-desktop/internal/herdrapi"
)

func TestFolderMenuWithShareGatedOnCapability(t *testing.T) {
	g := &herdr.Groups{
		Folders: []herdrapi.AgentGroupFolder{
			{ID: "fld_1", Name: "lenscale", Order: 0, Members: []string{"enyo", "jarvis"}},
			{ID: "fld_2", Name: "other", Order: 1, Members: []string{"agy"}},
		},
	}

	live := func(names ...string) []herdrapi.AgentInfo {
		out := make([]herdrapi.AgentInfo, len(names))
		for i := range names {
			out[i].Name = &names[i]
		}
		return out
	}
	for _, entry := range folderMenuWithShare(g, "fld_1", "m1", "Studio Mac", false, live("enyo", "jarvis")) {
		if entry.ShareFolder != nil || entry.Label == "Share folder…" {
			t.Fatalf("Share folder offered without guest_folder_share: %+v", entry)
		}
	}

	withShare := folderMenuWithShare(g, "fld_1", "m1", "Studio Mac", true, live("enyo", "jarvis"))
	if len(withShare) < 3 || withShare[0].Label != "Share folder…" || withShare[0].ShareFolder == nil || !withShare[1].Separator {
		t.Fatalf("want Share folder…, a separator, then the folder's items; got %+v", withShare)
	}
	share := *withShare[0].ShareFolder
	if share.FolderID != "fld_1" || share.FolderName != "lenscale" || !slices.Equal(share.Members, []string{"enyo", "jarvis"}) || share.MachineLabel != "Studio Mac" || share.Machine != "m1" {
		t.Fatalf("FolderShare = %+v", share)
	}
}

// A folder row sends the board it was drawn from with its id: a menu asked for
// from another machine's or another session's row resolves nothing here, even
// when this board has a folder with the same id.
func TestFolderMenuFromAnotherBoardShowsNothing(t *testing.T) {
	h := newStoreHarness(t, true, herdr.Groups{Revision: 1, Stars: []string{}, Folders: []herdrapi.AgentGroupFolder{{ID: "fld_1", Name: "Work"}}})
	h.store.refresh(context.Background(), false)
	if h.store.document() == nil {
		t.Fatal("the folders never loaded")
	}
	d := &Desk{link: &link{id: "m1", session: "work", groups: h.store}}
	for _, row := range []struct{ machine, session string }{{"m2", "work"}, {"m1", ""}, {"m1", "default"}, {"", ""}} {
		if d.FolderMenu(context.Background(), row.machine, row.session, "fld_1") {
			t.Fatalf("a row of board %q/%q showed a menu on m1/work", row.machine, row.session)
		}
	}
}

// The dialog counts the folder's live agents (herdr is_folder_agent_eligible),
// not its configured members: an archived member, one that is gone, one mid
// session transfer, or a federation peer's agent with a member's name
// (review-1101 P1-4) is not shared and must not be counted.
func TestFolderShareCountsLiveMembersOnly(t *testing.T) {
	g := &herdr.Groups{Folders: []herdrapi.AgentGroupFolder{{ID: "fld_1", Name: "lenscale", Members: []string{"enyo", "jarvis", "gone", "nike", "atlas"}}}}
	enyo, jarvis, agy, nike, atlas, peer := "enyo", "jarvis", "agy", "nike", "atlas", "peer-1"
	agents := []herdrapi.AgentInfo{
		{Name: &agy}, {Name: &jarvis, Archived: &herdrapi.AgentArchivedInfo{}}, {Name: &enyo},
		{Name: &nike, SessionTransfer: &herdrapi.AgentSessionTransferInfo{Phase: herdrapi.AgentSessionTransferPhaseAwaitingTarget}},
		{Name: &atlas, MachineID: &peer},
	}
	share := folderMenuWithShare(g, "fld_1", "m1", "Studio Mac", true, agents)[0].ShareFolder
	if share == nil || !slices.Equal(share.Members, []string{"enyo"}) {
		t.Fatalf("Members = %+v, want only the live listed member [enyo]", share)
	}
}

// A folder share's guest Gram goes only to the member the guest chose, by its
// terminal ID, while that terminal is in the folder; it never falls back to
// the first member or the folder name, and never matches by name: a rename
// keeps the destination, and a member that takes the chosen agent's old name
// never receives the post.
func TestFolderGramRecipientNeverPicksAMember(t *testing.T) {
	enyo, jarvis := "enyo", "jarvis"
	list := []herdrapi.AgentInfo{{TerminalID: "term_e", Name: &enyo}, {TerminalID: "term_j", Name: &jarvis}, {Name: &jarvis}}
	members := folderGramMembers("fld_1", list, &herdrapi.GuestFolderInfo{ID: "fld_1", Name: "lenscale"})
	if want := []FolderGramMember{{Terminal: "term_e", Name: "enyo"}, {Terminal: "term_j", Name: "jarvis"}}; !slices.Equal(members, want) {
		t.Fatalf("members = %v, want %v", members, want)
	}
	if got, err := folderGramRecipient("lenscale", "term_j", members); err != nil || got.Terminal != "term_j" {
		t.Fatalf("chosen member: %+v, %v", got, err)
	}
	for _, to := range []string{"", "lenscale", "jarvis", "agy", "term_x"} {
		if got, err := folderGramRecipient("lenscale", to, members); err == nil {
			t.Fatalf("to %q resolved to %+v; want an error, never a picked or name-matched member", to, got)
		}
	}
	// jarvis is renamed and enyo takes the name "jarvis": the choice of
	// term_j still goes to term_j, under its new name.
	renamed := []FolderGramMember{{Terminal: "term_e", Name: "jarvis"}, {Terminal: "term_j", Name: "jarvis-2"}}
	if got, err := folderGramRecipient("lenscale", "term_j", renamed); err != nil || got != (FolderGramMember{Terminal: "term_j", Name: "jarvis-2"}) {
		t.Fatalf("after a rename and a reused name: %+v, %v; want term_j", got, err)
	}
	// term_j left; a new terminal took its name: the post is refused.
	if got, err := folderGramRecipient("lenscale", "term_j", []FolderGramMember{{Terminal: "term_n", Name: "jarvis"}}); err == nil {
		t.Fatalf("a terminal that left resolved to %+v", got)
	}
	for _, folder := range []*herdrapi.GuestFolderInfo{nil, {ID: "fld_2", Name: "x"}, {ID: "fld_1", Name: "lenscale", Deleted: true}} {
		if got := folderGramMembers("fld_1", list, folder); len(got) != 0 {
			t.Fatalf("folder %+v: members %v, want none", folder, got)
		}
	}
}

// A folder Gram's authorization is its set of member terminals: a rename or
// a new order is the same scope, a member leaving or joining is another.
func TestFolderScopeIsTheSetOfTerminals(t *testing.T) {
	a := []FolderGramMember{{Terminal: "t1", Name: "enyo"}, {Terminal: "t2", Name: "jarvis"}}
	if !sameFolderScope(a, []FolderGramMember{{Terminal: "t2", Name: "renamed"}, {Terminal: "t1", Name: "enyo"}}) {
		t.Fatal("a rename and a new order changed the scope")
	}
	for _, b := range [][]FolderGramMember{{{Terminal: "t1"}}, {{Terminal: "t1"}, {Terminal: "t3", Name: "jarvis"}}, {{Terminal: "t1"}, {Terminal: "t2"}, {Terminal: "t3"}}} {
		if sameFolderScope(a, b) {
			t.Fatalf("%v kept the scope of %v", b, a)
		}
	}
}

func TestFolderShareMembersEncodeAsListForEmptyFolder(t *testing.T) {
	g := &herdr.Groups{Folders: []herdrapi.AgentGroupFolder{{ID: "fld_1", Name: "empty"}}}
	entries := folderMenuWithShare(g, "fld_1", "m1", "Studio Mac", true, nil)
	raw, err := json.Marshal(entries[0].ShareFolder)
	if err != nil {
		t.Fatal(err)
	}
	var body struct {
		Members *[]string `json:"members"`
	}
	if err := json.Unmarshal(raw, &body); err != nil || body.Members == nil || len(*body.Members) != 0 {
		t.Fatalf("an empty folder's members must reach the window as [], got %s", raw)
	}
}

func TestShareBodyOfFolderAccessUsesDisplayTitle(t *testing.T) {
	access := guest.Access{
		GuestID:      base64.RawURLEncoding.EncodeToString(make([]byte, 16)),
		GuestName:    "nike",
		MachineLabel: "Studio Mac",
		OwnerName:    "Jerry",
		AgentName:    "lenscale",
		FolderID:     "fld_lenscale",
		FolderName:   "lenscale",
		Endpoint: guest.Endpoint{
			Relay:         "https://guest.herdrup.themartian.app",
			HostID:        base64.RawURLEncoding.EncodeToString(make([]byte, 16)),
			HostPublicKey: make([]byte, 32),
		},
		AcceptedAt: time.Now(),
	}
	body, err := shareBodyOf(access)
	if err != nil {
		t.Fatalf("shareBodyOf: %v", err)
	}
	if body.AgentName != "lenscale" || body.FolderID != "fld_lenscale" || body.FolderName != "lenscale" {
		t.Fatalf("synced folder share body = %+v, want AgentName/FolderName=lenscale, FolderID=fld_lenscale", body)
	}
	raw, err := json.Marshal(body)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(raw), `"folder_id":"fld_lenscale"`) || !strings.Contains(string(raw), `"folder_name":"lenscale"`) {
		t.Fatalf("folder share JSON missing folder metadata: %s", raw)
	}

	plainAccess := access
	plainAccess.AgentName = "enyo"
	plainAccess.FolderID = ""
	plainAccess.FolderName = ""
	plainBody, err := shareBodyOf(plainAccess)
	if err != nil {
		t.Fatalf("shareBodyOf plain: %v", err)
	}
	if plainBody.FolderID != "" || plainBody.FolderName != "" {
		t.Fatalf("plain share body kept folder fields: %+v", plainBody)
	}
	rawPlain, err := json.Marshal(plainBody)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(rawPlain), "folder_id") || strings.Contains(string(rawPlain), "folder_name") {
		t.Fatalf("plain share JSON included folder fields: %s", rawPlain)
	}
}

func TestSyncedSharesOfPreservesFolderMetadata(t *testing.T) {
	host := base64.RawURLEncoding.EncodeToString(make([]byte, 16))
	guestFolder := base64.RawURLEncoding.EncodeToString([]byte{1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16})
	guestAgent := base64.RawURLEncoding.EncodeToString([]byte{16, 15, 14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1})
	pub := make([]byte, 32)
	folderBody, ok := account.NewShareBody("https://relay.example", host, pub, guestFolder, "lenscale", "Jerry", "Studio")
	if !ok {
		t.Fatal("NewShareBody folder")
	}
	folderBody = folderBody.WithFolder("fld_lenscale", "lenscale")
	agentBody, ok := account.NewShareBody("https://relay.example", host, pub, guestAgent, "enyo", "Jerry", "Studio")
	if !ok {
		t.Fatal("NewShareBody agent")
	}
	state := syncState{
		AccountID: "acct-1",
		Mirror: account.Mirror{
			Shares: []account.RemoteShare{
				{ID: account.ShareID(host, guestFolder), Rev: 1, Body: folderBody},
				{ID: account.ShareID(host, guestAgent), Rev: 2, Body: agentBody},
			},
		},
	}
	got := syncedSharesOf("acct-1", state, nil, nil)
	if len(got) != 2 {
		t.Fatalf("syncedSharesOf len = %d, want 2", len(got))
	}
	if got[0].FolderID != "fld_lenscale" || got[0].FolderName != "lenscale" || got[0].Local {
		t.Fatalf("synced folder share = %+v", got[0])
	}
	if got[1].FolderID != "" || got[1].FolderName != "" || got[1].Local {
		t.Fatalf("synced agent share = %+v", got[1])
	}
}

func TestFolderShareAgentsFailsClosed(t *testing.T) {
	enyo, jarvis := "enyo", "jarvis"
	agents := []herdrapi.AgentInfo{{PaneID: "p1", Name: &enyo}, {PaneID: "p2", Name: &jarvis}}
	live := &herdrapi.GuestFolderInfo{ID: "fld_1", Name: "lenscale"}

	got, paused, deleted := folderShareAgents(guestAgentMatch{isFolder: true, folder: live, agents: agents, runningSlice: []bool{true, false}}, "fld_1", false)
	if len(got) != 2 || !slices.Equal(paused, []string{"p2"}) || deleted {
		t.Fatalf("live folder: agents %d paused %v deleted %v", len(got), paused, deleted)
	}

	gone := &herdrapi.GuestFolderInfo{ID: "fld_1", Name: "lenscale", Deleted: true}
	if got, paused, deleted := folderShareAgents(guestAgentMatch{isFolder: true, folder: gone, agents: agents, runningSlice: []bool{true, true}}, "fld_1", false); len(got) != 0 || len(paused) != 0 || !deleted {
		t.Fatalf("deleted folder must show no agents: %d %v %v", len(got), paused, deleted)
	}

	// A folder share's listing without folder metadata is never read as a plain one: no rows.
	if got, _, deleted := folderShareAgents(guestAgentMatch{isFolder: true, agents: agents, runningSlice: []bool{true, true}}, "fld_1", false); len(got) != 0 || deleted {
		t.Fatalf("reply without folder metadata must show an empty folder: %d %v", len(got), deleted)
	}
	if got, _, deleted := folderShareAgents(guestAgentMatch{isFolder: true, agents: agents}, "fld_1", true); len(got) != 0 || !deleted {
		t.Fatalf("a saved deleted folder stays deleted: %d %v", len(got), deleted)
	}
	other := &herdrapi.GuestFolderInfo{ID: "fld_2", Name: "other"}
	if got, _, deleted := folderShareAgents(guestAgentMatch{isFolder: true, folder: other, agents: agents, runningSlice: []bool{true, true}}, "fld_1", false); len(got) != 0 || deleted {
		t.Fatalf("another folder's listing must show no agents: %d %v", len(got), deleted)
	}
}

func TestDecodeAgentListFolder(t *testing.T) {
	folder := herdrapi.DecodeAgentListFolder(json.RawMessage(`{"type":"agent_list","agents":[],"folder":{"id":"fld_1","name":"lenscale","deleted":false}}`))
	if folder == nil || folder.ID != "fld_1" || folder.Name != "lenscale" || folder.Deleted {
		t.Fatalf("folder = %+v", folder)
	}
	if deleted := herdrapi.DecodeAgentListFolder(json.RawMessage(`{"type":"agent_list","agents":[],"folder":{"id":"fld_1","name":"lenscale","deleted":true}}`)); deleted == nil || !deleted.Deleted {
		t.Fatalf("deleted folder = %+v", deleted)
	}
	if plain := herdrapi.DecodeAgentListFolder(json.RawMessage(`{"type":"agent_list","agents":[]}`)); plain != nil {
		t.Fatalf("single-agent list decoded a folder: %+v", plain)
	}
}

func TestGuestGrantFolderMembersKeepsEmptyApartFromAbsent(t *testing.T) {
	for in, want := range map[string]bool{
		`{"terminal_id":"","folder_id":"f","folder_members":[]}`: true,
		`{"terminal_id":"","folder_id":"f"}`:                     false,
	} {
		var grant herdrapi.GuestGrantInfoWithFolder
		if err := json.Unmarshal([]byte(in), &grant); err != nil {
			t.Fatal(err)
		}
		out, err := json.Marshal(grant)
		if err != nil {
			t.Fatal(err)
		}
		if got := strings.Contains(string(out), `"folder_members":[]`); got != want {
			t.Fatalf("%s re-encoded as %s", in, out)
		}
	}
}

// A hello carries the folder metadata of its handshake, which can be older
// than an agent list already read: once a list named the folder, a later
// hello must not take the old name back, neither on the link nor saved.
func TestGuestFolderHelloNeverOverwritesAListedRename(t *testing.T) {
	d := newDesk(t.TempDir())
	access := guest.Access{
		GuestID: "grant-folder", GuestName: "nike", MachineLabel: "Studio", OwnerName: "Jerry",
		FolderID: "fld_1", FolderName: "Research", AgentName: "Research",
		Endpoint:   guest.Endpoint{Relay: "https://relay.example", HostID: base64.RawURLEncoding.EncodeToString(make([]byte, 16)), HostPublicKey: make([]byte, 32)},
		AcceptedAt: time.Now().Truncate(time.Second),
	}
	if err := d.guestStore.Save(access); err != nil {
		t.Fatal(err)
	}
	live := access
	d.link = &link{guest: &guest.Transport{}, grantID: access.ID(), guestCtx: context.Background()}
	d.link.access.Store(&live)

	d.guestFolderUpdated(access.ID(), guest.FolderInfo{ID: "fld_1", Name: "Experiments"}, true)
	d.guestFolderUpdated(access.ID(), guest.FolderInfo{ID: "fld_1", Name: "Research"}, false)

	if got := d.link.access.Load().FolderName; got != "Experiments" {
		t.Fatalf("link folder name %q, want the listed Experiments", got)
	}
	saved, err := d.guestStore.List()
	if err != nil || len(saved) != 1 || saved[0].FolderName != "Experiments" {
		t.Fatalf("saved %+v, %v; want the listed Experiments", saved, err)
	}
}

package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"os"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jerryfane/herdrup-desktop/internal/fakeherdr"
	"github.com/jerryfane/herdrup-desktop/internal/herdr"
	"github.com/jerryfane/herdrup-desktop/internal/herdrapi"
)

const (
	testShareSecret = "SecretSecretSecretSecretSecretSecretSecret-"
	testShareCode   = "A1b2-3d4E5f6G7h8I9j0K1l2M3n4O5p_Q7"
	testInviteID    = "invite-1"
)

// shareGateway is the gateway's invites and connections, as McpGateway answers.
type shareGateway struct {
	mu           sync.Mutex
	calls        []string
	finish       map[string]any // the PUT body
	postStatus   int
	postError    string
	putStatus    int
	deleteStatus int
	invites      []map[string]any
	connections  []map[string]any
}

func (g *shareGateway) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.calls = append(g.calls, r.Method+" "+r.URL.Path)
	reply := func(status int, body any) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_ = json.NewEncoder(w).Encode(body)
	}
	switch r.Method + " " + r.URL.Path {
	case "POST /v1/mcp/invites":
		if g.postStatus != 0 {
			reply(g.postStatus, map[string]any{"error": g.postError})
			return
		}
		reply(200, map[string]any{"invite_id": testInviteID, "device_pub": testNodePub(7), "expires_ms": 1, "url": "https://mcp.herdrup.app/i/" + testShareSecret + "/mcp"})
	case "PUT /v1/mcp/invites/" + testInviteID:
		_ = json.NewDecoder(r.Body).Decode(&g.finish)
		if g.putStatus != 0 {
			reply(g.putStatus, map[string]any{"error": "not_draft"})
			return
		}
		reply(200, map[string]any{"ok": true, "expires_ms": 2})
	case "DELETE /v1/mcp/invites/" + testInviteID:
		if g.deleteStatus != 0 {
			reply(g.deleteStatus, map[string]any{"error": "down"})
			return
		}
		reply(200, map[string]any{"ok": true})
	case "GET /v1/mcp/invites":
		reply(200, nonNilMaps(g.invites))
	case "GET /v1/mcp/connections":
		reply(200, nonNilMaps(g.connections))
	default:
		reply(200, map[string]any{"ok": true})
	}
}

func nonNilMaps(m []map[string]any) []map[string]any {
	if m == nil {
		return []map[string]any{}
	}
	return m
}

func (g *shareGateway) called(call string) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	return slices.Contains(g.calls, call)
}

type shareFixture struct {
	desk    *Desk
	gateway *shareGateway
	mcp     *fakeMCPTransport

	mu       sync.Mutex
	guestTTL uint64
	webURL   string
	guestErr bool
}

// setupShare is a desk connected to a herdr with three local agents and one
// behind it (pi), signed in to an account, with the agent folder "ops".
func setupShare(t *testing.T) *shareFixture {
	t.Helper()
	f := &shareFixture{
		gateway: &shareGateway{},
		mcp:     &fakeMCPTransport{mcpGrants: true, hostID: "host-a", nodePub: testNodePub(7), relayURL: "https://guest.herdrup.app/"},
		webURL:  "https://guest.herdrup.app/i#" + testShareCode,
	}
	agent := func(name, pane, terminal string) map[string]any {
		return map[string]any{"pane_id": pane, "terminal_id": terminal, "name": name, "agent_status": "idle"}
	}
	d, _ := federatedDeskAs(t, "Studio Mac", func(s *fakeherdr.Server) {
		original := s.Handle
		s.Handle = func(method string, raw json.RawMessage) (any, *fakeherdr.APIError) {
			switch method {
			case "agent.list":
				far := agent(piID+"/scout", piID+"/w1:p1", piID+"/term_far")
				far["machine_id"], far["machine_label"], far["reachability"] = piID, "pi", "reachable"
				return map[string]any{"type": "agent_list", "agents": []any{
					agent("planner", "w1:p1", "term_1"), agent("coder", "w1:p2", "term_2"), agent("other", "w1:p3", "term_3"), far,
				}}, nil
			case "guest.invite.create":
				var p struct {
					TTL uint64 `json:"ttl_secs"`
				}
				_ = json.Unmarshal(raw, &p)
				f.mu.Lock()
				defer f.mu.Unlock()
				f.guestTTL = p.TTL
				if f.guestErr {
					return nil, &fakeherdr.APIError{Code: "guest_link_unavailable", Message: "no relay"}
				}
				return map[string]any{"type": "guest_invite_created", "invite": map[string]any{"invite_id": "guest-1", "name": "Taylor"}, "url": "herdrup://x", "web_url": f.webURL}, nil
			}
			return original(method, raw)
		}
	})
	d.accountSync.background.Wait() // it reads d.account
	f.desk = d
	id := d.Board().MachineID
	account, _ := setupMCPTestDesk(t, nil, map[string]*fakeMCPTransport{id: f.mcp}, f.gateway.ServeHTTP)
	d.account, d.mcpClientFor = account.account, account.mcpClientFor
	return f
}

type shareAnswer struct {
	ShareURL    string `json:"share_url"`
	ShareReason string `json:"share_reason"`
	WebURL      string `json:"web_url"`
}

func (f *shareFixture) open(t *testing.T, pane string) string {
	t.Helper()
	view, err := f.desk.OpenAgentView(AgentTarget{MachineID: f.desk.Board().MachineID, PaneID: pane}, "share-view")
	if err != nil {
		t.Fatal(err)
	}
	return view.Token
}

func (f *shareFixture) share(t *testing.T) (shareAnswer, error) {
	t.Helper()
	raw, err := f.desk.CreateAgentShareLink(context.Background(), f.open(t, "w1:p1"), "Taylor", "Sam", false)
	return decodeShare(t, raw), err
}

func decodeShare(t *testing.T, raw string) shareAnswer {
	t.Helper()
	var out shareAnswer
	if raw != "" {
		if err := json.Unmarshal([]byte(raw), &out); err != nil {
			t.Fatal(err)
		}
	}
	return out
}

func (f *shareFixture) grantsLeft() int {
	f.mcp.mu.Lock()
	defer f.mcp.mu.Unlock()
	return len(f.mcp.activeGrant)
}

func (f *shareFixture) records(t *testing.T) []shareLinkRecord {
	t.Helper()
	records, err := f.desk.shareLinkRecords()
	if err != nil {
		t.Fatal(err)
	}
	return records
}

func TestShareLinkJoinsChatAndAIApps(t *testing.T) {
	var logged bytes.Buffer
	log.SetOutput(&logged)
	t.Cleanup(func() { log.SetOutput(os.Stderr) })
	f := setupShare(t)
	got, err := f.share(t)
	if err != nil {
		t.Fatal(err)
	}
	if want := "https://mcp.herdrup.app/i/" + testShareSecret + "/" + testShareCode; got.ShareURL != want || got.ShareReason != "" {
		t.Fatalf("answer %+v, want link %s", got, want)
	}
	if len(f.mcp.created) != 1 {
		t.Fatalf("grants made: %+v", f.mcp.created)
	}
	grant := f.mcp.created[0]
	if grant.DevicePub != testNodePub(7) || grant.Label != "Taylor" || grant.TTLSecs != nil || grant.Machine != nil ||
		len(grant.Agents) != 1 || grant.Agents[0].TerminalID != "term_1" {
		t.Fatalf("grant %+v", grant)
	}
	if f.guestTTL != shareLinkTTLSecs {
		t.Fatalf("the chat invite lives %d s, not as long as the AI app part", f.guestTTL)
	}
	raw, _ := json.Marshal(f.gateway.finish)
	for _, want := range []string{`"label":"Taylor"`, `"from":"Sam"`, `"what":"planner"`, `"grant_id":"grant-host-a-1"`, `"relay_url":"https://guest.herdrup.app"`, `"agent_count":1`, `"machine_label":"Studio Mac"`} {
		if !strings.Contains(string(raw), want) {
			t.Errorf("finished invite %s lacks %s", raw, want)
		}
	}
	saved, err := os.ReadFile(f.desk.shareLinksPath())
	if err != nil {
		t.Fatal(err)
	}
	for where, text := range map[string]string{"the log": logged.String(), "share-links.json": string(saved)} {
		if strings.Contains(text, testShareSecret) || strings.Contains(text, testShareCode) {
			t.Errorf("%s holds the link's secret", where)
		}
	}
}

// shareFar shares pi's agent, which is reached through the connected herdr.
func (f *shareFixture) shareFar(t *testing.T) shareAnswer {
	t.Helper()
	raw, err := f.desk.CreateAgentShareLink(context.Background(), f.open(t, piID+"/w1:p1"), "Taylor", "Sam", false)
	if err != nil {
		t.Fatal(err)
	}
	return decodeShare(t, raw)
}

func TestShareLinkOfAnAgentBehindAnotherMachine(t *testing.T) {
	for name, end := range map[string]func(*testing.T, *shareFixture){
		"cancelled": func(t *testing.T, f *shareFixture) {
			if err := f.desk.StopSharedLink(context.Background(), testInviteID, []MCPConnectionMachine{{HostID: "host-pi", GrantID: "grant-host-pi-1"}}); err != nil {
				t.Fatal(err)
			}
		},
		"expired": func(t *testing.T, f *shareFixture) {
			f.gateway.connections = []map[string]any{{"cid": testInviteID, "label": "Taylor", "client_name": "", "machines": []any{}, "created_ms": 1, "ended_ms": 2, "end_reason": mcpExpiredInvite}}
			if _, err := listedLinks(f.desk); err != nil {
				t.Fatal(err)
			}
			waitFor(t, "the clean-up", func() bool { return !f.desk.shareLinksCleaning.Load() })
		},
	} {
		t.Run(name, func(t *testing.T) {
			f := setupShare(t)
			pi := &fakeMCPTransport{hostID: "host-pi", nodePub: testNodePub(8), relayURL: "https://guest.herdrup.app"}
			f.mcp.inner = map[string]*fakeMCPTransport{piID: pi}
			if got := f.shareFar(t); got.ShareURL == "" {
				t.Fatalf("no joined link: %+v", got)
			}
			if len(f.mcp.created) != 0 || len(pi.created) != 1 {
				t.Fatalf("grants made: %d on the machine in between, %d on pi", len(f.mcp.created), len(pi.created))
			}
			if g := pi.created[0]; g.Agents[0].TerminalID != "term_far" || g.MachineLabel != "pi" {
				t.Fatalf("grant %+v", g)
			}
			if finish, _ := json.Marshal(f.gateway.finish); !strings.Contains(string(finish), `"host_id":"host-pi"`) || !strings.Contains(string(finish), `"machine_label":"pi"`) {
				t.Fatalf("finished invite: %s", finish)
			}
			// After a restart only the record knows where the grant is.
			f.desk.mcpHostMachines = nil
			end(t, f)
			if len(pi.activeGrant) != 0 || len(f.records(t)) != 0 {
				t.Fatalf("%d grants and records %v left", len(pi.activeGrant), f.records(t))
			}
		})
	}
}

func TestShareLinkOfAnAgentBehindAnotherMachineNamesTheOldHerdr(t *testing.T) {
	for name, tc := range map[string]struct {
		spoil  func(*shareFixture)
		reason string
	}{
		"its own machine":        {func(f *shareFixture) { f.mcp.inner = map[string]*fakeMCPTransport{} }, "pi: update herdr on it to share with AI apps."},
		"the machine in between": {func(f *shareFixture) { f.mcp.mcpGrants = false }, "Studio Mac: update herdr on it to share with AI apps."},
	} {
		t.Run(name, func(t *testing.T) {
			f := setupShare(t)
			tc.spoil(f)
			got := f.shareFar(t)
			if got.ShareURL != "" || got.ShareReason != tc.reason || got.WebURL != f.webURL {
				t.Fatalf("answer %+v, want reason %q", got, tc.reason)
			}
			if !f.gateway.called("DELETE /v1/mcp/invites/"+testInviteID) || len(f.records(t)) != 0 {
				t.Fatalf("calls %v, records %v", f.gateway.calls, f.records(t))
			}
		})
	}
}

func TestFolderShareLinkGivesItsAgentsNow(t *testing.T) {
	f := setupShare(t)
	d := f.desk
	d.mu.Lock()
	machine := folderBoardLocked(d.link)
	d.link.groups = &groupsStore{supported: true, confirmed: &herdr.Groups{Folders: []herdrapi.AgentGroupFolder{{ID: "fld_1", Name: "ops", Members: []string{"planner", "coder", "gone"}}, {ID: "fld_2", Name: "empty"}}}}
	d.mu.Unlock()

	raw, err := d.CreateFolderShareLink(context.Background(), "fld_1", machine, "Taylor", "Sam", false)
	if err != nil {
		t.Fatal(err)
	}
	if decodeShare(t, raw).ShareURL == "" {
		t.Fatalf("no joined link: %s", raw)
	}
	var terminals []string
	for _, a := range f.mcp.created[0].Agents {
		terminals = append(terminals, a.TerminalID)
	}
	if !slices.Equal(terminals, []string{"term_1", "term_2"}) {
		t.Fatalf("the folder gives %v", terminals)
	}
	if finish, _ := json.Marshal(f.gateway.finish); !strings.Contains(string(finish), `"what":"ops"`) {
		t.Fatalf("finished folder invite: %s", finish)
	}

	raw, err = d.CreateFolderShareLink(context.Background(), "fld_2", machine, "Taylor", "Sam", false)
	if err != nil {
		t.Fatal(err)
	}
	if got := decodeShare(t, raw); got.ShareURL != "" || got.ShareReason != string(shareReasonNoAgents) {
		t.Fatalf("an empty folder: %+v", got)
	}
	if _, err := d.CreateFolderShareLink(context.Background(), "fld_1", "another", "Taylor", "Sam", false); !errors.Is(err, errFolderMachineChanged) {
		t.Fatalf("another machine's folder: %v", err)
	}
}

// Whatever stops the AI app part, the chat link is still made, the answer says
// why, and nothing usable stays on the machine or the gateway.
func TestShareLinkWithoutAIAppsIsStillAChatLink(t *testing.T) {
	withdraw := "DELETE /v1/mcp/invites/" + testInviteID
	for name, tc := range map[string]struct {
		spoil     func(*shareFixture)
		reason    shareLinkReason
		withdrawn bool
	}{
		"signed out":     {func(f *shareFixture) { _ = f.desk.account.SignOut(context.Background()) }, shareReasonSignedOut, false},
		"old gateway":    {func(f *shareFixture) { f.gateway.postStatus, f.gateway.postError = 404, "not_found" }, shareReasonNotOffered, false},
		"too many open":  {func(f *shareFixture) { f.gateway.postStatus, f.gateway.postError = 409, "too_many_invites" }, shareReasonTooMany, false},
		"old herdr":      {func(f *shareFixture) { f.mcp.mcpGrants = false }, shareReasonOldHerdr, true},
		"finish refused": {func(f *shareFixture) { f.gateway.putStatus = 409 }, shareReasonFailed, true},
		"long chat link": {func(f *shareFixture) { f.webURL = "https://guest.herdrup.app/i#" + strings.Repeat("a", 300) }, shareReasonOldHerdr, true},
		"other relay":    {func(f *shareFixture) { f.webURL = "https://relay.example/i#" + testShareCode }, shareReasonOldHerdr, true},
	} {
		t.Run(name, func(t *testing.T) {
			f := setupShare(t)
			tc.spoil(f)
			got, err := f.share(t)
			if err != nil {
				t.Fatal(err)
			}
			if got.ShareURL != "" || got.ShareReason != string(tc.reason) || got.WebURL != f.webURL {
				t.Fatalf("answer %+v, want reason %q", got, tc.reason)
			}
			if f.gateway.called(withdraw) != tc.withdrawn {
				t.Errorf("invite withdrawn: %v, want %v", !tc.withdrawn, tc.withdrawn)
			}
			if f.grantsLeft() != 0 || len(f.records(t)) != 0 {
				t.Errorf("%d grants and %d records left", f.grantsLeft(), len(f.records(t)))
			}
		})
	}
}

func TestShareLinkGuestFailureTakesTheAIAppPartBack(t *testing.T) {
	f := setupShare(t)
	f.guestErr = true
	if _, err := f.share(t); err == nil {
		t.Fatal("a share without a chat invite succeeded")
	}
	if len(f.mcp.created) != 1 || f.grantsLeft() != 0 {
		t.Fatalf("%d grants made, %d left", len(f.mcp.created), f.grantsLeft())
	}
	if !f.gateway.called("DELETE /v1/mcp/invites/" + testInviteID) {
		t.Fatal("the invite was not withdrawn")
	}
}

// A machine out of reach while cancelling keeps the share listed, so that it
// can be tried again; the link itself is already dead.
func TestStopSharedLinkWithdrawsFirstAndKeepsWhatFailed(t *testing.T) {
	f := setupShare(t)
	if _, err := f.share(t); err != nil {
		t.Fatal(err)
	}
	machines := []MCPConnectionMachine{{HostID: "host-a", GrantID: "grant-host-a-1", MachineLabel: "Studio Mac", AgentCount: 1}}
	f.mcp.revokeErr = io.ErrUnexpectedEOF
	if err := f.desk.StopSharedLink(context.Background(), testInviteID, machines); err == nil {
		t.Fatal("a grant that could not be revoked was reported as stopped")
	}
	if !f.gateway.called("DELETE /v1/mcp/invites/"+testInviteID) || f.gateway.called("DELETE /v1/mcp/connections/"+testInviteID) || len(f.records(t)) != 1 {
		t.Fatalf("calls %v, records %v", f.gateway.calls, f.records(t))
	}
	f.mcp.revokeErr = nil
	if err := f.desk.StopSharedLink(context.Background(), testInviteID, machines); err != nil {
		t.Fatal(err)
	}
	if f.grantsLeft() != 0 || len(f.records(t)) != 0 || !f.gateway.called("DELETE /v1/mcp/connections/"+testInviteID) {
		t.Fatalf("%d grants left, records %v, calls %v", f.grantsLeft(), f.records(t), f.gateway.calls)
	}
}

// A share outlives the sign-in it was made with: signed out, or under another
// account, it is still listed and still ended on its machine. The gateway is
// told once its account is back, and the share is not listed again.
func TestSharesOfAnAccountNotSignedInAreListedAndEnded(t *testing.T) {
	for name, signOut := range map[string]bool{"signed out": true, "another account": false} {
		t.Run(name, func(t *testing.T) {
			f := setupShare(t)
			d := f.desk
			if _, err := f.share(t); err != nil {
				t.Fatal(err)
			}
			if signOut {
				_ = d.account.SignOut(context.Background())
			} else {
				r := f.records(t)[0]
				r.Account = "acct-2"
				if err := d.putShareLink(r); err != nil {
					t.Fatal(err)
				}
			}
			list, err := d.SharedLinks(context.Background())
			if err != nil || list.SignedIn == signOut {
				t.Fatalf("signed in %v, %v", list.SignedIn, err)
			}
			links := list.Links
			if len(links) != 1 || links[0].Name != "Taylor" || !links[0].Known || !links[0].Recorded || links[0].Open || len(links[0].Machines) != 1 || links[0].Machines[0].MachineLabel == "" {
				t.Fatalf("links %+v", links)
			}

			f.mcp.revokeErr = io.ErrUnexpectedEOF
			if err := d.StopSharedLink(context.Background(), testInviteID, links[0].Machines); err == nil {
				t.Fatal("a grant that could not be revoked was reported as stopped")
			}
			if links, _ = listedLinks(d); len(links) != 1 {
				t.Fatalf("what is still shared is no longer listed: %+v", links)
			}
			f.mcp.revokeErr = nil
			if err := d.StopSharedLink(context.Background(), testInviteID, links[0].Machines); err != nil {
				t.Fatal(err)
			}
			if f.grantsLeft() != 0 || f.gateway.called("DELETE /v1/mcp/invites/"+testInviteID) {
				t.Fatalf("%d grants left, calls %v", f.grantsLeft(), f.gateway.calls)
			}
			if links, _ = listedLinks(d); len(links) != 0 {
				t.Fatalf("a stopped share is listed: %+v", links)
			}
		})
	}
}

// Removed under AI apps, or ended at the gateway: nothing of it is listed after
// signing out, and a grant left behind is taken away.
func TestAnEndedAIAppIsNotListedAfterSigningOut(t *testing.T) {
	for name, end := range map[string]func(*testing.T, *shareFixture){
		"removed under AI apps": func(t *testing.T, f *shareFixture) {
			machines := []MCPConnectionMachine{{HostID: "host-a", GrantID: "grant-host-a-1", MachineLabel: "Studio Mac", AgentCount: 1}}
			if err := f.desk.MCPConnectionRevoke(context.Background(), testInviteID, machines); err != nil {
				t.Fatal(err)
			}
		},
		"ended at the gateway": func(t *testing.T, f *shareFixture) {
			f.gateway.connections = []map[string]any{{"cid": testInviteID, "label": "Taylor", "client_name": "Claude", "machines": []any{}, "created_ms": 1, "ended_ms": 2, "end_reason": "idle"}}
			if links, err := listedLinks(f.desk); err != nil || len(links) != 0 {
				t.Fatalf("links %+v, %v", links, err)
			}
			waitFor(t, "the clean-up", func() bool { return !f.desk.shareLinksCleaning.Load() && len(f.records(t)) == 0 })
			if f.gateway.called("DELETE /v1/mcp/connections/" + testInviteID) {
				t.Error("the ended connection, which names its app in the chat, was deleted")
			}
		},
	} {
		t.Run(name, func(t *testing.T) {
			f := setupShare(t)
			if _, err := f.share(t); err != nil {
				t.Fatal(err)
			}
			end(t, f)
			_ = f.desk.account.SignOut(context.Background())
			links, err := listedLinks(f.desk)
			if err != nil || len(links) != 0 || f.grantsLeft() != 0 {
				t.Fatalf("links %+v, %d grants, %v", links, f.grantsLeft(), err)
			}
		})
	}
}

// Ended while its account was signed out, or given up while the gateway was
// down: the link is withdrawn with the next list, and is not shown meanwhile.
func TestAnEndedShareIsWithdrawnWithTheNextList(t *testing.T) {
	f := setupShare(t)
	f.guestErr = true
	f.gateway.deleteStatus = 503
	if _, err := f.share(t); err == nil {
		t.Fatal("a share without a chat invite succeeded")
	}
	if f.grantsLeft() != 0 || len(f.records(t)) != 1 {
		t.Fatalf("%d grants left, records %v", f.grantsLeft(), f.records(t))
	}
	f.gateway.deleteStatus = 0
	f.gateway.calls = nil
	f.gateway.invites = []map[string]any{{"invite_id": testInviteID, "label": "Taylor", "from": "Sam", "machines": []any{}, "created_ms": 5, "expires_ms": 9}}
	links, err := listedLinks(f.desk)
	if err != nil {
		t.Fatal(err)
	}
	if len(links) != 0 {
		t.Fatalf("an ended share is listed: %+v", links)
	}
	waitFor(t, "the withdrawal", func() bool { return !f.desk.shareLinksCleaning.Load() && len(f.records(t)) == 0 })
	if !f.gateway.called("DELETE /v1/mcp/invites/" + testInviteID) {
		t.Fatalf("calls %v", f.gateway.calls)
	}
}

func TestSharedLinksTellSharesFromOtherConnections(t *testing.T) {
	f := setupShare(t)
	if _, err := f.share(t); err != nil {
		t.Fatal(err)
	}
	f.gateway.invites = []map[string]any{{"invite_id": testInviteID, "label": "Taylor", "from": "Sam", "machines": []any{}, "created_ms": 5, "expires_ms": 9}}
	f.gateway.connections = []map[string]any{
		{"cid": "own-app", "label": "Claude", "client_name": "Claude", "machines": []any{}, "created_ms": 1, "last_used_ms": 3},
		{"cid": "old", "label": "Old", "client_name": "Claude", "machines": []any{}, "created_ms": 1, "ended_ms": 2, "end_reason": "revoked"},
	}
	links, err := listedLinks(f.desk)
	if err != nil {
		t.Fatal(err)
	}
	if len(links) != 2 || links[0].ID != "own-app" || links[0].Known || links[0].Open {
		t.Fatalf("links %+v", links)
	}
	if l := links[1]; l.ID != testInviteID || !l.Known || !l.Open || l.GuestInviteID != "guest-1" || !slices.Equal(l.Agents, []string{"planner"}) || l.ExpiresMs != 9 {
		t.Fatalf("the open link %+v", l)
	}

	// Opened, and renamed on the AI apps page: still Taylor's.
	f.gateway.invites = nil
	f.gateway.connections = []map[string]any{{"cid": testInviteID, "label": "Renamed", "client_name": "Orca", "machines": []any{}, "created_ms": 6, "last_used_ms": 7}}
	links, err = listedLinks(f.desk)
	if err != nil {
		t.Fatal(err)
	}
	if len(links) != 1 || links[0].Open || links[0].Name != "Taylor" || links[0].ClientName != "Orca" || links[0].LastUsedMs != 7 {
		t.Fatalf("the opened link %+v", links)
	}
}

// Grants have no life of their own, so the list takes away those of links that
// expired unused, and of shares the app was stopped in the middle of. A share
// just being made, and one of another account, are left alone.
func TestSharedLinksCleanUpAfterExpiredLinks(t *testing.T) {
	f := setupShare(t)
	d := f.desk
	id := d.Board().MachineID
	hourAgo := time.Now().Add(-time.Hour).UnixMilli()
	f.mcp.activeGrant = map[string]bool{"g-expired": true, "g-orphan": true, "g-fresh": true, "g-other": true}
	for _, r := range []shareLinkRecord{
		{ID: "orphan", Account: "acct-1", CreatedMs: hourAgo, Grants: []shareLinkGrant{{HostID: "host-a", GrantID: "g-orphan", MachineID: id}}},
		{ID: "fresh", Account: "acct-1", CreatedMs: time.Now().UnixMilli(), Grants: []shareLinkGrant{{HostID: "host-a", GrantID: "g-fresh", MachineID: id}}},
		{ID: "other", Account: "acct-2", CreatedMs: hourAgo, Abandoned: true, Grants: []shareLinkGrant{{HostID: "host-a", GrantID: "g-other", MachineID: id}}},
	} {
		if err := d.putShareLink(r); err != nil {
			t.Fatal(err)
		}
	}
	// Made on another computer: no record here, only the gateway's entry.
	f.gateway.connections = []map[string]any{{
		"cid": "expired", "label": "Taylor", "client_name": "", "created_ms": 1, "ended_ms": 2, "end_reason": "expired_unredeemed",
		"machines": []any{map[string]any{"host_id": "host-a", "grant_id": "g-expired", "machine_label": "Studio Mac", "agent_count": 1}},
	}}
	links, err := listedLinks(d)
	if err != nil {
		t.Fatal(err)
	}
	if len(links) != 0 {
		t.Fatalf("an expired link is listed: %+v", links)
	}
	waitFor(t, "the clean-up", func() bool { return !d.shareLinksCleaning.Load() && f.grantsLeft() == 2 })
	if !f.mcp.activeGrant["g-fresh"] || !f.mcp.activeGrant["g-other"] {
		t.Fatalf("grants left %v", f.mcp.activeGrant)
	}
	if !f.gateway.called("DELETE /v1/mcp/connections/expired") || len(f.records(t)) != 2 {
		t.Fatalf("calls %v, records %v", f.gateway.calls, f.records(t))
	}
}

func listedLinks(d *Desk) ([]SharedLink, error) {
	list, err := d.SharedLinks(context.Background())
	return list.Links, err
}

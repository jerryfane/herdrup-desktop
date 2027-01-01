package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/jerryfane/herdrup-desktop/internal/account"
	"github.com/jerryfane/herdrup-desktop/internal/engine"
	"github.com/jerryfane/herdrup-desktop/internal/herdrapi"
)

const (
	// shareLinkTTLSecs is how long an unused link lives: the longest herdr
	// takes for a guest invite, and the gateway's life of a finished invite.
	shareLinkTTLSecs = 7 * 24 * 60 * 60
	// shareLinkSettle is how old a share must be before a missing invite means
	// it is over: a gateway draft, which its list leaves out, lives 15 minutes.
	shareLinkSettle = 20 * time.Minute

	mcpInvitesPath = "/v1/mcp/invites"
	// mcpExpiredInvite is the end_reason of an invite nobody used, which the
	// gateway lists as an ended connection without a client name.
	mcpExpiredInvite = "expired_unredeemed"
)

var (
	mcpInviteURL    = regexp.MustCompile(`^https://mcp\.herdrup\.app/i/[A-Za-z0-9_-]{43}/mcp$`)
	guestInviteCode = regexp.MustCompile(`^[A-Za-z0-9_-]{34}$`)
)

// shareLinkGrant is one grant of a share, with the machine it is on
// (encodeMCPMachineID).
type shareLinkGrant struct {
	HostID    string `json:"host_id"`
	GrantID   string `json:"grant_id"`
	MachineID string `json:"machine_id"`
}

// shareLinkRecord remembers one share made on this computer. The gateway does
// not say which connections came from an invite, nor where a grant lives. It
// holds no secret: never the link or any part of it.
type shareLinkRecord struct {
	ID            string           `json:"id"`
	Account       string           `json:"account"`
	Name          string           `json:"name"`
	Agents        []string         `json:"agents"`
	GuestInviteID string           `json:"guest_invite_id,omitempty"`
	CreatedMs     int64            `json:"created_ms"`
	Grants        []shareLinkGrant `json:"grants"`
	// Abandoned: ended, but the gateway could not be told. The next Shared list
	// of its account does.
	Abandoned bool `json:"abandoned,omitempty"`
}

// SharedLink is the AI app part of one share: a link nobody opened yet (Open),
// or the connection made from it. Known: made on this computer. Recorded: its
// account is not signed in here, so only this computer's record says it exists
// and nobody knows whether it was opened.
type SharedLink struct {
	ID            string                 `json:"id"`
	Name          string                 `json:"name"`
	Open          bool                   `json:"open"`
	Known         bool                   `json:"known"`
	Recorded      bool                   `json:"recorded,omitempty"`
	ClientName    string                 `json:"clientName,omitempty"`
	Agents        []string               `json:"agents"`
	Machines      []MCPConnectionMachine `json:"machines"`
	GuestInviteID string                 `json:"guestInviteId,omitempty"`
	CreatedMs     int64                  `json:"createdMs"`
	ExpiresMs     int64                  `json:"expiresMs,omitempty"`
	LastUsedMs    int64                  `json:"lastUsedMs,omitempty"`
}

// SharedLinkList is what SharedLinks found. Without SignedIn nobody was asked
// for the AI apps shared on another computer, so they are missing.
type SharedLinkList struct {
	Links    []SharedLink `json:"links"`
	SignedIn bool         `json:"signedIn"`
}

func (d *Desk) shareLinksPath() string { return filepath.Join(d.dir, "share-links.json") }

func (d *Desk) readShareLinks() ([]shareLinkRecord, error) {
	raw, err := os.ReadFile(d.shareLinksPath())
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var out []shareLinkRecord
	if err := json.Unmarshal(raw, &out); err != nil {
		log.Printf("share-links.json is unreadable, starting over: %v", err)
		return nil, nil
	}
	return out, nil
}

func (d *Desk) shareLinkRecords() ([]shareLinkRecord, error) {
	d.shareLinksMu.Lock()
	defer d.shareLinksMu.Unlock()
	return d.readShareLinks()
}

func (d *Desk) changeShareLinks(change func([]shareLinkRecord) []shareLinkRecord) error {
	d.shareLinksMu.Lock()
	defer d.shareLinksMu.Unlock()
	records, err := d.readShareLinks()
	if err != nil {
		return err
	}
	raw, err := json.Marshal(change(records))
	if err != nil {
		return err
	}
	return writeFileAtomic(d.shareLinksPath(), raw)
}

func (d *Desk) putShareLink(record shareLinkRecord) error {
	return d.changeShareLinks(func(all []shareLinkRecord) []shareLinkRecord {
		if i := slices.IndexFunc(all, func(r shareLinkRecord) bool { return r.ID == record.ID }); i >= 0 {
			all[i] = record
			return all
		}
		return append(all, record)
	})
}

func (d *Desk) dropShareLink(id string) error {
	records, err := d.shareLinkRecords()
	if err != nil || !slices.ContainsFunc(records, func(r shareLinkRecord) bool { return r.ID == id }) {
		return err
	}
	return d.changeShareLinks(func(all []shareLinkRecord) []shareLinkRecord {
		return slices.DeleteFunc(all, func(r shareLinkRecord) bool { return r.ID == id })
	})
}

// shareLinkReason is why a share has no AI app part, in the person's words.
type shareLinkReason string

func (r shareLinkReason) Error() string { return string(r) }

const (
	shareReasonSignedOut  shareLinkReason = "Sign in to HerdrUp in Settings to share with AI apps too."
	shareReasonNotOffered shareLinkReason = "Sharing with AI apps isn't available yet."
	shareReasonTooMany    shareLinkReason = "You have 20 links nobody opened yet. Cancel one in Settings under Shared to share with AI apps too."
	shareReasonOldHerdr   shareLinkReason = "Update herdr on this machine to share with AI apps too."
	shareReasonNoAgents   shareLinkReason = "No agent is running in this folder, so AI apps have nothing to use."
	shareReasonUnsaved    shareLinkReason = "Save this machine in HerdrUp to share with AI apps too."
	shareReasonSession    shareLinkReason = "AI apps can only use agents in this machine's usual session."
	shareReasonFailed     shareLinkReason = "The AI app part couldn't be set up. Try again later."
)

// shareReasonUpdate is shareReasonOldHerdr naming the machine, for a share that
// takes two of them.
func shareReasonUpdate(name string) shareLinkReason {
	return shareLinkReason(name + ": update herdr on it to share with AI apps.")
}

// shareLinkTarget is what a share gives AI apps: agents of one machine, or of
// one (inner) behind it.
type shareLinkTarget struct {
	machineID string
	session   string
	inner     string // the machine behind machineID the agent runs on, or ""
	label     string // inner's name for the person
	what      string // the agent's or folder's name for the person
	agents    []herdrapi.McpAgentTarget
	names     []string
}

// CreateAgentShareLink makes one link to chat with the open agent in the
// browser or to use it from an AI app. It returns CreateGuestInvite's JSON plus
// share_url, the joined link, or share_reason, why the link is for chat only.
func (d *Desk) CreateAgentShareLink(ctx context.Context, token, name, ownerName string, shareGram bool) (string, error) {
	v, err := d.agentView(token)
	if err != nil {
		return "", err
	}
	ctx, cancel := viewRequest(ctx, v.ctx)
	defer cancel()
	target := shareLinkTarget{
		machineID: v.at.link.id, session: v.session,
		names: []string{v.guestShare.details.AgentName},
		what:  v.guestShare.details.AgentName,
	}
	terminal := v.memberTerminal
	if v.guestShare.machine != nil {
		target.inner = *v.guestShare.machine
		target.label = v.guestShare.details.MachineLabel
		terminal = strings.TrimPrefix(terminal, target.inner+"/")
	}
	if terminal != "" {
		target.agents = []herdrapi.McpAgentTarget{{TerminalID: terminal}}
	}
	return d.createShareLink(ctx, name, ownerName, target, func(ttl *uint64) (string, error) {
		return d.createGuestInvite(ctx, token, name, ownerName, shareGram, ttl)
	})
}

// CreateFolderShareLink is CreateAgentShareLink for a folder on machine
// (CreateGuestFolderInvite). An AI app gets the agents in the folder now.
func (d *Desk) CreateFolderShareLink(ctx context.Context, folderID, machine, name, ownerName string, shareGram bool) (string, error) {
	d.mu.Lock()
	l := d.link
	if l == nil || machine == "" || folderBoardLocked(l) != machine {
		d.mu.Unlock()
		return "", errFolderMachineChanged
	}
	target := shareLinkTarget{machineID: l.id, session: l.session}
	if l.groups != nil {
		if doc := l.groups.document(); doc != nil {
			if i := slices.IndexFunc(doc.Folders, func(f herdrapi.AgentGroupFolder) bool { return f.ID == folderID }); i >= 0 {
				target.names = folderLiveMembers(doc.Folders[i].Members, l.agents)
				target.what = doc.Folders[i].Name
			}
		}
	}
	for _, a := range l.agents {
		if a.MachineID == nil && a.Archived == nil && a.SessionTransfer == nil && a.TerminalID != "" && a.Name != nil && slices.Contains(target.names, *a.Name) {
			target.agents = append(target.agents, herdrapi.McpAgentTarget{TerminalID: a.TerminalID})
		}
	}
	d.mu.Unlock()
	return d.createShareLink(ctx, name, ownerName, target, func(ttl *uint64) (string, error) {
		return d.createGuestFolderInvite(ctx, folderID, machine, name, ownerName, shareGram, ttl)
	})
}

func (d *Desk) createShareLink(ctx context.Context, name, ownerName string, target shareLinkTarget, createGuest func(ttl *uint64) (string, error)) (string, error) {
	record, link, err := d.createMCPInvite(ctx, shareLabel(name), shareLabel(ownerName), target)
	var reason shareLinkReason
	if err != nil && !errors.As(err, &reason) {
		log.Printf("share-link: AI app part: %v", err)
		reason = shareReasonFailed
	}
	ttl := uint64(shareLinkTTLSecs)
	raw, err := createGuest(&ttl)
	if err != nil {
		if reason == "" {
			d.undoShareLink(record)
		}
		return "", err
	}
	out := map[string]json.RawMessage{}
	var created struct {
		Invite struct {
			ID string `json:"invite_id"`
		} `json:"invite"`
		WebURL string `json:"web_url"`
	}
	if err := errors.Join(json.Unmarshal([]byte(raw), &out), json.Unmarshal([]byte(raw), &created)); err != nil {
		if reason == "" {
			d.undoShareLink(record)
		}
		return "", err
	}
	if reason == "" {
		code := shortGuestCode(created.WebURL)
		record.GuestInviteID = created.Invite.ID
		if code == "" {
			reason = shareReasonOldHerdr
			if target.inner != "" {
				reason = shareReasonUpdate(target.label)
			}
		} else if err := d.putShareLink(record); err != nil {
			log.Printf("share-link: remember share: %v", err)
			reason = shareReasonFailed
		}
		if reason != "" {
			d.undoShareLink(record)
		} else {
			out["share_url"], _ = json.Marshal(strings.TrimSuffix(link, "mcp") + code)
		}
	}
	if reason != "" {
		out["share_reason"], _ = json.Marshal(string(reason))
	}
	joined, err := json.Marshal(out)
	return string(joined), err
}

// shortGuestCode is the code of a short guest link, in its #CODE or /CODE form;
// "" for the long older form, which cannot be joined.
func shortGuestCode(webURL string) string {
	u, err := url.Parse(webURL)
	if err != nil || u.Scheme != "https" || u.Host != "guest.herdrup.app" {
		return ""
	}
	code := u.Fragment
	if code == "" {
		code, _ = strings.CutPrefix(u.Path, "/i/")
	} else if u.Path != "/i" {
		return ""
	}
	if !guestInviteCode.MatchString(code) {
		return ""
	}
	return code
}

// createMCPInvite makes the AI app part: a gateway invite, a grant for its
// device key, then the invite finished with that grant. On an error nothing
// usable is left. The returned link is a secret: never logged or stored.
func (d *Desk) createMCPInvite(ctx context.Context, name, from string, target shareLinkTarget) (record shareLinkRecord, link string, err error) {
	if name == "" || from == "" {
		return record, "", shareReasonFailed // herdr refuses the chat invite with its own words
	}
	if len(target.agents) == 0 {
		return record, "", shareReasonNoAgents
	}
	saved, err := d.savedMachines()
	if err != nil {
		return record, "", err
	}
	i := slices.IndexFunc(saved, func(m Machine) bool { return machineID(m) == target.machineID })
	if i < 0 {
		return record, "", shareReasonUnsaved
	}
	machine := saved[i]
	// The grant client is on the saved session; the agent ids are the board's.
	if sessionKey(machine.Session) != sessionKey(target.session) {
		return record, "", shareReasonSession
	}
	session, err := d.account.Current()
	if err != nil {
		return record, "", err
	}
	if session == nil {
		return record, "", shareReasonSignedOut
	}

	status, raw, err := d.mcpInviteDo(ctx, http.MethodPost, "", nil)
	if err != nil {
		return record, "", err
	}
	switch status {
	case http.StatusOK:
	case http.StatusNotFound:
		return record, "", shareReasonNotOffered
	case http.StatusConflict:
		return record, "", shareReasonTooMany
	default:
		return record, "", mcpGatewayError(status, raw)
	}
	var draft struct {
		ID        string `json:"invite_id"`
		DevicePub string `json:"device_pub"`
		URL       string `json:"url"`
	}
	// The body holds the secret link: its errors never quote it.
	if json.Unmarshal(raw, &draft) != nil || !mcpIDPattern.MatchString(draft.ID) || draft.DevicePub == "" || !mcpInviteURL.MatchString(draft.URL) {
		return record, "", errors.New("unexpected MCP gateway invite response")
	}
	record = shareLinkRecord{ID: draft.ID, Account: session.AccountID, Name: name, Agents: target.names, CreatedMs: time.Now().UnixMilli()}
	defer func() {
		if err != nil {
			d.undoShareLink(record)
		}
	}()

	machineName := inviteLabel(machine)
	if target.inner != "" {
		machineName = target.label
	}
	grant, err := d.createShareGrant(ctx, machine, target, herdrapi.McpGrantCreateParams{
		Label: name, DevicePub: draft.DevicePub, Agents: target.agents, MachineLabel: machineName,
		Machine: optionalMachine(target.inner),
	})
	if err != nil {
		return record, "", err
	}
	record.Grants = []shareLinkGrant{{HostID: grant.HostID, GrantID: grant.GrantID, MachineID: encodeMCPMachineID(target.machineID, target.inner)}}
	// Remembered before the invite can be used, so that a share left half made
	// is cleaned up when the Shared list loads.
	if err = d.putShareLink(record); err != nil {
		return record, "", err
	}

	count := len(grant.Agents)
	if count == 0 {
		count = len(target.agents)
	}
	status, raw, err = d.mcpInviteDo(ctx, http.MethodPut, draft.ID, struct {
		Label    string                     `json:"label"`
		From     string                     `json:"from"`
		What     string                     `json:"what,omitempty"`
		Machines []mcpApproveMachinePayload `json:"machines"`
	}{name, from, shareLabel(target.what), []mcpApproveMachinePayload{{
		HostID: grant.HostID, NodePub: grant.NodePub, RelayURL: strings.TrimRight(grant.RelayURL, "/"),
		GrantID: grant.GrantID, MachineLabel: machineName, AgentCount: count,
	}}})
	if err == nil && status != http.StatusOK {
		err = mcpGatewayError(status, raw)
	}
	if err != nil {
		return record, "", err
	}
	return record, draft.URL, nil
}

func (d *Desk) createShareGrant(ctx context.Context, machine Machine, target shareLinkTarget, params herdrapi.McpGrantCreateParams) (herdrapi.ResponseResultMcpGrantCreated, error) {
	var none, grant herdrapi.ResponseResultMcpGrantCreated
	err := d.withMCPClient(ctx, machine, func(ctx context.Context, client *engine.Client) (err error) {
		grant, err = client.MCPGrantCreate(ctx, params)
		return err
	})
	if errors.Is(err, errMCPHerdrTooOld) {
		if target.inner != "" {
			return none, shareReasonUpdate(inviteLabel(machine))
		}
		return none, shareReasonOldHerdr
	}
	if target.inner != "" && herdrLacksMethod(err) {
		return none, shareReasonUpdate(target.label)
	}
	if err != nil {
		return none, err
	}
	id := encodeMCPMachineID(target.machineID, target.inner)
	d.rememberMCPHostMachine(grant.HostID, id)
	if target.inner != "" {
		d.rememberMCPMachineLabel(id, target.label)
	}
	return grant, nil
}

// undoShareLink takes back the AI app part of a share whose link nobody got.
// What cannot be undone now stays recorded, and the next Shared list tries it.
func (d *Desk) undoShareLink(record shareLinkRecord) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*mcpMachineTimeout)
	defer cancel()
	status, _, err := d.mcpInviteDo(ctx, http.MethodDelete, record.ID, nil)
	withdrawn := err == nil && (status == http.StatusOK || status == http.StatusNotFound)
	if !withdrawn {
		log.Printf("share-link: withdraw invite: HTTP %d, %v", status, err)
	}
	if len(record.Grants) == 0 {
		return
	}
	if err := d.revokeShareGrants(ctx, record.Grants); err != nil {
		log.Printf("share-link: undo: %v", err)
	} else {
		record.Grants = nil
	}
	if !withdrawn || len(record.Grants) > 0 {
		record.Abandoned = true
		if err := d.putShareLink(record); err != nil {
			log.Printf("share-link: remember share to undo: %v", err)
		}
		return
	}
	if err := d.dropShareLink(record.ID); err != nil {
		log.Printf("share-link: forget share: %v", err)
	}
}

// revokeShareGrants revokes grants where they were made. A grant already gone
// counts as revoked.
func (d *Desk) revokeShareGrants(ctx context.Context, grants []shareLinkGrant) error {
	saved, err := d.savedMachines()
	if err != nil {
		return err
	}
	var failed []error
	for _, g := range grants {
		d.rememberMCPHostMachine(g.HostID, g.MachineID)
		if err := d.revokeGrantOnMachines(ctx, MCPConnectionMachine{HostID: g.HostID, GrantID: g.GrantID}, saved); err != nil {
			failed = append(failed, err)
		}
	}
	return errors.Join(failed...)
}

func (d *Desk) savedMachines() ([]Machine, error) {
	d.storeMu.Lock()
	defer d.storeMu.Unlock()
	st, err := d.load()
	return st.Machines, err
}

func (d *Desk) mcpInviteDo(ctx context.Context, method, id string, body any) (int, []byte, error) {
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	path := mcpInvitesPath
	if id != "" {
		path += "/" + url.PathEscape(id)
	}
	status, raw, err := d.mcpGatewayDo(ctx, mcpGatewayOrigin, method, path, body)
	if errors.Is(err, account.ErrSignedOut) {
		err = shareReasonSignedOut
	}
	return status, raw, err
}

// recordedLinks are the shares made on this computer under an account other
// than the one signed in ("" for none). The gateway does not list them here,
// but their grants still give access, and can be ended without it.
func (d *Desk) recordedLinks(records []shareLinkRecord, accountID string) []SharedLink {
	out := []SharedLink{}
	saved, err := d.savedMachines()
	if err != nil {
		log.Printf("share-link: machine names: %v", err)
	}
	for _, r := range records {
		if r.Account == accountID || r.Abandoned {
			continue
		}
		machines := make([]MCPConnectionMachine, 0, len(r.Grants))
		for _, g := range r.Grants {
			hub, inner, _ := parseMCPMachineID(g.MachineID)
			label := d.lookupMCPMachineLabel(g.MachineID)
			if i := slices.IndexFunc(saved, func(m Machine) bool { return machineID(m) == hub }); inner == "" && i >= 0 {
				label = inviteLabel(saved[i])
			}
			machines = append(machines, MCPConnectionMachine{HostID: g.HostID, MachineLabel: label, GrantID: g.GrantID, AgentCount: len(r.Agents)})
		}
		out = append(out, SharedLink{ID: r.ID, Name: r.Name, Known: true, Recorded: true, Agents: nonNil(r.Agents),
			Machines: machines, GuestInviteID: r.GuestInviteID, CreatedMs: r.CreatedMs})
	}
	return out
}

// SharedLinks lists the AI app part of every share: links nobody opened yet,
// live connections, and what this computer shared under another account or
// before signing out (Recorded). A connection not made on this computer has
// Known false; the page can only tell it by its name. It also starts taking
// away what links that are over left on the machines.
func (d *Desk) SharedLinks(ctx context.Context) (SharedLinkList, error) {
	session, err := d.account.Current()
	if err != nil {
		return SharedLinkList{}, err
	}
	records, err := d.shareLinkRecords()
	if err != nil {
		return SharedLinkList{}, err
	}
	// After a restart only the record knows the machines behind others.
	for _, r := range records {
		for _, g := range r.Grants {
			if d.lookupMCPHostMachine(g.HostID) == "" {
				d.rememberMCPHostMachine(g.HostID, g.MachineID)
			}
		}
	}
	if session == nil {
		return SharedLinkList{Links: d.recordedLinks(records, "")}, nil
	}
	// Invites before connections: a link opened in between shows up as a
	// connection, never as missing from both.
	status, raw, err := d.mcpInviteDo(ctx, http.MethodGet, "", nil)
	if errors.Is(err, shareReasonSignedOut) { // the sign-in was ended elsewhere
		return SharedLinkList{Links: d.recordedLinks(records, "")}, nil
	}
	if err != nil {
		return SharedLinkList{}, err
	}
	if status == http.StatusNotFound {
		return SharedLinkList{Links: d.recordedLinks(records, session.AccountID), SignedIn: true}, nil // a gateway from before invites
	}
	if status != http.StatusOK {
		return SharedLinkList{}, mcpGatewayError(status, raw)
	}
	var invites []struct {
		ID        string                 `json:"invite_id"`
		Label     string                 `json:"label"`
		Machines  []MCPConnectionMachine `json:"machines"`
		CreatedMs int64                  `json:"created_ms"`
		ExpiresMs int64                  `json:"expires_ms"`
	}
	if err := json.Unmarshal(raw, &invites); err != nil {
		return SharedLinkList{}, fmt.Errorf("unexpected MCP gateway invites response: %w", err)
	}
	connections, err := d.MCPConnectionsList(ctx)
	if err != nil {
		return SharedLinkList{}, err
	}

	byID := make(map[string]shareLinkRecord, len(records))
	for _, r := range records {
		if r.Account == session.AccountID {
			byID[r.ID] = r
		}
	}
	out := make([]SharedLink, 0, len(invites)+len(connections))
	add := func(l SharedLink) {
		r, known := byID[l.ID]
		if r.Abandoned && len(r.Grants) == 0 {
			return // gives nothing any more
		}
		if known {
			l.Name = r.Name // the connection can be renamed under AI apps
		}
		l.Known, l.Agents, l.GuestInviteID = known, nonNil(r.Agents), r.GuestInviteID
		if l.Machines == nil {
			l.Machines = []MCPConnectionMachine{}
		}
		out = append(out, l)
	}
	var over []MCPConnection
	var ended []shareLinkRecord
	listed := map[string]bool{}
	for _, c := range connections {
		listed[c.CID] = true
		switch {
		case c.EndedMs == nil:
			add(SharedLink{ID: c.CID, Name: c.Label, ClientName: c.ClientName, Machines: c.Machines, CreatedMs: c.CreatedMs, LastUsedMs: c.LastUsedMs})
		case c.EndReason == mcpExpiredInvite && c.ClientName == "":
			over = append(over, c)
		default:
			if r, known := byID[c.CID]; known {
				ended = append(ended, r)
			}
		}
	}
	for _, i := range invites {
		if !listed[i.ID] {
			listed[i.ID] = true
			add(SharedLink{ID: i.ID, Name: i.Label, Open: true, Machines: i.Machines, CreatedMs: i.CreatedMs, ExpiresMs: i.ExpiresMs})
		}
	}
	settled := time.Now().Add(-shareLinkSettle).UnixMilli()
	for id, r := range byID {
		if r.Abandoned || !listed[id] && r.CreatedMs < settled {
			over = append(over, MCPConnection{CID: id})
		}
	}
	if len(over)+len(ended) > 0 && d.shareLinksCleaning.CompareAndSwap(false, true) {
		go func() {
			defer d.shareLinksCleaning.Store(false)
			d.cleanShareLinks(over, ended)
		}()
	}
	return SharedLinkList{Links: append(out, d.recordedLinks(records, session.AccountID)...), SignedIn: true}, nil
}

// cleanShareLinks revokes the grants of shares that are over. The grants have
// no ttl_secs of their own: herdr would end the connection made from the link
// with it. A machine out of reach is tried again with the next list. ended were
// used and then ended at the gateway, which keeps them for their app's name.
func (d *Desk) cleanShareLinks(over []MCPConnection, ended []shareLinkRecord) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()
	for _, c := range over {
		if err := d.StopSharedLink(ctx, c.CID, c.Machines); err != nil {
			log.Printf("share-link: clean up %s: %v", c.CID, err)
		}
	}
	for _, r := range ended {
		err := d.revokeShareGrants(ctx, r.Grants)
		if err == nil {
			err = d.dropShareLink(r.ID)
		}
		if err != nil {
			log.Printf("share-link: clean up %s: %v", r.ID, err)
		}
	}
}

// StopSharedLink ends the AI app part of one share, opened or not: the link is
// withdrawn first so that nobody opens it meanwhile, then its grants are
// revoked and the connection made from it is removed. The entry stays listed
// when a machine cannot be reached, so it can be tried again. Without the
// share's account its grants alone are revoked: nobody can use an agent with
// what is left, and the gateway is told when that account is signed in again.
func (d *Desk) StopSharedLink(ctx context.Context, id string, machines []MCPConnectionMachine) error {
	if !mcpIDPattern.MatchString(id) {
		return errors.New("invalid share ID")
	}
	session, err := d.account.Current()
	if err != nil {
		return err
	}
	records, err := d.shareLinkRecords()
	if err != nil {
		return err
	}
	i := slices.IndexFunc(records, func(r shareLinkRecord) bool { return r.ID == id })
	if i >= 0 && (session == nil || session.AccountID != records[i].Account) {
		return d.endRecordedLink(ctx, records[i])
	}
	status, raw, err := d.mcpInviteDo(ctx, http.MethodDelete, id, nil)
	if i >= 0 && errors.Is(err, shareReasonSignedOut) {
		return d.endRecordedLink(ctx, records[i])
	}
	if err != nil {
		return err
	}
	if status != http.StatusOK && status != http.StatusNotFound {
		return mcpGatewayError(status, raw)
	}
	return d.endSharedLink(ctx, id, machines)
}

func (d *Desk) endRecordedLink(ctx context.Context, record shareLinkRecord) error {
	if err := d.revokeShareGrants(ctx, record.Grants); err != nil {
		return fmt.Errorf("couldn't take the access away on %w", err)
	}
	record.Grants, record.Abandoned = nil, true
	return d.putShareLink(record)
}

func (d *Desk) endSharedLink(ctx context.Context, id string, machines []MCPConnectionMachine) error {
	records, err := d.shareLinkRecords()
	if err != nil {
		return err
	}
	if i := slices.IndexFunc(records, func(r shareLinkRecord) bool { return r.ID == id }); i >= 0 {
		grants := records[i].Grants
		if err := d.revokeShareGrants(ctx, grants); err != nil {
			return fmt.Errorf("couldn't take the access away on %w", err)
		}
		machines = slices.DeleteFunc(slices.Clone(machines), func(m MCPConnectionMachine) bool {
			return slices.ContainsFunc(grants, func(g shareLinkGrant) bool { return g.GrantID == m.GrantID })
		})
	}
	return d.MCPConnectionRevoke(ctx, id, machines)
}

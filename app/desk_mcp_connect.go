package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"maps"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"github.com/egoist/mygo"
	"github.com/jerryfane/herdrup-desktop/internal/account"
	"github.com/jerryfane/herdrup-desktop/internal/bridge"
	"github.com/jerryfane/herdrup-desktop/internal/engine"
	"github.com/jerryfane/herdrup-desktop/internal/herdrapi"
)

const (
	// mcpGatewayOrigin is the only allowed MCP gateway origin from deep links.
	mcpGatewayOrigin = "https://mcp.herdrup.app"
	// mcpMaxMachines matches McpGateway's MAX_MACHINES limit.
	mcpMaxMachines = 16
	// mcpMaxLabelRunes matches McpGateway's MAX_LABEL limit.
	mcpMaxLabelRunes = 64
	// mcpMaxResponseBytes bounds gateway HTTP response reads.
	mcpMaxResponseBytes = 1 << 20
	// mcpMachineTimeout bounds per-machine SSH + RPC operations.
	mcpMachineTimeout = 20 * time.Second
	// Reasons an owner or behind-hub machine cannot currently share agents.
	mcpUnavailableUpdateHerdr = "update_herdr"
	mcpUnavailableUnreachable = "unreachable"
)

var (
	mcpIDPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{1,128}$`)
	// mcpGatewayHTTPBase, when non-empty in tests, redirects validated gateway
	// HTTP requests to a local httptest server while still enforcing the allowlist.
	mcpGatewayHTTPBase   string
	mcpGatewayHTTPClient = &http.Client{Timeout: 20 * time.Second}

	errMCPGatewayNotAllowed = errors.New("This MCP connection link points to an unrecognized gateway.")
	errMCPInvalidRequest    = errors.New("This MCP connection link is missing a valid request ID.")
	errMCPHerdrTooOld       = errors.New("does not support MCP grants; update herdr")
)

// MCPConnectLinkOpened is sent when the system opens a herdrup://mcp-connect
// link; the page calls TakeMCPConnectLink to open the approval sheet.
var MCPConnectLinkOpened = mygo.NewEvent[bool]("mcp-connect-link:opened")

// publishMCPConnectLink broadcasts MCPConnectLinkOpened; tests replace it.
var publishMCPConnectLink = func() { MCPConnectLinkOpened.Broadcast(true) }

// MCPConnectLink is a parsed herdrup://mcp-connect deep link.
type MCPConnectLink struct {
	Gateway   string `json:"gateway"`
	RequestID string `json:"requestId"`
}

type mcpConnectPending struct {
	link *MCPConnectLink
	err  error
}

// MCPConnectRequest is the pending OAuth request returned by GET /v1/mcp/requests/:id.
type MCPConnectRequest struct {
	Gateway      string `json:"gateway"`
	RequestID    string `json:"requestId"`
	ClientName   string `json:"clientName"`
	RedirectHost string `json:"redirectHost"`
	DevicePub    string `json:"devicePub"`
	ExpiresMs    int64  `json:"expiresMs"`
}

// MCPConnectAgent is one active agent selectable for an MCP connection, or a
// previously granted agent that is asleep or no longer running (Gone: true).
type MCPConnectAgent struct {
	TerminalID   string `json:"terminalId"`
	Name         string `json:"name"`
	Title        string `json:"title,omitempty"`
	Agent        string `json:"agent,omitempty"`
	AgentSession string `json:"agentSession,omitempty"`
	Asleep       bool   `json:"asleep,omitempty"`
	Gone         bool   `json:"gone,omitempty"`
}

// MCPGrantSummary is the live agent count and status of one grant from herdr's
// mcp.grant.list, used to display real counts instead of the gateway's old count.
type MCPGrantSummary struct {
	GrantID    string `json:"grantId"`
	AgentCount int    `json:"agentCount"`
	Revoked    bool   `json:"revoked,omitempty"`
}

// MCPAgentTarget is one agent entry in an MCP grant allowlist, carrying any
// optional agent_session pin from herdr's mcp.grant.list so edits preserve
// pins on unchanged agents.
type MCPAgentTarget struct {
	TerminalID   string `json:"terminalId"`
	AgentSession string `json:"agentSession,omitempty"`
}

// MCPConnectionEditView is what the edit dialog of a connection shows: its own
// machines, and the others of MCPConnectListAgents, which can be added. DevicePub
// is the connection's key as one of its grants names it.
type MCPConnectionEditView struct {
	Machines  []MCPMachineGrantEditState `json:"machines"`
	Others    []MCPConnectMachineAgents  `json:"others"`
	DevicePub string                     `json:"devicePub,omitempty"`
}

// MCPMachineGrantEditState is the live editable state for one machine in an
// existing MCP connection. Asleep counts the agents that cannot be added until
// they are woken. A revoked one InOthers can be added again.
type MCPMachineGrantEditState struct {
	HostID             string            `json:"hostId"`
	GrantID            string            `json:"grantId"`
	MachineID          string            `json:"machineId,omitempty"`
	MachineLabel       string            `json:"machineLabel"`
	Agents             []MCPConnectAgent `json:"agents"`
	GrantedTerminalIDs []string          `json:"grantedTerminalIds"`
	GrantedTargets     []MCPAgentTarget  `json:"grantedTargets,omitempty"`
	GatewayAgentCount  int               `json:"gatewayAgentCount"`
	Asleep             int               `json:"asleep,omitempty"`
	Offline            bool              `json:"offline,omitempty"`
	Unavailable        string            `json:"unavailable,omitempty"`
	Revoked            bool              `json:"revoked,omitempty"`
	InOthers           bool              `json:"inOthers,omitempty"`
	Error              string            `json:"error,omitempty"`
}

// MCPGrantAgentUpdate requests an in-place agent allowlist update on one machine.
type MCPGrantAgentUpdate struct {
	MachineID    string           `json:"machineId"`
	MachineLabel string           `json:"machineLabel,omitempty"`
	GrantID      string           `json:"grantId"`
	Agents       []string         `json:"agents"`
	Targets      []MCPAgentTarget `json:"targets,omitempty"`
}

// MCPGrantUpdateResult is the per-machine outcome of MCPConnectionUpdateAgents.
type MCPGrantUpdateResult struct {
	MachineID    string `json:"machineId"`
	MachineLabel string `json:"machineLabel"`
	GrantID      string `json:"grantId"`
	OK           bool   `json:"ok"`
	AgentCount   int    `json:"agentCount"`
	Revoked      bool   `json:"revoked,omitempty"`
	Error        string `json:"error,omitempty"`
}

// MCPConnectMachineAgents groups selectable agents under one owner machine
// (or a machine reached through a saved hub) for the MCP approval sheet. Asleep
// counts those that must be woken first.
type MCPConnectMachineAgents struct {
	MachineID    string            `json:"machineId"`
	MachineLabel string            `json:"machineLabel"`
	Agents       []MCPConnectAgent `json:"agents"`
	Asleep       int               `json:"asleep,omitempty"`
	Unavailable  string            `json:"unavailable,omitempty"`
}

// MCPConnectSelection is the set of terminal IDs chosen on one saved machine.
type MCPConnectSelection struct {
	MachineID string   `json:"machineId"`
	Agents    []string `json:"agents"`
}

// MCPConnectApproveResult is the structured outcome of approving a request.
type MCPConnectApproveResult struct {
	Approved     bool   `json:"approved"`
	WrongCode    bool   `json:"wrongCode,omitempty"`
	AttemptsLeft int    `json:"attemptsLeft,omitempty"`
	Denied       bool   `json:"denied,omitempty"`
	NotPending   bool   `json:"notPending,omitempty"`
	Problem      string `json:"problem,omitempty"`
}

// MCPConnectionMachine is one machine entry on a gateway connection.
type MCPConnectionMachine struct {
	HostID       string `json:"host_id"`
	MachineLabel string `json:"machine_label"`
	GrantID      string `json:"grant_id"`
	AgentCount   int    `json:"agent_count"`
}

// MCPConnection is one AI app connection from GET /v1/mcp/connections. A gateway
// that cannot change its machines leaves CanEditMachines false; DevicePub is
// empty until the AI app called it.
type MCPConnection struct {
	CID        string                 `json:"cid"`
	Label      string                 `json:"label"`
	ClientName string                 `json:"client_name"`
	Machines   []MCPConnectionMachine `json:"machines"`
	CreatedMs  int64                  `json:"created_ms"`
	LastUsedMs int64                  `json:"last_used_ms"`
	EndedMs    *int64                 `json:"ended_ms,omitempty"`
	EndReason  string                 `json:"end_reason,omitempty"`

	DevicePub       string `json:"device_pub,omitempty"`
	CanEditMachines bool   `json:"can_edit_machines,omitempty"`
}

// ValidateMCPGateway accepts only the canonical allowlisted gateway origin.
func ValidateMCPGateway(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", errMCPGatewayNotAllowed
	}
	u, err := url.Parse(trimmed)
	if err != nil {
		return "", errMCPGatewayNotAllowed
	}
	if u.Scheme != "https" || u.User != nil || u.RawQuery != "" || u.Fragment != "" {
		return "", errMCPGatewayNotAllowed
	}
	if !strings.EqualFold(u.Host, "mcp.herdrup.app") {
		return "", errMCPGatewayNotAllowed
	}
	if u.Path != "" && u.Path != "/" {
		return "", errMCPGatewayNotAllowed
	}
	return mcpGatewayOrigin, nil
}

// ParseMCPConnectLink parses a herdrup://mcp-connect?gateway=...&request=...
// deep link (including Windows's herdrup://mcp-connect/?... spelling).
// matched is false when text is not a herdrup://mcp-connect link.
func ParseMCPConnectLink(text string) (link MCPConnectLink, matched bool, err error) {
	trimmed := strings.TrimSpace(text)
	u, parseErr := url.Parse(trimmed)
	if parseErr != nil || !strings.EqualFold(u.Scheme, "herdrup") || !strings.EqualFold(u.Host, "mcp-connect") {
		return MCPConnectLink{}, false, nil
	}
	if u.Path != "" && u.Path != "/" {
		return MCPConnectLink{}, true, errMCPInvalidRequest
	}
	q := u.Query()
	gw, gwErr := ValidateMCPGateway(q.Get("gateway"))
	if gwErr != nil {
		return MCPConnectLink{}, true, gwErr
	}
	reqID := strings.TrimSpace(q.Get("request"))
	if !mcpIDPattern.MatchString(reqID) {
		return MCPConnectLink{}, true, errMCPInvalidRequest
	}
	return MCPConnectLink{Gateway: gw, RequestID: reqID}, true, nil
}

// queueMCPConnectLink queues a herdrup://mcp-connect link the system opened.
func (d *Desk) queueMCPConnectLink(text string) bool {
	link, matched, err := ParseMCPConnectLink(text)
	if !matched {
		return false
	}
	p := &mcpConnectPending{err: err}
	if err == nil {
		p.link = &link
	}
	d.mu.Lock()
	d.pendingMCPConnect = p
	d.mu.Unlock()
	publishMCPConnectLink()
	return true
}

// TakeMCPConnectLink hands a queued herdrup://mcp-connect link to the page once.
func (d *Desk) TakeMCPConnectLink() (*MCPConnectLink, error) {
	d.mu.Lock()
	p := d.pendingMCPConnect
	d.pendingMCPConnect = nil
	d.mu.Unlock()
	if p == nil {
		return nil, nil
	}
	if p.err != nil {
		return nil, p.err
	}
	return p.link, nil
}

// MCPConnectionsOffered reports whether AccountService /v1/health advertises
// the mcp_connections feature.
func (d *Desk) MCPConnectionsOffered(ctx context.Context) (bool, error) {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	return d.account.MCPConnectionsOffered(ctx)
}

func (d *Desk) mcpClient(ctx context.Context, m Machine) (*engine.Client, func(), error) {
	if d.mcpClientFor != nil {
		return d.mcpClientFor(ctx, m)
	}
	return d.ownerClient(ctx, m)
}

// encodeMCPMachineID combines a saved hub machine ID (user@host:port) with an
// inner machine alias (herdr forbids '/' in peer aliases). Saved machine IDs
// have no '/' and pass through unchanged. Avoids '\x00' used by the UI's
// agentSelectionKey separator.
func encodeMCPMachineID(hubID, innerID string) string {
	if innerID == "" {
		return hubID
	}
	return hubID + "/" + innerID
}

func parseMCPMachineID(id string) (hubID, innerID string, ok bool) {
	if hub, inner, found := strings.Cut(id, "/"); found && hub != "" && inner != "" {
		return hub, inner, true
	}
	return id, "", false
}

func optionalMachine(innerID string) *string {
	if innerID == "" {
		return nil
	}
	v := innerID
	return &v
}

func derefTrim(s *string) string {
	if s == nil {
		return ""
	}
	return strings.TrimSpace(*s)
}

func (d *Desk) rememberMCPHostMachine(hostID, machID string) {
	if hostID == "" || machID == "" {
		return
	}
	d.mu.Lock()
	if d.mcpHostMachines == nil {
		d.mcpHostMachines = make(map[string]string)
	}
	// A machine saved directly keeps that route: one through a hub needs both up.
	_, _, behind := parseMCPMachineID(machID)
	if _, _, was := parseMCPMachineID(d.mcpHostMachines[hostID]); !behind || was || d.mcpHostMachines[hostID] == "" {
		d.mcpHostMachines[hostID] = machID
	}
	d.mu.Unlock()
}

func (d *Desk) lookupMCPHostMachine(hostID string) string {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.mcpHostMachines[hostID]
}

func (d *Desk) rememberMCPMachineLabel(machID, label string) {
	label = strings.TrimSpace(label)
	if machID == "" || label == "" {
		return
	}
	d.mu.Lock()
	if d.mcpMachineLabels == nil {
		d.mcpMachineLabels = make(map[string]string)
	}
	d.mcpMachineLabels[machID] = label
	d.mu.Unlock()
}

func (d *Desk) lookupMCPMachineLabel(machID string) string {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.mcpMachineLabels[machID]
}

// mcpGatewayDo performs an authenticated HTTP request to the allowlisted MCP
// gateway, refreshing the account access token and retrying once on 401.
func (d *Desk) mcpGatewayDo(ctx context.Context, gateway, method, path string, body any) (int, []byte, error) {
	gw, err := ValidateMCPGateway(gateway)
	if err != nil {
		return 0, nil, err
	}
	base := gw
	if mcpGatewayHTTPBase != "" {
		base = strings.TrimRight(mcpGatewayHTTPBase, "/")
	}
	var payload []byte
	if body != nil {
		payload, err = json.Marshal(body)
		if err != nil {
			return 0, nil, err
		}
	}
	for attempt := 0; attempt < 2; attempt++ {
		token, err := d.account.AccessToken(ctx)
		if err != nil {
			if errors.Is(err, account.ErrSignedOut) {
				return 0, nil, account.ErrSignedOut
			}
			return 0, nil, fmt.Errorf("account session: %w", err)
		}
		var reader io.Reader
		if payload != nil {
			reader = bytes.NewReader(payload)
		}
		req, err := http.NewRequestWithContext(ctx, method, base+path, reader)
		if err != nil {
			return 0, nil, err
		}
		req.Header.Set("Authorization", "Bearer "+token)
		if payload != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		resp, err := mcpGatewayHTTPClient.Do(req)
		if err != nil {
			return 0, nil, fmt.Errorf("couldn't reach the MCP gateway: %w", err)
		}
		raw, readErr := io.ReadAll(io.LimitReader(resp.Body, mcpMaxResponseBytes+1))
		_ = resp.Body.Close()
		if readErr != nil {
			return 0, nil, fmt.Errorf("couldn't read the MCP gateway response: %w", readErr)
		}
		if len(raw) > mcpMaxResponseBytes {
			return 0, nil, errors.New("MCP gateway response was unexpectedly large")
		}
		if resp.StatusCode == http.StatusUnauthorized && attempt == 0 {
			d.account.InvalidateAccessToken(token)
			continue
		}
		return resp.StatusCode, raw, nil
	}
	return 0, nil, errors.New("MCP gateway refused authentication")
}

func mcpGatewayError(status int, raw []byte) error {
	var body struct {
		Error string `json:"error"`
	}
	_ = json.Unmarshal(raw, &body)
	switch {
	case status == http.StatusUnauthorized:
		return errors.New("Your HerdrUp sign-in expired. Sign in again in Settings.")
	case status == http.StatusNotFound:
		return errors.New("This connection request was not found or has expired.")
	case status == http.StatusConflict:
		return errors.New("This connection request is no longer pending.")
	case status == http.StatusTooManyRequests:
		return errors.New("Too many requests to the MCP gateway. Try again in a moment.")
	case body.Error != "":
		return fmt.Errorf("MCP gateway error (%d %s)", status, body.Error)
	default:
		return fmt.Errorf("MCP gateway returned HTTP %d", status)
	}
}

// MCPConnectGetRequest fetches details of a pending MCP OAuth request.
func (d *Desk) MCPConnectGetRequest(ctx context.Context, gateway, requestID string) (MCPConnectRequest, error) {
	gw, err := ValidateMCPGateway(gateway)
	if err != nil {
		return MCPConnectRequest{}, err
	}
	requestID = strings.TrimSpace(requestID)
	if !mcpIDPattern.MatchString(requestID) {
		return MCPConnectRequest{}, errMCPInvalidRequest
	}
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	status, raw, err := d.mcpGatewayDo(ctx, gw, http.MethodGet, "/v1/mcp/requests/"+url.PathEscape(requestID), nil)
	if err != nil {
		return MCPConnectRequest{}, err
	}
	if status != http.StatusOK {
		return MCPConnectRequest{}, mcpGatewayError(status, raw)
	}
	var resp struct {
		ClientName   string `json:"client_name"`
		RedirectHost string `json:"redirect_host"`
		DevicePub    string `json:"device_pub"`
		ExpiresMs    int64  `json:"expires_ms"`
	}
	if err := json.Unmarshal(raw, &resp); err != nil {
		return MCPConnectRequest{}, fmt.Errorf("unexpected MCP gateway response: %w", err)
	}
	if resp.DevicePub == "" {
		return MCPConnectRequest{}, errors.New("MCP gateway response missing device_pub")
	}
	return MCPConnectRequest{
		Gateway:      gw,
		RequestID:    requestID,
		ClientName:   resp.ClientName,
		RedirectHost: resp.RedirectHost,
		DevicePub:    resp.DevicePub,
		ExpiresMs:    resp.ExpiresMs,
	}, nil
}

// mcpMachineAnswer is what one machine, saved (innerID "") or behind a saved
// one, said when it was asked.
type mcpMachineAnswer struct {
	id              string // saved, or hub/inner
	innerID         string
	label           string
	originMachineID string
	agents          []MCPConnectAgent
	asleep          []MCPConnectAgent
	grants          []herdrapi.McpGrantInfo
	err             error
}

func (a *mcpMachineAnswer) addAgent(agent MCPConnectAgent) {
	if agent.Asleep {
		a.asleep = append(a.asleep, agent)
	} else {
		a.agents = append(a.agents, agent)
	}
}

// unreached reports whether the machine may hold grants nobody could ask
// about. One behind a hub whose herdr does not know grants holds none.
func (a mcpMachineAnswer) unreached() bool {
	return a.err != nil && (a.innerID == "" || !herdrLacksMethod(a.err))
}

func (a mcpMachineAnswer) unavailable() string {
	switch {
	case a.err == nil:
		return ""
	case errors.Is(a.err, errMCPHerdrTooOld) || herdrLacksMethod(a.err):
		return mcpUnavailableUpdateHerdr
	}
	return mcpUnavailableUnreachable
}

// betterWay reports whether a is a better way to a machine than b: one that
// works, then one that says why it does not, then one without an answer.
func (a mcpMachineAnswer) betterWay(b mcpMachineAnswer) bool {
	why, other := a.unavailable(), b.unavailable()
	return other != "" && why != other && why != mcpUnavailableUnreachable
}

// mcpHubAnswer is a saved machine's answer and those of the machines behind it.
type mcpHubAnswer struct {
	mcpMachineAnswer
	agentsErr error // its agents are unknown
	inners    []mcpMachineAnswer
	innersErr error // machines behind it may be missing from inners
}

// mcpAsk asks one machine, through client, and may fill its answer's grants.
type mcpAsk func(ctx context.Context, client *engine.Client, a *mcpMachineAnswer) error

func askMCPGrants(ctx context.Context, client *engine.Client, a *mcpMachineAnswer) error {
	res, err := client.MCPGrantList(ctx, herdrapi.McpGrantListParams{Machine: optionalMachine(a.innerID)})
	a.grants = res.Grants
	return err
}

// mcpGrantsReady tells a herdr that does not answer from one too old for grants.
func mcpGrantsReady(ctx context.Context, client *engine.Client) error {
	if _, err := client.Ping(ctx); err != nil {
		return err
	}
	if !client.CachedMCPGrants() {
		return errMCPHerdrTooOld
	}
	return nil
}

func (d *Desk) withMCPClient(ctx context.Context, m Machine, call func(context.Context, *engine.Client) error) error {
	ctx, cancel := context.WithTimeout(ctx, mcpMachineTimeout)
	defer cancel()
	client, done, err := d.mcpClient(ctx, m)
	if err != nil {
		return err
	}
	defer done()
	if err := mcpGrantsReady(ctx, client); err != nil {
		return err
	}
	return call(ctx, client)
}

// askMCPMachines asks the saved machines and every machine behind them, all at
// the same time and each with its own time limit. conns names connections whose
// remembered machine is asked even when its hub no longer lists it.
func (d *Desk) askMCPMachines(ctx context.Context, saved []Machine, conns []MCPConnectionMachine, ask mcpAsk) []mcpHubAnswer {
	remembered := make(map[string][]string)
	for _, gm := range conns {
		if hubID, innerID, ok := parseMCPMachineID(d.lookupMCPHostMachine(gm.HostID)); ok {
			remembered[hubID] = append(remembered[hubID], innerID)
		}
	}
	out := make([]mcpHubAnswer, len(saved))
	var wg sync.WaitGroup
	for i, m := range saved {
		wg.Add(1)
		go func() {
			defer wg.Done()
			d.askMCPHub(ctx, m, remembered[machineID(m)], ask, &out[i])
		}()
	}
	wg.Wait()
	return out
}

func (d *Desk) askMCPHub(ctx context.Context, m Machine, remembered []string, ask mcpAsk, out *mcpHubAnswer) {
	out.id, out.label, out.agents = machineID(m), machineLabel(m), []MCPConnectAgent{}
	out.err = d.withMCPClient(ctx, m, func(hubCtx context.Context, client *engine.Client) error {
		var own, lists, inner sync.WaitGroup
		var ownErr, statusErr error
		var listed herdrapi.ResponseResultAgentList
		var status herdrapi.ResponseResultMachineStatus
		own.Add(1)
		go func() {
			defer own.Done()
			ownErr = ask(hubCtx, client, &out.mcpMachineAnswer)
		}()
		lists.Add(2)
		go func() {
			defer lists.Done()
			listed, out.agentsErr = client.AgentList(hubCtx, herdrapi.AgentListParams{})
		}()
		go func() {
			defer lists.Done()
			status, statusErr = client.MachineStatus(hubCtx)
		}()
		lists.Wait()

		out.innersErr = out.agentsErr
		if out.innersErr == nil {
			out.innersErr = statusErr
		}
		out.originMachineID = directOriginMachineID(listed)
		for _, a := range listed.Agents {
			if derefTrim(a.MachineID) != "" {
				continue
			}
			if agent, ok := mcpConnectAgentFromInfo(a, ""); ok {
				out.addAgent(agent)
			}
		}
		out.inners = innerMCPMachinesFromList(listed.Agents)
		add := func(innerID, label string) {
			if !slices.ContainsFunc(out.inners, func(a mcpMachineAnswer) bool { return a.innerID == innerID }) {
				out.inners = append(out.inners, mcpMachineAnswer{innerID: innerID, label: label})
			}
		}
		// agent.list leaves out a machine without agents, which can still hold a
		// grant. One herdr was never let to coordinate cannot: calls do not reach it.
		for _, innerID := range slices.Sorted(maps.Keys(status.Machines)) {
			if s := status.Machines[innerID]; s.FederationConfigured {
				add(innerID, s.DisplayLabel)
			}
		}
		for _, innerID := range remembered {
			add(innerID, d.lookupMCPMachineLabel(encodeMCPMachineID(out.id, innerID)))
		}
		for i := range out.inners {
			a := &out.inners[i]
			a.id = encodeMCPMachineID(out.id, a.innerID)
			if a.label == "" {
				a.label = a.innerID
			}
			d.rememberMCPMachineLabel(a.id, a.label)
			inner.Add(1)
			go func() {
				defer inner.Done()
				innerCtx, cancel := context.WithTimeout(ctx, mcpMachineTimeout)
				defer cancel()
				a.err = ask(innerCtx, client, a)
			}()
		}
		inner.Wait()
		own.Wait()
		return ownErr
	})
}

// MCPConnectListAgents lists active agents grouped by owner saved machines and
// machines reached through a saved hub. Saved machines that are offline or need
// a herdr update, and inner machines with agents whose herdr is too old, are
// returned with an empty agent list and Unavailable set.
func (d *Desk) MCPConnectListAgents(ctx context.Context) ([]MCPConnectMachineAgents, error) {
	d.storeMu.Lock()
	st, err := d.load()
	d.storeMu.Unlock()
	if err != nil {
		return nil, err
	}

	hubs := d.askMCPMachines(ctx, st.Machines, nil, func(ctx context.Context, client *engine.Client, a *mcpMachineAnswer) error {
		if a.innerID == "" || len(a.agents)+len(a.asleep) == 0 {
			return nil // a saved machine is listed anyway, one without agents never
		}
		return askMCPGrants(ctx, client, a)
	})
	choices, _ := d.mcpMachineChoices(st.Machines, hubs)
	out := make([]MCPConnectMachineAgents, len(choices))
	for i, a := range choices {
		out[i] = a.choice()
	}
	return out, nil
}

func (a *mcpMachineAnswer) choice() MCPConnectMachineAgents {
	if why := a.unavailable(); why != "" {
		return MCPConnectMachineAgents{MachineID: a.id, MachineLabel: a.label, Agents: []MCPConnectAgent{}, Unavailable: why}
	}
	return MCPConnectMachineAgents{MachineID: a.id, MachineLabel: a.label, Agents: a.agents, Asleep: len(a.asleep)}
}

// mcpMachineChoices picks the machines agents can be shared from: the saved ones
// and those behind them that have agents. A machine reached in several ways is
// listed once, by a way that works, the direct one first; keys maps the id of
// each way to what is the same for all ways to one machine.
func (d *Desk) mcpMachineChoices(saved []Machine, hubs []mcpHubAnswer) (choices []*mcpMachineAnswer, keys map[string]string) {
	best := make(map[string]*mcpMachineAnswer, len(hubs))
	keys = make(map[string]string, len(hubs))
	savedByOrigin := make(map[string]string, len(hubs))
	savedByHost := make(map[string]string, len(hubs)*3)
	for i, m := range saved {
		h := &hubs[i]
		if h.err != nil && !errors.Is(h.err, errNeedsKey) {
			log.Printf("mcp-connect: list agents on %s: %v", h.label, h.err)
		}
		if h.err == nil {
			h.err = h.agentsErr
		}
		best[h.id], keys[h.id] = &h.mcpMachineAnswer, h.id
		note := func(ids map[string]string, key string) {
			if key != "" && (ids[key] == "" || h.err == nil) {
				ids[key] = h.id
			}
		}
		note(savedByOrigin, h.originMachineID)
		note(savedByHost, strings.ToLower(h.id))
		if host := account.IdentityOf(account.HostBody{Host: m.Host, Port: m.Port}).Host; host != "" {
			note(savedByHost, host)
			if u := strings.ToLower(strings.TrimSpace(m.User)); u != "" {
				note(savedByHost, u+"@"+host)
			}
		}
	}
	// machineKey is the same for every way to one machine.
	machineKey := func(in *mcpMachineAnswer) string {
		if origin := in.originMachineID; origin != "" {
			if id := savedByOrigin[origin]; id != "" {
				return id
			}
			if id := d.mobilePush.machineForOrigin(origin); best[id] != nil {
				return id
			}
			return "origin " + origin
		}
		name := strings.ToLower(strings.TrimSpace(in.innerID))
		if id := savedByHost[name]; id != "" {
			return id
		}
		return "name " + name
	}
	for i := range hubs {
		for j := range hubs[i].inners {
			in := &hubs[i].inners[j]
			key := machineKey(in)
			keys[in.id] = key
			if len(in.agents)+len(in.asleep) == 0 {
				continue
			}
			if had := best[key]; had == nil || in.betterWay(*had) {
				best[key] = in
			}
		}
	}

	picked := make(map[*mcpMachineAnswer]bool, len(best))
	for _, a := range best {
		picked[a] = true
	}
	choices = make([]*mcpMachineAnswer, 0, len(best))
	add := func(a *mcpMachineAnswer) {
		if picked[a] {
			choices = append(choices, a)
		}
	}
	for i := range hubs {
		add(&hubs[i].mcpMachineAnswer)
		for j := range hubs[i].inners {
			add(&hubs[i].inners[j])
		}
	}
	return choices, keys
}

type createdMCPGrant struct {
	machine Machine
	innerID string
	label   string
	grantID string
}

func (d *Desk) revokeCreatedMCPGrants(ctx context.Context, created []createdMCPGrant) error {
	if len(created) == 0 {
		return nil
	}
	errs := make([]error, len(created))
	var wg sync.WaitGroup
	for i, g := range created {
		wg.Add(1)
		go func(idx int, cg createdMCPGrant) {
			defer wg.Done()
			label := cg.label
			if label == "" {
				label = machineLabel(cg.machine)
			}
			rctx, cancel := context.WithTimeout(ctx, mcpMachineTimeout)
			defer cancel()
			client, done, err := d.mcpClient(rctx, cg.machine)
			if err != nil {
				log.Printf("mcp-connect: rollback dial %s: %v", label, err)
				errs[idx] = fmt.Errorf("couldn't revoke grant %s on %s (%v)", cg.grantID, label, err)
				return
			}
			defer done()
			if _, err := client.MCPGrantRevoke(rctx, herdrapi.McpGrantRevokeParams{
				GrantID: cg.grantID,
				Machine: optionalMachine(cg.innerID),
			}); err != nil {
				var api *bridge.APIError
				if errors.As(err, &api) && api.Code == "mcp_grant_not_found" {
					return
				}
				log.Printf("mcp-connect: rollback revoke %s on %s: %v", cg.grantID, label, err)
				errs[idx] = fmt.Errorf("couldn't revoke grant %s on %s (%v)", cg.grantID, label, err)
			}
		}(i, g)
	}
	wg.Wait()
	var failed []string
	for _, err := range errs {
		if err != nil {
			failed = append(failed, err.Error())
		}
	}
	if len(failed) == 0 {
		return nil
	}
	return fmt.Errorf("cleanup failed: %s", strings.Join(failed, "; "))
}

func wrapMCPRollbackErr(err, rollbackErr error) error {
	if rollbackErr == nil {
		return err
	}
	return fmt.Errorf("%w (%v)", err, rollbackErr)
}

type mcpApproveMachinePayload struct {
	HostID       string `json:"host_id"`
	NodePub      string `json:"node_pub"`
	RelayURL     string `json:"relay_url"`
	GrantID      string `json:"grant_id"`
	MachineLabel string `json:"machine_label"`
	AgentCount   int    `json:"agent_count"`
	// ReplacesGrantID is the dead grant a connection has for the same machine.
	ReplacesGrantID string `json:"replaces_grant_id,omitempty"`
}

// mcpChosenMachine is a machine with the agents picked on it.
type mcpChosenMachine struct {
	machine    Machine
	id         string
	innerID    string
	label      string
	grantLabel string
	targets    []herdrapi.McpAgentTarget
}

// chooseMCPMachines reads selections as 1 to 16 different saved machines, or
// machines behind them, with agents.
func (d *Desk) chooseMCPMachines(saved []Machine, selections []MCPConnectSelection) ([]mcpChosenMachine, error) {
	byID := make(map[string]Machine, len(saved))
	for _, m := range saved {
		byID[machineID(m)] = m
	}
	var chosen []mcpChosenMachine
	seenMachines := make(map[string]bool)
	for _, sel := range selections {
		if len(sel.Agents) == 0 || seenMachines[sel.MachineID] {
			continue
		}
		hubID, innerID, isInner := parseMCPMachineID(sel.MachineID)
		m, ok := byID[hubID]
		if !ok {
			return nil, fmt.Errorf("saved machine %q not found", sel.MachineID)
		}
		seenAgents := make(map[string]bool, len(sel.Agents))
		targets := make([]herdrapi.McpAgentTarget, 0, len(sel.Agents))
		for _, tid := range sel.Agents {
			tid = strings.TrimSpace(tid)
			if isInner {
				tid = strings.TrimPrefix(tid, innerID+"/")
			}
			if tid == "" || seenAgents[tid] {
				continue
			}
			seenAgents[tid] = true
			targets = append(targets, herdrapi.McpAgentTarget{TerminalID: tid})
		}
		if len(targets) == 0 {
			continue
		}
		seenMachines[sel.MachineID] = true
		dispLabel := machineLabel(m)
		gLabel := inviteLabel(m)
		if isInner {
			dispLabel = d.lookupMCPMachineLabel(sel.MachineID)
			if dispLabel == "" {
				dispLabel = innerID
			}
			gLabel = shareLabel(dispLabel)
			if gLabel == "" {
				gLabel = shareLabel(innerID)
			}
			if gLabel == "" {
				gLabel = inviteLabel(m)
			}
		}
		chosen = append(chosen, mcpChosenMachine{
			machine:    m,
			id:         sel.MachineID,
			innerID:    innerID,
			label:      dispLabel,
			grantLabel: gLabel,
			targets:    targets,
		})
	}
	if len(chosen) == 0 {
		return nil, errors.New("Select at least one agent to share.")
	}
	if len(chosen) > mcpMaxMachines {
		return nil, fmt.Errorf("Select at most %d machines.", mcpMaxMachines)
	}
	return chosen, nil
}

// createMCPGrants creates the grant on each chosen machine and says what the
// gateway must know of it. It stops at the first failure: the caller revokes
// what was created until then.
func (d *Desk) createMCPGrants(ctx context.Context, chosen []mcpChosenMachine, label, devicePub string) ([]createdMCPGrant, []mcpApproveMachinePayload, error) {
	created := make([]createdMCPGrant, 0, len(chosen))
	payload := make([]mcpApproveMachinePayload, 0, len(chosen))
	for _, ch := range chosen {
		cctx, cancel := context.WithTimeout(ctx, mcpMachineTimeout)
		client, done, err := d.mcpClient(cctx, ch.machine)
		if err != nil {
			cancel()
			return created, nil, fmt.Errorf("couldn't reach %s: %w", ch.label, err)
		}
		if err := mcpGrantsReady(cctx, client); err != nil {
			done()
			cancel()
			if errors.Is(err, errMCPHerdrTooOld) {
				return created, nil, fmt.Errorf("%s %w", ch.label, err)
			}
			return created, nil, fmt.Errorf("couldn't reach %s: %w", ch.label, err)
		}
		res, err := client.MCPGrantCreate(cctx, herdrapi.McpGrantCreateParams{
			Label:        label,
			DevicePub:    devicePub,
			Agents:       ch.targets,
			MachineLabel: ch.grantLabel,
			Machine:      optionalMachine(ch.innerID),
		})
		done()
		cancel()
		if err != nil {
			return created, nil, fmt.Errorf("couldn't create grant on %s: %w", ch.label, err)
		}
		created = append(created, createdMCPGrant{
			machine: ch.machine,
			innerID: ch.innerID,
			label:   ch.label,
			grantID: res.GrantID,
		})
		d.rememberMCPHostMachine(res.HostID, ch.id)
		agentCount := len(res.Agents)
		if agentCount == 0 {
			agentCount = len(ch.targets)
		}
		payload = append(payload, mcpApproveMachinePayload{
			HostID:       res.HostID,
			NodePub:      res.NodePub,
			RelayURL:     strings.TrimRight(res.RelayURL, "/"),
			GrantID:      res.GrantID,
			MachineLabel: ch.grantLabel,
			AgentCount:   agentCount,
		})
	}
	return created, payload, nil
}

// MCPConnectApprove creates per-machine MCP grants for the selected agents and
// submits the approval to the MCP gateway. On any approval failure (wrong code,
// 409 not_pending, or network/server error), all grants created in this call
// are revoked so nothing dangles.
func (d *Desk) MCPConnectApprove(
	ctx context.Context,
	gateway, requestID, code, label, devicePub string,
	selections []MCPConnectSelection,
) (MCPConnectApproveResult, error) {
	gw, err := ValidateMCPGateway(gateway)
	if err != nil {
		return MCPConnectApproveResult{}, err
	}
	requestID = strings.TrimSpace(requestID)
	if !mcpIDPattern.MatchString(requestID) {
		return MCPConnectApproveResult{}, errMCPInvalidRequest
	}
	code = strings.TrimSpace(code)
	if code == "" {
		return MCPConnectApproveResult{}, errors.New("Enter the code shown on the AI app's authorization page.")
	}
	label = strings.TrimSpace(label)
	if label == "" || utf8.RuneCountInString(label) > mcpMaxLabelRunes {
		return MCPConnectApproveResult{}, errors.New("Enter a connection label (1 to 64 characters).")
	}
	devicePub = strings.TrimSpace(devicePub)
	if devicePub == "" {
		return MCPConnectApproveResult{}, errors.New("Connection request is missing device public key.")
	}

	d.storeMu.Lock()
	st, err := d.load()
	d.storeMu.Unlock()
	if err != nil {
		return MCPConnectApproveResult{}, err
	}
	chosen, err := d.chooseMCPMachines(st.Machines, selections)
	if err != nil {
		return MCPConnectApproveResult{}, err
	}

	// Create herdr MCP grants on each chosen machine first.
	created, payloadMachines, err := d.createMCPGrants(ctx, chosen, label, devicePub)
	if err != nil {
		rbErr := d.revokeCreatedMCPGrants(context.Background(), created)
		return MCPConnectApproveResult{}, wrapMCPRollbackErr(err, rbErr)
	}

	// Submit approval to the gateway.
	approveBody := struct {
		Code     string                     `json:"code"`
		Label    string                     `json:"label"`
		Machines []mcpApproveMachinePayload `json:"machines"`
	}{
		Code:     code,
		Label:    label,
		Machines: payloadMachines,
	}
	gctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	status, raw, err := d.mcpGatewayDo(gctx, gw, http.MethodPost, "/v1/mcp/requests/"+url.PathEscape(requestID)+"/approve", approveBody)
	if err != nil {
		rbErr := d.revokeCreatedMCPGrants(context.Background(), created)
		return MCPConnectApproveResult{}, wrapMCPRollbackErr(err, rbErr)
	}
	if status == http.StatusOK {
		return MCPConnectApproveResult{Approved: true}, nil
	}

	// Any non-200 outcome did not approve the request; revoke created grants.
	rbErr := d.revokeCreatedMCPGrants(context.Background(), created)

	if status == http.StatusForbidden {
		var wrong struct {
			Error        string `json:"error"`
			AttemptsLeft int    `json:"attempts_left"`
		}
		if json.Unmarshal(raw, &wrong) == nil && wrong.Error == "wrong_code" {
			res := MCPConnectApproveResult{
				WrongCode:    true,
				AttemptsLeft: wrong.AttemptsLeft,
				Denied:       wrong.AttemptsLeft <= 0,
			}
			if rbErr != nil {
				res.Problem = rbErr.Error()
			}
			return res, nil
		}
	}
	if status == http.StatusConflict {
		problem := "This connection request is no longer pending."
		if rbErr != nil {
			problem = fmt.Sprintf("%s (%v)", problem, rbErr)
		}
		return MCPConnectApproveResult{
			NotPending: true,
			Problem:    problem,
		}, nil
	}
	if status == http.StatusBadRequest {
		return MCPConnectApproveResult{}, wrapMCPRollbackErr(errors.New("Check the code and try again."), rbErr)
	}
	return MCPConnectApproveResult{}, wrapMCPRollbackErr(mcpGatewayError(status, raw), rbErr)
}

// MCPConnectDeny denies a pending MCP OAuth request.
func (d *Desk) MCPConnectDeny(ctx context.Context, gateway, requestID string) error {
	gw, err := ValidateMCPGateway(gateway)
	if err != nil {
		return err
	}
	requestID = strings.TrimSpace(requestID)
	if !mcpIDPattern.MatchString(requestID) {
		return errMCPInvalidRequest
	}
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	status, raw, err := d.mcpGatewayDo(ctx, gw, http.MethodPost, "/v1/mcp/requests/"+url.PathEscape(requestID)+"/deny", nil)
	if err != nil {
		return err
	}
	if status == http.StatusOK || status == http.StatusConflict {
		return nil
	}
	return mcpGatewayError(status, raw)
}

// MCPConnectionsList lists the signed-in account's remote AI app connections, and
// cleans up after an add that was cut off.
func (d *Desk) MCPConnectionsList(ctx context.Context) ([]MCPConnection, error) {
	out, err := d.mcpConnections(ctx)
	if err == nil {
		go d.settleMCPAdds()
	}
	return out, err
}

func (d *Desk) mcpConnections(ctx context.Context) ([]MCPConnection, error) {
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	status, raw, err := d.mcpGatewayDo(ctx, mcpGatewayOrigin, http.MethodGet, "/v1/mcp/connections", nil)
	if err != nil {
		return nil, err
	}
	if status != http.StatusOK {
		return nil, mcpGatewayError(status, raw)
	}
	var out []MCPConnection
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, fmt.Errorf("unexpected MCP gateway connections response: %w", err)
	}
	if out == nil {
		out = []MCPConnection{}
	}
	return out, nil
}

// MCPConnectionRename updates the display label of a gateway connection.
func (d *Desk) MCPConnectionRename(ctx context.Context, cid, label string) error {
	cid = strings.TrimSpace(cid)
	if !mcpIDPattern.MatchString(cid) {
		return errors.New("invalid connection ID")
	}
	label = strings.TrimSpace(label)
	if label == "" || utf8.RuneCountInString(label) > mcpMaxLabelRunes {
		return errors.New("Enter a label (1 to 64 characters).")
	}
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	status, raw, err := d.mcpGatewayDo(ctx, mcpGatewayOrigin, http.MethodPatch, "/v1/mcp/connections/"+url.PathEscape(cid), map[string]string{"label": label})
	if err != nil {
		return err
	}
	if status != http.StatusOK {
		return mcpGatewayError(status, raw)
	}
	return nil
}

// revokeGrantOnMachines revokes gm.GrantID where it was made (the machine
// remembered for host_id when known, otherwise every machine is asked). Returns
// nil only when the grant was revoked, or its machine, or every machine there
// is, said it has none.
func (d *Desk) revokeGrantOnMachines(ctx context.Context, gm MCPConnectionMachine, saved []Machine) error {
	if gm.GrantID == "" {
		return nil
	}
	displayName := strings.TrimSpace(gm.MachineLabel)
	if displayName == "" {
		displayName = gm.HostID
	}
	if displayName == "" {
		displayName = "machine"
	}

	ctx, stop := context.WithCancel(ctx)
	defer stop()
	var revoked atomic.Bool
	revoke := func(ctx context.Context, client *engine.Client, a *mcpMachineAnswer) error {
		_, err := client.MCPGrantRevoke(ctx, herdrapi.McpGrantRevokeParams{GrantID: gm.GrantID, Machine: optionalMachine(a.innerID)})
		var api *bridge.APIError
		if errors.As(err, &api) && api.Code == "mcp_grant_not_found" {
			return nil
		}
		if err == nil {
			d.rememberMCPHostMachine(gm.HostID, a.id)
			revoked.Store(true)
			stop() // nobody else has it
		}
		return err
	}

	cachedID := d.lookupMCPHostMachine(gm.HostID)
	hubID, innerID, behind := parseMCPMachineID(cachedID)
	if i := slices.IndexFunc(saved, func(m Machine) bool { return machineID(m) == hubID }); i >= 0 {
		a := mcpMachineAnswer{id: cachedID, innerID: innerID}
		a.err = d.withMCPClient(ctx, saved[i], func(ctx context.Context, client *engine.Client) error {
			return revoke(ctx, client, &a)
		})
		if !a.unreached() {
			return nil
		}
		if !behind {
			log.Printf("mcp-connect: revoke %s on %s: %v", gm.GrantID, machineLabel(saved[i]), a.err)
			return fmt.Errorf("%s (%v)", machineLabel(saved[i]), a.err)
		}
		// The machine may be saved directly too: ask them all.
	}

	if len(saved) == 0 {
		return fmt.Errorf("%s (no saved machine available)", displayName)
	}

	var failed []string
	for _, h := range d.askMCPMachines(ctx, saved, []MCPConnectionMachine{gm}, revoke) {
		if h.unreached() {
			failed = append(failed, fmt.Sprintf("%s (%v)", h.label, h.err))
		}
		if h.innersErr != nil {
			failed = append(failed, fmt.Sprintf("machines behind %s (%v)", h.label, h.innersErr))
		}
		for _, in := range h.inners {
			if in.unreached() {
				failed = append(failed, fmt.Sprintf("%s (%v)", in.label, in.err))
			}
		}
	}
	if revoked.Load() || len(failed) == 0 {
		return nil
	}
	log.Printf("mcp-connect: revoke %s: %s", gm.GrantID, strings.Join(failed, "; "))
	return fmt.Errorf("%s (%s)", displayName, strings.Join(failed, "; "))
}

// MCPConnectionRevoke revokes each machine's herdr MCP grant first, then
// deletes the connection on the MCP gateway. If any machine's grant cannot be
// revoked or confirmed absent, it returns an error naming the machine(s) and
// skips the gateway DELETE so the user can retry.
func (d *Desk) MCPConnectionRevoke(ctx context.Context, cid string, machines []MCPConnectionMachine) error {
	cid = strings.TrimSpace(cid)
	if !mcpIDPattern.MatchString(cid) {
		return errors.New("invalid connection ID")
	}

	d.storeMu.Lock()
	st, err := d.load()
	d.storeMu.Unlock()
	if err != nil {
		return err
	}

	// Revoke herdr grants on each machine BEFORE deleting on the gateway.
	var failed []string
	for _, gm := range machines {
		if err := d.revokeGrantOnMachines(ctx, gm, st.Machines); err != nil {
			failed = append(failed, err.Error())
		}
	}
	if len(failed) > 0 {
		return fmt.Errorf("couldn't revoke access on %s; connection was kept so you can retry", strings.Join(failed, "; "))
	}

	gctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	status, raw, err := d.mcpGatewayDo(gctx, mcpGatewayOrigin, http.MethodDelete, "/v1/mcp/connections/"+url.PathEscape(cid), nil)
	if err != nil {
		return err
	}
	if status == http.StatusOK || status == http.StatusNotFound {
		return d.dropShareLink(cid) // a share, if it was one, is over
	}
	return mcpGatewayError(status, raw)
}

func mcpConnectAgentFromInfo(a herdrapi.AgentInfo, innerID string) (MCPConnectAgent, bool) {
	if a.TerminalID == "" {
		return MCPConnectAgent{}, false
	}
	tid := a.TerminalID
	if innerID != "" {
		tid = strings.TrimPrefix(tid, innerID+"/")
	}
	if tid == "" {
		return MCPConnectAgent{}, false
	}
	name := tid
	if a.Name != nil && strings.TrimSpace(*a.Name) != "" {
		name = strings.TrimSpace(*a.Name)
		if innerID != "" {
			name = strings.TrimPrefix(name, innerID+"/")
		}
	} else if a.Title != nil && strings.TrimSpace(*a.Title) != "" {
		name = strings.TrimSpace(*a.Title)
	}
	entry := MCPConnectAgent{
		TerminalID: tid,
		Name:       name,
		Asleep:     a.Archived != nil,
	}
	if a.Title != nil {
		entry.Title = strings.TrimSpace(*a.Title)
	}
	if a.DisplayAgent != nil && strings.TrimSpace(*a.DisplayAgent) != "" {
		entry.Agent = strings.TrimSpace(*a.DisplayAgent)
	} else if a.Agent != nil {
		entry.Agent = strings.TrimSpace(*a.Agent)
	}
	if a.AgentSession != nil && a.AgentSession.Value != "" {
		entry.AgentSession = a.AgentSession.Value
	}
	return entry, true
}

func directOriginMachineID(listed herdrapi.ResponseResultAgentList) string {
	if id := derefTrim(listed.OriginMachineID); id != "" {
		return id
	}
	for _, a := range listed.Agents {
		if derefTrim(a.MachineID) != "" {
			continue
		}
		if id := derefTrim(a.OriginMachineID); id != "" {
			return id
		}
	}
	return ""
}

func innerMCPMachinesFromList(listed []herdrapi.AgentInfo) []mcpMachineAnswer {
	var out []mcpMachineAnswer
	indexByID := make(map[string]int)
	for _, a := range listed {
		innerID := derefTrim(a.MachineID)
		if innerID == "" {
			continue
		}
		entry, ok := mcpConnectAgentFromInfo(a, innerID)
		if !ok {
			continue
		}
		idx, exists := indexByID[innerID]
		if !exists {
			idx = len(out)
			indexByID[innerID] = idx
			lbl := derefTrim(a.MachineLabel)
			if lbl == "" {
				lbl = innerID
			}
			out = append(out, mcpMachineAnswer{
				innerID:         innerID,
				label:           lbl,
				originMachineID: derefTrim(a.OriginMachineID),
				agents:          []MCPConnectAgent{},
			})
		} else {
			if out[idx].label == innerID {
				if lbl := derefTrim(a.MachineLabel); lbl != "" {
					out[idx].label = lbl
				}
			}
			if out[idx].originMachineID == "" {
				out[idx].originMachineID = derefTrim(a.OriginMachineID)
			}
		}
		out[idx].addAgent(entry)
	}
	return out
}

// MCPConnectionGrantCounts queries mcp.grant.list across saved owner machines
// (and machines behind them) in parallel and returns the live agent count (and
// revoked state) per grant_id. Unreachable machines are skipped so callers can
// fall back to the gateway count.
func (d *Desk) MCPConnectionGrantCounts(ctx context.Context) (map[string]MCPGrantSummary, error) {
	d.storeMu.Lock()
	st, err := d.load()
	d.storeMu.Unlock()
	if err != nil {
		return nil, err
	}

	out := make(map[string]MCPGrantSummary)
	add := func(a mcpMachineAnswer) {
		for _, g := range a.grants {
			if g.GrantID != "" {
				out[g.GrantID] = MCPGrantSummary{GrantID: g.GrantID, AgentCount: len(g.Agents), Revoked: g.Revoked}
			}
		}
	}
	for _, h := range d.askMCPMachines(ctx, st.Machines, nil, askMCPGrants) {
		add(h.mcpMachineAnswer)
		for _, in := range h.inners {
			add(in)
		}
	}
	return out, nil
}

// MCPConnectionEditState loads each connection machine's live grant allowlist
// and active local agents via mcp.grant.list + agent.list. Machines that cannot
// be reached are returned with Offline: true (unchangeable, not lost); granted
// terminals that are no longer running are included with Gone: true; grants
// confirmed revoked or absent across all reachable machines are marked Revoked: true.
func (d *Desk) MCPConnectionEditState(ctx context.Context, machines []MCPConnectionMachine) (MCPConnectionEditView, error) {
	d.storeMu.Lock()
	st, err := d.load()
	d.storeMu.Unlock()
	if err != nil {
		return MCPConnectionEditView{}, err
	}

	hubs := d.askMCPMachines(ctx, st.Machines, machines, askMCPGrants)
	choices, keys := d.mcpMachineChoices(st.Machines, hubs)
	var devicePub string
	// Saved machines before those behind them: a direct route wins.
	var probed []mcpMachineAnswer
	anyUnreachable := false
	for _, h := range hubs {
		probed = append(probed, h.mcpMachineAnswer)
		anyUnreachable = anyUnreachable || h.innersErr != nil
	}
	for _, h := range hubs {
		probed = append(probed, h.inners...)
	}
	byMachID := make(map[string]mcpMachineAnswer, len(probed))
	for _, pm := range probed {
		byMachID[pm.id] = pm
		anyUnreachable = anyUnreachable || pm.unreached()
	}

	out := make([]MCPMachineGrantEditState, 0, len(machines))
	for _, gm := range machines {
		label := strings.TrimSpace(gm.MachineLabel)
		if label == "" {
			label = gm.HostID
		}
		if label == "" {
			label = "machine"
		}

		var found *mcpMachineAnswer
		var foundGrant herdrapi.McpGrantInfo
		for i := range probed {
			if probed[i].err != nil {
				continue
			}
			if j := slices.IndexFunc(probed[i].grants, func(g herdrapi.McpGrantInfo) bool { return g.GrantID == gm.GrantID }); j >= 0 {
				found = &probed[i]
				foundGrant = found.grants[j]
				break
			}
		}

		if found != nil {
			d.rememberMCPHostMachine(gm.HostID, found.id)
			devicePub = foundGrant.DevicePub
			displayLabel := label
			if strings.TrimSpace(gm.MachineLabel) == "" && found.label != "" {
				displayLabel = found.label
			}
			if foundGrant.Revoked {
				out = append(out, MCPMachineGrantEditState{
					HostID:             gm.HostID,
					GrantID:            gm.GrantID,
					MachineID:          found.id,
					MachineLabel:       displayLabel,
					Agents:             []MCPConnectAgent{},
					GrantedTerminalIDs: []string{},
					GatewayAgentCount:  gm.AgentCount,
					Revoked:            true,
					Error:              "This connection was revoked on this machine.",
				})
				continue
			}
			agents := make([]MCPConnectAgent, len(found.agents))
			copy(agents, found.agents)
			activeSet := make(map[string]bool, len(agents))
			for _, a := range agents {
				activeSet[a.TerminalID] = true
			}
			asleep := len(found.asleep)
			grantedIDs := make([]string, 0, len(foundGrant.Agents))
			grantedTargets := make([]MCPAgentTarget, 0, len(foundGrant.Agents))
			seenGrantedID := make(map[string]bool, len(foundGrant.Agents))
			for _, t := range foundGrant.Agents {
				tid := strings.TrimSpace(t.TerminalID)
				if tid == "" {
					continue
				}
				target := MCPAgentTarget{TerminalID: tid}
				if t.AgentSession != nil && *t.AgentSession != "" {
					target.AgentSession = *t.AgentSession
				}
				grantedTargets = append(grantedTargets, target)
				if !seenGrantedID[tid] {
					seenGrantedID[tid] = true
					grantedIDs = append(grantedIDs, tid)
				}
				if !activeSet[tid] {
					activeSet[tid] = true
					if j := slices.IndexFunc(found.asleep, func(a MCPConnectAgent) bool { return a.TerminalID == tid }); j >= 0 {
						agents = append(agents, found.asleep[j])
						asleep--
						continue
					}
					agents = append(agents, MCPConnectAgent{
						TerminalID: tid,
						Name:       tid,
						Gone:       true,
					})
				}
			}
			out = append(out, MCPMachineGrantEditState{
				HostID:             gm.HostID,
				GrantID:            gm.GrantID,
				MachineID:          found.id,
				MachineLabel:       displayLabel,
				Agents:             agents,
				GrantedTerminalIDs: grantedIDs,
				GrantedTargets:     grantedTargets,
				GatewayAgentCount:  gm.AgentCount,
				Asleep:             asleep,
			})
			continue
		}

		// Not found on any reachable machine.
		if cachedID := d.lookupMCPHostMachine(gm.HostID); cachedID != "" {
			pm, ok := byMachID[cachedID]
			if !ok {
				if hubID, _, isInner := parseMCPMachineID(cachedID); isInner {
					if hubPM, hubOK := byMachID[hubID]; hubOK && hubPM.unreached() {
						pm, ok = hubPM, true
					}
				}
			}
			if ok {
				if pm.err != nil {
					out = append(out, MCPMachineGrantEditState{
						HostID:             gm.HostID,
						GrantID:            gm.GrantID,
						MachineLabel:       label,
						Agents:             []MCPConnectAgent{},
						GrantedTerminalIDs: []string{},
						GatewayAgentCount:  gm.AgentCount,
						Offline:            true,
						Unavailable:        pm.unavailable(),
						Error:              fmt.Sprintf("Machine is offline (%v).", pm.err),
					})
					continue
				}
				// Cached owner machine answered and does not have this grant -> revoked.
				out = append(out, MCPMachineGrantEditState{
					HostID:             gm.HostID,
					GrantID:            gm.GrantID,
					MachineID:          pm.id,
					MachineLabel:       label,
					Agents:             []MCPConnectAgent{},
					GrantedTerminalIDs: []string{},
					GatewayAgentCount:  gm.AgentCount,
					Revoked:            true,
					Error:              "This connection was revoked on this machine.",
				})
				continue
			}
		}

		if len(st.Machines) == 0 || anyUnreachable {
			out = append(out, MCPMachineGrantEditState{
				HostID:             gm.HostID,
				GrantID:            gm.GrantID,
				MachineLabel:       label,
				Agents:             []MCPConnectAgent{},
				GrantedTerminalIDs: []string{},
				GatewayAgentCount:  gm.AgentCount,
				Offline:            true,
				Unavailable:        mcpUnavailableUnreachable,
				Error:              "Machine is offline or unreachable.",
			})
			continue
		}

		// Every saved machine responded and none has this grant -> revoked.
		out = append(out, MCPMachineGrantEditState{
			HostID:             gm.HostID,
			GrantID:            gm.GrantID,
			MachineLabel:       label,
			Agents:             []MCPConnectAgent{},
			GrantedTerminalIDs: []string{},
			GatewayAgentCount:  gm.AgentCount,
			Revoked:            true,
			Error:              "This connection was revoked on this machine.",
		})
	}
	return MCPConnectionEditView{Machines: out, Others: d.otherMCPMachines(out, choices, keys), DevicePub: devicePub}, nil
}

// otherMCPMachines are the choices that are none of a connection's machines. One
// whose grant was revoked is among them, and marked so, while it can be shared.
func (d *Desk) otherMCPMachines(states []MCPMachineGrantEditState, choices []*mcpMachineAnswer, keys map[string]string) []MCPConnectMachineAgents {
	stateOf := make(map[string]*MCPMachineGrantEditState, len(states))
	silent := make(map[string]*MCPMachineGrantEditState) // known by its label only, until it answers once
	for i := range states {
		s := &states[i]
		id := s.MachineID
		if id == "" {
			id = d.lookupMCPHostMachine(s.HostID)
		}
		if key := keys[id]; key != "" {
			stateOf[key] = s
		} else {
			silent[s.MachineLabel] = s
		}
	}
	others := make([]MCPConnectMachineAgents, 0, len(choices))
	for _, a := range choices {
		why := a.unavailable()
		if s := stateOf[keys[a.id]]; s != nil {
			if !s.Revoked || why != "" {
				continue
			}
			s.InOthers = true
		} else if s := silent[shareLabel(a.label)]; s != nil && why != "" {
			if s.Offline {
				s.Unavailable = why
			}
			continue
		}
		others = append(others, a.choice())
	}
	return others
}

// MCPConnectionUpdateAgents updates each specified machine's MCP grant allowlist
// in place via mcp.grant.update. Failures on one machine do not cancel updates
// on other machines; each entry in the returned slice reports its own outcome.
func (d *Desk) MCPConnectionUpdateAgents(ctx context.Context, updates []MCPGrantAgentUpdate) ([]MCPGrantUpdateResult, error) {
	d.storeMu.Lock()
	st, err := d.load()
	d.storeMu.Unlock()
	if err != nil {
		return nil, err
	}

	byID := make(map[string]Machine, len(st.Machines))
	for _, m := range st.Machines {
		byID[machineID(m)] = m
	}

	results := make([]MCPGrantUpdateResult, len(updates))
	var wg sync.WaitGroup
	for i, u := range updates {
		wg.Add(1)
		go func(idx int, upd MCPGrantAgentUpdate) {
			defer wg.Done()
			res := MCPGrantUpdateResult{
				MachineID:    upd.MachineID,
				MachineLabel: strings.TrimSpace(upd.MachineLabel),
				GrantID:      strings.TrimSpace(upd.GrantID),
			}
			hubID, innerID, isInner := parseMCPMachineID(upd.MachineID)
			m, ok := byID[hubID]
			if !ok {
				if res.MachineLabel == "" {
					res.MachineLabel = upd.MachineID
				}
				res.Error = "Saved machine not found."
				results[idx] = res
				return
			}
			if res.MachineLabel == "" {
				if isInner {
					if l := d.lookupMCPMachineLabel(upd.MachineID); l != "" {
						res.MachineLabel = l
					} else {
						res.MachineLabel = innerID
					}
				} else {
					res.MachineLabel = machineLabel(m)
				}
			}
			if res.GrantID == "" {
				res.Error = "Missing grant ID."
				results[idx] = res
				return
			}

			var targets []herdrapi.McpAgentTarget
			if upd.Targets != nil {
				type targetKey struct {
					tid     string
					session string
				}
				seen := make(map[targetKey]bool, len(upd.Targets))
				targets = make([]herdrapi.McpAgentTarget, 0, len(upd.Targets))
				for _, t := range upd.Targets {
					tid := strings.TrimSpace(t.TerminalID)
					if tid == "" {
						continue
					}
					key := targetKey{tid: tid, session: t.AgentSession}
					if seen[key] {
						continue
					}
					seen[key] = true
					entry := herdrapi.McpAgentTarget{TerminalID: tid}
					if t.AgentSession != "" {
						sess := t.AgentSession
						entry.AgentSession = &sess
					}
					targets = append(targets, entry)
				}
			} else {
				seen := make(map[string]bool, len(upd.Agents))
				targets = make([]herdrapi.McpAgentTarget, 0, len(upd.Agents))
				for _, tid := range upd.Agents {
					tid = strings.TrimSpace(tid)
					if tid == "" || seen[tid] {
						continue
					}
					seen[tid] = true
					targets = append(targets, herdrapi.McpAgentTarget{TerminalID: tid})
				}
			}

			var updated herdrapi.ResponseResultMcpGrantUpdated
			err := d.withMCPClient(ctx, m, func(ctx context.Context, client *engine.Client) (err error) {
				updated, err = client.MCPGrantUpdate(ctx, herdrapi.McpGrantUpdateParams{
					GrantID: res.GrantID,
					Agents:  &targets,
					Machine: optionalMachine(innerID),
				})
				return err
			})
			if errors.Is(err, errMCPHerdrTooOld) {
				res.Error = "Machine does not support MCP grants; update herdr."
				results[idx] = res
				return
			}
			if err != nil {
				var api *bridge.APIError
				if errors.As(err, &api) && (api.Code == "guest_revoked" || api.Code == "mcp_grant_not_found") {
					res.Revoked = true
					res.Error = "This connection was revoked on this machine."
				} else {
					res.Error = err.Error()
				}
				results[idx] = res
				return
			}
			res.OK = true
			res.AgentCount = len(updated.Grant.Agents)
			results[idx] = res
		}(i, u)
	}
	wg.Wait()
	return results, nil
}

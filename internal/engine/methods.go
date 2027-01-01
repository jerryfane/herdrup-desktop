package engine

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"

	"github.com/jerryfane/herdrup-desktop/internal/bridge"
	"github.com/jerryfane/herdrup-desktop/internal/herdrapi"
)

// Ping asks herdr for its version, protocol and capabilities, and caches
// the answer for capability checks. A failed ping leaves the cache as it
// was.
func (c *Client) Ping(ctx context.Context) (herdrapi.ResponseResultPong, error) {
	pong, raw, err := callRaw[herdrapi.ResponseResultPong](ctx, c, "ping", herdrapi.PingParams{})
	if err != nil {
		return pong, err
	}
	var extra struct {
		Capabilities struct {
			TranscriptAgy       bool `json:"transcript_agy"`
			TranscriptClaude    bool `json:"transcript_claude"`
			TranscriptCodex     bool `json:"transcript_codex"`
			GramReply           bool `json:"gram_reply"`
			AgentBackgroundWork bool `json:"agent_background_work"`
			GuestFolderShare    bool `json:"guest_folder_share"`
			TranscriptImages    bool `json:"transcript_images"`
			GitmootMessageShow  bool `json:"gitmoot_message_show"`
			AgentCommands       bool `json:"agent_commands"`
			AgentSignin         bool `json:"agent_signin"`
			PaneShowTool        bool `json:"pane_show_tool"`
			GuestTools          bool `json:"guest_tools"`
			FsReadFile          bool `json:"fs_read_file"`
			FsReadRange         bool `json:"fs_read_range"`
			AgentFiles          bool `json:"agent_files"`
			PaneHibernation     bool `json:"pane_hibernation"`
			MCPGrants           bool `json:"mcp_grants"`
			SiteProxy           bool `json:"site_proxy"`
		} `json:"capabilities"`
	}
	_ = json.Unmarshal(raw, &extra)
	c.mu.Lock()
	c.probed, c.pong = true, pong
	c.transcriptAgy = extra.Capabilities.TranscriptAgy
	c.transcriptClaude = extra.Capabilities.TranscriptClaude
	c.transcriptCodex = extra.Capabilities.TranscriptCodex
	c.gramReply = extra.Capabilities.GramReply
	c.agentBackgroundWork = extra.Capabilities.AgentBackgroundWork
	c.guestFolderShare = extra.Capabilities.GuestFolderShare
	c.transcriptImages = extra.Capabilities.TranscriptImages
	c.gitmootMessageShow = extra.Capabilities.GitmootMessageShow
	c.agentCommands = extra.Capabilities.AgentCommands
	c.agentSignin = extra.Capabilities.AgentSignin
	c.paneShowTool = extra.Capabilities.PaneShowTool
	c.guestTools = extra.Capabilities.GuestTools
	c.fsReadFile = extra.Capabilities.FsReadFile
	c.fsReadRange = extra.Capabilities.FsReadRange
	c.agentFiles = extra.Capabilities.AgentFiles
	c.paneHibernation = extra.Capabilities.PaneHibernation
	c.mcpGrants = extra.Capabilities.MCPGrants
	c.siteProxy = extra.Capabilities.SiteProxy
	c.mu.Unlock()
	return pong, nil
}

// MachineStatus is machine.status: the federated machines herdr knows.
func (c *Client) MachineStatus(ctx context.Context) (herdrapi.ResponseResultMachineStatus, error) {
	return call[herdrapi.ResponseResultMachineStatus](ctx, c, "machine.status", herdrapi.EmptyParams{})
}

// StagedUpdate reports the running daemon build without applying an update.
func (c *Client) StagedUpdate(ctx context.Context) (herdrapi.ResponseResultStagedUpdate, error) {
	return call[herdrapi.ResponseResultStagedUpdate](ctx, c, "server.staged_update", herdrapi.EmptyParams{})
}

func (c *Client) UpdateCheck(ctx context.Context) (herdrapi.ResponseResultUpdateCheck, error) {
	return call[herdrapi.ResponseResultUpdateCheck](ctx, c, "server.update_check", herdrapi.EmptyParams{})
}

func (c *Client) UpdateApply(ctx context.Context, p herdrapi.ServerUpdateApplyParams) (herdrapi.ResponseResultUpdateApply, error) {
	return call[herdrapi.ResponseResultUpdateApply](ctx, c, "server.update_apply", p)
}

func (c *Client) UpdateStatus(ctx context.Context) (herdrapi.ResponseResultUpdateStatus, error) {
	return call[herdrapi.ResponseResultUpdateStatus](ctx, c, "server.update_status", herdrapi.EmptyParams{})
}

// AgentList is agent.list.
func (c *Client) AgentList(ctx context.Context, p herdrapi.AgentListParams) (herdrapi.ResponseResultAgentList, error) {
	return call[herdrapi.ResponseResultAgentList](ctx, c, "agent.list", p)
}

// AgentListWithBackgroundWork is agent.list plus each agent's running
// background_work counts (read from raw JSON until the pinned herdr schema
// carries it). The returned map contains only panes with a non-zero total
// (nil when none).
func (c *Client) AgentListWithBackgroundWork(ctx context.Context, p herdrapi.AgentListParams) (list herdrapi.ResponseResultAgentList, bgWork map[string]herdrapi.AgentBackgroundWork, err error) {
	v, raw, err := c.doRaw(ctx, "agent.list", p)
	if err != nil {
		return list, nil, err
	}
	list, ok := v.(herdrapi.ResponseResultAgentList)
	if !ok {
		return list, nil, fmt.Errorf("engine: agent.list result decoded as %T, want %T", v, list)
	}
	var extra struct {
		Agents []struct {
			PaneID         string                        `json:"pane_id"`
			BackgroundWork *herdrapi.AgentBackgroundWork `json:"background_work"`
		} `json:"agents"`
	}
	if err := json.Unmarshal(raw, &extra); err != nil {
		return list, nil, err
	}
	for _, a := range extra.Agents {
		if a.BackgroundWork.Total() > 0 && a.PaneID != "" {
			if bgWork == nil {
				bgWork = make(map[string]herdrapi.AgentBackgroundWork)
			}
			bgWork[a.PaneID] = *a.BackgroundWork
		}
	}
	return list, bgWork, nil
}

// AgentListWithExtras is agent.list plus background_work counts, pane
// hibernation state and what agents need before they take a message
// (AgentSetupRequired.Need), read from raw JSON until the pinned herdr schema
// carries them.
func (c *Client) AgentListWithExtras(ctx context.Context, p herdrapi.AgentListParams) (
	list herdrapi.ResponseResultAgentList,
	bgWork map[string]herdrapi.AgentBackgroundWork,
	hibernation map[string]herdrapi.PaneHibernation,
	setup map[string]string,
	err error,
) {
	v, raw, err := c.doRaw(ctx, "agent.list", p)
	if err != nil {
		return list, nil, nil, nil, err
	}
	list, ok := v.(herdrapi.ResponseResultAgentList)
	if !ok {
		return list, nil, nil, nil, fmt.Errorf("engine: agent.list result decoded as %T, want %T", v, list)
	}
	var extra struct {
		Agents []struct {
			PaneID            string                        `json:"pane_id"`
			BackgroundWork    *herdrapi.AgentBackgroundWork `json:"background_work"`
			Hibernated        bool                          `json:"hibernated"`
			HibernatedSinceMs *uint64                       `json:"hibernated_since_unix_ms"`
			SetupRequired     *herdrapi.AgentSetupRequired  `json:"setup_required"`
		} `json:"agents"`
	}
	if err := json.Unmarshal(raw, &extra); err != nil {
		return list, nil, nil, nil, err
	}
	for _, a := range extra.Agents {
		if a.PaneID == "" {
			continue
		}
		if a.BackgroundWork.Total() > 0 {
			if bgWork == nil {
				bgWork = make(map[string]herdrapi.AgentBackgroundWork)
			}
			bgWork[a.PaneID] = *a.BackgroundWork
		}
		if a.Hibernated {
			if hibernation == nil {
				hibernation = make(map[string]herdrapi.PaneHibernation)
			}
			hibernation[a.PaneID] = herdrapi.PaneHibernation{
				Hibernated:        true,
				HibernatedSinceMs: a.HibernatedSinceMs,
			}
		}
		if need := a.SetupRequired.Need(); need != "" {
			if setup == nil {
				setup = make(map[string]string)
			}
			setup[a.PaneID] = need
		}
	}
	return list, bgWork, hibernation, setup, nil
}

// GuestAgentListWithExtras is GuestAgentListWithFolder plus per-pane hibernation state.
func (c *Client) GuestAgentListWithExtras(ctx context.Context) (
	list herdrapi.ResponseResultAgentList,
	running []bool,
	folder *herdrapi.GuestFolderInfo,
	hibernation map[string]herdrapi.PaneHibernation,
	err error,
) {
	v, raw, err := c.doRaw(ctx, "agent.list", herdrapi.AgentListParams{})
	if err != nil {
		return list, nil, nil, nil, err
	}
	list, ok := v.(herdrapi.ResponseResultAgentList)
	if !ok {
		return list, nil, nil, nil, fmt.Errorf("engine: agent.list result decoded as %T, want %T", v, list)
	}
	var guest struct {
		Agents []struct {
			PaneID            string  `json:"pane_id"`
			GuestRunning      *bool   `json:"guest_running"`
			Hibernated        bool    `json:"hibernated"`
			HibernatedSinceMs *uint64 `json:"hibernated_since_unix_ms"`
		} `json:"agents"`
	}
	if err := json.Unmarshal(raw, &guest); err != nil {
		return list, nil, nil, nil, err
	}
	running = make([]bool, len(list.Agents))
	for i := range running {
		running[i] = i >= len(guest.Agents) || guest.Agents[i].GuestRunning == nil || *guest.Agents[i].GuestRunning
		if i < len(guest.Agents) && guest.Agents[i].Hibernated && guest.Agents[i].PaneID != "" {
			if hibernation == nil {
				hibernation = make(map[string]herdrapi.PaneHibernation)
			}
			hibernation[guest.Agents[i].PaneID] = herdrapi.PaneHibernation{
				Hibernated:        true,
				HibernatedSinceMs: guest.Agents[i].HibernatedSinceMs,
			}
		}
	}
	return list, running, herdrapi.DecodeAgentListFolder(raw), hibernation, nil
}

// PaneWake wakes a hibernated pane via pane.wake.
func (c *Client) PaneWake(ctx context.Context, paneID string) error {
	return c.t.Call(ctx, "pane.wake", herdrapi.PaneTarget{PaneID: paneID}, nil)
}

// GuestAgentListWithFolder is agent.list through herdr's guest gate, whose
// agents also carry guest_running (GuestAgentView, guest_gate.rs:282-320),
// which the schema leaves out, plus the additive `folder` metadata returned
// for dynamic folder shares (`herdr#870`). running[i] is agents[i]'s; absent
// (an older host) is running, as herdrup reads it (Wire.swift:360-361).
func (c *Client) GuestAgentListWithFolder(ctx context.Context) (list herdrapi.ResponseResultAgentList, running []bool, folder *herdrapi.GuestFolderInfo, err error) {
	v, raw, err := c.doRaw(ctx, "agent.list", herdrapi.AgentListParams{})
	if err != nil {
		return list, nil, nil, err
	}
	list, ok := v.(herdrapi.ResponseResultAgentList)
	if !ok {
		return list, nil, nil, fmt.Errorf("engine: agent.list result decoded as %T, want %T", v, list)
	}
	var guest struct {
		Agents []struct {
			GuestRunning *bool `json:"guest_running"`
		} `json:"agents"`
	}
	if err := json.Unmarshal(raw, &guest); err != nil {
		return list, nil, nil, err
	}
	running = make([]bool, len(list.Agents))
	for i := range running {
		running[i] = i >= len(guest.Agents) || guest.Agents[i].GuestRunning == nil || *guest.Agents[i].GuestRunning
	}
	return list, running, herdrapi.DecodeAgentListFolder(raw), nil
}

// AgentRead returns the visible screen or retained output, as text or ANSI.
func (c *Client) AgentRead(ctx context.Context, p herdrapi.AgentReadParams) (herdrapi.ResponseResultPaneRead, error) {
	return call[herdrapi.ResponseResultPaneRead](ctx, c, "agent.read", p)
}

// TranscriptPage is a validated agent.transcript payload kept as raw JSON so
// callers forward protocol JSON directly without decoding every entry.
type TranscriptPage struct {
	Raw       json.RawMessage
	SessionID string
}

// AgentTranscript is agent.transcript (capability agent_transcript), returning
// the validated raw JSON payload and its session_id without decoding entries.
func (c *Client) AgentTranscript(ctx context.Context, p herdrapi.AgentTranscriptParams) (TranscriptPage, error) {
	m, raw, err := c.callTransport(ctx, "agent.transcript", p)
	if err != nil {
		return TranscriptPage{}, err
	}
	var head struct {
		Type      string `json:"type"`
		SessionID string `json:"session_id"`
	}
	if err := json.Unmarshal(raw, &head); err != nil {
		return TranscriptPage{}, &DecodeError{Method: m.Name, Err: err}
	}
	if err := checkTagValue(m, head.Type); err != nil {
		return TranscriptPage{}, err
	}
	return TranscriptPage{Raw: raw, SessionID: head.SessionID}, nil
}

// AgentGet is agent.get: reads one agent's live snapshot (status, composer, etc.).
func (c *Client) AgentGet(ctx context.Context, p herdrapi.AgentTarget) (herdrapi.ResponseResultAgentInfo, error) {
	return call[herdrapi.ResponseResultAgentInfo](ctx, c, "agent.get", p)
}

// PromptWait asks for confirmation rather than just a write to the terminal.
// The desktop composer and MCP send_message use the same wait as iPhone.
var PromptWait = func() herdrapi.AgentPromptWaitOptions {
	timeout := uint64(6000)
	return herdrapi.AgentPromptWaitOptions{TimeoutMs: &timeout, Until: []herdrapi.AgentStatus{
		herdrapi.AgentStatusWorking, herdrapi.AgentStatusIdle, herdrapi.AgentStatusBlocked,
		herdrapi.AgentStatusDone, herdrapi.AgentStatusUnknown}}
}()

// AgentPrompt is agent.prompt, carrying this client's input_source.
func (c *Client) AgentPrompt(ctx context.Context, p herdrapi.AgentPromptParams) (herdrapi.ResponseResultAgentPrompted, error) {
	if p.InputSource == nil {
		p.InputSource = c.inputSource()
	}
	return call[herdrapi.ResponseResultAgentPrompted](ctx, c, "agent.prompt", p)
}

// AgentAnswer is agent.answer (capability agent_answer).
func (c *Client) AgentAnswer(ctx context.Context, p herdrapi.AgentAnswerParams) (herdrapi.ResponseResultAgentAnswer, error) {
	return call[herdrapi.ResponseResultAgentAnswer](ctx, c, "agent.answer", p)
}

// AgentAnswerForm is agent.answer_form (capability ask_form): answers an omp
// HTML-form ask; a field left out of Values keeps the agent's default.
func (c *Client) AgentAnswerForm(ctx context.Context, p herdrapi.AgentAnswerFormParams) (herdrapi.ResponseResultAskFormAnswered, error) {
	return call[herdrapi.ResponseResultAskFormAnswered](ctx, c, "agent.answer_form", p)
}

// AgentDismissAsk is agent.dismiss_ask (capability ask_dismiss): closes an
// omp agent's pending ask as cancelled, as Esc in its dialog does.
func (c *Client) AgentDismissAsk(ctx context.Context, p herdrapi.AgentDismissAskParams) (herdrapi.ResponseResultAskDismissed, error) {
	return call[herdrapi.ResponseResultAskDismissed](ctx, c, "agent.dismiss_ask", p)
}

// AccountsList is accounts.list: the credential accounts, whose labels
// name the account an agent row shows.
func (c *Client) AccountsList(ctx context.Context) (herdrapi.ResponseResultAccountsList, error) {
	return call[herdrapi.ResponseResultAccountsList](ctx, c, "accounts.list", herdrapi.EmptyParams{})
}

func (c *Client) AccountsCreate(ctx context.Context, kind, label string) (herdrapi.ResponseResultAccountsList, error) {
	return call[herdrapi.ResponseResultAccountsList](ctx, c, "accounts.create", herdrapi.AccountsCreateParams{Kind: kind, Label: label})
}

func (c *Client) AccountsRemove(ctx context.Context, id string) (herdrapi.ResponseResultAccountsList, error) {
	return call[herdrapi.ResponseResultAccountsList](ctx, c, "accounts.remove", herdrapi.AccountsRemoveParams{ID: id})
}

// AgentRestart is agent.restart. An empty account is a plain restart and
// omits "account" (herdrup HerdrClient.swift:1286-1319, encodeIfPresent);
// any other account swaps the agent onto it.
func (c *Client) AgentRestart(ctx context.Context, pane, account string) error {
	p := herdrapi.AgentRestartParams{Target: pane}
	if account != "" {
		p.Account = &account
	}
	_, err := call[herdrapi.ResponseResultAgentInfo](ctx, c, "agent.restart", p)
	return err
}

// AgentTransferSession is agent.transfer_session (capability
// agent_session_transfer): a prepare, or with Confirm and TransferID the
// confirmation (herdrup HerdrClient.swift:1326-1383).
func (c *Client) AgentTransferSession(ctx context.Context, p herdrapi.AgentTransferSessionParams) (herdrapi.ResponseResultAgentInfo, error) {
	return call[herdrapi.ResponseResultAgentInfo](ctx, c, "agent.transfer_session", p)
}

// AgentRename is agent.rename: sets the agent's name (herdrup
// HerdrClient.swift:1385-1400).
func (c *Client) AgentRename(ctx context.Context, target, name string) (herdrapi.ResponseResultAgentInfo, error) {
	return call[herdrapi.ResponseResultAgentInfo](ctx, c, "agent.rename", herdrapi.AgentRenameParams{Target: target, Name: &name})
}

// AgentArchive is agent.archive (herdrup HerdrClient.swift:1524-1560).
func (c *Client) AgentArchive(ctx context.Context, p herdrapi.AgentArchiveParams) (herdrapi.ResponseResultAgentInfo, error) {
	return call[herdrapi.ResponseResultAgentInfo](ctx, c, "agent.archive", p)
}

func (c *Client) BackgroundPane(ctx context.Context) (string, error) {
	result, err := call[herdrapi.ResponseResultPaneInfo](ctx, c, "pane.split", herdrapi.PaneSplitParams{Direction: herdrapi.SplitDirectionDown, Focus: false})
	return result.Pane.PaneID, err
}

func (c *Client) PaneList(ctx context.Context) (herdrapi.ResponseResultPaneList, error) {
	return call[herdrapi.ResponseResultPaneList](ctx, c, "pane.list", herdrapi.PaneListParams{})
}

func (c *Client) PaneLayout(ctx context.Context, paneID string) (herdrapi.ResponseResultPaneLayout, error) {
	return call[herdrapi.ResponseResultPaneLayout](ctx, c, "pane.layout", herdrapi.PaneLayoutParams{PaneID: &paneID})
}

func (c *Client) PaneClose(ctx context.Context, pane string) error {
	_, err := c.do(ctx, "pane.close", herdrapi.PaneTarget{PaneID: pane})
	return err
}

func (c *Client) PaneRename(ctx context.Context, pane, label string) error {
	_, err := c.do(ctx, "pane.rename", herdrapi.PaneRenameParams{PaneID: pane, Label: &label})
	return err
}

func (c *Client) PaneRead(ctx context.Context, params herdrapi.PaneReadParams) (herdrapi.ResponseResultPaneRead, error) {
	return call[herdrapi.ResponseResultPaneRead](ctx, c, "pane.read", params)
}

func (c *Client) PaneReadText(ctx context.Context, pane string) (string, error) {
	format := herdrapi.ReadFormatText
	result, err := c.PaneRead(ctx, herdrapi.PaneReadParams{PaneID: pane, Source: herdrapi.ReadSourceRecentUnwrapped, Format: &format})
	return result.Read.Text, err
}

func (c *Client) PaneEnter(ctx context.Context, pane string) error {
	_, err := c.do(ctx, "pane.send_keys", herdrapi.PaneSendKeysParams{PaneID: pane, Keys: []string{"Enter"}, InputSource: c.inputSource()})
	return err
}

// AgentAvatarGet is agent.avatar.get (capability agent_avatar).
func (c *Client) AgentAvatarGet(ctx context.Context, p herdrapi.AgentAvatarGetParams) (herdrapi.ResponseResultAgentAvatarImage, error) {
	return call[herdrapi.ResponseResultAgentAvatarImage](ctx, c, "agent.avatar.get", p)
}

// AgentAvatarSet is agent.avatar.set (capability agent_avatar).
func (c *Client) AgentAvatarSet(ctx context.Context, p herdrapi.AgentAvatarSetParams) (herdrapi.ResponseResultAgentAvatarSet, error) {
	return call[herdrapi.ResponseResultAgentAvatarSet](ctx, c, "agent.avatar.set", p)
}

// AgentGroupsGet is agent.groups.get (capability agent_groups): the
// owner's folders and stars.
func (c *Client) AgentGroupsGet(ctx context.Context) (herdrapi.ResponseResultAgentGroups, error) {
	return call[herdrapi.ResponseResultAgentGroups](ctx, c, "agent.groups.get", herdrapi.EmptyParams{})
}

// GroupsConflictError is agent.groups.set's groups_conflict: p.Revision
// was not the stored revision. Current is the stored document, onto which
// the caller can replay its edit.
type GroupsConflictError struct {
	Message string
	Current herdrapi.ResponseResultAgentGroups
}

func (e *GroupsConflictError) Error() string {
	return "agent.groups.set: groups_conflict: " + e.Message
}

// AgentGroupsSet is agent.groups.set (capability agent_groups): it
// replaces the whole document, and fails with *GroupsConflictError when
// p.Revision is stale.
func (c *Client) AgentGroupsSet(ctx context.Context, p herdrapi.AgentGroupsSetParams) (herdrapi.ResponseResultAgentGroups, error) {
	r, err := call[herdrapi.ResponseResultAgentGroups](ctx, c, "agent.groups.set", p)
	var api *bridge.APIError
	if err == nil || !errors.As(err, &api) || api.Code != "groups_conflict" {
		return r, err
	}
	var body struct {
		Current *herdrapi.ResponseResultAgentGroups `json:"current"`
	}
	if jerr := json.Unmarshal(api.Raw, &body); jerr != nil || body.Current == nil {
		return r, fmt.Errorf("%w (no stored document in the conflict)", err)
	}
	return r, &GroupsConflictError{Message: api.Message, Current: *body.Current}
}

// PaneHistory is pane.history (capability pane_history): older scrollback
// above a pane.stream reset keyframe.
func (c *Client) PaneHistory(ctx context.Context, p herdrapi.PaneHistoryParams) (herdrapi.ResponseResultPaneHistory, error) {
	return call[herdrapi.ResponseResultPaneHistory](ctx, c, "pane.history", p)
}

// GramSend is gram.send.
func (c *Client) GramSend(ctx context.Context, p herdrapi.GramSendParams) (herdrapi.ResponseResultGramSent, error) {
	return call[herdrapi.ResponseResultGramSent](ctx, c, "gram.send", p)
}

// GramPost is gram.post.
func (c *Client) GramPost(ctx context.Context, p herdrapi.GramPostParams) (herdrapi.ResponseResultGramSent, error) {
	return call[herdrapi.ResponseResultGramSent](ctx, c, "gram.post", p)
}

// GramPostReply is gram.post carrying additive herdr#808 fields (reply_to,
// notify) and returning decoded herdr#808 message extras from the reply.
func (c *Client) GramPostReply(ctx context.Context, p herdrapi.GramPostReplyParams) (herdrapi.ResponseResultGramSent, herdrapi.GramMessageExtras, error) {
	res, raw, err := callRaw[herdrapi.ResponseResultGramSent](ctx, c, "gram.post", p)
	if err != nil {
		return res, herdrapi.GramMessageExtras{}, err
	}
	return res, herdrapi.DecodeGramSentExtras(raw), nil
}

// GramListing is gram.list's answer: List, or Unchanged when
// IfUnchangedDigest still matched. Extras carries additive herdr#808 fields
// (reply_to, reply_preview, notification, reply_target) keyed by message ID.
type GramListing struct {
	List      *herdrapi.ResponseResultGramList          `json:"list,omitempty"`
	Unchanged *herdrapi.ResponseResultGramListUnchanged `json:"unchanged,omitempty"`
	Extras    map[string]herdrapi.GramMessageExtras     `json:"extras,omitempty"`
}

// GramList is gram.list.
func (c *Client) GramList(ctx context.Context, p herdrapi.GramListParams) (GramListing, error) {
	v, raw, err := c.doRaw(ctx, "gram.list", p)
	if err != nil {
		return GramListing{}, err
	}
	switch r := v.(type) {
	case herdrapi.ResponseResultGramList:
		return GramListing{List: &r, Extras: herdrapi.DecodeGramListExtras(raw)}, nil
	case herdrapi.ResponseResultGramListUnchanged:
		return GramListing{Unchanged: &r}, nil
	}
	return GramListing{}, fmt.Errorf("engine: gram.list result decoded as %T", v)
}

// GramGrab is gram.grab.
func (c *Client) GramGrab(ctx context.Context, p herdrapi.GramGrabParams) (herdrapi.ResponseResultGramGrabbed, error) {
	return call[herdrapi.ResponseResultGramGrabbed](ctx, c, "gram.grab", p)
}

// GramMarkRead is gram.mark_read.
func (c *Client) GramMarkRead(ctx context.Context, p herdrapi.GramMarkReadParams) error {
	_, err := call[herdrapi.ResponseResultOk](ctx, c, "gram.mark_read", p)
	return err
}

// GramDelete is gram.delete.
func (c *Client) GramDelete(ctx context.Context, p herdrapi.GramDeleteParams) error {
	_, err := call[herdrapi.ResponseResultOk](ctx, c, "gram.delete", p)
	return err
}

// GramGetFile is gram.get_file: a message's whole file, inline.
func (c *Client) GramGetFile(ctx context.Context, p herdrapi.GramGetFileParams) (herdrapi.ResponseResultGramFileContent, error) {
	return call[herdrapi.ResponseResultGramFileContent](ctx, c, "gram.get_file", p)
}

// GramGetFileChunk is gram.get_file_chunk: one piece of a message's file.
func (c *Client) GramGetFileChunk(ctx context.Context, p herdrapi.GramGetFileChunkParams) (herdrapi.ResponseResultGramFileChunk, error) {
	return call[herdrapi.ResponseResultGramFileChunk](ctx, c, "gram.get_file_chunk", p)
}

// GramUploadChunk is gram.upload_chunk: one piece of an upload. GramUpload
// sends a whole file.
func (c *Client) GramUploadChunk(ctx context.Context, p herdrapi.GramUploadChunkParams) error {
	_, err := call[herdrapi.ResponseResultOk](ctx, c, "gram.upload_chunk", p)
	return err
}

// GramUploadDiscard is gram.upload.discard: drop an upload never posted.
func (c *Client) GramUploadDiscard(ctx context.Context, p herdrapi.GramUploadDiscardParams) (herdrapi.ResponseResultGramUploadDiscarded, error) {
	return call[herdrapi.ResponseResultGramUploadDiscarded](ctx, c, "gram.upload.discard", p)
}

// The guest methods are owner only. Each takes an optional Machine in its
// params that targets a federated machine instead of this one.

// GuestInviteCreate is guest.invite.create.
func (c *Client) GuestInviteCreate(ctx context.Context, p herdrapi.GuestInviteCreateParams) (herdrapi.ResponseResultGuestInviteCreated, error) {
	return call[herdrapi.ResponseResultGuestInviteCreated](ctx, c, "guest.invite.create", p)
}

// GuestInviteCreateFolder is guest.invite.create targeting a dynamic owner
// folder (`folder_id`, `herdr#870`).
func (c *Client) GuestInviteCreateFolder(ctx context.Context, p herdrapi.GuestInviteCreateFolderParams) (herdrapi.ResponseResultGuestInviteCreatedWithFolder, error) {
	_, raw, err := c.doRaw(ctx, "guest.invite.create", p)
	if err != nil {
		return herdrapi.ResponseResultGuestInviteCreatedWithFolder{}, err
	}
	var out herdrapi.ResponseResultGuestInviteCreatedWithFolder
	if err := json.Unmarshal(raw, &out); err != nil {
		return herdrapi.ResponseResultGuestInviteCreatedWithFolder{}, err
	}
	return out, nil
}

// The owner_access methods (herdr #491, web owner access) are owner only and
// answer for the machine they run on: the approving device opens one session
// per machine. They take no machine param (herdr refuses one).

// OwnerAccessInfo is owner_access.info.
func (c *Client) OwnerAccessInfo(ctx context.Context) (herdrapi.ResponseResultOwnerAccessInfo, error) {
	return call[herdrapi.ResponseResultOwnerAccessInfo](ctx, c, "owner_access.info", herdrapi.OwnerAccessInfoParams{})
}

// OwnerAccessList is owner_access.list.
func (c *Client) OwnerAccessList(ctx context.Context) (herdrapi.ResponseResultOwnerAccessList, error) {
	return call[herdrapi.ResponseResultOwnerAccessList](ctx, c, "owner_access.list", herdrapi.OwnerAccessListParams{})
}

// OwnerAccessAdd is owner_access.add.
func (c *Client) OwnerAccessAdd(ctx context.Context, p herdrapi.OwnerAccessAddParams) (herdrapi.ResponseResultOwnerAccessAdded, error) {
	return call[herdrapi.ResponseResultOwnerAccessAdded](ctx, c, "owner_access.add", p)
}

// OwnerAccessRenew is owner_access.renew.
func (c *Client) OwnerAccessRenew(ctx context.Context, p herdrapi.OwnerAccessRenewParams) (herdrapi.ResponseResultOwnerAccessRenewed, error) {
	return call[herdrapi.ResponseResultOwnerAccessRenewed](ctx, c, "owner_access.renew", p)
}

// OwnerAccessRemove is owner_access.remove.
func (c *Client) OwnerAccessRemove(ctx context.Context, p herdrapi.OwnerAccessRemoveParams) (herdrapi.ResponseResultOwnerAccessRemoved, error) {
	return call[herdrapi.ResponseResultOwnerAccessRemoved](ctx, c, "owner_access.remove", p)
}

// GuestList is guest.list.
func (c *Client) GuestList(ctx context.Context, p herdrapi.GuestListParams) (herdrapi.ResponseResultGuestList, error) {
	return call[herdrapi.ResponseResultGuestList](ctx, c, "guest.list", p)
}

// GuestListWithFolders is guest.list with `include_folders: true` (`herdr#870`)
// decoding both single-agent and dynamic folder grants/invites.
func (c *Client) GuestListWithFolders(ctx context.Context, machine *string) (herdrapi.ResponseResultGuestListWithFolders, error) {
	_, raw, err := c.doRaw(ctx, "guest.list", herdrapi.GuestListParamsWithFolders{Machine: machine, IncludeFolders: true})
	if err != nil {
		return herdrapi.ResponseResultGuestListWithFolders{}, err
	}
	var out herdrapi.ResponseResultGuestListWithFolders
	if err := json.Unmarshal(raw, &out); err != nil {
		return herdrapi.ResponseResultGuestListWithFolders{}, err
	}
	return out, nil
}

// GuestRevoke is guest.revoke.
func (c *Client) GuestRevoke(ctx context.Context, p herdrapi.GuestRevokeParams) (herdrapi.ResponseResultGuestRevoked, error) {
	return call[herdrapi.ResponseResultGuestRevoked](ctx, c, "guest.revoke", p)
}

// GuestShareGramParams picks the share whose Gram sharing changes: guest
// GuestID on Machine (nil: the server itself). The tags are guest.update's.
type GuestShareGramParams struct {
	Machine   *string `json:"machine,omitempty"`
	GuestID   string  `json:"guest_id"`
	ShareGram bool    `json:"share_gram"`
}

// GuestShareGram is guest.update {guest_id, share_gram}: share the agent's
// Gram with that guest or stop. It answers guest_updated; a relabel
// (machine_label) is GuestRelabel's, which answers guest_relabeled.
func (c *Client) GuestShareGram(ctx context.Context, p GuestShareGramParams) (herdrapi.ResponseResultGuestUpdated, error) {
	return call[herdrapi.ResponseResultGuestUpdated](ctx, c, "guest.update", herdrapi.GuestUpdateParams{Machine: p.Machine, GuestID: &p.GuestID, ShareGram: &p.ShareGram})
}

// GuestRelabel is guest.update {machine_label} without a scope (herdr #519):
// every active guest and pending invite on the server names it label. Only a
// server whose ping reports guest_relabel takes it. rev, when not nil, is the
// label's revision (machine_label_rev, herdr #526): a record takes the label
// only when rev is above its own; only a server whose ping reports
// guest_relabel_rev honours it.
func (c *Client) GuestRelabel(ctx context.Context, label string, rev *uint64) (herdrapi.ResponseResultGuestRelabeled, error) {
	return call[herdrapi.ResponseResultGuestRelabeled](ctx, c, "guest.update", herdrapi.GuestUpdateParamsWithFolders{
		GuestUpdateParams: herdrapi.GuestUpdateParams{MachineLabel: &label, MachineLabelRev: rev},
		IncludeFolders:    true,
	})
}

// GuestRemoveDevice is guest.remove_device.
func (c *Client) GuestRemoveDevice(ctx context.Context, p herdrapi.GuestRemoveDeviceParams) (herdrapi.ResponseResultGuestDeviceRemoved, error) {
	return call[herdrapi.ResponseResultGuestDeviceRemoved](ctx, c, "guest.remove_device", p)
}

// GuestAudit is guest.audit, its folder entries' folder_id and agent_name
// kept (herdrapi.GuestAuditEntryWithFolder).
func (c *Client) GuestAudit(ctx context.Context, p herdrapi.GuestAuditParams) (herdrapi.ResponseResultGuestAuditWithFolders, error) {
	_, raw, err := c.doRaw(ctx, "guest.audit", p)
	if err != nil {
		return herdrapi.ResponseResultGuestAuditWithFolders{}, err
	}
	var out herdrapi.ResponseResultGuestAuditWithFolders
	if err := json.Unmarshal(raw, &out); err != nil {
		return herdrapi.ResponseResultGuestAuditWithFolders{}, err
	}
	return out, nil
}

// PromptLogList is prompt_log.list: the owner's recent prompts, newest
// first, with the open and unread counts.
func (c *Client) PromptLogList(ctx context.Context, p herdrapi.PromptLogListParams) (herdrapi.ResponseResultPromptLogList, error) {
	return call[herdrapi.ResponseResultPromptLogList](ctx, c, "prompt_log.list", p)
}

// PromptLogMarkRead is prompt_log.mark_read: ids, or every entry when all.
func (c *Client) PromptLogMarkRead(ctx context.Context, p herdrapi.PromptLogMarkReadParams) (herdrapi.ResponseResultPromptLogMarkedRead, error) {
	return call[herdrapi.ResponseResultPromptLogMarkedRead](ctx, c, "prompt_log.mark_read", p)
}

// AgentTopicsList reads an omp agent's topics (herdr #475). A herdr that
// serves the list from its cache (#520) says how current it is in Stale and
// AsOfUnixMs; one that reads the agent live leaves both zero. An agent that
// cannot be reached or didn't answer in time answers topics_unreachable or
// topics_timeout.
func (c *Client) AgentTopicsList(ctx context.Context, target string) (herdrapi.ResponseResultAgentTopics, error) {
	return call[herdrapi.ResponseResultAgentTopics](ctx, c, "agent.topics.list", herdrapi.AgentTarget{Target: target})
}

// AgentTopicsNew starts a topic with its title and first message.
func (c *Client) AgentTopicsNew(ctx context.Context, p herdrapi.AgentTopicsNewParams) (herdrapi.ResponseResultAgentTopicCreated, error) {
	return call[herdrapi.ResponseResultAgentTopicCreated](ctx, c, "agent.topics.new", p)
}

// AgentTopicsSend sends a message to one topic; Mode says how it was taken.
func (c *Client) AgentTopicsSend(ctx context.Context, p herdrapi.AgentTopicsSendParams) (herdrapi.ResponseResultAgentTopicSent, error) {
	return call[herdrapi.ResponseResultAgentTopicSent](ctx, c, "agent.topics.send", p)
}

// AgentTopicsClose, AgentTopicsReopen and AgentTopicsRename change one topic.
func (c *Client) AgentTopicsClose(ctx context.Context, p herdrapi.AgentTopicTarget) error {
	_, err := call[herdrapi.ResponseResultAgentTopicUpdated](ctx, c, "agent.topics.close", p)
	return err
}

func (c *Client) AgentTopicsReopen(ctx context.Context, p herdrapi.AgentTopicTarget) error {
	_, err := call[herdrapi.ResponseResultAgentTopicUpdated](ctx, c, "agent.topics.reopen", p)
	return err
}

func (c *Client) AgentTopicsRename(ctx context.Context, p herdrapi.AgentTopicsRenameParams) error {
	_, err := call[herdrapi.ResponseResultAgentTopicUpdated](ctx, c, "agent.topics.rename", p)
	return err
}

// AgentTopicsSetEnabled switches one omp agent onto the topics build or back
// (capability agent_topics_switch); Changed is false when it already was so.
func (c *Client) AgentTopicsSetEnabled(ctx context.Context, p herdrapi.AgentTopicsSetEnabledParams) (herdrapi.ResponseResultAgentTopicsSwitched, error) {
	return call[herdrapi.ResponseResultAgentTopicsSwitched](ctx, c, "agent.topics.set_enabled", p)
}

// AgentTopicsAcceptSuggestion starts the topic an agent suggested, with the
// messages it picked (capability agent_topic_suggestions).
func (c *Client) AgentTopicsAcceptSuggestion(ctx context.Context, p herdrapi.AgentTopicSuggestionTarget) (herdrapi.ResponseResultAgentTopicSuggestionAccepted, error) {
	return call[herdrapi.ResponseResultAgentTopicSuggestionAccepted](ctx, c, "agent.topics.accept_suggestion", p)
}

// AgentTopicsDismissSuggestion sets an agent's topic suggestion aside.
func (c *Client) AgentTopicsDismissSuggestion(ctx context.Context, p herdrapi.AgentTopicSuggestionTarget) (herdrapi.ResponseResultAgentTopicSuggestionDismissed, error) {
	return call[herdrapi.ResponseResultAgentTopicSuggestionDismissed](ctx, c, "agent.topics.dismiss_suggestion", p)
}

// AgentTopicsOrganise asks the agent to propose topics from its Inbox; the
// proposals arrive later as open suggestions.
func (c *Client) AgentTopicsOrganise(ctx context.Context, p herdrapi.AgentTopicsOrganiseParams) (herdrapi.ResponseResultAgentTopicsOrganiseStarted, error) {
	return call[herdrapi.ResponseResultAgentTopicsOrganiseStarted](ctx, c, "agent.topics.organise", p)
}

// AgentTranscriptImageThumbnail calls `agent.transcript.image` with `thumbnail`
// (`herdr#896`, capability `transcript_images`).
func (c *Client) AgentTranscriptImageThumbnail(ctx context.Context, p herdrapi.AgentTranscriptImageParams) (herdrapi.ResponseResultTranscriptImageThumbnail, error) {
	var zero herdrapi.ResponseResultTranscriptImageThumbnail
	var raw json.RawMessage
	if err := c.t.Call(ctx, "agent.transcript.image", p, &raw); err != nil {
		return zero, c.mapError("agent.transcript.image", err)
	}
	var out herdrapi.ResponseResultTranscriptImageThumbnail
	if err := json.Unmarshal(raw, &out); err != nil {
		return zero, &DecodeError{Method: "agent.transcript.image", Err: err}
	}
	if out.Type != "transcript_image_thumbnail" {
		return zero, fmt.Errorf("engine: agent.transcript.image unexpected result type %q", out.Type)
	}
	return out, nil
}

// AgentTranscriptImageChunk calls `agent.transcript.image` without `thumbnail`
// (`herdr#896`, capability `transcript_images`), reading one <= 512 KiB chunk.
func (c *Client) AgentTranscriptImageChunk(ctx context.Context, p herdrapi.AgentTranscriptImageParams) (herdrapi.ResponseResultTranscriptImageChunk, error) {
	var zero herdrapi.ResponseResultTranscriptImageChunk
	var raw json.RawMessage
	if err := c.t.Call(ctx, "agent.transcript.image", p, &raw); err != nil {
		return zero, c.mapError("agent.transcript.image", err)
	}
	var out herdrapi.ResponseResultTranscriptImageChunk
	if err := json.Unmarshal(raw, &out); err != nil {
		return zero, &DecodeError{Method: "agent.transcript.image", Err: err}
	}
	if out.Type != "transcript_image_chunk" {
		return zero, fmt.Errorf("engine: agent.transcript.image unexpected result type %q", out.Type)
	}
	return out, nil
}

// AgentCommandsList calls `agent.commands.list` (herdr#1321, capability
// `agent_commands`): the "/" commands and models the agent offers.
func (c *Client) AgentCommandsList(ctx context.Context, p herdrapi.AgentCommandsListParams) (herdrapi.ResponseResultAgentCommands, error) {
	var zero, out herdrapi.ResponseResultAgentCommands
	if err := c.t.Call(ctx, "agent.commands.list", p, &out); err != nil {
		return zero, c.mapError("agent.commands.list", err)
	}
	if out.Type != "agent_commands" {
		return zero, fmt.Errorf("engine: agent.commands.list unexpected result type %q", out.Type)
	}
	return out, nil
}

// AgentCommandRun calls `agent.commands.run`: one "/" command, run by the agent
// itself and not recorded as a prompt.
func (c *Client) AgentCommandRun(ctx context.Context, p herdrapi.AgentCommandRunParams) (herdrapi.ResponseResultAgentCommandRun, error) {
	var zero, out herdrapi.ResponseResultAgentCommandRun
	if err := c.t.Call(ctx, "agent.commands.run", p, &out); err != nil {
		return zero, c.mapError("agent.commands.run", err)
	}
	if out.Type != "agent_command_run" {
		return zero, fmt.Errorf("engine: agent.commands.run unexpected result type %q", out.Type)
	}
	return out, nil
}

// AgentSigninOptions calls `agent.signin.options` (herdr#1320, capability
// `agent_signin`): the AI services the agent can sign in to.
func (c *Client) AgentSigninOptions(ctx context.Context, p herdrapi.AgentSigninTarget) (herdrapi.ResponseResultAgentSigninOptions, error) {
	var zero, out herdrapi.ResponseResultAgentSigninOptions
	if err := c.t.Call(ctx, "agent.signin.options", p, &out); err != nil {
		return zero, c.mapError("agent.signin.options", err)
	}
	if out.Type != "agent_signin_options" {
		return zero, fmt.Errorf("engine: agent.signin.options unexpected result type %q", out.Type)
	}
	return out, nil
}

// AgentSigninStart calls `agent.signin.start`, which ends the sign-in that ran
// on the server before.
func (c *Client) AgentSigninStart(ctx context.Context, p herdrapi.AgentSigninStartParams) (*herdrapi.AgentSignin, error) {
	return c.agentSigninCall(ctx, "agent.signin.start", p)
}

// AgentSigninSubmit calls `agent.signin.submit` with the value the sign-in
// asked for.
func (c *Client) AgentSigninSubmit(ctx context.Context, p herdrapi.AgentSigninSubmitParams) (*herdrapi.AgentSignin, error) {
	return c.agentSigninCall(ctx, "agent.signin.submit", p)
}

// AgentSigninStatus calls `agent.signin.status`: the agent's sign-in, nil when
// there is none.
func (c *Client) AgentSigninStatus(ctx context.Context, p herdrapi.AgentSigninTarget) (*herdrapi.AgentSignin, error) {
	return c.agentSigninCall(ctx, "agent.signin.status", p)
}

// AgentSigninCancel calls `agent.signin.cancel`.
func (c *Client) AgentSigninCancel(ctx context.Context, p herdrapi.AgentSigninCancelParams) (*herdrapi.AgentSignin, error) {
	return c.agentSigninCall(ctx, "agent.signin.cancel", p)
}

func (c *Client) agentSigninCall(ctx context.Context, method string, p any) (*herdrapi.AgentSignin, error) {
	var out herdrapi.ResponseResultAgentSignin
	if err := c.t.Call(ctx, method, p, &out); err != nil {
		return nil, c.mapError(method, err)
	}
	if out.Type != "agent_signin" {
		return nil, fmt.Errorf("engine: %s unexpected result type %q", method, out.Type)
	}
	return out.Signin, nil
}

// GitmootMessageShow calls `gitmoot.message.show` (`herdr#943`, capability
// `gitmoot_message_show`) to fetch one full gitmoot message by numeric ID.
func (c *Client) GitmootMessageShow(ctx context.Context, p herdrapi.GitmootMessageShowParams) (herdrapi.ResponseResultGitmootMessage, error) {
	var zero herdrapi.ResponseResultGitmootMessage
	var raw json.RawMessage
	if err := c.t.Call(ctx, "gitmoot.message.show", p, &raw); err != nil {
		return zero, c.mapError("gitmoot.message.show", err)
	}
	var out herdrapi.ResponseResultGitmootMessage
	if err := json.Unmarshal(raw, &out); err != nil {
		return zero, &DecodeError{Method: "gitmoot.message.show", Err: err}
	}
	if out.Type != "gitmoot_message" {
		return zero, fmt.Errorf("engine: gitmoot.message.show unexpected result type %q", out.Type)
	}
	return out, nil
}

// MCPGrantCreate calls `mcp.grant.create` (capability `mcp_grants`).
func (c *Client) MCPGrantCreate(ctx context.Context, p herdrapi.McpGrantCreateParams) (herdrapi.ResponseResultMcpGrantCreated, error) {
	var zero herdrapi.ResponseResultMcpGrantCreated
	var raw json.RawMessage
	if err := c.t.Call(ctx, "mcp.grant.create", p, &raw); err != nil {
		return zero, c.mapError("mcp.grant.create", err)
	}
	var out herdrapi.ResponseResultMcpGrantCreated
	if err := json.Unmarshal(raw, &out); err != nil {
		return zero, &DecodeError{Method: "mcp.grant.create", Err: err}
	}
	if out.Type != "mcp_grant_created" {
		return zero, fmt.Errorf("engine: mcp.grant.create unexpected result type %q", out.Type)
	}
	return out, nil
}

// MCPGrantRevoke calls `mcp.grant.revoke` (capability `mcp_grants`).
func (c *Client) MCPGrantRevoke(ctx context.Context, p herdrapi.McpGrantRevokeParams) (herdrapi.ResponseResultMcpGrantRevoked, error) {
	var zero herdrapi.ResponseResultMcpGrantRevoked
	var raw json.RawMessage
	if err := c.t.Call(ctx, "mcp.grant.revoke", p, &raw); err != nil {
		return zero, c.mapError("mcp.grant.revoke", err)
	}
	var out herdrapi.ResponseResultMcpGrantRevoked
	if err := json.Unmarshal(raw, &out); err != nil {
		return zero, &DecodeError{Method: "mcp.grant.revoke", Err: err}
	}
	if out.Type != "mcp_grant_revoked" {
		return zero, fmt.Errorf("engine: mcp.grant.revoke unexpected result type %q", out.Type)
	}
	return out, nil
}

// MCPGrantList calls `mcp.grant.list` (capability `mcp_grants`).
func (c *Client) MCPGrantList(ctx context.Context, p herdrapi.McpGrantListParams) (herdrapi.ResponseResultMcpGrantList, error) {
	var zero herdrapi.ResponseResultMcpGrantList
	var raw json.RawMessage
	if err := c.t.Call(ctx, "mcp.grant.list", p, &raw); err != nil {
		return zero, c.mapError("mcp.grant.list", err)
	}
	var out herdrapi.ResponseResultMcpGrantList
	if err := json.Unmarshal(raw, &out); err != nil {
		return zero, &DecodeError{Method: "mcp.grant.list", Err: err}
	}
	if out.Type != "mcp_grant_list" {
		return zero, fmt.Errorf("engine: mcp.grant.list unexpected result type %q", out.Type)
	}
	return out, nil
}

// MCPGrantUpdate calls `mcp.grant.update` (capability `mcp_grants`).
func (c *Client) MCPGrantUpdate(ctx context.Context, p herdrapi.McpGrantUpdateParams) (herdrapi.ResponseResultMcpGrantUpdated, error) {
	var zero herdrapi.ResponseResultMcpGrantUpdated
	var raw json.RawMessage
	if err := c.t.Call(ctx, "mcp.grant.update", p, &raw); err != nil {
		return zero, c.mapError("mcp.grant.update", err)
	}
	var out herdrapi.ResponseResultMcpGrantUpdated
	if err := json.Unmarshal(raw, &out); err != nil {
		return zero, &DecodeError{Method: "mcp.grant.update", Err: err}
	}
	if out.Type != "mcp_grant_updated" {
		return zero, fmt.Errorf("engine: mcp.grant.update unexpected result type %q", out.Type)
	}
	return out, nil
}

// FsReadFileParams are the parameters for `fs.read_file` (capability `fs_read_file`).
type FsReadFileParams struct {
	Path     string  `json:"path"`
	Target   *string `json:"target,omitempty"`
	MaxBytes *uint64 `json:"max_bytes,omitempty"`
}

// FsReadFileResult is the `file_read` result of `fs.read_file`.
type FsReadFileResult struct {
	Type       string `json:"type"`
	Path       string `json:"path"`
	Name       string `json:"name"`
	Size       uint64 `json:"size"`
	DataBase64 string `json:"data_base64"`
}

// FsReadFile calls `fs.read_file` (capability `fs_read_file`) to read one bounded
// regular file scoped to the granted agent's working directory.
func (c *Client) FsReadFile(ctx context.Context, p FsReadFileParams) (FsReadFileResult, error) {
	var zero FsReadFileResult
	var raw json.RawMessage
	if err := c.t.Call(ctx, "fs.read_file", p, &raw); err != nil {
		return zero, c.mapError("fs.read_file", err)
	}
	var out FsReadFileResult
	if err := json.Unmarshal(raw, &out); err != nil {
		return zero, &DecodeError{Method: "fs.read_file", Err: err}
	}
	if out.Type != "file_read" {
		return zero, fmt.Errorf("engine: fs.read_file unexpected result type %q", out.Type)
	}
	return out, nil
}

// FsStatFileParams are the parameters for `fs.stat_file` (capability `fs_read_range`).
type FsStatFileParams struct {
	Path   string  `json:"path"`
	Target *string `json:"target,omitempty"`
}

// FsStatFileResult is the result of `fs.stat_file`.
type FsStatFileResult struct {
	Path           string `json:"path"`
	Name           string `json:"name"`
	Mime           string `json:"mime"`
	Size           uint64 `json:"size"`
	ModifiedUnixMs int64  `json:"modified_unix_ms"`
	Version        string `json:"version"`
}

// FsStatFile calls `fs.stat_file` (capability `fs_read_range`).
func (c *Client) FsStatFile(ctx context.Context, p FsStatFileParams) (FsStatFileResult, error) {
	var zero FsStatFileResult
	var raw json.RawMessage
	if err := c.t.Call(ctx, "fs.stat_file", p, &raw); err != nil {
		return zero, c.mapError("fs.stat_file", err)
	}
	var out FsStatFileResult
	if err := json.Unmarshal(raw, &out); err != nil {
		return zero, &DecodeError{Method: "fs.stat_file", Err: err}
	}
	return out, nil
}

// FsReadRangeParams are the parameters for `fs.read_range` (capability `fs_read_range`).
type FsReadRangeParams struct {
	Path    string  `json:"path"`
	Target  *string `json:"target,omitempty"`
	Offset  uint64  `json:"offset"`
	Length  uint64  `json:"length"`
	Version string  `json:"version,omitempty"`
}

// FsReadRangeResult is the result of `fs.read_range`.
type FsReadRangeResult struct {
	Offset      uint64 `json:"offset"`
	BytesBase64 string `json:"bytes_base64"`
	EOF         bool   `json:"eof"`
	Size        uint64 `json:"size"`
	Version     string `json:"version"`
}

// FsReadRange calls `fs.read_range` (capability `fs_read_range`).
func (c *Client) FsReadRange(ctx context.Context, p FsReadRangeParams) (FsReadRangeResult, error) {
	var zero FsReadRangeResult
	var raw json.RawMessage
	if err := c.t.Call(ctx, "fs.read_range", p, &raw); err != nil {
		return zero, c.mapError("fs.read_range", err)
	}
	var out FsReadRangeResult
	if err := json.Unmarshal(raw, &out); err != nil {
		return zero, &DecodeError{Method: "fs.read_range", Err: err}
	}
	return out, nil
}

// AgentFilesParams are the parameters for `agent.files` (capability `agent_files`).
type AgentFilesParams struct {
	Target string  `json:"target"`
	Before *string `json:"before,omitempty"`
	Limit  *uint32 `json:"limit,omitempty"`
	Topic  *string `json:"topic,omitempty"`
}

// AgentFileItem is one file named or sent by the agent in `agent.files`.
type AgentFileItem struct {
	ID          string  `json:"id"`
	Title       string  `json:"title"`
	Path        string  `json:"path"`
	Kind        string  `json:"kind"`
	Mime        string  `json:"mime"`
	Size        *uint64 `json:"size,omitempty"`
	NamedUnixMs uint64  `json:"named_unix_ms"`
	Exists      bool    `json:"exists"`
}

// AgentFilesResult is the result of `agent.files`.
type AgentFilesResult struct {
	Files    []AgentFileItem `json:"files"`
	Revision uint64          `json:"revision"`
	Before   *string         `json:"before,omitempty"`
}

// AgentFiles calls `agent.files` (capability `agent_files`).
func (c *Client) AgentFiles(ctx context.Context, p AgentFilesParams) (AgentFilesResult, error) {
	var zero AgentFilesResult
	var raw json.RawMessage
	if err := c.t.Call(ctx, "agent.files", p, &raw); err != nil {
		return zero, c.mapError("agent.files", err)
	}
	var out AgentFilesResult
	if err := json.Unmarshal(raw, &out); err != nil {
		return zero, &DecodeError{Method: "agent.files", Err: err}
	}
	return out, nil
}

// NotificationsRegisterDevice registers or updates a mobile push device on the
// connected herdr daemon (owner or guest path).
func (c *Client) NotificationsRegisterDevice(ctx context.Context, p herdrapi.NotificationsRegisterDeviceParams) error {
	var raw json.RawMessage
	if err := c.t.Call(ctx, "notifications.register_device", p, &raw); err != nil {
		return c.mapError("notifications.register_device", err)
	}
	return nil
}

// NotificationsUnregisterDevice removes a mobile push device from the connected
// herdr daemon (owner or guest path).
func (c *Client) NotificationsUnregisterDevice(ctx context.Context, p herdrapi.NotificationsUnregisterDeviceParams) error {
	var raw json.RawMessage
	if err := c.t.Call(ctx, "notifications.unregister_device", p, &raw); err != nil {
		return c.mapError("notifications.unregister_device", err)
	}
	return nil
}

package herdrapi

import "reflect"

// Method is one herdr API method the app calls. herdr's schema lists each
// method's params but not what it answers, which capability gates it, or
// whether it streams, so this table keeps those by hand. Each entry cites
// its line in herdr's operation catalogue (define_operations! in
// src/api/schema.rs) and where herdr builds its result, at the pinned
// commit. TestMethodTable checks every type and result tag against the
// generated schema types.
type Method struct {
	// Name is the wire "method".
	Name string
	// Params is the params type, a struct; encode a value of it.
	Params reflect.Type
	// Results are the success replies, by their "type" tag. For a
	// streaming method this is the acknowledgement on the first line.
	Results []Result
	// Capability is the ServerCapabilities flag a server must advertise for
	// the method (or, for events.subscribe, for the contract typed here);
	// "" when every server in scope has it. herdr without the method
	// answers unknown_method.
	Capability Capability
	// Streaming methods keep the connection open after the
	// acknowledgement. herdr refuses them on `api-bridge --multi`
	// (src/remote.rs:36-42), so each needs its own bridge process.
	Streaming bool
}

// Result is one success reply of a method.
type Result struct {
	// Tag is the reply's ResponseResult "type".
	Tag string
	// Type is the ResponseResult variant struct the tag decodes to.
	Type reflect.Type
}

// Capability is a boolean ServerCapabilities flag, by its JSON name.
type Capability string

const (
	CapabilityNone             Capability = ""
	CapabilityEventsV2         Capability = "events_v2"
	CapabilityPaneHistory      Capability = "pane_history"
	CapabilityAgentTranscript  Capability = "agent_transcript"
	CapabilityAgentAnswer      Capability = "agent_answer"
	CapabilityAgentAvatar      Capability = "agent_avatar"
	CapabilityAgentGroups      Capability = "agent_groups"
	CapabilityGramUploadStream Capability = "gram_upload_stream"
	CapabilityAPIBridgeMulti   Capability = "api_bridge_multi"
	CapabilityServerUpdate     Capability = "server_update"
	// The schema's agent_session_transfer flag (src/api/schema/server.rs:68).
	CapabilityAgentSessionTransfer Capability = "agent_session_transfer"
	// agent.answer_form and the `form` on asks (herdr ask-form contract, 2026-11-10).
	CapabilityAskForm Capability = "ask_form"
	// agent.dismiss_ask and pending_ask.dismissable (herdr #484). The page
	// gates its Dismiss on dismissable alone, which a guest's view carries too.
	CapabilityAskDismiss Capability = "ask_dismiss"
	// agent.transcript max_bytes: a size-budgeted newest or older page (herdr #409).
	CapabilityTranscriptMaxBytes Capability = "transcript_max_bytes"
	// agent.topics.*, the agent.topics.changed event and topic_sessions (herdr #475).
	CapabilityAgentTopics Capability = "agent_topics"
	// agent.transcript honours topic (herdr #475); a server without it pages
	// the agent's main conversation, so topic is never sent there.
	CapabilityAgentTranscriptTopic Capability = "agent_transcript_topic"
	// agent.topics.set_enabled and topics_enabled on agent.list/agent.get
	// (herdr #489): the owner's per-agent Topics switch.
	CapabilityAgentTopicsSwitch Capability = "agent_topics_switch"
	// agent.topics.set_enabled honours when_idle and agent.list/agent.get
	// report topics_switch_pending (herdr #493).
	CapabilityAgentTopicsSwitchWhenIdle Capability = "agent_topics_switch_when_idle"
	// agent.topics.accept_suggestion, dismiss_suggestion and organise,
	// suggestions on agent.topics.list and topic_suggestion transcript
	// entries (herdr #490).
	CapabilityAgentTopicSuggestions Capability = "agent_topic_suggestions"
	// agent.transcript relay_entries: handovers between the Inbox and its
	// topics come back as `relay` entries (herdr #521); a server without it
	// ignores the param and sends them as `user`/`note`.
	CapabilityTranscriptRelayEntries Capability = "transcript_relay_entries"
	// guest.update {machine_label}: relabel the machine for existing shares
	// (herdr #519). Older servers refuse a guest.update without guest_id and
	// share_gram.
	CapabilityGuestRelabel Capability = "guest_relabel"
	// guest.update and guest.invite.create take machine_label_rev: a label
	// reaches only records holding a lower revision (herdr #526). Older
	// servers ignore the field and overwrite unconditionally.
	CapabilityGuestRelabelRev Capability = "guest_relabel_rev"
	// pair.add_key, pair.keys.list and pair.keys.remove: device keys in
	// authorized_keys (herdr #529). Only the owner's own connection's ping
	// reports it.
	CapabilityPairAddKey Capability = "pair_add_key"
	// prompt_log.list, prompt_log.mark_read and the prompt_log.changed
	// subscription: the owner's prompts and their replies (herdr #574,
	// 1bc05a52). Owner only: fenced, guest and federation callers are refused.
	CapabilityPromptLog Capability = "prompt_log"
	// agent.transcript carries owner-only ci_checks summaries for PRs and
	// GitHub Actions workflow runs referenced in the agent's tool calls
	// (herdr #748).
	CapabilityAgentTranscriptCi Capability = "agent_transcript_ci"
	// agent.transcript honours review (herdr #698): a gitmoot review run's
	// own conversation. A server without it ignores review and pages the
	// agent's own conversation, so review is never sent there.
	CapabilityAgentTranscriptReview Capability = "agent_transcript_review"
	// agent.transcript marks the owner's app turns origin "mine" (herdr #630,
	// 7f85c729). Owner browsers see it too; guests are never told, and see
	// only "other" (herdr #633).
	CapabilityTranscriptOwnerOrigin Capability = "transcript_owner_origin"
)

// Supported reports whether caps advertises c. CapabilityNone is always
// supported; any other flag is unsupported when caps is nil (a herdr older
// than capabilities, or a ping that has not answered).
func (c Capability) Supported(caps *ServerCapabilities) bool {
	if c == CapabilityNone {
		return true
	}
	if caps == nil {
		return false
	}
	switch c {
	case CapabilityEventsV2:
		return caps.EventsV2
	case CapabilityPaneHistory:
		return caps.PaneHistory
	case CapabilityAgentTranscript:
		return caps.AgentTranscript
	case CapabilityAgentAnswer:
		return caps.AgentAnswer
	case CapabilityAgentAvatar:
		return caps.AgentAvatar
	case CapabilityAgentGroups:
		return caps.AgentGroups
	case CapabilityGramUploadStream:
		return caps.GramUploadStream
	case CapabilityAPIBridgeMulti:
		return caps.APIBridgeMulti
	case CapabilityServerUpdate:
		return caps.ServerUpdate
	case CapabilityAgentSessionTransfer:
		return caps.AgentSessionTransfer
	case CapabilityAskForm:
		return caps.AskForm
	case CapabilityAskDismiss:
		return caps.AskDismiss
	case CapabilityTranscriptMaxBytes:
		return caps.TranscriptMaxBytes
	case CapabilityAgentTopics:
		return caps.AgentTopics
	case CapabilityGuestRelabel:
		return caps.GuestRelabel
	case CapabilityGuestRelabelRev:
		return caps.GuestRelabelRev
	case CapabilityAgentTranscriptTopic:
		return caps.AgentTranscriptTopic
	case CapabilityAgentTranscriptCi:
		return caps.AgentTranscriptCi
	case CapabilityAgentTranscriptReview:
		return caps.AgentTranscriptReview
	case CapabilityAgentTopicsSwitch:
		return caps.AgentTopicsSwitch
	case CapabilityAgentTopicsSwitchWhenIdle:
		return caps.AgentTopicsSwitchWhenIdle
	case CapabilityAgentTopicSuggestions:
		return caps.AgentTopicSuggestions
	case CapabilityTranscriptRelayEntries:
		return caps.TranscriptRelayEntries
	case CapabilityPairAddKey:
		return caps.PairAddKey
	case CapabilityPromptLog:
		return caps.PromptLog
	case CapabilityTranscriptOwnerOrigin:
		return caps.TranscriptOwnerOrigin
	}
	return false
}

func typeOf[T any]() reflect.Type { return reflect.TypeFor[T]() }

func result[T ResponseResultVariant](tag string) Result {
	return Result{Tag: tag, Type: typeOf[T]()}
}

// Methods are the methods the app calls, in herdr's catalogue order.
// gram.relay (herdr-to-herdr) and other internal methods are left out.
var Methods = []Method{
	// schema.rs:60; pong built at src/api/server.rs:2427.
	{Name: "ping", Params: typeOf[PingParams](), Results: []Result{result[ResponseResultPong]("pong")}},
	// schema.rs:64; src/app/api/machines.rs:14.
	{Name: "machine.status", Params: typeOf[EmptyParams](), Results: []Result{result[ResponseResultMachineStatus]("machine_status")}},
	// schema.rs:154; src/app/api/accounts.rs:125.
	{Name: "accounts.list", Params: typeOf[EmptyParams](), Results: []Result{result[ResponseResultAccountsList]("accounts_list")}},
	{Name: "accounts.create", Params: typeOf[AccountsCreateParams](), Results: []Result{result[ResponseResultAccountsList]("accounts_list")}},
	{Name: "accounts.remove", Params: typeOf[AccountsRemoveParams](), Results: []Result{result[ResponseResultAccountsList]("accounts_list")}},
	{Name: "agent.restart", Params: typeOf[AgentRestartParams](), Results: []Result{result[ResponseResultAgentInfo]("agent_info")}},
	// schema.rs:153; src/app/api/session_transfer.rs:364 (prepare) and
	// session_transfer.rs:533 (confirm).
	{Name: "agent.transfer_session", Params: typeOf[AgentTransferSessionParams](), Results: []Result{result[ResponseResultAgentInfo]("agent_info")}, Capability: CapabilityAgentSessionTransfer},
	{Name: "pane.split", Params: typeOf[PaneSplitParams](), Results: []Result{result[ResponseResultPaneInfo]("pane_info")}},
	{Name: "pane.list", Params: typeOf[PaneListParams](), Results: []Result{result[ResponseResultPaneList]("pane_list")}},
	{Name: "pane.layout", Params: typeOf[PaneLayoutParams](), Results: []Result{result[ResponseResultPaneLayout]("pane_layout")}},
	{Name: "agent.kinds", Params: typeOf[EmptyParams](), Results: []Result{result[ResponseResultAgentKinds]("agent_kinds")}},
	{Name: "agent.start", Params: typeOf[AgentStartParams](), Results: []Result{result[ResponseResultAgentStarted]("agent_started")}},
	{Name: "pane.process_info", Params: typeOf[PaneProcessInfoParams](), Results: []Result{result[ResponseResultPaneProcessInfo]("pane_process_info")}},
	{Name: "fs.list_dir", Params: typeOf[FsListDirParams](), Results: []Result{result[ResponseResultDirList]("dir_list")}},
	{Name: "pane.close", Params: typeOf[PaneTarget](), Results: []Result{result[ResponseResultOk]("ok")}},
	{Name: "pane.rename", Params: typeOf[PaneRenameParams](), Results: []Result{result[ResponseResultPaneInfo]("pane_info")}},
	{Name: "pane.read", Params: typeOf[PaneReadParams](), Results: []Result{result[ResponseResultPaneRead]("pane_read")}},
	{Name: "pane.send_keys", Params: typeOf[PaneSendKeysParams](), Results: []Result{result[ResponseResultOk]("ok")}},
	// schema.rs:82; src/app/api/gram.rs:389.
	{Name: "gram.send", Params: typeOf[GramSendParams](), Results: []Result{result[ResponseResultGramSent]("gram_sent")}},
	// schema.rs:83; gram.rs:469.
	{Name: "gram.post", Params: typeOf[GramPostParams](), Results: []Result{result[ResponseResultGramSent]("gram_sent")}},
	// schema.rs:84; gram.rs:577 (the caller's digest still matches) and
	// gram.rs:599.
	{Name: "gram.list", Params: typeOf[GramListParams](), Results: []Result{
		result[ResponseResultGramList]("gram_list"),
		result[ResponseResultGramListUnchanged]("gram_list_unchanged"),
	}},
	// schema.rs:85; gram.rs:666.
	{Name: "gram.grab", Params: typeOf[GramGrabParams](), Results: []Result{result[ResponseResultGramGrabbed]("gram_grabbed")}},
	// schema.rs:86; gram.rs:716.
	{Name: "gram.mark_read", Params: typeOf[GramMarkReadParams](), Results: []Result{result[ResponseResultOk]("ok")}},
	// schema.rs:87; gram.rs:763.
	{Name: "gram.delete", Params: typeOf[GramDeleteParams](), Results: []Result{result[ResponseResultOk]("ok")}},
	// schema.rs:88; gram.rs:806.
	{Name: "gram.upload_chunk", Params: typeOf[GramUploadChunkParams](), Results: []Result{result[ResponseResultOk]("ok")}},
	// schema.rs:89; gram.rs:840.
	{Name: "gram.upload.discard", Params: typeOf[GramUploadDiscardParams](), Results: []Result{result[ResponseResultGramUploadDiscarded]("gram_upload_discarded")}},
	// schema.rs:90; gram.rs:902.
	{Name: "gram.get_file", Params: typeOf[GramGetFileParams](), Results: []Result{result[ResponseResultGramFileContent]("gram_file_content")}},
	// schema.rs:91; gram.rs:967.
	{Name: "gram.get_file_chunk", Params: typeOf[GramGetFileChunkParams](), Results: []Result{result[ResponseResultGramFileChunk]("gram_file_chunk")}},
	// schema.rs:95; gram.rs:129.
	{Name: "gram.relay_status", Params: typeOf[EmptyParams](), Results: []Result{result[ResponseResultGramRelayStatus]("gram_relay_status")}},
	// schema.rs:98; src/api/server/guest_owner.rs:123. Owner only.
	{Name: "guest.invite.create", Params: typeOf[GuestInviteCreateParams](), Results: []Result{result[ResponseResultGuestInviteCreated]("guest_invite_created")}},
	// schema.rs:99; guest_owner.rs:132.
	{Name: "guest.list", Params: typeOf[GuestListParams](), Results: []Result{result[ResponseResultGuestList]("guest_list")}},
	// herdr #491 (web owner access). Owner only; the machine the session runs on.
	{Name: "owner_access.info", Params: typeOf[OwnerAccessInfoParams](), Results: []Result{result[ResponseResultOwnerAccessInfo]("owner_access_info")}},
	{Name: "owner_access.list", Params: typeOf[OwnerAccessListParams](), Results: []Result{result[ResponseResultOwnerAccessList]("owner_access_list")}},
	{Name: "owner_access.add", Params: typeOf[OwnerAccessAddParams](), Results: []Result{result[ResponseResultOwnerAccessAdded]("owner_access_added")}},
	{Name: "owner_access.renew", Params: typeOf[OwnerAccessRenewParams](), Results: []Result{result[ResponseResultOwnerAccessRenewed]("owner_access_renewed")}},
	{Name: "owner_access.remove", Params: typeOf[OwnerAccessRemoveParams](), Results: []Result{result[ResponseResultOwnerAccessRemoved]("owner_access_removed")}},
	// herdr #529 (35b59399): schema.rs pair.*, answered by
	// src/api/server/pair_keys.rs handle. Owner's own connection only;
	// guests get guest_forbidden, owner browsers owner_forbidden.
	{Name: "pair.add_key", Params: typeOf[PairAddKeyParams](), Results: []Result{result[ResponseResultPairKeyAdded]("pair_key_added")}, Capability: CapabilityPairAddKey},
	{Name: "pair.keys.list", Params: typeOf[PairKeysListParams](), Results: []Result{result[ResponseResultPairKeysList]("pair_keys_list")}, Capability: CapabilityPairAddKey},
	{Name: "pair.keys.remove", Params: typeOf[PairKeysRemoveParams](), Results: []Result{result[ResponseResultPairKeysRemoved]("pair_keys_removed")}, Capability: CapabilityPairAddKey},
	// schema.rs:100; guest_owner.rs:140.
	{Name: "guest.revoke", Params: typeOf[GuestRevokeParams](), Results: []Result{result[ResponseResultGuestRevoked]("guest_revoked")}},
	// schema.rs:101; guest_owner.rs:154. With machine_label and no guest_id
	// (herdr #519, guest_relabel) it relabels every active guest and pending
	// invite and answers guest_relabeled.
	{Name: "guest.update", Params: typeOf[GuestUpdateParams](), Results: []Result{result[ResponseResultGuestUpdated]("guest_updated"), result[ResponseResultGuestRelabeled]("guest_relabeled")}},
	// schema.rs:108; guest_owner.rs:171 (herdr 0e651ed). Owner only; a plain
	// share answers guest_not_account_bound.
	{Name: "guest.remove_device", Params: typeOf[GuestRemoveDeviceParams](), Results: []Result{result[ResponseResultGuestDeviceRemoved]("guest_device_removed")}},
	// schema.rs:102; guest_owner.rs:164.
	{Name: "guest.audit", Params: typeOf[GuestAuditParams](), Results: []Result{result[ResponseResultGuestAudit]("guest_audit")}},
	// herdr #574 (1bc05a52): src/api/schema/prompt_log.rs. An unknown
	// before_id answers invalid_params; machine routes to a saved machine.
	{Name: "prompt_log.list", Params: typeOf[PromptLogListParams](), Results: []Result{result[ResponseResultPromptLogList]("prompt_log_list")}, Capability: CapabilityPromptLog},
	{Name: "prompt_log.mark_read", Params: typeOf[PromptLogMarkReadParams](), Results: []Result{result[ResponseResultPromptLogMarkedRead]("prompt_log_marked_read")}, Capability: CapabilityPromptLog},
	{Name: "pane.send_text", Params: typeOf[PaneSendTextParams](), Results: []Result{result[ResponseResultOk]("ok")}},
	// herdr #517 (3ce315f): schema.rs dispatches it to handle_pane_send_text
	// with bracketed on, which answers ok. Not gated on its capability
	// (pane_send_bracketed_text): a herdr without the method refuses it,
	// writing nothing, so the write needs no ping first.
	{Name: "pane.send_bracketed_text", Params: typeOf[PaneSendBracketedTextParams](), Results: []Result{result[ResponseResultOk]("ok")}},
	{Name: "pane.set_pty_size", Params: typeOf[PaneSetPtySizeParams](), Results: []Result{result[ResponseResultPanePTYSize]("pane_pty_size")}},
	// schema.rs:131; src/app/api/agents.rs:59.
	{Name: "agent.list", Params: typeOf[AgentListParams](), Results: []Result{result[ResponseResultAgentList]("agent_list")}},
	// schema.rs:133; agents.rs:818.
	{Name: "agent.read", Params: typeOf[AgentReadParams](), Results: []Result{result[ResponseResultPaneRead]("pane_read")}},
	// schema.rs:134; src/app/api/transcript.rs:122.
	{Name: "agent.transcript", Params: typeOf[AgentTranscriptParams](), Results: []Result{result[ResponseResultAgentTranscript]("agent_transcript")}, Capability: CapabilityAgentTranscript},
	// schema.rs:137; agents.rs:159.
	{Name: "agent.rename", Params: typeOf[AgentRenameParams](), Results: []Result{result[ResponseResultAgentInfo]("agent_info")}},
	// schema.rs:138; agents.rs:253.
	{Name: "agent.avatar.set", Params: typeOf[AgentAvatarSetParams](), Results: []Result{result[ResponseResultAgentAvatarSet]("agent_avatar_set")}, Capability: CapabilityAgentAvatar},
	// schema.rs:139; agents.rs:291.
	{Name: "agent.avatar.get", Params: typeOf[AgentAvatarGetParams](), Results: []Result{result[ResponseResultAgentAvatarImage]("agent_avatar_image")}, Capability: CapabilityAgentAvatar},
	// schema.rs:140; agents.rs:1228.
	{Name: "agent.groups.get", Params: typeOf[EmptyParams](), Results: []Result{result[ResponseResultAgentGroups]("agent_groups")}, Capability: CapabilityAgentGroups},
	// schema.rs:141; agents.rs:1228. A stale revision fails with
	// groups_conflict, whose error also carries "current" (not in the
	// schema; src/api/schema/agents.rs:217-223).
	{Name: "agent.groups.set", Params: typeOf[AgentGroupsSetParams](), Results: []Result{result[ResponseResultAgentGroups]("agent_groups")}, Capability: CapabilityAgentGroups},
	// schema.rs:142; agents.rs:359.
	{Name: "agent.archive", Params: typeOf[AgentArchiveParams](), Results: []Result{result[ResponseResultAgentInfo]("agent_info")}},
	// Live single-agent snapshot (status, composer) for background prompt verification.
	{Name: "agent.get", Params: typeOf[AgentTarget](), Results: []Result{result[ResponseResultAgentInfo]("agent_info")}},
	// schema.rs:149; agents.rs:423.
	{Name: "agent.prompt", Params: typeOf[AgentPromptParams](), Results: []Result{result[ResponseResultAgentPrompted]("agent_prompted")}},
	// schema.rs:151; src/api/answer.rs:63.
	{Name: "agent.answer", Params: typeOf[AgentAnswerParams](), Results: []Result{result[ResponseResultAgentAnswer]("agent_answer")}, Capability: CapabilityAgentAnswer},
	// Answers an omp HTML-form ask (herdr ask-form contract).
	{Name: "agent.answer_form", Params: typeOf[AgentAnswerFormParams](), Results: []Result{result[ResponseResultAskFormAnswered]("ask_form_answered")}, Capability: CapabilityAskForm},
	// Closes an omp agent's pending ask as cancelled, as Esc in the terminal (herdr #484).
	{Name: "agent.dismiss_ask", Params: typeOf[AgentDismissAskParams](), Results: []Result{result[ResponseResultAskDismissed]("ask_dismissed")}, Capability: CapabilityAskDismiss},
	// herdr #475 (src/api/schema/topics.rs): an omp agent's topics.
	{Name: "agent.topics.list", Params: typeOf[AgentTarget](), Results: []Result{result[ResponseResultAgentTopics]("agent_topics")}, Capability: CapabilityAgentTopics},
	{Name: "agent.topics.new", Params: typeOf[AgentTopicsNewParams](), Results: []Result{result[ResponseResultAgentTopicCreated]("agent_topic_created")}, Capability: CapabilityAgentTopics},
	{Name: "agent.topics.send", Params: typeOf[AgentTopicsSendParams](), Results: []Result{result[ResponseResultAgentTopicSent]("agent_topic_sent")}, Capability: CapabilityAgentTopics},
	{Name: "agent.topics.close", Params: typeOf[AgentTopicTarget](), Results: []Result{result[ResponseResultAgentTopicUpdated]("agent_topic_updated")}, Capability: CapabilityAgentTopics},
	{Name: "agent.topics.reopen", Params: typeOf[AgentTopicTarget](), Results: []Result{result[ResponseResultAgentTopicUpdated]("agent_topic_updated")}, Capability: CapabilityAgentTopics},
	{Name: "agent.topics.rename", Params: typeOf[AgentTopicsRenameParams](), Results: []Result{result[ResponseResultAgentTopicUpdated]("agent_topic_updated")}, Capability: CapabilityAgentTopics},
	// herdr #489: the owner's Topics switch restarts an omp agent on (or off) the topics build.
	{Name: "agent.topics.set_enabled", Params: typeOf[AgentTopicsSetEnabledParams](), Results: []Result{result[ResponseResultAgentTopicsSwitched]("agent_topics_switched")}, Capability: CapabilityAgentTopicsSwitch},
	// herdr #490: the agent's topic suggestions and Organise.
	{Name: "agent.topics.accept_suggestion", Params: typeOf[AgentTopicSuggestionTarget](), Results: []Result{result[ResponseResultAgentTopicSuggestionAccepted]("agent_topic_suggestion_accepted")}, Capability: CapabilityAgentTopicSuggestions},
	{Name: "agent.topics.dismiss_suggestion", Params: typeOf[AgentTopicSuggestionTarget](), Results: []Result{result[ResponseResultAgentTopicSuggestionDismissed]("agent_topic_suggestion_dismissed")}, Capability: CapabilityAgentTopicSuggestions},
	{Name: "agent.topics.organise", Params: typeOf[AgentTopicsOrganiseParams](), Results: []Result{result[ResponseResultAgentTopicsOrganiseStarted]("agent_topics_organise_started")}, Capability: CapabilityAgentTopicSuggestions},
	// schema.rs:192; src/app/api/panes.rs:1905.
	{Name: "pane.history", Params: typeOf[PaneHistoryParams](), Results: []Result{result[ResponseResultPaneHistory]("pane_history")}, Capability: CapabilityPaneHistory},
	// schema.rs:194; acknowledged at src/api/server/pane_output_stream.rs:249,
	// then PaneStreamFrame lines. No flag gates the method; pane_history
	// gates PaneStreamFrame.HistoryCursor.
	{Name: "pane.stream", Params: typeOf[PaneStreamParams](), Results: []Result{result[ResponseResultStreamStarted]("stream_started")}, Streaming: true},
	// schema.rs:216; acknowledged at src/api/server/gram_upload_stream.rs:207,
	// then GramUploadFrame out and GramUploadFrameReply back.
	{Name: "gram.upload.stream", Params: typeOf[GramUploadStreamParams](), Results: []Result{result[ResponseResultOk]("ok")}, Capability: CapabilityGramUploadStream, Streaming: true},
	{Name: "server.staged_update", Params: typeOf[EmptyParams](), Results: []Result{result[ResponseResultStagedUpdate]("staged_update")}},
	{Name: "server.update_check", Params: typeOf[EmptyParams](), Results: []Result{result[ResponseResultUpdateCheck]("update_check")}, Capability: CapabilityServerUpdate},
	{Name: "server.update_apply", Params: typeOf[ServerUpdateApplyParams](), Results: []Result{result[ResponseResultUpdateApply]("update_apply")}, Capability: CapabilityServerUpdate},
	{Name: "server.update_status", Params: typeOf[EmptyParams](), Results: []Result{result[ResponseResultUpdateStatus]("update_status")}, Capability: CapabilityServerUpdate},
	// schema.rs:227; acknowledged at src/api/server.rs:2793, then
	// SubscriptionStreamEvent and SubscriptionControlLine lines. A herdr
	// without events_v2 accepts the call but ignores events_v2: its lines
	// have no seq and no control lines.
	{Name: "events.subscribe", Params: typeOf[EventsSubscribeParams](), Results: []Result{result[ResponseResultSubscriptionStarted]("subscription_started")}, Capability: CapabilityEventsV2, Streaming: true},
}

// MethodByName returns the Methods entry for a wire name.
func MethodByName(name string) (Method, bool) {
	for _, m := range Methods {
		if m.Name == name {
			return m, true
		}
	}
	return Method{}, false
}

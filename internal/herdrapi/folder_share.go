package herdrapi

import "encoding/json"

// GuestFolderInfo is the live folder metadata returned to a folder guest in
// `hello` and `agent.list` (`herdr#870`, until the pinned herdr schema carries
// it).
type GuestFolderInfo struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	Deleted bool   `json:"deleted"`
}

// GuestListParamsWithFolders extends `guest.list` params with
// `include_folders: true` so upgraded daemons return dynamic folder shares and
// folder invites alongside single-agent shares (`herdr#870`). Older daemons
// ignore unknown fields or keep legacy behavior.
type GuestListParamsWithFolders struct {
	Machine        *string `json:"machine,omitempty"`
	IncludeFolders bool    `json:"include_folders,omitempty"`
}

// GuestUpdateParamsWithFolders extends `guest.update` params with
// `include_folders: true` for host-wide `machine_label` relabels (`herdr#870`).
type GuestUpdateParamsWithFolders struct {
	GuestUpdateParams
	IncludeFolders bool `json:"include_folders,omitempty"`
}

// GuestInviteCreateFolderParams is `guest.invite.create` targeting a dynamic
// owner folder (`folder_id`, mutually exclusive with `target`, `herdr#870`).
type GuestInviteCreateFolderParams struct {
	FolderID          string  `json:"folder_id"`
	ResolveFolderName bool    `json:"resolve_folder_name,omitempty"`
	Machine           *string `json:"machine,omitempty"`
	MachineLabel      string  `json:"machine_label"`
	MachineLabelRev   *uint64 `json:"machine_label_rev,omitempty"`
	Name              string  `json:"name"`
	OwnerName         string  `json:"owner_name"`
	ShareGram         bool    `json:"share_gram,omitempty"`
	TTLSecs           *uint64 `json:"ttl_secs,omitempty"`
}

// GuestGrantInfoWithFolder decodes `GuestGrantInfo` including the additive
// `herdr#870` folder fields (`folder_id`, `folder_name`, `folder_members`,
// `folder_deleted`) while keeping single-agent grants unchanged.
type GuestGrantInfoWithFolder struct {
	AgentKind     *string           `json:"agent_kind,omitempty"`
	AgentName     *string           `json:"agent_name,omitempty"`
	AgentSession  *AgentSessionInfo `json:"agent_session,omitempty"`
	TerminalID    string            `json:"terminal_id"`
	FolderID      *string           `json:"folder_id,omitempty"`
	FolderName    *string           `json:"folder_name,omitempty"`
	// FolderMembers is a pointer so the settings JSON keeps herdr's distinction: absent (unknown) stays
	// absent and an empty folder stays `[]`; a plain slice with omitempty would drop the empty list.
	FolderMembers *[]string         `json:"folder_members,omitempty"`
	FolderDeleted *bool             `json:"folder_deleted,omitempty"`
}

// GuestInfoWithFolder is `GuestInfo` with folder-aware `Grant`.
type GuestInfoWithFolder struct {
	AccountBound    bool                     `json:"account_bound,omitempty"`
	CreatedMs       uint64                   `json:"created_ms"`
	Device          string                   `json:"device"`
	Devices         []GuestDeviceInfo        `json:"devices,omitzero"`
	Fingerprint     string                   `json:"fingerprint"`
	Grant           GuestGrantInfoWithFolder `json:"grant"`
	GuestID         string                   `json:"guest_id"`
	LastSeenMs      *uint64                  `json:"last_seen_ms,omitempty"`
	MachineLabel    string                   `json:"machine_label,omitempty"`
	MachineLabelRev uint64                   `json:"machine_label_rev,omitempty"`
	Name            string                   `json:"name"`
	Person          string                   `json:"person,omitempty"`
	Revoked         bool                     `json:"revoked"`
	ShareGram       bool                     `json:"share_gram,omitempty"`
}

// GuestInviteInfoWithFolder is `GuestInviteInfo` with folder-aware `Grant`.
type GuestInviteInfoWithFolder struct {
	CreatedMs       uint64                   `json:"created_ms"`
	ExpiresMs       uint64                   `json:"expires_ms"`
	Grant           GuestGrantInfoWithFolder `json:"grant"`
	InviteID        string                   `json:"invite_id"`
	MachineLabel    string                   `json:"machine_label"`
	MachineLabelRev uint64                   `json:"machine_label_rev,omitempty"`
	Name            string                   `json:"name"`
	OwnerName       string                   `json:"owner_name"`
	ShareGram       bool                     `json:"share_gram,omitempty"`
	UsedBy          *string                  `json:"used_by,omitempty"`
}

// ResponseResultGuestListWithFolders is `guest.list` decoded with folder grant
// metadata preserved.
type ResponseResultGuestListWithFolders struct {
	Guests  []GuestInfoWithFolder       `json:"guests"`
	Invites []GuestInviteInfoWithFolder `json:"invites"`
	Link    GuestLinkInfo               `json:"link"`
	Type    string                      `json:"type"`
}

// ResponseResultGuestInviteCreatedWithFolder is `guest.invite.create` decoded
// with folder grant metadata preserved.
type ResponseResultGuestInviteCreatedWithFolder struct {
	Invite GuestInviteInfoWithFolder `json:"invite"`
	Type   string                    `json:"type"`
	URL    string                    `json:"url"`
	WebURL string                    `json:"web_url"`
}

// DecodeAgentListFolder extracts the additive `folder` object from a raw
// guest `agent.list` reply (`herdr#870`), returning nil for single-agent lists.
func DecodeAgentListFolder(raw json.RawMessage) *GuestFolderInfo {
	if len(raw) == 0 {
		return nil
	}
	var body struct {
		Folder *GuestFolderInfo `json:"folder"`
	}
	if err := json.Unmarshal(raw, &body); err != nil || body.Folder == nil || body.Folder.ID == "" {
		return nil
	}
	return body.Folder
}

// GuestAuditEntryWithFolder is one `guest.audit` line with a folder share's
// additive fields kept: folder_id, and agent_name, the member a folder guest
// acted on (`herdr#870`, until the pinned herdr schema carries them).
type GuestAuditEntryWithFolder struct {
	GuestAuditEntry
	FolderID  *string `json:"folder_id,omitempty"`
	AgentName *string `json:"agent_name,omitempty"`
}

// ResponseResultGuestAuditWithFolders is `guest.audit` decoded with folder
// entries' metadata preserved.
type ResponseResultGuestAuditWithFolders struct {
	Entries []GuestAuditEntryWithFolder `json:"entries"`
}

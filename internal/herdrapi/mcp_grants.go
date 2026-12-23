package herdrapi

// McpAgentTarget is one agent allowed by an MCP grant (`mcp.grant.*`).
type McpAgentTarget struct {
	TerminalID   string  `json:"terminal_id"`
	AgentSession *string `json:"agent_session,omitempty"`
}

// McpGrantCreateParams are the parameters for `mcp.grant.create`.
type McpGrantCreateParams struct {
	Label        string           `json:"label"`
	DevicePub    string           `json:"device_pub"`
	Agents       []McpAgentTarget `json:"agents"`
	MachineLabel string           `json:"machine_label"`
	TTLSecs      *uint64          `json:"ttl_secs,omitempty"`
	Machine      *string          `json:"machine,omitempty"`
}

// McpGrantRevokeParams are the parameters for `mcp.grant.revoke`.
type McpGrantRevokeParams struct {
	GrantID string  `json:"grant_id"`
	Machine *string `json:"machine,omitempty"`
}

// McpGrantListParams are the parameters for `mcp.grant.list`.
type McpGrantListParams struct {
	Machine *string `json:"machine,omitempty"`
}

// McpGrantUpdateParams are the parameters for `mcp.grant.update`.
// Agents is a pointer so a non-nil empty slice marshals as `"agents":[]`
// rather than being omitted (omission means "leave unchanged").
type McpGrantUpdateParams struct {
	GrantID string            `json:"grant_id"`
	Label   *string           `json:"label,omitempty"`
	Agents  *[]McpAgentTarget `json:"agents,omitempty"`
	Machine *string           `json:"machine,omitempty"`
}

// McpGrantInfo is one MCP grant as returned by `mcp.grant.list` and `mcp.grant.update`.
type McpGrantInfo struct {
	GrantID      string           `json:"grant_id"`
	Label        string           `json:"label"`
	DevicePub    string           `json:"device_pub"`
	Fingerprint  string           `json:"fingerprint"`
	MachineLabel string           `json:"machine_label"`
	Agents       []McpAgentTarget `json:"agents"`
	CreatedMs    uint64           `json:"created_ms"`
	UpdatedMs    *uint64          `json:"updated_ms,omitempty"`
	ExpiresMs    *uint64          `json:"expires_ms,omitempty"`
	LastSeenMs   *uint64          `json:"last_seen_ms,omitempty"`
	Revoked      bool             `json:"revoked"`
}

// ResponseResultMcpGrantCreated is `mcp.grant.create`'s result
// (`type: "mcp_grant_created"`).
type ResponseResultMcpGrantCreated struct {
	Type        string           `json:"type"`
	GrantID     string           `json:"grant_id"`
	Fingerprint string           `json:"fingerprint"`
	HostID      string           `json:"host_id"`
	NodePub     string           `json:"node_pub"`
	RelayURL    string           `json:"relay_url"`
	Agents      []McpAgentTarget `json:"agents"`
}

// ResponseResultMcpGrantList is `mcp.grant.list`'s result
// (`type: "mcp_grant_list"`).
type ResponseResultMcpGrantList struct {
	Type     string         `json:"type"`
	Grants   []McpGrantInfo `json:"grants"`
	RelayURL string         `json:"relay_url"`
}

// ResponseResultMcpGrantUpdated is `mcp.grant.update`'s result
// (`type: "mcp_grant_updated"`).
type ResponseResultMcpGrantUpdated struct {
	Type  string       `json:"type"`
	Grant McpGrantInfo `json:"grant"`
}

// ResponseResultMcpGrantRevoked is `mcp.grant.revoke`'s result
// (`type: "mcp_grant_revoked"`).
type ResponseResultMcpGrantRevoked struct {
	Type          string `json:"type"`
	GrantID       string `json:"grant_id"`
	Revoked       bool   `json:"revoked"`
	ClosedStreams int    `json:"closed_streams"`
}

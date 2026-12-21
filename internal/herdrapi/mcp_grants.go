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

// ResponseResultMcpGrantRevoked is `mcp.grant.revoke`'s result
// (`type: "mcp_grant_revoked"`).
type ResponseResultMcpGrantRevoked struct {
	Type          string `json:"type"`
	GrantID       string `json:"grant_id"`
	Revoked       bool   `json:"revoked"`
	ClosedStreams int    `json:"closed_streams"`
}

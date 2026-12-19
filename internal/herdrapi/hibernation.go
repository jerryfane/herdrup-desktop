package herdrapi

// PaneHibernation is the hibernation state reported on AgentInfo/PaneInfo
// (agent.list, pane.list, pane.updated) and pane.hibernated/pane.woke events
// when the server supports capabilities.pane_hibernation.
type PaneHibernation struct {
	Hibernated        bool    `json:"hibernated,omitempty"`
	HibernatedSinceMs *uint64 `json:"hibernated_since_unix_ms,omitempty"`
}

// PaneWakeFailure is the error reported by pane.wake_failed.
type PaneWakeFailure struct {
	Error    string `json:"error"`
	Attempts int    `json:"attempts,omitempty"`
}

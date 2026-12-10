package herdrapi

// AgentBackgroundWork is the count of background work still running for an
// agent (herdr agent.list / agent.background_work_changed, read from raw JSON
// until the pinned herdr schema carries it).
type AgentBackgroundWork struct {
	Subagents uint32 `json:"subagents"`
	Reviews   uint32 `json:"reviews"`
	CIChecks  uint32 `json:"ci_checks"`
}

// Total returns the total number of running background items.
func (b *AgentBackgroundWork) Total() int {
	if b == nil {
		return 0
	}
	return int(b.Subagents) + int(b.Reviews) + int(b.CIChecks)
}

// Add returns the component-wise sum of b and other.
func (b AgentBackgroundWork) Add(other AgentBackgroundWork) AgentBackgroundWork {
	return AgentBackgroundWork{
		Subagents: b.Subagents + other.Subagents,
		Reviews:   b.Reviews + other.Reviews,
		CIChecks:  b.CIChecks + other.CIChecks,
	}
}

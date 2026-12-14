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

// BackgroundWorkTotals sums AgentBackgroundWork across agents. Its fields
// are wider than the per-agent uint32 counts, so a sum never wraps.
type BackgroundWorkTotals struct {
	Subagents int `json:"subagents"`
	Reviews   int `json:"reviews"`
	CIChecks  int `json:"ci_checks"`
}

// Add returns t with b's counts added component-wise.
func (t BackgroundWorkTotals) Add(b AgentBackgroundWork) BackgroundWorkTotals {
	return BackgroundWorkTotals{
		Subagents: t.Subagents + int(b.Subagents),
		Reviews:   t.Reviews + int(b.Reviews),
		CIChecks:  t.CIChecks + int(b.CIChecks),
	}
}

// Total returns the total number of running background items.
func (t BackgroundWorkTotals) Total() int {
	return t.Subagents + t.Reviews + t.CIChecks
}

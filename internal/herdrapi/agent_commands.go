package herdrapi

// AgentCommandsListParams are the parameters for `agent.commands.list`
// (herdr#1321, advertised via `capabilities.agent_commands`).
type AgentCommandsListParams struct {
	Target string `json:"target"`
}

// AgentCommandRunParams are the parameters for `agent.commands.run`.
type AgentCommandRunParams struct {
	Target string `json:"target"`
	// Command is one line starting with "/", named by the agent's list.
	Command string `json:"command"`
}

// AgentCommandOption is one choice a command takes after its name.
type AgentCommandOption struct {
	Name        string `json:"name"`
	Description string `json:"description,omitempty"`
}

// AgentCommand is one "/" command the agent offers.
type AgentCommand struct {
	Name        string               `json:"name"`
	Description string               `json:"description,omitempty"`
	Hint        string               `json:"hint,omitempty"`
	Options     []AgentCommandOption `json:"options,omitempty"`
	// Kind is "run", "window", "models" or "thinking".
	Kind string `json:"kind"`
	// Interrupts: running it stops the turn in progress.
	Interrupts bool `json:"interrupts,omitempty"`
}

// AgentModel is one model the agent can switch to.
type AgentModel struct {
	ID           string   `json:"id"`
	Name         string   `json:"name"`
	Provider     string   `json:"provider"`
	ProviderName string   `json:"provider_name"`
	Thinking     []string `json:"thinking"`
}

// AgentCommandsCurrent is what the agent runs on now.
type AgentCommandsCurrent struct {
	Model    string `json:"model,omitempty"`
	Thinking string `json:"thinking,omitempty"`
}

// ResponseResultAgentCommands is `agent.commands.list`'s result
// (`type: "agent_commands"`).
type ResponseResultAgentCommands struct {
	Type     string               `json:"type"`
	Commands []AgentCommand       `json:"commands"`
	Models   []AgentModel         `json:"models"`
	Current  AgentCommandsCurrent `json:"current"`
	SignedIn bool                 `json:"signed_in"`
}

// ResponseResultAgentCommandRun is `agent.commands.run`'s result
// (`type: "agent_command_run"`).
type ResponseResultAgentCommandRun struct {
	Type string `json:"type"`
	// Status is "done", "window" (it opened one only the terminal shows) or
	// "sent" (no answer arrived in time).
	Status  string               `json:"status"`
	Output  string               `json:"output,omitempty"`
	Current AgentCommandsCurrent `json:"current"`
}

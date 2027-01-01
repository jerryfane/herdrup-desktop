package herdrapi

// AgentSetupRequired is `setup_required` on agent.list and on the status
// events (herdr#1320): the agent takes no message before a sign-in, or before
// another step of its first-run setup, is done.
type AgentSetupRequired struct {
	// Reason is "sign_in", "setup", or one this app doesn't know yet.
	Reason string `json:"reason"`
}

// Need is why the agent takes no message, "" when it takes them.
func (s *AgentSetupRequired) Need() string {
	switch {
	case s == nil:
		return ""
	case s.Reason == "":
		return "setup"
	}
	return s.Reason
}

// AgentSigninTarget names the agent for `agent.signin.options` and
// `agent.signin.status` (herdr#1320, advertised via `capabilities.agent_signin`).
type AgentSigninTarget struct {
	Target string `json:"target"`
}

// AgentSigninStartParams are the parameters for `agent.signin.start`.
type AgentSigninStartParams struct {
	Target   string `json:"target"`
	Provider string `json:"provider"`
}

// AgentSigninSubmitParams are the parameters for `agent.signin.submit`.
type AgentSigninSubmitParams struct {
	Target   string `json:"target"`
	SigninID string `json:"signin_id"`
	// Value is a code, an address or a key: never log or store it.
	Value string `json:"value"`
}

// AgentSigninCancelParams are the parameters for `agent.signin.cancel`.
type AgentSigninCancelParams struct {
	Target   string `json:"target"`
	SigninID string `json:"signin_id"`
}

// AgentSigninProvider is one AI service the agent can sign in to.
type AgentSigninProvider struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	// Kind is "browser", "code" or "key".
	Kind      string `json:"kind"`
	Suggested bool   `json:"suggested,omitempty"`
}

// AgentSigninInput is the one value a sign-in waits for.
type AgentSigninInput struct {
	// Kind is "code", "key" or "text"; only "text" takes an empty value.
	Kind   string `json:"kind"`
	Prompt string `json:"prompt"`
	// Retry: the last value was refused.
	Retry bool `json:"retry,omitempty"`
}

// AgentSigninCallback is the loopback address the sign-in page ends on.
type AgentSigninCallback struct {
	Port int    `json:"port"`
	Path string `json:"path"`
}

// AgentSigninError is why a sign-in failed.
type AgentSigninError struct {
	// Code is "rejected", "cancelled", "expired" or "failed".
	Code   string `json:"code"`
	Detail string `json:"detail,omitempty"`
}

// AgentSignin is a sign-in as it stands. Its fields say what to show.
type AgentSignin struct {
	ID       string `json:"id"`
	Provider string `json:"provider"`
	// State is "waiting", "working", "done" or "failed".
	State    string               `json:"state"`
	URL      string               `json:"url,omitempty"`
	UserCode string               `json:"user_code,omitempty"`
	Input    *AgentSigninInput    `json:"input,omitempty"`
	Callback *AgentSigninCallback `json:"callback,omitempty"`
	Error    *AgentSigninError    `json:"error,omitempty"`
}

// ResponseResultAgentSigninOptions is `agent.signin.options`' result
// (`type: "agent_signin_options"`).
type ResponseResultAgentSigninOptions struct {
	Type      string                `json:"type"`
	Providers []AgentSigninProvider `json:"providers"`
}

// ResponseResultAgentSignin is the result of the other `agent.signin.*` calls
// (`type: "agent_signin"`); Signin is nil when a status finds none.
type ResponseResultAgentSignin struct {
	Type   string       `json:"type"`
	Signin *AgentSignin `json:"signin,omitempty"`
}

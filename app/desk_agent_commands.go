package main

import (
	"context"
	"errors"

	"github.com/jerryfane/herdrup-desktop/internal/herdrapi"
)

// The "/" in an agent's chat (herdr#1321): what the agent offers, and running
// one of them. Owner only, for the connected host's own agents: the page shows
// it where AgentView.AgentCommands says so.

var errAgentCommandsUnavailable = errors.New("Commands aren't available for this agent.")

// AgentCommands lists the agent's "/" commands, its models and what it runs on
// now. The first list of an agent may take herdr ten seconds.
func (d *Desk) AgentCommands(ctx context.Context, token string) (*herdrapi.ResponseResultAgentCommands, error) {
	v, target, err := d.commandView(token)
	if err != nil {
		return nil, err
	}
	ctx, cancel := viewRequest(ctx, v.ctx)
	defer cancel()
	list, err := v.client.AgentCommandsList(ctx, herdrapi.AgentCommandsListParams{Target: target})
	if err != nil {
		return nil, err
	}
	return &list, nil
}

// RunAgentCommand runs one "/" command, a line the agent's list names. Leaving
// the chat doesn't end the wait for its answer: the agent already has it.
func (d *Desk) RunAgentCommand(ctx context.Context, token, command string) (*herdrapi.ResponseResultAgentCommandRun, error) {
	v, target, err := d.commandView(token)
	if err != nil {
		return nil, err
	}
	run, err := v.client.AgentCommandRun(context.WithoutCancel(ctx), herdrapi.AgentCommandRunParams{Target: target, Command: command})
	if err != nil {
		return nil, err
	}
	return &run, nil
}

// commandView is the open view whose agent takes commands, and its target.
func (d *Desk) commandView(token string) (*interaction, string, error) {
	v, err := d.agentView(token)
	if err != nil {
		return nil, "", err
	}
	if !v.AgentCommands {
		return nil, "", errAgentCommandsUnavailable
	}
	target, err := v.viewTarget()
	return v, target, err
}

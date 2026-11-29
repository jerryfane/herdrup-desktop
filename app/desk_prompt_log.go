package main

import (
	"context"
	"encoding/json"
	"errors"
	"strings"

	"github.com/egoist/mygo"
	"github.com/jerryfane/herdrup-desktop/internal/bridge"
	"github.com/jerryfane/herdrup-desktop/internal/engine"
	"github.com/jerryfane/herdrup-desktop/internal/herdrapi"
)

// promptLogLimit is how many prompts a read asks each machine for: the
// first page only, as herdrup does.
const promptLogLimit = 200

// PromptLogChanged says the prompt log of the board's herdr changed
// (prompt_log.changed), or may have while its stream was down: the page
// reads it again. It can come with an unchanged revision, when only an
// agent's needs-you changed.
var PromptLogChanged = mygo.NewEvent[PromptLogChange]("prompt-log:changed")

// PromptLogChange is one PromptLogChanged.
type PromptLogChange struct {
	// MachineID and Session are the board's the change is for.
	MachineID string `json:"machineID"`
	Session   string `json:"session"`
	// Revision is the log's, 0 when the stream reopened.
	Revision uint64 `json:"revision"`
}

// PromptLogPage is one machine's prompt log, newest first.
type PromptLogPage struct {
	// MachineID and Session are the board's it was read on.
	MachineID string                        `json:"machineID"`
	Session   string                        `json:"session"`
	Entries   []herdrapi.PromptLogListEntry `json:"entries"`
	Open      uint32                        `json:"open"`
	Unread    uint32                        `json:"unread"`
	Revision  uint64                        `json:"revision"`
	// Error is why the machine's log could not be read; MissingFeature
	// says its herdr has no prompt log (or refuses it to this connection).
	Error          string `json:"error,omitempty"`
	MissingFeature bool   `json:"missingFeature,omitempty"`
}

// promptLogClient is the board watch's client and its session, for one
// prompt log request.
func (d *Desk) promptLogClient(ctx context.Context) (*engine.Client, boardSession, context.Context, context.CancelFunc, PromptLogPage, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	l := d.link
	if l == nil || l.ctx == nil {
		return nil, boardSession{}, nil, nil, PromptLogPage{}, errors.New("not connected")
	}
	page := PromptLogPage{MachineID: l.id, Session: l.session}
	if l.guest != nil {
		page.MissingFeature = true
		return nil, boardSession{}, nil, nil, page, nil
	}
	if l.watch == nil || l.caps == nil {
		return nil, boardSession{}, nil, nil, PromptLogPage{}, errors.New("not connected")
	}
	if !herdrapi.CapabilityPromptLog.Supported(l.caps) {
		page.MissingFeature = true
		return nil, boardSession{}, nil, nil, page, nil
	}
	at := boardSession{link: l, client: l.client, gen: l.sessionGen}
	rctx, cancel := viewRequest(ctx, l.ctx)
	return l.watch, at, rctx, cancel, page, nil
}

// PromptLog reads the owner's recent prompts on the connected herdr, or on
// its saved machine machine ("" for herdr itself), with guests' prompts
// when includeGuests. A machine that can't be read answers Error (and
// MissingFeature when its herdr has no prompt log); a session switch during
// the read is ErrSessionChanged.
func (d *Desk) PromptLog(ctx context.Context, machine string, includeGuests bool) (PromptLogPage, error) {
	client, at, ctx, cancel, page, err := d.promptLogClient(ctx)
	if err != nil || client == nil {
		return page, err
	}
	defer cancel()
	limit := uint32(promptLogLimit)
	res, err := client.PromptLogList(ctx, herdrapi.PromptLogListParams{
		Machine: guestMachineAlias(machine), IncludeGuests: includeGuests, Limit: &limit,
	})
	if ctx.Err() != nil {
		return PromptLogPage{}, ctx.Err()
	}
	if err != nil {
		page.Error, page.MissingFeature = err.Error(), promptLogMissing(err)
	} else {
		page.Entries, page.Open, page.Unread, page.Revision = res.Entries, res.Open, res.Unread, res.Revision
		if page.Entries == nil {
			page.Entries = []herdrapi.PromptLogListEntry{}
		}
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	if !d.currentLocked(at) {
		return PromptLogPage{}, ErrSessionChanged
	}
	return page, nil
}

// PromptLogMarkRead marks the finished prompts ids on machine ("" for
// herdr itself) read, or all of them when all.
func (d *Desk) PromptLogMarkRead(ctx context.Context, machine string, ids []string, all bool) error {
	client, _, ctx, cancel, _, err := d.promptLogClient(ctx)
	if err != nil {
		return err
	}
	if client == nil {
		return errors.New("this herdr has no prompt history")
	}
	defer cancel()
	_, err = client.PromptLogMarkRead(ctx, herdrapi.PromptLogMarkReadParams{Machine: guestMachineAlias(machine), IDs: ids, All: all})
	return err
}

// promptLogMissing reports whether err says the herdr has no prompt log:
// it doesn't advertise it, or doesn't know the method (a saved machine's
// herdr, which the connected one's ping says nothing about).
func promptLogMissing(err error) bool {
	var unsupported *engine.ErrUnsupported
	var api *bridge.APIError
	return errors.As(err, &unsupported) || (errors.As(err, &api) && (api.Code == "unsupported" || api.Code == "unknown_method" ||
		api.Code == "invalid_request" && strings.Contains(api.Message, "unknown variant")))
}

// followPromptLog sends PromptLogChanged for each prompt_log.changed of the
// watch ec belongs to, until ctx (the watch's) ends. It has a stream of its
// own: herdr refuses the subscription to all but the owner, which must not
// cost the board its events. A reopened or lagged stream may have missed
// changes, so it sends one then too. When herdr refuses the stream the
// page's poll is left.
func (d *Desk) followPromptLog(ctx context.Context, l *link, ec *engine.Client) {
	opened := false
	_ = ec.Subscribe(ctx, engine.SubscribeOptions{
		Subscriptions: []herdrapi.Subscription{{Value: herdrapi.SubscriptionPromptLogChanged{}}},
		NoList:        true,
	}, func(e engine.Event) {
		var revision uint64
		switch {
		case e.Kind == engine.EventStarted:
			if !opened {
				opened = true
				return
			}
		case e.Kind == engine.EventLagged:
		case e.Kind == engine.EventLine && e.Line != nil && strings.ReplaceAll(e.Line.Event, ".", "_") == "prompt_log_changed":
			var change herdrapi.EventDataPromptLogChanged
			if json.Unmarshal(e.Line.Data, &change) == nil {
				revision = change.Revision
			}
		default:
			return
		}
		d.mu.Lock()
		defer d.mu.Unlock()
		if ctx.Err() != nil || d.link != l {
			return
		}
		d.publishPromptLog(PromptLogChange{MachineID: l.id, Session: l.session, Revision: revision})
	})
}

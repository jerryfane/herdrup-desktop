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

// promptLogLimit is how many prompts one page asks each machine for; the
// page reads older pages with the page's NextBeforeID.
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

// PromptLogPage is one page of one machine's prompt log, newest first.
type PromptLogPage struct {
	// MachineID and Session are the board's it was read on.
	MachineID string                        `json:"machineID"`
	Session   string                        `json:"session"`
	Entries   []herdrapi.PromptLogListEntry `json:"entries"`
	// Open and Unread count the whole log (as listed: guests' prompts only
	// when asked for), not only this page.
	Open     uint32 `json:"open"`
	Unread   uint32 `json:"unread"`
	Revision uint64 `json:"revision"`
	// NextBeforeID reads the next (older) page; "" on the last one.
	NextBeforeID string `json:"nextBeforeID,omitempty"`
	// Error is why the machine's log could not be read; MissingFeature
	// says its herdr has no prompt log (or refuses it to this connection).
	Error          string `json:"error,omitempty"`
	MissingFeature bool   `json:"missingFeature,omitempty"`
}

// promptLogClient is the board watch's client and its session, for one
// prompt log request made for the board machineID's session: another board
// is ErrSessionChanged, before herdr is asked. Only a live watch of that
// session is handed out, its record checked whole: between a session switch
// and its new watch, the watch still there is the old session's, and ended.
func (d *Desk) promptLogClient(ctx context.Context, machineID, session string) (*engine.Client, boardSession, context.Context, context.CancelFunc, PromptLogPage, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	l := d.link
	if l == nil || l.lifetime() == nil {
		return nil, boardSession{}, nil, nil, PromptLogPage{}, errors.New("not connected")
	}
	if l.id != machineID || l.session != session {
		return nil, boardSession{}, nil, nil, PromptLogPage{}, ErrSessionChanged
	}
	page := PromptLogPage{MachineID: l.id, Session: l.session}
	if l.guest != nil {
		page.MissingFeature = true
		return nil, boardSession{}, nil, nil, page, nil
	}
	w := l.watch
	if w != nil && w.session != session {
		return nil, boardSession{}, nil, nil, PromptLogPage{}, ErrSessionChanged
	}
	if w == nil || l.caps == nil || w.ctx.Err() != nil {
		return nil, boardSession{}, nil, nil, PromptLogPage{}, errors.New("not connected")
	}
	if !herdrapi.CapabilityPromptLog.Supported(l.caps) {
		page.MissingFeature = true
		return nil, boardSession{}, nil, nil, page, nil
	}
	at := boardSession{link: l, client: l.client, gen: l.sessionGen}
	rctx, cancel := viewRequest(ctx, w.ctx)
	return w.client, at, rctx, cancel, page, nil
}

// PromptLog reads one page of the owner's recent prompts on the board
// machineID's session session, from the connected herdr or its saved
// machine machine ("" for herdr itself), with guests' prompts when
// includeGuests: the newest when before is "", else those older than it (a
// page's NextBeforeID). A machine that can't be read answers Error (and
// MissingFeature when its herdr has no prompt log); another board, or a
// session switch during the read, is ErrSessionChanged.
func (d *Desk) PromptLog(ctx context.Context, machineID, session, machine string, includeGuests bool, before string) (PromptLogPage, error) {
	client, at, ctx, cancel, page, err := d.promptLogClient(ctx, machineID, session)
	if err != nil || client == nil {
		return page, err
	}
	defer cancel()
	limit := uint32(promptLogLimit)
	params := herdrapi.PromptLogListParams{Machine: guestMachineAlias(machine), IncludeGuests: includeGuests, Limit: &limit}
	if before != "" {
		params.BeforeID = &before
	}
	res, err := client.PromptLogList(ctx, params)
	if ctx.Err() != nil {
		return PromptLogPage{}, ctx.Err()
	}
	if err != nil {
		page.Error, page.MissingFeature = err.Error(), herdrLacksMethod(err)
	} else {
		page.Entries, page.Open, page.Unread, page.Revision = res.Entries, res.Open, res.Unread, res.Revision
		if res.NextBeforeID != nil {
			page.NextBeforeID = *res.NextBeforeID
		}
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
// herdr itself) read, or all of them when all, for the board machineID's
// session session: a page still showing another board is refused
// (ErrSessionChanged) before herdr is asked.
func (d *Desk) PromptLogMarkRead(ctx context.Context, machineID, session, machine string, ids []string, all bool) error {
	client, _, ctx, cancel, _, err := d.promptLogClient(ctx, machineID, session)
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

// herdrLacksMethod reports whether err says the herdr is too old for a call:
// it doesn't advertise it, or doesn't know the method (a saved machine's
// herdr, which the connected one's ping says nothing about).
func herdrLacksMethod(err error) bool {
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

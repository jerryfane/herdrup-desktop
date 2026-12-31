package main

import (
	"context"
	"errors"
	"log"
	"runtime"
	"sync"
	"time"

	"github.com/egoist/mygo"
)

// WebKit and Android's web view run an agent's page and a site in the side panel
// in the app's own web process, so an endless loop in one holds the whole window, its Stop button
// included, and one that takes all memory ends it. Only this half still runs
// then: it ends a web process that stopped answering, loads the app again after
// any end, and keeps what was open from starting by itself, as the reopened
// panel would freeze the app again.
//
// Windows isolates other origins in processes of their own and is not watched.

const (
	freezeWatchEvery = time.Second
	// freezeWatchLimit is how many checks in a row go unanswered before the page
	// counts as frozen. Checks, not time: a computer that slept missed them too.
	freezeWatchLimit = 15
	// freezeConfirmWithin is how long the page then still has to answer once the
	// window's own thread is known to run.
	freezeConfirmWithin = 2 * time.Second

	// An app page that ends this often within the window with nothing open in it
	// is loaded again after a pause, not at once.
	maxPageRecoveries  = 3
	pageRecoveryWindow = 5 * time.Minute
	pageRecoveryPause  = time.Minute
)

var errPageStopped = errors.New("herdrup stopped responding while this was open, so it was stopped.")

// embeddedContent names a page or a local site across a reload of the app. Pane
// ids repeat across machines and their herdr sessions. A site goes by its port:
// herdr gives it a new id when its server restarts. The zero value is content the
// app never opens by itself.
type embeddedContent struct {
	machine, session, pane, page string
	port                         uint16
}

// place is the part of embeddedContent that all content of the view's agent shares.
func (v *interaction) place() embeddedContent {
	return embeddedContent{machine: v.at.link.id, session: sessionKey(v.session), pane: v.PaneID}
}

// embeddedGuard knows what runs inside the app's page: under its page token or
// site tab, from its opening until the UI closes it. A page may run on after its
// chat or its connection ended.
type embeddedGuard struct {
	mu         sync.Mutex
	running    map[string]embeddedContent
	stopped    map[embeddedContent]bool
	recoveries []time.Time
}

func (g *embeddedGuard) started(id string, c embeddedContent) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.running == nil {
		g.running = make(map[string]embeddedContent)
	}
	g.running[id] = c
}

func (g *embeddedGuard) ended(id string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	delete(g.running, id)
}

func (g *embeddedGuard) anyRunning() bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	return len(g.running) > 0
}

// mayOpen returns errPageStopped for stopped content until the user asks for
// it: the panel, a site list and the agent open content by themselves.
func (g *embeddedGuard) mayOpen(c embeddedContent, asked bool) error {
	g.mu.Lock()
	defer g.mu.Unlock()
	if !g.stopped[c] {
		return nil
	}
	if !asked {
		return errPageStopped
	}
	delete(g.stopped, c)
	return nil
}

// recover marks everything that ran as stopped and returns how long to wait
// before the app loads again. An end with something open can't repeat by
// itself, so only the others count.
func (g *embeddedGuard) recover(now time.Time) time.Duration {
	g.mu.Lock()
	defer g.mu.Unlock()
	if len(g.running) > 0 {
		g.stopRunning()
		return 0
	}
	recent := g.recoveries[:0]
	for _, t := range g.recoveries {
		if now.Sub(t) < pageRecoveryWindow {
			recent = append(recent, t)
		}
	}
	g.recoveries = append(recent, now)
	if len(g.recoveries) > maxPageRecoveries {
		return pageRecoveryPause
	}
	return 0
}

// stopRunning needs mu.
func (g *embeddedGuard) stopRunning() {
	if g.stopped == nil {
		g.stopped = make(map[embeddedContent]bool)
	}
	for _, c := range g.running {
		if c != (embeddedContent{}) {
			g.stopped[c] = true
		}
	}
	clear(g.running)
}

// freezeWatch is the page as the watch sees it.
type freezeWatch struct {
	every, confirmWithin time.Duration
	limit                int
	// atRisk: something that could hold the page is open.
	atRisk func() bool
	// probe returns once the page ran a script, or can't run any more.
	probe func(context.Context)
	// ui returns once the window's thread ran: held, it answers for no page.
	ui func()
	// end ends the page's web process.
	end func()
}

// pageProbe is one probe on its way: answered closes with its answer.
type pageProbe struct {
	answered chan struct{}
	cancel   context.CancelFunc
}

// run watches until ctx ends. At most one probe is out at a time.
func (w freezeWatch) run(ctx context.Context) {
	tick := time.NewTicker(w.every)
	defer tick.Stop()
	var pending *pageProbe
	silent := 0
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		}
		if pending != nil {
			select {
			case <-pending.answered:
				pending, silent = nil, 0
			default:
				silent++
			}
		}
		if !w.atRisk() {
			silent = 0
			continue
		}
		if pending == nil {
			probeCtx, cancel := context.WithCancel(ctx)
			p := &pageProbe{make(chan struct{}), cancel}
			pending = p
			go func() {
				defer cancel()
				w.probe(probeCtx)
				close(p.answered)
			}()
			continue
		}
		if silent < w.limit {
			continue
		}
		w.ui()
		select {
		case <-pending.answered:
		case <-time.After(w.confirmWithin):
			w.end()
			pending.cancel()
		}
		pending, silent = nil, 0
	}
}

// waitForWindow returns once the thread that shows win ran. On Android that is the system's thread and
// not the one of RunOnMain: only a call with an answer waits for it, and this one needs no page.
func waitForWindow(win *mygo.Window) {
	if runtime.GOOS == "android" {
		win.Page().UserAgent()
		return
	}
	mygo.RunOnMain(func() {})
}

// watchPageFreezes keeps win usable whatever an agent's page does. stopVoice
// ends a recording whose page has gone.
func (d *Desk) watchPageFreezes(win *mygo.Window, stopVoice func()) {
	if runtime.GOOS != "linux" && runtime.GOOS != "darwin" && runtime.GOOS != "android" {
		return
	}
	win.Page().OnRenderProcessGone(func(reason string) {
		wait := d.embedded.recover(time.Now())
		log.Printf("page: its web process ended (%s); loading the app again in %s", reason, wait)
		go func() {
			stopVoice()
			d.closeSitesAndPages()
			time.Sleep(wait)
			win.Page().Reload()
		}()
	})
	ctx, cancel := context.WithCancel(context.Background())
	// Not OnClose: the tray turns a close into a hide.
	win.OnClosed(cancel)
	go freezeWatch{
		every: freezeWatchEvery, confirmWithin: freezeConfirmWithin, limit: freezeWatchLimit,
		atRisk: d.embedded.anyRunning,
		probe:  func(ctx context.Context) { _, _ = win.Page().EvalContext(ctx, "1") },
		ui:     func() { waitForWindow(win) },
		end: func() {
			log.Printf("page: no answer for %s with an agent's page or site open; ending its web process", freezeWatchLimit*freezeWatchEvery)
			if err := endWebProcess(win); err != nil {
				log.Printf("page: can't end its web process: %v", err)
			}
		},
	}.run(ctx)
}

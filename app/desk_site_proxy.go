package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/url"
	"runtime"
	"strings"
	"sync"

	"github.com/egoist/mygo"
	"github.com/jerryfane/herdrup-desktop/internal/engine"
	"github.com/jerryfane/herdrup-desktop/internal/herdrapi"
	"github.com/jerryfane/herdrup-desktop/internal/siteproxy"
)

// SiteListChanged notifies the UI that the live site list for an agent pane
// changed (e.g., a dev server started or stopped).
var SiteListChanged = mygo.NewEvent[SiteListChange]("site-list:changed")

// SiteListChange is one SiteListChanged event payload.
type SiteListChange struct {
	Token    string `json:"token"`
	PaneID   string `json:"paneId"`
	Revision uint64 `json:"revision"`
}

var broadcastSiteListChanged = func(c SiteListChange) {
	_ = SiteListChanged.Broadcast(c)
}

// deskSiteState holds per-Desk live-browser state without modifying Desk's
// struct layout in desk.go (owned in parallel by other helpers).
type deskSiteState struct {
	mu       sync.Mutex
	mgr      *siteproxy.Manager
	backend  siteproxy.Backend
	window   *mygo.Window
	watchers map[string]context.CancelFunc
}

var deskSiteStates sync.Map // map[*Desk]*deskSiteState

func (d *Desk) siteState() *deskSiteState {
	if v, ok := deskSiteStates.Load(d); ok {
		return v.(*deskSiteState)
	}
	st := &deskSiteState{
		mgr:      siteproxy.NewManager(),
		watchers: make(map[string]context.CancelFunc),
	}
	actual, _ := deskSiteStates.LoadOrStore(d, st)
	return actual.(*deskSiteState)
}

// SetSiteBackend attaches a siteproxy.Backend (e.g. herdr bridge adapter or
// test fake) and main window handle to this Desk.
func (d *Desk) SetSiteBackend(backend siteproxy.Backend, win *mygo.Window) {
	st := d.siteState()
	st.mu.Lock()
	st.backend = backend
	if win != nil {
		st.window = win
	}
	st.mu.Unlock()
}

// SetSiteWindow records the main native window so SiteCaptureCrop can capture
// screenshots via Page.CapturePage().
func (d *Desk) SetSiteWindow(win *mygo.Window) {
	if win == nil {
		return
	}
	st := d.siteState()
	st.mu.Lock()
	st.window = win
	st.mu.Unlock()
}

// siteProxyAccessAllowed states who may use the desktop live-site proxy:
// only the direct owner's own local/SSH agents — never guests and never
// federated peer agents.
func siteProxyAccessAllowed(v *interaction, l *link) error {
	if v == nil || l == nil {
		return errors.New("Live browser is only available for your own connections.")
	}
	if v.Guest || l.guest != nil {
		return errors.New("Live browser is not available for guest sessions.")
	}
	if !v.guestShare.own {
		return errors.New("Live browser is not available for federated peer agents.")
	}
	return nil
}

func (d *Desk) resolveSiteBackend(ctx context.Context, token string) (siteproxy.Backend, string, func(), error) {
	st := d.siteState()
	st.mu.Lock()
	b := st.backend
	st.mu.Unlock()
	if b != nil {
		return b, token, func() {}, nil
	}
	v, l, _, err := d.chatFileView(token)
	if err != nil {
		return nil, "", func() {}, err
	}
	if err := siteProxyAccessAllowed(v, l); err != nil {
		return nil, "", func() {}, err
	}
	client := v.client
	if client == nil && l.watch != nil {
		client = l.watch.client
	}
	if client == nil {
		return nil, "", func() {}, errors.New("live browser backend not connected")
	}
	target, err := v.viewTarget()
	if err != nil {
		return nil, "", func() {}, err
	}
	_, cancel := viewRequest(ctx, v.ctx)
	return client.SiteBackend(), target, cancel, nil
}

// SiteSupported reports whether the connected herdr server for this agent view
// advertises capabilities.site_proxy.
func (d *Desk) SiteSupported(ctx context.Context, token string) (bool, error) {
	st := d.siteState()
	st.mu.Lock()
	b := st.backend
	st.mu.Unlock()
	if b != nil {
		return true, nil
	}
	v, l, _, err := d.chatFileView(token)
	if err != nil {
		return false, nil
	}
	if err := siteProxyAccessAllowed(v, l); err != nil {
		return false, nil
	}
	client := v.client
	if client == nil && l.watch != nil {
		client = l.watch.client
	}
	if client == nil {
		return false, nil
	}
	reqCtx, cancel := viewRequest(ctx, v.ctx)
	defer cancel()
	return client.SupportsSiteProxy(reqCtx), nil
}

// IsAllowedSiteFrameURL reports whether rawURL belongs to an active per-tab
// loopback listener registered by this Desk. main.go's OnWillFrameNavigate
// calls this alongside PagesDesktop's page-origin allowlist.
func (d *Desk) IsAllowedSiteFrameURL(rawURL string) bool {
	return d.siteState().mgr.IsAllowedURL(rawURL)
}

// SiteList returns the live loopback sites owned by the target pane.
func (d *Desk) SiteList(ctx context.Context, token string) (siteproxy.ListResult, error) {
	b, paneID, cancel, err := d.resolveSiteBackend(ctx, token)
	if err != nil {
		return siteproxy.ListResult{Type: "sites"}, err
	}
	defer cancel()
	return b.ListSites(ctx, paneID)
}

// SiteOpenPort authorizes one loopback port (e.g. localhost:PORT for Docker)
// for this pane until the tab closes. Direct owner / TERMINAL scope only.
func (d *Desk) SiteOpenPort(ctx context.Context, token string, port uint16) (siteproxy.OpenPortResult, error) {
	b, paneID, cancel, err := d.resolveSiteBackend(ctx, token)
	if err != nil {
		return siteproxy.OpenPortResult{}, err
	}
	defer cancel()
	return b.OpenPort(ctx, paneID, port)
}

// SiteOpenTab starts an isolated per-tab loopback listener (distinct port,
// distinct HttpOnly SameSite=Strict cookie from a one-time start address)
// bound to one agent site.
func (d *Desk) SiteOpenTab(ctx context.Context, token, siteID, appOrigin string) (siteproxy.TabHandle, error) {
	b, paneID, cancel, err := d.resolveSiteBackend(ctx, token)
	if err != nil {
		return siteproxy.TabHandle{}, err
	}
	defer cancel()
	return d.siteState().mgr.OpenTab(b, siteproxy.TabOptions{
		PaneID:       paneID,
		SiteID:       siteID,
		AppOrigin:    appOrigin,
		InjectPicker: true,
	})
}

// SiteWatchList subscribes to herdr's site.list_changed event for the given
// agent view token and broadcasts SiteListChanged to the UI whenever a server
// starts or stops.
func (d *Desk) SiteWatchList(_ context.Context, token string) error {
	v, l, _, err := d.chatFileView(token)
	if err != nil {
		return err
	}
	if err := siteProxyAccessAllowed(v, l); err != nil {
		return err
	}
	client := v.client
	if client == nil && l.watch != nil {
		client = l.watch.client
	}
	if client == nil {
		return errors.New("live browser backend not connected")
	}
	paneID, err := v.viewTarget()
	if err != nil {
		return err
	}

	watchCtx, cancel := context.WithCancel(v.ctx)
	st := d.siteState()
	st.mu.Lock()
	if prev := st.watchers[token]; prev != nil {
		prev()
	}
	st.watchers[token] = cancel
	st.mu.Unlock()

	go func() {
		defer func() {
			cancel()
			st.mu.Lock()
			delete(st.watchers, token)
			st.mu.Unlock()
		}()
		_ = client.Subscribe(watchCtx, engine.SubscribeOptions{
			Subscriptions: []herdrapi.Subscription{engine.SiteListChangedSubscription(paneID)},
			NoList:        true,
		}, func(e engine.Event) {
			if e.Kind != engine.EventLine || e.Line == nil {
				return
			}
			if strings.ReplaceAll(e.Line.Event, ".", "_") != "site_list_changed" {
				return
			}
			var change siteproxy.ListChangedEvent
			if json.Unmarshal(e.Line.Data, &change) != nil {
				return
			}
			if change.PaneID != "" && change.PaneID != paneID {
				return
			}
			broadcastSiteListChanged(SiteListChange{
				Token:    token,
				PaneID:   paneID,
				Revision: change.Revision,
			})
		})
	}()
	return nil
}

// SiteUnwatchList stops the site.list_changed subscription for token.
func (d *Desk) SiteUnwatchList(token string) {
	st := d.siteState()
	st.mu.Lock()
	if cancel := st.watchers[token]; cancel != nil {
		cancel()
		delete(st.watchers, token)
	}
	st.mu.Unlock()
}

func (d *Desk) stopAllSiteWatchers() {
	st := d.siteState()
	st.mu.Lock()
	for k, cancel := range st.watchers {
		cancel()
		delete(st.watchers, k)
	}
	st.mu.Unlock()
}

// SiteCloseTab shuts down the per-tab loopback listener, drops active HTTP/WS
// tunnels, and invokes site.close on herdr.
func (d *Desk) SiteCloseTab(_ context.Context, tabID string) error {
	return d.siteState().mgr.CloseTab(tabID)
}

func (d *Desk) closeSitesAndPages() {
	d.clearPageRegistry()
	d.stopAllSiteWatchers()
	d.siteState().mgr.CloseAll()
}

func (d *Desk) closeSitesAndPagesForPane(viewToken, paneID string) {
	d.closePagesForView(viewToken)
	d.closePagesForPane(paneID)
	if viewToken != "" {
		d.SiteUnwatchList(viewToken)
	}
	mgr := d.siteState().mgr
	mgr.ClosePane(paneID)
	if viewToken != "" && viewToken != paneID {
		mgr.ClosePane(viewToken)
	}
}

var (
	newPublicSiteSession  = mygo.NewEphemeralSession
	newPublicSiteWindow   = mygo.NewWindow
	registerPublicSiteNav = func(win *mygo.Window, fn func(*mygo.NavigateEvent)) {
		win.Page().OnWillNavigate(fn)
	}
)

// SiteOpenPublic opens a public http(s) website in its own clean untrusted
// ephemeral window on desktop (SPEC-step3-4 §8.5). Android returns an explicit
// fallback error so the UI offers the system browser.
func (d *Desk) SiteOpenPublic(rawURL string) error {
	u, err := validatePublicSiteURL(rawURL)
	if err != nil {
		return err
	}
	if runtime.GOOS == "android" {
		return errors.New("open public sites in your browser on Android")
	}
	session := newPublicSiteSession()
	win := newPublicSiteWindow(mygo.WindowOptions{
		Title:  u.Host,
		URL:    u.String(),
		Width:  1080,
		Height: 740,
		Page: mygo.PageOptions{
			Untrusted: true,
			Session:   session,
		},
	})
	if win == nil {
		return errors.New("could not open clean browser window")
	}
	// Untrusted MyGo windows without an OnWillNavigate handler restrict
	// main-frame navigation to the initial origin, breaking redirects (e.g.
	// http->https or apex->www) and links to other origins. Allow http/https
	// navigations while blocking non-web schemes (file:, mygo:, javascript:, etc.).
	registerPublicSiteNav(win, handlePublicSiteNavigation)
	return nil
}

func publicSiteNavAllowed(rawURL string) bool {
	_, err := validatePublicSiteURL(rawURL)
	return err == nil
}

func handlePublicSiteNavigation(e *mygo.NavigateEvent) {
	if e == nil {
		return
	}
	if !publicSiteNavAllowed(e.URL) {
		e.PreventDefault()
	}
}

// SiteCaptureCrop captures a native screenshot of the window via CapturePage()
// and crops it strictly at OUR coordinates (x, y, w, h in physical pixels),
// returning base64 PNG bytes. Never trusts a page-supplied canvas.
func (d *Desk) SiteCaptureCrop(x, y, w, h int) (string, error) {
	st := d.siteState()
	st.mu.Lock()
	win := st.window
	st.mu.Unlock()
	if win == nil {
		return "", errors.New("native window unavailable for screenshot capture")
	}
	pngBytes, err := win.CapturePage()
	if err != nil {
		return "", err
	}
	cropped, err := siteproxy.CropPNG(pngBytes, x, y, w, h)
	if err != nil {
		return "", err
	}
	return base64.StdEncoding.EncodeToString(cropped), nil
}

func validatePublicSiteURL(raw string) (*url.URL, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return nil, errors.New("empty URL")
	}
	u, err := url.Parse(s)
	if err != nil {
		return nil, errors.New("invalid URL")
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return nil, errors.New("only http and https URLs are allowed")
	}
	if u.Host == "" {
		return nil, errors.New("URL must include a host")
	}
	return u, nil
}

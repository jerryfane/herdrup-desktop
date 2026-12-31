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

// SiteTabNavigated notifies the UI when a tab's loopback proxy serves a
// committing document navigation (including helper-less JSON, text, image,
// 404, and 500 responses).
var SiteTabNavigated = mygo.NewEvent[SiteTabNavigation]("site-tab:navigated")

// SiteTabNavigation is one SiteTabNavigated event payload.
type SiteTabNavigation struct {
	TabID  string `json:"tabId"`
	Path   string `json:"path"`
	LoadID uint64 `json:"loadId"`
}

var broadcastSiteListChanged = func(c SiteListChange) {
	_ = SiteListChanged.Broadcast(c)
}

var broadcastSiteTabNavigated = func(n SiteTabNavigation) {
	_ = SiteTabNavigated.Broadcast(n)
}

type siteWatcher struct {
	cancel context.CancelFunc
}

// deskSiteState holds per-Desk live-browser state without modifying Desk's
// struct layout in desk.go.
type deskSiteState struct {
	mu             sync.Mutex
	mgr            *siteproxy.Manager
	backend        siteproxy.Backend
	window         *mygo.Window
	watchers       map[string]*siteWatcher
	nativeBrowsers *nativeBrowserManager
}

var deskSiteStates sync.Map // map[*Desk]*deskSiteState

func (d *Desk) siteState() *deskSiteState {
	if v, ok := deskSiteStates.Load(d); ok {
		return v.(*deskSiteState)
	}
	st := &deskSiteState{
		mgr:            siteproxy.NewManager(),
		watchers:       make(map[string]*siteWatcher),
		nativeBrowsers: newNativeBrowserManager(defaultNativeBrowserDriver()),
	}
	actual, _ := deskSiteStates.LoadOrStore(d, st)
	return actual.(*deskSiteState)
}

// setSiteBackend attaches a siteproxy.Backend (used by tests) and optional
// window handle to this Desk. Unexported so it is not bound to the webview API.
func (d *Desk) setSiteBackend(backend siteproxy.Backend, win *mygo.Window) {
	st := d.siteState()
	st.mu.Lock()
	st.backend = backend
	if win != nil {
		st.window = win
	}
	st.mu.Unlock()
}

// setSiteWindow records the main native window so SiteCaptureCrop can capture
// screenshots via Page.CapturePage(). Unexported so it is not bound to JS.
func (d *Desk) setSiteWindow(win *mygo.Window) {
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

// siteView returns the authorized interaction view and link for token.
func (d *Desk) siteView(token string) (*interaction, *link, error) {
	d.mu.Lock()
	v, l, err := d.activeViewLinkLocked(token)
	d.mu.Unlock()
	if err != nil {
		return nil, nil, err
	}
	if err := siteProxyAccessAllowed(v, l); err != nil {
		return nil, nil, err
	}
	return v, l, nil
}

// siteClient picks the active engine client for an authorized view/link pair.
func siteClient(v *interaction, l *link) *engine.Client {
	if v.client != nil {
		return v.client
	}
	if l.watch != nil {
		return l.watch.client
	}
	return nil
}

// resolveSiteClient looks up the authorized engine client, target pane, and
// view-scoped request context for token in one place.
func (d *Desk) resolveSiteClient(ctx context.Context, token string) (*engine.Client, string, context.Context, context.CancelFunc, error) {
	v, l, err := d.siteView(token)
	if err != nil {
		return nil, "", nil, func() {}, err
	}
	client := siteClient(v, l)
	if client == nil {
		return nil, "", nil, func() {}, errors.New("live browser backend not connected")
	}
	target, err := v.viewTarget()
	if err != nil {
		return nil, "", nil, func() {}, err
	}
	reqCtx, cancel := viewRequest(ctx, v.ctx)
	return client, target, reqCtx, cancel, nil
}

func (d *Desk) resolveSiteBackend(ctx context.Context, token string) (siteproxy.Backend, string, context.Context, context.CancelFunc, error) {
	v, l, err := d.siteView(token)
	if err != nil {
		return nil, "", nil, func() {}, err
	}
	return d.siteBackendFor(ctx, token, v, l)
}

// siteBackendFor is resolveSiteBackend for a view and link siteView returned for token.
func (d *Desk) siteBackendFor(ctx context.Context, token string, v *interaction, l *link) (siteproxy.Backend, string, context.Context, context.CancelFunc, error) {
	st := d.siteState()
	st.mu.Lock()
	b := st.backend
	st.mu.Unlock()
	if b != nil {
		target := token
		if t, err := v.viewTarget(); err == nil && t != "" {
			target = t
		}
		reqCtx, cancel := viewRequest(ctx, v.ctx)
		return b, target, reqCtx, cancel, nil
	}
	client := siteClient(v, l)
	if client == nil {
		return nil, "", nil, func() {}, errors.New("live browser backend not connected")
	}
	target, err := v.viewTarget()
	if err != nil {
		return nil, "", nil, func() {}, err
	}
	reqCtx, cancel := viewRequest(ctx, v.ctx)
	return client.SiteBackend(), target, reqCtx, cancel, nil
}

// SiteSupported reports whether the connected herdr server for this agent view
// advertises capabilities.site_proxy.
func (d *Desk) SiteSupported(ctx context.Context, token string) (bool, error) {
	v, l, err := d.siteView(token)
	if err != nil {
		return false, nil
	}
	st := d.siteState()
	st.mu.Lock()
	b := st.backend
	st.mu.Unlock()
	if b != nil {
		return true, nil
	}
	client := siteClient(v, l)
	if client == nil {
		return false, nil
	}
	reqCtx, cancel := viewRequest(ctx, v.ctx)
	defer cancel()
	return client.SupportsSiteProxy(reqCtx), nil
}

// isAllowedSiteFrameURL reports whether rawURL belongs to an active per-tab
// loopback listener registered by this Desk. main.go's OnWillFrameNavigate
// calls this alongside PagesDesktop's page-origin allowlist.
func (d *Desk) isAllowedSiteFrameURL(rawURL string) bool {
	return d.siteState().mgr.IsAllowedURL(rawURL)
}

// SiteList returns the live loopback sites owned by the target pane.
func (d *Desk) SiteList(ctx context.Context, token string) (siteproxy.ListResult, error) {
	b, paneID, reqCtx, cancel, err := d.resolveSiteBackend(ctx, token)
	if err != nil {
		return siteproxy.ListResult{Type: "sites"}, err
	}
	defer cancel()
	return b.ListSites(reqCtx, paneID)
}

// SiteOpenPort authorizes one loopback port (e.g. localhost:PORT for Docker)
// for this pane until the tab closes. Direct owner / TERMINAL scope only.
func (d *Desk) SiteOpenPort(ctx context.Context, token string, port uint16) (siteproxy.OpenPortResult, error) {
	b, paneID, reqCtx, cancel, err := d.resolveSiteBackend(ctx, token)
	if err != nil {
		return siteproxy.OpenPortResult{}, err
	}
	defer cancel()
	return b.OpenPort(reqCtx, paneID, port)
}

// SiteOpenTab starts an isolated per-tab loopback listener (distinct port,
// one-time start address, and in-memory per-tab cookie jar) bound to one
// agent site, which listens on port. asked: the user asked for it, which alone
// opens a site again that was stopped for holding the app.
func (d *Desk) SiteOpenTab(ctx context.Context, token, siteID string, port uint16, appOrigin string, asked bool) (siteproxy.TabHandle, error) {
	v, l, err := d.siteView(token)
	if err != nil {
		return siteproxy.TabHandle{}, err
	}
	b, paneID, _, cancel, err := d.siteBackendFor(ctx, token, v, l)
	if err != nil {
		return siteproxy.TabHandle{}, err
	}
	defer cancel()
	content := v.place()
	content.port = port
	if err := d.embedded.mayOpen(content, asked); err != nil {
		return siteproxy.TabHandle{}, err
	}
	handle, err := d.siteState().mgr.OpenTab(b, siteproxy.TabOptions{
		PaneID:       paneID,
		SiteID:       siteID,
		AppOrigin:    appOrigin,
		InjectPicker: true,
		OnNavigate: func(tabID, path string, loadID uint64) {
			broadcastSiteTabNavigated(SiteTabNavigation{TabID: tabID, Path: path, LoadID: loadID})
		},
	})
	if err == nil {
		d.embedded.started(handle.TabID, content)
	}
	return handle, err
}

// SiteNavigateTab issues a fresh one-time start address for nextPath on an
// existing open tab without closing it, preserving cookies, site permissions,
// and owner_port grants.
func (d *Desk) SiteNavigateTab(_ context.Context, tabID, nextPath string) (string, error) {
	return d.siteState().mgr.RenewStartURL(tabID, nextPath)
}

// SiteWatchList subscribes to herdr's site.list_changed event for the given
// agent view token and broadcasts SiteListChanged to the UI whenever a server
// starts or stops.
func (d *Desk) SiteWatchList(_ context.Context, token string) error {
	client, paneID, watchCtx, cancel, err := d.resolveSiteClient(context.Background(), token)
	if err != nil {
		return err
	}

	entry := &siteWatcher{cancel: cancel}
	st := d.siteState()
	st.mu.Lock()
	if prev := st.watchers[token]; prev != nil {
		prev.cancel()
	}
	st.watchers[token] = entry
	st.mu.Unlock()

	go func() {
		defer func() {
			cancel()
			st.mu.Lock()
			if st.watchers[token] == entry {
				delete(st.watchers, token)
			}
			st.mu.Unlock()
		}()
		_ = client.Subscribe(watchCtx, engine.SubscribeOptions{
			Subscriptions: []herdrapi.Subscription{engine.SiteListChangedSubscription(paneID)},
			NoList:        true,
		}, func(e engine.Event) {
			if e.Kind == engine.EventStarted || e.Kind == engine.EventLagged {
				broadcastSiteListChanged(SiteListChange{
					Token:  token,
					PaneID: paneID,
				})
				return
			}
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
	if entry := st.watchers[token]; entry != nil {
		entry.cancel()
		delete(st.watchers, token)
	}
	st.mu.Unlock()
}

func (d *Desk) stopAllSiteWatchers() {
	st := d.siteState()
	st.mu.Lock()
	for k, entry := range st.watchers {
		entry.cancel()
		delete(st.watchers, k)
	}
	st.mu.Unlock()
}

// SiteCloseTab shuts down the per-tab loopback listener, drops active HTTP/WS
// tunnels, and invokes site.close on herdr.
func (d *Desk) SiteCloseTab(_ context.Context, tabID string) error {
	d.embedded.ended(tabID)
	return d.siteState().mgr.CloseTab(tabID)
}

func (d *Desk) closeSitesAndPages() {
	d.clearPageRegistry()
	d.stopAllSiteWatchers()
	st := d.siteState()
	st.mgr.CloseAll()
	st.nativeBrowsers.closeAll()
}

func (d *Desk) closeSitesAndPagesForPane(viewToken, paneID string) {
	d.closePagesForView(viewToken)
	d.closePagesForPane(paneID)
	if viewToken != "" {
		d.SiteUnwatchList(viewToken)
	}
	st := d.siteState()
	st.mgr.ClosePane(paneID)
	if viewToken != "" && viewToken != paneID {
		st.mgr.ClosePane(viewToken)
	}
	st.nativeBrowsers.closePane(viewToken, paneID)
}

var (
	newPublicSiteSession  = mygo.NewEphemeralSession
	newPublicSiteWindow   = mygo.NewWindow
	registerPublicSiteNav = func(win *mygo.Window, fn func(*mygo.NavigateEvent)) {
		win.Page().OnWillNavigate(fn)
	}
)

// SiteOpenPublicTab opens one public origin in the desktop side panel.
func (d *Desk) SiteOpenPublicTab(token, origin, appOrigin string) (siteproxy.TabHandle, error) {
	if runtime.GOOS == "android" {
		return siteproxy.TabHandle{}, errors.New("open public sites in your browser on Android")
	}
	if _, _, err := d.siteView(token); err != nil {
		return siteproxy.TabHandle{}, err
	}
	handle, err := d.siteState().mgr.OpenPublicTab(origin, siteproxy.TabOptions{
		PaneID:    token,
		AppOrigin: appOrigin,
		OnNavigate: func(tabID, path string, loadID uint64) {
			broadcastSiteTabNavigated(SiteTabNavigation{TabID: tabID, Path: path, LoadID: loadID})
		},
	})
	if err == nil {
		// The app doesn't remember a public site, so it never opens one by itself.
		d.embedded.started(handle.TabID, embeddedContent{})
	}
	return handle, err
}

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

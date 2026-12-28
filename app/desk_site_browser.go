package main

import (
	"encoding/base64"
	"errors"
	"fmt"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"

	"github.com/egoist/mygo"
	"github.com/jerryfane/herdrup-desktop/internal/siteproxy"
)

// SiteBrowserState notifies the UI when an embedded native browser tab's real
// navigation state changes (URL, title, back/forward availability, loading, error).
var SiteBrowserState = mygo.NewEvent[NativeBrowserState]("site-browser:state")

// NativeBrowserState is one SiteBrowserState event payload.
type NativeBrowserState struct {
	TabID        string `json:"tabId"`
	URL          string `json:"url"`
	Title        string `json:"title,omitempty"`
	CanGoBack    bool   `json:"canGoBack"`
	CanGoForward bool   `json:"canGoForward"`
	Loading      bool   `json:"loading"`
	Error        string `json:"error,omitempty"`
}

// NativeBrowserRect places an embedded native browser view in logical window
// coordinates (origin top-left of the main window's content area).
type NativeBrowserRect struct {
	X       float64 `json:"x"`
	Y       float64 `json:"y"`
	Width   float64 `json:"width"`
	Height  float64 `json:"height"`
	Visible bool    `json:"visible"`
}

// NativeBrowserHandle identifies one open embedded native browser tab.
type NativeBrowserHandle struct {
	TabID string `json:"tabId"`
	URL   string `json:"url"`
}

var broadcastSiteBrowserState = func(st NativeBrowserState) {
	_ = SiteBrowserState.Broadcast(st)
}

var errNativeBrowserUnsupported = errors.New("embedded native browser is not supported on this platform")

// nativeBrowserTab is the platform implementation of one isolated, untrusted
// child WebView embedded in the main window.
type nativeBrowserTab interface {
	Navigate(rawURL string) error
	SetRect(rect NativeBrowserRect) error
	GoBack() error
	GoForward() error
	Reload() error
	CapturePNG() ([]byte, error)
	Close()
}

// nativeBrowserDriver creates isolated untrusted child WebViews inside win.
type nativeBrowserDriver interface {
	Supported(win *mygo.Window) bool
	Open(win *mygo.Window, tabID, rawURL string, rect NativeBrowserRect, onState func(NativeBrowserState)) (nativeBrowserTab, error)
}

type nativeBrowserEntry struct {
	tabID     string
	viewToken string
	paneID    string
	tab       nativeBrowserTab
}

type nativeBrowserManager struct {
	mu     sync.Mutex
	driver nativeBrowserDriver
	nextID atomic.Uint64
	tabs   map[string]*nativeBrowserEntry
}

func newNativeBrowserManager(driver nativeBrowserDriver) *nativeBrowserManager {
	return &nativeBrowserManager{
		driver: driver,
		tabs:   make(map[string]*nativeBrowserEntry),
	}
}

func (m *nativeBrowserManager) setDriver(driver nativeBrowserDriver) {
	m.mu.Lock()
	m.driver = driver
	m.mu.Unlock()
}

func (m *nativeBrowserManager) supported(win *mygo.Window) bool {
	m.mu.Lock()
	d := m.driver
	m.mu.Unlock()
	return d != nil && d.Supported(win)
}

func (m *nativeBrowserManager) open(win *mygo.Window, viewToken, paneID, rawURL string, rect NativeBrowserRect, onState func(NativeBrowserState)) (NativeBrowserHandle, error) {
	u, err := validateNativeBrowserURL(rawURL)
	if err != nil {
		return NativeBrowserHandle{}, err
	}
	m.mu.Lock()
	d := m.driver
	m.mu.Unlock()
	if d == nil || !d.Supported(win) {
		return NativeBrowserHandle{}, errNativeBrowserUnsupported
	}
	tabID := fmt.Sprintf("nb_%d", m.nextID.Add(1))
	tab, err := d.Open(win, tabID, u.String(), rect, onState)
	if err != nil {
		return NativeBrowserHandle{}, err
	}
	m.mu.Lock()
	m.tabs[tabID] = &nativeBrowserEntry{
		tabID:     tabID,
		viewToken: viewToken,
		paneID:    paneID,
		tab:       tab,
	}
	m.mu.Unlock()
	return NativeBrowserHandle{TabID: tabID, URL: u.String()}, nil
}

func (m *nativeBrowserManager) lookup(tabID string) (nativeBrowserTab, error) {
	m.mu.Lock()
	entry := m.tabs[tabID]
	m.mu.Unlock()
	if entry == nil {
		return nil, errors.New("browser tab is not open")
	}
	return entry.tab, nil
}

func (m *nativeBrowserManager) closeTab(tabID string) error {
	m.mu.Lock()
	entry := m.tabs[tabID]
	delete(m.tabs, tabID)
	m.mu.Unlock()
	if entry != nil {
		entry.tab.Close()
	}
	return nil
}

func (m *nativeBrowserManager) closePane(viewToken, paneID string) {
	var toClose []*nativeBrowserEntry
	m.mu.Lock()
	for id, entry := range m.tabs {
		if (viewToken != "" && entry.viewToken == viewToken) || (paneID != "" && entry.paneID == paneID) {
			toClose = append(toClose, entry)
			delete(m.tabs, id)
		}
	}
	m.mu.Unlock()
	for _, entry := range toClose {
		entry.tab.Close()
	}
}

func (m *nativeBrowserManager) closeAll() {
	m.mu.Lock()
	toClose := make([]*nativeBrowserEntry, 0, len(m.tabs))
	for id, entry := range m.tabs {
		toClose = append(toClose, entry)
		delete(m.tabs, id)
	}
	m.mu.Unlock()
	for _, entry := range toClose {
		entry.tab.Close()
	}
}

// validateNativeBrowserURL enforces http/https with a host and no embedded credentials.
func validateNativeBrowserURL(raw string) (*url.URL, error) {
	u, err := validatePublicSiteURL(raw)
	if err != nil {
		return nil, err
	}
	if u.User != nil {
		return nil, errors.New("URL must not include credentials")
	}
	return u, nil
}

// nativeBrowserNavigationPolicy decides whether a navigation in an untrusted
// child WebView is allowed, blocked, or redirected into the same child view.
//   - New-window requests (target="_blank" / window.open): never open an
//     unrequested window; if http(s), load in the same child WebView.
//   - Main-frame navigations: only http(s) without credentials.
//   - Subframe navigations: http, https, about, blob, data; block app/file schemes.
func nativeBrowserNavigationPolicy(rawURL string, isMainFrame, isNewWindow bool) (allow bool, loadInSame bool) {
	if isNewWindow {
		if _, err := validateNativeBrowserURL(rawURL); err == nil {
			return false, true
		}
		return false, false
	}
	if isMainFrame {
		_, err := validateNativeBrowserURL(rawURL)
		return err == nil, false
	}
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil {
		return false, false
	}
	switch strings.ToLower(u.Scheme) {
	case "http", "https":
		return u.Host != "" && u.User == nil, false
	case "about", "blob", "data":
		return true, false
	default:
		return false, false
	}
}

// SiteBrowserSupported reports whether this desktop platform supports embedded
// untrusted native child WebViews inside the right panel.
func (d *Desk) SiteBrowserSupported() bool {
	st := d.siteState()
	st.mu.Lock()
	win := st.window
	st.mu.Unlock()
	return st.nativeBrowsers.supported(win)
}

// SiteBrowserOpen opens a public http(s) website in an isolated, untrusted
// native child WebView inside the right panel (macOS desktop).
func (d *Desk) SiteBrowserOpen(token, rawURL string, rect NativeBrowserRect) (NativeBrowserHandle, error) {
	v, _, err := d.siteView(token)
	if err != nil {
		return NativeBrowserHandle{}, err
	}
	paneID := ""
	if target, err := v.viewTarget(); err == nil {
		paneID = target
	}
	st := d.siteState()
	st.mu.Lock()
	win := st.window
	st.mu.Unlock()
	return st.nativeBrowsers.open(win, token, paneID, rawURL, rect, func(state NativeBrowserState) {
		broadcastSiteBrowserState(state)
	})
}

// SiteBrowserNavigate loads a new http(s) URL in an existing embedded native
// browser tab while keeping its isolated ephemeral session and history.
func (d *Desk) SiteBrowserNavigate(tabID, rawURL string) error {
	u, err := validateNativeBrowserURL(rawURL)
	if err != nil {
		return err
	}
	tab, err := d.siteState().nativeBrowsers.lookup(tabID)
	if err != nil {
		return err
	}
	return tab.Navigate(u.String())
}

// SiteBrowserSetRect moves, resizes, shows, or hides an embedded native browser tab.
func (d *Desk) SiteBrowserSetRect(tabID string, rect NativeBrowserRect) error {
	tab, err := d.siteState().nativeBrowsers.lookup(tabID)
	if err != nil {
		return err
	}
	return tab.SetRect(rect)
}

// SiteBrowserBack navigates back in an embedded native browser tab.
func (d *Desk) SiteBrowserBack(tabID string) error {
	tab, err := d.siteState().nativeBrowsers.lookup(tabID)
	if err != nil {
		return err
	}
	return tab.GoBack()
}

// SiteBrowserForward navigates forward in an embedded native browser tab.
func (d *Desk) SiteBrowserForward(tabID string) error {
	tab, err := d.siteState().nativeBrowsers.lookup(tabID)
	if err != nil {
		return err
	}
	return tab.GoForward()
}

// SiteBrowserReload reloads the current page in an embedded native browser tab.
func (d *Desk) SiteBrowserReload(tabID string) error {
	tab, err := d.siteState().nativeBrowsers.lookup(tabID)
	if err != nil {
		return err
	}
	return tab.Reload()
}

// SiteBrowserClose closes and releases an embedded native browser tab and its
// ephemeral storage.
func (d *Desk) SiteBrowserClose(tabID string) error {
	return d.siteState().nativeBrowsers.closeTab(tabID)
}

// SiteBrowserCapture captures a full PNG snapshot of an embedded native browser
// tab (used to freeze the view behind Comment Mode).
func (d *Desk) SiteBrowserCapture(tabID string) (string, error) {
	tab, err := d.siteState().nativeBrowsers.lookup(tabID)
	if err != nil {
		return "", err
	}
	pngBytes, err := tab.CapturePNG()
	if err != nil {
		return "", err
	}
	return base64.StdEncoding.EncodeToString(pngBytes), nil
}

// SiteBrowserCaptureCrop captures and crops an embedded native browser tab at
// physical-pixel coordinates relative to the child WebView's top-left corner.
func (d *Desk) SiteBrowserCaptureCrop(tabID string, x, y, w, h int) (string, error) {
	tab, err := d.siteState().nativeBrowsers.lookup(tabID)
	if err != nil {
		return "", err
	}
	pngBytes, err := tab.CapturePNG()
	if err != nil {
		return "", err
	}
	cropped, err := siteproxy.CropPNG(pngBytes, x, y, w, h)
	if err != nil {
		return "", err
	}
	return base64.StdEncoding.EncodeToString(cropped), nil
}

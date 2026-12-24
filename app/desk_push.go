package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/egoist/mygo"
	"github.com/jerryfane/herdrup-desktop/internal/engine"
	"github.com/jerryfane/herdrup-desktop/internal/herdrapi"
)

// Build-time Firebase client config injected via -ldflags on release Android
// builds. No Firebase credentials or project keys are committed to the repo.
var (
	androidFirebaseProjectID string
	androidFirebaseAppID     string
	androidFirebaseAPIKey    string
	androidFirebaseSenderID  string
	androidPushRelayURL      = defaultPushRelayURL
)

const (
	defaultPushRelayURL = "https://push.herdrup.app"
	androidPushPlatform = "android"
)

// GramOpen asks the page to switch to the Gram tab (e.g. when the user taps a
// mobile Gram push notification).
var GramOpen = mygo.NewEvent[bool]("gram:open")

type androidFirebaseConfig struct {
	ProjectID string
	AppID     string
	APIKey    string
	SenderID  string
}

func (c androidFirebaseConfig) complete() bool {
	return c.ProjectID != "" && c.AppID != "" && c.APIKey != "" && c.SenderID != ""
}

func resolveAndroidFirebaseConfig() androidFirebaseConfig {
	pick := func(ld, env string) string {
		if v := strings.TrimSpace(ld); v != "" {
			return v
		}
		return strings.TrimSpace(os.Getenv(env))
	}
	return androidFirebaseConfig{
		ProjectID: pick(androidFirebaseProjectID, "HERDRUP_ANDROID_FIREBASE_PROJECT_ID"),
		AppID:     pick(androidFirebaseAppID, "HERDRUP_ANDROID_FIREBASE_APP_ID"),
		APIKey:    pick(androidFirebaseAPIKey, "HERDRUP_ANDROID_FIREBASE_API_KEY"),
		SenderID:  pick(androidFirebaseSenderID, "HERDRUP_ANDROID_FIREBASE_SENDER_ID"),
	}
}

func resolvePushRelayURL() string {
	if v := strings.TrimSpace(os.Getenv("HERDRUP_PUSH_RELAY_URL")); v != "" {
		return strings.TrimRight(v, "/")
	}
	if v := strings.TrimSpace(androidPushRelayURL); v != "" {
		return strings.TrimRight(v, "/")
	}
	return defaultPushRelayURL
}

// androidDeviceTokenID derives a deterministic 64-character lowercase hex
// identifier from an FCM registration token so it satisfies herdr's existing
// notifications.register_device validation (32-200 hex chars) without storing
// raw FCM tokens on the daemon.
func androidDeviceTokenID(fcmToken string) string {
	sum := sha256.Sum256([]byte(fcmToken))
	return hex.EncodeToString(sum[:])
}

// mobilePush manages Android FCM token enrollment with the existing HerdrUp
// push relay (push.herdrup.app) and serialized device registration over the
// active herdr owner or guest connection via notifications.register_device.
type mobilePush struct {
	mu                sync.Mutex
	enrollMu          sync.Mutex
	syncMu            sync.Mutex
	relayURL          string
	httpClient        *http.Client
	rawToken          string
	deviceToken       string
	capability        string
	activeClient      *engine.Client
	syncRunning       bool
	syncDirty         bool
	registeredTargets map[string]bool
	pendingTap        *pushOpenPayload
	pendingGram       bool
}

func (p *mobilePush) init(relayURL string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if trimmed := strings.TrimRight(strings.TrimSpace(relayURL), "/"); trimmed != "" {
		p.relayURL = trimmed
	} else {
		p.relayURL = defaultPushRelayURL
	}
	if p.httpClient == nil {
		p.httpClient = &http.Client{Timeout: 15 * time.Second}
	}
}

func (p *mobilePush) markRegistered(targetID string) {
	if targetID == "" {
		return
	}
	p.mu.Lock()
	if p.registeredTargets == nil {
		p.registeredTargets = map[string]bool{}
	}
	p.registeredTargets[targetID] = true
	p.mu.Unlock()
}

func (p *mobilePush) clearRegistered(targetID string) {
	if targetID == "" {
		return
	}
	p.mu.Lock()
	delete(p.registeredTargets, targetID)
	p.mu.Unlock()
}

func (p *mobilePush) wasRegistered(targetID string) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.registeredTargets[targetID]
}

// enrollRelay exchanges an FCM registration token for a sealed hpr1. capability
// on the existing HerdrUp push relay (POST <relay>/v1/enroll).
func (p *mobilePush) enrollRelay(ctx context.Context, fcmToken string) (string, error) {
	p.mu.Lock()
	relayURL := p.relayURL
	client := p.httpClient
	p.mu.Unlock()

	if relayURL == "" {
		relayURL = defaultPushRelayURL
	}
	if client == nil {
		client = &http.Client{Timeout: 15 * time.Second}
	}

	payload, err := json.Marshal(struct {
		Kind     string `json:"kind"`
		Platform string `json:"platform"`
		Token    string `json:"token"`
	}{
		Kind:     "device",
		Platform: androidPushPlatform,
		Token:    fcmToken,
	})
	if err != nil {
		return "", err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, relayURL+"/v1/enroll", bytes.NewReader(payload))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := client.Do(req)
	if err != nil {
		return "", fmt.Errorf("push relay enroll: %w", err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 4096))
	if err != nil {
		return "", fmt.Errorf("push relay enroll read: %w", err)
	}
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("push relay enroll: HTTP %d", resp.StatusCode)
	}
	var out struct {
		Capability string `json:"capability"`
	}
	if err := json.Unmarshal(body, &out); err != nil {
		return "", fmt.Errorf("push relay enroll decode: %w", err)
	}
	if !strings.HasPrefix(out.Capability, "hpr1.") || len(out.Capability) > 512 {
		return "", errors.New("push relay enroll: invalid capability")
	}
	return out.Capability, nil
}

// ensureEnrolled enrolls rawToken with the push relay at most once per token
// (serialized by enrollMu) and returns the active (deviceToken, capability).
func (d *Desk) ensureEnrolled(ctx context.Context, rawToken string) (string, string, error) {
	d.mobilePush.enrollMu.Lock()
	defer d.mobilePush.enrollMu.Unlock()

	d.mobilePush.mu.Lock()
	if d.mobilePush.rawToken != rawToken {
		d.mobilePush.mu.Unlock()
		return "", "", nil
	}
	if d.mobilePush.capability != "" {
		dt, capTok := d.mobilePush.deviceToken, d.mobilePush.capability
		d.mobilePush.mu.Unlock()
		return dt, capTok, nil
	}
	d.mobilePush.mu.Unlock()

	capToken, err := d.mobilePush.enrollRelay(ctx, rawToken)
	if err != nil {
		return "", "", err
	}
	d.mobilePush.mu.Lock()
	if d.mobilePush.rawToken != rawToken {
		d.mobilePush.mu.Unlock()
		return "", "", nil
	}
	d.mobilePush.capability = capToken
	dt := d.mobilePush.deviceToken
	d.mobilePush.mu.Unlock()
	return dt, capToken, nil
}

// onMobilePushToken records a new or rotated FCM token, enrolls it with the
// push relay, and syncs the registration onto the active herdr connection.
// If enrollment fails (e.g. offline at launch), rawToken is retained so the
// next syncMobilePush retries enrollment automatically.
func (d *Desk) onMobilePushToken(ctx context.Context, rawToken string) error {
	rawToken = strings.TrimSpace(rawToken)
	if rawToken == "" {
		return errors.New("empty push token")
	}
	d.mobilePush.mu.Lock()
	if d.mobilePush.rawToken != rawToken {
		d.mobilePush.rawToken = rawToken
		d.mobilePush.deviceToken = androidDeviceTokenID(rawToken)
		d.mobilePush.capability = ""
	}
	d.mobilePush.mu.Unlock()
	if _, _, err := d.ensureEnrolled(ctx, rawToken); err != nil {
		return err
	}
	return d.syncMobilePush(ctx)
}

type pushTarget struct {
	client       *engine.Client
	targetID     string
	guestMuteKey string
}

// activePushTarget returns the active owner or guest engine client and its
// target identity, or a zero pushTarget when disconnected.
func (d *Desk) activePushTarget() pushTarget {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.link == nil {
		return pushTarget{}
	}
	if d.link.guestClient != nil {
		key := d.link.guestMuteKey()
		if key == "" && d.link.grantID != "" {
			key = "guest:" + d.link.grantID
		}
		return pushTarget{
			client:       d.link.guestClient,
			targetID:     d.link.id,
			guestMuteKey: key,
		}
	}
	if d.link.watch != nil && d.link.watch.client != nil {
		return pushTarget{
			client:   d.link.watch.client,
			targetID: d.link.id,
		}
	}
	return pushTarget{}
}

// syncMobilePush pushes the current Android device registration and preferences
// to the active herdr daemon (owner or guest) using notifications.register_device.
// All register/unregister calls are serialized under syncMu so concurrent pref
// or mute changes never overwrite newer settings on the daemon.
func (d *Desk) syncMobilePush(ctx context.Context) error {
	d.mobilePush.syncMu.Lock()
	defer d.mobilePush.syncMu.Unlock()

	d.mobilePush.mu.Lock()
	rawToken := d.mobilePush.rawToken
	deviceToken := d.mobilePush.deviceToken
	capability := d.mobilePush.capability
	d.mobilePush.mu.Unlock()
	if rawToken == "" {
		return nil
	}
	if capability == "" {
		var err error
		deviceToken, capability, err = d.ensureEnrolled(ctx, rawToken)
		if err != nil {
			return err
		}
	}
	if deviceToken == "" || capability == "" {
		return nil
	}
	target := d.activePushTarget()
	if target.client == nil {
		return nil
	}
	prefs, mutedPanes, mutedGuests, err := d.notificationSnapshot()
	if err != nil {
		return err
	}
	callCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()

	// A muted guest share must not push to this device: unregister instead of
	// sending its "guest:<grantID>" key in muted_panes (which only matches pane IDs).
	if target.guestMuteKey != "" && mutedGuests[target.guestMuteKey] {
		if err := target.client.NotificationsUnregisterDevice(callCtx, herdrapi.NotificationsUnregisterDeviceParams{
			DeviceToken: deviceToken,
		}); err != nil {
			return err
		}
		d.mobilePush.mu.Lock()
		if d.mobilePush.activeClient == target.client {
			d.mobilePush.activeClient = nil
		}
		d.mobilePush.mu.Unlock()
		d.mobilePush.clearRegistered(target.targetID)
		return nil
	}

	mineOnly := prefs.FinishesMineOnly
	params := herdrapi.NotificationsRegisterDeviceParams{
		DeviceToken:            deviceToken,
		Platform:               androidPushPlatform,
		NotifyNeedsInput:       prefs.NeedsInput,
		NotifyDies:             prefs.Dies,
		NotifyFinishes:         prefs.Finishes,
		NotifyFinishesMineOnly: &mineOnly,
		NotifyGram:             prefs.Gram,
		MutedPanes:             mutedPanes,
		RelayCapability:        &capability,
	}
	if err := target.client.NotificationsRegisterDevice(callCtx, params); err != nil {
		return err
	}
	d.mobilePush.mu.Lock()
	d.mobilePush.activeClient = target.client
	d.mobilePush.mu.Unlock()
	d.mobilePush.markRegistered(target.targetID)
	return nil
}

// unregisterMobilePush removes this device's registration from ec before
// disconnecting a forgotten machine or left share, serialized with syncMobilePush
// so an in-flight sync cannot re-register after removal.
func (d *Desk) unregisterMobilePush(ec *engine.Client, targetID string) {
	if ec == nil {
		return
	}
	d.mobilePush.syncMu.Lock()
	defer d.mobilePush.syncMu.Unlock()

	d.mobilePush.mu.Lock()
	deviceToken := d.mobilePush.deviceToken
	if d.mobilePush.activeClient == ec {
		d.mobilePush.activeClient = nil
	}
	d.mobilePush.mu.Unlock()
	if deviceToken == "" {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if err := ec.NotificationsUnregisterDevice(ctx, herdrapi.NotificationsUnregisterDeviceParams{
		DeviceToken: deviceToken,
	}); err != nil {
		log.Printf("mobile push unregister (%s): %v", targetID, err)
		return
	}
	d.mobilePush.clearRegistered(targetID)
}

// syncMobilePushAsync schedules a serialized, coalesced mobile push sync: at
// most one worker runs at a time, re-running once if another change arrived
// while a sync was in flight.
func (d *Desk) syncMobilePushAsync() {
	d.mobilePush.mu.Lock()
	if d.mobilePush.rawToken == "" {
		d.mobilePush.mu.Unlock()
		return
	}
	d.mobilePush.syncDirty = true
	if d.mobilePush.syncRunning {
		d.mobilePush.mu.Unlock()
		return
	}
	d.mobilePush.syncRunning = true
	d.mobilePush.mu.Unlock()

	go func() {
		for {
			d.mobilePush.mu.Lock()
			if !d.mobilePush.syncDirty {
				d.mobilePush.syncRunning = false
				d.mobilePush.mu.Unlock()
				return
			}
			d.mobilePush.syncDirty = false
			d.mobilePush.mu.Unlock()

			if err := d.syncMobilePush(context.Background()); err != nil {
				log.Printf("mobile push sync: %v", err)
			}
		}
	}()
}

// syncMobilePushIfNewClientAsync syncs mobile push registration only when the
// active engine client has changed (or has never been synced), avoiding repeat
// RPCs on periodic guest polls.
func (d *Desk) syncMobilePushIfNewClientAsync() {
	target := d.activePushTarget()
	if target.client == nil {
		return
	}
	d.mobilePush.mu.Lock()
	alreadySynced := d.mobilePush.activeClient == target.client && d.mobilePush.capability != ""
	hasToken := d.mobilePush.rawToken != ""
	d.mobilePush.mu.Unlock()
	if !hasToken || alreadySynced {
		return
	}
	d.syncMobilePushAsync()
}

// notificationSnapshot reads preferences, pane-only muted IDs (excluding
// "guest:<grantID>" share keys), and the muted share key set atomically.
func (d *Desk) notificationSnapshot() (NotificationPreferences, []string, map[string]bool, error) {
	n := &d.notifications
	n.mu.Lock()
	defer n.mu.Unlock()
	if err := d.loadNotificationsLocked(); err != nil {
		return NotificationPreferences{}, nil, nil, err
	}
	var paneIDs []string
	mutedGuests := map[string]bool{}
	for k := range n.muted {
		if strings.HasPrefix(k, "guest:") {
			mutedGuests[k] = true
		} else {
			paneIDs = append(paneIDs, k)
		}
	}
	slices.Sort(paneIDs)
	return n.preferences, paneIDs, mutedGuests, nil
}

// openGram asks the frontend to switch to the Gram tab, retaining the request
// until the page acknowledges it (mirrors openAppUpdates).
func (d *Desk) openGram() {
	d.mobilePush.mu.Lock()
	d.mobilePush.pendingGram = true
	d.mobilePush.mu.Unlock()
	_ = GramOpen.Broadcast(true)
}

// PendingGram reports a Gram open request (from a mobile push tap) not yet shown.
func (d *Desk) PendingGram() bool {
	d.mobilePush.mu.Lock()
	defer d.mobilePush.mu.Unlock()
	return d.mobilePush.pendingGram
}

// GramOpened acknowledges that the page switched to the Gram tab.
func (d *Desk) GramOpened() {
	d.mobilePush.mu.Lock()
	d.mobilePush.pendingGram = false
	d.mobilePush.mu.Unlock()
}

// pushOpenPayload represents the notification data JSON received when the user
// taps an Android push notification.
type pushOpenPayload struct {
	ID          string `json:"id"`
	Type        string `json:"type"`
	Kind        string `json:"kind"`
	GramID      string `json:"gram_id"`
	PaneID      string `json:"pane_id"`
	WorkspaceID string `json:"workspace_id"`
	MachineID   string `json:"machine_id"`
	Session     string `json:"session"`
	GrantID     string `json:"grant_id"`
	HerdrGuest  any    `json:"herdr_guest"`
}

func (p pushOpenPayload) isGram() bool {
	t := strings.ToLower(strings.TrimSpace(p.Type))
	k := strings.ToLower(strings.TrimSpace(p.Kind))
	return p.GramID != "" || t == "gram" || k == "gram" || strings.HasPrefix(p.ID, "gram:")
}

func (p pushOpenPayload) guestGrantID() (string, bool) {
	if g := strings.TrimSpace(p.GrantID); g != "" {
		return g, true
	}
	switch v := p.HerdrGuest.(type) {
	case string:
		return strings.TrimSpace(v), true
	case bool:
		return "", v
	case map[string]any:
		for _, key := range []string{"grant_id", "grantId", "id"} {
			if s, ok := v[key].(string); ok && strings.TrimSpace(s) != "" {
				return strings.TrimSpace(s), true
			}
		}
		return "", true
	}
	return "", false
}

// handleMobilePushOpened routes a tapped mobile push notification into the
// appropriate agent, guest, or Gram view. Cold-start or ambiguous taps are
// retained in pendingTap and resolved once a matching connection/board arrives.
func (d *Desk) handleMobilePushOpened(data []byte) (AgentTarget, bool) {
	if len(data) == 0 {
		return AgentTarget{}, false
	}
	var p pushOpenPayload
	if err := json.Unmarshal(data, &p); err != nil {
		return AgentTarget{}, false
	}
	return d.routeMobilePushPayload(p, true)
}

func (d *Desk) routeMobilePushPayload(p pushOpenPayload, allowDefer bool) (AgentTarget, bool) {
	if p.ID != "" {
		if target, ok := notificationTarget(p.ID); ok {
			d.requestAgent(target)
			return target, true
		}
	}
	if p.isGram() {
		d.openGram()
		return AgentTarget{}, true
	}
	paneID := strings.TrimSpace(p.PaneID)
	grantID, isGuest := p.guestGrantID()
	if isGuest {
		if grantID == "" {
			d.mu.Lock()
			if d.link != nil && d.link.guest != nil {
				grantID = d.link.grantID
			}
			d.mu.Unlock()
		}
		if grantID == "" {
			if allowDefer {
				d.storePendingPushTap(p)
				return AgentTarget{}, true
			}
			return AgentTarget{}, false
		}
		if paneID == "" {
			return AgentTarget{}, false
		}
		target := AgentTarget{
			MachineID: "guest:" + grantID,
			Session:   sessionKey(strings.TrimSpace(p.Session)),
			PaneID:    paneID,
		}
		d.requestAgent(target)
		return target, true
	}
	if paneID == "" {
		return AgentTarget{}, false
	}
	machineID := strings.TrimSpace(p.MachineID)
	session := strings.TrimSpace(p.Session)
	if machineID != "" {
		target := AgentTarget{
			MachineID: machineID,
			Session:   sessionKey(session),
			PaneID:    paneID,
		}
		d.requestAgent(target)
		return target, true
	}

	// No explicit machine_id in payload (herdr agent push carries pane_id +
	// workspace_id): resolve only against an owner link whose board holds
	// paneID (or when the board hasn't listed yet on a single-host setup).
	// Never route onto a guest link or a different host whose board omits paneID.
	d.mu.Lock()
	var resolvedMachine, resolvedSession string
	if d.link != nil && d.link.guest == nil {
		hasBoard := d.link.agents != nil
		onBoard := slices.ContainsFunc(d.link.agents, func(a herdrapi.AgentInfo) bool { return a.PaneID == paneID })
		if onBoard {
			resolvedMachine = d.link.id
			resolvedSession = d.link.session
		} else if !hasBoard {
			// Connected but board not populated yet: defer until board arrives
			// unless allowDefer is false.
			resolvedMachine = ""
		}
	}
	d.mu.Unlock()

	if resolvedMachine == "" {
		if allowDefer {
			d.storePendingPushTap(p)
			return AgentTarget{}, true
		}
		return AgentTarget{}, false
	}
	if session == "" {
		session = resolvedSession
	}
	target := AgentTarget{
		MachineID: resolvedMachine,
		Session:   sessionKey(session),
		PaneID:    paneID,
	}
	d.requestAgent(target)
	return target, true
}

func (d *Desk) storePendingPushTap(p pushOpenPayload) {
	cp := p
	d.mobilePush.mu.Lock()
	d.mobilePush.pendingTap = &cp
	d.mobilePush.mu.Unlock()
}

// resolvePendingPushTap retries any deferred cold-start or cross-machine push
// tap once a board or guest link becomes available.
func (d *Desk) resolvePendingPushTap() {
	d.mobilePush.mu.Lock()
	pending := d.mobilePush.pendingTap
	d.mobilePush.mu.Unlock()
	if pending == nil {
		return
	}
	if _, ok := d.routeMobilePushPayload(*pending, false); ok {
		d.mobilePush.mu.Lock()
		if d.mobilePush.pendingTap == pending {
			d.mobilePush.pendingTap = nil
		}
		d.mobilePush.mu.Unlock()
	}
}

// unregisterOfflineGuestShare attempts a short best-effort unregister for a
// forgotten guest share that was not the active connection when forgotten.
func (d *Desk) unregisterOfflineGuestShare(grantID string, dial func(ctx context.Context) (*engine.Client, func(), error)) {
	targetID := "guest:" + grantID
	if !d.mobilePush.wasRegistered(targetID) {
		return
	}
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		ec, cleanup, err := dial(ctx)
		if err != nil {
			log.Printf("mobile push offline guest unregister (%s): %v", targetID, err)
			return
		}
		defer cleanup()
		d.unregisterMobilePush(ec, targetID)
	}()
}

// warnIfUnregisteredOffline logs when a removed disconnected owner machine
// still held a push registration that could not be cleared without reconnecting.
func (d *Desk) noteDisconnectedMachineRemoved(machineID string) {
	if !d.mobilePush.wasRegistered(machineID) {
		return
	}
	log.Printf("mobile push: removed disconnected machine %s; remote push registration could not be cleared while offline", machineID)
	d.mobilePush.clearRegistered(machineID)
}

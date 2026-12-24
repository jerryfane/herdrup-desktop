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
	"maps"
	"net/http"
	"os"
	"slices"
	"strings"
	"sync"
	"time"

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

const defaultPushRelayURL = "https://push.herdrup.app"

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
// push relay (push.herdrup.app) and syncs device registration over the active
// herdr owner or guest connection via notifications.register_device.
type mobilePush struct {
	mu           sync.Mutex
	enrollMu     sync.Mutex
	platform     string
	relayURL     string
	httpClient   *http.Client
	rawToken     string
	deviceToken  string
	capability   string
	lastError    string
	configured   bool
	activeClient *engine.Client
}

func (p *mobilePush) init(platform, relayURL string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.platform = platform
	p.relayURL = strings.TrimRight(relayURL, "/")
	if p.httpClient == nil {
		p.httpClient = &http.Client{Timeout: 15 * time.Second}
	}
}

func (p *mobilePush) setUnconfigured(reason string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.configured = false
	p.lastError = reason
}

// enrollRelay exchanges an FCM registration token for a sealed hpr1. capability
// on the existing HerdrUp push relay (POST <relay>/v1/enroll).
func (p *mobilePush) enrollRelay(ctx context.Context, fcmToken string) (string, error) {
	p.mu.Lock()
	relayURL := p.relayURL
	client := p.httpClient
	platform := p.platform
	p.mu.Unlock()

	if relayURL == "" {
		relayURL = defaultPushRelayURL
	}
	if client == nil {
		client = &http.Client{Timeout: 15 * time.Second}
	}
	if platform == "" {
		platform = "android"
	}

	payload, err := json.Marshal(struct {
		Kind     string `json:"kind"`
		Platform string `json:"platform"`
		Token    string `json:"token"`
	}{
		Kind:     "device",
		Platform: platform,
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
		d.mobilePush.mu.Lock()
		if d.mobilePush.rawToken == rawToken {
			d.mobilePush.lastError = err.Error()
		}
		d.mobilePush.mu.Unlock()
		return "", "", err
	}
	d.mobilePush.mu.Lock()
	if d.mobilePush.rawToken != rawToken {
		d.mobilePush.mu.Unlock()
		return "", "", nil
	}
	d.mobilePush.capability = capToken
	d.mobilePush.configured = true
	d.mobilePush.lastError = ""
	dt := d.mobilePush.deviceToken
	d.mobilePush.mu.Unlock()
	return dt, capToken, nil
}

// onToken records a new or rotated FCM token, enrolls it with the push relay,
// and syncs the registration onto the active herdr connection (owner or guest).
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

// activePushClient returns the *engine.Client for the active owner or guest
// connection, or nil when disconnected.
func (d *Desk) activePushClient() *engine.Client {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.link == nil {
		return nil
	}
	if d.link.guestClient != nil {
		return d.link.guestClient
	}
	if d.link.watch != nil {
		return d.link.watch.client
	}
	return nil
}

// syncMobilePush pushes the current Android device registration and preferences
// to the active herdr daemon (owner or guest) using notifications.register_device.
func (d *Desk) syncMobilePush(ctx context.Context) error {
	d.mobilePush.mu.Lock()
	rawToken := d.mobilePush.rawToken
	deviceToken := d.mobilePush.deviceToken
	capability := d.mobilePush.capability
	platform := d.mobilePush.platform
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
	if platform == "" {
		platform = "android"
	}
	ec := d.activePushClient()
	if ec == nil {
		return nil
	}
	prefs, muted, err := d.notificationSnapshot()
	if err != nil {
		return err
	}
	params := herdrapi.NotificationsRegisterDeviceParams{
		DeviceToken:      deviceToken,
		Platform:         platform,
		NotifyNeedsInput: prefs.NeedsInput,
		NotifyDies:       prefs.Dies,
		NotifyFinishes:   prefs.Finishes,
		NotifyGram:       prefs.Gram,
		MutedPanes:       muted,
		RelayCapability:  &capability,
	}
	callCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	if err := ec.NotificationsRegisterDevice(callCtx, params); err != nil {
		d.mobilePush.mu.Lock()
		d.mobilePush.lastError = err.Error()
		d.mobilePush.mu.Unlock()
		return err
	}
	d.mobilePush.mu.Lock()
	d.mobilePush.activeClient = ec
	d.mobilePush.lastError = ""
	d.mobilePush.mu.Unlock()
	return nil
}

// unregisterMobilePush removes this device's registration from ec before
// disconnecting. Best-effort with a short timeout.
func (d *Desk) unregisterMobilePush(ec *engine.Client) {
	if ec == nil {
		return
	}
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
		log.Printf("mobile push unregister: %v", err)
	}
}

func (d *Desk) syncMobilePushAsync() {
	go func() {
		if err := d.syncMobilePush(context.Background()); err != nil {
			log.Printf("mobile push sync: %v", err)
		}
	}()
}

// syncMobilePushIfNewClientAsync syncs mobile push registration only when the
// active engine client has changed (or has never been synced), avoiding repeat
// RPCs on periodic guest polls.
func (d *Desk) syncMobilePushIfNewClientAsync() {
	ec := d.activePushClient()
	if ec == nil {
		return
	}
	d.mobilePush.mu.Lock()
	alreadySynced := d.mobilePush.activeClient == ec && d.mobilePush.capability != ""
	hasToken := d.mobilePush.rawToken != ""
	d.mobilePush.mu.Unlock()
	if !hasToken || alreadySynced {
		return
	}
	d.syncMobilePushAsync()
}

// notificationSnapshot reads preferences and sorted muted pane IDs atomically.
func (d *Desk) notificationSnapshot() (NotificationPreferences, []string, error) {
	n := &d.notifications
	n.mu.Lock()
	defer n.mu.Unlock()
	if err := d.loadNotificationsLocked(); err != nil {
		return NotificationPreferences{}, nil, err
	}
	return n.preferences, slices.Sorted(maps.Keys(n.muted)), nil
}

// pushOpenPayload represents the notification data JSON received when the user
// taps an Android push notification.
type pushOpenPayload struct {
	PaneID      string `json:"pane_id"`
	WorkspaceID string `json:"workspace_id"`
	MachineID   string `json:"machine_id"`
	Session     string `json:"session"`
	ID          string `json:"id"`
}

// handleMobilePushOpened routes a tapped mobile push notification into the same
// agent activation path used by desktop notifications.
func (d *Desk) handleMobilePushOpened(data []byte) (AgentTarget, bool) {
	if len(data) == 0 {
		return AgentTarget{}, false
	}
	var p pushOpenPayload
	if err := json.Unmarshal(data, &p); err != nil {
		return AgentTarget{}, false
	}
	if p.ID != "" {
		if target, ok := notificationTarget(p.ID); ok {
			d.requestAgent(target)
			return target, true
		}
	}
	paneID := strings.TrimSpace(p.PaneID)
	if paneID == "" {
		return AgentTarget{}, false
	}
	machineID := strings.TrimSpace(p.MachineID)
	session := strings.TrimSpace(p.Session)
	if machineID == "" || session == "" {
		d.mu.Lock()
		if d.link != nil {
			if machineID == "" {
				machineID = d.link.id
			}
			if session == "" {
				session = d.link.session
			}
		}
		d.mu.Unlock()
	}
	if machineID == "" {
		return AgentTarget{}, false
	}
	target := AgentTarget{
		MachineID: machineID,
		Session:   sessionKey(session),
		PaneID:    paneID,
	}
	d.requestAgent(target)
	return target, true
}

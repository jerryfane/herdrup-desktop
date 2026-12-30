package main

import (
	"bytes"
	"cmp"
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

	"github.com/egoist/mygo"
	"github.com/jerryfane/herdrup-desktop/internal/bridge"
	"github.com/jerryfane/herdrup-desktop/internal/engine"
	"github.com/jerryfane/herdrup-desktop/internal/herdrapi"
)

// Public Firebase client identifiers for the Android app
// (com.jerryfane.herdrup / project herdrup-9eb83). These are non-secret
// client-side values (equivalent to google-services.json); FCM delivery
// credentials live exclusively on the PushRelay service. Override at dev/test
// time via HERDRUP_ANDROID_FIREBASE_* env vars or at build time via -ldflags.
const (
	defaultAndroidFirebaseProjectID = "herdrup-9eb83"
	defaultAndroidFirebaseAppID     = "1:541830934869:android:bf12ddbab8b9308f683fdc"
	defaultAndroidFirebaseAPIKey    = "AIzaSyA1Pf7kc1F0PSx-hsNaEfqKfM4dpLHYHDU"
	defaultAndroidFirebaseSenderID  = "541830934869"
	defaultPushRelayURL             = "https://push.herdrup.app"
	androidPushPlatform             = "android"
)

var (
	androidFirebaseProjectID string
	androidFirebaseAppID     string
	androidFirebaseAPIKey    string
	androidFirebaseSenderID  string
	androidPushRelayURL      = defaultPushRelayURL
)

// GramOpen asks the page to switch to the Gram tab (e.g. when the user taps a
// mobile Gram push notification). The payload is "owner" for owner Gram or
// "guest:<grantID>" for a shared guest Gram.
var GramOpen = mygo.NewEvent[string]("gram:open")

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
	pick := func(ld, env, def string) string {
		if v := strings.TrimSpace(os.Getenv(env)); v != "" {
			return v
		}
		if v := strings.TrimSpace(ld); v != "" {
			return v
		}
		return def
	}
	return androidFirebaseConfig{
		ProjectID: pick(androidFirebaseProjectID, "HERDRUP_ANDROID_FIREBASE_PROJECT_ID", defaultAndroidFirebaseProjectID),
		AppID:     pick(androidFirebaseAppID, "HERDRUP_ANDROID_FIREBASE_APP_ID", defaultAndroidFirebaseAppID),
		APIKey:    pick(androidFirebaseAPIKey, "HERDRUP_ANDROID_FIREBASE_API_KEY", defaultAndroidFirebaseAPIKey),
		SenderID:  pick(androidFirebaseSenderID, "HERDRUP_ANDROID_FIREBASE_SENDER_ID", defaultAndroidFirebaseSenderID),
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
	mu             sync.Mutex
	enrollMu       sync.Mutex
	syncMu         sync.Mutex
	originsWriteMu sync.Mutex
	relayURL       string
	httpClient     *http.Client
	rawToken       string
	deviceToken    string
	capability     string
	activeClient   *engine.Client
	syncRunning    bool
	syncDirty      bool
	// registeredTargets may send alerts to deviceToken: a machine by its profile (Machine.LocalID)
	// with its last address (machineID), a share as "guest:<grant>" with none. A removed machine
	// stays until its alerts are turned off; reconcileSaved finds it by address when added again.
	registeredTargets map[string]string
	// addressTargets: registeredTargets is from a build that kept every machine by its address.
	addressTargets bool
	// registrationsUnknown: a machine outside registeredTargets may still send alerts here, as an
	// earlier build registered without saving it.
	registrationsUnknown bool
	unregistered         map[*engine.Client]bool
	originToMachine      map[string]string
	originsPath          string
	originsLoaded        bool
	originsDirty         bool
	pendingTap           *pushOpenPayload
	pendingGram          string
	dialOfflineOwner     func(ctx context.Context, m Machine) (*engine.Client, func(), error)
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

// setOriginsPath names the push state file. hadMachines says machines were saved before this
// start: without a state file, an earlier build may have registered with any of them.
func (p *mobilePush) setOriginsPath(path string, hadMachines bool) {
	p.mu.Lock()
	p.originsPath = path
	p.originsLoaded = false
	p.registrationsUnknown = hadMachines
	p.mu.Unlock()
}

// pushTargetID names a saved owner machine among the registered push targets.
func pushTargetID(m Machine) string { return cmp.Or(m.LocalID, machineID(m)) }

type pushStateFile struct {
	Origins map[string]string `json:"origins,omitempty"`
	// Senders are registeredTargets; Registered is an earlier build's, by address.
	Senders     map[string]string `json:"senders,omitempty"`
	Registered  map[string]bool   `json:"registered,omitempty"`
	DeviceToken string            `json:"device_token,omitempty"`
	// RegistrationsKnown: Senders names every machine that may send alerts here.
	RegistrationsKnown bool `json:"registrations_known,omitempty"`
}

func (p *mobilePush) loadOriginsLocked() {
	if p.originsLoaded {
		return
	}
	p.originsLoaded = true
	if p.originsPath == "" {
		return
	}
	data, err := os.ReadFile(p.originsPath)
	if err != nil {
		return
	}
	var structured pushStateFile
	if err := json.Unmarshal(data, &structured); err == nil &&
		(structured.Origins != nil || structured.Senders != nil || structured.Registered != nil || structured.DeviceToken != "") {
		if len(structured.Origins) > 0 {
			if p.originToMachine == nil {
				p.originToMachine = map[string]string{}
			}
			for origin, mid := range structured.Origins {
				if _, exists := p.originToMachine[origin]; !exists && origin != "" && mid != "" {
					p.originToMachine[origin] = mid
				}
			}
		}
		senders := structured.Senders
		if len(structured.Registered) > 0 {
			senders, p.addressTargets = map[string]string{}, true
			for address, ok := range structured.Registered {
				if ok {
					senders[address] = address
				}
			}
		}
		if len(senders) > 0 {
			if p.registeredTargets == nil {
				p.registeredTargets = map[string]string{}
			}
			for targetID, address := range senders {
				if targetID != "" {
					if _, exists := p.registeredTargets[targetID]; !exists {
						p.registeredTargets[targetID] = address
					}
				}
			}
		}
		if p.deviceToken == "" && structured.DeviceToken != "" {
			p.deviceToken = structured.DeviceToken
		}
		p.registrationsUnknown = !structured.RegistrationsKnown
		return
	}
	p.registrationsUnknown = true
	var disk map[string]string
	if err := json.Unmarshal(data, &disk); err != nil {
		return
	}
	if p.originToMachine == nil {
		p.originToMachine = map[string]string{}
	}
	for origin, mid := range disk {
		if _, exists := p.originToMachine[origin]; !exists && origin != "" && mid != "" {
			p.originToMachine[origin] = mid
		}
	}
}

func (p *mobilePush) saveOrigins(path string) {
	if path == "" {
		return
	}
	p.originsWriteMu.Lock()
	defer p.originsWriteMu.Unlock()
	p.mu.Lock()
	origins := maps.Clone(p.originToMachine)
	registered := maps.Clone(p.registeredTargets)
	deviceToken := p.deviceToken
	unknown := p.registrationsUnknown
	p.mu.Unlock()
	data, err := json.Marshal(pushStateFile{
		Origins:            origins,
		Senders:            registered,
		DeviceToken:        deviceToken,
		RegistrationsKnown: !unknown,
	})
	if err != nil {
		log.Printf("mobile push origins marshal: %v", err)
		return
	}
	if err := writeFileAtomic(path, data); err != nil {
		log.Printf("mobile push origins save: %v", err)
		return
	}
	p.mu.Lock()
	// Clear dirty only if the in-memory state still matches what we persisted.
	if p.deviceToken == deviceToken && p.registrationsUnknown == unknown &&
		maps.Equal(p.originToMachine, origins) && maps.Equal(p.registeredTargets, registered) {
		p.originsDirty = false
	}
	p.mu.Unlock()
}

func (p *mobilePush) noteOriginMachine(machineID, originMachineID string) {
	machineID = strings.TrimSpace(machineID)
	originMachineID = strings.TrimSpace(originMachineID)
	if machineID == "" || originMachineID == "" {
		return
	}
	p.mu.Lock()
	p.loadOriginsLocked()
	if p.originToMachine == nil {
		p.originToMachine = map[string]string{}
	}
	if p.originToMachine[originMachineID] == machineID && !p.originsDirty {
		p.mu.Unlock()
		return
	}
	p.originToMachine[originMachineID] = machineID
	p.originsDirty = true
	path := p.originsPath
	p.mu.Unlock()
	p.saveOrigins(path)
}

func (p *mobilePush) machineForOrigin(originMachineID string) string {
	originMachineID = strings.TrimSpace(originMachineID)
	if originMachineID == "" {
		return ""
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	p.loadOriginsLocked()
	return p.originToMachine[originMachineID]
}

// markRegistered notes that targetID sends alerts here; address is a machine's, "" for a share.
func (p *mobilePush) markRegistered(targetID, address string) {
	if targetID == "" {
		return
	}
	p.mu.Lock()
	p.loadOriginsLocked()
	if p.registeredTargets == nil {
		p.registeredTargets = map[string]string{}
	}
	if known, ok := p.registeredTargets[targetID]; ok && known == address && !p.originsDirty {
		p.mu.Unlock()
		return
	}
	p.registeredTargets[targetID] = address
	p.originsDirty = true
	path := p.originsPath
	p.mu.Unlock()
	p.saveOrigins(path)
}

func (p *mobilePush) clearRegistered(targetID string) {
	if targetID == "" {
		return
	}
	p.mu.Lock()
	p.loadOriginsLocked()
	if _, ok := p.registeredTargets[targetID]; !ok && !p.originsDirty {
		p.mu.Unlock()
		return
	}
	delete(p.registeredTargets, targetID)
	p.originsDirty = true
	path := p.originsPath
	p.mu.Unlock()
	p.saveOrigins(path)
}

// reconcileSaved matches the registered machines with the saved ones, on every load of these: a
// saved profile takes its address as saved now, and an entry of no saved profile goes to the one
// at its address, as that machine was added again or an earlier build kept it by address. That
// build's other addresses are left over from edits.
func (p *mobilePush) reconcileSaved(saved []Machine) {
	p.mu.Lock()
	p.loadOriginsLocked()
	if len(p.registeredTargets) == 0 {
		p.mu.Unlock()
		return
	}
	addresses, profiles := map[string]string{}, map[string]string{}
	for _, m := range saved {
		id := pushTargetID(m)
		addresses[id], profiles[machineID(m)] = machineID(m), id
	}
	changed := p.addressTargets
	for id, address := range maps.Clone(p.registeredTargets) {
		if strings.HasPrefix(id, "guest:") {
			continue
		}
		if now, ok := addresses[id]; ok {
			if now != address {
				p.registeredTargets[id], changed = now, true
			}
		} else if profile, ok := profiles[address]; ok {
			delete(p.registeredTargets, id)
			p.registeredTargets[profile], changed = address, true
		} else if p.addressTargets {
			delete(p.registeredTargets, id)
		}
	}
	p.addressTargets = false
	if !changed {
		p.mu.Unlock()
		return
	}
	p.originsDirty = true
	path := p.originsPath
	p.mu.Unlock()
	p.saveOrigins(path)
}

// registeredOwners are the machines, saved or removed, that may send alerts here.
func (p *mobilePush) registeredOwners() []string {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.loadOriginsLocked()
	var ids []string
	for id := range p.registeredTargets {
		if !strings.HasPrefix(id, "guest:") {
			ids = append(ids, id)
		}
	}
	return ids
}

// mayBeRegistered also holds for a machine an earlier build may have registered without saving it.
func (p *mobilePush) mayBeRegistered(targetID string) bool {
	return p.wasRegistered(targetID) || !strings.HasPrefix(targetID, "guest:") && !p.allRegistrationsKnown()
}

func (p *mobilePush) allRegistrationsKnown() bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.loadOriginsLocked()
	return !p.registrationsUnknown
}

func (p *mobilePush) wasRegistered(targetID string) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.loadOriginsLocked()
	_, ok := p.registeredTargets[targetID]
	return ok
}

func (p *mobilePush) persistedDeviceToken() string {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.loadOriginsLocked()
	return p.deviceToken
}

// enrollRelay exchanges an FCM registration token for a sealed hpr1. capability
// on the existing HerdrUp push relay (POST <relay>/v1/enroll).
func (p *mobilePush) enrollRelay(ctx context.Context, fcmToken string) (string, error) {
	p.mu.Lock()
	relayURL := p.relayURL
	client := p.httpClient
	p.mu.Unlock()
	if relayURL == "" || client == nil {
		return "", errors.New("push relay not initialized")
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
	d.mobilePush.loadOriginsLocked()
	tokenChanged := false
	if d.mobilePush.rawToken != rawToken {
		d.mobilePush.rawToken = rawToken
		nextDeviceToken := androidDeviceTokenID(rawToken)
		if d.mobilePush.deviceToken != nextDeviceToken {
			if d.mobilePush.deviceToken != "" {
				// The registrations were for the old token, which reaches nobody any more.
				d.mobilePush.registeredTargets = nil
				d.mobilePush.registrationsUnknown = false
			}
			d.mobilePush.deviceToken = nextDeviceToken
			d.mobilePush.originsDirty = true
			tokenChanged = true
		}
		d.mobilePush.capability = ""
	}
	path := d.mobilePush.originsPath
	d.mobilePush.mu.Unlock()
	if tokenChanged {
		d.mobilePush.saveOrigins(path)
	}
	if _, _, err := d.ensureEnrolled(ctx, rawToken); err != nil {
		return err
	}
	return d.syncMobilePush(ctx)
}

type pushTarget struct {
	client       *engine.Client
	targetID     string
	address      string // a machine's machineID
	guestMuteKey string
}

// activePushTarget returns the active owner or guest engine client and its
// target identity, or a zero pushTarget when disconnected.
func (d *Desk) activePushTarget() pushTarget {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.link == nil || d.link.demo {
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
			targetID: cmp.Or(d.link.profile, d.link.id), // by address, reconcileSaved moves it
			address:  d.link.id,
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
	d.mobilePush.mu.Lock()
	alreadyUnregistered := d.mobilePush.unregistered[target.client]
	d.mobilePush.mu.Unlock()
	if alreadyUnregistered {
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
	// Record target.client as synced after unregister succeeds so 15 s guest polls
	// do not repeat unregister_device.
	if target.guestMuteKey != "" && mutedGuests[target.guestMuteKey] {
		if err := target.client.NotificationsUnregisterDevice(callCtx, herdrapi.NotificationsUnregisterDeviceParams{
			DeviceToken: deviceToken,
		}); err != nil {
			return err
		}
		d.mobilePush.mu.Lock()
		d.mobilePush.activeClient = target.client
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
	d.mobilePush.markRegistered(target.targetID, target.address)
	return nil
}

// unregisterMobilePush removes this device's registration from ec before
// disconnecting a forgotten machine or left share, serialized with syncMobilePush
// so an in-flight sync cannot re-register after removal. label names it to the user when its
// alerts could not be turned off. address is a machine's, "" for a share.
func (d *Desk) unregisterMobilePush(ec *engine.Client, targetID, address, label string) {
	if ec == nil {
		return
	}
	d.mobilePush.syncMu.Lock()
	defer d.mobilePush.syncMu.Unlock()

	d.mobilePush.mu.Lock()
	d.mobilePush.loadOriginsLocked()
	deviceToken := d.mobilePush.deviceToken
	if d.mobilePush.unregistered == nil {
		d.mobilePush.unregistered = map[*engine.Client]bool{}
	}
	d.mobilePush.unregistered[ec] = true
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
		d.reportPushStillRegistered(targetID, address, label, err)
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

// openGram asks the frontend to switch to the Gram tab ("owner" or
// "guest:<grantID>"), retaining the request until the page acknowledges it.
func (d *Desk) openGram(target string) {
	if target == "" {
		target = "owner"
	}
	d.mu.Lock()
	d.pendingAgent = nil
	d.mu.Unlock()
	d.mobilePush.mu.Lock()
	d.mobilePush.pendingGram = target
	d.mobilePush.mu.Unlock()
	_ = GramOpen.Broadcast(target)
}

// PendingGram reports a Gram open request (from a mobile push tap) not yet
// shown: "" when none, "owner" for owner Gram, or "guest:<grantID>".
func (d *Desk) PendingGram() string {
	d.mobilePush.mu.Lock()
	defer d.mobilePush.mu.Unlock()
	return d.mobilePush.pendingGram
}

// GramOpened acknowledges that the page switched to the Gram tab.
func (d *Desk) GramOpened() {
	d.mobilePush.mu.Lock()
	d.mobilePush.pendingGram = ""
	d.mobilePush.mu.Unlock()
}

// pushOpenPayload represents the notification data JSON received when the user
// taps an Android push notification. Values may be native JSON (tests / direct)
// or stringified (Android FCM data extras delivered by PushPlugin.kt).
type pushOpenPayload struct {
	ID         string `json:"id"`
	Type       string `json:"type"`
	Kind       string `json:"kind"`
	Gram       any    `json:"gram"`
	GramID     string `json:"gram_id"`
	PaneID     string `json:"pane_id"`
	MachineID  string `json:"machine_id"`
	Session    string `json:"session"`
	GrantID    string `json:"grant_id"`
	HerdrGuest any    `json:"herdr_guest"`
	HerdrAsk   any    `json:"herdr_ask"`
}

type guestPushRoute struct {
	HostID   string `json:"host_id"`
	GuestID  string `json:"guest_id"`
	GrantID  string `json:"grant_id"`
	Kind     string `json:"kind"`
	GramID   string `json:"gram_id"`
	FolderID string `json:"folder_id"`
	Target   string `json:"target"`
}

func jsonFlagTrue(v any) bool {
	switch x := v.(type) {
	case bool:
		return x
	case string:
		s := strings.ToLower(strings.TrimSpace(x))
		return s == "true" || s == "1"
	}
	return false
}

func (p pushOpenPayload) isOwnerGram() bool {
	if jsonFlagTrue(p.Gram) {
		return true
	}
	t := strings.ToLower(strings.TrimSpace(p.Type))
	k := strings.ToLower(strings.TrimSpace(p.Kind))
	return p.GramID != "" || t == "gram" || k == "gram" || strings.HasPrefix(p.ID, "gram:")
}

func (p pushOpenPayload) askMachineID() string {
	var raw map[string]any
	switch v := p.HerdrAsk.(type) {
	case map[string]any:
		raw = v
	case string:
		if strings.TrimSpace(v) != "" {
			_ = json.Unmarshal([]byte(v), &raw)
		}
	}
	if s, ok := raw["machine_id"].(string); ok {
		return strings.TrimSpace(s)
	}
	return ""
}

func (p pushOpenPayload) guestRoute() (guestPushRoute, bool) {
	var route guestPushRoute
	switch v := p.HerdrGuest.(type) {
	case nil:
		if g := strings.TrimSpace(p.GrantID); g != "" {
			return guestPushRoute{GrantID: g, Kind: strings.TrimSpace(p.Kind), Target: strings.TrimSpace(p.PaneID)}, true
		}
		return guestPushRoute{}, false
	case string:
		s := strings.TrimSpace(v)
		if s == "" {
			return guestPushRoute{}, false
		}
		if strings.HasPrefix(s, "{") {
			if err := json.Unmarshal([]byte(s), &route); err == nil {
				return route, true
			}
		}
		return guestPushRoute{GrantID: s}, true
	case map[string]any:
		if b, err := json.Marshal(v); err == nil && json.Unmarshal(b, &route) == nil {
			if route.GrantID == "" {
				for _, key := range []string{"grantId", "id"} {
					if s, ok := v[key].(string); ok && strings.TrimSpace(s) != "" {
						route.GrantID = strings.TrimSpace(s)
						break
					}
				}
			}
			return route, true
		}
	case bool:
		if v {
			return guestPushRoute{GrantID: strings.TrimSpace(p.GrantID)}, true
		}
	}
	return guestPushRoute{}, false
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
	d.clearPendingPushTap()
	return d.routeMobilePushPayload(p, true)
}

func (d *Desk) clearPendingPushTap() {
	d.mobilePush.mu.Lock()
	d.mobilePush.pendingTap = nil
	d.mobilePush.mu.Unlock()
}

func (d *Desk) resolveGuestPaneID(grantID, rawTarget string) (paneID string, hasBoard bool) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.link == nil || d.link.guest == nil || d.link.grantID != grantID || len(d.link.agents) == 0 {
		return "", false
	}
	if rawTarget == "" {
		if len(d.link.agents) == 1 {
			return d.link.agents[0].PaneID, true
		}
		return "", true
	}
	for _, a := range d.link.agents {
		if a.PaneID == rawTarget || (a.TerminalID != "" && a.TerminalID == rawTarget) {
			return a.PaneID, true
		}
	}
	return "", true
}

func (d *Desk) resolveGuestGrant(route guestPushRoute) (grantID, agentTarget string) {
	hostID := strings.TrimSpace(route.HostID)
	guestID := strings.TrimSpace(route.GuestID)
	if hostID != "" && guestID != "" {
		grantID = hostID + "/" + guestID
	} else if g := strings.TrimSpace(route.GrantID); g != "" {
		grantID = g
	}
	if d.guestStore != nil {
		if shares, err := d.guestStore.List(); err == nil {
			for _, a := range shares {
				if (grantID != "" && a.ID() == grantID) ||
					(hostID != "" && guestID != "" && a.Endpoint.HostID == hostID && a.GuestID == guestID) ||
					(grantID == "" && guestID != "" && a.GuestID == guestID) {
					return a.ID(), strings.TrimSpace(a.AgentTarget)
				}
			}
		}
	}
	return grantID, ""
}

func (d *Desk) resolveOwnerMachineID(id string) (string, bool) {
	id = strings.TrimSpace(id)
	if id == "" {
		return "", false
	}
	d.storeMu.Lock()
	st, err := d.load()
	d.storeMu.Unlock()
	if mapped := d.mobilePush.machineForOrigin(id); mapped != "" {
		if err != nil || st.find(mapped) >= 0 {
			return mapped, true
		}
	}
	if err == nil {
		for _, m := range st.Machines {
			mid := machineID(m)
			if mid == id || (m.SyncID != "" && m.SyncID == id) || (m.LocalID != "" && m.LocalID == id) {
				return mid, true
			}
		}
	}
	d.mu.Lock()
	activeMatch := d.link != nil && d.link.guest == nil && !d.link.demo && d.link.id == id
	d.mu.Unlock()
	if activeMatch {
		return id, true
	}
	return "", false
}

func (d *Desk) registeredSavedOwnerMachines() []Machine {
	d.storeMu.Lock()
	st, err := d.load()
	d.storeMu.Unlock()
	if err != nil {
		return nil
	}
	var out []Machine
	for _, m := range st.Machines {
		if d.mobilePush.wasRegistered(pushTargetID(m)) {
			out = append(out, m)
		}
	}
	return out
}

func (d *Desk) savedOwnerMachineCount() int {
	d.storeMu.Lock()
	st, err := d.load()
	d.storeMu.Unlock()
	if err != nil {
		return 0
	}
	return len(st.Machines)
}

func (d *Desk) singleSavedOwnerMachine() (Machine, bool) {
	d.storeMu.Lock()
	st, err := d.load()
	d.storeMu.Unlock()
	if err != nil || len(st.Machines) != 1 {
		return Machine{}, false
	}
	return st.Machines[0], true
}

func (d *Desk) routeMobilePushPayload(p pushOpenPayload, allowDefer bool) (AgentTarget, bool) {
	if p.ID != "" {
		if target, ok := notificationTarget(p.ID); ok {
			d.requestAgent(target)
			return target, true
		}
	}
	if route, isGuest := p.guestRoute(); isGuest {
		grantID, savedTarget := d.resolveGuestGrant(route)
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
		if strings.EqualFold(strings.TrimSpace(route.Kind), "gram") || strings.TrimSpace(route.GramID) != "" {
			d.openGram("guest:" + grantID)
			return AgentTarget{}, true
		}
		rawTarget := strings.TrimSpace(route.Target)
		if rawTarget == "" {
			rawTarget = strings.TrimSpace(p.PaneID)
		}
		if rawTarget == "" {
			rawTarget = savedTarget
		}
		if paneID, hasBoard := d.resolveGuestPaneID(grantID, rawTarget); paneID != "" {
			target := AgentTarget{
				MachineID: "guest:" + grantID,
				Session:   sessionKey(strings.TrimSpace(p.Session)),
				PaneID:    paneID,
			}
			d.requestAgent(target)
			return target, true
		} else if hasBoard {
			if allowDefer {
				d.storePendingPushTap(p)
				return AgentTarget{}, true
			}
			return AgentTarget{}, false
		}
		if !allowDefer {
			return AgentTarget{}, false
		}
		// Guest board is not loaded yet: hold the tap so resolvePendingPushTap
		// translates terminal_id -> pane_id once the guest board arrives. When
		// a raw target is known, also request the guest connection immediately
		// so ActivateAgent switches to the share.
		d.storePendingPushTap(p)
		if rawTarget == "" {
			return AgentTarget{}, true
		}
		target := AgentTarget{
			MachineID: "guest:" + grantID,
			Session:   sessionKey(strings.TrimSpace(p.Session)),
			PaneID:    rawTarget,
		}
		d.requestAgent(target)
		return target, true
	}
	if p.isOwnerGram() {
		d.openGram("owner")
		return AgentTarget{}, true
	}
	paneID := strings.TrimSpace(p.PaneID)
	if paneID == "" {
		return AgentTarget{}, false
	}
	reqMachineID := strings.TrimSpace(p.MachineID)
	if reqMachineID == "" {
		reqMachineID = p.askMachineID()
	}
	session := strings.TrimSpace(p.Session)
	if reqMachineID != "" {
		if resolved, ok := d.resolveOwnerMachineID(reqMachineID); ok {
			target := AgentTarget{
				MachineID: resolved,
				Session:   sessionKey(session),
				PaneID:    paneID,
			}
			d.requestAgent(target)
			return target, true
		}
		if allowDefer {
			d.storePendingPushTap(p)
			return AgentTarget{}, true
		}
		return AgentTarget{}, false
	}

	// No explicit machine_id in payload (legacy herdr agent push carries only
	// pane_id): never guess across multiple hosts that could have sent the
	// alert. When exactly one saved owner machine holds a push registration,
	// that machine is unambiguous even if other unregistered machines are saved.
	registered := d.registeredSavedOwnerMachines()
	if len(d.mobilePush.registeredOwners()) > len(registered) {
		return AgentTarget{}, false // a removed machine may have sent it
	}
	if len(registered) == 1 && (d.savedOwnerMachineCount() == 1 || d.mobilePush.allRegistrationsKnown()) {
		sole := registered[0]
		soleID := machineID(sole)
		d.mu.Lock()
		connectedSole := d.link != nil && d.link.guest == nil && !d.link.demo && d.link.id == soleID
		soleHasPane := connectedSole && slices.ContainsFunc(d.link.agents, func(a herdrapi.AgentInfo) bool { return a.PaneID == paneID })
		soleSession := sole.Session
		if connectedSole && d.link.session != "" {
			soleSession = d.link.session
		}
		d.mu.Unlock()
		if connectedSole && !soleHasPane {
			if allowDefer {
				d.storePendingPushTap(p)
				return AgentTarget{}, true
			}
			return AgentTarget{}, false
		}
		if session == "" {
			session = soleSession
		}
		target := AgentTarget{
			MachineID: soleID,
			Session:   sessionKey(session),
			PaneID:    paneID,
		}
		d.requestAgent(target)
		return target, true
	}
	if len(registered) > 1 || d.savedOwnerMachineCount() > 1 {
		return AgentTarget{}, false
	}
	d.mu.Lock()
	var resolvedMachine, resolvedSession string
	hasActiveLink := d.link != nil
	if d.link != nil && d.link.guest == nil && !d.link.demo &&
		slices.ContainsFunc(d.link.agents, func(a herdrapi.AgentInfo) bool { return a.PaneID == paneID }) {
		resolvedMachine = d.link.id
		resolvedSession = d.link.session
	}
	d.mu.Unlock()

	if resolvedMachine == "" && !hasActiveLink {
		// Cold start with a single saved owner machine: a pane_id-only push is
		// unambiguous, so resolve directly to that machine and let ActivateAgent
		// connect (key host) or prompt for its password (password host).
		if m, ok := d.singleSavedOwnerMachine(); ok {
			resolvedMachine = machineID(m)
			resolvedSession = m.Session
		}
	}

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

// PushStillRegistered names a removed machine or share that may keep sending alerts here.
type PushStillRegistered struct {
	Label string `json:"label"`
}

// PushStillRegisteredEvent is a notice of its own: removing the machine also changes the
// connection's state, which would replace a message kept there.
var PushStillRegisteredEvent = mygo.NewEvent[PushStillRegistered]("push:still-registered")

func (d *Desk) reportPushStillRegistered(targetID, address, label string, reason error) {
	log.Printf("mobile push: turning off alerts of removed %s: %v", targetID, reason)
	if !d.mobilePush.mayBeRegistered(targetID) {
		return // it never sent alerts here, as a herdr without them, or no longer does
	}
	if address == "" {
		d.mobilePush.clearRegistered(targetID) // a share's alerts name the share
	} else {
		d.mobilePush.markRegistered(targetID, address)
	}
	d.publishPushStillRegistered(PushStillRegistered{Label: label})
}

// unregisterOfflineGuestShare attempts a short best-effort unregister for a
// forgotten guest share that was not the active connection when forgotten.
func (d *Desk) unregisterOfflineGuestShare(grantID, label string, dial func(ctx context.Context) (*engine.Client, func(), error)) {
	targetID := "guest:" + grantID
	if !d.mobilePush.wasRegistered(targetID) {
		return
	}
	if d.mobilePush.persistedDeviceToken() == "" {
		d.mobilePush.clearRegistered(targetID)
		return
	}
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		ec, cleanup, err := dial(ctx)
		if err != nil {
			d.reportPushStillRegistered(targetID, "", label, err)
			return
		}
		defer cleanup()
		d.unregisterMobilePush(ec, targetID, "", label)
	}()
}

// unregisterOfflineOwnerMachine attempts a short best-effort SSH dial to
// unregister this device when a disconnected saved owner machine is removed.
// Password-only machines cannot be dialed unattended and surface a visible
// notice so the user knows alerts could not be turned off automatically.
func (d *Desk) unregisterOfflineOwnerMachine(m Machine) {
	address := machineID(m)
	targetID := pushTargetID(m)
	if !d.mobilePush.mayBeRegistered(targetID) {
		return
	}
	hasToken := d.mobilePush.persistedDeviceToken() != ""
	d.mobilePush.mu.Lock()
	dial := d.mobilePush.dialOfflineOwner
	d.mobilePush.mu.Unlock()
	if !hasToken {
		d.mobilePush.clearRegistered(targetID)
		return
	}
	label := pushMachineLabel(m)
	if dial == nil {
		if m.KeyPath == "" {
			d.reportPushStillRegistered(targetID, address, label, errors.New("password-only host cannot be reached unattended"))
			return
		}
		dial = d.dialOwnerForUnregister
	}
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
		defer cancel()
		ec, cleanup, err := dial(ctx, m)
		if err != nil {
			d.reportPushStillRegistered(targetID, address, label, err)
			return
		}
		defer cleanup()
		d.unregisterMobilePush(ec, targetID, address, label)
	}()
}

func pushMachineLabel(m Machine) string {
	if m.Nickname != "" {
		return m.Nickname
	}
	return m.Host
}

func (d *Desk) dialOwnerForUnregister(ctx context.Context, m Machine) (*engine.Client, func(), error) {
	keyPEM, err := os.ReadFile(m.KeyPath)
	if err != nil {
		return nil, nil, err
	}
	c, err := dialWithPinFallback(ctx, bridge.Config{
		Host: m.Host, Port: m.Port, User: m.User, Session: m.Session,
		KeyPEM: keyPEM, Pins: d.pinsFor(m), HostKeyAlgorithms: bridge.HostKeyAlgorithms(m.Paired, m.HostKeyType),
	})
	if err != nil {
		return nil, nil, err
	}
	view, err := c.ForSession(m.Session)
	if err != nil {
		_ = c.Close()
		return nil, nil, err
	}
	return engine.New(engine.Bridge(view)), func() { _ = c.Close() }, nil
}

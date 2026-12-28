package main

import (
	"bytes"
	"context"
	"encoding/json"
	"log"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"

	"github.com/jerryfane/herdrup-desktop/internal/account"
)

// voiceWorker is a fake service offering the voice settings sync.
func voiceWorker(t *testing.T) (*syncWorker, *httptest.Server) {
	t.Helper()
	w := &syncWorker{items: map[string]account.Item{}, features: []string{account.VoiceSettingsFeature}}
	srv := httptest.NewServer(http.HandlerFunc(w.serve))
	t.Cleanup(srv.Close)
	quietSync(t)
	return w, srv
}

func syncVoice(t *testing.T, d *Desk) {
	t.Helper()
	if err := d.SyncMachines(context.Background()); err != nil {
		t.Fatal(err)
	}
}

// setVoice sets the voice settings given (engine, model, dictionary; ""
// leaves one as it is) as the settings page does.
func setVoice(t *testing.T, d *Desk, engine, model, dictionary string) {
	t.Helper()
	err := d.editVoicePrefs(func(p *voicePrefs) bool {
		for v, field := range map[string]**string{engine: &p.Engine, model: &p.Model, dictionary: &p.Dictionary} {
			if v != "" {
				*field = &v
			}
		}
		return true
	})
	if err != nil {
		t.Fatal(err)
	}
}

func voiceSet(t *testing.T, d *Desk) map[string]string {
	t.Helper()
	p, err := d.readVoicePrefs()
	if err != nil {
		t.Fatal(err)
	}
	return p.synced()
}

// settingValues is the account's live settings, key to value.
func settingValues(t *testing.T, w *syncWorker) map[string]string {
	t.Helper()
	out := map[string]string{}
	for id, it := range w.live() {
		if it.Collection != "settings" {
			continue
		}
		var b struct{ Value any }
		if err := json.Unmarshal(it.Body, &b); err != nil {
			t.Fatal(err)
		}
		raw, _ := json.Marshal(b.Value)
		out[id] = strings.Trim(string(raw), `"`)
	}
	return out
}

func sameSettings(t *testing.T, what string, got, want map[string]string) {
	t.Helper()
	if len(got) != len(want) {
		t.Fatalf("%s = %v, want %v", what, got, want)
	}
	for k, v := range want {
		if got[k] != v {
			t.Fatalf("%s = %v, want %v", what, got, want)
		}
	}
}

// The iPhone's voice settings reach this desktop and are told to the app;
// the account's other settings (the iPhone's own) are left as they are.
func TestVoiceSettingsPullApplies(t *testing.T) {
	w, srv := voiceWorker(t)
	w.seedSetting("voice.engine", "openrouter")
	w.seedSetting("voice.openRouterModel", "openai/gpt-4o-transcribe")
	w.seedSetting("voice.dictionary", "Herdr\nGhostty")
	w.seedSetting("ui.theme", "dark")
	w.seedSetting("notify.blocked", true)
	before := w.live()
	published := 0
	previous := publishVoiceSettings
	publishVoiceSettings = func(*Desk) { published++ }
	t.Cleanup(func() { publishVoiceSettings = previous })

	mac := device(t, srv)
	syncVoice(t, mac)
	sameSettings(t, "voice.json", voiceSet(t, mac), map[string]string{
		"voice.engine": "openrouter", "voice.openRouterModel": "openai/gpt-4o-transcribe", "voice.dictionary": "Herdr\nGhostty"})
	if published == 0 {
		t.Fatal("pulled voice settings were not told to the app")
	}
	if w.settingPushes != 0 {
		t.Fatalf("pulling pushed %d settings", w.settingPushes)
	}
	for id, it := range w.live() {
		if before[id].Rev != it.Rev {
			t.Fatalf("setting %s was written (rev %d -> %d)", id, before[id].Rev, it.Rev)
		}
	}
	published = 0
	syncVoice(t, mac)
	if published != 0 || w.settingPushes != 0 {
		t.Fatalf("a quiet round published %d times and pushed %d settings", published, w.settingPushes)
	}
}

// A setting the account deletes goes back to its default here; one the
// account never held stays as it was set here.
func TestVoiceSettingsTombstoneResets(t *testing.T) {
	w, srv := voiceWorker(t)
	w.seedSetting("voice.engine", "openrouter")
	w.seedSetting("voice.dictionary", "Herdr")
	mac := device(t, srv)
	syncVoice(t, mac)

	w.mu.Lock()
	w.tombstone("voice.engine")
	w.mu.Unlock()
	syncVoice(t, mac)
	sameSettings(t, "voice.json", voiceSet(t, mac), map[string]string{"voice.dictionary": "Herdr"})
	if p, _ := mac.readVoicePrefs(); p.Engine != nil {
		t.Fatalf("engine = %q, want the default (unset)", *p.Engine)
	}
}

// Only a setting chosen here goes to the account: a fresh device leaves
// the others to the account, and a change made here is pushed once.
func TestVoiceSettingsPushOnlySetKeys(t *testing.T) {
	w, srv := voiceWorker(t)
	mac := device(t, srv)
	syncVoice(t, mac)
	if w.settingPushes != 0 || len(settingValues(t, w)) != 0 {
		t.Fatalf("unset settings were pushed: %v", settingValues(t, w))
	}

	setVoice(t, mac, "", "", "Herdr")
	syncVoice(t, mac)
	sameSettings(t, "account", settingValues(t, w), map[string]string{"voice.dictionary": "Herdr"})
	pushes := w.settingPushes
	syncVoice(t, mac)
	if w.settingPushes != pushes {
		t.Fatalf("an agreed setting was pushed again (%d pushes)", w.settingPushes)
	}

	// The other device takes it, pushing nothing of its own.
	linux := device(t, srv)
	syncVoice(t, linux)
	sameSettings(t, "other device", voiceSet(t, linux), map[string]string{"voice.dictionary": "Herdr"})
	if w.settingPushes != pushes {
		t.Fatalf("the other device pushed settings (%d pushes)", w.settingPushes)
	}
}

// An edit made here wins over one the account took after this device's
// pull: the service turns the push down, and it goes again on the newer copy.
func TestVoiceSettingsLocalEditWinsConflict(t *testing.T) {
	w, srv := voiceWorker(t)
	w.seedSetting("voice.engine", "on_device")
	mac := device(t, srv)
	syncVoice(t, mac)

	setVoice(t, mac, "openrouter", "", "")
	w.mu.Lock()
	w.onPush = func() { w.seedSettingLocked("voice.engine", "on_device") }
	w.mu.Unlock()
	syncVoice(t, mac)
	sameSettings(t, "account", settingValues(t, w), map[string]string{"voice.engine": "openrouter"})
	sameSettings(t, "voice.json", voiceSet(t, mac), map[string]string{"voice.engine": "openrouter"})
	if w.settingPushes < 2 {
		t.Fatalf("the turned-down push was not sent again (%d pushes)", w.settingPushes)
	}
}

// A push that lands but whose answer never arrives leaves nothing agreed:
// the value from before it, switched back to, is this device's choice and
// goes to the account. The same when that value was agreed with the
// account signed in before (retained).
func TestVoiceSettingSwitchedBackAfterUnansweredPushKept(t *testing.T) {
	for name, retained := range map[string]bool{"baseline": false, "retained": true} {
		t.Run(name, func(t *testing.T) {
			w, srv := voiceWorker(t)
			w.seedSetting("voice.engine", "on_device")
			mac := device(t, srv)
			syncVoice(t, mac)
			if retained {
				w, srv = voiceWorker(t)
				w.account = "acct-2"
				signInTo(mac, srv, "acct-2")
				syncVoice(t, mac)
			}

			setVoice(t, mac, "openrouter", "", "")
			w.mu.Lock()
			w.losePush = true
			w.mu.Unlock()
			if err := mac.SyncMachines(context.Background()); err == nil {
				t.Fatal("the round whose push got no answer finished well")
			}
			sameSettings(t, "account after the push", settingValues(t, w), map[string]string{"voice.engine": "openrouter"})

			setVoice(t, mac, "on_device", "", "")
			syncVoice(t, mac)
			want := map[string]string{"voice.engine": "on_device"}
			sameSettings(t, "voice.json", voiceSet(t, mac), want)
			sameSettings(t, "account", settingValues(t, w), want)
		})
	}
}

// #1420: a given-up push still lands after a sync that saw the values from
// before it on both sides. The engine it wrote is this device's own old
// choice, so the one switched back to stays and goes to the account; the
// dictionary another device wrote first (the push is turned down for it) is
// that device's newer value, and is taken.
func TestVoiceSettingSwitchedBackSurvivesALateLanding(t *testing.T) {
	w, srv := voiceWorker(t)
	w.seedSetting("voice.engine", "on_device")
	w.seedSetting("voice.dictionary", "agreed")
	mac := device(t, srv)
	syncVoice(t, mac)

	setVoice(t, mac, "openrouter", "", "edited")
	syncGivingUpTheUpload(t, w, mac)
	setVoice(t, mac, "on_device", "", "agreed")
	syncVoice(t, mac)
	sameSettings(t, "account before the push lands", settingValues(t, w), map[string]string{"voice.engine": "on_device", "voice.dictionary": "agreed"})

	w.seedSetting("voice.dictionary", "from another device")
	w.landHeld()
	sameSettings(t, "account after the push landed", settingValues(t, w), map[string]string{"voice.engine": "openrouter", "voice.dictionary": "from another device"})
	syncVoice(t, mac)
	want := map[string]string{"voice.engine": "on_device", "voice.dictionary": "from another device"}
	sameSettings(t, "voice.json", voiceSet(t, mac), want)
	sameSettings(t, "account", settingValues(t, w), want)
}

// #1421: the app ends while its push is being answered, and starts again
// from the files as they were then. The push landed, and the value switched
// back to before the first sync is this device's choice.
func TestVoiceSettingSwitchedBackAfterTheAppEndedMidPushKept(t *testing.T) {
	w, srv := voiceWorker(t)
	w.seedSetting("voice.engine", "on_device")
	mac := device(t, srv)
	syncVoice(t, mac)

	setVoice(t, mac, "openrouter", "", "")
	midPush := t.TempDir()
	var copyErr error
	w.mu.Lock()
	w.onPush = func() { copyErr = os.CopyFS(midPush, os.DirFS(mac.dir)) }
	w.mu.Unlock()
	syncVoice(t, mac)
	if copyErr != nil {
		t.Fatal(copyErr)
	}
	sameSettings(t, "account after the push", settingValues(t, w), map[string]string{"voice.engine": "openrouter"})

	again := restartDevice(t, newDesk(midPush), srv)
	setVoice(t, again, "on_device", "", "")
	syncVoice(t, again)
	want := map[string]string{"voice.engine": "on_device"}
	sameSettings(t, "voice.json", voiceSet(t, again), want)
	sameSettings(t, "account", settingValues(t, w), want)
}

// A push the service refused wrote nothing: the value agreed before it,
// switched back to, is no edit, and another device's newer one is taken.
func TestVoiceSettingSwitchedBackAfterRefusedPushTakesNewer(t *testing.T) {
	w, srv := voiceWorker(t)
	w.seedSetting("voice.dictionary", "agreed")
	mac := device(t, srv)
	syncVoice(t, mac)

	setVoice(t, mac, "", "", "edited")
	w.mu.Lock()
	w.breakNextRefusal = http.StatusTooManyRequests
	w.mu.Unlock()
	if err := mac.SyncMachines(context.Background()); err == nil {
		t.Fatal("the round whose push was refused finished well")
	}
	setVoice(t, mac, "", "", "agreed")
	w.seedSetting("voice.dictionary", "from another device")
	syncVoice(t, mac)
	want := map[string]string{"voice.dictionary": "from another device"}
	sameSettings(t, "voice.json", voiceSet(t, mac), want)
	sameSettings(t, "account", settingValues(t, w), want)
}

// #1458: as above, but the state write that would record the refusal fails
// and the app is opened again: what was agreed before the push is still
// known, and the other device's newer value is taken.
func TestVoiceSettingRefusalWhoseWriteFailedOutlivesARestart(t *testing.T) {
	w, srv := voiceWorker(t)
	w.seedSetting("voice.dictionary", "agreed")
	transport := &cancelOn{base: srv.Client().Transport, method: http.MethodPost, nth: 1}
	mac := deviceVia(t, srv, transport)
	syncVoice(t, mac)

	setVoice(t, mac, "", "", "edited")
	w.mu.Lock()
	w.rateLimit, w.windowPosts = 1, 1
	w.mu.Unlock()
	blocked := mac.syncStatePath() + ".tmp"
	transport.mu.Lock()
	transport.cancel = func() {} // the round goes on
	transport.then = func() { _ = os.Mkdir(blocked, 0o700) }
	transport.mu.Unlock()
	if err := mac.SyncMachines(context.Background()); err == nil {
		t.Fatal("a round whose answer couldn't be written reported success")
	}
	if err := os.Remove(blocked); err != nil {
		t.Fatal(err)
	}
	w.mu.Lock()
	w.rateLimit = 0
	w.mu.Unlock()

	reopened := reopen(t, srv, mac)
	setVoice(t, reopened, "", "", "agreed")
	w.seedSetting("voice.dictionary", "from another device")
	syncVoice(t, reopened)
	want := map[string]string{"voice.dictionary": "from another device"}
	sameSettings(t, "voice.json", voiceSet(t, reopened), want)
	sameSettings(t, "account", settingValues(t, w), want)
}

// Without voice_settings in /v1/health, no setting goes either way.
func TestVoiceSettingsFeatureOff(t *testing.T) {
	w, srv := voiceWorker(t)
	w.features = nil
	w.seedSetting("voice.engine", "openrouter")
	mac := device(t, srv)
	setVoice(t, mac, "", "", "Herdr")
	syncVoice(t, mac)
	if w.settingPushes != 0 {
		t.Fatalf("pushed %d settings with the feature off", w.settingPushes)
	}
	sameSettings(t, "voice.json", voiceSet(t, mac), map[string]string{"voice.dictionary": "Herdr"})

	// Turned on later, the account's values come in and the edit goes out.
	w.mu.Lock()
	w.features = []string{account.VoiceSettingsFeature}
	w.mu.Unlock()
	syncVoice(t, mac)
	want := map[string]string{"voice.engine": "openrouter", "voice.dictionary": "Herdr"}
	sameSettings(t, "voice.json", voiceSet(t, mac), want)
	sameSettings(t, "account", settingValues(t, w), want)
}

// A value that looks like an OpenRouter key never leaves this device (and
// never shows in the log); the other settings still go.
func TestVoiceSettingsRefuseOpenRouterKey(t *testing.T) {
	w, srv := voiceWorker(t)
	var logged bytes.Buffer
	log.SetOutput(&logged)
	t.Cleanup(func() { log.SetOutput(os.Stderr) })
	mac := device(t, srv)
	secret := "sk-or-v1-" + strings.Repeat("0123456789abcdef", 4)
	setVoice(t, mac, "openrouter", "", "Herdr "+secret)
	syncVoice(t, mac)
	sameSettings(t, "account", settingValues(t, w), map[string]string{"voice.engine": "openrouter"})
	if strings.Contains(logged.String(), secret) {
		t.Fatal("the key was logged")
	}
	if !strings.Contains(logged.String(), "voice.dictionary") {
		t.Fatalf("the refusal was not logged: %q", logged.String())
	}
	if got := voiceSet(t, mac)["voice.dictionary"]; got != "Herdr "+secret {
		t.Fatalf("local dictionary = %q, want it kept", got)
	}
}

// Signing in to another account keeps voice.json: a value agreed with the
// first account is not pushed to the second, which wins it; a value the
// second account deleted goes back to its default.
func TestVoiceSettingsAccountSwitchKeepsRetained(t *testing.T) {
	w, srv := voiceWorker(t)
	w.seedSetting("voice.engine", "openrouter")
	w.seedSetting("voice.dictionary", "Herdr")
	mac := device(t, srv)
	syncVoice(t, mac)

	w2, srv2 := voiceWorker(t)
	w2.account = "acct-2"
	w2.seedSetting("voice.engine", "on_device")
	w2.seedSetting("voice.dictionary", "gone")
	w2.mu.Lock()
	w2.tombstone("voice.dictionary")
	w2.mu.Unlock()
	signInTo(mac, srv2, "acct-2")
	syncVoice(t, mac)
	if w2.settingPushes != 0 {
		t.Fatalf("the first account's settings were pushed to the second: %v", settingValues(t, w2))
	}
	sameSettings(t, "voice.json", voiceSet(t, mac), map[string]string{"voice.engine": "on_device"})
}

package main

// Voice preferences (Settings, Voice), kept like the iPhone's
// (herdrup VoiceKeyStore.swift, VoiceTranscription.swift): the engine, the
// OpenRouter model and the personal dictionary. They sync through the
// HerdrUp account's settings collection under the same keys as the iPhone
// (voiceSettingEngine, ...). The OpenRouter API key is never kept here: it is
// a secret of the OS credential store (voice_key_secret.go), which the
// account service refuses on purpose.

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/jerryfane/herdrup-desktop/internal/account"
)

// The engines, as the iPhone and the account service spell them.
const (
	voiceEngineOnDevice   = "on_device"
	voiceEngineOpenRouter = "openrouter"
)

// defaultOpenRouterModel is the iPhone's default model.
const defaultOpenRouterModel = "google/gemini-3.5-flash-lite"

// Listen-to-replies defaults (matching iOS ReplySpeechVoice / ReplySpeechSpeed).
const (
	defaultListenVoice = "af_heart"
	defaultListenSpeed = 1.0
)

// listenVoices are the curated Kokoro voices offered through OpenRouter.
var listenVoices = map[string]bool{
	"af_heart":    true,
	"af_bella":    true,
	"af_nicole":   true,
	"af_sarah":    true,
	"af_nova":     true,
	"af_sky":      true,
	"am_michael":  true,
	"am_adam":     true,
	"am_onyx":     true,
	"am_echo":     true,
	"am_eric":     true,
	"am_liam":     true,
	"bf_emma":     true,
	"bf_isabella": true,
	"bf_alice":    true,
	"bf_lily":     true,
	"bm_daniel":   true,
}

var listenSpeedChoices = []float64{1.0, 1.25, 1.5}

func resolvedListenVoice(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if listenVoices[trimmed] {
		return trimmed
	}
	return defaultListenVoice
}

func resolvedListenSpeed(raw float64) float64 {
	for _, c := range listenSpeedChoices {
		diff := c - raw
		if diff < 0 {
			diff = -diff
		}
		if diff < 0.01 {
			return c
		}
	}
	return defaultListenSpeed
}

// The account settings keys of the voice preferences.
const (
	voiceSettingEngine     = account.SettingVoiceEngine
	voiceSettingModel      = account.SettingVoiceModel
	voiceSettingDictionary = account.SettingVoiceDictionary
)

// voicePrefs is voice.json. A nil field was never set on this computer, so a
// signed-in computer adopts the account's value instead of pushing a default.
type voicePrefs struct {
	Engine        *string  `json:"engine,omitempty"`
	Model         *string  `json:"openRouterModel,omitempty"`
	Dictionary    *string  `json:"dictionary,omitempty"`
	ListenEnabled *bool    `json:"listenEnabled,omitempty"`
	ListenVoice   *string  `json:"listenVoice,omitempty"`
	ListenSpeed   *float64 `json:"listenSpeed,omitempty"`
}

// listenEnabled reports whether Listen-to-replies is turned on (off by default).
func (p voicePrefs) listenEnabled() bool {
	return p.ListenEnabled != nil && *p.ListenEnabled
}

// listenVoice returns the resolved Kokoro voice id.
func (p voicePrefs) listenVoice() string {
	if p.ListenVoice == nil {
		return defaultListenVoice
	}
	return resolvedListenVoice(*p.ListenVoice)
}

// listenSpeed returns the resolved playback speed multiplier.
func (p voicePrefs) listenSpeed() float64 {
	if p.ListenSpeed == nil {
		return defaultListenSpeed
	}
	return resolvedListenSpeed(*p.ListenSpeed)
}

// engine returns the engine in use: on-device unless OpenRouter is chosen.
func (p voicePrefs) engine() string {
	if p.Engine != nil && *p.Engine == voiceEngineOpenRouter {
		return voiceEngineOpenRouter
	}
	return voiceEngineOnDevice
}

// model returns the OpenRouter model in use.
func (p voicePrefs) model() string {
	if p.Model == nil {
		return defaultOpenRouterModel
	}
	return resolvedOpenRouterModel(*p.Model)
}

// dictionary returns the personal dictionary as typed.
func (p voicePrefs) dictionary() string {
	if p.Dictionary == nil {
		return ""
	}
	return *p.Dictionary
}

// resolvedOpenRouterModel is the iPhone's resolvedModelID: blank is the
// default model.
func resolvedOpenRouterModel(model string) string {
	if model = strings.TrimSpace(model); model == "" {
		return defaultOpenRouterModel
	}
	return model
}

func (d *Desk) voicePrefsPath() string { return filepath.Join(d.dir, "voice.json") }

// readVoicePrefs returns voice.json; a missing file is all defaults.
func (d *Desk) readVoicePrefs() (voicePrefs, error) {
	d.storeMu.Lock()
	defer d.storeMu.Unlock()
	return d.readVoicePrefsLocked()
}

// readVoicePrefsLocked is readVoicePrefs. d.storeMu must be held.
func (d *Desk) readVoicePrefsLocked() (voicePrefs, error) {
	var prefs voicePrefs
	data, err := os.ReadFile(d.voicePrefsPath())
	if errors.Is(err, os.ErrNotExist) {
		return prefs, nil
	}
	if err == nil {
		err = json.Unmarshal(data, &prefs)
	}
	if err != nil {
		return voicePrefs{}, fmt.Errorf("reading voice.json: %w", err)
	}
	return prefs, nil
}

// editVoicePrefs changes voice.json under d.storeMu; change reports whether
// it changed anything, and only then is the file written. A file that can't
// be read is not overwritten.
func (d *Desk) editVoicePrefs(change func(*voicePrefs) bool) error {
	d.storeMu.Lock()
	defer d.storeMu.Unlock()
	prefs, err := d.readVoicePrefsLocked()
	if err != nil {
		return err
	}
	if !change(&prefs) {
		return nil
	}
	data, err := json.Marshal(prefs)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(d.dir, 0o700); err != nil {
		return err
	}
	return writeFileAtomic(d.voicePrefsPath(), data)
}

// voiceSyncedSettings returns the voice settings this computer pushes to the
// account: only those set here, the model resolved (the iPhone's
// syncedSettings).
func (d *Desk) voiceSyncedSettings() (map[string]string, error) {
	prefs, err := d.readVoicePrefs()
	if err != nil {
		return nil, err
	}
	return prefs.synced(), nil
}

// synced is voiceSyncedSettings of p.
func (p voicePrefs) synced() map[string]string {
	out := map[string]string{}
	if p.Engine != nil {
		out[voiceSettingEngine] = p.engine()
	}
	if p.Model != nil {
		out[voiceSettingModel] = p.model()
	}
	if p.Dictionary != nil {
		out[voiceSettingDictionary] = *p.Dictionary
	}
	return out
}

// applyVoiceSyncedSetting takes a value the account holds, without pushing it
// back; unknown keys and invalid values are ignored (false).
func (d *Desk) applyVoiceSyncedSetting(key, value string) (bool, error) {
	changed := false
	err := d.editVoicePrefs(func(p *voicePrefs) bool {
		changed = p.applySynced(key, value)
		return changed
	})
	return changed, err
}

// applySynced is applyVoiceSyncedSetting on p: whether it changed p.
func (p *voicePrefs) applySynced(key, value string) bool {
	switch key {
	case voiceSettingEngine:
		if value != voiceEngineOnDevice && value != voiceEngineOpenRouter {
			return false
		}
	case voiceSettingModel:
		value = resolvedOpenRouterModel(value)
	case voiceSettingDictionary:
	default:
		return false
	}
	field := p.field(key)
	if *field != nil && **field == value {
		return false
	}
	*field = &value
	return true
}

// removeVoiceSyncedSetting takes the account's deletion of a setting: it goes
// back to its default (the iPhone's removeSyncedSetting).
func (d *Desk) removeVoiceSyncedSetting(key string) (bool, error) {
	changed := false
	err := d.editVoicePrefs(func(p *voicePrefs) bool {
		changed = p.removeSynced(key)
		return changed
	})
	return changed, err
}

// removeSynced is removeVoiceSyncedSetting on p: whether it changed p.
func (p *voicePrefs) removeSynced(key string) bool {
	field := p.field(key)
	if field == nil || *field == nil {
		return false
	}
	*field = nil
	return true
}

// voicePrefsSynced is called after account sync changed voice.json, so that
// Settings and dictation follow (publishVoiceSettings, voice_settings.go).
func (d *Desk) voicePrefsSynced() { publishVoiceSettings(d) }

// publishVoiceSettings broadcasts the voice settings; voice_settings.go sets it.
var publishVoiceSettings = func(*Desk) {}

// field is the preference behind an account settings key, nil for another key.
func (p *voicePrefs) field(key string) **string {
	switch key {
	case voiceSettingEngine:
		return &p.Engine
	case voiceSettingModel:
		return &p.Model
	case voiceSettingDictionary:
		return &p.Dictionary
	}
	return nil
}

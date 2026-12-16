package account

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"
)

// The settings collection (AccountService src/sync.ts SETTINGS): one item
// per setting, its id the setting's key, its body {"value": …}. The desktop
// app syncs only the voice preferences (SyncedSettingKeys); the account's
// other settings (font sizes, theme, notify.*) are the iPhone's, never
// written, deleted or read here.

// VoiceSettingsFeature is the /v1/health feature that says the service
// takes the voice settings keys.
const VoiceSettingsFeature = "voice_settings"

// VoiceSettingsOffered reports whether the service lists voice_settings.
func (c *Client) VoiceSettingsOffered(ctx context.Context) (bool, error) {
	features, err := c.healthFeatures(ctx)
	if err != nil {
		return false, err
	}
	for _, f := range features {
		if f == VoiceSettingsFeature {
			return true, nil
		}
	}
	return false, nil
}

// The voice settings keys, as the iPhone and the service spell them.
const (
	SettingVoiceEngine     = "voice.engine"
	SettingVoiceModel      = "voice.openRouterModel"
	SettingVoiceDictionary = "voice.dictionary"
)

// SyncedSettingKeys are the settings this app syncs, in a fixed order.
var SyncedSettingKeys = []string{SettingVoiceDictionary, SettingVoiceEngine, SettingVoiceModel}

// SettingBody is a settings item's body.
type SettingBody struct {
	Value string `json:"value"`
}

// RemoteSetting is a live (not deleted) settings item of a synced key.
type RemoteSetting struct {
	ID    string
	Rev   int64
	Value string
}

// openRouterKey is the service's OPENROUTER_KEY: a value that looks like an
// OpenRouter API key is never stored.
var openRouterKey = regexp.MustCompile(`(?i)sk-or-v[0-9]+-[0-9a-f]{32,}`)

// ErrSecretSetting is a setting value that looks like an OpenRouter API key.
var ErrSecretSetting = errors.New("the value looks like an OpenRouter API key")

// CheckSetting reports whether the service takes value for key, by its
// rules (sync.ts SETTINGS): an engine is on_device or openrouter; a model
// is 1–128 bytes of visible ASCII; a dictionary is well-formed text of at
// most 8192 bytes without control characters but tab and line breaks. A
// model or dictionary that looks like an OpenRouter key is ErrSecretSetting
// (the service refuses it). A key this app doesn't sync is an error.
func CheckSetting(key, value string) error {
	switch key {
	case SettingVoiceEngine:
		if value != "on_device" && value != "openrouter" {
			return fmt.Errorf("voice engine %q", value)
		}
		return nil
	case SettingVoiceModel:
		if len(value) < 1 || len(value) > 128 || strings.ContainsFunc(value, func(r rune) bool { return r < 0x21 || r > 0x7e }) {
			return errors.New("voice model is not 1–128 visible ASCII characters")
		}
	case SettingVoiceDictionary:
		if !utf8.ValidString(value) || len(value) > 8192 ||
			strings.ContainsFunc(value, func(r rune) bool { return unicode.IsControl(r) && r != '\t' && r != '\n' && r != '\r' }) {
			return errors.New("voice dictionary is over 8192 bytes or has a control character")
		}
	default:
		return fmt.Errorf("setting %q is not synced", key)
	}
	if openRouterKey.MatchString(value) {
		return ErrSecretSetting
	}
	return nil
}

// settingRow reads a live settings item of a synced key; another key, or a
// value the service wouldn't hold, is none.
func settingRow(it Item) (RemoteSetting, bool) {
	var b struct {
		Value *string `json:"value"`
	}
	if !slices.Contains(SyncedSettingKeys, it.ID) || json.Unmarshal(it.Body, &b) != nil || b.Value == nil || CheckSetting(it.ID, *b.Value) != nil {
		return RemoteSetting{}, false
	}
	return RemoteSetting{ID: it.ID, Rev: it.Rev, Value: *b.Value}, true
}

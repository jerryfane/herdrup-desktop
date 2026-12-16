package account

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"
)

// CheckSetting refuses what the service refuses, and a value that looks
// like an OpenRouter key as ErrSecretSetting.
func TestCheckSetting(t *testing.T) {
	key := "sk-or-v1-" + strings.Repeat("ab12", 8)
	for _, c := range []struct {
		key, value string
		ok         bool
	}{
		{SettingVoiceEngine, "on_device", true},
		{SettingVoiceEngine, "openrouter", true},
		{SettingVoiceEngine, "whisper", false},
		{SettingVoiceModel, "openai/gpt-4o-transcribe", true},
		{SettingVoiceModel, "", false},
		{SettingVoiceModel, "has space", false},
		{SettingVoiceModel, strings.Repeat("m", 129), false},
		{SettingVoiceDictionary, "", true},
		{SettingVoiceDictionary, "Herdr\tGhostty\r\nOrd", true},
		{SettingVoiceDictionary, "bell\a", false},
		{SettingVoiceDictionary, "\xff", false},
		{SettingVoiceDictionary, strings.Repeat("d", 8193), false},
		{"ui.theme", "dark", false},
	} {
		if err := CheckSetting(c.key, c.value); (err == nil) != c.ok {
			t.Errorf("CheckSetting(%s, %q) = %v, want ok %v", c.key, c.value, err, c.ok)
		}
	}
	for _, s := range []struct{ key, value string }{
		{SettingVoiceDictionary, "Herdr " + strings.ToUpper(key)},
		{SettingVoiceModel, key},
	} {
		if err := CheckSetting(s.key, s.value); !errors.Is(err, ErrSecretSetting) {
			t.Errorf("CheckSetting(%s, key) = %v, want ErrSecretSetting", s.key, err)
		}
	}
}

// The mirror holds the voice settings only: the iPhone's other settings,
// and their deletes, are not this device's.
func TestMirrorSettingsVoiceKeysOnly(t *testing.T) {
	item := func(rev int64, id string, value any, deleted bool) Item {
		it := Item{Collection: "settings", ID: id, Rev: rev, Deleted: deleted}
		if !deleted {
			it.Body, _ = json.Marshal(map[string]any{"value": value})
		}
		return it
	}
	m, _ := Mirror{}.Apply(Pull{Rev: 4, Full: true, Items: []Item{
		item(1, SettingVoiceEngine, "openrouter", false),
		item(2, "ui.theme", "dark", false),
		item(3, "notify.blocked", true, false),
		item(4, SettingVoiceModel, 7, false),
	}})
	if len(m.Settings) != 1 || m.Settings[0] != (RemoteSetting{ID: SettingVoiceEngine, Rev: 1, Value: "openrouter"}) {
		t.Fatalf("settings = %+v, want voice.engine only", m.Settings)
	}
	m, gone := m.Apply(Pull{Rev: 6, Items: []Item{item(5, SettingVoiceEngine, nil, true), item(6, "ui.theme", nil, true)}})
	if len(m.Settings) != 0 || len(gone.Settings) != 1 || gone.Settings[SettingVoiceEngine] != 5 {
		t.Fatalf("settings = %+v, gone = %+v, want voice.engine gone at 5 only", m.Settings, gone.Settings)
	}
}

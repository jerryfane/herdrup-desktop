package main

// Settings, Voice: the engine, the OpenRouter model, the personal
// dictionary (voice.json, synced through the account) and the OpenRouter
// key (a key store, never synced), as the iPhone's VoiceSettingsView keeps
// them.

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"

	"github.com/egoist/mygo"
	"github.com/jerryfane/herdrup-desktop/internal/mygosecrets"

	"github.com/jerryfane/herdrup-desktop/internal/account"
)

// Voice is bound with mygo.Bind in app/main.go.
type Voice struct {
	desk         *Desk
	keys         voiceKeyStore
	client       *openRouterClient
	listenClient *replyListenClient
	// synced runs after a local change to voice.json: an account sync
	// pushes it (Desk.syncMachinesSoon).
	synced func()

	mu sync.Mutex
	// generation counts key operations: a key check finishing after a newer
	// SaveKey or ClearKey saves nothing.
	generation  uint64
	cancelCheck context.CancelFunc
	// label is the label OpenRouter gave labelKey at its last check; kept in
	// memory only, so it is unknown after a restart.
	label, labelKey string

	// Active in-flight PrepareListen requests, keyed by caller token so
	// CancelListen can abort them without touching other state.
	listenMu      sync.Mutex
	listenCancels map[string]context.CancelFunc
}

type VoiceSettings struct {
	Engine        string  `json:"engine"`        // "on_device" | "openrouter"
	Model         string  `json:"model"`         // resolved OpenRouter model id
	Dictionary    string  `json:"dictionary"`    // personal dictionary as typed
	KeySaved      bool    `json:"keySaved"`      // an OpenRouter key is stored
	KeyLabel      string  `json:"keyLabel"`      // the key's label from its last check; "" unknown
	KeyStore      string  `json:"keyStore"`      // where the key lives: "keychain" | "icloud" | "memory"
	ListenEnabled bool    `json:"listenEnabled"` // whether Listen-to-replies is on (off by default)
	ListenVoice   string  `json:"listenVoice"`   // resolved Kokoro voice id
	ListenSpeed   float64 `json:"listenSpeed"`   // resolved playback speed (1, 1.25, 1.5)
	Error         string  `json:"error"`         // why settings or the key could not be read; "" fine
}

// VoiceSettingsChanged is sent whenever VoiceSettings change: a setter, a
// key change, or account sync (voicePrefsSynced).
var VoiceSettingsChanged = mygo.NewEvent[VoiceSettings]("voice-settings:changed")

// voiceKeyReadProblem is the iPhone's text for a key store that can't be read.
const voiceKeyReadProblem = "Couldn't read your OpenRouter API key from Keychain."

// errVoiceKeyCheckSuperseded answers a SaveKey a newer SaveKey or ClearKey
// replaced while OpenRouter checked it: it saved nothing.
var errVoiceKeyCheckSuperseded = errors.New("Key check cancelled: a newer key change replaced it.")

func newVoice(d *Desk, keys voiceKeyStore, client *openRouterClient) *Voice {
	return &Voice{
		desk:          d,
		keys:          keys,
		client:        client,
		listenClient:  newReplyListenClient(),
		synced:        d.syncMachinesSoon,
		listenCancels: map[string]context.CancelFunc{},
	}
}

// bindVoice makes the bound Voice of desk, whose settings account sync
// broadcasts too.
func bindVoice(d *Desk) *Voice {
	v := newVoice(d, newVoiceKeyStore(newLocalVoiceKeyStore(mygosecrets.Adapter{Mod: mygo.Secrets}, mygo.ErrSecretNotFound)), newOpenRouterClient())
	publishVoiceSettings = func(synced *Desk) {
		if synced == d {
			v.publish()
		}
	}
	mygo.Bind(v)
	return v
}

func (v *Voice) Settings() (VoiceSettings, error) { return v.settings(), nil }

func (v *Voice) SetEngine(engine string) (VoiceSettings, error) {
	if engine != voiceEngineOnDevice && engine != voiceEngineOpenRouter {
		return v.settings(), fmt.Errorf("unknown voice engine %q", engine)
	}
	return v.setPref(voiceSettingEngine, engine)
}

// SetModel sets the OpenRouter model; blank is the default model.
func (v *Voice) SetModel(model string) (VoiceSettings, error) {
	model = resolvedOpenRouterModel(model)
	// The account's own rules: a value it refuses could never sync.
	if err := account.CheckSetting(voiceSettingModel, model); errors.Is(err, account.ErrSecretSetting) {
		return v.settings(), errors.New("That looks like an API key, not a model ID.")
	} else if err != nil {
		return v.settings(), errors.New("A model ID is up to 128 printable ASCII characters, without spaces.")
	}
	return v.setPref(voiceSettingModel, model)
}

func (v *Voice) SetDictionary(text string) (VoiceSettings, error) {
	if err := account.CheckSetting(voiceSettingDictionary, text); errors.Is(err, account.ErrSecretSetting) {
		return v.settings(), errors.New("The personal dictionary can't hold an API key.")
	} else if err != nil {
		return v.settings(), errors.New("The personal dictionary is too long or has a control character.")
	}
	return v.setPref(voiceSettingDictionary, text)
}

// SetListenEnabled turns Listen-to-replies on or off in voice.json.
func (v *Voice) SetListenEnabled(enabled bool) (VoiceSettings, error) {
	changed := false
	err := v.desk.editVoicePrefs(func(p *voicePrefs) bool {
		if p.ListenEnabled != nil && *p.ListenEnabled == enabled {
			return false
		}
		v := enabled
		p.ListenEnabled, changed = &v, true
		return true
	})
	if err != nil {
		return v.settings(), err
	}
	if changed {
		v.publish()
	}
	return v.settings(), nil
}

// SetListenVoice sets the Kokoro voice id in voice.json.
func (v *Voice) SetListenVoice(voice string) (VoiceSettings, error) {
	resolved := resolvedListenVoice(voice)
	changed := false
	err := v.desk.editVoicePrefs(func(p *voicePrefs) bool {
		if p.ListenVoice != nil && *p.ListenVoice == resolved {
			return false
		}
		v := resolved
		p.ListenVoice, changed = &v, true
		return true
	})
	if err != nil {
		return v.settings(), err
	}
	if changed {
		v.publish()
	}
	return v.settings(), nil
}

// SetListenSpeed sets the Listen-to-replies playback speed in voice.json.
func (v *Voice) SetListenSpeed(speed float64) (VoiceSettings, error) {
	resolved := resolvedListenSpeed(speed)
	changed := false
	err := v.desk.editVoicePrefs(func(p *voicePrefs) bool {
		if p.ListenSpeed != nil && *p.ListenSpeed == resolved {
			return false
		}
		v := resolved
		p.ListenSpeed, changed = &v, true
		return true
	})
	if err != nil {
		return v.settings(), err
	}
	if changed {
		v.publish()
	}
	return v.settings(), nil
}

// setPref sets one preference of voice.json; a change is pushed to the
// account and broadcast.
func (v *Voice) setPref(key, value string) (VoiceSettings, error) {
	changed := false
	err := v.desk.editVoicePrefs(func(p *voicePrefs) bool {
		field := p.field(key)
		if *field != nil && **field == value {
			return false
		}
		*field, changed = &value, true
		return true
	})
	if err != nil {
		return v.settings(), err
	}
	if changed {
		v.synced()
		v.publish()
	}
	return v.settings(), nil
}

// SaveKey checks key with OpenRouter (GET /key, free) and saves it only when
// OpenRouter accepts it. The error is a user-facing sentence (iPhone texts).
func (v *Voice) SaveKey(key string) (VoiceSettings, error) {
	candidate := strings.TrimSpace(key)
	if candidate == "" {
		return v.settings(), openRouterFailure(openRouterMissingAPIKey)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	v.mu.Lock()
	gen := v.newKeyOperationLocked(cancel)
	v.mu.Unlock()

	info, checkErr := v.client.checkKey(ctx, candidate)

	v.mu.Lock()
	if v.generation != gen {
		v.mu.Unlock()
		return v.settings(), errVoiceKeyCheckSuperseded
	}
	v.cancelCheck = nil
	if checkErr != nil {
		v.mu.Unlock()
		return v.settings(), checkErr
	}
	if err := saveVoiceKey(v.keys, candidate); err != nil {
		v.mu.Unlock()
		return v.settings(), fmt.Errorf("Couldn't save key: %v", err)
	}
	v.label, v.labelKey = "", candidate
	if info.Label != nil {
		v.label = *info.Label
	}
	v.mu.Unlock()
	v.publish()
	return v.settings(), nil
}

func (v *Voice) ClearKey() (VoiceSettings, error) {
	v.mu.Lock()
	v.newKeyOperationLocked(nil)
	err := v.keys.Clear()
	v.label, v.labelKey = "", ""
	v.mu.Unlock()
	if err != nil {
		return v.settings(), fmt.Errorf("Couldn't clear key: %v", err)
	}
	v.publish()
	return v.settings(), nil
}

// newKeyOperationLocked starts a key operation: the check in flight is
// cancelled and can no longer save. v.mu must be held.
func (v *Voice) newKeyOperationLocked(cancel context.CancelFunc) uint64 {
	if v.cancelCheck != nil {
		v.cancelCheck()
	}
	v.cancelCheck = cancel
	v.generation++
	return v.generation
}

func (v *Voice) publish() { VoiceSettingsChanged.Broadcast(v.settings()) }

func (v *Voice) settings() VoiceSettings {
	s := VoiceSettings{
		Engine:        voiceEngineOnDevice,
		Model:         defaultOpenRouterModel,
		ListenEnabled: false,
		ListenVoice:   defaultListenVoice,
		ListenSpeed:   defaultListenSpeed,
	}
	var problems []string
	if prefs, err := v.desk.readVoicePrefs(); err != nil {
		problems = append(problems, "Couldn't read voice settings: "+err.Error())
	} else {
		s.Engine, s.Model, s.Dictionary = prefs.engine(), prefs.model(), prefs.dictionary()
		s.ListenEnabled, s.ListenVoice, s.ListenSpeed = prefs.listenEnabled(), prefs.listenVoice(), prefs.listenSpeed()
	}
	key, slot, err := v.keys.Load()
	s.KeyStore = v.keys.Name()
	if err != nil {
		problems = append(problems, voiceKeyReadProblem)
	}
	s.KeySaved = slot == voiceKeyPresent
	v.mu.Lock()
	if s.KeySaved && key == v.labelKey {
		s.KeyLabel = v.label
	}
	v.mu.Unlock()
	s.Error = strings.Join(problems, " ")
	return s
}

// dictationPlan is how a dictation runs: the engine, and for OpenRouter the
// key, the model and the vocabulary.
type dictationPlan struct {
	engine string
	key    string
	model  string
	terms  []string
	client *openRouterClient
}

// dictationPlan reads the engine in use; OpenRouter without a key is
// missingAPIKey, before anything is recorded.
func (v *Voice) dictationPlan(vocabulary DictationVocabulary) (dictationPlan, error) {
	prefs, err := v.desk.readVoicePrefs()
	if err != nil {
		return dictationPlan{}, err
	}
	dictionary := parseVoiceDictionary(prefs.dictionary(), voiceVocabularyMaxTerms)
	terms := mergedVoiceTerms(vocabulary.ActiveAgent, vocabulary.Topic, dictionary, vocabulary.Terms, voiceVocabularyMaxTerms)
	if prefs.engine() != voiceEngineOpenRouter {
		return dictationPlan{engine: voiceEngineOnDevice, terms: terms}, nil
	}
	key, slot, err := v.keys.Load()
	if err != nil {
		return dictationPlan{}, errors.New(voiceKeyReadProblem)
	}
	if slot != voiceKeyPresent {
		return dictationPlan{}, openRouterFailure(openRouterMissingAPIKey)
	}
	return dictationPlan{engine: voiceEngineOpenRouter, key: key, model: prefs.model(), terms: terms, client: v.client}, nil
}

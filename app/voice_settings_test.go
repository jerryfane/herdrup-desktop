package main

import (
	"io"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
)

func testVoice(t *testing.T, client *openRouterClient) (*Voice, mapSecrets, *atomic.Int32) {
	t.Helper()
	secrets := mapSecrets{}
	v := newVoice(newDesk(t.TempDir()), newLocalVoiceKeyStore(secrets, errTestSecretNotFound), client)
	var synced atomic.Int32
	v.synced = func() { synced.Add(1) }
	return v, secrets, &synced
}

// keyChecker answers GET /key: 200 with a label for a key starting "good",
// 401 otherwise.
func keyChecker(w http.ResponseWriter, r *http.Request) {
	if strings.HasPrefix(r.Header.Get("Authorization"), "Bearer good") {
		_, _ = io.WriteString(w, `{"data":{"label":"desk"}}`)
		return
	}
	w.WriteHeader(http.StatusUnauthorized)
}

func TestVoiceSaveKeySavesOnlyAKeyOpenRouterAccepts(t *testing.T) {
	v, secrets, synced := testVoice(t, testOpenRouter(t, keyChecker))
	s, err := v.SaveKey("bad-key")
	if err == nil || err.Error() != "OpenRouter rejected your API key. Check it in Settings › Voice." || s.KeySaved || len(secrets) != 0 {
		t.Fatalf("rejected key: %+v, %v, %q", s, err, secrets)
	}
	s, err = v.SaveKey(" good-key\n")
	if err != nil || !s.KeySaved || s.KeyLabel != "desk" || s.KeyStore != "keychain" || string(secrets[voiceKeySecretName]) != "good-key" {
		t.Fatalf("accepted key: %+v, %v, %q", s, err, secrets)
	}
	// A rejected key leaves the saved one as it was.
	if _, err := v.SaveKey("bad-again"); err == nil || string(secrets[voiceKeySecretName]) != "good-key" {
		t.Fatalf("second rejected key: %v, %q", err, secrets)
	}
	s, err = v.ClearKey()
	if err != nil || s.KeySaved || s.KeyLabel != "" || len(secrets) != 0 {
		t.Fatalf("clear: %+v, %v", s, err)
	}
	if synced.Load() != 0 {
		t.Fatal("the key was pushed to the account")
	}
}

// heldTransport answers every request with 200 only once released, whether
// the request was cancelled or not: a check that completes late.
type heldTransport struct {
	entered chan string
	release chan struct{}
}

func (h heldTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	key := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
	h.entered <- key
	if key == "good-old" {
		<-h.release
	}
	return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{"data":{"label":"` + key + `"}}`)), Header: http.Header{}, Request: r}, nil
}

// A check overtaken by a newer SaveKey saves nothing, even when OpenRouter
// accepts it after the newer key was saved.
func TestVoiceStaleKeyCheckDoesNotWin(t *testing.T) {
	held := heldTransport{entered: make(chan string, 2), release: make(chan struct{})}
	v, secrets, _ := testVoice(t, &openRouterClient{baseURL: "http://openrouter.test", http: &http.Client{Transport: held}})
	old := make(chan error, 1)
	go func() { _, err := v.SaveKey("good-old"); old <- err }()
	if key := <-held.entered; key != "good-old" {
		t.Fatalf("first check %q", key)
	}
	if s, err := v.SaveKey("good-new"); err != nil || s.KeyLabel != "good-new" {
		t.Fatalf("newer key: %+v, %v", s, err)
	}
	<-held.entered
	close(held.release)
	if err := <-old; err != errVoiceKeyCheckSuperseded {
		t.Fatalf("stale check: %v", err)
	}
	if string(secrets[voiceKeySecretName]) != "good-new" {
		t.Fatalf("stored %q", secrets)
	}
	if s, _ := v.Settings(); s.KeyLabel != "good-new" {
		t.Fatalf("label %q", s.KeyLabel)
	}
}

// A ClearKey during a check also wins over it.
func TestVoiceClearKeyCancelsACheckInFlight(t *testing.T) {
	held := heldTransport{entered: make(chan string, 1), release: make(chan struct{})}
	v, secrets, _ := testVoice(t, &openRouterClient{baseURL: "http://openrouter.test", http: &http.Client{Transport: held}})
	old := make(chan error, 1)
	go func() { _, err := v.SaveKey("good-old"); old <- err }()
	<-held.entered
	if _, err := v.ClearKey(); err != nil {
		t.Fatal(err)
	}
	close(held.release)
	if err := <-old; err != errVoiceKeyCheckSuperseded || len(secrets) != 0 {
		t.Fatalf("stale check: %v, %q", err, secrets)
	}
}

func TestVoiceSettersWriteVoiceJSONAndSyncChanges(t *testing.T) {
	v, _, synced := testVoice(t, nil)
	s, err := v.Settings()
	if err != nil || s != (VoiceSettings{
		Engine:        "on_device",
		Model:         defaultOpenRouterModel,
		KeyStore:      "keychain",
		ListenEnabled: false,
		ListenVoice:   defaultListenVoice,
		ListenSpeed:   defaultListenSpeed,
	}) {
		t.Fatalf("defaults: %+v, %v", s, err)
	}
	if _, err := v.SetEngine("cloud"); err == nil {
		t.Fatal("unknown engine taken")
	}
	if s, err = v.SetEngine("openrouter"); err != nil || s.Engine != "openrouter" || synced.Load() != 1 {
		t.Fatalf("engine: %+v, %v, %d", s, err, synced.Load())
	}
	if _, err = v.SetEngine("openrouter"); err != nil || synced.Load() != 1 {
		t.Fatalf("unchanged engine synced: %d", synced.Load())
	}
	if s, err = v.SetModel("  "); err != nil || s.Model != defaultOpenRouterModel || synced.Load() != 2 {
		t.Fatalf("blank model: %+v, %v", s, err)
	}
	if s, err = v.SetModel("openai/gpt-audio-mini"); err != nil || s.Model != "openai/gpt-audio-mini" {
		t.Fatalf("model: %+v, %v", s, err)
	}
	key := "sk-or-v1-" + strings.Repeat("ab", 32)
	if _, err = v.SetModel(key); err == nil {
		t.Fatal("a key taken as the model")
	}
	if _, err = v.SetDictionary("gitmoot, " + key); err == nil {
		t.Fatal("a key taken into the dictionary")
	}
	// Values the account refuses would never sync and would block taking its value.
	if _, err = v.SetModel("openai/gpt audio"); err == nil {
		t.Fatal("a model ID with a space taken")
	}
	if _, err = v.SetDictionary("gitmoot\vherdr"); err == nil {
		t.Fatal("a dictionary with a control character taken")
	}
	if s, err = v.SetDictionary("gitmoot, herdr-app"); err != nil || s.Dictionary != "gitmoot, herdr-app" || synced.Load() != 4 {
		t.Fatalf("dictionary: %+v, %v, %d", s, err, synced.Load())
	}
	pushed, err := v.desk.voiceSyncedSettings()
	if err != nil || pushed[voiceSettingEngine] != "openrouter" || pushed[voiceSettingModel] != "openai/gpt-audio-mini" || pushed[voiceSettingDictionary] != "gitmoot, herdr-app" {
		t.Fatalf("pushed %v, %v", pushed, err)
	}
}

// The engine of a dictation follows voice.json; OpenRouter needs a key
// before anything is recorded, and gets the merged vocabulary.
func TestDictationPlanFollowsTheEngine(t *testing.T) {
	v, secrets, _ := testVoice(t, nil)
	vocabulary := DictationVocabulary{ActiveAgent: "Alpha", Terms: []string{"Beta"}}
	if plan, err := v.dictationPlan(vocabulary); err != nil || plan.engine != voiceEngineOnDevice || plan.key != "" {
		t.Fatalf("default: %+v, %v", plan, err)
	}
	if _, err := v.SetEngine(voiceEngineOpenRouter); err != nil {
		t.Fatal(err)
	}
	if _, err := v.dictationPlan(vocabulary); err == nil || err.Error() != "Add your OpenRouter API key in Settings › Voice, or switch back to On-device." {
		t.Fatalf("no key: %v", err)
	}
	secrets[voiceKeySecretName] = []byte("sk-or-v1-abc")
	if _, err := v.SetDictionary("gitmoot"); err != nil {
		t.Fatal(err)
	}
	plan, err := v.dictationPlan(vocabulary)
	if err != nil || plan.engine != voiceEngineOpenRouter || plan.key != "sk-or-v1-abc" || plan.model != defaultOpenRouterModel ||
		strings.Join(plan.terms[:4], ",") != "Alpha,gitmoot,Beta,HerdrUp" {
		t.Fatalf("openrouter: %+v, %v", plan, err)
	}
}

package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

type fakeKeyStore struct {
	key  string
	slot voiceKeySlot
	err  error
}

func (f *fakeKeyStore) Load() (string, voiceKeySlot, error) { return f.key, f.slot, f.err }
func (f *fakeKeyStore) Save(key string) error               { f.key, f.slot = key, voiceKeyPresent; return nil }
func (f *fakeKeyStore) Clear() error                        { f.key, f.slot = "", voiceKeyCleared; return nil }
func (f *fakeKeyStore) Name() string                        { return "keychain" }

func TestReplyListenRequestShapeAndNormalizedMP3(t *testing.T) {
	// Build a 2-segment glued Kokoro-like MP3 (MPEG 2, 24 kHz mono).
	spec := testMP3Spec{version: 2, bitrateIndex: 12, rateIndex: 1, mono: true}
	var glued []byte
	glued = append(glued, makeXingFrame(spec, "Xing", 0x7, 5, 1920)...)
	for range 5 {
		glued = append(glued, makeMP3Frame(spec, 0x22)...)
	}
	glued = append(glued, makeXingFrame(spec, "Info", 0x7, 7, 2688)...)
	for range 7 {
		glued = append(glued, makeMP3Frame(spec, 0x33)...)
	}

	var chatCalls, speechCalls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			t.Errorf("method=%s, want POST", r.Method)
		}
		if got := r.Header.Get("Authorization"); got != "Bearer sk-or-v1-testkey" {
			t.Errorf("Authorization=%q", got)
		}
		if got := r.Header.Get("HTTP-Referer"); got != "https://herdrup.app" {
			t.Errorf("HTTP-Referer=%q", got)
		}
		if got := r.Header.Get("X-Title"); got != "HerdrUp" {
			t.Errorf("X-Title=%q", got)
		}
		body, _ := io.ReadAll(r.Body)

		switch r.URL.Path {
		case "/chat/completions":
			chatCalls.Add(1)
			var payload map[string]any
			if err := json.Unmarshal(body, &payload); err != nil {
				t.Fatalf("bad chat JSON: %v", err)
			}
			if payload["model"] != replyListenScriptModel {
				t.Errorf("chat model=%v, want %s", payload["model"], replyListenScriptModel)
			}
			if payload["temperature"] != replyListenScriptTemp {
				t.Errorf("temperature=%v, want %v", payload["temperature"], replyListenScriptTemp)
			}
			msgs, _ := payload["messages"].([]any)
			if len(msgs) != 2 {
				t.Fatalf("messages len=%d, want 2", len(msgs))
			}
			sysMsg := msgs[0].(map[string]any)
			userMsg := msgs[1].(map[string]any)
			if sysMsg["role"] != "system" || sysMsg["content"] != replyListenSystemPrompt {
				t.Errorf("unexpected system message")
			}
			if userMsg["role"] != "user" || userMsg["content"] != "All **3** tests passed." {
				t.Errorf("unexpected user message: %v", userMsg)
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"choices":[{"finish_reason":"stop","message":{"content":"All three tests passed."}}]}`))

		case "/audio/speech":
			speechCalls.Add(1)
			var payload map[string]any
			if err := json.Unmarshal(body, &payload); err != nil {
				t.Fatalf("bad speech JSON: %v", err)
			}
			if payload["model"] != replyListenAudioModel {
				t.Errorf("speech model=%v, want %s", payload["model"], replyListenAudioModel)
			}
			if payload["input"] != "All three tests passed." {
				t.Errorf("input=%v", payload["input"])
			}
			if payload["voice"] != "bf_emma" {
				t.Errorf("voice=%v, want bf_emma", payload["voice"])
			}
			if payload["response_format"] != "mp3" {
				t.Errorf("response_format=%v, want mp3", payload["response_format"])
			}
			if _, hasSpeed := payload["speed"]; hasSpeed {
				t.Errorf("speed must not be sent to /audio/speech")
			}
			w.Header().Set("Content-Type", "audio/mpeg")
			_, _ = w.Write(glued)

		default:
			t.Errorf("unexpected path %s", r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	desk := newDesk(t.TempDir())
	v := newVoice(desk, &fakeKeyStore{key: "sk-or-v1-testkey", slot: voiceKeyPresent}, newOpenRouterClient())
	v.listenClient = &replyListenClient{baseURL: srv.URL, http: srv.Client()}

	got, err := v.PrepareListen(ListenRequest{
		Token: "tok-1",
		Text:  "  All **3** tests passed.  ",
		Voice: "bf_emma",
	})
	if err != nil {
		t.Fatalf("PrepareListen error: %v", err)
	}
	if got.DeviceVoice {
		t.Fatal("expected DeviceVoice=false")
	}
	if got.MimeType != "audio/mpeg" {
		t.Fatalf("MimeType=%q, want audio/mpeg", got.MimeType)
	}
	// 5 + 1 (second Info frame) + 7 = 13 audio frames at 576 samples / 24000 Hz.
	wantDur := float64(13*576) / 24000.0
	if math.Abs(got.DurationSeconds-wantDur) > 1e-9 {
		t.Fatalf("DurationSeconds=%v, want %v", got.DurationSeconds, wantDur)
	}
	raw, err := base64.StdEncoding.DecodeString(got.AudioBase64)
	if err != nil {
		t.Fatalf("base64 decode: %v", err)
	}
	if len(raw) != len(glued) {
		t.Fatalf("decoded len=%d, want %d", len(raw), len(glued))
	}
	if chatCalls.Load() != 1 || speechCalls.Load() != 1 {
		t.Fatalf("calls chat=%d speech=%d, want 1 and 1", chatCalls.Load(), speechCalls.Load())
	}
}

func TestReplyListenNoRetryOnFailure(t *testing.T) {
	var calls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusServiceUnavailable)
		_, _ = w.Write([]byte(`{"error":{"code":503,"message":"upstream busy"}}`))
	}))
	defer srv.Close()

	client := &replyListenClient{baseURL: srv.URL, http: srv.Client()}
	_, err := client.rewriteScript(context.Background(), "hello", "sk-or-v1-key", "")
	if err == nil {
		t.Fatal("expected error")
	}
	if calls.Load() != 1 {
		t.Fatalf("rewriteScript made %d HTTP calls, must never retry", calls.Load())
	}
	if !strings.Contains(err.Error(), "OpenRouter error (503): upstream busy") {
		t.Fatalf("unexpected error: %v", err)
	}

	calls.Store(0)
	_, err = client.synthesizeSpeech(context.Background(), "hello", "af_heart", "sk-or-v1-key", "")
	if err == nil {
		t.Fatal("expected error")
	}
	if calls.Load() != 1 {
		t.Fatalf("synthesizeSpeech made %d HTTP calls, must never retry", calls.Load())
	}
}

func TestReplyListenErrorMapping(t *testing.T) {
	tests := []struct {
		name        string
		status      int
		contentType string
		body        string
		isSpeech    bool
		wantSubstr  string
	}{
		{"401", 401, "application/json", `{}`, false, "rejected your API key"},
		{"403", 403, "application/json", `{}`, true, "rejected your API key"},
		{"402", 402, "application/json", `{}`, false, "out of credits"},
		{"404", 404, "application/json", `{}`, true, "wasn't available"},
		{"408", 408, "application/json", `{}`, false, "timed out"},
		{"504", 504, "application/json", `{}`, true, "timed out"},
		{"429", 429, "application/json", `{}`, false, "rate-limited"},
		{"incomplete_length", 200, "application/json", `{"choices":[{"finish_reason":"length","message":{"content":"partial"}}]}`, false, "cut short (length)"},
		{"missing_finish", 200, "application/json", `{"choices":[{"message":{"content":"partial"}}]}`, false, "missing completion signal"},
		{"empty_script", 200, "application/json", `{"choices":[{"finish_reason":"stop","message":{"content":"   "}}]}`, false, "empty spoken script"},
		{"empty_audio", 200, "audio/mpeg", ``, true, "empty audio"},
		{"json_envelope_200_audio", 200, "application/octet-stream", `{"error":{"code":429,"message":"slow down"}}`, true, "rate-limited"},
		{"json_content_type_audio", 200, "application/json", `{"unexpected":true}`, true, "Couldn't read OpenRouter's response"},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			var err error
			if tc.isSpeech {
				_, err = parseReplyListenSpeechResponse([]byte(tc.body), tc.status, tc.contentType, replyListenAudioModel)
			} else {
				_, err = parseReplyListenScriptResponse([]byte(tc.body), tc.status, replyListenScriptModel)
			}
			if err == nil {
				t.Fatalf("expected error containing %q, got nil", tc.wantSubstr)
			}
			if !strings.Contains(err.Error(), tc.wantSubstr) {
				t.Fatalf("err=%q, want substring %q", err.Error(), tc.wantSubstr)
			}
		})
	}
}

func TestReplyListenNoKeyFallsBackToDeviceVoice(t *testing.T) {
	var calls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
	}))
	defer srv.Close()

	desk := newDesk(t.TempDir())
	v := newVoice(desk, &fakeKeyStore{slot: voiceKeyAbsent}, newOpenRouterClient())
	v.listenClient = &replyListenClient{baseURL: srv.URL, http: srv.Client()}

	got, err := v.PrepareListen(ListenRequest{Token: "tok", Text: "hello world"})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if !got.DeviceVoice || got.AudioBase64 != "" {
		t.Fatalf("got=%+v, want DeviceVoice=true and empty audio", got)
	}
	if calls.Load() != 0 {
		t.Fatalf("expected 0 HTTP calls when no key saved, got %d", calls.Load())
	}
}

func TestReplyListenKeyStoreError(t *testing.T) {
	desk := newDesk(t.TempDir())
	v := newVoice(desk, &fakeKeyStore{err: errors.New("keychain locked")}, newOpenRouterClient())
	_, err := v.PrepareListen(ListenRequest{Token: "tok", Text: "hello"})
	if err == nil || err.Error() != voiceKeyReadProblem {
		t.Fatalf("err=%v, want %q", err, voiceKeyReadProblem)
	}
}

func TestReplyListenCancel(t *testing.T) {
	started := make(chan struct{})
	release := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		close(started)
		select {
		case <-r.Context().Done():
		case <-release:
		}
	}))
	defer func() {
		close(release)
		srv.Close()
	}()

	desk := newDesk(t.TempDir())
	v := newVoice(desk, &fakeKeyStore{key: "sk-or-v1-key", slot: voiceKeyPresent}, newOpenRouterClient())
	v.listenClient = &replyListenClient{baseURL: srv.URL, http: srv.Client()}

	done := make(chan error, 1)
	go func() {
		_, err := v.PrepareListen(ListenRequest{Token: "cancel-me", Text: "hello"})
		done <- err
	}()
	<-started
	_ = v.CancelListen("cancel-me")
	select {
	case err := <-done:
		if err == nil || !strings.Contains(err.Error(), "Audio cancelled.") {
			t.Fatalf("err=%v, want Audio cancelled.", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("PrepareListen did not abort after CancelListen")
	}
}

func TestVoiceListenPreferences(t *testing.T) {
	desk := newDesk(t.TempDir())
	v := newVoice(desk, &fakeKeyStore{slot: voiceKeyAbsent}, newOpenRouterClient())

	s, err := v.Settings()
	if err != nil {
		t.Fatalf("Settings: %v", err)
	}
	if s.ListenEnabled || s.ListenVoice != defaultListenVoice || s.ListenSpeed != defaultListenSpeed {
		t.Fatalf("defaults=%+v, want false / %s / %v", s, defaultListenVoice, defaultListenSpeed)
	}

	s, err = v.SetListenEnabled(true)
	if err != nil || !s.ListenEnabled {
		t.Fatalf("SetListenEnabled(true): %+v %v", s, err)
	}
	s, err = v.SetListenVoice("bm_daniel")
	if err != nil || s.ListenVoice != "bm_daniel" {
		t.Fatalf("SetListenVoice: %+v %v", s, err)
	}
	s, err = v.SetListenVoice("unknown_voice")
	if err != nil || s.ListenVoice != defaultListenVoice {
		t.Fatalf("unknown voice should fall back to default: %+v %v", s, err)
	}
	s, err = v.SetListenSpeed(1.25)
	if err != nil || s.ListenSpeed != 1.25 {
		t.Fatalf("SetListenSpeed(1.25): %+v %v", s, err)
	}
	s, err = v.SetListenSpeed(3.0)
	if err != nil || s.ListenSpeed != defaultListenSpeed {
		t.Fatalf("unknown speed should fall back to default: %+v %v", s, err)
	}

	// Listen preferences must not leak into account sync keys.
	synced, err := desk.voiceSyncedSettings()
	if err != nil {
		t.Fatalf("voiceSyncedSettings: %v", err)
	}
	if len(synced) != 0 {
		t.Fatalf("synced=%v, want empty", synced)
	}
}

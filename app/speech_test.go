package main

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// TestFakeSpeechHelper is the speech helper the tests launch: it hears a
// partial transcript, then answers the control pipe as HERDRUP_FAKE_SPEECH
// says. "final" transcribes the tail on finish; "slow" hears one more partial
// and never finishes.
func TestFakeSpeechHelper(t *testing.T) {
	mode := os.Getenv("HERDRUP_FAKE_SPEECH")
	if mode == "" {
		return
	}
	fmt.Println(`{"state":"recording","text":"tell alpha run the tests"}`)
	control := bufio.NewScanner(os.Stdin)
	if !control.Scan() || control.Text() != "finish" {
		fmt.Println(`{"state":"stopped"}`)
		os.Exit(0)
	}
	if mode == "slow" {
		fmt.Println(`{"state":"recording","text":"tell alpha run the tests press"}`)
		time.Sleep(time.Minute)
	}
	fmt.Println(`{"state":"final","text":"tell alpha run the tests press enter"}`)
	fmt.Println(`{"state":"stopped"}`)
	os.Exit(0)
}

func launchFakeSpeech(t *testing.T, mode string) *Dictation {
	t.Helper()
	t.Setenv("HERDRUP_FAKE_SPEECH", mode)
	d := &Dictation{}
	if err := d.launch("token", dictationPlan{engine: voiceEngineOnDevice}, nil, os.Args[0], "-test.run=^TestFakeSpeechHelper$"); err != nil {
		t.Fatal(err)
	}
	return d
}

func TestDictationFinishWaitsForTheSpeechSaidBeforeTheStop(t *testing.T) {
	d := launchFakeSpeech(t, "final")
	got := d.Finish("token")
	if got != (DictationResult{Text: "tell alpha run the tests press enter", Final: true}) {
		t.Fatalf("finish heard %+v", got)
	}
}

func TestDictationFinishGivesUpOnASlowHelperWithItsLastPartial(t *testing.T) {
	d := launchFakeSpeech(t, "slow")
	started := time.Now()
	got := d.Finish("token")
	if got != (DictationResult{Text: "tell alpha run the tests press", Final: false}) {
		t.Fatalf("finish heard %+v", got)
	}
	if waited := time.Since(started); waited > dictationFinishWait+5*time.Second {
		t.Fatalf("finish waited %v", waited)
	}
}

// TestFakeCaptureHelper is the capture-only helper (--capture) the
// OpenRouter tests launch: a level, optional live partial texts from
// HERDRUP_FAKE_PARTIALS (pipe-separated), then on finish a recording of
// HERDRUP_FAKE_SAMPLES samples as "audio".
func TestFakeCaptureHelper(t *testing.T) {
	samples := os.Getenv("HERDRUP_FAKE_SAMPLES")
	if samples == "" {
		return
	}
	fmt.Println(`{"state":"recording","level":0.5}`)
	if partials := os.Getenv("HERDRUP_FAKE_PARTIALS"); partials != "" {
		for _, partial := range strings.Split(partials, "|") {
			fmt.Printf(`{"state":"recording","text":%q}`+"\n", partial)
		}
	}
	control := bufio.NewScanner(os.Stdin)
	if !control.Scan() || control.Text() != "finish" {
		fmt.Println(`{"state":"stopped"}`)
		os.Exit(0)
	}
	fmt.Printf(`{"state":"audio","samples":%s,"data":"UklGRg=="}`+"\n", samples)
	os.Exit(0)
}

// recordDictation records the dictation events sent during a test.
func recordDictation(t *testing.T) func() []DictationEvent {
	t.Helper()
	var mu sync.Mutex
	var events []DictationEvent
	previous := sendDictationEvent
	sendDictationEvent = func(event DictationEvent) { mu.Lock(); events = append(events, event); mu.Unlock() }
	t.Cleanup(func() { sendDictationEvent = previous })
	return func() []DictationEvent {
		mu.Lock()
		defer mu.Unlock()
		return append([]DictationEvent(nil), events...)
	}
}

func launchFakeCapture(t *testing.T, samples int, client *openRouterClient) *Dictation {
	t.Helper()
	t.Setenv("HERDRUP_FAKE_SAMPLES", fmt.Sprint(samples))
	d := &Dictation{}
	plan := dictationPlan{engine: voiceEngineOpenRouter, key: "sk-or-v1-abc", model: "m/x", terms: []string{"Alpha"}, client: client}
	if err := d.launch("token", plan, nil, os.Args[0], "-test.run=^TestFakeCaptureHelper$"); err != nil {
		t.Fatal(err)
	}
	return d
}

// waitForRecording waits until the helper's first level was sent, so a
// Finish after it is ordered after it.
func waitForRecording(t *testing.T, events func() []DictationEvent) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for len(events()) == 0 {
		if time.Now().After(deadline) {
			t.Fatal("the helper sent nothing")
		}
		time.Sleep(time.Millisecond)
	}
}

func states(events []DictationEvent) string {
	var out []string
	for _, event := range events {
		state := event.State
		if event.Text != nil {
			state += "(" + *event.Text + ")"
		}
		if event.Error != "" {
			state += "(" + event.Error + ")"
		}
		out = append(out, state)
	}
	return strings.Join(out, " ")
}

// With OpenRouter, Finish uploads the helper's recording with the plan's key,
// model and vocabulary, and the transcript is final; the audio never reaches
// the page.
func TestDictationFinishUploadsTheRecordingToOpenRouter(t *testing.T) {
	events := recordDictation(t)
	var body string
	client := testOpenRouter(t, func(w http.ResponseWriter, r *http.Request) {
		data, _ := io.ReadAll(r.Body)
		body = string(data)
		_, _ = io.WriteString(w, `{"choices":[{"message":{"content":"Tell alpha to run the tests."},"finish_reason":"stop"}]}`)
	})
	d := launchFakeCapture(t, openRouterMinSamples, client)
	waitForRecording(t, events)
	got := d.Finish("token")
	if got != (DictationResult{Text: "Tell alpha to run the tests.", Final: true}) {
		t.Fatalf("finish heard %+v", got)
	}
	if !strings.Contains(body, `"data":"UklGRg=="`) || !strings.Contains(body, `"model":"m/x"`) || !strings.Contains(body, `[\"Alpha\"]`) {
		t.Fatalf("upload %s", body)
	}
	if got := states(events()); got != "recording transcribing final(Tell alpha to run the tests.) stopped" {
		t.Fatalf("events %s", got)
	}
}

func TestDictationRefusesARecordingTooShortForOpenRouter(t *testing.T) {
	events := recordDictation(t)
	client := testOpenRouter(t, func(http.ResponseWriter, *http.Request) { t.Error("uploaded a recording too short") })
	d := launchFakeCapture(t, openRouterMinSamples-1, client)
	waitForRecording(t, events)
	if got := d.Finish("token"); got != (DictationResult{}) {
		t.Fatalf("finish heard %+v", got)
	}
	if got := states(events()); got != "recording transcribing error(Recording was too short. Speak a bit longer and try again.) stopped" {
		t.Fatalf("events %s", got)
	}
}

func TestDictationSendsOpenRouterErrors(t *testing.T) {
	events := recordDictation(t)
	client := testOpenRouter(t, func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusPaymentRequired) })
	d := launchFakeCapture(t, openRouterMinSamples, client)
	waitForRecording(t, events)
	if got := d.Finish("token"); got.Final {
		t.Fatalf("finish heard %+v", got)
	}
	if got := states(events()); got != "recording transcribing error(Your OpenRouter account is out of credits.) stopped" {
		t.Fatalf("events %s", got)
	}
}

// herdrup losing the foreground during the upload doesn't cancel it: the
// transcript still arrives; before Finish it stops the recording.
func TestDictationLosingTheForegroundKeepsTheOpenRouterUpload(t *testing.T) {
	events := recordDictation(t)
	entered, release := make(chan struct{}), make(chan struct{})
	client := testOpenRouter(t, func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.ReadAll(r.Body)
		close(entered)
		<-release
		_, _ = io.WriteString(w, `{"choices":[{"message":{"content":"Still heard."},"finish_reason":"stop"}]}`)
	})
	d := launchFakeCapture(t, openRouterMinSamples, client)
	waitForRecording(t, events)
	finished := make(chan DictationResult, 1)
	go func() { finished <- d.Finish("token") }()
	<-entered
	d.stopRecording()
	close(release)
	if got := <-finished; got != (DictationResult{Text: "Still heard.", Final: true}) {
		t.Fatalf("finish heard %+v", got)
	}

	recording := recordDictation(t)
	d = launchFakeCapture(t, openRouterMinSamples, client)
	waitForRecording(t, recording)
	d.stopRecording()
	if got := states(recording()); got != "recording stopped" {
		t.Fatalf("events %s", got)
	}
}

// Stop during the upload cancels it: nothing is heard, no error is shown.
func TestDictationStopCancelsTheOpenRouterUpload(t *testing.T) {
	events := recordDictation(t)
	entered := make(chan struct{})
	client := testOpenRouter(t, func(_ http.ResponseWriter, r *http.Request) {
		// The server notices the client went only once the body is read.
		_, _ = io.ReadAll(r.Body)
		close(entered)
		<-r.Context().Done()
	})
	d := launchFakeCapture(t, openRouterMinSamples, client)
	waitForRecording(t, events)
	finished := make(chan DictationResult, 1)
	go func() { finished <- d.Finish("token") }()
	<-entered
	d.Stop("token")
	if got := <-finished; got != (DictationResult{}) {
		t.Fatalf("finish heard %+v", got)
	}
	if got := states(events()); got != "recording transcribing stopped" {
		t.Fatalf("events %s", got)
	}
}

// Live partial transcripts from the capture helper's local whisper preview are
// forwarded while recording, then replaced by OpenRouter's final transcript.
func TestDictationOpenRouterStreamsLivePartialsBeforeFinal(t *testing.T) {
	events := recordDictation(t)
	client := testOpenRouter(t, func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.ReadAll(r.Body)
		_, _ = io.WriteString(w, `{"choices":[{"message":{"content":"Tell alpha to run the tests."},"finish_reason":"stop"}]}`)
	})
	t.Setenv("HERDRUP_FAKE_PARTIALS", "tell alpha|tell alpha run the tests")
	d := launchFakeCapture(t, openRouterMinSamples, client)
	deadline := time.Now().Add(10 * time.Second)
	for len(events()) < 3 {
		if time.Now().After(deadline) {
			t.Fatalf("partials did not arrive: %s", states(events()))
		}
		time.Sleep(time.Millisecond)
	}
	got := d.Finish("token")
	if got != (DictationResult{Text: "Tell alpha to run the tests.", Final: true}) {
		t.Fatalf("finish heard %+v", got)
	}
	want := "recording recording(tell alpha) recording(tell alpha run the tests) transcribing final(Tell alpha to run the tests.) stopped"
	if got := states(events()); got != want {
		t.Fatalf("events = %q, want %q", got, want)
	}
}

// If OpenRouter fails after live partials were streamed, Finish returns an
// empty result rather than treating the unfinalized preview as OpenRouter's.
func TestDictationOpenRouterErrorDoesNotReturnPreviewAsResult(t *testing.T) {
	events := recordDictation(t)
	client := testOpenRouter(t, func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusPaymentRequired) })
	t.Setenv("HERDRUP_FAKE_PARTIALS", "tell alpha")
	d := launchFakeCapture(t, openRouterMinSamples, client)
	deadline := time.Now().Add(10 * time.Second)
	for len(events()) < 2 {
		if time.Now().After(deadline) {
			t.Fatalf("partial did not arrive: %s", states(events()))
		}
		time.Sleep(time.Millisecond)
	}
	if got := d.Finish("token"); got != (DictationResult{}) {
		t.Fatalf("finish heard %+v, want empty", got)
	}
	want := "recording recording(tell alpha) transcribing error(Your OpenRouter account is out of credits.) stopped"
	if got := states(events()); got != want {
		t.Fatalf("events = %q, want %q", got, want)
	}
}

func gzipBytes(t *testing.T, payload []byte) (compressed []byte, sha string) {
	t.Helper()
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	if _, err := gz.Write(payload); err != nil {
		t.Fatal(err)
	}
	if err := gz.Close(); err != nil {
		t.Fatal(err)
	}
	compressed = buf.Bytes()
	sum := sha256.Sum256(compressed)
	return compressed, hex.EncodeToString(sum[:])
}

func TestTinyASRPackForLocale(t *testing.T) {
	cases := []struct {
		locale   string
		wantPack string
		wantLang string
		wantOK   bool
	}{
		{"en-US", "en-es-it-pt.tzf", "en", true},
		{"it_IT", "en-es-it-pt.tzf", "it", true},
		{"es", "en-es-it-pt.tzf", "es", true},
		{"pt-BR", "en-es-it-pt.tzf", "pt", true},
		{"fr-FR", "fr-de.tzf", "fr", true},
		{"zh-TW", "zh.tzf", "zh-Hant", true},
		{"zh-CN", "zh.tzf", "zh-Hans", true},
		{"nb-NO", "nl-sv-no-da-is-af.tzf", "no-Bokmål", true},
		{"nn-NO", "nl-sv-no-da-is-af.tzf", "no-Nynorsk", true},
		{"eo", "", "", false},
		{"", "", "", false},
	}
	for _, tc := range cases {
		pack, lang, ok := tinyASRPackForLocale(tc.locale)
		if ok != tc.wantOK || pack.Name != tc.wantPack || lang != tc.wantLang {
			t.Errorf("tinyASRPackForLocale(%q) = (%q, %q, %v), want (%q, %q, %v)",
				tc.locale, pack.Name, lang, ok, tc.wantPack, tc.wantLang, tc.wantOK)
		}
		if ok && (pack.Size <= 0 || len(pack.SHA256) != 64 || !strings.HasPrefix(pack.URL, tinyASRBaseURL)) {
			t.Errorf("pack %q has invalid pin: %+v", pack.Name, pack)
		}
	}
}

func TestDownloadVerifiedGzipRefusesWrongHashAndSize(t *testing.T) {
	goodGz, goodSHA := gzipBytes(t, []byte("unpacked-model-bytes"))
	badGz, _ := gzipBytes(t, []byte("tampered-model-bytes"))

	var body []byte
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write(body)
	}))
	defer srv.Close()

	dir := t.TempDir()
	dest := filepath.Join(dir, "pack.tzf")
	spec := tinyASRFile{Name: "pack.tzf", URL: srv.URL + "/pack.tzf.gz", Size: int64(len(goodGz)), SHA256: goodSHA}

	// Wrong hash (same or different size): refused, no destination or temp file left behind.
	body = badGz
	if err := downloadVerifiedGzip(context.Background(), srv.Client(), spec, dest); err == nil {
		t.Fatal("expected checksum/size error for tampered payload")
	}
	if entries, _ := os.ReadDir(dir); len(entries) != 0 {
		t.Fatalf("leftover files after failed download: %v", entries)
	}

	// Truncated response: refused.
	body = goodGz[:len(goodGz)-4]
	if err := downloadVerifiedGzip(context.Background(), srv.Client(), spec, dest); err == nil {
		t.Fatal("expected error for truncated payload")
	}
	if _, err := os.Stat(dest); !os.IsNotExist(err) {
		t.Fatalf("destination exists after truncated download: %v", err)
	}

	// Exact pinned bytes: accepted and atomically renamed into place.
	body = goodGz
	if err := downloadVerifiedGzip(context.Background(), srv.Client(), spec, dest); err != nil {
		t.Fatalf("valid download failed: %v", err)
	}
	got, err := os.ReadFile(dest)
	if err != nil || string(got) != "unpacked-model-bytes" {
		t.Fatalf("unpacked file = %q, %v", got, err)
	}
}

func TestPackDownloadErrorNamesTheFileAndNoFolder(t *testing.T) {
	srv := httptest.NewServer(http.NotFoundHandler())
	defer srv.Close()
	dir := filepath.Join(t.TempDir(), "Person Name")
	spec := tinyASRFile{Name: "vad.onnx", URL: srv.URL + "/vad.onnx.gz", Size: 1, SHA256: strings.Repeat("0", 64)}
	store := &tinyASRPackStore{dir: dir, client: srv.Client()}
	failure := func() string {
		t.Helper()
		err := store.downloadFile(t.Context(), spec, filepath.Join(dir, "tinyasr", spec.Name))
		if err == nil {
			t.Fatal("the download did not fail")
		}
		if !strings.HasPrefix(err.Error(), "vad.onnx: ") || strings.Contains(err.Error(), "Person Name") {
			t.Errorf("unexpected error text: %v", err)
		}
		return err.Error()
	}
	if got := failure(); !strings.Contains(got, "HTTP 404") {
		t.Errorf("the status is missing: %s", got)
	}
	// A file where the folder should be: the folder can't be made.
	if err := os.RemoveAll(dir); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(dir, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if got := failure(); !strings.Contains(got, "mkdir") {
		t.Errorf("the failed step is missing: %s", got)
	}
}

func TestPackStoreRemovesWhatAnEarlierQuitLeftBehind(t *testing.T) {
	dataDir := t.TempDir()
	dir := filepath.Join(dataDir, "speech", "tinyasr")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	old, running := filepath.Join(dir, ".tinyasr-1.tmp"), filepath.Join(dir, ".tinyasr-2.tmp")
	pack := filepath.Join(dir, "en.tzf")
	for _, path := range []string{old, running, pack} {
		if err := os.WriteFile(path, []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	past := time.Now().Add(-2 * tinyASRDownloadTimeout)
	for _, path := range []string{old, pack} {
		if err := os.Chtimes(path, past, past); err != nil {
			t.Fatal(err)
		}
	}

	// Also when every file is there already and nothing is downloaded.
	newTinyASRPackStore(dataDir)

	if _, err := os.Stat(old); !os.IsNotExist(err) {
		t.Errorf("the abandoned partial file is still there: %v", err)
	}
	for _, path := range []string{running, pack} {
		if _, err := os.Stat(path); err != nil {
			t.Errorf("%s must stay: %v", filepath.Base(path), err)
		}
	}
}

func TestDictationFallsBackToWhisperUntilPackReady(t *testing.T) {
	vadGz, vadSHA := gzipBytes(t, []byte("vad-data"))
	packGz, packSHA := gzipBytes(t, []byte("pack-data"))

	var failPack atomic.Bool
	failPack.Store(true)
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		switch r.URL.Path {
		case "/silero_vad.onnx.gz":
			_, _ = w.Write(vadGz)
		case "/en-es-it-pt.tzf.gz":
			if failPack.Load() {
				w.WriteHeader(http.StatusBadGateway)
				return
			}
			_, _ = w.Write(packGz)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	store := &tinyASRPackStore{
		dir:    filepath.Join(t.TempDir(), "speech", "tinyasr"),
		client: srv.Client(),
		vadFile: tinyASRFile{
			Name:   "silero_vad.onnx",
			URL:    srv.URL + "/silero_vad.onnx.gz",
			Size:   int64(len(vadGz)),
			SHA256: vadSHA,
		},
		lookup: func(locale string) (tinyASRFile, string, bool) {
			if locale == "it-IT" {
				return tinyASRFile{
					Name:   "en-es-it-pt.tzf",
					URL:    srv.URL + "/en-es-it-pt.tzf.gz",
					Size:   int64(len(packGz)),
					SHA256: packSHA,
				}, "it", true
			}
			return tinyASRFile{}, "", false
		},
		inFlight: map[string]bool{},
	}
	d := &Dictation{packs: store}
	plan := dictationPlan{engine: voiceEngineOnDevice, terms: []string{"Alpha", "HerdrUp"}}
	vocab := DictationVocabulary{ActiveAgent: "Alpha", Topic: "Deploy"}

	// Unsupported language: uses whisper and makes no download requests.
	args, _ := d.helperArgs(plan, "/res/ggml-tiny.bin", "eo", vocab)
	store.wg.Wait()
	if slices.Contains(args, "--tinyasr") || hits.Load() != 0 {
		t.Fatalf("unsupported language got args=%v hits=%d", args, hits.Load())
	}

	// First dictation in Italian: falls back to whisper while background download runs (and fails on 502).
	args, _ = d.helperArgs(plan, "/res/ggml-tiny.bin", "it-IT", vocab)
	if slices.Contains(args, "--tinyasr") {
		t.Fatalf("first dictation should fall back to whisper, got args=%v", args)
	}
	store.wg.Wait()

	// Next dictation after failed download: still falls back to whisper, and retries the download once.
	failPack.Store(false)
	args, _ = d.helperArgs(plan, "/res/ggml-tiny.bin", "it-IT", vocab)
	if slices.Contains(args, "--tinyasr") {
		t.Fatalf("dictation while retry runs should still fall back to whisper, got args=%v", args)
	}
	store.wg.Wait()

	// Subsequent dictation: pack and VAD are on disk, so TinyASR is used with context env vars.
	args, env := d.helperArgs(plan, "/res/ggml-tiny.bin", "it-IT", vocab)
	wantArgs := []string{
		"--tinyasr",
		filepath.Join(store.dir, "en-es-it-pt.tzf"),
		filepath.Join(store.dir, "silero_vad.onnx"),
		"--tinyasr-lang", "it",
		"/res/ggml-tiny.bin", "it-IT",
	}
	if !slices.Equal(args, wantArgs) {
		t.Fatalf("args = %v, want %v", args, wantArgs)
	}
	if !slices.Contains(env, "HERDRUP_SPEECH_CONTEXT_TITLE=Alpha Deploy") ||
		!slices.Contains(env, "HERDRUP_SPEECH_CONTEXT_TERMS=Alpha, HerdrUp") {
		t.Fatalf("env = %v", env)
	}
}

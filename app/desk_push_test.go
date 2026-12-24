package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/jerryfane/herdrup-desktop/internal/engine"
	"github.com/jerryfane/herdrup-desktop/internal/herdrapi"
)

type fakePushTransport struct {
	mu    sync.Mutex
	calls []struct {
		method string
		params json.RawMessage
	}
}

func (f *fakePushTransport) Call(_ context.Context, method string, params any, out any) error {
	b, _ := json.Marshal(params)
	f.mu.Lock()
	f.calls = append(f.calls, struct {
		method string
		params json.RawMessage
	}{method: method, params: b})
	f.mu.Unlock()
	if raw, ok := out.(*json.RawMessage); ok {
		*raw = json.RawMessage(`{"type":"ok"}`)
	}
	return nil
}

func (f *fakePushTransport) OpenStream(context.Context, string, any) (engine.Stream, error) {
	return nil, context.Canceled
}

func (f *fakePushTransport) Done() <-chan struct{} { return nil }

func TestAndroidDeviceTokenIDIsValidHerdrHex(t *testing.T) {
	id := androidDeviceTokenID("fcm_token:APA91bFakeRegistrationToken-123_456")
	if len(id) != 64 {
		t.Fatalf("len(id) = %d, want 64", len(id))
	}
	for _, c := range id {
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			t.Fatalf("non-hex character %q in %q", c, id)
		}
	}
}

func TestMobilePushEnrollSyncAndUnregisterOwnerAndGuest(t *testing.T) {
	var enrollHits int
	var gotPlatform, gotToken string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/enroll" || r.Method != http.MethodPost {
			http.Error(w, "not found", http.StatusNotFound)
			return
		}
		var body struct {
			Kind     string `json:"kind"`
			Platform string `json:"platform"`
			Token    string `json:"token"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		enrollHits++
		gotPlatform, gotToken = body.Platform, body.Token
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"capability":"hpr1.sealedAndroidCap123"}`))
	}))
	defer srv.Close()

	d := newDesk(t.TempDir())
	d.mobilePush.init("android", srv.URL)
	d.mobilePush.httpClient = srv.Client()

	// Owner connection path.
	ownerTr := &fakePushTransport{}
	ownerClient := engine.New(ownerTr)
	d.mu.Lock()
	d.link = &link{
		id:      "host:22",
		session: "default",
		watch:   &boardWatch{session: "default", client: ownerClient},
	}
	d.mu.Unlock()

	if err := d.SetPaneMuted("p99", true); err != nil {
		t.Fatal(err)
	}
	if err := d.onMobilePushToken(context.Background(), "fcm-tok-1"); err != nil {
		t.Fatalf("onMobilePushToken: %v", err)
	}
	if enrollHits != 1 || gotPlatform != "android" || gotToken != "fcm-tok-1" {
		t.Fatalf("enroll = (%d, %q, %q), want (1, android, fcm-tok-1)", enrollHits, gotPlatform, gotToken)
	}

	ownerTr.mu.Lock()
	if len(ownerTr.calls) == 0 {
		ownerTr.mu.Unlock()
		t.Fatal("expected notifications.register_device call on owner client")
	}
	lastOwner := ownerTr.calls[len(ownerTr.calls)-1]
	ownerTr.mu.Unlock()
	if lastOwner.method != "notifications.register_device" {
		t.Fatalf("method = %q, want notifications.register_device", lastOwner.method)
	}
	var reg herdrapi.NotificationsRegisterDeviceParams
	if err := json.Unmarshal(lastOwner.params, &reg); err != nil {
		t.Fatal(err)
	}
	if reg.Platform != "android" || reg.DeviceToken != androidDeviceTokenID("fcm-tok-1") {
		t.Fatalf("unexpected registration: %+v", reg)
	}
	if reg.RelayCapability == nil || *reg.RelayCapability != "hpr1.sealedAndroidCap123" {
		t.Fatalf("relay capability = %v", reg.RelayCapability)
	}
	if !reg.NotifyNeedsInput || !reg.NotifyDies || !reg.NotifyGram || reg.NotifyFinishes {
		t.Fatalf("unexpected notification prefs: %+v", reg)
	}
	if len(reg.MutedPanes) != 1 || reg.MutedPanes[0] != "p99" {
		t.Fatalf("muted_panes = %v, want [p99]", reg.MutedPanes)
	}

	// Same token does not re-hit /v1/enroll.
	if err := d.onMobilePushToken(context.Background(), "fcm-tok-1"); err != nil {
		t.Fatalf("second onMobilePushToken: %v", err)
	}
	if enrollHits != 1 {
		t.Fatalf("enrollHits = %d, want 1 (cached)", enrollHits)
	}

	// Guest connection path reuses notifications.register_device too.
	guestTr := &fakePushTransport{}
	guestClient := engine.New(guestTr)
	d.mu.Lock()
	d.link = &link{id: "guest:g1", grantID: "g1", guestClient: guestClient}
	d.mu.Unlock()
	if err := d.syncMobilePush(context.Background()); err != nil {
		t.Fatalf("guest syncMobilePush: %v", err)
	}
	guestTr.mu.Lock()
	if len(guestTr.calls) != 1 || guestTr.calls[0].method != "notifications.register_device" {
		guestTr.mu.Unlock()
		t.Fatalf("guest calls = %+v, want 1 notifications.register_device", guestTr.calls)
	}
	guestTr.mu.Unlock()

	// Unregister sends notifications.unregister_device with the hex token ID.
	d.unregisterMobilePush(guestClient)
	guestTr.mu.Lock()
	if len(guestTr.calls) != 2 || guestTr.calls[1].method != "notifications.unregister_device" {
		guestTr.mu.Unlock()
		t.Fatalf("guest calls after unregister = %+v", guestTr.calls)
	}
	var unreg herdrapi.NotificationsUnregisterDeviceParams
	if err := json.Unmarshal(guestTr.calls[1].params, &unreg); err != nil {
		guestTr.mu.Unlock()
		t.Fatal(err)
	}
	guestTr.mu.Unlock()
	if unreg.DeviceToken != androidDeviceTokenID("fcm-tok-1") {
		t.Fatalf("unreg token = %q", unreg.DeviceToken)
	}
}

func TestMobilePushRejectsInvalidRelayCapability(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"capability":"bad-prefix"}`))
	}))
	defer srv.Close()

	d := newDesk(t.TempDir())
	d.mobilePush.init("android", srv.URL)
	d.mobilePush.httpClient = srv.Client()

	err := d.onMobilePushToken(context.Background(), "fcm-tok")
	if err == nil || !strings.Contains(err.Error(), "invalid capability") {
		t.Fatalf("err = %v, want invalid capability error", err)
	}
}

func TestMobilePushRetriesEnrollmentOnReconnect(t *testing.T) {
	var attempts int
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		attempts++
		if attempts == 1 {
			http.Error(w, "offline", http.StatusServiceUnavailable)
			return
		}
		_, _ = w.Write([]byte(`{"capability":"hpr1.retryCap456"}`))
	}))
	defer srv.Close()

	d := newDesk(t.TempDir())
	d.mobilePush.init("android", srv.URL)
	d.mobilePush.httpClient = srv.Client()

	if err := d.onMobilePushToken(context.Background(), "fcm-offline-tok"); err == nil {
		t.Fatal("expected initial enroll to fail while relay returns 503")
	}

	tr := &fakePushTransport{}
	client := engine.New(tr)
	d.mu.Lock()
	d.link = &link{id: "host:22", session: "default", watch: &boardWatch{session: "default", client: client}}
	d.mu.Unlock()

	if err := d.syncMobilePush(context.Background()); err != nil {
		t.Fatalf("syncMobilePush retry: %v", err)
	}
	if attempts != 2 {
		t.Fatalf("attempts = %d, want 2", attempts)
	}
	tr.mu.Lock()
	defer tr.mu.Unlock()
	if len(tr.calls) != 1 || tr.calls[0].method != "notifications.register_device" {
		t.Fatalf("calls = %+v, want 1 notifications.register_device", tr.calls)
	}
}

func TestHandleMobilePushOpenedRoutesToPendingAgent(t *testing.T) {
	d := newDesk(t.TempDir())
	d.mu.Lock()
	d.link = &link{id: "dev2306:22", session: "default"}
	d.mu.Unlock()

	target, ok := d.handleMobilePushOpened([]byte(`{"pane_id":"p42"}`))
	if !ok {
		t.Fatal("expected handleMobilePushOpened to succeed")
	}
	if target.MachineID != "dev2306:22" || target.Session != sessionKey("default") || target.PaneID != "p42" {
		t.Fatalf("target = %+v", target)
	}
	pending := d.PendingAgent()
	if pending == nil || *pending != target {
		t.Fatalf("PendingAgent = %+v, want %+v", pending, target)
	}
}

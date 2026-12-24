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
	mu      sync.Mutex
	onCall  func(method string, params json.RawMessage)
	calls   []fakePushCall
}

type fakePushCall struct {
	method string
	params json.RawMessage
}

func (f *fakePushTransport) Call(_ context.Context, method string, params any, out any) error {
	b, _ := json.Marshal(params)
	if f.onCall != nil {
		f.onCall(method, b)
	}
	f.mu.Lock()
	f.calls = append(f.calls, fakePushCall{method: method, params: b})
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

func TestMobilePushEnrollSyncPrefsMutedGuestAndUnregister(t *testing.T) {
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
	d.mobilePush.init(srv.URL)
	d.mobilePush.httpClient = srv.Client()

	// Owner connection path with "Only my requests" finishes + one pane mute + one guest share mute.
	ownerTr := &fakePushTransport{}
	ownerClient := engine.New(ownerTr)
	d.mu.Lock()
	d.link = &link{
		id:      "host:22",
		session: "default",
		watch:   &boardWatch{session: "default", client: ownerClient},
	}
	d.mu.Unlock()

	if err := d.SetFinishNotifications("mine"); err != nil {
		t.Fatal(err)
	}
	if err := d.SetPaneMuted("p99", true); err != nil {
		t.Fatal(err)
	}
	if err := d.SetPaneMuted("guest:g1", true); err != nil {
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
	if !reg.NotifyFinishes || reg.NotifyFinishesMineOnly == nil || !*reg.NotifyFinishesMineOnly {
		t.Fatalf("expected notify_finishes=true and notify_finishes_mine_only=true, got %+v", reg)
	}
	// Share mute keys ("guest:g1") must never leak into muted_panes.
	if len(reg.MutedPanes) != 1 || reg.MutedPanes[0] != "p99" {
		t.Fatalf("muted_panes = %v, want [p99] only (no guest:g1)", reg.MutedPanes)
	}

	// Same token does not re-hit /v1/enroll.
	if err := d.onMobilePushToken(context.Background(), "fcm-tok-1"); err != nil {
		t.Fatalf("second onMobilePushToken: %v", err)
	}
	if enrollHits != 1 {
		t.Fatalf("enrollHits = %d, want 1 (cached)", enrollHits)
	}

	// Connected to muted guest share g1 -> unregisters instead of registering.
	guestTr := &fakePushTransport{}
	guestClient := engine.New(guestTr)
	d.mu.Lock()
	d.link = &link{id: "guest:g1", grantID: "g1", guestClient: guestClient}
	d.mu.Unlock()
	if err := d.syncMobilePush(context.Background()); err != nil {
		t.Fatalf("muted guest syncMobilePush: %v", err)
	}
	guestTr.mu.Lock()
	if len(guestTr.calls) != 1 || guestTr.calls[0].method != "notifications.unregister_device" {
		guestTr.mu.Unlock()
		t.Fatalf("muted guest calls = %+v, want 1 notifications.unregister_device", guestTr.calls)
	}
	guestTr.mu.Unlock()

	// Unmuting share g1 re-registers on the guest connection.
	if err := d.SetPaneMuted("guest:g1", false); err != nil {
		t.Fatal(err)
	}
	if err := d.syncMobilePush(context.Background()); err != nil {
		t.Fatalf("unmuted guest syncMobilePush: %v", err)
	}
	guestTr.mu.Lock()
	lastGuest := guestTr.calls[len(guestTr.calls)-1]
	guestTr.mu.Unlock()
	if lastGuest.method != "notifications.register_device" {
		t.Fatalf("unmuted guest last method = %q, want notifications.register_device", lastGuest.method)
	}

	// Explicit unregister sends notifications.unregister_device with the hex token ID.
	d.unregisterMobilePush(guestClient, "guest:g1")
	guestTr.mu.Lock()
	afterUnreg := guestTr.calls[len(guestTr.calls)-1]
	guestTr.mu.Unlock()
	if afterUnreg.method != "notifications.unregister_device" {
		t.Fatalf("afterUnreg method = %q, want notifications.unregister_device", afterUnreg.method)
	}
	var unreg herdrapi.NotificationsUnregisterDeviceParams
	if err := json.Unmarshal(afterUnreg.params, &unreg); err != nil {
		t.Fatal(err)
	}
	if unreg.DeviceToken != androidDeviceTokenID("fcm-tok-1") {
		t.Fatalf("unreg token = %q", unreg.DeviceToken)
	}
}

func TestMobilePushSerializedSyncPreventsStaleOverwrite(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"capability":"hpr1.serialCap"}`))
	}))
	defer srv.Close()

	d := newDesk(t.TempDir())
	d.mobilePush.init(srv.URL)
	d.mobilePush.httpClient = srv.Client()

	firstStarted := make(chan struct{})
	releaseFirst := make(chan struct{})
	var callNum int
	var mu sync.Mutex
	tr := &fakePushTransport{
		onCall: func(method string, _ json.RawMessage) {
			if method != "notifications.register_device" {
				return
			}
			mu.Lock()
			callNum++
			n := callNum
			mu.Unlock()
			if n == 2 { // first call is initial onMobilePushToken; second is SetPaneMuted(true)
				close(firstStarted)
				<-releaseFirst
			}
		},
	}
	client := engine.New(tr)
	d.mu.Lock()
	d.link = &link{id: "host:22", session: "default", watch: &boardWatch{session: "default", client: client}}
	d.mu.Unlock()

	if err := d.onMobilePushToken(context.Background(), "fcm-serial"); err != nil {
		t.Fatal(err)
	}

	// Mute p1 (blocks in flight), then immediately unmute p1 before first finishes.
	if err := d.SetPaneMuted("p1", true); err != nil {
		t.Fatal(err)
	}
	<-firstStarted
	if err := d.SetPaneMuted("p1", false); err != nil {
		t.Fatal(err)
	}
	close(releaseFirst)

	// Drain via a synchronous sync so the coalesced worker finishes cleanly.
	if err := d.syncMobilePush(context.Background()); err != nil {
		t.Fatal(err)
	}

	tr.mu.Lock()
	last := tr.calls[len(tr.calls)-1]
	tr.mu.Unlock()
	var reg herdrapi.NotificationsRegisterDeviceParams
	if err := json.Unmarshal(last.params, &reg); err != nil {
		t.Fatal(err)
	}
	if len(reg.MutedPanes) != 0 {
		t.Fatalf("final daemon muted_panes = %v, want [] (stale mute must not overwrite unmute)", reg.MutedPanes)
	}
}

func TestMobilePushRejectsInvalidRelayCapability(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"capability":"bad-prefix"}`))
	}))
	defer srv.Close()

	d := newDesk(t.TempDir())
	d.mobilePush.init(srv.URL)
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
	d.mobilePush.init(srv.URL)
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

func TestHandleMobilePushOpenedColdStartWrongMachineGuestAndGram(t *testing.T) {
	// 1. Cold start (no link yet): tap is held and resolved when board arrives.
	d := newDesk(t.TempDir())
	if _, ok := d.handleMobilePushOpened([]byte(`{"pane_id":"p42","workspace_id":"w1"}`)); !ok {
		t.Fatal("expected cold-start tap to be accepted and deferred")
	}
	if d.PendingAgent() != nil {
		t.Fatal("expected PendingAgent to remain nil until matching board connects")
	}

	// Connecting to another machine whose board does NOT have p42 must NOT misroute.
	d.mu.Lock()
	d.link = &link{
		id:      "other:22",
		session: "default",
		agents:  []herdrapi.AgentInfo{{PaneID: "p99"}},
	}
	d.mu.Unlock()
	d.resolvePendingPushTap()
	if d.PendingAgent() != nil {
		t.Fatalf("misrouted p42 onto other:22: %+v", d.PendingAgent())
	}

	// Connecting to the machine whose board DOES have p42 resolves the deferred tap.
	d.mu.Lock()
	d.link = &link{
		id:      "dev2306:22",
		session: "default",
		agents:  []herdrapi.AgentInfo{{PaneID: "p42"}},
	}
	d.mu.Unlock()
	d.resolvePendingPushTap()
	pending := d.PendingAgent()
	if pending == nil || pending.MachineID != "dev2306:22" || pending.PaneID != "p42" {
		t.Fatalf("PendingAgent after matching board = %+v", pending)
	}

	// 2. Guest alert routes to guest:<grantID>.
	target, ok := d.handleMobilePushOpened([]byte(`{"herdr_guest":{"grant_id":"g7"},"pane_id":"p7"}`))
	if !ok || target.MachineID != "guest:g7" || target.PaneID != "p7" {
		t.Fatalf("guest tap = (%+v, %v)", target, ok)
	}

	// 3. Gram alert opens Gram tab.
	if _, ok := d.handleMobilePushOpened([]byte(`{"type":"gram","gram_id":"gm-1"}`)); !ok {
		t.Fatal("expected gram tap to succeed")
	}
	if !d.PendingGram() {
		t.Fatal("expected PendingGram() == true after gram tap")
	}
	d.GramOpened()
	if d.PendingGram() {
		t.Fatal("expected PendingGram() == false after GramOpened()")
	}
}

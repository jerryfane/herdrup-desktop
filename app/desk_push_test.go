package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jerryfane/herdrup-desktop/internal/engine"
	"github.com/jerryfane/herdrup-desktop/internal/guest"
	"github.com/jerryfane/herdrup-desktop/internal/herdrapi"
)

type fakePushTransport struct {
	mu     sync.Mutex
	err    error // what every call fails with, a host out of reach
	onCall func(method string, params json.RawMessage)
	calls  []fakePushCall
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
	if f.err != nil {
		return f.err
	}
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

	// Repeated guest status polls must not re-send unregister_device while muted.
	d.syncMobilePushIfNewClientAsync()
	time.Sleep(30 * time.Millisecond)
	guestTr.mu.Lock()
	if len(guestTr.calls) != 1 {
		guestTr.mu.Unlock()
		t.Fatalf("muted guest repeat poll calls = %d, want 1", len(guestTr.calls))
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
	d.unregisterMobilePush(guestClient, "guest:g1", "", "g1")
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

	// 2. Real herdr guest alerts (single-agent via guestStore + folder target + guest Gram,
	// both as native JSON objects and stringified FCM data).
	hostID := "AAAAAAAAAAAAAAAAAAAAAA" // 16 zero bytes, base64url unpadded
	access := guest.Access{
		GuestID:      "g7",
		GuestName:    "visitor",
		MachineLabel: "Lab",
		OwnerName:    "Owner",
		AgentName:    "builder",
		AgentTarget:  "%3",
		Endpoint:     guest.Endpoint{Relay: "https://relay.example", HostID: hostID, HostPublicKey: make([]byte, 32)},
		AcceptedAt:   time.Now(),
	}
	if err := d.guestStore.Save(access); err != nil {
		t.Fatal(err)
	}
	target, ok := d.handleMobilePushOpened([]byte(`{"herdr_guest":{"host_id":"` + hostID + `","guest_id":"g7","kind":"status"}}`))
	if !ok || target.MachineID != "guest:"+hostID+"/g7" || target.PaneID != "%3" {
		t.Fatalf("real single-agent guest tap = (%+v, %v)", target, ok)
	}
	target, ok = d.handleMobilePushOpened([]byte(`{"herdr_guest":"{\"host_id\":\"` + hostID + `\",\"guest_id\":\"g7\",\"kind\":\"status\",\"folder_id\":\"f1\",\"target\":\"%9\"}"}`))
	if !ok || target.MachineID != "guest:"+hostID+"/g7" || target.PaneID != "%9" {
		t.Fatalf("FCM folder guest tap = (%+v, %v)", target, ok)
	}
	if _, ok := d.handleMobilePushOpened([]byte(`{"herdr_guest":"{\"host_id\":\"` + hostID + `\",\"guest_id\":\"g7\",\"kind\":\"gram\",\"gram_id\":\"gm-9\"}"}`)); !ok {
		t.Fatal("expected FCM guest gram tap to succeed")
	}
	if got := d.PendingGram(); got != "guest:"+hostID+"/g7" {
		t.Fatalf("PendingGram() after guest gram = %q, want guest:%s/g7", got, hostID)
	}
	d.GramOpened()

	// 3. Real herdr owner Gram alert (boolean true and FCM string "true") opens owner Gram.
	for _, raw := range []string{
		`{"gram":true,"pane_id":"","workspace_id":""}`,
		`{"gram":"true","pane_id":"","workspace_id":""}`,
	} {
		if _, ok := d.handleMobilePushOpened([]byte(raw)); !ok {
			t.Fatalf("expected owner gram tap %s to succeed", raw)
		}
		if got := d.PendingGram(); got != "owner" {
			t.Fatalf("PendingGram() for %s = %q, want owner", raw, got)
		}
		d.GramOpened()
		if got := d.PendingGram(); got != "" {
			t.Fatalf("PendingGram() after GramOpened() = %q, want empty", got)
		}
	}
}

func TestHandleMobilePushOpenedMultiMachineDisambiguation(t *testing.T) {
	d := newDesk(t.TempDir())
	m1 := Machine{Host: "alpha.example", Port: 22, User: "root", KeyPath: "/tmp/k1"}
	m2 := Machine{Host: "beta.example", Port: 22, User: "root", KeyPath: "/tmp/k2"}
	if err := d.store(machineStore{Machines: []Machine{m1, m2}}); err != nil {
		t.Fatal(err)
	}
	id1, id2 := machineID(m1), machineID(m2)
	d.mobilePush.noteOriginMachine(id1, "origin-alpha")
	d.mobilePush.noteOriginMachine(id2, "origin-beta")

	// Connected to alpha with w1:p1 on board.
	d.mu.Lock()
	d.link = &link{
		id:      id1,
		session: "default",
		agents:  []herdrapi.AgentInfo{{PaneID: "w1:p1"}},
	}
	d.mu.Unlock()

	// Without machine_id across 2 saved machines, w1:p1 is ambiguous and must NOT misroute.
	if _, ok := d.handleMobilePushOpened([]byte(`{"pane_id":"w1:p1","workspace_id":"w1"}`)); ok {
		t.Fatal("expected ambiguous multi-machine pane_id without machine_id to be rejected")
	}

	// With machine_id matching origin-beta, routes accurately to beta (even while connected to alpha).
	target, ok := d.handleMobilePushOpened([]byte(`{"pane_id":"w1:p1","machine_id":"origin-beta"}`))
	if !ok || target.MachineID != id2 || target.PaneID != "w1:p1" {
		t.Fatalf("origin-beta tap = (%+v, %v), want machine %s", target, ok, id2)
	}

	// With herdr_ask.machine_id (stringified FCM), routes accurately to alpha.
	target, ok = d.handleMobilePushOpened([]byte(`{"pane_id":"w1:p1","herdr_ask":"{\"machine_id\":\"origin-alpha\"}"}`))
	if !ok || target.MachineID != id1 || target.PaneID != "w1:p1" {
		t.Fatalf("herdr_ask origin-alpha tap = (%+v, %v), want machine %s", target, ok, id1)
	}
}

func TestRemoveDisconnectedOwnerMachineUnregistersPush(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"capability":"hpr1.offlineUnregCap"}`))
	}))
	defer srv.Close()

	d := newDesk(t.TempDir())
	d.mobilePush.init(srv.URL)
	d.mobilePush.httpClient = srv.Client()

	m := Machine{Host: "offline.example", Port: 22, User: "root", KeyPath: "/tmp/key"}
	if err := d.store(machineStore{Machines: []Machine{m}}); err != nil {
		t.Fatal(err)
	}
	mid := machineID(m)

	if err := d.onMobilePushToken(context.Background(), "fcm-offline-remove"); err != nil {
		t.Fatal(err)
	}
	d.mobilePush.markRegistered(mid, mid)

	unregDone := make(chan string, 1)
	ended := make(chan struct{})
	offlineTr := &fakePushTransport{
		onCall: func(method string, params json.RawMessage) {
			if method == "notifications.unregister_device" {
				var p herdrapi.NotificationsUnregisterDeviceParams
				_ = json.Unmarshal(params, &p)
				unregDone <- p.DeviceToken
			}
		},
	}
	d.mobilePush.dialOfflineOwner = func(_ context.Context, got Machine) (*engine.Client, func(), error) {
		if got.Host != m.Host {
			t.Errorf("dial host = %q, want %q", got.Host, m.Host)
		}
		return engine.New(offlineTr), func() { close(ended) }, nil
	}

	if err := d.RemoveMachine(mid); err != nil {
		t.Fatalf("RemoveMachine: %v", err)
	}
	// It still writes the registrations after the host's answer; the
	// test's folder goes only once it is done.
	defer func() { <-ended }()
	select {
	case tok := <-unregDone:
		if tok != androidDeviceTokenID("fcm-offline-remove") {
			t.Fatalf("unregistered token = %q, want %q", tok, androidDeviceTokenID("fcm-offline-remove"))
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for offline owner unregister_device")
	}
}

func TestResolveAndroidFirebaseConfigDefaultsAndOverrides(t *testing.T) {
	t.Setenv("HERDRUP_ANDROID_FIREBASE_PROJECT_ID", "")
	t.Setenv("HERDRUP_ANDROID_FIREBASE_APP_ID", "")
	t.Setenv("HERDRUP_ANDROID_FIREBASE_API_KEY", "")
	t.Setenv("HERDRUP_ANDROID_FIREBASE_SENDER_ID", "")

	// Default build config must be complete for com.jerryfane.herdrup / herdrup-9eb83.
	fb := resolveAndroidFirebaseConfig()
	if !fb.complete() {
		t.Fatalf("expected complete default Firebase config, got %+v", fb)
	}
	if fb.ProjectID != "herdrup-9eb83" || fb.SenderID != "541830934869" {
		t.Fatalf("unexpected default Firebase identifiers: %+v", fb)
	}
	if fb.AppID != "1:541830934869:android:bf12ddbab8b9308f683fdc" {
		t.Fatalf("unexpected default AppID: %q", fb.AppID)
	}

	// Build-time -ldflags override defaults.
	origProject := androidFirebaseProjectID
	t.Cleanup(func() { androidFirebaseProjectID = origProject })
	androidFirebaseProjectID = "ld-project"
	if got := resolveAndroidFirebaseConfig().ProjectID; got != "ld-project" {
		t.Fatalf("ld override = %q, want ld-project", got)
	}

	// Runtime env var overrides both defaults and -ldflags.
	t.Setenv("HERDRUP_ANDROID_FIREBASE_PROJECT_ID", "env-project")
	if got := resolveAndroidFirebaseConfig().ProjectID; got != "env-project" {
		t.Fatalf("env override = %q, want env-project", got)
	}
}

func TestHandleMobilePushOpenedColdStartPasswordHostAndPersistedOrigin(t *testing.T) {
	// 1. Single saved password-only owner host on cold start (d.link == nil):
	// legacy push carrying only pane_id resolves directly to that host so the
	// frontend prompts for its password instead of stalling on the host list.
	dir1 := t.TempDir()
	d1 := newDesk(dir1)
	pwHost := Machine{Host: "pw.example", Port: 22, User: "dev", Session: "work"}
	if err := d1.store(machineStore{Machines: []Machine{pwHost}, Active: machineID(pwHost)}); err != nil {
		t.Fatal(err)
	}
	target, ok := d1.handleMobilePushOpened([]byte(`{"pane_id":"%12","workspace_id":"w1"}`))
	if !ok {
		t.Fatal("expected cold-start tap on single password host to resolve")
	}
	wantID := machineID(pwHost)
	if target.MachineID != wantID || target.Session != "work" || target.PaneID != "%12" {
		t.Fatalf("target = %+v, want {MachineID:%s Session:work PaneID:%%12}", target, wantID)
	}
	pending := d1.PendingAgent()
	if pending == nil || *pending != target {
		t.Fatalf("PendingAgent() = %+v, want %+v", pending, target)
	}

	// 2. Multi-machine cold start across app restart: origin machine mapping
	// persisted by an earlier session resolves a tapped push for a password host.
	dir2 := t.TempDir()
	d2 := newDesk(dir2)
	mKey := Machine{Host: "paired.example", Port: 22, User: "root", KeyPath: "/tmp/k1"}
	mPw := Machine{Host: "pw2.example", Port: 2222, User: "ops"}
	if err := d2.store(machineStore{Machines: []Machine{mKey, mPw}}); err != nil {
		t.Fatal(err)
	}
	d2.mobilePush.noteOriginMachine(machineID(mPw), "origin-pw2")

	// Simulate app killed and relaunched cleanly with fresh in-memory Desk.
	d2Restarted := newDesk(dir2)
	target2, ok := d2Restarted.handleMobilePushOpened([]byte(`{"pane_id":"%7","machine_id":"origin-pw2","session":"main"}`))
	if !ok {
		t.Fatal("expected persisted origin tap after restart to resolve")
	}
	if target2.MachineID != machineID(mPw) || target2.Session != "main" || target2.PaneID != "%7" {
		t.Fatalf("restarted target = %+v, want machine %s session main pane %%7", target2, machineID(mPw))
	}
	// ActivateAgent fails unattended because mPw has no key file, keeping PendingAgent intact.
	if err := d2Restarted.ActivateAgent(target2); err == nil {
		t.Fatal("expected ActivateAgent without password to fail for password-only host")
	}
	if got := d2Restarted.PendingAgent(); got == nil || *got != target2 {
		t.Fatalf("PendingAgent lost after ActivateAgent error: %+v", got)
	}
}

func TestHandleMobilePushOpenedGuestTerminalIDResolvesToPaneID(t *testing.T) {
	d := newDesk(t.TempDir())
	hostID := "BBBBBBBBBBBBBBBBBBBBBB"
	grantID := hostID + "/g7"
	access := guest.Access{
		GuestID:      "g7",
		GuestName:    "visitor",
		MachineLabel: "Lab",
		OwnerName:    "Owner",
		AgentName:    "builder",
		AgentTarget:  "term_1",
		Endpoint:     guest.Endpoint{Relay: "https://relay.example", HostID: hostID, HostPublicKey: make([]byte, 32)},
		AcceptedAt:   time.Now(),
	}
	if err := d.guestStore.Save(access); err != nil {
		t.Fatal(err)
	}

	// 1. Already connected to the guest share with a board: terminal_id resolves immediately to pane_id.
	d.mu.Lock()
	d.link = &link{
		id:      "guest:" + grantID,
		grantID: grantID,
		guest:   &guest.Transport{},
		agents:  []herdrapi.AgentInfo{{TerminalID: "term_1", PaneID: "w1:p1"}},
	}
	d.mu.Unlock()

	target, ok := d.handleMobilePushOpened([]byte(`{"herdr_guest":{"host_id":"` + hostID + `","guest_id":"g7","kind":"status"}}`))
	if !ok || target.MachineID != "guest:"+grantID || target.PaneID != "w1:p1" {
		t.Fatalf("connected guest tap = (%+v, %v), want PaneID w1:p1", target, ok)
	}

	// 2. Tap arrives before the guest board (disconnected): held and resolved to pane_id when board arrives.
	d.mu.Lock()
	d.link = nil
	d.pendingAgent = nil
	d.mu.Unlock()

	if _, ok := d.handleMobilePushOpened([]byte(`{"herdr_guest":{"host_id":"` + hostID + `","guest_id":"g7","kind":"status","folder_id":"f1","target":"term_2"}}`)); !ok {
		t.Fatal("expected pre-board guest tap to be accepted")
	}
	d.mu.Lock()
	d.link = &link{
		id:      "guest:" + grantID,
		grantID: grantID,
		guest:   &guest.Transport{},
		agents:  []herdrapi.AgentInfo{{TerminalID: "term_2", PaneID: "w2:p9"}},
	}
	d.mu.Unlock()
	d.resolvePendingPushTap()
	pending := d.PendingAgent()
	if pending == nil || pending.MachineID != "guest:"+grantID || pending.PaneID != "w2:p9" {
		t.Fatalf("PendingAgent after guest board = %+v, want PaneID w2:p9", pending)
	}
}

func TestHandleMobilePushOpenedColdStartUnknownAskMachineHeldUntilBoard(t *testing.T) {
	d := newDesk(t.TempDir())
	m := Machine{Host: "alpha.example", Port: 22, User: "root", KeyPath: "/tmp/k1"}
	if err := d.store(machineStore{Machines: []Machine{m}}); err != nil {
		t.Fatal(err)
	}
	id := machineID(m)

	// Cold start: herdr_ask.machine_id is not yet in push-origins.json.
	// Must be held instead of passing raw machine_<hex> to ActivateAgent.
	if _, ok := d.handleMobilePushOpened([]byte(`{"pane_id":"w1:p1","herdr_ask":"{\"pane_id\":\"w1:p1\",\"machine_id\":\"machine_0123456789abcdef\"}"}`)); !ok {
		t.Fatal("expected cold-start unknown herdr_ask.machine_id tap to be held")
	}
	if pending := d.PendingAgent(); pending != nil {
		t.Fatalf("PendingAgent before board = %+v, want nil (must not pass raw origin id)", pending)
	}

	// Board arrives with origin machine id -> mapping saved and held tap resolves.
	d.mobilePush.noteOriginMachine(id, "machine_0123456789abcdef")
	d.resolvePendingPushTap()
	pending := d.PendingAgent()
	if pending == nil || pending.MachineID != id || pending.PaneID != "w1:p1" {
		t.Fatalf("PendingAgent after board = %+v, want machine %s pane w1:p1", pending, id)
	}
}

func TestHandleMobilePushOpenedTwoSavedMachinesOneRegistered(t *testing.T) {
	d := newDesk(t.TempDir())
	m1 := Machine{Host: "alpha.example", Port: 22, User: "root", KeyPath: "/tmp/k1"}
	m2 := Machine{Host: "beta.example", Port: 22, User: "root", KeyPath: "/tmp/k2"}
	if err := d.store(machineStore{Machines: []Machine{m1, m2}}); err != nil {
		t.Fatal(err)
	}
	id1, id2 := machineID(m1), machineID(m2)
	d.mobilePush.markRegistered(id1, id1)

	d.mu.Lock()
	d.link = &link{
		id:      id1,
		session: "default",
		agents:  []herdrapi.AgentInfo{{PaneID: "w1:p1"}},
	}
	d.mu.Unlock()

	// Only m1 holds a push registration, so a plain pane_id alert is unambiguous.
	target, ok := d.handleMobilePushOpened([]byte(`{"pane_id":"w1:p1","workspace_id":"w1"}`))
	if !ok || target.MachineID != id1 || target.PaneID != "w1:p1" {
		t.Fatalf("two saved, one registered tap = (%+v, %v), want machine %s", target, ok, id1)
	}

	// Once both machines hold push registrations, plain pane_id is genuinely ambiguous.
	d.mobilePush.markRegistered(id2, id2)
	if _, ok := d.handleMobilePushOpened([]byte(`{"pane_id":"w1:p1","workspace_id":"w1"}`)); ok {
		t.Fatal("expected ambiguous tap when both machines hold push registrations to be rejected")
	}
}

func TestHandleMobilePushOpenedNewerTapClearsOlderHeldTap(t *testing.T) {
	d := newDesk(t.TempDir())
	// Cold start: tap 1 is held.
	if _, ok := d.handleMobilePushOpened([]byte(`{"pane_id":"w1:p1","workspace_id":"w1"}`)); !ok {
		t.Fatal("expected first tap to be held")
	}
	// Tap 2 routes immediately to owner Gram and is acknowledged.
	if _, ok := d.handleMobilePushOpened([]byte(`{"gram":true}`)); !ok {
		t.Fatal("expected owner gram tap to succeed")
	}
	d.GramOpened()

	// Owner board arrives later with w1:p1: the superseded tap 1 must NOT open.
	d.mu.Lock()
	d.link = &link{
		id:      "alpha:22",
		session: "default",
		agents:  []herdrapi.AgentInfo{{PaneID: "w1:p1"}},
	}
	d.mu.Unlock()
	d.resolvePendingPushTap()
	if pending := d.PendingAgent(); pending != nil {
		t.Fatalf("older held tap reopened after newer Gram tap: %+v", pending)
	}
}

func TestRemoveDisconnectedOwnerMachineUnregistersAfterRestart(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"capability":"hpr1.restartCap"}`))
	}))
	defer srv.Close()

	dir := t.TempDir()
	d1 := newDesk(dir)
	d1.mobilePush.init(srv.URL)
	d1.mobilePush.httpClient = srv.Client()

	mKey := Machine{Host: "key.example", Port: 22, User: "root", KeyPath: "/tmp/key"}
	mPw := Machine{Host: "pw.example", Port: 22, User: "root"}
	if err := d1.store(machineStore{Machines: []Machine{mKey, mPw}}); err != nil {
		t.Fatal(err)
	}
	idKey, idPw := machineID(mKey), machineID(mPw)
	if err := d1.onMobilePushToken(context.Background(), "fcm-restart-tok"); err != nil {
		t.Fatal(err)
	}
	d1.mobilePush.markRegistered(idKey, idKey)
	d1.mobilePush.markRegistered(idPw, idPw)

	// Simulate app restart with a fresh Desk on the same data dir.
	d2 := newDesk(dir)
	unregDone := make(chan string, 1)
	offlineTr := &fakePushTransport{
		onCall: func(method string, params json.RawMessage) {
			if method == "notifications.unregister_device" {
				var p herdrapi.NotificationsUnregisterDeviceParams
				_ = json.Unmarshal(params, &p)
				unregDone <- p.DeviceToken
			}
		},
	}
	d2.mobilePush.dialOfflineOwner = func(_ context.Context, got Machine) (*engine.Client, func(), error) {
		return engine.New(offlineTr), func() {}, nil
	}

	if err := d2.RemoveMachine(idKey); err != nil {
		t.Fatalf("RemoveMachine(key): %v", err)
	}
	select {
	case tok := <-unregDone:
		if tok != androidDeviceTokenID("fcm-restart-tok") {
			t.Fatalf("unregistered token = %q, want %q", tok, androidDeviceTokenID("fcm-restart-tok"))
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for offline owner unregister after restart")
	}

	// Removing a disconnected password-only machine after restart surfaces a visible notice.
	// It is the last-used one, as usual, so removing it also resets the connection's state.
	d2.mobilePush.dialOfflineOwner = nil
	st, err := d2.load()
	if err != nil {
		t.Fatal(err)
	}
	st.Active = idPw
	if err := d2.store(st); err != nil {
		t.Fatal(err)
	}
	notices := make(chan PushStillRegistered, 1)
	d2.publishPushStillRegistered = func(p PushStillRegistered) { notices <- p }
	if err := d2.RemoveMachine(idPw); err != nil {
		t.Fatalf("RemoveMachine(pw): %v", err)
	}
	expectStillRegistered(t, notices, "pw.example")
}

func expectStillRegistered(t *testing.T, notices <-chan PushStillRegistered, label string) {
	t.Helper()
	select {
	case got := <-notices:
		if got.Label != label {
			t.Fatalf("notice names %q, want %q", got.Label, label)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("no notice that alerts are still on")
	}
}

func TestPlainAlertIsNotRoutedWhileAnotherMachineMaySendAlerts(t *testing.T) {
	alpha := Machine{Host: "alpha.example", Port: 22, User: "root", KeyPath: "/tmp/k1"}
	beta := Machine{Host: "beta.example", Port: 22, User: "root", KeyPath: "/tmp/k2"}
	gone := Machine{Host: "gone.example", Port: 22, User: "root"}
	alert := []byte(`{"pane_id":"w1:p1","workspace_id":"w1"}`)
	for name, origins := range map[string]string{
		"earlier build's file": `{"origin-a":"` + machineID(alpha) + `","origin-b":"` + machineID(beta) + `"}`,
		"earlier build, none":  "",
	} {
		dir := t.TempDir()
		if err := newDesk(dir).store(machineStore{Machines: []Machine{alpha, beta}}); err != nil {
			t.Fatal(err)
		}
		if origins != "" {
			if err := os.WriteFile(filepath.Join(dir, "push-origins.json"), []byte(origins), 0o600); err != nil {
				t.Fatal(err)
			}
		}
		newDesk(dir).mobilePush.markRegistered(machineID(alpha), machineID(alpha))
		// Read back from the new format too.
		if target, ok := newDesk(dir).handleMobilePushOpened(alert); ok {
			t.Errorf("%s: alert of unknown origin opened %+v", name, target)
		}
	}

	// A removed machine whose alerts stayed on may still send one, also with one machine left.
	dir := t.TempDir()
	d := newDesk(dir)
	d.publishPushStillRegistered = func(PushStillRegistered) {}
	if err := d.store(machineStore{Machines: []Machine{alpha, gone}}); err != nil {
		t.Fatal(err)
	}
	if err := d.onMobilePushToken(context.Background(), ""); err == nil {
		t.Fatal("empty token accepted")
	}
	d.mobilePush.mu.Lock()
	d.mobilePush.deviceToken = "device"
	d.mobilePush.mu.Unlock()
	d.mobilePush.markRegistered(machineID(alpha), machineID(alpha))
	if target, ok := d.handleMobilePushOpened(alert); !ok || target.MachineID != machineID(alpha) {
		t.Fatalf("one known registration = (%+v, %v), want alpha", target, ok)
	}
	d.mobilePush.markRegistered(machineID(gone), machineID(gone))
	if err := d.RemoveMachine(machineID(gone)); err != nil {
		t.Fatal(err)
	}
	for name, desk := range map[string]*Desk{"now": d, "after a restart": newDesk(dir)} {
		if target, ok := desk.handleMobilePushOpened(alert); ok {
			t.Errorf("%s: alert opened %+v though the removed machine may have sent it", name, target)
		}
	}
	// Added again under a new profile, it is known, so its alerts can be told apart no more.
	if err := d.SaveMachine(gone, ""); err != nil {
		t.Fatal(err)
	}
	if n := len(d.registeredSavedOwnerMachines()); n != 2 {
		t.Errorf("%d saved senders after adding the machine again, want 2", n)
	}
	// Removed cleanly before it could register, it sends no more.
	st, err := d.load()
	if err != nil {
		t.Fatal(err)
	}
	again := st.Machines[st.find(machineID(gone))]
	if err := d.store(machineStore{Machines: st.Machines[:1]}); err != nil {
		t.Fatal(err)
	}
	d.unregisterMobilePush(engine.New(&fakePushTransport{}), again.LocalID, machineID(gone), "gone")
	if target, ok := newDesk(dir).handleMobilePushOpened(alert); !ok || target.MachineID != machineID(alpha) {
		t.Errorf("after a clean removal = (%+v, %v), want alpha", target, ok)
	}

	// The registrations of an old token send nothing to a new one.
	d.mobilePush.markRegistered(machineID(gone), machineID(gone))
	d.mobilePush.init("http://127.0.0.1:1")
	_ = d.onMobilePushToken(context.Background(), "new-token") // cannot enroll
	if ids := newDesk(dir).mobilePush.registeredOwners(); len(ids) != 0 {
		t.Errorf("a new token keeps %v as senders", ids)
	}
}

func TestPlainAlertStillOpensAfterAMachineChangesAddress(t *testing.T) {
	dir := t.TempDir()
	d := newDesk(dir)
	old := Machine{Host: "old.example", Port: 22, User: "root", KeyPath: "/tmp/k1"}
	if err := d.store(machineStore{Machines: []Machine{old}}); err != nil {
		t.Fatal(err)
	}
	d.mobilePush.markRegistered(machineID(old), machineID(old))
	st, err := d.load()
	if err != nil {
		t.Fatal(err)
	}
	profile := st.Machines[0].LocalID
	moved := old
	moved.Host = "new.example"
	if err := d.SaveMachine(moved, machineID(old)); err != nil {
		t.Fatal(err)
	}
	// The connection was opened at the old address and registers once more.
	d.mu.Lock()
	d.link = &link{id: machineID(old), profile: profile, watch: &boardWatch{client: engine.New(&fakePushTransport{})}}
	d.mu.Unlock()
	d.mobilePush.markRegistered(d.activePushTarget().targetID, machineID(old))
	target, ok := newDesk(dir).handleMobilePushOpened([]byte(`{"pane_id":"w1:p1"}`))
	if !ok || target.MachineID != machineID(moved) {
		t.Errorf("alert = (%+v, %v), want the machine at its new address", target, ok)
	}
}

// A machine deleted on another device leaves the list here without RemoveMachine, while a live
// connection to it registers on.
func TestAddingAMachineDeletedElsewhereAgainKeepsOneSender(t *testing.T) {
	dir := t.TempDir()
	d := newDesk(dir)
	m := Machine{Host: "pi.example", Port: 22, User: "root", KeyPath: "/tmp/k1"}
	other := Machine{Host: "other.example", Port: 22, User: "root", KeyPath: "/tmp/k2"}
	alert := []byte(`{"pane_id":"w1:p1"}`)
	if err := d.store(machineStore{Machines: []Machine{m, other}}); err != nil {
		t.Fatal(err)
	}
	st, err := d.load()
	if err != nil {
		t.Fatal(err)
	}
	profile := st.Machines[0].LocalID
	d.mobilePush.markRegistered(profile, machineID(m))
	if err := d.store(machineStore{Machines: st.Machines[1:]}); err != nil {
		t.Fatal(err)
	}
	d.mobilePush.markRegistered(st.Machines[1].LocalID, machineID(other))
	d.mobilePush.markRegistered(profile, machineID(m)) // the live connection
	if target, ok := newDesk(dir).handleMobilePushOpened(alert); ok {
		t.Errorf("alert opened %+v though the deleted machine may have sent it", target)
	}
	if err := d.SaveMachine(m, ""); err != nil {
		t.Fatal(err)
	}
	if _, err := d.load(); err != nil {
		t.Fatal(err)
	}
	d.mobilePush.markRegistered(profile, machineID(m)) // still the old connection
	d = newDesk(dir)
	if saved, all := len(d.registeredSavedOwnerMachines()), len(d.mobilePush.registeredOwners()); saved != 2 || all != 2 {
		t.Errorf("after adding it again: %d saved senders of %d, want 2 of 2", saved, all)
	}
	// Turned off cleanly, only the other machine sends.
	st, err = d.load()
	if err != nil {
		t.Fatal(err)
	}
	d.mobilePush.mu.Lock()
	d.mobilePush.deviceToken = "device"
	d.mobilePush.mu.Unlock()
	again := st.Machines[st.find(machineID(m))]
	d.unregisterMobilePush(engine.New(&fakePushTransport{}), again.LocalID, machineID(m), "pi")
	if target, ok := d.handleMobilePushOpened(alert); !ok || target.MachineID != machineID(other) {
		t.Errorf("after turning it off: (%+v, %v), want the other machine", target, ok)
	}
}

// Two machines change address in one account sync, one to the other's old address.
func TestSwappedAddressesKeepTheirRegistrations(t *testing.T) {
	dir := t.TempDir()
	d := newDesk(dir)
	a := Machine{Host: "a.example", Port: 22, User: "root", KeyPath: "/tmp/k1"}
	b := Machine{Host: "b.example", Port: 22, User: "root", KeyPath: "/tmp/k2"}
	if err := d.store(machineStore{Machines: []Machine{a, b}}); err != nil {
		t.Fatal(err)
	}
	st, err := d.load()
	if err != nil {
		t.Fatal(err)
	}
	d.mobilePush.markRegistered(st.Machines[0].LocalID, machineID(a))
	st.Machines[0].Host, st.Machines[1].Host = "b.example", "c.example"
	if err := d.store(st); err != nil {
		t.Fatal(err)
	}
	target, ok := newDesk(dir).handleMobilePushOpened([]byte(`{"pane_id":"w1:p1"}`))
	if !ok || target.MachineID != "root@b.example:22" {
		t.Errorf("alert = (%+v, %v), want the machine that moved to b", target, ok)
	}
}

func TestPushStateOfAnEarlierBuildKeepsSavedMachinesOnly(t *testing.T) {
	dir := t.TempDir()
	m := Machine{Host: "new.example", Port: 22, User: "root", KeyPath: "/tmp/k1"}
	if err := newDesk(dir).store(machineStore{Machines: []Machine{m}}); err != nil {
		t.Fatal(err)
	}
	// v0.1.2-preview.32 kept the address the machine had before an edit.
	state := `{"registered":{"root@new.example:22":true,"root@old.example:22":true,"guest:g@1":true},"device_token":"device","registrations_known":true}`
	if err := os.WriteFile(filepath.Join(dir, "push-origins.json"), []byte(state), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, start := range []string{"first", "second"} {
		d := newDesk(dir)
		target, ok := d.handleMobilePushOpened([]byte(`{"pane_id":"w1:p1"}`))
		if !ok || target.MachineID != machineID(m) {
			t.Errorf("%s start: alert = (%+v, %v), want the saved machine", start, target, ok)
		}
		if !d.mobilePush.wasRegistered("guest:g@1") {
			t.Errorf("%s start: the share is no longer registered", start)
		}
	}
}

func TestFailedRemovalIsReportedWhenAnEarlierBuildMayHaveRegistered(t *testing.T) {
	old := Machine{Host: "old.example", Port: 22, User: "root"} // password only: cannot be reached
	dir := t.TempDir()
	if err := newDesk(dir).store(machineStore{Machines: []Machine{old}}); err != nil {
		t.Fatal(err)
	}
	d := newDesk(dir)
	d.mobilePush.mu.Lock()
	d.mobilePush.deviceToken = "device"
	d.mobilePush.mu.Unlock()
	notices := make(chan PushStillRegistered, 1)
	d.publishPushStillRegistered = func(p PushStillRegistered) { notices <- p }
	if err := d.RemoveMachine(machineID(old)); err != nil {
		t.Fatal(err)
	}
	expectStillRegistered(t, notices, "old.example")
	if ids := newDesk(dir).mobilePush.registeredOwners(); len(ids) != 1 {
		t.Errorf("remembered senders = %v, want the removed machine", ids)
	}
}

func TestRemovingAMachineThatNeverSentAlertsSaysNothing(t *testing.T) {
	d := newDesk(t.TempDir())
	d.publishPushStillRegistered = func(p PushStillRegistered) { t.Errorf("false notice for %q", p.Label) }
	d.mobilePush.mu.Lock()
	d.mobilePush.deviceToken = "device"
	d.mobilePush.mu.Unlock()
	d.unregisterMobilePush(engine.New(&fakePushTransport{err: errors.New("unknown method")}), "p", "root@old.example:22", "old")
	if ids := d.mobilePush.registeredOwners(); len(ids) != 0 {
		t.Errorf("machines that never registered count as senders: %v", ids)
	}
}

func TestFailedUnregisterRequestIsReportedAndForgotten(t *testing.T) {
	d := newDesk(t.TempDir())
	notices := make(chan PushStillRegistered, 1)
	d.publishPushStillRegistered = func(p PushStillRegistered) { notices <- p }
	d.mobilePush.mu.Lock()
	d.mobilePush.deviceToken = "device"
	d.mobilePush.mu.Unlock()
	d.mobilePush.markRegistered("guest:g1", "")
	offline := &fakePushTransport{err: errors.New("host offline")}
	d.unregisterOfflineGuestShare("g1", "studio", func(context.Context) (*engine.Client, func(), error) {
		return engine.New(offline), func() {}, nil
	})
	expectStillRegistered(t, notices, "studio")
	if d.mobilePush.wasRegistered("guest:g1") {
		t.Error("a share that is gone still counts as registered")
	}
	if ids := d.mobilePush.registeredOwners(); len(ids) != 0 {
		t.Errorf("a share's alerts name the share, yet %v count as machines that may send", ids)
	}
}

package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jerryfane/herdrup-desktop/internal/engine"
	"github.com/jerryfane/herdrup-desktop/internal/guest"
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

	// 2. Real herdr guest alerts (single-agent via guestStore + folder target + guest Gram,
	// both as native JSON objects and stringified FCM data).
	hostID := "AAAAAAAAAAAAAAAAAAAAAA" // 16 zero bytes, base64url unpadded
	access := guest.Access{
		GuestID:     "g7",
		GuestName:   "visitor",
		MachineLabel: "Lab",
		OwnerName:   "Owner",
		AgentName:   "builder",
		AgentTarget: "%3",
		Endpoint:    guest.Endpoint{Relay: "https://relay.example", HostID: hostID, HostPublicKey: make([]byte, 32)},
		AcceptedAt:  time.Now(),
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
	d.mobilePush.markRegistered(mid)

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
	d.mobilePush.dialOfflineOwner = func(_ context.Context, got Machine) (*engine.Client, func(), error) {
		if got.Host != m.Host {
			t.Errorf("dial host = %q, want %q", got.Host, m.Host)
		}
		return engine.New(offlineTr), func() {}, nil
	}

	if err := d.RemoveMachine(mid); err != nil {
		t.Fatalf("RemoveMachine: %v", err)
	}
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

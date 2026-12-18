package account

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestAcquireFileLockExclusivityAndTimeout(t *testing.T) {
	lockPath := filepath.Join(t.TempDir(), "sub", RefreshLockFile)

	unlock1, err := acquireFileLock(context.Background(), lockPath)
	if err != nil {
		t.Fatalf("first acquire: %v", err)
	}

	// Second acquisition while held must time out.
	shortCtx, cancel := context.WithTimeout(context.Background(), 40*time.Millisecond)
	defer cancel()
	if unlock2, err := acquireFileLock(shortCtx, lockPath); err == nil {
		unlock2()
		unlock1()
		t.Fatal("second acquire succeeded while lock was held")
	} else if !errors.Is(err, context.DeadlineExceeded) {
		unlock1()
		t.Fatalf("second acquire err = %v; want DeadlineExceeded", err)
	}

	// A waiter started before unlock acquires once unlock1 runs.
	got := make(chan func(), 1)
	waitErr := make(chan error, 1)
	go func() {
		u, err := acquireFileLock(context.Background(), lockPath)
		if err != nil {
			waitErr <- err
			return
		}
		got <- u
	}()

	time.Sleep(25 * time.Millisecond)
	select {
	case u := <-got:
		u()
		unlock1()
		t.Fatal("waiter acquired lock before holder released it")
	default:
	}

	unlock1()

	select {
	case err := <-waitErr:
		t.Fatalf("waiter failed: %v", err)
	case unlock2 := <-got:
		unlock2()
	case <-time.After(2 * time.Second):
		t.Fatal("waiter did not acquire lock after release")
	}
}

func TestCrossProcessRefreshAdoptsRotatedToken(t *testing.T) {
	f, srv := newFake(t)
	store := &memStore{}
	lockPath := filepath.Join(t.TempDir(), RefreshLockFile)

	nowA := time.Unix(1_800_000_000, 0)
	nowB := nowA

	clientA := New(srv.URL, "linux", store, srv.Client(), WithRefreshLock(lockPath))
	clientA.now = func() time.Time { return nowA }

	// Sign in via A (stores T1).
	link, err := clientA.StartSignIn(Google)
	if err != nil {
		t.Fatal(err)
	}
	code, ok := CodeFromLink(f.start(t, link))
	if !ok {
		t.Fatal("link has no code")
	}
	if _, err := clientA.FinishSignIn(context.Background(), code); err != nil {
		t.Fatal(err)
	}

	// Client B (simulating a second process, e.g. herdrup-mcp) loads T1 into memory.
	clientB := New(srv.URL, "linux", store, srv.Client(), WithRefreshLock(lockPath))
	clientB.now = func() time.Time { return nowB }
	if s, err := clientB.Current(); err != nil || s == nil {
		t.Fatalf("clientB Current: %+v, %v", s, err)
	}

	// A's access token expires; A refreshes T1 -> T2 and stores T2.
	nowA = nowA.Add(2 * time.Hour)
	tokA, err := clientA.AccessToken(context.Background())
	if err != nil || tokA == "" {
		t.Fatalf("clientA AccessToken: %q, %v", tokA, err)
	}

	// B still has T1 in memory. B now refreshes -> must adopt T2 from store,
	// NOT present T1 (which would revoke the session).
	tokB, err := clientB.AccessToken(context.Background())
	if err != nil || tokB == "" {
		t.Fatalf("clientB AccessToken with stale in-memory token: %q, %v", tokB, err)
	}

	f.mu.Lock()
	alive := f.current != ""
	refreshes := f.refreshes
	f.mu.Unlock()
	if !alive {
		t.Fatal("session was revoked because a stale refresh token was presented")
	}
	if refreshes != 2 {
		t.Fatalf("refreshes = %d; want 2", refreshes)
	}

	// A expires again (its in-memory token is now T2 while store has T3) -> still works.
	nowA = nowA.Add(2 * time.Hour)
	tokA2, err := clientA.AccessToken(context.Background())
	if err != nil || tokA2 == "" || tokA2 == tokA {
		t.Fatalf("clientA second AccessToken: %q, %v", tokA2, err)
	}
}

func TestCrossProcessConcurrentRefreshNeverPresentsStaleToken(t *testing.T) {
	f, _ := newFake(t)
	var inRefresh atomic.Int32
	var maxConcurrent atomic.Int32

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/auth/refresh" {
			cur := inRefresh.Add(1)
			for {
				prev := maxConcurrent.Load()
				if cur <= prev || maxConcurrent.CompareAndSwap(prev, cur) {
					break
				}
			}
			time.Sleep(15 * time.Millisecond)
			inRefresh.Add(-1)
		}
		f.serve(w, r)
	}))
	defer srv.Close()

	store := &memStore{}
	lockPath := filepath.Join(t.TempDir(), RefreshLockFile)

	var nowMu sync.Mutex
	now := time.Unix(1_800_000_000, 0)
	nowFn := func() time.Time {
		nowMu.Lock()
		defer nowMu.Unlock()
		return now
	}

	clientA := New(srv.URL, "linux", store, srv.Client(), WithRefreshLock(lockPath))
	clientA.now = nowFn
	clientB := New(srv.URL, "linux", store, srv.Client(), WithRefreshLock(lockPath))
	clientB.now = nowFn

	link, err := clientA.StartSignIn(Google)
	if err != nil {
		t.Fatal(err)
	}
	code, _ := CodeFromLink(f.start(t, link))
	if _, err := clientA.FinishSignIn(context.Background(), code); err != nil {
		t.Fatal(err)
	}
	if s, err := clientB.Current(); err != nil || s == nil {
		t.Fatalf("clientB Current: %+v, %v", s, err)
	}

	// Run 3 rounds of simultaneous refreshes from both clients.
	for round := 0; round < 3; round++ {
		nowMu.Lock()
		now = now.Add(2 * time.Hour)
		nowMu.Unlock()

		var wg sync.WaitGroup
		errs := make([]error, 2)
		toks := make([]string, 2)
		start := make(chan struct{})
		for i, cl := range []*Client{clientA, clientB} {
			wg.Add(1)
			go func(idx int, c *Client) {
				defer wg.Done()
				<-start
				toks[idx], errs[idx] = c.AccessToken(context.Background())
			}(i, cl)
		}
		close(start)
		wg.Wait()

		for i := range errs {
			if errs[i] != nil || toks[i] == "" {
				t.Fatalf("round %d client %d: tok=%q err=%v", round, i, toks[i], errs[i])
			}
		}
	}

	if maxConcurrent.Load() > 1 {
		t.Fatalf("max concurrent /v1/auth/refresh = %d; want 1", maxConcurrent.Load())
	}
	f.mu.Lock()
	alive := f.current != ""
	f.mu.Unlock()
	if !alive {
		t.Fatal("session was revoked during concurrent cross-process refreshes")
	}
}

func TestCrossProcessRefreshLockTimeoutDoesNotPresentToken(t *testing.T) {
	f, srv := newFake(t)
	store := &memStore{}
	lockPath := filepath.Join(t.TempDir(), RefreshLockFile)

	now := time.Unix(1_800_000_000, 0)
	c := New(srv.URL, "linux", store, srv.Client(), WithRefreshLock(lockPath))
	c.now = func() time.Time { return now }
	c.lockTimeout = 50 * time.Millisecond

	link, _ := c.StartSignIn(Google)
	code, _ := CodeFromLink(f.start(t, link))
	if _, err := c.FinishSignIn(context.Background(), code); err != nil {
		t.Fatal(err)
	}

	// Hold the lock externally.
	unlock, err := acquireFileLock(context.Background(), lockPath)
	if err != nil {
		t.Fatal(err)
	}

	now = now.Add(2 * time.Hour)
	if _, err := c.AccessToken(context.Background()); err == nil || !errors.Is(err, context.DeadlineExceeded) {
		unlock()
		t.Fatalf("AccessToken while locked = %v; want DeadlineExceeded", err)
	}

	f.mu.Lock()
	refreshes := f.refreshes
	alive := f.current != ""
	f.mu.Unlock()
	if refreshes != 0 || !alive {
		unlock()
		t.Fatalf("refreshes=%d alive=%v; want 0 refreshes and session alive", refreshes, alive)
	}

	// Once released, refresh succeeds.
	unlock()
	if tok, err := c.AccessToken(context.Background()); err != nil || tok == "" {
		t.Fatalf("AccessToken after unlock: %q, %v", tok, err)
	}
}

func TestCrossProcessRefreshNoticesSignOutInStore(t *testing.T) {
	f, srv := newFake(t)
	store := &memStore{}
	lockPath := filepath.Join(t.TempDir(), RefreshLockFile)

	now := time.Unix(1_800_000_000, 0)
	clientA := New(srv.URL, "linux", store, srv.Client(), WithRefreshLock(lockPath))
	clientA.now = func() time.Time { return now }
	clientB := New(srv.URL, "linux", store, srv.Client(), WithRefreshLock(lockPath))
	clientB.now = func() time.Time { return now }

	link, _ := clientA.StartSignIn(Google)
	code, _ := CodeFromLink(f.start(t, link))
	if _, err := clientA.FinishSignIn(context.Background(), code); err != nil {
		t.Fatal(err)
	}
	if s, err := clientB.Current(); err != nil || s == nil {
		t.Fatalf("clientB Current: %+v, %v", s, err)
	}

	// A signs out, removing the session from the shared store.
	if err := clientA.SignOut(context.Background()); err != nil {
		t.Fatal(err)
	}

	// B tries to refresh -> must notice empty store without calling /v1/auth/refresh.
	if _, err := clientB.AccessToken(context.Background()); !errors.Is(err, ErrSignedOut) {
		t.Fatalf("clientB AccessToken after A sign-out = %v; want ErrSignedOut", err)
	}
	f.mu.Lock()
	refreshes := f.refreshes
	f.mu.Unlock()
	if refreshes != 0 {
		t.Fatalf("refreshes = %d; want 0 when store was cleared", refreshes)
	}
}

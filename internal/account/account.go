// Package account signs the desktop app in to the HerdrUp account service
// (accounts.herdrup.app, design #698 §2.3 and §2.5).
//
// Sign-in is the web flow through the service: the app makes a random
// handoff verifier, opens /v1/auth/web/start in the system browser with its
// S256 challenge, and the service sends the browser back to
// herdrup://account#code=…. The app redeems that code with the verifier
// (POST /v1/auth/handoff), so another app that catches the custom-scheme
// link cannot use it.
//
// A session is a 1-hour access token kept in memory and a 90-day refresh
// token that rotates on every use. The service treats a refresh token
// presented after it rotated as theft and revokes the whole session, so
// refreshes are single-flight per process and serialized across processes
// with an exclusive OS file lock (WithRefreshLock).
package account

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptrace"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// DefaultService is the account service the app signs in to.
const DefaultService = "https://accounts.herdrup.app"

// Provider is how a person signs in.
type Provider string

const (
	Apple  Provider = "apple"
	Google Provider = "google"
)

// LinkPrefix starts the link the service sends a finished sign-in back to.
const LinkPrefix = "herdrup://account#"

// windowsLinkPrefix is the same link as Windows hands it to the app: a
// slash before the fragment (as with guest invites and pairing links).
const windowsLinkPrefix = "herdrup://account/#"

// AppLink reports whether text is an account link (a sign-in's or a
// deletion's), spelled as LinkPrefix whichever way it came in.
func AppLink(text string) (string, bool) {
	text = strings.TrimSpace(text)
	if rest, ok := strings.CutPrefix(text, windowsLinkPrefix); ok {
		return LinkPrefix + rest, true
	}
	return text, strings.HasPrefix(text, LinkPrefix)
}

var (
	// ErrSignedOut means there is no session: the person signs in again.
	// It is returned once the service refused the refresh token, which is
	// then forgotten.
	ErrSignedOut = errors.New("account: signed out")
	// ErrNoSignIn means a sign-in link arrived that this app did not start
	// (or started before the newest one): it is not redeemed.
	ErrNoSignIn = errors.New("account: no sign-in is waiting for this link")
)

// APIError is the service's answer {"error": code} with its HTTP status.
type APIError struct {
	Status int
	Code   string
}

func (e *APIError) Error() string { return fmt.Sprintf("account service: %d %s", e.Status, e.Code) }

// HealthError is a /v1/health answer other than 200: something answered
// (the service, or a proxy or filter in front of it), so the service was
// reached.
type HealthError struct {
	Status int
	Text   string // the status line, e.g. "503 Service Unavailable"
}

func (e *HealthError) Error() string { return "account service health: " + e.Text }

// UnexpectedResponseError is a complete answer that is not the service's
// (an empty body, a sign-in page, a filter's notice, the wrong JSON, more
// than the answer can hold): the request was answered, by something else.
type UnexpectedResponseError struct{ Err error }

func (e *UnexpectedResponseError) Error() string {
	return "account service: unexpected answer: " + e.Err.Error()
}
func (e *UnexpectedResponseError) Unwrap() error { return e.Err }

// readAnswer reads a whole answer of at most limit bytes. A failure
// reading it is the connection's; a longer answer is an unexpected one,
// never a prefix taken for the whole.
func readAnswer(body io.Reader, limit int64) ([]byte, error) {
	raw, err := io.ReadAll(io.LimitReader(body, limit+1))
	if err != nil {
		return nil, err
	}
	if int64(len(raw)) > limit {
		return nil, &UnexpectedResponseError{Err: fmt.Errorf("longer than %d bytes", limit)}
	}
	return raw, nil
}

// StoreError is a failure of this computer's credential store (Store),
// which keeps the session: no request to the service was involved.
type StoreError struct{ Err error }

func (e *StoreError) Error() string { return e.Err.Error() }
func (e *StoreError) Unwrap() error { return e.Err }

func storeErr(err error) error {
	if err == nil {
		return nil
	}
	return &StoreError{Err: err}
}

// Session is what the app shows about the signed-in account.
type Session struct {
	AccountID string `json:"account_id"`
	// DisplayHint is the Google address the service passes once at sign-in
	// ("Signed in as …"); "" for Apple, which sends none.
	DisplayHint string `json:"display_hint,omitempty"`
	// Provider is how this session signed in (apple or google); "" for a
	// session from before it was kept. Deleting the account signs in again
	// with it.
	Provider Provider `json:"provider,omitempty"`
}

// tokenPair is the service's TokenPair (AccountService/src/sessions.ts),
// with the sign-in fields that come with it.
type tokenPair struct {
	AccountID        string `json:"account_id"`
	AccessToken      string `json:"access_token"`
	AccessExpiresIn  int64  `json:"access_expires_in"`
	RefreshToken     string `json:"refresh_token"`
	RefreshExpiresIn int64  `json:"refresh_expires_in"`
	DisplayHint      string `json:"display_hint,omitempty"`
}

var (
	accessToken  = regexp.MustCompile(`^a1\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}$`)
	refreshToken = regexp.MustCompile(`^r1\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}$`)
	handoffCode  = regexp.MustCompile(`^[A-Za-z0-9_-]{43}$`)
)

func (p tokenPair) valid() bool {
	return p.AccountID != "" && accessToken.MatchString(p.AccessToken) && refreshToken.MatchString(p.RefreshToken) && p.AccessExpiresIn > 0
}

// stored is what Store keeps under its key: the refresh token and what the
// app shows about the account.
type stored struct {
	RefreshToken string `json:"refresh_token"`
	Session
}

// Store keeps the session's refresh token. Get returns (nil, nil) when it
// holds none.
type Store interface {
	Get() ([]byte, error)
	Set([]byte) error
	Delete() error
}

// Client is one app's account session.
type Client struct {
	service     string
	platform    string
	http        *http.Client
	store       Store
	now         func() time.Time
	lockPath    string
	lockTimeout time.Duration

	// writes serialises the session's transitions with their store writes,
	// so a sign-out's delete can't be followed by a late refresh's save.
	writes sync.Mutex
	mu     sync.Mutex
	// epoch counts sign-ins and sign-outs: a refresh commits only into the
	// session it started from.
	epoch   uint64
	live    map[Provider]bool // providers the service said it offers (kept once seen)
	pending string            // the newest sign-in's handoff verifier
	// pendingProvider is the provider of the newest sign-in (pending).
	pendingProvider Provider
	// pendingDelete is the newest deletion's handoff verifier (delete.go).
	pendingDelete string
	saved         *stored
	lastPersisted string
	loaded        bool
	access        string
	accessAt      time.Time // when the access token stops working
	flight        *refresh

	nowMu sync.Mutex
	nowMs int64 // the newest now_ms of a sync answer (sync.go noteNow)
}

// Option configures a Client created by New.
type Option func(*Client)

// WithRefreshLock configures the path to the exclusive OS lock file held
// across refresh-token rotation so multiple processes sharing one credential
// store never present a rotated refresh token.
func WithRefreshLock(path string) Option {
	return func(c *Client) {
		c.lockPath = path
	}
}

const defaultRefreshLockTimeout = 30 * time.Second

// refresh is one refresh in flight; done closes when it has an answer.
type refresh struct {
	done  chan struct{}
	err   error
	epoch uint64
}

// New returns a client for service (DefaultService when ""). platform is
// the service's platform name: macos, windows, linux or android.
func New(service, platform string, store Store, client *http.Client, opts ...Option) *Client {
	if service == "" {
		service = DefaultService
	}
	if client == nil {
		client = &http.Client{Timeout: 20 * time.Second}
	}
	c := &Client{
		service:     strings.TrimRight(service, "/"),
		platform:    platform,
		http:        client,
		store:       store,
		now:         time.Now,
		lockTimeout: defaultRefreshLockTimeout,
	}
	for _, opt := range opts {
		if opt != nil {
			opt(c)
		}
	}
	return c
}

// webSignInFeature is the /v1/health feature that says the service can
// finish a web sign-in with provider (its Apple Services ID, or its Google
// web client id and secret, is set).
func webSignInFeature(p Provider) string { return "web_sign_in_" + string(p) }

// WebSignInProviders returns the providers the service can sign in with on
// the web, Apple first, so the app shows only buttons a deployed service
// can finish. A provider seen once stays for the life of the client; the
// rest are asked again on the next call. A health check that fails (no
// answer, not 200, not JSON) is an error unless a provider was seen
// before: unreachable is not the same as "offers no sign-in".
func (c *Client) WebSignInProviders(ctx context.Context) ([]Provider, error) {
	c.mu.Lock()
	all := c.live[Apple] && c.live[Google]
	c.mu.Unlock()
	if all {
		return []Provider{Apple, Google}, nil
	}
	features, err := c.healthFeatures(ctx)
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.live == nil {
		c.live = map[Provider]bool{}
	}
	for _, f := range features {
		for _, p := range []Provider{Apple, Google} {
			if f == webSignInFeature(p) {
				c.live[p] = true
			}
		}
	}
	var out []Provider
	for _, p := range []Provider{Apple, Google} {
		if c.live[p] {
			out = append(out, p)
		}
	}
	if len(out) == 0 && err != nil {
		return nil, err
	}
	return out, nil
}

// healthFeatures is the service's /v1/health feature list.
func (c *Client) healthFeatures(ctx context.Context) ([]string, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.service+"/v1/health", nil)
	if err != nil {
		return nil, err
	}
	resp, err := c.http.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, &HealthError{Status: resp.StatusCode, Text: resp.Status}
	}
	body, err := readAnswer(resp.Body, 16<<10)
	if err != nil {
		return nil, err
	}
	// The service's health says ok; a JSON block page ({"error": …}, null)
	// is someone else's answer, not a service offering no sign-in.
	var health struct {
		OK       bool     `json:"ok"`
		Features []string `json:"features"`
	}
	if err := json.Unmarshal(body, &health); err != nil {
		return nil, &UnexpectedResponseError{Err: err}
	}
	if !health.OK {
		return nil, &UnexpectedResponseError{Err: errors.New(`health without "ok": true`)}
	}
	return health.Features, nil
}

// StartSignIn returns the URL to open in the system browser. A sign-in
// started before it can no longer finish.
func (c *Client) StartSignIn(provider Provider) (string, error) {
	if provider != Apple && provider != Google {
		return "", fmt.Errorf("account: unknown provider %q", provider)
	}
	verifier, err := randomB64(32)
	if err != nil {
		return "", err
	}
	c.mu.Lock()
	c.pending, c.pendingProvider = verifier, provider
	c.mu.Unlock()
	// The session opens with the platform named here when the code is
	// redeemed; the handoff itself carries only the code and verifier.
	q := url.Values{"provider": {string(provider)}, "client": {"app"}, "platform": {c.platform}, "handoff_challenge": {challenge(verifier)}}
	return c.service + "/v1/auth/web/start?" + q.Encode(), nil
}

// challenge is S256(verifier): base64url of its SHA-256, without padding.
func challenge(verifier string) string {
	sum := sha256.Sum256([]byte(verifier))
	return base64.RawURLEncoding.EncodeToString(sum[:])
}

// CodeFromLink returns the handoff code of a herdrup://account#code=… link.
func CodeFromLink(link string) (string, bool) {
	rest, ok := strings.CutPrefix(strings.TrimSpace(link), LinkPrefix)
	if !ok {
		return "", false
	}
	q, err := url.ParseQuery(rest)
	if err != nil {
		return "", false
	}
	code := q.Get("code")
	return code, handoffCode.MatchString(code)
}

// ErrorFromLink returns the code of a herdrup://account#error=… link: the
// service's word for a sign-in that ended without a session (cancelled,
// flow_expired, browser_mismatch, provider_not_configured, token_invalid,
// provider_error, exchange_failed).
func ErrorFromLink(link string) (string, bool) {
	rest, ok := strings.CutPrefix(strings.TrimSpace(link), LinkPrefix)
	if !ok {
		return "", false
	}
	q, err := url.ParseQuery(rest)
	if err != nil {
		return "", false
	}
	code := q.Get("error")
	return code, code != "" && len(code) <= 64
}

// AbandonSignIn forgets the newest sign-in's verifier: the service said it
// ended without a session.
func (c *Client) AbandonSignIn() {
	c.mu.Lock()
	c.pending = ""
	c.mu.Unlock()
}

// FinishSignIn redeems the code of the link the service sent back, with
// the verifier of the newest sign-in this app started, and keeps the
// session. Each verifier is redeemed at most once.
func (c *Client) FinishSignIn(ctx context.Context, code string) (Session, error) {
	if !handoffCode.MatchString(code) {
		return Session{}, errors.New("account: malformed sign-in link")
	}
	c.mu.Lock()
	verifier, provider := c.pending, c.pendingProvider
	c.pending = ""
	c.mu.Unlock()
	if verifier == "" {
		return Session{}, ErrNoSignIn
	}
	var pair tokenPair
	if err := c.post(ctx, "/v1/auth/handoff", "", map[string]string{"code": code, "handoff_verifier": verifier}, &pair); err != nil {
		return Session{}, err
	}
	if !pair.valid() {
		return Session{}, errors.New("account service: malformed session")
	}
	s := &stored{RefreshToken: pair.RefreshToken, Session: Session{AccountID: pair.AccountID, DisplayHint: pair.DisplayHint, Provider: provider}}
	c.writes.Lock()
	defer c.writes.Unlock()
	c.mu.Lock()
	c.epoch++
	c.flight = nil
	c.saved, c.loaded = s, true
	c.access, c.accessAt = pair.AccessToken, c.expiry(pair.AccessExpiresIn)
	c.mu.Unlock()
	err := c.persist(s)
	if err == nil {
		c.mu.Lock()
		if c.saved == s {
			c.lastPersisted = s.RefreshToken
		}
		c.mu.Unlock()
	}
	return s.Session, err
}

// Current is the signed-in account, or nil. It reads the store once.
func (c *Client) Current() (*Session, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if err := c.loadLocked(); err != nil {
		return nil, err
	}
	if c.saved == nil {
		return nil, nil
	}
	s := c.saved.Session
	return &s, nil
}

func parseStored(raw []byte) (stored, bool) {
	var s stored
	if json.Unmarshal(raw, &s) != nil || !refreshToken.MatchString(s.RefreshToken) || s.AccountID == "" {
		return stored{}, false
	}
	return s, true
}

func (c *Client) loadLocked() error {
	if c.loaded {
		return nil
	}
	raw, err := c.store.Get()
	if err != nil {
		return storeErr(err)
	}
	c.loaded = true
	if raw == nil {
		return nil
	}
	s, ok := parseStored(raw)
	if !ok {
		// Not a session this app wrote: forget it rather than send it.
		_ = c.store.Delete()
		return nil
	}
	c.saved = &s
	c.lastPersisted = s.RefreshToken
	return nil
}

// AccessToken returns a current access token, refreshing the session when
// the one held is missing or about to expire. Concurrent callers share one
// refresh.
func (c *Client) AccessToken(ctx context.Context) (string, error) {
	c.mu.Lock()
	if err := c.loadLocked(); err != nil {
		c.mu.Unlock()
		return "", err
	}
	if c.saved == nil {
		// Re-check the store in case another process signed in since our last
		// read. A sign-out forgets the session before it deletes it from the
		// store, so wait for that delete (writes) or it would come back.
		c.mu.Unlock()
		c.writes.Lock()
		c.mu.Lock()
		var err error
		if c.saved == nil {
			c.loaded = false
			err = c.loadLocked()
		}
		c.writes.Unlock()
		if err == nil && c.saved == nil {
			err = ErrSignedOut
		}
		if err != nil {
			c.mu.Unlock()
			return "", err
		}
	}
	if c.access != "" && c.now().Before(c.accessAt) {
		token := c.access
		c.mu.Unlock()
		return token, nil
	}
	f := c.flight
	if f == nil {
		f = &refresh{done: make(chan struct{}), epoch: c.epoch}
		c.flight = f
		token := c.saved.RefreshToken
		go c.refresh(f, token)
	}
	c.mu.Unlock()
	select {
	case <-f.done:
	case <-ctx.Done():
		return "", ctx.Err()
	}
	if f.err != nil {
		return "", f.err
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.access == "" {
		return "", ErrSignedOut
	}
	return c.access, nil
}

// InvalidateAccessToken drops a cached access token if it is still current,
// so the next AccessToken call refreshes from the account service. Callers
// that talk to another service sharing the account bearer (such as the MCP
// gateway) use this on a 401 before retrying once.
func (c *Client) InvalidateAccessToken(token string) {
	if token == "" {
		return
	}
	c.mu.Lock()
	if c.access == token {
		c.access = ""
	}
	c.mu.Unlock()
}

// refresh rotates the session once. It runs on its own context, so a
// caller that gives up does not abandon a rotation the service already made:
// its new refresh token is kept either way. When a cross-process lock path is
// configured, the lock is held across re-reading the store, POSTing the
// refresh, and persisting the new token so another process's rotation is
// adopted rather than presenting a spent token.
func (c *Client) refresh(f *refresh, token string) {
	defer close(f.done)

	if c.lockPath != "" {
		timeout := c.lockTimeout
		if timeout <= 0 {
			timeout = defaultRefreshLockTimeout
		}
		lockCtx, lockCancel := context.WithTimeout(context.Background(), timeout)
		unlock, err := acquireFileLock(lockCtx, c.lockPath)
		lockCancel()
		if err != nil {
			c.mu.Lock()
			if c.flight == f {
				c.flight = nil
			}
			c.mu.Unlock()
			f.err = err
			return
		}
		defer unlock()
	}

	// Re-read the stored session before presenting any refresh token so a
	// rotation or sign-out performed by another process is observed first.
	raw, storeReadErr := c.store.Get()
	if storeReadErr != nil {
		c.mu.Lock()
		if c.flight == f {
			c.flight = nil
		}
		c.mu.Unlock()
		f.err = storeErr(storeReadErr)
		return
	}
	if raw == nil {
		c.writes.Lock()
		c.mu.Lock()
		if c.flight == f {
			c.flight = nil
		}
		if c.epoch == f.epoch && c.saved != nil {
			c.saved, c.access, c.lastPersisted = nil, "", ""
			c.epoch++
		}
		c.mu.Unlock()
		c.writes.Unlock()
		f.err = ErrSignedOut
		return
	}
	disk, ok := parseStored(raw)
	if !ok {
		c.writes.Lock()
		c.mu.Lock()
		if c.flight == f {
			c.flight = nil
		}
		if c.epoch == f.epoch && c.saved != nil {
			c.saved, c.access, c.lastPersisted = nil, "", ""
			c.epoch++
		}
		c.mu.Unlock()
		_ = c.store.Delete()
		c.writes.Unlock()
		f.err = ErrSignedOut
		return
	}

	c.mu.Lock()
	if c.epoch != f.epoch || c.saved == nil {
		if c.flight == f {
			c.flight = nil
		}
		c.mu.Unlock()
		f.err = ErrSignedOut
		return
	}
	if disk.RefreshToken != token && disk.RefreshToken != c.lastPersisted {
		// Another process rotated the refresh token: adopt the latest stored
		// one instead of presenting our stale in-memory token.
		token = disk.RefreshToken
		c.saved = &disk
		c.lastPersisted = disk.RefreshToken
	}
	c.mu.Unlock()

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	var pair tokenPair
	err := c.post(ctx, "/v1/auth/refresh", "", map[string]string{"refresh_token": token}, &pair)
	c.writes.Lock()
	defer c.writes.Unlock()
	c.mu.Lock()
	if c.flight == f {
		c.flight = nil
	}
	var api *APIError
	switch {
	case c.epoch != f.epoch || c.saved == nil:
		// Signed out (or in again) while this ran: its answer belongs to a
		// session the app no longer holds.
		c.mu.Unlock()
		f.err = ErrSignedOut
		return
	case errors.As(err, &api) && api.Status == http.StatusUnauthorized:
		// invalid_token or session_revoked: this token never works again.
		c.saved, c.access, c.lastPersisted = nil, "", ""
		c.epoch++
		c.mu.Unlock()
		_ = c.store.Delete()
		f.err = ErrSignedOut
		return
	case err != nil:
		// Offline or the service failed: the token was not rotated, so it
		// stays for the next try.
		c.mu.Unlock()
		f.err = err
		return
	case !pair.valid():
		c.mu.Unlock()
		f.err = errors.New("account service: malformed session")
		return
	}
	s := &stored{RefreshToken: pair.RefreshToken, Session: c.saved.Session}
	if pair.AccountID != "" {
		s.AccountID = pair.AccountID
	}
	c.saved = s
	c.access, c.accessAt = pair.AccessToken, c.expiry(pair.AccessExpiresIn)
	c.mu.Unlock()
	// The old token is spent now: presenting it again would revoke the
	// session, so the new one replaces it in the store. If the store fails,
	// the session lives on in memory until the app quits; the access token
	// is good either way.
	if c.persist(s) == nil {
		c.mu.Lock()
		if c.saved == s {
			c.lastPersisted = s.RefreshToken
		}
		c.mu.Unlock()
	}
}

// SignOut ends the session on the service when it can and forgets it here
// either way.
func (c *Client) SignOut(ctx context.Context) error {
	token, err := c.AccessToken(ctx)
	deleted := c.forget()
	if err == nil {
		var api *APIError
		if err := c.post(ctx, "/v1/auth/signout", token, nil, nil); err != nil && !(errors.As(err, &api) && api.Status == http.StatusUnauthorized) {
			// Forgotten here; the service drops the session when its
			// refresh token expires.
			return errors.Join(deleted, err)
		}
	}
	return deleted
}

// forget drops the session here (memory and store): a sign-out, or the
// account deleted on the service.
func (c *Client) forget() error {
	_, err := c.forgetIf(func() bool { return true })
	return err
}

// forgetIf drops the session only when still holds under the session lock
// (the session a deletion was started for, say). It reports whether it did.
func (c *Client) forgetIf(still func() bool) (bool, error) {
	c.writes.Lock()
	defer c.writes.Unlock()
	c.mu.Lock()
	if !still() {
		c.mu.Unlock()
		return false, nil
	}
	c.epoch++
	c.flight = nil
	c.saved, c.access, c.lastPersisted, c.pending, c.pendingDelete, c.loaded = nil, "", "", "", "", true
	c.mu.Unlock()
	return true, storeErr(c.store.Delete())
}

func (c *Client) persist(s *stored) error {
	raw, err := json.Marshal(s)
	if err != nil {
		return err
	}
	return storeErr(c.store.Set(raw))
}

// expiry is when an access token issued now stops being used: a minute
// before the service's expiry, so a request does not race it.
func (c *Client) expiry(seconds int64) time.Time {
	return c.now().Add(time.Duration(seconds)*time.Second - time.Minute)
}

// ErrAccountChanged means the signed-in account is no longer the one a
// request was made for: its work is stale and is not sent.
var ErrAccountChanged = errors.New("account: the signed-in account changed")

// Round is one session of an account: work a sync round does for it is
// bound to it (Client.Round). A refreshed credential is the same session;
// a sign-out, or a sign-in again (even to the same account), ends it.
type Round struct {
	Account string
	epoch   uint64
	pinned  bool // false: any session of Account (the other requests)
}

// Round is the current session, for work bound to it; false when signed
// out.
func (c *Client) Round() (Round, bool, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if err := c.loadLocked(); err != nil {
		return Round{}, false, err
	}
	if c.saved == nil {
		return Round{}, false, nil
	}
	return Round{Account: c.saved.AccountID, epoch: c.epoch, pinned: true}, true, nil
}

// Holds is whether r's session is still the current one.
func (c *Client) Holds(r Round) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.holdsLocked(r)
}

func (c *Client) holdsLocked(r Round) bool {
	return c.saved != nil && c.saved.AccountID == r.Account && (!r.pinned || c.epoch == r.epoch)
}

// WhileHolds runs commit only while r's session is the current one, and
// holds every session change (sign-in, sign-out, a refused refresh) off
// until it returns: what commit writes belongs to r's session, never to the
// one after it. It reports false, without running commit, once r's session
// has gone. commit must not call back into c.
func (c *Client) WhileHolds(r Round, commit func() error) (bool, error) {
	c.writes.Lock()
	defer c.writes.Unlock()
	if !c.Holds(r) {
		return false, nil
	}
	return true, commit()
}

// accessTokenFor is AccessToken, for r only: a token is returned only
// while r's session is the current one, so work planned for one session
// never reaches another.
func (c *Client) accessTokenFor(ctx context.Context, r Round) (string, error) {
	token, err := c.AccessToken(ctx)
	if err != nil {
		return "", err
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.holdsLocked(r) || c.access != token {
		return "", ErrAccountChanged
	}
	return token, nil
}

// authed makes a request for account acct with its access token. A 401
// means the access token stopped working before its time (the session was
// refreshed elsewhere in this process, or revoked): it is dropped and the
// request retried once with a fresh one, still for acct only.
func (c *Client) authed(ctx context.Context, acct, method, path string, body, out any) error {
	return c.authedEach(ctx, Round{Account: acct}, method, path, func() (any, error) { return body, nil }, nil, out)
}

// authedEach is authed for r (Round) with the request's body made by body
// just before each dispatch, the replay after a 401 included; an error
// from body ends the request unsent. wroteNothing, when set, hears of each
// dispatch that provably wrote nothing (exchange): a refusal as soon as
// its status line is read, before its body and before any refresh or
// replay. An error from it ends the request. body may wait (on a lock):
// the session is checked again after it, and a dispatch whose session
// ended meanwhile is not sent, and wrote nothing. The replay after a 401
// stays in r's session: a refresh is, a sign-in again is not.
func (c *Client) authedEach(ctx context.Context, r Round, method, path string, body func() (any, error), wroteNothing func() error, out any) error {
	for attempt := 0; ; attempt++ {
		token, err := c.accessTokenFor(ctx, r)
		if err != nil {
			return err
		}
		b, err := body()
		if err != nil {
			return err
		}
		if !c.Holds(r) {
			if wroteNothing != nil {
				if err := wroteNothing(); err != nil {
					return err
				}
			}
			return ErrAccountChanged
		}
		err = c.exchange(ctx, method, path, token, b, wroteNothing, out)
		var api *APIError
		if attempt == 0 && errors.As(err, &api) && api.Status == http.StatusUnauthorized {
			c.mu.Lock()
			if c.access == token {
				c.access = ""
			}
			c.mu.Unlock()
			continue
		}
		return err
	}
}

// post sends body as JSON (none when nil) and decodes a 2xx answer into
// out (when not nil); any other answer is an *APIError.
func (c *Client) post(ctx context.Context, path, bearer string, body any, out any) error {
	return c.send(ctx, http.MethodPost, path, bearer, body, out)
}

func (c *Client) send(ctx context.Context, method, path, bearer string, body any, out any) error {
	return c.exchange(ctx, method, path, bearer, body, nil, out)
}

// exchange is send, with wroteNothing (when set) called when the request
// provably wrote nothing: on a 4xx status line, before the answer's body
// is read (a refusal stalled or cut in its body is still known as one),
// on any exit before the request is handed to the transport (its encoding
// or building failed), or on a failure before the request had a
// connection (httptrace GotConn never fired: ctx done before it went out,
// a dial or TLS failure). Once it has a connection, Go can't tell whether
// any of it was written, so a failure then proves nothing. An error from
// wroteNothing is returned in place of the request's.
func (c *Client) exchange(ctx context.Context, method, path, bearer string, body any, wroteNothing func() error, out any) (err error) {
	handed := false
	defer func() {
		if !handed && wroteNothing != nil {
			if hookErr := wroteNothing(); hookErr != nil {
				err = hookErr
			}
		}
	}()
	var reader io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			return err
		}
		reader = bytes.NewReader(raw)
	}
	var connected atomic.Bool
	if wroteNothing != nil {
		ctx = httptrace.WithClientTrace(ctx, &httptrace.ClientTrace{GotConn: func(httptrace.GotConnInfo) { connected.Store(true) }})
	}
	req, err := http.NewRequestWithContext(ctx, method, c.service+path, reader)
	if err != nil {
		return err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if bearer != "" {
		req.Header.Set("Authorization", "Bearer "+bearer)
	}
	handed = true
	resp, err := c.http.Do(req)
	if err != nil {
		if wroteNothing != nil && !connected.Load() {
			if hookErr := wroteNothing(); hookErr != nil {
				return hookErr
			}
		}
		return err
	}
	defer resp.Body.Close()
	if wroteNothing != nil && resp.StatusCode >= 400 && resp.StatusCode < 500 {
		if err := wroteNothing(); err != nil {
			return err
		}
	}
	// A sync page holds up to 500 items of the account's 1 MB of bodies
	// (prompts are up to 8 KB each), so an answer may run past a megabyte.
	raw, err := readAnswer(resp.Body, 4<<20)
	if resp.StatusCode < 200 || resp.StatusCode > 299 {
		// The status decides; the code only when the body could be read
		// (Code "" for a body cut short).
		var answer struct {
			Error string `json:"error"`
		}
		if err == nil {
			_ = json.Unmarshal(raw, &answer)
		}
		return &APIError{Status: resp.StatusCode, Code: answer.Error}
	}
	if err != nil {
		return err
	}
	if out == nil {
		return nil
	}
	if err := json.Unmarshal(raw, out); err != nil {
		return &UnexpectedResponseError{Err: err}
	}
	return nil
}

func randomB64(n int) (string, error) {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(b), nil
}

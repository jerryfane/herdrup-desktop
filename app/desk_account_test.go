package main

import (
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/jerryfane/herdrup-desktop/internal/account"
)

type noSecrets struct{}

func (noSecrets) Get(string) ([]byte, error) { return nil, errors.ErrUnsupported }
func (noSecrets) Set(string, []byte) error   { return errors.ErrUnsupported }
func (noSecrets) Delete(string) error        { return errors.ErrUnsupported }

// herdrup://account# goes to the account sign-in only, beside the pairing
// and invitation links the system opens the same way; a link this app did
// not start is not redeemed and says why.
func TestAccountLinksReachOnlyTheAccountRoute(t *testing.T) {
	store := account.NewSecretsStore(noSecrets{}, errors.New("not found"))
	d := newDesk(t.TempDir())
	d.account, d.accountStore = account.New("http://127.0.0.1:1", "linux", store, nil), store
	got := make(chan AccountState, 1)
	previous := publishAccount
	publishAccount = func(s AccountState) { got <- s }
	t.Cleanup(func() { publishAccount = previous })

	link := account.LinkPrefix + "code=" + strings.Repeat("c", 43)
	if d.queueGuestInvitation(link) || d.queuePairingLink(link) {
		t.Fatal("an account link was taken as an invitation or a pairing link")
	}
	if !d.queueAccountLink(link) {
		t.Fatal("the account route refused its own link")
	}
	if d.queueAccountLink("herdrup://pair#x") {
		t.Fatal("the account route took a pairing link")
	}
	select {
	case s := <-got:
		if s.SignedIn || s.Problem == "" || s.Persistent {
			t.Fatalf("unstarted sign-in: %+v; want signed out, a problem, not persistent (no credential store)", s)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("no account state published")
	}
}

// Owner report 2026-12-01: on Windows, Continue with Google opened the app
// from the browser and nothing happened. Windows hands the app
// herdrup://account/#code=… (a slash before the fragment, as with invites,
// aba214f); the route took only herdrup://account# and dropped the link.
func TestAccountSignInFinishesFromTheWindowsSpellingOfTheLink(t *testing.T) {
	quietSync(t)
	_, srv := newWorker(t, "")
	// Signed out: an empty credential store.
	d := newDesk(t.TempDir())
	d.account = account.New(srv.URL, "windows", &signedInStore{}, srv.Client())
	d.accountStore = account.NewSecretsStore(noSecrets{}, errors.New("not found"))
	got := make(chan AccountState, 1)
	previous := publishAccount
	publishAccount = func(s AccountState) { got <- s }
	t.Cleanup(func() { publishAccount = previous })
	if _, err := d.account.StartSignIn(account.Google); err != nil {
		t.Fatal(err)
	}
	if !d.queueAccountLink("herdrup://account/#code=" + strings.Repeat("c", 43)) {
		t.Fatal("the Windows spelling of the sign-in link was dropped")
	}
	select {
	case s := <-got:
		if !s.SignedIn || s.Problem != "" {
			t.Fatalf("after the browser's link: %+v; want signed in", s)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("no account state published")
	}
	for _, text := range []string{"herdrup://account", "herdrup://account/", "herdrup://pair/#x"} {
		if d.queueAccountLink(text) {
			t.Errorf("%q was taken as an account link", text)
		}
	}
}

func TestAccountPlatform(t *testing.T) {
	cases := []struct {
		goos string
		want string
	}{
		{"darwin", "macos"},
		{"windows", "windows"},
		{"android", "android"},
		{"linux", "linux"},
		{"freebsd", "linux"},
	}
	for _, tc := range cases {
		if got := account.Platform(tc.goos); got != tc.want {
			t.Errorf("account.Platform(%q) = %q, want %q", tc.goos, got, tc.want)
		}
	}
}

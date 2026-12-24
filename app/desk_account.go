package main

import (
	"context"
	"crypto/x509"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"os"
	"path/filepath"
	"time"

	"github.com/egoist/mygo"
	"github.com/jerryfane/herdrup-desktop/internal/account"
)

// AccountState is what Settings shows about the HerdrUp account (design
// #698 §2.3, §2.5).
type AccountState struct {
	SignedIn bool `json:"signedIn"`
	// DisplayHint is the Google address the service sent at sign-in, ""
	// for Apple. It is kept with the session in the credential store, so
	// it survives a relaunch and goes with a sign-out or an ended session.
	DisplayHint string `json:"displayHint,omitempty"`
	// Persistent is false where the system has no credential store: the
	// session ends when the app quits.
	Persistent bool `json:"persistent"`
	// Problem is why the newest sign-in or session check failed, "" if none.
	Problem string `json:"problem,omitempty"`
	// SyncFailed is true while this account's newest machine sync failed:
	// the host home's account avatar shows it needs attention.
	SyncFailed bool `json:"syncFailed,omitempty"`
}

// AccountChanged tells the page the account state changed (a finished
// sign-in, a refused session, sign-out).
var AccountChanged = mygo.NewEvent[AccountState]("account:changed")

// publishAccount sends one state to the page; tests replace it.
var publishAccount = func(s AccountState) { AccountChanged.Broadcast(s) }

// accountPlatform is the service's platform name for GOOS.
func accountPlatform(goos string) string {
	switch goos {
	case "darwin":
		return "macos"
	case "windows":
		return "windows"
	}
	return "linux"
}

// accountServiceURL is the account service. HERDRUP_ACCOUNT_URL replaces
// it (a local service in tests and probes); smoke and reference runs, which
// must not reach the network, get an unroutable one.
func accountServiceURL() string {
	if url := os.Getenv("HERDRUP_ACCOUNT_URL"); url != "" {
		return url
	}
	if smokeEnabled() || refEnabled() {
		return "http://127.0.0.1:1"
	}
	return account.DefaultService
}

// mygoSecrets adapts mygo.Secrets (whose Set accepts variadic SecretOptions)
// to account.Secrets.
type mygoSecrets struct{}

func (mygoSecrets) Get(key string) ([]byte, error)        { return mygo.Secrets.Get(key) }
func (mygoSecrets) Set(key string, value []byte) error    { return mygo.Secrets.Set(key, value) }
func (mygoSecrets) Delete(key string) error               { return mygo.Secrets.Delete(key) }

func newAccountClient(goos, dataDir string) (*account.Client, *account.SecretsStore) {
	store := account.NewSecretsStore(mygoSecrets{}, mygo.ErrSecretNotFound)
	var opts []account.Option
	if dataDir != "" {
		opts = append(opts, account.WithRefreshLock(filepath.Join(dataDir, account.RefreshLockFile)))
	}
	return account.New(accountServiceURL(), accountPlatform(goos), store, nil, opts...), store
}

func (d *Desk) accountState(problem string) AccountState {
	// Current first: it reads the store, which is when a system without a
	// credential store is found out.
	current, err := d.account.Current()
	s := AccountState{Persistent: d.accountStore.Persistent(), Problem: problem}
	if err != nil {
		log.Printf("account: saved sign-in: %v", err)
		s.Problem = accountProblem(err)
		return s
	}
	if current != nil {
		s.SignedIn, s.DisplayHint = true, current.DisplayHint
		s.SyncFailed = d.syncFailed(current.AccountID)
	}
	return s
}

// AccountProviders are the ways the HerdrUp account service can sign in
// on the web now ("apple", "google"; its /v1/health web_sign_in_* flags):
// the page shows a button for each, and no account row or first-launch
// sign-in when there are none. A service it can't reach is an error, not
// none: the account row stays, with the problem, worded by accountProblem.
func (d *Desk) AccountProviders(ctx context.Context) ([]string, error) {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	live, err := d.account.WebSignInProviders(ctx)
	if err != nil {
		log.Printf("account: providers: %v", err)
		return nil, errors.New(accountProblem(err))
	}
	out := make([]string, 0, len(live))
	for _, p := range live {
		out = append(out, string(p))
	}
	return out, nil
}

// AccountState is the account as the app holds it. It does not ask the
// service: AccountCheck does.
func (d *Desk) AccountState() AccountState { return d.accountState("") }

// AccountCheck asks the service whether the session still works (a refresh
// when the access token is old), so a removed device shows signed out.
func (d *Desk) AccountCheck(ctx context.Context) AccountState {
	_, err := d.account.AccessToken(ctx)
	if errors.Is(err, account.ErrSignedOut) {
		err = nil
	}
	s := d.accountState("")
	if err != nil {
		s.Problem = accountProblem(err)
	}
	return s
}

// AccountSignIn opens the sign-in for provider ("apple" or "google") in
// the system browser. The browser comes back on herdrup://account#…
// (queueAccountLink).
func (d *Desk) AccountSignIn(provider string) error {
	link, err := d.account.StartSignIn(account.Provider(provider))
	if err != nil {
		return err
	}
	return d.openBrowser(link)
}

// AccountSignOut ends the session.
func (d *Desk) AccountSignOut(ctx context.Context) AccountState {
	err := d.account.SignOut(ctx)
	s := d.accountState("")
	if err != nil {
		// Signed out here either way; the note says the service may not know.
		log.Printf("account: sign-out: %v", err)
	}
	publishAccount(s)
	return s
}

// queueAccountLink takes a herdrup://account#code=… link the system opened
// (herdrup://account/#… on Windows) and redeems it; false for any other link.
func (d *Desk) queueAccountLink(text string) bool {
	link, ok := account.AppLink(text)
	if !ok {
		return false
	}
	if account.IsDeleteLink(link) {
		go d.finishAccountDelete(link)
		return true
	}
	go func() {
		code, ok := account.CodeFromLink(link)
		problem := ""
		if failed, isError := account.ErrorFromLink(link); isError {
			d.account.AbandonSignIn()
			problem = signInEndedProblem(failed)
		} else if !ok {
			problem = "This sign-in link is not complete. Sign in again."
		} else {
			ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
			_, err := d.account.FinishSignIn(ctx, code)
			cancel()
			if err != nil {
				problem = accountProblem(err)
			} else {
				// This computer joins the account's devices, then the account's
				// machines arrive (1B), as the Swift app does after sign-in.
				ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
				if err := d.enrolThisDevice(ctx); err != nil {
					log.Printf("account: add this computer: %v", err)
				}
				cancel()
				d.syncMachinesSoon()
			}
		}
		publishAccount(d.accountState(problem))
	}()
	return true
}

// signInEndedProblem is the service's reason a sign-in ended without a
// session (web.ts back()), in the app's words; "" for a cancel, which needs
// none. The web guest says the same (src/web/account.ts).
func signInEndedProblem(code string) string {
	switch code {
	case "cancelled":
		return ""
	case "flow_expired":
		return "The sign-in took too long. Sign in again."
	case "browser_mismatch":
		return "The sign-in finished in a different browser than it started in. Sign in again."
	case "provider_not_configured":
		return "This way of signing in isn't available yet."
	}
	return "The sign-in didn't go through. Sign in again."
}

// accountProblem is an account error in the app's words: a failure of
// this computer's credential store, an answer from the service (or from
// something in front of it), or, when nothing answered, why not
// (unreachableCause): its fix is on this computer or its network.
func accountProblem(err error) string {
	var (
		api        *account.APIError
		health     *account.HealthError
		store      *account.StoreError
		unexpected *account.UnexpectedResponseError
	)
	switch {
	case errors.As(err, &store):
		return "Couldn't read or save the sign-in in this computer's credential store."
	case errors.Is(err, account.ErrNoSignIn):
		return "This sign-in was started elsewhere or already finished. Sign in again from Settings."
	case errors.As(err, &api) && api.Status == 429:
		return "Too many sign-in attempts. Try again in a few minutes."
	case errors.As(err, &api) && api.Status >= 400 && api.Status < 500:
		return "The sign-in didn't go through. Sign in again."
	case errors.As(err, &api):
		return "The account service is unavailable. Try again later."
	case errors.As(err, &health):
		return fmt.Sprintf("The account service is unavailable (it answered %d). Try again later.", health.Status)
	case errors.As(err, &unexpected):
		return "Something other than the account service answered (a sign-in page, proxy or network filter can cause this)."
	}
	return "Couldn't reach the account service: " + unreachableCause(err) + "."
}

// unreachableCause is why a request to the account service got no answer,
// as someone fixing their computer or network reads it; the error's own
// text when it is none of the known causes.
func unreachableCause(err error) string {
	var (
		netErr   net.Error
		dns      *net.DNSError
		unknown  x509.UnknownAuthorityError
		invalid  x509.CertificateInvalidError
		hostname x509.HostnameError
		op       *net.OpError
	)
	switch {
	case errors.Is(err, context.DeadlineExceeded) || errors.As(err, &netErr) && netErr.Timeout():
		return "no answer in time (check the connection, or a proxy or VPN in the way)"
	case errors.As(err, &dns):
		return "its address didn't resolve (check the connection or DNS)"
	case errors.As(err, &invalid) && invalid.Reason == x509.Expired:
		return "its certificate isn't valid at this computer's date (check the date and time)"
	case errors.As(err, &unknown):
		return "its certificate isn't trusted on this computer (antivirus HTTPS scanning or a proxy can cause this)"
	case errors.As(err, &hostname):
		return "the certificate that answered is for another site (a proxy or network filter is in the way)"
	case errors.As(err, &invalid):
		return "its certificate was refused"
	case errors.As(err, &op) && op.Op == "dial":
		return "the connection was refused or blocked (a firewall, proxy or VPN can cause this)"
	case errors.As(err, &op) || errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF):
		return "the connection was cut (a firewall, proxy or VPN can cause this)"
	}
	return err.Error()
}

package main

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/jerryfane/herdrup-desktop/internal/account"
)

// A service the app can't reach says why, through the client the app
// builds (account.New without a client), so a friend's computer that
// blocks or intercepts the request shows the cause to fix there.
func TestAccountProvidersSayWhyTheServiceIsUnreachable(t *testing.T) {
	health := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"ok":true,"features":["web_sign_in_apple"]}`))
	})
	providers := func(service string, ctx context.Context) error {
		d := newDesk(t.TempDir())
		d.account = account.New(service, "windows", &signedInStore{}, nil)
		_, err := d.AccountProviders(ctx)
		return err
	}

	// An HTTPS answer whose certificate this computer doesn't trust
	// (antivirus HTTPS scanning, a proxy that re-signs).
	intercepted := httptest.NewTLSServer(health)
	defer intercepted.Close()
	if err := providers(intercepted.URL, context.Background()); err == nil || !strings.Contains(err.Error(), "certificate isn't trusted") {
		t.Fatalf("untrusted certificate: %v", err)
	}

	// Nothing accepts the connection (a firewall, a dead proxy).
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	refused := "http://" + ln.Addr().String()
	_ = ln.Close()
	if err := providers(refused, context.Background()); err == nil || !strings.Contains(err.Error(), "refused or blocked") {
		t.Fatalf("refused: %v", err)
	}

	// Accepted, never answered.
	release := make(chan struct{})
	hung := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-r.Context().Done():
		case <-release:
		}
	}))
	defer hung.Close()
	defer close(release)
	ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel()
	if err := providers(hung.URL, ctx); err == nil || !strings.Contains(err.Error(), "no answer in time") {
		t.Fatalf("hung: %v", err)
	}

	// Accepted, then closed before any answer.
	cut := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, _, err := w.(http.Hijacker).Hijack()
		if err == nil {
			_ = conn.Close()
		}
	}))
	defer cut.Close()
	if err := providers(cut.URL, context.Background()); err == nil || !strings.Contains(err.Error(), "connection was cut") {
		t.Fatalf("cut: %v", err)
	}

	// Answers that aren't the service's health: it was reached.
	unavailable := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "down", http.StatusServiceUnavailable)
	}))
	defer unavailable.Close()
	if err := providers(unavailable.URL, context.Background()); err == nil || err.Error() != "The account service is unavailable (it answered 503). Try again later." {
		t.Fatalf("503: %v", err)
	}
	// Complete 200 answers that aren't the service's health: a sign-in
	// page, an empty or blank body, the wrong JSON.
	padded := `{"ok":true,"features":["web_sign_in_apple"]}` + strings.Repeat(" ", 16<<10)
	for _, body := range []string{"<html>Sign in to the hotel Wi-Fi</html>", "", "  \n", "[1, 2]", `{"error":"access_denied"}`, "null", padded} {
		other := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			_, _ = w.Write([]byte(body))
		}))
		err := providers(other.URL, context.Background())
		other.Close()
		if err == nil || !strings.Contains(err.Error(), "Something other than the account service answered") {
			t.Fatalf("200 %q: %v", body, err)
		}
	}

	// The same service, reachable: no problem.
	ok := httptest.NewServer(health)
	defer ok.Close()
	if err := providers(ok.URL, context.Background()); err != nil {
		t.Fatalf("reachable: %v", err)
	}
}

// Causes the test servers can't stage are read from the errors the
// standard library wraps them in.
func TestUnreachableCauseNamesDNSAndClockProblems(t *testing.T) {
	dns := &url.Error{Op: "Get", URL: account.DefaultService, Err: &net.OpError{Op: "dial", Net: "tcp", Err: &net.DNSError{Err: "no such host", Name: "accounts.herdrup.app", IsNotFound: true}}}
	if got := accountProblem(dns); !strings.Contains(got, "didn't resolve") {
		t.Fatalf("dns: %q", got)
	}
	expired := &url.Error{Op: "Get", URL: account.DefaultService, Err: &tls.CertificateVerificationError{Err: x509.CertificateInvalidError{Reason: x509.Expired}}}
	if got := accountProblem(expired); !strings.Contains(got, "date and time") {
		t.Fatalf("expired: %q", got)
	}
	if got := accountProblem(errors.New("proxyconnect tcp: something new")); got != "Couldn't reach the account service: proxyconnect tcp: something new." {
		t.Fatalf("other: %q", got)
	}
}

type brokenStore struct{}

func (brokenStore) Get() ([]byte, error) {
	return nil, errors.New("credential manager: read: access denied")
}
func (brokenStore) Set([]byte) error { return nil }
func (brokenStore) Delete() error    { return nil }

// A saved sign-in this computer's credential store won't give back is a
// problem here, not the service's: on the plain read and on Settings'
// check, which reads the store before it asks the service.
func TestAccountStateBlamesTheCredentialStoreNotTheService(t *testing.T) {
	d := newDesk(t.TempDir())
	d.account = account.New("http://127.0.0.1:1", "windows", brokenStore{}, nil)
	const want = "Couldn't read or save the sign-in in this computer's credential store."
	if got := d.AccountState().Problem; got != want {
		t.Fatalf("state: %q", got)
	}
	if got := d.AccountCheck(context.Background()).Problem; got != want {
		t.Fatalf("check: %q", got)
	}
}

// Settings' check refreshes an old session: a complete answer that isn't
// the service's (a sign-in page, the wrong JSON) is worded as such, not
// as a service that couldn't be reached.
func TestAccountCheckWordsAnUnexpectedRefreshAnswer(t *testing.T) {
	for _, body := range []string{"<html>Sign in to the hotel Wi-Fi</html>", "[1, 2]"} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			_, _ = w.Write([]byte(body))
		}))
		d := newDesk(t.TempDir())
		signInTo(d, srv, "acct")
		got := d.AccountCheck(context.Background()).Problem
		srv.Close()
		if !strings.Contains(got, "Something other than the account service answered") {
			t.Fatalf("refresh answered %q: %q", body, got)
		}
	}
}

package mcp

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"time"

	"github.com/egoist/mygo"
	"github.com/jerryfane/herdrup-desktop/internal/account"
	"github.com/jerryfane/herdrup-desktop/internal/bridge"
	"github.com/jerryfane/herdrup-desktop/internal/guest"
	"golang.org/x/crypto/ssh"
)

const (
	// EnvDataDir overrides the default Herdrup Desktop user-data directory.
	EnvDataDir = "HERDRUP_DATA_DIR"
	// EnvAccountURL overrides account.DefaultService, matching app/desk_account.go:58.
	EnvAccountURL = "HERDRUP_ACCOUNT_URL"
	// EnvSecretsService overrides DefaultSecretsService (e.g. for `mygo dev` builds).
	EnvSecretsService = "HERDRUP_SECRETS_SERVICE"
	// DefaultSecretsService is Herdrup Desktop's credential-store service name
	// (mygo.config.ts:40 identifier), used by mygo.Secrets in app/desk_account.go:68.
	DefaultSecretsService = "com.jerryfane.herdrup-desktop"
)

// ErrAccountSignInRequired is returned when an account-bound guest share or
// account-bound join needs a HerdrUp Desktop account session that is not saved
// on this computer.
var ErrAccountSignInRequired = errors.New("This share is tied to a HerdrUp account; sign in to HerdrUp Desktop on this computer once.")

func accountPlatform(goos string) string {
	switch goos {
	case "darwin":
		return "macos"
	case "windows":
		return "windows"
	}
	return "linux"
}

func accountServiceURL() string {
	if url := os.Getenv(EnvAccountURL); url != "" {
		return url
	}
	return account.DefaultService
}

func secretsServiceName() string {
	if svc := os.Getenv(EnvSecretsService); svc != "" {
		return svc
	}
	return DefaultSecretsService
}

// AccountRefreshLockPath returns dataDir/account-refresh.lock, the same
// cross-process lock file Herdrup Desktop uses in app/desk_account.go.
// When dataDir is empty it falls back to DefaultDataDir.
func AccountRefreshLockPath(dataDir string) string {
	if dataDir == "" {
		var err error
		dataDir, err = DefaultDataDir()
		if err != nil || dataDir == "" {
			return ""
		}
	}
	return filepath.Join(dataDir, account.RefreshLockFile)
}

// mygoSecrets adapts mygo.SecretsModule (whose Set accepts variadic SecretOptions)
// to account.Secrets.
type mygoSecrets struct{ mod mygo.SecretsModule }

func (s mygoSecrets) Get(key string) ([]byte, error)     { return s.mod.Get(key) }
func (s mygoSecrets) Set(key string, value []byte) error { return s.mod.Set(key, value) }
func (s mygoSecrets) Delete(key string) error            { return s.mod.Delete(key) }

// AccountClient builds an account.Client backed by the exact same OS
// credential store entry Herdrup Desktop writes (mygo.Secrets under
// DefaultSecretsService, key account.SecretKey = "account-refresh"),
// serialized with Desktop via dataDir/account-refresh.lock.
func AccountClient(dataDir string) *account.Client {
	store := account.NewSecretsStore(mygoSecrets{mygo.Secrets.Service(secretsServiceName())}, mygo.ErrSecretNotFound)
	var opts []account.Option
	if lockPath := AccountRefreshLockPath(dataDir); lockPath != "" {
		opts = append(opts, account.WithRefreshLock(lockPath))
	}
	return account.New(accountServiceURL(), accountPlatform(runtime.GOOS), store, nil, opts...)
}

// DefaultAccountClient builds an account.Client backed by Herdrup Desktop's
// OS credential store and default data directory refresh lock.
func DefaultAccountClient() *account.Client {
	return AccountClient("")
}

// AccountStatementSource adapts account.Client + account.StatementCache to
// guest.StatementSource, matching app/desk_guest.go:134-147.
type AccountStatementSource struct {
	client *account.Client
	cache  *account.StatementCache
}

// NewAccountStatementSource wraps client with a fresh StatementCache.
func NewAccountStatementSource(client *account.Client) *AccountStatementSource {
	return &AccountStatementSource{
		client: client,
		cache:  account.NewStatementCache(client),
	}
}

// StatementSourceForDir returns an AccountStatementSource reading Herdrup
// Desktop's saved account session from the OS credential store and using
// dataDir/account-refresh.lock for cross-process refresh locking.
func StatementSourceForDir(dataDir string) *AccountStatementSource {
	return NewAccountStatementSource(AccountClient(dataDir))
}

// DefaultStatementSource returns an AccountStatementSource reading Herdrup
// Desktop's saved account session from the OS credential store.
func DefaultStatementSource() *AccountStatementSource {
	return StatementSourceForDir("")
}

// SignedIn reports whether a saved account session exists in the store without
// making network requests.
func (s *AccountStatementSource) SignedIn() (bool, error) {
	if s == nil || s.client == nil {
		return false, nil
	}
	cur, err := s.client.Current()
	if err != nil {
		return false, err
	}
	return cur != nil, nil
}

// Statement implements guest.StatementSource, matching app/desk_guest.go:136-145.
func (s *AccountStatementSource) Statement(ctx context.Context, host string, minLeft time.Duration) (guest.Statement, error) {
	if s == nil || s.cache == nil {
		return guest.Statement{}, guest.ErrAccountRequired
	}
	got, err := s.cache.Get(ctx, host, minLeft)
	if errors.Is(err, account.ErrSignedOut) {
		return guest.Statement{}, guest.ErrAccountRequired
	}
	if err != nil {
		return guest.Statement{}, err
	}
	return guest.Statement{
		JWS:     got.JWS,
		Exp:     got.Exp,
		Live:    func() bool { return s.cache.Live(got) },
		Account: got.Account(),
	}, nil
}

// Drop implements guest.StatementSource, matching app/desk_guest.go:147.
func (s *AccountStatementSource) Drop(host, jws string) {
	if s != nil && s.cache != nil {
		s.cache.Drop(host, jws)
	}
}

// formatGuestError translates missing-account errors into ErrAccountSignInRequired
// while leaving all other errors intact.
func formatGuestError(err error) error {
	if err == nil {
		return nil
	}
	if errors.Is(err, guest.ErrAccountRequired) || errors.Is(err, account.ErrSignedOut) {
		return ErrAccountSignInRequired
	}
	return err
}

// DefaultDataDir returns the directory where Herdrup Desktop stores
// machines.json, host-keys.json, shared-connections.json, and guest-identity.
// This matches mygo.App.Path(mygo.PathUserData) (os.UserConfigDir() + "/herdrup")
// without requiring the desktop app to be running.
func DefaultDataDir() (string, error) {
	if env := os.Getenv(EnvDataDir); env != "" {
		return env, nil
	}
	cfg, err := os.UserConfigDir()
	if err != nil {
		return "", fmt.Errorf("resolve user config dir: %w", err)
	}
	return filepath.Join(cfg, "herdrup"), nil
}

// SavedMachine mirrors app.Machine in machines.json (read-only view).
type SavedMachine struct {
	Nickname    string `json:"nickname"`
	Host        string `json:"host"`
	Port        int    `json:"port"`
	User        string `json:"user"`
	KeyPath     string `json:"keyPath"`
	Session     string `json:"session"`
	Paired      bool   `json:"paired,omitempty"`
	HostKeyType string `json:"hostKeyType,omitempty"`
	HostKeyPin  string `json:"hostKeyPin,omitempty"`
	LocalID     string `json:"localId,omitempty"`
}

// ID returns user@host:port, matching app/desk.go:machineID.
func (m SavedMachine) ID() string {
	port := m.Port
	if port == 0 {
		port = 22
	}
	return m.User + "@" + net.JoinHostPort(m.Host, strconv.Itoa(port))
}

// Label returns the human display label for m.
func (m SavedMachine) Label() string {
	if m.Nickname != "" {
		return m.Nickname
	}
	return m.Host
}

type machineStoreFile struct {
	Active   string         `json:"active"`
	Machines []SavedMachine `json:"machines"`
}

// LoadMachines reads machines.json (or legacy machine.json) from dataDir.
// Missing files return an empty slice and nil error so guest-only users work
// with zero SSH machines configured.
func LoadMachines(dataDir string) ([]SavedMachine, error) {
	if dataDir == "" {
		return nil, nil
	}
	data, err := os.ReadFile(filepath.Join(dataDir, "machines.json"))
	if err == nil {
		var st machineStoreFile
		if err := json.Unmarshal(data, &st); err != nil {
			return nil, fmt.Errorf("read machines.json: %w", err)
		}
		for i := range st.Machines {
			if st.Machines[i].Port == 0 {
				st.Machines[i].Port = 22
			}
		}
		return st.Machines, nil
	}
	if !errors.Is(err, fs.ErrNotExist) {
		return nil, err
	}
	data, err = os.ReadFile(filepath.Join(dataDir, "machine.json"))
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var m SavedMachine
	if err := json.Unmarshal(data, &m); err != nil {
		return nil, fmt.Errorf("read machine.json: %w", err)
	}
	if m.Port == 0 {
		m.Port = 22
	}
	return []SavedMachine{m}, nil
}

// profilePin matches app/desk_pairing.go:profilePin.
type profilePin string

func (p profilePin) Pin(string) (string, bool, error) { return string(p), true, nil }
func (p profilePin) SetPin(string, string) error {
	return errors.New("this machine keeps the host key its pairing pinned")
}

// PinsFor returns the host-key pin store for m, matching app/desk_pairing.go:pinsFor.
func PinsFor(dataDir string, m SavedMachine) bridge.PinStore {
	if m.HostKeyPin != "" {
		return profilePin(m.HostKeyPin)
	}
	return bridge.NewFilePinStore(filepath.Join(dataDir, "host-keys.json"))
}

var pairingHostKeyAlgorithms = []string{ssh.KeyAlgoED25519, ssh.KeyAlgoRSASHA512, ssh.KeyAlgoRSASHA256}

var pairHostKeyTypes = map[string]string{
	ssh.KeyAlgoED25519:  ssh.CertAlgoED25519v01,
	ssh.KeyAlgoECDSA256: ssh.CertAlgoECDSA256v01,
	ssh.KeyAlgoECDSA384: ssh.CertAlgoECDSA384v01,
	ssh.KeyAlgoECDSA521: ssh.CertAlgoECDSA521v01,
}

// HostKeyAlgorithms returns the host key algorithms for m, matching app/desk_pairing.go:hostKeyAlgorithms.
func HostKeyAlgorithms(m SavedMachine) []string {
	switch {
	case !m.Paired:
		return nil
	case m.HostKeyType != "":
		if cert, ok := pairHostKeyTypes[m.HostKeyType]; ok {
			return []string{m.HostKeyType, cert}
		}
		return []string{m.HostKeyType}
	}
	return pairingHostKeyAlgorithms
}

// GuestStore returns the guest.Store at dataDir/shared-connections.json,
// matching app/desk.go:603.
func GuestStore(dataDir string) *guest.Store {
	return guest.NewStore(filepath.Join(dataDir, "shared-connections.json"))
}

// GuestIdentityPath returns dataDir/guest-identity, matching app/desk_guest.go:90.
func GuestIdentityPath(dataDir string) string {
	return filepath.Join(dataDir, "guest-identity")
}

// LoadOrCreateGuestIdentity loads the device's guest identity from dataDir,
// matching app/desk_guest.go:85-95: if shares already exist, ExistingIdentity
// is used so a lost key is never silently replaced.
func LoadOrCreateGuestIdentity(dataDir string, store *guest.Store) (guest.Identity, error) {
	shares, err := store.List()
	if err != nil {
		return guest.Identity{}, err
	}
	path := GuestIdentityPath(dataDir)
	if len(shares) > 0 {
		return guest.ExistingIdentity(path)
	}
	return guest.LoadIdentity(path)
}

// JoinOptions configures JoinGuest (optional overrides for tests).
type JoinOptions struct {
	InviteTransport http.RoundTripper
	Now             func() time.Time
	DeviceName      string
	// Keep controls whether an account-capable invitation is bound to the
	// signed-in HerdrUp account ("account"), kept on this device only
	// ("device"), or bound when signed in and kept on this device otherwise
	// ("auto" or "", the default).
	Keep       string
	Statements guest.StatementSource
}

// JoinGuest redeems a guest invitation link or code and saves the resulting
// grant into the same guest store and identity Herdrup Desktop uses
// (matching app/desk_guest.go:188-248).
func JoinGuest(ctx context.Context, dataDir, inviteText string, opts JoinOptions) (guest.Access, string, error) {
	keep := opts.Keep
	if keep == "" {
		keep = "auto"
	}
	if keep != "auto" && keep != "account" && keep != "device" {
		return guest.Access{}, "", fmt.Errorf("unknown keep mode %q (expected auto, account, or device)", keep)
	}
	nowFn := opts.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	now := nowFn()
	invite, err := guest.Resolve(ctx, inviteText, now, opts.InviteTransport)
	if err != nil {
		return guest.Access{}, "", err
	}
	var bind guest.StatementSource
	if keep == "account" && !invite.Account {
		return guest.Access{}, "", errors.New("this invitation does not support HerdrUp account binding")
	}
	if invite.Account && keep != "device" {
		src := opts.Statements
		if src == nil {
			src = StatementSourceForDir(dataDir)
		}
		if checker, ok := src.(interface{ SignedIn() (bool, error) }); ok {
			signedIn, err := checker.SignedIn()
			if err != nil {
				return guest.Access{}, "", err
			}
			if signedIn {
				bind = src
			} else if keep == "account" {
				return guest.Access{}, "", ErrAccountSignInRequired
			}
		} else {
			bind = src
		}
	}
	store := GuestStore(dataDir)
	identity, err := LoadOrCreateGuestIdentity(dataDir, store)
	if err != nil {
		return guest.Access{}, "", err
	}
	device := opts.DeviceName
	if device == "" {
		if h, err := os.Hostname(); err == nil && h != "" {
			device = h
		} else {
			device = "Desktop"
		}
	}
	access, err := guest.Accept(ctx, invite, identity, device, nowFn(), bind)
	if err != nil {
		return guest.Access{}, "", formatGuestError(err)
	}
	if err := store.Save(access); err != nil {
		return guest.Access{}, "", fmt.Errorf("access was accepted but could not be saved: %w", err)
	}
	return access, identity.Fingerprint(), nil
}

// ListShares returns all saved guest shares from dataDir/shared-connections.json.
func ListShares(dataDir string) ([]guest.Access, error) {
	return GuestStore(dataDir).List()
}

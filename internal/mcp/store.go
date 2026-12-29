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
	"github.com/jerryfane/herdrup-desktop/internal/mygosecrets"
)

const (
	// EnvDataDir overrides the default Herdrup Desktop user-data directory.
	EnvDataDir = "HERDRUP_DATA_DIR"
	// EnvSecretsService overrides the desktop identifier (e.g. for `mygo dev` builds).
	EnvSecretsService = "HERDRUP_SECRETS_SERVICE"
)

// ErrAccountSignInRequired is returned when an account-bound guest share or
// account-bound join needs a HerdrUp Desktop account session that is not saved
// on this computer.
var ErrAccountSignInRequired = errors.New("This share is tied to a HerdrUp account; sign in to HerdrUp Desktop on this computer once.")

func secretsServiceName() string {
	if svc := os.Getenv(EnvSecretsService); svc != "" {
		return svc
	}
	return mygosecrets.Desktop.Identifier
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
	client, _ := mygosecrets.Account(mygo.Secrets.Service(secretsServiceName()), runtime.GOOS, dataDir, false)
	return NewAccountStatementSource(client)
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
// Use mygo's app-data root and Desktop's name, not the helper's executable name.
func DefaultDataDir() (string, error) {
	if env := os.Getenv(EnvDataDir); env != "" {
		return env, nil
	}
	cfg, err := mygo.App.Path(mygo.PathAppData)
	if err != nil {
		return "", fmt.Errorf("resolve user config dir: %w", err)
	}
	return filepath.Join(cfg, mygosecrets.Desktop.Name), nil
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

// PinsFor returns the host-key pin store for m, matching app/desk_pairing.go:pinsFor.
func PinsFor(dataDir string, m SavedMachine) bridge.PinStore {
	if m.HostKeyPin != "" {
		return bridge.ProfilePin(m.HostKeyPin)
	}
	return bridge.NewFilePinStore(filepath.Join(dataDir, "host-keys.json"))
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
	Statements *AccountStatementSource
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
		signedIn, err := src.SignedIn()
		if err != nil {
			return guest.Access{}, "", err
		}
		if signedIn {
			bind = src
		} else if keep == "account" {
			return guest.Access{}, "", ErrAccountSignInRequired
		}
	}
	store := guest.StoreForDir(dataDir)
	identity, err := store.DeviceIdentity(dataDir)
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
	return guest.StoreForDir(dataDir).List()
}

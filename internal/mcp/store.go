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
	"strconv"
	"time"

	"github.com/jerryfane/herdrup-desktop/internal/bridge"
	"github.com/jerryfane/herdrup-desktop/internal/guest"
	"golang.org/x/crypto/ssh"
)

// EnvDataDir overrides the default Herdrup Desktop user-data directory.
const EnvDataDir = "HERDRUP_DATA_DIR"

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
	Statements      guest.StatementSource
}

// JoinGuest redeems a guest invitation link or code and saves the resulting
// grant into the same guest store and identity Herdrup Desktop uses
// (matching app/desk_guest.go:188-248).
func JoinGuest(ctx context.Context, dataDir, inviteText string, opts JoinOptions) (guest.Access, string, error) {
	nowFn := opts.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	now := nowFn()
	invite, err := guest.Resolve(ctx, inviteText, now, opts.InviteTransport)
	if err != nil {
		return guest.Access{}, "", err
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
	access, err := guest.Accept(ctx, invite, identity, device, nowFn(), opts.Statements)
	if err != nil {
		return guest.Access{}, "", err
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

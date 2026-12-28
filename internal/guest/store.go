package guest

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"time"
)

// Store holds grants, never invitation bearers or private device keys.
type Store struct {
	path string
	mu   sync.Mutex
}

func NewStore(path string) *Store { return &Store{path: path} }

// StoreForDir opens the desktop guest grants in a user data directory.
func StoreForDir(dir string) *Store { return NewStore(filepath.Join(dir, "shared-connections.json")) }

func (a Access) validate() error {
	host, err := decode64(a.Endpoint.HostID)
	if err != nil || len(host) != 16 || len(a.Endpoint.HostPublicKey) != 32 || a.GuestID == "" || !validGuestName(a.GuestName) || !validLabel(a.MachineLabel) || !validLabel(a.OwnerName) {
		return errors.New("The saved shared connection is damaged. It was not changed.")
	}
	if a.FolderID != "" {
		if !validFolderName(a.FolderID) || (a.FolderName != "" && !validFolderName(a.FolderName)) || !validFolderName(a.DisplayTitle()) {
			return errors.New("The saved shared connection is damaged. It was not changed.")
		}
	} else {
		if a.AgentTarget == "" || !validLabel(a.AgentName) {
			return errors.New("The saved shared connection is damaged. It was not changed.")
		}
	}
	_, err = a.Endpoint.socketURL()
	return err
}

func (a Access) validateWrite() error {
	if err := a.validate(); err != nil {
		return err
	}
	if a.FolderID == "" && !validTarget(a.AgentTarget) {
		return errors.New("The saved shared connection is damaged. It was not changed.")
	}
	return nil
}
func (s *Store) load() ([]Access, error) {
	data, err := os.ReadFile(s.path)
	if errors.Is(err, os.ErrNotExist) {
		return []Access{}, nil
	}
	if err != nil {
		return nil, err
	}
	var list []Access
	if err := json.Unmarshal(data, &list); err != nil {
		return nil, fmt.Errorf("read saved shared connections: %w", err)
	}
	seen := make(map[string]bool, len(list))
	for _, access := range list {
		if err := access.validate(); err != nil {
			return nil, err
		}
		if seen[access.ID()] {
			return nil, errors.New("Saved shared connections contain duplicate grants.")
		}
		seen[access.ID()] = true
	}
	if list == nil {
		list = []Access{}
	}
	return list, nil
}
func (s *Store) List() ([]Access, error) { s.mu.Lock(); defer s.mu.Unlock(); return s.load() }
func (s *Store) Save(access Access) error {
	// How the share stands in the account is the desk's report, not the
	// grant's.
	access.AccountShare, access.AccountShareProblem = "", ""
	if err := access.validateWrite(); err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	list, err := s.load()
	if err != nil {
		return err
	}
	index := slices.IndexFunc(list, func(item Access) bool { return item.ID() == access.ID() })
	if index < 0 {
		list = append(list, access)
	} else {
		list[index] = access
	}
	return s.save(list)
}

// Relabel saves label as the machine's name on the share id, as a hello's
// reply named it at at (Access.LabeledAt), an unchanged name too, in one
// write; nothing for a share no longer saved.
func (s *Store) Relabel(id, label string, at time.Time) error {
	if !validLabel(label) {
		return errors.New("not a machine label")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	list, err := s.load()
	if err != nil {
		return err
	}
	index := slices.IndexFunc(list, func(item Access) bool { return item.ID() == id })
	if index < 0 {
		return nil
	}
	list[index].MachineLabel, list[index].LabeledAt = label, &at
	return s.save(list)
}

// Rebind updates the shared agent's target (and name, when non-empty and valid)
// on the saved share id, as a returning hello's reply named it (herdr rebinds
// the grant when the owner recreates the agent's pane). Rejects malformed
// targets without clobbering what is saved, ignores empty or invalid names,
// does nothing for a share no longer saved (never resurrects a forgotten
// share), and skips writing when unchanged.
func (s *Store) Rebind(id, target, name string) error {
	if !validTarget(target) {
		return errors.New("not an agent target")
	}
	if name != "" && !validLabel(name) {
		name = ""
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	list, err := s.load()
	if err != nil {
		return err
	}
	index := slices.IndexFunc(list, func(item Access) bool { return item.ID() == id })
	if index < 0 {
		return nil
	}
	changed := list[index].AgentTarget != target
	if changed {
		list[index].AgentTarget = target
	}
	if name != "" && list[index].AgentName != name {
		list[index].AgentName = name
		changed = true
	}
	if !changed {
		return nil
	}
	return s.save(list)
}

// UpdateFolder updates a dynamic folder share's live folder metadata (rename,
// deleted state) as an agent list gives it.
// Rejects invalid folder IDs, does nothing for a share no longer saved, and
// skips writing when unchanged.
func (s *Store) UpdateFolder(id string, info FolderInfo) error {
	if !validFolderName(info.ID) {
		return errors.New("not a folder id")
	}
	name := info.Name
	if !validFolderName(name) {
		name = ""
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	list, err := s.load()
	if err != nil {
		return err
	}
	index := slices.IndexFunc(list, func(item Access) bool { return item.ID() == id })
	if index < 0 {
		return nil
	}
	if list[index].FolderID != info.ID {
		return errors.New("not this share's folder")
	}
	nextName := name
	if nextName == "" {
		nextName = list[index].DisplayTitle()
	}
	if nextName == "" {
		nextName = info.ID
	}
	changed := list[index].FolderID != info.ID ||
		list[index].FolderName != nextName ||
		list[index].FolderDeleted != info.Deleted ||
		list[index].AgentName != nextName ||
		list[index].AgentTarget != ""
	if !changed {
		return nil
	}
	list[index].FolderID = info.ID
	list[index].FolderName = nextName
	list[index].FolderDeleted = info.Deleted
	list[index].AgentName = nextName
	list[index].AgentTarget = ""
	return s.save(list)
}

// NamedAt is when a hello last named the share's machine: LabeledAt, else
// AcceptedAt.
func (a Access) NamedAt() time.Time {
	if a.LabeledAt != nil {
		return *a.LabeledAt
	}
	return a.AcceptedAt
}
func (s *Store) Remove(id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	list, err := s.load()
	if err != nil {
		return err
	}
	index := slices.IndexFunc(list, func(item Access) bool { return item.ID() == id })
	if index < 0 {
		return nil
	}
	return s.save(slices.Delete(list, index, index+1))
}
func (s *Store) save(list []Access) error {
	data, err := json.Marshal(list)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(s.path), 0700); err != nil {
		return err
	}
	temp, err := os.CreateTemp(filepath.Dir(s.path), ".guest-access-*")
	if err != nil {
		return err
	}
	defer os.Remove(temp.Name())
	if _, err := temp.Write(data); err != nil {
		temp.Close()
		return err
	}
	if err := temp.Sync(); err != nil {
		temp.Close()
		return err
	}
	if err := temp.Close(); err != nil {
		return err
	}
	return os.Rename(temp.Name(), s.path)
}

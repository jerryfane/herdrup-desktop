package main

// On a Mac the OpenRouter key is the iPhone's: the iPhone app keeps it in an
// iCloud Keychain item (VoiceKeyStore.swift, SynchronizableVoiceKeyStore),
// which a signed herdrup shares through its keychain-access-groups
// entitlement. This file is the iPhone's logic over that item; the Security
// calls are in voice_key_icloud_darwin.go.

import (
	"errors"
	"log"
	"strings"
	"sync"
	"unicode/utf8"
)

// errVoiceKeySyncUnavailable wraps the errors of an iCloud Keychain this
// build cannot use: the Security framework did not load, or the build has
// no keychain-access-groups entitlement (unsigned and ad-hoc builds get
// errSecMissingEntitlement).
var errVoiceKeySyncUnavailable = errors.New("iCloud Keychain unavailable")

// syncedVoiceKeySlot is the iPhone's synchronizable Keychain item.
type syncedVoiceKeySlot interface {
	// Load reads the item: voiceKeyAbsent without one, voiceKeyCleared for
	// the empty marker a Clear writes (syncedVoiceKeyValue).
	Load() (string, voiceKeySlot, error)
	// AddIfAbsent creates the item with key and reports whether it did;
	// an item already there (errSecDuplicateItem) is left as it is.
	AddIfAbsent(key string) (bool, error)
	// Save writes key into the item, creating it when missing; "" is the
	// cleared marker.
	Save(key string) error
}

// syncedVoiceKeyValue is the slot of the item's data, as the iPhone reads
// it: data that is blank or not UTF-8 is the cleared marker.
func syncedVoiceKeyValue(raw []byte) (string, voiceKeySlot) {
	if !utf8.Valid(raw) {
		return "", voiceKeyCleared
	}
	if key := strings.TrimSpace(string(raw)); key != "" {
		return key, voiceKeyPresent
	}
	return "", voiceKeyCleared
}

// syncedVoiceKeyStore keeps the key in the synced item, the local store
// being the iPhone's "legacy local copy": a key saved there before is moved
// into the item once, and never comes back after a Clear on any device.
// When the item can't be used it is the local store, with no error.
type syncedVoiceKeyStore struct {
	synced syncedVoiceKeySlot
	local  *localVoiceKeyStore

	mu sync.Mutex
	// probed: whether the item could be used was checked; unusable is the
	// answer. A build's entitlements don't change while it runs.
	probed, unusable bool
	// localRetired: the local copy is known to be gone, so the item being
	// absent needs no look at it.
	localRetired bool
}

func newSyncedVoiceKeyStore(synced syncedVoiceKeySlot, local *localVoiceKeyStore) *syncedVoiceKeyStore {
	return &syncedVoiceKeyStore{synced: synced, local: local}
}

// usableLocked probes the item once. Only an unavailable store falls back:
// any other error (a locked keychain) is the item's, reported by its use.
// s.mu must be held.
func (s *syncedVoiceKeyStore) usableLocked() bool {
	if !s.probed {
		s.probed = true
		if _, _, err := s.synced.Load(); errors.Is(err, errVoiceKeySyncUnavailable) {
			s.unusable = true
			log.Printf("voice: the OpenRouter key stays in this computer's keychain: %v", err)
		}
	}
	return !s.unusable
}

func (s *syncedVoiceKeyStore) Name() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.usableLocked() {
		return "icloud"
	}
	return s.local.Name()
}

func (s *syncedVoiceKeyStore) Load() (string, voiceKeySlot, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.usableLocked() {
		return s.local.Load()
	}
	key, slot, err := s.synced.Load()
	if err != nil || slot != voiceKeyAbsent {
		if err == nil {
			s.retireLocalLocked()
		}
		return key, slot, err
	}
	if s.localRetired {
		return "", voiceKeyAbsent, nil
	}
	localKey, localSlot, err := s.local.Load()
	if err != nil {
		return "", voiceKeyAbsent, err
	}
	if localSlot != voiceKeyPresent {
		s.localRetired = true
		return "", voiceKeyAbsent, nil
	}
	// Create-only, so a key or a clear that synced in meanwhile wins.
	created, err := s.synced.AddIfAbsent(localKey)
	if err != nil {
		// The local copy stays, and still works.
		return localKey, voiceKeyPresent, nil
	}
	if created {
		s.retireLocalLocked()
		return localKey, voiceKeyPresent, nil
	}
	key, slot, err = s.synced.Load()
	switch {
	case err != nil:
		return "", voiceKeyAbsent, err
	case slot == voiceKeyAbsent:
		return localKey, voiceKeyPresent, nil
	}
	s.retireLocalLocked()
	return key, slot, nil
}

func (s *syncedVoiceKeyStore) Save(key string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.usableLocked() {
		return s.local.Save(key)
	}
	if err := s.synced.Save(key); err != nil {
		return err
	}
	s.retireLocalLocked()
	return nil
}

// Clear writes the cleared marker rather than deleting the item, so the
// clear reaches the other devices, and deletes the local copy.
func (s *syncedVoiceKeyStore) Clear() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.usableLocked() {
		return s.local.Clear()
	}
	if err := s.synced.Save(""); err != nil {
		return err
	}
	if err := s.local.Clear(); err != nil {
		return err
	}
	s.localRetired = true
	return nil
}

// retireLocalLocked deletes the local copy once; a failure is retried by a
// later call, the synced item being the key meanwhile. s.mu must be held.
func (s *syncedVoiceKeyStore) retireLocalLocked() {
	if !s.localRetired && s.local.Clear() == nil {
		s.localRetired = true
	}
}

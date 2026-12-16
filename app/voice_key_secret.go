package main

// The OpenRouter API key of Settings, Voice. It lives only in a key store:
// never in voice.json, a log or anything account sync carries (the account
// service refuses it on purpose).

import (
	"errors"
	"strings"
	"sync"

	"github.com/jerryfane/herdrup-desktop/internal/account"
)

// voiceKeySecretName is the key's name in the OS credential store: the
// iPhone's Keychain account (VoiceKeyStore.swift).
const voiceKeySecretName = "openrouter-api-key"

// voiceKeySlot is what a key store holds for the key.
type voiceKeySlot int

const (
	// voiceKeyAbsent: no key was ever stored.
	voiceKeyAbsent voiceKeySlot = iota
	// voiceKeyCleared: a key was cleared on purpose (the iPhone's synced
	// empty marker), so no older copy may come back.
	voiceKeyCleared
	// voiceKeyPresent: a key is stored.
	voiceKeyPresent
)

// voiceKeyStore is where the key lives. The local credential store is one
// (localVoiceKeyStore); on a Mac the iPhone's iCloud Keychain item
// (syncedVoiceKeyStore, service dev.herdr.voice, synchronizable, "" as the
// cleared marker) is another, with the local store as its fallback.
type voiceKeyStore interface {
	// Load returns the stored key, trimmed, and its slot; the key is ""
	// unless the slot is voiceKeyPresent.
	Load() (string, voiceKeySlot, error)
	// Save stores key, already trimmed and not empty (saveVoiceKey).
	Save(key string) error
	// Clear removes the key.
	Clear() error
	// Name is VoiceSettings.KeyStore: "keychain", "icloud" or "memory".
	Name() string
}

// saveVoiceKey stores key trimmed; a blank key clears the store.
func saveVoiceKey(store voiceKeyStore, key string) error {
	if key = strings.TrimSpace(key); key == "" {
		return store.Clear()
	}
	return store.Save(key)
}

// localVoiceKeyStore keeps the key in the OS credential store
// (mygo.Secrets). Where there is none (errors.ErrUnsupported, Linux without
// a Secret Service) it keeps it in memory only, never in a file, as
// account.SecretsStore keeps the session.
type localVoiceKeyStore struct {
	secrets  account.Secrets
	notFound error // the store's "no such secret" error

	mu     sync.Mutex
	memory string
	inMem  bool
}

func newLocalVoiceKeyStore(secrets account.Secrets, notFound error) *localVoiceKeyStore {
	return &localVoiceKeyStore{secrets: secrets, notFound: notFound}
}

func (s *localVoiceKeyStore) Name() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.inMem {
		return "memory"
	}
	return "keychain"
}

func (s *localVoiceKeyStore) Load() (string, voiceKeySlot, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.inMem {
		raw, err := s.secrets.Get(voiceKeySecretName)
		switch {
		case err == nil:
			return present(string(raw))
		case errors.Is(err, s.notFound):
			return "", voiceKeyAbsent, nil
		case !errors.Is(err, errors.ErrUnsupported):
			return "", voiceKeyAbsent, err
		}
		s.inMem = true
	}
	return present(s.memory)
}

// present is the slot of a stored value: a blank one is no key.
func present(key string) (string, voiceKeySlot, error) {
	if key = strings.TrimSpace(key); key == "" {
		return "", voiceKeyAbsent, nil
	}
	return key, voiceKeyPresent, nil
}

func (s *localVoiceKeyStore) Save(key string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.inMem {
		err := s.secrets.Set(voiceKeySecretName, []byte(key))
		if !errors.Is(err, errors.ErrUnsupported) {
			return err
		}
		s.inMem = true
	}
	s.memory = key
	return nil
}

func (s *localVoiceKeyStore) Clear() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.memory = ""
	if s.inMem {
		return nil
	}
	err := s.secrets.Delete(voiceKeySecretName)
	switch {
	case errors.Is(err, errors.ErrUnsupported):
		s.inMem = true
		return nil
	case errors.Is(err, s.notFound):
		return nil
	}
	return err
}

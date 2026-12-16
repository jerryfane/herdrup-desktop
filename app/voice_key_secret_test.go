package main

import (
	"errors"
	"testing"
)

var errTestSecretNotFound = errors.New("not found")

// mapSecrets is a credential store in memory.
type mapSecrets map[string][]byte

func (m mapSecrets) Get(key string) ([]byte, error) {
	if value, ok := m[key]; ok {
		return value, nil
	}
	return nil, errTestSecretNotFound
}
func (m mapSecrets) Set(key string, value []byte) error { m[key] = value; return nil }
func (m mapSecrets) Delete(key string) error {
	if _, ok := m[key]; !ok {
		return errTestSecretNotFound
	}
	delete(m, key)
	return nil
}

func loadKey(t *testing.T, store voiceKeyStore) (string, voiceKeySlot) {
	t.Helper()
	key, slot, err := store.Load()
	if err != nil {
		t.Fatal(err)
	}
	return key, slot
}

// The key goes to the credential store under the iPhone's name, trimmed; a
// blank save clears it.
func TestVoiceKeyStoreTrimsAndClears(t *testing.T) {
	secrets := mapSecrets{}
	store := newLocalVoiceKeyStore(secrets, errTestSecretNotFound)
	if key, slot := loadKey(t, store); key != "" || slot != voiceKeyAbsent {
		t.Fatalf("empty store: %q %v", key, slot)
	}
	if err := saveVoiceKey(store, "  sk-or-v1-abc\n"); err != nil {
		t.Fatal(err)
	}
	if string(secrets["openrouter-api-key"]) != "sk-or-v1-abc" {
		t.Fatalf("stored %q", secrets)
	}
	if key, slot := loadKey(t, store); key != "sk-or-v1-abc" || slot != voiceKeyPresent || store.Name() != "keychain" {
		t.Fatalf("load %q %v %s", key, slot, store.Name())
	}
	if err := saveVoiceKey(store, " \t"); err != nil {
		t.Fatal(err)
	}
	if _, ok := secrets["openrouter-api-key"]; ok {
		t.Fatal("a blank save kept the key")
	}
	if err := store.Clear(); err != nil {
		t.Fatalf("clearing no key: %v", err)
	}
}

// Without a credential store the key lives in memory only.
func TestVoiceKeyStoreFallsBackToMemory(t *testing.T) {
	store := newLocalVoiceKeyStore(noSecrets{}, errTestSecretNotFound)
	if err := saveVoiceKey(store, "sk-or-v1-abc "); err != nil {
		t.Fatal(err)
	}
	if key, slot := loadKey(t, store); key != "sk-or-v1-abc" || slot != voiceKeyPresent || store.Name() != "memory" {
		t.Fatalf("load %q %v %s", key, slot, store.Name())
	}
	if err := store.Clear(); err != nil {
		t.Fatal(err)
	}
	if key, slot := loadKey(t, store); key != "" || slot != voiceKeyAbsent {
		t.Fatalf("after clear %q %v", key, slot)
	}
}

package main

import (
	"errors"
	"fmt"
	"testing"
)

// fakeSyncedSlot is the iPhone's iCloud Keychain item in memory.
type fakeSyncedSlot struct {
	item        *[]byte // nil: no item
	unavailable bool
	addErr      error
	// beforeAdd runs in AddIfAbsent before the add: another device's
	// write arriving meanwhile.
	beforeAdd func()
	loads     int
}

func (f *fakeSyncedSlot) Load() (string, voiceKeySlot, error) {
	f.loads++
	if f.unavailable {
		return "", voiceKeyAbsent, fmt.Errorf("%w: OSStatus -34018", errVoiceKeySyncUnavailable)
	}
	if f.item == nil {
		return "", voiceKeyAbsent, nil
	}
	key, slot := syncedVoiceKeyValue(*f.item)
	return key, slot, nil
}

func (f *fakeSyncedSlot) AddIfAbsent(key string) (bool, error) {
	if f.unavailable {
		return false, errVoiceKeySyncUnavailable
	}
	if f.beforeAdd != nil {
		f.beforeAdd()
	}
	if f.addErr != nil {
		return false, f.addErr
	}
	if f.item != nil {
		return false, nil
	}
	f.set(key)
	return true, nil
}

func (f *fakeSyncedSlot) Save(key string) error {
	if f.unavailable {
		return errVoiceKeySyncUnavailable
	}
	f.set(key)
	return nil
}

func (f *fakeSyncedSlot) set(key string) { b := []byte(key); f.item = &b }

func (f *fakeSyncedSlot) value() string {
	if f.item == nil {
		return "<absent>"
	}
	return string(*f.item)
}

const testLocalKey = "sk-or-v1-local"

func syncedStoreWith(synced *fakeSyncedSlot, localKey string) (*syncedVoiceKeyStore, mapSecrets) {
	secrets := mapSecrets{}
	if localKey != "" {
		secrets[voiceKeySecretName] = []byte(localKey)
	}
	return newSyncedVoiceKeyStore(synced, newLocalVoiceKeyStore(secrets, errTestSecretNotFound)), secrets
}

// A key in iCloud is the key, and the local copy goes.
func TestVoiceKeySyncedPresentWinsAndRetiresLocal(t *testing.T) {
	synced := &fakeSyncedSlot{}
	synced.set(" sk-or-v1-phone\n")
	store, secrets := syncedStoreWith(synced, testLocalKey)
	if key, slot := loadKey(t, store); key != "sk-or-v1-phone" || slot != voiceKeyPresent || store.Name() != "icloud" {
		t.Fatalf("load %q %v %s", key, slot, store.Name())
	}
	if _, ok := secrets[voiceKeySecretName]; ok {
		t.Fatal("the local copy was kept")
	}
}

// A clear on another device is no key here, and the local copy can never
// come back.
func TestVoiceKeySyncedClearedNeverResurrectsLocal(t *testing.T) {
	for name, marker := range map[string][]byte{"empty": {}, "blank": []byte(" \n"), "not utf-8": {0xff, 0xfe}} {
		t.Run(name, func(t *testing.T) {
			synced := &fakeSyncedSlot{item: &marker}
			store, secrets := syncedStoreWith(synced, testLocalKey)
			if key, slot := loadKey(t, store); key != "" || slot != voiceKeyCleared {
				t.Fatalf("load %q %v", key, slot)
			}
			if _, ok := secrets[voiceKeySecretName]; ok {
				t.Fatal("the local copy was kept")
			}
			if synced.value() != string(marker) {
				t.Fatalf("the marker became %q", synced.value())
			}
		})
	}
}

// With no item, a key saved here before moves into iCloud.
func TestVoiceKeySyncedAbsentMigratesLocal(t *testing.T) {
	synced := &fakeSyncedSlot{}
	store, secrets := syncedStoreWith(synced, testLocalKey)
	if key, slot := loadKey(t, store); key != testLocalKey || slot != voiceKeyPresent {
		t.Fatalf("load %q %v", key, slot)
	}
	if synced.value() != testLocalKey {
		t.Fatalf("synced %q", synced.value())
	}
	if _, ok := secrets[voiceKeySecretName]; ok {
		t.Fatal("the local copy was kept")
	}
	if key, slot := loadKey(t, store); key != testLocalKey || slot != voiceKeyPresent {
		t.Fatalf("reload %q %v", key, slot)
	}
}

// A key or a clear that syncs in during the migration wins over the local
// copy, which goes.
func TestVoiceKeySyncedMigrationLosesToConcurrentWrite(t *testing.T) {
	for name, arriving := range map[string]string{"key": "sk-or-v1-phone", "clear": ""} {
		t.Run(name, func(t *testing.T) {
			synced := &fakeSyncedSlot{}
			synced.beforeAdd = func() { synced.set(arriving) }
			store, secrets := syncedStoreWith(synced, testLocalKey)
			key, slot := loadKey(t, store)
			if key != arriving || (arriving == "") != (slot == voiceKeyCleared) {
				t.Fatalf("load %q %v", key, slot)
			}
			if synced.value() != arriving {
				t.Fatalf("the migration overwrote the synced item: %q", synced.value())
			}
			if _, ok := secrets[voiceKeySecretName]; ok {
				t.Fatal("the local copy was kept")
			}
		})
	}
}

// A failed migration keeps the local copy, which still works.
func TestVoiceKeySyncedFailedMigrationKeepsLocal(t *testing.T) {
	synced := &fakeSyncedSlot{addErr: errors.New("OSStatus -25308")}
	store, secrets := syncedStoreWith(synced, testLocalKey)
	if key, slot := loadKey(t, store); key != testLocalKey || slot != voiceKeyPresent {
		t.Fatalf("load %q %v", key, slot)
	}
	if string(secrets[voiceKeySecretName]) != testLocalKey {
		t.Fatal("the local copy went")
	}
}

// Save writes iCloud; Clear writes the empty marker, so the clear reaches
// the iPhone, and both retire the local copy.
func TestVoiceKeySyncedSaveAndClear(t *testing.T) {
	synced := &fakeSyncedSlot{}
	store, secrets := syncedStoreWith(synced, testLocalKey)
	if err := saveVoiceKey(store, " sk-or-v1-new "); err != nil {
		t.Fatal(err)
	}
	if synced.value() != "sk-or-v1-new" {
		t.Fatalf("synced %q", synced.value())
	}
	if _, ok := secrets[voiceKeySecretName]; ok {
		t.Fatal("the local copy was kept")
	}
	secrets[voiceKeySecretName] = []byte(testLocalKey)
	if err := store.Clear(); err != nil {
		t.Fatal(err)
	}
	if synced.item == nil || synced.value() != "" {
		t.Fatalf("clear left %q, not the empty marker", synced.value())
	}
	if _, ok := secrets[voiceKeySecretName]; ok {
		t.Fatal("the local copy was kept")
	}
	if key, slot := loadKey(t, store); key != "" || slot != voiceKeyCleared {
		t.Fatalf("after clear %q %v", key, slot)
	}
}

// A build that can't use iCloud Keychain (no entitlement) keeps the key in
// the local store, as before, with no error; the check runs once.
func TestVoiceKeySyncedUnavailableFallsBackToLocal(t *testing.T) {
	synced := &fakeSyncedSlot{unavailable: true}
	store, secrets := syncedStoreWith(synced, testLocalKey)
	if key, slot := loadKey(t, store); key != testLocalKey || slot != voiceKeyPresent || store.Name() != "keychain" {
		t.Fatalf("load %q %v %s", key, slot, store.Name())
	}
	if err := saveVoiceKey(store, "sk-or-v1-new"); err != nil {
		t.Fatal(err)
	}
	if string(secrets[voiceKeySecretName]) != "sk-or-v1-new" {
		t.Fatalf("local %q", secrets)
	}
	if err := store.Clear(); err != nil {
		t.Fatal(err)
	}
	if _, ok := secrets[voiceKeySecretName]; ok {
		t.Fatal("clear kept the local key")
	}
	if synced.loads != 1 {
		t.Fatalf("iCloud Keychain was probed %d times", synced.loads)
	}
}

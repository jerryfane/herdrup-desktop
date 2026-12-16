//go:build !darwin

package main

// newVoiceKeyStore is the key store of Settings, Voice: the local one, the
// iPhone's iCloud Keychain item being a Mac's only.
func newVoiceKeyStore(local *localVoiceKeyStore) voiceKeyStore { return local }

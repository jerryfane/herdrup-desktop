package guest

import (
	"crypto/ecdh"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// Identity is the device's X25519 key, shared by its guest connections. It is
// persisted before acceptance: losing it after a grant would sever that share.
type Identity struct {
	private []byte
	public  []byte
}

func (Identity) String() string     { return "guest device identity (private key redacted)" }
func (i Identity) GoString() string { return i.String() }

func identityFromBytes(raw []byte) (Identity, error) {
	if len(raw) != 32 {
		return Identity{}, errors.New("The saved guest identity is damaged. It was not replaced; replacing it would disconnect existing shares.")
	}
	key, err := ecdh.X25519().NewPrivateKey(raw)
	if err != nil {
		return Identity{}, errors.New("The saved guest identity cannot be read. It was not replaced.")
	}
	return Identity{private: raw, public: key.PublicKey().Bytes()}, nil
}

// IdentityPath is shared by the app and its standalone helper.
func IdentityPath(dir string) string { return filepath.Join(dir, "guest-identity") }

// DeviceIdentity may create a key only if there are no grants to lose.
func (s *Store) DeviceIdentity() (Identity, error) {
	shares, err := s.List()
	if err != nil {
		return Identity{}, err
	}
	path := IdentityPath(filepath.Dir(s.path))
	if len(shares) > 0 {
		return ExistingIdentity(path)
	}
	return LoadIdentity(path)
}

// ExistingIdentity never replaces a lost device key with an unrelated one.
func ExistingIdentity(path string) (Identity, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return Identity{}, fmt.Errorf("read the existing guest identity (not replaced): %w", err)
	}
	return identityFromBytes(raw)
}

func LoadIdentity(path string) (Identity, error) {
	raw, err := os.ReadFile(path)
	if err == nil {
		return identityFromBytes(raw)
	}
	if !errors.Is(err, os.ErrNotExist) {
		return Identity{}, fmt.Errorf("read guest identity: %w", err)
	}
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		return Identity{}, err
	}
	key, err := ecdh.X25519().GenerateKey(rand.Reader)
	if err != nil {
		return Identity{}, err
	}
	raw = key.Bytes()
	temp, err := os.CreateTemp(filepath.Dir(path), ".guest-identity-*")
	if err != nil {
		clear(raw)
		return Identity{}, err
	}
	defer os.Remove(temp.Name())
	if _, err := temp.Write(raw); err != nil {
		temp.Close()
		clear(raw)
		return Identity{}, err
	}
	if err := temp.Sync(); err != nil {
		temp.Close()
		clear(raw)
		return Identity{}, err
	}
	if err := temp.Close(); err != nil {
		clear(raw)
		return Identity{}, err
	}
	// Publish complete bytes without replacing an identity won by another process.
	// Unlike creating the final file and then writing it, readers never see a
	// partial key. The app data directory is on the local filesystem.
	if err := os.Link(temp.Name(), path); err != nil {
		clear(raw)
		if !errors.Is(err, os.ErrExist) {
			return Identity{}, fmt.Errorf("save guest identity: %w", err)
		}
		persisted, err := os.ReadFile(path)
		if err != nil {
			return Identity{}, err
		}
		return identityFromBytes(persisted)
	}
	return identityFromBytes(raw)
}

// PublicKey is the identity's X25519 public key (a copy): the device's id in
// the HerdrUp account (internal/account Enrol).
func (i Identity) PublicKey() []byte { return append([]byte(nil), i.public...) }

// SharedSecret is X25519 of the identity's private key and peer: the
// account enrolment's proof of possession. A low-order peer is an error.
func (i Identity) SharedSecret(peer []byte) ([]byte, error) {
	key, err := ecdh.X25519().NewPrivateKey(i.private)
	if err != nil {
		return nil, err
	}
	pub, err := ecdh.X25519().NewPublicKey(peer)
	if err != nil {
		return nil, err
	}
	return key.ECDH(pub)
}

func (i Identity) Fingerprint() string {
	digest := sha256.Sum256(i.public)
	var encoded [16]byte
	hex.Encode(encoded[:], digest[:8])
	var result strings.Builder
	result.Grow(len("SHA256:") + 16 + 3*len("·"))
	result.WriteString("SHA256:")
	for n := 0; n < len(encoded); n += 4 {
		if n > 0 {
			result.WriteString("·")
		}
		result.Write(encoded[n : n+4])
	}
	return result.String()
}

// Package pairing implements herdr's single-use QR pairing exchange. Only a
// public SSH key is sent; the private key never crosses the pairing connection.
//
// Versions 1 and 2 send the token in plaintext and rely on the private network
// they run on. Version 3 (Deimos Forge pairing over the public internet,
// deimos-forge docs/pairing-v3.md) never sends the token: the request carries
// an HMAC proof keyed by it and bound to the key and label sent, and a genuine
// pair.ok carries the computer's own proof over that key.
package pairing

import (
	"bufio"
	"context"
	"crypto/ed25519"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"net"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"golang.org/x/crypto/ssh"
)

const invalidCode = "That code isn't a pairing code. On your computer, run the pairing command and scan the code it prints."

type Payload struct {
	Host        string
	Port        int // the pairing listener's port
	SSHPort     int // where SSH listens: ssh_port in versions 2 and 3, 22 in version 1
	User        string
	Fingerprint string // canonical lowercase SHA-256 hex, matching bridge.PinStore
	version     int
	token       string
}

// provenVersion redeems with proofs instead of sending the token.
const provenVersion = 3

// String redacts the bearer token even when a caller logs the parsed payload.
func (p Payload) String() string {
	return fmt.Sprintf("pairing(%s@%s:%d; token redacted)", p.User, p.Host, p.Port)
}
func (p Payload) GoString() string { return p.String() }

// SSHFingerprint is the host-key fingerprint as herdr pair prints it and
// ssh-keygen -l shows it, for the user to compare: SHA256:<base64>.
func (p Payload) SSHFingerprint() string {
	digest, _ := hex.DecodeString(p.Fingerprint)
	return "SHA256:" + base64.RawStdEncoding.EncodeToString(digest)
}

// AppLinkPrefix is the pairing app link agreed with herdrup iOS and Deimos
// Forge: herdrup://pair#<base64url of the UTF-8 pairing JSON>. The pairing
// code rides in the fragment, which a browser never sends anywhere.
const AppLinkPrefix = "herdrup://pair#"

// windowsAppLinkPrefix is the same link as Windows hands it to the app.
const windowsAppLinkPrefix = "herdrup://pair/#"

// AppLink reports whether text is a pairing app link, spelled as
// AppLinkPrefix whichever way it came in.
func AppLink(text string) (string, bool) {
	text = strings.TrimSpace(text)
	if payload, ok := strings.CutPrefix(text, windowsAppLinkPrefix); ok {
		return AppLinkPrefix + payload, true
	}
	return text, strings.HasPrefix(text, AppLinkPrefix)
}

// codeJSON is the pairing JSON in raw: the JSON itself (a scanned or pasted
// code), or an app link's decoded fragment. The fragment may be percent-
// encoded by the system's opener and use the standard base64 alphabet; it is
// either unpadded or correctly padded, and decoded strictly (no stray
// padding, no set padding bits).
func codeJSON(raw string) (string, error) {
	link, ok := AppLink(raw)
	if !ok {
		return raw, nil
	}
	payload := strings.TrimPrefix(link, AppLinkPrefix)
	if unescaped, err := url.PathUnescape(payload); err == nil {
		payload = unescaped
	}
	payload = strings.NewReplacer("+", "-", "/", "_").Replace(payload)
	encoding := base64.RawURLEncoding.Strict()
	if strings.HasSuffix(payload, "=") {
		encoding = base64.URLEncoding.Strict()
	}
	data, err := encoding.DecodeString(payload)
	if err != nil {
		return "", errors.New(invalidCode)
	}
	return string(data), nil
}

// Parse reads a pairing code: herdr pair's JSON, or the app link holding it.
func Parse(raw string) (Payload, error) {
	if len(raw) > 8192 {
		return Payload{}, errors.New(invalidCode)
	}
	raw, err := codeJSON(raw)
	if err != nil {
		return Payload{}, err
	}
	var wire struct {
		Version     *int    `json:"v"`
		Host        *string `json:"host"`
		Port        *int    `json:"port"`
		User        *string `json:"user"`
		Token       *string `json:"token"`
		Fingerprint *string `json:"fp"`
		SSHPort     *int    `json:"ssh_port"`
	}
	if err := json.Unmarshal([]byte(strings.TrimSpace(raw)), &wire); err != nil || wire.Version == nil || wire.Host == nil || wire.Port == nil || wire.User == nil || wire.Token == nil || wire.Fingerprint == nil {
		return Payload{}, errors.New(invalidCode)
	}
	// Version first: a newer code needs an update, not a rescan.
	if *wire.Version < 1 || *wire.Version > provenVersion {
		return Payload{}, errors.New("This pairing code was made by another version of herdr. Update the app, then scan it again.")
	}
	// Versions 2 and 3 exist to carry the SSH port; version 1 never carries one.
	sshPort := 22
	switch {
	case *wire.Version == 1 && wire.SSHPort == nil:
	case *wire.Version >= 2 && wire.SSHPort != nil && *wire.SSHPort >= 1 && *wire.SSHPort <= 65535:
		sshPort = *wire.SSHPort
	default:
		return Payload{}, errors.New(invalidCode)
	}
	host, user := strings.TrimSpace(*wire.Host), strings.TrimSpace(*wire.User)
	if host == "" || user == "" || *wire.Token == "" || *wire.Port < 1 || *wire.Port > 65535 {
		return Payload{}, errors.New(invalidCode)
	}
	// Native pairing deliberately does not resolve DNS: herdr pair emits a numeric
	// IPv4 address. In particular, a scanned hostname must not trigger resolution.
	address, err := netip.ParseAddr(host)
	if err != nil || !address.Is4() {
		return Payload{}, errors.New("Couldn't reach that computer. Pairing requires the IPv4 address the pairing command printed.")
	}
	fingerprint := strings.TrimSpace(*wire.Fingerprint)
	if fingerprint == "" {
		return Payload{}, errors.New("That computer couldn't identify itself. Make sure SSH is enabled, then run the pairing command again.")
	}
	if !strings.HasPrefix(fingerprint, "SHA256:") {
		return Payload{}, errors.New("That pairing code has an invalid SSH host-key fingerprint.")
	}
	// Strict decoding rejects set padding bits, so a digest has exactly one
	// spelling, as native pairing requires (it re-encodes and compares).
	digest, err := base64.RawStdEncoding.Strict().DecodeString(strings.TrimPrefix(fingerprint, "SHA256:"))
	if err != nil || len(digest) != 32 {
		return Payload{}, errors.New("That pairing code has an invalid SSH host-key fingerprint.")
	}
	return Payload{Host: address.String(), Port: *wire.Port, SSHPort: sshPort, User: user, Fingerprint: hex.EncodeToString(digest), version: *wire.Version, token: *wire.Token}, nil
}

// Identity holds a newly generated OpenSSH private key and its public half.
// Neither the private bytes nor this value may be returned to the renderer.
type Identity struct {
	PrivatePEM []byte
	PublicLine string
}

func (Identity) String() string     { return "pairing identity (private key redacted)" }
func (i Identity) GoString() string { return i.String() }

func GenerateIdentity(device string) (Identity, error) {
	identity, _, err := generateIdentity(device)
	return identity, err
}

// generateIdentity makes one ed25519 key, its private half commented
// device, and returns its public half raw as well.
func generateIdentity(device string) (Identity, ed25519.PublicKey, error) {
	public, private, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return Identity{}, nil, err
	}
	defer clear(private)
	block, err := ssh.MarshalPrivateKey(private, device)
	if err != nil {
		return Identity{}, nil, err
	}
	defer clear(block.Bytes)
	key, err := ssh.NewPublicKey(public)
	if err != nil {
		return Identity{}, nil, err
	}
	return Identity{PrivatePEM: pem.EncodeToMemory(block), PublicLine: strings.TrimSpace(string(ssh.MarshalAuthorizedKey(key)))}, public, nil
}

// requestProof is HMAC-SHA256(UTF-8(token), "forge-pair-v3" 0x00 public_key
// 0x00 device): that this device holds the token, bound to exactly the key
// and label it sends.
func requestProof(token, publicKey, device string) []byte {
	return proof(token, "forge-pair-v3", publicKey, device)
}

// okProof is HMAC-SHA256(UTF-8(token), "forge-pair-v3-ok" 0x00 public_key):
// what a genuine pair.ok carries, proving the computer knows the token and
// accepted this key.
func okProof(token, publicKey string) []byte {
	return proof(token, "forge-pair-v3-ok", publicKey)
}

func proof(token string, parts ...string) []byte {
	mac := hmac.New(sha256.New, []byte(token))
	mac.Write([]byte(strings.Join(parts, "\x00")))
	return mac.Sum(nil)
}

// Redeem errors distinguish connection outcomes without exposing the reply.
var (
	ErrUnreachable = errors.New("Couldn't reach that computer. Check the network connection, then run the pairing command again.")
	ErrUnverified  = errors.New("That computer couldn't prove it made this pairing code, so this device wasn't paired. Get a new pairing code and try again.")
	ErrRefused     = errors.New("The computer turned down this code. Pairing codes work once and expire; run the pairing command for a fresh one.")
)

// Redeem performs one bounded exchange. It never retries: a lost response can
// follow a successful authorized_keys write, and this token is single-use.
func Redeem(ctx context.Context, payload Payload, publicKey, device string) error {
	proven := payload.version == provenVersion
	// The proofs cover the strings as the JSON carries them. The encoder would
	// replace invalid UTF-8, and the spec forbids NUL, so refuse before sending.
	if proven && (!utf8.ValidString(publicKey) || !utf8.ValidString(device) || strings.ContainsRune(publicKey+device, 0)) {
		return errors.New("Couldn't pair: this device's name can't be sent. Nothing was sent to the computer.")
	}
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	conn, err := (&net.Dialer{}).DialContext(ctx, "tcp4", net.JoinHostPort(payload.Host, strconv.Itoa(payload.Port)))
	if err != nil {
		return ErrUnreachable
	}
	defer conn.Close()
	stop := context.AfterFunc(ctx, func() { _ = conn.Close() })
	defer stop()
	deadline, _ := ctx.Deadline()
	if err := conn.SetDeadline(deadline); err != nil {
		return err
	}
	var request any = struct {
		Type      string `json:"type"`
		Token     string `json:"token"`
		PublicKey string `json:"public_key"`
		Device    string `json:"device"`
	}{"pair.redeem", payload.token, publicKey, device}
	if proven {
		// No token field: a version-3 request must never carry it.
		request = struct {
			Type      string `json:"type"`
			Version   int    `json:"v"`
			PublicKey string `json:"public_key"`
			Device    string `json:"device"`
			Proof     string `json:"proof"`
		}{"pair.redeem", provenVersion, publicKey, device, base64.RawURLEncoding.EncodeToString(requestProof(payload.token, publicKey, device))}
	}
	if err := json.NewEncoder(conn).Encode(request); err != nil {
		return errors.New("Couldn't confirm pairing. Check the computer for a herdr-pair key before pairing again.")
	}
	reader := bufio.NewReaderSize(conn, 8193)
	line, err := reader.ReadSlice('\n')
	if len(line) > 8192 || (err != nil && !errors.Is(err, io.EOF)) {
		return errors.New("Couldn't confirm pairing. Check the computer for a herdr-pair key before pairing again.")
	}
	var reply struct {
		Type    string `json:"type"`
		Version *int   `json:"v"`
		Proof   string `json:"proof"`
	}
	if err := json.Unmarshal(line, &reply); err != nil {
		return errors.New("Got an unexpected pairing reply. Check the computer for a herdr-pair key before pairing again.")
	}
	switch reply.Type {
	case "pair.ok":
		if proven && !okGenuine(reply.Version, reply.Proof, payload.token, publicKey) {
			// A forged success is exactly what an on-path attacker would send.
			return ErrUnverified
		}
		return nil
	case "pair.error":
		return ErrRefused
	default:
		return errors.New("Got an unexpected pairing reply. Check the computer for a herdr-pair key before pairing again.")
	}
}

// okGenuine reports whether a version-3 pair.ok is genuine: v is 3 and proof
// is the expected ok proof, compared in constant time.
func okGenuine(version *int, got, token, publicKey string) bool {
	if version == nil || *version != provenVersion {
		return false
	}
	decoded, err := base64.RawURLEncoding.Strict().DecodeString(got)
	return err == nil && hmac.Equal(decoded, okProof(token, publicKey))
}

package main

import (
	"bufio"
	"context"
	"crypto/ed25519"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net"
	"testing"
	"time"

	"github.com/jerryfane/herdrup-desktop/internal/bridge"
	"golang.org/x/crypto/ssh"
)

// A Forge v3 code pairs over the public listener without sending its token,
// and the saved machine is the SSH port the code names, pinned there before
// anything is sent.
func TestPairingV3SavesTheSSHPortAndNeverSendsTheToken(t *testing.T) {
	d := newDesk(t.TempDir())
	_, private, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	hostKey, err := ssh.NewSignerFromKey(private)
	if err != nil {
		t.Fatal(err)
	}
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	const token = "forge-v3-fixture-token"
	mac := func(parts string) string {
		h := hmac.New(sha256.New, []byte(token))
		h.Write([]byte(parts))
		return base64.RawURLEncoding.EncodeToString(h.Sum(nil))
	}
	outcome := make(chan error, 1)
	go func() {
		conn, err := listener.Accept()
		if err != nil {
			outcome <- err
			return
		}
		defer conn.Close()
		_ = conn.SetDeadline(time.Now().Add(5 * time.Second))
		pin, ok, err := d.pins.Pin("127.0.0.1:22220")
		if err != nil || !ok || pin != bridge.Fingerprint(hostKey.PublicKey()) {
			outcome <- fmt.Errorf("redeemed before pinning the SSH port: %q %v %v", pin, ok, err)
			return
		}
		var request map[string]any
		if err := json.NewDecoder(bufio.NewReader(conn)).Decode(&request); err != nil {
			outcome <- err
			return
		}
		key, _ := request["public_key"].(string)
		device, _ := request["device"].(string)
		if _, ok := request["token"]; ok || request["v"] != float64(3) || request["proof"] != mac("forge-pair-v3\x00"+key+"\x00"+device) {
			outcome <- fmt.Errorf("bad v3 request %v", request)
			fmt.Fprintln(conn, `{"type":"pair.error","message":"pairing refused"}`)
			return
		}
		fmt.Fprintf(conn, `{"type":"pair.ok","v":3,"proof":%q}`+"\n", mac("forge-pair-v3-ok\x00"+key))
		outcome <- nil
	}()
	raw, err := json.Marshal(map[string]any{"v": 3, "host": "127.0.0.1", "port": listener.Addr().(*net.TCPAddr).Port, "ssh_port": 22220, "user": "user", "token": token, "fp": ssh.FingerprintSHA256(hostKey.PublicKey())})
	if err != nil {
		t.Fatal(err)
	}
	result, err := d.PairMachine(context.Background(), "herdrup://pair#"+base64.RawURLEncoding.EncodeToString(raw))
	// Closing the listener ends a server still waiting, so a code refused
	// before connecting fails here instead of hanging.
	_ = listener.Close()
	if serverErr := <-outcome; err != nil || serverErr != nil {
		t.Fatalf("pairing: %v; server: %v", err, serverErr)
	}
	if result.ID != "user@127.0.0.1:22220" {
		t.Fatalf("paired machine %q, want SSH on 22220", result.ID)
	}
	hosts, err := newDesk(d.dir).Machines()
	if err != nil || len(hosts) != 1 || hosts[0].ID != result.ID {
		t.Fatalf("paired host was not durable: %+v %v", hosts, err)
	}
}

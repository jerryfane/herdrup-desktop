package pairing

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"maps"
	"math/rand/v2"
	"net"
	"slices"
	"strings"
	"testing"
	"time"
)

// The vectors in deimos-forge docs/pairing-v3.md, which the Forge server and
// the iPhone app both check.
func TestV3ProofsMatchTheSpecVectors(t *testing.T) {
	token := "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8"
	key := "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBw"
	device := "Jerry\u2019s iPhone"
	if got := base64.RawURLEncoding.EncodeToString(requestProof(token, key, device)); got != "PuR15vzOIbxGh1CUYsPhARz4Ng8mthBo0_l84U3votU" {
		t.Errorf("request proof %s", got)
	}
	if got := base64.RawURLEncoding.EncodeToString(okProof(token, key)); got != "tovCz8GMEp1nj2sCCdjMW0Q7VaNUQ7jhPXamxCMvcM8" {
		t.Errorf("ok proof %s", got)
	}
}

func fp() string {
	digest := sha256.Sum256([]byte("host key"))
	return "SHA256:" + base64.RawStdEncoding.EncodeToString(digest[:])
}

func codeWith(fields map[string]any) string {
	base := map[string]any{"host": "192.0.2.10", "port": 22221, "user": "user", "token": "tok", "fp": fp()}
	for k, v := range fields {
		if v == nil {
			delete(base, k)
		} else {
			base[k] = v
		}
	}
	raw, _ := json.Marshal(base)
	return string(raw)
}

// Versions 2 and 3 carry the SSH port and version 1 never does; a code
// that mixes them up, or a version this build doesn't speak, is refused.
func TestParseReadsTheSSHPortByVersion(t *testing.T) {
	for name, tc := range map[string]struct {
		fields  map[string]any
		sshPort int // 0: refused
	}{
		"v1":                {map[string]any{"v": 1}, 22},
		"v1 with ssh_port":  {map[string]any{"v": 1, "ssh_port": 2222}, 0},
		"v2":                {map[string]any{"v": 2, "ssh_port": 2222}, 2222},
		"v3":                {map[string]any{"v": 3, "ssh_port": 22220}, 22220},
		"v3 without port":   {map[string]any{"v": 3}, 0},
		"v3 port 0":         {map[string]any{"v": 3, "ssh_port": 0}, 0},
		"v3 port too high":  {map[string]any{"v": 3, "ssh_port": 65536}, 0},
		"v3 port as string": {map[string]any{"v": 3, "ssh_port": "22220"}, 0},
		"v4":                {map[string]any{"v": 4, "ssh_port": 22220}, 0},
		"v0":                {map[string]any{"v": 0}, 0},
		"v as string":       {map[string]any{"v": "3", "ssh_port": 22220}, 0},
	} {
		p, err := Parse(codeWith(tc.fields))
		switch {
		case tc.sshPort == 0 && err == nil:
			t.Errorf("%s: accepted as %v (ssh %d)", name, p, p.SSHPort)
		case tc.sshPort != 0 && err != nil:
			t.Errorf("%s: %v", name, err)
		case tc.sshPort != 0 && (p.SSHPort != tc.sshPort || p.Port != 22221):
			t.Errorf("%s: ssh port %d, pairing port %d", name, p.SSHPort, p.Port)
		}
	}
	// A newer version reads as "update the app", not as a broken code.
	if _, err := Parse(codeWith(map[string]any{"v": 4, "ssh_port": 1})); err == nil || !strings.Contains(err.Error(), "Update the app") {
		t.Errorf("v4: %v", err)
	}
}

// pairServer accepts one redemption, hands its raw line to the test and
// answers with whatever reply returns.
func pairServer(t *testing.T, reply func(request map[string]any) string) (Payload, <-chan map[string]any) {
	t.Helper()
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = listener.Close() })
	requests := make(chan map[string]any, 1)
	go func() {
		conn, err := listener.Accept()
		if err != nil {
			return
		}
		defer conn.Close()
		_ = conn.SetDeadline(time.Now().Add(5 * time.Second))
		var request map[string]any
		if err := json.NewDecoder(bufio.NewReader(conn)).Decode(&request); err != nil {
			return
		}
		requests <- request
		fmt.Fprintln(conn, reply(request))
	}()
	port := listener.Addr().(*net.TCPAddr).Port
	p, err := Parse(codeWith(map[string]any{"v": 3, "host": "127.0.0.1", "port": port, "ssh_port": 22220, "token": "secret-token"}))
	if err != nil {
		t.Fatal(err)
	}
	return p, requests
}

func genuineOK(request map[string]any) string {
	key, _ := request["public_key"].(string)
	return fmt.Sprintf(`{"type":"pair.ok","v":3,"proof":%q}`, base64.RawURLEncoding.EncodeToString(okProof("secret-token", key)))
}

// A v3 redemption sends a proof, never the token, and succeeds only on a
// pair.ok that proves the computer knows the token and took this key.
func TestRedeemV3SendsProofAndVerifiesTheReply(t *testing.T) {
	const key, device = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBw", "herdrup desktop on box \u2019<&>"
	p, requests := pairServer(t, genuineOK)
	if err := Redeem(context.Background(), p, key, device); err != nil {
		t.Fatalf("genuine pair.ok refused: %v", err)
	}
	request := <-requests
	if _, ok := request["token"]; ok {
		t.Fatalf("v3 request carried the token: %v", request)
	}
	want := base64.RawURLEncoding.EncodeToString(requestProof("secret-token", key, device))
	if request["type"] != "pair.redeem" || request["v"] != float64(3) || request["public_key"] != key || request["device"] != device || request["proof"] != want {
		t.Fatalf("request %v, want proof %s", request, want)
	}

	for name, reply := range map[string]func(map[string]any) string{
		"no proof":     func(map[string]any) string { return `{"type":"pair.ok","v":3}` },
		"no version":   func(r map[string]any) string { return strings.Replace(genuineOK(r), `"v":3,`, "", 1) },
		"version 2":    func(r map[string]any) string { return strings.Replace(genuineOK(r), `"v":3`, `"v":2`, 1) },
		"other key":    func(map[string]any) string { return genuineOK(map[string]any{"public_key": "ssh-ed25519 other"}) },
		"padded proof": func(r map[string]any) string { return strings.Replace(genuineOK(r), `"}`, `="}`, 1) },
		"bare ok":      func(map[string]any) string { return `{"type":"pair.ok"}` },
		"refused":      func(map[string]any) string { return `{"type":"pair.error","message":"pairing refused"}` },
	} {
		p, _ := pairServer(t, reply)
		if err := Redeem(context.Background(), p, key, device); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}

// Versions 1 and 2 keep the plaintext exchange their private networks rely on.
func TestRedeemBeforeV3StillSendsTheToken(t *testing.T) {
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	requests := make(chan map[string]any, 1)
	go func() {
		conn, err := listener.Accept()
		if err != nil {
			return
		}
		defer conn.Close()
		var request map[string]any
		_ = json.NewDecoder(conn).Decode(&request)
		requests <- request
		fmt.Fprintln(conn, `{"type":"pair.ok"}`)
	}()
	p, err := Parse(codeWith(map[string]any{"v": 2, "host": "127.0.0.1", "port": listener.Addr().(*net.TCPAddr).Port, "ssh_port": 2222, "token": "plain"}))
	if err != nil {
		t.Fatal(err)
	}
	if err := Redeem(context.Background(), p, "ssh-ed25519 AAAA", "d"); err != nil {
		t.Fatal(err)
	}
	if request := <-requests; request["token"] != "plain" || request["proof"] != nil {
		t.Fatalf("v2 request %v", request)
	}
}

// A device label the proof can't cover as sent is refused before anything
// leaves this device.
func TestRedeemV3RefusesUnsendableLabels(t *testing.T) {
	p, requests := pairServer(t, genuineOK)
	for _, device := range []string{"a\x00b", "bad \xff utf8"} {
		if err := Redeem(context.Background(), p, "ssh-ed25519 AAAA", device); err == nil {
			t.Errorf("%q accepted", device)
		}
	}
	select {
	case r := <-requests:
		t.Fatalf("sent %v", r)
	case <-time.After(100 * time.Millisecond):
	}
}

// Seeded property pass: valid codes of each version with up to two fields
// replaced by boundary values never panic Parse, and every accepted code
// satisfies the version, port and pin invariants.
func TestParsePropertySeeded(t *testing.T) {
	r := rand.New(rand.NewPCG(42, 1))
	values := map[string][]any{
		"v":        {nil, 0, 1, 2, 3, 4, -1, "3", 3.5, true},
		"host":     {nil, "", "192.0.2.10", "::1", "example.com", " 10.0.0.1 ", 7},
		"port":     {nil, 0, 1, 22221, 65535, 65536, -5, "22"},
		"ssh_port": {nil, 0, 1, 22, 22220, 65535, 65536, "22", false},
		"user":     {nil, "", " ", "user", "\u00e9"},
		"token":    {nil, "", "t", strings.Repeat("x", 300)},
		"fp":       {nil, "", fp(), "SHA256:short", "MD5:aa", fp() + "A"},
	}
	keys := slices.Sorted(maps.Keys(values))
	accepted := 0
	for range 500 {
		version := 1 + r.IntN(3)
		fields := map[string]any{"v": version, "host": "192.0.2.10", "port": 22221, "user": "user", "token": "t", "fp": fp()}
		if version > 1 {
			fields["ssh_port"] = 22220
		}
		for range r.IntN(3) {
			k := keys[r.IntN(len(keys))]
			if v := values[k][r.IntN(len(values[k]))]; v != nil {
				fields[k] = v
			} else {
				delete(fields, k)
			}
		}
		raw, _ := json.Marshal(fields)
		text := string(raw)
		if r.IntN(2) == 0 {
			text = AppLinkPrefix + base64.RawURLEncoding.EncodeToString(raw)
		}
		p, err := Parse(text)
		if err != nil {
			continue
		}
		accepted++
		v, _ := fields["v"].(int)
		_, hasSSH := fields["ssh_port"]
		switch {
		case v < 1 || v > 3:
			t.Fatalf("accepted version %v: %s", fields["v"], raw)
		case v == 1 && (hasSSH || p.SSHPort != 22):
			t.Fatalf("v1 with ssh port %d: %s", p.SSHPort, raw)
		case v >= 2 && (!hasSSH || p.SSHPort != fields["ssh_port"]):
			t.Fatalf("v%d ssh port %d: %s", v, p.SSHPort, raw)
		case p.Port < 1 || p.Port > 65535 || p.SSHPort < 1 || p.SSHPort > 65535 || len(p.Fingerprint) != 64 || p.token == "":
			t.Fatalf("invalid payload accepted: %s -> %+v", raw, p)
		}
	}
	if accepted == 0 || accepted == 500 {
		t.Fatalf("%d of 500 codes accepted; the pass needs both outcomes to check anything", accepted)
	}
}

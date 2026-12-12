package guest

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"math/rand"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestFolderInvitationDecodeAndStrictXOR(t *testing.T) {
	now := time.Unix(1800000000, 0)
	encoded := func(size int) string { return base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{9}, size)) }
	base := func() map[string]any {
		return map[string]any{
			"v":             1,
			"relay":         "https://relay.example/base",
			"host_id":       encoded(16),
			"host_pub":      encoded(32),
			"invite_id":     encoded(16),
			"secret":        encoded(32),
			"machine_label": "Studio Mac",
			"owner_name":    "Jerry",
			"guest_name":    "nike",
			"expires_unix":  now.Unix() + 60,
		}
	}
	decode := func(m map[string]any) (Invite, error) {
		raw, err := json.Marshal(m)
		if err != nil {
			t.Fatal(err)
		}
		return resolve(context.Background(), AppLinkPrefix+base64.RawURLEncoding.EncodeToString(raw), now, offline(t))
	}

	// Valid folder invite (agent_name omitted or null).
	for _, agentVal := range []any{nil, "OMIT"} {
		m := base()
		m["folder_id"] = "fld_lenscale"
		m["folder_name"] = "lenscale"
		if agentVal != "OMIT" {
			m["agent_name"] = agentVal
		}
		inv, err := decode(m)
		if err != nil {
			t.Fatalf("valid folder invite rejected (agent=%v): %v", agentVal, err)
		}
		if !inv.IsFolder() || inv.FolderID != "fld_lenscale" || inv.FolderName != "lenscale" || inv.AgentName != "" || inv.DisplayTitle() != "lenscale" {
			t.Fatalf("unexpected folder invite: %+v", inv)
		}
		if strings.Contains(inv.String(), encoded(32)) {
			t.Fatal("Invite.String leaked bearer secret")
		}
	}

	// folder_name is optional: the title falls back to the folder id.
	unnamed := base()
	unnamed["folder_id"] = "fld_1"
	if inv, err := decode(unnamed); err != nil || !inv.IsFolder() || inv.DisplayTitle() != "fld_1" {
		t.Fatalf("folder invite without folder_name: %+v, %v", inv, err)
	}

	// Strict XOR violations and malformed folder fields must all fail with ErrNotInvite.
	badCases := []struct {
		name string
		edit func(map[string]any)
	}{
		{"both agent and folder", func(m map[string]any) {
			m["agent_name"] = "enyo"
			m["folder_id"] = "fld_1"
			m["folder_name"] = "lenscale"
		}},
		{"neither agent nor folder", func(m map[string]any) {}},
		{"agent_name with folder_name", func(m map[string]any) {
			m["agent_name"] = "enyo"
			m["folder_name"] = "lenscale"
		}},
		{"folder_name without folder_id", func(m map[string]any) {
			m["folder_name"] = "lenscale"
		}},
		{"folder_id blank", func(m map[string]any) {
			m["folder_id"] = "   "
			m["folder_name"] = "lenscale"
		}},
		{"folder_id with control char", func(m map[string]any) {
			m["folder_id"] = "fld\x07_1"
			m["folder_name"] = "lenscale"
		}},
		{"folder_id too long", func(m map[string]any) {
			m["folder_id"] = strings.Repeat("a", 129)
			m["folder_name"] = "lenscale"
		}},
		{"folder_name blank", func(m map[string]any) {
			m["folder_id"] = "fld_1"
			m["folder_name"] = "   "
		}},
		{"folder_name control char", func(m map[string]any) {
			m["folder_id"] = "fld_1"
			m["folder_name"] = "len\nscale"
		}},

		{"folder_name too long", func(m map[string]any) {
			m["folder_id"] = "fld_1"
			m["folder_name"] = strings.Repeat("x", 129)
		}},
	}
	for _, tc := range badCases {
		m := base()
		tc.edit(m)
		if inv, err := decode(m); !errors.Is(err, ErrNotInvite) {
			t.Fatalf("%s: got inv=%+v err=%v, want ErrNotInvite", tc.name, inv, err)
		}
	}
}

// Seeded deterministic property/fuzz test covering 300 randomized boundary & malformed
// folder/single-agent invitation payloads: asserts no panics, strict XOR invariant, and
// zero bearer-secret leakage.
func TestFolderInvitationSeededPropertyFuzz(t *testing.T) {
	rng := rand.New(rand.NewSource(0x870f01d))
	now := time.Unix(1800000000, 0)
	encoded := func(size int) string { return base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{3}, size)) }
	secret := encoded(32)

	pickStr := func(pool []string) string { return pool[rng.Intn(len(pool))] }
	agentPool := []string{"", " ", "enyo", "agent\n1", "agent\u200b", strings.Repeat("a", 128), strings.Repeat("a", 129), "café"}
	idPool := []string{"", " ", "fld_1", " fld_1", "fld\x001", "fld\u200d1", strings.Repeat("f", 256), strings.Repeat("f", 257)}
	namePool := []string{"", "   ", "lenscale", "My Folder", "bad\tname", "bad\u200bname", strings.Repeat("n", 128), strings.Repeat("n", 129)}

	validFolders := 0
	validAgents := 0
	for i := 0; i < 300; i++ {
		m := map[string]any{
			"v":             1,
			"relay":         "https://relay.example/base",
			"host_id":       encoded(16),
			"host_pub":      encoded(32),
			"invite_id":     encoded(16),
			"secret":        secret,
			"machine_label": "Studio",
			"owner_name":    "Jerry",
			"guest_name":    "nike",
			"expires_unix":  now.Unix() + 60,
		}
		if rng.Intn(2) == 1 {
			m["agent_name"] = pickStr(agentPool)
		} else if rng.Intn(4) == 0 {
			m["agent_name"] = nil
		}
		if rng.Intn(2) == 1 {
			m["folder_id"] = pickStr(idPool)
		}
		if rng.Intn(2) == 1 {
			m["folder_name"] = pickStr(namePool)
		}
		if rng.Intn(10) == 0 {
			m["folder_id"] = 12345 // wrong type
		}
		raw, err := json.Marshal(m)
		if err != nil {
			t.Fatal(err)
		}
		inv, err := resolve(context.Background(), AppLinkPrefix+base64.RawURLEncoding.EncodeToString(raw), now, offline(t))
		if err != nil {
			continue
		}
		if strings.Contains(inv.String(), secret) {
			t.Fatalf("case %d: secret leaked in String()", i)
		}
		if inv.IsFolder() {
			validFolders++
			if inv.AgentName != "" || !validFolderName(inv.FolderID) || (inv.FolderName != "" && !validFolderName(inv.FolderName)) {
				t.Fatalf("case %d: folder invariant violated: %+v", i, inv)
			}
		} else {
			validAgents++
			if inv.FolderID != "" || inv.FolderName != "" || !validLabel(inv.AgentName) {
				t.Fatalf("case %d: agent invariant violated: %+v", i, inv)
			}
		}
	}
	if validFolders == 0 || validAgents == 0 {
		t.Fatalf("fuzz coverage too narrow: validFolders=%d validAgents=%d", validFolders, validAgents)
	}
}

func TestFolderAccessStoreUpdateFolderAndPersistence(t *testing.T) {
	path := filepath.Join(t.TempDir(), "shares.json")
	store := NewStore(path)
	host := base64.RawURLEncoding.EncodeToString(make([]byte, 16))
	access := Access{
		GuestID:      "grant-folder",
		GuestName:    "nike",
		MachineLabel: "Studio",
		OwnerName:    "Jerry",
		FolderID:     "fld_1",
		FolderName:   "lenscale",
		Endpoint:     Endpoint{Relay: "https://relay.example", HostID: host, HostPublicKey: make([]byte, 32)},
		AcceptedAt:   time.Now().Truncate(time.Second),
	}
	if !access.IsFolder() || access.DisplayTitle() != "lenscale" {
		t.Fatalf("unexpected folder access helpers: %+v", access)
	}
	if err := store.Save(access); err != nil {
		t.Fatal(err)
	}
	// Reload and verify fields persisted cleanly without secret/private fields.
	restored, err := NewStore(path).List()
	if err != nil || len(restored) != 1 || restored[0].FolderID != "fld_1" || restored[0].FolderName != "lenscale" || restored[0].FolderDeleted {
		t.Fatalf("reloaded folder access mismatch: %+v, %v", restored, err)
	}
	// UpdateFolder renames and marks deleted in place.
	if err := store.UpdateFolder(access.ID(), FolderInfo{ID: "fld_1", Name: "lenscale-v2", Deleted: true}); err != nil {
		t.Fatal(err)
	}
	restored, err = NewStore(path).List()
	if err != nil || len(restored) != 1 || restored[0].FolderName != "lenscale-v2" || !restored[0].FolderDeleted {
		t.Fatalf("after UpdateFolder: %+v, %v", restored, err)
	}
	// Refuses another folder's metadata: a share never moves to a folder it was not granted.
	if err := store.UpdateFolder(access.ID(), FolderInfo{ID: "fld_2", Name: "other"}); err == nil {
		t.Fatal("another folder's metadata was accepted")
	}
	if restored, _ = NewStore(path).List(); restored[0].FolderID != "fld_1" || restored[0].FolderName != "lenscale-v2" {
		t.Fatalf("refused update changed the share: %+v", restored)
	}
	// Removing and calling UpdateFolder must not resurrect the forgotten grant.
	if err := store.Remove(access.ID()); err != nil {
		t.Fatal(err)
	}
	if err := store.UpdateFolder(access.ID(), FolderInfo{ID: "fld_1", Name: "ghost", Deleted: false}); err != nil {
		t.Fatal(err)
	}
	restored, err = NewStore(path).List()
	if err != nil || len(restored) != 0 {
		t.Fatalf("removed grant was resurrected: %+v, %v", restored, err)
	}
	raw, _ := os.ReadFile(path)
	if bytes.Contains(raw, []byte("ghost")) {
		t.Fatal("ghost name written for removed grant")
	}
}

func TestFolderHelloRefusal(t *testing.T) {
	err := refusal("folder_deleted")
	if err == nil || !strings.Contains(strings.ToLower(err.Error()), "deleted") {
		t.Fatalf("unexpected folder_deleted refusal: %v", err)
	}
}

// herdr names folders with any non-blank text of up to 64 characters
// (check_name): an emoji joined with U+200D, or a flag, is a name a guest
// must keep, saved and renamed; only control characters are refused.
func TestFolderNameKeepsEmojiSequences(t *testing.T) {
	zwj := "👨\u200d👩\u200d👧 Research"
	for _, name := range []string{zwj, "🇮🇹 Lab", "Café", "len\u200bscale", strings.Repeat("é", folderNameMax)} {
		if !validFolderName(name) {
			t.Fatalf("validFolderName(%q) = false", name)
		}
	}
	for _, name := range []string{"", "  ", "a\x07b", "line\nbreak", strings.Repeat("a", folderNameMax+1)} {
		if validFolderName(name) {
			t.Fatalf("validFolderName(%q) = true", name)
		}
	}
	store := NewStore(filepath.Join(t.TempDir(), "shares.json"))
	access := Access{
		GuestID: "grant-folder", GuestName: "nike", MachineLabel: "Studio", OwnerName: "Jerry",
		FolderID: "fld_1", FolderName: zwj,
		Endpoint:   Endpoint{Relay: "https://relay.example", HostID: base64.RawURLEncoding.EncodeToString(make([]byte, 16)), HostPublicKey: make([]byte, 32)},
		AcceptedAt: time.Now().Truncate(time.Second),
	}
	if err := store.Save(access); err != nil {
		t.Fatalf("Save(%q): %v", zwj, err)
	}
	if err := store.UpdateFolder(access.ID(), FolderInfo{ID: "fld_1", Name: "🧪\u200d" + zwj}); err != nil {
		t.Fatalf("UpdateFolder: %v", err)
	}
}

package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/jerryfane/herdrup-desktop/internal/fakeherdr"
	"github.com/jerryfane/herdrup-desktop/internal/herdrapi"
)

func connectGuestToolsDesk(t *testing.T, guestTools, shareGram bool, fsFiles map[string][]byte, gram *fakeherdr.Gram) (*Desk, AgentView) {
	t.Helper()
	agent := map[string]any{
		"terminal_id":  "t-gt",
		"pane_id":      "w1:p-gt",
		"name":         "docs",
		"agent":        "omp",
		"agent_status": "idle",
		"cwd":          "/work/project",
	}
	relay, err := fakeherdr.NewGuestRelay()
	if err != nil {
		t.Fatal(err)
	}
	relay.TerminalID = "t-gt"
	relay.AgentName = "docs"
	relay.OwnerName = "Jerry"
	relay.MachineLabel = "Mac"
	relay.GuestName = "visitor"
	relay.Gram = shareGram
	relay.GuestTools = guestTools
	relay.FsFiles = fsFiles
	relay.Handle = func(method string, raw json.RawMessage) (any, *fakeherdr.APIError) {
		if method == "agent.list" {
			return map[string]any{"type": "agent_list", "agents": []any{agent}}, nil
		}
		if gram != nil && strings.HasPrefix(method, "gram.") {
			res, apiErr, handled := gram.Handle(method, raw)
			if handled {
				return res, apiErr
			}
		}
		return nil, &fakeherdr.APIError{Code: "unknown_method", Message: method}
	}
	base, err := relay.Listen("127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = relay.Close() })

	d := newDesk(t.TempDir())
	t.Cleanup(d.Disconnect)

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	access, err := d.AcceptGuestInvitation(ctx, relay.InviteLink(base, time.Now().Add(time.Hour)), "device")
	if err != nil {
		t.Fatalf("AcceptGuestInvitation: %v", err)
	}
	if err := d.ConnectGuest(access.ID()); err != nil {
		t.Fatalf("ConnectGuest: %v", err)
	}
	var view AgentView
	waitFor(t, "guest agent view", func() bool {
		view, err = d.OpenAgentView(AgentTarget{MachineID: "guest:" + access.ID(), PaneID: "w1:p-gt"}, "guest-tools-view")
		return err == nil
	})
	return d, view
}

func TestGuestChatFileRequiresGuestToolsAndReadsViaFsReadFile(t *testing.T) {
	ctx := context.Background()

	// 1. Older server (guest_tools not advertised): keeps today's refusal.
	dOff, viewOff := connectGuestToolsDesk(t, false, false, map[string][]byte{"README.md": []byte("# Old")}, nil)
	chatOff, err := dOff.GuestChatAvailable(ctx, viewOff.Token)
	if err != nil {
		t.Fatalf("GuestChatAvailable(off): %v", err)
	}
	if chatOff.GuestTools {
		t.Fatalf("older server advertised guestTools=%v, want false", chatOff.GuestTools)
	}
	if _, err := dOff.ChatFile(ctx, viewOff.Token, "README.md"); err == nil {
		t.Fatal("expected ChatFile to fail when guest_tools is not advertised")
	}

	// 2. Modern server (guest_tools + fs_read_file advertised): reads cwd file via fs.read_file
	// and falls back to gram.get_file_chunk for /tmp/herdr-file-gram-... paths when share_gram is on.
	g := fakeherdr.NewGram("store-gt-fallback")
	g.Add(herdrapi.GramMessageInfo{
		ID:            "gram-42",
		Direction:     herdrapi.GramDirectionAgentToOwner,
		From:          "docs",
		Text:          "attached",
		CreatedUnixMs: uint64(time.Now().UnixMilli()),
		File:          &herdrapi.GramFileInfo{Name: "notes.txt", Mime: "text/plain", Size: 11},
	}, []byte("from-gram!!"))

	dOn, viewOn := connectGuestToolsDesk(t, true, true, map[string][]byte{"README.md": []byte("# Hello guest\n")}, g)
	chatOn, err := dOn.GuestChatAvailable(ctx, viewOn.Token)
	if err != nil {
		t.Fatalf("GuestChatAvailable(on): %v", err)
	}
	if !chatOn.GuestTools {
		t.Fatalf("expected guestTools=true, got %+v", chatOn)
	}
	cf, err := dOn.ChatFile(ctx, viewOn.Token, "README.md")
	if err != nil {
		t.Fatalf("ChatFile(README.md): %v", err)
	}
	raw, err := base64.StdEncoding.DecodeString(cf.DataBase64)
	if err != nil || string(raw) != "# Hello guest\n" {
		t.Fatalf("ChatFile decoded = %q (%v), want %q", string(raw), err, "# Hello guest\n")
	}

	// Gram download path not in cwd falls back to gram.get_file_chunk.
	cfGram, err := dOn.ChatFile(ctx, viewOn.Token, "/tmp/herdr-file-gram-42.txt")
	if err != nil {
		t.Fatalf("ChatFile(/tmp/herdr-file-gram-42.txt): %v", err)
	}
	rawGram, err := base64.StdEncoding.DecodeString(cfGram.DataBase64)
	if err != nil || string(rawGram) != "from-gram!!" {
		t.Fatalf("ChatFile gram fallback decoded = %q (%v), want %q", string(rawGram), err, "from-gram!!")
	}
}

func TestGuestGramAgentFilesRequiresGuestToolsAndShareGram(t *testing.T) {
	ctx := context.Background()
	g := fakeherdr.NewGram("store-gt-files")
	g.Add(herdrapi.GramMessageInfo{
		ID:            "gram-100",
		Direction:     herdrapi.GramDirectionAgentToOwner,
		From:          "docs",
		Text:          "report",
		CreatedUnixMs: uint64(time.Now().UnixMilli()),
		File:          &herdrapi.GramFileInfo{Name: "summary.md", Mime: "text/markdown", Size: 13},
	}, []byte("# Summary ok\n"))

	// 1. Older server without guest_tools: refuses even if share_gram is on.
	dOld, viewOld := connectGuestToolsDesk(t, false, true, nil, g)
	if _, err := dOld.GramAgentFiles(ctx, viewOld.Token, "", 24); err == nil {
		t.Fatal("expected GramAgentFiles to fail without guest_tools")
	}

	// 2. Modern server with guest_tools, but share_gram off: returns Unavailable cleanly.
	dNoGram, viewNoGram := connectGuestToolsDesk(t, true, false, nil, g)
	pageNoGram, err := dNoGram.GramAgentFiles(ctx, viewNoGram.Token, "", 24)
	if err != nil {
		t.Fatalf("GramAgentFiles(no share_gram): unexpected error %v", err)
	}
	if len(pageNoGram.Items) != 0 || pageNoGram.Unavailable == "" {
		t.Fatalf("expected empty + Unavailable, got %+v", pageNoGram)
	}

	// 3. Modern server with guest_tools + share_gram: lists, samples, and previews!
	dOn, viewOn := connectGuestToolsDesk(t, true, true, nil, g)
	page, err := dOn.GramAgentFiles(ctx, viewOn.Token, "", 24)
	if err != nil {
		t.Fatalf("GramAgentFiles(on): %v", err)
	}
	if len(page.Items) != 1 || page.Items[0].ID != "gram-100" || page.Items[0].Name != "summary.md" {
		t.Fatalf("unexpected items: %+v", page.Items)
	}
	sample, err := dOn.GramAgentFileSample(ctx, viewOn.Token, "gram-100")
	if err != nil || sample.Kind != "text" || !strings.Contains(sample.Text, "Summary ok") {
		t.Fatalf("GramAgentFileSample = %+v, err=%v", sample, err)
	}
	preview, err := dOn.GramAgentFilePreview(ctx, viewOn.Token, "gram-100")
	if err != nil {
		t.Fatalf("GramAgentFilePreview: %v", err)
	}
	raw, _ := base64.StdEncoding.DecodeString(preview.DataBase64)
	if string(raw) != "# Summary ok\n" {
		t.Fatalf("GramAgentFilePreview decoded = %q", string(raw))
	}
}

func TestGuestPaneAttachmentsAllowedWithoutShareGramWhenGuestToolsAdvertised(t *testing.T) {
	ctx := context.Background()
	tmpFile := filepath.Join(t.TempDir(), "note.txt")
	if err := os.WriteFile(tmpFile, []byte("hello"), 0o600); err != nil {
		t.Fatal(err)
	}

	// Older server without guest_tools and without share_gram: refuses.
	dOff, viewOff := connectGuestToolsDesk(t, false, false, nil, nil)
	_, _ = dOff.GuestChatAvailable(ctx, viewOff.Token)
	if err := dOff.PaneAttachFiles(viewOff.Token, "", []string{tmpFile}); err == nil {
		t.Fatal("expected PaneAttachFiles to fail without guest_tools and without share_gram")
	}

	// Modern server with guest_tools and without share_gram: succeeds.
	dOn, viewOn := connectGuestToolsDesk(t, true, false, nil, nil)
	if _, err := dOn.GuestChatAvailable(ctx, viewOn.Token); err != nil {
		t.Fatalf("GuestChatAvailable(on): %v", err)
	}
	if err := dOn.PaneAttachFiles(viewOn.Token, "", []string{tmpFile}); err != nil {
		t.Fatalf("PaneAttachFiles(on, no share_gram): %v", err)
	}
}

func TestPaneAttachBytesStagingAndGuestPermission(t *testing.T) {
	ctx := context.Background()
	pngB64 := base64.StdEncoding.EncodeToString([]byte("\x89PNG\r\n\x1a\nfake-png"))

	// Guest without guest_tools and without share_gram: refuses.
	dOff, viewOff := connectGuestToolsDesk(t, false, false, nil, nil)
	_, _ = dOff.GuestChatAvailable(ctx, viewOff.Token)
	if _, err := dOff.PaneAttachBytes(viewOff.Token, "", "comment-1.png", "image/png", pngB64); err == nil {
		t.Fatal("expected PaneAttachBytes to fail without guest_tools and without share_gram")
	}

	// Guest with guest_tools: stages PNG bytes and returns sanitized name.
	dOn, viewOn := connectGuestToolsDesk(t, true, false, nil, nil)
	if _, err := dOn.GuestChatAvailable(ctx, viewOn.Token); err != nil {
		t.Fatalf("GuestChatAvailable(on): %v", err)
	}
	name, err := dOn.PaneAttachBytes(viewOn.Token, "", "comment-1.png", "image/png", pngB64)
	if err != nil {
		t.Fatalf("PaneAttachBytes: %v", err)
	}
	if name != "comment-1.png" {
		t.Fatalf("staged name = %q, want %q", name, "comment-1.png")
	}

	// Rejects invalid base64 and empty bytes.
	if _, err := dOn.PaneAttachBytes(viewOn.Token, "", "comment-2.png", "image/png", "!!!not-base64!!!"); err == nil {
		t.Fatal("expected PaneAttachBytes to reject invalid base64")
	}
	if _, err := dOn.PaneAttachBytes(viewOn.Token, "", "comment-2.png", "image/png", ""); err == nil {
		t.Fatal("expected PaneAttachBytes to reject empty bytes")
	}
	// Traversal + control characters in filename are stripped/sanitized on all OSes.
	cleanName, err := dOn.PaneAttachBytes(viewOn.Token, "", "../../evil\x00\r\n.png", "image/png", pngB64)
	if err != nil {
		t.Fatalf("PaneAttachBytes(sanitized name): %v", err)
	}
	if strings.ContainsAny(cleanName, "/\\\x00\r\n") || strings.Contains(cleanName, "..") {
		t.Fatalf("PaneAttachBytes returned unsafe filename %q", cleanName)
	}
}

func TestGuestGramAgentFileSaveEmptyFallsBackToTempFile(t *testing.T) {
	ctx := context.Background()
	g := fakeherdr.NewGram("store-gt-empty")
	g.Add(herdrapi.GramMessageInfo{
		ID:            "gram-empty",
		Direction:     herdrapi.GramDirectionAgentToOwner,
		From:          "docs",
		Text:          "empty",
		CreatedUnixMs: uint64(time.Now().UnixMilli()),
		File:          &herdrapi.GramFileInfo{Name: "empty.txt", Mime: "text/plain", Size: 0},
	}, []byte{})

	d, view := connectGuestToolsDesk(t, true, true, nil, g)
	page, err := d.GramAgentFiles(ctx, view.Token, "", 24)
	if err != nil {
		t.Fatalf("GramAgentFiles: %v", err)
	}
	if len(page.Items) != 1 || page.Items[0].ID != "gram-empty" {
		t.Fatalf("unexpected items: %+v", page.Items)
	}

	dest := filepath.Join(t.TempDir(), "empty.txt")
	d.saveDialog = func(_ context.Context, _ string) (string, error) { return dest, nil }
	if err := d.GramAgentFileSave(ctx, view.Token, "gram-empty", "empty.txt"); err != nil {
		t.Fatalf("GramAgentFileSave(0-byte): %v", err)
	}
	got, err := os.ReadFile(dest)
	if err != nil {
		t.Fatalf("ReadFile(saved): %v", err)
	}
	if len(got) != 0 {
		t.Fatalf("saved len = %d, want 0", len(got))
	}
}

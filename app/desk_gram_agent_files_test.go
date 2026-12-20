package main

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/jerryfane/herdrup-desktop/internal/fakeherdr"
	"github.com/jerryfane/herdrup-desktop/internal/herdrapi"
)

func strPtr(s string) *string { return &s }

func testPNGBytes() []byte {
	// Minimal valid 1x1 PNG header + body for magic-byte validation.
	return []byte{
		0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n',
		0x00, 0x00, 0x00, 0x0d, 'I', 'H', 'D', 'R',
		0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
		0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xde,
		0x00, 0x00, 0x00, 0x00, 'I', 'E', 'N', 'D', 0xae, 0x42, 0x60, 0x82,
	}
}

func mountTestAgents(t *testing.T, d *Desk, agents []herdrapi.AgentInfo) {
	t.Helper()
	d.mu.Lock()
	if d.link == nil {
		d.mu.Unlock()
		t.Fatal("desk has no active link")
	}
	d.link.agents = agents
	d.mu.Unlock()
}

func openTestAgentView(t *testing.T, d *Desk, paneID, token string) AgentView {
	t.Helper()
	d.mu.Lock()
	if d.link == nil {
		d.mu.Unlock()
		t.Fatal("desk has no active link")
	}
	target := AgentTarget{MachineID: d.link.id, Session: d.link.session, PaneID: paneID}
	d.mu.Unlock()
	v, err := d.OpenAgentView(target, token)
	if err != nil {
		t.Fatal(err)
	}
	return v
}

func TestGramAgentFilesExactAgentAndMachineIsolation(t *testing.T) {
	g := fakeherdr.NewGram("store-iso")
	now := uint64(time.Now().UnixMilli())
	addFile := func(id string, dir herdrapi.GramDirection, from string, to, grabbed, label *string, name, mime string, data []byte) {
		g.Add(herdrapi.GramMessageInfo{
			ID:            id,
			Direction:     dir,
			From:          from,
			To:            to,
			GrabbedBy:     grabbed,
			MachineLabel:  label,
			Text:          "msg " + id,
			CreatedUnixMs: now,
			ReadByOwner:   false,
			File:          &herdrapi.GramFileInfo{Name: name, Mime: mime, Size: uint64(len(data))},
		}, data)
	}

	// Matching local "alpha" messages:
	addFile("m-from-alpha", herdrapi.GramDirectionAgentToOwner, "alpha", nil, nil, nil, "notes.md", "text/markdown", []byte("# Notes"))
	addFile("m-to-alpha", herdrapi.GramDirectionOwnerToAgent, "owner", strPtr("alpha"), nil, nil, "spec.txt", "text/plain", []byte("spec body"))
	addFile("m-grab-alpha", herdrapi.GramDirectionOwnerToAgent, "owner", nil, strPtr("alpha"), nil, "grabbed.json", "application/json", []byte(`{"ok":true}`))

	// Expired file for local "alpha":
	g.Add(herdrapi.GramMessageInfo{
		ID:            "m-expired-alpha",
		Direction:     herdrapi.GramDirectionAgentToOwner,
		From:          "alpha",
		Text:          "old",
		CreatedUnixMs: now,
		ExpiredFile:   &herdrapi.GramFileInfo{Name: "old.pdf", Mime: "application/pdf", Size: 4096},
	}, nil)

	// Text-only message for local "alpha" (no file — must be excluded):
	g.Add(herdrapi.GramMessageInfo{
		ID:            "m-text-only",
		Direction:     herdrapi.GramDirectionAgentToOwner,
		From:          "alpha",
		Text:          "no attachment here",
		CreatedUnixMs: now,
	}, nil)

	// Unrelated messages that MUST NOT match local "alpha":
	addFile("m-other-agent", herdrapi.GramDirectionAgentToOwner, "beta", nil, nil, nil, "beta.txt", "text/plain", []byte("beta"))
	addFile("m-unclaimed-queue", herdrapi.GramDirectionOwnerToAgent, "owner", nil, nil, nil, "queue.txt", "text/plain", []byte("queue"))
	addFile("m-federated-from", herdrapi.GramDirectionAgentToOwner, "pi/alpha", nil, nil, strPtr("pi-box"), "remote.png", "image/png", testPNGBytes())
	addFile("m-federated-to", herdrapi.GramDirectionOwnerToAgent, "owner", strPtr("pi/alpha"), nil, nil, "remote-in.txt", "text/plain", []byte("hi pi"))

	d := gramDeskFor(t, g)
	mountTestAgents(t, d, []herdrapi.AgentInfo{
		{PaneID: "%1", Name: strPtr("alpha")},
		{PaneID: "%2", Name: strPtr("pi/alpha"), MachineID: strPtr("pi"), MachineLabel: strPtr("pi-box")},
	})

	ctx := context.Background()
	localView := openTestAgentView(t, d, "%1", "tok-local")
	page, err := d.GramAgentFiles(ctx, localView.Token, "", 24)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := d.GramAgentFilePreview(ctx, localView.Token, "m-other-agent"); err == nil {
		t.Fatal("an unrelated agent's file opened by ID")
	}
	if _, err := d.GramAgentFileSample(ctx, localView.Token, "m-federated-from"); err == nil {
		t.Fatal("an unrelated machine's thumbnail opened by ID")
	}
	var gotLocal []string
	for _, it := range page.Items {
		gotLocal = append(gotLocal, it.ID)
	}
	wantLocal := []string{"m-expired-alpha", "m-grab-alpha", "m-to-alpha", "m-from-alpha"}
	if !slices.Equal(gotLocal, wantLocal) {
		t.Fatalf("local alpha files = %v, want %v", gotLocal, wantLocal)
	}
	if !page.Items[0].Expired || page.Items[0].Previewable || page.Items[0].Openable {
		t.Fatalf("expired item flags wrong: %+v", page.Items[0])
	}

	// Source isolation: never called gram.mark_read and main Gram inbox untouched.
	for _, call := range g.Calls() {
		if call.Method == "gram.mark_read" {
			t.Fatalf("GramAgentFiles must never call gram.mark_read")
		}
	}
	if snap := d.GramState(); len(snap.Messages) != 0 {
		t.Fatalf("main Gram inbox should remain untouched, got %d messages", len(snap.Messages))
	}

	// Federated peer agent "pi/alpha" sees ONLY federated "pi/alpha" files, never local "alpha".
	fedView := openTestAgentView(t, d, "%2", "tok-fed")
	fedPage, err := d.GramAgentFiles(ctx, fedView.Token, "", 24)
	if err != nil {
		t.Fatal(err)
	}
	var gotFed []string
	for _, it := range fedPage.Items {
		gotFed = append(gotFed, it.ID)
	}
	wantFed := []string{"m-federated-to", "m-federated-from"}
	if !slices.Equal(gotFed, wantFed) {
		t.Fatalf("federated pi/alpha files = %v, want %v", gotFed, wantFed)
	}
}

func TestGramAgentFilesPaginationNoSkipsOrDuplicates(t *testing.T) {
	g := fakeherdr.NewGram("store-page")
	now := uint64(time.Now().UnixMilli())
	var want []string
	for i := 1; i <= 125; i++ {
		id := fmt.Sprintf("msg-%03d", i)
		if i%15 == 0 {
			g.Add(herdrapi.GramMessageInfo{
				ID:            id,
				Direction:     herdrapi.GramDirectionAgentToOwner,
				From:          "alpha",
				Text:          "match",
				CreatedUnixMs: now + uint64(i),
				File:          &herdrapi.GramFileInfo{Name: fmt.Sprintf("file-%03d.txt", i), Mime: "text/plain", Size: 5},
			}, []byte("hello"))
			want = append(want, id)
		} else {
			g.Add(herdrapi.GramMessageInfo{
				ID:            id,
				Direction:     herdrapi.GramDirectionAgentToOwner,
				From:          "other",
				Text:          "noise",
				CreatedUnixMs: now + uint64(i),
				File:          &herdrapi.GramFileInfo{Name: "noise.txt", Mime: "text/plain", Size: 5},
			}, []byte("noise"))
		}
	}
	slices.Reverse(want) // newest first

	d := gramDeskFor(t, g)
	mountTestAgents(t, d, []herdrapi.AgentInfo{{PaneID: "%1", Name: strPtr("alpha")}})
	view := openTestAgentView(t, d, "%1", "tok-page")

	ctx := context.Background()
	var got []string
	cursor := ""
	for round := 0; round < 10; round++ {
		page, err := d.GramAgentFiles(ctx, view.Token, cursor, 3)
		if err != nil {
			t.Fatal(err)
		}
		for _, it := range page.Items {
			got = append(got, it.ID)
		}
		if !page.HasMore {
			break
		}
		if page.NextCursor == "" || page.NextCursor == cursor {
			t.Fatalf("cursor stalled at %q on round %d", page.NextCursor, round)
		}
		cursor = page.NextCursor
	}
	if !slices.Equal(got, want) {
		t.Fatalf("paginated IDs = %v, want %v", got, want)
	}
}

func TestGramAgentFileSamplePreviewOpenAndSave(t *testing.T) {
	g := fakeherdr.NewGram("store-sample")
	now := uint64(time.Now().UnixMilli())
	png := testPNGBytes()
	longText := strings.Repeat("line of text content\n", 40)
	zipData := []byte("PK\x03\x04binary\x00zip")
	scriptData := []byte("#!/bin/sh\necho hi\n")

	g.Add(herdrapi.GramMessageInfo{
		ID: "f-text", Direction: herdrapi.GramDirectionAgentToOwner, From: "alpha", CreatedUnixMs: now,
		File: &herdrapi.GramFileInfo{Name: "notes.md", Mime: "text/markdown", Size: uint64(len(longText))},
	}, []byte(longText))
	g.Add(herdrapi.GramMessageInfo{
		ID: "f-png", Direction: herdrapi.GramDirectionAgentToOwner, From: "alpha", CreatedUnixMs: now,
		File: &herdrapi.GramFileInfo{Name: "shot.png", Mime: "image/png", Size: uint64(len(png))},
	}, png)
	g.Add(herdrapi.GramMessageInfo{
		ID: "f-zip", Direction: herdrapi.GramDirectionAgentToOwner, From: "alpha", CreatedUnixMs: now,
		File: &herdrapi.GramFileInfo{Name: "archive.zip", Mime: "application/zip", Size: uint64(len(zipData))},
	}, zipData)
	g.Add(herdrapi.GramMessageInfo{
		ID: "f-sh", Direction: herdrapi.GramDirectionAgentToOwner, From: "alpha", CreatedUnixMs: now,
		File: &herdrapi.GramFileInfo{Name: "deploy.sh", Mime: "text/x-shellscript", Size: uint64(len(scriptData))},
	}, scriptData)

	d := gramDeskFor(t, g)
	var openedPath string
	savedDest := filepath.Join(t.TempDir(), "saved-deploy.sh")
	d.openPath = func(p string) error { openedPath = p; return nil }
	d.saveDialog = func(_ context.Context, _ string) (string, error) { return savedDest, nil }

	mountTestAgents(t, d, []herdrapi.AgentInfo{{PaneID: "%1", Name: strPtr("alpha")}})
	view := openTestAgentView(t, d, "%1", "tok-sample")
	ctx := context.Background()

	if _, err := d.GramAgentFiles(ctx, view.Token, "", 24); err != nil {
		t.Fatal(err)
	}
	// Text snippet is bounded to <= 6 lines.
	textSample, err := d.GramAgentFileSample(ctx, view.Token, "f-text")
	if err != nil {
		t.Fatal(err)
	}
	if textSample.Kind != "text" || textSample.Text == "" || strings.Count(textSample.Text, "\n") >= gramAgentSnippetMaxLines {
		t.Fatalf("unexpected text sample: %+v", textSample)
	}

	// PNG thumbnail returns data:image/png URL, and full preview returns ChatFile.
	imgSample, err := d.GramAgentFileSample(ctx, view.Token, "f-png")
	if err != nil {
		t.Fatal(err)
	}
	if imgSample.Kind != "image" || !strings.HasPrefix(imgSample.DataURL, "data:image/png;base64,") {
		t.Fatalf("unexpected image sample: %+v", imgSample)
	}
	cf, err := d.GramAgentFilePreview(ctx, view.Token, "f-png")
	if err != nil {
		t.Fatal(err)
	}
	if cf.Name != "shot.png" || cf.Mime != "image/png" || cf.Size != int64(len(png)) {
		t.Fatalf("unexpected ChatFile preview: %+v", cf)
	}

	// Unsupported zip: sample is "none", preview fails, Open succeeds.
	zipSample, err := d.GramAgentFileSample(ctx, view.Token, "f-zip")
	if err != nil || zipSample.Kind != "none" {
		t.Fatalf("zip sample = %+v, %v", zipSample, err)
	}
	if _, err := d.GramAgentFilePreview(ctx, view.Token, "f-zip"); err == nil {
		t.Fatal("expected zip preview to fail")
	}
	if err := d.GramAgentFileOpen(ctx, view.Token, "f-zip"); err != nil || openedPath == "" {
		t.Fatalf("expected zip open to succeed, err=%v path=%q", err, openedPath)
	}

	// Runnable script: Open is refused (save-only) without polluting Gram's banner, while Save writes the file.
	if err := d.GramAgentFileOpen(ctx, view.Token, "f-sh"); err == nil {
		t.Fatal("expected runnable .sh open to be refused")
	}
	if snap := d.GramState(); snap.Status != "" {
		t.Fatalf("open error leaked to Gram banner: %q", snap.Status)
	}
	if err := d.GramAgentFileSave(ctx, view.Token, "f-sh", "deploy.sh"); err != nil {
		t.Fatal(err)
	}
	saved, err := os.ReadFile(savedDest)
	if err != nil || !bytes.Equal(saved, scriptData) {
		t.Fatalf("saved bytes mismatch: %q, err=%v", saved, err)
	}
}

func TestClassifyGramAttachmentNeverClassifiesMediaAsImage(t *testing.T) {
	cases := []struct {
		name     string
		rawMime  string
		wantKind string
		wantSup  bool
	}{
		{name: "clip.mp3", rawMime: "", wantKind: "media", wantSup: true},
		{name: "clip.mp3", rawMime: "application/octet-stream", wantKind: "media", wantSup: true},
		{name: "clip.mp3", rawMime: "audio/mpeg", wantKind: "media", wantSup: true},
		{name: "clip.mp4", rawMime: "", wantKind: "media", wantSup: true},
		{name: "clip.mp4", rawMime: "application/octet-stream", wantKind: "media", wantSup: true},
		{name: "clip.mp4", rawMime: "video/mp4", wantKind: "media", wantSup: true},
		{name: "photo.png", rawMime: "", wantKind: "image", wantSup: true},
		{name: "photo.png", rawMime: "application/octet-stream", wantKind: "image", wantSup: true},
		{name: "notes.md", rawMime: "", wantKind: "text", wantSup: true},
	}
	for _, tc := range cases {
		_, _, kind, supported := classifyGramAttachment(tc.name, tc.rawMime)
		if kind != tc.wantKind || supported != tc.wantSup {
			t.Errorf("classifyGramAttachment(%q, %q) = (kind=%q, supported=%v), want (kind=%q, supported=%v)",
				tc.name, tc.rawMime, kind, supported, tc.wantKind, tc.wantSup)
		}
	}
}

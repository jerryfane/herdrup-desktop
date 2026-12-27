package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/png"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jerryfane/herdrup-desktop/internal/engine"
	"github.com/jerryfane/herdrup-desktop/internal/fakeherdr"
	"github.com/jerryfane/herdrup-desktop/internal/guest"
	"github.com/jerryfane/herdrup-desktop/internal/herdr"
	"github.com/jerryfane/herdrup-desktop/internal/herdrapi"
)

// gramDeskFor connects a desk to a fake herdr whose Gram is g.
func gramDeskFor(t *testing.T, g *fakeherdr.Gram) *Desk {
	t.Helper()
	d, _ := federatedDesk(t, func(s *fakeherdr.Server) {
		inner := s.Handle
		s.Handle = func(method string, params json.RawMessage) (any, *fakeherdr.APIError) {
			if res, err, ok := g.Handle(method, params); ok {
				return res, err
			}
			return inner(method, params)
		}
		s.Duplex = g.Duplex
	})
	// Under a name filepath.Glob reads as a pattern (#547 review): the cache
	// takes the path as it is.
	d.cacheDir = filepath.Join(t.TempDir(), "herdrup-cache-[review]")
	// Before cacheDir's cleanup, which runs first: nothing downloads into it
	// once it goes.
	t.Cleanup(d.Disconnect)
	return d
}

func agentMsg(id, text string, unread bool) herdrapi.GramMessageInfo {
	return herdrapi.GramMessageInfo{ID: id, Direction: herdrapi.GramDirectionAgentToOwner, From: "vetrina",
		Text: text, CreatedUnixMs: uint64(time.Now().UnixMilli()), ReadByOwner: !unread}
}

func snapIDs(s GramSnapshot) []string {
	var out []string
	for _, m := range s.Messages {
		out = append(out, m.ID)
	}
	return out
}

func TestGramLoadsPostsMarksAndDeletes(t *testing.T) {
	g := fakeherdr.NewGram("store-1")
	g.Add(agentMsg("a1", "first", false), nil)
	g.Add(agentMsg("a2", "second", true), nil)
	d := gramDeskFor(t, g)
	ctx := context.Background()

	if err := d.GramRefresh(ctx); err != nil {
		t.Fatal(err)
	}
	s := d.GramState()
	if s.Phase != "loaded" || !slices.Equal(snapIDs(s), []string{"a2", "a1"}) || s.UnreadCount != 1 || s.Status != "Refreshed" {
		t.Fatalf("after load: %+v", s)
	}
	if s.Messages[0].Machine != "127.0.0.1" {
		t.Fatalf("local sender machine %q", s.Messages[0].Machine)
	}
	// A second refresh is answered unchanged against the digest.
	if err := d.GramRefresh(ctx); err != nil {
		t.Fatal(err)
	}
	if s := d.GramState(); s.Status != "Up to date" {
		t.Fatalf("status %q", s.Status)
	}
	calls := g.Calls()
	var last herdrapi.GramListParams
	_ = json.Unmarshal(calls[len(calls)-1].Params, &last)
	if last.IfUnchangedDigest == nil || last.Limit == nil || *last.Limit != 40 {
		t.Fatalf("second head poll %+v", last)
	}

	if err := d.GramMarkRead(ctx, "a2"); err != nil {
		t.Fatal(err)
	}
	if s := d.GramState(); s.UnreadCount != 0 || s.Messages[0].Unread {
		t.Fatalf("after mark: %+v", s.Messages[0])
	}

	// A post shows at once, before any list has it.
	if err := d.GramPost(ctx, "  ship it  ", []string{"vetrina"}, nil, "", ""); err != nil {
		t.Fatal(err)
	}
	s = d.GramState()
	if len(s.Messages) != 3 || !s.Messages[0].Pending || s.Messages[0].Text != "ship it" ||
		s.Messages[0].StatusVerb != "Delivered" || s.Messages[0].StatusRest != "to vetrina" || s.DraftPosted != 1 {
		t.Fatalf("after post: %+v", s.Messages[0])
	}
	if err := d.GramRefresh(ctx); err != nil {
		t.Fatal(err)
	}
	if s := d.GramState(); s.Messages[0].Pending {
		t.Fatal("a listed post still pending")
	}

	if err := d.GramDelete(ctx, "a1"); err != nil {
		t.Fatal(err)
	}
	if s := d.GramState(); slices.Contains(snapIDs(s), "a1") {
		t.Fatal("deleted row still shown")
	}
	// A poll that raced the delete still lists the row: it stays hidden.
	g.Add(agentMsg("a1", "first", false), nil)
	_ = d.GramRefresh(ctx)
	if s := d.GramState(); slices.Contains(snapIDs(s), "a1") {
		t.Fatal("a racing poll brought back a deleted row")
	}
	if err := d.GramDelete(ctx, "nope"); err == nil || !strings.HasPrefix(d.GramState().Status, "Couldn't delete: ") {
		t.Fatalf("delete of an unknown id: %v, status %q", err, d.GramState().Status)
	}
}

func TestGramAttachmentUploadsPostsAndOpensFromTheCache(t *testing.T) {
	g := fakeherdr.NewGram("store-1")
	d := gramDeskFor(t, g)
	ctx := context.Background()
	if err := d.GramRefresh(ctx); err != nil {
		t.Fatal(err)
	}
	data := bytes.Repeat([]byte("gram "), 300_000) // 1.5 MB: several stream frames
	path := filepath.Join(t.TempDir(), "notes.txt")
	if err := os.WriteFile(path, data, 0o600); err != nil {
		t.Fatal(err)
	}
	big := filepath.Join(t.TempDir(), "big.bin")
	if err := os.WriteFile(big, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Truncate(big, 100<<20+1); err != nil {
		t.Fatal(err)
	}
	if err := d.GramPost(ctx, "", nil, []string{big}, "", ""); err == nil || d.GramState().Status != "Skipped: too large or unreadable: big.bin." {
		t.Fatalf("over-limit file: %v, status %q", err, d.GramState().Status)
	}
	if err := d.GramPost(ctx, "the notes", nil, []string{path}, "", ""); err != nil {
		t.Fatal(err)
	}
	msgs := g.Messages()
	if len(msgs) != 1 || msgs[0].File == nil || msgs[0].File.Size != uint64(len(data)) || msgs[0].Text != "the notes" || msgs[0].To != nil {
		t.Fatalf("posted %+v", msgs)
	}
	if s := d.GramState(); len(s.Attachments) != 0 || s.Messages[0].StatusVerb != "Unclaimed" {
		t.Fatalf("after send: %+v", s)
	}
	// Opening it reads the copy kept at post time: no download.
	var opened string
	d.openPath = func(p string) error { opened = p; return nil }
	if err := d.GramOpenFile(ctx, msgs[0].ID); err != nil {
		t.Fatal(err)
	}
	if got, _ := os.ReadFile(opened); !bytes.Equal(got, data) {
		t.Fatal("opened the wrong bytes")
	}
	for _, c := range g.Calls() {
		if strings.HasPrefix(c.Method, "gram.get_file") {
			t.Fatalf("own upload downloaded with %s", c.Method)
		}
	}
	// Another message's file is downloaded in chunks and saved.
	g.Add(agentMsg("f1", "", false), data)
	if err := d.GramRefresh(ctx); err != nil {
		t.Fatal(err)
	}
	dest := filepath.Join(t.TempDir(), "saved.txt")
	d.saveDialog = func(context.Context, string) (string, error) { return dest, nil }
	if err := d.GramSaveFile(ctx, "f1"); err != nil {
		t.Fatal(err)
	}
	if got, _ := os.ReadFile(dest); !bytes.Equal(got, data) {
		t.Fatal("saved the wrong bytes")
	}
	chunks := 0
	for _, c := range g.Calls() {
		if c.Method == "gram.get_file_chunk" {
			chunks++
		}
	}
	if chunks != 3 {
		t.Fatalf("%d chunk reads for a 1.5 MB file, want 3", chunks)
	}
	// Owner 2026-11-08: a received HTML file opens in the default browser, through the
	// system opener like any other document, not in an in-app preview window.
	page := agentMsg("h1", "", false)
	page.File = &herdrapi.GramFileInfo{Name: "report.html", Mime: "text/html"}
	g.Add(page, []byte("<!doctype html><title>report</title>"))
	_ = d.GramRefresh(ctx)
	opened = ""
	if err := d.GramOpenFile(ctx, "h1"); err != nil || filepath.Ext(opened) != ".html" {
		t.Fatalf("an HTML file opened as %q, %v; want the system opener on the .html copy", opened, err)
	}
	// A program is never handed to the opener.
	exe := agentMsg("x1", "", false)
	exe.File = &herdrapi.GramFileInfo{Name: "setup.exe", Mime: "application/octet-stream"}
	g.Add(exe, []byte("MZ"))
	_ = d.GramRefresh(ctx)
	opened = ""
	if err := d.GramOpenFile(ctx, "x1"); err == nil || opened != "" {
		t.Fatalf("opened a program: %v %q", err, opened)
	}
	// The downloads go with the connection, moved aside and then deleted.
	d.Disconnect()
	if left, _ := os.ReadDir(d.gramCacheBase()); len(left) != 0 {
		var names []string
		for _, e := range left {
			names = append(names, e.Name())
		}
		t.Fatalf("left in the download cache after Disconnect: %v", names)
	}
}

// activeMachine is d's active saved machine, read under d.storeMu as every
// read of the desk's files is: a connected desk's work (the guest relabel
// sender on a connection's first list, desk_guest_relabel.go) holds it too.
func activeMachine(t *testing.T, d *Desk) Machine {
	t.Helper()
	d.storeMu.Lock()
	defer d.storeMu.Unlock()
	st, err := d.load()
	if err != nil {
		t.Fatal(err)
	}
	return st.Machines[st.find(st.Active)]
}

// #547 review: downloads that cannot move aside (a cache directory that
// refuses renames) are deleted in place once the owner marker is gone, so a
// reconnect of the same machine never finds the old attachment.
func TestDisconnectDropsDownloadsThatCannotMoveAside(t *testing.T) {
	g := fakeherdr.NewGram("store-1")
	g.Add(agentMsg("f1", "", false), []byte("the old bytes"))
	d := gramDeskFor(t, g)
	m := activeMachine(t, d)
	// The machine owns the downloads, as its connection's claim records.
	if err := os.MkdirAll(d.gramCacheBase(), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(d.gramOwnerPath(), []byte(machineID(m)), 0o600); err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	if err := d.GramRefresh(ctx); err != nil {
		t.Fatal(err)
	}
	d.saveDialog = func(context.Context, string) (string, error) { return filepath.Join(t.TempDir(), "f1"), nil }
	if err := d.GramSaveFile(ctx, "f1"); err != nil {
		t.Fatal(err)
	}
	if _, ok := d.gramCache().Cached("f1"); !ok {
		t.Fatal("the attachment is not in the download cache")
	}
	d.mu.Lock()
	d.gramRename = func(string, string) error { return errors.New("this directory refuses renames") }
	d.mu.Unlock()
	d.Disconnect()
	if _, ok := d.gramCache().Cached("f1"); ok {
		t.Fatal("the old attachment is still in the download cache after Disconnect")
	}
	if owner, err := os.ReadFile(d.gramOwnerPath()); err == nil && string(owner) == machineID(m) {
		t.Fatal("the owner marker still names the disconnected machine")
	}
	if err := d.Connect(m, ""); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "the reconnect", func() bool { return d.State().Phase == "connected" })
	if _, ok := d.gramCache().Cached("f1"); ok {
		t.Fatal("a reconnect of the same machine finds the old attachment")
	}
}

// A Chat attachment names its file by Gram message id only: it opens even when Gram has not
// loaded that message (Gram never opened, or the message is past its loaded pages), taking the
// name from herdr's own chunks. Review of #201: it failed with "that message has no file".
func TestChatAttachmentOpensAMessageGramHasNotLoaded(t *testing.T) {
	g := fakeherdr.NewGram("store-1")
	d := gramDeskFor(t, g)
	ctx := context.Background()
	data := bytes.Repeat([]byte("plan "), 200_000) // 1 MB: two chunks
	doc := agentMsg("c1", "", false)
	doc.File = &herdrapi.GramFileInfo{Name: "plan.txt", Mime: "text/plain", Size: uint64(len(data))}
	g.Add(doc, data)
	exe := agentMsg("c2", "", false)
	exe.File = &herdrapi.GramFileInfo{Name: "setup.exe", Mime: "application/octet-stream", Size: 2}
	g.Add(exe, []byte("MZ"))
	var opened string
	d.openPath = func(p string) error { opened = p; return nil }
	if err := d.GramOpenAttachment(ctx, "c1"); err != nil {
		t.Fatal(err)
	}
	if got, _ := os.ReadFile(opened); !bytes.Equal(got, data) || filepath.Base(opened) != "plan.txt" {
		t.Fatalf("opened %q (%d bytes), want plan.txt with the posted bytes", opened, len(got))
	}
	// The program is downloaded to learn its name, and never handed to the opener.
	opened = ""
	if err := d.GramOpenAttachment(ctx, "c2"); err != errSaveOnly || opened != "" {
		t.Fatalf("a program: %v, opened %q", err, opened)
	}
	// A message herdr does not have: herdr's refusal, nothing opened.
	if err := d.GramOpenAttachment(ctx, "gram-missing"); err == nil || opened != "" {
		t.Fatalf("a missing message: %v, opened %q", err, opened)
	}
	if s := d.GramState(); s.Status != "" {
		t.Fatalf("Gram's banner shows a Chat error: %q", s.Status)
	}
}

// Issue #1214: GramAttachmentImage must never download more than
// gramPreviewMaxBytes for an automatic thumbnail, whether or not the message
// is in the loaded Gram feed.
func TestGramAttachmentImageCapsDownloadAndRefusesOversized(t *testing.T) {
	g := fakeherdr.NewGram("store-1")
	d := gramDeskFor(t, g)
	ctx := context.Background()

	// 20 MiB image/png NOT in the loaded Gram feed (GramRefresh not called).
	const bigSize = 20 << 20
	bigData := make([]byte, bigSize)
	copy(bigData, []byte("\x89PNG\r\n\x1a\n"))
	bigMsg := agentMsg("big-unloaded", "", false)
	bigMsg.File = &herdrapi.GramFileInfo{Name: "shot.png", Mime: "image/png", Size: bigSize}
	g.Add(bigMsg, bigData)

	countChunks := func(id string) int {
		n := 0
		for _, c := range g.Calls() {
			if c.Method != "gram.get_file_chunk" {
				continue
			}
			var p herdrapi.GramGetFileChunkParams
			if json.Unmarshal(c.Params, &p) == nil && p.ID == id {
				n++
			}
		}
		return n
	}

	if _, err := d.GramAttachmentImage(ctx, "big-unloaded"); err == nil {
		t.Fatal("20 MiB unloaded image succeeded; want too-large error")
	} else if !strings.Contains(err.Error(), "too large for a thumbnail") {
		t.Fatalf("20 MiB unloaded image error = %q; want 'too large for a thumbnail'", err)
	}
	chunks := countChunks("big-unloaded")
	if requested := uint64(chunks) * gramChunkBytes; requested > gramPreviewMaxBytes+gramChunkBytes {
		t.Fatalf("20 MiB unloaded image requested %d chunks (%d bytes), want <= %d bytes",
			chunks, requested, gramPreviewMaxBytes+gramChunkBytes)
	}
	if chunks > 1 {
		t.Fatalf("20 MiB unloaded image requested %d chunks; want abort after first chunk", chunks)
	}
	if _, ok := d.gramCache().Cached("big-unloaded"); ok {
		t.Fatal("20 MiB unloaded image was stored in the download cache")
	}
	if left, err := os.ReadDir(d.gramPartialDir()); err == nil && len(left) != 0 {
		t.Fatalf("partial files left behind after oversized abort: %d", len(left))
	}

	// 20 MiB image/png IN the loaded Gram feed: refused before fetching any chunk.
	inFeed := agentMsg("big-in-feed", "", false)
	inFeed.File = &herdrapi.GramFileInfo{Name: "feed-shot.png", Mime: "image/png", Size: bigSize}
	g.Add(inFeed, bigData)
	if err := d.GramRefresh(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := d.GramAttachmentImage(ctx, "big-in-feed"); err == nil {
		t.Fatal("20 MiB in-feed image succeeded; want too-large error")
	} else if !strings.Contains(err.Error(), "too large for a thumbnail") {
		t.Fatalf("20 MiB in-feed image error = %q; want 'too large for a thumbnail'", err)
	}
	if got := countChunks("big-in-feed"); got != 0 {
		t.Fatalf("20 MiB in-feed image requested %d chunks; want 0", got)
	}
	if _, ok := d.gramCache().Cached("big-in-feed"); ok {
		t.Fatal("20 MiB in-feed image was stored in the download cache")
	}

	// Non-image attachment not in the loaded Gram feed: aborts after first chunk, not cached.
	pdfData := bytes.Repeat([]byte("%PDF-1.4\n"), 200_000) // ~1.8 MB (> 1 chunk)
	pdfMsg := agentMsg("doc-unloaded", "", false)
	pdfMsg.File = &herdrapi.GramFileInfo{Name: "manual.pdf", Mime: "application/pdf", Size: uint64(len(pdfData))}
	g.Add(pdfMsg, pdfData)
	if _, err := d.GramAttachmentImage(ctx, "doc-unloaded"); err == nil {
		t.Fatal("non-image unloaded attachment succeeded; want error")
	}
	if got := countChunks("doc-unloaded"); got > 1 {
		t.Fatalf("non-image unloaded attachment requested %d chunks; want <= 1", got)
	}
	if _, ok := d.gramCache().Cached("doc-unloaded"); ok {
		t.Fatal("non-image unloaded attachment was stored in the download cache")
	}

	// Valid small image/png not in the loaded Gram feed: succeeds and caches.
	smallData := append([]byte("\x89PNG\r\n\x1a\n"), bytes.Repeat([]byte{0x42}, 1024)...)
	smallMsg := agentMsg("small-unloaded", "", false)
	smallMsg.File = &herdrapi.GramFileInfo{Name: "thumb.png", Mime: "image/png", Size: uint64(len(smallData))}
	g.Add(smallMsg, smallData)
	url, err := d.GramAttachmentImage(ctx, "small-unloaded")
	if err != nil {
		t.Fatalf("small unloaded image: %v", err)
	}
	if !strings.HasPrefix(url, "data:image/png;base64,") {
		t.Fatalf("small unloaded image url = %q; want data:image/png;base64,...", url[:min(len(url), 40)])
	}
	if _, ok := d.gramCache().Cached("small-unloaded"); !ok {
		t.Fatal("small unloaded image was not cached")
	}
}

func TestGramPreviewSharesInFlightDownloadWithFetch(t *testing.T) {
	g := fakeherdr.NewGram("store-1")
	smallData := append([]byte("\x89PNG\r\n\x1a\n"), bytes.Repeat([]byte{0x42}, 1024)...)
	smallMsg := agentMsg("shared-img", "", false)
	smallMsg.File = &herdrapi.GramFileInfo{Name: "shared.png", Mime: "image/png", Size: uint64(len(smallData))}
	g.Add(smallMsg, smallData)

	firstChunkStarted := make(chan struct{})
	releaseFirstChunk := make(chan struct{})
	var chunkCalls atomic.Int32
	var startOnce sync.Once

	d, _ := federatedDesk(t, func(s *fakeherdr.Server) {
		inner := s.Handle
		s.Handle = func(method string, params json.RawMessage) (any, *fakeherdr.APIError) {
			if method == "gram.get_file_chunk" {
				if chunkCalls.Add(1) == 1 {
					startOnce.Do(func() { close(firstChunkStarted) })
					<-releaseFirstChunk
				}
			}
			if res, err, ok := g.Handle(method, params); ok {
				return res, err
			}
			return inner(method, params)
		}
		s.Duplex = g.Duplex
	})
	d.cacheDir = filepath.Join(t.TempDir(), "herdrup-cache-shared")
	t.Cleanup(d.Disconnect)

	d.mu.Lock()
	l := d.link
	d.mu.Unlock()
	ctx := context.Background()

	type res struct {
		path string
		err  error
	}
	previewDone := make(chan res, 1)
	go func() {
		p, _, _, err := d.gramFetchPreview(ctx, l, "shared-img", 0, gramPreviewMaxBytes)
		previewDone <- res{p, err}
	}()
	<-firstChunkStarted

	fetchDone := make(chan res, 1)
	go func() {
		p, _, _, err := d.gramFetch(ctx, l, "shared-img", 0)
		fetchDone <- res{p, err}
	}()
	waitFor(t, "gramFetch joins in-flight preview", func() bool {
		hub := d.gramFor(l)
		hub.mu.Lock()
		defer hub.mu.Unlock()
		f := hub.flights["shared-img"]
		return f != nil && f.waiters >= 2
	})
	close(releaseFirstChunk)

	pRes := <-previewDone
	fRes := <-fetchDone
	if pRes.err != nil || fRes.err != nil {
		t.Fatalf("preview=%v fetch=%v", pRes.err, fRes.err)
	}
	if pRes.path != fRes.path || pRes.path == "" {
		t.Fatalf("paths differ: preview=%q fetch=%q", pRes.path, fRes.path)
	}
	if got := chunkCalls.Load(); got != 1 {
		t.Fatalf("expected 1 shared chunk transfer, got %d", got)
	}
}

func TestGramStoreChangeDropsTheList(t *testing.T) {
	g := fakeherdr.NewGram("store-1")
	g.Add(agentMsg("a1", "first", true), nil)
	d := gramDeskFor(t, g)
	ctx := context.Background()
	_ = d.GramRefresh(ctx)
	g.SetStoreID("store-2")
	g.Update("a1", func(m *herdrapi.GramMessageInfo) { m.ID = "b1" })
	_ = d.GramRefresh(ctx)
	if s := d.GramState(); !slices.Equal(snapIDs(s), []string{"b1"}) {
		t.Fatalf("after a store swap: %v", snapIDs(s))
	}
}

// gramLinkOf is the link d's Gram belongs to.
func gramLinkOf(d *Desk) *link {
	d.gram.mu.Lock()
	defer d.gram.mu.Unlock()
	return d.gram.link
}

// A folder share's Gram is authorized for its members' terminals: when that
// set changes, the rows read under the old one go at once and stay gone while
// the reload fails; a first list, a rename or a new order changes nothing.
func TestFolderScopeChangeRetiresRowsEvenWhenTheReloadFails(t *testing.T) {
	g := fakeherdr.NewGram("store-1")
	g.Add(agentMsg("a1", "from a member that leaves", true), nil)
	var failing atomic.Bool
	g.Fail = func(method string, _ json.RawMessage) *fakeherdr.APIError {
		if method == "gram.list" && failing.Load() {
			return &fakeherdr.APIError{Code: "unavailable", Message: "relay down"}
		}
		return nil
	}
	d := gramDeskFor(t, g)
	ctx := context.Background()
	if err := d.GramRefresh(ctx); err != nil {
		t.Fatal(err)
	}
	h := &guestGramHub{d: d, links: map[string]*link{"g1": gramLinkOf(d)}, grants: map[string]GuestGramGrant{"g1": {ID: "g1", Folder: true}},
		rosterSent: map[string]uint64{}, rosterApplied: map[string]uint64{}}
	h.beginFolderRoster("g1").observe([]FolderGramMember{{Terminal: "t1", Name: "enyo"}, {Terminal: "t2", Name: "jarvis"}}, nil)
	h.beginFolderRoster("g1").observe([]FolderGramMember{{Terminal: "t2", Name: "jarvis-2"}, {Terminal: "t1", Name: "enyo"}}, nil)
	if ids := snapIDs(d.GramState()); !slices.Equal(ids, []string{"a1"}) {
		t.Fatalf("a first list or a rename dropped the rows: %v", ids)
	}
	failing.Store(true)
	h.beginFolderRoster("g1").observe([]FolderGramMember{{Terminal: "t1", Name: "enyo"}}, nil)
	if ids := snapIDs(d.GramState()); len(ids) != 0 {
		t.Fatalf("rows read under the previous members still show: %v", ids)
	}
	_ = d.GramRefresh(ctx)
	if s := d.GramState(); len(snapIDs(s)) != 0 || s.UnreadCount != 0 {
		t.Fatalf("a failed reload brought back the previous members' rows: %v (unread %d)", snapIDs(s), s.UnreadCount)
	}
	failing.Store(false)
	if err := d.GramRefresh(ctx); err != nil {
		t.Fatal(err)
	}
	if ids := snapIDs(d.GramState()); !slices.Equal(ids, []string{"a1"}) {
		t.Fatalf("the reload under the new members: %v", ids)
	}
}

// folderRoster answers a folder share's guest agent.list with its members.
type folderRoster struct {
	mu      sync.Mutex
	members []herdrapi.AgentInfo
}

func (r *folderRoster) set(members ...herdrapi.AgentInfo) {
	r.mu.Lock()
	r.members = members
	r.mu.Unlock()
}

func (r *folderRoster) Call(_ context.Context, method string, _, result any) error {
	if method != "agent.list" {
		return errors.New("unexpected " + method)
	}
	r.mu.Lock()
	b, _ := json.Marshal(map[string]any{"type": "agent_list", "agents": r.members, "folder": map[string]any{"id": "f1", "name": "Studio"}})
	r.mu.Unlock()
	return json.Unmarshal(b, result)
}

func (r *folderRoster) OpenStream(context.Context, string, any) (engine.Stream, error) {
	return nil, errors.New("no streams")
}

func (r *folderRoster) Done() <-chan struct{} { return nil }

// A saved folder share that is not the active connection has no roster poll:
// its Gram's refresh reads the members anew, so one that left takes its rows
// with it even when the Gram list then fails.
func TestInactiveFolderGrantRefreshRetiresADepartedMember(t *testing.T) {
	g := fakeherdr.NewGram("store-1")
	g.Add(agentMsg("a1", "from beta", true), nil)
	var failing atomic.Bool
	g.Fail = func(method string, _ json.RawMessage) *fakeherdr.APIError {
		if method == "gram.list" && failing.Load() {
			return &fakeherdr.APIError{Code: "unavailable", Message: "relay down"}
		}
		return nil
	}
	d := gramDeskFor(t, g)
	ctx := context.Background()
	if err := d.GramRefresh(ctx); err != nil {
		t.Fatal(err)
	}
	alpha := herdrapi.AgentInfo{TerminalID: "t-alpha", Name: new("alpha")}
	beta := herdrapi.AgentInfo{TerminalID: "t-beta", Name: new("beta")}
	roster := &folderRoster{members: []herdrapi.AgentInfo{alpha, beta}}
	// The grant's Gram is d's (gramRetireScope reads h.links); its agent
	// list is the folder's.
	h := &guestGramHub{d: d, links: map[string]*link{"g1": gramLinkOf(d)}, grants: map[string]GuestGramGrant{"g1": {ID: "g1", Folder: true}},
		rosterSent: map[string]uint64{}, rosterApplied: map[string]uint64{}}
	folder := &link{grantID: "g1", guestClient: engine.New(roster)}
	folder.access.Store(&guest.Access{FolderID: "f1"})
	h.refreshFolderMembers(ctx, folder)
	if ids := snapIDs(d.GramState()); !slices.Equal(ids, []string{"a1"}) {
		t.Fatalf("the first members read dropped the rows: %v", ids)
	}
	roster.set(alpha)
	failing.Store(true)
	h.refreshFolderMembers(ctx, folder)
	_ = d.GramRefresh(ctx)
	if ids := snapIDs(d.GramState()); len(ids) != 0 {
		t.Fatalf("a departed member's rows still show after a refresh whose Gram list failed: %v", ids)
	}
	if got := h.grants["g1"].Members; !slices.Equal(got, []FolderGramMember{{Terminal: "t-alpha", Name: "alpha"}}) {
		t.Fatalf("recipients after beta left: %v", got)
	}
}

// A list asked before a folder share's members changed was authorized for
// the old set: its answer is dropped even when it arrives afterwards.
func TestFolderScopeChangeDropsAListAskedBefore(t *testing.T) {
	g := fakeherdr.NewGram("store-1")
	g.Add(agentMsg("a1", "from a member that leaves", true), nil)
	var hold, failing atomic.Bool
	asked, answer := make(chan struct{}, 1), make(chan struct{})
	g.Fail = func(method string, raw json.RawMessage) *fakeherdr.APIError {
		var p herdrapi.GramListParams
		if method != "gram.list" || json.Unmarshal(raw, &p) != nil || p.UnreadOnly {
			return nil
		}
		if hold.CompareAndSwap(true, false) {
			asked <- struct{}{}
			<-answer
			return nil
		}
		if failing.Load() {
			return &fakeherdr.APIError{Code: "unavailable", Message: "relay down"}
		}
		return nil
	}
	d := gramDeskFor(t, g)
	ctx := context.Background()
	if err := d.GramRefresh(ctx); err != nil {
		t.Fatal(err)
	}
	// A changed list, so the held answer carries rows (an unchanged one would
	// apply nothing either way).
	g.Add(agentMsg("a2", "also from the old members", true), nil)
	hold.Store(true)
	loaded := make(chan struct{})
	go func() {
		defer close(loaded)
		_ = d.GramRefresh(ctx)
	}()
	within(t, "the head list at the server", asked)
	failing.Store(true)
	d.gramRetireScope(gramLinkOf(d))
	close(answer)
	within(t, "the load to end", loaded)
	if ids := snapIDs(d.GramState()); len(ids) != 0 {
		t.Fatalf("an answer asked under the previous members was kept: %v", ids)
	}
}

func TestGramSavedCopies(t *testing.T) {
	g := fakeherdr.NewGram("store-1")
	g.Add(agentMsg("a1", "keep me", false), nil)
	d := gramDeskFor(t, g)
	_ = d.GramRefresh(context.Background())
	if err := d.GramSetSaved("a1", true); err != nil {
		t.Fatal(err)
	}
	if s := d.GramState(); !s.Messages[0].Saved || len(s.Saved) != 1 || s.Saved[0].Text != "keep me" {
		t.Fatalf("%+v", s)
	}
	if err := d.GramSetSaved("a1", false); err != nil || len(d.GramSaved()) != 0 {
		t.Fatalf("unsave: %v %v", err, d.GramSaved())
	}
}

// heldRefresh holds a desk's queued Gram refresh, which has its answer (it
// expires a saved copy's file), before it writes it, until release.
type heldRefresh struct {
	release func()
	// serve stops the server holding head lists.
	serve func()
	// disconnected is set once Disconnect returned; late reports a head load
	// after that.
	disconnected, late *atomic.Bool
}

// within waits for c, failing the test after 10 s.
func within(t *testing.T, what string, c <-chan struct{}) {
	t.Helper()
	select {
	case <-c:
	case <-time.After(10 * time.Second):
		t.Fatalf("timed out waiting for %s", what)
	}
}

// gramDeskWithHeldRefresh connects a desk whose saved copy of a1 has a file,
// queues a refresh behind a load (it runs on whatever its connection does),
// and holds it where its answer would expire that file.
func gramDeskWithHeldRefresh(t *testing.T) (*Desk, heldRefresh) {
	t.Helper()
	g := fakeherdr.NewGram("store-1")
	report := agentMsg("a1", "the report", false)
	report.File = &herdrapi.GramFileInfo{Name: "report.pdf", Mime: "application/pdf", Size: 3}
	g.Add(report, []byte("pdf"))
	// Every head list after the first waits at the server for its answer.
	asked, answer, ended := make(chan struct{}, 4), make(chan struct{}, 4), make(chan struct{})
	var heads atomic.Int32
	g.Fail = func(method string, raw json.RawMessage) *fakeherdr.APIError {
		var p herdrapi.GramListParams
		if method != "gram.list" || json.Unmarshal(raw, &p) != nil || p.UnreadOnly || heads.Add(1) == 1 {
			return nil
		}
		asked <- struct{}{}
		select {
		case <-answer:
		case <-ended:
		}
		return nil
	}
	d := gramDeskFor(t, g)
	// Once armed, a head load waits before expiring saved copies' files.
	var armed atomic.Bool
	held := heldRefresh{disconnected: new(atomic.Bool), late: new(atomic.Bool)}
	atExpiry, expire := make(chan struct{}, 1), make(chan struct{})
	d.gramListed = func() {
		if !armed.Load() {
			return
		}
		if held.disconnected.Load() {
			held.late.Store(true)
			return
		}
		select {
		case atExpiry <- struct{}{}:
		default:
		}
		<-expire
	}
	var once sync.Once
	held.release = func() { once.Do(func() { close(expire) }) }
	var served sync.Once
	held.serve = func() { served.Do(func() { close(ended) }) }
	t.Cleanup(func() { held.release(); held.serve() })
	ctx := context.Background()
	if err := d.GramRefresh(ctx); err != nil {
		t.Fatal(err)
	}
	if err := d.GramSetSaved("a1", true); err != nil {
		t.Fatal(err)
	}

	// A refresh tapped while a load runs is queued, and runs once it ends.
	loaded := make(chan struct{})
	go func() {
		defer close(loaded)
		_ = d.GramRefresh(ctx)
	}()
	within(t, "the load's list at the server", asked)
	if err := d.GramRefresh(ctx); err != nil {
		t.Fatal(err)
	}
	if s := d.GramState(); s.Status != "Refreshing…" {
		t.Fatalf("a refresh during a load: status %q, want it queued", s.Status)
	}
	answer <- struct{}{}
	within(t, "the load to end", loaded)
	within(t, "the queued refresh's list at the server", asked)
	// Its answer expires the saved copy's file.
	g.Update("a1", func(m *herdrapi.GramMessageInfo) { m.ExpiredFile, m.File = m.File, nil })
	armed.Store(true)
	answer <- struct{}{}
	within(t, "the queued refresh to reach the saved copies", atExpiry)
	return d, held
}

// disconnectAsync runs Disconnect; the channel closes as it returns.
func disconnectAsync(d *Desk, held heldRefresh) <-chan struct{} {
	returned := make(chan struct{})
	go func() {
		defer close(returned)
		d.Disconnect()
		held.disconnected.Store(true)
	}()
	return returned
}

// #540: a Gram refresh of the connection, still running as the desk
// disconnects, holds Disconnect until it ends, so its write (a saved copy's
// file expiring) never lands after Disconnect returns, where a test's TempDir
// cleanup met it.
func TestDisconnectWaitsForTheConnectionsGramRefresh(t *testing.T) {
	d, held := gramDeskWithHeldRefresh(t)
	returned := disconnectAsync(d, held)
	select {
	case <-returned:
		t.Fatal("Disconnect returned while a refresh of its connection had yet to write the saved copies")
	case <-time.After(500 * time.Millisecond):
	}
	held.release()
	within(t, "Disconnect to return once the refresh ended", returned)
	saved := d.GramSaved()
	if len(saved) != 1 || saved[0].File != nil || saved[0].ExpiredFile == nil {
		t.Fatalf("the refresh's write did not land before Disconnect returned: %+v", saved)
	}
	if held.late.Load() {
		t.Fatal("a head load ran after Disconnect returned")
	}
}

// #547 review: a connection made while Disconnect waits for the old one's
// work keeps what it claimed: its Gram, its download cache (the owner marker)
// and its connected state, which an idle published after the wait would
// clear.
func TestDisconnectWaitingKeepsAReconnectsGramCacheAndState(t *testing.T) {
	d, held := gramDeskWithHeldRefresh(t)
	m := activeMachine(t, d)
	returned := disconnectAsync(d, held)
	waitFor(t, "Disconnect to take the connection", func() bool { return d.State().Phase == "idle" })
	if err := d.Connect(m, ""); err != nil {
		t.Fatal(err)
	}
	// Listed by the new connection: a cached board shows unlisted.
	waitFor(t, "the reconnect", func() bool {
		b := d.Board()
		return d.State().Phase == "connected" && b != nil && b.ListedAt != ""
	})
	select {
	case <-returned:
		t.Fatal("Disconnect returned before the reconnect: the old refresh no longer held it")
	default:
	}
	held.release()
	within(t, "Disconnect to return once the refresh ended", returned)
	if s := d.State(); s.Phase != "connected" {
		t.Fatalf("the reconnected desk shows %q after the old Disconnect returned", s.Phase)
	}
	if owner, err := os.ReadFile(d.gramOwnerPath()); err != nil || string(owner) != machineID(m) {
		t.Fatalf("the reconnect's download cache owner: %q, %v; want %q", owner, err, machineID(m))
	}
	if d.Board() == nil {
		t.Fatal("the reconnected desk lost its board")
	}
	held.serve()
	if err := d.GramRefresh(context.Background()); err != nil {
		t.Fatalf("the reconnected desk's Gram: %v", err)
	}
	if s := d.GramState(); s.Phase != "loaded" || !slices.Equal(snapIDs(s), []string{"a1"}) {
		t.Fatalf("the reconnected desk's Gram after a refresh: phase %q, %v", s.Phase, snapIDs(s))
	}
}

// #547 review: a connection's Gram and download cache claim go in with its
// link, in one d.mu section. A Disconnect right after the link went in (here
// as Connect shows the machine's cached board, which it does once d.mu is
// free) takes them out too: no Gram is left for the closed link.
func TestDisconnectRacingConnectLeavesNoGramForTheClosedLink(t *testing.T) {
	d := gramDeskFor(t, fakeherdr.NewGram("store-1"))
	m := activeMachine(t, d)
	waitFor(t, "the machine's board in the cache", func() bool { return d.boards.load(machineID(m), m.Session) != nil })
	d.Disconnect()
	var once sync.Once
	d.mu.Lock()
	d.onBoard = func(BoardUpdate) { once.Do(d.Disconnect) }
	d.mu.Unlock()
	if err := d.Connect(m, ""); err != nil {
		t.Fatal(err)
	}
	if s := d.State(); s.Phase != "idle" {
		t.Fatalf("the desk shows %q after the Disconnect", s.Phase)
	}
	if l, err := d.gramLink(); err == nil {
		t.Fatalf("Gram is left on the closed link %q (phase %q)", l.id, d.GramState().Phase)
	}
	if owner, err := os.ReadFile(d.gramOwnerPath()); err == nil {
		t.Fatalf("the download cache is left claimed by the closed link's machine %q", owner)
	}
}

// Owner bug 2026-11-12 (herdr-app 462142): Gram's agents were only the ones
// that had written in the loaded page. Every agent herdr would deliver a
// gram.post to is offered after them, once each, by its routing name.
func TestGramOffersEveryAgentHerdrDeliversTo(t *testing.T) {
	g := fakeherdr.NewGram("store-1")
	g.Add(agentMsg("a1", "done", false), nil)
	d := gramRosterDesk(t, g, false, []any{
		map[string]any{"pane_id": "w1:p1", "agent_status": "working", "name": "vetrina"},
		map[string]any{"pane_id": "w1:p2", "agent_status": "idle", "name": "docs"},
		map[string]any{"pane_id": "w1:p3", "agent_status": "idle"},
		map[string]any{"pane_id": "w1:p4", "agent_status": "idle", "name": "old", "archived": map[string]any{"at": "2026-11-01T10:00:00Z", "by": "owner"}},
		map[string]any{"pane_id": "studio/w1:p1", "agent_status": "idle", "name": "studio/docs", "machine_id": "studio", "machine_label": "mac-studio", "reachability": "reachable"},
		map[string]any{"pane_id": "pi/w1:p1", "agent_status": "idle", "name": "pi/scout", "machine_id": "pi", "reachability": "degraded"},
	})
	ctx := context.Background()
	gramAgentsBecome(t, d, []GramAgent{
		{From: "vetrina", Name: "vetrina", Machine: "127.0.0.1"},
		{From: "docs", Name: "docs", Machine: "127.0.0.1"},
		{From: "studio/docs", Name: "docs", Machine: "mac-studio"},
	})
	// An agent that never wrote is reached by its routing name. Gram's own
	// polls run alongside, so the post is looked for among the calls.
	for _, to := range []string{"docs", "studio/docs"} {
		if err := d.GramPost(ctx, "hello", []string{to}, nil, "", ""); err != nil {
			t.Fatal(err)
		}
		var p herdrapi.GramPostParams
		calls := g.Calls()
		for i := len(calls) - 1; i >= 0; i-- {
			if calls[i].Method == "gram.post" {
				_ = json.Unmarshal(calls[i].Params, &p)
				break
			}
		}
		if p.To == nil || *p.To != to {
			t.Fatalf("post to %s: last gram.post %+v", to, p)
		}
	}
}

// herdr #403: a herdr advertising capabilities.gram_reachable marks each
// federated agent whether its machine's Gram relay is allowed; one marked
// false is not offered, even when it wrote before (its message stays).
// Without the capability every reachable one is, as before (herdr refuses a
// post it can't relay).
func TestGramLeavesOutFederatedAgentsHerdrCannotRelayTo(t *testing.T) {
	roster := []any{
		map[string]any{"pane_id": "w1:p1", "agent_status": "idle", "name": "docs"},
		map[string]any{"pane_id": "studio/w1:p1", "agent_status": "idle", "name": "studio/docs", "machine_id": "studio", "machine_label": "mac-studio", "reachability": "reachable", "gram_reachable": true},
		map[string]any{"pane_id": "lab/w1:p1", "agent_status": "idle", "name": "lab/scout", "machine_id": "lab", "reachability": "reachable", "gram_reachable": false},
	}
	local := GramAgent{From: "docs", Name: "docs", Machine: "127.0.0.1"}
	studio := GramAgent{From: "studio/docs", Name: "docs", Machine: "mac-studio"}
	lab := GramAgent{From: "lab/scout", Name: "scout", Machine: "lab"}
	for _, c := range []struct {
		capability bool
		want       []GramAgent
	}{{true, []GramAgent{local, studio}}, {false, []GramAgent{lab, local, studio}}} {
		g := fakeherdr.NewGram("store-1")
		m := agentMsg("l1", "from the lab", false)
		m.From = "lab/scout"
		g.Add(m, nil)
		d := gramRosterDesk(t, g, c.capability, roster)
		gramAgentsBecome(t, d, c.want)
		if ids := snapIDs(d.GramState()); !slices.Equal(ids, []string{"l1"}) {
			t.Errorf("capability %v: messages %v, want the lab's kept", c.capability, ids)
		}
	}
}

// gramRosterDesk is a desk on a fake herdr serving g and agents, whose ping
// advertises capabilities.gram_reachable when gramReachable, with Gram loaded.
func gramRosterDesk(t *testing.T, g *fakeherdr.Gram, gramReachable bool, agents []any) *Desk {
	t.Helper()
	d, _ := federatedDesk(t, func(s *fakeherdr.Server) {
		inner := s.Handle
		s.Handle = func(method string, params json.RawMessage) (any, *fakeherdr.APIError) {
			if res, err, ok := g.Handle(method, params); ok {
				return res, err
			}
			switch method {
			case "agent.list":
				return map[string]any{"type": "agent_list", "agents": agents}, nil
			case "ping":
				res, err := inner(method, params)
				if pong, ok := res.(map[string]any); ok && gramReachable {
					pong["capabilities"].(map[string]bool)["gram_reachable"] = true
				}
				return res, err
			}
			return inner(method, params)
		}
		s.Duplex = g.Duplex
	})
	d.cacheDir = t.TempDir()
	if err := d.GramRefresh(context.Background()); err != nil {
		t.Fatal(err)
	}
	return d
}

// gramAgentsBecome waits for Gram to offer want.
func gramAgentsBecome(t *testing.T, d *Desk, want []GramAgent) {
	t.Helper()
	var got []GramAgent
	for deadline := time.Now().Add(5 * time.Second); time.Now().Before(deadline); time.Sleep(20 * time.Millisecond) {
		if got = d.GramState().Agents; slices.Equal(got, want) {
			return
		}
	}
	t.Fatalf("agents %+v, want %+v", got, want)
}

func TestGramSenderAvatarFallsBackToTheInitialTile(t *testing.T) {
	d := newDesk(t.TempDir())
	f := d.GramSenderAvatar("8195/w1:p2/scout")
	if f.Avatar.Kind != "initial" || f.Initial != "S" {
		t.Fatalf("%+v", f)
	}
}

// A sender that names a roster agent takes that row's initial and tint (its display name), so
// the agent has one face in the roster and in Gram.
func TestGramSenderAvatarTakesTheRosterRowsInitialAndTint(t *testing.T) {
	d := newDesk(t.TempDir())
	name, id, label := "8195/scout", "8195", "Studio"
	d.link = &link{agents: []herdrapi.AgentInfo{{PaneID: "p2", Name: &name, MachineID: &id, MachineLabel: &label}}}
	f := d.GramSenderAvatar("8195/scout")
	if f.Initial != herdr.Initial("Studio/scout") || f.Tint != herdr.TintIndex("Studio/scout") {
		t.Fatalf("%+v, want the row's face for Studio/scout", f)
	}
}

// bigPicture is a picture larger than a chip's thumbnail, and it as a data: URL.
func bigPicture(t *testing.T) (path, url string) {
	t.Helper()
	var buf bytes.Buffer
	if err := png.Encode(&buf, image.NewGray(image.Rect(0, 0, 800, 600))); err != nil {
		t.Fatal(err)
	}
	path = filepath.Join(t.TempDir(), "shot.png")
	if err := os.WriteFile(path, buf.Bytes(), 0o600); err != nil {
		t.Fatal(err)
	}
	return path, "data:image/png;base64," + base64.StdEncoding.EncodeToString(buf.Bytes())
}

// #1205: an attached picture opens in full, not as its 160 px thumbnail, and
// only while it is attached.
func TestGramStagedImageIsTheAttachedPictureInFull(t *testing.T) {
	d := gramDeskFor(t, fakeherdr.NewGram("store-1"))
	ctx := context.Background()
	if err := d.GramRefresh(ctx); err != nil {
		t.Fatal(err)
	}
	path, want := bigPicture(t)
	if _, err := d.GramStagedImage(path); err == nil {
		t.Fatal("read a picture that is not attached")
	}
	d.openDialog = func(context.Context) ([]string, error) { return []string{path}, nil }
	if _, err := d.GramPickFiles(ctx); err != nil {
		t.Fatal(err)
	}
	if got, err := d.GramStagedImage(path); err != nil || got != want {
		t.Fatalf("%d bytes, %v; want the picture's %d", len(got), err, len(want))
	}
	// #1424: the file as it is now counts, not its size when it was attached.
	if err := os.Truncate(path, attachmentThumbMaxFileSize+1); err != nil {
		t.Fatal(err)
	}
	if got, err := d.GramStagedImage(path); err == nil || !strings.Contains(err.Error(), "too large to show") {
		t.Fatalf("a picture that grew past the limit: %d bytes, %v", len(got), err)
	}
	if err := d.GramCancelAttachment(path); err != nil {
		t.Fatal(err)
	}
	if _, err := d.GramStagedImage(path); err == nil {
		t.Fatal("read a picture that was removed")
	}
}

// #44: a file changed on disk after its upload finished is not taken for
// the posted attachment: Open shows what herdr holds.
func TestGramOpenShowsThePostedBytesNotTheFilesLaterContents(t *testing.T) {
	g := fakeherdr.NewGram("store-1")
	d := gramDeskFor(t, g)
	ctx := context.Background()
	if err := d.GramRefresh(ctx); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "plan.txt")
	if err := os.WriteFile(path, []byte("original"), 0o600); err != nil {
		t.Fatal(err)
	}
	d.openDialog = func(context.Context) ([]string, error) { return []string{path}, nil }
	if _, err := d.GramPickFiles(ctx); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "the upload", func() bool {
		a := d.GramState().Attachments
		return len(a) == 1 && a[0].State == "uploaded"
	})
	if err := os.WriteFile(path, []byte("modified"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := d.GramPost(ctx, "", nil, []string{path}, "", ""); err != nil {
		t.Fatal(err)
	}
	msgs := g.Messages()
	if len(msgs) != 1 || msgs[0].File == nil {
		t.Fatalf("posted %+v", msgs)
	}
	var opened string
	d.openPath = func(p string) error { opened = p; return nil }
	if err := d.GramOpenFile(ctx, msgs[0].ID); err != nil {
		t.Fatal(err)
	}
	if got, _ := os.ReadFile(opened); string(got) != "original" {
		t.Fatalf("opened %q, but herdr holds %q", got, "original")
	}
}

// Mark all read whose unread list fails is not a success: with nothing held
// it cannot mark the unread the badge counts, so the badge stays and the
// banner says some may still be unread.
func TestGramMarkAllReadReportsAnIncompleteList(t *testing.T) {
	g := fakeherdr.NewGram("store-1")
	g.Add(agentMsg("a1", "older", true), nil)
	var listFails atomic.Bool
	g.Fail = func(method string, params json.RawMessage) *fakeherdr.APIError {
		if method == "gram.list" && listFails.Load() {
			return &fakeherdr.APIError{Code: "internal", Message: "list failed"}
		}
		return nil
	}
	d := gramDeskFor(t, g)
	ctx := context.Background()
	l, err := d.gramLink()
	if err != nil {
		t.Fatal(err)
	}
	d.gramBadge(ctx, l)
	if s := d.GramState(); s.UnreadCount != 1 {
		t.Fatalf("badge before: %d", s.UnreadCount)
	}
	listFails.Store(true)
	if err := d.GramMarkAllRead(ctx); err != nil {
		t.Fatal(err)
	}
	if s := d.GramState(); s.UnreadCount != 1 || !strings.Contains(s.Status, "Some may still be unread") {
		t.Fatalf("an unlisted unread message was reported read: badge %d, status %q", s.UnreadCount, s.Status)
	}
}

// #380: a sender whose agent is gone, archived or on a machine that is away
// keeps its message, but herdr would refuse a post to it, so it is not
// offered. The senders that remain come first, by their agent's name.
func TestGramOffersOnlySendersThatStillExist(t *testing.T) {
	g := fakeherdr.NewGram("store-1")
	for i, from := range []string{"lab/w2:p3/scout", "kept", "away/pilot", "old", "gone"} {
		m := agentMsg(fmt.Sprintf("m%d", i), "hello", false)
		m.From = from
		g.Add(m, nil)
	}
	d := gramRosterDesk(t, g, true, []any{
		map[string]any{"pane_id": "w1:p1", "agent_status": "idle", "name": "quiet"},
		map[string]any{"pane_id": "w1:p2", "agent_status": "idle", "name": "kept"},
		map[string]any{"pane_id": "w1:p3", "agent_status": "idle", "name": "old", "archived": map[string]any{"at": "2026-01-01T00:00:00Z", "by": "api"}},
		map[string]any{"pane_id": "lab/w2:p3", "agent_status": "idle", "name": "lab/scout", "machine_id": "lab", "reachability": "reachable", "gram_reachable": true},
		map[string]any{"pane_id": "away/w1:p1", "agent_status": "idle", "name": "away/pilot", "machine_id": "away", "reachability": "degraded", "gram_reachable": true},
	})
	local := d.GramState().LocalMachine
	gramAgentsBecome(t, d, []GramAgent{
		{From: "kept", Name: "kept", Machine: local},
		{From: "lab/scout", Name: "scout", Machine: "lab"},
		{From: "quiet", Name: "quiet", Machine: local},
	})
	if s := d.GramState(); len(s.Messages) != 5 {
		t.Fatalf("messages %v, want all five kept", snapIDs(s))
	}
}

// Review P3 on #197: when a past sender stops being offered (its machine's
// Gram relay is turned off), the agent list is published again without it.
func TestGramRepublishesWhenASendersEligibilityChanges(t *testing.T) {
	lab := func(reachable bool) []any {
		return []any{map[string]any{"pane_id": "lab/w1:p1", "agent_status": "idle", "name": "lab/scout", "machine_id": "lab", "reachability": "reachable", "gram_reachable": reachable}}
	}
	g := fakeherdr.NewGram("store-1")
	m := agentMsg("l1", "from the lab", false)
	m.From = "lab/scout"
	g.Add(m, nil)
	d := gramRosterDesk(t, g, true, lab(true))
	gramAgentsBecome(t, d, []GramAgent{{From: "lab/scout", Name: "scout", Machine: "lab"}})
	var published []GramAgent
	d.gram.mu.Lock()
	d.gram.onPublish = func(s GramSnapshot) { published = s.Agents }
	l := d.gram.link
	d.gram.mu.Unlock()
	var roster []herdrapi.AgentInfo
	raw, _ := json.Marshal(lab(false))
	if err := json.Unmarshal(raw, &roster); err != nil {
		t.Fatal(err)
	}
	d.gramRoster(l, roster, &herdrapi.ServerCapabilities{GramReachable: true}, false)
	d.gram.mu.Lock()
	got := published
	d.gram.onPublish = nil
	d.gram.mu.Unlock()
	if got == nil || len(got) != 0 {
		t.Fatalf("published agents %+v, want a publish with none", got)
	}
}

func TestGramHeadSeqIncrementsOnHeadLoadsOnly(t *testing.T) {
	g := fakeherdr.NewGram("store-1")
	g.Add(agentMsg("a1", "first", true), nil)
	d := gramDeskFor(t, g)
	ctx := context.Background()

	l, err := d.gramLink()
	if err != nil {
		t.Fatal(err)
	}
	before := d.GramState().HeadSeq

	// Badge-only poll updates UnreadCount without incrementing HeadSeq.
	d.gramBadge(ctx, l)
	if s := d.GramState(); s.UnreadCount != 1 || s.HeadSeq != before {
		t.Fatalf("after badge poll: unread=%d headSeq=%d, want unread=1 headSeq=%d", s.UnreadCount, s.HeadSeq, before)
	}

	// Head load (changed) increments HeadSeq.
	if err := d.GramRefresh(ctx); err != nil {
		t.Fatal(err)
	}
	afterChanged := d.GramState().HeadSeq
	if afterChanged != before+1 {
		t.Fatalf("after changed head load: headSeq=%d, want %d", afterChanged, before+1)
	}

	// Unchanged head load also increments HeadSeq.
	if err := d.GramRefresh(ctx); err != nil {
		t.Fatal(err)
	}
	afterUnchanged := d.GramState().HeadSeq
	if afterUnchanged != afterChanged+1 {
		t.Fatalf("after unchanged head load: headSeq=%d, want %d", afterUnchanged, afterChanged+1)
	}

	// Failed head load also increments HeadSeq so opening settles on failed cached refreshes.
	g.Fail = func(method string, _ json.RawMessage) *fakeherdr.APIError {
		if method == "gram.list" {
			return &fakeherdr.APIError{Code: "internal", Message: "boom"}
		}
		return nil
	}
	if err := d.GramRefresh(ctx); err != nil {
		t.Fatal(err)
	}
	if s := d.GramState(); s.HeadSeq != afterUnchanged+1 {
		t.Fatalf("after failed head load: headSeq=%d, want %d", s.HeadSeq, afterUnchanged+1)
	}
}

func gramReplyDesk(t *testing.T, g *fakeherdr.Gram, gramReply bool) *Desk {
	t.Helper()
	d, _ := federatedDesk(t, func(s *fakeherdr.Server) {
		inner := s.Handle
		s.Handle = func(method string, params json.RawMessage) (any, *fakeherdr.APIError) {
			if res, err, ok := g.Handle(method, params); ok {
				return res, err
			}
			if method == "ping" {
				res, err := inner(method, params)
				if pong, ok := res.(map[string]any); ok && gramReply {
					pong["capabilities"].(map[string]bool)["gram_reply"] = true
				}
				return res, err
			}
			return inner(method, params)
		}
		s.Duplex = g.Duplex
	})
	d.cacheDir = t.TempDir()
	t.Cleanup(d.Disconnect)
	if err := d.GramRefresh(context.Background()); err != nil {
		t.Fatal(err)
	}
	return d
}

func TestGramReplyCapabilityGatingAndWireFields(t *testing.T) {
	ctx := context.Background()

	// Newer daemon advertising capabilities.gram_reply sends reply_to and surfaces
	// replyPreview, replyTarget, and notification on GramSnapshot.
	g := fakeherdr.NewGram("store-reply")
	g.Add(agentMsg("a1", "ready to deploy?", true), nil)
	g.SetExtras("a1", herdrapi.GramMessageExtras{ReplyTarget: "vetrina"})
	g.OnPostExtra = func(m herdrapi.GramMessageInfo, replyTo *string) herdrapi.GramMessageExtras {
		ex := herdrapi.GramMessageExtras{
			Notification: &herdrapi.GramNotification{Status: "pending", Target: "vetrina", UpdatedUnixMs: 2001},
		}
		if replyTo != nil && *replyTo != "" {
			ex.ReplyTo = *replyTo
			ex.ReplyPreview = &herdrapi.GramReplyPreview{ID: *replyTo, From: "vetrina", TextExcerpt: "ready to deploy?", HasFile: false}
		}
		return ex
	}
	d := gramReplyDesk(t, g, true)
	waitFor(t, "gramReplySupported", func() bool { return d.GramState().GramReplySupported })
	if s := d.GramState(); len(s.Messages) != 1 || s.Messages[0].ReplyTarget != "vetrina" {
		t.Fatalf("expected replyTarget vetrina, got %+v", s.Messages)
	}
	if err := d.GramPost(ctx, "go ahead", nil, nil, "a1", "r1"); err != nil {
		t.Fatal(err)
	}
	calls := g.Calls()
	var postObj map[string]any
	for i := len(calls) - 1; i >= 0; i-- {
		if calls[i].Method == "gram.post" {
			_ = json.Unmarshal(calls[i].Params, &postObj)
			break
		}
	}
	if postObj["reply_to"] != "a1" {
		t.Fatalf("expected reply_to=a1 on wire, got %+v", postObj)
	}
	s := d.GramState()
	if len(s.Messages) != 2 || s.Messages[0].ReplyTo != "a1" || s.Messages[0].ReplyPreview == nil ||
		s.Messages[0].ReplyPreview.From != "vetrina" || s.Messages[0].Notification == nil ||
		s.Messages[0].Notification.Status != "pending" {
		t.Fatalf("unexpected pending reply row: %+v", s.Messages[0])
	}

	// Older daemon without capabilities.gram_reply reports GramReplySupported=false
	// and never sends reply_to on the wire.
	legacy := fakeherdr.NewGram("store-legacy")
	legacy.Add(agentMsg("a1", "hello", true), nil)
	dOld := gramReplyDesk(t, legacy, false)
	if dOld.GramState().GramReplySupported {
		t.Fatal("legacy daemon should report GramReplySupported=false")
	}
	if err := dOld.GramPost(ctx, "hi", nil, nil, "a1", "r1"); err != nil {
		t.Fatal(err)
	}
	var oldPost map[string]any
	for _, c := range legacy.Calls() {
		if c.Method == "gram.post" {
			_ = json.Unmarshal(c.Params, &oldPost)
		}
	}
	if _, hasReply := oldPost["reply_to"]; hasReply {
		t.Fatalf("legacy daemon must not receive reply_to, got %+v", oldPost)
	}
}

// A message whose replies herdr refuses says so to the page; one without the
// field (every message of an older herdr) stays replyable.
func TestGramRefusedReplyReachesThePage(t *testing.T) {
	g := fakeherdr.NewGram("store-refused")
	g.Add(agentMsg("local", "from here", true), nil)
	g.Add(agentMsg("relayed", "from another machine", true), nil)
	allowed := false
	g.SetExtras("relayed", herdrapi.GramMessageExtras{ReplyAllowed: &allowed})
	d := gramReplyDesk(t, g, true)
	refused := map[string]bool{}
	for _, m := range d.GramState().Messages {
		refused[m.ID] = m.ReplyRefused
	}
	if want := map[string]bool{"local": false, "relayed": true}; !maps.Equal(refused, want) {
		t.Fatalf("replyRefused by message = %v, want %v", refused, want)
	}
}

func TestGramPendingNotificationPollsQuicklyToCompletion(t *testing.T) {
	origVisible, origPending := gramPollVisible, gramPollPendingNotification
	gramPollVisible = 10 * time.Second
	gramPollPendingNotification = 25 * time.Millisecond
	t.Cleanup(func() {
		gramPollVisible = origVisible
		gramPollPendingNotification = origPending
	})

	g := fakeherdr.NewGram("store-pending")
	g.Add(agentMsg("a1", "ping?", false), nil)
	g.OnPostExtra = func(m herdrapi.GramMessageInfo, replyTo *string) herdrapi.GramMessageExtras {
		return herdrapi.GramMessageExtras{
			ReplyTo:      *replyTo,
			Notification: &herdrapi.GramNotification{Status: "pending", Target: "vetrina", UpdatedUnixMs: 1000},
		}
	}
	d := gramReplyDesk(t, g, true)
	waitFor(t, "gramReplySupported", func() bool { return d.GramState().GramReplySupported })
	d.GramSetVisible(true)
	t.Cleanup(func() { d.GramSetVisible(false) })

	if err := d.GramPost(context.Background(), "pong", nil, nil, "a1", "r1"); err != nil {
		t.Fatal(err)
	}
	postedID := d.GramState().Messages[0].ID
	// Flip daemon notification state from pending -> delivered_inbox asynchronously.
	go func() {
		time.Sleep(40 * time.Millisecond)
		g.SetExtras(postedID, herdrapi.GramMessageExtras{
			ReplyTo: "a1",
			Notification: &herdrapi.GramNotification{
				Status:        "delivered_inbox",
				Target:        "vetrina",
				Via:           "inbox",
				UpdatedUnixMs: 2000,
			},
		})
	}()

	waitFor(t, "notification delivered_inbox", func() bool {
		for _, m := range d.GramState().Messages {
			if m.ID == postedID && m.Notification != nil && m.Notification.Status == "delivered_inbox" {
				return true
			}
		}
		return false
	})
}

func TestGramMultiAttachmentReplyStaysOnReplyRouteWithoutDuplicateNotify(t *testing.T) {
	ctx := context.Background()
	g := fakeherdr.NewGram("store-multi-reply")
	g.Add(agentMsg("a1", "send both logs", false), nil)
	d := gramReplyDesk(t, g, true)
	waitFor(t, "gramReplySupported", func() bool { return d.GramState().GramReplySupported })

	dir := t.TempDir()
	f1 := filepath.Join(dir, "one.txt")
	f2 := filepath.Join(dir, "two.txt")
	if err := os.WriteFile(f1, []byte("first file"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(f2, []byte("second file"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := d.GramPost(ctx, "here they are", nil, []string{f1, f2}, "a1", "r1"); err != nil {
		t.Fatal(err)
	}

	var posts []map[string]any
	for _, c := range g.Calls() {
		if c.Method == "gram.post" {
			var obj map[string]any
			if err := json.Unmarshal(c.Params, &obj); err != nil {
				t.Fatal(err)
			}
			posts = append(posts, obj)
		}
	}
	if len(posts) != 2 {
		t.Fatalf("expected 2 gram.post calls, got %d: %+v", len(posts), posts)
	}
	if posts[0]["reply_to"] != "a1" {
		t.Fatalf("first attachment post missing reply_to=a1: %+v", posts[0])
	}
	if _, hasNotify := posts[0]["notify"]; hasNotify {
		t.Fatalf("first attachment post should omit notify (default true), got %+v", posts[0])
	}
	if posts[1]["reply_to"] != "a1" {
		t.Fatalf("second attachment post leaked off reply route (missing reply_to=a1): %+v", posts[1])
	}
	if notify, ok := posts[1]["notify"].(bool); !ok || notify {
		t.Fatalf("second attachment post should set notify=false to avoid duplicate notify, got %+v", posts[1])
	}
}

func TestGramPendingNotificationWakeClearedOnLinkSwap(t *testing.T) {
	origVisible, origPending := gramPollVisible, gramPollPendingNotification
	gramPollVisible = 10 * time.Second
	gramPollPendingNotification = 40 * time.Millisecond
	t.Cleanup(func() {
		gramPollVisible = origVisible
		gramPollPendingNotification = origPending
	})

	g := fakeherdr.NewGram("store-swap")
	g.Add(agentMsg("a1", "ping?", false), nil)
	g.OnPostExtra = func(m herdrapi.GramMessageInfo, replyTo *string) herdrapi.GramMessageExtras {
		return herdrapi.GramMessageExtras{
			ReplyTo:      *replyTo,
			Notification: &herdrapi.GramNotification{Status: "pending", Target: "vetrina", UpdatedUnixMs: 1000},
		}
	}
	d := gramReplyDesk(t, g, true)
	waitFor(t, "gramReplySupported", func() bool { return d.GramState().GramReplySupported })
	d.GramSetVisible(true)
	t.Cleanup(func() { d.GramSetVisible(false) })

	if err := d.GramPost(context.Background(), "pong", nil, nil, "a1", "r1"); err != nil {
		t.Fatal(err)
	}
	// Swap the link (disconnect) immediately before the pending wakeup deadline fires.
	d.gramReset(nil, "")
	d.gram.mu.Lock()
	wakeAt := d.gram.pendingWakeAt
	d.gram.mu.Unlock()
	if !wakeAt.IsZero() {
		t.Fatalf("expected pendingWakeAt cleared on gramSwap, got %v", wakeAt)
	}
	// Wait past the old deadline; no stale wake should fire into g.wake.
	time.Sleep(80 * time.Millisecond)
	select {
	case <-d.gram.wake:
		t.Fatal("unexpected stale wakeup received after link swap")
	default:
	}
}

func TestGramPartialReplyRetryKeepsReplyRouteAndSuppressesDuplicateNotify(t *testing.T) {
	ctx := context.Background()
	g := fakeherdr.NewGram("store-partial-reply")
	g.Add(agentMsg("a1", "send both logs", false), nil)

	failSecond := true
	g.Fail = func(method string, params json.RawMessage) *fakeherdr.APIError {
		if method != "gram.post" || !failSecond {
			return nil
		}
		var obj struct {
			File *struct {
				Name string `json:"name"`
			} `json:"file"`
		}
		if err := json.Unmarshal(params, &obj); err == nil && obj.File != nil && obj.File.Name == "two.txt" {
			failSecond = false
			return &fakeherdr.APIError{Code: "internal", Message: "temporary failure"}
		}
		return nil
	}

	d := gramReplyDesk(t, g, true)
	waitFor(t, "gramReplySupported", func() bool { return d.GramState().GramReplySupported })

	dir := t.TempDir()
	f1 := filepath.Join(dir, "one.txt")
	f2 := filepath.Join(dir, "two.txt")
	if err := os.WriteFile(f1, []byte("first file"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(f2, []byte("second file"), 0o600); err != nil {
		t.Fatal(err)
	}

	// First send: file 1 succeeds (clearing caption via DraftPosted), file 2 fails and stays staged.
	if err := d.GramPost(ctx, "here they are", nil, []string{f1, f2}, "a1", "r1"); err == nil {
		t.Fatal("expected partial send error on second file")
	}
	st := d.GramState()
	if st.DraftPosted != 1 {
		t.Fatalf("expected DraftPosted=1 after first file succeeded, got %d", st.DraftPosted)
	}
	if len(st.Attachments) != 1 || st.Attachments[0].Path != f2 {
		t.Fatalf("expected only second file remaining staged, got %+v", st.Attachments)
	}

	// Retry remaining file with replyTo="a1" and same replyBatchID="r1": must send reply_to="a1" and notify=false.
	if err := d.GramPost(ctx, "", nil, []string{f2}, "a1", "r1"); err != nil {
		t.Fatalf("retry send failed: %v", err)
	}

	readPosts := func() []map[string]any {
		var posts []map[string]any
		for _, c := range g.Calls() {
			if c.Method == "gram.post" {
				var obj map[string]any
				if err := json.Unmarshal(c.Params, &obj); err != nil {
					t.Fatal(err)
				}
				posts = append(posts, obj)
			}
		}
		return posts
	}

	posts := readPosts()
	if len(posts) != 3 {
		t.Fatalf("expected 3 gram.post calls (f1 ok, f2 fail, f2 retry ok), got %d: %+v", len(posts), posts)
	}
	if posts[0]["reply_to"] != "a1" {
		t.Fatalf("first post missing reply_to=a1: %+v", posts[0])
	}
	if _, hasNotify := posts[0]["notify"]; hasNotify {
		t.Fatalf("first post should omit notify, got %+v", posts[0])
	}
	if posts[2]["reply_to"] != "a1" {
		t.Fatalf("retried second file lost reply_to=a1: %+v", posts[2])
	}
	if notify, ok := posts[2]["notify"].(bool); !ok || notify {
		t.Fatalf("retried second file must set notify=false, got %+v", posts[2])
	}

	// Also verify explicit @recipient + replyTo partial retry preserves BOTH to and reply_to
	// with notify=false, instead of dropping to and routing to the quoted sender (P1 #1).
	failSecond = true
	f3 := filepath.Join(dir, "one.txt")
	f4 := filepath.Join(dir, "two.txt")
	if err := d.GramPost(ctx, "for build", []string{"build"}, []string{f3, f4}, "a1", "r2"); err == nil {
		t.Fatal("expected partial send error on explicit-recipient batch")
	}
	if err := d.GramPost(ctx, "", []string{"build"}, []string{f4}, "a1", "r2"); err != nil {
		t.Fatalf("retry with explicit recipient failed: %v", err)
	}
	posts = readPosts()
	explicitFirst := posts[len(posts)-3]
	explicitRetry := posts[len(posts)-1]
	if explicitFirst["to"] != "build" || explicitFirst["reply_to"] != "a1" {
		t.Fatalf("explicit-recipient first post mismatch: %+v", explicitFirst)
	}
	if _, hasNotify := explicitFirst["notify"]; hasNotify {
		t.Fatalf("explicit-recipient first post should omit notify: %+v", explicitFirst)
	}
	if explicitRetry["to"] != "build" || explicitRetry["reply_to"] != "a1" {
		t.Fatalf("explicit-recipient retry dropped to or reply_to: %+v", explicitRetry)
	}
	if notify, ok := explicitRetry["notify"].(bool); !ok || notify {
		t.Fatalf("explicit-recipient retry must set notify=false: %+v", explicitRetry)
	}

	// Starting a brand-new reply batch (r3 -> r4) after partial failure on the SAME (build, a1)
	// must notify fresh synchronously without any separate detach RPC (P3 #1).
	failSecond = true
	if err := d.GramPost(ctx, "for build batch 3", []string{"build"}, []string{f3, f4}, "a1", "r3"); err == nil {
		t.Fatal("expected partial send error on batch r3")
	}
	if err := d.GramPost(ctx, "fresh reply", []string{"build"}, []string{f4}, "a1", "r4"); err != nil {
		t.Fatalf("fresh reply under r4 failed: %v", err)
	}
	posts = readPosts()
	freshReply := posts[len(posts)-1]
	if freshReply["to"] != "build" || freshReply["reply_to"] != "a1" {
		t.Fatalf("fresh reply under r4 mismatch: %+v", freshReply)
	}
	if _, hasNotify := freshReply["notify"]; hasNotify {
		t.Fatalf("fresh reply under new replyBatchID must not suppress notify: %+v", freshReply)
	}

	// New text sent with the file left over from the SAME reply batch must notify:
	// the agent was only told the first text.
	failSecond = true
	if err := d.GramPost(ctx, "for build batch 5", []string{"build"}, []string{f3, f4}, "a1", "r5"); err == nil {
		t.Fatal("expected partial send error on batch r5")
	}
	if err := d.GramPost(ctx, "one more thing", []string{"build"}, []string{f4}, "a1", "r5"); err != nil {
		t.Fatalf("resend with new text failed: %v", err)
	}
	posts = readPosts()
	newText := posts[len(posts)-1]
	if newText["text"] != "one more thing" || newText["to"] != "build" || newText["reply_to"] != "a1" {
		t.Fatalf("resend with new text mismatch: %+v", newText)
	}
	if _, hasNotify := newText["notify"]; hasNotify {
		t.Fatalf("resend with new text must not suppress notify: %+v", newText)
	}
}

func TestGramCancelReplyAfterFailedFileDoesNotResurrectReplyRoute(t *testing.T) {
	ctx := context.Background()
	g := fakeherdr.NewGram("store-cancel-reply")
	g.Add(agentMsg("a1", "send file", false), nil)

	failNext := true
	g.Fail = func(method string, params json.RawMessage) *fakeherdr.APIError {
		if method != "gram.post" || !failNext {
			return nil
		}
		failNext = false
		return &fakeherdr.APIError{Code: "internal", Message: "rejected before posting"}
	}

	d := gramReplyDesk(t, g, true)
	waitFor(t, "gramReplySupported", func() bool { return d.GramState().GramReplySupported })

	dir := t.TempDir()
	f1 := filepath.Join(dir, "only.txt")
	if err := os.WriteFile(f1, []byte("payload"), 0o600); err != nil {
		t.Fatal(err)
	}

	// P1 #2: 1-file reply fails before any file posts -> user cancels reply -> sends without replyTo.
	if err := d.GramPost(ctx, "", nil, []string{f1}, "a1", "r1"); err == nil {
		t.Fatal("expected initial post rejection")
	}
	if err := d.GramPost(ctx, "", nil, []string{f1}, "", ""); err != nil {
		t.Fatalf("send after cancel reply failed: %v", err)
	}

	// Also verify 2-file partial failure followed by Cancel reply does NOT resurrect reply_to.
	f2 := filepath.Join(dir, "first.txt")
	f3 := filepath.Join(dir, "second.txt")
	if err := os.WriteFile(f2, []byte("first"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(f3, []byte("second"), 0o600); err != nil {
		t.Fatal(err)
	}
	failSecond := true
	g.Fail = func(method string, params json.RawMessage) *fakeherdr.APIError {
		if method != "gram.post" || !failSecond {
			return nil
		}
		var obj struct {
			File *struct {
				Name string `json:"name"`
			} `json:"file"`
		}
		if err := json.Unmarshal(params, &obj); err == nil && obj.File != nil && obj.File.Name == "second.txt" {
			failSecond = false
			return &fakeherdr.APIError{Code: "internal", Message: "second failed"}
		}
		return nil
	}
	if err := d.GramPost(ctx, "hi", nil, []string{f2, f3}, "a1", "r2"); err == nil {
		t.Fatal("expected partial failure on second.txt")
	}
	if err := d.GramPost(ctx, "", nil, []string{f3}, "", ""); err != nil {
		t.Fatalf("send after cancelling partial reply failed: %v", err)
	}

	var posts []map[string]any
	for _, c := range g.Calls() {
		if c.Method == "gram.post" {
			var obj map[string]any
			if err := json.Unmarshal(c.Params, &obj); err != nil {
				t.Fatal(err)
			}
			posts = append(posts, obj)
		}
	}
	// posts: [0]=f1 fail, [1]=f1 after cancel, [2]=f2 ok, [3]=f3 fail, [4]=f3 after cancel.
	if len(posts) != 5 {
		t.Fatalf("expected 5 gram.post calls, got %d: %+v", len(posts), posts)
	}
	for _, idx := range []int{1, 4} {
		if _, hasReply := posts[idx]["reply_to"]; hasReply {
			t.Fatalf("post[%d] after Cancel reply resurrected reply_to: %+v", idx, posts[idx])
		}
		if _, hasTo := posts[idx]["to"]; hasTo {
			t.Fatalf("post[%d] after Cancel reply had unexpected to: %+v", idx, posts[idx])
		}
		if _, hasNotify := posts[idx]["notify"]; hasNotify {
			t.Fatalf("post[%d] after Cancel reply had unexpected notify: %+v", idx, posts[idx])
		}
	}
}

func TestGramRetryChangingRecipientNotifiesNewRecipient(t *testing.T) {
	ctx := context.Background()
	g := fakeherdr.NewGram("store-change-recipient")
	g.Add(agentMsg("a1", "send both logs", false), nil)

	failSecond := true
	g.Fail = func(method string, params json.RawMessage) *fakeherdr.APIError {
		if method != "gram.post" || !failSecond {
			return nil
		}
		var obj struct {
			File *struct {
				Name string `json:"name"`
			} `json:"file"`
		}
		if err := json.Unmarshal(params, &obj); err == nil && obj.File != nil && obj.File.Name == "two.txt" {
			failSecond = false
			return &fakeherdr.APIError{Code: "internal", Message: "temporary failure"}
		}
		return nil
	}

	d := gramReplyDesk(t, g, true)
	waitFor(t, "gramReplySupported", func() bool { return d.GramState().GramReplySupported })

	dir := t.TempDir()
	f1 := filepath.Join(dir, "one.txt")
	f2 := filepath.Join(dir, "two.txt")
	if err := os.WriteFile(f1, []byte("first"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(f2, []byte("second"), 0o600); err != nil {
		t.Fatal(err)
	}

	// P1 #3: File 1 notifies implicit reply target (docs), file 2 fails; user retargets
	// file 2 on the same parent a1 to explicit @build -> build MUST get its first notification.
	if err := d.GramPost(ctx, "for docs", nil, []string{f1, f2}, "a1", "r1"); err == nil {
		t.Fatal("expected partial failure on two.txt")
	}
	if err := d.GramPost(ctx, "", []string{"build"}, []string{f2}, "a1", "r1"); err != nil {
		t.Fatalf("retargeted retry failed: %v", err)
	}

	// Reverse case: File 1 notifies explicit @build on a1, file 2 fails; user drops @build
	// to reply implicitly to docs on a1 -> docs MUST get its first notification.
	failSecond = true
	if err := d.GramPost(ctx, "for build", []string{"build"}, []string{f1, f2}, "a1", "r2"); err == nil {
		t.Fatal("expected partial failure on reverse batch")
	}
	if err := d.GramPost(ctx, "", nil, []string{f2}, "a1", "r2"); err != nil {
		t.Fatalf("reverse retargeted retry failed: %v", err)
	}

	var posts []map[string]any
	for _, c := range g.Calls() {
		if c.Method == "gram.post" {
			var obj map[string]any
			if err := json.Unmarshal(c.Params, &obj); err != nil {
				t.Fatal(err)
			}
			posts = append(posts, obj)
		}
	}
	if len(posts) != 6 {
		t.Fatalf("expected 6 gram.post calls, got %d: %+v", len(posts), posts)
	}
	// posts[2]: retargeted to build on a1 -> must include to="build", reply_to="a1", omit notify.
	if posts[2]["to"] != "build" || posts[2]["reply_to"] != "a1" {
		t.Fatalf("retargeted retry mismatch: %+v", posts[2])
	}
	if _, hasNotify := posts[2]["notify"]; hasNotify {
		t.Fatalf("retargeted retry to @build must not suppress first notification: %+v", posts[2])
	}
	// posts[5]: reverse retargeted to implicit docs on a1 -> no to, reply_to="a1", omit notify.
	if _, hasTo := posts[5]["to"]; hasTo || posts[5]["reply_to"] != "a1" {
		t.Fatalf("reverse retargeted retry mismatch: %+v", posts[5])
	}
	if _, hasNotify := posts[5]["notify"]; hasNotify {
		t.Fatalf("reverse retargeted retry to docs must not suppress first notification: %+v", posts[5])
	}
}

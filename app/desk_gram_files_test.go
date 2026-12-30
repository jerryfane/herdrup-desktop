package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/jerryfane/herdrup-desktop/internal/bridge"
	"github.com/jerryfane/herdrup-desktop/internal/fakeherdr"
	"github.com/jerryfane/herdrup-desktop/internal/herdrapi"
)

func TestGramFetchCancelThenImmediateRetrySucceeds(t *testing.T) {
	g := fakeherdr.NewGram("store-retry")
	payload := bytes.Repeat([]byte("chunk-data-"), 64*1024) // ~640 KiB (2 chunks)
	msg := agentMsg("f-retry", "video", false)
	msg.File = &herdrapi.GramFileInfo{Name: "final.mp4", Mime: "application/octet-stream"}
	g.Add(msg, payload)

	chunkStarted := make(chan struct{}, 1)
	releaseChunk := make(chan struct{})
	var firstChunkOnce bool
	d, _ := federatedDesk(t, func(s *fakeherdr.Server) {
		inner := s.Handle
		s.Handle = func(method string, params json.RawMessage) (any, *fakeherdr.APIError) {
			if method == "gram.get_file_chunk" && !firstChunkOnce {
				firstChunkOnce = true
				select {
				case chunkStarted <- struct{}{}:
				default:
				}
				<-releaseChunk
			}
			if res, err, ok := g.Handle(method, params); ok {
				return res, err
			}
			return inner(method, params)
		}
		s.Duplex = g.Duplex
	})
	d.cacheDir = filepath.Join(t.TempDir(), "cache")
	t.Cleanup(func() {
		close(releaseChunk)
		d.Disconnect()
	})

	if err := d.GramRefresh(context.Background()); err != nil {
		t.Fatalf("GramRefresh: %v", err)
	}

	cancelCtx, cancel := context.WithCancel(context.Background())
	errCh := make(chan error, 1)
	go func() {
		errCh <- d.GramOpenFile(cancelCtx, "f-retry")
	}()
	select {
	case <-chunkStarted:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for first chunk request")
	}
	cancel()
	if err := <-errCh; !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled GramOpenFile err = %v, want context.Canceled", err)
	}

	// The cancelled flight must already be removed from g.flights before an
	// immediate retry runs, otherwise the retry joins the dying flight.
	l, _, err := d.gramLinkFor("f-retry")
	if err != nil {
		t.Fatalf("gramLinkFor: %v", err)
	}
	gs := d.gramFor(l)
	gs.mu.Lock()
	remaining := gs.flights["f-retry"]
	gs.mu.Unlock()
	if remaining != nil {
		t.Fatalf("cancelled flight stayed in g.flights after last waiter left")
	}

	var opened string
	d.openPath = func(p string) error { opened = p; return nil }
	if err := d.GramOpenFile(context.Background(), "f-retry"); err != nil {
		t.Fatalf("immediate retry GramOpenFile failed: err=%v status=%q", err, d.GramState().Status)
	}
	got, err := os.ReadFile(opened)
	if err != nil {
		t.Fatalf("read opened file: %v", err)
	}
	if !bytes.Equal(got, payload) {
		t.Fatalf("opened file bytes mismatch: got %d, want %d", len(got), len(payload))
	}
}

// A download given up while something newer fetches the same file: the page hears that it ended,
// unless the newer one is a full download, which reports for itself. A thumbnail reports nothing.
func TestGramGivenUpDownloadTellsItsEndUnlessANewOneRuns(t *testing.T) {
	d, _ := federatedDesk(t, nil)
	d.cacheDir = filepath.Join(t.TempDir(), "cache")
	t.Cleanup(d.Disconnect)
	var states []string
	old := broadcastGramDownload
	broadcastGramDownload = func(p GramDownloadProgress) { states = append(states, p.State) }
	t.Cleanup(func() { broadcastGramDownload = old })
	d.mu.Lock()
	l := d.link
	d.mu.Unlock()
	g := d.gramFor(l)
	givenUp, cancel := context.WithCancel(context.Background())
	cancel()
	for _, c := range []struct {
		name     string
		maxBytes uint64
		want     string
	}{{"a thumbnail", gramPreviewMaxBytes, "failed"}, {"a full download", 0, ""}} {
		states = nil
		g.mu.Lock()
		g.flights["f1"] = newGramFlight(func() {}, 10, c.maxBytes)
		g.mu.Unlock()
		d.gramDownload(givenUp, l, g.epoch, "f1", "f1", 10, 0, newGramFlight(func() {}, 10, 0))
		last := ""
		if len(states) > 0 && states[len(states)-1] != "downloading" {
			last = states[len(states)-1]
		}
		if last != c.want {
			t.Errorf("given up while %s runs: the page heard %q, want %q (all: %q)", c.name, last, c.want, states)
		}
		g.mu.Lock()
		delete(g.flights, "f1")
		g.mu.Unlock()
	}
}

func TestGramOpenAndSaveFileFallbackWhenMetaMissing(t *testing.T) {
	g := fakeherdr.NewGram("store-fallback")
	videoPayload := []byte("fake-mp4-content-for-fallback-test")
	videoMsg := agentMsg("old-video", "video", false)
	videoMsg.CreatedUnixMs = 1
	videoMsg.File = &herdrapi.GramFileInfo{Name: "final.mp4", Mime: "application/octet-stream"}
	g.Add(videoMsg, videoPayload)

	scriptMsg := agentMsg("old-script", "script", false)
	scriptMsg.CreatedUnixMs = 2
	scriptMsg.File = &herdrapi.GramFileInfo{Name: "run.sh", Mime: "text/x-shellscript"}
	g.Add(scriptMsg, []byte("#!/bin/sh\necho hi\n"))

	d := gramDeskFor(t, g)
	ctx := context.Background()
	// Deliberately do NOT call GramRefresh so neither message is in g.inbox.

	var opened string
	d.openPath = func(p string) error { opened = p; return nil }
	if err := d.GramOpenFile(ctx, "old-video"); err != nil {
		t.Fatalf("GramOpenFile without cached meta failed: err=%v status=%q", err, d.GramState().Status)
	}
	if filepath.Ext(opened) != ".mp4" {
		t.Fatalf("opened ext = %q, want .mp4", filepath.Ext(opened))
	}
	got, err := os.ReadFile(opened)
	if err != nil {
		t.Fatalf("read opened: %v", err)
	}
	if !bytes.Equal(got, videoPayload) {
		t.Fatalf("opened bytes = %q, want %q", got, videoPayload)
	}

	// Programs/scripts without cached metadata must still be blocked from opening.
	opened = ""
	if err := d.GramOpenFile(ctx, "old-script"); err == nil {
		t.Fatalf("expected save-only error for old-script, got nil")
	}
	if opened != "" {
		t.Fatalf("openPath was called for script: %q", opened)
	}
	if !strings.Contains(d.GramState().Status, "programs and scripts can only be saved") {
		t.Fatalf("status = %q, want save-only message", d.GramState().Status)
	}

	// Clear cache and verify GramSaveFile also works without cached metadata and
	// passes chunk 0's filename to saveDialog.
	d.gramCache().Remove("old-video")
	dest := filepath.Join(t.TempDir(), "saved.mp4")
	var dialogSuggested string
	d.saveDialog = func(_ context.Context, suggested string) (string, error) {
		dialogSuggested = suggested
		return dest, nil
	}
	if err := d.GramSaveFile(ctx, "old-video"); err != nil {
		t.Fatalf("GramSaveFile without cached meta failed: err=%v status=%q", err, d.GramState().Status)
	}
	if dialogSuggested != "final.mp4" {
		t.Fatalf("saveDialog suggested = %q, want final.mp4", dialogSuggested)
	}
	saved, err := os.ReadFile(dest)
	if err != nil {
		t.Fatalf("read saved: %v", err)
	}
	if !bytes.Equal(saved, videoPayload) {
		t.Fatalf("saved bytes = %q, want %q", saved, videoPayload)
	}
}

type fakeTimeoutNetErr struct{}

func (fakeTimeoutNetErr) Error() string   { return "i/o timeout" }
func (fakeTimeoutNetErr) Timeout() bool   { return true }
func (fakeTimeoutNetErr) Temporary() bool { return true }

func TestGramFileErrorTransportReasons(t *testing.T) {
	cases := []struct {
		name string
		verb string
		err  error
		want string
	}{
		{
			name: "api_error",
			verb: "open",
			err:  &bridge.APIError{Code: "not_found", Message: "file expired"},
			want: "Couldn't open the file: file expired",
		},
		{
			name: "deadline_exceeded",
			verb: "open",
			err:  context.DeadlineExceeded,
			want: "Couldn't open the file: the machine stopped answering.",
		},
		{
			name: "net_timeout",
			verb: "save",
			err:  fakeTimeoutNetErr{},
			want: "Couldn't save the file: the machine stopped answering.",
		},
		{
			name: "not_connected",
			verb: "open",
			err:  errNotConnected,
			want: "Couldn't open the file: the connection dropped.",
		},
		{
			name: "unexpected_eof",
			verb: "save",
			err:  io.ErrUnexpectedEOF,
			want: "Couldn't save the file: the connection dropped.",
		},
		{
			name: "net_closed",
			verb: "open",
			err:  net.ErrClosed,
			want: "Couldn't open the file: the connection dropped.",
		},
		{
			name: "op_error",
			verb: "open",
			err:  &net.OpError{Op: "read", Net: "tcp", Err: errors.New("connection reset by peer")},
			want: "Couldn't open the file: the connection dropped.",
		},
		{
			name: "bridge_channel_closed",
			verb: "open",
			err:  bridge.ErrChannelClosed,
			want: "Couldn't open the file: the connection dropped.",
		},
		{
			name: "bridge_not_sent_transport",
			verb: "open",
			err:  bridge.Unsent(context.Background(), errors.New("ssh: connection closed")),
			want: "Couldn't open the file: the connection dropped.",
		},
		{
			name: "context_canceled_generic",
			verb: "open",
			err:  context.Canceled,
			want: "Couldn't open the file.",
		},
		{
			name: "unknown_error_generic",
			verb: "save",
			err:  errors.New("disk full"),
			want: "Couldn't save the file.",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := gramFileError(tc.verb, tc.err); got != tc.want {
				t.Fatalf("gramFileError(%q, %v) = %q, want %q", tc.verb, tc.err, got, tc.want)
			}
		})
	}
}

func TestGramFetchWithProgressJoiningPreviewReceivesProgress(t *testing.T) {
	g := fakeherdr.NewGram("store-preview-prog")
	payload := bytes.Repeat([]byte("img-chunk-"), 64*1024) // ~640 KiB (2 chunks)
	msg := agentMsg("f-img-prog", "photo", false)
	msg.File = &herdrapi.GramFileInfo{Name: "photo.png", Mime: "image/png"}
	g.Add(msg, payload)

	chunk1Started := make(chan struct{}, 1)
	releaseChunk1 := make(chan struct{})
	var firstChunkOnce bool
	d, _ := federatedDesk(t, func(s *fakeherdr.Server) {
		inner := s.Handle
		s.Handle = func(method string, params json.RawMessage) (any, *fakeherdr.APIError) {
			if method == "gram.get_file_chunk" && !firstChunkOnce {
				firstChunkOnce = true
				select {
				case chunk1Started <- struct{}{}:
				default:
				}
				<-releaseChunk1
			}
			if res, err, ok := g.Handle(method, params); ok {
				return res, err
			}
			return inner(method, params)
		}
		s.Duplex = g.Duplex
	})
	d.cacheDir = filepath.Join(t.TempDir(), "cache")
	t.Cleanup(func() {
		d.Disconnect()
	})

	if err := d.GramRefresh(context.Background()); err != nil {
		t.Fatalf("GramRefresh: %v", err)
	}
	l, _, err := d.gramLinkFor("f-img-prog")
	if err != nil {
		t.Fatalf("gramLinkFor: %v", err)
	}

	previewDone := make(chan error, 1)
	go func() {
		_, _, _, err := d.gramFetchPreview(context.Background(), l, "f-img-prog", uint64(len(payload)), 8<<20)
		previewDone <- err
	}()

	select {
	case <-chunk1Started:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for preview chunk request")
	}

	var updates []uint64
	fetchDone := make(chan error, 1)
	go func() {
		_, _, _, err := d.gramFetchWithProgress(context.Background(), l, "f-img-prog", uint64(len(payload)), func(done, _ uint64) {
			updates = append(updates, done)
		})
		fetchDone <- err
	}()

	// Wait until gramFetchWithProgress has registered its listener on the in-flight preview.
	deadline := time.Now().Add(5 * time.Second)
	for {
		gs := d.gramFor(l)
		gs.mu.Lock()
		f := gs.flights["f-img-prog"]
		n := 0
		if f != nil {
			n = len(f.listeners)
		}
		gs.mu.Unlock()
		if n > 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("timed out waiting for listener registration")
		}
		time.Sleep(5 * time.Millisecond)
	}
	close(releaseChunk1)

	if err := <-previewDone; err != nil {
		t.Fatalf("gramFetchPreview: %v", err)
	}
	if err := <-fetchDone; err != nil {
		t.Fatalf("gramFetchWithProgress: %v", err)
	}
	if len(updates) == 0 || updates[len(updates)-1] != uint64(len(payload)) {
		t.Fatalf("progress updates = %v, want final done=%d", updates, len(payload))
	}
}

func TestGramFetchPreviewJoiningOversizedUncappedLeavesAtFirstChunk(t *testing.T) {
	g := fakeherdr.NewGram("store-preview-oversized")
	payload := bytes.Repeat([]byte("big-image-"), 64*1024) // ~640 KiB (2 chunks)
	msg := agentMsg("f-big-img", "photo", false)
	msg.File = &herdrapi.GramFileInfo{Name: "huge.png", Mime: "image/png"}
	g.Add(msg, payload)

	chunk0Started := make(chan struct{}, 1)
	releaseChunk0 := make(chan struct{})
	chunk1Started := make(chan struct{}, 1)
	releaseChunk1 := make(chan struct{})
	d, _ := federatedDesk(t, func(s *fakeherdr.Server) {
		inner := s.Handle
		s.Handle = func(method string, params json.RawMessage) (any, *fakeherdr.APIError) {
			if method == "gram.get_file_chunk" {
				var p struct {
					Offset uint64 `json:"offset"`
				}
				_ = json.Unmarshal(params, &p)
				if p.Offset == 0 {
					select {
					case chunk0Started <- struct{}{}:
					default:
					}
					<-releaseChunk0
				} else {
					select {
					case chunk1Started <- struct{}{}:
					default:
					}
					<-releaseChunk1
				}
			}
			if res, err, ok := g.Handle(method, params); ok {
				return res, err
			}
			return inner(method, params)
		}
		s.Duplex = g.Duplex
	})
	d.cacheDir = filepath.Join(t.TempDir(), "cache")
	t.Cleanup(func() {
		select {
		case <-releaseChunk0:
		default:
			close(releaseChunk0)
		}
		select {
		case <-releaseChunk1:
		default:
			close(releaseChunk1)
		}
		d.Disconnect()
	})

	if err := d.GramRefresh(context.Background()); err != nil {
		t.Fatalf("GramRefresh: %v", err)
	}
	l, _, err := d.gramLinkFor("f-big-img")
	if err != nil {
		t.Fatalf("gramLinkFor: %v", err)
	}

	// Start an uncapped download whose size is not known up front (size == 0).
	type fetchRes struct {
		path string
		err  error
	}
	uncappedDone := make(chan fetchRes, 1)
	go func() {
		p, _, _, err := d.gramFetch(context.Background(), l, "f-big-img", 0)
		uncappedDone <- fetchRes{path: p, err: err}
	}()

	select {
	case <-chunk0Started:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for uncapped chunk 0")
	}

	// Join the in-flight uncapped download with a smaller preview cap.
	const previewCap = 100 << 10
	previewDone := make(chan error, 1)
	go func() {
		_, _, _, err := d.gramFetchPreview(context.Background(), l, "f-big-img", 0, previewCap)
		previewDone <- err
	}()

	deadline := time.Now().Add(5 * time.Second)
	for {
		gs := d.gramFor(l)
		gs.mu.Lock()
		f := gs.flights["f-big-img"]
		waiters := 0
		if f != nil {
			waiters = f.waiters
		}
		gs.mu.Unlock()
		if waiters >= 2 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("timed out waiting for preview waiter to join flight")
		}
		time.Sleep(5 * time.Millisecond)
	}

	// Allow chunk 0 through while holding chunk 1: the preview waiter must leave
	// as soon as chunk 0 reports the oversized total, without waiting for chunk 1.
	close(releaseChunk0)

	select {
	case <-chunk1Started:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for uncapped chunk 1")
	}

	select {
	case err := <-previewDone:
		if !errors.Is(err, errGramThumbnailTooLarge) {
			t.Fatalf("gramFetchPreview err = %v, want errGramThumbnailTooLarge", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("gramFetchPreview waited for full uncapped download instead of leaving at first chunk")
	}

	// A second preview waiter joining after chunk 0 must also leave immediately.
	lateErrCh := make(chan error, 1)
	go func() {
		_, _, _, err := d.gramFetchPreview(context.Background(), l, "f-big-img", 0, previewCap)
		lateErrCh <- err
	}()
	select {
	case err := <-lateErrCh:
		if !errors.Is(err, errGramThumbnailTooLarge) {
			t.Fatalf("late gramFetchPreview err = %v, want errGramThumbnailTooLarge", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("late gramFetchPreview did not leave immediately when total size was already known")
	}

	// Releasing chunk 1 must let the uncapped download complete unharmed.
	close(releaseChunk1)
	res := <-uncappedDone
	if res.err != nil {
		t.Fatalf("uncapped gramFetch failed after capped waiter left: %v", res.err)
	}
	got, err := os.ReadFile(res.path)
	if err != nil {
		t.Fatalf("read uncapped file: %v", err)
	}
	if !bytes.Equal(got, payload) {
		t.Fatalf("uncapped file bytes mismatch: got %d, want %d", len(got), len(payload))
	}
}

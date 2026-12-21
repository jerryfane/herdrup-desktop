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

package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/jerryfane/herdrup-desktop/internal/fakeherdr"
)

func TestChatReplyImageThumbnailFallbackAndChunkedFull(t *testing.T) {
	// 600 KiB synthetic WebP payload to exercise multi-chunk (> 512 KiB) transfer.
	fullBytes := append([]byte("RIFF\x10\x00\x00\x00WEBP"), bytes.Repeat([]byte("A"), 600*1024)...)
	fullSum := sha256.Sum256(fullBytes)
	fullSHA := hex.EncodeToString(fullSum[:])

	thumbBytes := []byte{0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10}
	var busyHits atomic.Int32

	d, _ := federatedDesk(t, func(s *fakeherdr.Server) {
		original := s.Handle
		s.Handle = func(method string, raw json.RawMessage) (any, *fakeherdr.APIError) {
			if method == "ping" {
				return map[string]any{
					"type":     "pong",
					"version":  "0.9.6",
					"protocol": 22,
					"capabilities": map[string]bool{
						"api_bridge_multi":  true,
						"events_v2":         true,
						"agent_transcript":  true,
						"transcript_images": true,
					},
				}, nil
			}
			if method == "agent.transcript.image" {
				var p struct {
					Target    string `json:"target"`
					Path      string `json:"path"`
					Topic     string `json:"topic"`
					Thumbnail *struct {
						MaxPx uint32 `json:"max_px"`
					} `json:"thumbnail"`
					Offset *uint64 `json:"offset"`
				}
				_ = json.Unmarshal(raw, &p)
				if p.Path == "/tmp/busy-then-ok.png" && p.Thumbnail != nil {
					if busyHits.Add(1) == 1 {
						return nil, &fakeherdr.APIError{Code: "busy", Message: "busy"}
					}
					return map[string]any{
						"type":           "transcript_image_thumbnail",
						"name":           "busy-then-ok.png",
						"mime":           "image/png",
						"size":           len(thumbBytes),
						"sha256":         strings.Repeat("b", 64),
						"width":          320,
						"height":         200,
						"thumbnail_size": len(thumbBytes),
						"data_base64":    base64.StdEncoding.EncodeToString(thumbBytes),
					}, nil
				}
				if p.Path == "/tmp/anim.webp" {
					if p.Thumbnail != nil {
						return nil, &fakeherdr.APIError{Code: "thumbnail_unavailable", Message: "webp has no jpeg thumbnail"}
					}
					off := uint64(0)
					if p.Offset != nil {
						off = *p.Offset
					}
					end := off + 512*1024
					if end > uint64(len(fullBytes)) {
						end = uint64(len(fullBytes))
					}
					return map[string]any{
						"type":        "transcript_image_chunk",
						"name":        "anim.webp",
						"mime":        "image/webp",
						"size":        uint64(len(fullBytes)),
						"sha256":      fullSHA,
						"offset":      off,
						"data_base64": base64.StdEncoding.EncodeToString(fullBytes[off:end]),
					}, nil
				}
				return nil, &fakeherdr.APIError{Code: "image_not_referenced", Message: "not referenced"}
			}
			return original(method, raw)
		}
	})

	waitFor(t, "a listed board", func() bool { b := d.Board(); return b != nil && b.ListedAt != "" })
	board := d.Board()
	target := AgentTarget{MachineID: board.MachineID, Session: board.Session, PaneID: "w1:p1"}
	view, err := d.OpenAgentView(target, "img-view")
	if err != nil {
		t.Fatal(err)
	}
	if !view.TranscriptImages {
		t.Fatalf("expected AgentView.TranscriptImages=true when ping advertises transcript_images")
	}

	// 1. Thumbnail retries `busy` once and returns JPEG payload.
	thumb, err := d.ChatReplyImageThumbnail(context.Background(), "img-view", "/tmp/busy-then-ok.png", "", "", "", 640)
	if err != nil {
		t.Fatalf("ChatReplyImageThumbnail busy retry failed: %v", err)
	}
	if thumb.Mime != "image/jpeg" || thumb.Width != 320 || thumb.Height != 200 || thumb.Name != "busy-then-ok.png" {
		t.Fatalf("unexpected thumbnail: %+v", thumb)
	}
	if busyHits.Load() != 2 {
		t.Fatalf("expected 2 thumbnail attempts after busy, got %d", busyHits.Load())
	}

	// 2. WebP `thumbnail_unavailable` automatically falls back to multi-chunk download and verifies SHA-256.
	webp, err := d.ChatReplyImageThumbnail(context.Background(), "img-view", "/tmp/anim.webp", "", "", "", 640)
	if err != nil {
		t.Fatalf("ChatReplyImageThumbnail WebP fallback failed: %v", err)
	}
	if !webp.Full || thumb.Full {
		t.Fatalf("full mark: webp fallback %v, JPEG thumbnail %v; want true, false", webp.Full, thumb.Full)
	}
	if webp.Mime != "image/webp" || webp.SHA256 != fullSHA || webp.Size != uint64(len(fullBytes)) {
		t.Fatalf("unexpected webp metadata: %+v", webp)
	}
	decoded, err := base64.StdEncoding.DecodeString(webp.DataBase64)
	if err != nil || !bytes.Equal(decoded, fullBytes) {
		t.Fatalf("reassembled WebP bytes mismatch (err=%v, len=%d)", err, len(decoded))
	}

	// 3. Full download reassembles cleanly.
	full, err := d.ChatReplyImageFull(context.Background(), "img-view", "/tmp/anim.webp", "", "", "")
	if err != nil {
		t.Fatalf("ChatReplyImageFull failed: %v", err)
	}
	if full.SHA256 != fullSHA {
		t.Fatalf("full sha256=%s want %s", full.SHA256, fullSHA)
	}

	// 4. Unreferenced path propagates refusal.
	if _, err := d.ChatReplyImageFull(context.Background(), "img-view", "/etc/passwd", "", "", ""); err == nil {
		t.Fatalf("expected refusal for unreferenced path")
	}
}

func TestChatReplyImageRefusedWhenCapabilityAbsent(t *testing.T) {
	d, _ := federatedDesk(t, nil)
	waitFor(t, "a listed board", func() bool { b := d.Board(); return b != nil && b.ListedAt != "" })
	board := d.Board()
	target := AgentTarget{MachineID: board.MachineID, Session: board.Session, PaneID: "w1:p1"}
	view, err := d.OpenAgentView(target, "old-view")
	if err != nil {
		t.Fatal(err)
	}
	if view.TranscriptImages {
		t.Fatalf("expected TranscriptImages=false on server without capability")
	}
	if _, err := d.ChatReplyImageThumbnail(context.Background(), "old-view", "/tmp/a.png", "", "", "", 640); err == nil {
		t.Fatalf("expected error when server does not advertise transcript_images")
	}
}

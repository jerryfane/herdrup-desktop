package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/jerryfane/herdrup-desktop/internal/bridge"
	"github.com/jerryfane/herdrup-desktop/internal/engine"
	"github.com/jerryfane/herdrup-desktop/internal/herdrapi"
)

const (
	maxReplyImageBytes  = 25 * 1024 * 1024
	replyImageBusyTries = 3
)

// ChatReplyImage is one inline reply image payload ready for the WebView to
// render (thumbnail JPEG or full-resolution PNG/JPEG/GIF/WebP).
type ChatReplyImage struct {
	Name       string `json:"name"`
	Mime       string `json:"mime"`
	Size       uint64 `json:"size"`
	SHA256     string `json:"sha256"`
	Width      uint32 `json:"width,omitempty"`
	Height     uint32 `json:"height,omitempty"`
	DataBase64 string `json:"dataBase64"`
	// Full marks a thumbnail answer that is the whole file, because herdr has
	// no thumbnail for it.
	Full bool `json:"full,omitempty"`
}

// ChatReplyImageThumbnail fetches a JPEG thumbnail of an assistant-referenced
// local image via `agent.transcript.image` (`herdr#896`). When herdr reports
// `thumbnail_unavailable` (e.g. GIF or WebP), it automatically falls back to
// bounded chunked download so the WebView can still render the image.
func (d *Desk) ChatReplyImageThumbnail(ctx context.Context, token, path, topic, subagent, review string, maxPx int) (*ChatReplyImage, error) {
	v, target, ctx, cancel, err := d.prepareReplyImageCall(ctx, token)
	if err != nil {
		return nil, err
	}
	defer cancel()

	if maxPx <= 0 {
		maxPx = 640
	}
	if maxPx > 1024 {
		maxPx = 1024
	}
	p := buildReplyImageParams(target, path, topic, subagent, review)
	p.Thumbnail = &herdrapi.GramThumbnailParams{MaxPx: uint32(maxPx)}

	var lastErr error
	for attempt := range replyImageBusyTries {
		res, err := v.client.AgentTranscriptImageThumbnail(ctx, p)
		if err == nil {
			return &ChatReplyImage{
				Name:       res.Name,
				Mime:       "image/jpeg",
				Size:       res.Size,
				SHA256:     res.SHA256,
				Width:      res.Width,
				Height:     res.Height,
				DataBase64: res.DataBase64,
			}, nil
		}
		var apiErr *bridge.APIError
		if errors.As(err, &apiErr) {
			if apiErr.Code == "thumbnail_unavailable" {
				img, err := fetchReplyImageChunks(ctx, v.client, target, path, topic, subagent, review)
				if err != nil {
					return nil, err
				}
				img.Full = true
				return img, nil
			}
			if apiErr.Code == "busy" && attempt+1 < replyImageBusyTries {
				lastErr = err
				if sleepErr := sleepContext(ctx, time.Duration(150<<attempt)*time.Millisecond); sleepErr != nil {
					return nil, sleepErr
				}
				continue
			}
		}
		return nil, err
	}
	return nil, lastErr
}

// ChatReplyImageFull fetches the full-resolution bytes of an assistant-referenced
// local image in bounded 512 KiB chunks, verifying SHA-256 integrity across
// chunks and capping reads at 25 MiB.
func (d *Desk) ChatReplyImageFull(ctx context.Context, token, path, topic, subagent, review string) (*ChatReplyImage, error) {
	v, target, ctx, cancel, err := d.prepareReplyImageCall(ctx, token)
	if err != nil {
		return nil, err
	}
	defer cancel()

	return fetchReplyImageChunks(ctx, v.client, target, path, topic, subagent, review)
}

func (d *Desk) prepareReplyImageCall(ctx context.Context, token string) (*interaction, string, context.Context, context.CancelFunc, error) {
	v, err := d.agentView(token)
	if err != nil {
		return nil, "", nil, nil, err
	}
	target, err := v.viewTarget()
	if err != nil {
		return nil, "", nil, nil, err
	}
	ctx, cancel := viewRequest(ctx, v.ctx)
	if !v.client.SupportsTranscriptImages(ctx) {
		cancel()
		return nil, "", nil, nil, errors.New("This server doesn't support inline reply images.")
	}
	return v, target, ctx, cancel, nil
}

func buildReplyImageParams(target, path, topic, subagent, review string) herdrapi.AgentTranscriptImageParams {
	p := herdrapi.AgentTranscriptImageParams{
		Target: target,
		Path:   path,
	}
	if topic != "" {
		p.Topic = &topic
	}
	if subagent != "" {
		p.Subagent = &subagent
	}
	if review != "" {
		p.Review = &review
	}
	return p
}

func fetchReplyImageChunks(ctx context.Context, client *engine.Client, target, path, topic, subagent, review string) (*ChatReplyImage, error) {
	// Retry once if the file is modified on disk mid-download (sha256 changes across chunks).
	for pass := range 2 {
		img, changed, err := readReplyImageChunksOnce(ctx, client, target, path, topic, subagent, review)
		if err == nil {
			return img, nil
		}
		if changed && pass == 0 {
			continue
		}
		return nil, err
	}
	return nil, errors.New("image changed during download")
}

func readReplyImageChunksOnce(ctx context.Context, client *engine.Client, target, path, topic, subagent, review string) (*ChatReplyImage, bool, error) {
	var (
		buf        bytes.Buffer
		offset     uint64
		name       string
		mime       string
		totalSize  uint64
		wantSHA256 string
	)
	for {
		p := buildReplyImageParams(target, path, topic, subagent, review)
		off := offset
		p.Offset = &off

		var chunk herdrapi.ResponseResultTranscriptImageChunk
		var err error
		for attempt := range replyImageBusyTries {
			chunk, err = client.AgentTranscriptImageChunk(ctx, p)
			if err == nil {
				break
			}
			var apiErr *bridge.APIError
			if errors.As(err, &apiErr) && apiErr.Code == "busy" && attempt+1 < replyImageBusyTries {
				if sleepErr := sleepContext(ctx, time.Duration(150<<attempt)*time.Millisecond); sleepErr != nil {
					return nil, false, sleepErr
				}
				continue
			}
			return nil, false, err
		}
		if chunk.Size == 0 || chunk.Size > maxReplyImageBytes {
			return nil, false, fmt.Errorf("image size %d out of bounds", chunk.Size)
		}
		if offset == 0 {
			name, mime, totalSize, wantSHA256 = chunk.Name, chunk.Mime, chunk.Size, strings.ToLower(chunk.SHA256)
			buf.Grow(int(totalSize))
		} else if strings.ToLower(chunk.SHA256) != wantSHA256 || chunk.Size != totalSize {
			return nil, true, errors.New("image changed during download")
		}
		part, err := base64.StdEncoding.DecodeString(chunk.DataBase64)
		if err != nil {
			return nil, false, fmt.Errorf("decode image chunk: %w", err)
		}
		if uint64(buf.Len())+uint64(len(part)) > maxReplyImageBytes {
			return nil, false, errors.New("image exceeds 25 MiB limit")
		}
		buf.Write(part)
		offset += uint64(len(part))
		if len(part) == 0 || offset >= totalSize {
			break
		}
	}
	if uint64(buf.Len()) != totalSize {
		return nil, true, fmt.Errorf("truncated image: got %d of %d bytes", buf.Len(), totalSize)
	}
	sum := sha256.Sum256(buf.Bytes())
	gotSHA := hex.EncodeToString(sum[:])
	if wantSHA256 != "" && gotSHA != wantSHA256 {
		return nil, true, errors.New("image checksum mismatch")
	}
	return &ChatReplyImage{
		Name:       name,
		Mime:       mime,
		Size:       totalSize,
		SHA256:     gotSHA,
		DataBase64: base64.StdEncoding.EncodeToString(buf.Bytes()),
	}, false, nil
}

func sleepContext(ctx context.Context, d time.Duration) error {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-t.C:
		return nil
	}
}

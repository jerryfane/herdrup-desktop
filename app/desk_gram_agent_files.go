package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"io"
	"os"
	"path"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jerryfane/herdrup-desktop/internal/bridge"
	"github.com/jerryfane/herdrup-desktop/internal/filepolicy"
	"github.com/jerryfane/herdrup-desktop/internal/gramstore"
	"github.com/jerryfane/herdrup-desktop/internal/herdrapi"
)

const (
	gramAgentFilesDefaultLimit = 24
	gramAgentFilesMaxLimit     = 60
	gramAgentFilesRawPageSize  = 100
	gramAgentFilesMaxScanPages = 4
	gramAgentFilesTimeout      = 20 * time.Second
	gramAgentSampleTimeout     = 15 * time.Second
	gramAgentSnippetReadBytes  = 4096
	gramAgentSnippetMaxRunes   = 360
	gramAgentSnippetMaxLines   = 6
)

// GramAgentFile is one Gram attachment sent by or to the active agent view.
type GramAgentFile struct {
	ID            string `json:"id"`
	Name          string `json:"name"`
	Mime          string `json:"mime"`
	Size          uint64 `json:"size"`
	SizeLabel     string `json:"sizeLabel"`
	TypeLabel     string `json:"typeLabel"`
	CreatedUnixMs uint64 `json:"createdUnixMs"`
	FromAgent     bool   `json:"fromAgent"`
	Expired       bool   `json:"expired,omitempty"`
	// PreviewKind is "image", "text", "media" or "none": what a card sample and in-pane preview can draw.
	PreviewKind string `json:"previewKind"`
	Previewable bool   `json:"previewable"`
	// Openable reports whether the file may be handed to the system opener (false for programs/scripts).
	Openable bool `json:"openable"`
}

// GramAgentFilesPage is one cursor-paginated slice of Gram files for an agent view.
type GramAgentFilesPage struct {
	Items       []GramAgentFile `json:"items"`
	NextCursor  string          `json:"nextCursor,omitempty"`
	HasMore     bool            `json:"hasMore"`
	Unavailable string          `json:"unavailable,omitempty"`
}

// GramAgentFileSample is a bounded lazy card preview (image data URL or short text snippet).
type GramAgentFileSample struct {
	Kind    string `json:"kind"` // "image" | "text" | "none"
	DataURL string `json:"dataUrl,omitempty"`
	Text    string `json:"text,omitempty"`
}

type gramAgentTarget struct {
	routingName  string
	machineID    string
	machineLabel string
	pane         string
}

func gramNameMatchesTarget(raw string, msgMachineLabel *string, target gramAgentTarget) bool {
	candidate := strings.TrimSpace(raw)
	if candidate == "" {
		return false
	}
	if target.machineID == "" {
		// Local agent on this connected machine: require exact bare routing name
		// and reject relayed/federated senders.
		if msgMachineLabel != nil && strings.TrimSpace(*msgMachineLabel) != "" {
			return false
		}
		return candidate == target.routingName || candidate == target.pane
	}
	// A bare local name never identifies a federated sender.
	slash := strings.Index(candidate, "/")
	if slash <= 0 {
		return false
	}
	prefix := candidate[:slash]
	bare := gramstore.AgentName(candidate)
	if bare != gramstore.AgentName(target.routingName) && bare != gramstore.AgentName(target.pane) {
		return false
	}
	if prefix == target.machineID {
		return true
	}
	if target.machineLabel != "" && prefix == target.machineLabel {
		return true
	}
	if msgMachineLabel != nil && target.machineLabel != "" && strings.TrimSpace(*msgMachineLabel) == target.machineLabel {
		return true
	}
	return false
}

func gramMessageMatchesAgent(m herdrapi.GramMessageInfo, target gramAgentTarget) bool {
	switch m.Direction {
	case herdrapi.GramDirectionAgentToOwner:
		return gramNameMatchesTarget(m.From, m.MachineLabel, target)
	case herdrapi.GramDirectionOwnerToAgent:
		if m.To != nil && strings.TrimSpace(*m.To) != "" {
			return gramNameMatchesTarget(*m.To, nil, target)
		}
		if m.GrabbedBy != nil && strings.TrimSpace(*m.GrabbedBy) != "" {
			return gramNameMatchesTarget(*m.GrabbedBy, nil, target)
		}
		return false
	default:
		return false
	}
}

func normalizeGramMime(mime string) string {
	return strings.ToLower(strings.TrimSpace(strings.SplitN(mime, ";", 2)[0]))
}

// classifyGramAttachment returns the normalized MIME for ChatFilePreview,
// max preview size in bytes, preview kind ("image" | "text" | "media" | "none"), and
// whether the file is supported for in-pane preview at all.
func classifyGramAttachment(name, rawMime string) (normMime string, maxBytes uint64, kind string, supported bool) {
	mime := normalizeGramMime(rawMime)
	switch mime {
	case "image/png", "image/jpeg", "image/gif", "image/webp":
		return mime, maxChatImageFileBytes, "image", true
	case "image/jpg":
		return "image/jpeg", maxChatImageFileBytes, "image", true
	case "audio/mpeg", "audio/wav", "audio/ogg", "audio/mp4", "audio/aac", "audio/flac", "audio/webm":
		return mime, maxChatMediaFileBytes, "media", true
	case "audio/mp3":
		return "audio/mpeg", maxChatMediaFileBytes, "media", true
	case "audio/x-wav":
		return "audio/wav", maxChatMediaFileBytes, "media", true
	case "audio/x-m4a":
		return "audio/mp4", maxChatMediaFileBytes, "media", true
	case "video/mp4", "video/webm", "video/ogg", "video/quicktime":
		return mime, maxChatMediaFileBytes, "media", true
	case "video/x-m4v":
		return "video/mp4", maxChatMediaFileBytes, "media", true
	}
	if classifiedMime, limit, fileKind, ok := classifyChatFileType(name); ok {
		switch fileKind {
		case chatFileKindImage:
			// Only treat as image if MIME is not contradicting (e.g. allow empty/generic/image/*).
			if mime == "" || mime == "application/octet-stream" || strings.HasPrefix(mime, "image/") {
				return classifiedMime, maxChatImageFileBytes, "image", true
			}
		case chatFileKindText:
			return classifiedMime, uint64(limit), "text", true
		case chatFileKindMedia:
			if mime == "" || mime == "application/octet-stream" || strings.HasPrefix(mime, "audio/") || strings.HasPrefix(mime, "video/") {
				return classifiedMime, maxChatMediaFileBytes, "media", true
			}
		}
	}
	switch {
	case mime == "text/html":
		return "text/html", maxChatTextFileBytes, "text", true
	case mime == "text/markdown" || mime == "text/x-markdown":
		return "text/markdown", maxChatTextFileBytes, "text", true
	case strings.HasPrefix(mime, "text/"):
		return mime, maxChatTextFileBytes, "text", true
	case mime == "application/json" || strings.HasSuffix(mime, "+json"):
		return "application/json", maxChatTextFileBytes, "text", true
	case mime == "application/xml" || strings.HasSuffix(mime, "+xml") && mime != "image/svg+xml":
		return "application/xml", maxChatTextFileBytes, "text", true
	case mime == "application/toml" || mime == "application/x-yaml" || mime == "application/yaml" || mime == "application/javascript":
		return mime, maxChatTextFileBytes, "text", true
	}
	return mime, 0, "none", false
}

func gramFileTypeLabel(name, rawMime string) string {
	ext := strings.TrimPrefix(strings.ToLower(path.Ext(strings.TrimSpace(name))), ".")
	switch ext {
	case "md", "markdown", "mdx":
		return "Markdown"
	case "htm", "html":
		return "HTML"
	case "jpg", "jpeg":
		return "JPEG"
	case "txt":
		return "Text"
	case "yml", "yaml":
		return "YAML"
	}
	if ext != "" && len(ext) <= 8 {
		return strings.ToUpper(ext)
	}
	mime := normalizeGramMime(rawMime)
	if mime == "" || mime == "application/octet-stream" {
		return "File"
	}
	if sub := strings.TrimPrefix(mime, "image/"); sub != mime {
		return strings.ToUpper(sub)
	}
	if strings.HasPrefix(mime, "text/") {
		return "Text"
	}
	if slash := strings.Index(mime, "/"); slash >= 0 && slash+1 < len(mime) {
		sub := mime[slash+1:]
		if len(sub) <= 10 {
			return strings.ToUpper(sub)
		}
	}
	return "File"
}

func buildGramAgentFile(m herdrapi.GramMessageInfo) (GramAgentFile, bool) {
	info := m.File
	expired := false
	if info == nil {
		if m.ExpiredFile == nil {
			return GramAgentFile{}, false
		}
		info = m.ExpiredFile
		expired = true
	}
	name := strings.TrimSpace(info.Name)
	if name == "" {
		name = "attachment"
	}
	normMime, maxBytes, kind, supported := classifyGramAttachment(name, info.Mime)
	previewable := !expired && supported && info.Size <= maxBytes
	previewKind := "none"
	if previewable {
		previewKind = kind
	}
	mime := info.Mime
	if normMime != "" && previewable {
		mime = normMime
	}
	return GramAgentFile{
		ID:            m.ID,
		Name:          name,
		Mime:          mime,
		Size:          info.Size,
		SizeLabel:     gramstore.DisplaySize(info.Size),
		TypeLabel:     gramFileTypeLabel(name, info.Mime),
		CreatedUnixMs: m.CreatedUnixMs,
		FromAgent:     m.Direction == herdrapi.GramDirectionAgentToOwner,
		Expired:       expired,
		PreviewKind:   previewKind,
		Previewable:   previewable,
		Openable:      !expired && gramstore.Openable(name),
	}, true
}

// GramAgentFiles lists Gram file attachments sent by or to the active agent view,
// paginating gram.list independently without mutating the Gram inbox or marking read.
// Guests are served when the server advertises `guest_tools` and `share_gram` is enabled.
func (d *Desk) GramAgentFiles(ctx context.Context, token, beforeID string, limit int) (GramAgentFilesPage, error) {
	v, err := d.agentView(token)
	if err != nil {
		return GramAgentFilesPage{}, err
	}
	if v.PlainTerminal {
		return GramAgentFilesPage{}, errors.New("Chat files require an owner agent view.")
	}
	l := v.at.link
	if l == nil {
		return GramAgentFilesPage{}, errNotConnected
	}

	reqCtx, cancelView := viewRequest(ctx, v.ctx)
	defer cancelView()
	reqCtx, cancelTimeout := context.WithTimeout(reqCtx, gramAgentFilesTimeout)
	defer cancelTimeout()

	if v.Guest {
		if v.client == nil || !v.client.SupportsGuestTools(reqCtx) {
			return GramAgentFilesPage{}, errors.New("Chat files require an owner agent view.")
		}
		if l.guest == nil || !l.guest.Features().Gram {
			return GramAgentFilesPage{Items: []GramAgentFile{}, Unavailable: "Gram is not enabled for this shared agent."}, nil
		}
	}
	target := v.gramTarget
	if limit <= 0 {
		limit = gramAgentFilesDefaultLimit
	}
	if limit > gramAgentFilesMaxLimit {
		limit = gramAgentFilesMaxLimit
	}

	items := []GramAgentFile{}
	cursor := strings.TrimSpace(beforeID)
	rawLimit := uint64(gramAgentFilesRawPageSize)
	hasMore := false
	nextCursor := ""

	for pageNum := 0; pageNum < gramAgentFilesMaxScanPages; pageNum++ {
		params := herdrapi.GramListParams{Limit: &rawLimit}
		if cursor != "" {
			c := cursor
			params.BeforeID = &c
		}
		answer, err := d.gramAnswer(reqCtx, l, params)
		if err != nil {
			var api *bridge.APIError
			if errors.As(err, &api) && api.Code == "gram_unavailable" {
				return GramAgentFilesPage{Items: []GramAgentFile{}, Unavailable: gramNotDeployed}, nil
			}
			return GramAgentFilesPage{}, err
		}
		if len(answer.Messages) == 0 {
			hasMore = false
			nextCursor = ""
			break
		}
		filled := false
		for i, m := range answer.Messages {
			if m.File == nil && m.ExpiredFile == nil {
				continue
			}
			if !(v.Guest && !v.folderMember && target.routingName == "") && !gramMessageMatchesAgent(m, target) {
				continue
			}
			item, ok := buildGramAgentFile(m)
			if !ok {
				continue
			}
			items = append(items, item)
			if len(items) >= limit {
				hasMore = i+1 < len(answer.Messages) || answer.HasMore
				if hasMore {
					nextCursor = m.ID
				}
				filled = true
				break
			}
		}
		if filled {
			break
		}
		lastID := answer.Messages[len(answer.Messages)-1].ID
		if !answer.HasMore || lastID == "" || lastID == cursor {
			hasMore = false
			nextCursor = ""
			break
		}
		cursor = lastID
		hasMore = true
		nextCursor = lastID
	}

	if _, err := d.agentView(token); err != nil {
		return GramAgentFilesPage{}, err
	}
	v.mu.Lock()
	if beforeID == "" || v.gramAttachments == nil {
		v.gramAttachments = make(map[string]bool, len(items))
	}
	for _, item := range items {
		if !item.Expired {
			v.gramAttachments[item.ID] = true
		}
	}
	v.mu.Unlock()
	return GramAgentFilesPage{
		Items:      items,
		NextCursor: nextCursor,
		HasMore:    hasMore,
	}, nil
}

// Check the listing before looking in the machine-wide cache or starting a transfer.
func (d *Desk) gramAttachmentView(token, id string) (*interaction, error) {
	v, err := d.agentView(token)
	if err != nil {
		return nil, err
	}
	v.mu.Lock()
	defer v.mu.Unlock()
	if !v.gramAttachments[id] {
		return nil, errors.New("This file is not in this agent’s shared files.")
	}
	return v, nil
}

func extractTextSnippet(data []byte) (string, bool) {
	if len(data) > gramAgentSnippetReadBytes {
		data = data[:gramAgentSnippetReadBytes]
	}
	if bytes.IndexByte(data, 0) >= 0 {
		return "", false
	}
	// A prefix read can end inside one scalar. Reject invalid interior bytes.
	for i := 0; i < len(data); {
		if !utf8.FullRune(data[i:]) {
			data = data[:i]
			break
		}
		r, size := utf8.DecodeRune(data[i:])
		if r == utf8.RuneError && size == 1 {
			return "", false
		}
		i += size
	}
	text := strings.ReplaceAll(string(data), "\r\n", "\n")
	text = strings.ReplaceAll(text, "\r", "\n")
	text = strings.TrimLeft(text, " \t\n")
	if text == "" {
		return "", false
	}
	lines := strings.Split(text, "\n")
	if len(lines) > gramAgentSnippetMaxLines {
		lines = lines[:gramAgentSnippetMaxLines]
	}
	snippet := strings.TrimSpace(strings.Join(lines, "\n"))
	if snippet == "" {
		return "", false
	}
	runes := []rune(snippet)
	if len(runes) > gramAgentSnippetMaxRunes {
		snippet = strings.TrimSpace(string(runes[:gramAgentSnippetMaxRunes])) + "…"
	}
	return snippet, true
}

func decodeGramChunk(c herdrapi.ResponseResultGramFileChunk) ([]byte, error) {
	maxEncoded := (gramChunkBytes + 2) / 3 * 4
	if c.Size > gramstore.MaxFileBytes || c.Offset != 0 || len(c.DataBase64) > maxEncoded {
		return nil, errGramFileData
	}
	b, err := base64.StdEncoding.DecodeString(c.DataBase64)
	if err != nil || (len(b) == 0 && c.Size != 0) || len(b) > gramChunkBytes || uint64(len(b)) > c.Size {
		return nil, errGramFileData
	}
	return b, nil
}

// GramAgentFileSample returns a bounded lazy thumbnail or text snippet for a Gram
// attachment in the active agent view, without marking anything read or mutating Gram state.
func (d *Desk) GramAgentFileSample(ctx context.Context, token, messageID string) (GramAgentFileSample, error) {
	if strings.TrimSpace(messageID) == "" {
		return GramAgentFileSample{Kind: "none"}, nil
	}
	v, err := d.gramAttachmentView(token, messageID)
	if err != nil {
		return GramAgentFileSample{}, err
	}
	l := v.at.link
	if l == nil {
		return GramAgentFileSample{}, errNotConnected
	}

	reqCtx, cancelView := viewRequest(ctx, v.ctx)
	defer cancelView()
	reqCtx, cancelTimeout := context.WithTimeout(reqCtx, gramAgentSampleTimeout)
	defer cancelTimeout()

	key := d.gramAgentCacheKey(l, messageID)

	// Fast path: already in local Gram download cache.
	if hit, ok := d.gramCache().Cached(key); ok {
		sample, err := gramSampleFromFile(hit.Path, hit.Name, hit.Mime)
		if err != nil {
			return GramAgentFileSample{Kind: "none"}, nil
		}
		if _, err := d.agentView(token); err != nil {
			return GramAgentFileSample{}, err
		}
		return sample, nil
	}

	ec, err := d.gramEngine(l)
	if err != nil {
		return GramAgentFileSample{}, err
	}
	chunk, err := ec.GramGetFileChunk(reqCtx, herdrapi.GramGetFileChunkParams{ID: messageID, Offset: 0})
	if err != nil {
		return GramAgentFileSample{}, err
	}
	firstBytes, err := decodeGramChunk(chunk)
	if err != nil {
		return GramAgentFileSample{}, err
	}
	normMime, maxBytes, kind, supported := classifyGramAttachment(chunk.Name, chunk.Mime)
	if !supported || kind == "media" || chunk.Size > maxBytes || (kind == "image" && chunk.Size > gramPreviewMaxBytes) {
		return GramAgentFileSample{Kind: "none"}, nil
	}

	switch kind {
	case "text":
		snippet, ok := extractTextSnippet(firstBytes)
		if !ok {
			return GramAgentFileSample{Kind: "none"}, nil
		}
		if _, err := d.agentView(token); err != nil {
			return GramAgentFileSample{}, err
		}
		return GramAgentFileSample{Kind: "text", Text: snippet}, nil
	case "image":
		var data []byte
		if uint64(len(firstBytes)) >= chunk.Size {
			data = firstBytes
		} else {
			g := d.gramFor(l)
			select {
			case g.slots <- struct{}{}:
			case <-reqCtx.Done():
				return GramAgentFileSample{}, reqCtx.Err()
			}
			cachedPath, _, _, fetchErr := d.gramAgentFetchFile(reqCtx, l, messageID, nil)
			<-g.slots
			if fetchErr != nil {
				return GramAgentFileSample{}, fetchErr
			}
			data, err = os.ReadFile(cachedPath)
			if err != nil {
				return GramAgentFileSample{}, err
			}
		}
		if err := validateChatFileContent(data, normMime, chatFileKindImage); err != nil {
			return GramAgentFileSample{Kind: "none"}, nil
		}
		if _, err := d.agentView(token); err != nil {
			return GramAgentFileSample{}, err
		}
		return GramAgentFileSample{
			Kind:    "image",
			DataURL: "data:" + imageMime(normMime) + ";base64," + base64.StdEncoding.EncodeToString(data),
		}, nil
	default:
		return GramAgentFileSample{Kind: "none"}, nil
	}
}

func gramSampleFromFile(filePath, name, mime string) (GramAgentFileSample, error) {
	info, err := os.Stat(filePath)
	if err != nil {
		return GramAgentFileSample{Kind: "none"}, err
	}
	normMime, maxBytes, kind, supported := classifyGramAttachment(name, mime)
	if !supported || kind == "media" || info.Size() < 0 || uint64(info.Size()) > maxBytes || (kind == "image" && uint64(info.Size()) > gramPreviewMaxBytes) {
		return GramAgentFileSample{Kind: "none"}, nil
	}
	switch kind {
	case "text":
		f, err := os.Open(filePath)
		if err != nil {
			return GramAgentFileSample{Kind: "none"}, err
		}
		defer f.Close()
		buf, err := io.ReadAll(io.LimitReader(f, gramAgentSnippetReadBytes))
		if err != nil {
			return GramAgentFileSample{Kind: "none"}, err
		}
		snippet, ok := extractTextSnippet(buf)
		if !ok {
			return GramAgentFileSample{Kind: "none"}, nil
		}
		return GramAgentFileSample{Kind: "text", Text: snippet}, nil
	case "image":
		data, err := os.ReadFile(filePath)
		if err != nil {
			return GramAgentFileSample{Kind: "none"}, err
		}
		if err := validateChatFileContent(data, normMime, chatFileKindImage); err != nil {
			return GramAgentFileSample{Kind: "none"}, nil
		}
		return GramAgentFileSample{
			Kind:    "image",
			DataURL: "data:" + imageMime(normMime) + ";base64," + base64.StdEncoding.EncodeToString(data),
		}, nil
	default:
		return GramAgentFileSample{Kind: "none"}, nil
	}
}

// GramAgentFilePreview loads a bounded previewable Gram attachment for ChatFilePreview
// through herdr's gram.get_file_chunk API (never raw remote file paths).
// Audio/video files stream into the disk download cache and return a range-capable MediaURL.
func (d *Desk) GramAgentFilePreview(ctx context.Context, token, messageID string) (ChatFile, error) {
	if strings.TrimSpace(messageID) == "" {
		return ChatFile{}, errors.New("Invalid attachment id.")
	}
	v, err := d.gramAttachmentView(token, messageID)
	if err != nil {
		return ChatFile{}, err
	}
	l := v.at.link
	if l == nil {
		return ChatFile{}, errNotConnected
	}

	reqCtx, cancelView := viewRequest(ctx, v.ctx)
	defer cancelView()
	reqCtx, cancelReq := context.WithCancel(reqCtx)
	defer cancelReq()
	defer d.trackPreviewCancel(token, messageID, cancelReq)()

	key := d.gramAgentCacheKey(l, messageID)

	if hit, ok := d.gramCache().Cached(key); ok {
		cf, err := d.gramPreviewFromFile(hit.Path, hit.Name, hit.Mime)
		if err != nil {
			return ChatFile{}, err
		}
		if _, err := d.agentView(token); err != nil {
			return ChatFile{}, err
		}
		return cf, nil
	}

	ec, err := d.gramEngine(l)
	if err != nil {
		return ChatFile{}, err
	}
	probeCtx, cancelProbe := context.WithTimeout(reqCtx, gramAgentFilesTimeout)
	chunk, err := ec.GramGetFileChunk(probeCtx, herdrapi.GramGetFileChunkParams{ID: messageID, Offset: 0})
	cancelProbe()
	if err != nil {
		if errors.Is(err, context.Canceled) {
			return ChatFile{}, errors.New("File preview was cancelled.")
		}
		var api *bridge.APIError
		if errors.As(err, &api) {
			return ChatFile{}, errors.New(api.Message)
		}
		return ChatFile{}, err
	}
	firstBytes, err := decodeGramChunk(chunk)
	if err != nil {
		return ChatFile{}, err
	}
	normMime, maxBytes, kind, supported := classifyGramAttachment(chunk.Name, chunk.Mime)
	if !supported {
		return ChatFile{}, errors.New(filepolicy.ReadErrors.UnsupportedType)
	}
	if chunk.Size > maxBytes {
		return ChatFile{}, chatFileTooLargeError(chunk.Name, int64(chunk.Size), int64(maxBytes))
	}

	name := strings.TrimSpace(chunk.Name)
	if name == "" {
		name = "attachment"
	}

	if kind == "media" {
		if chunk.Size == 0 {
			return ChatFile{}, errors.New("Empty media file cannot be previewed.")
		}
		dlCtx, cancelDL := context.WithTimeout(reqCtx, chatMediaTimeout)
		defer cancelDL()
		emitChatFileProgressState(token, messageID, 0, int64(chunk.Size), "downloading")
		cachedPath, _, _, err := d.gramAgentFetchFile(dlCtx, l, messageID, func(done, total uint64) {
			emitChatFileProgressState(token, messageID, int64(done), int64(total), "downloading")
		})
		if err != nil {
			return ChatFile{}, failGramPreviewProgress(token, messageID, chunk.Size, err)
		}
		if _, err := d.agentView(token); err != nil {
			emitChatFileProgressState(token, messageID, int64(chunk.Size), int64(chunk.Size), "cancelled")
			return ChatFile{}, err
		}
		info, err := os.Stat(cachedPath)
		if err != nil {
			emitChatFileProgressState(token, messageID, int64(chunk.Size), int64(chunk.Size), "failed")
			return ChatFile{}, err
		}
		if info.Size() <= 0 {
			emitChatFileProgressState(token, messageID, int64(chunk.Size), int64(chunk.Size), "failed")
			return ChatFile{}, errors.New("Empty media file cannot be previewed.")
		}
		if uint64(info.Size()) > maxBytes {
			emitChatFileProgressState(token, messageID, int64(chunk.Size), int64(chunk.Size), "failed")
			return ChatFile{}, chatFileTooLargeError(name, info.Size(), int64(maxBytes))
		}
		mediaURL, err := d.registerMediaFile(cachedPath, name, normMime, info.Size())
		if err != nil {
			emitChatFileProgressState(token, messageID, int64(chunk.Size), int64(chunk.Size), "failed")
			return ChatFile{}, err
		}
		emitChatFileProgressState(token, messageID, info.Size(), info.Size(), "done")
		return ChatFile{
			Name:     name,
			Mime:     normMime,
			Size:     info.Size(),
			MediaURL: mediaURL,
		}, nil
	}

	var data []byte
	if uint64(len(firstBytes)) >= chunk.Size {
		data = firstBytes
	} else {
		dlCtx, cancelDL := context.WithTimeout(reqCtx, gramAgentFilesTimeout)
		defer cancelDL()
		emitChatFileProgressState(token, messageID, 0, int64(chunk.Size), "downloading")
		cachedPath, _, _, err := d.gramAgentFetchFile(dlCtx, l, messageID, func(done, total uint64) {
			emitChatFileProgressState(token, messageID, int64(done), int64(total), "downloading")
		})
		if err != nil {
			return ChatFile{}, failGramPreviewProgress(token, messageID, chunk.Size, err)
		}
		emitChatFileProgressState(token, messageID, int64(chunk.Size), int64(chunk.Size), "done")
		data, err = os.ReadFile(cachedPath)
		if err != nil {
			return ChatFile{}, err
		}
	}
	if uint64(len(data)) > maxBytes {
		return ChatFile{}, chatFileTooLargeError(name, int64(len(data)), int64(maxBytes))
	}
	fileKind := chatFileKindText
	if kind == "image" {
		fileKind = chatFileKindImage
	}
	if err := validateChatFileContent(data, normMime, fileKind); err != nil {
		return ChatFile{}, err
	}
	if _, err := d.agentView(token); err != nil {
		return ChatFile{}, err
	}
	return ChatFile{
		Name:       name,
		Mime:       normMime,
		Size:       int64(len(data)),
		DataBase64: base64.StdEncoding.EncodeToString(data),
	}, nil
}

func failGramPreviewProgress(token, key string, total uint64, err error) error {
	state := "failed"
	if errors.Is(err, context.Canceled) {
		state = "cancelled"
	}
	emitChatFileProgressState(token, key, 0, int64(total), state)
	if errors.Is(err, context.Canceled) {
		return errors.New("File preview was cancelled.")
	}
	var api *bridge.APIError
	if errors.As(err, &api) {
		return errors.New(api.Message)
	}
	return err
}

func (d *Desk) gramPreviewFromFile(filePath, name, mime string) (ChatFile, error) {
	info, err := os.Stat(filePath)
	if err != nil {
		return ChatFile{}, err
	}
	normMime, maxBytes, kind, supported := classifyGramAttachment(name, mime)
	if !supported {
		return ChatFile{}, errors.New(filepolicy.ReadErrors.UnsupportedType)
	}
	cleanName := strings.TrimSpace(name)
	if cleanName == "" {
		cleanName = "attachment"
	}
	if info.Size() < 0 || uint64(info.Size()) > maxBytes {
		return ChatFile{}, chatFileTooLargeError(cleanName, info.Size(), int64(maxBytes))
	}
	if kind == "media" {
		if info.Size() == 0 {
			return ChatFile{}, errors.New("Empty media file cannot be previewed.")
		}
		mediaURL, err := d.registerMediaFile(filePath, cleanName, normMime, info.Size())
		if err != nil {
			return ChatFile{}, err
		}
		return ChatFile{
			Name:     cleanName,
			Mime:     normMime,
			Size:     info.Size(),
			MediaURL: mediaURL,
		}, nil
	}
	data, err := os.ReadFile(filePath)
	if err != nil {
		return ChatFile{}, err
	}
	fileKind := chatFileKindText
	if kind == "image" {
		fileKind = chatFileKindImage
	}
	if err := validateChatFileContent(data, normMime, fileKind); err != nil {
		return ChatFile{}, err
	}
	return ChatFile{
		Name:       cleanName,
		Mime:       normMime,
		Size:       int64(len(data)),
		DataBase64: base64.StdEncoding.EncodeToString(data),
	}, nil
}

// GramAgentFileOpen opens a Gram attachment for the active agent view with the
// system opener, reusing the Gram download cache while keeping errors local to
// the caller (never mutating Gram's banner). Programs and scripts stay save-only.
func (d *Desk) GramAgentFileOpen(ctx context.Context, token, messageID string) error {
	if strings.TrimSpace(messageID) == "" {
		return errors.New("Invalid attachment id.")
	}
	v, err := d.gramAttachmentView(token, messageID)
	if err != nil {
		return err
	}
	l := v.at.link
	if l == nil {
		return errNotConnected
	}
	reqCtx, cancelView := viewRequest(ctx, v.ctx)
	defer cancelView()

	key := d.gramAgentCacheKey(l, messageID)
	if hit, ok := d.gramCache().Cached(key); ok {
		if !gramstore.Openable(hit.Name) {
			return errSaveOnly
		}
		return d.openPath(hit.Path)
	}
	cachedPath, name, _, err := d.gramAgentFetchFile(reqCtx, l, messageID, nil)
	if err != nil {
		var api *bridge.APIError
		if errors.As(err, &api) {
			return errors.New(api.Message)
		}
		return err
	}
	if !gramstore.Openable(name) {
		return errSaveOnly
	}
	return d.openPath(cachedPath)
}

// GramAgentFileSave saves a Gram attachment for the active agent view where the
// save dialog chooses, reusing the Gram download cache and keeping errors local.
func (d *Desk) GramAgentFileSave(ctx context.Context, token, messageID, fallbackName string) error {
	if strings.TrimSpace(messageID) == "" {
		return errors.New("Invalid attachment id.")
	}
	v, err := d.gramAttachmentView(token, messageID)
	if err != nil {
		return err
	}
	l := v.at.link
	if l == nil {
		return errNotConnected
	}
	reqCtx, cancelView := viewRequest(ctx, v.ctx)
	defer cancelView()

	key := d.gramAgentCacheKey(l, messageID)
	name := strings.TrimSpace(fallbackName)
	if hit, ok := d.gramCache().Cached(key); ok && strings.TrimSpace(hit.Name) != "" {
		name = hit.Name
	}
	if name == "" {
		ec, err := d.gramEngine(l)
		if err != nil {
			return err
		}
		chunk, err := ec.GramGetFileChunk(reqCtx, herdrapi.GramGetFileChunkParams{ID: messageID, Offset: 0})
		if err != nil {
			var api *bridge.APIError
			if errors.As(err, &api) {
				return errors.New(api.Message)
			}
			return err
		}
		name = strings.TrimSpace(chunk.Name)
	}
	dest, err := d.saveDialog(reqCtx, gramstore.SafeFileName(name))
	if err != nil || dest == "" {
		return err
	}
	src, _, _, err := d.gramAgentFetchFile(reqCtx, l, messageID, nil)
	if err != nil {
		var api *bridge.APIError
		if errors.As(err, &api) {
			return errors.New(api.Message)
		}
		return err
	}
	return copyFileAtomic(src, dest)
}

func (d *Desk) gramAgentCacheKey(l *link, messageID string) string {
	g := d.gramFor(l)
	if g.prefix != "" {
		return g.prefix + messageID
	}
	if l != nil && l.guest != nil && l.grantID != "" {
		return l.grantID + guestGramSep + messageID
	}
	return messageID
}

func (d *Desk) gramAgentFetchFile(ctx context.Context, l *link, messageID string, onProgress func(done, total uint64)) (string, string, string, error) {
	g := d.gramFor(l)
	g.mu.Lock()
	linked := g.link == l
	g.mu.Unlock()
	if linked {
		return d.gramFetchWithProgress(ctx, l, messageID, 0, onProgress)
	}
	key := d.gramAgentCacheKey(l, messageID)
	cache := d.gramCache()
	if hit, ok := cache.Cached(key); ok {
		return hit.Path, hit.Name, hit.Mime, nil
	}
	ec, err := d.gramEngine(l)
	if err != nil {
		return "", "", "", err
	}
	if err := os.MkdirAll(d.chatMediaPartialDir(), 0o700); err != nil {
		return "", "", "", err
	}
	tmp, err := os.CreateTemp(d.chatMediaPartialDir(), "gram-agent-*")
	if err != nil {
		return "", "", "", err
	}
	keepTmp := false
	defer func() {
		if !keepTmp {
			_ = tmp.Close()
			_ = os.Remove(tmp.Name())
		}
	}()
	progress := onProgress
	if progress == nil {
		progress = func(uint64, uint64) {}
	}
	name, mime, err := gramReadChunks(ctx, func(off uint64) (herdrapi.ResponseResultGramFileChunk, error) {
		return ec.GramGetFileChunk(ctx, herdrapi.GramGetFileChunkParams{ID: messageID, Offset: off})
	}, 0, tmp, progress)
	if err != nil {
		return "", "", "", err
	}
	if err := tmp.Close(); err != nil {
		return "", "", "", err
	}
	if hit, ok := cache.StoreMoving(tmp.Name(), key, name, mime); ok {
		keepTmp = true
		return hit.Path, hit.Name, hit.Mime, nil
	}
	// Not cached (an empty file, or the cache could not commit it, which
	// gives the download back): use the downloaded temp file directly.
	if _, err := os.Stat(tmp.Name()); err != nil {
		return "", "", "", err
	}
	keepTmp = true
	return tmp.Name(), name, mime, nil
}

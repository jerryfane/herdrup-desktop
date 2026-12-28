package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"log"
	"os"
	"path"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/egoist/mygo"
	"github.com/jerryfane/herdrup-desktop/internal/bridge"
	"github.com/jerryfane/herdrup-desktop/internal/engine"
	"github.com/jerryfane/herdrup-desktop/internal/filepolicy"
	"github.com/jerryfane/herdrup-desktop/internal/gramstore"
	"github.com/jerryfane/herdrup-desktop/internal/herdrapi"
)

const (
	maxChatFilePathBytes     = 4096
	maxChatTextFileBytes     = 2 << 20                // 2 MiB for text/source/HTML/Markdown/SVG
	maxChatImageFileBytes    = 10 << 20               // 10 MiB for PNG/WebP/JPEG/GIF (uncompressed decode limit)
	maxChatOfficeFileBytes   = 25 << 20               // 25 MiB for DOCX/XLSX/PPTX
	maxChatDocumentFileBytes = 50 << 20               // 50 MiB for PDF
	maxChatMediaFileBytes    = gramstore.MaxFileBytes // 100 MiB for streamed audio/video media playback and archives
	chatFileTimeout          = 15 * time.Second
	chatMediaTimeout         = 3 * time.Minute
)

// ChatFileProgress carries chunked download progress for a ChatTools file or
// Gram attachment preview.
type ChatFileProgress struct {
	Token string `json:"token"`
	Key   string `json:"key"`
	Done  int64  `json:"done"`
	Total int64  `json:"total"`
	State string `json:"state"`
	Label string `json:"label"`
}

// ChatFileProgressChanged broadcasts progress while a large preview streams to disk.
var ChatFileProgressChanged = mygo.NewEvent[ChatFileProgress]("chat-file:progress")

var emitChatFileProgress = func(p ChatFileProgress) { _ = ChatFileProgressChanged.Broadcast(p) }

type writerFunc func([]byte) (int, error)

func (f writerFunc) Write(p []byte) (int, error) { return f(p) }

func emitChatFileProgressState(token, key string, done, total int64, state string) {
	var label string
	if total > 0 {
		label = gramstore.DownloadedLabel(uint64(max(0, done)), uint64(total))
	}
	emitChatFileProgress(ChatFileProgress{
		Token: token,
		Key:   key,
		Done:  done,
		Total: total,
		State: state,
		Label: label,
	})
}

// ChatFile is a bounded regular file read from the active agent's SSH host for
// explicit owner-initiated preview in the native desktop ChatView sidebar.
// Audio/video files stream to a disk cache and populate MediaURL instead of DataBase64.
type ChatFile struct {
	Name       string `json:"name"`
	Mime       string `json:"mime"`
	Size       int64  `json:"size"`
	DataBase64 string `json:"dataBase64"`
	MediaURL   string `json:"mediaUrl,omitempty"`
}

// ChatFileStat holds metadata for one regular file without reading its content.
type ChatFileStat struct {
	Path           string `json:"path"`
	Name           string `json:"name"`
	Mime           string `json:"mime"`
	Size           int64  `json:"size"`
	ModifiedUnixMs int64  `json:"modifiedUnixMs"`
	Version        string `json:"version"`
}

// ChatFileRange holds one bounded byte range (up to 1 MiB) of a regular file.
type ChatFileRange struct {
	Offset     int64  `json:"offset"`
	Size       int64  `json:"size"`
	DataBase64 string `json:"dataBase64"`
	EOF        bool   `json:"eof"`
	Version    string `json:"version"`
}

// AgentFileItem is one file named or sent by the agent in this conversation.
type AgentFileItem struct {
	ID          string  `json:"id"`
	Title       string  `json:"title"`
	Path        string  `json:"path"`
	Kind        string  `json:"kind"`
	Mime        string  `json:"mime"`
	Size        *uint64 `json:"size,omitempty"`
	NamedUnixMs uint64  `json:"namedUnixMs"`
	Exists      bool    `json:"exists"`
}

// AgentFilesResult is the result of Desk.ChatAgentFiles.
// Supported is false when the server does not advertise capabilities.agent_files.
type AgentFilesResult struct {
	Supported bool            `json:"supported"`
	Files     []AgentFileItem `json:"files"`
	Revision  uint64          `json:"revision"`
	Before    string          `json:"before,omitempty"`
}

// ChatAgentFiles lists files the agent named or sent in the active conversation
// via herdr `agent.files` (gated by capabilities.agent_files).
// When the server does not advertise `agent_files`, Supported is false and no error is returned.
func (d *Desk) ChatAgentFiles(ctx context.Context, token, before string, limit int) (AgentFilesResult, error) {
	v, l, _, err := d.chatFileView(token)
	if err != nil {
		return AgentFilesResult{}, err
	}
	client := v.client
	if client == nil && l.watch != nil {
		client = l.watch.client
	}
	if client == nil {
		return AgentFilesResult{Supported: false, Files: []AgentFileItem{}}, nil
	}
	reqCtx, cancelView := viewRequest(ctx, v.ctx)
	defer cancelView()
	if !client.SupportsAgentFiles(reqCtx) {
		return AgentFilesResult{Supported: false, Files: []AgentFileItem{}}, nil
	}
	target, err := v.viewTarget()
	if err != nil {
		return AgentFilesResult{}, err
	}
	params := engine.AgentFilesParams{Target: target}
	if strings.TrimSpace(before) != "" {
		b := strings.TrimSpace(before)
		params.Before = &b
	}
	if limit > 0 {
		if limit > 200 {
			limit = 200
		}
		l32 := uint32(limit)
		params.Limit = &l32
	}
	readCtx, cancelTimeout := context.WithTimeout(reqCtx, chatFileTimeout)
	defer cancelTimeout()
	res, err := client.AgentFiles(readCtx, params)
	if err != nil {
		return AgentFilesResult{}, err
	}
	out := make([]AgentFileItem, 0, len(res.Files))
	for _, f := range res.Files {
		out = append(out, AgentFileItem{
			ID:          f.ID,
			Title:       f.Title,
			Path:        f.Path,
			Kind:        f.Kind,
			Mime:        f.Mime,
			Size:        f.Size,
			NamedUnixMs: f.NamedUnixMs,
			Exists:      f.Exists,
		})
	}
	beforeOut := ""
	if res.Before != nil {
		beforeOut = *res.Before
	}
	return AgentFilesResult{
		Supported: true,
		Files:     out,
		Revision:  res.Revision,
		Before:    beforeOut,
	}, nil
}

func chatFileTooLargeError(name string, size, limit int64) error {
	clean := strings.TrimSpace(name)
	if clean == "" {
		clean = "File"
	}
	if size > 0 {
		return fmt.Errorf("%s (%s) exceeds the %s preview limit.", clean, gramstore.DisplaySize(uint64(size)), gramstore.DisplaySize(uint64(limit)))
	}
	return fmt.Errorf("%s exceeds the %s preview limit.", clean, gramstore.DisplaySize(uint64(limit)))
}

// ChatFile reads one bounded regular file referenced in chat from the active
// owner agent's already-established SSH connection, or for a guest when the
// server advertises `guest_tools` and `fs_read_file`, through `fs.read_file`
// scoped to the granted agent's working directory (with `gram.get_file_chunk`
// fallback for Gram attachment download paths when `share_gram` is enabled).
// Federated peer agents, URLs, symlinks, dotfiles, secrets, and unsupported
// file types are refused.
func (d *Desk) ChatFile(ctx context.Context, token, filePath string) (ChatFile, error) {
	v, l, cwd, err := d.chatFileView(token)
	if err != nil {
		return ChatFile{}, err
	}
	if v.Guest || l.guest != nil {
		return d.guestChatFile(ctx, v, l, token, cwd, filePath)
	}
	if l.client == nil {
		return ChatFile{}, errors.New("File preview is only available for your own SSH connections.")
	}
	if !v.guestShare.own {
		return ChatFile{}, errors.New("File preview is not available for federated peer agents.")
	}
	sshClient, viewCtx := l.client, v.ctx

	spec, err := validateChatFileRequest(filePath, cwd)
	if err != nil {
		return ChatFile{}, err
	}
	if spec.isRelative && spec.cwd == "" {
		return ChatFile{}, errors.New("Agent working directory is unavailable for relative paths.")
	}

	reqCtx, cancelView := viewRequest(ctx, viewCtx)
	defer cancelView()
	reqCtx, cancelReq := context.WithCancel(reqCtx)
	defer cancelReq()
	defer d.trackPreviewCancel(token, filePath, cancelReq)()

	if spec.kind == chatFileKindMedia {
		return d.streamChatMediaFile(reqCtx, sshClient, token, filePath, spec)
	}

	reqCtx, cancelTimeout := context.WithTimeout(reqCtx, chatFileTimeout)
	defer cancelTimeout()

	res, err := sshClient.ReadFile(reqCtx, spec.cwd, spec.reqPath, spec.maxBytes)
	if err != nil {
		return ChatFile{}, mapChatFileReadError(err, path.Base(spec.reqPath), spec.maxBytes)
	}

	// Ensure the view did not close or switch while the remote read was in flight.
	if _, err := d.agentView(token); err != nil {
		return ChatFile{}, err
	}

	realSpec, err := validateResolvedChatFile(res.RealPath, res.RealCwd, spec.isRelative)
	if err != nil {
		return ChatFile{}, err
	}
	if int64(len(res.Data)) > realSpec.maxBytes {
		return ChatFile{}, chatFileTooLargeError(path.Base(res.RealPath), int64(len(res.Data)), realSpec.maxBytes)
	}
	if err := validateChatFileContent(res.Data, realSpec.mime, realSpec.kind); err != nil {
		return ChatFile{}, err
	}

	return ChatFile{
		Name:       path.Base(res.RealPath),
		Mime:       realSpec.mime,
		Size:       int64(len(res.Data)),
		DataBase64: base64.StdEncoding.EncodeToString(res.Data),
	}, nil
}

// ChatFileStat returns metadata (size, mime, modified time, version) for one
// regular file without transferring its bytes.
func (d *Desk) ChatFileStat(ctx context.Context, token, filePath string) (ChatFileStat, error) {
	v, l, cwd, err := d.chatFileView(token)
	if err != nil {
		return ChatFileStat{}, err
	}
	if v.Guest || l.guest != nil {
		return d.guestChatFileStat(ctx, v, l, cwd, filePath)
	}
	if l.client == nil {
		return ChatFileStat{}, errors.New("File preview is only available for your own SSH connections.")
	}
	if !v.guestShare.own {
		return ChatFileStat{}, errors.New("File preview is not available for federated peer agents.")
	}
	spec, err := validateChatFileRequest(filePath, cwd)
	if err != nil {
		return ChatFileStat{}, err
	}
	if spec.isRelative && spec.cwd == "" {
		return ChatFileStat{}, errors.New("Agent working directory is unavailable for relative paths.")
	}
	reqCtx, cancelView := viewRequest(ctx, v.ctx)
	defer cancelView()
	reqCtx, cancelTimeout := context.WithTimeout(reqCtx, chatFileTimeout)
	defer cancelTimeout()

	if st, done, err := d.bridgeFileStat(reqCtx, token, v, spec, cwd); done {
		return st, err
	}

	res, err := l.client.StatFile(reqCtx, spec.cwd, spec.reqPath)
	if err != nil {
		return ChatFileStat{}, mapChatFileReadError(err, path.Base(spec.reqPath), spec.maxBytes)
	}
	if _, err := d.agentView(token); err != nil {
		return ChatFileStat{}, err
	}
	realSpec, err := validateResolvedChatFile(res.RealPath, res.RealCwd, spec.isRelative)
	if err != nil {
		return ChatFileStat{}, err
	}
	return ChatFileStat{
		Path:           res.RealPath,
		Name:           path.Base(res.RealPath),
		Mime:           realSpec.mime,
		Size:           res.Size,
		ModifiedUnixMs: res.ModTimeNs / int64(time.Millisecond),
		Version:        res.Version,
	}, nil
}

// ChatFileRange reads one bounded byte range (up to 1 MiB) from a regular file.
func (d *Desk) ChatFileRange(ctx context.Context, token, filePath string, offset, length int64, version string) (ChatFileRange, error) {
	v, l, cwd, err := d.chatFileView(token)
	if err != nil {
		return ChatFileRange{}, err
	}
	if v.Guest || l.guest != nil {
		return d.guestChatFileRange(ctx, v, cwd, filePath, offset, length, version)
	}
	if l.client == nil {
		return ChatFileRange{}, errors.New("File preview is only available for your own SSH connections.")
	}
	if !v.guestShare.own {
		return ChatFileRange{}, errors.New("File preview is not available for federated peer agents.")
	}
	spec, err := validateChatFileRequest(filePath, cwd)
	if err != nil {
		return ChatFileRange{}, err
	}
	if spec.isRelative && spec.cwd == "" {
		return ChatFileRange{}, errors.New("Agent working directory is unavailable for relative paths.")
	}
	if offset < 0 {
		return ChatFileRange{}, errors.New("Invalid range offset.")
	}
	if length <= 0 || length > bridge.MaxReadRangeBytes {
		length = bridge.MaxReadRangeBytes
	}
	reqCtx, cancelView := viewRequest(ctx, v.ctx)
	defer cancelView()
	reqCtx, cancelTimeout := context.WithTimeout(reqCtx, chatFileTimeout)
	defer cancelTimeout()

	if r, done, err := d.bridgeFileRange(reqCtx, token, v, spec, cwd, offset, length, version); done {
		return r, err
	}

	res, err := l.client.ReadFileRange(reqCtx, spec.cwd, spec.reqPath, offset, length, version)
	if err != nil {
		if errors.Is(err, bridge.ErrFileChanged) {
			return ChatFileRange{}, errors.New("file_changed")
		}
		return ChatFileRange{}, mapChatFileReadError(err, path.Base(spec.reqPath), spec.maxBytes)
	}
	if _, err := d.agentView(token); err != nil {
		return ChatFileRange{}, err
	}
	if _, err := validateResolvedChatFile(res.RealPath, res.RealCwd, spec.isRelative); err != nil {
		return ChatFileRange{}, err
	}
	return ChatFileRange{
		Offset:     res.Offset,
		Size:       res.Size,
		DataBase64: base64.StdEncoding.EncodeToString(res.Data),
		EOF:        res.EOF,
		Version:    res.Version,
	}, nil
}

// bridgeFileStat stats an owner's file with fs.stat_file on the open --multi
// bridge, so that file cards take no SSH session channel of their own. The
// server resolves links, and the resolved path passes the same checks as the
// SSH route's. done is false when the SSH route must answer: an older herdr, or
// a relative path whose working directory may itself be a link.
func (d *Desk) bridgeFileStat(ctx context.Context, token string, v *interaction, spec chatFileSpec, cwd string) (st ChatFileStat, done bool, err error) {
	if v.client == nil || !v.client.SupportsFsReadRange(ctx) {
		return ChatFileStat{}, false, nil
	}
	target, err := v.viewTarget()
	if err != nil {
		return ChatFileStat{}, false, nil
	}
	res, err := v.client.FsStatFile(ctx, engine.FsStatFileParams{Path: spec.reqPath, Target: &target})
	if err != nil {
		if spec.isRelative && ctx.Err() == nil {
			return ChatFileStat{}, false, nil // a sleeping agent has no working directory there
		}
		return ChatFileStat{}, true, mapFsReadFileError(err, path.Base(spec.reqPath), spec.maxBytes)
	}
	if _, err := d.agentView(token); err != nil {
		return ChatFileStat{}, true, err
	}
	realSpec, err := validateResolvedChatFile(res.Path, cwd, spec.isRelative)
	if err != nil {
		if spec.isRelative {
			return ChatFileStat{}, false, nil
		}
		return ChatFileStat{}, true, err
	}
	mime := strings.TrimSpace(res.Mime)
	if mime == "" || mime == "application/octet-stream" {
		mime = realSpec.mime
	}
	v.rememberCheckedFile(spec.reqPath, res.Version)
	return ChatFileStat{
		Path:           res.Path,
		Name:           path.Base(res.Path),
		Mime:           mime,
		Size:           int64(res.Size),
		ModifiedUnixMs: res.ModifiedUnixMs,
		Version:        res.Version,
	}, true, nil
}

// bridgeFileRange reads a range of an owner's file with fs.read_range on the
// open --multi bridge. That reply names no path, so a range is only asked for
// with the version of a file whose resolved path passed bridgeFileStat: the
// version holds the file's identity (device and inode), and the server refuses
// any other file. done is as in bridgeFileStat.
func (d *Desk) bridgeFileRange(ctx context.Context, token string, v *interaction, spec chatFileSpec, cwd string, offset, length int64, version string) (r ChatFileRange, done bool, err error) {
	if v.client == nil || !v.client.SupportsFsReadRange(ctx) {
		return ChatFileRange{}, false, nil
	}
	target, err := v.viewTarget()
	if err != nil {
		return ChatFileRange{}, false, nil
	}
	for {
		checked := v.checkedFile(spec.reqPath)
		fresh := checked == "" || version != "" && version != checked
		if fresh {
			st, done, err := d.bridgeFileStat(ctx, token, v, spec, cwd)
			if !done || err != nil {
				return ChatFileRange{}, done, err
			}
			if checked = st.Version; checked == "" {
				return ChatFileRange{}, false, nil
			}
			if version != "" && version != checked {
				return ChatFileRange{}, true, errors.New("file_changed")
			}
		}
		res, err := v.client.FsReadRange(ctx, engine.FsReadRangeParams{
			Path: spec.reqPath, Target: &target, Offset: uint64(offset), Length: uint64(length), Version: checked,
		})
		if err != nil {
			var api *bridge.APIError
			if errors.As(err, &api) && api.Code == "file_changed" {
				v.rememberCheckedFile(spec.reqPath, "")
				if version == "" && !fresh {
					continue // the caller takes any version: check the new file once
				}
				return ChatFileRange{}, true, errors.New("file_changed")
			}
			return ChatFileRange{}, true, mapFsReadFileError(err, path.Base(spec.reqPath), spec.maxBytes)
		}
		if _, err := d.agentView(token); err != nil {
			return ChatFileRange{}, true, err
		}
		return ChatFileRange{
			Offset:     int64(res.Offset),
			Size:       int64(res.Size),
			DataBase64: res.BytesBase64,
			EOF:        res.EOF,
			Version:    res.Version,
		}, true, nil
	}
}

// maxCheckedFiles bounds the files one view remembers as checked.
const maxCheckedFiles = 256

func (v *interaction) checkedFile(reqPath string) string {
	v.mu.Lock()
	defer v.mu.Unlock()
	return v.checkedFiles[reqPath]
}

// rememberCheckedFile keeps the version whose resolved path was checked; an
// empty version forgets the file.
func (v *interaction) rememberCheckedFile(reqPath, version string) {
	v.mu.Lock()
	defer v.mu.Unlock()
	if version == "" {
		delete(v.checkedFiles, reqPath)
		return
	}
	if v.checkedFiles == nil || len(v.checkedFiles) >= maxCheckedFiles {
		v.checkedFiles = make(map[string]string)
	}
	v.checkedFiles[reqPath] = version
}

func (d *Desk) guestChatFileStat(ctx context.Context, v *interaction, l *link, cwd, filePath string) (ChatFileStat, error) {
	reqCtx, cancelView := viewRequest(ctx, v.ctx)
	defer cancelView()
	spec, err := validateChatFileRequest(filePath, cwd)
	if err != nil {
		return ChatFileStat{}, err
	}
	target, err := v.viewTarget()
	if err != nil {
		return ChatFileStat{}, err
	}
	if v.client != nil && v.client.SupportsFsReadRange(reqCtx) {
		readCtx, cancelTimeout := context.WithTimeout(reqCtx, chatFileTimeout)
		defer cancelTimeout()
		res, err := v.client.FsStatFile(readCtx, engine.FsStatFileParams{Path: spec.reqPath, Target: &target})
		if err != nil {
			// Only the whole-file reader can resolve an attachment missing on disk.
			if guestGramFallbackID(err, filePath, l) != "" && v.client.SupportsGuestTools(reqCtx) && v.client.SupportsFsReadFile(reqCtx) {
				return ChatFileStat{}, errors.New("fs_read_range_unsupported")
			}
			return ChatFileStat{}, mapFsReadFileError(err, path.Base(spec.reqPath), spec.maxBytes)
		}
		mime := strings.TrimSpace(res.Mime)
		if mime == "" || mime == "application/octet-stream" {
			mime = spec.mime
		}
		name := strings.TrimSpace(res.Name)
		if name == "" {
			name = path.Base(spec.reqPath)
		}
		return ChatFileStat{
			Path:           res.Path,
			Name:           name,
			Mime:           mime,
			Size:           int64(res.Size),
			ModifiedUnixMs: res.ModifiedUnixMs,
			Version:        res.Version,
		}, nil
	}
	// When the server lacks fs_read_range, do not download the entire file inside stat;
	// signal the caller to fall back to a single ChatFile read instead.
	if v.client == nil || !v.client.SupportsGuestTools(reqCtx) || !v.client.SupportsFsReadFile(reqCtx) {
		return ChatFileStat{}, errors.New("File preview is only available for your own SSH connections.")
	}
	return ChatFileStat{}, errors.New("fs_read_range_unsupported")
}

func (d *Desk) guestChatFileRange(ctx context.Context, v *interaction, cwd, filePath string, offset, length int64, version string) (ChatFileRange, error) {
	reqCtx, cancelView := viewRequest(ctx, v.ctx)
	defer cancelView()
	spec, err := validateChatFileRequest(filePath, cwd)
	if err != nil {
		return ChatFileRange{}, err
	}
	if offset < 0 {
		return ChatFileRange{}, errors.New("Invalid range offset.")
	}
	if length <= 0 || length > bridge.MaxReadRangeBytes {
		length = bridge.MaxReadRangeBytes
	}
	target, err := v.viewTarget()
	if err != nil {
		return ChatFileRange{}, err
	}
	if v.client != nil && v.client.SupportsFsReadRange(reqCtx) {
		readCtx, cancelTimeout := context.WithTimeout(reqCtx, chatFileTimeout)
		defer cancelTimeout()
		res, err := v.client.FsReadRange(readCtx, engine.FsReadRangeParams{
			Path:    spec.reqPath,
			Target:  &target,
			Offset:  uint64(offset),
			Length:  uint64(length),
			Version: version,
		})
		if err != nil {
			var api *bridge.APIError
			if errors.As(err, &api) && api.Code == "file_changed" {
				return ChatFileRange{}, errors.New("file_changed")
			}
			return ChatFileRange{}, mapFsReadFileError(err, path.Base(spec.reqPath), spec.maxBytes)
		}
		return ChatFileRange{
			Offset:     int64(res.Offset),
			Size:       int64(res.Size),
			DataBase64: res.BytesBase64,
			EOF:        res.EOF,
			Version:    res.Version,
		}, nil
	}
	// When the server lacks fs_read_range, do not re-download the entire file on every chunk;
	// signal the caller to fall back to a single ChatFile read instead.
	if v.client == nil || !v.client.SupportsGuestTools(reqCtx) || !v.client.SupportsFsReadFile(reqCtx) {
		return ChatFileRange{}, errors.New("File preview is only available for your own SSH connections.")
	}
	return ChatFileRange{}, errors.New("fs_read_range_unsupported")
}

func (d *Desk) streamChatMediaFile(ctx context.Context, sshClient *bridge.Client, token, filePath string, spec chatFileSpec) (ChatFile, error) {
	reqCtx, cancelTimeout := context.WithTimeout(ctx, chatMediaTimeout)
	defer cancelTimeout()

	gen := d.gramCacheGen.Load()
	cache := d.chatMediaCache()

	var (
		tmp           *os.File
		cachedHit     gramstore.CachedFile
		fromCache     bool
		realSpec      chatFileSpec
		cacheKey      string
		headerErr     error
		headerErrView bool
		lastEmit      time.Time
		lastDone      int64
		totalBytes    int64
	)
	defer func() {
		if tmp != nil {
			_ = tmp.Close()
			_ = os.Remove(tmp.Name())
		}
	}()

	emitChatFileProgressState(token, filePath, 0, 0, "downloading")

	meta, err := sshClient.ReadFileTo(reqCtx, spec.cwd, spec.reqPath, spec.maxBytes, writerFunc(func(p []byte) (int, error) {
		return tmp.Write(p)
	}), func(h bridge.ReadFileMeta) (bool, error) {
		totalBytes = h.Size
		if _, verr := d.agentView(token); verr != nil {
			headerErr = verr
			headerErrView = true
			return false, verr
		}
		rs, verr := validateResolvedChatFile(h.RealPath, h.RealCwd, spec.isRelative)
		if verr != nil {
			headerErr = verr
			return false, verr
		}
		if h.Size <= 0 {
			headerErr = errors.New("Empty media file cannot be previewed.")
			return false, headerErr
		}
		if h.Size > rs.maxBytes {
			headerErr = chatFileTooLargeError(path.Base(h.RealPath), h.Size, rs.maxBytes)
			return false, headerErr
		}
		realSpec = rs
		cacheKey = chatMediaCacheKey(h.RealPath, h.ModTimeNs, h.Size)
		if hit, ok := cache.Cached(cacheKey); ok {
			cachedHit = hit
			fromCache = true
			return false, nil
		}
		if merr := os.MkdirAll(d.chatMediaPartialDir(), 0o700); merr != nil {
			headerErr = fmt.Errorf("Could not prepare media cache: %w", merr)
			return false, headerErr
		}
		f, cerr := os.CreateTemp(d.chatMediaPartialDir(), "media-*")
		if cerr != nil {
			headerErr = fmt.Errorf("Could not create media cache file: %w", cerr)
			return false, headerErr
		}
		tmp = f
		return true, nil
	}, func(done, total int64) {
		now := time.Now()
		if done == 0 || done == total || done-lastDone >= 256<<10 || now.Sub(lastEmit) >= 50*time.Millisecond {
			lastEmit = now
			lastDone = done
			emitChatFileProgressState(token, filePath, done, total, "downloading")
		}
	})
	if tmp != nil {
		if cerr := tmp.Close(); err == nil {
			err = cerr
		}
	}
	if err != nil {
		state := "failed"
		if headerErrView || errors.Is(err, context.Canceled) {
			state = "cancelled"
		}
		emitChatFileProgressState(token, filePath, lastDone, totalBytes, state)
		if headerErr != nil {
			return ChatFile{}, headerErr
		}
		return ChatFile{}, mapChatFileReadError(err, path.Base(spec.reqPath), spec.maxBytes)
	}

	if _, err := d.agentView(token); err != nil {
		emitChatFileProgressState(token, filePath, meta.Size, meta.Size, "cancelled")
		return ChatFile{}, err
	}

	name := path.Base(meta.RealPath)
	if !fromCache {
		hit, ok := cache.Cached(cacheKey)
		created := false
		if !ok {
			hit, ok = cache.StoreMoving(tmp.Name(), cacheKey, name, realSpec.mime)
			created = ok
		}
		if d.gramCacheGen.Load() != gen {
			if created {
				cache.Remove(cacheKey)
			}
			emitChatFileProgressState(token, filePath, meta.Size, meta.Size, "cancelled")
			return ChatFile{}, errNotConnected
		}
		if !ok {
			emitChatFileProgressState(token, filePath, meta.Size, meta.Size, "failed")
			return ChatFile{}, errors.New("Could not cache media file for preview.")
		}
		cachedHit = hit
	} else if d.gramCacheGen.Load() != gen {
		emitChatFileProgressState(token, filePath, meta.Size, meta.Size, "cancelled")
		return ChatFile{}, errNotConnected
	}

	mediaURL, err := d.registerMediaFile(cachedHit.Path, name, realSpec.mime, meta.Size)
	if err != nil {
		emitChatFileProgressState(token, filePath, meta.Size, meta.Size, "failed")
		return ChatFile{}, err
	}
	emitChatFileProgressState(token, filePath, meta.Size, meta.Size, "done")
	return ChatFile{
		Name:     name,
		Mime:     realSpec.mime,
		Size:     meta.Size,
		MediaURL: mediaURL,
	}, nil
}

func chatMediaCacheKey(realPath string, modTimeNs, size int64) string {
	sum := sha256.Sum256([]byte(realPath + "\x00" + strconv.FormatInt(modTimeNs, 10) + "\x00" + strconv.FormatInt(size, 10)))
	return "cwd-" + hex.EncodeToString(sum[:16])
}

func (d *Desk) activeViewLinkLocked(token string) (*interaction, *link, error) {
	v := d.interaction
	if v == nil || v.Token != token || !d.currentLocked(v.at) || v.ctx.Err() != nil {
		return nil, nil, errors.New("agent view changed; request was not sent")
	}
	return v, d.link, nil
}

func (d *Desk) chatFileView(token string) (*interaction, *link, string, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	v, l, err := d.activeViewLinkLocked(token)
	if err != nil {
		return nil, nil, "", err
	}
	if l == nil {
		return nil, nil, "", errors.New("File preview is only available for your own SSH connections.")
	}
	cwd := v.cwd
	if i := slices.IndexFunc(l.agents, func(a herdrapi.AgentInfo) bool { return a.PaneID == v.PaneID }); i >= 0 {
		if l.agents[i].Cwd != nil && *l.agents[i].Cwd != "" {
			cwd = *l.agents[i].Cwd
		}
	}
	return v, l, cwd, nil
}

func (d *Desk) guestChatFile(ctx context.Context, v *interaction, l *link, token, cwd, filePath string) (ChatFile, error) {
	reqCtx, cancelView := viewRequest(ctx, v.ctx)
	defer cancelView()
	reqCtx, cancelReq := context.WithCancel(reqCtx)
	defer cancelReq()
	defer d.trackPreviewCancel(token, filePath, cancelReq)()

	if v.client == nil || !v.client.SupportsGuestTools(reqCtx) || !v.client.SupportsFsReadFile(reqCtx) {
		return ChatFile{}, errors.New("File preview is only available for your own SSH connections.")
	}
	spec, err := validateChatFileRequest(filePath, cwd)
	if err != nil {
		return ChatFile{}, err
	}
	target, err := v.viewTarget()
	if err != nil {
		return ChatFile{}, err
	}

	readCtx, cancelTimeout := context.WithTimeout(reqCtx, chatFileTimeout)
	defer cancelTimeout()

	maxBytes := uint64(spec.maxBytes)
	res, err := v.client.FsReadFile(readCtx, engine.FsReadFileParams{
		Path:     spec.reqPath,
		Target:   &target,
		MaxBytes: &maxBytes,
	})
	if err != nil {
		if msgID := guestGramFallbackID(err, filePath, l); msgID != "" {
			return d.guestGramDownloadPreview(reqCtx, l, token, msgID)
		}
		return ChatFile{}, mapFsReadFileError(err, path.Base(spec.reqPath), spec.maxBytes)
	}
	if _, err := d.agentView(token); err != nil {
		return ChatFile{}, err
	}
	data, err := base64.StdEncoding.DecodeString(res.DataBase64)
	if err != nil {
		return ChatFile{}, errors.New("Could not decode file payload from server.")
	}
	if int64(len(data)) > spec.maxBytes {
		return ChatFile{}, chatFileTooLargeError(path.Base(spec.reqPath), int64(len(data)), spec.maxBytes)
	}
	if spec.kind == chatFileKindMedia {
		if len(data) == 0 {
			return ChatFile{}, errors.New("Empty media file cannot be previewed.")
		}
	} else if err := validateChatFileContent(data, spec.mime, spec.kind); err != nil {
		return ChatFile{}, err
	}
	name := strings.TrimSpace(res.Name)
	if name == "" {
		name = path.Base(spec.reqPath)
	}
	return ChatFile{
		Name:       name,
		Mime:       spec.mime,
		Size:       int64(len(data)),
		DataBase64: res.DataBase64,
	}, nil
}

func guestGramFallbackID(err error, filePath string, l *link) string {
	var api *bridge.APIError
	if !errors.As(err, &api) || (api.Code != "not_found" && api.Code != "guest_forbidden") || l.guest == nil || !l.guest.Features().Gram {
		return ""
	}
	return gramDownloadMessageID(filePath)
}

func gramDownloadMessageID(rawPath string) string {
	var stem string
	switch {
	case strings.HasPrefix(rawPath, "/tmp/herdr-photo-"):
		stem = strings.TrimPrefix(rawPath, "/tmp/herdr-photo-")
	case strings.HasPrefix(rawPath, "/tmp/herdr-file-"):
		stem = strings.TrimPrefix(rawPath, "/tmp/herdr-file-")
	default:
		return ""
	}
	id := stem
	if dot := strings.IndexByte(stem, '.'); dot >= 0 {
		ext := stem[dot+1:]
		if ext == "" {
			return ""
		}
		for i := 0; i < len(ext); i++ {
			b := ext[i]
			if !((b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') || (b >= '0' && b <= '9')) {
				return ""
			}
		}
		id = stem[:dot]
	}
	if !strings.HasPrefix(id, "gram-") || len(id) <= 5 {
		return ""
	}
	for i := 0; i < len(id); i++ {
		b := id[i]
		if !(b == '-' || b == '_' || (b >= '0' && b <= '9') || (b >= 'A' && b <= 'Z') || (b >= 'a' && b <= 'z')) {
			return ""
		}
	}
	return id
}

func mapFsReadFileError(err error, name string, limit int64) error {
	if errors.Is(err, context.DeadlineExceeded) {
		return errors.New("Timed out reading the file from the remote host.")
	}
	if errors.Is(err, context.Canceled) {
		return errors.New("File preview was cancelled.")
	}
	var api *bridge.APIError
	if errors.As(err, &api) {
		switch api.Code {
		case "not_found":
			return errors.New("File not found on the remote host.")
		case "guest_forbidden", "permission_denied":
			return errors.New("Permission denied reading this file on the remote host.")
		case "file_too_large":
			return chatFileTooLargeError(name, 0, limit)
		case "not_a_file":
			return errors.New("Only regular files can be previewed.")
		case "invalid_params":
			return errors.New("Invalid file path.")
		default:
			if api.Message != "" {
				return errors.New(api.Message)
			}
		}
	}
	log.Printf("chat-file: fs read error (%s): %v", name, err)
	return errors.New("Could not read this file right now. Try again.")
}

func (d *Desk) guestGramDownloadPreview(ctx context.Context, l *link, token, messageID string) (ChatFile, error) {
	ec, err := d.gramEngine(l)
	if err != nil {
		return ChatFile{}, err
	}
	readCtx, cancelTimeout := context.WithTimeout(ctx, chatFileTimeout)
	defer cancelTimeout()
	var buf bytes.Buffer
	name, mime, err := gramReadChunks(readCtx, func(off uint64) (herdrapi.ResponseResultGramFileChunk, error) {
		return ec.GramGetFileChunk(readCtx, herdrapi.GramGetFileChunkParams{ID: messageID, Offset: off})
	}, 0, &buf, func(uint64, uint64) {})
	if err != nil {
		if errors.Is(err, context.Canceled) {
			return ChatFile{}, errors.New("File preview was cancelled.")
		}
		var api *bridge.APIError
		if errors.As(err, &api) && api.Message != "" {
			return ChatFile{}, errors.New(api.Message)
		}
		return ChatFile{}, err
	}
	if _, err := d.agentView(token); err != nil {
		return ChatFile{}, err
	}
	normMime, maxBytes, kind, supported := classifyGramAttachment(name, mime)
	if !supported {
		return ChatFile{}, errors.New("This file type is not supported for preview.")
	}
	data := buf.Bytes()
	if uint64(len(data)) > maxBytes {
		return ChatFile{}, chatFileTooLargeError(name, int64(len(data)), int64(maxBytes))
	}
	if kind == "media" {
		if len(data) == 0 {
			return ChatFile{}, errors.New("Empty media file cannot be previewed.")
		}
	} else {
		fileKind := chatFileKindText
		if kind == "image" {
			fileKind = chatFileKindImage
		}
		if err := validateChatFileContent(data, normMime, fileKind); err != nil {
			return ChatFile{}, err
		}
	}
	cleanName := strings.TrimSpace(name)
	if cleanName == "" {
		cleanName = "attachment"
	}
	return ChatFile{
		Name:       cleanName,
		Mime:       normMime,
		Size:       int64(len(data)),
		DataBase64: base64.StdEncoding.EncodeToString(data),
	}, nil
}

type chatFileKind string

const (
	chatFileKindText     chatFileKind = "text"
	chatFileKindImage    chatFileKind = "image"
	chatFileKindSVG      chatFileKind = "svg"
	chatFileKindMedia    chatFileKind = "media"
	chatFileKindDocument chatFileKind = "document"
	chatFileKindArchive  chatFileKind = "archive"
)

type chatFileSpec struct {
	reqPath    string
	cwd        string
	isRelative bool
	mime       string
	maxBytes   int64
	kind       chatFileKind
}

func validateChatFileRequest(rawPath, rawCwd string) (chatFileSpec, error) {
	if rawPath == "" || strings.TrimSpace(rawPath) == "" || len(rawPath) > maxChatFilePathBytes {
		return chatFileSpec{}, errors.New("Invalid file path.")
	}
	for i := 0; i < len(rawPath); i++ {
		if rawPath[i] < 0x20 || rawPath[i] == 0x7f {
			return chatFileSpec{}, errors.New("Invalid file path.")
		}
	}
	lower := strings.ToLower(rawPath)
	if strings.Contains(rawPath, "://") ||
		strings.HasPrefix(lower, "data:") ||
		strings.HasPrefix(lower, "mailto:") ||
		strings.HasPrefix(lower, "javascript:") {
		return chatFileSpec{}, errors.New("URLs cannot be opened as files.")
	}
	if rawPath == "~" || strings.HasPrefix(rawPath, "~/") {
		return chatFileSpec{}, errors.New("Home-relative paths are not supported; use a workspace or absolute path.")
	}
	if strings.HasSuffix(rawPath, "/") {
		return chatFileSpec{}, errors.New("Only regular files can be previewed.")
	}
	if hasDotDotSegment(rawPath) {
		return chatFileSpec{}, errors.New("Path traversal is not allowed.")
	}

	isRelative := !strings.HasPrefix(rawPath, "/")
	cleanReq := path.Clean(rawPath)
	if cleanReq == "." || cleanReq == "/" || cleanReq == ".." || strings.HasPrefix(cleanReq, "../") {
		return chatFileSpec{}, errors.New("Invalid file path.")
	}

	cleanCwd := ""
	if rawCwd != "" {
		if !strings.HasPrefix(rawCwd, "/") || hasControlChars(rawCwd) {
			return chatFileSpec{}, errors.New("Agent working directory is invalid.")
		}
		cleanCwd = path.Clean(rawCwd)
	}

	mime, maxBytes, kind, ok := classifyChatFileType(cleanReq)
	if !ok {
		return chatFileSpec{}, errors.New("This file type is not supported for preview.")
	}
	if err := checkChatFileSafety(cleanReq, cleanCwd, isRelative); err != nil {
		return chatFileSpec{}, err
	}

	return chatFileSpec{
		reqPath:    cleanReq,
		cwd:        cleanCwd,
		isRelative: isRelative,
		mime:       mime,
		maxBytes:   maxBytes,
		kind:       kind,
	}, nil
}

func validateResolvedChatFile(realPath, realCwd string, wasRelative bool) (chatFileSpec, error) {
	if !strings.HasPrefix(realPath, "/") || hasControlChars(realPath) || hasDotDotSegment(realPath) {
		return chatFileSpec{}, errors.New("Resolved file path is invalid.")
	}
	cleanReal := path.Clean(realPath)
	cleanCwd := ""
	if realCwd != "" {
		if !strings.HasPrefix(realCwd, "/") || hasControlChars(realCwd) {
			return chatFileSpec{}, errors.New("Resolved working directory is invalid.")
		}
		cleanCwd = path.Clean(realCwd)
	}
	if wasRelative {
		if cleanCwd == "" || !isWithinDir(cleanReal, cleanCwd) {
			return chatFileSpec{}, errors.New("Symbolic link escapes the agent working directory.")
		}
	}
	mime, maxBytes, kind, ok := classifyChatFileType(cleanReal)
	if !ok {
		return chatFileSpec{}, errors.New("This file type is not supported for preview.")
	}
	if err := checkChatFileSafety(cleanReal, cleanCwd, false); err != nil {
		return chatFileSpec{}, err
	}
	return chatFileSpec{
		reqPath:  cleanReal,
		cwd:      cleanCwd,
		mime:     mime,
		maxBytes: maxBytes,
		kind:     kind,
	}, nil
}

func checkChatFileSafety(cleanPath, cleanCwd string, isRelative bool) error {
	base := path.Base(cleanPath)
	if isSecretFilename(base) {
		return errors.New("Sensitive or secret files cannot be previewed.")
	}
	if isRelative {
		if hasDotfileSegment(cleanPath) {
			return errors.New("Hidden files and dotfiles cannot be previewed.")
		}
		return nil
	}
	if cleanCwd != "" && isWithinDir(cleanPath, cleanCwd) {
		rel := strings.TrimPrefix(cleanPath, cleanCwd+"/")
		if hasDotfileSegment(rel) {
			return errors.New("Hidden files and dotfiles cannot be previewed.")
		}
		return nil
	}
	// Absolute path outside the agent's working directory: enforce strict dotfile
	// and system-directory restrictions while permitting safe owner artifact paths.
	if hasDotfileSegment(cleanPath) {
		return errors.New("Hidden files and dotfiles cannot be previewed.")
	}
	if isBlockedSystemPath(cleanPath) {
		return errors.New("System files outside the workspace cannot be previewed.")
	}
	return nil
}

func hasControlChars(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] < 0x20 || s[i] == 0x7f {
			return true
		}
	}
	return false
}

func hasDotDotSegment(p string) bool {
	for seg := range strings.SplitSeq(p, "/") {
		if seg == ".." {
			return true
		}
	}
	return false
}

func hasDotfileSegment(p string) bool {
	for seg := range strings.SplitSeq(p, "/") {
		if len(seg) > 1 && seg[0] == '.' {
			return true
		}
	}
	return false
}

func isWithinDir(filePath, dir string) bool {
	if dir == "/" {
		return strings.HasPrefix(filePath, "/") && filePath != "/"
	}
	return strings.HasPrefix(filePath, dir+"/")
}

var blockedSystemPrefixes = []string{
	"/etc",
	"/proc",
	"/sys",
	"/dev",
	"/boot",
	"/sbin",
	"/usr/sbin",
	"/run",
	"/var/log",
	"/var/run",
	"/var/spool",
	"/var/lib",
	"/private/etc",
	"/private/var/db",
	"/private/var/log",
	"/System",
	"/Library",
}

func isBlockedSystemPath(cleanPath string) bool {
	for _, prefix := range blockedSystemPrefixes {
		if cleanPath == prefix || strings.HasPrefix(cleanPath, prefix+"/") {
			return true
		}
	}
	return false
}

func isSecretFilename(base string) bool {
	return filepolicy.IsSecretFilename(base)
}

var allowedExtensionlessNames = map[string]bool{
	"Makefile":      true,
	"Justfile":      true,
	"justfile":      true,
	"Dockerfile":    true,
	"Containerfile": true,
	"Procfile":      true,
	"Gemfile":       true,
	"Rakefile":      true,
	"Brewfile":      true,
	"Vagrantfile":   true,
	"LICENSE":       true,
	"README":        true,
	"CHANGELOG":     true,
	"AUTHORS":       true,
	"NOTICE":        true,
	"COPYING":       true,
}

var allowedTextExtensions = map[string]string{
	".md":       "text/markdown",
	".markdown": "text/markdown",
	".mdx":      "text/markdown",
	".html":     "text/html",
	".htm":      "text/html",
	".txt":      "text/plain",
	".log":      "text/plain",
	".diff":     "text/plain",
	".patch":    "text/plain",
	".csv":      "text/csv",
	".tsv":      "text/tab-separated-values",
	".json":     "application/json",
	".jsonc":    "application/json",
	".jsonl":    "application/json",
	".yaml":     "text/yaml",
	".yml":      "text/yaml",
	".toml":     "application/toml",
	".xml":      "application/xml",
	".ini":      "text/plain",
	".cfg":      "text/plain",
	".conf":     "text/plain",
	".sql":      "text/plain",
	".graphql":  "text/plain",
	".gql":      "text/plain",
	".proto":    "text/plain",
	".css":      "text/css",
	".scss":     "text/css",
	".sass":     "text/css",
	".less":     "text/css",
	".js":       "text/javascript",
	".mjs":      "text/javascript",
	".cjs":      "text/javascript",
	".jsx":      "text/javascript",
	".ts":       "text/typescript",
	".mts":      "text/typescript",
	".cts":      "text/typescript",
	".tsx":      "text/typescript",
	".go":       "text/plain",
	".rs":       "text/plain",
	".py":       "text/plain",
	".rb":       "text/plain",
	".java":     "text/plain",
	".kt":       "text/plain",
	".kts":      "text/plain",
	".swift":    "text/plain",
	".c":        "text/plain",
	".h":        "text/plain",
	".cc":       "text/plain",
	".cpp":      "text/plain",
	".cxx":      "text/plain",
	".hpp":      "text/plain",
	".hh":       "text/plain",
	".cs":       "text/plain",
	".php":      "text/plain",
	".lua":      "text/plain",
	".zig":      "text/plain",
	".nim":      "text/plain",
	".ex":       "text/plain",
	".exs":      "text/plain",
	".erl":      "text/plain",
	".hrl":      "text/plain",
	".hs":       "text/plain",
	".ml":       "text/plain",
	".mli":      "text/plain",
	".r":        "text/plain",
	".scala":    "text/plain",
	".clj":      "text/plain",
	".cljs":     "text/plain",
	".dart":     "text/plain",
	".vue":      "text/plain",
	".svelte":   "text/plain",
	".astro":    "text/plain",
	".sh":       "text/plain",
	".bash":     "text/plain",
	".zsh":      "text/plain",
	".fish":     "text/plain",
	".ps1":      "text/plain",
	".bat":      "text/plain",
	".cmd":      "text/plain",
	".mk":       "text/plain",
	".cmake":    "text/plain",
	".tf":       "text/plain",
	".hcl":      "text/plain",
	".nix":      "text/plain",
	".vim":      "text/plain",
	".el":       "text/plain",
	".pl":       "text/plain",
	".pm":       "text/plain",
	".awk":      "text/plain",
	".sed":      "text/plain",
	".tex":      "text/plain",
	".rst":      "text/plain",
	".adoc":     "text/plain",
	".org":      "text/plain",
}

var allowedImageExtensions = map[string]string{
	".png":  "image/png",
	".webp": "image/webp",
	".jpg":  "image/jpeg",
	".jpeg": "image/jpeg",
	".gif":  "image/gif",
}

var allowedDocumentExtensions = map[string]struct {
	mime     string
	maxBytes int64
}{
	".pdf":  {mime: "application/pdf", maxBytes: maxChatDocumentFileBytes},
	".docx": {mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", maxBytes: maxChatOfficeFileBytes},
	".xlsx": {mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", maxBytes: maxChatOfficeFileBytes},
	".pptx": {mime: "application/vnd.openxmlformats-officedocument.presentationml.presentation", maxBytes: maxChatOfficeFileBytes},
}

var allowedArchiveExtensions = map[string]string{
	".zip": "application/zip",
	".tar": "application/x-tar",
	".gz":  "application/gzip",
	".tgz": "application/gzip",
	".bz2": "application/x-bzip2",
	".xz":  "application/x-xz",
	".7z":  "application/x-7z-compressed",
}

var allowedMediaExtensions = map[string]string{
	".mp3":  "audio/mpeg",
	".wav":  "audio/wav",
	".ogg":  "audio/ogg",
	".m4a":  "audio/mp4",
	".aac":  "audio/aac",
	".flac": "audio/flac",
	".mp4":  "video/mp4",
	".webm": "video/webm",
	".mov":  "video/quicktime",
	".m4v":  "video/mp4",
}

func classifyChatFileType(cleanPath string) (mime string, maxBytes int64, kind chatFileKind, ok bool) {
	base := path.Base(cleanPath)
	ext := strings.ToLower(path.Ext(base))
	if ext == "" {
		if allowedExtensionlessNames[base] {
			return "text/plain", maxChatTextFileBytes, chatFileKindText, true
		}
		return "", 0, "", false
	}
	if ext == ".svg" {
		return "image/svg+xml", maxChatTextFileBytes, chatFileKindSVG, true
	}
	if imgMime, found := allowedImageExtensions[ext]; found {
		return imgMime, maxChatImageFileBytes, chatFileKindImage, true
	}
	if docInfo, found := allowedDocumentExtensions[ext]; found {
		return docInfo.mime, docInfo.maxBytes, chatFileKindDocument, true
	}
	if mediaMime, found := allowedMediaExtensions[ext]; found {
		return mediaMime, maxChatMediaFileBytes, chatFileKindMedia, true
	}
	if archMime, found := allowedArchiveExtensions[ext]; found {
		return archMime, maxChatMediaFileBytes, chatFileKindArchive, true
	}
	if txtMime, found := allowedTextExtensions[ext]; found {
		return txtMime, maxChatTextFileBytes, chatFileKindText, true
	}
	return "", 0, "", false
}

func validateChatFileContent(data []byte, mime string, kind chatFileKind) error {
	switch kind {
	case chatFileKindText, chatFileKindSVG:
		if bytes.IndexByte(data, 0) >= 0 {
			return errors.New("Binary files cannot be previewed as text.")
		}
		return nil
	case chatFileKindMedia, chatFileKindArchive:
		if len(data) == 0 {
			return errors.New("Empty file cannot be previewed.")
		}
		return nil
	case chatFileKindDocument:
		if mime == "application/pdf" {
			if len(data) < 5 || !bytes.HasPrefix(data, []byte("%PDF-")) {
				return errors.New("File content does not match PDF format.")
			}
			return nil
		}
		// Office Open XML (DOCX, XLSX, PPTX) are ZIP containers.
		if len(data) < 4 || !bytes.HasPrefix(data, []byte("PK\x03\x04")) && !bytes.HasPrefix(data, []byte("PK\x05\x06")) {
			return errors.New("File content does not match Office document format.")
		}
		return nil
	case chatFileKindImage:
		switch mime {
		case "image/png":
			if len(data) < 8 || !bytes.Equal(data[:8], []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'}) {
				return errors.New("File content does not match PNG image format.")
			}
		case "image/jpeg":
			if len(data) < 3 || data[0] != 0xFF || data[1] != 0xD8 || data[2] != 0xFF {
				return errors.New("File content does not match JPEG image format.")
			}
		case "image/gif":
			if len(data) < 6 || (!bytes.Equal(data[:6], []byte("GIF87a")) && !bytes.Equal(data[:6], []byte("GIF89a"))) {
				return errors.New("File content does not match GIF image format.")
			}
		case "image/webp":
			if len(data) < 12 || !bytes.Equal(data[:4], []byte("RIFF")) || !bytes.Equal(data[8:12], []byte("WEBP")) {
				return errors.New("File content does not match WebP image format.")
			}
		default:
			return errors.New("Unsupported image format.")
		}
		return nil
	default:
		return errors.New("Unsupported file type.")
	}
}

func mapChatFileReadError(err error, name string, limit int64) error {
	var tooLarge *bridge.FileTooLargeError
	switch {
	case errors.Is(err, context.DeadlineExceeded):
		return errors.New("Timed out reading the file from the remote host.")
	case errors.Is(err, context.Canceled):
		return errors.New("File preview was cancelled.")
	case errors.Is(err, bridge.ErrFileNotFound):
		return errors.New("File not found on the remote host.")
	case errors.Is(err, bridge.ErrFileSymlink):
		return errors.New("Symbolic links cannot be previewed.")
	case errors.Is(err, bridge.ErrFileNotRegular):
		return errors.New("Only regular files can be previewed.")
	case errors.As(err, &tooLarge):
		return chatFileTooLargeError(name, tooLarge.Size, limit)
	case errors.Is(err, bridge.ErrFileTooLarge):
		return chatFileTooLargeError(name, 0, limit)
	case errors.Is(err, bridge.ErrFilePermission):
		return errors.New("Permission denied reading this file on the remote host.")
	case errors.Is(err, bridge.ErrFileInvalidCwd):
		return errors.New("Agent working directory is unavailable on the remote host.")
	case errors.Is(err, bridge.ErrFileInvalidPath):
		return errors.New("Invalid file path.")
	default:
		log.Printf("chat-file: ssh read error (%s): %v", name, err)
		return errors.New("Could not read this file right now. Try again.")
	}
}

package main

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"

	"github.com/jerryfane/herdrup-desktop/internal/gramstore"
)

const (
	chatMediaScheme            = "herdrup-media"
	maxMediaEntries            = 64
	mediaTokenByteCount        = 16
	defaultMaxPinnedMediaBytes = gramstore.DefaultCacheBytes / 2
)

type mediaEntry struct {
	path   string
	name   string
	mime   string
	size   int64
	gen    uint64
	pinned bool
}

type mediaRegistry struct {
	mu             sync.Mutex
	entries        map[string]mediaEntry
	order          []string
	maxPinnedBytes int64
	loopbackAddr   string
	loopbackSecret string
	loopbackServer *http.Server
}

type previewCancelEntry struct {
	id     uint64
	cancel context.CancelFunc
}

type previewCancelRegistry struct {
	mu     sync.Mutex
	nextID uint64
	active map[string]previewCancelEntry
}

func (d *Desk) chatMediaCache() gramstore.FileCache {
	return gramstore.FileCache{
		Root:    filepath.Join(d.gramCacheBase(), "chat-media"),
		KeepDir: d.isMediaDirPinned,
	}
}

func (d *Desk) isMediaDirPinned(dir string) bool {
	prefix := filepath.Clean(dir) + string(filepath.Separator)
	gen := d.gramCacheGen.Load()
	d.media.mu.Lock()
	defer d.media.mu.Unlock()
	for _, entry := range d.media.entries {
		if entry.gen == gen && entry.pinned && strings.HasPrefix(filepath.Clean(entry.path), prefix) {
			return true
		}
	}
	return false
}

func (d *Desk) maxPinnedMediaBytesLocked() int64 {
	if d.media.maxPinnedBytes > 0 {
		return d.media.maxPinnedBytes
	}
	return defaultMaxPinnedMediaBytes
}

func (d *Desk) enforceMediaPinCapLocked(gen uint64) {
	capBytes := d.maxPinnedMediaBytesLocked()
	keptPaths := make(map[string]bool)
	var pinnedBytes int64
	for i := len(d.media.order) - 1; i >= 0; i-- {
		tok := d.media.order[i]
		entry, ok := d.media.entries[tok]
		if !ok || !entry.pinned {
			continue
		}
		if entry.gen != gen {
			entry.pinned = false
			d.media.entries[tok] = entry
			continue
		}
		clean := filepath.Clean(entry.path)
		if keptPaths[clean] {
			continue
		}
		if entry.size >= 0 && pinnedBytes+entry.size <= capBytes {
			keptPaths[clean] = true
			pinnedBytes += entry.size
			continue
		}
		entry.pinned = false
		d.media.entries[tok] = entry
	}
}

func (d *Desk) mediaPinnedBytes() int64 {
	gen := d.gramCacheGen.Load()
	d.media.mu.Lock()
	defer d.media.mu.Unlock()
	seen := make(map[string]bool)
	var total int64
	for _, entry := range d.media.entries {
		if entry.gen != gen || !entry.pinned {
			continue
		}
		clean := filepath.Clean(entry.path)
		if seen[clean] {
			continue
		}
		seen[clean] = true
		if entry.size > 0 {
			total += entry.size
		}
	}
	return total
}

func (d *Desk) chatMediaPartialDir() string {
	return filepath.Join(d.gramCacheBase(), "chat-media-partial")
}

func useCustomMediaScheme(goos string) bool {
	return goos != "linux"
}

func mediaURLPrefix(goos, loopbackAddr, loopbackSecret string) string {
	switch goos {
	case "linux":
		if loopbackAddr == "" || loopbackSecret == "" {
			return ""
		}
		return "http://" + loopbackAddr + "/" + loopbackSecret + "/"
	case "windows":
		return "http://" + chatMediaScheme + ".localhost/"
	case "android":
		return "https://" + chatMediaScheme + ".localhost/"
	default:
		return chatMediaScheme + "://localhost/"
	}
}

func buildMediaURL(goos, loopbackAddr, loopbackSecret, token string) string {
	prefix := mediaURLPrefix(goos, loopbackAddr, loopbackSecret)
	if prefix == "" || token == "" {
		return ""
	}
	return prefix + token
}

func parseMediaToken(goos, loopbackAddr, loopbackSecret, rawURL string) string {
	prefix := mediaURLPrefix(goos, loopbackAddr, loopbackSecret)
	if prefix == "" {
		return ""
	}
	if tok, ok := strings.CutPrefix(rawURL, prefix); ok && tok != "" && !strings.Contains(tok, "/") {
		return tok
	}
	return ""
}

func (d *Desk) ensureMediaLoopbackLocked() (string, string, error) {
	if d.media.loopbackAddr != "" {
		return d.media.loopbackAddr, d.media.loopbackSecret, nil
	}
	var raw [mediaTokenByteCount]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return "", "", err
	}
	secret := hex.EncodeToString(raw[:])
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return "", "", err
	}
	srv := &http.Server{
		Handler:           d.mediaLoopbackHandler(secret),
		ReadHeaderTimeout: 10 * time.Second,
	}
	addr := ln.Addr().String()
	d.media.loopbackAddr = addr
	d.media.loopbackSecret = secret
	d.media.loopbackServer = srv
	go func() {
		_ = srv.Serve(ln)
	}()
	return addr, secret, nil
}

func (d *Desk) closeMediaServer() {
	d.media.mu.Lock()
	srv := d.media.loopbackServer
	d.media.loopbackServer = nil
	d.media.loopbackAddr = ""
	d.media.loopbackSecret = ""
	d.media.mu.Unlock()
	if srv != nil {
		_ = srv.Close()
	}
}

func (d *Desk) mediaTokenFromURL(rawURL string) string {
	d.media.mu.Lock()
	addr, secret := d.media.loopbackAddr, d.media.loopbackSecret
	d.media.mu.Unlock()
	return parseMediaToken(runtime.GOOS, addr, secret, rawURL)
}

func (d *Desk) registerMediaFile(filePath, name, mime string, size int64) (string, error) {
	var raw [mediaTokenByteCount]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return "", err
	}
	token := hex.EncodeToString(raw[:])
	gen := d.gramCacheGen.Load()
	entry := mediaEntry{
		path:   filePath,
		name:   name,
		mime:   mime,
		size:   size,
		gen:    gen,
		pinned: true,
	}
	d.media.mu.Lock()
	var addr, secret string
	if !useCustomMediaScheme(runtime.GOOS) {
		var err error
		addr, secret, err = d.ensureMediaLoopbackLocked()
		if err != nil {
			d.media.mu.Unlock()
			return "", err
		}
	}
	url := buildMediaURL(runtime.GOOS, addr, secret, token)
	if d.media.entries == nil {
		d.media.entries = make(map[string]mediaEntry)
	}
	d.media.entries[token] = entry
	d.media.order = append(d.media.order, token)
	for len(d.media.order) > maxMediaEntries {
		evict := d.media.order[0]
		d.media.order = d.media.order[1:]
		delete(d.media.entries, evict)
	}
	d.enforceMediaPinCapLocked(gen)
	d.media.mu.Unlock()
	return url, nil
}

// ReleaseChatMedia unpins and removes local media URLs whose preview snapshot
// or player has been closed or evicted so the LRU cache can reclaim their space.
func (d *Desk) ReleaseChatMedia(mediaURLs []string) {
	if len(mediaURLs) == 0 {
		return
	}
	tokens := make(map[string]bool, len(mediaURLs))
	for _, u := range mediaURLs {
		if tok := d.mediaTokenFromURL(u); tok != "" {
			tokens[tok] = true
		}
	}
	if len(tokens) == 0 {
		return
	}
	d.media.mu.Lock()
	for tok := range tokens {
		delete(d.media.entries, tok)
	}
	if len(d.media.order) > 0 {
		kept := d.media.order[:0]
		for _, tok := range d.media.order {
			if !tokens[tok] {
				kept = append(kept, tok)
			}
		}
		d.media.order = kept
	}
	d.media.mu.Unlock()
}

func (d *Desk) clearMediaRegistry() {
	d.media.mu.Lock()
	clear(d.media.entries)
	d.media.order = nil
	d.media.mu.Unlock()
}

func (d *Desk) newMediaHandler(loopbackSecret *string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		rest, ok := strings.CutPrefix(r.URL.Path, "/")
		if !ok {
			http.NotFound(w, r)
			return
		}
		token := rest
		if loopbackSecret != nil {
			gotSecret, tok, hasSlash := strings.Cut(rest, "/")
			if !hasSlash || *loopbackSecret == "" || subtle.ConstantTimeCompare([]byte(gotSecret), []byte(*loopbackSecret)) != 1 {
				http.NotFound(w, r)
				return
			}
			token = tok
		}
		if token == "" || strings.Contains(token, "/") {
			http.NotFound(w, r)
			return
		}
		d.serveMediaToken(w, r, token)
	})
}

func (d *Desk) mediaLoopbackHandler(secret string) http.Handler {
	return d.newMediaHandler(&secret)
}

func (d *Desk) mediaHandler() http.Handler {
	return d.newMediaHandler(nil)
}

func (d *Desk) serveMediaToken(w http.ResponseWriter, r *http.Request, token string) {
	d.media.mu.Lock()
	entry, ok := d.media.entries[token]
	d.media.mu.Unlock()
	if !ok || entry.gen != d.gramCacheGen.Load() {
		http.NotFound(w, r)
		return
	}
	f, err := os.Open(entry.path)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Content-Type", entry.mime)
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cache-Control", "no-store")
	http.ServeContent(w, r, entry.name, info.ModTime(), f)
}

func previewCancelKey(token, key string) string {
	return token + "\x00" + key
}

func (d *Desk) trackPreviewCancel(token, key string, cancel context.CancelFunc) func() {
	k := previewCancelKey(token, key)
	d.previewCancels.mu.Lock()
	if d.previewCancels.active == nil {
		d.previewCancels.active = make(map[string]previewCancelEntry)
	}
	if prev, ok := d.previewCancels.active[k]; ok && prev.cancel != nil {
		prev.cancel()
	}
	d.previewCancels.nextID++
	id := d.previewCancels.nextID
	d.previewCancels.active[k] = previewCancelEntry{id: id, cancel: cancel}
	d.previewCancels.mu.Unlock()
	return func() {
		d.previewCancels.mu.Lock()
		if cur, ok := d.previewCancels.active[k]; ok && cur.id == id {
			delete(d.previewCancels.active, k)
		}
		d.previewCancels.mu.Unlock()
	}
}

// CancelChatFilePreview cancels an in-flight chat file or Gram attachment preview
// download for the given agent view token and file key, deleting any partial file.
func (d *Desk) CancelChatFilePreview(token, key string) {
	k := previewCancelKey(token, key)
	d.previewCancels.mu.Lock()
	entry, ok := d.previewCancels.active[k]
	if ok {
		delete(d.previewCancels.active, k)
	}
	d.previewCancels.mu.Unlock()
	if ok && entry.cancel != nil {
		entry.cancel()
	}
}

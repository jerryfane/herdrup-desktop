package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"

	"github.com/jerryfane/herdrup-desktop/internal/gramstore"
)

const (
	chatMediaScheme     = "herdrup-media"
	maxMediaEntries     = 64
	mediaTokenByteCount = 16
)

type mediaEntry struct {
	path string
	name string
	mime string
	gen  uint64
}

type mediaRegistry struct {
	mu      sync.Mutex
	entries map[string]mediaEntry
	order   []string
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
		if entry.gen == gen && strings.HasPrefix(filepath.Clean(entry.path), prefix) {
			return true
		}
	}
	return false
}

func (d *Desk) chatMediaPartialDir() string {
	return filepath.Join(d.gramCacheBase(), "chat-media-partial")
}

func mediaURLForToken(token string) string {
	if runtime.GOOS == "windows" {
		return "http://" + chatMediaScheme + ".localhost/" + token
	}
	return chatMediaScheme + "://localhost/" + token
}

func (d *Desk) registerMediaFile(filePath, name, mime string) (string, error) {
	var raw [mediaTokenByteCount]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return "", err
	}
	token := hex.EncodeToString(raw[:])
	entry := mediaEntry{
		path: filePath,
		name: name,
		mime: mime,
		gen:  d.gramCacheGen.Load(),
	}
	d.media.mu.Lock()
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
	d.media.mu.Unlock()
	return mediaURLForToken(token), nil
}

func (d *Desk) clearMediaRegistry() {
	d.media.mu.Lock()
	clear(d.media.entries)
	d.media.order = nil
	d.media.mu.Unlock()
}

func (d *Desk) mediaHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		token := strings.TrimPrefix(r.URL.Path, "/")
		if token == "" || strings.Contains(token, "/") {
			http.NotFound(w, r)
			return
		}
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
	})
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

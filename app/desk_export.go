package main

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"sync/atomic"
	"time"

	"github.com/egoist/mygo"

	"github.com/jerryfane/herdrup-desktop/internal/gramstore"
)

// Saving and sharing on a phone. Its web view drops a page's downloads, and apps have no paths of
// other apps' folders: the page hands a file's bytes over in parts, and the system's own picker or
// share sheet takes the finished file.

const (
	maxExportBytes = 100 << 20
	// A shared file is read by the other app after the sheet closed, at a time nobody reports.
	exportKeep = time.Hour
	// Ranges of one file read at a time and their size, both as the page reads them: they share one
	// connection, and each has chatFileTimeout to arrive on a slow one.
	exportReaders    = 4
	exportRangeBytes = 512 << 10
)

func errExportTooLarge(size int64) error {
	return fmt.Errorf("This file (%.1f MB) is too large to save or share here. The limit is %.1f MB.", float64(size)/(1<<20), float64(maxExportBytes)/(1<<20))
}

type exportRegistry struct {
	mu   sync.Mutex
	open map[string]*fileExport
}

type fileExport struct {
	mu   sync.Mutex
	file *os.File
	size int64
}

func onPhone() bool { return runtime.GOOS == "android" || runtime.GOOS == "ios" }

func mygoSaveCopy(path, name string) error {
	_, err := mygo.Dialog.SaveCopy(path, name)
	return err
}

func mygoShareFile(path string) error {
	return mygo.Share(mygo.ShareOptions{Files: []string{path}})
}

// saveFetched saves the file fetch gets under name where the user chooses. A desktop asks where first;
// a phone's picker copies a finished file, so there it is fetched first.
func (d *Desk) saveFetched(ctx context.Context, name string, fetch func() (string, error)) error {
	name = gramstore.SafeFileName(name)
	dest := ""
	if !d.phone {
		var err error
		if dest, err = d.saveDialog(ctx, name); err != nil || dest == "" {
			return err
		}
	}
	src, err := fetch()
	if err != nil {
		return err
	}
	if d.phone {
		return d.saveCopy(src, name)
	}
	return copyFileAtomic(src, dest)
}

func exportRoot() string { return filepath.Join(os.TempDir(), "herdrup-export") }

// ExportStart begins a file the page wants to save or share and returns the id its parts go to.
func (d *Desk) ExportStart(name string) (string, error) {
	root := exportRoot()
	if err := os.MkdirAll(root, 0o700); err != nil {
		return "", err
	}
	d.exports.sweep(root, time.Now().Add(-exportKeep))
	dir, err := os.MkdirTemp(root, "")
	if err != nil {
		return "", err
	}
	// The name is what the other app shows, so the file has it and a folder of its own.
	file, err := os.OpenFile(filepath.Join(dir, gramstore.SafeFileName(name)), os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		_ = os.RemoveAll(dir)
		return "", err
	}
	id := filepath.Base(dir)
	d.exports.mu.Lock()
	defer d.exports.mu.Unlock()
	if d.exports.open == nil {
		d.exports.open = map[string]*fileExport{}
	}
	d.exports.open[id] = &fileExport{file: file}
	return id, nil
}

// ExportWrite adds the next part to an export.
func (d *Desk) ExportWrite(id, dataBase64 string) error {
	e := d.exports.get(id)
	if e == nil {
		return errNoExport
	}
	data, err := base64.StdEncoding.DecodeString(dataBase64)
	if err != nil {
		return err
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.size+int64(len(data)) > maxExportBytes {
		return errExportTooLarge(e.size + int64(len(data)))
	}
	n, err := e.file.Write(data)
	e.size += int64(n)
	return err
}

// ExportFinish hands the finished file to the system: its share sheet, or the picker of where to
// save it. A user who cancels gets no error.
func (d *Desk) ExportFinish(id string, share bool) error {
	e := d.exports.get(id)
	if e == nil {
		return errNoExport
	}
	path := e.file.Name()
	e.mu.Lock()
	err := e.file.Close()
	e.mu.Unlock()
	if err == nil {
		if share {
			err = d.shareFile(path)
		} else {
			err = d.saveCopy(path, filepath.Base(path))
		}
	}
	d.exports.forget(id)
	if err != nil || !share {
		_ = os.RemoveAll(filepath.Dir(path))
	}
	return err
}

// ExportChatFile saves or shares a file from the agent's machine without sending its bytes through
// the page, which takes over a second for each MB on a phone. A file that changes meanwhile is read
// once more from the start. With a progressKey, progress goes out as chat-file:progress under that key.
func (d *Desk) ExportChatFile(ctx context.Context, token, filePath, name string, share bool, progressKey string) error {
	id, err := d.ExportStart(name)
	if err != nil {
		return err
	}
	file := d.exports.get(id).file
	err = d.fetchChatFile(ctx, token, filePath, file, progressKey)
	if err != nil && err.Error() == "file_changed" {
		if err = file.Truncate(0); err == nil {
			err = d.fetchChatFile(ctx, token, filePath, file, progressKey)
		}
	}
	if err != nil {
		d.ExportCancel(id)
		return err
	}
	return d.ExportFinish(id, share)
}

// fetchChatFile writes one version of the agent's file into file, several ranges at a time.
func (d *Desk) fetchChatFile(ctx context.Context, token, filePath string, file *os.File, progressKey string) error {
	st, err := d.ChatFileStat(ctx, token, filePath)
	if err != nil {
		return err
	}
	if st.Size > maxExportBytes {
		return errExportTooLarge(st.Size)
	}
	ctx, cancel := context.WithCancelCause(ctx)
	defer cancel(nil)
	var next, done atomic.Int64
	var wg sync.WaitGroup
	for range exportReaders {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for ctx.Err() == nil {
				from := next.Add(exportRangeBytes) - exportRangeBytes
				if from >= st.Size {
					return
				}
				to := min(from+exportRangeBytes, st.Size)
				if err := d.fetchChatFileRange(ctx, token, filePath, st.Version, file, from, to); err != nil {
					cancel(err)
					return
				}
				if progressKey != "" {
					emitChatFileProgressState(token, progressKey, done.Add(to-from), st.Size, "downloading")
				}
			}
		}()
	}
	wg.Wait()
	return context.Cause(ctx)
}

// fetchChatFileRange writes the bytes [from, to) of the agent's file; a server may answer in smaller pieces.
func (d *Desk) fetchChatFileRange(ctx context.Context, token, filePath, version string, file *os.File, from, to int64) error {
	for from < to {
		r, err := d.ChatFileRange(ctx, token, filePath, from, to-from, version)
		if err != nil {
			return err
		}
		data, err := base64.StdEncoding.DecodeString(r.DataBase64)
		if err != nil {
			return err
		}
		if len(data) == 0 || int64(len(data)) > to-from {
			return errors.New("file_changed")
		}
		if _, err := file.WriteAt(data, from); err != nil {
			return err
		}
		from += int64(len(data))
	}
	return nil
}

// ExportCancel drops an export the page could not finish.
func (d *Desk) ExportCancel(id string) {
	e := d.exports.get(id)
	if e == nil {
		return
	}
	d.exports.forget(id)
	e.mu.Lock()
	defer e.mu.Unlock()
	_ = e.file.Close()
	_ = os.RemoveAll(filepath.Dir(e.file.Name()))
}

var errNoExport = errors.New("this file is no longer being saved")

func (r *exportRegistry) get(id string) *fileExport {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.open[id]
}

func (r *exportRegistry) forget(id string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	delete(r.open, id)
}

// sweep removes the exports under root from before `before` that nobody writes or saves any more.
func (r *exportRegistry) sweep(root string, before time.Time) {
	entries, err := os.ReadDir(root)
	if err != nil {
		return
	}
	for _, entry := range entries {
		info, err := entry.Info()
		if err != nil || !info.ModTime().Before(before) || r.get(entry.Name()) != nil {
			continue
		}
		_ = os.RemoveAll(filepath.Join(root, entry.Name()))
	}
}

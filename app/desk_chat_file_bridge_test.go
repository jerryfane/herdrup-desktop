//go:build unix

package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"testing"

	"github.com/jerryfane/herdrup-desktop/internal/bridge"
	"github.com/jerryfane/herdrup-desktop/internal/engine"
)

// diskHost answers fs.stat_file and fs.read_range from the disk as herdr does:
// links are followed, only the stat reply names the resolved path, and a
// version holds the file's device and inode.
type diskHost struct {
	mu     sync.Mutex
	calls  []string
	onRead func()
}

func (h *diskHost) Call(_ context.Context, method string, params, result any) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.calls = append(h.calls, method)
	var reply any
	switch method {
	case "ping":
		reply = map[string]any{"type": "pong", "version": "fake", "protocol": 22, "capabilities": map[string]bool{"fs_read_range": true}}
	case "fs.stat_file", "fs.read_range":
		raw, _ := json.Marshal(params)
		var p struct {
			Path, Version  string
			Offset, Length uint64
		}
		if err := json.Unmarshal(raw, &p); err != nil {
			return err
		}
		if method == "fs.read_range" && h.onRead != nil {
			h.onRead()
		}
		real, err := filepath.EvalSymlinks(p.Path)
		if err != nil {
			return &bridge.APIError{Code: "not_found", Message: err.Error()}
		}
		info, err := os.Stat(real)
		if err != nil {
			return err
		}
		sys := info.Sys().(*syscall.Stat_t)
		version := fmt.Sprintf("v1:%x:%x:%x:%x", sys.Dev, sys.Ino, info.Size(), info.ModTime().UnixNano())
		if method == "fs.stat_file" {
			reply = map[string]any{"path": real, "name": filepath.Base(real), "size": info.Size(), "version": version}
			break
		}
		if p.Version != "" && p.Version != version {
			return &bridge.APIError{Code: "file_changed", Message: "file changed since version was observed"}
		}
		data, err := os.ReadFile(real)
		if err != nil {
			return err
		}
		from, to := min(p.Offset, uint64(len(data))), min(p.Offset+p.Length, uint64(len(data)))
		reply = map[string]any{"offset": p.Offset, "bytes_base64": base64.StdEncoding.EncodeToString(data[from:to]),
			"eof": to == uint64(len(data)), "size": len(data), "version": version}
	default:
		return &bridge.APIError{Code: "unknown_method", Message: method}
	}
	raw, err := json.Marshal(reply)
	if err != nil {
		return err
	}
	return json.Unmarshal(raw, result)
}

func (h *diskHost) OpenStream(context.Context, string, any) (engine.Stream, error) {
	return nil, errors.New("no streams")
}
func (h *diskHost) Done() <-chan struct{} { return nil }

func diskHostView(t *testing.T, cwd string) (*Desk, string, *diskHost) {
	t.Helper()
	d, token := deskWithOwnerView(t, startLocalExecSSHForDesk(t, 0), cwd, true, false)
	h := &diskHost{}
	d.interaction.client = engine.New(h)
	return d, token, h
}

func realDir(t *testing.T) string {
	t.Helper()
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	return dir
}

func writeFile(t *testing.T, path, body string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
}

func rangeText(r ChatFileRange) string {
	data, _ := base64.StdEncoding.DecodeString(r.DataBase64)
	return string(data)
}

// A harmless name that links to a key must not open it, with or without a stat
// before the range, and also when the link is changed between the two.
func TestBridgeFileRangeFollowsNoLinkToASecret(t *testing.T) {
	dir := realDir(t)
	notes, secret, link := filepath.Join(dir, "notes.txt"), filepath.Join(dir, "id_rsa"), filepath.Join(dir, "report.txt")
	writeFile(t, notes, "harmless")
	writeFile(t, secret, "PRIVATE-KEY")
	if err := os.Symlink(secret, link); err != nil {
		t.Fatal(err)
	}
	d, token, h := diskHostView(t, dir)
	ctx := context.Background()
	if st, err := d.ChatFileStat(ctx, token, link); err == nil {
		t.Fatalf("stat of a link to a key: %+v", st)
	}
	if r, err := d.ChatFileRange(ctx, token, link, 0, 100, ""); err == nil {
		t.Fatalf("range of a link to a key: %q", rangeText(r))
	}

	relink := func(target string) {
		if err := os.Remove(link); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(target, link); err != nil {
			t.Fatal(err)
		}
	}
	relink(notes)
	st, err := d.ChatFileStat(ctx, token, link)
	if err != nil {
		t.Fatal(err)
	}
	if r, err := d.ChatFileRange(ctx, token, link, 0, 100, st.Version); err != nil || rangeText(r) != "harmless" {
		t.Fatalf("range of a link to notes: %q, %v", rangeText(r), err)
	}
	h.onRead = func() { h.onRead = nil; relink(secret) }
	for _, version := range []string{"", st.Version} {
		if r, err := d.ChatFileRange(ctx, token, link, 0, 100, version); err == nil {
			t.Fatalf("range after the link moved to a key (version %q): %q", version, rangeText(r))
		}
	}
}

// Ranges of one file cost one stat, and a changed file is read again only by a
// caller that takes any version.
func TestBridgeFileRangeChecksOnceAndSeesChanges(t *testing.T) {
	dir := realDir(t)
	file := filepath.Join(dir, "table.csv")
	writeFile(t, file, "a,b\n1,2\n")
	d, token, h := diskHostView(t, dir)
	ctx := context.Background()
	first, err := d.ChatFileRange(ctx, token, file, 0, 4, "")
	if err != nil || rangeText(first) != "a,b\n" {
		t.Fatalf("first range: %q, %v", rangeText(first), err)
	}
	if second, err := d.ChatFileRange(ctx, token, file, 4, 100, first.Version); err != nil || rangeText(second) != "1,2\n" || !second.EOF {
		t.Fatalf("second range: %q, %v", rangeText(second), err)
	}
	if n := strings.Count(strings.Join(h.calls, " "), "fs.stat_file"); n != 1 {
		t.Fatalf("%d stats for two ranges, want 1: %v", n, h.calls)
	}
	writeFile(t, file, "new,rows\n")
	if _, err := d.ChatFileRange(ctx, token, file, 0, 100, first.Version); err == nil || err.Error() != "file_changed" {
		t.Fatalf("old version after a change: %v", err)
	}
	if r, err := d.ChatFileRange(ctx, token, file, 0, 100, ""); err != nil || rangeText(r) != "new,rows\n" {
		t.Fatalf("any version after a change: %q, %v", rangeText(r), err)
	}
}

// A working directory that is itself a link (macOS: /tmp) still opens relative
// names, over the SSH route, which resolves both.
func TestBridgeFileStatWithLinkedWorkingDirectory(t *testing.T) {
	dir := realDir(t)
	if err := os.Mkdir(filepath.Join(dir, "work"), 0o700); err != nil {
		t.Fatal(err)
	}
	writeFile(t, filepath.Join(dir, "work", "notes.txt"), "hello")
	cwd := filepath.Join(dir, "link")
	if err := os.Symlink(filepath.Join(dir, "work"), cwd); err != nil {
		t.Fatal(err)
	}
	d, token, _ := diskHostView(t, cwd)
	st, err := d.ChatFileStat(context.Background(), token, "notes.txt")
	if err != nil || st.Size != 5 {
		t.Fatalf("stat: %+v, %v", st, err)
	}
	if r, err := d.ChatFileRange(context.Background(), token, "notes.txt", 0, 100, st.Version); err != nil || rangeText(r) != "hello" {
		t.Fatalf("range: %q, %v", rangeText(r), err)
	}
}

// Save and Share on a phone: the app writes the agent's file itself, one version of it, and leaves no
// copy behind when it cannot.
func TestExportChatFileWritesOneVersionOfTheFile(t *testing.T) {
	t.Setenv("TMPDIR", t.TempDir())
	dir := realDir(t)
	file := filepath.Join(dir, "report.pdf")
	body := func(size int, seed byte) string {
		b := make([]byte, size)
		for i := range b {
			b[i] = byte(i>>8) ^ byte(i)*31 + seed
		}
		return string(b)
	}
	first, second := body(6<<20+123, 1), body(3<<20+7, 2)
	writeFile(t, file, first)
	d, token, h := diskHostView(t, dir)
	got, name := "", ""
	d.saveCopy = func(path, as string) error {
		data, err := os.ReadFile(path)
		got, name = string(data), as
		return err
	}
	ctx := context.Background()
	reads := 0
	h.onRead = func() { reads++ }
	if err := d.ExportChatFile(ctx, token, file, "../my report.pdf", false, ""); err != nil || got != first || name != "my report.pdf" {
		t.Fatalf("saved %d bytes as %q, want %d: %v", len(got), name, len(first), err)
	}
	// The page's reads are 512 KiB. Larger ones would run out of time on a connection where the page still manages.
	if want := len(first)/(512<<10) + 1; reads < want {
		t.Fatalf("%d reads for %d bytes, want at least %d", reads, len(first), want)
	}

	reads = 0
	h.onRead = func() {
		if reads++; reads == 3 {
			writeFile(t, file, second)
		}
	}
	if err := d.ExportChatFile(ctx, token, file, "report.pdf", false, ""); err != nil || got != second {
		t.Fatalf("changed on the way: %d bytes, want the new %d: %v", len(got), len(second), err)
	}

	got, h.onRead = "", nil
	if err := os.Truncate(file, maxExportBytes+1<<20); err != nil {
		t.Fatal(err)
	}
	if err := d.ExportChatFile(ctx, token, file, "report.pdf", false, ""); err == nil || !strings.Contains(err.Error(), "(101.0 MB) is too large to save or share here. The limit is 100.0 MB") || got != "" {
		t.Fatalf("over the limit: %v, saved %d bytes", err, len(got))
	}
	if left, _ := os.ReadDir(exportRoot()); len(left) != 0 {
		t.Fatalf("%d copies left behind", len(left))
	}
}

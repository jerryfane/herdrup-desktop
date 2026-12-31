package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func exportDesk(t *testing.T) (*Desk, func(name string, data []byte) string) {
	t.Helper()
	t.Setenv("TMPDIR", t.TempDir())
	t.Setenv("TMP", os.Getenv("TMPDIR"))
	d := newDesk(t.TempDir())
	return d, func(name string, data []byte) string {
		t.Helper()
		id, err := d.ExportStart(name)
		if err != nil {
			t.Fatal(err)
		}
		for len(data) > 0 {
			n := min(len(data), 7)
			if err := d.ExportWrite(id, base64.StdEncoding.EncodeToString(data[:n])); err != nil {
				t.Fatal(err)
			}
			data = data[n:]
		}
		return id
	}
}

func TestExportHandsTheWholeFileToThePhone(t *testing.T) {
	d, write := exportDesk(t)
	want := []byte("an invented report, written in parts")
	var got []byte
	var gotName, gotPath string
	d.saveCopy = func(path, name string) (err error) {
		gotName, gotPath = name, path
		got, err = os.ReadFile(path)
		return err
	}
	if err := d.ExportFinish(write("../../report.pdf", want), false); err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, want) || gotName != "report.pdf" {
		t.Fatalf("saved %q as %q", got, gotName)
	}
	if _, err := os.Stat(filepath.Dir(gotPath)); !os.IsNotExist(err) {
		t.Fatalf("the copy stayed behind: %v", err)
	}

	d.shareFile = func(path string) error { gotPath = path; return nil }
	if err := d.ExportFinish(write("report.pdf", want), true); err != nil {
		t.Fatal(err)
	}
	// The other app reads it after the sheet closed.
	if got, _ := os.ReadFile(gotPath); !bytes.Equal(got, want) || filepath.Base(gotPath) != "report.pdf" {
		t.Fatalf("shared %q from %s", got, gotPath)
	}
	old := time.Now().Add(-2 * exportKeep)
	if err := os.Chtimes(filepath.Dir(gotPath), old, old); err != nil {
		t.Fatal(err)
	}
	d.ExportCancel(write("next.txt", nil))
	if left, _ := os.ReadDir(exportRoot()); len(left) != 0 {
		t.Fatalf("%d old exports left", len(left))
	}
}

func TestSaveFetchedOnAPhoneAsksWithTheFinishedFile(t *testing.T) {
	d, _ := exportDesk(t)
	src := filepath.Join(t.TempDir(), "cached")
	if err := os.WriteFile(src, []byte("bytes"), 0o600); err != nil {
		t.Fatal(err)
	}
	d.phone = true
	d.saveDialog = func(context.Context, string) (string, error) {
		t.Fatal("a phone has no save dialog with a path")
		return "", nil
	}
	saved := ""
	d.saveCopy = func(path, name string) error { saved = path + " as " + name; return nil }
	if err := d.saveFetched(context.Background(), "a/notes.md", func() (string, error) { return src, nil }); err != nil {
		t.Fatal(err)
	}
	if saved != src+" as notes.md" {
		t.Fatal(saved)
	}
}

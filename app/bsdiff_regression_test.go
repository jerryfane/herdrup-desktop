package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// TestMygoBsdiffLinearRegression verifies that the vendored mygo bsdiff
// implementation avoids quadratic blowups on pathological inputs (long
// repeated runs and near-matching long runs where oldScore stays within 8 of
// length) and round-trips byte-exactly through Patch and ApplyDelta.
func TestMygoBsdiffLinearRegression(t *testing.T) {
	root := filepath.Join("..")
	updateDir := filepath.Join(root, "vendor", "github.com", "egoist", "mygo", "internal", "update")
	tmp := t.TempDir()

	goVersion := "1.27.3"
	if modBytes, err := os.ReadFile(filepath.Join(root, "go.mod")); err == nil {
		for _, line := range strings.Split(string(modBytes), "\n") {
			if rest, ok := strings.CutPrefix(strings.TrimSpace(line), "go "); ok {
				goVersion = strings.TrimSpace(rest)
				break
			}
		}
	}
	if err := os.WriteFile(filepath.Join(tmp, "go.mod"), []byte("module github.com/egoist/mygo\n\ngo "+goVersion+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	pkgDir := filepath.Join(tmp, "internal", "update")
	if err := os.MkdirAll(filepath.Join(pkgDir, "version"), 0o755); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"bsdiff.go", "changelog.go", "delta.go", "files.go", "update.go"} {
		data, err := os.ReadFile(filepath.Join(updateDir, name))
		if err != nil {
			t.Fatalf("reading %s: %v", name, err)
		}
		if err := os.WriteFile(filepath.Join(pkgDir, name), data, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	verEntries, err := os.ReadDir(filepath.Join(updateDir, "version"))
	if err != nil {
		t.Fatalf("reading version/: %v", err)
	}
	for _, e := range verEntries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".go") || strings.HasSuffix(e.Name(), "_test.go") {
			continue
		}
		data, err := os.ReadFile(filepath.Join(updateDir, "version", e.Name()))
		if err != nil {
			t.Fatalf("reading version/%s: %v", e.Name(), err)
		}
		if err := os.WriteFile(filepath.Join(pkgDir, "version", e.Name()), data, 0o644); err != nil {
			t.Fatal(err)
		}
	}

	const harness = `package update

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestDiffPathologicalTwoZeroRuns(t *testing.T) {
	const run = 200_000
	oldB := make([]byte, 0, run*2+4)
	oldB = append(oldB, make([]byte, run)...)
	oldB = append(oldB, 'X', 'Y')
	oldB = append(oldB, make([]byte, run)...)
	oldB = append(oldB, 'Z', 'W')
	newB := append([]byte(nil), oldB...)
	newB[run] = 'A'

	t0 := time.Now()
	patch := Diff(oldB, newB)
	elapsed := time.Since(t0)
	if elapsed > time.Second {
		t.Fatalf("Diff took %v on %d-byte repeated-run input (want <= 1s; quadratic regression)", elapsed, len(oldB))
	}
	var out bytes.Buffer
	if err := Patch(&out, int64(len(newB)), bytes.NewReader(oldB), int64(len(oldB)), bytes.NewReader(patch), int64(len(patch))); err != nil {
		t.Fatalf("Patch failed: %v", err)
	}
	if !bytes.Equal(out.Bytes(), newB) {
		t.Fatalf("Patch output mismatch: got %d bytes, want %d", out.Len(), len(newB))
	}
}

func TestDiffPathologicalLongMatchScan(t *testing.T) {
	const run = 60_000
	prefix := bytes.Repeat([]byte("ABCDEFGH"), 100)
	oldB := make([]byte, 0, len(prefix)+run*2+32)
	oldB = append(oldB, prefix...)
	oldB = append(oldB, 'M')
	oldB = append(oldB, make([]byte, run)...)
	oldB = append(oldB, 'X')
	oldB = append(oldB, []byte("SEP1234567890")...)
	oldB = append(oldB, make([]byte, run)...)
	oldB = append(oldB, 'Y')

	newB := make([]byte, 0, len(oldB))
	newB = append(newB, prefix...)
	newB = append(newB, 'N')
	newB = append(newB, make([]byte, run)...)
	newB = append(newB, 'Y')

	t0 := time.Now()
	patch := Diff(oldB, newB)
	elapsed := time.Since(t0)
	if elapsed > time.Second {
		t.Fatalf("Diff took %v on pathological %d-byte input (want <= 1s; quadratic regression)", elapsed, len(oldB))
	}

	var out bytes.Buffer
	if err := Patch(&out, int64(len(newB)), bytes.NewReader(oldB), int64(len(oldB)), bytes.NewReader(patch), int64(len(patch))); err != nil {
		t.Fatalf("Patch failed: %v", err)
	}
	if !bytes.Equal(out.Bytes(), newB) {
		t.Fatalf("Patch output mismatch: got %d bytes, want %d", out.Len(), len(newB))
	}
}

func TestDeltaRoundTripPathological(t *testing.T) {
	const run = 60_000
	prefix := bytes.Repeat([]byte("ABCDEFGH"), 100)
	oldBin := append(append(append(append(append([]byte{}, prefix...), 'M'), make([]byte, run)...), 'X'), append(append([]byte("SEP1234567890"), make([]byte, run)...), 'Y')...)
	newBin := append(append(append(append([]byte{}, prefix...), 'N'), make([]byte, run)...), 'Y')

	oldDir := filepath.Join(t.TempDir(), "old")
	newDir := filepath.Join(t.TempDir(), "new")
	for _, d := range []string{filepath.Join(oldDir, "Contents/MacOS"), filepath.Join(oldDir, "Contents/Resources"), filepath.Join(newDir, "Contents/MacOS"), filepath.Join(newDir, "Contents/Resources")} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(oldDir, "Contents/MacOS/app"), oldBin, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(newDir, "Contents/MacOS/app"), newBin, 0o755); err != nil {
		t.Fatal(err)
	}
	unchanged := bytes.Repeat([]byte("model-weights"), 1024)
	if err := os.WriteFile(filepath.Join(oldDir, "Contents/Resources/model.bin"), unchanged, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(newDir, "Contents/Resources/model.bin"), unchanged, 0o644); err != nil {
		t.Fatal(err)
	}

	var delta bytes.Buffer
	t0 := time.Now()
	if err := WriteDelta(&delta, "0.1.2-preview.12", "0.1.2-preview.13", oldDir, newDir, nil); err != nil {
		t.Fatalf("WriteDelta: %v", err)
	}
	if elapsed := time.Since(t0); elapsed > time.Second {
		t.Fatalf("WriteDelta took %v (want <= 1s)", elapsed)
	}

	appliedDir := filepath.Join(t.TempDir(), "applied")
	if err := ApplyDelta(bytes.NewReader(delta.Bytes()), int64(delta.Len()), "0.1.2-preview.12", "0.1.2-preview.13", oldDir, appliedDir); err != nil {
		t.Fatalf("ApplyDelta: %v", err)
	}
	gotBin, err := os.ReadFile(filepath.Join(appliedDir, "Contents/MacOS/app"))
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(gotBin, newBin) {
		t.Fatal("applied binary does not match new binary")
	}
	gotModel, err := os.ReadFile(filepath.Join(appliedDir, "Contents/Resources/model.bin"))
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(gotModel, unchanged) {
		t.Fatal("applied unchanged file does not match")
	}
}
`
	if err := os.WriteFile(filepath.Join(pkgDir, "regression_test.go"), []byte(harness), 0o644); err != nil {
		t.Fatal(err)
	}

	cmd := exec.Command("go", "test", "-v", "./internal/update")
	cmd.Dir = tmp
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("vendored bsdiff regression check failed:\n%s", out)
	}
}

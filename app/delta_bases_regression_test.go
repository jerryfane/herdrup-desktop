package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

// TestMygoDeltaPrereleaseBasesRegression verifies that our cmd/mygo/updates.go
// patch (third_party/mygo/delta-prerelease-bases.patch) selects delta bases
// from both the published stable manifest and the highest-version release
// including prereleases, deduplicated, older than the built version, capped at
// updates.deltas, and preserving published.Previous handling.
func TestMygoDeltaPrereleaseBasesRegression(t *testing.T) {
	root := filepath.Join("..")
	var upstream struct {
		Module  string `json:"module"`
		Version string `json:"version"`
		Sum     string `json:"sum"`
	}
	upBytes, err := os.ReadFile(filepath.Join(root, "third_party", "mygo", "upstream.json"))
	if err != nil {
		t.Fatalf("reading upstream.json: %v", err)
	}
	if err := json.Unmarshal(upBytes, &upstream); err != nil {
		t.Fatalf("parsing upstream.json: %v", err)
	}

	dl := exec.Command("go", "mod", "download", "-json", upstream.Module+"@"+upstream.Version)
	dl.Dir = root
	dlOut, err := dl.Output()
	if err != nil {
		t.Fatalf("go mod download: %v", err)
	}
	var modInfo struct {
		Dir string `json:"Dir"`
		Sum string `json:"Sum"`
	}
	if err := json.Unmarshal(dlOut, &modInfo); err != nil {
		t.Fatalf("parsing go mod download output: %v", err)
	}
	if modInfo.Sum != upstream.Sum || modInfo.Dir == "" {
		t.Fatalf("unexpected module download: sum=%q dir=%q", modInfo.Sum, modInfo.Dir)
	}

	tmp := t.TempDir()
	for _, rel := range []string{
		"go.mod",
		"go.sum",
		"cmd/mygo",
		"i18n",
		"internal/download",
		"internal/i18ngen",
		"internal/i18nlink",
		"internal/l10n",
		"internal/mobile",
		"internal/nativegen",
		"internal/nativelib",
		"internal/nsis",
		"internal/squashfs",
		"internal/uimigrate",
		"internal/uivet",
		"internal/update",
		"internal/wait",
		"internal/webview2",
		"locales",
	} {
		if err := copyTreeWritable(filepath.Join(modInfo.Dir, rel), filepath.Join(tmp, rel)); err != nil {
			t.Fatalf("copying %s: %v", rel, err)
		}
	}

	updatesPath := filepath.Join(tmp, "cmd", "mygo", "updates.go")
	origBytes, err := os.ReadFile(updatesPath)
	if err != nil {
		t.Fatalf("reading updates.go: %v", err)
	}
	sum := sha256.Sum256(origBytes)
	const expectedUpdatesSha256 = "29708311a3df358a451e656f01d0e2ba4bbf4b91db41f4a09c2e0d3c40e0d251"
	if got := hex.EncodeToString(sum[:]); got != expectedUpdatesSha256 {
		t.Fatalf("upstream cmd/mygo/updates.go sha256 mismatch: got %s want %s", got, expectedUpdatesSha256)
	}
	patchBytes, err := os.ReadFile(filepath.Join(root, "third_party", "mygo", "delta-prerelease-bases.patch"))
	if err != nil {
		t.Fatalf("reading patch: %v", err)
	}
	patched, err := applyStrictUnifiedPatch(string(origBytes), string(patchBytes))
	if err != nil {
		t.Fatalf("applying delta-prerelease-bases.patch: %v", err)
	}
	linuxUpdatesPatchBytes, err := os.ReadFile(filepath.Join(root, "third_party", "mygo", "linux-gtk4-updates.patch"))
	if err != nil {
		t.Fatalf("reading linux-gtk4-updates.patch: %v", err)
	}
	patched, err = applyStrictUnifiedPatch(patched, string(linuxUpdatesPatchBytes))
	if err != nil {
		t.Fatalf("applying linux-gtk4-updates.patch: %v", err)
	}
	if err := os.WriteFile(updatesPath, []byte(patched), 0o644); err != nil {
		t.Fatalf("writing patched updates.go: %v", err)
	}

	installScriptPath := filepath.Join(tmp, "cmd", "mygo", "installscript.go")
	origInstallBytes, err := os.ReadFile(installScriptPath)
	if err != nil {
		t.Fatalf("reading installscript.go: %v", err)
	}
	installSum := sha256.Sum256(origInstallBytes)
	const expectedInstallScriptSha256 = "b062ea4c4d7c1485ac4c2adb33975ca79dbad48363e50388282192f83296f729"
	if got := hex.EncodeToString(installSum[:]); got != expectedInstallScriptSha256 {
		t.Fatalf("upstream cmd/mygo/installscript.go sha256 mismatch: got %s want %s", got, expectedInstallScriptSha256)
	}
	linuxInstallPatchBytes, err := os.ReadFile(filepath.Join(root, "third_party", "mygo", "linux-gtk4-installscript.patch"))
	if err != nil {
		t.Fatalf("reading linux-gtk4-installscript.patch: %v", err)
	}
	patchedInstall, err := applyStrictUnifiedPatch(string(origInstallBytes), string(linuxInstallPatchBytes))
	if err != nil {
		t.Fatalf("applying linux-gtk4-installscript.patch: %v", err)
	}
	if err := os.WriteFile(installScriptPath, []byte(patchedInstall), 0o644); err != nil {
		t.Fatalf("writing patched installscript.go: %v", err)
	}

	const harness = `package main

import (
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/egoist/mygo/internal/update"
)

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func makeDeterministicPayload(tag string) []byte {
	// 64 KiB of incompressible bytes with a small version-specific header so
	// bsdiff deltas are much smaller than the full tar.gz archive.
	out := make([]byte, 64*1024)
	state := sha256.Sum256([]byte("herdrup-delta-base-fixture"))
	for i := 0; i < len(out); i += len(state) {
		copy(out[i:], state[:])
		state = sha256.Sum256(state[:])
	}
	copy(out[:32], []byte("version:"+tag))
	return out
}

type fixtureArchive struct {
	archive update.Archive
	bytes   []byte
}

func buildFixtureArchive(t *testing.T, keys *signingKeys, version, rawURL string) fixtureArchive {
	t.Helper()
	stage := t.TempDir()
	if err := os.WriteFile(filepath.Join(stage, "herdrup"), makeDeterministicPayload(version), 0o755); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(stage, "herdrup.tar.gz")
	size, sig, sig2, _, err := writeSigned(path, keys, update.File{App: "com.example.herdrup", Kind: "archive", Target: "linux-amd64", Version: version}, func(w io.Writer) error {
		return update.WriteArchive(w, stage, []string{"herdrup"})
	})
	if err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return fixtureArchive{
		archive: update.Archive{
			Version:    version,
			URL:        rawURL,
			Size:       size,
			Signature:  sig,
			Signature2: sig2,
		},
		bytes: data,
	}
}

func TestWriteDeltasIncludesPrereleaseAndStableBases(t *testing.T) {
	pub, priv, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatal(err)
	}
	keys := &signingKeys{ed25519: priv}
	pubB64 := base64.StdEncoding.EncodeToString(pub)

	const repo = "owner/repo"
	const target = "linux-amd64"
	archiveURL := func(ver string) string {
		return "https://github.com/" + repo + "/releases/download/v" + ver + "/herdrup-" + ver + "-" + target + ".tar.gz"
	}
	manifestURL := func(tag string) string {
		return "https://github.com/" + repo + "/releases/download/" + tag + "/update-linux-gtk4-amd64.json"
	}
	latestManifestURL := "https://github.com/" + repo + "/releases/latest/download/update-linux-gtk4-amd64.json"
	releasesAPIURL := "https://api.github.com/repos/" + repo + "/releases?per_page=100&page=1"

	fixtures := map[string]fixtureArchive{}
	for _, ver := range []string{"0.1.0", "0.1.0-preview.1", "0.1.1", "0.1.2-preview.12", "0.1.2-preview.13"} {
		fixtures[ver] = buildFixtureArchive(t, keys, ver, archiveURL(ver))
	}

	makeManifest := func(ver string, prev ...string) []byte {
		fa := fixtures[ver]
		m := update.Manifest{
			Version:    fa.archive.Version,
			URL:        fa.archive.URL,
			Size:       fa.archive.Size,
			Signature:  fa.archive.Signature,
			Signature2: fa.archive.Signature2,
		}
		for _, p := range prev {
			m.Previous = append(m.Previous, fixtures[p].archive)
		}
		b, err := json.Marshal(m)
		if err != nil {
			t.Fatal(err)
		}
		return b
	}

	type ghRelease struct {
		TagName    string ` + "`json:\"tag_name\"`" + `
		Draft      bool   ` + "`json:\"draft\"`" + `
		Prerelease bool   ` + "`json:\"prerelease\"`" + `
	}

	cases := []struct {
		name         string
		buildVersion string
		deltas       int
		releases     []ghRelease
		latestBody   []byte // nil => 404
		tagBodies    map[string][]byte
		wantBases    []string
		wantPrevious []string
	}{
		{
			name:         "stable_and_preview_building_next_preview",
			buildVersion: "0.1.2-preview.14",
			deltas:       2,
			releases: []ghRelease{
				{TagName: "v0.1.2-preview.13", Prerelease: true},
				{TagName: "v0.1.1", Prerelease: false},
			},
			latestBody: makeManifest("0.1.1", "0.1.0"),
			tagBodies: map[string][]byte{
				"v0.1.2-preview.13": makeManifest("0.1.2-preview.13", "0.1.2-preview.12"),
			},
			wantBases:    []string{"0.1.2-preview.13", "0.1.1"},
			wantPrevious: []string{"0.1.2-preview.13"},
		},
		{
			name:         "stable_and_preview_building_stable",
			buildVersion: "0.1.2",
			deltas:       2,
			releases: []ghRelease{
				{TagName: "v0.1.2-preview.13", Prerelease: true},
				{TagName: "v0.1.1", Prerelease: false},
			},
			latestBody: makeManifest("0.1.1"),
			tagBodies: map[string][]byte{
				"v0.1.2-preview.13": makeManifest("0.1.2-preview.13", "0.1.2-preview.12"),
			},
			wantBases:    []string{"0.1.2-preview.13", "0.1.1"},
			wantPrevious: []string{"0.1.2-preview.13"},
		},
		{
			name:         "no_prerelease_newer_than_stable",
			buildVersion: "0.1.2",
			deltas:       2,
			releases: []ghRelease{
				{TagName: "v0.1.1", Prerelease: false},
			},
			latestBody: makeManifest("0.1.1"),
			tagBodies: map[string][]byte{
				"v0.1.1": makeManifest("0.1.1"),
			},
			wantBases:    []string{"0.1.1"},
			wantPrevious: []string{"0.1.1"},
		},
		{
			name:         "dedupe_same_version_keeps_previous",
			buildVersion: "0.1.2",
			deltas:       2,
			releases: []ghRelease{
				{TagName: "v0.1.1", Prerelease: false},
			},
			latestBody: makeManifest("0.1.1", "0.1.0"),
			tagBodies: map[string][]byte{
				"v0.1.1": makeManifest("0.1.1", "0.1.0"),
			},
			wantBases:    []string{"0.1.1", "0.1.0"},
			wantPrevious: []string{"0.1.1"},
		},
		{
			name:         "only_prerelease_published",
			buildVersion: "0.1.0-preview.2",
			deltas:       2,
			releases: []ghRelease{
				{TagName: "v0.1.0-preview.1", Prerelease: true},
			},
			latestBody: nil,
			tagBodies: map[string][]byte{
				"v0.1.0-preview.1": makeManifest("0.1.0-preview.1"),
			},
			wantBases:    []string{"0.1.0-preview.1"},
			wantPrevious: []string{"0.1.0-preview.1"},
		},
		{
			name:         "deltas_3_keeps_previous_after_primary",
			buildVersion: "0.1.2-preview.14",
			deltas:       3,
			releases: []ghRelease{
				{TagName: "v0.1.2-preview.13", Prerelease: true},
				{TagName: "v0.1.1", Prerelease: false},
			},
			latestBody: makeManifest("0.1.1", "0.1.0"),
			tagBodies: map[string][]byte{
				"v0.1.2-preview.13": makeManifest("0.1.2-preview.13", "0.1.2-preview.12"),
			},
			wantBases:    []string{"0.1.2-preview.13", "0.1.2-preview.12", "0.1.1"},
			wantPrevious: []string{"0.1.2-preview.13", "0.1.2-preview.12"},
		},
	}

	origTransport := http.DefaultTransport
	t.Cleanup(func() { http.DefaultTransport = origTransport })

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			relJSON, err := json.Marshal(tc.releases)
			if err != nil {
				t.Fatal(err)
			}
			responses := map[string][]byte{
				releasesAPIURL: relJSON,
			}
			if tc.latestBody != nil {
				responses[latestManifestURL] = tc.latestBody
			}
			for tag, body := range tc.tagBodies {
				responses[manifestURL(tag)] = body
			}
			for _, fa := range fixtures {
				responses[fa.archive.URL] = fa.bytes
			}

			http.DefaultTransport = roundTripFunc(func(req *http.Request) (*http.Response, error) {
				body, ok := responses[req.URL.String()]
				if !ok {
					return &http.Response{
						StatusCode: http.StatusNotFound,
						Status:     "404 Not Found",
						Body:       io.NopCloser(bytes.NewReader(nil)),
						Request:    req,
					}, nil
				}
				return &http.Response{
					StatusCode: http.StatusOK,
					Status:     "200 OK",
					Body:       io.NopCloser(bytes.NewReader(body)),
					Request:    req,
				}, nil
			})

			stage := t.TempDir()
			if err := os.WriteFile(filepath.Join(stage, "herdrup"), makeDeterministicPayload(tc.buildVersion), 0o755); err != nil {
				t.Fatal(err)
			}
			curArchive := buildFixtureArchive(t, keys, tc.buildVersion, archiveURL(tc.buildVersion))
			n := tc.deltas
			cfg := &Config{
				Name:       "herdrup",
				Slug:       "herdrup",
				Identifier: "com.example.herdrup",
				Version:    tc.buildVersion,
				Updates: &Updates{
					PublicKey: pubB64,
					GitHub:    repo,
					TagPrefix: "v",
					Deltas:    &n,
				},
			}
			m := update.Manifest{
				Version: tc.buildVersion,
				Size:    curArchive.archive.Size,
			}
			if _, err := writeDeltas(cfg, keys, stage, target, []string{"herdrup"}, &m, tc.deltas); err != nil {
				t.Fatalf("writeDeltas: %v", err)
			}
			var gotBases []string
			for _, d := range m.Deltas {
				gotBases = append(gotBases, d.From)
			}
			if !slices.Equal(gotBases, tc.wantBases) {
				t.Fatalf("delta bases = %v, want %v", gotBases, tc.wantBases)
			}
			var gotPrev []string
			for _, p := range m.Previous {
				gotPrev = append(gotPrev, p.Version)
			}
			if !slices.Equal(gotPrev, tc.wantPrevious) {
				t.Fatalf("manifest.Previous = %v, want %v", gotPrev, tc.wantPrevious)
			}
		})
	}
}

func TestLinuxGTK4UpdateFeedIsolation(t *testing.T) {
	pub, priv, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatal(err)
	}
	pubB64 := base64.StdEncoding.EncodeToString(pub)
	t.Setenv("MYGO_UPDATER_PRIVATE_KEY", base64.StdEncoding.EncodeToString(priv))
	zero := 0
	cfg := &Config{
		Name:       "herdrup",
		Slug:       "herdrup",
		Identifier: "com.example.herdrup",
		Version:    "0.1.2-preview.27",
		Updates: &Updates{
			PublicKey: pubB64,
			GitHub:    "owner/repo",
			TagPrefix: "v",
			Deltas:    &zero,
		},
	}

	// Linux targets use the isolated GTK 4 manifest name; macOS and Windows stay unchanged.
	if got := cfg.updateFeed("linux-amd64"); got != "https://github.com/owner/repo/releases/latest/download/update-linux-gtk4-amd64.json" {
		t.Fatalf("linux-amd64 feed = %q", got)
	}
	if got := cfg.updateFeed("linux-arm64"); got != "https://github.com/owner/repo/releases/latest/download/update-linux-gtk4-arm64.json" {
		t.Fatalf("linux-arm64 feed = %q", got)
	}
	if got := cfg.updateFeed("darwin-universal"); got != "https://github.com/owner/repo/releases/latest/download/update-darwin-universal.json" {
		t.Fatalf("darwin-universal feed = %q", got)
	}
	if got := cfg.updateFeed("windows-amd64"); got != "https://github.com/owner/repo/releases/latest/download/update-windows-amd64.json" {
		t.Fatalf("windows-amd64 feed = %q", got)
	}

	// writeArchive for linux-amd64 emits update-linux-gtk4-amd64.json and never update-linux-amd64.json.
	stage := t.TempDir()
	if err := os.WriteFile(filepath.Join(stage, "herdrup"), makeDeterministicPayload(cfg.Version), 0o755); err != nil {
		t.Fatal(err)
	}
	written, err := writeArchive(cfg, stage, "linux-amd64", []string{"herdrup"}, "")
	if err != nil {
		t.Fatalf("writeArchive: %v", err)
	}
	if _, err := os.Stat(filepath.Join(stage, "update-linux-gtk4-amd64.json")); err != nil {
		t.Fatalf("expected update-linux-gtk4-amd64.json to be written: %v (files=%v)", err, written)
	}
	if _, err := os.Stat(filepath.Join(stage, "update-linux-amd64.json")); !os.IsNotExist(err) {
		t.Fatalf("legacy update-linux-amd64.json must not be written (err=%v)", err)
	}

	// Linux install.sh fetches update-linux-gtk4-<arch>.json, never update-$target.json.
	script := installScript(cfg)
	if !strings.Contains(script, "update-linux-gtk4-${target#linux-}.json") {
		t.Fatalf("install.sh missing isolated gtk4 manifest name")
	}
	if strings.Contains(script, "update-$target.json") {
		t.Fatalf("install.sh must not reference legacy update-$target.json")
	}
}
`
	if err := os.WriteFile(filepath.Join(tmp, "cmd", "mygo", "delta_bases_test.go"), []byte(harness), 0o644); err != nil {
		t.Fatal(err)
	}

	vet := exec.Command("go", "vet", "./cmd/mygo")
	vet.Dir = tmp
	if out, err := vet.CombinedOutput(); err != nil {
		t.Fatalf("go vet ./cmd/mygo failed:\n%s", out)
	}

	cmd := exec.Command("go", "test", "-v", "-run", "TestWriteDeltasIncludesPrereleaseAndStableBases|TestLinuxGTK4UpdateFeedIsolation", "./cmd/mygo")
	cmd.Dir = tmp
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("patched cmd/mygo delta base test failed:\n%s", out)
	}
}

func copyTreeWritable(src, dst string) error {
	info, err := os.Stat(src)
	if err != nil {
		return err
	}
	if !info.IsDir() {
		if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
			return err
		}
		in, err := os.Open(src)
		if err != nil {
			return err
		}
		defer in.Close()
		out, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644)
		if err != nil {
			return err
		}
		_, err = io.Copy(out, in)
		if cerr := out.Close(); err == nil {
			err = cerr
		}
		return err
	}
	if err := os.MkdirAll(dst, 0o755); err != nil {
		return err
	}
	entries, err := os.ReadDir(src)
	if err != nil {
		return err
	}
	for _, e := range entries {
		if err := copyTreeWritable(filepath.Join(src, e.Name()), filepath.Join(dst, e.Name())); err != nil {
			return err
		}
	}
	return nil
}

func applyStrictUnifiedPatch(original, patchText string) (string, error) {
	trailingNewline := strings.HasSuffix(original, "\n")
	trimmed := strings.TrimSuffix(original, "\n")
	origLines := strings.Split(trimmed, "\n")
	patchLines := strings.Split(strings.ReplaceAll(patchText, "\r\n", "\n"), "\n")

	var out []string
	cursor := 0
	hunks := 0
	for i := 0; i < len(patchLines); {
		line := patchLines[i]
		if !strings.HasPrefix(line, "@@ ") {
			i++
			continue
		}
		// Parse "@@ -oldStart,oldCount +newStart,newCount @@..."
		fields := strings.Split(line, " ")
		if len(fields) < 4 || !strings.HasPrefix(fields[1], "-") || !strings.HasPrefix(fields[2], "+") {
			return "", fmt.Errorf("invalid hunk header: %q", line)
		}
		oldStart, oldCount, err := parseHunkRange(fields[1][1:])
		if err != nil {
			return "", err
		}
		_, newCount, err := parseHunkRange(fields[2][1:])
		if err != nil {
			return "", err
		}
		target := oldStart - 1
		if target < cursor || target > len(origLines) {
			return "", fmt.Errorf("hunk start out of range: %q", line)
		}
		out = append(out, origLines[cursor:target]...)
		cursor = target
		i++

		seenOld, seenNew := 0, 0
		for seenOld < oldCount || seenNew < newCount {
			if i >= len(patchLines) {
				return "", fmt.Errorf("unexpected EOF inside hunk %q", line)
			}
			p := patchLines[i]
			i++
			if len(p) == 0 {
				return "", fmt.Errorf("empty patch line inside hunk %q", line)
			}
			op, text := p[0], p[1:]
			switch op {
			case ' ':
				if origLines[cursor] != text {
					return "", fmt.Errorf("context mismatch at line %d", cursor+1)
				}
				out = append(out, origLines[cursor])
				cursor++
				seenOld++
				seenNew++
			case '-':
				if origLines[cursor] != text {
					return "", fmt.Errorf("removal mismatch at line %d", cursor+1)
				}
				cursor++
				seenOld++
			case '+':
				out = append(out, text)
				seenNew++
			default:
				return "", fmt.Errorf("unsupported patch op %q", p)
			}
		}
		hunks++
	}
	if hunks == 0 {
		return "", fmt.Errorf("no hunks in patch")
	}
	out = append(out, origLines[cursor:]...)
	res := strings.Join(out, "\n")
	if trailingNewline {
		res += "\n"
	}
	return res, nil
}

func parseHunkRange(s string) (start, count int, err error) {
	a, b, hasComma := strings.Cut(s, ",")
	start, err = strconv.Atoi(a)
	if err != nil {
		return 0, 0, err
	}
	if !hasComma {
		return start, 1, nil
	}
	count, err = strconv.Atoi(b)
	return start, count, err
}

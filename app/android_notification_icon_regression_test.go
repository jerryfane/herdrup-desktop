package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"image/color"
	"image/png"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

// TestAndroidNotificationIconAssetIsMonochrome verifies that the committed
// Android notification icon is a square, pure-white-on-transparent silhouette
// so Android does not render an opaque square in the status bar / shade.
func TestAndroidNotificationIconAssetIsMonochrome(t *testing.T) {
	iconPath := filepath.Join("..", "resources", "android-notification-icon.png")
	data, err := os.ReadFile(iconPath)
	if err != nil {
		t.Fatalf("reading %s: %v", iconPath, err)
	}
	img, err := png.Decode(bytes.NewReader(data))
	if err != nil {
		t.Fatalf("decoding %s: %v", iconPath, err)
	}
	b := img.Bounds()
	if b.Dx() < 96 || b.Dx() != b.Dy() {
		t.Fatalf("notification icon must be square >=96px, got %dx%d", b.Dx(), b.Dy())
	}
	// All four corners must be fully transparent (no opaque square background).
	corners := [][2]int{
		{b.Min.X, b.Min.Y},
		{b.Max.X - 1, b.Min.Y},
		{b.Min.X, b.Max.Y - 1},
		{b.Max.X - 1, b.Max.Y - 1},
	}
	for _, c := range corners {
		p := color.NRGBAModel.Convert(img.At(c[0], c[1])).(color.NRGBA)
		if p.A != 0 {
			t.Fatalf("corner (%d,%d) alpha=%d, want 0 (transparent background)", c[0], c[1], p.A)
		}
	}
	var opaqueWhite, transparent int
	for y := b.Min.Y; y < b.Max.Y; y++ {
		for x := b.Min.X; x < b.Max.X; x++ {
			p := color.NRGBAModel.Convert(img.At(x, y)).(color.NRGBA)
			if p.A == 0 {
				transparent++
				continue
			}
			if p.R != 255 || p.G != 255 || p.B != 255 {
				t.Fatalf("visible pixel at (%d,%d) is rgba(%d,%d,%d,%d), want pure white (255,255,255,a)", x, y, p.R, p.G, p.B, p.A)
			}
			if p.A == 255 {
				opaqueWhite++
			}
		}
	}
	if opaqueWhite == 0 || transparent == 0 {
		t.Fatalf("expected both opaque white silhouette (%d) and transparent pixels (%d)", opaqueWhite, transparent)
	}
}

// TestMygoAndroidNotificationIconRegression verifies that
// third_party/mygo/android-notification-icon.patch applies cleanly to the
// pinned upstream cmd/mygo/android.go, emits all 5 density notification
// drawables and FCM default_notification_icon meta-data when
// resources/android-notification-icon.png is present, omits them when absent,
// and keeps upstream cmd/mygo tests passing.
func TestMygoAndroidNotificationIconRegression(t *testing.T) {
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

	androidPath := filepath.Join(tmp, "cmd", "mygo", "android.go")
	origBytes, err := os.ReadFile(androidPath)
	if err != nil {
		t.Fatalf("reading android.go: %v", err)
	}
	sum := sha256.Sum256(origBytes)
	const expectedAndroidSha256 = "c82860755f262ef527077e20e141d4296025f898962960c5d0058cf806f56f78"
	if got := hex.EncodeToString(sum[:]); got != expectedAndroidSha256 {
		t.Fatalf("upstream cmd/mygo/android.go sha256 mismatch: got %s want %s", got, expectedAndroidSha256)
	}
	patchBytes, err := os.ReadFile(filepath.Join(root, "third_party", "mygo", "android-notification-icon.patch"))
	if err != nil {
		t.Fatalf("reading android-notification-icon.patch: %v", err)
	}
	patched, err := applyStrictUnifiedPatch(string(origBytes), string(patchBytes))
	if err != nil {
		t.Fatalf("applying android-notification-icon.patch: %v", err)
	}
	if err := os.WriteFile(androidPath, []byte(patched), 0o644); err != nil {
		t.Fatalf("writing patched android.go: %v", err)
	}
	for _, kp := range []struct {
		rel, expectedSha, patchName string
	}{
		{"internal/mobile/android/mygo/src/main/java/dev/mygo/HostImpl.kt", "8a590fee633bbfc43126e5d73307f5b53ab676fc846bafabc48faf85f8d1ae73", "android-notification-icon-host.patch"},
		{"internal/mobile/android/mygo/src/main/java/dev/mygo/KeepRunningService.kt", "145c461affe81dc3d275d9fe86db7999f478ba1d0dd92600023488df7736258a", "android-notification-icon-service.patch"},
	} {
		ktPath := filepath.Join(tmp, filepath.FromSlash(kp.rel))
		origKt, err := os.ReadFile(ktPath)
		if err != nil {
			t.Fatalf("reading %s: %v", kp.rel, err)
		}
		ktSum := sha256.Sum256(origKt)
		if got := hex.EncodeToString(ktSum[:]); got != kp.expectedSha {
			t.Fatalf("upstream %s sha256 mismatch: got %s want %s", kp.rel, got, kp.expectedSha)
		}
		ktPatch, err := os.ReadFile(filepath.Join(root, "third_party", "mygo", kp.patchName))
		if err != nil {
			t.Fatalf("reading %s: %v", kp.patchName, err)
		}
		patchedKt, err := applyStrictUnifiedPatch(string(origKt), string(ktPatch))
		if err != nil {
			t.Fatalf("applying %s: %v", kp.patchName, err)
		}
		if err := os.WriteFile(ktPath, []byte(patchedKt), 0o644); err != nil {
			t.Fatalf("writing patched %s: %v", kp.rel, err)
		}
	}

	realIconBytes, err := os.ReadFile(filepath.Join(root, "resources", "android-notification-icon.png"))
	if err != nil {
		t.Fatalf("reading repo notification icon: %v", err)
	}
	if err := os.WriteFile(filepath.Join(tmp, "cmd", "mygo", "testdata_notif_icon.png"), realIconBytes, 0o644); err != nil {
		t.Fatalf("staging testdata icon: %v", err)
	}

	const harness = `package main

import (
	"bytes"
	"image/color"
	"image/png"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestAndroidNotificationIconManifestAndDrawables(t *testing.T) {
	// Without resources/android-notification-icon.png: omitted cleanly.
	emptyRoot := t.TempDir()
	emptyCfg := &Config{root: emptyRoot, Name: "herdrup", Identifier: "com.jerryfane.herdrup"}
	if m := string(androidManifest(emptyCfg, nil)); strings.Contains(m, "default_notification_icon") {
		t.Fatalf("manifest unexpectedly contained default_notification_icon when icon is absent:\n%s", m)
	}
	emptyRes := t.TempDir()
	if err := writeAndroidNotificationIcons(emptyCfg, emptyRes); err != nil {
		t.Fatalf("writeAndroidNotificationIcons(absent): %v", err)
	}
	if entries, _ := os.ReadDir(emptyRes); len(entries) != 0 {
		t.Fatalf("expected empty res dir when icon absent, got %d entries", len(entries))
	}

	// With the real repo icon: manifest sets default_notification_icon and all 5 densities are rendered.
	iconRoot := t.TempDir()
	iconBytes, err := os.ReadFile("testdata_notif_icon.png")
	if err != nil {
		t.Fatalf("reading staged icon: %v", err)
	}
	dst := filepath.Join(iconRoot, "resources", "android-notification-icon.png")
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(dst, iconBytes, 0o644); err != nil {
		t.Fatal(err)
	}
	cfg := &Config{root: iconRoot, Name: "herdrup", Identifier: "com.jerryfane.herdrup"}
	m := string(androidManifest(cfg, nil))
	wantMeta := "android:name=\"com.google.firebase.messaging.default_notification_icon\" android:resource=\"@drawable/ic_stat_notification\""
	if !strings.Contains(m, wantMeta) {
		t.Fatalf("manifest missing %q:\n%s", wantMeta, m)
	}

	res := t.TempDir()
	if err := writeAndroidNotificationIcons(cfg, res); err != nil {
		t.Fatalf("writeAndroidNotificationIcons(present): %v", err)
	}
	wantSizes := map[string]int{"mdpi": 24, "hdpi": 36, "xhdpi": 48, "xxhdpi": 72, "xxxhdpi": 96}
	for density, want := range wantSizes {
		p := filepath.Join(res, "drawable-"+density, "ic_stat_notification.png")
		b, err := os.ReadFile(p)
		if err != nil {
			t.Fatalf("missing %s: %v", p, err)
		}
		img, err := png.Decode(bytes.NewReader(b))
		if err != nil {
			t.Fatalf("decode %s: %v", p, err)
		}
		if img.Bounds().Dx() != want || img.Bounds().Dy() != want {
			t.Fatalf("%s size = %dx%d, want %dx%d", p, img.Bounds().Dx(), img.Bounds().Dy(), want, want)
		}
		corner := color.NRGBAModel.Convert(img.At(0, 0)).(color.NRGBA)
		if corner.A != 0 {
			t.Fatalf("%s corner alpha=%d, want 0", p, corner.A)
		}
	}
}
`
	if err := os.WriteFile(filepath.Join(tmp, "cmd", "mygo", "android_notification_icon_test.go"), []byte(harness), 0o644); err != nil {
		t.Fatal(err)
	}

	vet := exec.Command("go", "vet", "./cmd/mygo")
	vet.Dir = tmp
	if out, err := vet.CombinedOutput(); err != nil {
		t.Fatalf("go vet ./cmd/mygo failed:\n%s", out)
	}

	cmd := exec.Command("go", "test", "-v", "-run", "TestAndroidNotificationIconManifestAndDrawables", "./cmd/mygo")
	cmd.Dir = tmp
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("patched cmd/mygo notification icon test failed:\n%s", out)
	}
}

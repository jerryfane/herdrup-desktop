package main

import (
	"archive/zip"
	"encoding/base64"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// TestAndroidReleaseScriptFailsClosed verifies scripts/android-release.sh
// refuses to proceed whenever any required signing secret is missing, rejects
// CN=Android Debug keystores, and catches debug-signed / mismatched /
// debuggable / incomplete APKs in verify-apk.
func TestAndroidReleaseScriptFailsClosed(t *testing.T) {
	script := filepath.Join("..", "scripts", "android-release.sh")
	if _, err := os.Stat(script); err != nil {
		t.Fatalf("missing %s: %v", script, err)
	}

	// 1. Missing any of the 3 required secrets must fail closed and create no keystore.
	baseEnv := map[string]string{
		"ANDROID_KEYSTORE_BASE64":   base64.StdEncoding.EncodeToString([]byte("dummy")),
		"ANDROID_KEYSTORE_PASSWORD": "test-password",
		"ANDROID_KEY_ALIAS":         "herdrup-release",
	}
	for _, drop := range []string{"ANDROID_KEYSTORE_BASE64", "ANDROID_KEYSTORE_PASSWORD", "ANDROID_KEY_ALIAS"} {
		t.Run("missing_"+drop, func(t *testing.T) {
			tmp := t.TempDir()
			ks := filepath.Join(tmp, "release.keystore")
			sha := filepath.Join(tmp, "cert.sha256")
			cmd := exec.Command("bash", script, "prepare-keystore", ks, sha)
			env := os.Environ()
			for k, v := range baseEnv {
				if k == drop {
					env = append(env, k+"=")
				} else {
					env = append(env, k+"="+v)
				}
			}
			cmd.Env = env
			out, err := cmd.CombinedOutput()
			if err == nil {
				t.Fatalf("expected failure when %s is missing, got exit 0:\n%s", drop, out)
			}
			if !strings.Contains(string(out), drop) || !strings.Contains(string(out), "Refusing to fall back") {
				t.Fatalf("expected clear error naming %s and refusing debug fallback, got:\n%s", drop, out)
			}
			if _, statErr := os.Stat(ks); !os.IsNotExist(statErr) {
				t.Fatalf("keystore file must not exist after failed prepare-keystore")
			}
		})
	}

	// 2. Hermetic stub tools to test prepare-keystore (valid vs debug cert) and verify-apk guards.
	const wantSHA = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
	const wrongSHA = "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210"

	makeStubBin := func(t *testing.T, keytoolOut, apksignerOut, badgingOut, xmltreeOut string) string {
		t.Helper()
		bin := t.TempDir()
		writeStub := func(name, body string) {
			p := filepath.Join(bin, name)
			if err := os.WriteFile(p, []byte("#!/usr/bin/env bash\n"+body+"\n"), 0o755); err != nil {
				t.Fatal(err)
			}
		}
		writeStub("keytool", "cat <<'EOF'\n"+keytoolOut+"\nEOF")
		writeStub("jarsigner", "echo 'jar verified.'")
		writeStub("apksigner", "cat <<'EOF'\n"+apksignerOut+"\nEOF")
		writeStub("aapt2", `case "$2" in
  badging) cat <<'EOF'
`+badgingOut+`
EOF
    ;;
  xmltree) cat <<'EOF'
`+xmltreeOut+`
EOF
    ;;
  resources)
    echo "resource 0x7f070001 dev.mygo.app:drawable/ic_stat_notification"
    # Emit >256 KiB after the match so any pipe into grep -q triggers SIGPIPE under pipefail.
    python3 -c 'print("padding line for resource table\n" * 12000)'
    ;;
  *) exit 1 ;;
esac`)
		return bin
	}

	makeFakeAPK := func(t *testing.T, files []string) string {
		t.Helper()
		p := filepath.Join(t.TempDir(), "test.apk")
		f, err := os.Create(p)
		if err != nil {
			t.Fatal(err)
		}
		zw := zip.NewWriter(f)
		for _, name := range files {
			w, err := zw.Create(name)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := w.Write([]byte("x")); err != nil {
				t.Fatal(err)
			}
		}
		if err := zw.Close(); err != nil {
			t.Fatal(err)
		}
		if err := f.Close(); err != nil {
			t.Fatal(err)
		}
		return p
	}

	t.Run("prepare_rejects_android_debug_cert", func(t *testing.T) {
		bin := makeStubBin(t, "Owner: C=US, O=Android, CN=Android Debug\n\t SHA256: 01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF", "", "", "")
		tmp := t.TempDir()
		ks := filepath.Join(tmp, "release.keystore")
		sha := filepath.Join(tmp, "cert.sha256")
		cmd := exec.Command("bash", script, "prepare-keystore", ks, sha)
		cmd.Env = append(os.Environ(),
			"PATH="+bin+":"+os.Getenv("PATH"),
			"ANDROID_KEYSTORE_BASE64="+baseEnv["ANDROID_KEYSTORE_BASE64"],
			"ANDROID_KEYSTORE_PASSWORD="+baseEnv["ANDROID_KEYSTORE_PASSWORD"],
			"ANDROID_KEY_ALIAS="+baseEnv["ANDROID_KEY_ALIAS"],
		)
		out, err := cmd.CombinedOutput()
		if err == nil {
			t.Fatalf("expected debug cert rejection, got exit 0:\n%s", out)
		}
		if !strings.Contains(string(out), "CN=Android Debug") {
			t.Fatalf("expected CN=Android Debug error, got:\n%s", out)
		}
		if _, statErr := os.Stat(ks); !os.IsNotExist(statErr) {
			t.Fatalf("keystore file must be deleted on debug cert rejection")
		}
	})

	const validFeatures = "\nuses-feature-not-required: name='android.hardware.camera'\nuses-feature-not-required: name='android.hardware.camera.autofocus'\nuses-feature-not-required: name='android.hardware.microphone'"
	// Real aapt2 dump xmltree format (build-tools 36.0.0).
	const validXMLTree = "A: http://schemas.android.com/apk/res/android:allowBackup(0x01010280)=false\nA: android:name=\"com.google.firebase.messaging.default_notification_icon\""
	validAABFiles := []string{
		"base/lib/arm64-v8a/libmygoapp.so",
		"base/manifest/AndroidManifest.xml",
		"BUNDLE-METADATA/com.android.tools.build.debugsymbols/arm64-v8a/libmygoapp.so.sym",
	}

	t.Run("prepare_and_verify_valid_release_apk", func(t *testing.T) {
		bin := makeStubBin(
			t,
			"Owner: CN=Herdrup Release\n\t SHA256: 01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF",
			"Verifies\nSigner #1 certificate DN: CN=Herdrup Release\nSigner #1 certificate SHA-256 digest: "+wantSHA,
			"package: name='com.jerryfane.herdrup' versionCode='102' versionName='0.1.2-preview.29'"+validFeatures,
			validXMLTree,
		)
		tmp := t.TempDir()
		ks := filepath.Join(tmp, "release.keystore")
		sha := filepath.Join(tmp, "cert.sha256")
		cmd := exec.Command("bash", script, "prepare-keystore", ks, sha)
		cmd.Env = append(os.Environ(),
			"PATH="+bin+":"+os.Getenv("PATH"),
			"ANDROID_KEYSTORE_BASE64="+baseEnv["ANDROID_KEYSTORE_BASE64"],
			"ANDROID_KEYSTORE_PASSWORD="+baseEnv["ANDROID_KEYSTORE_PASSWORD"],
			"ANDROID_KEY_ALIAS="+baseEnv["ANDROID_KEY_ALIAS"],
		)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("prepare-keystore valid failed: %v\n%s", err, out)
		}
		apk := makeFakeAPK(t, []string{"lib/arm64-v8a/libmygoapp.so", "res/drawable-xhdpi-v4/ic_stat_notification.png"})
		vcmd := exec.Command("bash", script, "verify-apk", apk, sha)
		vcmd.Env = append(os.Environ(), "PATH="+bin+":"+os.Getenv("PATH"))
		if out, err := vcmd.CombinedOutput(); err != nil {
			t.Fatalf("verify-apk valid failed: %v\n%s", err, out)
		}
		// Also verify shortened res/ paths (AGP release optimization) via aapt2 dump resources without SIGPIPE.
		apkShort := makeFakeAPK(t, []string{"lib/arm64-v8a/libmygoapp.so", "res/1A.png"})
		vcmd2 := exec.Command("bash", script, "verify-apk", apkShort, sha)
		vcmd2.Env = append(os.Environ(), "PATH="+bin+":"+os.Getenv("PATH"))
		if out, err := vcmd2.CombinedOutput(); err != nil {
			t.Fatalf("verify-apk with shortened res/ path failed: %v\n%s", err, out)
		}
		// Verify signed AAB passes when upload key cert matches, base/ arm64 files exist, and debug symbols are packaged.
		aab := makeFakeAPK(t, validAABFiles)
		acmd := exec.Command("bash", script, "verify-aab", aab, sha)
		acmd.Env = append(os.Environ(), "PATH="+bin+":"+os.Getenv("PATH"))
		if out, err := acmd.CombinedOutput(); err != nil {
			t.Fatalf("verify-aab valid failed: %v\n%s", err, out)
		}
		// Verify apksigner 37.0.0 output format ("V2 Signer: certificate SHA-256 digest:" / "V3.0 Signer: ...").
		for _, v37Line := range []string{
			"V2 Signer: certificate SHA-256 digest: " + wantSHA,
			"V3.0 Signer: certificate SHA-256 digest: " + wantSHA,
		} {
			bin37 := makeStubBin(
				t, "",
				"Verifies\nV2 Signer: certificate DN: CN=Herdrup Release\n"+v37Line+"\nV2 Signer: public key SHA-256 digest: "+wrongSHA,
				"package: name='com.jerryfane.herdrup' versionCode='102029' versionName='0.1.2-preview.29'"+validFeatures,
				validXMLTree,
			)
			vcmd37 := exec.Command("bash", script, "verify-apk", apk, sha)
			vcmd37.Env = append(os.Environ(), "PATH="+bin37+":"+os.Getenv("PATH"))
			if out, err := vcmd37.CombinedOutput(); err != nil {
				t.Fatalf("verify-apk with apksigner 37 format (%q) failed: %v\n%s", v37Line, err, out)
			}
		}
	})

	t.Run("verify_rejects_cert_mismatch_and_debuggable", func(t *testing.T) {
		tmp := t.TempDir()
		sha := filepath.Join(tmp, "cert.sha256")
		if err := os.WriteFile(sha, []byte(wantSHA+"\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		apk := makeFakeAPK(t, []string{"lib/arm64-v8a/libmygoapp.so", "res/drawable-xhdpi-v4/ic_stat_notification.png"})

		// Mismatched signing cert
		binMismatch := makeStubBin(
			t, "",
			"Verifies\nSigner #1 certificate DN: CN=Other\nSigner #1 certificate SHA-256 digest: "+wrongSHA,
			"package: name='com.jerryfane.herdrup'",
			"com.google.firebase.messaging.default_notification_icon",
		)
		cmd := exec.Command("bash", script, "verify-apk", apk, sha)
		cmd.Env = append(os.Environ(), "PATH="+binMismatch+":"+os.Getenv("PATH"))
		if out, err := cmd.CombinedOutput(); err == nil || !strings.Contains(string(out), "SHA-256 mismatch") {
			t.Fatalf("expected SHA-256 mismatch failure, err=%v out=\n%s", err, out)
		}

		// Debuggable release APK
		binDebuggable := makeStubBin(
			t, "",
			"Verifies\nSigner #1 certificate DN: CN=Herdrup Release\nSigner #1 certificate SHA-256 digest: "+wantSHA,
			"package: name='com.jerryfane.herdrup'\napplication-debuggable",
			"com.google.firebase.messaging.default_notification_icon",
		)
		cmd2 := exec.Command("bash", script, "verify-apk", apk, sha)
		cmd2.Env = append(os.Environ(), "PATH="+binDebuggable+":"+os.Getenv("PATH"))
		if out, err := cmd2.CombinedOutput(); err == nil || !strings.Contains(string(out), "application-debuggable") {
			t.Fatalf("expected application-debuggable failure, err=%v out=\n%s", err, out)
		}

		// Mismatched AAB signing cert
		aab := makeFakeAPK(t, []string{"base/lib/arm64-v8a/libmygoapp.so", "base/manifest/AndroidManifest.xml"})
		binAABMismatch := makeStubBin(t, "Owner: CN=Other\n\t SHA256: FE:DC:BA:98:76:54:32:10:FE:DC:BA:98:76:54:32:10:FE:DC:BA:98:76:54:32:10:FE:DC:BA:98:76:54:32:10", "", "", "")
		cmd3 := exec.Command("bash", script, "verify-aab", aab, sha)
		cmd3.Env = append(os.Environ(), "PATH="+binAABMismatch+":"+os.Getenv("PATH"))
		if out, err := cmd3.CombinedOutput(); err == nil || !strings.Contains(string(out), "SHA-256 mismatch") {
			t.Fatalf("expected AAB SHA-256 mismatch failure, err=%v out=\n%s", err, out)
		}

		// AAB containing unsigned entries must be rejected
		binUnsigned := makeStubBin(t, "Owner: CN=Herdrup Release\n\t SHA256: 01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF", "", "", "")
		if err := os.WriteFile(filepath.Join(binUnsigned, "jarsigner"), []byte("#!/usr/bin/env bash\necho 'jar verified.'\necho 'Warning: This jar contains unsigned entries which have not been integrity-checked.'\n"), 0o755); err != nil {
			t.Fatal(err)
		}
		cmd4 := exec.Command("bash", script, "verify-aab", aab, sha)
		cmd4.Env = append(os.Environ(), "PATH="+binUnsigned+":"+os.Getenv("PATH"))
		if out, err := cmd4.CombinedOutput(); err == nil || !strings.Contains(string(out), "unsigned entries") {
			t.Fatalf("expected unsigned entries rejection, err=%v out=\n%s", err, out)
		}

		// APK missing optional uses-feature declarations must be rejected
		binMissingFeat := makeStubBin(
			t, "",
			"Verifies\nSigner #1 certificate DN: CN=Herdrup Release\nSigner #1 certificate SHA-256 digest: "+wantSHA,
			"package: name='com.jerryfane.herdrup'",
			validXMLTree,
		)
		cmd5 := exec.Command("bash", script, "verify-apk", apk, sha)
		cmd5.Env = append(os.Environ(), "PATH="+binMissingFeat+":"+os.Getenv("PATH"))
		if out, err := cmd5.CombinedOutput(); err == nil || !strings.Contains(string(out), "uses-feature-not-required") {
			t.Fatalf("expected missing uses-feature-not-required failure, err=%v out=\n%s", err, out)
		}

		// APK without android:allowBackup="false" must be rejected
		binAllowBackup := makeStubBin(
			t, "",
			"Verifies\nSigner #1 certificate DN: CN=Herdrup Release\nSigner #1 certificate SHA-256 digest: "+wantSHA,
			"package: name='com.jerryfane.herdrup'"+validFeatures,
			"A: android:name=\"com.google.firebase.messaging.default_notification_icon\"",
		)
		cmd6 := exec.Command("bash", script, "verify-apk", apk, sha)
		cmd6.Env = append(os.Environ(), "PATH="+binAllowBackup+":"+os.Getenv("PATH"))
		if out, err := cmd6.CombinedOutput(); err == nil || !strings.Contains(string(out), "allowBackup") {
			t.Fatalf("expected allowBackup failure, err=%v out=\n%s", err, out)
		}

		// AAB missing native debug symbols must be rejected
		binValidCert := makeStubBin(t, "Owner: CN=Herdrup Release\n\t SHA256: 01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF", "", "", "")
		cmd7 := exec.Command("bash", script, "verify-aab", aab, sha)
		cmd7.Env = append(os.Environ(), "PATH="+binValidCert+":"+os.Getenv("PATH"))
		if out, err := cmd7.CombinedOutput(); err == nil || !strings.Contains(string(out), "debugsymbols") {
			t.Fatalf("expected missing debugsymbols failure, err=%v out=\n%s", err, out)
		}
	})
}

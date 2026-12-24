//go:build linux

package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestLinuxHasGTK414AndWebKit6(t *testing.T) {
	touch := func(dir string, names ...string) {
		t.Helper()
		for _, n := range names {
			if err := os.WriteFile(filepath.Join(dir, n), nil, 0o644); err != nil {
				t.Fatal(err)
			}
		}
	}

	t.Run("debian12_gtk48_unsupported", func(t *testing.T) {
		d := t.TempDir()
		touch(d, "libgtk-4.so.1.800.3", "libwebkit2gtk-4.1.so.0")
		if linuxHasGTK414AndWebKit6([]string{d}) {
			t.Fatal("expected Debian 12 GTK 4.8.3 to be unsupported")
		}
	})

	t.Run("gtk414_without_webkit6_unsupported", func(t *testing.T) {
		d := t.TempDir()
		touch(d, "libgtk-4.so.1.1400.2", "libwebkit2gtk-4.1.so.0")
		if linuxHasGTK414AndWebKit6([]string{d}) {
			t.Fatal("expected GTK 4.14 without WebKitGTK 6.0 to be unsupported")
		}
	})

	t.Run("webkit6_without_gtk414_unsupported", func(t *testing.T) {
		d := t.TempDir()
		touch(d, "libgtk-4.so.1.1200.5", "libwebkitgtk-6.0.so.4")
		if linuxHasGTK414AndWebKit6([]string{d}) {
			t.Fatal("expected WebKitGTK 6.0 without GTK 4.14 to be unsupported")
		}
	})

	t.Run("ubuntu2404_gtk414_and_webkit6_supported", func(t *testing.T) {
		d := t.TempDir()
		touch(d, "libgtk-4.so.1.1400.2", "libwebkitgtk-6.0.so.4")
		if !linuxHasGTK414AndWebKit6([]string{d}) {
			t.Fatal("expected Ubuntu 24.04 GTK 4.14.2 + WebKitGTK 6.0 to be supported")
		}
	})

	t.Run("debian13_gtk418_and_webkit6_supported", func(t *testing.T) {
		d := t.TempDir()
		touch(d, "libgtk-4.so.1.1800.6", "libwebkitgtk-6.0.so.4.12.0")
		if !linuxHasGTK414AndWebKit6([]string{d}) {
			t.Fatal("expected Debian 13 GTK 4.18.6 + WebKitGTK 6.0 to be supported")
		}
	})
}

func TestLinuxGTK4FeedURL(t *testing.T) {
	if got := linuxGTK4FeedURL("amd64"); got != "https://github.com/jerryfane/herdrup-desktop/releases/latest/download/update-linux-gtk4-amd64.json" {
		t.Fatalf("amd64 feed = %q", got)
	}
	if got := linuxGTK4FeedURL("arm64"); got != "https://github.com/jerryfane/herdrup-desktop/releases/latest/download/update-linux-gtk4-arm64.json" {
		t.Fatalf("arm64 feed = %q", got)
	}
}

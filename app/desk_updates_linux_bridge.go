//go:build linux

package main

import (
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"

	"github.com/egoist/mygo"
)

const linuxGTK4BridgeUnsupportedReason = "Newer versions require GTK 4.14 and WebKitGTK 6.0 (Ubuntu 24.04+ or Debian 13+)."

var defaultLinuxLibDirs = []string{
	"/usr/lib/x86_64-linux-gnu",
	"/usr/lib/aarch64-linux-gnu",
	"/usr/lib64",
	"/usr/lib",
	"/lib/x86_64-linux-gnu",
	"/lib/aarch64-linux-gnu",
	"/lib64",
	"/lib",
}

// parseGTK4Minor parses the GTK 4 minor version from a versioned shared library
// basename such as "libgtk-4.so.1.1400.2" (GTK 4.14.2 -> 14) or
// "libgtk-4.so.1.800.3" (GTK 4.8.3 -> 8).
func parseGTK4Minor(base string) (int, bool) {
	rest, ok := strings.CutPrefix(base, "libgtk-4.so.1.")
	if !ok || rest == "" {
		return 0, false
	}
	dot := strings.IndexByte(rest, '.')
	if dot > 0 {
		rest = rest[:dot]
	}
	n, err := strconv.Atoi(rest)
	if err != nil || n < 0 {
		return 0, false
	}
	return n / 100, true
}

// linuxHasGTK414AndWebKit6 reports whether the host has both GTK 4.14+
// (libgtk-4.so.1.1400+) and WebKitGTK 6.0 (libwebkitgtk-6.0.so.4) installed in
// any of searchDirs.
func linuxHasGTK414AndWebKit6(searchDirs []string) bool {
	var hasGTK414, hasWebKit6 bool
	for _, dir := range searchDirs {
		entries, err := os.ReadDir(dir)
		if err != nil {
			continue
		}
		for _, e := range entries {
			name := e.Name()
			if !hasGTK414 {
				if minor, ok := parseGTK4Minor(name); ok && minor >= 14 {
					hasGTK414 = true
				}
			}
			if !hasWebKit6 && (name == "libwebkitgtk-6.0.so.4" || strings.HasPrefix(name, "libwebkitgtk-6.0.so.4.")) {
				hasWebKit6 = true
			}
			if hasGTK414 && hasWebKit6 {
				return true
			}
		}
	}
	// Also scan multiarch subdirectories under /usr/lib/* and /lib/* when using defaults.
	if len(searchDirs) == len(defaultLinuxLibDirs) {
		for _, pat := range []string{"/usr/lib/*/libgtk-4.so.1.*", "/lib/*/libgtk-4.so.1.*"} {
			matches, _ := filepath.Glob(pat)
			for _, m := range matches {
				if minor, ok := parseGTK4Minor(filepath.Base(m)); ok && minor >= 14 {
					hasGTK414 = true
					break
				}
			}
		}
		for _, pat := range []string{"/usr/lib/*/libwebkitgtk-6.0.so.4*", "/lib/*/libwebkitgtk-6.0.so.4*"} {
			if matches, _ := filepath.Glob(pat); len(matches) > 0 {
				hasWebKit6 = true
				break
			}
		}
	}
	return hasGTK414 && hasWebKit6
}

func linuxGTK4FeedURL(arch string) string {
	return "https://github.com/" + appReleasesRepo + "/releases/latest/download/update-linux-gtk4-" + arch + ".json"
}

// configureLinuxGTK4Bridge routes Linux installs with GTK 4.14 + WebKitGTK 6.0
// onto the MyGo 1.x update-linux-gtk4-<arch>.json feed, and holds older Linux
// systems (Debian 12, Ubuntu 22.04) safely on 0.7.1 with a clear message.
func configureLinuxGTK4Bridge(updater *appUpdater, reason *func() (string, bool)) {
	if kioskEnabled() || !mygo.Updater.Enabled() {
		return
	}
	if linuxHasGTK414AndWebKit6(defaultLinuxLibDirs) {
		mygo.Updater.SetFeed(linuxGTK4FeedURL(runtime.GOARCH))
		return
	}
	*updater = offUpdater{}
	*reason = func() (string, bool) { return linuxGTK4BridgeUnsupportedReason, false }
}

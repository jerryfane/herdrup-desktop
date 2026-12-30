//go:build linux && !android

package main

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

func fakeBubblewrap(t *testing.T, script string) {
	t.Helper()
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "bwrap"), []byte("#!/bin/sh\n"+script+"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir)
}

func unsetSandboxSwitch(t *testing.T) {
	t.Helper()
	t.Setenv(webkitSandboxOff, "") // restores the caller's value afterwards
	if err := os.Unsetenv(webkitSandboxOff); err != nil {
		t.Fatal(err)
	}
	webkitSandboxMu.Lock()
	webkitSandboxDisabledByUs = false
	webkitSandboxMu.Unlock()
	t.Cleanup(func() {
		webkitSandboxMu.Lock()
		webkitSandboxDisabledByUs = false
		webkitSandboxMu.Unlock()
	})
}

// The page opens a link, which waits for the main thread, while the main thread opens one from the tray.
func TestOpeningTwoLinksAtOnceDoesNotFreeze(t *testing.T) {
	unsetSandboxSwitch(t)
	fakeBubblewrap(t, "exit 1")
	fitWebKitSandbox()
	inherited := func() bool { _, set := os.LookupEnv(webkitSandboxOff); return set }
	done := make(chan struct{})
	go func() {
		defer close(done)
		_ = withoutWebKitSandboxOff(func() error {
			_ = withoutWebKitSandboxOff(func() error { return nil })
			if inherited() {
				t.Error("the first link's browser would start without its sandbox")
			}
			return nil
		})
	}()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		panic("the second link waits for the first for ever") // t.Fatal's cleanup would wait too
	}
	if !inherited() {
		t.Error("the switch was not restored for this app's own WebKit")
	}
}

// The speech helper starts while this app's own WebKit may start a process too.
func TestAProgramWeStartDoesNotGetOurSandboxSwitch(t *testing.T) {
	has := func() bool {
		return slices.ContainsFunc(childEnv(), func(v string) bool { return strings.HasPrefix(v, webkitSandboxOff+"=") })
	}
	unsetSandboxSwitch(t)
	fakeBubblewrap(t, "exit 1")
	fitWebKitSandbox()
	if has() {
		t.Error("the program would run with our switch")
	}
	if os.Getenv(webkitSandboxOff) != "1" {
		t.Error("the switch is gone for this app's own WebKit")
	}
	unsetSandboxSwitch(t)
	t.Setenv(webkitSandboxOff, "1")
	fitWebKitSandbox()
	if !has() {
		t.Error("the user's own value was dropped")
	}
}

func TestWebKitSandboxStaysOnWhereItWorks(t *testing.T) {
	unsetSandboxSwitch(t)
	fakeBubblewrap(t, "exit 0")
	fitWebKitSandbox()
	if v, set := os.LookupEnv(webkitSandboxOff); set {
		t.Fatalf("the sandbox was turned off (%q) on a system that can start it", v)
	}
}

func TestWebKitSandboxTurnsOffWhereItCannotStart(t *testing.T) {
	// Ubuntu 24.04 allows the namespace and denies its loopback device.
	t.Run("denied net", func(t *testing.T) {
		unsetSandboxSwitch(t)
		fakeBubblewrap(t, `case " $* " in *" --unshare-net "*) echo "bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted" >&2; exit 1;; esac`)
		fitWebKitSandbox()
		if v := os.Getenv(webkitSandboxOff); v != "1" {
			t.Fatalf("switch = %q, want 1: WebKitGTK would abort the app", v)
		}
	})
	// WebKit's BubblewrapLauncher.cpp also asks for --unshare-ipc.
	t.Run("denied ipc", func(t *testing.T) {
		unsetSandboxSwitch(t)
		fakeBubblewrap(t, `case " $* " in *" --unshare-ipc "*) echo "bwrap: IPC namespace denied" >&2; exit 1;; esac`)
		fitWebKitSandbox()
		if v := os.Getenv(webkitSandboxOff); v != "1" {
			t.Fatalf("switch = %q, want 1 when --unshare-ipc fails", v)
		}
	})
	t.Run("no bubblewrap", func(t *testing.T) {
		unsetSandboxSwitch(t)
		t.Setenv("PATH", t.TempDir())
		fitWebKitSandbox()
		if v := os.Getenv(webkitSandboxOff); v != "1" {
			t.Fatalf("switch = %q, want 1", v)
		}
	})
}

func TestWebKitSandboxStaysOnWhenProbeTimesOut(t *testing.T) {
	unsetSandboxSwitch(t)
	orig := bwrapProbeTimeout
	bwrapProbeTimeout = 50 * time.Millisecond
	t.Cleanup(func() { bwrapProbeTimeout = orig })

	// exec sleep so SIGKILL from CommandContext ends it immediately with no
	// child holding the output pipe open.
	fakeBubblewrap(t, "exec /bin/sleep 5")
	fitWebKitSandbox()
	if v, set := os.LookupEnv(webkitSandboxOff); set {
		t.Fatalf("switch = %q, want unset when probe times out", v)
	}
}

func TestWebKitSandboxKeepsTheUsersChoice(t *testing.T) {
	unsetSandboxSwitch(t)
	t.Setenv(webkitSandboxOff, "0")
	fakeBubblewrap(t, "exit 1")
	fitWebKitSandbox()
	if v := os.Getenv(webkitSandboxOff); v != "0" {
		t.Fatalf("switch = %q, want the user's 0", v)
	}
}

func TestWebKitSandboxSwitchClearedBeforeRelaunch(t *testing.T) {
	unsetSandboxSwitch(t)
	fakeBubblewrap(t, "exit 1")
	fitWebKitSandbox()
	if v := os.Getenv(webkitSandboxOff); v != "1" {
		t.Fatalf("precondition: switch = %q, want 1", v)
	}

	seenSet := true
	h := newAppUpdateHarness(true)
	h.relaunch = func() {
		_, seenSet = os.LookupEnv(webkitSandboxOff)
		h.relaunchs <- struct{}{}
	}
	h.fake.release = &appRelease{
		Version: "0.2.0",
		Install: func(context.Context, func(int64, int64)) error { return nil },
	}
	if got := h.check(context.Background(), false); got.Phase != "available" {
		t.Fatalf("check = %+v, want available", got)
	}
	if err := h.install(); err != nil {
		t.Fatal(err)
	}
	select {
	case <-h.relaunchs:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for relaunch")
	}
	if seenSet {
		t.Fatal("sandbox-off switch was still set when relaunch ran")
	}
	if _, stillSet := os.LookupEnv(webkitSandboxOff); stillSet {
		t.Fatal("sandbox-off switch stayed set after relaunch")
	}
}

func TestWebKitSandboxSwitchClearedBeforeOpeningOtherPrograms(t *testing.T) {
	unsetSandboxSwitch(t)
	fakeBubblewrap(t, "exit 1")
	fitWebKitSandbox()
	if v := os.Getenv(webkitSandboxOff); v != "1" {
		t.Fatalf("precondition: switch = %q, want 1", v)
	}

	origExternal := shellOpenExternal
	origPath := shellOpenPath
	t.Cleanup(func() {
		shellOpenExternal = origExternal
		shellOpenPath = origPath
	})

	t.Run("OpenExternalURL", func(t *testing.T) {
		var seenSet bool
		shellOpenExternal = func(string) error {
			_, seenSet = os.LookupEnv(webkitSandboxOff)
			return nil
		}
		if err := mygoOpenExternal("https://example.com"); err != nil {
			t.Fatal(err)
		}
		if seenSet {
			t.Fatal("sandbox-off switch leaked to external browser")
		}
		if v := os.Getenv(webkitSandboxOff); v != "1" {
			t.Fatalf("switch after OpenExternal = %q, want 1 restored", v)
		}
	})

	t.Run("OpenPath", func(t *testing.T) {
		var seenSet bool
		shellOpenPath = func(string) error {
			_, seenSet = os.LookupEnv(webkitSandboxOff)
			return nil
		}
		if err := mygoOpenPath("/tmp/example.txt"); err != nil {
			t.Fatal(err)
		}
		if seenSet {
			t.Fatal("sandbox-off switch leaked to external file handler")
		}
		if v := os.Getenv(webkitSandboxOff); v != "1" {
			t.Fatalf("switch after OpenPath = %q, want 1 restored", v)
		}
	})

	t.Run("user choice preserved", func(t *testing.T) {
		unsetSandboxSwitch(t)
		t.Setenv(webkitSandboxOff, "1")
		fitWebKitSandbox()
		var seen string
		shellOpenExternal = func(string) error {
			seen = os.Getenv(webkitSandboxOff)
			return nil
		}
		if err := mygoOpenExternal("https://example.com"); err != nil {
			t.Fatal(err)
		}
		if seen != "1" {
			t.Fatalf("user-set switch was cleared: got %q, want 1", seen)
		}
	})
}

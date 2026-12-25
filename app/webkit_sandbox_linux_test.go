package main

import (
	"os"
	"path/filepath"
	"testing"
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
	t.Run("denied", func(t *testing.T) {
		unsetSandboxSwitch(t)
		fakeBubblewrap(t, `case " $* " in *" --unshare-net "*) echo "bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted" >&2; exit 1;; esac`)
		fitWebKitSandbox()
		if v := os.Getenv(webkitSandboxOff); v != "1" {
			t.Fatalf("switch = %q, want 1: WebKitGTK would abort the app", v)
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

func TestWebKitSandboxKeepsTheUsersChoice(t *testing.T) {
	t.Setenv(webkitSandboxOff, "0")
	fakeBubblewrap(t, "exit 1")
	fitWebKitSandbox()
	if v := os.Getenv(webkitSandboxOff); v != "0" {
		t.Fatalf("switch = %q, want the user's 0", v)
	}
}

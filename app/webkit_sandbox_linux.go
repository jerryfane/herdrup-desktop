//go:build linux && !android

package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"os/exec"
	"slices"
	"strings"
	"sync"
	"time"
)

// webkitSandboxOff is WebKitGTK's own switch: "1" starts its processes
// without the bubblewrap sandbox.
const webkitSandboxOff = "WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS"

var (
	webkitSandboxMu           sync.Mutex
	webkitSandboxDisabledByUs bool
	webkitSandboxLaunches     int // withoutWebKitSandboxOff calls now running
	bwrapProbeTimeout         = 3 * time.Second
)

// fitWebKitSandbox turns WebKitGTK's sandbox off on systems that cannot start
// it, and only there. WebKitGTK 6.0 always starts its web processes through
// bubblewrap and aborts the whole app when that fails: on Ubuntu 23.10 and
// later, whose AppArmor keeps apps without a profile from using user
// namespaces, and in most containers. Without the sandbox the app runs as it
// did on WebKitGTK 4.1, where the sandbox is off unless an app asks for it.
// Call it before the first web view exists. A value the user set wins.
func fitWebKitSandbox() {
	webkitSandboxMu.Lock()
	defer webkitSandboxMu.Unlock()
	if _, set := os.LookupEnv(webkitSandboxOff); set {
		webkitSandboxDisabledByUs = false
		return
	}
	err := probeBubblewrap()
	if err == nil {
		webkitSandboxDisabledByUs = false
		return
	}
	if !shouldDisableWebKitSandbox(err) {
		log.Printf("WebKit sandbox: leaving on, probe did not confirm failure: %v", err)
		return
	}
	log.Printf("WebKit sandbox: off, this system cannot start it: %v", err)
	if err := os.Setenv(webkitSandboxOff, "1"); err != nil {
		log.Printf("WebKit sandbox: %v", err)
		return
	}
	webkitSandboxDisabledByUs = true
}

// shouldDisableWebKitSandbox reports whether err proves bubblewrap is missing
// or exited with an error. A probe timeout leaves the sandbox on so a slow
// system does not silently lose sandboxing.
func shouldDisableWebKitSandbox(err error) bool {
	if err == nil || errors.Is(err, context.DeadlineExceeded) {
		return false
	}
	var exitErr *exec.ExitError
	return errors.Is(err, exec.ErrNotFound) || errors.Is(err, os.ErrNotExist) || errors.As(err, &exitErr)
}

// clearWebKitSandboxOff removes the switch we set before the app relaunches so
// the next instance probes the system fresh. A value set by the user is kept.
func clearWebKitSandboxOff() {
	webkitSandboxMu.Lock()
	defer webkitSandboxMu.Unlock()
	if !webkitSandboxDisabledByUs {
		return
	}
	_ = os.Unsetenv(webkitSandboxOff)
	webkitSandboxDisabledByUs = false
}

// childEnv is the environment for a program we start ourselves: ours, without
// our own sandbox-off switch. A value set by the user is kept.
func childEnv() []string {
	webkitSandboxMu.Lock()
	defer webkitSandboxMu.Unlock()
	env := os.Environ()
	if webkitSandboxDisabledByUs {
		env = slices.DeleteFunc(env, func(v string) bool { return strings.HasPrefix(v, webkitSandboxOff+"=") })
	}
	return env
}

// withoutWebKitSandboxOff runs fn with our own sandbox-off switch unset so
// child programs (such as a WebKitGTK browser opened from a link) do not
// inherit a disabled sandbox, then restores it for any later WebKit process
// this app starts. A value set by the user is kept. fn may wait for the main
// thread, which may itself be in here (the tray's download item), so the lock
// is not held while it runs; the last call to end restores the switch.
func withoutWebKitSandboxOff(fn func() error) error {
	webkitSandboxMu.Lock()
	webkitSandboxLaunches++
	if webkitSandboxDisabledByUs {
		_ = os.Unsetenv(webkitSandboxOff)
	}
	webkitSandboxMu.Unlock()
	defer func() {
		webkitSandboxMu.Lock()
		defer webkitSandboxMu.Unlock()
		webkitSandboxLaunches--
		if webkitSandboxLaunches == 0 && webkitSandboxDisabledByUs {
			_ = os.Setenv(webkitSandboxOff, "1")
		}
	}()
	return fn()
}

// probeBubblewrap runs a command that does nothing in the namespaces WebKitGTK
// asks for in Source/WebKit/UIProcess/Launcher/glib/BubblewrapLauncher.cpp.
// The network namespace matters: Ubuntu lets bubblewrap create it and then
// denies the setup of its loopback device. The user namespace is not asked
// for, as WebKitGTK does not: bubblewrap adds it for users other than root.
func probeBubblewrap() error {
	ctx, cancel := context.WithTimeout(context.Background(), bwrapProbeTimeout)
	defer cancel()
	out, err := exec.CommandContext(ctx, "bwrap", "--die-with-parent",
		"--unshare-ipc", "--unshare-pid", "--unshare-uts", "--unshare-net",
		"--ro-bind", "/", "/", "--proc", "/proc", "--dev", "/dev",
		"/bin/true").CombinedOutput()
	if err != nil {
		if ctx.Err() != nil {
			return fmt.Errorf("probe timed out: %w", ctx.Err())
		}
		return fmt.Errorf("%w: %s", err, strings.TrimSpace(string(out)))
	}
	return nil
}

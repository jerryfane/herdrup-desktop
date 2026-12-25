package main

import (
	"context"
	"fmt"
	"log"
	"os"
	"os/exec"
	"strings"
	"time"
)

// webkitSandboxOff is WebKitGTK's own switch: "1" starts its processes
// without the bubblewrap sandbox.
const webkitSandboxOff = "WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS"

// fitWebKitSandbox turns WebKitGTK's sandbox off on systems that cannot start
// it, and only there. WebKitGTK 6.0 always starts its web processes through
// bubblewrap and aborts the whole app when that fails: on Ubuntu 23.10 and
// later, whose AppArmor keeps apps without a profile from using user
// namespaces, and in most containers. Without the sandbox the app runs as it
// did on WebKitGTK 4.1, where the sandbox is off unless an app asks for it.
// Call it before the first web view exists. A value the user set wins.
func fitWebKitSandbox() {
	if _, set := os.LookupEnv(webkitSandboxOff); set {
		return
	}
	if err := probeBubblewrap("bwrap"); err != nil {
		log.Printf("WebKit sandbox: off, this system cannot start it: %v", err)
		if err := os.Setenv(webkitSandboxOff, "1"); err != nil {
			log.Printf("WebKit sandbox: %v", err)
		}
	}
}

// probeBubblewrap runs a command that does nothing in the namespaces WebKitGTK
// asks for. The network one matters: Ubuntu lets bubblewrap create it and then
// denies the setup of its loopback device. The user namespace is not asked
// for, as WebKitGTK does not: bubblewrap adds it for users other than root.
func probeBubblewrap(bwrap string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, bwrap, "--die-with-parent",
		"--unshare-pid", "--unshare-uts", "--unshare-net",
		"--ro-bind", "/", "/", "--proc", "/proc", "--dev", "/dev",
		"/bin/true").CombinedOutput()
	if err != nil {
		return fmt.Errorf("%w: %s", err, strings.TrimSpace(string(out)))
	}
	return nil
}

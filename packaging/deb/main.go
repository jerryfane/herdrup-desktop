// Command deb augments a Debian package produced by `mygo build` with
// herdrup's AppArmor profile (conffile /etc/apparmor.d/herdrup) and
// maintainer scripts that load and unload it on AppArmor-enabled systems.
//
//	go run ./packaging/deb build/linux-amd64/herdrup_*.deb
package main

import (
	"fmt"
	"os"
)

func main() {
	if len(os.Args) < 2 {
		fmt.Fprintln(os.Stderr, "usage: deb <package.deb>...")
		os.Exit(1)
	}
	for _, path := range os.Args[1:] {
		if err := addAppArmor(path); err != nil {
			fmt.Fprintln(os.Stderr, "deb:", err)
			os.Exit(1)
		}
	}
}

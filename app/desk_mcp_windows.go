package main

import (
	"os"
	"path/filepath"
	"syscall"
	"unsafe"
)

// A direct exe launch loses the Store app's view of saved machines. Use
// its own alias, not the global one that another package can register.
func mcpLauncher() (string, bool) {
	if !storeEnabled() {
		return bundledMCPBinary()
	}
	local, err := os.UserCacheDir() // %LOCALAPPDATA%
	if err != nil || !filepath.IsAbs(local) {
		return "", false
	}
	var family [65]uint16 // PACKAGE_FAMILY_NAME_MAX_LENGTH + terminator
	n := uint32(len(family))
	getFamily := syscall.NewLazyDLL("kernel32.dll").NewProc("GetCurrentPackageFamilyName")
	status, _, _ := getFamily.Call(uintptr(unsafe.Pointer(&n)), uintptr(unsafe.Pointer(&family[0])))
	if status != 0 {
		return "", false
	}
	path := filepath.Join(local, "Microsoft", "WindowsApps", syscall.UTF16ToString(family[:]), mcpBinaryName("windows"))
	if info, err := os.Lstat(path); err != nil || info.IsDir() {
		return "", false
	}
	return path, true
}

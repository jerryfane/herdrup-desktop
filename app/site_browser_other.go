//go:build !darwin || ios

package main

func defaultNativeBrowserDriver() nativeBrowserDriver {
	return nil
}

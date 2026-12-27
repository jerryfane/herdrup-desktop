//go:build !linux || android

package main

func fitWebKitSandbox()                             {}
func clearWebKitSandboxOff()                        {}
func withoutWebKitSandboxOff(fn func() error) error { return fn() }

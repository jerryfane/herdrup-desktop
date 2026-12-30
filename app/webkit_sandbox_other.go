//go:build !linux || android

package main

import "os"

func childEnv() []string                            { return os.Environ() }
func fitWebKitSandbox()                             {}
func clearWebKitSandboxOff()                        {}
func withoutWebKitSandboxOff(fn func() error) error { return fn() }

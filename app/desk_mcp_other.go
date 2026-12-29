//go:build !windows

package main

func mcpLauncher() (string, bool) { return bundledMCPBinary() }

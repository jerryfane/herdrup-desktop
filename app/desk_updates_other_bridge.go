//go:build !linux

package main

func configureLinuxGTK4Bridge(*appUpdater, *func() (string, bool)) {}

//go:build !linux && !darwin

package main

import (
	"errors"

	"github.com/egoist/mygo"
)

// endWebProcess is never called here (watchPageFreezes).
func endWebProcess(*mygo.Window) error { return errors.ErrUnsupported }

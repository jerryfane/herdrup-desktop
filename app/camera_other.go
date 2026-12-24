//go:build !android

package main

import (
	"context"
	"errors"
)

// ScanQR is only implemented on Android (CameraX + ZXing via plugins/camera).
func (d *Desk) ScanQR(context.Context) (string, error) { return "", errors.ErrUnsupported }

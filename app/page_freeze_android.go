package main

import (
	"context"
	"time"

	"github.com/egoist/mygo"

	"github.com/jerryfane/herdrup-desktop/internal/webprocess"
)

// endWebProcess ends the process that all of the app's pages share.
func endWebProcess(*mygo.Window) error {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	return webprocess.End(ctx)
}

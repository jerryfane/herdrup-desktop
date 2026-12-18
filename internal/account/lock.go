package account

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"time"
)

// RefreshLockFile is the lock file shared across processes (Herdrup Desktop
// and herdrup-mcp) in the user-data directory to serialize refresh-token
// rotation.
const RefreshLockFile = "account-refresh.lock"

// acquireFileLock opens (creating parent directories if needed) and acquires
// an exclusive advisory OS lock on path, retrying until ctx expires.
// On success it returns an unlock function that releases the lock and closes
// the file descriptor. The lock file itself is never unlinked.
func acquireFileLock(ctx context.Context, path string) (func(), error) {
	if dir := filepath.Dir(path); dir != "" && dir != "." {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return nil, fmt.Errorf("account: refresh lock dir: %w", err)
		}
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, fmt.Errorf("account: open refresh lock: %w", err)
	}

	delay := 5 * time.Millisecond
	const maxDelay = 50 * time.Millisecond
	var timer *time.Timer
	defer func() {
		if timer != nil {
			timer.Stop()
		}
	}()

	for {
		locked, err := tryLockFile(f)
		if err != nil {
			_ = f.Close()
			return nil, fmt.Errorf("account: lock refresh file: %w", err)
		}
		if locked {
			return func() {
				_ = unlockFile(f)
				_ = f.Close()
			}, nil
		}
		if err := ctx.Err(); err != nil {
			_ = f.Close()
			return nil, fmt.Errorf("account: refresh lock timeout: %w", err)
		}
		if timer == nil {
			timer = time.NewTimer(delay)
		} else {
			timer.Reset(delay)
		}
		select {
		case <-ctx.Done():
			_ = f.Close()
			return nil, fmt.Errorf("account: refresh lock timeout: %w", ctx.Err())
		case <-timer.C:
		}
		if delay < maxDelay {
			delay *= 2
			if delay > maxDelay {
				delay = maxDelay
			}
		}
	}
}

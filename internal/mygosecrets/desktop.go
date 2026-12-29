package mygosecrets

import (
	_ "embed"
	"encoding/json"
	"os"
	"path/filepath"

	"github.com/egoist/mygo"
	"github.com/jerryfane/herdrup-desktop/internal/account"
)

// The standalone helper has no mygo application metadata. Use the same
// storage names as mygo.config.ts without starting or renaming an app.
//
//go:embed desktop.json
var desktopJSON []byte

var Desktop = func() (d struct{ Name, Identifier string }) {
	if err := json.Unmarshal(desktopJSON, &d); err != nil {
		panic(err)
	}
	return d
}()

// Account shares the service, credential format and cross-process lock. The
// app supplies its own secrets module (including development and mobile IDs).
func Account(mod mygo.SecretsModule, goos, dataDir string, offline bool) (*account.Client, *account.SecretsStore) {
	service := os.Getenv("HERDRUP_ACCOUNT_URL")
	if service == "" && offline {
		service = "http://127.0.0.1:1"
	}
	store := account.NewSecretsStore(Adapter{Mod: mod}, mygo.ErrSecretNotFound)
	var opts []account.Option
	if dataDir != "" {
		opts = append(opts, account.WithRefreshLock(filepath.Join(dataDir, account.RefreshLockFile)))
	}
	return account.New(service, account.Platform(goos), store, nil, opts...), store
}

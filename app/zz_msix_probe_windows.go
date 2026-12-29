//go:build msixprobe

package main

import (
	"fmt"
	"os"
	"path/filepath"

	"github.com/egoist/mygo"
	"github.com/jerryfane/herdrup-desktop/internal/account"
)

// Only built on this proof branch for the throwaway Windows runner. The
// protocol handler starts the app outside the workflow's environment.
func init() {
	summary := "ok"
	if err := writeProbe(); err != nil {
		summary = err.Error()
	}
	if err := os.WriteFile(filepath.Join(os.Getenv("PUBLIC"), "herdrup-msix-result.txt"), []byte(summary), 0600); err != nil {
		panic(err)
	}
	os.Exit(0)
}

func writeProbe() error {
	dir, err := mygo.App.Path(mygo.PathUserData)
	if err != nil {
		return err
	}
	if filepath.Base(dir) != "herdrup" {
		return fmt.Errorf("unexpected application name %q", filepath.Base(dir))
	}
	d := newDesk(dir)
	d.storeMu.Lock()
	defer d.storeMu.Unlock()
	if _, err := os.Stat(d.machinesPath()); !os.IsNotExist(err) {
		return fmt.Errorf("expected a clean data directory")
	}
	key := filepath.Join(os.Getenv("USERPROFILE"), "fixture.key")
	pin, err := os.ReadFile(key + ".pin")
	if err != nil {
		return err
	}
	m := Machine{User: "msixprobe", Host: "127.0.0.1", Port: 2222, KeyPath: key, HostKeyPin: string(pin)}
	if err := d.store(machineStore{Active: machineID(m), Machines: []Machine{m}}); err != nil {
		return err
	}
	st, err := d.readMachines()
	if err != nil || len(st.Machines) != 1 || machineID(st.Machines[0]) != machineID(m) {
		return fmt.Errorf("desktop readback failed: %v", err)
	}
	f, err := os.OpenFile(filepath.Join(dir, account.RefreshLockFile), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	if _, err := f.WriteString("synthetic-msix-marker"); err != nil {
		f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	cfg := d.MCPConfig()
	if !cfg.BinaryPresent || cfg.BinaryPath == "" {
		return fmt.Errorf("launcher missing")
	}
	if err := os.WriteFile(filepath.Join(os.Getenv("PUBLIC"), "herdrup-msix-path.txt"), []byte(cfg.BinaryPath), 0600); err != nil {
		return err
	}
	return os.WriteFile(filepath.Join(os.Getenv("PUBLIC"), "herdrup-msix-config.json"), []byte(cfg.ConfigJSON), 0600)
}

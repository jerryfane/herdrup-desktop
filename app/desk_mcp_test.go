package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestResolveMCPBinaryPathAndConfigJSON(t *testing.T) {
	resDir := t.TempDir()
	exeDir := t.TempDir()
	exePath := filepath.Join(exeDir, "herdrup")

	// When binary is not yet present, returns expected path in resourcesDir with present=false.
	gotPath, present := resolveMCPBinaryPath(resDir, exePath, "linux")
	wantPath := filepath.Join(resDir, "herdrup-mcp")
	if gotPath != wantPath || present {
		t.Fatalf("missing binary: got (%q, %v), want (%q, false)", gotPath, present, wantPath)
	}

	// When binary exists in resourcesDir, returns it with present=true.
	if err := os.WriteFile(wantPath, []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	gotPath, present = resolveMCPBinaryPath(resDir, exePath, "linux")
	if gotPath != wantPath || !present {
		t.Fatalf("present binary: got (%q, %v), want (%q, true)", gotPath, present, wantPath)
	}

	// Windows uses .exe suffix.
	winPath, winPresent := resolveMCPBinaryPath(resDir, exePath, "windows")
	if winPath != filepath.Join(resDir, "herdrup-mcp.exe") || winPresent {
		t.Fatalf("windows binary: got (%q, %v)", winPath, winPresent)
	}

	// ConfigJSON is valid JSON containing the exact command path.
	cfgJSON := formatMCPConfigJSON(wantPath)
	var parsed struct {
		MCPServers map[string]struct {
			Command string `json:"command"`
		} `json:"mcpServers"`
	}
	if err := json.Unmarshal([]byte(cfgJSON), &parsed); err != nil {
		t.Fatalf("formatMCPConfigJSON invalid JSON: %v\n%s", err, cfgJSON)
	}
	if parsed.MCPServers["herdrup"].Command != wantPath {
		t.Fatalf("command = %q, want %q", parsed.MCPServers["herdrup"].Command, wantPath)
	}
}

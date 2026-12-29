package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"

	"github.com/egoist/mygo"
)

// MCPConfig describes the bundled herdrup-mcp binary and the ready-to-copy
// MCP client configuration snippet shown in Settings -> MCP.
type MCPConfig struct {
	BinaryPath    string `json:"binaryPath"`
	BinaryPresent bool   `json:"binaryPresent"`
	ConfigJSON    string `json:"configJson"`
}

func mcpBinaryName(goos string) string {
	if goos == "windows" {
		return "herdrup-mcp.exe"
	}
	return "herdrup-mcp"
}

func resolveMCPBinaryPath(resourcesDir, exePath, goos string) (string, bool) {
	name := mcpBinaryName(goos)
	candidates := []string{}
	if resourcesDir != "" {
		candidates = append(candidates, filepath.Join(resourcesDir, name))
	}
	if exePath != "" {
		exeDir := filepath.Dir(exePath)
		p := filepath.Join(exeDir, name)
		if len(candidates) == 0 || candidates[0] != p {
			candidates = append(candidates, p)
		}
	}
	for _, p := range candidates {
		if info, err := os.Stat(p); err == nil && !info.IsDir() {
			return p, true
		}
	}
	if len(candidates) > 0 {
		return candidates[0], false
	}
	return name, false
}

func formatMCPConfigJSON(binaryPath string) string {
	payload := struct {
		MCPServers map[string]struct {
			Command string `json:"command"`
		} `json:"mcpServers"`
	}{
		MCPServers: map[string]struct {
			Command string `json:"command"`
		}{
			"herdrup": {Command: binaryPath},
		},
	}
	raw, err := json.MarshalIndent(payload, "", "  ")
	if err != nil {
		return "{}"
	}
	return string(raw)
}

func bundledMCPBinary() (string, bool) {
	resourcesDir, _ := mygo.App.Path(mygo.PathResources)
	exePath, _ := os.Executable()
	return resolveMCPBinaryPath(resourcesDir, exePath, runtime.GOOS)
}

// MCPConfig returns the launcher and ready-to-copy JSON for local MCP clients.
func (d *Desk) MCPConfig() MCPConfig {
	binPath, present := mcpLauncher()
	if binPath == "" {
		return MCPConfig{}
	}
	return MCPConfig{
		BinaryPath:    binPath,
		BinaryPresent: present,
		ConfigJSON:    formatMCPConfigJSON(binPath),
	}
}

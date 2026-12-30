package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"

	"github.com/egoist/mygo"
)

// MCPConfig holds the command and JSON that Settings can copy. A development
// build can name the expected path even if BinaryPresent is false. Unavailable
// says why there is nothing to copy; the other fields are then empty.
type MCPConfig struct {
	BinaryPath    string `json:"binaryPath"`
	BinaryPresent bool   `json:"binaryPresent"`
	ConfigJSON    string `json:"configJson"`
	Unavailable   string `json:"unavailable,omitempty"`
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
		// Only the Store build has no path to name: started by its direct path,
		// the helper would run outside the package.
		return MCPConfig{Unavailable: "Windows couldn't find the herdrup-mcp command. Check App execution aliases in Windows Settings, then reopen this page."}
	}
	return MCPConfig{
		BinaryPath:    binPath,
		BinaryPresent: present,
		ConfigJSON:    formatMCPConfigJSON(binPath),
	}
}

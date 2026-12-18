#!/usr/bin/env bun
// Builds cmd/herdrup-mcp for the given GOOS/GOARCH target (or darwin/universal)
// into HERDRUP_MCP_RESOURCES so mygo.config.ts bundles it next to the app.

import { appendFileSync, mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

const platform = process.argv[2] ?? `${process.platform === "win32" ? "windows" : process.platform}/${process.arch === "x64" ? "amd64" : process.arch}`;
const [goos, goarch] = platform.split("/");
if (!goos || !goarch) {
  console.error(`invalid platform ${platform}: want GOOS/GOARCH`);
  process.exit(1);
}

const outDir = resolve(process.env.HERDRUP_MCP_RESOURCES || join("build", "mcp-resources"));
mkdirSync(outDir, { recursive: true });

const binName = goos === "windows" ? "herdrup-mcp.exe" : "herdrup-mcp";
const outPath = join(outDir, binName);

function run(cmd: string[], env: Record<string, string | undefined>) {
  const proc = Bun.spawnSync(cmd, {
    stdio: ["inherit", "inherit", "inherit"],
    env: { ...process.env, ...env },
  });
  if (proc.exitCode !== 0) {
    process.exit(proc.exitCode ?? 1);
  }
}

if (goos === "darwin" && goarch === "universal") {
  const arm = join(outDir, "herdrup-mcp-arm64");
  const amd = join(outDir, "herdrup-mcp-amd64");
  run(["go", "build", "-trimpath", "-o", arm, "./cmd/herdrup-mcp"], { GOOS: "darwin", GOARCH: "arm64", CGO_ENABLED: "0" });
  run(["go", "build", "-trimpath", "-o", amd, "./cmd/herdrup-mcp"], { GOOS: "darwin", GOARCH: "amd64", CGO_ENABLED: "0" });
  run(["lipo", "-create", "-output", outPath, arm, amd], {});
  rmSync(arm, { force: true });
  rmSync(amd, { force: true });
} else {
  run(["go", "build", "-trimpath", "-o", outPath, "./cmd/herdrup-mcp"], { GOOS: goos, GOARCH: goarch, CGO_ENABLED: "0" });
}

if (process.env.GITHUB_ENV) {
  appendFileSync(process.env.GITHUB_ENV, `HERDRUP_MCP_RESOURCES=${outDir}\n`);
}
console.log(`built ${outPath}`);

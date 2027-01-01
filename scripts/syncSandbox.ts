// Generates sandbox/_headers, sandbox/guard.js, and the CSP <meta> in sandbox/index.html
// from the single sources of truth sandbox/headers.json and internal/pageguard/{guard,picker,height}.js.
// Pass --check to verify zero drift.

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const sandboxDir = resolve(repoRoot, "sandbox");
const guardSourcePath = resolve(repoRoot, "internal", "pageguard", "guard.js");
const pickerSourcePath = resolve(repoRoot, "internal", "pageguard", "picker.js");
const heightSourcePath = resolve(repoRoot, "internal", "pageguard", "height.js");

interface HeadersSpec {
  origin: string;
  headers: Record<string, string>;
}

export function renderSandboxFiles(): { headersFile: string; indexHtml: string; guardJs: string } {
  const spec = JSON.parse(readFileSync(join(sandboxDir, "headers.json"), "utf8")) as HeadersSpec;
  const guardJs = readFileSync(guardSourcePath, "utf8") + readFileSync(pickerSourcePath, "utf8") + readFileSync(heightSourcePath, "utf8");
  const headerLines = Object.entries(spec.headers).map(([k, v]) => `  ${k}: ${v}`);
  const headersFile = `/*\n${headerLines.join("\n")}\n`;

  const rawCsp = spec.headers["Content-Security-Policy"] ?? "";
  // Meta CSP cannot set frame-ancestors and uses 'self' for the sandbox origin.
  const metaCsp = rawCsp
    .split(";")
    .map(d => d.trim())
    .filter(d => d && !d.toLowerCase().startsWith("frame-ancestors "))
    .map(d => d.replaceAll(spec.origin, "'self'"))
    .join("; ");

  const indexHtml = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="referrer" content="no-referrer" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <meta http-equiv="Content-Security-Policy" content="${metaCsp}" />
    <title>HerdrUp Page Sandbox</title>
    <script src="./guard.js"></script>
    <script src="./loader.js"></script>
  </head>
  <body></body>
</html>
`;
  return { headersFile, indexHtml, guardJs };
}

if (import.meta.main) {
  const check = process.argv.includes("--check");
  const { headersFile, indexHtml, guardJs } = renderSandboxFiles();
  const headersPath = join(sandboxDir, "_headers");
  const indexPath = join(sandboxDir, "index.html");
  const guardPath = join(sandboxDir, "guard.js");

  if (check) {
    const curHeaders = readFileSync(headersPath, "utf8");
    const curIndex = readFileSync(indexPath, "utf8");
    const curGuard = readFileSync(guardPath, "utf8");
    if (curHeaders !== headersFile) {
      throw new Error("sandbox/_headers is out of sync with sandbox/headers.json (run bun run scripts/syncSandbox.ts)");
    }
    if (curIndex !== indexHtml) {
      throw new Error("sandbox/index.html is out of sync with sandbox/headers.json (run bun run scripts/syncSandbox.ts)");
    }
    if (curGuard !== guardJs) {
      throw new Error("sandbox/guard.js is out of sync with internal/pageguard/{guard,picker,height}.js (run bun run scripts/syncSandbox.ts)");
    }
    console.log("sandbox/_headers, sandbox/guard.js and sandbox/index.html match their sources");
  } else {
    writeFileSync(headersPath, headersFile);
    writeFileSync(indexPath, indexHtml);
    writeFileSync(guardPath, guardJs);
    console.log("Synced sandbox/_headers, sandbox/guard.js and sandbox/index.html");
  }
}

// Generates sandbox/_headers and the CSP <meta> in sandbox/index.html from the single
// source of truth sandbox/headers.json. Pass --check to verify zero drift.

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const sandboxDir = resolve(repoRoot, "sandbox");

interface HeadersSpec {
  origin: string;
  headers: Record<string, string>;
}

export function renderSandboxFiles(): { headersFile: string; indexHtml: string } {
  const spec = JSON.parse(readFileSync(join(sandboxDir, "headers.json"), "utf8")) as HeadersSpec;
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
    <script src="./loader.js"></script>
  </head>
  <body></body>
</html>
`;
  return { headersFile, indexHtml };
}

if (import.meta.main) {
  const check = process.argv.includes("--check");
  const { headersFile, indexHtml } = renderSandboxFiles();
  const headersPath = join(sandboxDir, "_headers");
  const indexPath = join(sandboxDir, "index.html");

  if (check) {
    const curHeaders = readFileSync(headersPath, "utf8");
    const curIndex = readFileSync(indexPath, "utf8");
    if (curHeaders !== headersFile) {
      throw new Error("sandbox/_headers is out of sync with sandbox/headers.json (run bun run scripts/syncSandbox.ts)");
    }
    if (curIndex !== indexHtml) {
      throw new Error("sandbox/index.html is out of sync with sandbox/headers.json (run bun run scripts/syncSandbox.ts)");
    }
    console.log("sandbox/_headers and sandbox/index.html match sandbox/headers.json");
  } else {
    writeFileSync(headersPath, headersFile);
    writeFileSync(indexPath, indexHtml);
    console.log("Synced sandbox/_headers and sandbox/index.html from sandbox/headers.json");
  }
}

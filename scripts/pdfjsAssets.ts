import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Plugin } from "vite";

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const pdfjsRoot = resolve(repoRoot, "node_modules/pdfjs-dist");

// Ship only the pure-JS no-wasm image decoders (JBIG2/CCITT + OpenJPEG/JPEG 2000),
// binary CMaps (CJK without embedded fonts), and standard fonts.
// Using the JS fallbacks (useWasm: false) keeps script-src 'self' untouched on desktop,
// Android, and web without adding 'wasm-unsafe-eval', and omits quickjs-eval entirely.
const WASM_FALLBACK_FILES = [
  "jbig2_nowasm_fallback.js",
  "openjpeg_nowasm_fallback.js",
  "LICENSE_JBIG2",
  "LICENSE_OPENJPEG",
  "LICENSE_PDFJS_JBIG2",
  "LICENSE_PDFJS_OPENJPEG",
];

interface AssetEntry {
  urlPath: string;
  fsPath: string;
  contentType: string;
}

function contentTypeFor(fileName: string): string {
  if (fileName.endsWith(".js") || fileName.endsWith(".mjs")) return "text/javascript; charset=utf-8";
  if (fileName.endsWith(".wasm")) return "application/wasm";
  if (fileName.endsWith(".bcmap")) return "application/octet-stream";
  if (fileName.endsWith(".ttf")) return "font/ttf";
  if (fileName.endsWith(".pfb")) return "application/octet-stream";
  return "text/plain; charset=utf-8";
}

function collectPdfjsAssets(): AssetEntry[] {
  const entries: AssetEntry[] = [];

  for (const name of WASM_FALLBACK_FILES) {
    const fsPath = join(pdfjsRoot, "wasm", name);
    entries.push({
      urlPath: `pdfjs/wasm/${name}`,
      fsPath,
      contentType: contentTypeFor(name),
    });
  }

  for (const sub of ["cmaps", "standard_fonts"] as const) {
    const dir = join(pdfjsRoot, sub);
    for (const name of readdirSync(dir).sort()) {
      const fsPath = join(dir, name);
      if (!statSync(fsPath).isFile()) continue;
      entries.push({
        urlPath: `pdfjs/${sub}/${name}`,
        fsPath,
        contentType: contentTypeFor(name),
      });
    }
  }

  return entries;
}

/** Emit pdf.js local assets into the build output and serve them during Vite dev. */
export function pdfjsAssets(basePrefix = "/"): Plugin {
  const normalizedBase = basePrefix.endsWith("/") ? basePrefix : `${basePrefix}/`;
  let cached: AssetEntry[] | null = null;
  const getAssets = () => (cached ??= collectPdfjsAssets());

  return {
    name: "herdrup-pdfjs-assets",
    generateBundle() {
      for (const entry of getAssets()) {
        this.emitFile({
          type: "asset",
          fileName: entry.urlPath,
          source: readFileSync(entry.fsPath),
        });
      }
    },
    configureServer(server) {
      const byUrl = new Map(getAssets().map(e => [`${normalizedBase}${e.urlPath}`, e]));
      server.middlewares.use((req, res, next) => {
        const pathname = (req.url ?? "").split("?", 1)[0] ?? "";
        const entry = byUrl.get(pathname);
        if (!entry) {
          next();
          return;
        }
        res.setHeader("Content-Type", entry.contentType);
        res.setHeader("Cache-Control", "public, max-age=3600");
        res.end(readFileSync(entry.fsPath));
      });
    },
  };
}

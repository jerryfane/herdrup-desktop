// Web sandbox client for interactive agent HTML pages (SPEC-step3-4 sections 2, 8.6, 8.10).
// Fetches the entry HTML and referenced relative sibling assets pinned to the entry
// directory, then hands them to the cookie-less sandbox.herdrup.app loader frame.

import { sanitizePageField } from "../commentModeModel";
import { isSecretFilename } from "../chatFilePolicy";

export const DEFAULT_WEB_SANDBOX_URL = "https://sandbox.herdrup.app/";

export const MAX_SANDBOX_ASSETS = 32;
export const MAX_SANDBOX_TOTAL_BYTES = 12 * 1024 * 1024;
export const MAX_SANDBOX_ASSET_BYTES = 4 * 1024 * 1024;

export interface SandboxAssetEntry {
  mime: string;
  base64: string;
}

export interface SandboxBundle {
  html: string;
  assets: Record<string, SandboxAssetEntry>;
}

/** Reads a file pinned to the agent's host (via fs.read_range or fs.read_file). */
export interface PageAssetFetcher {
  readFile(fullPath: string, maxBytes: number): Promise<{ bytes: Uint8Array; mime?: string }>;
}

/** Strict page-to-app message schema (SPEC-step3-4 section 8.10). */
export type PageHostMessage =
  | { type: "alive" }
  /** `content`: the real height of a loaded page, also in a taller frame; an older
   *  sandbox sends none. `resized`: it changed right after the frame was resized. */
  | { type: "height"; height: number; content?: number; resized?: boolean }
  | { type: "crashed"; reason: string };

const ALLOWED_ASSET_MIMES: Record<string, string> = {
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".txt": "text/plain; charset=utf-8",
  ".csv": "text/plain; charset=utf-8",
  ".md": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
};

function hasControlChars(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/** Validates and normalizes a relative asset reference inside a page's root directory. */
export function sanitizeRelativeAssetPath(raw: string): string | null {
  if (!raw || raw.length > 512 || hasControlChars(raw)) return null;
  const trimmed = raw.trim().split("?")[0]?.split("#")[0] ?? "";
  if (!trimmed || trimmed.startsWith("/") || trimmed.includes("\\") || trimmed.includes("://")) {
    return null;
  }
  if (/^(data|javascript|mailto|blob|file|about):/i.test(trimmed)) return null;
  const cleaned = trimmed.replace(/^\.\//, "");
  const parts = cleaned.split("/");
  const out: string[] = [];
  for (const seg of parts) {
    if (!seg || seg === ".") continue;
    if (seg === "..") return null;
    if (seg.length > 1 && seg.startsWith(".")) return null;
    out.push(seg);
  }
  if (out.length === 0) return null;
  const base = out[out.length - 1]!;
  if (isSecretFilename(base)) return null;
  return out.join("/");
}

export function assetMimeForRelPath(relPath: string): string | null {
  const dot = relPath.lastIndexOf(".");
  if (dot < 0) return null;
  const ext = relPath.slice(dot).toLowerCase();
  return ALLOWED_ASSET_MIMES[ext] ?? null;
}

/** Extracts safe relative sibling asset paths referenced by HTML (src/href/poster) or CSS (url()). */
export function collectReferencedRelativeAssets(html: string): string[] {
  const found = new Set<string>();
  const attrRe = /\b(?:src|href|poster)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
  let m: RegExpExecArray | null;
  while ((m = attrRe.exec(html)) !== null) {
    const raw = (m[1] ?? m[2] ?? "").trim();
    const rel = sanitizeRelativeAssetPath(raw);
    if (rel && assetMimeForRelPath(rel)) found.add(rel);
  }
  const cssRe = /url\(\s*['"]?([^)'"]+)['"]?\s*\)/gi;
  while ((m = cssRe.exec(html)) !== null) {
    const raw = (m[1] ?? "").trim();
    const rel = sanitizeRelativeAssetPath(raw);
    if (rel && assetMimeForRelPath(rel)) found.add(rel);
  }
  return Array.from(found).slice(0, MAX_SANDBOX_ASSETS);
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function parentDirOf(filePath: string): string {
  const slash = filePath.lastIndexOf("/");
  return slash >= 0 ? filePath.slice(0, slash) : "";
}

function joinUnderRoot(rootDir: string, relPath: string): string {
  if (!rootDir) return relPath;
  return rootDir.endsWith("/") ? rootDir + relPath : `${rootDir}/${relPath}`;
}

/** True when `next` holds what the page that runs on `running` was made from. A file that can't be
 *  read this time says nothing about a change; one that can be read only now is a change. */
export function sameSandboxBundle(running: SandboxBundle, next: SandboxBundle): boolean {
  return running.html === next.html
    && Object.entries(next.assets).every(([rel, asset]) => running.assets[rel]?.base64 === asset.base64);
}

/** Loads the entry HTML and referenced relative sibling assets pinned to its directory. */
export async function loadWebSandboxBundle(
  entryPath: string,
  fetcher: PageAssetFetcher
): Promise<SandboxBundle> {
  const entry = await fetcher.readFile(entryPath, MAX_SANDBOX_ASSET_BYTES);
  const html = new TextDecoder("utf-8").decode(entry.bytes);
  const rootDir = parentDirOf(entryPath);
  const refs = collectReferencedRelativeAssets(html);

  const assets: Record<string, SandboxAssetEntry> = {};
  let totalBytes = entry.bytes.byteLength;

  for (const rel of refs) {
    if (totalBytes >= MAX_SANDBOX_TOTAL_BYTES) break;
    const mime = assetMimeForRelPath(rel);
    if (!mime) continue;
    const remaining = Math.min(MAX_SANDBOX_ASSET_BYTES, MAX_SANDBOX_TOTAL_BYTES - totalBytes);
    try {
      const fullPath = joinUnderRoot(rootDir, rel);
      const res = await fetcher.readFile(fullPath, remaining);
      if (res.bytes.byteLength > remaining) continue;
      totalBytes += res.bytes.byteLength;
      assets[rel] = { mime, base64: bytesToBase64(res.bytes) };
    } catch {
      // Missing or refused sibling asset stays omitted; page continues rendering.
    }
  }

  return { html, assets };
}

function sanitizeUntrustedString(raw: unknown, maxLen: number): string {
  return sanitizePageField(raw, maxLen);
}

/**
 * Validates incoming postMessage payloads from an interactive page iframe.
 * Implements SPEC-step3-4 section 8.10: only height, alive, and crashed messages pass;
 * everything else is dropped.
 */
export function parsePageHostMessage(raw: unknown): PageHostMessage | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (obj.__herdrupPage !== 1) return null;

  switch (obj.type) {
    case "alive":
      return { type: "alive" };
    case "height": {
      const h = obj.height;
      if (typeof h !== "number" || !Number.isFinite(h) || h < 0) return null;
      const height = Math.max(120, Math.min(4096, Math.round(h)));
      const content = obj.content;
      if (typeof content !== "number" || !Number.isFinite(content) || content < 0) return { type: "height", height };
      return { type: "height", height, content: Math.min(4096, Math.round(content)), resized: obj.resized === true };
    }
    case "crashed": {
      const reason = sanitizeUntrustedString(obj.reason, 160) || "The page encountered an error.";
      return { type: "crashed", reason };
    }
    default:
      return null;
  }
}

export interface MountWebSandboxOptions {
  sandboxUrl?: string;
  bundle: SandboxBundle;
  onMessage?: (msg: PageHostMessage) => void;
  onBlocked?: () => void;
}

/**
 * Mounts an opaque <iframe sandbox="allow-scripts"> pointing at sandbox.herdrup.app,
 * transfers a dedicated MessageChannel port once loaded (SPEC-step3-4 section 9.7),
 * and accepts returning page messages ONLY on that port.
 *
 * Limit: the sandbox is same-site with the app. A browser that does not give sandboxed frames
 * their own process runs both on one thread, so a page stuck in a loop also stops the app's
 * Stop button and timeout until the tab is closed.
 */
export function mountWebSandboxFrame(options: MountWebSandboxOptions): {
  iframe: HTMLIFrameElement;
  dispose: () => void;
} {
  const sandboxUrl = options.sandboxUrl ?? DEFAULT_WEB_SANDBOX_URL;
  const iframe = document.createElement("iframe");
  iframe.className = "ipv-frame";
  iframe.title = "Interactive page";
  // Opaque origin: allow-scripts ONLY (no allow-same-origin, no allow-popups, no allow-forms).
  iframe.setAttribute("sandbox", "allow-scripts");
  iframe.referrerPolicy = "no-referrer";

  let disposed = false;
  let handshakeSent = false;
  let activePort: MessagePort | null = null;
  const sandboxOrigin = new URL(sandboxUrl).origin;

  const notifyBlocked = () => {
    if (!disposed) options.onBlocked?.();
  };

  const onCspViolation = (event: Event) => {
    if (disposed) return;
    const ev = event as SecurityPolicyViolationEvent;
    const directive = (ev.effectiveDirective || ev.violatedDirective || "").toLowerCase();
    if (!directive.startsWith("frame-src")) return;
    // The browser may leave the address out; another host's refusal is not ours.
    const blocked = ev.blockedURI;
    if (!blocked || blocked === sandboxOrigin || blocked.startsWith(`${sandboxOrigin}/`)) notifyBlocked();
  };
  document.addEventListener("securitypolicyviolation", onCspViolation);

  // Handshake once per mount: loader.js replaces the document with
  // document.open/write/close, which fires the iframe's load event a second time.
  // Re-running the handshake would close the live MessagePort and drop telemetry.
  iframe.addEventListener(
    "load",
    () => {
      if (disposed || handshakeSent || !iframe.contentWindow) return;
      handshakeSent = true;
      const channel = new MessageChannel();
      activePort = channel.port1;
      channel.port1.onmessage = (event: MessageEvent) => {
        if (disposed) return;
        const parsed = parsePageHostMessage(event.data);
        if (parsed) options.onMessage?.(parsed);
      };
      channel.port1.start();
      // Opaque sandboxed iframe has origin "null", so targetOrigin must be "*" on the
      // outbound init; the loader verifies event.origin against exact app origins before
      // accepting port2, and the parent listens ONLY on channel.port1.
      iframe.contentWindow.postMessage(
        {
          __herdrupSandboxInit: 1,
          html: options.bundle.html,
          assets: options.bundle.assets,
        },
        "*",
        [channel.port2]
      );
    },
    { once: true }
  );

  iframe.src = sandboxUrl;

  return {
    iframe,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      document.removeEventListener("securitypolicyviolation", onCspViolation);
      if (activePort) {
        activePort.close();
        activePort = null;
      }
      iframe.src = "about:blank";
      iframe.remove();
    },
  };
}

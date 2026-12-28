import { isMyGo } from "mygo-runtime";
import { Desk } from "./mygo";
import type { ChatFile, ChatFileKind } from "./chatFiles";
import { isSecretFilePath } from "./chatFilePolicy";

export const RANGE_CHUNK_BYTES = 512 * 1024; // 512 KiB per range call (<= 1 MiB server cap)

export const FILE_SIZE_LIMITS: Record<ChatFileKind, number> = {
  image: 10 * 1024 * 1024,
  pdf: 50 * 1024 * 1024,
  sheet: 25 * 1024 * 1024,
  document: 25 * 1024 * 1024,
  slides: 25 * 1024 * 1024,
  audio: 100 * 1024 * 1024,
  video: 100 * 1024 * 1024,
  page: 2 * 1024 * 1024,
  text: 2 * 1024 * 1024,
  archive: 100 * 1024 * 1024,
  other: 100 * 1024 * 1024,
};

export interface FileStatResult {
  size: number;
  mime: string;
  version: string;
}

export interface FileRangeResult {
  bytes: Uint8Array;
  size: number;
  eof: boolean;
  version: string;
}

export interface FixedRangeResult {
  bytes: Uint8Array;
  size: number;
  version: string;
}

/**
 * Read an exact fixed-length range [offset, offset + length) from `source`.
 * Rejects if `maxBytes` is exceeded or fewer than `length` bytes arrive,
 * and slices any overlong response down to `length` bytes.
 */
export async function readExactRange(
  source: ChatFileByteSource,
  file: ChatFile,
  offset: number,
  length: number,
  version: string,
  signal?: AbortSignal,
  maxBytes?: number,
): Promise<FixedRangeResult> {
  const res = await source.readRange(file, offset, length, version, signal);
  if (maxBytes !== undefined && res.size > maxBytes) {
    throw new Error(`This file (${formatFileSize(res.size)}) is larger than the ${formatFileSize(maxBytes)} viewer limit.`);
  }
  if (res.bytes.length < length) {
    throw new Error(`Short range read at offset ${offset}: got ${res.bytes.length} of ${length} bytes.`);
  }
  const bytes = res.bytes.length === length ? res.bytes : res.bytes.subarray(0, length);
  return { bytes, size: res.size, version: res.version || version };
}

export interface FileFullResult {
  bytes: Uint8Array;
  mime: string;
  size: number;
  mediaUrl?: string;
  version?: string;
}

export type MediaResource =
  | { kind: "url"; url: string; releaseOnDispose: boolean; mime: string; size: number }
  | { kind: "blob"; blob: Blob; mime: string; size: number };

/** Convert a Uint8Array to a BlobPart without allocating a second copy when backed by ArrayBuffer. */
export function toBlobPart(bytes: Uint8Array): BlobPart {
  if (bytes.buffer instanceof ArrayBuffer) {
    return bytes as Uint8Array<ArrayBuffer>;
  }
  const copy = new Uint8Array(bytes.length);
  copy.set(bytes);
  return copy;
}

export interface ChatFileByteSource {
  stat(file: ChatFile, signal?: AbortSignal): Promise<FileStatResult>;
  readRange(file: ChatFile, offset: number, length: number, version?: string, signal?: AbortSignal): Promise<FileRangeResult>;
  readAll?(file: ChatFile, maxBytes: number, signal?: AbortSignal, onProgress?: (loaded: number, total: number) => void): Promise<FileFullResult>;
}

let activeViewToken = "";
let customSource: ChatFileByteSource | null = null;

/** Bind the active agent view token so the default Desk byte source can read files. */
export function setActiveChatFileToken(token: string): void {
  activeViewToken = token;
}

export function getActiveChatFileToken(): string {
  return activeViewToken;
}

/** Override the byte source (used by tests, standalone viewers, or custom hosts). */
export function setChatFileSource(source: ChatFileByteSource | null): void {
  customSource = source;
  byteCache.clear();
  cachedBytesTotal = 0;
}

export function getChatFileSource(): ChatFileByteSource {
  return customSource ?? deskByteSource;
}

export function decodeBase64(b64: string): Uint8Array {
  if (!b64) return new Uint8Array(0);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export const RANGE_UNSUPPORTED_ERROR = "fs_read_range_unsupported";

export function isRangeUnsupportedError(err: unknown): boolean {
  return err instanceof Error && err.message.includes(RANGE_UNSUPPORTED_ERROR);
}

export function resolveChatFileToken(file: ChatFile): string {
  return file.viewToken || activeViewToken || file.paneId;
}

const deskByteSource: ChatFileByteSource = {
  async stat(file, signal) {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    const token = resolveChatFileToken(file);
    if (typeof Desk.chatFileStat === "function") {
      const res = await Desk.chatFileStat(token, file.path);
      return { size: res.size, mime: res.mime || file.mime, version: res.version || "" };
    }
    const res = await Desk.chatFile(token, file.path);
    return { size: res.size, mime: res.mime || file.mime, version: "" };
  },
  async readRange(file, offset, length, version, signal) {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    const token = resolveChatFileToken(file);
    if (typeof Desk.chatFileRange === "function") {
      const res = await Desk.chatFileRange(token, file.path, offset, length, version ?? "");
      return {
        bytes: decodeBase64(res.dataBase64),
        size: res.size,
        eof: res.eof,
        version: res.version || version || "",
      };
    }
    throw new Error(RANGE_UNSUPPORTED_ERROR);
  },
  async readAll(file, maxBytes, signal, onProgress) {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    const token = resolveChatFileToken(file);
    // Prefer range reads when available so large files don't hit single-call caps.
    if (typeof Desk.chatFileRange === "function" && typeof Desk.chatFileStat === "function") {
      try {
        return await readFullViaRanges(deskByteSource, file, maxBytes, signal, onProgress);
      } catch (err) {
        if (!isRangeUnsupportedError(err)) throw err;
      }
    }
    const res = await Desk.chatFile(token, file.path);
    const bytes = decodeBase64(res.dataBase64);
    if (bytes.length > maxBytes || res.size > maxBytes) {
      throw new Error(`This file is larger than the ${formatFileSize(maxBytes)} viewer limit.`);
    }
    return { bytes, mime: res.mime || file.mime, size: res.size, mediaUrl: res.mediaUrl };
  },
};

const MAX_CACHE_BYTES = 32 * 1024 * 1024;
const byteCache = new Map<string, FileFullResult>();
let cachedBytesTotal = 0;

function cacheKey(file: ChatFile): string {
  return `${file.hostId}\0${file.paneId}\0${file.path}`;
}

function invalidateCachedFile(file: ChatFile): void {
  const key = cacheKey(file);
  const existing = byteCache.get(key);
  if (existing) {
    cachedBytesTotal -= existing.bytes.length;
    byteCache.delete(key);
  }
}

function putCache(file: ChatFile, result: FileFullResult): void {
  if (!result.version || result.bytes.length === 0 || result.bytes.length > MAX_CACHE_BYTES / 2) {
    invalidateCachedFile(file);
    return;
  }
  invalidateCachedFile(file);
  const key = cacheKey(file);
  while (cachedBytesTotal + result.bytes.length > MAX_CACHE_BYTES && byteCache.size > 0) {
    const oldest = byteCache.keys().next().value;
    if (oldest === undefined) break;
    const item = byteCache.get(oldest)!;
    cachedBytesTotal -= item.bytes.length;
    byteCache.delete(oldest);
  }
  byteCache.set(key, result);
  cachedBytesTotal += result.bytes.length;
}

export function getCachedFileBytes(file: ChatFile): FileFullResult | null {
  return byteCache.get(cacheKey(file)) ?? null;
}

const RANGE_CONCURRENCY = 4;

export async function readFullViaRanges(
  source: ChatFileByteSource,
  file: ChatFile,
  maxBytes: number,
  signal?: AbortSignal,
  onProgress?: (loaded: number, total: number) => void,
): Promise<FileFullResult> {
  const attempt = async (retry: boolean): Promise<FileFullResult> => {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    const st = await source.stat(file, signal);
    if (st.size > maxBytes) {
      throw new Error(`This file (${formatFileSize(st.size)}) is larger than the ${formatFileSize(maxBytes)} viewer limit.`);
    }
    const version = st.version;
    const total = st.size;

    // Known multi-chunk size: pipeline up to RANGE_CONCURRENCY range reads in parallel.
    if (total > RANGE_CHUNK_BYTES) {
      const numChunks = Math.ceil(total / RANGE_CHUNK_BYTES);
      const chunks = new Array<Uint8Array>(numChunks);
      let nextIdx = 0;
      let loadedBytes = 0;
      let fileChanged = false;
      let firstError: unknown = null;

      const worker = async () => {
        while (!fileChanged && !firstError) {
          if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
          const idx = nextIdx++;
          if (idx >= numChunks) return;
          const offset = idx * RANGE_CHUNK_BYTES;
          const want = Math.min(RANGE_CHUNK_BYTES, total - offset);
          try {
            const res = await readExactRange(source, file, offset, want, version, signal, maxBytes);
            chunks[idx] = res.bytes;
            loadedBytes += res.bytes.length;
            onProgress?.(Math.min(loadedBytes, total), total);
          } catch (err) {
            if (!retry && err instanceof Error && err.message === "file_changed") {
              fileChanged = true;
              return;
            }
            firstError = err;
            return;
          }
        }
      };

      const workers = Array.from({ length: Math.min(RANGE_CONCURRENCY, numChunks) }, () => worker());
      await Promise.all(workers);
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
      if (fileChanged) return attempt(true);
      if (firstError) throw firstError;

      const merged = new Uint8Array(total);
      for (let i = 0; i < numChunks; i++) {
        merged.set(chunks[i]!, i * RANGE_CHUNK_BYTES);
      }
      return { bytes: merged, mime: st.mime || file.mime, size: merged.length, version };
    }

    const parts: Uint8Array[] = [];
    let offset = 0;
    let curVersion = version;
    let curTotal = total;
    while (true) {
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
      let chunk: FileRangeResult;
      try {
        chunk = await source.readRange(file, offset, RANGE_CHUNK_BYTES, curVersion, signal);
      } catch (err) {
        if (!retry && err instanceof Error && err.message === "file_changed") {
          return attempt(true);
        }
        throw err;
      }
      if (chunk.version) curVersion = chunk.version;
      if (chunk.size > maxBytes) {
        throw new Error(`This file (${formatFileSize(chunk.size)}) is larger than the ${formatFileSize(maxBytes)} viewer limit.`);
      }
      curTotal = chunk.size || curTotal;
      if (chunk.bytes.length > 0) {
        parts.push(chunk.bytes);
        offset += chunk.bytes.length;
        onProgress?.(offset, curTotal);
      }
      if (offset > maxBytes) {
        throw new Error(`This file is larger than the ${formatFileSize(maxBytes)} viewer limit.`);
      }
      if (chunk.eof || chunk.bytes.length === 0) break;
    }
    const merged = new Uint8Array(offset);
    let pos = 0;
    for (const p of parts) {
      merged.set(p, pos);
      pos += p.length;
    }
    return { bytes: merged, mime: st.mime || file.mime, size: merged.length, version: curVersion };
  };
  return attempt(false);
}

/** Stream a file's ranges directly into a Blob without merging into a giant Uint8Array or caching in byteCache. */
export async function readBlobViaRanges(
  source: ChatFileByteSource,
  file: ChatFile,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<{ blob: Blob; mime: string; size: number }> {
  const attempt = async (retry: boolean): Promise<{ blob: Blob; mime: string; size: number }> => {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    const st = await source.stat(file, signal);
    if (st.size > maxBytes) {
      throw new Error(`This file (${formatFileSize(st.size)}) is larger than the ${formatFileSize(maxBytes)} viewer limit.`);
    }
    const parts: BlobPart[] = [];
    let offset = 0;
    let version = st.version;
    while (true) {
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
      let chunk: FileRangeResult;
      try {
        chunk = await source.readRange(file, offset, RANGE_CHUNK_BYTES, version, signal);
      } catch (err) {
        if (!retry && err instanceof Error && err.message === "file_changed") {
          return attempt(true);
        }
        throw err;
      }
      if (chunk.version) version = chunk.version;
      if (chunk.size > maxBytes) {
        throw new Error(`This file (${formatFileSize(chunk.size)}) is larger than the ${formatFileSize(maxBytes)} viewer limit.`);
      }
      if (chunk.bytes.length > 0) {
        parts.push(toBlobPart(chunk.bytes));
        offset += chunk.bytes.length;
      }
      if (offset > maxBytes) {
        throw new Error(`This file is larger than the ${formatFileSize(maxBytes)} viewer limit.`);
      }
      if (chunk.eof || chunk.bytes.length === 0) break;
    }
    const mime = st.mime || file.mime || "application/octet-stream";
    const blob = new Blob(parts, { type: mime });
    parts.length = 0;
    return { blob, mime, size: offset };
  };
  return attempt(false);
}

/** Load a seeking-capable media source for audio/video playback without duplicating large files in RAM.
 *  On desktop (MyGo), uses Desk.chatFile's disk-backed herdrup-media:// URL (0 bytes in JS RAM).
 *  On web or custom byte sources without a media URL, builds a single Blob from range chunks. */
export async function loadMediaResource(file: ChatFile, signal?: AbortSignal): Promise<MediaResource> {
  if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
  const limit = FILE_SIZE_LIMITS[file.kind] ?? FILE_SIZE_LIMITS.other;

  if (customSource) {
    if (customSource.readAll) {
      const res = await customSource.readAll(file, limit, signal);
      const mime = res.mime || file.mime || "application/octet-stream";
      if (res.mediaUrl) {
        return { kind: "url", url: res.mediaUrl, releaseOnDispose: false, mime, size: res.size };
      }
      return { kind: "blob", blob: new Blob([toBlobPart(res.bytes)], { type: mime }), mime, size: res.size };
    }
    const loaded = await readBlobViaRanges(customSource, file, limit, signal);
    return { kind: "blob", ...loaded };
  }

  const token = resolveChatFileToken(file);
  if (isMyGo() && typeof Desk.chatFile === "function") {
    const res = await Desk.chatFile(token, file.path);
    if (signal?.aborted) {
      if (res.mediaUrl) void Desk.releaseChatMedia([res.mediaUrl]).catch(() => {});
      throw new DOMException("Aborted", "AbortError");
    }
    const mime = res.mime || file.mime || "application/octet-stream";
    if (res.mediaUrl) {
      return { kind: "url", url: res.mediaUrl, releaseOnDispose: true, mime, size: res.size };
    }
    const bytes = decodeBase64(res.dataBase64);
    if (bytes.length > limit) {
      throw new Error(`This file is larger than the ${formatFileSize(limit)} viewer limit.`);
    }
    return { kind: "blob", blob: new Blob([toBlobPart(bytes)], { type: mime }), mime, size: res.size };
  }

  if (typeof Desk.chatFileRange === "function" && typeof Desk.chatFileStat === "function") {
    try {
      const loaded = await readBlobViaRanges(deskByteSource, file, limit, signal);
      return { kind: "blob", ...loaded };
    } catch (err) {
      if (!isRangeUnsupportedError(err)) throw err;
    }
  }
  const res = await Desk.chatFile(token, file.path);
  const mime = res.mime || file.mime || "application/octet-stream";
  if (res.mediaUrl) {
    return { kind: "url", url: res.mediaUrl, releaseOnDispose: true, mime, size: res.size };
  }
  const bytes = decodeBase64(res.dataBase64);
  if (bytes.length > limit) {
    throw new Error(`This file is larger than the ${formatFileSize(limit)} viewer limit.`);
  }
  return { kind: "blob", blob: new Blob([toBlobPart(bytes)], { type: mime }), mime, size: res.size };
}

/** Read the full bytes of a file up to its kind's limit, verifying stat().version before reusing the cache. */
export async function loadFileBytes(
  file: ChatFile,
  signal?: AbortSignal,
  onProgress?: (loaded: number, total: number) => void,
): Promise<FileFullResult> {
  const source = getChatFileSource();
  const cached = getCachedFileBytes(file);
  if (cached && cached.version) {
    try {
      const st = await source.stat(file, signal);
      if (st.version && st.version === cached.version) return cached;
    } catch (err) {
      if (signal?.aborted) throw err;
    }
    invalidateCachedFile(file);
  }
  const limit = FILE_SIZE_LIMITS[file.kind] ?? FILE_SIZE_LIMITS.other;
  const result = source.readAll
    ? await source.readAll(file, limit, signal, onProgress)
    : await readFullViaRanges(source, file, limit, signal, onProgress);
  putCache(file, result);
  return result;
}

/** Read up to `maxBytes` from the start of a single file snapshot using range requests, stopping cleanly at `maxBytes`
 *  with `truncated: true` instead of failing on files larger than the viewer limit. */
export async function readRangePrefix(
  source: ChatFileByteSource,
  file: ChatFile,
  maxBytes: number,
  version: string,
  totalSize: number,
  initialChunk?: Uint8Array,
  signal?: AbortSignal,
  onProgress?: (loaded: number, total: number) => void,
): Promise<{ bytes: Uint8Array; truncated: boolean; version: string }> {
  const targetBytes = totalSize > 0 ? Math.min(totalSize, maxBytes) : maxBytes;
  const parts: Uint8Array[] = [];
  let offset = 0;
  let curVersion = version;
  let eof = false;
  if (initialChunk && initialChunk.length > 0) {
    const take = initialChunk.length > maxBytes ? initialChunk.subarray(0, maxBytes) : initialChunk;
    parts.push(take);
    offset = take.length;
    onProgress?.(offset, targetBytes);
  }
  while (offset < maxBytes) {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    const want = Math.min(RANGE_CHUNK_BYTES, maxBytes - offset);
    const chunk = await source.readRange(file, offset, want, curVersion, signal);
    if (chunk.version) curVersion = chunk.version;
    if (chunk.bytes.length > 0) {
      const take = offset + chunk.bytes.length > maxBytes ? chunk.bytes.subarray(0, maxBytes - offset) : chunk.bytes;
      parts.push(take);
      offset += take.length;
      onProgress?.(offset, targetBytes);
    }
    if (chunk.eof || chunk.bytes.length === 0) {
      eof = true;
      break;
    }
  }
  const merged = new Uint8Array(offset);
  let pos = 0;
  for (const p of parts) {
    merged.set(p, pos);
    pos += p.length;
  }
  const truncated = !eof && (totalSize > offset || offset >= maxBytes);
  return { bytes: merged, truncated, version: curVersion };
}

export function formatFileSize(bytes?: number): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes >= 10 * 1024 ? 0 : 1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function safeDownloadName(name: string): string {
  const base = name.slice(name.lastIndexOf("/") + 1).replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, "_").trim();
  return base || "file";
}

function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = safeDownloadName(filename);
  a.rel = "noopener";
  a.style.display = "none";
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Save any ChatFile to disk (uses already-loaded bytes/blob or fetches via range reads). */
export async function saveChatFile(file: ChatFile, data?: Uint8Array | Blob): Promise<void> {
  if (isSecretFilePath(file.path)) throw new Error("Secret files cannot be saved.");
  let blob: Blob;
  if (data instanceof Blob) {
    blob = data;
  } else if (data) {
    blob = new Blob([toBlobPart(data)], { type: file.mime || "application/octet-stream" });
  } else {
    const loaded = await loadFileBytes(file);
    blob = new Blob([toBlobPart(loaded.bytes)], { type: loaded.mime || file.mime || "application/octet-stream" });
  }
  triggerBlobDownload(blob, file.title || file.path);
}

/** Share any ChatFile via Web Share API when supported, falling back to Save. */
export async function shareChatFile(file: ChatFile, data?: Uint8Array | Blob): Promise<void> {
  if (isSecretFilePath(file.path)) throw new Error("Secret files cannot be shared.");
  const filename = safeDownloadName(file.title || file.path);
  let blob: Blob;
  if (data instanceof Blob) {
    blob = data;
  } else if (data) {
    blob = new Blob([toBlobPart(data)], { type: file.mime || "application/octet-stream" });
  } else {
    const loaded = await loadFileBytes(file);
    blob = new Blob([toBlobPart(loaded.bytes)], { type: loaded.mime || file.mime || "application/octet-stream" });
  }
  const mime = blob.type || file.mime || "application/octet-stream";
  if (typeof navigator !== "undefined" && typeof navigator.share === "function" && typeof File === "function") {
    const shareFile = new File([blob], filename, { type: mime });
    try {
      if (!navigator.canShare || navigator.canShare({ files: [shareFile] })) {
        await navigator.share({ files: [shareFile], title: file.title || filename });
        return;
      }
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") return;
    }
  }
  triggerBlobDownload(blob, filename);
}

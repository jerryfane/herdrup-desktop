import { isMyGo } from "mygo-runtime";
import { Desk, events } from "./mygo";
import type { ChatFile, ChatFileKind } from "./chatFiles";
import { DOCUMENT_SIZE_LIMITS, isOverPreviewLimit, isSecretFilePath, READ_ERRORS } from "./chatFilePolicy";
import { inferMimeFromPath } from "./chatToolsModel";
import { errorText } from "./errors";
import { exportFile } from "./fileExport";
import { isAndroidApp } from "./platform";

export const RANGE_CHUNK_BYTES = 512 * 1024; // 512 KiB per range call (<= 1 MiB server cap)

export const FILE_SIZE_LIMITS: Record<ChatFileKind, number> = {
  image: 10 * 1024 * 1024,
  ...DOCUMENT_SIZE_LIMITS,
  audio: 100 * 1024 * 1024,
  video: 100 * 1024 * 1024,
  page: 2 * 1024 * 1024,
  text: 2 * 1024 * 1024,
  archive: 100 * 1024 * 1024,
  other: 100 * 1024 * 1024,
};

/** Save and Share read up to this much, also of a file that is too large to show. */
export const SAVE_SIZE_LIMIT = 100 * 1024 * 1024;

/** How a message about a file's size begins. */
export function thisFile(size?: number): string {
  return size === undefined ? "This file" : `This file (${formatFileSize(size)})`;
}

/** A file larger than `limit`; `size` where it is known. */
export class FileSizeLimitError extends Error {
  constructor(readonly limit: number, readonly size?: number) {
    super(`${thisFile(size)} is larger than the ${formatFileSize(limit)} viewer limit.`);
  }
}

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
    throw new FileSizeLimitError(maxBytes, res.size);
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
      throw new FileSizeLimitError(maxBytes);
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
      throw new FileSizeLimitError(maxBytes, st.size);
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
        throw new FileSizeLimitError(maxBytes, chunk.size);
      }
      curTotal = chunk.size || curTotal;
      if (chunk.bytes.length > 0) {
        parts.push(chunk.bytes);
        offset += chunk.bytes.length;
        onProgress?.(offset, curTotal);
      }
      if (offset > maxBytes) {
        throw new FileSizeLimitError(maxBytes);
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
      throw new FileSizeLimitError(maxBytes, st.size);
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
        throw new FileSizeLimitError(maxBytes, chunk.size);
      }
      if (chunk.bytes.length > 0) {
        parts.push(toBlobPart(chunk.bytes));
        offset += chunk.bytes.length;
      }
      if (offset > maxBytes) {
        throw new FileSizeLimitError(maxBytes);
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
      throw new FileSizeLimitError(limit, bytes.length);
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
    throw new FileSizeLimitError(limit, bytes.length);
  }
  return { kind: "blob", blob: new Blob([toBlobPart(bytes)], { type: mime }), mime, size: res.size };
}

/** Read the full bytes of a file up to `maxBytes`, verifying stat().version before reusing the cache.
 *  Only what may be shown is kept there: a larger file read to be saved must not open from it. */
export async function loadFileBytes(
  file: ChatFile,
  signal?: AbortSignal,
  onProgress?: FileReadProgress,
  maxBytes?: number,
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
  const viewLimit = FILE_SIZE_LIMITS[file.kind] ?? FILE_SIZE_LIMITS.other;
  const limit = maxBytes ?? viewLimit;
  const result = source.readAll
    ? await source.readAll(file, limit, signal, onProgress)
    : await readFullViaRanges(source, file, limit, signal, onProgress);
  if (result.bytes.length <= viewLimit) putCache(file, result);
  return result;
}

/** The size of `file` on the agent's machine; throws why it cannot be read. A server that cannot tell without
 *  reading it is asked to read it. */
export async function findChatFile(file: ChatFile, signal?: AbortSignal): Promise<{ size: number }> {
  try {
    return await getChatFileSource().stat(file, signal);
  } catch (err) {
    if (!isRangeUnsupportedError(err)) throw err;
  }
  return loadFileBytes(file, signal);
}

/** Whether the agent's machine has `file`; throws when it did not say. */
export async function chatFileIsThere(file: ChatFile): Promise<boolean> {
  try {
    await findChatFile(file);
    return true;
  } catch (err) {
    // Too large to show is there all the same.
    if (err instanceof FileSizeLimitError || isOverPreviewLimit(errorText(err))) return true;
    if (errorText(err) === READ_ERRORS.notFound) return false;
    throw err;
  }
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
  const slash = Math.max(name.lastIndexOf("/"), name.lastIndexOf("\\"));
  const base = name.slice(slash + 1).replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, "_").trim();
  return base || "file";
}

function resolveShareMime(file: Pick<ChatFile, "path" | "title" | "mime">, blobType?: string): string {
  const clean = (raw?: string) => (raw ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  const fromBlob = clean(blobType);
  if (fromBlob && fromBlob !== "application/octet-stream") return fromBlob;
  const fromFile = clean(file.mime);
  if (fromFile && fromFile !== "application/octet-stream") return fromFile;
  const inferred = inferMimeFromPath(file.path || file.title);
  if (inferred && inferred !== "application/octet-stream") return inferred;
  return fromBlob || fromFile || "application/octet-stream";
}

function isAbortError(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { name?: unknown }).name === "AbortError";
}

function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.rel = "noopener";
  a.style.display = "none";
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function overSaveLimit(size?: number): Error {
  return new Error(`${thisFile(size)} is too large to save or share here. The limit is ${formatFileSize(SAVE_SIZE_LIMIT)}.`);
}

function exportBlob(file: ChatFile, data: Uint8Array | Blob, mime?: string): Blob {
  const size = data instanceof Blob ? data.size : data.byteLength;
  if (size > SAVE_SIZE_LIMIT) throw overSaveLimit(size);
  const type = resolveShareMime(file, data instanceof Blob ? data.type : mime);
  if (data instanceof Blob) return data.type === type ? data : data.slice(0, size, type);
  return new Blob([toBlobPart(data)], { type });
}

export type FileReadProgress = (loaded: number, total: number) => void;

async function readExportBlob(file: ChatFile, onProgress?: FileReadProgress): Promise<Blob> {
  const loaded = await loadFileBytes(file, undefined, onProgress, SAVE_SIZE_LIMIT).catch(err => {
    throw err instanceof FileSizeLimitError ? overSaveLimit(err.size) : err;
  });
  if (!loaded.bytes.length && loaded.mediaUrl) {
    if (!customSource) void Desk.releaseChatMedia([loaded.mediaUrl]).catch(() => {});
    throw new Error("This server only supports streaming the file.");
  }
  return exportBlob(file, loaded.bytes, loaded.mime);
}

/** In the Android app: let the app itself get `file` and hand it to the system, as bytes that cross the page
 *  twice take over a second for each MB. False when the server cannot read parts of a file. */
async function exportFromMachine(file: ChatFile, name: string, share: boolean, onProgress?: FileReadProgress): Promise<boolean> {
  if (customSource) return false;
  const token = resolveChatFileToken(file);
  try {
    const { size } = await deskByteSource.stat(file);
    if (size > SAVE_SIZE_LIMIT) throw overSaveLimit(size);
  } catch (err) {
    if (isRangeUnsupportedError(err)) return false;
    throw err;
  }
  const key = `export:${file.path}`;
  const off = onProgress && events.chatFileProgress.on(ev => {
    if (ev.token === token && ev.key === key) onProgress(ev.done, ev.total);
  });
  try {
    await Desk.exportChatFile(token, file.path, name, share);
  } finally {
    off?.();
  }
  return true;
}

export async function saveChatFile(file: ChatFile, data?: Uint8Array | Blob, onProgress?: FileReadProgress): Promise<void> {
  if (isSecretFilePath(file.path) || isSecretFilePath(file.title)) throw new Error("Secret files cannot be saved.");
  const filename = safeDownloadName(file.path || file.title);
  if (!data && isAndroidApp() && await exportFromMachine(file, filename, false, onProgress)) return;
  const blob = data ? exportBlob(file, data) : await readExportBlob(file, onProgress);
  if (isAndroidApp()) await exportFile(blob, filename, false);
  else triggerBlobDownload(blob, filename);
}

/** Keep a loaded preview in the click's user activation; never share a server path as text. */
export async function shareChatFile(file: ChatFile, data?: Uint8Array | Blob, onProgress?: FileReadProgress): Promise<void> {
  if (isSecretFilePath(file.path) || isSecretFilePath(file.title)) throw new Error("Secret files cannot be shared.");
  const filename = safeDownloadName(file.path || file.title);
  if (!data && isAndroidApp() && await exportFromMachine(file, filename, true, onProgress)) return;
  const blob = data ? exportBlob(file, data) : await readExportBlob(file, onProgress);
  if (isAndroidApp()) return exportFile(blob, filename, true);
  if (typeof navigator !== "undefined" && typeof navigator.share === "function" && typeof File === "function") {
    const files = [new File([blob], filename, { type: blob.type })];
    try {
      if (!navigator.canShare || navigator.canShare({ files })) {
        await navigator.share({ files, title: filename });
        return;
      }
    } catch (err) {
      if (isAbortError(err)) return;
    }
  }
  triggerBlobDownload(blob, filename);
}

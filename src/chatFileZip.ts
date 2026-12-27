/** Bounded, zero-dependency ZIP reader for untrusted Office (DOCX/XLSX/PPTX) and archive files.
 *  Enforces strict caps on entry count, per-entry unpacked size, and total unpacked size
 *  during streaming decompression so zip bombs cannot exhaust memory. */

export const MAX_ZIP_ENTRIES = 1000;
export const MAX_ZIP_ENTRY_BYTES = 20 * 1024 * 1024; // 20 MiB per entry
export const MAX_ZIP_TOTAL_BYTES = 50 * 1024 * 1024; // 50 MiB total unpacked

export interface ZipEntry {
  name: string;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
  isDir: boolean;
}

export class ZipArchive {
  readonly entries: readonly ZipEntry[];
  readonly totalEntries: number;
  readonly truncated: boolean;
  private readonly byName = new Map<string, ZipEntry>();
  private unpackedTotal = 0;

  constructor(private readonly data: Uint8Array, entries: ZipEntry[], totalEntries = entries.length, truncated = false) {
    this.entries = entries;
    this.totalEntries = totalEntries;
    this.truncated = truncated;
    for (const e of entries) {
      this.byName.set(e.name, e);
    }
  }

  get(name: string): ZipEntry | undefined {
    const clean = name.replace(/^\/+/, "");
    return this.byName.get(clean);
  }

  async readBytes(name: string, maxEntryBytes = MAX_ZIP_ENTRY_BYTES): Promise<Uint8Array | null> {
    const entry = this.get(name);
    if (!entry || entry.isDir) return null;
    if (entry.uncompressedSize > maxEntryBytes) {
      throw new Error(`Archive entry "${entry.name}" exceeds the unpacked size limit.`);
    }
    const view = new DataView(this.data.buffer, this.data.byteOffset, this.data.byteLength);
    const off = entry.localHeaderOffset;
    if (off < 0 || off + 30 > this.data.length) {
      throw new Error("This file is damaged and cannot be opened.");
    }
    if (view.getUint32(off, true) !== 0x04034b50) {
      throw new Error("This file is damaged and cannot be opened.");
    }
    const nameLen = view.getUint16(off + 26, true);
    const extraLen = view.getUint16(off + 28, true);
    const dataStart = off + 30 + nameLen + extraLen;
    const dataEnd = dataStart + entry.compressedSize;
    if (dataEnd > this.data.length) {
      throw new Error("This file is truncated and cannot be opened.");
    }
    const raw = this.data.subarray(dataStart, dataEnd);

    let out: Uint8Array;
    if (entry.method === 0) {
      if (raw.length > maxEntryBytes) {
        throw new Error(`Archive entry "${entry.name}" exceeds the unpacked size limit.`);
      }
      out = raw.slice();
    } else if (entry.method === 8) {
      out = await inflateRawBounded(raw, Math.min(maxEntryBytes, MAX_ZIP_TOTAL_BYTES - this.unpackedTotal));
    } else {
      throw new Error("This file uses an unsupported compression method.");
    }

    this.unpackedTotal += out.length;
    if (this.unpackedTotal > MAX_ZIP_TOTAL_BYTES) {
      throw new Error("This archive unpacks past the safety size limit.");
    }
    return out;
  }

  async readText(name: string, maxEntryBytes = MAX_ZIP_ENTRY_BYTES): Promise<string | null> {
    const bytes = await this.readBytes(name, maxEntryBytes);
    if (!bytes) return null;
    return new TextDecoder("utf-8").decode(bytes);
  }
}

async function inflateRawBounded(compressed: Uint8Array, maxBytes: number): Promise<Uint8Array> {
  if (typeof DecompressionStream !== "function") {
    throw new Error("Compressed Office files are not supported in this environment.");
  }
  const ds = new DecompressionStream("deflate-raw");
  const writer = ds.writable.getWriter();
  const copy = new Uint8Array(compressed.length);
  copy.set(compressed);
  const writePromise = writer.write(copy).then(() => writer.close()).catch(() => {});

  const reader = ds.readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value && value.length > 0) {
        total += value.length;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error("This archive unpacks past the safety size limit.");
        }
        chunks.push(value);
      }
    }
  } finally {
    await writePromise;
  }

  const out = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.length;
  }
  return out;
}

export interface OpenZipOptions {
  maxEntries?: number;
  /** When true (e.g. archive listing only), truncate cleanly at maxEntries instead of failing on large archives. */
  truncateEntries?: boolean;
}

/** Parse a ZIP central directory without decompressing entries. */
export function openZip(data: Uint8Array, maxEntriesOrOpts: number | OpenZipOptions = MAX_ZIP_ENTRIES): ZipArchive {
  const opts: OpenZipOptions = typeof maxEntriesOrOpts === "number"
    ? { maxEntries: maxEntriesOrOpts }
    : maxEntriesOrOpts;
  const maxEntries = opts.maxEntries ?? MAX_ZIP_ENTRIES;
  const truncateEntries = Boolean(opts.truncateEntries);

  if (data.length < 22) {
    throw new Error("This file is not a valid archive.");
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);

  // Locate End of Central Directory (EOCD) signature 0x06054b50 from the end (max comment 65535).
  const minOffset = Math.max(0, data.length - 22 - 65535);
  let eocd = -1;
  for (let i = data.length - 22; i >= minOffset; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) {
    throw new Error("This file is not a valid archive.");
  }

  const entryCount = view.getUint16(eocd + 10, true);
  const cdSize = view.getUint32(eocd + 12, true);
  const cdOffset = view.getUint32(eocd + 16, true);
  if (!truncateEntries && entryCount > maxEntries) {
    throw new Error(`This archive has too many entries (limit ${maxEntries}).`);
  }
  if (cdOffset + cdSize > data.length) {
    throw new Error("This archive is damaged and cannot be opened.");
  }

  const dec = new TextDecoder("utf-8");
  const entries: ZipEntry[] = [];
  const limit = Math.min(entryCount, maxEntries);
  const truncated = truncateEntries && entryCount > maxEntries;
  let pos = cdOffset;
  let declaredTotal = 0;
  for (let i = 0; i < limit; i++) {
    if (pos + 46 > data.length || view.getUint32(pos, true) !== 0x02014b50) {
      throw new Error("This archive is damaged and cannot be opened.");
    }
    const method = view.getUint16(pos + 10, true);
    const compressedSize = view.getUint32(pos + 20, true);
    const uncompressedSize = view.getUint32(pos + 24, true);
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    const localHeaderOffset = view.getUint32(pos + 42, true);
    const nameStart = pos + 46;
    const nameEnd = nameStart + nameLen;
    if (nameEnd > data.length) {
      throw new Error("This archive is damaged and cannot be opened.");
    }
    const rawName = dec.decode(data.subarray(nameStart, nameEnd)).replace(/\\/g, "/");
    if (!rawName.split("/").includes("..")) {
      declaredTotal += uncompressedSize;
      if (!truncateEntries && declaredTotal > MAX_ZIP_TOTAL_BYTES * 2) {
        throw new Error("This archive unpacks past the safety size limit.");
      }
      entries.push({
        name: rawName.replace(/^\/+/, ""),
        method,
        compressedSize,
        uncompressedSize,
        localHeaderOffset,
        isDir: rawName.endsWith("/"),
      });
    }
    pos = nameEnd + extraLen + commentLen;
  }

  return new ZipArchive(data, entries, entryCount, truncated);
}

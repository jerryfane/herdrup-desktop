/** Shared, zero-dependency secret-filename policy used by chat file linking (src/chatFiles.ts),
 *  the web interactive page sandbox (src/web/pageSandbox.ts), and Go (internal/filepolicy).
 *  Both Go and TypeScript read the single data file internal/filepolicy/secret_filenames.json. */

import policy from "../internal/filepolicy/secret_filenames.json";
import readErrors from "../internal/filepolicy/read_errors.json";

/** The words the desktop and the web app fail a file read with; Go reads the same file (internal/filepolicy). */
export const READ_ERRORS = readErrors;
const { notFound: _notFound, overLimitEnd: _overLimitEnd, ...refusals } = readErrors;

export const SECRET_FILE_MESSAGE = "HerdrUp can’t open, save or share sensitive files.";

// The bridge returns only text. These refusals also prevent saving and sharing the file.
const refusalMessages: Record<keyof typeof refusals, string> = {
  systemFile: "This file is in a protected system folder outside the agent’s workspace. HerdrUp can’t open, save or share it.",
  hiddenFile: "HerdrUp can’t open, save or share hidden files.",
  secretFile: SECRET_FILE_MESSAGE,
  linkEscapes: "This link points outside the agent’s workspace. HerdrUp can’t open, save or share it.",
  linkRefused: "HerdrUp can’t open, save or share symbolic links.",
  unsupportedType: "HerdrUp can’t open, save or share this type of file.",
  notRegular: "This is a folder or a special file. HerdrUp can only open ordinary files.",
  traversal: "HerdrUp can’t follow a path with “..” in it. Ask the agent for the full path.",
  homeRelative: "HerdrUp can’t follow a path that starts with “~”. Ask the agent for the full path.",
  invalidPath: "HerdrUp can’t open this path.",
};
const accessMessages = new Map(Object.entries(refusals).map(([key, text]) => [text, refusalMessages[key as keyof typeof refusals]]));

export function fileAccessMessage(message: string): string | undefined {
  return accessMessages.get(message);
}

/** What the desktop (mapChatFileReadError) and the web app (mapWebFsReadFileError) say of a file that is not there. */
export const FILE_NOT_FOUND = readErrors.notFound;

/** What the person reads then: nothing to save or share, but the agent may still write it. */
export const FILE_MISSING = "This file is not on the agent’s machine. It may have been moved or deleted.";

/** Says that a file is too large to show; `size` where it is known. */
export function overPreviewLimit(name: string, limit: string, size?: string): Error {
  return new Error(`${name}${size ? ` (${size})` : ""} exceeds the ${limit} ${readErrors.overLimitEnd}`);
}

export function isOverPreviewLimit(message: string): boolean {
  return message.endsWith(readErrors.overLimitEnd);
}

/** The single-read web bridge and range viewers must accept the same documents. */
export const DOCUMENT_SIZE_LIMITS = {
  pdf: 50 * 1024 * 1024,
  sheet: 25 * 1024 * 1024,
  document: 25 * 1024 * 1024,
  slides: 25 * 1024 * 1024,
} as const;

const SECRET_EXTENSIONS = new Set(policy.extensions.map((s) => s.toLowerCase()));
const SECRET_BASENAMES = new Set(policy.basenames.map((s) => s.toLowerCase()));
const SECRET_KEY_PREFIXES = policy.keyPrefixes.map((s) => s.toLowerCase());
const SECRET_DATA_STEMS = new Set(policy.dataStems.map((s) => s.toLowerCase()));
const SECRET_DATA_STEM_PREFIXES = policy.dataStemPrefixes.map((s) => s.toLowerCase());
const SECRET_DATA_EXTENSIONS = new Set(policy.dataExtensions.map((s) => s.toLowerCase()));

export function isSecretFilename(base: string): boolean {
  const lower = base.toLowerCase();
  if (SECRET_BASENAMES.has(lower)) return true;
  for (const prefix of SECRET_KEY_PREFIXES) {
    if (lower.startsWith(prefix)) return true;
  }
  const dot = lower.lastIndexOf(".");
  if (dot > 0) {
    const stem = lower.slice(0, dot);
    const ext = lower.slice(dot + 1);
    if (SECRET_EXTENSIONS.has(ext)) return true;
    if (SECRET_DATA_EXTENSIONS.has(ext)) {
      if (SECRET_DATA_STEMS.has(stem)) return true;
      for (const prefix of SECRET_DATA_STEM_PREFIXES) {
        if (stem.startsWith(prefix) && stem.length > prefix.length) return true;
      }
    }
  }
  return false;
}

/** Single shared secret-path check (strips query/hash, normalizes slashes, and checks
 *  both raw and percent-decoded basenames so names like `secrets%2Ejson` are refused everywhere). */
export function isSecretFilePath(path: string): boolean {
  let s = path.trim();
  if (!s) return false;
  const hash = s.indexOf("#");
  if (hash >= 0) s = s.slice(0, hash);
  const q = s.indexOf("?");
  if (q >= 0) s = s.slice(0, q);
  s = s.replace(/\\/g, "/").replace(/\/+$/, "");
  const base = s.slice(s.lastIndexOf("/") + 1);
  if (!base) return false;
  if (isSecretFilename(base)) return true;
  try {
    const decoded = decodeURIComponent(base);
    if (decoded !== base && isSecretFilename(decoded)) return true;
  } catch { /* ignore invalid escape */ }
  return false;
}

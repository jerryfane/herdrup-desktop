/** Shared, zero-dependency secret-filename policy used by chat file linking (src/chatFiles.ts),
 *  the web interactive page sandbox (src/web/pageSandbox.ts), and Go (internal/filepolicy).
 *  Both Go and TypeScript read the single data file internal/filepolicy/secret_filenames.json. */

import policy from "../internal/filepolicy/secret_filenames.json";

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

import type { Plugin } from "vite";

const LOOKBEHIND = /\(\?<[=!]/;

/** The first regular expression literal with a lookbehind in a parsed script, or null. */
export function lookbehindLiteral(node: unknown): string | null {
  if (!node || typeof node !== "object") return null;
  const pattern = (node as { regex?: { pattern?: unknown } | null }).regex?.pattern;
  if (typeof pattern === "string") return LOOKBEHIND.test(pattern) ? pattern : null;
  for (const child of Object.values(node)) {
    const found = lookbehindLiteral(child);
    if (found) return found;
  }
  return null;
}

/** Fails the build when the page holds such a literal: a WebKit before 16.4 cannot parse it and
 *  then runs none of the script. A library's string, tried in a `try` (marked), is allowed. */
export function noLookbehind(): Plugin {
  return {
    name: "herdrup-no-lookbehind",
    apply: "build",
    generateBundle(_options, bundle) {
      for (const output of Object.values(bundle)) {
        if (output.type !== "chunk" || !LOOKBEHIND.test(output.code)) continue;
        const found = lookbehindLiteral(this.parse(output.code));
        if (found) this.error(`${output.fileName}: WebKit before 16.4 cannot parse the lookbehind in /${found}/`);
      }
    },
  };
}

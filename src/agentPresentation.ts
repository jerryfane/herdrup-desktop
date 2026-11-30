// An agent's name and default face as the board shows them (internal/herdr board.go DisplayName,
// Initial, TintIndex): the live board (web/board.ts, as the desktop's Go builds it) and prompt
// history's agents gone from the board (promptLogModel.ts) take them from here. No DOM here.

// Go unicode.IsSpace (JS \s differs: it takes U+FEFF and not U+0085).
const space = "\\t\\n\\v\\f\\r \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
const leadingSpace = new RegExp(`^[${space}]+`);
const trailingSpace = new RegExp(`[${space}]+$`);
/** Go strings.TrimLeftFunc(s, unicode.IsSpace). */
export const trimLeadingSpace = (s: string) => s.replace(leadingSpace, "");
/** Go strings.TrimSpace. */
export const trimSpace = (s: string) => s.replace(leadingSpace, "").replace(trailingSpace, "");

/** DisplayName's naming (board.go:340-353): the agent's raw name (a federated agent's carries its
 *  machine's alias, `<machineID>/<name>`), that alias replaced by the machine label the agent
 *  reports when it has one. */
export function shownName(raw: string, machineID: string, machineLabel: string): string {
  if (machineID === "" || machineLabel === "" || !raw.startsWith(machineID + "/")) return raw;
  return machineLabel + "/" + raw.slice(machineID.length + 1);
}

/** The initial tile a shown name draws: its first letter on its tint. */
export function nameFace(name: string): { initial: string; tint: number } {
  return { initial: initial(name), tint: tintIndex(name) };
}

// board.go:304-312
export function initial(name: string): string {
  name = trimSpace(name);
  if (name === "") return "?";
  return upperRune(String.fromCodePoint(name.codePointAt(0)!));
}

// Go unicode.ToUpper: the simple mapping, one rune. JS toUpperCase applies the special
// (multi-rune) mappings; of those runes only Greek with ypogegrammeni have a simple one.
function upperRune(r: string): string {
  const up = r.toUpperCase();
  if ([...up].length === 1) return up;
  const c = r.codePointAt(0)!;
  if (c >= 0x1f80 && c <= 0x1faf) return String.fromCodePoint(c | 0x08);
  if (c === 0x1fb3 || c === 0x1fc3 || c === 0x1ff3) return String.fromCodePoint(c + 9);
  return r;
}

// board.go:316-322: FNV-1a 64 over the UTF-8 bytes, high bits folded down.
const utf8 = new TextEncoder();
export function tintIndex(name: string): number {
  let h = 0xcbf29ce484222325n;
  for (const b of utf8.encode(name)) h = BigInt.asUintN(64, (h ^ BigInt(b)) * 0x100000001b3n);
  return Number((h ^ (h >> 32n)) % 4n);
}

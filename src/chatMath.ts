import type { MarkedExtension, Tokens } from "marked";

// LaTeX math in chat replies: where it starts and ends in Markdown source. Pure: no DOM, no KaTeX
// (chatMathRender.ts typesets, loaded only when a reply holds math).
//
// Delimiters: inline `$…$` and `\(…\)`, display `$$…$$` and `\[…\]`. A single `$` follows pandoc's
// tex_math_dollars rule, so prices and shell variables stay text: the opening `$` is not followed by
// whitespace, and the first unescaped `$` after it closes only when it is not preceded by whitespace
// and not followed by a digit (pandoc). One more guard keeps `$HOME/bin:$PATH` text: the closing `$`
// is not followed by an ASCII capital either (shell variables; `$n$th` and `$x$-axis` still close).
// Neither test looks at an emphasis or link delimiter, so math reads the same inside `*…*` or
// `[…]` as in the whole paragraph. Math holds no backtick, so a code span always wins over it.
// `\$` is a literal dollar, outside math and inside it. No delimiter spans a blank line, so an
// unclosed one in a reply still streaming in stays text and never pulls the rest of its
// paragraph into math.

export type MathMatch = { raw: string; tex: string; display: boolean };
export type MathSegment = { kind: "text" | "code"; text: string } | ({ kind: "math" } & MathMatch);

const space = (c: string | undefined) => c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\f" || c === "\v";

/** The index of `close` ending math whose content starts at `from`, or -1. A backslash takes the
 *  next character with it (`\$`, `\\`, `\)` inside a formula are TeX's). A blank line ends the search. */
function closing(src: string, from: number, close: string, single: boolean): number {
 for (let j = from; j < src.length; j++) {
  const c = src[j];
  if (c === "\\") {
   if (!single && src.startsWith(close, j)) return j;
   if (src[j + 1] === "`") return -1;
   j++;
   continue;
  }
  if (c === "\n") {
   let k = j + 1;
   while (src[k] === " " || src[k] === "\t") k++;
   if (src[k] === "\n") return -1;
  }
  if (c === "`") return -1;
  if (src.startsWith(close, j)) return j;
 }
 return -1;
}

/** Math whose opening delimiter is at `src[i]`, or null. */
export function mathAt(src: string, i = 0): MathMatch | null {
 const c = src[i], next = src[i + 1];
 let close: string, display: boolean;
 if (c === "\\" && next === "(") { close = "\\)"; display = false; }
 else if (c === "\\" && next === "[") { close = "\\]"; display = true; }
 else if (c === "$" && next === "$") { close = "$$"; display = true; }
 else if (c === "$") {
  if (next === undefined || space(next)) return null;
  const end = closing(src, i + 1, "$", true);
  if (end < 0 || space(src[end - 1])) return null;
  const after = src[end + 1];
  if (after !== undefined && /[0-9A-Z]/.test(after)) return null;
  return { raw: src.slice(i, end + 1), tex: src.slice(i + 1, end), display: false };
 } else return null;
 const end = closing(src, i + 2, close, false);
 if (end < 0) return null;
 const tex = src.slice(i + 2, end);
 if (!tex.trim()) return null;
 return { raw: src.slice(i, end + 2), tex, display };
}

/** The length of the backtick run at `src[i]`. */
function ticks(src: string, i: number): number {
 let n = 0;
 while (src[i + n] === "`") n++;
 return n;
}

/** `text` (one paragraph's or cell's inline source) cut into prose, code spans and math. Joining
 *  every segment's `text`/`raw` gives `text` back. Code spans follow CommonMark: a backtick run
 *  closes at the next run of the same length. The Markdown renderer finds the same math through
 *  `mathAt` (the tokenizer below); this is its whole-string form. */
export function scanMath(text: string): MathSegment[] {
 const segments: MathSegment[] = [];
 let plain = "";
 const flush = () => { if (plain) segments.push({ kind: "text", text: plain }); plain = ""; };
 for (let i = 0; i < text.length;) {
  const c = text[i];
  if (c === "`") {
   const n = ticks(text, i);
   let j = i + n, end = -1;
   while ((j = text.indexOf("`", j)) >= 0) {
    const m = ticks(text, j);
    if (m === n) { end = j; break; }
    j += m;
   }
   if (end < 0) { plain += text.slice(i, i + n); i += n; continue; }
   flush(); segments.push({ kind: "code", text: text.slice(i, end + n) }); i = end + n; continue;
  }
  if (c === "$" || c === "\\") {
   const math = mathAt(text, i);
   if (math) { flush(); segments.push({ kind: "math", ...math }); i += math.raw.length; continue; }
   if (c === "\\") { plain += text.slice(i, i + 2); i += 2; continue; }
  }
  plain += c; i++;
 }
 flush();
 return segments;
}

/** The first index in `src` where inline math starts, or -1. Escaped dollars are skipped. */
function inlineStart(src: string): number {
 for (let i = 0; i < src.length; i++) {
  const c = src[i];
  if (c === "\\") {
   if ((src[i + 1] === "(" || src[i + 1] === "[") && mathAt(src, i)) return i;
   i++;
  } else if (c === "$") {
   if (mathAt(src, i)) return i;
   if (src[i + 1] === "$") i++;
  }
 }
 return -1;
}

/** Display math alone on its lines: `$$` or `\[` (indented at most three spaces) opening a line,
 *  its closer ending one. As a block it may hold lines Markdown would otherwise read as a list or
 *  a heading. */
function blockAt(src: string): (MathMatch & { length: number }) | null {
 const indent = /^ {0,3}/.exec(src)?.[0].length ?? 0;
 const math = src[indent] === "$" || src[indent] === "\\" ? mathAt(src, indent) : null;
 if (!math?.display) return null;
 const rest = /^[ \t]*(?:\n|$)/.exec(src.slice(indent + math.raw.length));
 if (!rest) return null;
 return { ...math, length: indent + math.raw.length + rest[0].length };
}

const escapeHTML = (s: string) => s.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);

type MathToken = Tokens.Generic & { raw: string; text: string };

/** The marked extension. Math becomes an element holding its source, delimiters included, which
 *  chatMathRender.ts typesets after sanitizing: until then, if KaTeX cannot parse it, and in any
 *  view that keeps only text (the readable copy), the source is what shows. Fenced and indented
 *  code are block tokens and code spans inline ones that marked takes before reaching here. */
export const chatMathExtension: MarkedExtension = {
 // An emphasis delimiter inside math (`*a $b*c$ d*`) does not close the emphasis around it:
 // marked looks for `*`, `_` and `~` runs in this copy of the text, math blanked out.
 hooks: {
  emStrongMask(src) {
   let masked = "";
   for (const s of scanMath(src)) masked += s.kind === "math" ? "a".repeat(s.raw.length) : s.text;
   return masked;
  },
 },
 extensions: [
  {
   name: "mathBlock",
   level: "block",
   start(src) {
    for (let i = src.indexOf("\n"); i >= 0; i = src.indexOf("\n", i + 1)) if (blockAt(src.slice(i + 1))) return i + 1;
    return undefined;
   },
   tokenizer(src): MathToken | undefined {
    const math = blockAt(src);
    return math ? { type: "mathBlock", raw: src.slice(0, math.length), text: math.raw } : undefined;
   },
   renderer(token) { return `<div class="chat-math chat-math-display">${escapeHTML((token as MathToken).text)}</div>\n`; },
  },
  {
   name: "math",
   level: "inline",
   start(src) { const i = inlineStart(src); return i < 0 ? undefined : i; },
   tokenizer(src): MathToken | undefined {
    const math = mathAt(src, 0);
    return math ? { type: "math", raw: math.raw, text: math.raw } : undefined;
   },
   renderer(token) {
    const raw = (token as MathToken).text;
    return `<span class="chat-math${texOf(raw).display ? " chat-math-display" : ""}">${escapeHTML(raw)}</span>`;
   },
  },
 ],
};

/** The TeX and mode of math source as the extension wrote it (delimiters included). */
export function texOf(raw: string): { tex: string; display: boolean } {
 const source = raw.trim();
 const wide = source.startsWith("$$") || source.startsWith("\\");
 const cut = wide ? 2 : 1;
 return { tex: source.slice(cut, source.length - cut), display: source.startsWith("$$") || source.startsWith("\\[") };
}

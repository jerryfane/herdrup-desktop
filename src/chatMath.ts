import { Tokenizer, type MarkedExtension, type Tokens } from "marked";

// LaTeX math in chat replies: where it starts and ends in Markdown source. Pure: no DOM, no KaTeX
// (chatMathRender.ts typesets, loaded only when a reply holds math).
//
// Delimiters: inline `$…$` and `\(…\)`, display `$$…$$` and `\[…\]`. A single `$` follows pandoc's
// tex_math_dollars rule, so prices stay text, with guards for shell variables and JSON keys:
//  - the opening `$` is not followed by whitespace;
//  - only the first unescaped `$` after it may close; when it fails the tests below there is no
//    math at that `$` (nothing further on is tried);
//  - the closing `$` is not preceded by whitespace and not followed by an ASCII digit (pandoc);
//  - nor followed by an ASCII capital or `{` (`$HOME/bin:$PATH`, `${a}/${b}`);
//  - when followed by an ASCII lowercase letter or `_`, all five hold: the TeX between the dollars
//    ends in an ASCII letter, one of `}`, `)`, `]`, or a one-character sub- or superscript (`_` or
//    `^` then an ASCII letter or digit); it holds no whitespace; it does not start with an ASCII
//    digit; it does not start with `{` (`${dir}$file`, `${base}_1$ext`); it is not two or more
//    ASCII letters, digits and `_` alone (`[A-Za-z0-9_]{2,}`) unless
//    it is one ASCII letter subscripted by one (`[A-Za-z]_[A-Za-z0-9]`). So `$dir/$file`,
//    `$1$file`, `$0.99x$file`, `$a:$b`, `"$ref": 1, "$id"`, `$foo$bar`, `$my_var_1$x` and
//    `costs $5 or x$file` stay text while `$n$th`, `$x$-axis`, `$\alpha$s`, `$f(x)$s`, `$x_i$s`,
//    `$x_1$s` and `$x^2$s` close.
// The cost: a formula with a space, starting with a digit or `{`, of two or more plain letters or
// digits, or ending in any other digit or `'`, directly followed by a lowercase letter (`$a b$s`,
// `$2x$s`, `${n}$th`, `$xy$z`, `$x+1$s`, `$f'$s`) stays text, and `$a$b` and `$a_b$c` read as math;
// `\(…\)` has none of these limits.
// Everything above concerns ASCII characters only.
// None of these tests looks at an emphasis or link delimiter, so math reads the same inside `*…*` or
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
  const after = src[end + 1], tex = src.slice(i + 1, end);
  if (after !== undefined && /[0-9A-Z{]/.test(after)) return null;
  if (after !== undefined && /[a-z_]/.test(after) && (!/(?:[A-Za-z})\]]|[_^][A-Za-z0-9])$/.test(tex) || /\s|^[0-9{]/.test(tex)
   || /^[A-Za-z0-9_]{2,}$/.test(tex) && !/^[A-Za-z]_[A-Za-z0-9]$/.test(tex))) return null;
  return { raw: src.slice(i, end + 1), tex, display: false };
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

/** The first index in `src` before `end` where inline math starts, or -1. Escaped dollars are skipped. */
function inlineStart(src: string, end: number): number {
 for (let i = 0; i < end; i++) {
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

/** A math token: `text` its source, delimiters included (`raw` adds a block's line ends). */
type MathToken = Tokens.Generic & MathMatch & { text: string };

/** An inline run masked from `from` on (maskRun), and where its math and code spans lie in it:
 *  `spans` holds each one's start and end, in order. */
type MaskedRun = { run: string; from: number; spans: number[]; masked: string };

/** `run` (marked's masked copy of an inline run; `src` is its rest, from `from` on) with the math
 *  in `src` blanked out. marked has already turned every backslash escape, `\(` and `\[` among
 *  them, into `++` there, so the math is found in `src`, the text itself. */
function maskRun(src: string, run: string, from: number): MaskedRun {
 const parts = [run.slice(0, from)], spans: number[] = [];
 let at = from;
 for (const s of scanMath(src)) {
  const length = s.kind === "math" ? s.raw.length : s.text.length;
  if (s.kind !== "text") spans.push(at, at + length);
  parts.push(s.kind === "math" ? "a".repeat(length) : run.slice(at, at + length));
  at += length;
 }
 return { run, from, spans, masked: parts.join("") };
}

/** Whether `at` falls strictly inside one of `spans` (see MaskedRun). */
function inside(spans: number[], at: number): boolean {
 let lo = 0, hi = spans.length / 2;
 while (lo < hi) {
  const mid = (lo + hi) >> 1;
  if (spans[2 * mid + 1]! <= at) lo = mid + 1;
  else hi = mid;
 }
 return lo < spans.length / 2 && spans[2 * lo]! < at;
}

/** One inline lexing pass: marked masks an inline run once (`masked`), at its start, and gives
 *  that copy to every emphasis and strikethrough try in it, each with a shorter rest of the same
 *  text. `run` is the math the first try that needed it found (maskRun). */
type InlinePass = { masked: string; run?: MaskedRun };

/** The inline passes of each Marked instance (keyed by its hooks object), innermost last. A pass
 *  may open others before it ends (an emphasis's or link's text, always shorter than it), and
 *  only the innermost open one tries emphasis. Two texts can share a masked copy (marked masks
 *  `\(` and `\{` alike), so math found in one pass is never used in another. */
const inlinePasses = new WeakMap<object, InlinePass[]>();

/** Opens a pass with masked copy `masked` (marked's emStrongMask hook, called once per pass). */
function openPass(hooks: object, masked: string) {
 let passes = inlinePasses.get(hooks);
 if (!passes) inlinePasses.set(hooks, passes = []);
 // A pass still open is longer than any pass it opens, so one as long or shorter has ended.
 while (passes.length && passes.at(-1)!.masked.length <= masked.length) passes.pop();
 passes.push({ masked });
}

/** `maskedSrc` (marked's copy of an inline run, `src` its rest) with the math in `src` blanked out
 *  and the text before `src` as marked wrote it. Masked once per pass, not once per try (that
 *  made a long paragraph with many `*`, `_` or `~` quadratic): scanMath reads on from any point
 *  it reached the same way it would starting there, so a later, shorter rest of the pass reuses
 *  the run masked from an earlier one unless it starts inside a span found there. */
function maskMath(hooks: object | null | undefined, src: string, maskedSrc: string): string {
 const at = maskedSrc.length - src.length;
 // The try's pass is the innermost one with its copy; passes after it have ended.
 const passes = hooks ? inlinePasses.get(hooks) : undefined;
 let i = passes ? passes.length - 1 : -1;
 while (i >= 0 && passes![i]!.masked !== maskedSrc) i--;
 const pass = i >= 0 ? passes![i]! : undefined;
 if (pass) passes!.length = i + 1;
 // A copy no pass announced (another extension's hook changed it after this one) is masked anew.
 let run = pass?.run;
 if (!run || at < run.from || inside(run.spans, at)) run = maskRun(src, maskedSrc, at);
 if (pass) pass.run = run;
 // marked's emphasis rule reads the delimiter run before `src` and two characters before that
 // in the copy it is given; those stay as marked wrote them.
 let start = at;
 while (start > 0 && maskedSrc[start - 1] === src[0]) start--;
 for (let i = Math.max(run.from, start - 2); i < at; i++) {
  if (run.masked[i] !== maskedSrc[i]) return maskedSrc.slice(0, at) + run.masked.slice(at);
 }
 return run.masked;
}

/** The element math becomes: its source as text, its TeX in `data-source`, display math classed. */
const mathElement = (tag: "span" | "div", token: MathToken) =>
 `<${tag} class="chat-math${token.display ? " chat-math-display" : ""}" data-source="${escapeHTML(token.tex)}">${escapeHTML(token.text)}</${tag}>`;

/** The marked extension. Math becomes an element holding its source, delimiters included, which
 *  chatMathRender.ts typesets after sanitizing: until then, if KaTeX cannot parse it, and in any
 *  view that keeps only text (the readable copy), the source is what shows. Fenced and indented
 *  code are block tokens and code spans inline ones that marked takes before reaching here. */
export const chatMathExtension: MarkedExtension = {
 // An emphasis or strikethrough delimiter inside math (`*a $b*c$ d*`, `_a \(x_i\) b_`) does not
 // close the one around it: marked looks for `*`, `_` and `~` runs in its masked copy of the text,
 // here with the math blanked out too. marked tries both at every stop in the text; only a
 // delimiter can open either, so anything else is answered without a scan.
 tokenizer: {
  emStrong(src, maskedSrc, prevChar) {
   return src[0] === "*" || src[0] === "_" ? Tokenizer.prototype.emStrong.call(this, src, maskMath(this.lexer.options.hooks, src, maskedSrc), prevChar) : undefined;
  },
  del(src, maskedSrc, prevChar) {
   return src[0] === "~" ? Tokenizer.prototype.del.call(this, src, maskMath(this.lexer.options.hooks, src, maskedSrc), prevChar) : undefined;
  },
 },
 hooks: {
  emStrongMask(masked) {
   openPass(this, masked);
   return masked;
  },
 },
 extensions: [
  {
   name: "mathBlock",
   level: "block",
   // Where the paragraph starting just before `src` gives way to block math. marked asks once per
   // paragraph with the rest of the reply and uses the answer only to end a top-level paragraph,
   // so the search stays inside that paragraph (marked's own rule finds its end): asked about
   // every paragraph, a search to the end of the reply made a long reply quadratic.
   start(src) {
    if (!this.lexer.state.top) return undefined;
    // The paragraph rule this lexer reads with: its constructor makes the tokenizer in its options
    // its own and gives it the rule set those options select.
    const paragraph = this.lexer.options.tokenizer!.rules.block.paragraph;
    // `src` lacks the paragraph's first character; when that was its whole first line, the
    // paragraph goes on from the next line (read as a first line here, which may reach further).
    const first = src.startsWith("\n") ? 1 : 0;
    const end = first + (paragraph.exec(src.slice(first))?.[0].length ?? 0);
    for (let i = src.indexOf("\n"); i >= 0 && i < end; i = src.indexOf("\n", i + 1)) {
     let j = i + 1;
     while (j - i <= 3 && src[j] === " ") j++;
     if ((src.startsWith("$$", j) || src.startsWith("\\[", j)) && blockAt(src.slice(i + 1))) return i + 1;
    }
    return undefined;
   },
   tokenizer(src): MathToken | undefined {
    const math = blockAt(src);
    return math ? { type: "mathBlock", raw: src.slice(0, math.length), text: math.raw, tex: math.tex, display: true } : undefined;
   },
   renderer(token) { return `${mathElement("div", token as MathToken)}\n`; },
  },
  {
   name: "math",
   level: "inline",
   // Where the text run starting just before `src` gives way to math. marked asks at every text
   // run with the rest of the paragraph and uses the answer only to end that run, so the search
   // stays inside it: marked's own text rule, read from `src`, ends no earlier than the run.
   // Asked about every run, a search to the end of the paragraph made a long one quadratic.
   start(src) {
    const text = this.lexer.options.tokenizer!.rules.inline.text;
    const i = inlineStart(src, text.exec(src)?.[0].length ?? 0);
    return i < 0 ? undefined : i;
   },
   tokenizer(src): MathToken | undefined {
    const math = mathAt(src, 0);
    return math ? { type: "math", ...math, text: math.raw } : undefined;
   },
   renderer(token) { return mathElement("span", token as MathToken); },
  },
 ],
};

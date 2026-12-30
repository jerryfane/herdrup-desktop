import { describe, expect, test } from "bun:test";
import { Marked, Tokenizer, type MarkedExtension, type TokenizerThis } from "marked";
import { chatMathExtension, mathAt, scanMath, type MathSegment } from "../src/chatMath";

const maths = (text: string) => scanMath(text).filter((s): s is Extract<MathSegment, { kind: "math" }> => s.kind === "math");
const join = (segments: MathSegment[]) => segments.map(s => (s.kind === "math" ? s.raw : s.text)).join("");
const html = (md: string) => new Marked(chatMathExtension).parse(md, { async: false }) as string;
const spans = (md: string) => [...html(md).matchAll(/<(span|div) class="chat-math[^"]*"[^>]*>([^<]*)<\/\1>/g)].map(m => m[2]);

// The owner's message (2026-12-12), which Chat showed as raw LaTeX.
const owner = "We don't display a **Capacity factor (%)** field today, but we already have the **equivalent data** in two forms (since $\\text{CF} = \\frac{\\text{equivalent hours}}{8{,}760} = \\frac{\\text{yearly MWh}}{\\text{MW} \\times 8{,}760}$):";

describe("delimiters", () => {
 test("the owner's sentence holds one inline formula, delimiters excluded from its TeX", () => {
  const found = maths(owner);
  expect(found).toHaveLength(1);
  expect(found[0]).toMatchObject({ display: false, tex: "\\text{CF} = \\frac{\\text{equivalent hours}}{8{,}760} = \\frac{\\text{yearly MWh}}{\\text{MW} \\times 8{,}760}" });
  expect(spans(owner)).toEqual([found[0]!.raw]);
 });

 test("inline and display forms", () => {
  expect(mathAt("$x^2$")).toEqual({ raw: "$x^2$", tex: "x^2", display: false });
  expect(mathAt("\\(a+b\\) rest")).toEqual({ raw: "\\(a+b\\)", tex: "a+b", display: false });
  expect(mathAt("$$\\sum_i x_i$$")).toEqual({ raw: "$$\\sum_i x_i$$", tex: "\\sum_i x_i", display: true });
  expect(mathAt("\\[\n E = mc^2\n\\]")).toEqual({ raw: "\\[\n E = mc^2\n\\]", tex: "\n E = mc^2\n", display: true });
  expect(maths("the $n$th term and the $x$-axis").map(m => m.tex)).toEqual(["n", "x"]);
 });

 test("prices, shell variables and escaped dollars stay text (pandoc's rule)", () => {
  for (const text of ["$5 and $10", "costs $3.50", "it costs $3.50 or $4", "echo $HOME", "set $PATH and $HOME", "export PATH=$HOME/bin:$PATH",
   "$20,000 and $30,000", "a $ b $ c", "$ x$", "$x $", "\\$x\\$", "pay \\$5 not \\$6", "$$", "$$ $$", "\\(\\)", "$x$5",
   "cp $dir/$file $out", "mv $src:$dst", "echo $foo$bar", "for f in $files; do echo $f; done", "echo ${HOME}/${dir}", "$x${y}",
   "{\"$ref\": \"#/a\", \"$id\": \"b\"}", "{\"$schema\": 1, \"$defs\": {}}", "use $user_name and $_private", "$f'$s", "$2n$th", "shift $1$rest", "costs $5 or x$file", "$0.99x$file", "$id\": and x$user_name",
   "echo $my_var_1$x", "echo $ab_cd$ef", "$foo_1$bar", "$x+1$s", "set $_a$b",
   "cp ${dir}$file out", "write to ${base}_1$ext", "${dir}$_private", "${a}_x$b and ${files[0]}$suffix"]) {
   expect({ text, math: maths(text) }).toEqual({ text, math: [] });
  }
 });

 test("math directly followed by a lowercase suffix still closes", () => {
  expect(maths("the $n$th term, the $x$-axis, the $\\alpha$s, the $f(x)$s, the $v_{i}$th, the $x^{2}$s, the $(2n)$th, the $[a,b]$s").map(m => m.tex))
   .toEqual(["n", "x", "\\alpha", "f(x)", "v_{i}", "x^{2}", "(2n)", "[a,b]"]);
 });

 test("a subscripted or superscripted variable followed by a plural `s` closes", () => {
  expect(maths("the $x_i$s, the $x_1$s, the $x^2$s, the $a_n$th, the $P_1$s and the $\\sum_k$s").map(m => m.tex))
   .toEqual(["x_i", "x_1", "x^2", "a_n", "P_1", "\\sum_k"]);
 });

 test("a backslash takes the next character inside math", () => {
  expect(mathAt("$a\\$b$")?.tex).toBe("a\\$b");
  expect(mathAt("\\(a \\\\) b\\)")?.tex).toBe("a \\\\) b");
  expect(mathAt("$$a\\$$b$$")?.tex).toBe("a\\$$b");
 });

 test("an unclosed delimiter, as a reply streams in, renders nothing", () => {
  const prefix = "Revenue is $R = p \\times q$ and the margin is $m = \\frac{R - C}{R}";
  for (let n = 0; n <= prefix.length; n++) {
   const found = maths(prefix.slice(0, n)).map(m => m.raw);
   expect(found).toEqual(n >= "Revenue is $R = p \\times q$".length ? ["$R = p \\times q$"] : []);
  }
  expect(maths("$$\\sum_i\n\nnext paragraph $$")).toEqual([]);
  expect(maths("\\[ a \n \n b \\]")).toEqual([]);
 });
});

describe("in Markdown", () => {
 test("code spans, fenced and indented code keep their dollars", () => {
  expect(spans("run `echo $x$` then $y$")).toEqual(["$y$"]);
  expect(spans("``a ` $x$ ``")).toEqual([]);
  expect(spans("```\n$x$ and $$y$$\n```")).toEqual([]);
  expect(spans("~~~tex\n\\[ a \\]\n~~~")).toEqual([]);
  expect(spans("    $x$ indented code")).toEqual([]);
  expect(spans("$a `b$ c`")).toEqual([]);
 });

 test("math in table cells, list items, headings and emphasis", () => {
  const table = "| Metric | Formula |\n|---|---|\n| CF | $\\frac{E}{8760 P}$ |\n| Area | \\(\\pi r^2\\) |";
  expect(spans(table)).toEqual(["$\\frac{E}{8760 P}$", "\\(\\pi r^2\\)"]);
  expect(html(table)).toContain("<td><span class=\"chat-math\" data-source=\"\\frac{E}{8760 P}\">$\\frac{E}{8760 P}$</span></td>");
  expect(spans("- first $a_1$\n- second\n  1. nested $b^2$")).toEqual(["$a_1$", "$b^2$"]);
  expect(spans("## Rate $r$\n\n**bold $x*y$** and _it $z_1$_")).toEqual(["$r$", "$x*y$", "$z_1$"]);
  // An emphasis or strikethrough delimiter inside a formula does not close the one opened before it,
  // whatever the formula's delimiters (marked itself masks `\(` and `\[` as escapes).
  expect(html("*a $b*c$ d*")).toBe("<p><em>a <span class=\"chat-math\" data-source=\"b*c\">$b*c$</span> d</em></p>\n");
  expect(html("_note \\(x_{i}\\) here_")).toBe("<p><em>note <span class=\"chat-math\" data-source=\"x_{i}\">\\(x_{i}\\)</span> here</em></p>\n");
  expect(html("*a \\(b*c\\) d*")).toBe("<p><em>a <span class=\"chat-math\" data-source=\"b*c\">\\(b*c\\)</span> d</em></p>\n");
  expect(html("*a \\[b*c\\] d*")).toBe("<p><em>a <span class=\"chat-math chat-math-display\" data-source=\"b*c\">\\[b*c\\]</span> d</em></p>\n");
  expect(html("~~a \\(b~~c\\) d~~")).toBe("<p><del>a <span class=\"chat-math\" data-source=\"b~~c\">\\(b~~c\\)</span> d</del></p>\n");
 });

 test("each element carries its formula's TeX and mode for the typesetter", () => {
  const elements = (md: string) => [...html(md).matchAll(/class="(chat-math[^"]*)" data-source="([^"]*)"/g)].map(m => ({ display: m[1]!.includes("chat-math-display"), tex: m[2] }));
  expect(elements("$x$ \\(y\\) $$z$$ \\[w\\]")).toEqual([{ display: false, tex: "x" }, { display: false, tex: "y" }, { display: true, tex: "z" }, { display: true, tex: "w" }]);
  expect(elements("a\n\n$$\nE = mc^2\n$$")).toEqual([{ display: true, tex: "\nE = mc^2\n" }]);
 });

 test("display math alone on its lines is a block, even holding list or heading lines", () => {
  const out = html("Before:\n\n$$\n- a\n+ b\n$$\n\nAfter");
  expect(out).toContain("<div class=\"chat-math chat-math-display\" data-source=\"\n- a\n+ b\n\">$$\n- a\n+ b\n$$</div>");
  expect(out).not.toContain("<li>");
  expect(spans("text\n\\[\nx = 1\n\\]\nmore")).toEqual(["\\[\nx = 1\n\\]"]);
  // A paragraph whose first line is one character, and one after a heading with no blank line.
  expect(spans("a\n$$x$$\nb")).toEqual(["$$x$$"]);
  expect(html("# h\nb\n$$\ny\n$$")).toContain("<p>b</p>\n<div class=\"chat-math chat-math-display\"");
  expect(html("Inline display $$x$$ here")).toContain("<span class=\"chat-math chat-math-display\" data-source=\"x\">$$x$$</span>");
 });

 // What a wall-clock limit on a long reply would guard (no quadratic blowup), counted instead of
 // timed: marked asks the block-math search once per paragraph with the rest of the reply, and the
 // inline one once per text run with the rest of the paragraph. Here every string search, slice and
 // regex run inside the counted functions counts the characters it may read; a search that went
 // to the end each time reads a reply four times as long about sixteen times as much, a linear one
 // about four times.
 let reads = 0, counting = false;
 const count = <A extends unknown[], R>(f: (this: TokenizerThis, ...args: A) => R, on: boolean) => function (this: TokenizerThis, ...args: A): R {
  const was = counting;
  counting = on;
  try { return f.apply(this, args); } finally { counting = was; }
 };
 const charsRead = (md: string, expected: string, extension: MarkedExtension) => {
  reads = 0;
  const s = String.prototype, r = RegExp.prototype;
  const { indexOf, slice, startsWith } = s, exec = r.exec;
  s.indexOf = function (this: string, search: string, from = 0) { const at = indexOf.call(this, search, from); if (counting) reads += (at < 0 ? this.length : at) - from; return at; };
  s.slice = function (this: string, ...args: [number?, number?]) { if (counting) reads++; return slice.apply(this, args); };
  s.startsWith = function (this: string, search: string, from?: number) { if (counting) reads += search.length; return startsWith.call(this, search, from); };
  r.exec = function (this: RegExp, text: string) {
   const from = this.lastIndex, found = exec.call(this, text);
   if (counting) reads += this.source.startsWith("^") ? (found?.[0].length ?? 1) : (found ? found.index + found[0].length : text.length) - (this.global || this.sticky ? from : 0);
   return found;
  };
  try {
   const out = new Marked(extension).parse(md, { async: false }) as string;
   expect(out).toContain(expected);
  } finally { Object.assign(s, { indexOf, slice, startsWith }); r.exec = exec; }
  return reads;
 };
 const ext = chatMathExtension;
 /** The extension's start functions: marked asks the block one once per paragraph with the rest of
  *  the reply, and the inline one once per text run with the rest of the paragraph. */
 const countStarts = (md: string, expected: string) =>
  charsRead(md, expected, { ...ext, extensions: ext.extensions!.map(e => "start" in e && e.start ? { ...e, start: count(e.start, true) } : e) });
 /** The emphasis and strikethrough overrides' own work, not marked's rules they hand over to:
  *  marked tries both at every `*`, `_` and `~` with the rest of the paragraph. */
 const countEmphasis = (md: string, expected: string) => {
  const base = Tokenizer.prototype, { emStrong, del } = base;
  Object.assign(base, { emStrong: count(emStrong, false), del: count(del, false) });
  try { return charsRead(md, expected, { ...ext, tokenizer: { emStrong: count(ext.tokenizer!.emStrong!, true), del: count(ext.tokenizer!.del!, true) } }); }
  finally { Object.assign(base, { emStrong, del }); }
 };

 test("a long reply's math search reads each line a bounded number of times", () => {
  const section = (k: number) => `Paragraph ${k} has **bold** words\nand a second line\n\n## Heading ${k}\nA line under the heading\n- item one\n- item two\n\n`;
  const reply = (n: number) => Array.from({ length: n }, (_, k) => section(k)).join("") + "$$\nE = mc^2\n$$\n";
  const display = "<div class=\"chat-math chat-math-display\"";
  const short = countStarts(reply(100), display), long = countStarts(reply(400), display);
  expect(long).toBeLessThan(short * 4 * 1.25);
 });

 test("a long paragraph's inline math search reads each line a bounded number of times", () => {
  const line = (k: number) => `Item ${k} costs $${k} with **bold** and _italic_ words, see [link ${k}](https://example.com/${k})\n`;
  const paragraph = (n: number) => Array.from({ length: n }, (_, k) => line(k)).join("") + "so $x^2$ ends it.\n";
  const inline = "<span class=\"chat-math\" data-source=\"x^2\">";
  const short = countStarts(paragraph(100), inline), long = countStarts(paragraph(400), inline);
  expect(long).toBeLessThan(short * 4 * 1.25);
 });

 test("a long paragraph's emphasis and strikethrough reads each line a bounded number of times", () => {
  const line = (k: number) => `call some_function_${k} with snake_case_arg and *emphasis* or ~~struck~~ text, $x_${k % 10}$ too\n`;
  const paragraph = (n: number) => Array.from({ length: n }, (_, k) => line(k)).join("") + "so *$a*b$ ends* it.\n";
  const em = "<em><span class=\"chat-math\" data-source=\"a*b\">";
  const short = countEmphasis(paragraph(100), em), long = countEmphasis(paragraph(400), em);
  expect(long).toBeLessThan(short * 4 * 1.25);
 });

 test("texts marked masks alike keep their own math, in one reply, one instance or another", () => {
  // marked masks `\(` and `\{` (and `\$`) to the same `++`: only the math of the text itself counts.
  const pairs = [
   ["_sum \\(a_\\) done_", "<p><em>sum <span class=\"chat-math\" data-source=\"a_\">\\(a_\\)</span> done</em></p>\n"],
   ["_sum \\{a_\\} done_", "<p><em>sum {a</em>} done_</p>\n"],
   ["*a* \\$x\\$ _b \\$c_\\$ d_", "<p><em>a</em> $x$ <em>b $c</em>$ d_</p>\n"],
   ["*a* \\(x\\) _b \\(c_\\) d_", "<p><em>a</em> <span class=\"chat-math\" data-source=\"x\">\\(x\\)</span> <em>b <span class=\"chat-math\" data-source=\"c_\">\\(c_\\)</span> d</em></p>\n"],
  ] as const;
  const shared = new Marked(chatMathExtension);
  for (const order of [[0, 1, 2, 3], [3, 2, 1, 0]]) for (const k of order) {
   const [md, out] = pairs[k]!;
   expect({ md, html: shared.parse(md, { async: false }) }).toEqual({ md, html: out });
  }
  const oneReply = pairs.map(([md]) => md).join("\n\n");
  expect(html(oneReply)).toBe(pairs.map(([, out]) => out).join(""));
 });

 test("math source is escaped in the HTML", () => {
  expect(html("$a<b>&c$")).toContain("<span class=\"chat-math\" data-source=\"a&#60;b&#62;&#38;c\">$a&#60;b&#62;&#38;c$</span>");
 });

 test("a backslash before ( or [ without its closer stays a Markdown escape", () => {
  expect(html("a \\(b and \\[c")).toBe("<p>a (b and [c</p>\n");
  expect(html("pay \\$5")).toBe("<p>pay $5</p>\n");
 });
});

describe("delimiter scanner fuzz (seeded)", () => {
 // mulberry32: the same 400 inputs every run.
 const random = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
 };
 const next = random(20261212);
 const pick = <T>(items: readonly T[]) => items[Math.floor(next() * items.length)]!;
 const pieces = ["$", "$", "$$", "\\$", "`", "``", "1", "42", "3.50", " ", " ", "\n", "\n\n", "\\(", "\\)", "\\[", "\\]", "\\", "x", "a+b", "\\frac{1}{2}", "HOME", "PATH", "-", "th", "|", "*"];
 const noise = (n: number) => Array.from({ length: n }, () => pick(pieces)).join("");
 const inputs = Array.from({ length: 400 }, () => noise(1 + Math.floor(next() * 30)));

 test("never throws, gives the input back, and math never holds a backtick or crosses a blank line", () => {
  for (const input of inputs) {
   const segments = scanMath(input);
   expect(join(segments)).toBe(input);
   for (const s of segments) if (s.kind === "math") {
    expect(s.raw).not.toContain("`");
    expect(s.raw).not.toMatch(/\n[ \t]*\n/);
    expect(s.tex.trim()).not.toBe("");
   }
  }
 });

 test("a code span placed in random text comes back untouched", () => {
  const plain = pieces.filter(p => !p.includes("`") && p !== "\\");
  for (let n = 0; n < 300; n++) {
   const code = "`" + Array.from({ length: 1 + Math.floor(next() * 8) }, () => pick(plain)).join("").replace(/\n/g, " ") + "`";
   const before = Array.from({ length: Math.floor(next() * 10) }, () => pick(plain)).join("");
   const after = Array.from({ length: Math.floor(next() * 10) }, () => pick(plain)).join("");
   const segments = scanMath(before + code + after);
   expect({ code, segments: segments.filter(s => s.kind === "code").map(s => s.text) }).toEqual({ code, segments: [code] });
   expect(spans(before.replace(/\n/g, " ") + code + after.replace(/\n/g, " ")).join("")).not.toContain(code);
  }
 });

 test("text with no delimiter is one text segment", () => {
  const words = ["costs", "1", "42", " ", "\n", "x", "a+b", "HOME", "-", "|", "(", ")", "[", "]", "{", "}"];
  for (let n = 0; n < 300; n++) {
   const text = Array.from({ length: 1 + Math.floor(next() * 20) }, () => pick(words)).join("");
   expect(scanMath(text)).toEqual([{ kind: "text", text }]);
  }
 });

 test("prices and shell variables in prose never become math", () => {
  const amounts = ["$5", "$10", "$3.50", "$20,000", "$1", "$0.99", "$HOME", "$PATH", "$USER", "$GOPATH", "\\$x", "\\$ y"];
  const lowercase = ["$dir", "$file", "$user_name", "\"$ref\"", "\"$id\":"];
  const glue = [" ", " and ", ", ", " or ", "/", ":", "=", " costs ", "-", "", "\n", " (", ") ", "x"];
  for (let n = 0; n < 400; n++) {
   const text = Array.from({ length: 1 + Math.floor(next() * 8) }, () => pick(glue) + pick([...amounts, ...lowercase])).join("") + pick(glue);
   expect({ text, math: maths(text) }).toEqual({ text, math: [] });
   expect({ text, html: spans(text) }).toEqual({ text, html: [] });
  }
 });

 test("a shell path of braced variables reads as written", () => {
  const names = ["dir", "base", "n", "x_1", "HOME", "file_name", "1", "files[0]", "name%.txt", "x:-y"];
  const tails = ["", "", "_1", "_x", "_v2", "-2", "/", ".", "/bin", "-", ":"];
  const lasts = ["$file", "$ext", "$_tmp", "$x", "$suffix_1", "$HOME", "$1", "${out}"];
  const around = ["", "cp ", "echo ", "(", "see ", "a/"];
  for (let n = 0; n < 400; n++) {
   const path = Array.from({ length: 1 + Math.floor(next() * 4) }, () => "${" + pick(names) + "}" + pick(tails)).join("") + pick(lasts);
   const text = pick(around) + path + pick(["", " now", ".", ")"]);
   expect({ text, segments: scanMath(text) }).toEqual({ text, segments: [{ kind: "text", text }] });
   expect(html(text)).toBe(`<p>${text}</p>\n`);
  }
 });

 test("a formula starting with a brace still closes before anything but a letter, digit or brace", () => {
  const formulas = ["{n}", "{x}_1", "{a+b}^{2}", "{\\bf x}", "{x_i}", "{a \\over b}"];
  for (let n = 0; n < 200; n++) {
   const tex = pick(formulas), text = pick(["", "the ", "("]) + `$${tex}$` + pick(["", " is", ".", ",", ")", "-axis", ":", "\n"]);
   expect({ text, math: maths(text).map(m => m.tex) }).toEqual({ text, math: [tex] });
  }
 });
});

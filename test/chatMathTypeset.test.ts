import { describe, expect, test } from "bun:test";
import { MATH_MAX_SIZE, typesetTeX } from "../src/chatMathTypeset";

const renders = (tex: string, display = false) => { try { typesetTeX(tex, display); return true; } catch { return false; } };

describe("typesetTeX", () => {
 test("ordinary formulas, negative spacing included, typeset", () => {
  const rows = (n: number, row: (k: number) => string) => Array.from({ length: n }, (_, k) => row(k + 1)).join("\\\\");
  for (const tex of [
   "x^2 + \\frac{a}{b}", "\\sqrt{\\frac{a}{b}}", "\\sum_{i=1}^{n} i = \\frac{n(n+1)}{2}", "\\iiint_V f\\,dV", "\\int_0^1 x\\,dx",
   "a \\not= b", "\\mathllap{xyz}a", "x\\!\\!\\!y", "\\overrightarrow{AB}", "\\xrightarrow[under]{over over over}",
   "\\underbrace{a+b+c}_{n}", "\\begin{pmatrix}1&0\\\\0&1\\end{pmatrix}", "\\left(\\frac{\\frac{a}{b}}{c}\\right)",
   "\\begin{aligned}a&=b\\\\c&=d\\end{aligned}", "\\boxed{E=mc^2}", "\\widehat{xyz}", "\\rule{1em}{40em}",
   // KaTeX's italic corrections and integral limits, each a small negative margin, adding up (#1117 review).
   Array.from({ length: 15 }, (_, k) => `P_{${k + 1}}`).join("+"),
   `\\begin{pmatrix}${rows(4, i => [1, 2, 3, 4].map(j => `P_{${i}${j}}`).join("&"))}\\end{pmatrix}`,
   `V_{\\text{total}} = ${Array.from({ length: 10 }, (_, k) => `V_{${k + 1}}`).join("+")}`,
   Array.from({ length: 5 }, () => "\\int_a^b f").join("+"),
   `\\begin{aligned}${rows(5, k => `I_${k} &= \\int_0^1 x^${k}\\,dx`)}\\end{aligned}`,
   // Tall blocks: KaTeX's own heights, not sizes written in TeX.
   `\\begin{aligned}${rows(25, k => `a_{${k}} &= \\frac{${k}}{n+${k}}`)}\\end{aligned}`,
   `\\begin{aligned}${rows(40, k => `x_{${k}} &= ${k}`)}\\end{aligned}`,
   // Out-of-bounds sizes typeset too: CSS keeps what they draw inside the formula's box.
   "\\kern{-30em}\\text{INJECTED}", "\\rule[-40em]{0.1em}{0.1em}", "\\raisebox{-45em}{x}", "\\text{margin:-60em}",
  ]) for (const display of [false, true]) expect([tex, display, renders(tex, display)]).toEqual([tex, display, true]);
 });

 test("sizes written in TeX are capped, since a box grown upwards cannot be clipped", () => {
  for (const tex of ["\\rule{1em}{40em}", "\\raisebox{45em}{x}"]) {
   const heights = [...typesetTeX(tex, false).matchAll(/height:\s*([\d.]+)em/g)].map(m => Number(m[1]));
   // The capped size, plus the height of what a raise lifts (here one glyph, under 1em).
   expect({ tex, tallest: Math.max(...heights) <= MATH_MAX_SIZE + 1 }).toEqual({ tex, tallest: true });
  }
 });

 test("KaTeX's own errors still throw", () => {
  expect(renders("\\frac{a")).toBe(false);
 });
});

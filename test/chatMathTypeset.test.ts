import { describe, expect, test } from "bun:test";
import { typesetTeX } from "../src/chatMathTypeset";

const renders = (tex: string, display = false) => { try { typesetTeX(tex, display); return true; } catch { return false; } };

describe("typesetTeX", () => {
 test("a formula that would draw outside its line keeps its source", () => {
  for (const tex of [
   "a\\kern-1000em b", "\\hspace{-300em}x", "\\mkern-9000mu x", "\\raisebox{-500em}{x}", "\\rule[-400em]{1em}{1em}",
   "\\kern-40em\\kern-40em\\kern-40em x", "\\kern-1em\\kern-1em\\kern-1em x", "\\def\\k{\\kern-200em}a\\k b",
  ]) for (const display of [false, true]) expect([tex, display, renders(tex, display)]).toEqual([tex, display, false]);
 });

 test("ordinary formulas, negative spacing included, still typeset", () => {
  for (const tex of [
   "x^2 + \\frac{a}{b}", "\\sqrt{\\frac{a}{b}}", "\\sum_{i=1}^{n} i = \\frac{n(n+1)}{2}", "\\iiint_V f\\,dV", "\\int_0^1 x\\,dx",
   "a \\not= b", "\\mathllap{xyz}a", "x\\!\\!\\!y", "\\overrightarrow{AB}", "\\xrightarrow[under]{over over over}",
   "\\underbrace{a+b+c}_{n}", "\\begin{pmatrix}1&0\\\\0&1\\end{pmatrix}", "\\left(\\frac{\\frac{a}{b}}{c}\\right)",
   "\\begin{aligned}a&=b\\\\c&=d\\end{aligned}", "\\boxed{E=mc^2}", "\\widehat{xyz}", "\\rule{1em}{40em}",
  ]) for (const display of [false, true]) expect([tex, display, renders(tex, display)]).toEqual([tex, display, true]);
 });

 test("KaTeX's own errors still throw", () => {
  expect(renders("\\frac{a")).toBe(false);
 });
});

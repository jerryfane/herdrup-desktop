import katex from "katex";

// One formula to KaTeX HTML, refused when it would leave its line. chatMathRender.ts puts the
// result in the page; this half has no DOM, so tests run it against the real KaTeX.

/** The largest length, in em, a formula may draw: KaTeX's maxSize caps the sizes written in TeX. */
export const MATH_MAX_SIZE = 50;

/** The most a formula may move its content left, in em. KaTeX's own negative spacing (`\!`,
 *  integrals, `\not`) stays under half an em; maxSize does not cap negative sizes, so
 *  `\kern-1000em` would otherwise pull the formula, and the text after it, out of the reply. */
export const MATH_MAX_NEGATIVE_SPACE = 2;

// Math keeps the reply's ink: colour commands keep their content and drop the colour.
const macros = {
 "\\color": "\\@firstoftwo{}",
 "\\textcolor": "\\@secondoftwo",
 "\\colorbox": "\\@firstoftwo{\\text}",
 "\\fcolorbox": "\\@firstoftwo{\\@firstoftwo{\\text}}",
};

/** Whether KaTeX output `html` draws past the bounds above: any em length in its styles larger
 *  than MATH_MAX_SIZE either way (a `\raisebox` or `\rule` depth, a kern), or negative margins
 *  adding up to more than MATH_MAX_NEGATIVE_SPACE (repeated kerns, each within the first bound). */
export function exceedsMathBounds(html: string): boolean {
 let negative = 0;
 for (const [, property = "", value = ""] of html.matchAll(/([a-z-]+):\s*(-?[\d.]+)em/g)) {
  const em = Number(value);
  if (Math.abs(em) > MATH_MAX_SIZE) return true;
  if (em < 0 && property.startsWith("margin") && (negative -= em) > MATH_MAX_NEGATIVE_SPACE) return true;
 }
 return false;
}

/** `tex` typeset by KaTeX. Throws when KaTeX cannot parse it or it exceeds the bounds above. */
export function typesetTeX(tex: string, display: boolean): string {
 // KaTeX output is built from escaped text: trust off keeps \href, \url, \includegraphics and
 // \html* out, and an unsupported command is drawn in the current colour, not red.
 const html = katex.renderToString(tex, {
  displayMode: display, output: "htmlAndMathml", throwOnError: true, errorColor: "currentColor",
  trust: false, strict: "ignore", maxSize: MATH_MAX_SIZE, maxExpand: 1000, macros: { ...macros },
 });
 if (exceedsMathBounds(html)) throw new Error("formula exceeds its size bounds");
 return html;
}

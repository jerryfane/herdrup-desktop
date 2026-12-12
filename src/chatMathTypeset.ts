import katex from "katex";

// One formula to KaTeX HTML. chatMathRender.ts puts the result in the page; this half has no DOM,
// so tests run it against the real KaTeX.
//
// A formula stays inside its own box by CSS, not by refusing it here (interaction.css, .chat-math):
// each unbreakable piece of inline math clips what it draws to its box, with a height cap, so no
// kern, raise or rule, negative ones included, paints over the text around it or deepens its line
// past the cap, and display math clips to its block. What CSS cannot bound is a box grown upwards
// from the baseline (its line grows with it); the sizes an author writes are capped below for that.

/** The largest length, in em, a size written in TeX may have (`\rule`, `\raisebox`, `\kern`,
 *  `\\[…]`): KaTeX's maxSize, which caps positive sizes. */
export const MATH_MAX_SIZE = 10;

// Math keeps the reply's ink: colour commands keep their content and drop the colour.
const macros = {
 "\\color": "\\@firstoftwo{}",
 "\\textcolor": "\\@secondoftwo",
 "\\colorbox": "\\@firstoftwo{\\text}",
 "\\fcolorbox": "\\@firstoftwo{\\@firstoftwo{\\text}}",
};

/** `tex` typeset by KaTeX. Throws when KaTeX cannot parse it. */
export function typesetTeX(tex: string, display: boolean): string {
 // KaTeX output is built from escaped text: trust off keeps \href, \url, \includegraphics and
 // \html* out, and an unsupported command is drawn in the current colour, not red.
 return katex.renderToString(tex, {
  displayMode: display, output: "htmlAndMathml", throwOnError: true, errorColor: "currentColor",
  trust: false, strict: "ignore", maxSize: MATH_MAX_SIZE, maxExpand: 1000, macros: { ...macros },
 });
}

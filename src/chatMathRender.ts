import katex from "katex";
import "katex/dist/katex.min.css";
// Copying a selection that holds typeset math puts its TeX on the clipboard, `$…$` inline and
// `$$…$$` display, read from the MathML annotation KaTeX writes beside the HTML.
import "katex/contrib/copy-tex";
import { texOf } from "./chatMath";

// KaTeX for chat math (chatMath.ts finds it). Loaded on demand by chatMarkdown.ts, so a session
// with no math never fetches it or its fonts. The fonts are bundled files (scripts/katexFonts.ts).

// Math keeps the reply's ink: colour commands keep their content and drop the colour.
const macros = {
 "\\color": "\\@firstoftwo{}",
 "\\textcolor": "\\@secondoftwo",
 "\\colorbox": "\\@firstoftwo{\\text}",
 "\\fcolorbox": "\\@firstoftwo{\\@firstoftwo{\\text}}",
};

/** Typesets each math element of `root` not yet typeset. One KaTeX cannot parse keeps its source. */
export function typesetMath(root: ParentNode): void {
 for (const node of root.querySelectorAll<HTMLElement>(".chat-math:not(.chat-math-typeset, .chat-math-source)")) {
  const { tex, display } = texOf(node.textContent ?? "");
  try {
   // KaTeX output is built from escaped text: trust off keeps \href, \url, \includegraphics and
   // \html* out, and an unsupported command is drawn in the current colour, not red.
   node.innerHTML = katex.renderToString(tex, {
    displayMode: display, output: "htmlAndMathml", throwOnError: true, errorColor: "currentColor",
    trust: false, strict: "ignore", maxSize: 50, maxExpand: 1000, macros: { ...macros },
   });
   node.classList.add("chat-math-typeset");
  } catch {
   node.classList.add("chat-math-source");
   node.title = "Formula could not be rendered; source is shown.";
  }
 }
}

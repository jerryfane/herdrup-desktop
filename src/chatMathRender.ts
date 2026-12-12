import "katex/dist/katex.min.css";
// Copying a selection that holds typeset math puts its TeX on the clipboard, `$…$` inline and
// `$$…$$` display, read from the MathML annotation KaTeX writes beside the HTML.
import "katex/contrib/copy-tex";
import { typesetTeX } from "./chatMathTypeset";

// KaTeX for chat math (chatMath.ts finds it). Loaded on demand by chatMarkdown.ts, so a session
// with no math never fetches it or its fonts. The fonts are bundled files (scripts/katexFonts.ts).

/** Typesets each math element of `root` not yet typeset. One KaTeX cannot parse, or one drawn out
 *  of bounds, keeps its source. */
export function typesetMath(root: ParentNode): void {
 for (const node of root.querySelectorAll<HTMLElement>(".chat-math[data-tex]:not(.chat-math-typeset, .chat-math-source)")) {
  try {
   node.innerHTML = typesetTeX(node.getAttribute("data-tex") ?? "", node.classList.contains("chat-math-display"));
   node.classList.add("chat-math-typeset");
  } catch {
   node.classList.add("chat-math-source");
   node.title = "Formula could not be rendered; source is shown.";
  }
 }
}

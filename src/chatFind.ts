// Find in a chat (interaction.ts updateFind): the text of a transcript row that Find searches.

/** Not searched: a running reply's step list, and the MathML copy KaTeX writes beside each typeset
 *  formula. That copy is clipped out of view (the glyphs beside it are what shows; copy-tex and
 *  screen readers read it), so searching it counted matches nobody could see. The dots that end a
 *  folded message's text: its hidden rest follows them, and a phrase may run across. */
const UNSEARCHED = ".chat-running-steps, .katex-mathml, .chat-agent-dots";

/** A text node of the row and where its text sits in the row's searched text. */
type FindTextNode = { node: Text; start: number; end: number };

/** Opens what hides a match (its marks): the folded message it ends in, and every fold around it.
 *  False when the message drew its text anew, so the matches must be marked again. */
export function openToMatch(marks: HTMLElement[], transcript: HTMLElement): boolean {
 const rest = marks.at(-1)!.closest<HTMLElement>(".chat-agent-rest");
 if (rest?.hidden) rest.dispatchEvent(new Event("beforematch", { bubbles: true }));
 if (!marks[0]!.isConnected) return false;
 for (let around = marks[0]!.parentElement; around && around !== transcript; around = around.parentElement) if (around instanceof HTMLDetailsElement) around.open = true;
 return true;
}

/** The row's searched text, in document order, and the text nodes holding it. */
export function findText(row: Node): { text: string; nodes: FindTextNode[] } {
 const nodes: FindTextNode[] = [];
 let text = "";
 const walk = (parent: Node) => {
  for (const node of parent.childNodes) {
   if (node.nodeType === 3) { const start = text.length; text += (node as Text).data; nodes.push({ node: node as Text, start, end: text.length }); }
   else if (node.nodeType === 1 && !(node as Element).matches(UNSEARCHED)) walk(node);
  }
 };
 walk(row);
 return { text, nodes };
}

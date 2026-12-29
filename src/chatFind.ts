// Find in a chat (interaction.ts updateFind): the text of a transcript row that Find searches.

/** Not searched: a running reply's step list, and the MathML copy KaTeX writes beside each typeset
 *  formula. That copy is clipped out of view (the glyphs beside it are what shows; copy-tex and
 *  screen readers read it), so searching it counted matches nobody could see. A folded
 *  message's short text: the whole one follows it, hidden (agentMessages.ts). */
const UNSEARCHED = ".chat-running-steps, .katex-mathml, .chat-agent-preview";

/** A text node of the row and where its text sits in the row's searched text. */
type FindTextNode = { node: Text; start: number; end: number };

/** Opens what hides a match: every fold around it, and text its owner keeps hidden, which the
 *  owner shows when told as a browser's own search tells it ("beforematch"). */
export function openToMatch(match: HTMLElement, transcript: HTMLElement) {
 match.closest<HTMLElement>("[hidden]")?.dispatchEvent(new Event("beforematch", { bubbles: true }));
 for (let around = match.parentElement; around && around !== transcript; around = around.parentElement) if (around instanceof HTMLDetailsElement) around.open = true;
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

// Find in a chat (interaction.ts updateFind): the text of a transcript row that Find searches.

/** Not searched: a running reply's step list, and the MathML copy KaTeX writes beside each typeset
 *  formula. That copy is clipped out of view (the glyphs beside it are what shows; copy-tex and
 *  screen readers read it), so searching it counted matches nobody could see. A folded
 *  message's short text: the whole one follows it, hidden (agentMessages.ts). */
const UNSEARCHED = ".chat-running-steps, .katex-mathml, .chat-agent-preview";

/** A text node of the row and where its text sits in the row's searched text. */
type FindTextNode = { node: Text; start: number; end: number };

/** Opens what hides a match (its marks) and gives the mark to go to: every fold around it, and
 *  text its owner keeps hidden, which the owner shows when told as a browser's own search tells it
 *  ("beforematch"). A match that a folded message's short text shows as well stays folded. */
export function openToMatch(marks: HTMLElement[], transcript: HTMLElement): HTMLElement {
 const shown = marks.find(mark => !mark.closest("[hidden]")), match = shown ?? marks[0]!;
 if (!shown) match.closest<HTMLElement>("[hidden]")!.dispatchEvent(new Event("beforematch", { bubbles: true }));
 for (let around = match.parentElement; around && around !== transcript; around = around.parentElement) if (around instanceof HTMLDetailsElement) around.open = true;
 return match;
}

/** Marks a row's matches and gives the marks of each, in order. A folded message's short text is
 *  marked too: it is the start of the whole one, so its matches are the first of that one's. */
export function markMatches(row: Element, pattern: RegExp): HTMLElement[][] {
 const matches = markText(row, pattern);
 for (const preview of row.querySelectorAll(".chat-agent-preview")) {
  const inside = matches.filter(marks => preview.parentElement!.contains(marks[0]!));
  markText(preview, pattern).forEach((marks, index) => inside[index]?.push(...marks));
 }
 return matches;
}

function markText(root: Element, pattern: RegExp): HTMLElement[][] {
 const { text, nodes } = findText(root);
 const hits = [...text.matchAll(pattern)].map(hit => ({ start: hit.index!, end: hit.index! + hit[0].length, marks: [] as HTMLElement[] }));
 for (const part of nodes) {
  const matches = hits.filter(hit => hit.start < part.end && hit.end > part.start);
  if (!matches.length) continue;
  const fragment = document.createDocumentFragment(); let at = 0;
  for (const hit of matches) {
   const start = Math.max(0, hit.start - part.start), end = Math.min(part.node.length, hit.end - part.start);
   fragment.append(document.createTextNode(part.node.data.slice(at, start)));
   const mark = document.createElement("mark"); mark.className = "pane-find-hit"; mark.textContent = part.node.data.slice(start, end);
   fragment.append(mark); hit.marks.push(mark); at = end;
  }
  fragment.append(document.createTextNode(part.node.data.slice(at))); part.node.replaceWith(fragment);
 }
 return hits.map(hit => hit.marks);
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

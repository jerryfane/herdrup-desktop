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

/** What Find looks for: `query` as typed, a space also where the text breaks a line. */
export const findPattern = (query: string) => new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+"), "giu");

/** A match in a row's searched text and its marks. */
type FindHit = { start: number; end: number; marks: HTMLElement[] };

/** Marks a row's matches and gives the marks of each, in order. One that a folded message's short
 *  text shows as well is marked there too. */
export function markMatches(row: Element, pattern: RegExp): HTMLElement[][] {
 const { text, nodes } = findText(row);
 const hits = [...text.matchAll(pattern)].map((hit): FindHit => ({ start: hit.index!, end: hit.index! + hit[0].length, marks: [] }));
 if (!hits.length) return [];
 const previews = [...row.querySelectorAll(".chat-agent-preview")].map(preview => {
  const whole = nodes.filter(part => preview.parentElement!.contains(part.node)), short = findText(preview);
  const shown = whole.length ? shownInShort(text, short.text, whole[0]!.start, whole.at(-1)!.end, hits) : [];
  return { nodes: short.nodes, shown };
 });
 markText(nodes, hits);
 for (const preview of previews) markText(preview.nodes, preview.shown);
 return hits.map(hit => hit.marks);
}

/** Where a folded message's `short` text shows the matches of its whole one (`text` from `from` to
 *  `to`). The short text is the start of the message as written: it has marks the whole one is
 *  drawn without (a link's address, a list's dashes) and other spaces. So the two are read side by
 *  side, passing over what only the short one has. */
export function shownInShort(text: string, short: string, from: number, to: number, hits: readonly FindHit[]): FindHit[] {
 const inside = hits.filter(hit => hit.start < to && hit.end > from);
 if (!inside.length) return [];
 const space = /\s/, at = new Map<number, number>();
 for (let i = from, s = 0; s < short.length; s++) {
  if (space.test(short[s]!)) continue;
  while (i < to && space.test(text[i]!)) i++;
  if (i < to && text[i] === short[s]) at.set(i++, s);
 }
 const words = (part: string) => part.replace(/\s+/g, "");
 return inside.flatMap(hit => {
  let first = hit.start, last = hit.end - 1;
  while (first < last && space.test(text[first]!)) first++;
  while (last > first && space.test(text[last]!)) last--;
  const start = at.get(first), end = at.get(last);
  // The marks go to the match itself: the two texts show one match.
  return start !== undefined && end !== undefined && words(short.slice(start, end + 1)) === words(text.slice(first, last + 1))
   ? [{ start, end: end + 1, marks: hit.marks }] : [];
 });
}

function markText(nodes: readonly FindTextNode[], hits: readonly FindHit[]) {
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

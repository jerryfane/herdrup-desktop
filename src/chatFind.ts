// Find in a chat (interaction.ts updateFind): the text of a transcript row that Find searches, and
// the short text a folded message shows of it.

/** Not searched: a running reply's step list, and the MathML copy KaTeX writes beside each typeset
 *  formula. That copy is clipped out of view (the glyphs beside it are what shows; copy-tex and
 *  screen readers read it), so searching it counted matches nobody could see. A folded
 *  message's short text: the whole one follows it, hidden (agentMessages.ts); so for a helper's
 *  last message, and the word for its state is only for screen readers (helperTeam.ts). A drawing: its text
 *  holds a style sheet, and a word marked in it is no longer drawn. */
const UNSEARCHED = ".chat-running-steps, .katex-mathml, .chat-agent-preview, .chat-team-last, .chat-team-state, svg";

/** What is drawn from a source, a formula or a diagram, and the attributes that keep it. */
const DRAWN = ".chat-math, .chat-diagram", SOURCES = ["data-tex", "data-source"];

/** Labels around a message's text that a folded one leaves out: buttons, a code block's language. */
const LABELS = "button, .gcode-head";

/** Elements that go on in the same line of text. Any other starts a line of its own. */
const INLINE = /^(a|abbr|b|cite|code|del|em|i|ins|kbd|mark|q|s|samp|small|span|strong|sub|sup|u|var)$/i;

/** A text node of the row and where its text sits in the row's searched text. `before` is what a
 *  reader sees before it that is no text: a new line (a space) or a list item's mark.
 *  `short` is what a folded message says in its place, where that is not its text. */
type FindTextNode = { start: number; end: number; before: string } & ({ node: Text; short?: string } | { node: null; short: string });

/** A folded text ends near FOLD_AT, about two lines; a text only a little longer shows whole. */
const FOLD_AT = 120, FOLD_SLACK = 40;

/** The text a folded message shows of its drawn text: the start of it as one paragraph, cut
 *  between words. `at` says where each character sits in the drawn message's searched text, -1 for
 *  one that only stands here. */
export function foldedStart(whole: Node): { text: string; folded: boolean; at: number[] } {
 let text = "", between = "";
 const at: number[] = [];
 const add = (part: string, from: number) => { text += part; for (let i = 0; i < part.length; i++) at.push(from < 0 ? -1 : from + i); };
 for (const part of findText(whole).nodes) {
  if (part.before.trim()) between = `${between.trimEnd()} ${part.before.trimStart()}`; else between ||= part.before;
  const says = part.node ? part.short ?? part.node.data : part.short;
  for (let i = 0; i < says.length; i++) {
   const char = says[i]!;
   if (/\s/.test(char)) { between ||= " "; continue; }
   add(text ? between : between.trimStart(), -1); between = "";
   add(char, part.short === undefined ? part.start + i : -1);
   if (text.length <= FOLD_AT + FOLD_SLACK) continue;
   const space = text.lastIndexOf(" ", FOLD_AT);
   const start = text.slice(0, space > FOLD_AT / 2 ? space : FOLD_AT).replace(/[\s,;:.–-]+$/, "");
   return { text: `${start}…`, folded: true, at: at.slice(0, start.length) };
  }
 }
 return { text, folded: false, at };
}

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
  const whole = preview.nextElementSibling!, from = nodes.find(part => whole.contains(part.node))?.start ?? 0, short = findText(preview);
  return { nodes: short.nodes, shown: shownInShort(text, short.text, foldedStart(whole), from, hits) };
 });
 markText(nodes, hits);
 for (const preview of previews) markText(preview.nodes, preview.shown);
 // A match without a mark is only the space between two blocks.
 return hits.map(hit => hit.marks).filter(marks => marks.length);
}

/** Where a folded message's `short` text shows the row's matches. `start` is the text it was made
 *  of, `from` where that message starts in the row's `text`. None when the message was drawn anew
 *  since and its short text says something else. */
export function shownInShort(text: string, short: string, start: ReturnType<typeof foldedStart>, from: number, hits: readonly FindHit[]): FindHit[] {
 if (short !== start.text) return [];
 const places = new Map<number, number>();
 start.at.forEach((at, place) => { if (at >= 0) places.set(from + at, place); });
 return hits.flatMap(hit => {
  let first = hit.start, last = hit.end - 1;
  while (first < last && /\s/.test(text[first]!)) first++;
  while (last > first && /\s/.test(text[last]!)) last--;
  const start = places.get(first), end = places.get(last);
  // The marks go to the match itself: the two texts show one match.
  return start !== undefined && end !== undefined ? [{ start, end: end + 1, marks: hit.marks }] : [];
 });
}

const isBlock = (node: Node | null) => node?.nodeType === 1 && !INLINE.test((node as Element).tagName);

/** Space that only stands between two blocks, such as a table's cells. A mark in it takes a place of
 *  its own there: a cell in a table's row, a line between a list's items. */
export const betweenBlocks = (text: Text) => !text.data.trim() && (isBlock(text.previousSibling) || isBlock(text.nextSibling));

function markText(nodes: readonly FindTextNode[], hits: readonly FindHit[]) {
 for (const part of nodes) {
  if (!part.node || betweenBlocks(part.node)) continue;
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
 let text = "", before = "";
 const walk = (parent: Node, label: boolean) => {
  let item = 0;
  for (const node of parent.childNodes) {
   if (node.nodeType === 3) {
    const start = text.length; text += (node as Text).data;
    nodes.push({ node: node as Text, start, end: text.length, before, short: label ? "" : undefined }); before = "";
   } else if (node.nodeType === 1 && !(node as Element).matches(UNSEARCHED)) {
    const element = node as Element, tag = element.tagName, line = !INLINE.test(tag);
    if (/^li$/i.test(tag)) before = /^ol$/i.test((parent as Element).tagName) ? `${(parent as HTMLOListElement).start + item++}. ` : "- ";
    else if (line) before ||= " ";
    const from = nodes.length, start = text.length, lead = before;
    walk(element, label || element.matches(LABELS));
    // What is drawn from a source says it, in one piece: a formula's glyphs are placed by CSS and read
    // in another order, and a drawing may hold no text at all.
    const source = element.matches(DRAWN) ? SOURCES.map(name => element.getAttribute(name)).find(one => one !== null) : undefined;
    if (source !== undefined) {
     for (const part of nodes.slice(from)) { part.before = ""; part.short = ""; }
     nodes.splice(from, 0, { node: null, start, end: start, before: lead, short: source });
     before = "";
    }
    if (line) before ||= " ";
   }
  }
 };
 walk(row, false);
 return { text, nodes };
}

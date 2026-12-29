// The rows under a conversation (ChatView.sessionFooter): the working dots, the recap of the last
// finished turn and the model line. The agent's chat (interaction.ts, its Inbox) and a topic's
// (topicsView.ts TopicChat) each keep one ChatTail, so both draw the same rows from their own
// page; each row is one element kept attached while unchanged, so the dots' animation never
// restarts on a poll.
import { inlineMarkdown } from "./chatMarkdown";
import { modelLine, type TranscriptModel, type TranscriptRecap } from "./interactionModel";
import { motionMode, SPEC } from "./motion";

function el(tag: string, cls: string, text?: string): HTMLElement {
 const node = document.createElement(tag); node.className = cls; if (text !== undefined) node.textContent = text; return node;
}

export function workingDots(compact = false): HTMLElement {
 const dots = el("span", compact ? "chat-working-dots compact" : "chat-working-dots");
 dots.setAttribute("aria-hidden", "true");
 for (let i = 0; i < 3; i++) dots.append(el("span", "chat-working-dot"));
 return dots;
}

export class ChatTail {
 private workingRow: HTMLElement | null = null;
 private workingDotsNode: HTMLElement | null = null;
 private workingTextNode: HTMLElement | null = null;
 private recapRow: HTMLElement | null = null;
 private modelRow: HTMLElement | null = null;

 /** ChatWorkingDots (ChatWorkingDots.swift) with what the agent does now; null when it doesn't
  *  work (the caller's rule: the Inbox's board status, a topic's state). The 3 pulsing dots are
  *  created once and kept attached across intent changes so their animation phase never restarts. */
 working(working: boolean, intent: string): HTMLElement | null {
  if (!working) return null;
  const row = this.workingRow ??= el("div", "chat-working");
  const dots = this.workingDotsNode ??= workingDots();
  const text = this.workingTextNode ??= el("span", "chat-working-text", intent || "Working");
  if (!row.firstChild) {
   row.replaceChildren(dots, text);
   row.setAttribute("role", "status");
  }
  if (row.dataset.intent !== intent) {
   const hadIntent = row.dataset.intent !== undefined;
   row.dataset.intent = intent;
   const label = intent || "Working";
   if (text.textContent !== label) {
    text.textContent = label;
    if (hadIntent && motionMode() !== "still") {
     text.animate?.([{ opacity: 0.35 }, { opacity: 1 }], { duration: SPEC.receipt.duration, easing: "ease-out" });
    }
   }
   row.setAttribute("aria-label", intent && intent !== "Working" ? `Working: ${intent}` : "Working");
  }
  return row;
 }

 /** ChatView.recapDivider: omp's recap of its last finished turn under a hairline, shown once the
  *  agent is done (the caller says) and the page has one. Rebuilt only when the recap changes. */
 recap(recap: TranscriptRecap | null | undefined, done: boolean): HTMLElement | null {
  if (!recap?.text || !done) return null;
  const row = this.recapRow ??= el("div", "chat-recap");
  const key = recap.turn_id + "\n" + recap.text;
  if (row.dataset.recap !== key) {
   row.dataset.recap = key;
   const text = inlineMarkdown(recap.text); text.className = "chat-recap-text";
   const rule = el("div", "chat-recap-rule"); rule.setAttribute("aria-hidden", "true");
   row.replaceChildren(rule, text);
  }
  return row;
 }

 /** ChatView.sessionFooter's model line: the harness, model and effort (ChatView.swift
  *  chat-model), null when the page names none. */
 model(model: TranscriptModel | null | undefined, fallbackHarness?: string | null): HTMLElement | null {
  if (!model?.id) return null;
  const { label, accessibilityLabel } = modelLine(model, fallbackHarness);
  const line = this.modelRow ??= el("div", "chat-model");
  if (line.textContent !== label) line.textContent = label;
  line.setAttribute("aria-label", accessibilityLabel);
  return line;
 }

 /** Whether the working dots and the recap are on the page now. */
 shows(): { working: boolean; recap: boolean } {
  return { working: !!this.workingRow?.isConnected, recap: !!this.recapRow?.isConnected };
 }
}

/** A transcript row's disclosures the chat opens again after a draw, itself first when it is one,
 *  each with the key it is remembered by: its own id, else its place among those without one in
 *  the part it belongs to (the nearest `data-id` or `data-part` around it, unique in the chat),
 *  so it stays the same when something joins the row or the part moves to another row. One marked
 *  `data-self-kept` remembers itself and is not among them. */
export function disclosures(node: HTMLElement, rowID: string): [key: string, disclosure: HTMLDetailsElement][] {
 const inner = [...node.querySelectorAll<HTMLDetailsElement>("details")].filter(d => d.dataset.selfKept === undefined);
 const places = new Map<string, number>();
 return (node instanceof HTMLDetailsElement ? [node, ...inner] : inner).map(d => {
  if (d.dataset.id !== undefined) return [d.dataset.id, d];
  let around = d === node ? null : d.parentElement;
  while (around && around !== node && around.dataset.id === undefined && around.dataset.part === undefined) around = around.parentElement;
  const part = (around && around !== node ? around.dataset.id ?? around.dataset.part : undefined) ?? rowID;
  const place = places.get(part) ?? 0;
  places.set(part, place + 1);
  return [`${part}#${place}`, d];
 });
}
/** The keys of the disclosures open in the rows a transcript shows now. */
export function openDisclosures(container: HTMLElement): Set<string> {
 const open = new Set<string>();
 for (const [id, row] of drawnRows(container)) for (const [key, d] of disclosures(row, id)) if (d.open) open.add(key);
 return open;
}
/** The rows a transcript shows now, by their id. */
export function drawnRows(container: HTMLElement): Map<string, HTMLElement> {
 const rows = new Map<string, HTMLElement>();
 for (const node of container.children) if (node instanceof HTMLElement && node.dataset.id) rows.set(node.dataset.id, node);
 return rows;
}

/** Makes container hold exactly nodes, in order, without detaching the ones it already holds:
 *  detaching a row loses its keyboard focus and restarts its animation, and a press on it its
 *  click. `pinned`, one of nodes, isn't moved at all where container holds it already (a moved
 *  field loses its IME composition): the others are placed around it. */
export function placeRows(container: HTMLElement, nodes: readonly Node[], pinned: Node | null = null) {
 const retained = new Set<Node>(nodes);
 for (let child = container.firstChild; child;) {
  const next = child.nextSibling;
  if (!retained.has(child)) child.remove();
  child = next;
 }
 const pin = pinned?.parentNode === container ? pinned : null;
 let next = container.firstChild;
 for (const node of nodes) {
  if (node === next) next = next.nextSibling;
  // What stands between here and the pin comes later in nodes: it moves after the pin then.
  else if (node === pin) next = pin.nextSibling;
  else container.insertBefore(node, next);
 }
}

// What just arrived in a chat, drawn as it arrives (owner 2026-12-29): agents' messages rise from
// their sender's side as the reader's own bubble does from the other, an answer comes in block by
// block, text added to an answer fades in word by word. Only what is new at the end moves: opening
// a chat, paging back or a redraw never does. Reduce Motion keeps a plain fade.
import { cubicBezier, motionMode, motionSeconds, SPEC } from "./motion";

/** At most this many pieces come in one after the other; a longer batch comes in at once. */
const STAGGERED = 6;
/** Words that fade in on their own; the rest of a long addition fades with the last. */
const WORDS = 90;

/** Whether the chat moves at all now (not under Reduce Motion, in captures or before the styles). */
export const chatMoves = (): boolean => motionMode() === "full" && motionSeconds("glide") > 0;

/** The glide that takes a chat at its end along with what arrives, as sending a prompt does. */
export const arrivalGlide = () => ({ seconds: SPEC.bubble.duration / 1000, curve: cubicBezier(...SPEC.bubble.bezier) });

/** Whether a chat stands where the reader took it: neither where the app last put it nor, once
 *  its content or view shrank under that, at the end the browser then moved it to. */
export const movedByReader = (box: HTMLElement, put: number): boolean =>
 Math.abs(box.scrollTop - Math.min(put, Math.max(0, box.scrollHeight - box.clientHeight))) > 1;

/** Glides a chat to its end and says whether it landed. The end is read every frame, so what
 *  arrives meanwhile extends the glide; `left` (the reader scrolled, however they did it) ends it
 *  where they are. `frame` gets the running frame's id, 0 once it is over. */
export function glideToEnd(box: HTMLElement, { seconds, curve }: { seconds: number; curve: (x: number) => number },
 on: { left(): boolean; write(top: number): void; frame(id: number): void; over(landed: boolean): void }) {
 const from = box.scrollTop, start = performance.now();
 const step = (now: number) => {
  if (on.left()) { on.frame(0); on.over(false); return; }
  const progress = Math.min(1, (now - start) / (seconds * 1000));
  on.write(from + (box.scrollHeight - box.clientHeight - from) * curve(progress));
  if (progress < 1) on.frame(requestAnimationFrame(step)); else { on.frame(0); on.over(true); }
 };
 on.frame(requestAnimationFrame(step));
}

/** The rows of `rows` that came in after the last one that stood before. None when no row stood:
 *  a chat just opened, or its window replaced. */
export function arrivedRows(before: ReadonlyMap<string, unknown>, rows: readonly HTMLElement[]): HTMLElement[] {
 const last = rows.findLastIndex(row => before.has(row.dataset.id ?? ""));
 return last < 0 ? [] : rows.slice(last + 1);
}

function enter(node: HTMLElement, from: Keyframe, order: number) {
 if (motionMode() === "reduced") { node.animate?.([{ opacity: 0 }, { opacity: 1 }], { duration: SPEC.fade.duration }); return; }
 node.animate?.([{ opacity: 0, ...from }, { opacity: 1, transform: "none" }],
  { duration: SPEC.arrive.duration, easing: SPEC.arrive.ease, delay: Math.min(order, STAGGERED) * SPEC.arrive.stagger, fill: "backwards" });
}

/** An agent's message: its picture pops, its bubble grows from the corner next to it. A bubble
 *  joining a line that stood comes alone. */
export function enterMessage(line: HTMLElement, order = 0) {
 if (motionMode() === "still") return;
 for (const part of line.classList.contains("chat-agent-bubble") || line.classList.contains("chat-fold") ? [line] : line.children) {
  if (!(part instanceof HTMLElement)) continue;
  enter(part, { transform: part.classList.contains("chat-agent-face") ? "scale(0.5)" : "translateY(12px) scale(0.96)" }, order);
 }
}

/** Takes a bubble from one size to another; what is past its edge meanwhile is cut off. Returns
 *  what ends it early, leaving the bubble the size it has by itself. */
export function resizeBubble(box: HTMLElement, from: DOMRect, to: DOMRect, over?: () => void): () => void {
 const { duration, ease } = to.height >= from.height ? SPEC.unfold : SPEC.fold;
 const size = (rect: DOMRect) => ({ width: `${rect.width}px`, height: `${rect.height}px` });
 const move = box.animate([size(from), size(to)], { duration, easing: ease });
 box.style.overflow = "hidden";
 move.onfinish = () => { box.style.overflow = ""; over?.(); };
 return () => { move.onfinish = null; move.cancel(); box.style.overflow = ""; };
}
/** Fades in what a bubble shows once it has its new size. */
export function fadeIn(node: HTMLElement) {
 if (motionMode() !== "still") node.animate?.([{ opacity: 0 }, { opacity: 1 }], { duration: SPEC.fade.duration });
}

/** Rows that just came in, one after the other. A prompt has its own motion (sending). */
export function enterRows(rows: readonly HTMLElement[]) {
 if (motionMode() === "still") return;
 let order = 0;
 for (const row of rows) {
  if (row.classList.contains("user")) continue;
  if (row.classList.contains("chat-agents")) {
   for (const line of row.children) if (line instanceof HTMLElement) enterMessage(line, order++);
   continue;
  }
  const blocks = row.classList.contains("reply") ? row.querySelector<HTMLElement>(".chat-markdown") : null;
  for (const part of blocks ? blocks.children : [row]) if (part instanceof HTMLElement) enter(part, { transform: "translateY(10px)" }, order++);
 }
}

/** Fades in what `now` says beyond `was`, an earlier drawing of the same answer. */
export function enterAddedText(was: HTMLElement, now: HTMLElement) {
 if (!chatMoves()) return;
 const text = now.querySelector<HTMLElement>(".chat-markdown"), before = was.querySelector(".chat-markdown")?.textContent ?? "";
 const after = text?.textContent ?? "";
 if (!text || !before || after.length <= before.length) return;
 // Markdown still being written changes its last marks as it closes them; a text changed earlier
 // than that was edited, not added to.
 let same = 0;
 while (same < before.length && before[same] === after[same]) same++;
 if (before.length - same > 24) return;
 const added: HTMLElement[] = [];
 let at = 0;
 const walk = (node: Node) => {
  for (const child of [...node.childNodes]) {
   if (child.nodeType !== Node.TEXT_NODE) { walk(child); continue; }
   const value = child.textContent ?? "", start = at;
   at += value.length;
   if (at <= same || !value.trim()) continue;
   const cut = Math.max(0, same - start);
   const words = value.slice(cut).match(/\s*\S+\s*$|\s*\S+/g) ?? [], room = WORDS - added.length;
   const pieces = words.length <= room ? words : [...words.slice(0, Math.max(0, room - 1)), words.slice(Math.max(0, room - 1)).join("")];
   const spans = pieces.map(piece => { const span = document.createElement("span"); span.textContent = piece; return span; });
   (child as ChildNode).replaceWith(...(cut ? [value.slice(0, cut)] : []), ...spans);
   added.push(...spans);
  }
 };
 walk(text);
 const step = Math.min(18, 480 / Math.max(1, added.length));
 const fades = added.map((span, i) => span.animate([{ opacity: 0 }, { opacity: 1 }], { duration: SPEC.arrive.duration, delay: i * step, easing: "ease-out", fill: "backwards" }));
 // Plain text again afterwards: Find and a selection read it unbroken.
 void Promise.allSettled(fades.map(fade => fade.finished)).then(() => {
  const parents = new Set(added.map(span => span.parentNode));
  for (const span of added) span.replaceWith(...span.childNodes);
  for (const parent of parents) parent?.normalize();
 });
}

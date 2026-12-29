// Agent messages in a chat (owner 2026-12-29, design A1): what other agents wrote to this one as
// bubbles, this agent's own answer smaller and set in under the message it answers, and updates
// that need no answer folded into one line. The model turns groupTranscript's rows into these; the
// view draws them. The iPhone app draws the same rows.
import { MASCOTS } from "./avatars";
import { chatMoves, enterMessage, fadeIn, resizeBubble } from "./chatMotion";
import { placeRows } from "./chatTail";
import { gitmootErrorReason, parseGitmootNote, UNKNOWN_SENDER, type ParsedGitmootNote } from "./gitmootNote";
import type { AgentRow, ChatRow, Entry, Exchange, IncomingMessage, SentRow } from "./interactionModel";
import type { GitmootMessage } from "./mygo";

/** A folded text ends near FOLD_AT, about two lines; a text only a little longer shows whole. */
const FOLD_AT = 120, FOLD_SLACK = 40;

/** What Gitmoot's marks at the start of a message say, in words. */
const MARKS: Record<string, string> = {
 "directive": "New task", "directive-ack": "Accepted the task", "directive-delivered": "Got the task", "directive-done": "Finished the task",
 "directive-cancel": "Cancelled the task", "directive-exhausted": "The task was not picked up", "escalate": "Needs a decision", "escalate-resolved": "Decision made",
};
/** The marks that ask for something: never a quiet update, even without a text. */
const ASKS = new Set([MARKS["directive"], MARKS["escalate"]]);
/** A message's text without the mark Gitmoot starts it with ("[org:directive-ack id=7 by=isim]"),
 *  and that mark in words. */
export function withoutMark(text: string): { mark?: string; text: string } {
 const found = /^\s*\[org:([a-z-]+)(?:\s+\w+=[^\s\]]*)*\s*\]\s*/.exec(text);
 if (!found) return { text };
 const mark = MARKS[found[1]!];
 return { ...(mark ? { mark } : {}), text: text.slice(found[0].length) };
}

const parsedNotes = new WeakMap<Entry, IncomingMessage[]>();
function parsedText(excerpt: string): { text?: string; truncated: boolean } {
 // Gitmoot cuts a preview with "…" and puts a dot after each one: that dot goes, the author's own
 // "..." stays.
 const joined = excerpt.replace(/(^|[^.])(\.|\.{3}|[!?…])\.$/, "$1$2"), truncated = joined.endsWith("…");
 // The preview is cut by length: the word it broke off goes too.
 const text = truncated ? joined.replace(/\s+\S*…$/, "…") : joined;
 return { ...(text ? { text } : {}), truncated };
}
function noteText(entry: Entry, note: ParsedGitmootNote): string | undefined {
 return entry.body?.trim() || note.excerpt || undefined;
}
export function incomingMessages(entry: Entry): IncomingMessage[] {
 const known = parsedNotes.get(entry);
 if (known) return known;
 const note = parseGitmootNote(entry);
 const messages = note.parsed
  ? note.messages.map(m => {
   const parsed = parsedText(m.excerpt), said = withoutMark(parsed.text ?? "");
   const update = !said.text && !ASKS.has(said.mark) ? said.mark : undefined;
   return { id: m.id, ...(m.from ? { from: m.from } : {}), ...parsed, quiet: !!update || /no answer needed|^notification$/i.test(m.kind), ...(update ? { update } : {}) };
  })
  : [{ id: "", from: note.senders, text: noteText(entry, note), truncated: false, quiet: false }];
 parsedNotes.set(entry, messages);
 return messages;
}

const isAgentNote = (row: ChatRow): row is Extract<ChatRow, { kind: "entry" }> =>
 row.kind === "entry" && row.entry.kind === "note" && row.entry.source === "gitmoot";

/** groupTranscript's rows with agent messages told apart: an answer goes to the note holding the
 *  message it answers, any other message the agent sent gets a row after the work that sent it,
 *  and neighbouring messages that need no answer (and got none) share one quiet row. */
export function agentMessageRows(rows: readonly ChatRow[]): ChatRow[] {
 // The latest note so far that names a message: an answer stands once, in the note before it.
 const noteOf = new Map<string, string>();
 const answers = new Map<string, SentRow["items"]>();
 const place = (rowID: string, messageID: string) => `${rowID}\0${messageID}`;
 const out: ChatRow[] = [];
 for (const row of rows) {
  if (isAgentNote(row)) for (const m of incomingMessages(row.entry)) if (m.id) noteOf.set(m.id, row.id);
  out.push(row);
  if (row.kind !== "work") continue;
  const free: SentRow["items"] = [];
  let first = "";
  for (const step of row.steps) for (const sent of step.messages_sent ?? []) {
   const item = { ...sent, ts_ms: step.ts_ms };
   const answered = sent.reply_to ? noteOf.get(sent.reply_to) : undefined;
   if (answered !== undefined) {
    const at = place(answered, sent.reply_to!), list = answers.get(at);
    if (list) list.push(item); else answers.set(at, [item]);
   } else { first ||= step.id; free.push(item); }
  }
  if (free.length) out.push({ kind: "sent", id: `sent:${first}`, items: free });
 }
 const done: ChatRow[] = [];
 /** When the name now standing above was drawn. */
 let namedAt = 0;
 for (const row of out) {
  if (!isAgentNote(row)) { done.push(row); continue; }
  const messages = incomingMessages(row.entry);
  const quiet = messages.filter(m => m.quiet && !answers.has(place(row.id, m.id)));
  const loud = quiet.length ? messages.filter(m => !quiet.includes(m)) : messages;
  if (loud.length) {
   const exchanges: Exchange[] = [];
   for (const message of loud) {
    const last = exchanges.at(-1), replied = answers.get(place(row.id, message.id)) ?? [];
    if (last?.from && last.from === message.from && !last.answers.length) { last.messages.push(message); last.answers = replied; }
    else exchanges.push({ from: message.from, messages: [message], answers: replied });
   }
   const above = done.at(-1), before = above?.kind === "messages" ? above.exchanges.at(-1) : undefined;
   // The same sender writing on right after: the name above still tells who, for five minutes.
   const goesOn = !!before?.from && before.from === exchanges[0]!.from && !before.answers.length && Math.abs(row.entry.ts_ms - namedAt) < 5 * 60_000;
   if (!goesOn || exchanges.length > 1) namedAt = row.entry.ts_ms;
   done.push({ kind: "messages", id: row.id, entry: row.entry, exchanges, ...(goesOn ? { goesOn } : {}) });
  }
  if (!quiet.length) continue;
  const items = quiet.map(message => ({ message, entry: row.entry })), last = done.at(-1);
  if (last?.kind === "quiet") last.items.push(...items);
  // A note that is quiet as a whole keeps its own row id, so the reader's place survives.
  else done.push({ kind: "quiet", id: loud.length ? `quiet:${row.id}` : row.id, items });
 }
 return done;
}

/** The rows a chat draws of `rows`, from `start` on: the first one names its sender, since the row
 *  that did is not on the page. */
export function rowsFrom<Row extends { kind: string; goesOn?: boolean }>(rows: readonly Row[], start: number): Row[] {
 const drawn = rows.slice(start), first = drawn[0];
 if (first?.goesOn) drawn[0] = { ...first, goesOn: false };
 return drawn;
}

/** The mascot an agent without a picture gets: the same one for the same name everywhere (FNV-1a
 *  over the name's UTF-8 bytes, modulo the bundled mascots). */
export function agentMascot(name: string): string {
 let hash = 0x811c9dc5;
 for (const byte of new TextEncoder().encode(name)) hash = Math.imul(hash ^ byte, 0x01000193) >>> 0;
 return MASCOTS[hash % MASCOTS.length]!;
}

/** The text a bubble shows folded: one paragraph without markdown's marks, cut between words. */
export function foldedText(text: string): { text: string; folded: boolean } {
 const plain = text.replace(/```\w*|\*\*|`/g, "").replace(/^\s{0,3}(#{1,6}|>)\s+/gm, "").replace(/\s+/g, " ").trim();
 if (plain.length <= FOLD_AT + FOLD_SLACK) return { text: plain, folded: false };
 const space = plain.lastIndexOf(" ", FOLD_AT);
 return { text: `${plain.slice(0, space > FOLD_AT / 2 ? space : FOLD_AT).replace(/[\s,;:.–-]+$/, "")}…`, folded: true };
}

export interface AgentMessageView {
 /** This agent's own name. */
 name: string;
 /** Whether the board, which holds the agents' own pictures, has arrived. */
 pictures: boolean;
 face(name: string): HTMLElement;
 /** Reads a whole message by number; null where the reader may not (a share, an older server). */
 load: ((id: string) => Promise<GitmootMessage>) | null;
 /** A whole message read before. */
 loaded(id: string): GitmootMessage | undefined;
 markdown(text: string): HTMLElement;
 /** What the reader opened, by `message:<number>` and, for a quiet row, `quiet:<number>` of each
  *  message in it; kept by the chat across draws. */
 unfolded: Set<string>;
 /** Opens the note's sheet: every message whole, with its number and thread. */
 open(entry: Entry, trigger: HTMLElement): void;
 /** A bubble the reader opened or folded begins to change its size, and has it (`over`). */
 resizing?(over: boolean): void;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text?: string): HTMLElementTagNameMap[K] {
 const node = document.createElement(tag);
 if (className) node.className = className;
 if (text !== undefined) node.textContent = text;
 return node;
}
const clock = (ms: number) => ms > 0 ? new Date(ms).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }) : "";
const shownName = (from: string) => from === "@system" ? "Gitmoot" : from;

function face(view: AgentMessageView, name: string): HTMLElement {
 const box = el("span", "chat-agent-face"); box.setAttribute("aria-hidden", "true");
 box.append(view.face(name)); return box;
}

/** One bubble: folded with "Show more" when long or cut, read whole from the machine on demand
 *  (`onRead` then). A message whose text the chat does not hold is read as soon as it is drawn.
 *  `noteID` is the note that brought it: two notes may name one message, and one need not number it. */
function bubble(view: AgentMessageView, message: { id: string; from?: string; text?: string; truncated: boolean }, noteID = "", onRead?: () => void): HTMLElement {
 const box = el("div", "chat-agent-bubble"), mark = el("div", "chat-agent-mark"), body = el("div", "chat-agent-text");
 box.dataset.part = `message:${noteID}/${message.id}`;
 const key = `message:${message.id || message.text}`;
 let busy = false, problem = "";
 const whole = (): string | undefined => {
  const read = message.id ? view.loaded(message.id) : undefined, from = message.from ?? read?.from;
  const text = read?.message ?? (message.truncated ? undefined : message.text);
  // "FLEETUP: …": the name already stands above the bubble.
  return from && text?.toLowerCase().startsWith(`${from.toLowerCase()}: `) ? text.slice(from.length + 2) : text;
 };
 const toggle = el("button", "chat-agent-more"); toggle.type = "button";
 const note = el("p", "chat-agent-note"); note.setAttribute("role", "status");
 let stopResize: (() => void) | undefined;
 const draw = () => {
  stopResize?.(); stopResize = undefined;
  const full = whole(), open = view.unfolded.has(key);
  const said = withoutMark(full ?? message.text ?? "");
  const short = foldedText(said.text);
  const cut = short.folded || full === undefined;
  mark.textContent = said.mark ?? ""; mark.hidden = !said.mark;
  body.replaceChildren(full !== undefined && (open || !cut) ? view.markdown(said.text) : short.text);
  body.hidden = !short.text;
  toggle.hidden = !cut || (full === undefined && !view.load);
  toggle.disabled = busy;
  const shown = open && full !== undefined;
  // Folded, "Show more" ends the text instead of taking a line.
  box.dataset.folded = String(cut && !shown);
  toggle.textContent = busy ? "Loading…" : shown ? "Show less" : short.text ? "Show more" : "Show message";
  toggle.setAttribute("aria-expanded", String(shown));
  note.textContent = problem || (!short.text && !said.mark && toggle.hidden ? "This message cannot be shown here." : "");
  note.hidden = !note.textContent;
 };
 /** Draws what the reader asked for, the bubble growing or shrinking to it. */
 const resize = () => {
  if (!chatMoves() || !box.isConnected) { draw(); fadeIn(body); return; }
  const from = box.getBoundingClientRect(), before = [...body.childNodes], wasFolded = box.dataset.folded;
  view.resizing?.(false);
  draw();
  const to = box.getBoundingClientRect();
  if (to.height >= from.height) { stopResize = resizeBubble(box, from, to, () => view.resizing?.(true)); fadeIn(toggle); return; }
  // Folding, the whole text stays until the bubble has its small size.
  const after = [...body.childNodes], folded = box.dataset.folded;
  body.replaceChildren(...before); box.dataset.folded = wasFolded;
  stopResize = resizeBubble(box, from, to, () => { body.replaceChildren(...after); box.dataset.folded = folded; fadeIn(toggle); view.resizing?.(true); });
 };
 const read = (asked = false) => {
  if (busy || !view.load || !message.id) return;
  busy = true; problem = ""; draw();
  view.load(message.id).then(() => onRead?.(), error => { view.unfolded.delete(key); problem = gitmootErrorReason(error); }).then(() => { busy = false; if (asked) resize(); else draw(); });
 };
 toggle.onclick = () => {
  if (view.unfolded.has(key) && whole() !== undefined) view.unfolded.delete(key); else view.unfolded.add(key);
  if (whole() === undefined) read(true); else resize();
 };
 box.append(mark, body, toggle, note);
 draw();
 if (whole() === undefined && (!message.text || view.unfolded.has(key))) read();
 return box;
}

function sent(view: AgentMessageView, item: SentRow["items"][number], under: boolean): HTMLElement {
 const row = el("div", under ? "chat-agent own under" : "chat-agent own"), stack = el("div", "chat-agent-stack");
 const meta = el("div", "chat-agent-meta");
 meta.append(el("b", "", under ? `${view.name} replied` : `${view.name} to ${item.to}`), ` ${clock(item.ts_ms)}`);
 stack.append(meta, bubble(view, { id: item.id, from: view.name, text: item.text ?? undefined, truncated: !!item.text_truncated }));
 row.append(face(view, view.name), stack);
 return row;
}

interface Line { root: HTMLElement; stack: HTMLElement; meta: HTMLElement; name(): void; note(entry: Entry): void }
/** What another agent wrote, under its name and picture. A sender the note does not name is told
 *  by the message itself once it is read. `note` gives it the note as it is now. */
function incomingLine(view: AgentMessageView, message: IncomingMessage): Line {
 const root = el("div", "chat-agent"), stack = el("div", "chat-agent-stack");
 const meta = el("button", "chat-agent-meta"), title = el("b"), time = el("span"), box = el("span", "chat-agent-face");
 meta.type = "button"; meta.title = "Opens the whole messages"; box.setAttribute("aria-hidden", "true");
 meta.append(title, time);
 const note = (entry: Entry) => { time.textContent = ` ${clock(entry.ts_ms)}`; meta.onclick = () => view.open(entry, meta); };
 const name = () => {
  const shown = shownName(message.from ?? (view.loaded(message.id)?.from || UNKNOWN_SENDER));
  if (title.textContent === shown) return;
  title.textContent = shown; box.replaceChildren(view.face(shown));
 };
 name();
 stack.append(meta); root.append(box, stack);
 return { root, stack, meta, name, note };
}

interface Fold { root: HTMLDetailsElement; summary: HTMLElement; keys: string[] }
/** The fold of a quiet row. It remembers by its messages whether it is open, so it stays as the
 *  reader left it when a message joins it, leaves it or comes before its first. */
function quietFold(view: AgentMessageView): Fold {
 const fold: Fold = { root: el("details", "chat-quiet"), summary: el("summary"), keys: [] };
 fold.root.dataset.selfKept = "";
 fold.root.append(fold.summary);
 fold.root.addEventListener("toggle", () => rememberFold(view, fold));
 return fold;
}
function rememberFold(view: AgentMessageView, fold: Fold) {
 for (const key of fold.keys) if (fold.root.open) view.unfolded.add(key); else view.unfolded.delete(key);
}

/** What a drawn row depends on besides its messages. */
const rowContext = (view: AgentMessageView) => [view.name, view.pictures, !!view.load];
/** What a drawn row is matched against (the chat's and a topic's draw): unchanged, it stays. */
export function agentRowSignature(row: AgentRow, view: AgentMessageView): unknown[] { return [row, rowContext(view)]; }

const drawnParts = new WeakMap<HTMLElement, { context: string; parts: Map<string, unknown> }>();
/** Draws a row, into `previous` when that is one: its bubbles stay attached there, so a reply or
 *  an update arriving takes neither the reader's focus nor what is open. */
export function renderAgentMessages(row: AgentRow, view: AgentMessageView, previous?: HTMLElement | null): HTMLElement {
 const context = JSON.stringify(rowContext(view));
 const drawn = previous ? drawnParts.get(previous) : undefined;
 const kept = drawn?.context === context ? drawn.parts : undefined;
 const root = previous && kept ? previous : el("div", "chat-message chat-agents");
 const parts = new Map<string, unknown>();
 // What joins a row that already stood comes in with a motion; a new row's is its chat's to draw.
 const joined: HTMLElement[] = [];
 const stood = (kind: string, content: unknown) => !!kept?.has(kind + JSON.stringify(content));
 const part = <T>(kind: string, content: unknown, make: () => T): T => {
  const key = kind + JSON.stringify(content), node = kept?.get(key) as T | undefined ?? make();
  parts.set(key, node); return node;
 };
 const line = (entry: Entry, messages: readonly IncomingMessage[], goesOn = false) => {
  const first = messages[0]!, drawnLine = part("line", [entry.id, first], () => incomingLine(view, first));
  drawnLine.note(entry);
  drawnLine.root.classList.toggle("goes-on", goesOn);
  const news = messages.map(message => !stood("bubble", [entry.id, message]));
  const bubbles = messages.map(message => part("bubble", [entry.id, message], () => bubble(view, message, entry.id, drawnLine.name)));
  placeRows(drawnLine.stack, [drawnLine.meta, ...bubbles]);
  // A bubble that stood may get a line of its own (the one before it was answered): it is not new.
  if (kept) joined.push(...(news.every(Boolean) ? [drawnLine.root] : bubbles.filter((_, i) => news[i])));
  return drawnLine.root;
 };
 const own = (item: SentRow["items"][number], under: boolean) => {
  const fresh = !!kept && !stood("sent", [under, item]), node = part("sent", [under, item], () => sent(view, item, under));
  if (fresh) joined.push(node);
  return node;
 };
 const focused = kept && root.contains(document.activeElement) ? document.activeElement as HTMLElement : null;
 if (row.kind === "sent") placeRows(root, row.items.map(item => own(item, false)));
 else if (row.kind === "messages") placeRows(root, row.exchanges.flatMap((exchange, i) => [line(row.entry, exchange.messages, !i && row.goesOn), ...exchange.answers.map(item => own(item, true))]));
 else {
  const fold = part("fold", null, () => quietFold(view)), fresh = !fold.keys.length;
  fold.keys = row.items.map(item => `quiet:${item.message.id}`);
  if (fresh) fold.root.open = fold.keys.some(key => view.unfolded.has(key));
  rememberFold(view, fold);
  const faces = el("span", "chat-quiet-faces"), chevron = el("span", "chat-quiet-chevron"); chevron.setAttribute("aria-hidden", "true");
  for (const name of [...new Set(row.items.map(item => shownName(item.message.from ?? UNKNOWN_SENDER)))].slice(0, 3)) faces.append(face(view, name));
  // One mark alone says what happened, without opening it.
  const only = row.items.length === 1 ? row.items[0]!.message : undefined, update = only?.update;
  fold.summary.replaceChildren(faces, update ? `${shownName(only!.from ?? UNKNOWN_SENDER)} ${update[0]!.toLowerCase()}${update.slice(1)}` : `${row.items.length} quiet update${row.items.length === 1 ? "" : "s"}`, chevron);
  placeRows(fold.root, [fold.summary, ...row.items.map(({ message, entry }) => line(entry, [message]))]);
  placeRows(root, [fold.root]);
 }
 drawnParts.set(root, { context, parts });
 joined.forEach((node, i) => enterMessage(node, i));
 // A bubble that moved under another name was taken out for it.
 if (focused && document.activeElement !== focused && root.contains(focused)) focused.focus({ preventScroll: true });
 return root;
}

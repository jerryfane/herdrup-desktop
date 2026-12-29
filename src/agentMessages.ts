// Agent messages in a chat (owner 2026-12-29, design A1): what other agents wrote to this one as
// bubbles, this agent's own answer smaller and set in under the message it answers, and updates
// that need no answer folded into one line. The model turns groupTranscript's rows into these; the
// view draws them. The iPhone app draws the same rows.
import { MASCOTS } from "./avatars";
import { chatMoves, enterMessage, fadeIn, resizeBubble } from "./chatMotion";
import { placeRows } from "./chatTail";
import { gitmootErrorReason, parseGitmootNote, UNKNOWN_SENDER, type ParsedGitmootNote } from "./gitmootNote";
import type { AgentRow, ChatRow, Entry, Exchange, GroupRow, IncomingMessage, SentRow } from "./interactionModel";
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
 *  and neighbouring messages that need no answer (and got none) share one quiet row. `folded`:
 *  every run of agent messages is one row instead, a line until the reader opens it. */
export function agentMessageRows(rows: readonly ChatRow[], folded = false): ChatRow[] {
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
 return folded ? groupedRows(done) : done;
}
function groupedRows(rows: readonly ChatRow[]): ChatRow[] {
 const out: ChatRow[] = [];
 for (const row of rows) {
  const last = out.at(-1);
  if (!isAgentRow(row) || row.kind === "group") out.push(row);
  else if (last?.kind === "group") last.rows.push(row);
  else out.push({ kind: "group", id: row.id, rows: [row] });
 }
 return out;
}
/** Whether a row holds only what this agent sent. It says nothing of whether the agent still works,
 *  so the row above it is the one that tells. */
export const isOwnSent = (row: { kind: string } | GroupRow): boolean =>
 row.kind === "sent" || row.kind === "group" && "rows" in row && row.rows.every(inner => inner.kind === "sent");
/** Whether renderAgentMessages draws this row. */
export function isAgentRow<Row extends { kind: string }>(row: Row): row is Extract<Row, AgentRow> {
 return row.kind === "messages" || row.kind === "sent" || row.kind === "quiet" || row.kind === "group";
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

/** A chat that holds still while a bubble or a fold in it changes its size. */
export interface ChatHold {
 /** The end size was measured and the old one is drawn again: what the chat lost of its offset on
  *  the way it gets back. */
 measured(): void;
 /** It has its size. `text`: what may now end a line or two further down than before it was
  *  opened (a short text ends at a word, the cut one it replaces earlier). */
 over(text?: HTMLElement): void;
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
 /** What the reader opened, by `message:<number>` and, for a group or a quiet row, a key of each
  *  message in it; kept by the chat across draws. */
 unfolded: Set<string>;
 /** Opens the note's sheet: every message whole, with its number and thread. */
 open(entry: Entry, trigger: HTMLElement): void;
 /** A bubble or a fold the reader opened or closed begins to change its size, and has it (`over`). */
 hold?(opening: boolean): ChatHold;
 /** A message was read whole, which may tell a sender its note does not name. */
 named?(): void;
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
 // The text as it reads open. Folded it stays in the page, hidden behind the short one, so Find
 // (chatFind.ts) counts the same matches either way, and their marks outlive the opening.
 let opened: HTMLElement | undefined, openedText = "";
 const preview = el("span", "chat-agent-preview");
 const showWhole = (on: boolean) => { if (opened) opened.hidden = !on; preview.hidden = on; };
 const draw = () => {
  stopResize?.(); stopResize = undefined;
  const full = whole(), open = view.unfolded.has(key);
  const said = withoutMark(full ?? message.text ?? "");
  const short = foldedText(said.text);
  const cut = short.folded || full === undefined;
  mark.textContent = said.mark ?? ""; mark.hidden = !said.mark;
  if (full === undefined && !short.folded) body.replaceChildren(short.text);
  else {
   if (!opened || openedText !== said.text) { opened = view.markdown(said.text); openedText = said.text; }
   if (opened.parentElement !== body) body.replaceChildren(preview, opened);
   // Set only when it changes, so that Find's marks in it stay.
   const start = cut ? short.text : "";
   if (preview.textContent !== start) preview.textContent = start;
   showWhole(!cut || (open && full !== undefined));
  }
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
  if (!box.isConnected) { draw(); return; }
  const opening = view.unfolded.has(key);
  const hold = view.hold?.(opening);
  if (!chatMoves()) { draw(); fadeIn(body); hold?.over(body); return; }
  const from = box.getBoundingClientRect(), wasFolded = box.dataset.folded;
  draw();
  const to = box.getBoundingClientRect();
  if (to.height >= from.height) { stopResize = resizeBubble(box, from, to, () => hold?.over(body)); fadeIn(toggle); return; }
  // Folding, the whole text stays until the bubble has its small size.
  const folded = box.dataset.folded;
  showWhole(true); box.dataset.folded = wasFolded;
  hold?.measured();
  stopResize = resizeBubble(box, from, to, () => { showWhole(false); box.dataset.folded = folded; fadeIn(toggle); hold?.over(body); });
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
 // Find goes to a match in the hidden text: the bubble opens, or shows all it has of a message it has not read whole.
 box.addEventListener("beforematch", () => {
  if (whole() !== undefined) { view.unfolded.add(key); draw(); return; }
  showWhole(true); box.dataset.folded = "false";
 });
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

interface Fold { root: HTMLDetailsElement; summary: HTMLElement; keys: string[]; tell(): void }
/** The fold of a quiet row or a group. It remembers by its messages whether it is open, so it
 *  stays as the reader left it when a message joins it, leaves it or comes before its first. */
function agentFold(view: AgentMessageView, className: string): Fold {
 const root = el("details", `chat-fold ${className}`), summary = el("summary");
 const fold: Fold = { root, summary, keys: [], tell() {} };
 root.dataset.selfKept = "";
 root.append(summary);
 root.addEventListener("toggle", () => rememberFold(view, fold));
 let stopResize: (() => void) | undefined;
 summary.onclick = event => {
  if (!root.isConnected) return;
  event.preventDefault();
  const opening = !isOpen(root);
  const hold = view.hold?.(opening);
  if (!chatMoves()) { root.open = opening; hold?.over(); return; }
  const from = root.getBoundingClientRect();
  stopResize?.();
  root.open = opening;
  const to = root.getBoundingClientRect();
  // Closing, the messages stay until the fold has its small size.
  root.open = true;
  if (opening) delete root.dataset.closing; else root.dataset.closing = "";
  rememberFold(view, fold);
  hold?.measured();
  stopResize = resizeBubble(root, from, to, () => { stopResize = undefined; delete root.dataset.closing; root.open = opening; hold?.over(); });
 };
 return fold;
}
/** Whether the reader has the fold open: one on its way closed is not. */
const isOpen = (root: HTMLDetailsElement) => root.open && root.dataset.closing === undefined;
function rememberFold(view: AgentMessageView, fold: Fold) {
 for (const key of fold.keys) if (isOpen(fold.root)) view.unfolded.add(key); else view.unfolded.delete(key);
}
/** Gives the fold its messages: a new fold opens when the reader had one of them open. */
function holdIn(view: AgentMessageView, fold: Fold, keys: string[]) {
 const fresh = !fold.keys.length;
 fold.keys = keys;
 if (fresh) fold.root.open = keys.some(key => view.unfolded.has(key));
 rememberFold(view, fold);
}
function facesOf(view: AgentMessageView, names: readonly string[]): HTMLElement {
 const faces = el("span", "chat-quiet-faces");
 for (const name of names.slice(0, 3)) faces.append(face(view, name));
 return faces;
}
const foldChevron = () => { const chevron = el("span", "chat-quiet-chevron"); chevron.setAttribute("aria-hidden", "true"); return chevron; };
/** "isim accepted the task": a mark says what happened without opening it. */
const updateWords = (from: string, update: string) => `${from} ${update[0]!.toLowerCase()}${update.slice(1)}`;

/** A group's line: how many messages, and who wrote them, or to whom when this agent wrote all.
 *  "with" names everyone in it: who wrote, then who else this agent wrote to. */
export function groupWords(row: GroupRow, own: string, nameOf: (message: IncomingMessage) => string): { faces: string[]; count: string; who: string } {
 const from = new Set<string>(), to = new Set<string>();
 let received = 0, written = 0, update: string | undefined;
 for (const part of row.rows) {
  if (part.kind === "sent") { for (const item of part.items) { to.add(item.to); written++; } continue; }
  const messages = part.kind === "quiet" ? part.items.map(item => item.message) : part.exchanges.flatMap(exchange => exchange.messages);
  for (const message of messages) { from.add(nameOf(message)); received++; update = message.update; }
  if (part.kind === "messages") for (const exchange of part.exchanges) written += exchange.answers.length;
 }
 const count = received + written, names = [...new Set([...from, ...to])];
 if (count === 1 && update) return { faces: names, count: "", who: updateWords(names[0]!, update) };
 const shown = names.length > 3 ? [...names.slice(0, 2), `${names.length - 2} more`] : names;
 const list = shown.length > 1 ? `${shown.slice(0, -1).join(", ")} and ${shown.at(-1)}` : shown[0] ?? "";
 return { faces: from.size ? names : [own], count: `${count} message${count === 1 ? "" : "s"}`, who: `${!from.size ? "to" : written ? "with" : "from"} ${list}` };
}

/** What a drawn row depends on besides its messages. */
const rowContext = (view: AgentMessageView) => [view.name, view.pictures, !!view.load];
/** What a drawn row is matched against (the chat's and a topic's draw): unchanged, it stays. */
export function agentRowSignature(row: AgentRow, view: AgentMessageView): unknown[] { return [row, rowContext(view)]; }

const drawnParts = new WeakMap<HTMLElement, { context: string; parts: Map<string, unknown> }>();
/** Draws a row, into `previous` when that is one: its bubbles stay attached there, so a reply or
 *  an update arriving takes neither the reader's focus nor what is open. `grouped`: inside a
 *  group's fold, where quiet updates need none of their own. */
export function renderAgentMessages(row: AgentRow, view: AgentMessageView, previous?: HTMLElement | null, grouped = false): HTMLElement {
 // The note a message came in belongs to its key: a note that did not parse has no message number,
 // and a reminder names a message again.
 const keyOf = (kind: string, entry: Entry, message: IncomingMessage) => `${kind}:${entry.id}/${message.id}`;
 const context = JSON.stringify(rowContext(view));
 const drawn = previous ? drawnParts.get(previous) : undefined;
 const kept = drawn?.context === context ? drawn.parts : undefined;
 const root = previous && kept ? previous : el("div", "chat-message chat-agents");
 root.classList.toggle("chat-quiet-lines", grouped && row.kind === "quiet");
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
  const bubbles = messages.map(message => part("bubble", [entry.id, message], () => bubble(view, message, entry.id, () => { drawnLine.name(); view.named?.(); })));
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
 else if (row.kind === "group") {
  const fold = part("group", null, () => agentFold(view, "chat-group"));
  holdIn(view, fold, row.rows.flatMap(inner => inner.kind === "sent" ? inner.items.map(item => `group:${item.id}`)
   : inner.kind === "quiet" ? inner.items.map(item => keyOf("group", item.entry, item.message))
   : inner.exchanges.flatMap(exchange => exchange.messages.map(message => keyOf("group", inner.entry, message)))));
  fold.tell = () => {
   const words = groupWords(row, shownName(view.name), message => shownName(message.from ?? (view.loaded(message.id)?.from || UNKNOWN_SENDER)));
   const now = JSON.stringify(words), before = fold.summary.dataset.told;
   if (now === before) return;
   fold.summary.dataset.told = now;
   const text = el("span", "chat-group-words");
   if (words.count) text.append(el("b", "", words.count), " ");
   text.append(words.who);
   fold.summary.replaceChildren(facesOf(view, words.faces), text, foldChevron());
   if (before !== undefined) fadeIn(text);
  };
  const inside: AgentMessageView = { ...view, named: () => { fold.tell(); view.named?.(); } };
  const rows = row.rows.map(inner => {
   const key = `row${JSON.stringify(inner.id)}`, was = kept?.get(key) as HTMLElement | undefined;
   const node = renderAgentMessages(inner, inside, was, true);
   node.dataset.inside = inner.id;
   parts.set(key, node);
   if (kept && !was) for (const child of node.children) joined.push(child as HTMLElement);
   return node;
  });
  fold.tell();
  placeRows(fold.root, [fold.summary, ...rows]);
  placeRows(root, [fold.root]);
 } else if (grouped) placeRows(root, row.items.map(({ message, entry }) => line(entry, [message])));
 else {
  const fold = part("fold", null, () => agentFold(view, "chat-quiet"));
  holdIn(view, fold, row.items.map(item => keyOf("quiet", item.entry, item.message)));
  const names = [...new Set(row.items.map(item => shownName(item.message.from ?? UNKNOWN_SENDER)))];
  const update = row.items.length === 1 ? row.items[0]!.message.update : undefined;
  fold.summary.replaceChildren(facesOf(view, names), update ? updateWords(names[0]!, update) : `${row.items.length} quiet update${row.items.length === 1 ? "" : "s"}`, foldChevron());
  placeRows(fold.root, [fold.summary, ...row.items.map(({ message, entry }) => line(entry, [message]))]);
  placeRows(root, [fold.root]);
 }
 drawnParts.set(root, { context, parts });
 joined.forEach((node, i) => enterMessage(node, i));
 // A bubble that moved under another name was taken out for it.
 if (focused && document.activeElement !== focused && root.contains(focused)) focused.focus({ preventScroll: true });
 return root;
}

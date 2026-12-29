// Agent messages in a chat (owner 2026-12-29, design A1): what other agents wrote to this one as
// bubbles, this agent's own answer smaller and set in under the message it answers, and updates
// that need no answer folded into one line. The model turns groupTranscript's rows into these; the
// view draws them. The iPhone app draws the same rows.
import { MASCOTS } from "./avatars";
import { gitmootErrorReason, parseGitmootNote, type ParsedGitmootNote } from "./gitmootNote";
import type { ChatRow, Entry, SentRow } from "./interactionModel";
import type { GitmootMessage } from "./mygo";

/** One message in a note. `text` is absent when the note names only the number. */
export interface IncomingMessage { id: string; from: string; text?: string; truncated: boolean; quiet: boolean }
/** Messages by one sender in a row; the answers belong to the last of them. */
export interface Exchange { from: string; messages: IncomingMessage[]; answers: SentRow["items"] }

/** A folded text ends near FOLD_AT; a text only a little longer shows whole. */
const FOLD_AT = 180, FOLD_SLACK = 40;

const parsedNotes = new WeakMap<Entry, IncomingMessage[]>();
function parsedText(excerpt: string): { text?: string; truncated: boolean } {
 // Gitmoot joins its previews with ". ", so a cut one ends in "….", a whole sentence in "..".
 const truncated = /(…|\.\.\.)\.?$/.test(excerpt);
 // The preview is cut by length: the word it broke off goes too.
 const text = truncated ? excerpt.replace(/\s+\S*(…|\.\.\.)\.?$/, "…") : excerpt.replace(/([^.][.!?])\.$/, "$1");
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
  ? note.messages.map(m => ({ id: m.id, from: m.from || note.senders, ...parsedText(m.excerpt), quiet: /no answer needed|^notification$/i.test(m.kind) }))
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
 const noteOf = new Map<string, string>();
 const answers = new Map<string, SentRow["items"]>();
 const out: ChatRow[] = [];
 for (const row of rows) {
  if (isAgentNote(row)) for (const m of incomingMessages(row.entry)) if (m.id) noteOf.set(m.id, row.id);
  out.push(row);
  if (row.kind !== "work") continue;
  const free: SentRow["items"] = [];
  let first = "";
  for (const step of row.steps) for (const sent of step.messages_sent ?? []) {
   const item = { ...sent, ts_ms: step.ts_ms };
   if (sent.reply_to && noteOf.has(sent.reply_to)) {
    const list = answers.get(sent.reply_to);
    if (list) list.push(item); else answers.set(sent.reply_to, [item]);
   } else { first ||= step.id; free.push(item); }
  }
  if (free.length) out.push({ kind: "sent", id: `sent:${first}`, items: free });
 }
 const done: ChatRow[] = [];
 for (const row of out) {
  if (!isAgentNote(row)) { done.push(row); continue; }
  const messages = incomingMessages(row.entry);
  const quiet = messages.filter(m => m.quiet && !answers.has(m.id));
  const loud = quiet.length ? messages.filter(m => !quiet.includes(m)) : messages;
  if (loud.length) {
   const exchanges: Exchange[] = [];
   for (const message of loud) {
    const last = exchanges.at(-1), replied = answers.get(message.id) ?? [];
    if (last && last.from === message.from && !last.answers.length) { last.messages.push(message); last.answers = replied; }
    else exchanges.push({ from: message.from, messages: [message], answers: replied });
   }
   done.push({ kind: "messages", id: row.id, entry: row.entry, exchanges });
  }
  if (!quiet.length) continue;
  const items = quiet.map(message => ({ message, entry: row.entry })), last = done.at(-1);
  if (last?.kind === "quiet") last.items.push(...items);
  // A note that is quiet as a whole keeps its own row id, so the reader's place survives.
  else done.push({ kind: "quiet", id: loud.length ? `quiet:${row.id}` : row.id, items });
 }
 return done;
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
 face(name: string): HTMLElement;
 /** Reads a whole message by number; null where the reader may not (a share, an older server). */
 load: ((id: string) => Promise<GitmootMessage>) | null;
 /** A whole message read before. */
 loaded(id: string): GitmootMessage | undefined;
 markdown(text: string): HTMLElement;
 /** The messages the reader opened, by `message:<number>`; kept by the chat across draws. */
 unfolded: Set<string>;
 /** Opens the note's sheet: every message whole, with its number and thread. */
 open(entry: Entry, trigger: HTMLElement): void;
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

/** One bubble: folded with "Show more" when long or cut, read whole from the machine on demand. A
 *  message whose text the chat does not hold is read as soon as it is drawn. */
function bubble(view: AgentMessageView, message: { id: string; from: string; text?: string; truncated: boolean }): HTMLElement {
 const box = el("div", "chat-agent-bubble"), body = el("div", "chat-agent-text");
 const key = `message:${message.id || message.text}`;
 let busy = false, problem = "";
 const whole = (): string | undefined => {
  const text = (message.id ? view.loaded(message.id)?.message : undefined) ?? (message.truncated ? undefined : message.text);
  // "FLEETUP: …": the name already stands above the bubble.
  return text?.toLowerCase().startsWith(`${message.from.toLowerCase()}: `) ? text.slice(message.from.length + 2) : text;
 };
 const toggle = el("button", "chat-agent-more"); toggle.type = "button";
 const note = el("p", "chat-agent-note"); note.setAttribute("role", "status");
 const draw = () => {
  const full = whole(), open = view.unfolded.has(key);
  const short = foldedText(full ?? message.text ?? "");
  const cut = short.folded || full === undefined;
  body.replaceChildren(full !== undefined && (open || !cut) ? view.markdown(full) : short.text);
  body.hidden = !short.text;
  toggle.hidden = !cut || (full === undefined && !view.load);
  toggle.disabled = busy;
  const shown = open && full !== undefined;
  toggle.textContent = busy ? "Loading…" : shown ? "Show less" : short.text ? "Show more" : "Show message";
  toggle.setAttribute("aria-expanded", String(shown));
  note.textContent = problem || (!short.text && toggle.hidden ? "This message cannot be shown here." : "");
  note.hidden = !note.textContent;
 };
 const read = () => {
  if (busy || !view.load || !message.id) return;
  busy = true; problem = ""; draw();
  view.load(message.id).then(() => undefined, error => { view.unfolded.delete(key); problem = gitmootErrorReason(error); }).then(() => { busy = false; draw(); });
 };
 toggle.onclick = () => {
  if (view.unfolded.has(key) && whole() !== undefined) view.unfolded.delete(key); else view.unfolded.add(key);
  if (whole() === undefined) read(); else draw();
 };
 box.append(body, toggle, note);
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

function sender(view: AgentMessageView, entry: Entry, from: string): HTMLButtonElement {
 const meta = el("button", "chat-agent-meta"); meta.type = "button"; meta.title = "Opens the whole messages";
 meta.append(el("b", "", shownName(from)), ` ${clock(entry.ts_ms)}`);
 meta.onclick = () => view.open(entry, meta);
 return meta;
}

export function renderAgentMessages(row: Extract<ChatRow, { kind: "messages" | "sent" | "quiet" }>, view: AgentMessageView): HTMLElement {
 const root = el("div", "chat-message chat-agents");
 if (row.kind === "sent") { root.append(...row.items.map(item => sent(view, item, false))); return root; }
 if (row.kind === "messages") {
  for (const exchange of row.exchanges) {
   const line = el("div", "chat-agent"), stack = el("div", "chat-agent-stack");
   stack.append(sender(view, row.entry, exchange.from), ...exchange.messages.map(message => bubble(view, message)));
   line.append(face(view, shownName(exchange.from)), stack);
   root.append(line, ...exchange.answers.map(item => sent(view, item, true)));
  }
  return root;
 }
 const fold = el("details", "chat-quiet"); fold.dataset.id = `quiet-fold:${row.id}`;
 const summary = el("summary"), faces = el("span", "chat-quiet-faces");
 for (const name of [...new Set(row.items.map(item => shownName(item.message.from)))].slice(0, 3)) faces.append(face(view, name));
 const chevron = el("span", "chat-quiet-chevron"); chevron.setAttribute("aria-hidden", "true");
 summary.append(faces, `${row.items.length} quiet update${row.items.length === 1 ? "" : "s"}`, chevron);
 fold.append(summary);
 for (const { message, entry } of row.items) {
  const line = el("div", "chat-agent"), stack = el("div", "chat-agent-stack");
  stack.append(sender(view, entry, message.from), bubble(view, message));
  line.append(face(view, shownName(message.from)), stack);
  fold.append(line);
 }
 root.append(fold);
 return root;
}

// Prompt history (D3 "Sections"): the owner's recent prompts from every machine, as herdrup's
// PromptLogBoard (HerdrKit/PromptLog.swift) and PromptLogStore (App/PromptLogView.swift) sort them.
// No DOM here: promptLog.ts draws it.
import type { PromptLogListEntry, PromptLogPage } from "./mygo";
import { initial, tintIndex } from "./web/board";

export type PromptLogSection = "needsYou" | "working" | "newReplies" | "earlier";

/** A machine the log is read from: "" the connected herdr, else a saved machine's alias. */
export interface PromptLogMachine { alias: string; label: string }

/** One machine's entries as last read: from its newest, as many pages as were read. */
export interface PromptLogBatch {
  machine: PromptLogMachine;
  entries: PromptLogListEntry[];
  /** herdr's count of the whole log's open prompts and unread replies, read or not. */
  open: number;
  unread: number;
  /** Whether guests' prompts were asked for (and counted). */
  guests: boolean;
  /** The cursor of the page older than the entries; "" when they reach the oldest. */
  older: string;
}

export interface PromptLogItem {
  /** `alias|id`: unique across machines. */
  key: string;
  machine: PromptLogMachine;
  entry: PromptLogListEntry;
}

export interface PromptLogBoard {
  needsYou: PromptLogItem[];
  working: PromptLogItem[];
  newReplies: PromptLogItem[];
  earlier: PromptLogItem[];
}

/** queued and working are open; replied, stopped, gone and any state a newer herdr adds are
 *  finished. */
export function isOpen(entry: Pick<PromptLogListEntry, "state">): boolean {
  return entry.state === "queued" || entry.state === "working";
}

/** A finished reply not yet marked read. */
export function canMarkRead(entry: Pick<PromptLogListEntry, "state" | "read">): boolean {
  return !isOpen(entry) && !entry.read;
}

export function classify(entry: Pick<PromptLogListEntry, "state" | "read" | "needs_you">): PromptLogSection {
  if (isOpen(entry)) return entry.needs_you ? "needsYou" : "working";
  return entry.read ? "earlier" : "newReplies";
}

/** Every machine's entries, guests' left out unless includeGuests, newest first, in sections. */
export function buildBoard(batches: Iterable<PromptLogBatch>, includeGuests: boolean): PromptLogBoard {
  const items: PromptLogItem[] = [];
  for (const batch of batches) for (const entry of batch.entries) {
    if (entry.author === "guest" && !includeGuests) continue;
    items.push({ key: `${batch.machine.alias}|${entry.id}`, machine: batch.machine, entry });
  }
  items.sort((a, b) => b.entry.created_unix_ms - a.entry.created_unix_ms || (a.key < b.key ? 1 : a.key > b.key ? -1 : 0));
  const board: PromptLogBoard = { needsYou: [], working: [], newReplies: [], earlier: [] };
  for (const item of items) board[classify(item.entry)].push(item);
  return board;
}

/** What the clock and the dialog show, built once per change of the batches or the guest filter. */
export interface PromptLogView {
  board: PromptLogBoard;
  /** The clock's badge: every open prompt and unread reply herdr counts, those on pages not read
   *  included. */
  count: number;
  /** Whether a machine has older entries than those read. */
  older: boolean;
}

export function promptLogView(batches: Map<string, PromptLogBatch>, includeGuests: boolean): PromptLogView {
  let count = 0, older = false;
  for (const batch of batches.values()) { count += batchCount(batch, includeGuests); older ||= batch.older !== ""; }
  return { board: buildBoard(batches.values(), includeGuests), count, older };
}

/** One machine's open prompts and unread replies: herdr's count when it was read with the guest
 *  filter shown, else (until the read the filter's change asks for) those among the entries. */
function batchCount(batch: PromptLogBatch, includeGuests: boolean): number {
  if (batch.guests === includeGuests) return batch.open + batch.unread;
  return batch.entries.filter(entry => (includeGuests || entry.author !== "guest") && (isOpen(entry) || !entry.read)).length;
}

/** The badge's text, as the tab badges write it: "" at zero (hidden), "99+" past 99. */
export function badgeText(count: number): string {
  return count <= 0 ? "" : count > 99 ? "99+" : String(count);
}

/** A pane or terminal id on the connected herdr's board: a saved machine's carry its alias
 *  (`<alias>/<id>`, herdr qualify_remote_id). */
export function qualifiedID(alias: string, id: string): string {
  return !alias || id.startsWith(`${alias}/`) ? id : `${alias}/${id}`;
}

/** The board's agents by terminal id and by pane id, to find a prompt's agent. */
export interface PromptLogAgents<R> { byTerminal: Map<string, R>; byPane: Map<string, R> }

export function promptLogAgents<R extends { id: string; terminalID?: string }>(rows: Iterable<R>): PromptLogAgents<R> {
  const agents: PromptLogAgents<R> = { byTerminal: new Map(), byPane: new Map() };
  for (const row of rows) {
    agents.byPane.set(row.id, row);
    if (row.terminalID) agents.byTerminal.set(row.terminalID, row);
  }
  return agents;
}

/** The agent a prompt on machine alias went to: by its terminal, which a move to another
 *  workspace keeps (the pane id changes), else by the pane it was sent in. */
export function promptAgent<R>(agents: PromptLogAgents<R>, alias: string, entry: Pick<PromptLogListEntry, "terminal_id" | "pane_id">): R | undefined {
  return (entry.terminal_id ? agents.byTerminal.get(qualifiedID(alias, entry.terminal_id)) : undefined) ?? agents.byPane.get(qualifiedID(alias, entry.pane_id));
}

/** The face of an agent no longer on the board, as the board drew it (web/board.ts initial and
 *  tintIndex, Go's TintIndex): its name's initial and tint when the entry carries the name (a
 *  saved machine's agent's shown as `<label>/<name>`, as DisplayName shows it), else its kind's or
 *  pane's initial on no tint (null). */
export function historicalFace(machine: PromptLogMachine, entry: Pick<PromptLogListEntry, "agent_name" | "agent" | "pane_id">): { initial: string; tint: number | null } {
  const name = entry.agent_name?.trim();
  if (!name) return { initial: initial(entryAgentName(entry)), tint: null };
  const shown = machine.alias ? `${machine.label}/${name}` : name;
  return { initial: initial(shown), tint: tintIndex(shown) };
}

/** The agent's name as the entry carries it: agent_name, else agent, else the pane. */
export function entryAgentName(entry: Pick<PromptLogListEntry, "agent_name" | "agent" | "pane_id">): string {
  return entry.agent_name?.trim() || entry.agent?.trim() || entry.pane_id;
}

/** The prompt on one line; a terminal prompt without text is "Typed in terminal". */
export function displayPrompt(entry: Pick<PromptLogListEntry, "via" | "text">): string {
  const text = entry.text?.trim();
  if (text) return text.replace(/\s*\n\s*/g, " ");
  return entry.via === "terminal" ? "Typed in terminal" : "";
}

const STATE_WORDS: Record<string, string> = { queued: "Queued", working: "Working", replied: "Replied", stopped: "Stopped", gone: "Gone" };

/** "agent: reply" once there is one, else "agent · Working" (or the state's word), with the guest
 *  who sent it after the agent. */
export function subtitle(entry: PromptLogListEntry, agentName: string): string {
  let prefix = agentName;
  if (entry.author === "guest" && entry.guest?.name) prefix = `${prefix} · ${entry.guest.name}`;
  const reply = entry.reply?.trim();
  if (reply) return `${prefix}: ${reply.replace(/\s*\n\s*/g, " ")}`;
  if (entry.state === "working" && entry.via === "terminal" && !entry.text?.trim()) return `${prefix} · Typed in terminal`;
  return `${prefix} · ${STATE_WORDS[entry.state] ?? "Gone"}`;
}

/** now, 5m, 3h, 2d: since the reply, else since the prompt. */
export function shortAge(entry: Pick<PromptLogListEntry, "replied_unix_ms" | "created_unix_ms">, now: number): string {
  const ms = entry.replied_unix_ms ?? entry.created_unix_ms;
  if (!(ms > 0)) return "";
  const minutes = Math.floor(Math.max(0, now - ms) / 60_000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}

/** How many pages a read follows on its own to reach every open prompt and unread reply herdr
 *  counts: herdr keeps 500 prompts, a page holds 200 of them or 512 KiB. */
export const AUTO_PAGES = 5;

/** One machine's log read page by page from the newest: at least pages pages, and on (to
 *  AUTO_PAGES) while the entries hold fewer open prompts or unread replies than herdr counts.
 *  An older page herdr refuses ends the read with the pages before it, and why. */
export async function readLog(read: (before: string) => Promise<PromptLogPage>, pages: number): Promise<{ page: PromptLogPage; error?: string }> {
  let page = await read("");
  if (page.error || page.missingFeature) return { page };
  const entries = [...(page.entries ?? [])], seen = new Set(entries.map(entry => entry.id));
  for (let count = 1; page.nextBeforeID && (count < pages || (count < AUTO_PAGES && !holdsCounted(entries, page))); count++) {
    const next = await read(page.nextBeforeID);
    if (next.error) return { page: { ...page, entries }, error: next.error };
    // A prompt added between two pages moves the older ones down: one may come twice.
    for (const entry of next.entries ?? []) if (!seen.has(entry.id)) { seen.add(entry.id); entries.push(entry); }
    page = next;
  }
  return { page: { ...page, entries } };
}

function holdsCounted(entries: PromptLogListEntry[], counts: Pick<PromptLogPage, "open" | "unread">): boolean {
  let open = 0, unread = 0;
  for (const entry of entries) if (isOpen(entry)) open++; else if (!entry.read) unread++;
  return open >= counts.open && unread >= counts.unread;
}

/** One machine's read: its pages (asked for with guests' prompts when guests), why an older page
 *  or the whole read failed, or both. */
export interface PromptLogRead { machine: PromptLogMachine; guests: boolean; page?: PromptLogPage; error?: string }

export interface PromptLogMerge {
  batches: Map<string, PromptLogBatch>;
  /** Machines whose log could not be (wholly) read, by label, with why. */
  errors: { label: string; error: string }[];
  /** false when the connected herdr has no prompt log (the feature hides); undefined when its
   *  read failed and says nothing about it. */
  supported: boolean | undefined;
}

/** The board a page is shown for: its machine and session. */
export interface PromptLogScope { machineID: string; session: string }

/** A refresh's reads over the last batches, for the board scope shows: a machine that failed
 *  keeps its last entries, as does one whose page is another board's (Desk moved on before the
 *  page heard); one without the feature and one no longer listed go. */
export function mergeReads(previous: Map<string, PromptLogBatch>, reads: PromptLogRead[], scope: PromptLogScope): PromptLogMerge {
  const batches = new Map<string, PromptLogBatch>(), errors: PromptLogMerge["errors"] = [];
  let supported: boolean | undefined;
  const keep = (machine: PromptLogMachine) => { const last = previous.get(machine.alias); if (last) batches.set(machine.alias, { ...last, machine }); };
  for (const { machine, guests, page, error } of reads) {
    if (page && (page.machineID !== scope.machineID || page.session !== scope.session)) { keep(machine); continue; }
    const missing = !!page?.missingFeature;
    if (machine.alias === "") supported = missing ? false : page && !page.error ? true : supported;
    if (missing) continue;
    if (!page || page.error) {
      keep(machine);
      errors.push({ label: machine.label, error: error ?? page?.error ?? "" });
      continue;
    }
    batches.set(machine.alias, { machine, entries: page.entries ?? [], open: page.open, unread: page.unread, guests, older: page.nextBeforeID ?? "" });
    if (error) errors.push({ label: machine.label, error });
  }
  return { batches, errors, supported };
}

/** A Mark read sent to one machine: entries ids, or all its finished ones when null. */
export interface PromptLogMark { alias: string; ids: string[] | null }

/** The batches with mark's replies read, herdr's unread count lowered to match. */
export function markReadLocally(batches: Map<string, PromptLogBatch>, { alias, ids }: PromptLogMark): Map<string, PromptLogBatch> {
  const batch = batches.get(alias);
  if (!batch) return batches;
  let marked = 0;
  const entries = batch.entries.map(entry => {
    if (!canMarkRead(entry) || (ids !== null && !ids.includes(entry.id))) return entry;
    marked++;
    return { ...entry, read: true };
  });
  const next = new Map(batches);
  next.set(alias, { ...batch, entries, unread: ids === null ? 0 : Math.max(0, batch.unread - marked) });
  return next;
}

/** The batches with marks applied: the last reads with the marks still being sent over them (what
 *  is shown), or with the marks herdr took (what is kept: a refused one leaves its replies
 *  unread). */
export function withMarks(batches: Map<string, PromptLogBatch>, marks: Iterable<PromptLogMark>): Map<string, PromptLogBatch> {
  for (const mark of marks) batches = markReadLocally(batches, mark);
  return batches;
}

/** The clocks made, each painted on every change from when it is made: a toolbar inserts its
 *  clock only once its other symbols load, and may put a bar it took out back. A clock is let go
 *  when nothing else holds it. */
export class PromptLogClocks<T extends object> {
  private readonly refs = new Set<WeakRef<T>>();
  add(clock: T) { this.refs.add(new WeakRef(clock)); }
  *[Symbol.iterator](): Generator<T> {
    for (const ref of this.refs) {
      const clock = ref.deref();
      if (clock) yield clock; else this.refs.delete(ref);
    }
  }
}

/** What "Mark all read" sends to each machine with an unread reply shown: null (`all: true`)
 *  when guests' prompts are included, else the ids of the shown unread replies, as `all` would
 *  also mark the hidden guests' ones read. */
export function markAllTargets(batches: Map<string, PromptLogBatch>, includeGuests: boolean): Map<string, string[] | null> {
  const targets = new Map<string, string[] | null>();
  for (const [alias, batch] of batches) {
    const ids = batch.entries.filter(entry => canMarkRead(entry) && (includeGuests || entry.author !== "guest")).map(entry => entry.id);
    if (ids.length) targets.set(alias, includeGuests ? null : ids);
  }
  return targets;
}

// Prompt history (D3 "Sections"): the owner's recent prompts from every machine, as herdrup's
// PromptLogBoard (HerdrKit/PromptLog.swift) and PromptLogStore (App/PromptLogView.swift) sort them.
// No DOM here: promptLog.ts draws it.
import { initial, nameFace, shownName } from "./agentPresentation";
import { earliestTurnStart, maySayTheSame } from "./chatJumpMine";
import { errorText } from "./errors";
import type { PeerSummary, PromptLogListEntry, PromptLogPage, SavedMachineStatus } from "./mygo";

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
  /** How many pages the entries were read from: Show older asks for one more. */
  pages: number;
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

/** The agent a prompt went to, across machines: its machine and stable terminal. */
function agentKey(machine: PromptLogMachine, entry: Pick<PromptLogListEntry, "terminal_id">): string {
  return `${machine.alias}|${entry.terminal_id}`;
}

/** Every machine's entries, guests' left out unless includeGuests, newest first, in sections.
 *  The open sections show one prompt per agent (owner, 2026-12-01: you wait on an agent, not on
 *  each prompt sent while it worked): the one that needs you if any, else its newest. The
 *  others come back as replies once the agent answers them. */
export function buildBoard(batches: Iterable<PromptLogBatch>, includeGuests: boolean): PromptLogBoard {
  const items: PromptLogItem[] = [];
  for (const batch of batches) for (const entry of batch.entries) {
    if (entry.author === "guest" && !includeGuests) continue;
    items.push({ key: `${batch.machine.alias}|${entry.id}`, machine: batch.machine, entry });
  }
  items.sort((a, b) => b.entry.created_unix_ms - a.entry.created_unix_ms || (a.key < b.key ? 1 : a.key > b.key ? -1 : 0));
  const shown = new Map<string, PromptLogItem>();
  for (const item of items) {
    if (!isOpen(item.entry)) continue;
    const agent = agentKey(item.machine, item.entry);
    const current = shown.get(agent);
    if (!current || item.entry.needs_you && !current.entry.needs_you) shown.set(agent, item);
  }
  const board: PromptLogBoard = { needsYou: [], working: [], newReplies: [], earlier: [] };
  for (const item of items) {
    if (isOpen(item.entry) && shown.get(agentKey(item.machine, item.entry)) !== item) continue;
    board[classify(item.entry)].push(item);
  }
  return board;
}

/** What the clock and the dialog show, built once per change of the batches or the guest filter. */
export interface PromptLogView {
  board: PromptLogBoard;
  /** The clock's badge: what waits on the owner, the unread replies herdr counts (those on pages
   *  not read included) and the prompts shown waiting on an answer. Working prompts are not. */
  count: number;
  /** Whether a machine has older entries than those read. */
  older: boolean;
}

export function promptLogView(batches: Map<string, PromptLogBatch>, includeGuests: boolean): PromptLogView {
  let count = 0, older = false;
  for (const batch of batches.values()) { count += batchCount(batch, includeGuests); older ||= batch.older !== ""; }
  return { board: buildBoard(batches.values(), includeGuests), count, older };
}

/** One machine's unread replies (herdr's count when it was read with the guest filter shown, else,
 *  until the read the filter's change asks for, those among the entries) and its agents shown
 *  needing the owner. herdr counts no needs-you, so those come from the entries read. */
function batchCount(batch: PromptLogBatch, includeGuests: boolean): number {
  const shown = batch.entries.filter(entry => includeGuests || entry.author !== "guest");
  const needsYou = new Set(shown.filter(entry => classify(entry) === "needsYou").map(entry => entry.terminal_id)).size;
  if (batch.guests === includeGuests) return batch.unread + needsYou;
  return needsYou + shown.filter(canMarkRead).length;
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

/** An agent no longer on the board, named and drawn as the board would (agentPresentation.ts):
 *  when the entry carries its name, as the board shows it (a saved machine's agent's
 *  `<alias>/<name>`, the alias replaced by machineLabel, the label that machine's agents report,
 *  when it has one) with that name's initial and tint; else its kind or pane, its initial on no
 *  tint (null). */
export function historicalAgent(alias: string, machineLabel: string, entry: Pick<PromptLogListEntry, "agent_name" | "agent" | "pane_id">): { name: string; initial: string; tint: number | null } {
  const name = entry.agent_name?.trim();
  if (!name) {
    const kind = entry.agent?.trim() || entry.pane_id;
    return { name: kind, initial: initial(kind), tint: null };
  }
  const shown = shownName(qualifiedID(alias, name), alias, machineLabel);
  return { name: shown, ...nameFace(shown) };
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

/** One machine's log as read: its pages, how many (0 when the first page answered an error or
 *  missingFeature), and why an older page failed, when one did. */
export interface PromptLogPages { page: PromptLogPage; pages: number; error?: string }

/** How many times a read starts over from the newest page when the log changed under it. */
const READ_RESTARTS = 2;

/** One machine's log read page by page from the newest: at least pages pages, and on (to
 *  AUTO_PAGES) while the entries hold fewer open prompts or unread replies than herdr counts. Its
 *  rows and counts are all of one revision: a page of a later one (the log changed between two
 *  reads, a Mark read say) starts the read over from the newest page, READ_RESTARTS times, and
 *  then ends it with the pages before it, as an older page herdr refuses, or whose read fails,
 *  does (pages: how many), with why. A row of an older revision would count a reply read since as
 *  unread, or the newer count would take in a reply its rows leave out. */
export async function readLog(read: (before: string) => Promise<PromptLogPage>, pages: number): Promise<PromptLogPages> {
  let page = await read("");
  if (page.error || page.missingFeature) return { page, pages: 0 };
  for (let restarts = 0; ; restarts++) {
    const revision = page.revision, entries = [...(page.entries ?? [])], seen = new Set(entries.map(entry => entry.id));
    let count = 1, changed = false;
    for (; page.nextBeforeID && (count < pages || (count < AUTO_PAGES && !holdsCounted(entries, page))); count++) {
      let next: PromptLogPage;
      try { next = await read(page.nextBeforeID); }
      catch (error) { return { page: { ...page, entries }, pages: count, error: errorText(error) }; }
      if (next.error) return { page: { ...page, entries }, pages: count, error: next.error };
      if (next.revision !== revision) { changed = true; break; }
      // One revision's pages never repeat a row; a herdr without revisions may.
      for (const entry of next.entries ?? []) if (!seen.has(entry.id)) { seen.add(entry.id); entries.push(entry); }
      page = next;
    }
    if (!changed || restarts === READ_RESTARTS) return { page: { ...page, entries }, pages: count };
    let newest: PromptLogPage;
    try { newest = await read(""); }
    catch (error) { return { page: { ...page, entries }, pages: count, error: errorText(error) }; }
    if (newest.error || newest.missingFeature) return { page: { ...page, entries }, pages: count, error: newest.error };
    page = newest;
  }
}

function holdsCounted(entries: PromptLogListEntry[], counts: Pick<PromptLogPage, "open" | "unread">): boolean {
  let open = 0, unread = 0;
  for (const entry of entries) if (isOpen(entry)) open++; else if (!entry.read) unread++;
  return open >= counts.open && unread >= counts.unread;
}

/** One machine's read, asked for with guests' prompts when guests: its pages, or why none could
 *  be read. */
export type PromptLogRead = { machine: PromptLogMachine; guests: boolean } & (PromptLogPages | { page?: undefined; pages?: undefined; error: string });

export interface PromptLogMerge {
  batches: Map<string, PromptLogBatch>;
  /** Machines whose log could not be (wholly) read, by label, with why. */
  errors: { label: string; error: string }[];
  /** false when the connected herdr has no prompt log (the feature hides); undefined when its
   *  read failed and says nothing about it. */
  supported: boolean | undefined;
  /** The machines whose entries this read replaced. */
  fresh: Set<string>;
}

/** The board a page is shown for: its machine and session. */
export interface PromptLogScope { machineID: string; session: string }

/** How long a federated peer that answered `missingFeature` is skipped before being re-probed
 *  (unless its saved-machine status/reachability changes sooner). */
export const UNSUPPORTED_PEER_REPROBE_MS = 10 * 60_000;

export interface PromptLogFailure { alias: string; label: string; error: string }

/** Which machines a refresh pass should actually query: optionally restricted to `filterAliases`
 *  (e.g. local `""` on `prompt_log.changed`, or marked aliases after `markRead`), and skipping
 *  federated peers known to lack `prompt_log` until `UNSUPPORTED_PEER_REPROBE_MS` has elapsed
 *  unless `includeUnsupported` is true (e.g. explicit popover open). */
export function selectRefreshMachines(
  machines: readonly PromptLogMachine[],
  unsupportedPeers: ReadonlyMap<string, number>,
  now: number,
  filterAliases?: ReadonlySet<string>,
  includeUnsupported = false,
): PromptLogMachine[] {
  return machines.filter(machine => {
    if (filterAliases && !filterAliases.has(machine.alias)) return false;
    if (!includeUnsupported && machine.alias !== "") {
      const seenAt = unsupportedPeers.get(machine.alias);
      if (seenAt !== undefined && now - seenAt < UNSUPPORTED_PEER_REPROBE_MS) return false;
    }
    return true;
  });
}

/** Updates the unsupported-peer cache from a refresh pass's reads for `scope`. When `started` and
 *  `clearedSeq` are supplied, a stale `missingFeature` from a pass started before that peer was
 *  cleared (e.g. on reconnect) is ignored so it cannot re-poison the peer and block its re-probe. */
export function updateUnsupportedPeers(
  previous: ReadonlyMap<string, number>,
  reads: readonly PromptLogRead[],
  scope: PromptLogScope,
  now: number,
  started?: number,
  clearedSeq?: ReadonlyMap<string, number>,
): Map<string, number> {
  let next: Map<string, number> | null = null;
  const ensure = () => (next ??= new Map(previous));
  for (const read of reads) {
    const alias = read.machine.alias;
    if (!alias || read.page === undefined) continue;
    if (read.page.machineID !== scope.machineID || read.page.session !== scope.session) continue;
    if (read.page.missingFeature) {
      if (started !== undefined && (clearedSeq?.get(alias) ?? 0) > started) continue;
      ensure().set(alias, now);
    } else if (!read.page.error && previous.has(alias)) {
      ensure().delete(alias);
    }
  }
  return next ?? new Map(previous);
}

function clearReconnectedEntries<T>(
  previous: ReadonlyMap<string, number>,
  prevItems: readonly T[],
  nextItems: readonly T[],
  key: (item: T) => string,
  changed: (before: T, after: T) => boolean,
  isReachable: (item: T) => boolean,
  pruneRemoved: boolean,
): { map: Map<string, number>; cleared: string[] } {
  const map = new Map(previous);
  const cleared: string[] = [];
  const prevByKey = new Map(prevItems.map(item => [key(item), item]));
  const nextKeys = pruneRemoved ? new Set<string>() : null;
  for (const after of nextItems) {
    const id = key(after);
    nextKeys?.add(id);
    const before = prevByKey.get(id);
    if (!before || changed(before, after)) {
      // One that went away answers nothing new: it is asked again once it is back.
      if (isReachable(after)) {
        map.delete(id);
        cleared.push(id);
      }
    }
  }
  if (nextKeys) {
    for (const alias of previous.keys()) {
      if (!nextKeys.has(alias)) map.delete(alias);
    }
  }
  return { map, cleared };
}

/** Clears cached unsupported peers whose live `PeerSummary.reachability` became `"reachable"` (from
 *  `boardChanged` -> `Desk.peers()`), and also reports peers that transitioned to `"reachable"`
 *  even when `previous` is empty so `readPeers` stamps `unsupportedClearedSeq` and blocks a stale
 *  first-probe `missingFeature` from poisoning a peer that upgraded mid-probe (herdrup#1451 parity).
 *  Entries absent from `nextPeers` (e.g. a federated machine that currently has no agents on the
 *  board) are left untouched; `clearReconnectedUnsupportedPeers` handles removed saved machines (#1309). */
export function clearReconnectedPeers(
  previous: ReadonlyMap<string, number>,
  prevPeers: readonly Pick<PeerSummary, "alias" | "reachability">[],
  nextPeers: readonly Pick<PeerSummary, "alias" | "reachability">[],
): { map: Map<string, number>; cleared: string[] } {
  return clearReconnectedEntries(
    previous,
    prevPeers,
    nextPeers,
    p => p.alias,
    (before, after) => before.reachability !== after.reachability,
    p => p.reachability === "reachable",
    false,
  );
}

/** Clears cached unsupported peers that are reachable after a change of their saved-machine status
 *  or reachability (e.g. peer restarted/upgraded and reconnected) or that were removed from
 *  `nextSaved`. Also reports saved
 *  machines that transitioned to `federationReachability === "reachable"` even when `previous` is
 *  empty so `machineStatusChanged` stamps `unsupportedClearedSeq` for idle saved machines absent
 *  from `Desk.peers()` (#1325). */
export function clearReconnectedUnsupportedPeers(
  previous: ReadonlyMap<string, number>,
  prevSaved: readonly Pick<SavedMachineStatus, "profileID" | "savedState" | "federationReachability">[],
  nextSaved: readonly Pick<SavedMachineStatus, "profileID" | "savedState" | "federationReachability">[],
): { map: Map<string, number>; cleared: string[] } {
  return clearReconnectedEntries(
    previous,
    prevSaved,
    nextSaved,
    s => s.profileID,
    (before, after) => before.savedState !== after.savedState || before.federationReachability !== after.federationReachability,
    s => s.federationReachability === "reachable",
    true,
  );
}

/** Merges per-machine read errors across partial refreshes so a local-only `prompt_log.changed`
 *  pass keeps any active error banners from non-refreshed peers while clearing removed peers. */
export function mergeFailures(
  previous: ReadonlyMap<string, PromptLogFailure>,
  reads: readonly PromptLogRead[],
  scope: PromptLogScope,
  activeMachines: readonly PromptLogMachine[],
): Map<string, PromptLogFailure> {
  const active = new Map(activeMachines.map(m => [m.alias, m]));
  const next = new Map<string, PromptLogFailure>();
  for (const [alias, failure] of previous) {
    const machine = active.get(alias);
    if (machine) next.set(alias, { ...failure, label: machine.label });
  }
  for (const read of reads) {
    const { machine } = read;
    if (!active.has(machine.alias)) continue;
    if (read.page === undefined) {
      next.set(machine.alias, { alias: machine.alias, label: machine.label, error: read.error });
      continue;
    }
    const { page, error } = read;
    if (page.machineID !== scope.machineID || page.session !== scope.session) continue;
    if (page.missingFeature) {
      next.delete(machine.alias);
    } else if (page.error) {
      next.set(machine.alias, { alias: machine.alias, label: machine.label, error: error ?? page.error });
    } else if (error) {
      next.set(machine.alias, { alias: machine.alias, label: machine.label, error });
    } else {
      next.delete(machine.alias);
    }
  }
  return next;
}

/** A refresh's reads over the last batches, for the board scope shows: a machine that failed
 *  keeps its last entries, as does one whose page is another board's (Desk moved on before the
 *  page heard); one without the feature and one no longer listed go. When `keepMachines` is
 *  supplied (partial refresh, e.g. local-only `prompt_log.changed`), active machines not queried
 *  in `reads` keep their previous batches. */
export function mergeReads(previous: Map<string, PromptLogBatch>, reads: PromptLogRead[], scope: PromptLogScope, keepMachines?: readonly PromptLogMachine[]): PromptLogMerge {
  const batches = new Map<string, PromptLogBatch>(), errors: PromptLogMerge["errors"] = [], fresh = new Set<string>();
  let supported: boolean | undefined;
  const keep = (machine: PromptLogMachine) => { const last = previous.get(machine.alias); if (last) batches.set(machine.alias, { ...last, machine }); };
  const readAliases = new Set(reads.map(read => read.machine.alias));
  if (keepMachines) {
    for (const machine of keepMachines) {
      if (!readAliases.has(machine.alias)) keep(machine);
    }
  }
  for (const read of reads) {
    const { machine, guests } = read;
    if (read.page === undefined) {
      keep(machine);
      errors.push({ label: machine.label, error: read.error });
      continue;
    }
    const { page, pages, error } = read;
    if (page.machineID !== scope.machineID || page.session !== scope.session) { keep(machine); continue; }
    if (machine.alias === "") supported = page.missingFeature ? false : page.error ? supported : true;
    if (page.missingFeature) continue;
    if (page.error) {
      keep(machine);
      errors.push({ label: machine.label, error: error ?? page.error });
      continue;
    }
    batches.set(machine.alias, { machine, entries: page.entries ?? [], open: page.open, unread: page.unread, guests, older: page.nextBeforeID ?? "", pages });
    fresh.add(machine.alias);
    if (error) errors.push({ label: machine.label, error });
  }
  return { batches, errors, supported, fresh };
}

/** The pages each machine's next read asks for at least after Show older: one more than it has
 *  loaded (than its last Show older asked for, while that read is out) for each machine with
 *  older entries; the others keep theirs. */
export function olderPages(batches: Map<string, PromptLogBatch>, least: Map<string, number>): Map<string, number> {
  const next = new Map(least);
  for (const [alias, batch] of batches) if (batch.older) next.set(alias, Math.max(batch.pages, least.get(alias) ?? 1) + 1);
  return next;
}

/** A Mark read sent to one machine: the finished replies shown read here, by id, sent as those
 *  ids or, when all, as `all: true`. herdr's all marks every reply finished when it runs the
 *  write; only those shown when it was sent show read here, so a reply that finishes after it
 *  stays new. acked is when herdr took it, on the sequence reads are started on; undefined while
 *  it is being sent. */
export interface PromptLogMark { alias: string; ids: string[]; all: boolean; acked?: number }

/** The marks still shown over the reads once a read started at started is merged: those being
 *  sent, and those herdr took until a read of their machine started after confirms them. A read
 *  started before may still show the replies unread, and a failed read keeps such a batch. */
export function settleMarks(marks: PromptLogMark[], merge: Pick<PromptLogMerge, "batches" | "fresh">, started: number): PromptLogMark[] {
  return marks.filter(mark => mark.acked === undefined || (merge.batches.has(mark.alias) && !(merge.fresh.has(mark.alias) && started > mark.acked)));
}

/** The batches with mark's replies read. herdr's unread count is lowered by those the batch still
 *  shows unread (herdr never unmarks a reply: one shown read is off the count already), and never
 *  below the unread replies still shown. */
export function markReadLocally(batches: Map<string, PromptLogBatch>, { alias, ids }: PromptLogMark): Map<string, PromptLogBatch> {
  const batch = batches.get(alias);
  if (!batch) return batches;
  const marking = new Set(ids);
  let marked = 0, unread = 0;
  const entries = batch.entries.map(entry => {
    if (!canMarkRead(entry)) return entry;
    if (!marking.has(entry.id)) { unread++; return entry; }
    marked++;
    return { ...entry, read: true };
  });
  if (!marked) return batches;
  const next = new Map(batches);
  next.set(alias, { ...batch, entries, unread: Math.max(batch.unread - marked, unread) });
  return next;
}

/** The batches with marks applied: the last reads with the marks still shown over them (being
 *  sent, or taken and not yet confirmed by a read). */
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
  delete(clock: T) {
    for (const ref of this.refs) {
      const current = ref.deref();
      if (!current || current === clock) this.refs.delete(ref);
    }
  }
  *[Symbol.iterator](): Generator<T> {
    for (const ref of this.refs) {
      const clock = ref.deref();
      if (clock) yield clock; else this.refs.delete(ref);
    }
  }
}

/** What a Mark read sends for items to each of their machines: their ids, and `all: true` when
 *  all (Mark all read on the replies shown with guests' prompts included; without them, `all`
 *  would also mark the hidden guests' replies read). Either way only those items show read here. */
export function markTargets(items: readonly PromptLogItem[], all: boolean): PromptLogMark[] {
  const byMachine = new Map<string, string[]>();
  for (const { machine, entry } of items) byMachine.set(machine.alias, [...(byMachine.get(machine.alias) ?? []), entry.id]);
  return Array.from(byMachine, ([alias, ids]) => ({ alias, ids, all }));
}

/** Whether Open must leave entry unoutlined for a twin (chatJumpMine OpenedPrompt.twinned), from
 *  the same machine's log rows read from its newest (`entries`, `older` the cursor of the page
 *  older than them, "" at the log's end): true where the log holds another prompt of the same
 *  agent (same terminal, else pane), of any origin and state, that may have its words
 *  (maySayTheSame) and whose reply preview is entry's or unknown (none recorded, not replied): no
 *  stamp tells such a twin's turn from entry's (owner 2026-12-02: identical twins never get an
 *  outline). A twin replied with another preview stays apart: the preview tells their turns
 *  apart. Every later row is read (newest first), but a later app send (via "chat", logged as
 *  herdr sends it) made after entry's recorded completion is not one (#810): its turn starts
 *  after entry's window closed, so it can't be the turn Open picks. A terminal prompt is logged
 *  on detection, possibly after its turn started, so it stays twin evidence. Earlier rows are
 *  checked back to the anchor:
 *  the newest same-agent row sent before entry whose completion was recorded before entry's
 *  send. One agent takes its input in order, so whatever was sent before the anchor ran (or was
 *  dropped) before the anchor completed, before entry was sent: its turn can't start in entry's
 *  send..completion window. A restart drops the old process's pending input (those rows go Gone,
 *  #629), so it brings no later turn either. Rows past the anchor are not twin evidence and need
 *  no check. With no anchor read and older pages left, "unbounded": read older pages and ask
 *  again (twinnedReading). With no anchor at the log's end, true: herdr evicts rows (a 500-row
 *  cap, an age limit), so an ended log proves only that the retained rows ended, not that no twin
 *  was sent before them (owner 2026-12-02: never a wrong outline). */
export function twinned(entries: readonly PromptLogListEntry[], older: string, entry: PromptLogListEntry): boolean | "unbounded" {
  const agent = (row: PromptLogListEntry) => entry.terminal_id ? row.terminal_id === entry.terminal_id : row.pane_id === entry.pane_id;
  const twin = (row: PromptLogListEntry) => maySayTheSame(row, entry) && (row.state !== "replied" || !row.reply || row.reply === entry.reply)
    && !(row.via === "chat" && entry.replied_unix_ms !== undefined && row.created_unix_ms > entry.replied_unix_ms);
  const rows = entries.filter(row => row.id !== entry.id && agent(row));
  let anchor: PromptLogListEntry | null = null;
  for (const row of rows) if (row.created_unix_ms < entry.created_unix_ms && row.replied_unix_ms !== undefined && row.replied_unix_ms < entry.created_unix_ms && (!anchor || row.created_unix_ms > anchor.created_unix_ms)) anchor = row;
  // A row sent in the anchor's millisecond may have been taken after it.
  if (rows.some(row => row !== anchor && (!anchor || row.created_unix_ms >= anchor.created_unix_ms) && twin(row))) return true;
  return anchor ? false : older !== "" ? "unbounded" : true;
}

/** twinned over the log read so far (batch), reading older pages (`read`, by cursor) while it is
 *  unbounded, up to AUTO_PAGES pages in all: true when the limit is reached first, when a page
 *  fails or answers an error, and with no batch (nothing read: anything may be a twin). */
export async function twinnedReading(batch: PromptLogBatch | undefined, entry: PromptLogListEntry, read: (before: string) => Promise<PromptLogPage>): Promise<boolean> {
  if (!batch) return true;
  const entries = [...batch.entries], seen = new Set(entries.map(row => row.id));
  let older = batch.older;
  for (let pages = batch.pages; ; pages++) {
    const verdict = twinned(entries, older, entry);
    if (verdict !== "unbounded") return verdict;
    if (pages >= AUTO_PAGES) return true;
    let page: PromptLogPage;
    try { page = await read(older); }
    catch { return true; }
    if (page.error || page.missingFeature) return true;
    for (const row of page.entries ?? []) if (!seen.has(row.id)) { seen.add(row.id); entries.push(row); }
    older = page.nextBeforeID ?? "";
  }
}

/** An agent's chat page: its pane on a board (session "" or "default" for the default one). */
export interface PromptLogChat {
  machineID: string; session: string; paneID: string;
  /** The turns the chat draws that could be this logged reply's, by the id of the entry that
   *  starts each (chatJumpMine drawnTurns); a chat that has not landed (still loading, timed
   *  out, failed) draws none, so its replies stay unread. */
  turns: (entry: PromptLogListEntry) => readonly string[];
}

/** Read once seen: the finished replies of the agent whose chat the owner sees are marked read
 *  when the chat shows, and as more of them finish while it shows. Each reply is sent once while
 *  that chat stays shown (being sent, taken, or refused: a refused one stays unread until the
 *  chat shows again); a reply's agent is the board's (promptAgent), so a prompt is never marked
 *  from another pane's chat. */
export class PromptLogAutoRead {
  /** `alias|id` keys sent while the chat shown (its pane id, "" for none) shows. */
  private shown = "";
  private readonly sent = new Set<string>();

  /** The replies to mark read now: chat is the chat the owner sees (null when none shows, the
   *  window is hidden or not focused), batches the log as shown (marks applied). */
  next(chat: PromptLogChat | null, scope: PromptLogScope, batches: Iterable<PromptLogBatch>, agents: PromptLogAgents<{ id: string }>): PromptLogItem[] {
    const shown = this.show(chat, scope);
    if (!shown) return [];
    const log = [...batches], evidence = new DrawnEvidence(shown, log, agents);
    const items: PromptLogItem[] = [];
    for (const batch of log) for (const entry of batch.entries) {
      const item = { key: `${batch.machine.alias}|${entry.id}`, machine: batch.machine, entry };
      if (this.takes(item, evidence)) items.push(item);
    }
    return items;
  }

  /** Open on item while chat shows (focused or not: the owner just chose to read it): item, when
   *  it is a reply of that chat's agent not yet sent. batches: the log as shown. */
  open(chat: PromptLogChat | null, scope: PromptLogScope, item: PromptLogItem, batches: Iterable<PromptLogBatch>, agents: PromptLogAgents<{ id: string }>): PromptLogItem[] {
    const shown = this.show(chat, scope);
    return shown && this.takes(item, new DrawnEvidence(shown, batches, agents)) ? [item] : [];
  }

  /** chat when it is on scope's board (null otherwise); another chat starts over. */
  private show(chat: PromptLogChat | null, scope: PromptLogScope): PromptLogChat | null {
    const session = (name: string) => name === "default" ? "" : name;
    const shown = chat && chat.machineID === scope.machineID && session(chat.session) === session(scope.session) ? chat : null;
    const pane = shown?.paneID ?? "";
    if (pane !== this.shown) { this.shown = pane; this.sent.clear(); }
    return shown;
  }

  /** Whether item goes now: a finished reply of the shown chat's agent, not sent yet, whose turn
   *  the chat provably draws (DrawnEvidence). */
  private takes(item: PromptLogItem, evidence: DrawnEvidence): boolean {
    if (!canMarkRead(item.entry) || this.sent.has(item.key) || !evidence.ofChat(item)) return false;
    if (!evidence.proves(item)) return false;
    this.sent.add(item.key);
    return true;
  }
}

/** An alike group's key (DrawnEvidence), its index's and its lookup's: the machine and herdr's
 *  preview of the reply. */
function alikeKey(item: PromptLogItem): string {
  return `${item.machine.alias}\n${item.entry.reply ?? ""}`;
}

/** What one auto-read decision knows of the chat's drawn turns: each entry's candidate turns
 *  (PromptLogChat.turns) are read at most once, and the log at most once.
 *  A preview matching a drawn turn proves the text, not whose turn it is: the agent's entries
 *  with the same preview (two queued copies of a prompt both answered "Done.", or long replies
 *  that differ past herdr's cut) compete for the drawn turns, and each turn is one entry's. Such
 *  an entry is proven only when every largest assignment of alike entries (same machine, agent
 *  and preview, read or not) to distinct candidate turns gives it one, that is, when the turns
 *  can't be accounted for without it. A separate run of the prompt, outside the entry's turn
 *  window, shares no turn with it and does not compete. Only the log's loaded pages are known:
 *  while a machine has older pages unread, an entry there could own a turn of any entry in the
 *  reply's connected set (the alike entries linked through candidate turns they share), and so
 *  push that turn's holder onto the reply's, unless a loaded entry of the agent finished before
 *  the earliest any member's turn may start (earliestTurnStart: an agent takes its prompts in
 *  order, so every older one finished before that one did, and a turn after an entry's
 *  completion is not its own); otherwise the reply stays unread. */
class DrawnEvidence {
  private readonly turnsOf = new Map<string, readonly string[]>();
  private scanned: { alike: Map<string, PromptLogItem[]>; pages: Map<string, { older: boolean; firstDone: number }> } | null = null;
  /** Each alike group's proven entry keys, by group key. */
  private readonly provenOf = new Map<string, ReadonlySet<string>>();

  /** batches: iterated at most once, when a reply's turn is first weighed. */
  constructor(private readonly chat: PromptLogChat, private readonly batches: Iterable<PromptLogBatch>, private readonly agents: PromptLogAgents<{ id: string }>) {}

  /** Whether item is a reply of the chat's agent (promptAgent). */
  ofChat(item: PromptLogItem): boolean {
    return promptAgent(this.agents, item.machine.alias, item.entry)?.id === this.chat.paneID;
  }

  proves(item: PromptLogItem): boolean {
    if (!this.turns(item).length) return false;
    const key = alikeKey(item), group = this.scan().alike.get(key);
    if (!group) return this.provenIn([item]).has(item.key);
    let proven = this.provenOf.get(key);
    if (!proven) this.provenOf.set(key, proven = this.provenIn(group));
    return proven.has(item.key);
  }

  private turns(item: PromptLogItem): readonly string[] {
    let turns = this.turnsOf.get(item.key);
    if (!turns) this.turnsOf.set(item.key, turns = this.chat.turns(item.entry));
    return turns;
  }

  /** The chat agent's entries with a reply preview, by machine and preview; and per machine,
   *  whether older pages are unread and the earliest recorded completion of the agent's loaded
   *  entries. */
  private scan(): NonNullable<DrawnEvidence["scanned"]> {
    if (this.scanned) return this.scanned;
    const alike = new Map<string, PromptLogItem[]>(), pages = new Map<string, { older: boolean; firstDone: number }>();
    for (const batch of this.batches) {
      const page = { older: batch.older !== "", firstDone: Infinity };
      pages.set(batch.machine.alias, page);
      for (const entry of batch.entries) {
        const item = { key: `${batch.machine.alias}|${entry.id}`, machine: batch.machine, entry };
        if (!this.ofChat(item)) continue;
        if (entry.replied_unix_ms !== undefined) page.firstDone = Math.min(page.firstDone, entry.replied_unix_ms);
        if (!entry.reply) continue;
        const key = alikeKey(item), group = alike.get(key);
        if (group) group.push(item); else alike.set(key, [item]);
      }
    }
    return this.scanned = { alike, pages };
  }

  /** The keys of group's entries every largest assignment to distinct candidate turns gives a
   *  turn: one largest assignment (augmenting paths), then the entries it leaves without a turn
   *  hand theirs on along alternating paths (an entry takes a turn its holder then gives up);
   *  a holder reached that way can be left without one. The rest of the holders are proven,
   *  but for the connected sets (group's entries linked through the candidate turns they share)
   *  an entry on the machine's unread older pages could join (DrawnEvidence). */
  private provenIn(group: readonly PromptLogItem[]): ReadonlySet<string> {
    const owner = new Map<string, PromptLogItem>();
    const assign = (item: PromptLogItem, seen: Set<string>): boolean => {
      for (const turn of this.turns(item)) {
        if (seen.has(turn)) continue;
        seen.add(turn);
        const held = owner.get(turn);
        if (!held || assign(held, seen)) { owner.set(turn, item); return true; }
      }
      return false;
    };
    for (const item of group) assign(item, new Set());
    const holders = new Set(Array.from(owner.values(), item => item.key));
    const spare = group.filter(item => !holders.has(item.key)), reached = new Set(spare.map(item => item.key));
    for (let i = 0; i < spare.length; i++) {
      for (const turn of this.turns(spare[i]!)) {
        const held = owner.get(turn);
        if (held && !reached.has(held.key)) { reached.add(held.key); spare.push(held); }
      }
    }
    const proven = new Set([...holders].filter(key => !reached.has(key)));
    const page = this.scan().pages.get(group[0]!.machine.alias);
    if (!page?.older) return proven;
    for (const set of sharedSets(group, item => this.turns(item)))
      if (set.some(item => !(page.firstDone < earliestTurnStart(item.entry)))) for (const item of set) proven.delete(item.key);
    return proven;
  }
}

/** group split into its connected sets: items linked through the turns they share (`turns`).
 *  Each turn's sharer list is walked once, as a turn is in one connected set, so the walk is
 *  linear in the links however many items share a turn. */
export function sharedSets<T extends { readonly key: string }>(group: readonly T[], turns: (item: T) => Iterable<string>): T[][] {
  const sharing = new Map<string, T[]>();
  for (const item of group) for (const turn of turns(item)) {
    const sharers = sharing.get(turn);
    if (sharers) sharers.push(item); else sharing.set(turn, [item]);
  }
  const linked = new Set<string>(), expanded = new Set<string>(), sets: T[][] = [];
  for (const first of group) {
    if (linked.has(first.key)) continue;
    linked.add(first.key);
    const set = [first];
    for (let i = 0; i < set.length; i++) for (const turn of turns(set[i]!)) {
      if (expanded.has(turn)) continue;
      expanded.add(turn);
      for (const next of sharing.get(turn)!) if (!linked.has(next.key)) { linked.add(next.key); set.push(next); }
    }
    sets.push(set);
  }
  return sets;
}

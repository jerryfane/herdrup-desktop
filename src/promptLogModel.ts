// Prompt history (D3 "Sections"): the owner's recent prompts from every machine, as herdrup's
// PromptLogBoard (HerdrKit/PromptLog.swift) and PromptLogStore (App/PromptLogView.swift) sort them.
// No DOM here: promptLog.ts draws it.
import type { PromptLogListEntry, PromptLogPage } from "./mygo";

export type PromptLogSection = "needsYou" | "working" | "newReplies" | "earlier";

/** A machine the log is read from: "" the connected herdr, else a saved machine's alias. */
export interface PromptLogMachine { alias: string; label: string }

/** One machine's entries as last read. */
export interface PromptLogBatch { machine: PromptLogMachine; entries: PromptLogListEntry[] }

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

/** The clock's badge: open prompts and unread replies. */
export function badgeCount(board: PromptLogBoard): number {
  return board.needsYou.length + board.working.length + board.newReplies.length;
}

/** The badge's text, as the tab badges write it: "" at zero (hidden), "99+" past 99. */
export function badgeText(count: number): string {
  return count <= 0 ? "" : count > 99 ? "99+" : String(count);
}

/** The pane on the connected herdr's board: a saved machine's agents carry its alias
 *  (`<alias>/<pane>`, herdr qualify_remote_id). */
export function qualifiedPaneID(alias: string, paneID: string): string {
  return !alias || paneID.startsWith(`${alias}/`) ? paneID : `${alias}/${paneID}`;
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

/** One machine's read: its page, or why it failed. */
export interface PromptLogRead { machine: PromptLogMachine; page?: PromptLogPage; error?: string }

export interface PromptLogMerge {
  batches: Map<string, PromptLogBatch>;
  /** Machines whose log could not be read, by label, with why. */
  errors: { label: string; error: string }[];
  /** false when the connected herdr has no prompt log (the feature hides); undefined when its
   *  read failed and says nothing about it. */
  supported: boolean | undefined;
}

/** A refresh's reads over the last batches: a machine that failed keeps its last entries, one
 *  without the feature and one no longer listed go. */
export function mergeReads(previous: Map<string, PromptLogBatch>, reads: PromptLogRead[]): PromptLogMerge {
  const batches = new Map<string, PromptLogBatch>(), errors: PromptLogMerge["errors"] = [];
  let supported: boolean | undefined;
  for (const { machine, page, error } of reads) {
    const missing = !!page?.missingFeature;
    if (machine.alias === "") supported = missing ? false : page && !page.error ? true : supported;
    if (missing) continue;
    const failure = error ?? page?.error;
    if (failure || !page) {
      const last = previous.get(machine.alias);
      if (last) batches.set(machine.alias, { machine, entries: last.entries });
      errors.push({ label: machine.label, error: failure ?? "" });
      continue;
    }
    batches.set(machine.alias, { machine, entries: page.entries ?? [] });
  }
  return { batches, errors, supported };
}

/** The batches with entries ids on machine alias (all its finished ones when ids is null) read,
 *  before herdr says so. */
export function markReadLocally(batches: Map<string, PromptLogBatch>, alias: string, ids: string[] | null): Map<string, PromptLogBatch> {
  const batch = batches.get(alias);
  if (!batch) return batches;
  const next = new Map(batches);
  next.set(alias, { ...batch, entries: batch.entries.map(entry => canMarkRead(entry) && (ids === null || ids.includes(entry.id)) ? { ...entry, read: true } : entry) });
  return next;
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

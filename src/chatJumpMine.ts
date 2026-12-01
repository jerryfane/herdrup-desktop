// Chat's up arrow above jump-to-latest (turn-origin contract, owner 2026-11-06): it jumps to the
// owner's previous message, one further up per tap, never to a guest's prompt or one herdr marks
// as not the owner's own request (origin "other": gitmoot, a script, another agent). A host
// without turn origins marks nothing, so the arrow then stops at every owner-authored prompt.
// Prompt history's Open (promptLog.ts) jumps to one logged prompt the same way (promptSpot).
import type { PromptLogListEntry } from "./mygo";
import { TURN_START_KINDS, type Entry } from "./interactionModel";

/** A prompt the owner sent: a user turn that is neither a guest's nor marked `origin: "other"`. */
export function isMine(entry: Entry): boolean {
  return entry.kind === "user" && entry.author !== "guest" && entry.origin !== "other";
}

/** The owner's prompt closest above the view's top edge: the last of `rows` (in transcript
 *  order, each with its top in scroll coordinates) that starts above `viewTop`. A prompt the
 *  previous tap left at the top of the view, or below it, is not above it. */
export function previousMine(rows: { id: string; top: number }[], viewTop: number): string | null {
  for (let i = rows.length - 1; i >= 0; i--) if (rows[i]!.top < viewTop - 1) return rows[i]!.id;
  return null;
}

/** How far a transcript prompt's stamp may lie before its log entry's creation when herdr logged
 *  it on detecting it in the terminal (prompt_log.rs TERMINAL_TEXT_MATCH_WINDOW_MS), and, for a
 *  logged prompt without text, after it. */
export const PROMPT_STAMP_SLOP_MS = 60_000;

/** The earliest a logged prompt's user entry, which starts its turn, may be stamped: its
 *  creation (herdr logs a chat prompt as it sends it), or PROMPT_STAMP_SLOP_MS before it for a
 *  terminal prompt herdr logged on detecting it. Open matches from it (promptSpot), and
 *  auto-read's older-page cutoff weighs it (promptLogModel DrawnEvidence). */
export function earliestTurnStart(prompt: Pick<PromptLogListEntry, "created_unix_ms" | "via">): number {
  return prompt.via === "terminal" ? prompt.created_unix_ms - PROMPT_STAMP_SLOP_MS : prompt.created_unix_ms;
}

/** Where a logged prompt is in the chat's loaded transcript (promptSpot): older pages to load
 *  first, the loaded entries not reaching back to where its stamp may lie ("older"); its user
 *  entry ("found"); the user entry that is it when the transcript is current ("likely": a live
 *  read landed and none is out); user entries with its words none of which is told to be it
 *  ("unsure": its own turn may not be loaded yet); else not in it (yet: a queued prompt enters
 *  it when the agent takes it). */
export type PromptSpot = { kind: "found" | "likely"; id: string } | { kind: "older" } | { kind: "unsure" } | { kind: "absent" };
/** What Open on a prompt history row hands the agent's page to find it by, and auto-read checks
 *  it by: its state, its recorded completion (a finished prompt's turn started by it) and herdr's
 *  preview of its turn's reply. */
export type LoggedPrompt = Pick<PromptLogListEntry, "text" | "text_truncated" | "created_unix_ms" | "via" | "author" | "state" | "replied_unix_ms" | "reply">;

/** The turns the chat draws that could be a logged prompt's, by the id of the entry that starts
 *  each, for marking its reply read unasked. The transcript carries no prompt log id, and the log
 *  and the transcript refresh apart, so no match of prompts alone proves which turn is the
 *  entry's (a repeated prompt, two queued with the same words, a log newer than the transcript).
 *  What proves the owner saw the reply is its content: herdr's preview of the entry's reply
 *  (PromptLogListEntry.reply, the turn's final message, trimmed and cut at 512 bytes) is the
 *  preview of the turn's last reply row, and the chat draws that row (`drawn`, entry ids: Chat
 *  draws a window of the loaded rows, chatWindow.ts), in a turn whose prompt could be the
 *  entry's (Open's bounds, and started by the entry's recorded completion). An earlier reply of
 *  the turn proves nothing: it is not the message herdr previewed; nor does a last loaded row
 *  herdr marks `final: false` (progress, the turn's answer not loaded yet). Turns are read from every
 *  loaded entry, drawn or not; one ends at the next turn start (TURN_START_KINDS, as
 *  groupTranscript groups turns) or an explicit turn end. An entry without a preview (stopped, or
 *  an agent that reports none) has none. Prompt history marks a reply read only once the chat
 *  draws its turn (interaction.ts shownChat), and only when no alike entry could own that turn
 *  instead (promptLogModel DrawnEvidence). */
export function drawnTurns(entries: readonly Entry[], prompt: LoggedPrompt, drawn: ReadonlySet<string>): string[] {
  const preview = prompt.reply ?? "", turns: string[] = [];
  if (!preview) return turns;
  const bounds = promptBounds(prompt);
  let turn = "", last: Entry | null = null;
  const settle = () => {
    if (turn && last && last.final !== false && drawn.has(last.id) && replyPreview(last.text ?? "") === preview) turns.push(turn);
  };
  for (const entry of entries) {
    if (TURN_START_KINDS.has(entry.kind) || entry.kind === "turn_end") {
      settle();
      turn = couldBe(bounds, entry) ? entry.id : "";
      last = null;
    } else if (turn && entry.kind === "reply") {
      last = entry;
    }
  }
  settle();
  return turns;
}

/** The bytes herdr keeps of a reply (prompt_log.rs MAX_REPLY_BYTES). */
const MAX_REPLY_BYTES = 512;
/** Unicode White_Space, what Rust's str::trim strips (String.prototype.trim also strips U+FEFF
 *  and keeps U+0085). Every one is a single UTF-16 unit. */
const RUST_WHITESPACE: ReadonlySet<number> = new Set([
  0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0x85, 0xa0, 0x1680,
  0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a,
  0x2028, 0x2029, 0x202f, 0x205f, 0x3000,
]);

/** reply as herdr previews it in the prompt log: trimmed, then cut to MAX_REPLY_BYTES of UTF-8
 *  on a char boundary (prompt_log.rs truncate_reply), interior whitespace kept. One pass over
 *  the ends and the first MAX_REPLY_BYTES units, however long the reply. */
export function replyPreview(reply: string): string {
  let start = 0, end = reply.length;
  while (start < end && RUST_WHITESPACE.has(reply.charCodeAt(start))) start++;
  while (end > start && RUST_WHITESPACE.has(reply.charCodeAt(end - 1))) end--;
  let at = start, bytes = 0;
  while (at < end) {
    const code = reply.codePointAt(at)!, size = utf8Size(code);
    if (bytes + size > MAX_REPLY_BYTES) break;
    bytes += size;
    at += code < 0x10000 ? 1 : 2;
  }
  return reply.slice(start, at);
}

/** A code point's UTF-8 length; a lone surrogate, which a Rust string can't hold, counts as the
 *  U+FFFD it encodes to. */
function utf8Size(code: number): number {
  return code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
}

/** text with every whitespace run collapsed to one space and the ends trimmed, as herdr compares
 *  prompts (prompt_log.rs collapse_whitespace). */
function collapse(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** A logged prompt's matching inputs, prepared once per lookup: its creation, the earliest stamp
 *  its user entry may have (earliestTurnStart), the latest (its recorded completion, once
 *  finished), its text with whitespace runs collapsed ("" when none is logged yet), and the
 *  author it can't be. */
interface PromptBounds { created: number; from: number; completed: number; terminal: boolean; text: string; truncated: boolean; other: string }

function promptBounds(prompt: LoggedPrompt): PromptBounds {
  return {
    created: prompt.created_unix_ms, from: earliestTurnStart(prompt), completed: prompt.replied_unix_ms ?? Infinity, terminal: prompt.via === "terminal",
    text: collapse(prompt.text ?? ""), truncated: !!prompt.text_truncated,
    other: prompt.author === "guest" ? "owner" : "guest",
  };
}

/** Whether a transcript entry could be the user entry a logged prompt logged: a stamped prompt,
 *  not the other author's, stamped from bounds.from on and by its recorded completion, with the
 *  prompt's text, or, with no text logged yet, within the slop of its creation. */
function couldBe(bounds: PromptBounds, entry: Entry): boolean {
  if (entry.ts_ms <= 0 || entry.kind !== "user" || entry.author === bounds.other || entry.ts_ms < bounds.from || entry.ts_ms > bounds.completed) return false;
  if (!bounds.text) return Math.abs(entry.ts_ms - bounds.created) <= PROMPT_STAMP_SLOP_MS;
  const said = collapse(entry.text ?? "");
  return bounds.truncated ? said.startsWith(bounds.text) : said === bounds.text;
}

/** The transcript user entry a prompt history entry logged. The transcript carries no prompt log
 *  id, so it goes by author and text: not the other author's (an entry naming the owner is not a
 *  guest's prompt, one naming a guest not the owner's), the same text once whitespace runs are
 *  collapsed, or text that starts with the logged text when herdr truncated it (4 KiB). Of those,
 *  the first stamped at or after the entry's creation: herdr logs a chat prompt as it sends it,
 *  and a prompt sent while the agent worked lands when the agent takes it; an older prompt with
 *  the same words is another. Only a terminal prompt, which herdr logs once it detects it, may be
 *  stamped up to PROMPT_STAMP_SLOP_MS before. So it is chosen only once the loaded entries reach
 *  back that far (or nothing older is left): a later prompt with the same words is not it either.
 *  A terminal prompt's text is herdr's only once exactly one prompt was stamped from the idle
 *  before it through its detection's window (prompt_log.rs): of its matches, one or many, those
 *  whose turn still ran when herdr detected it (it ended, at the next turn start or turn end, at
 *  or after the detection) are it or later; the first is it, "likely" while its turn's end is not
 *  loaded (a chat as last read can end mid-turn in an earlier repeat). When every match's turn
 *  had ended (earlier repeats, its own turn not loaded yet, or one that ended that fast: an agent
 *  may stamp a turn's end before herdr's detection), the last is "likely" when it is the fast
 *  turn herdr answered: its turn's last reply row has the logged reply's preview and no other
 *  turn started before the detection. Else none is told apart ("unsure": a read may yet bring its
 *  own turn). A finished prompt's user entry is stamped by its recorded completion: a
 *  later repeat is not it. A logged prompt with no text yet (a terminal prompt herdr has not
 *  resolved) is the user entry stamped nearest its creation, within PROMPT_STAMP_SLOP_MS either
 *  way. Unstamped entries (ts_ms 0) are never it. `hasOlder`: history older than the entries
 *  exists, loadable or not. */
export function promptSpot(entries: readonly Entry[], prompt: LoggedPrompt, hasOlder: boolean): PromptSpot {
  const bounds = promptBounds(prompt), matches: Match[] = [];
  // The last match while its turn runs (running), until a turn starts after it (unfollowed), and
  // while its turn's rows are read (turn: turns split as drawnTurns splits them).
  let oldest = Infinity, running: Match | null = null, unfollowed: Match | null = null, turn: Match | null = null;
  for (const entry of entries) {
    const starts = TURN_START_KINDS.has(entry.kind), ends = starts || entry.kind === "turn_end";
    if (ends) turn = null;
    else if (turn && entry.kind === "reply") turn.reply = entry;
    if (entry.ts_ms <= 0) continue;
    oldest = Math.min(oldest, entry.ts_ms);
    if (running && ends) { running.ended = entry.ts_ms; running = null; }
    if (unfollowed && starts) { unfollowed.next = entry.ts_ms; unfollowed = null; }
    if (couldBe(bounds, entry)) matches.push(running = unfollowed = turn = { entry, ended: Infinity, next: Infinity, reply: null });
  }
  if (hasOlder && oldest > bounds.from) return { kind: "older" };
  if (!matches.length) return { kind: "absent" };
  if (!bounds.text) {
    const off = (match: Match) => Math.abs(match.entry.ts_ms - bounds.created);
    return { kind: "found", id: matches.reduce((best, next) => off(next) < off(best) ? next : best).entry.id };
  }
  const ran = bounds.terminal ? matches.filter(match => match.ended >= bounds.created) : matches;
  if (ran.length) {
    const it = ran.reduce((best, next) => next.entry.ts_ms < best.entry.ts_ms ? next : best);
    return { kind: bounds.terminal && it.ended === Infinity ? "likely" : "found", id: it.entry.id };
  }
  const last = matches[matches.length - 1]!, preview = prompt.reply ?? "", reply = last.reply;
  const answered = !!preview && !!reply && reply.final !== false && replyPreview(reply.text ?? "") === preview;
  return answered && last.next >= bounds.created ? { kind: "likely", id: last.entry.id } : { kind: "unsure" };
}

/** A user entry a logged prompt could be (promptSpot), in transcript order: when its turn ended
 *  (the next stamped turn start or turn end) and when the next turn started (Infinity while none
 *  is loaded), and its turn's last reply row so far. */
interface Match { entry: Entry; ended: number; next: number; reply: Entry | null }

/** The agent page's chat a PromptSeeker searches (interaction.ts Detail). */
export interface PromptChat {
  /** Shows the chat to search (Chat, Find closed). */
  prepare(): Promise<void>;
  /** The loaded transcript, a new array whenever it changes; null before the chat's first read. */
  entries(): readonly Entry[] | null;
  /** The loaded transcript's session (TranscriptPage.session_id); null before the first read. */
  session(): string | null;
  /** Whether history older than the loaded entries exists, whether or not it can be read now. */
  hasOlder(): boolean;
  /** Loads the next older page; true when it did. */
  loadOlder(): Promise<boolean>;
  /** The chat a search began on is gone (closed, another surface, Terminal or Topics, Find). */
  stale(): boolean;
  /** The chat still follows its tail. */
  following(): boolean;
  /** Whether a chat read is out (the first after the chat as last read was restored at once, a
   *  poll, Refresh): it may bring entries the loaded ones lack. Its settling is readSettled. */
  reading(): boolean;
  /** Whether the loaded transcript is as of a live read that landed: the chat as last read,
   *  restored at once, is not, nor one whose last read failed. */
  current(): boolean;
  /** Glides to the tail; to the prompt's user entry, outlined. */
  showTail(): void;
  show(id: string): void;
}

/** Prompt history's Open on one agent page: one search at a time for the logged prompt in the
 *  chat. A later search, or cancel (the chat left: closed, Terminal, Find), ends the one before
 *  wherever it waits, and it then moves nothing. It looks again only when the loaded entries
 *  changed (a read landed, an older page) or a read settled (readSettled), never on a timer: a
 *  slow read is waited for as long as it runs. It loads older pages until the loaded history
 *  reaches back to where the prompt may lie: within `pages` older reads, else it shows the tail,
 *  as it does when a page fails, and outlines nothing, as a match whose range was not wholly
 *  searched may be a repeat. A prompt the loaded transcript lacks, or does not tell apart
 *  (promptSpot "unsure", or "likely" before the transcript is current), waits at the tail for a
 *  read: an open one through every read, until it enters (a queued prompt, when the agent takes
 *  it); a finished or gone one only while a read is out (the chat as last read is restored at
 *  once and read again behind it; a Refresh may supersede that read), then is outlined or left
 *  at the tail. The reader leaving the tail while it waits ends it (readerMoved). A finished
 *  prompt's completion bounds its stamp, so a later repeat is never it, whatever read brings it.
 *  A gone one (herdr records no completion when the agent exits) has no bound: a transcript of
 *  another session that began after the prompt was sent (the agent ran again) can't hold its
 *  turn, so that session replacing the one it was first looked for in ends it at the tail. */
export class PromptSeeker {
  private search = 0;
  /** Wakes the current search's wait. */
  private wake: (() => void) | null = null;
  /** The current search waits at the tail (readerMoved). */
  private atTail = false;
  constructor(private readonly pages: number) {}

  async seek(chat: PromptChat, prompt: LoggedPrompt): Promise<void> {
    this.cancel();
    const search = this.search;
    try { await this.find(search, chat, prompt); }
    finally { if (search === this.search) this.atTail = false; }
  }

  private async find(search: number, chat: PromptChat, prompt: LoggedPrompt): Promise<void> {
    const ended = () => search !== this.search || chat.stale();
    await chat.prepare();
    const open = prompt.state === "queued" || prompt.state === "working", gone = !open && prompt.replied_unix_ms === undefined;
    const from = earliestTurnStart(prompt);
    // The spot is read again only from other entries or older history; session: the one a gone
    // prompt was first looked for in.
    let pages = 0, waiting = false, read: readonly Entry[] | null | undefined, older = false, spot: PromptSpot = { kind: "absent" }, session: string | null | undefined;
    const tail = () => { if (!waiting) chat.showTail(); };
    for (;;) {
      if (ended() || (waiting && !chat.following())) return;
      const entries = chat.entries(), hasOlder = chat.hasOlder();
      if (entries !== read || hasOlder !== older) {
        read = entries; older = hasOlder;
        spot = entries ? promptSpot(entries, prompt, hasOlder) : { kind: "absent" };
      }
      // Another session in its place, every entry of it stamped after the prompt was sent: the
      // agent ran again since, and a gone prompt's turn is not in it, whatever it matches.
      if (gone && entries) {
        if (session === undefined) session = chat.session();
        else if (chat.session() !== session && spot.kind !== "older" && !entries.some(entry => entry.ts_ms > 0 && entry.ts_ms <= from)) { tail(); return; }
      }
      if (spot.kind === "found" || (spot.kind === "likely" && chat.current() && !chat.reading())) { chat.show(spot.id); return; }
      if (spot.kind === "older") {
        if (pages < this.pages) {
          pages++;
          if (await chat.loadOlder()) continue;
          if (ended()) return;
        }
        tail();
        return;
      }
      // Finished or gone: only a read out may bring it.
      if (!open && !chat.reading()) { tail(); return; }
      if (entries && !waiting) { waiting = this.atTail = true; chat.showTail(); }
      await this.nextWake();
    }
  }

  /** Ends the current search. */
  cancel() {
    this.search++;
    this.atTail = false;
    this.rouse();
  }

  /** A chat read that is still the chat's current one settled (landed or failed). */
  readSettled() {
    this.rouse();
  }

  /** The reader scrolled the chat away from its tail: a search waiting there ends, so a read
   *  landing later moves nothing. */
  readerMoved() {
    if (this.atTail) this.cancel();
  }

  private nextWake(): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>();
    this.wake = resolve;
    return promise;
  }

  private rouse() {
    const wake = this.wake;
    this.wake = null;
    wake?.();
  }
}

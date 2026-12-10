// Chat's up arrow above jump-to-latest (turn-origin contract, owner 2026-11-06): it jumps to the
// owner's previous message, one further up per tap, never to a guest's prompt or one herdr marks
// as not the owner's own request (origin "other": gitmoot, a script, another agent). A host
// without turn origins marks nothing, so the arrow then stops at every owner-authored prompt.
// Prompt history's Open (promptLog.ts) jumps to one logged prompt the same way (promptSpot).
import type { PromptLogAuthor, PromptLogListEntry } from "./mygo";
import { TURN_START_KINDS, type Entry } from "./interactionModel";

/** A prompt the owner sent: a user turn that is not a guest's and whose origin ownerOriginMayBe
 *  allows, strictly where the host marks the owner's app turns (`hostMarksOwner`,
 *  AgentView.transcriptOwnerOrigin). */
export function isMine(entry: Entry, hostMarksOwner: boolean): boolean {
  return entry.kind === "user" && entry.author !== "guest" && ownerOriginMayBe(entry.origin, hostMarksOwner);
}

/** The owner-origin rule Jump, Open and auto-read share. `strict`: only a turn herdr marks
 *  `origin: "mine"`, which herdr guarantees only for the owner's brokered app sends on a host
 *  that marks them (strictOwnerOrigin). Otherwise any turn not marked `origin: "other"`: an
 *  owner's app send never is (#808), and text typed into the pane is unmarked. */
function ownerOriginMayBe(origin: Entry["origin"], strict: boolean): boolean {
  return strict ? origin === "mine" : origin !== "other";
}

/** Whether a logged prompt's turn must carry the "mine" mark: an app send (via "chat") on a host
 *  that marks the owner's app turns. A prompt typed in the terminal is unmarked there too. */
function strictOwnerOrigin(prompt: Pick<LoggedPrompt, "via">, hostMarksOwner: boolean): boolean {
  return hostMarksOwner && prompt.via === "chat";
}

/** The owner's prompt closest above the view's top edge: the last of `rows` (in transcript
 *  order, each with its top in scroll coordinates) that starts above `viewTop`. A prompt the
 *  previous tap left at the top of the view, or below it, is not above it. */
export function previousMine(rows: { id: string; top: number }[], viewTop: number): string | null {
  for (let i = rows.length - 1; i >= 0; i--) if (rows[i]!.top < viewTop - 1) return rows[i]!.id;
  return null;
}

/** Picks the owner's previous prompt above the current view across ALL loaded rows (drawn or
 *  unrendered above the drawn window):
 *  - First checks drawn owner prompts (`drawnMine`, transcript order) strictly above `viewTop`.
 *    When `excludeId` is set (the prompt just jumped to, before any manual reader scroll), only
 *    prompts strictly earlier than `excludeId` are considered so floating-header clamping at
 *    `scrollTop === 0` or subpixel drift never traps repeated taps on the same prompt.
 *  - If none is strictly above `viewTop` among drawn rows, jumps directly to the closest earlier
 *    loaded owner prompt in `allMineIds` (above the drawn window) in ONE step, avoiding slow
 *    chunk-by-chunk window reveals.
 *  - Returns null only when no earlier loaded owner prompt exists. */
export function nextPreviousMine(
  allMineIds: readonly string[],
  drawnMine: readonly { id: string; top: number }[],
  viewTop: number,
  excludeId?: string | null,
): { id: string; drawn: boolean } | null {
  const drawnExcludeIdx = excludeId ? drawnMine.findIndex(row => row.id === excludeId) : -1;
  const startIdx = drawnExcludeIdx >= 0 ? drawnExcludeIdx - 1 : drawnMine.length - 1;
  for (let i = startIdx; i >= 0; i--) {
    const row = drawnMine[i]!;
    if (row.top < viewTop - 1) return { id: row.id, drawn: true };
  }
  if (!allMineIds.length) return null;
  const boundaryId = drawnExcludeIdx >= 0 ? excludeId! : drawnMine[0]?.id;
  const boundary = boundaryId ? allMineIds.indexOf(boundaryId) : allMineIds.length;
  if (boundary <= 0) return null;
  return { id: allMineIds[boundary - 1]!, drawn: false };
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

/** What promptSpot matches by: a logged prompt Open outlines, made only by outlineTarget. Its
 *  bounds, its expected author among them, and whether the host marks the owner's app sends
 *  "mine" (Open's alone: originMayBe) sit under a key this module alone holds, so no other value
 *  is one. */
export type OutlineTarget = { readonly [BOUNDS]: { readonly bounds: PromptBounds; readonly hostMarksOwner: boolean } };
const BOUNDS = Symbol("outline bounds");

/** The prompt Open outlines a logged prompt's turn at, or null where it outlines none (owner
 *  2026-12-02: never a wrong outline): only a prompt sent from the app (via "chat", logged with
 *  its text as herdr sends it) that replied with its completion and its reply preview recorded.
 *  Its send and its completion bound its turn, so a repeat sent before or after is never it, and
 *  its reply preview picks its turn there (promptSpot): with none, no turn can be told its. A
 *  queued or working one has no completion yet: its send may still be lost (dropped by the
 *  agent), and a later turn with its words be another send. A prompt typed in the terminal,
 *  which herdr logs on detecting it with no tie to one transcript turn, and an interrupted
 *  (stopped) or gone one, whose turn has no recorded end, are not outlined either, nor one with
 *  an indistinguishable twin (OpenedPrompt.twinned, which the seeker asks only once this target
 *  exists, and which then decides whether it is used). Each opens the chat at its tail,
 *  searching nothing. */
export function outlineTarget(prompt: LoggedPrompt, hostMarksOwner: boolean): OutlineTarget | null {
  if (prompt.via !== "chat" || prompt.state !== "replied" || prompt.replied_unix_ms === undefined || !prompt.reply) return null;
  const bounds = promptBounds(prompt);
  return bounds.text ? { [BOUNDS]: { bounds, hostMarksOwner: strictOwnerOrigin(prompt, hostMarksOwner) } } : null;
}

/** Whether a turn's last loaded reply is the turn's final message with herdr's reply preview
 *  `preview` (PromptLogListEntry.reply, never empty here): an earlier reply of the turn is not
 *  the message herdr previewed, nor a last loaded row herdr marks `final: false` (progress, the
 *  turn's answer not loaded yet). Open (promptSpot) and auto-read (drawnTurns) both go by it. */
function endsWithReply(last: Entry | null, preview: string): last is Entry {
  return !!last && last.final !== false && replyPreview(last.text ?? "") === preview;
}

/** Where an outlined prompt is in the chat's loaded transcript (promptSpot): older pages to load
 *  first, the loaded entries not reaching back to its send ("older"); its user entry ("found");
 *  turns that could be its, none (or more than one) ending with its reply preview ("unsure");
 *  else not in it. */
export type PromptSpot = { kind: "found"; id: string } | { kind: "older" } | { kind: "unsure" } | { kind: "absent" };
/** What Open on a prompt history row hands the agent's page to find it by, and auto-read checks
 *  it by: its state, its recorded completion (a finished prompt's turn started by it) and herdr's
 *  preview of its turn's reply. */
export type LoggedPrompt = Pick<PromptLogListEntry, "text" | "text_truncated" | "created_unix_ms" | "via" | "author" | "state" | "replied_unix_ms" | "reply">;
/** A logged prompt as Open hands it, with whether the prompt log may hold an indistinguishable
 *  twin of it: known, or a lookup (promptLogModel twinnedReading, which may read older log pages)
 *  started only for an eligible prompt (outlineTarget). Owner 2026-12-02: identical twins never
 *  get an outline, as no stamp tells which turn is whose (a rewound branch may keep only the
 *  twin's). */
export type OpenedPrompt = LoggedPrompt & { twinned: boolean | (() => Promise<boolean>) };

/** The turns the chat draws that could be a logged prompt's, by the id of the entry that starts
 *  each, for marking its reply read unasked. The transcript carries no prompt log id, and the log
 *  and the transcript refresh apart, so no match of prompts alone proves which turn is the
 *  entry's (a repeated prompt, two queued with the same words, a log newer than the transcript).
 *  What proves the owner saw the reply is its content: herdr's preview of the entry's reply
 *  (PromptLogListEntry.reply, the turn's final message, trimmed and cut at 512 bytes) is the
 *  preview of the turn's last reply row, and the chat draws that row (`drawn`, entry ids: Chat
 *  draws a window of the loaded rows, chatWindow.ts), in a turn whose prompt could be the
 *  entry's (Open's bounds, and started by the entry's recorded completion), as its final message
 *  (endsWithReply). Turns are read from every
 *  loaded entry, drawn or not; one ends at the next turn start (TURN_START_KINDS, as
 *  groupTranscript groups turns) or an explicit turn end. An entry without a preview (stopped, or
 *  an agent that reports none) has none. Prompt history marks a reply read only once the chat
 *  draws its turn (interaction.ts shownChat), and only when no alike entry could own that turn
 *  instead (promptLogModel DrawnEvidence). Where the host marks the owner's app turns
 *  (`hostMarksOwner`), an owner's app send owns only a turn marked "mine"; an owner's terminal
 *  prompt, or any prompt elsewhere, any turn not marked "other" (originMayBe, strictOwnerOrigin):
 *  an explicit "other" is never the owner's, on any path. */
export function drawnTurns(entries: readonly Entry[], prompt: LoggedPrompt, drawn: ReadonlySet<string>, hostMarksOwner: boolean): string[] {
  const preview = prompt.reply ?? "";
  if (!preview) return [];
  const bounds = promptBounds(prompt);
  return turnsOf(entries, bounds).turns
    .filter(({ start, last }) => !!last && drawn.has(last.id) && endsWithReply(last, preview) && originMayBe(bounds.author, strictOwnerOrigin(prompt, hostMarksOwner), start))
    .map(({ start }) => start.id);
}

/** The loaded turns that could be a logged prompt's (couldBe), each by the user entry that
 *  starts it and its last loaded reply (null with none), and the oldest stamp loaded (Infinity
 *  with none). A turn ends at the next turn start (TURN_START_KINDS, as groupTranscript groups
 *  turns) or an explicit turn end. One pass over the entries. */
function turnsOf(entries: readonly Entry[], bounds: PromptBounds): { turns: { start: Entry; last: Entry | null }[]; oldest: number } {
  const turns: { start: Entry; last: Entry | null }[] = [];
  let turn: { start: Entry; last: Entry | null } | null = null, oldest = Infinity;
  for (const entry of entries) {
    if (entry.ts_ms > 0) oldest = Math.min(oldest, entry.ts_ms);
    if (TURN_START_KINDS.has(entry.kind) || entry.kind === "turn_end") {
      turn = couldBe(bounds, entry) ? { start: entry, last: null } : null;
      if (turn) turns.push(turn);
    } else if (turn && entry.kind === "reply") {
      turn.last = entry;
    }
  }
  return { turns, oldest };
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

/** Whether a prompt said `said` (whitespace runs collapsed) may be one logged as `text` (collapsed
 *  too): the same, or starting with it where herdr truncated the logged text. The one text rule
 *  Open's match (couldBe) and its twin check (maySayTheSame, both ways) share. */
function saidAs(text: string, truncated: boolean, said: string): boolean {
  return truncated ? said.startsWith(text) : said === text;
}

/** Whether two logged prompts may have the same words, as Open's match compares them (saidAs,
 *  either way round), or either not logged with its text yet (a terminal prompt herdr has not
 *  resolved). */
export function maySayTheSame(a: Pick<LoggedPrompt, "text" | "text_truncated">, b: Pick<LoggedPrompt, "text" | "text_truncated">): boolean {
  if (a.text === undefined || b.text === undefined) return true;
  const x = collapse(a.text), y = collapse(b.text);
  return saidAs(x, !!a.text_truncated, y) || saidAs(y, !!b.text_truncated, x);
}

/** A logged prompt's matching inputs, prepared once per lookup: its creation, the earliest stamp
 *  its user entry may have (earliestTurnStart), the latest (its recorded completion, once
 *  finished), its text with whitespace runs collapsed ("" when none is logged yet), its author
 *  (the one value Open's author predicate, couldBe, and origin predicate, originMayBe, read) and
 *  herdr's preview of its turn's reply ("" with none). Open and auto-read share them: no origin
 *  capability among them (OutlineTarget carries Open's). */
interface PromptBounds { created: number; from: number; completed: number; text: string; truncated: boolean; author: PromptLogAuthor; reply: string }

function promptBounds(prompt: LoggedPrompt): PromptBounds {
  return {
    created: prompt.created_unix_ms, from: earliestTurnStart(prompt), completed: prompt.replied_unix_ms ?? Infinity,
    text: collapse(prompt.text ?? ""), truncated: !!prompt.text_truncated, author: prompt.author, reply: prompt.reply ?? "",
  };
}

/** Whether a turn's origin allows it to be a prompt `author` sent. A guest's prompt, which herdr
 *  brokers for the guest and marks `origin: "other"`, may carry any. An owner's follows
 *  ownerOriginMayBe (`strict`: strictOwnerOrigin, OutlineTarget's for Open). */
function originMayBe(author: PromptLogAuthor, strict: boolean, entry: Entry): boolean {
  return author === "guest" || ownerOriginMayBe(entry.origin, strict);
}

/** Whether a transcript entry could be the user entry a logged prompt logged: a stamped prompt
 *  naming the prompt's author or no author (a host that attributes none), stamped from
 *  bounds.from on and by its recorded completion, with the prompt's text, or, with no text
 *  logged yet, within the slop of its creation. */
function couldBe(bounds: PromptBounds, entry: Entry): boolean {
  if (entry.ts_ms <= 0 || entry.kind !== "user" || (entry.author !== undefined && entry.author !== bounds.author) || entry.ts_ms < bounds.from || entry.ts_ms > bounds.completed) return false;
  if (!bounds.text) return Math.abs(entry.ts_ms - bounds.created) <= PROMPT_STAMP_SLOP_MS;
  return saidAs(bounds.text, bounds.truncated, collapse(entry.text ?? ""));
}

/** The transcript user entry an outlined prompt (outlineTarget) logged. The transcript carries
 *  no prompt log id, so it goes by author and text: not the other author's (an entry naming the
 *  owner is not a guest's prompt, one naming a guest not the owner's), the same text once
 *  whitespace runs are collapsed, or text that starts with the logged text when herdr truncated
 *  it (4 KiB). Of those, only one stamped between its send (herdr logs a chat prompt as it sends
 *  it: an older prompt with the same words is another) and its recorded completion (a later
 *  repeat is not it), so it is chosen only once the loaded entries reach back to the send (or
 *  nothing older is left). Any turn there, one or more (two sends with the same words queued
 *  while the agent worked: the earlier lands inside the later one's window, and a transcript
 *  lagging the log may hold the earlier alone), is never taken by position or by being the only
 *  one (owner 2026-12-02: never a wrong outline), only by the reply: the one turn whose last
 *  loaded reply, final, has the prompt's reply preview, and no other's is ("found"); else
 *  "unsure" (a progress row last, another reply, two alike). A twin with the same preview never
 *  gets here (OpenedPrompt.twinned). Unstamped entries
 *  (ts_ms 0) are never it. Which origins a candidate may carry is originMayBe's: on a host that
 *  marks the owner's app sends (capabilities.transcript_owner_origin, owner 2026-12-02
 *  "host-mark") an owner's prompt is only a turn marked "mine", and an unmarked one is unknown
 *  (typed in the pane, delivered late, evicted from the mark), never outlined; on an older host,
 *  which marks no turn "mine" (herdr 1bc05a52 agent_transcript/mod.rs mark_other_origins), it is
 *  any turn not marked `origin: "other"` (#808: herdr brokered that one for someone else and logs
 *  no such send, so a retained anchor can't rule it out), and an unmarked turn is the owner's
 *  when it alone tells the reply, as herdr's own owner prompt lookup takes it
 *  (app/api/prompt_log.rs owner_prompts).
 *  `hasOlder`: history older than the entries exists, loadable or not.
 *  Anything but an outlineTarget (a logged prompt passed as one) is found nowhere. */
export function promptSpot(entries: readonly Entry[], target: OutlineTarget, hasOlder: boolean): PromptSpot {
  const outline = (target as Partial<OutlineTarget>)[BOUNDS];
  if (!outline) return { kind: "absent" };
  const { bounds, hostMarksOwner } = outline;
  const { turns, oldest } = turnsOf(entries, bounds);
  if (hasOlder && oldest > bounds.from) return { kind: "older" };
  const candidates = turns.filter(({ start }) => originMayBe(bounds.author, hostMarksOwner, start));
  if (!candidates.length) return { kind: "absent" };
  const told = candidates.filter(({ last }) => endsWithReply(last, bounds.reply));
  return told.length === 1 ? { kind: "found", id: told[0]!.start.id } : { kind: "unsure" };
}

/** What asking for an older page did, as the branch that settled it tells: "loaded" it;
 *  "restarting" when it did not but the chat starts over from its newest page instead (the
 *  page's cursor expired or its history can't be paged on, which starts that read or joins a
 *  Refresh's, or a Refresh's newest page is owed), a read out that settles
 *  (PromptSeeker.readSettled) with other entries; "superseded" when the page was dropped because
 *  the chat started its history over meanwhile (a Refresh landed, its entries loaded, or its read
 *  is still out), whose read may have settled already; "none" when no page was loaded and none
 *  is coming (nothing older to read, a failed page). */
export type OlderPage = "loaded" | "restarting" | "superseded" | "none";

/** The agent page's chat a PromptSeeker searches (interaction.ts Detail). */
export interface PromptChat {
  /** Shows the chat to search (Chat, Find closed). */
  prepare(): Promise<void>;
  /** The loaded transcript, a new array whenever it changes; null before the chat's first read. */
  entries(): readonly Entry[] | null;
  /** Whether history older than the loaded entries exists, whether or not it can be read now. */
  hasOlder(): boolean;
  /** Loads the next older page (OlderPage). */
  loadOlder(): Promise<OlderPage>;
  /** The chat a search began on is gone (closed, another surface, Terminal or Topics, Find). */
  stale(): boolean;
  /** Whether the host marks the owner's app sends `origin: "mine"`
   *  (capabilities.transcript_owner_origin): then an owner's prompt outlines only such a turn. */
  hostMarksOwner(): boolean;
  /** Whether a chat read is out (the first after the chat as last read was restored at once, a
   *  poll, Refresh): it may bring entries the loaded ones lack. Its settling is readSettled. */
  reading(): boolean;
  /** The number of the newest chat read started (numbers only grow; 0 with none). */
  readStarted(): number;
  /** The number of the newest chat read that landed (readStarted's numbering); 0 before one
   *  lands (the chat as last read, restored at once, is none). An older page loaded behind it is
   *  that read's history. */
  readLanded(): number;
  /** Starts a chat read now, superseding one out. */
  read(): void;
  /** Glides to the tail; to the prompt's user entry, outlined. */
  showTail(): void;
  show(id: string): void;
}

/** Prompt history's Open on one agent page: one search at a time for the logged prompt in the
 *  chat. A later search, or cancel (the chat left: closed, Terminal, Find), ends the one before
 *  wherever it waits, and it then moves nothing. A prompt Open does not outline (outlineTarget:
 *  queued, working, typed in the terminal, interrupted, gone, no reply preview) shows the chat's
 *  tail once and is not looked for or waited on. An outlined one is looked for only in what a
 *  read started after Open was pressed brought (owner 2026-12-02: a transcript read before may
 *  lag the log, holding an earlier identical send alone). Reads are told apart by their order on
 *  this machine alone, never by a clock compared with herdr's recorded completion (herdr may run
 *  on another host, its clock behind or ahead). Until such a read lands (the chat as last read
 *  restored at once, a poll out from before), it waits at the tail, outlining nothing, never on
 *  a timer: it starts one read when none started since the press, and waits for the reads
 *  started since however long they run; every one settling without landing leaves it at the
 *  tail. The reader's own scroll (readerMoved: any offset the app did not write, #823; a page
 *  loaded or a glide, by it or before, is the app's and moves no reader) from the press on ends
 *  it: while it shows the chat, while the log is read for a twin (OpenedPrompt.twinned, looked up
 *  only once the prompt is eligible), and while it waits at the tail. It then loads older pages
 *  until the loaded history reaches back to the send: within `pages` older reads, else it shows
 *  the tail, as it does when a page fails, and outlines nothing, as a match whose range was not wholly
 *  searched may be a repeat. Its own paging moving the view off the tail is no reader leaving. A
 *  page that started the chat over from its newest page has the current entries looked at again
 *  once the read out (if any) settles; one dropped for a history started over meanwhile, at once
 *  (the entries that history drew may hold the prompt, whatever poll runs next), and, were the
 *  entries left as they were, once the read out settles. That history outlines the one turn its
 *  reply tells (promptSpot), else nothing, at the tail, waiting no further: none, or two turns
 *  alike (identical sends with the same reply). */
export class PromptSeeker {
  private search = 0;
  /** Wakes the current search's wait. */
  private wake: (() => void) | null = null;
  /** The reader's own scroll ends the current search (readerMoved): from the press until it ends. */
  private armed = false;
  constructor(private readonly pages: number) {}

  /** `pressed`: the number of the newest chat read started before Open was pressed
   *  (PromptChat.readStarted, by default now); a page opened by the press passes 0, so its first
   *  read serves the search. */
  async seek(chat: PromptChat, prompt: OpenedPrompt, pressed = chat.readStarted()): Promise<void> {
    this.cancel();
    const search = this.search;
    this.armed = true;
    try { await this.find(search, chat, prompt, pressed); }
    finally { if (search === this.search) this.armed = false; }
  }

  private async find(search: number, chat: PromptChat, prompt: OpenedPrompt, pressed: number): Promise<void> {
    const ended = () => search !== this.search || chat.stale();
    // Every viewport move checks first that nothing ended the search (#824, #825 review: a wheel the
    // chat can move ends it from the event on, before its scroll lands), so a reader never loses.
    const showTail = () => { if (!ended()) chat.showTail(); };
    await chat.prepare();
    if (ended()) return;
    // Ineligible whatever the log holds: the tail at once, no twin lookup (no log paging).
    const target = outlineTarget(prompt, chat.hostMarksOwner());
    if (!target) { showTail(); return; }
    // The twin verdict may wait on older log pages; a search ended meanwhile (the reader
    // scrolled, another Open, the chat left) moves nothing.
    const twinned = typeof prompt.twinned === "boolean" ? prompt.twinned : await Promise.resolve().then(prompt.twinned).catch(() => true);
    if (ended()) return;
    if (twinned) { showTail(); return; }
    // The spot is read again only from other entries or older history.
    let pages = 0, waiting = false, asked = false, read: readonly Entry[] | null | undefined, older = false, spot: PromptSpot = { kind: "absent" };
    const tail = () => { if (!waiting) showTail(); };
    for (;;) {
      if (ended()) return;
      const entries = chat.entries(), hasOlder = chat.hasOlder();
      // No read started since the press has landed: the loaded transcript may lag the log.
      if (chat.readLanded() <= pressed) {
        if (chat.readStarted() <= pressed) {
          if (asked) { tail(); return; }
          asked = true; chat.read();
          continue;
        }
        if (!chat.reading()) { tail(); return; }
        if (!waiting && entries) { waiting = true; showTail(); }
        await this.nextWake();
        continue;
      }
      if (entries !== read || hasOlder !== older) {
        read = entries; older = hasOlder;
        spot = entries ? promptSpot(entries, target, hasOlder) : { kind: "absent" };
      }
      if (spot.kind === "found") { if (!ended()) chat.show(spot.id); return; }
      if (spot.kind === "older" && pages < this.pages) {
        pages++;
        // Paging moves the view off the tail (it keeps the rows in view): no longer waiting there.
        // The search stays armed (#809): the page's own scroll adjustment is the app's offset, no
        // reader's (PromptChat callers signal readerMoved for offsets the app did not write).
        waiting = false;
        const page = await chat.loadOlder();
        if (page === "loaded") continue;
        if (ended()) return;
        // The chat already started its history over: entries it drew are looked at at once.
        if (page === "superseded" && (chat.entries() !== read || chat.hasOlder() !== older)) continue;
        // The chat starts over from its newest page, or a dropped page left the entries as they
        // were: they are looked at again once the read out (if any) settles.
        if (page === "restarting" || page === "superseded") { if (chat.reading()) await this.nextWake(); continue; }
      }
      tail();
      return;
    }
  }

  /** Ends the current search. */
  cancel() {
    this.search++;
    this.armed = false;
    this.rouse();
  }

  /** A chat read that is still the chat's current one settled (landed or failed). */
  readSettled() {
    this.rouse();
  }

  /** The reader scrolled the chat (either way, #808 review): the current search, armed from the
   *  press until it ends (paging and cursor recovery included, #809), ends, so a twin verdict, a
   *  page or a read landing later moves nothing. */
  readerMoved() {
    if (this.armed) this.cancel();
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

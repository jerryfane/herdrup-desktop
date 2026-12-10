// The chat's poll. A guest's every transcript read is its own relay WebSocket and Noise handshake
// (internal/guest/transport.go), and the relay refuses a network past 30 guest connects a minute,
// so a guest polls as herdrup's ChatModel does (herdrup ca284ac App/ChatView.swift:103-113,
// 196-225): every 3 s while a send waits to show up in the transcript or while omp works, every
// 30 s otherwise. The owner polls over SSH at 1.5 s while working or awaiting a sent prompt,
// 7.5 s while idle with active CI checks / pending reviews / running subagents / needs-you, and
// backs off to 30 s when completely idle (with immediate wakeup on board status/activity events,
// sends, visibility return, or window focus).

import type { Entry } from "./interactionModel";

/** ChatModel.fastPollSeconds: while a send waits to show up, or while omp works. */
export const CHAT_POLL_FAST_MS = 3_000;
/** ChatModel.waitForPoll's slow poll: a backstop while the agent is idle. */
export const CHAT_POLL_IDLE_MS = 30_000;
/** The owner's fast poll over SSH while working or awaiting a sent prompt. */
export const CHAT_POLL_OWNER_MS = 1_500;
/** Quick bounded follow-up poll while a newly opened chat has cold (unfetched) CI checks. */
export const CHAT_POLL_CI_COLD_MS = 2_500;
/** Max consecutive fast follow-up polls per cold CI check before backing off to normal cadence. */
export const CHAT_POLL_CI_COLD_MAX_ATTEMPTS = 2;
/** The owner's moderate poll over SSH while idle with active CI/reviews/subagents/needs-you. */
export const CHAT_POLL_OWNER_ACTIVE_MS = 7_500;
/** The owner's slow backstop poll over SSH while completely idle (events wake immediately). */
export const CHAT_POLL_OWNER_IDLE_MS = 30_000;
/** How long a send keeps the poll fast (ChatModel.followSend): TranscriptOutbox.unseenAfter, the
 *  minute before an unmatched send is demoted, plus the poll that demotes it. */
export const CHAT_SEND_FOLLOW_MS = 60_000 + CHAT_POLL_FAST_MS;

export interface ChatPollState {
 guest: boolean;
 /** The agent or transcript is actively working on a turn. */
 working: boolean;
 /** A send has not shown up in the transcript yet. */
 sendPending: boolean;
 /** Until when (ms) the last send keeps the poll fast. */
 followUntil: number;
 now: number;
 /** Idle agent still has active CI checks, pending gitmoot reviews, running subagents, or needs-you. */
 activeWatch?: boolean;
 /** At least one CI check is still awaiting its initial GitHub fetch (`fetched_ms == null`)
  *  within the bounded cold-open fast-poll budget. */
 coldCiWatch?: boolean;
 /** Document/window is hidden (minimized or occluded). */
 hidden?: boolean;
 /** Last transcript read failed; back off unless a send is actively waiting. */
 failed?: boolean;
}

/** Whether the page is currently hidden/occluded (safe in headless test runtimes). */
export function isDocumentHidden(): boolean {
 return typeof document !== "undefined" && document.visibilityState === "hidden";
}

export type ChatPollReason =
 | "hidden"
 | "failed"
 | "send_follow"
 | "working"
 | "cold_ci"
 | "active_watch"
 | "idle";

export interface ChatPollDecision {
 delayMs: number;
 reason: ChatPollReason;
}

/** Selects the next transcript poll delay along with the explicit reason it was chosen. */
export function selectChatPollDelay(s: ChatPollState): ChatPollDecision {
 const followingSend = s.sendPending && s.now < s.followUntil;
 if (s.guest) {
  if (s.hidden) return { delayMs: CHAT_POLL_IDLE_MS, reason: "hidden" };
  if (followingSend) return { delayMs: CHAT_POLL_FAST_MS, reason: "send_follow" };
  if (s.working) return { delayMs: CHAT_POLL_FAST_MS, reason: "working" };
  return { delayMs: CHAT_POLL_IDLE_MS, reason: "idle" };
 }
 if (s.hidden) return { delayMs: CHAT_POLL_OWNER_IDLE_MS, reason: "hidden" };
 if (s.failed && !followingSend) return { delayMs: CHAT_POLL_OWNER_IDLE_MS, reason: "failed" };
 if (followingSend) return { delayMs: CHAT_POLL_OWNER_MS, reason: "send_follow" };
 if (s.working) return { delayMs: CHAT_POLL_OWNER_MS, reason: "working" };
 if (s.coldCiWatch) return { delayMs: CHAT_POLL_CI_COLD_MS, reason: "cold_ci" };
 if (s.activeWatch) return { delayMs: CHAT_POLL_OWNER_ACTIVE_MS, reason: "active_watch" };
 return { delayMs: CHAT_POLL_OWNER_IDLE_MS, reason: "idle" };
}

/** The wait before the next transcript read (ChatModel.waitForPoll, ChatView.swift:207-213). */
export function chatPollDelay(s: ChatPollState): number {
 return selectChatPollDelay(s).delayMs;
}

/** Tracks bounded fast follow-up polls for cold CI checks (ones with `fetched_ms == null`) so a
 *  newly opened chat refreshes promptly without hammering GitHub. */
export class ColdCiPollBudget {
 private attempts = new Map<string, number>();

 /** Drops entries for checks that are no longer cold (fetched_ms arrived, resolved, or gone). */
 sync(coldIds: readonly string[]) {
  if (!coldIds.length) {
   this.attempts.clear();
   return;
  }
  const active = new Set(coldIds);
  for (const id of this.attempts.keys()) {
   if (!active.has(id)) this.attempts.delete(id);
  }
 }

 /** Pure check: whether a specific cold check ID still has fast-poll budget remaining. */
 hasBudgetFor(id: string): boolean {
  return (this.attempts.get(id) ?? 0) < CHAT_POLL_CI_COLD_MAX_ATTEMPTS;
 }

 /** Pure check: whether any currently cold check still has fast-poll budget remaining. */
 hasBudget(coldIds: readonly string[]): boolean {
  return coldIds.some(id => this.hasBudgetFor(id));
 }

 /** Returns the subset of `coldIds` that still have fast-poll budget remaining. */
 checkingIds(coldIds: readonly string[]): string[] {
  return coldIds.filter(id => this.hasBudgetFor(id));
 }

 /** Consumes one fast-poll attempt for cold checks that still have budget when a scheduled
  *  cold-CI poll timer actually fires. */
 record(coldIds: readonly string[]) {
  for (const id of coldIds) {
   const count = this.attempts.get(id) ?? 0;
   if (count < CHAT_POLL_CI_COLD_MAX_ATTEMPTS) {
    this.attempts.set(id, count + 1);
   }
  }
 }

 reset() {
  this.attempts.clear();
 }
}

/** What a guest's page says while the relay refuses its connects with 429 rate_limited: Go backs
 *  off and reconnects by itself (relayBackoff, internal/guest/transport.go), so this replaces
 *  "Can't reach" and the chat's offer of the Terminal, which goes through the same relay. */
export const RELAY_RECONNECTING = "Reconnecting…";

/** The relay's 429 as Go words it (guest.ErrRateLimited). */
export function isRelayRateLimited(message: string): boolean {
 return message.includes("The relay is receiving too many connections");
}

/** Whether a transcript read shows a pending send: a user entry in the live tail (`page`, read
 *  after the last cursor) that the page did not hold before the read (`held`). Older history
 *  from "Earlier messages" is held, not new, so it never stands in for the unseen prompt. */
export function sendShown(held: ReadonlySet<string>, page: readonly Entry[]): boolean {
 return page.some(entry => entry.kind === "user" && !held.has(entry.id));
}

/** A prompt the reader sent that the transcript does not show yet (TranscriptOutbox.swift),
 *  drawn at the chat's tail the moment it is sent. */
export type OutgoingState = "sending" | "submitted" | "unconfirmed" | "notSeen";
/** `guest` is the sender's guest name, "" for the owner: herdr records a guest's prompt with
 *  author "guest" and that name (normalize.rs user_author), the owner's as "owner". */
/** `files` are the attached files' names and kinds, empty for text alone; shown folded under the
 *  bubble until the transcript's own prompt (with their Gram ids) replaces it
 *  (ChatView.outgoingBubble). */
export interface Outgoing { id: string; text: string; files: { name: string; isImage: boolean }[]; guest: string; state: OutgoingState; until: number }

/** The line under an outgoing bubble (ChatView.outgoingBubble). */
export function outgoingReceipt(state: OutgoingState): string {
 switch (state) {
  case "sending": return "Sending…";
  case "submitted": return "Accepted by agent";
  case "unconfirmed": return "Confirmation pending";
  case "notSeen": return "Not seen in chat · check Terminal";
 }
}

/** TranscriptOutbox.normalized: CRLF as LF, trimmed. */
export function normalizeOutgoingText(text: string): string {
 return text.replace(/\r\n?/g, "\n").trim();
}

/** Whether two outgoing sends share the same author, attachment shape, and normalized text,
 *  making FIFO transcript echo matching ambiguous between them. */
export function outgoingTextMatches(
 a: Pick<Outgoing, "text" | "files" | "guest">,
 b: Pick<Outgoing, "text" | "files" | "guest">,
): boolean {
 return (a.guest ? `guest:${a.guest}` : "owner") === (b.guest ? `guest:${b.guest}` : "owner")
  && (a.files.length > 0) === (b.files.length > 0)
  && normalizeOutgoingText(a.text) === normalizeOutgoingText(b.text);
}

/** Whether `recorded` (normalized) is the prompt an outgoing message became. A send with files
 *  goes out as its caption, a blank line and the files' reference, or the reference alone
 *  (paneAttachmentPrompt, desk_interaction_compose.go): "[… attached via Herdr Gram …]". */
function sentAs(o: Outgoing, recorded: string): boolean {
 const caption = normalizeOutgoingText(o.text);
 if (!o.files.length) return caption === recorded;
 // The caption goes out untrimmed (only the whole prompt is normalized here), so whatever
 // whitespace ended it sits before the blank line and the reference (#138).
 if (caption && !recorded.startsWith(caption)) return false;
 const rest = recorded.slice(caption.length);
 const reference = rest.trimStart();
 return (!caption || (rest !== reference && rest.includes("\n\n"))) && reference.startsWith("[") && reference.includes(" attached via Herdr Gram");
}

/** After a transcript read (TranscriptOutbox.reconcile): a new user entry in the live tail
 *  removes the oldest outgoing prompt with the same author and the text it was sent as.
 *  Another person's prompt, or another prompt of the same author, removes nothing. While the
 *  agent is actively working (`working`), an unmatched send keeps its current state and extends
 *  its transcript grace deadline instead of prematurely demoting to "Not seen in chat"; once
 *  idle, one still unseen after its grace period reads "Not seen in chat"
 *  (TranscriptOutbox.unseenAfter). */
export function reconcileOutgoing(
 outgoing: readonly Outgoing[],
 held: ReadonlySet<string>,
 page: readonly Entry[],
 now: number,
 options: { working?: boolean; onMatched?: (id: string, ambiguousIds: readonly string[]) => void } = {},
): Outgoing[] {
 const left = [...outgoing];
 for (const entry of page) {
  if (entry.kind !== "user" || held.has(entry.id)) continue;
  const guest = entry.author === "guest" ? (typeof entry.author_name === "string" ? entry.author_name : "") : "";
  const author = entry.author === "guest" ? `guest:${guest}` : "owner";
  const text = normalizeOutgoingText(entry.text ?? "");
  const matches = (o: Outgoing) => (o.guest ? `guest:${o.guest}` : "owner") === author && sentAs(o, text);
  const index = left.findIndex(matches);
  if (index >= 0) {
   const [matched] = left.splice(index, 1);
   if (options.onMatched) {
    options.onMatched(matched!.id, left.filter(matches).map(o => o.id));
   }
  }
 }
 const working = !!options.working;
 return left.map(o => {
  if (o.state === "sending" || o.state === "notSeen") return o;
  if (working) return { ...o, until: Math.max(o.until, now + CHAT_SEND_FOLLOW_MS) };
  return now >= o.until ? { ...o, state: "notSeen" } : o;
 });
}

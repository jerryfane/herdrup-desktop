// An omp agent's Topics, kept free of the DOM so bun tests it (herdrup #745 TopicsView.swift,
// HerdrKit AgentTopics.swift, ChatPreference.swift; herdr #475).

import type { AgentTopicInfo, TopicSession, TopicsUpdate } from "./mygo";
import type { ChatMode } from "./chatPreference";
import type { TranscriptPage } from "./interactionModel";

export type TopicInfo = AgentTopicInfo;
export type { TopicsUpdate };

/** desk_topics.go ompHarness: an omp agent, plain or a named build ("omp …", "omp-…"); only omp
 *  has Topics and omp's Topics switch. */
export function ompHarness(harness: string): boolean {
 return /^omp(?:$| |-)/i.test(harness);
}

/** An Antigravity CLI (agy) agent, plain or a named build ("agy …", "agy-…"). */
export function agyHarness(harness: string): boolean {
 return /^agy(?:$| |-)/i.test(harness);
}

/** A Claude Code agent, plain or a named build ("claude", "claude-code", "claude …"). */
export function claudeHarness(harness: string): boolean {
 return /^claude(?:$| |-)/i.test(harness);
}

/** A Codex agent, plain or a named build ("codex", "codex …", "codex-…"). */
export function codexHarness(harness: string): boolean {
 return /^codex(?:$| |-)/i.test(harness);
}

/** Whether a harness can use the Chat view when its server capability allows it. */
export function chatHarness(harness: string): boolean {
 return ompHarness(harness) || agyHarness(harness) || claudeHarness(harness) || codexHarness(harness);
}

/** Whether a harness uses external transcript files (Claude Code, Codex) whose session may not
 *  be readable yet; these fall back quietly to Terminal on `transcript_unsupported` and recover
 *  in the background, while omp and agy keep their existing chat-poll retry behavior. */
export function externalChatHarness(harness: string): boolean {
 return claudeHarness(harness) || codexHarness(harness);
}

/** Minimum interval between calm background recovery checks after an external harness falls back
 *  to Terminal on `transcript_unsupported`. */
export const CHAT_RECOVERY_INTERVAL_MS = 10_000;

/** Per-harness transcript capabilities advertised by the server (absent = false). */
export interface TranscriptCapabilities {
 transcriptAgy?: boolean;
 transcriptClaude?: boolean;
 transcriptCodex?: boolean;
}

/** Whether Chat is available for a view: omp agents need the host's transcript support; agy,
 *  claude and codex agents additionally require their server `transcript_*` capability.
 *  Topics remain omp-only. */
export function chatAvailableFor(
 harness: string,
 guest: boolean,
 viewCaps: TranscriptCapabilities | boolean | undefined,
 guestChat: ({ available: boolean } & TranscriptCapabilities) | null | undefined,
 chatUnsupported = false,
): boolean {
 if (!guest && chatUnsupported) return false;
 if (ompHarness(harness)) return !guest || !!guestChat?.available;
 const caps: TranscriptCapabilities | undefined = typeof viewCaps === "boolean" ? { transcriptAgy: viewCaps } : viewCaps;
 if (agyHarness(harness)) return guest ? (!!guestChat?.available && !!guestChat?.transcriptAgy) : !!caps?.transcriptAgy;
 if (claudeHarness(harness)) return guest ? (!!guestChat?.available && !!guestChat?.transcriptClaude) : !!caps?.transcriptClaude;
 if (codexHarness(harness)) return guest ? (!!guestChat?.available && !!guestChat?.transcriptCodex) : !!caps?.transcriptCodex;
 return false;
}

/** What a page shows: Chat or Terminal, and whether the topics sidebar is open beside the Chat.
 *  The sidebar is not a mode: the Inbox is a topic among the rest (the Inbox row of the sidebar),
 *  so opening it never replaces the conversation. */
export interface PageChoice { mode: "chat" | "terminal"; sidebar: boolean }

/** The stored default as the page's choice: a Topics default is Chat with the sidebar open. */
export function choiceOf(preference: ChatMode): PageChoice {
 return { mode: preference === "terminal" ? "terminal" : "chat", sidebar: preference === "topics" };
}

/** The sidebar set to `open` and nothing else asked of the mode: opening it is Chat with the
 *  sidebar out (from Terminal it brings Chat back); closing it leaves the view as it is. Idempotent. */
export function withSidebar(choice: PageChoice, open: boolean): PageChoice {
 return { mode: open ? "chat" : choice.mode, sidebar: open };
}

/** A press on the page's Chat or Terminal switch: it changes the view and leaves the sidebar as it
 *  was, so the sidebar is there again when Chat comes back. Topics is not a pick: its one route is
 *  withSidebar (the button, the shortcut and the sidebar's own hide and show). */
export function picked(choice: PageChoice, pick: "chat" | "terminal"): PageChoice {
 return { mode: pick, sidebar: choice.sidebar };
}

/** What decides whether the Inbox conversation is on screen. */
export interface InboxScreen {
 /** The page is an agent's (not a plain terminal's), alive, and showing Chat. */
 chat: boolean;
 /** A topic's or the draft's conversation covers it. */
 topicOpen: boolean;
 /** The sidebar is open, and `overlays`: out over the conversation rather than beside it. */
 sidebar: boolean;
 overlays: boolean;
 /** The page itself is hidden (behind Gram, Settings, the host home). */
 hidden: boolean;
}
/** The ONE predicate for "the Inbox conversation is on screen" (Prompt History's auto-read and
 *  anything else that asks): Chat shows, no topic or draft covers it, the open sidebar does not
 *  overlay it, and the page is not hidden. */
export function inboxVisible(v: InboxScreen): boolean {
 return v.chat && !v.topicOpen && !(v.sidebar && v.overlays) && !v.hidden;
}

/** An async path that started a navigation (a list lookup, Start, a transcript link) may only
 *  carry it out when no newer navigation happened meanwhile (`started` is the sequence it captured
 *  before awaiting) and Topics is still offered; otherwise it only updates the list. */
export function mayNavigate(started: number, now: number, topicsOffered: boolean): boolean {
 return started === now && topicsOffered;
}

/** The choice as this agent can show it (ChatPreference.resolved): the sidebar only where the
 *  agent has topics and Chat shows; Chat without Chat available opens the terminal. */
export function resolvedChoice(choice: PageChoice, chatAvailable: boolean, topicsAvailable: boolean): PageChoice {
 const mode = chatAvailable ? choice.mode : "terminal";
 return { mode, sidebar: mode === "chat" && topicsAvailable && choice.sidebar };
}

/** When a topic last did something: its newest step, else when it started (AgentTopic.activityUnixMs). */
export function activityMs(t: TopicInfo): number {
 return Math.max(t.last_activity_unix_ms ?? 0, t.created_unix_ms ?? 0);
}

/** "Untitled topic" for a topic without a title. */
export function topicTitle(t: TopicInfo): string {
 return t.title.trim() === "" ? "Untitled topic" : t.title;
}

/** The status as words ("Working", "Idle · 2 queued"), null for a state this app does not know
 *  (TopicStatusPill.text). */
export function statusText(t: TopicInfo): string | null {
 const label = ({ starting: "Starting", running: "Working", idle: "Idle", dead: "Stopped", closed: "Closed" } as Record<string, string>)[t.state];
 if (!label) return null;
 return t.queued > 0 ? `${label} · ${t.queued} queued` : label;
}

/** The mark before a status (Apple clean, owner picks 2026-11-24, item 12): the activity indicator
 *  while a topic works, a grey dot while it idles; no mark for Stopped or Closed. */
export function statusDot(t: TopicInfo): "working" | "idle" | null {
 if (t.state === "starting" || t.state === "running") return "working";
 return t.state === "idle" ? "idle" : null;
}

/** Whether the Inbox row is the selected one: no topic open and no draft showing. */
export function inboxSelected(topicID: string | null, drafting: boolean): boolean {
 return topicID === null && !drafting;
}

/** ⌥⌘T on a Mac, Ctrl+Alt+T elsewhere, toggles the topics sidebar. `code`, not `key`:
 *  Option turns the T key into "†" on a Mac. */
export function isFoldShortcut(e: Pick<KeyboardEvent, "metaKey" | "ctrlKey" | "altKey" | "shiftKey" | "code">): boolean {
 return (e.metaKey || e.ctrlKey) && e.altKey && !e.shiftKey && e.code === "KeyT";
}

/** What a keydown does to the sidebar: "toggle" once per press where the page has topics;
 *  "swallow" for the key held down (auto-repeat), which must not flap the sidebar; null for any
 *  other key, or where there are no topics, so the key goes on to the page. */
export function foldKey(e: Pick<KeyboardEvent, "metaKey" | "ctrlKey" | "altKey" | "shiftKey" | "code" | "repeat">, available: boolean): "toggle" | "swallow" | null {
 if (!available || !isFoldShortcut(e)) return null;
 return e.repeat ? "swallow" : "toggle";
}
/** The shortcut as the header's hint shows it. */
export function foldShortcutLabel(mac: boolean): string {
 return mac ? "⌥⌘T" : "Ctrl+Alt+T";
}

/** Topics whose title or newest step holds the query, case-insensitively (TopicsList.shown), in
 *  their order; `keep` (a topic being renamed) stays whether it matches or not. */
export function searchTopics(topics: readonly TopicInfo[], query: string, keep?: string): TopicInfo[] {
 const q = query.trim().toLocaleLowerCase();
 return topics.filter(t => q === "" || t.topic_id === keep || t.title.toLocaleLowerCase().includes(q) || (t.last_activity ?? "").toLocaleLowerCase().includes(q));
}

export interface TopicSection { id: "Today" | "This week" | "Earlier" | "Closed"; topics: TopicInfo[] }

/** Open topics by day (Today, This week: the six days before today, Earlier), then Closed; empty
 *  sections left out (TopicsList.sections). `now` is local time. */
export function topicSections(topics: readonly TopicInfo[], now: Date): TopicSection[] {
 const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
 const weekAgo = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6).getTime();
 const today: TopicInfo[] = [], week: TopicInfo[] = [], earlier: TopicInfo[] = [], closed: TopicInfo[] = [];
 for (const t of topics) {
  if (t.state === "closed") { closed.push(t); continue; }
  const at = activityMs(t);
  if (at >= startOfToday) today.push(t);
  else if (at >= weekAgo) week.push(t);
  else earlier.push(t);
 }
 const sections: TopicSection[] = [
  { id: "Today", topics: today }, { id: "This week", topics: week }, { id: "Earlier", topics: earlier }, { id: "Closed", topics: closed },
 ];
 return sections.filter(s => s.topics.length > 0);
}

/** The note under a topic's composer after a send (TopicsModel.deliver): only a queued message
 *  says anything. */
export function sendNote(mode: string): string | null {
 return mode === "queued" ? "Queued: the topic reads it when its current turn ends." : null;
}

/** The host caps a topic message at 32 KiB, as agent.prompt (TopicsModel.maxMessageBytes). */
export const TOPIC_MESSAGE_BYTES = 32 * 1024;
export function messageTooLong(text: string): boolean {
 return new TextEncoder().encode(text).length > TOPIC_MESSAGE_BYTES;
}

/** New topic's draft (topics-new D, owner pick 2026-12-02): Start needs a title and a first message. */
export function draftStartable(title: string, message: string): boolean {
 return title.trim() !== "" && message.trim() !== "";
}

/** A draft holds something worth asking about before it is discarded: a title or a message. */
export function draftHasContent(title: string, message: string): boolean {
 return title.trim() !== "" || message.trim() !== "";
}

/** The draft's row in the list: its title as typed, "New topic" until there is one. */
export function draftRowTitle(title: string): string {
 return title.trim() || "New topic";
}

/** The draft's row shows under a search that its title holds (an untitled draft only without one). */
export function draftMatches(title: string, query: string): boolean {
 const q = query.trim().toLocaleLowerCase();
 return q === "" || title.toLocaleLowerCase().includes(q);
}

/** Rename in the row: Save once the title changed and is not empty. */
export function renameSavable(value: string, current: string): boolean {
 const title = value.trim();
 return title !== "" && title !== current;
}

/** The Topics view's order (AgentTopicList.ordered, desk_topics.go orderedTopics): open topics by
 *  last activity, newest first, then the closed ones the same way; rows without an id dropped. */
export function orderedTopics(topics: readonly TopicInfo[]): TopicInfo[] {
 return topics.filter(t => t.topic_id !== "").sort((a, b) => {
  const ac = a.state === "closed", bc = b.state === "closed";
  if (ac !== bc) return ac ? 1 : -1;
  const x = activityMs(a), y = activityMs(b);
  if (x !== y) return y - x;
  return a.topic_id < b.topic_id ? -1 : a.topic_id > b.topic_id ? 1 : 0;
 });
}

/** Why a topics call failed, in the iPhone app's words (TopicsModel.describe, desk_topics.go
 *  topicsProblem). */
export function topicsProblem(code: string, message = ""): string {
 switch (code) {
  case "topics_unreachable": return "Agent not reachable";
  case "topics_timeout": return "The agent didn't answer in time.";
  case "topic_rejected": return message === "" ? "The agent refused." : "The agent refused: " + message;
  case "topic_not_found": return "This topic is gone.";
  case "agent_not_found": return "This agent is gone.";
  case "topics_unsupported": return "This agent has no topics.";
  case "suggestion_not_found": return "That suggestion is gone.";
  case "already_accepted": return "Someone already started that topic.";
  case "organise_running": return "The agent is already organising.";
  case "topics_disabled": return "Topics are off for this agent.";
  case "invalid_message_ids": return "The agent's picked messages are no longer in its conversation.";
  case "seed_too_large": return "The earlier messages are too long to copy into a new topic. Try again, or start the topic without them.";
 }
 return "Couldn't reach the agent.";
}

/** A refusal that means the agent has no topics (any more), or topics are disabled (non-retryable):
 *  the page goes back to Chat. agent_not_found is not that answer (an agent herdr briefly can't
 *  resolve, as while it starts a topic): it keeps the list, as every other failure does
 *  (desk_topics.go topicsNotOffered). */
export function topicsNotOffered(code: string): boolean {
 return code === "topics_unsupported" || code === "topics_disabled" || code === "unsupported";
}

/** The topics the agent's session file holds (AgentView.topicSessions) as the list shows them
 *  until the agent answers: their ids and titles, in the list's order, state unknown. */
export function seededTopics(sessions: readonly TopicSession[]): TopicInfo[] {
 return orderedTopics(sessions.map(s => ({ topic_id: s.topicID, title: s.title, state: "unknown", queued: 0, turns: 0, created_unix_ms: s.createdMs, last_activity_unix_ms: s.createdMs })));
}

/** The topics the list shows: the agent's answer once it gave one, else the ones its session file
 *  holds (a first read still on its way, or one that failed). A cached answer that is stale and
 *  empty is not the agent's word either. */
export function listedTopics(u: Pick<TopicsUpdate, "offered" | "topics" | "stale"> | null, seeded: readonly TopicInfo[]): TopicInfo[] {
 if (u?.offered && !(u.stale && u.topics.length === 0)) return u.topics;
 return [...seeded];
}

/** A topic works (its chat shows the working dots and live command previews, as the Inbox's
 *  ChatView.sessionFooter): it runs or starts, or — unless its worker is explicitly dead or
 *  closed — its page has a working turn (a stopped topic's session file can retain a stale working
 *  snapshot while its transcript stays readable as history). */
export function topicWorking(t: Pick<TopicInfo, "state">, page: Pick<TranscriptPage, "working"> | null): boolean {
 if (t.state === "dead" || t.state === "closed") return false;
 return t.state === "running" || t.state === "starting" || !!page?.working;
}

/** How a failed agent.topics.send went, by herdr's code (desk_topics.go topicSendDelivery, iOS
 *  TopicsModel.deliver): its refusals were not delivered; a timeout, an unknown code or a broken
 *  link ("") may have been. */
export function topicSendDelivery(code: string): "refused" | "unconfirmed" {
 switch (code) {
  case "topics_unreachable": case "topic_rejected": case "topic_not_found": case "agent_not_found":
  case "topics_unsupported": case "topics_disabled": case "invalid_params": case "unsupported":
   return "refused";
 }
 return "unconfirmed";
}

/** What the page knows about an agent's topics offer (#745 topicsAvailable). `refused`: the agent
 *  answered it has none (not offered, no problem). A failed read carries a problem and is not that
 *  answer, so a session-backed offer and its polling survive it (#250). */
export interface TopicsOffer { offered: boolean; refused: boolean }
export function nextTopicsOffer(prev: TopicsOffer, u: Pick<TopicsUpdate, "offered" | "loaded" | "problem">): TopicsOffer {
 return { offered: u.offered, refused: u.loaded && !u.problem ? !u.offered : prev.refused };
}
/** The page shows Topics: a server with agent_topics, and the agent answered its list or its
 *  session file holds topics, unless it answered it has none. */
export function topicsShown(capable: boolean, offer: TopicsOffer, topicSessions: boolean): boolean {
 return capable && (offer.offered || (!offer.refused && topicSessions));
}

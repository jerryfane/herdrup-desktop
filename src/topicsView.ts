// The Topics view of an omp agent's page (herdrup #745 TopicsView.swift, herdr #475): New topic,
// search, the Inbox pinned first, the topics by last activity in day sections and the closed ones
// last; a topic opens its own chat, beside the list when the page is wide (iPad's layout) and in
// place of it otherwise. The list comes from Go (Desk.topicsFollow publishes topicsChanged).
import "./topics.css";
import { Desk, events } from "./mygo";
import type { AgentTopicSuggestionInfo, TopicSession, TopicsUpdate } from "./mygo";
import { errorText } from "./errors";
import { ConversationColumn } from "./conversationColumn";
import { arrivalGlide, arrivedRows, chatMoves, enterAddedText, enterRows, glideToEnd, movedByReader } from "./chatMotion";
import { ChatTail, disclosures, drawnRows, openDisclosures } from "./chatTail";
import { placeRows } from "./placeRows";
import { agentRowSignature, isAgentRow, isOwnSent, type AgentMessageView } from "./agentMessages";
import { ChatStatus } from "./chatStatus";
import { CHAT_SEND_FOLLOW_MS, ColdCiPollBudget, isDocumentHidden, reconcileOutgoing, selectChatPollDelay, type ColdCiSnapshot, type Outgoing } from "./chatPoll";
import { ciCheckIsCold, ciCheckIsFinished, currentPlan, cursorExpired, mergeOlder, readLive, reviewIsFinished, rowShown, type ChatRow, type Entry, type PlanItem, type TranscriptCiCheck, type TranscriptPage, type TranscriptReview, type TranscriptSubagent, type TranscriptWorking } from "./interactionModel";
import { rowTime } from "./gramDates";
import { activityMs, draftHasContent, draftMatches, draftRowTitle, draftStartable, foldShortcutLabel, inboxSelected, listedTopics, mayNavigate, messageTooLong, renameSavable, searchTopics, seededTopics, statusDot, statusText, topicSections, topicTitle, topicWorking, type TopicInfo } from "./topicsModel";
import { createLabel, isTicked, keptUnticks, messagesText, ORGANISE_WAIT_MS, organiseNote, organiseOver, proposalsHeading, settlePlan, suggestionTitle, tickedCount } from "./topicSuggestionsModel";
import { appleSymbols } from "./platform";
import { showAnchoredDialog } from "./anchoredDialog";
import { CLOSE_GLYPH, confirmAlert } from "./overlay";
import { setBusy } from "./spinner";
import infoIcon from "../third_party/phosphor/web/info.svg?url";
import tickedIcon from "../third_party/phosphor/web/check-circle-fill.svg?url";
import untickedIcon from "../third_party/phosphor/web/circle.svg?url";
import arrowDownIcon from "../third_party/phosphor/web/arrow-down.svg?url";
import { tooltip } from "./tooltip";
import { setPillVisible } from "./motion";
import { chatShowDetails } from "./chatPreference";
import { transcriptRows } from "./jobTimeline";
import { isMcpGuestEntry, parseTranscriptPage } from "./guestMessageModel";
import { mcpAppNames } from "./guestMessage";
import { liveStepLabel, shouldHideWorkingFooter, unshownWorking } from "./activityWords";
import { barButton, barCapsule } from "./bars";

const TOO_LONG = "Messages are limited to 32 KB. Send it in parts.";
const TOPIC_TRANSCRIPT_UNSUPPORTED = "This server can't show a topic's conversation.";
const TOPIC_GONE = "This topic's conversation can't be found.";
/** Maximum number of TopicChat instances retained across topic switches (LRU-evicted). */
const MAX_RETAINED_TOPIC_CHATS = 16;
/** "About topics", word for word as the owner approved it (topics-info proposal 1, 22 Nov). */
const ABOUT_TOPICS: readonly [string, string][] = [
 ["One subject each", "Topics are separate conversations with the same agent, one per subject (for example “Q4 board pack”). Each keeps its own history, so subjects don’t mix."],
 ["The Inbox", "The Inbox is the agent’s main conversation. Messages from outside (other agents, Gram, reviews) arrive there. Replies to something a topic started go back to that topic."],
 ["Working in parallel", "Several topics can work at the same time. A topic can look at another topic’s conversation, and the Inbox knows what every topic is doing."],
 ["Closing", "Closing a topic keeps everything: it writes a closing note, and you can reopen it later. Nothing is deleted."],
];

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text?: string): HTMLElementTagNameMap[K] {
 const node = document.createElement(tag); if (cls) node.className = cls; if (text !== undefined) node.textContent = text; return node;
}
function button(text: string, cls: string, run: () => void): HTMLButtonElement {
 const b = el("button", cls, text); b.type = "button"; b.onclick = run; return b;
}
/** The header's "Topics" back to the list where the list is hidden: an open topic's and the draft's. */
function topicsButton(host: Pick<TopicsHost, "symbol">, run: () => void): HTMLButtonElement {
 const b = button("Topics", "topic-list-open button-compact", run);
 b.title = "Show topics";
 void host.symbol("sidebar.leading", 16, "medium").then(icon => { icon.setAttribute("aria-hidden", "true"); b.prepend(icon); });
 return b;
}

/** What the page lends the Topics view. */
export interface TopicsHost {
 token: string;
 /** The guest's own name ("" for the owner): a topic send is credited as a Chat send is. */
 guestSelf: string;
 /** The agent's name as its row shows it: "SUGGESTED BY <NAME>". */
 agentName: string;
 /** The pane's agent harness ("omp", "agy", etc.), used as fallback prefix on the model footer. */
 harness?: string;
 /** Whether the shared pane is currently paused (unavailable to the guest). */
 paused?: () => boolean;
 /** Whether the viewer has owner detail scope (desktop owner OR approved browser owner link). */
 ownerDetails?: () => boolean;
 /** True when the server's capabilities are known and omit agent_transcript_topic. */
 topicTranscriptUnsupported?: () => boolean;
 guest: boolean;
 /** The topics the agent's session file holds: the list until the agent answers. */
 topicSessions: readonly TopicSession[];
 /** The chat's renderer for one transcript row; a question in it is not answered here (#745
  *  ChatModel.answersQuestions: a topic's question is the Inbox's, in the terminal). */
 renderRow(row: ChatRow, unfolded: Set<string>, live: boolean, topicID?: string, working?: TranscriptWorking | null, old?: HTMLElement | null): HTMLElement;
 /** What the chat's renderer draws agent messages with. */
 agentMessageView(unfolded: Set<string>): AgentMessageView;
 /** The chat's to-do card, subagents card and Gitmoot review card (interaction.ts), drawn into a
  *  topic's transcript as into the Inbox's; a topic's subagents don't open, its reviews do (herdr
  *  pages a review within the topic it was requested from). */
 renderPlan(items: PlanItem[], container: HTMLElement, session: string | undefined): HTMLElement;
 renderSubagents(agents: TranscriptSubagent[], container: HTMLElement): HTMLElement;
 renderReviews?(reviews: TranscriptReview[], container: HTMLElement, topic: string): HTMLElement;
 renderCiChecks?(checks: TranscriptCiCheck[], container: HTMLElement, topic: string, checkingIds: readonly string[]): HTMLElement | null;
 patchMountedCiChecks?(checks: readonly TranscriptCiCheck[], container: HTMLElement, topic: string, checkingIds: readonly string[]): void;
 /** The chat's bubble for a send from its composer (its files folded under it), until the
  *  transcript shows it. */
 renderOutgoing(message: Outgoing): HTMLElement;
 /** Lends the page's one composer (the Inbox's: files, dictation, saved prompts, its grow handle,
  *  its drafts and sends) to the open topic, or takes it back (null). */
 composer(topic: TopicComposer | null): void;
 /** The sidebar asks to open or close (its header's hide button, a topic's or the draft's
  *  "Topics" while it is closed): the page owns whether it is open (the switch's Topics). */
 setSidebar(open: boolean): void;
/** The open topic's (or the draft's) conversation now covers the Inbox chat, or leaves it. */
 covered(covering: boolean): void;
 /** The sidebar covers the conversation (a phone) rather than sitting beside it: the page reads it
  *  from the CSS (topics.css `--topics-overlay`). */
 overlays(): boolean;
 /** The page offers Topics now: a topic is no destination once it does not. */
 available(): boolean;
 /** Puts the focus on the visible Inbox composer, or the toolbar's Topics button when it can't take focus. */
 focusInbox(): void;
 /** Puts the focus on the toolbar's Topics button, for when nothing in the list is on screen. */
 focusTopicsButton(): void;
 symbol(name: string, size: number, weight: string): Promise<Element>;
}

/** What the page's composer needs of the open topic it writes to (interaction.ts sendPrompt). */
export interface TopicComposer {
 topicID: string;
 /** Where the composer sits, under the topic's conversation. */
 slot: HTMLElement;
 /** The height its editor may grow into: the conversation's. */
 room(): number;
 /** A closed topic takes no message. */
 closed(): boolean;
 placeholder(): string;
 /** What the composer has to say (a send's note, a file's problem), under the topic. */
 note(text: string): void;
 /** A send's bubble at the topic's tail; it settles with the receipt, or goes (null). */
 stage(message: Outgoing): (state: Outgoing["state"] | null, until?: number) => void;
}

// Menus go through the native popup (Desk.gramMenu): its choice comes back as a gramMenu event.
const menus = new Map<string, (item: string) => void>();
events.gramMenu.on(({ id, item }) => { const chosen = menus.get(id); if (chosen) { menus.delete(id); chosen(item); } });
function popup(items: string[], chosen: (item: string) => void) {
 const id = "topics:" + crypto.randomUUID();
 menus.set(id, chosen);
 void Desk.gramMenu(id, items).then(shown => { if (!shown) menus.delete(id); }, () => menus.delete(id));
}

/** A topic's status as muted words after its mark (Apple clean, owner picks 2026-11-24, item 12):
 *  the activity indicator while it works, a grey dot while it idles, none otherwise. */
export function topicStatus(t: TopicInfo): HTMLElement | null { return statusNode(statusText(t), statusDot(t)); }
function statusNode(text: string | null, mark: RowView["dot"]): HTMLElement | null {
 if (text === null) return null;
 const status = el("span", "topic-status");
 if (mark) { const node = el("span", mark === "working" ? "activity-spinner" : "topic-status-dot"); node.setAttribute("aria-hidden", "true"); status.append(node); }
 status.append(el("span", "topic-status-text", text));
 return status;
}

/** What a topic's row shows, read from its topic once per draw: the row is drawn from these values,
 *  and drawn again only when one of them changed (TopicsPane.row). */
interface RowView { title: string; time: string; closed: boolean; current: boolean; status: string | null; dot: "working" | "idle" | null; activity: string }
function rowView(topic: TopicInfo, current: boolean, now: Date): RowView {
 const ms = activityMs(topic);
 return { title: topicTitle(topic), time: ms > 0 ? rowTime(new Date(ms), now) : "", closed: topic.state === "closed", current, status: statusText(topic), dot: statusDot(topic), activity: topic.last_activity ?? "" };
}

/** A press on a row of the list, by the pointer that made it (TopicsPane.gestures): the button that
 *  began it (a secondary press asks for the menu of the row it landed on) and that row's node (a
 *  topic's row carries its topic id, data-topic). A pointer's pointerup or pointercancel comes once,
 *  as its last button lifts: that ends the gesture, whichever button began it. */
interface RowGesture { button: number; row: HTMLElement }

/** The sidebar's shortcut as the hide button's tooltip and a topic's "Topics" button show it. */
const FOLD_HINT = foldShortcutLabel(navigator.platform.startsWith("Mac"));

/** Organise's glyph: a sparkle, drawn here as the page's ••• is (no SF Symbol stand-in off the Mac). */
function organiseGlyph(): HTMLElement {
 const glyph = el("span", "topics-organise-glyph"); glyph.setAttribute("aria-hidden", "true");
 glyph.innerHTML = '<svg width="16" height="16" viewBox="0 0 20 20" aria-hidden="true"><g fill="currentColor"><path d="M8 3.5C8.6 7.6 9.4 9.4 13.5 11C9.4 12.6 8.6 14.4 8 18.5C7.4 14.4 6.6 12.6 2.5 11C6.6 9.4 7.4 7.6 8 3.5Z"/><path d="M16 1C16.3 3.1 16.9 3.7 19 4C16.9 4.3 16.3 4.9 16 7C15.7 4.9 15.1 4.3 13 4C15.1 3.7 15.7 3.1 16 1Z"/></g></svg>';
 return glyph;
}
/** Start's shortcut as the draft's composer names it (Ctrl+Return off the Mac). */
const START_KEY = navigator.platform.startsWith("Mac") ? "⌘↩" : "Ctrl+↩";

export class TopicsPane {
 /** The topics list, which slides in over the page's left edge (the page's body makes room). */
 readonly sidebar = el("aside", "topics-sidebar");
 /** The open topic's (or the draft's) conversation, over the Inbox chat in the page's body. */
 readonly content = el("div", "topics-content");
 private readonly problem = el("p", "topics-problem");
 private readonly rows = el("div", "topics-list");
 private readonly searchInput = el("input", "topics-search");
 private update: TopicsUpdate | null = null;
 /** The topics the agent's session file holds, listed until the agent answers its list. */
 private readonly seeded: TopicInfo[];
 private selected: string | null = null;
 private chat: TopicChat | null = null;
 /** Retained TopicChat instances by topic id (LRU-ordered, capped at MAX_RETAINED_TOPIC_CHATS)
  *  so switching topics avoids blank flicker and preserves scroll position and outgoing sends. */
 private readonly chats = new Map<string, TopicChat>();
 /** The notice over the list, owned by the newest list action (listNoticeSeq): its own answer
  *  (Create or Not now, Rename), or the lifecycle note of the topic closed or reopened from its row
  *  (that topic's, which its conversation shows too). Organise and opening a row clear it. */
 private listNotice: { text: string } | { topicID: string } | null = null;
 /** The newest list action, numbered as it starts: an older one's answer leaves the notice alone. */
 private listNoticeSeq = 0;
 /** Each topic's notes by slot (NoteSlot), by topic id: a send or a Close that settles after its
  *  topic was left shows there when the topic opens again. */
 private readonly notes: Record<NoteSlot, Map<string, string>> = { send: new Map(), lifecycle: new Map() };
 /** The newest Close or Reopen asked per topic id (lifecycle): only its answer writes the topic's
  *  lifecycle note, so an older one that comes back later changes nothing. */
 private readonly lifecycleSeq = new Map<string, number>();
 private inbox = "";
 /** The page shows Chat (not Terminal): a topic's conversation reads and writes only then. */
 private shown = false;
 /** The sidebar is open (the page's choice). */
 private open = false;
 /** Go follows the list: while the sidebar is open or a topic's conversation shows. */
 private following = false;
 /** The topic's (or the draft's) conversation covers the Inbox chat (host.covered). */
 private covering = false;
 private disposed = false;
 private readonly hideButton = barButton("Hide topics", () => this.setSidebar(false));
 private sheet: HTMLDialogElement | null = null;
 private readonly create = barButton("New topic", () => this.openDraft());
 /** New topic's draft (TopicDraft) until it starts or is discarded; `drafting` while the pane shows
  *  it (no topic open then). */
 private draft: TopicDraft | null = null;
 private drafting = false;
 /** Rename… in a topic's row: the row is its title's field with Save until saved or cancelled. */
 private renaming: RenameEditor | null = null;
 /** Each listed topic's row by topic id, kept across redraws (moved and updated in place) so the
  *  row under a pointer stays that topic's: `view` is what it shows, `seq` the draw that listed it. */
 private readonly rowNodes = new Map<string, { node: HTMLButtonElement; view: RowView | null; seq: number }>();
 private drawSeq = 0;
 /** The presses on rows of the list by pointerId, each until the task after its own pointer's
  *  release or cancel, a menu handled, or the window itself losing the focus (release): a redraw
  *  waits while any is held (heldRedraw), so a press, its click and its menu land on the rows as
  *  they were. */
 private readonly gestures = new Map<number, RowGesture>();
 private heldRedraw = false;
 /** Where the focus goes when the focused element in the list goes with a redraw: a started
  *  draft's row to its topic's, a rename's editor to its topic's row. */
 private heir: { node: HTMLElement; topicID: string } | null = null;
 private readonly listening = new AbortController();
 private readonly inboxRow = button("", "topics-inbox", () => this.showInbox());
 private readonly inboxActivity = el("span", "topics-row-activity");
 // Organise (herdrup #788, TopicsView.swift proposal 3): the agent proposes topics from its Inbox.
 private readonly organiseButton = barButton("Organise topics", () => void this.organise());
 private readonly bar = el("div", "topics-proposals-bar");
 private organising = false;
 private organiseText: string | null = null;
 /** When the agent took Organise (ms), and the timer that ends its wait. */
 private organiseAt = Infinity;
 private organiseTimer: ReturnType<typeof setTimeout> | undefined;
 /** The newest Organise request: an older one's reply, error or wait changes nothing. */
 private organiseSeq = 0;
 /** Proposals the reader unticked; every other one is ticked. */
 private unticked = new Set<string>();
 /** Create N topics or Not now is going through the proposals. */
 private settling = false;
 constructor(private readonly host: TopicsHost) {
  this.seeded = seededTopics(host.topicSessions);
  // The header is the agent sidebar's: the title, then one glass capsule of icon buttons (bars.ts
  // barCapsule, style.css .capsule): hide, Organise (only where the agent's suggestions are
  // served), New topic, About.
  const head = el("div", "topics-head");
  tooltip(this.hideButton, "Hide topics", FOLD_HINT);
  this.hideButton.setAttribute("aria-expanded", "true");
  void host.symbol("sidebar.leading", 15, "medium").then(icon => this.hideButton.append(icon));
  void host.symbol("plus", 15, "medium").then(icon => this.create.append(icon));
  this.organiseButton.hidden = true;
  head.append(el("strong", "t-bar-title", "Topics"), barCapsule([this.hideButton, this.organiseButton, this.create, this.aboutButton()]));
  this.searchInput.type = "search"; this.searchInput.placeholder = "Search topics";
  this.searchInput.setAttribute("aria-label", "Search topics");
  this.searchInput.oninput = () => this.drawList();
  // The search field with its glyph (Apple clean, item 11).
  const search = el("label", "topics-search-field");
  const glyph = el("span", "topics-search-glyph"); glyph.setAttribute("aria-hidden", "true");
  void host.symbol("magnifyingglass", 13, "semibold").then(icon => glyph.append(icon));
  search.append(glyph, this.searchInput);
  this.problem.setAttribute("role", "status"); this.problem.hidden = true;
  setPillVisible(this.bar, false);
  this.sidebar.setAttribute("aria-label", "Topics");
  this.sidebar.append(head, search, this.problem, this.rows, this.bar);
  // The Inbox, first in the list: a plain row like a topic's (Topics A-v2: no icon, no chevron).
  this.inboxRow.title = "Opens the agent's own conversation";
  const inboxTop = el("span", "topic-row-top"); inboxTop.append(el("strong", "topic-row-title", "Inbox"));
  const inboxLine = el("span", "topic-row-line"); inboxLine.append(this.inboxActivity);
  this.inboxRow.append(inboxTop, inboxLine);
  this.pressable(this.inboxRow);
  // A press ends with its own pointer's release or cancel anywhere, or with the window itself
  // losing the focus (a native menu, another app): not with an element's blur, which a window
  // listener sees in its capture phase (the rename field's, as a press takes the focus from it).
  const signal = this.listening.signal;
  window.addEventListener("pointerup", event => this.release(event.pointerId), { capture: true, signal });
  window.addEventListener("pointercancel", event => this.release(event.pointerId), { capture: true, signal });
  window.addEventListener("blur", event => { if (event.target === window) this.release(null); }, { signal });
  this.content.hidden = true;
  this.layout();
 }

 /** The page's place for Topics: `shown` while it shows Chat, `open` while its sidebar is out.
  *  The open topic reads and writes only while Chat shows; Go follows the list while the sidebar
  *  or a topic is on screen. */
 place(shown: boolean, open: boolean) {
  if (this.disposed) return;
  const wasShown = this.shown;
  this.shown = shown; this.open = open;
  if (shown !== wasShown) this.chat?.setActive(shown);
  this.layout();
 }

 dispose() {
  this.disposed = true; clearTimeout(this.organiseTimer); this.listening.abort();
  this.sheet?.close();
  for (const chat of this.chats.values()) chat.dispose();
  this.chats.clear();
  this.chat = null;
  if (this.following) void Desk.topicsFollow(this.host.token, false).catch(() => undefined);
 }

 /** Redraws retained topics in place when host availability (e.g. guest pause/resume) changes. */
 refreshLiveness() {
  if (!this.disposed) for (const chat of this.chats.values()) chat.refreshLiveness();
 }

/** The Inbox row's second line: what the agent does in its own conversation. */
 setInboxPreview(activity: string) {
  if (activity === this.inbox) return;
  this.inbox = activity; this.drawList();
 }

 /** Topics went away (the agent stopped offering them): no topic or draft covers the Inbox chat,
  *  and no navigation that started before goes on to land. */
 withdraw() {
  if (this.disposed) return;
  this.beginNav();
  this.pendingOpen = null;
  if (this.chat) { this.chat.saveScroll(); this.chat.setActive(false); this.chat = null; }
  this.selected = null; this.drafting = false;
  this.content.replaceChildren();
  this.layout();
 }

 /** A user control inside the Topics pane that shows or hides the sidebar. */
 private setSidebar(open: boolean) {
  this.beginNav();
  this.host.setSidebar(open);
 }

 /** Where the sidebar covers the conversation, choosing a conversation or the draft puts the list
  *  away first, so the conversation and its composer are what the focus goes to. */
 private dismissOverlay(): boolean {
  if (!this.open || !this.host.overlays()) return false;
  this.host.setSidebar(false);
  return true;
 }

 private dropChat(topicID: string) {
  const cached = this.chats.get(topicID);
  if (!cached) return;
  this.chats.delete(topicID);
  if (this.chat === cached) this.chat = null;
  cached.dispose();
 }

 apply(u: TopicsUpdate) {
  if (this.disposed) return;
  // New proposals arrived, or Organise's wait ran out: it has answered.
  if (this.organising && organiseOver(this.update?.suggestions ?? [], u.suggestions ?? [], this.organiseAt, performance.now())) this.endOrganise();
  this.unticked = keptUnticks(this.unticked, u.suggestions ?? []);
  const prevSelected = this.selected ? this.topics().find(t => t.topic_id === this.selected) : undefined;
  this.update = u;
  // start_failed: a starting topic ended before its first turn (e.g. seed_too_large). Clear
  // pendingOpen / deselect the failed topic and return cleanly to Inbox where the suggestion reopens.
  if (u.startFailed?.topicID) {
   const failedID = u.startFailed.topicID;
   const wasWatching = this.pending()?.id === failedID || this.selected === failedID;
   if (this.pendingOpen?.id === failedID) this.pendingOpen = null;
   if (this.selected === failedID) this.select(null);
   this.dropChat(failedID);
   this.drawList();
   if (wasWatching) this.select(null);
   return;
  }
  const topics = this.topics();
  const freshList = u.loaded && u.offered && !u.stale && !u.problem;
  if (freshList) {
   const live = new Set(topics.map(t => t.topic_id));
   for (const id of [...this.chats.keys()]) {
    if (!live.has(id) && id !== this.selected) this.dropChat(id);
   }
   // Disappearance of a 0-turn starting topic (guest with no event stream, or missed start_failed
   // event): return cleanly to Inbox instead of hanging on "This topic's conversation can't be found."
   if (this.selected && !live.has(this.selected) && prevSelected?.state === "starting" && prevSelected.turns === 0) {
    const gone = this.selected;
    this.select(null);
    this.dropChat(gone);
    this.drawList();
    return;
   }
   const pending = this.pending();
   if (pending && !live.has(pending.id) && u.requestedMs > pending.at) {
    this.pendingOpen = null;
    this.drawList();
    this.select(null);
    return;
   }
  }
  this.drawList();
  const pending = this.pending();
  if (pending && topics.some(t => t.topic_id === pending.id)) { this.pendingOpen = null; this.choose(pending.id); }
  for (const topic of topics) {
   const cached = this.chats.get(topic.topic_id);
   if (cached) cached.setTopic(topic);
  }
  if (this.chat && u.changed === this.chat.topicID) this.chat.refresh();
 }

 private topics(): TopicInfo[] { return listedTopics(this.update, this.seeded); }

 /** The sequence of the conversation area's navigation (Inbox, a topic, the draft): every
  *  user-initiated navigation (a row, the Inbox row, New topic, a draft's or a suggestion's Start,
  *  a "Continued in topic" link, the Topics button and shortcut) bumps it through beginNav. An async
  *  path (a list lookup, a Start request, a link's resolution) captures it BEFORE it awaits and may
  *  navigate only when it is unchanged and Topics is still offered (mayNavigate); else it only
  *  updates the list. */
 private nav = 0;
 navSeq(): number { return this.nav; }
 beginNav(): number { return ++this.nav; }
 /** A topic that just started, opening once the list brings it; void once a newer navigation ran. */
 private pendingOpen: { id: string; nav: number; at: number } | null = null;
 private pending(): { id: string; at: number } | null {
  const pending = this.pendingOpen;
  if (pending && !mayNavigate(pending.nav, this.nav, this.host.available())) this.pendingOpen = null;
  return this.pendingOpen;
 }
 /** Opens a topic by id (a suggestion's Start or its "Continued in topic" line, which the page has
  *  checked against the navigation sequence): one that just started opens once the list brings it. */
 openTopic(id: string) {
  if (!this.host.available()) return;
  if (this.topics().some(t => t.topic_id === id)) { this.pendingOpen = null; this.choose(id); return; }
  this.pendingOpen = { id, nav: this.nav, at: Date.now() };
  void Desk.topicsRefresh(this.host.token).catch(() => undefined);
 }
 /** Refresh (the page's button, ⌘R): the list is read again, and the open topic starts over from
  *  its newest page. */
 refresh() {
  void Desk.topicsRefresh(this.host.token).catch(() => undefined);
  this.chat?.refresh(true);
 }
 /** Wakes an open topic's poll immediately (e.g. on visibility return or window focus). */
 wake() {
  this.chat?.refresh(false);
 }

 /** The Inbox row, and a topic's "Inbox": the agent's own conversation is the one that shows; an
  *  overlaying phone sidebar is put away. */
 showInbox() { this.choose(null); }

 private layout() {
  this.sidebar.dataset.open = String(this.open);
  this.sidebar.inert = !this.open;
  if (this.open) this.sidebar.removeAttribute("aria-hidden"); else this.sidebar.setAttribute("aria-hidden", "true");
  // A topic's conversation (or the draft) covers the Inbox chat while Chat shows; with no topic
  // open the Inbox chat is the page's own.
  const covering = this.shown && (this.selected !== null || this.drafting);
  this.content.hidden = !covering;
  // Wherever the sidebar is closed, the header of what shows offers "Topics" to open it.
  this.chat?.setListButton(!this.open);
  this.draft?.setListButton(!this.open);
  this.drawList();
  const following = this.shown && (this.open || covering);
  if (following !== this.following) { this.following = following; void Desk.topicsFollow(this.host.token, following).catch(() => undefined); }
  if (covering !== this.covering) { this.covering = covering; this.host.covered(covering); }
 }

 private pruneChats() {
  if (this.chats.size <= MAX_RETAINED_TOPIC_CHATS) return;
  for (const [id, chat] of this.chats) {
   if (this.chats.size <= MAX_RETAINED_TOPIC_CHATS) break;
   if (id === this.selected || chat.hasOutgoing()) continue;
   this.chats.delete(id);
   chat.dispose();
  }
  for (const [id, chat] of this.chats) {
   if (this.chats.size <= MAX_RETAINED_TOPIC_CHATS) break;
   if (id === this.selected) continue;
   this.chats.delete(id);
   chat.dispose();
  }
 }

 /** Explicit user choice of a conversation (a row, the Inbox row, a topic link, a fresh Start):
  *  claims navigation, switches the conversation, puts an overlaying phone sidebar away, and moves
  *  focus to the visible conversation instead of letting an inert row drop it to BODY. */
 private choose(id: string | null) {
  if (id !== null && !this.host.available()) return;
  this.beginNav();
  this.select(id);
  const dismissed = this.dismissOverlay();
  if (this.chat) { if (!this.chat.focus() && dismissed) this.host.focusTopicsButton(); }
  else if (dismissed) this.host.focusInbox();
 }

 /** Changes which conversation is open without touching sidebar visibility: server-driven recovery
  *  (start_failed, disappearance) and stale completions call this directly; explicit user choices
  *  go through choose(). */
 private select(id: string | null) {
  // A topic is no destination while the page does not offer Topics.
  if (id !== null && !this.host.available()) return;
  // Choosing a row (or the list, narrow) leaves the draft as it is: its row opens it again.
  const fromDraft = this.drafting;
  this.drafting = false;
  if (!fromDraft && id === this.selected && (id === null || this.chat)) return;
  if (this.chat) {
   this.chat.saveScroll();
   this.chat.setActive(false);
   this.chat = null;
  }
  this.selected = id;
  const topic = id ? this.topics().find(t => t.topic_id === id) : undefined;
  if (topic) {
   const topicID = topic.topic_id;
   let chat = this.chats.get(topicID);
   if (chat) {
    // Refresh LRU position and sync latest metadata & notes.
    this.chats.delete(topicID);
    this.chats.set(topicID, chat);
    chat.setTopic(topic);
    chat.drawNote("send", this.notes.send.get(topicID) ?? null);
    chat.drawNote("lifecycle", this.notes.lifecycle.get(topicID) ?? null);
   } else {
    chat = new TopicChat(this.host, topic, () => this.setSidebar(true), () => this.showInbox(), {
     read: slot => this.notes[slot].get(topicID) ?? null,
     send: note => this.setNote(topicID, "send", note),
     lifecycle: item => this.lifecycle(topicID, item, false),
    });
    this.chats.set(topicID, chat);
    this.pruneChats();
   }
   this.chat = chat;
   this.content.replaceChildren(chat.root);
   chat.setActive(this.shown);
  } else {
   this.selected = null;
   this.content.replaceChildren();
  }
  this.layout();
  // Only now is the topic's pane drawn: a hidden scroller keeps no offset.
  if (this.chat) this.chat.restoreScroll();
 }

 /** A topic's note in one slot, drawn now when that topic is the one open (and over the list, when
  *  the list's notice is that topic's lifecycle note). */
 private setNote(topicID: string, slot: NoteSlot, note: string | null) {
  if (note) this.notes[slot].set(topicID, note); else this.notes[slot].delete(topicID);
  this.chats.get(topicID)?.drawNote(slot, note);
  if (slot === "lifecycle" && this.listNotice && "topicID" in this.listNotice && this.listNotice.topicID === topicID) this.drawNotice();
 }

 /** Close or Reopen of one topic, from its row's menu (fromList) or its conversation's: the newest
  *  request per topic owns the topic's lifecycle note, which a refusal sets and a success clears. */
 private lifecycle(topicID: string, item: "Close" | "Reopen", fromList: boolean) {
  const seq = (this.lifecycleSeq.get(topicID) ?? 0) + 1;
  this.lifecycleSeq.set(topicID, seq);
  // Only the notice changes: the rows stay, and the row whose menu asked keeps the focus.
  if (fromList) { this.listNoticeSeq++; this.listNotice = { topicID }; this.drawNotice(); }
  const call = item === "Reopen" ? Desk.topicsReopen : Desk.topicsClose;
  void call(this.host.token, topicID).then(() => null, (error: unknown) => errorText(error)).then(note => {
   if (!this.disposed && this.lifecycleSeq.get(topicID) === seq) this.setNote(topicID, "lifecycle", note);
  });
 }

 private drawList() {
  // An IME composing in the rename field, or a pointer pressed on a row: the list waits for it.
  if (this.renaming?.composing) { this.renaming.owed = true; return; }
  if (this.gestures.size) { this.heldRedraw = true; return; }
  this.heldRedraw = false;
  const query = this.searchInput.value;
  this.drawNotice();
  this.drawOrganise();
  this.inboxActivity.textContent = this.inbox;
  if (this.inboxActivity.parentElement) this.inboxActivity.parentElement.hidden = !this.inbox;
  if (inboxSelected(this.selected, this.drafting)) this.inboxRow.setAttribute("aria-current", "true"); else this.inboxRow.removeAttribute("aria-current");
  const nodes: HTMLElement[] = [this.inboxRow];
  const suggestions = this.suggestions();
  if (suggestions.length && query === "") {
   const heading = el("h3", "topics-section", proposalsHeading(this.host.agentName));
   heading.dataset.proposals = "";
   nodes.push(heading, ...suggestions.map(s => this.proposalRow(s)));
  }
  const topics = this.topics();
  // A row being renamed is its field, kept until saved or cancelled while its topic is listed,
  // matching the search or not (its activity may change under the search).
  if (this.renaming && !topics.some(t => t.topic_id === this.renaming!.topicID)) this.renaming = null;
  const renaming = this.renaming;
  const shown = searchTopics(topics, query, renaming?.topicID);
  const sections = topicSections(shown, new Date());
  // The draft's row leads Today (selected while the pane shows it), its title as typed.
  const draft = this.draft?.matches(query) ? this.draft : null;
  if (draft) {
   draft.setCurrent(this.drafting);
   if (sections[0]?.id !== "Today") sections.unshift({ id: "Today", topics: [] });
  }
  const seq = ++this.drawSeq;
  for (const [i, section] of sections.entries()) {
   nodes.push(el("h3", "topics-section", section.id));
   if (draft && i === 0) nodes.push(draft.row);
   for (const topic of section.topics) nodes.push(renaming?.topicID === topic.topic_id ? renaming.root : this.row(topic, seq));
  }
  for (const [id, kept] of this.rowNodes) if (kept.seq !== seq) this.rowNodes.delete(id);
  // The draft is a row: neither empty line applies beside it.
  if (!draft && this.update?.loaded && !topics.length && !this.update.problem && !this.update.stale) nodes.push(el("p", "topics-empty", "No topics yet."));
  else if (!draft && query.trim() !== "" && !shown.length) nodes.push(el("p", "topics-empty", "No topic matches."));
  const active = document.activeElement as HTMLElement | null;
  const held = active && this.rows.contains(active) ? active : null;
  // The rows stay attached, moved only where the order changed; the rename editor isn't moved at
  // all (a detached field loses its IME composition and its focus): the rows go around it.
  placeRows(this.rows, nodes, renaming?.root ?? null);
  // The focus in the list stays: on its element, moved, else on its topic's row (or the heir's),
  // else on the search field, never the page.
  if (held && (document.activeElement !== held || !held.isConnected)) {
   const topicID = held.dataset.topic ?? (this.heir?.node.contains(held) ? this.heir.topicID : undefined);
   const next = held.isConnected ? held : topicID ? this.rowNodes.get(topicID)?.node : undefined;
   (next?.isConnected ? next : this.searchInput).focus();
  }
  this.heir = null;
  this.drawBar();
 }

 /** A press on node (a row of the list) is a gesture of its pointer, holding the rows still until
  *  it ends (release). */
 private pressable(node: HTMLElement) {
  node.addEventListener("pointerdown", event => { this.gestures.set(event.pointerId, { button: event.button, row: node }); });
 }

 /** The press of one pointer ends (null: every press, as a menu is handled or the window loses the
  *  focus), in a later task: after its release's click or menu has acted on the rows as they were.
  *  A redraw held comes then, once no press is held. */
 private release(pointerId: number | null) {
  const ended = [...this.gestures].filter(([id]) => pointerId === null || id === pointerId);
  if (!ended.length) return;
  setTimeout(() => {
   for (const [id, gesture] of ended) if (this.gestures.get(id) === gesture) this.gestures.delete(id);
   if (this.gestures.size || !this.heldRedraw || this.disposed) return;
   this.drawList();
  });
 }

 /** The notice over the list: the list's own (listNotice), else why the newest read failed, else
  *  what Organise is doing. */
 private drawNotice() {
  const owned = this.listNotice === null ? undefined
   : "text" in this.listNotice ? this.listNotice.text : this.notes.lifecycle.get(this.listNotice.topicID);
  // Why the newest read failed shows only while the list has no rows: the rows it kept say more
  // (the agent busy with another topic misses a read; its topics are still there).
  const note = owned ?? (this.topics().length ? "" : this.update?.problem ?? "");
  this.problem.replaceChildren(); this.problem.hidden = note === "" && this.organiseText === null;
  // A refusal or problem has a dot; what Organise is doing is plain dim text (TopicsView: topics-organise-note).
  if (note) { const dot = el("span", "topics-problem-dot"); dot.setAttribute("aria-hidden", "true"); this.problem.append(dot, el("span", "", note)); }
  else if (this.organiseText !== null) this.problem.append(el("span", "topics-organise-note", this.organiseText));
 }

 private suggestions(): AgentTopicSuggestionInfo[] { return this.update?.suggestions ?? []; }

 /** Organise in the header: shown where suggestions are served, dim and disabled while it runs. */
 private drawOrganise() {
  const b = this.organiseButton;
  b.hidden = !this.update?.suggestionsServed;
  b.disabled = this.organising;
  b.setAttribute("aria-busy", String(this.organising));
  if (this.organising) { const spin = el("span", "ring-spinner"); spin.setAttribute("aria-hidden", "true"); b.replaceChildren(spin); }
  else b.replaceChildren(organiseGlyph());
 }

 /** Asks the agent to propose topics from its Inbox (TopicsModel.organise). */
 private async organise() {
  if (this.organising) return;
  const seq = ++this.organiseSeq;
  this.organising = true; this.organiseText = null; this.listNoticeSeq++; this.listNotice = null; this.organiseAt = Infinity; this.drawList();
  try {
   const queued = await Desk.topicsOrganise(this.host.token);
   if (this.disposed || seq !== this.organiseSeq) return;
   if (this.organising) {
    // performance.now: elapsed time, which a change of the wall clock doesn't move.
    this.organiseText = organiseNote(queued); this.organiseAt = performance.now();
    clearTimeout(this.organiseTimer);
    this.organiseTimer = setTimeout(() => { if (seq === this.organiseSeq && this.organising && !this.disposed) { this.endOrganise(); this.drawList(); } }, ORGANISE_WAIT_MS);
   }
  } catch (error) {
   if (this.disposed || seq !== this.organiseSeq) return;
   this.organising = false; this.organiseText = errorText(error);
  }
  this.drawList();
 }

 private endOrganise() {
  this.organising = false; this.organiseText = null; this.organiseAt = Infinity; clearTimeout(this.organiseTimer);
 }

 /** One proposal: ticked until the reader unticks it, with its message count and the agent's reason. */
 private proposalRow(s: AgentTopicSuggestionInfo): HTMLElement {
  const ticked = isTicked(this.unticked, s.suggestion_id);
  const title = suggestionTitle(s.title);
  const row = button("", "topics-proposal", () => {
   if (this.unticked.has(s.suggestion_id)) this.unticked.delete(s.suggestion_id); else this.unticked.add(s.suggestion_id);
   this.drawList();
  });
  row.dataset.proposal = s.suggestion_id;
  row.disabled = this.settling;
  this.pressable(row);
  row.setAttribute("role", "checkbox"); row.setAttribute("aria-checked", String(ticked));
  row.setAttribute("aria-label", title);
  if (s.reason) row.setAttribute("aria-description", s.reason);
  const tick = el("span", "topics-proposal-tick"); tick.setAttribute("aria-hidden", "true");
  // checkmark.circle.fill / circle: SF on a Mac, Phosphor's check-circle fill and circle elsewhere.
  if (appleSymbols()) void this.host.symbol(ticked ? "checkmark.circle.fill" : "circle", 20, "regular").then(svg => tick.append(svg));
  else { const mask = el("span", "topics-proposal-glyph"); mask.style.setProperty("--tick-icon", `url("${ticked ? tickedIcon : untickedIcon}")`); tick.append(mask); }
  const lines = el("span", "topics-row-lines");
  const top = el("span", "topic-row-top");
  top.append(el("strong", "topic-row-title", title));
  const count = messagesText(s.message_ids.length);
  if (count) top.append(el("span", "topic-row-time", count));
  lines.append(top);
  if (s.reason) lines.append(el("span", "topics-proposal-reason", s.reason));
  row.append(tick, lines);
  return row;
 }

 /** Not now · Create N topics under the list while there are proposals. */
 private drawBar() {
  const suggestions = this.suggestions();
  if (suggestions.length === 0) {
   setPillVisible(this.bar, false, { onHidden: () => { if (this.bar.hidden) this.bar.replaceChildren(); } });
   return;
  }
  const count = tickedCount(suggestions, this.unticked);
  const dismiss = button("Not now", "button-secondary", () => void this.settle(false));
  const create = button(createLabel(count), "button-filled", () => void this.settle(true));
  dismiss.disabled = this.settling; create.disabled = this.settling || count === 0;
  this.bar.replaceChildren(dismiss, create);
  setPillVisible(this.bar, true);
 }

 /** Create N topics starts the ticked proposals and sets the rest aside; Not now sets all aside. */
 private async settle(create: boolean) {
  if (this.settling) return;
  this.settling = true; this.drawList();
  const seq = ++this.listNoticeSeq;
  const plan = settlePlan(this.suggestions(), create ? this.unticked : new Set(this.suggestions().map(s => s.suggestion_id)));
  try {
   const problem = await Desk.topicsSettleSuggestions(this.host.token, plan.accept, plan.dismiss);
   this.answerList(seq, problem === "" ? null : { text: problem });
  } catch (error) { this.answerList(seq, { text: errorText(error) }); }
  this.settling = false; this.unticked = new Set();
  this.drawList();
 }

 /** A topic's row, kept across redraws by its topic id (rowNodes) and drawn again only where what it
  *  shows changed (RowView). Its click opens its topic; its menu is its own, or the row a secondary
  *  press landed on. */
 private row(topic: TopicInfo, seq: number): HTMLElement {
  const id = topic.topic_id;
  let kept = this.rowNodes.get(id);
  if (!kept) {
   // Opening a row clears the notice over the list, drawn now: an open row's select changes nothing.
   const node = button("", "topic-row", () => { this.listNoticeSeq++; this.listNotice = null; this.drawNotice(); this.choose(id); });
   node.dataset.topic = id;
   node.setAttribute("aria-haspopup", "menu");
   this.pressable(node);
   // A right click's menu is the row a secondary press landed on (the pointer may have moved since),
   // else the row it was asked of: never a primary press's row, as a second button added to a
   // primary press sends no pointerdown, only the contextmenu on the row under it.
   node.addEventListener("contextmenu", event => {
    event.preventDefault();
    const secondary = [...this.gestures.values()].find(gesture => gesture.button === 2);
    const topicID = secondary ? secondary.row.dataset.topic : id;
    this.release(null);
    if (topicID) this.rowMenu(topicID);
   });
   node.addEventListener("keydown", event => { if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) { event.preventDefault(); this.rowMenu(id); } });
   kept = { node, view: null, seq };
   this.rowNodes.set(id, kept);
  }
  kept.seq = seq;
  const view = rowView(topic, this.selected === id, new Date());
  const row = kept.node;
  const shown = kept.view;
  if (shown && (Object.keys(view) as (keyof RowView)[]).every(key => shown[key] === view[key])) return row;
  kept.view = view;
  if (view.closed) row.dataset.closed = ""; else delete row.dataset.closed;
  if (view.current) row.setAttribute("aria-current", "true"); else row.removeAttribute("aria-current");
  row.setAttribute("aria-label", view.title);
  const value = [view.status, view.activity].filter((part): part is string => !!part).join(", ");
  if (value) row.setAttribute("aria-description", value); else row.removeAttribute("aria-description");
  const top = el("span", "topic-row-top");
  top.append(el("strong", "topic-row-title", view.title));
  if (view.time) top.append(el("span", "topic-row-time", view.time));
  // Status, then the newest step: "• Working · Drawing the waiting state…".
  const line = el("span", "topic-row-line");
  const status = statusNode(view.status, view.dot); if (status) line.append(status);
  if (status && view.activity) line.append(el("span", "topic-row-sep", "·"));
  if (view.activity) line.append(el("span", "topics-row-activity", view.activity));
  row.replaceChildren(top);
  if (line.childElementCount) row.append(line);
  return row;
 }

 /** A topic's menu from its row: Rename…, and Close or Reopen as the topic is now. */
 private rowMenu(topicID: string) {
  const topic = this.topics().find(t => t.topic_id === topicID);
  if (!topic) return;
  popup(["Rename…", topic.state === "closed" ? "Reopen" : "Close"], item => {
   if (item === "Rename…") this.openRename(topic);
   else if (item === "Reopen" || item === "Close") this.lifecycle(topicID, item, true);
  });
 }

 private async act(call: () => Promise<void>) {
  const seq = ++this.listNoticeSeq;
  try { await call(); this.answerList(seq, null); }
  catch (error) { this.answerList(seq, { text: errorText(error) }); }
  if (!this.disposed) this.drawList();
 }

 /** A list action's answer for the notice over the list, kept only while that action (seq) is
  *  still the newest. */
 private answerList(seq: number, notice: { text: string } | null) {
  if (seq === this.listNoticeSeq) this.listNotice = notice;
 }

 /** The "i" in the header capsule: info.circle (SF on a Mac, Phosphor's info elsewhere). */
 private aboutButton(): HTMLButtonElement {
  const b = barButton("About topics", () => this.openAbout(b));
  b.setAttribute("aria-haspopup", "dialog");
  if (appleSymbols()) void this.host.symbol("info.circle", 15, "medium").then(icon => b.append(icon));
  else { const mask = el("span", "topics-about-glyph"); mask.style.setProperty("--about-icon", `url("${infoIcon}")`); b.append(mask); }
  return b;
 }

 /** About topics: a popover pointing at the "i". Escape or a click outside closes it; the list
  *  never moves. */
 private openAbout(anchor: HTMLElement) {
  this.sheet?.close();
  const dialog = el("dialog", "topics-about topics-about-popover"); this.sheet = dialog;
  dialog.setAttribute("aria-label", "About topics");
  const header = el("header");
  header.append(el("strong", "", "About topics"));
  const body = el("div", "topics-about-body");
  for (const [title, text] of ABOUT_TOPICS) { const part = el("section"); part.append(el("h3", "", title), el("p", "", text)); body.append(part); }
  dialog.append(header, body);
  showAnchoredDialog(dialog, anchor, true, () => { if (this.sheet === dialog) this.sheet = null; });
  const a = anchor.getBoundingClientRect(), width = Math.min(320, innerWidth - 16);
  const top = a.bottom + 8;
  dialog.style.left = `${Math.max(8, Math.min(a.left - 16, innerWidth - width - 8))}px`;
  dialog.style.top = `${top}px`; dialog.style.width = `${width}px`;
  dialog.style.maxHeight = `${Math.max(160, innerHeight - top - 16)}px`;
  body.scrollTop = 0;
 }

 /** New topic and the draft's row: the pane shows the draft, the one already begun if there is one. */
 private openDraft() {
  if (!this.host.available()) return;
  if (!this.draft) {
   const draft: TopicDraft = new TopicDraft(this.host, {
    // Its row opens this draft while it is the pane's: once it started (or went), a click its row
    // still gets (a press held over the Start's reply) does nothing.
    open: () => { if (this.draft === draft) this.openDraft(); },
    discard: () => void this.discardDraft(draft),
    start: (title, message) => this.startDraft(draft, title, message),
    list: () => this.setSidebar(true),
    edited: () => { if (this.searchInput.value.trim() !== "") this.drawList(); },
   });
   this.draft = draft;
   this.pressable(draft.row);
  }
  this.beginNav();
  if (this.chat) { this.chat.saveScroll(); this.chat.setActive(false); this.chat = null; }
  this.selected = null;
  this.drafting = true;
  this.content.replaceChildren(this.draft.root);
  this.layout();
  this.dismissOverlay();
  this.draft.focus();
 }

 /** The draft's X or Esc: it goes, after asking when it holds a title or a message; the focus goes
  *  back to New topic when the list shows, else to the toolbar's Topics button (a narrow page has
  *  put the list away, and what had the focus went with the draft). */
 private async discardDraft(draft: TopicDraft) {
  if (draft.hasContent() && !await confirmAlert("Discard this draft?", "Your draft will be deleted.", "Discard")) return;
  if (this.disposed || this.draft !== draft) return;
  this.draft = null;
  if (!this.drafting) { this.drawList(); return; }
  this.drafting = false;
  this.content.replaceChildren();
  this.layout();
  if (this.open) this.create.focus(); else this.host.focusTopicsButton();
 }

 /** The draft's Start: the topic starts with its first message and opens while the pane still shows
  *  that draft; a refusal is the draft's to show (TopicDraft.go). */
 private async startDraft(draft: TopicDraft, title: string, message: string) {
  if (messageTooLong(message.trim())) throw new Error(TOO_LONG);
  const nav = this.beginNav();
  const id = await Desk.topicsNew(this.host.token, title, message);
  if (this.disposed) return;
  // A topic chosen, the Inbox or the list shown while Start was out keeps the screen: the new row joins the list.
  const showing = this.drafting && this.draft === draft;
  const current = showing && mayNavigate(nav, this.nav, this.host.available());
  if (this.draft === draft) this.draft = null;
  // Its row arrives with the list the start publishes; the chat opens on it now.
  if (!this.topics().some(t => t.topic_id === id)) {
   const now = Date.now();
   this.update = { ...(this.update ?? { token: this.host.token, loaded: true, topics: [], suggestions: [], suggestionsServed: false, requestedMs: 0 }),
    offered: true, stale: false,
    topics: [{ topic_id: id, title: title.trim(), state: "starting", queued: 0, turns: 0, created_unix_ms: now, last_activity_unix_ms: now }, ...this.topics()] };
  }
  // Its row's focus goes to the new topic's row (heir), or the search field where the search leaves it out.
  if (current) this.choose(id);
  else { this.heir = { node: draft.row, topicID: id }; this.drawList(); if (showing) this.select(null); }
 }

 /** Rename… from a row's menu, in the row itself (topics-new D, owner pick 2026-12-02): its title's
  *  field, Cancel and Save, which waits for a changed title; Enter saves, Esc (anywhere in the
  *  editor) cancels, and the row comes back with the focus. */
 private openRename(topic: TopicInfo) {
  const field = el("input", "text-input topic-rename-field");
  field.value = topic.title; field.maxLength = 200; field.autocomplete = "off"; field.placeholder = "Title"; field.setAttribute("aria-label", "Title");
  // Cancel names Esc in its tooltip: beside Cancel and Save the 320 px column holds only "↩ saves".
  const cancel = button("Cancel", "button-secondary topic-rename-cancel", () => done(false)); tooltip(cancel, "Cancel", "Esc");
  const save = button("Save", "button-filled topic-rename-save", () => done(true));
  const bar = el("div", "topic-rename-bar");
  bar.append(el("span", "topics-key-hint", "↩ saves"), cancel, save);
  const root = el("div", "topic-rename");
  root.setAttribute("role", "group"); root.setAttribute("aria-label", "Rename topic");
  root.append(field, bar);
  const editing: RenameEditor = { topicID: topic.topic_id, root, composing: false, owed: false };
  const ready = () => { save.disabled = !renameSavable(field.value, topic.title); };
  const done = (keep: boolean) => {
   if (this.renaming !== editing) return;
   const title = field.value.trim();
   // The focus in the editor goes back to the topic's row (heir), or to the search field where
   // the search no longer shows it.
   this.renaming = null; this.heir = { node: root, topicID: topic.topic_id };
   this.drawList();
   if (keep && renameSavable(title, topic.title)) void this.act(() => Desk.topicsRename(this.host.token, topic.topic_id, title));
  };
  // A redraw owed while the IME composed comes once the composition ends (or the field is left),
  // in a later task: the press that ended it acts on the rows as they were.
  const compose = (on: boolean) => {
   if (this.renaming !== editing) return;
   editing.composing = on;
   if (!on && editing.owed) { editing.owed = false; setTimeout(() => { if (!this.disposed) this.drawList(); }); }
  };
  field.addEventListener("compositionstart", () => compose(true));
  field.addEventListener("compositionend", () => compose(false));
  field.addEventListener("blur", () => compose(false));
  field.addEventListener("input", ready);
  field.addEventListener("keydown", event => { if (event.key === "Enter" && !event.isComposing) { event.preventDefault(); done(true); } });
  root.addEventListener("keydown", event => {
   if (event.key === "Escape" && !event.isComposing) { event.preventDefault(); event.stopPropagation(); done(false); }
  });
  ready();
  this.renaming = editing;
  this.drawList();
  field.focus(); field.select();
 }
}

/** A topic's row being renamed: its editor, and an IME composing in its field, while which the list
 *  waits (owed), since a redraw then would break the composition. */
interface RenameEditor { topicID: string; root: HTMLElement; composing: boolean; owed: boolean }

/** New topic as a draft where its conversation will live (topics-new D "Draft in the pane", owner
 *  pick 2026-12-02): no sheet. Its row leads the list ("Draft", its title as typed); the pane holds
 *  the title at the top with an X that discards the draft (and "Topics" back to the list where the
 *  list is hidden, keeping the draft), and at the bottom a composer with the first message and the
 *  one violet Start. Enter in the title goes to the message, ⌘↩ (Ctrl+↩) starts, Esc discards
 *  (TopicsPane.discardDraft asks first when the draft holds something). While Start is out, the
 *  title and message are read-only and the draft can't be discarded: the request can't be taken back. */
class TopicDraft {
 readonly root = el("section", "topic-draft");
 readonly row = button("", "topic-row topic-draft-row", () => this.o.open());
 private readonly rowTitle = el("strong", "topic-row-title", draftRowTitle(""));
 private readonly title = el("input", "text-input topic-draft-title");
 private readonly message = el("textarea", "topic-draft-input");
 private readonly start = button("", "button-filled topic-draft-start", () => void this.go());
 private readonly label = document.createTextNode("Start");
 private readonly problem = el("p", "form-field-error topic-draft-problem");
 private readonly discard = button("", "icon-button topic-draft-close", () => this.o.discard());
 /** "Topics" wherever the list is not shown (a narrow page), as an open topic's header has it. */
 private readonly list = el("span", "topic-list-button");
 private starting = false;
 constructor(host: Pick<TopicsHost, "agentName" | "symbol">, private readonly o: { open(): void; discard(): void; start(title: string, message: string): Promise<void>; list(): void; edited(): void }) {
  const agentName = host.agentName;
  const rowTop = el("span", "topic-row-top");
  rowTop.append(this.rowTitle);
  this.row.append(rowTop, el("span", "topic-row-line", "Draft"));
  this.row.setAttribute("aria-label", this.rowTitle.textContent ?? ""); this.row.setAttribute("aria-description", "Draft");
  this.title.autocomplete = "off"; this.title.maxLength = 200; this.title.placeholder = "Topic title"; this.title.setAttribute("aria-label", "Title");
  const discard = this.discard;
  discard.setAttribute("aria-label", "Discard draft"); discard.innerHTML = CLOSE_GLYPH; tooltip(discard, "Discard draft", "Esc");
  this.list.append(topicsButton(host, () => o.list())); this.list.hidden = true;
  const head = el("div", "topic-draft-head");
  head.append(this.list, this.title, discard);
  const empty = el("div", "topic-draft-empty");
  empty.append(el("strong", "", agentName ? `New topic in ${agentName}` : "New topic"));
  const body = el("div", "topic-draft-body");
  body.append(empty);
  this.problem.setAttribute("role", "alert"); this.problem.hidden = true;
  this.message.rows = 3; this.message.placeholder = "What should this topic work on?"; this.message.setAttribute("aria-label", "First message");
  this.start.append(this.label);
  const bar = el("div", "topic-draft-bar");
  bar.append(el("span", "topics-key-hint", `${START_KEY} to start`), this.start);
  const composer = el("div", "topic-draft-composer");
  composer.append(this.message, bar);
  const foot = el("div", "topic-draft-foot");
  foot.append(this.problem, composer);
  this.root.setAttribute("aria-label", "New topic");
  this.root.append(head, body, foot);
  this.title.addEventListener("input", () => {
   const shown = draftRowTitle(this.title.value);
   this.rowTitle.textContent = shown; this.row.setAttribute("aria-label", shown);
   this.ready();
   o.edited();
  });
  this.message.addEventListener("input", () => this.ready());
  this.title.addEventListener("keydown", event => { if (event.key === "Enter" && !event.isComposing) { event.preventDefault(); this.message.focus(); } });
  this.message.addEventListener("keydown", event => { if ((event.metaKey || event.ctrlKey) && event.key === "Enter") { event.preventDefault(); void this.go(); } });
  this.root.addEventListener("keydown", event => {
   if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
   event.preventDefault(); if (!this.starting) o.discard();
  });
  this.ready();
 }

 /** The title while it has none, else the message. */
 focus() { (this.title.value.trim() === "" ? this.title : this.message).focus(); }
 hasContent(): boolean { return draftHasContent(this.title.value, this.message.value); }
 matches(query: string): boolean { return draftMatches(this.title.value, query); }
 setCurrent(current: boolean) { if (current) this.row.setAttribute("aria-current", "true"); else this.row.removeAttribute("aria-current"); }
 setListButton(shown: boolean) { this.list.hidden = !shown; }

 /** Start waits for a title and a message; while it works it keeps the focus (setBusy). */
 private ready() { this.start.disabled = !this.starting && !draftStartable(this.title.value, this.message.value); }

 /** Starting: what was sent can't change under the request, nor go with a discard. */
 private setStarting(starting: boolean) {
  this.starting = starting; setBusy(this.start, starting); this.label.textContent = starting ? "Starting…" : "Start";
  this.title.readOnly = starting; this.message.readOnly = starting; this.discard.disabled = starting;
  this.ready();
 }

 private async go() {
  if (this.starting || !draftStartable(this.title.value, this.message.value)) return;
  this.problem.hidden = true; this.setStarting(true);
  try { await this.o.start(this.title.value, this.message.value); }
  catch (error) { this.problem.textContent = errorText(error); this.problem.hidden = false; }
  finally { this.setStarting(false); }
 }
}

/** A topic's notes, apart so neither clears the other: the composer's (`send`: a send's receipt or
 *  refusal, a file's problem) and what Close or Reopen answered (`lifecycle`). */
type NoteSlot = "send" | "lifecycle";

/** What an open topic does with its notes, bound to it by the pane (TopicsPane.select): it reads
 *  either slot, writes its composer's (`send`) only, and asks Close or Reopen, whose answer the pane
 *  writes when that request still owns the topic's `lifecycle` slot (TopicsPane.lifecycle). */
interface TopicNotes {
 read(slot: NoteSlot): string | null;
 send(note: string | null): void;
 lifecycle(item: "Close" | "Reopen"): void;
}

/** One topic's conversation (TopicChat): agent.transcript with `topic`, under it the page's own
 *  composer (the Inbox's, lent while the topic shows: TopicsHost.composer), which sends to this
 *  topic only (agent.topics.send). */
class TopicChat {
 readonly root = el("div", "topic-chat");
 /** "Topics ⌥⌘T": shown wherever the list is not (folded, or narrow). */
 private readonly list = el("span", "topic-list-button");
 private readonly listButton: HTMLButtonElement;
 private readonly hint = el("span", "topic-list-hint", FOLD_HINT);
 private readonly title = el("strong", "topic-chat-title");
 private readonly status = el("span", "topic-chat-status");
 private readonly messagesWrap = el("div", "topic-messages-wrap");
 private readonly statusLine = new ChatStatus();
 private readonly messages = el("div", "chat-transcript topic-transcript");
 private readonly jumpLatest: HTMLButtonElement;
 /** The topic's handovers its reader unfolded (chatRelay.ts), by entry id. */
 private readonly unfolded = new Set<string>();
 private readonly notice = el("p", "interaction-status topic-notice");
 /** The composer's notes: the pane's `send` slot for this topic (TopicNotes). */
 private readonly note = el("p", "topic-send-note");
 /** What Close or Reopen answered: the pane's `lifecycle` slot for this topic (TopicNotes). */
 private readonly actionNote = el("p", "topic-send-note topic-action-note");
 /** Where the page's composer sits while this topic shows. */
 private readonly composerSlot = el("div", "topic-composer-slot");
 private readonly earlier = button("Earlier messages", "chat-earlier button-plain button-compact", () => { void this.load(true); });
 private page: TranscriptPage | null = null;
 private entries: Entry[] = [];
 private before: string | undefined;
 private outgoing: Outgoing[] = [];
 private followUntil = 0;
 private busy = false;
 private again = false;
 private savedScrollTop: number | null = null;
 private savedAtBottom = true;
 private transcriptUnsupported = false;
 private refreshedMissingStart = false;
 /** The next live read starts over from the newest page (readLive with no held page), dropping
  *  the topic's history and cursors: Refresh, an older page whose cursor herdr expired, or one
  *  that showed handovers otherwise than the held history (mergeOlder), and a live read that
  *  started over itself (readLive's restart). Cleared only when a newest page lands. Written
  *  only through setPaging, with `before`. */
 private restart = false;
 /** An older page can be read: a cursor is held and no restart has made it unusable. Earlier
  *  messages shows, and its action runs, only then. */
 private get paging(): boolean { return !!this.before && !this.restart; }
 /** The topic's paging state: the older page's cursor and whether a restart made it unusable.
  *  Both change only here, and Earlier messages follows at once, not at a draw that a held
  *  newest-page read puts off. */
 private setPaging(before: string | undefined, restart: boolean) { this.before = before; this.restart = restart; this.earlier.hidden = !this.paging; }
 private active = false;
 private readFailed = false;
 /** The rows wait for a redraw until the topic is on screen again (redraw). */
 private stale = false;
 private coldCiBudget = new ColdCiPollBudget();
 private coldCiDeadlineTimer: number | undefined;
 private liveNotice = "";
 private disposed = false;
 private timer: number | undefined;
 /** The working dots, the recap and the model line under the topic, as under the Inbox. */
 private readonly tail = new ChatTail();
 /** The conversation's width, with the Inbox's edge handles and saved width (shared with Gram). */
 private readonly column: ConversationColumn;
 private readonly resize: ResizeObserver;
 private readonly stopMcpAppNames: () => void;
 /** What the page's composer needs of this topic while it writes here. */
 private readonly composer: TopicComposer;

 constructor(private readonly host: TopicsHost, private topic: TopicInfo, showList: () => void, showInbox: () => void, notes: TopicNotes) {
  // The topic's header (Apple clean, owner picks 2026-11-24, items 14 and 15): [sidebar Topics ⌥⌘T |]
  // ‹ Inbox | title, status … •••, its text buttons capsules.
  this.listButton = topicsButton(host, showList);
  this.hint.setAttribute("aria-hidden", "true");
  const rule = () => { const r = el("span", "topic-chat-rule"); r.setAttribute("aria-hidden", "true"); return r; };
  this.list.append(this.listButton, this.hint, rule());
  const inbox = button("", "topic-inbox-link button-compact", () => showInbox());
  inbox.title = "Opens the agent's own conversation";
  const chevron = el("span", "topic-inbox-chevron"); chevron.setAttribute("aria-hidden", "true");
  void host.symbol("chevron.left", 13, "semibold").then(icon => chevron.append(icon));
  inbox.append(chevron, el("span", "", "Inbox"));
  const actions = button("", "topic-actions", () => popup([this.topic.state === "closed" ? "Reopen" : "Close"], item => {
   if (item === "Reopen" || item === "Close") notes.lifecycle(item);
  }));
  actions.setAttribute("aria-label", "Topic actions"); actions.setAttribute("aria-haspopup", "menu");
  // The page's own ••• (interaction.ts showMuted): ellipsis has no Windows/Linux stand-in.
  actions.innerHTML = '<svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true"><g fill="currentColor"><circle cx="4" cy="10" r="1.5"/><circle cx="10" cy="10" r="1.5"/><circle cx="16" cy="10" r="1.5"/></g></svg>';
  const heading = el("div", "topic-chat-heading"); heading.append(this.title, this.status);
  const header = el("header", "topic-chat-header"); header.append(this.list, inbox, rule(), heading, actions);
  this.earlier.hidden = true;
  this.notice.setAttribute("role", "status");
  this.note.setAttribute("role", "status"); this.note.hidden = true;
  this.actionNote.setAttribute("role", "status"); this.actionNote.hidden = true;
  this.composer = {
   topicID: topic.topic_id, slot: this.composerSlot,
   room: () => this.messages.clientHeight,
   closed: () => this.topic.state === "closed",
   placeholder: () => this.topic.state === "closed" ? "Closed. Reopen it to continue." : `Message ${this.topic.title.trim() ? this.topic.title.trim() : "this topic"}`,
   note: notes.send,
   stage: message => this.stage(message),
  };
  this.column = new ConversationColumn(this.root, () => this.layout());
  this.jumpLatest = button("", "chat-jump-latest topic-jump-latest glass glass-control glass-pill", () => {
   this.messages.scrollTop = this.messages.scrollHeight;
   this.updateJump();
  });
  this.jumpLatest.setAttribute("data-glass-lens", "");
  setPillVisible(this.jumpLatest, false);
  this.jumpLatest.setAttribute("aria-label", "Jump to latest message");
  tooltip(this.jumpLatest, "Jump to latest message");
  if (appleSymbols()) void host.symbol("arrow.down", 18, "medium").then(icon => this.jumpLatest.replaceChildren(icon));
  else {
   const icon = el("span", "jump-latest-glyph");
   icon.style.setProperty("--jump-glyph", `url("${arrowDownIcon}")`);
   this.jumpLatest.replaceChildren(icon);
  }
  this.messages.addEventListener("scroll", () => this.updateJump());
  this.messagesWrap.append(this.messages, this.jumpLatest, this.statusLine.board, this.statusLine.line);
  this.root.append(header, this.notice, this.messagesWrap, this.composerSlot, this.note, this.actionNote, ...this.column.handles, this.column.readout);
  this.drawNote("send", notes.read("send"));
  this.drawNote("lifecycle", notes.read("lifecycle"));
  this.setTopic(topic);
  this.messages.append(this.earlier);
  this.resize = new ResizeObserver(() => this.layout());
  this.resize.observe(this.root);
  this.stopMcpAppNames = mcpAppNames.subscribe(() => {
   if (this.disposed || !this.hasOwnerDetails()) return;
   if (this.entries.some(isMcpGuestEntry)) this.draw(false);
  });
 }

 /** The frame of a glide to the end, 0 without one. */
 private gliding = 0;
 private atBottom(): boolean {
  return !!this.gliding || this.messages.scrollHeight - this.messages.scrollTop - this.messages.clientHeight <= 8;
 }
 /** Takes the reader along to what just came in; their own scrolling ends it. */
 private glideToLatest() {
  const box = this.messages;
  if (this.gliding || box.scrollHeight - box.clientHeight - box.scrollTop <= 0.5) return;
  let set = box.scrollTop;
  glideToEnd(box, arrivalGlide(), {
   left: () => this.disposed || movedByReader(box, set),
   write: top => { box.scrollTop = top; set = box.scrollTop; },
   frame: id => { this.gliding = id; },
   over: () => this.updateJump(),
  });
 }

 private updateJump() {
  setPillVisible(this.jumpLatest, !!this.page && !this.atBottom());
 }

 hasOutgoing(): boolean { return this.outgoing.length > 0; }

 saveScroll() {
  this.savedAtBottom = this.atBottom();
  this.savedScrollTop = this.messages.scrollTop;
 }

 restoreScroll() {
  if (this.savedAtBottom) this.messages.scrollTop = this.messages.scrollHeight;
  else if (this.savedScrollTop !== null) this.messages.scrollTop = this.savedScrollTop;
  this.updateJump();
 }

 /** The column's width and handles (the composer lays itself out where it sits). */
 private layout() {
  if (this.disposed || !this.root.isConnected) return;
  this.column.update();
 }

 /** The "Topics" button wherever the list is not shown; its ⌥⌘T hint only where the shortcut folds. */
 setListButton(shown: boolean) {
  this.list.hidden = !shown;
  this.listButton.title = `Show topics (${FOLD_HINT})`;
 }
 focus(): boolean { const input = this.composerSlot.querySelectorAll("textarea")[0]; if (!input || input.disabled) return false; input.focus(); return true; }

 /** On screen (Topics shows it): it reads its conversation and the page's composer writes here. */
 setActive(active: boolean) {
  if (active === this.active || this.disposed) return;
  this.active = active;
  clearTimeout(this.timer);
  this.clearColdCiDeadlineTimer();
  this.host.composer(active ? this.composer : null);
  if (active) {
   if (this.stale) this.draw(false);
   else if (this.page) {
    const snap = this.coldCiSnapshot();
    this.host.patchMountedCiChecks?.(this.page.ci_checks ?? [], this.statusLine.board, this.topic.topic_id, snap.checkingIds);
    this.syncColdCiDeadlineTimer(snap.nextDeadlineAtMs);
   }
   void this.load(false);
  }
 }

 dispose() {
  if (this.active) this.host.composer(null);
  this.disposed = true; this.active = false; clearTimeout(this.timer);
  this.stopMcpAppNames();
  this.clearColdCiDeadlineTimer();
  this.resize.disconnect(); this.column.dispose();
 }

 setTopic(topic: TopicInfo) {
  this.topic = topic;
  const title = topicTitle(topic);
  this.title.textContent = title;
  const status = topicStatus(topic);
  this.status.replaceChildren(...(status ? [status] : []));
  this.root.dataset.closed = String(topic.state === "closed");
  // The composer's prompt and whether it takes a message follow the topic (closed, its title).
  if (this.active) this.host.composer(this.composer);
  // Its state decides the working dots (topicWorking): a change shows or hides them at once.
  this.redraw();
 }

 /** The open topic changed (an owner's agent.topics.changed): read its tail now; startOver
  *  (Refresh) reads its newest page instead, dropping the history held. */
 refresh(startOver = false) {
  if (startOver) this.setPaging(this.before, true);
  if (this.active) void this.load(false);
 }

 get topicID(): string { return this.topic.topic_id; }

 drawNote(slot: NoteSlot, note: string | null) {
  const line = slot === "send" ? this.note : this.actionNote;
  line.textContent = note ?? ""; line.hidden = !note;
 }

 /** A send from the page's composer: its bubble at the topic's tail until the transcript shows it
  *  (reconcileOutgoing), and its settling: the receipt it ends with, or gone (refused). */
 private stage(message: Outgoing): (state: Outgoing["state"] | null, until?: number) => void {
  this.outgoing = [...this.outgoing, message];
  this.followUntil = message.until;
  this.draw(true);
  return (state, until) => {
   const nextUntil = until ?? message.until;
   this.outgoing = state ? this.outgoing.map(o => o.id === message.id ? { ...o, state, until: nextUntil } : o) : this.outgoing.filter(o => o.id !== message.id);
   if (state === "submitted" || state === "unconfirmed") this.followUntil = Math.max(this.followUntil, nextUntil);
   if (this.disposed) return;
   this.draw(false);
   if (state) void this.load(false);
  };
 }
 /** Redraws retained rows and footer after a host liveness change (e.g. guest pause/resume). */
 refreshLiveness() {
  if (!this.disposed) this.redraw();
 }

 /** Draws the rows held again. Every topics update reaches every topic kept open, and only one of
  *  them is on screen: the others draw once, when they come back to it (setActive). */
 private redraw() {
  if (!this.page) return;
  if (this.active) this.draw(false); else this.stale = true;
 }

 private hasOwnerDetails(): boolean {
  return this.host.ownerDetails ? this.host.ownerDetails() : !this.host.guest;
 }

 private coldCiIds(): string[] {
  return (this.page?.ci_checks ?? []).filter(ciCheckIsCold).map(c => c.id);
 }

 private coldCiSnapshot(): ColdCiSnapshot {
  if (!this.hasOwnerDetails() || this.readFailed || this.host.paused?.()) return { checkingIds: [], nextDeadlineAtMs: null };
  return this.coldCiBudget.snapshot(this.coldCiIds());
 }

 private clearColdCiDeadlineTimer() {
  if (this.coldCiDeadlineTimer !== undefined) {
   clearTimeout(this.coldCiDeadlineTimer);
   this.coldCiDeadlineTimer = undefined;
  }
 }

 /** Schedules a presentation-only timer for the earliest provisional cold-CI deadline captured by
  *  the same atomic snapshot used to paint, so mounted CI cards and open sheets always settle to
  *  "Status unknown" at the 8 s cutoff even when a reply lands across the boundary or a read hangs,
  *  without triggering any transcript RPC. */
 private syncColdCiDeadlineTimer(nextDeadlineAtMs: number | null) {
  this.clearColdCiDeadlineTimer();
  if (nextDeadlineAtMs === null || this.disposed || !this.active || !this.hasOwnerDetails() || this.readFailed || this.host.paused?.()) return;
  const delay = Math.max(0, nextDeadlineAtMs - this.coldCiBudget.nowMs());
  this.coldCiDeadlineTimer = window.setTimeout(() => {
   this.coldCiDeadlineTimer = undefined;
   if (this.disposed || !this.active) return;
   const checks = this.page?.ci_checks ?? [];
   const snap = this.coldCiSnapshot();
   this.host.patchMountedCiChecks?.(checks, this.statusLine.board, this.topic.topic_id, snap.checkingIds);
   this.syncColdCiDeadlineTimer(snap.nextDeadlineAtMs);
  }, delay);
 }

 private async load(older: boolean, pollFollowUp = false) {
  if (this.disposed || !this.active || (older && !this.paging)) return;
  if (this.transcriptUnsupported || this.host.topicTranscriptUnsupported?.()) {
   this.transcriptUnsupported = true;
   this.liveNotice = TOPIC_TRANSCRIPT_UNSUPPORTED;
   this.notice.textContent = TOPIC_TRANSCRIPT_UNSUPPORTED;
   this.readFailed = true;
   return;
  }
  if (this.busy) { if (!older) this.again = true; return; }
  this.busy = true; this.earlier.disabled = true; clearTimeout(this.timer);
  const session = this.page?.session_id;
  try {
   const held = new Set(this.entries.map(entry => entry.id));
   // Scroll state is read when the reply is applied, not when the read started: a reader who
   // scrolled up while it was pending stays where they are (#252 review).
   let height = 0, follow = false;
   const measure = () => { height = this.messages.scrollHeight; follow = this.atBottom(); };
   if (older) {
    const next: TranscriptPage = parseTranscriptPage(await Desk.topicTranscript(this.host.token, this.topic.topic_id, "", this.before!, ""));
    const newest = this.page;
    if (this.disposed || !newest || next.session_id !== session || newest.session_id !== session) return;
    const merged = mergeOlder(newest, this.entries, next);
    if (!merged) { this.setPaging(this.before, true); this.again = true; return; }
    measure();
    this.entries = merged;
    this.setPaging(next.before, this.restart);
   } else {
    // The chat's own live read (readLive): an after page that may re-send unloaded history is
    // replaced by the newest page, as the agent's chat does (#749 review F2).
    const live = await readLive(this.restart ? null : this.page, () => ({ entries: this.entries, hasOlder: !!this.before }), async after => {
     const read: TranscriptPage = parseTranscriptPage(await Desk.topicTranscript(this.host.token, this.topic.topic_id, after, "", after ? this.before ?? "" : ""));
     return this.disposed ? null : read;
    }, () => {
     if (this.disposed) return false;
     this.setPaging(this.before, true);
     return true;
    });
    if (!live) return;
    measure();
    if (live.reset) {
     this.setPaging(live.page.before, false);
     if (this.page && this.page.session_id !== live.page.session_id) {
      this.coldCiBudget.reset();
      this.clearColdCiDeadlineTimer();
     }
    }
    this.entries = live.entries; this.page = live.page;
    if (this.hasOwnerDetails()) this.coldCiBudget.observe(this.coldCiIds(), { countFollowUp: pollFollowUp });
    const working = !!this.page?.working;
    this.outgoing = reconcileOutgoing(this.outgoing, held, this.entries, Date.now(), { working });
    if (working && this.outgoing.length) this.followUntil = Math.max(this.followUntil, Date.now() + CHAT_SEND_FOLLOW_MS);
   }
   if (!older) {
    this.readFailed = false;
    this.liveNotice = "";
    this.notice.textContent = "";
   } else {
    this.notice.textContent = this.liveNotice;
   }
   this.draw(follow);
   if (older) {
    this.messages.scrollTop += this.messages.scrollHeight - height;
    this.updateJump();
   }
  } catch (error) {
   // herdr expired the older page's cursor: paging stops, and the topic starts over from its
   // newest page.
   if (older && cursorExpired(error)) { this.setPaging(this.before, true); this.again = true; }
   else if (!this.disposed) {
    const text = errorText(error);
    if (text === TOPIC_TRANSCRIPT_UNSUPPORTED) this.transcriptUnsupported = true;
    if (!older && text === TOPIC_GONE && this.topic.state === "starting" && this.topic.turns === 0 && !this.refreshedMissingStart) {
     // A 0-turn starting topic may have failed before its first turn (e.g. seed_too_large);
     // refresh the list immediately so guests without an event stream return cleanly to Inbox.
     this.refreshedMissingStart = true;
     void Desk.topicsRefresh(this.host.token).catch(() => undefined);
    }
    if (!older) {
     this.liveNotice = text;
     this.notice.textContent = text;
     if (!this.readFailed) { this.readFailed = true; this.draw(false); }
    } else {
     this.notice.textContent = text;
    }
   }
  } finally {
   this.busy = false; this.earlier.disabled = false;
   if (!this.disposed && this.active && !this.transcriptUnsupported) {
    if (this.again) { this.again = false; void this.load(false); }
    else {
     const ownerDetails = this.hasOwnerDetails();
     const coldIds = ownerDetails && !this.readFailed && !this.host.paused?.() ? this.coldCiIds() : [];
     const activeWatch = !this.readFailed && !!this.page && (
      !!this.page.reviews?.some(r => !reviewIsFinished(r))
      || !!this.page.ci_checks?.some(c => !ciCheckIsFinished(c))
      || !!this.page.subagents?.some(a => a.status === "running")
     );
     const delay = selectChatPollDelay({
      guest: this.host.guest,
      ownerScope: this.host.guest && ownerDetails,
      working: topicWorking(this.topic, this.page),
      sendPending: this.outgoing.length > 0,
      followUntil: this.followUntil,
      now: Date.now(),
      activeWatch,
      coldCiWatch: ownerDetails && this.coldCiBudget.needsFastPoll(coldIds),
      hidden: isDocumentHidden(),
      failed: this.readFailed,
     });
     this.timer = window.setTimeout(() => {
      this.timer = undefined;
      void this.load(false, true);
     }, delay);
    }
   }
  }
 }

 /** The topic's rows, then what the Inbox draws under its own (interaction.ts drawChat): the
  *  to-do and subagents cards, the working dots, the recap and the model line. */
 private draw(follow: boolean) {
  this.stale = false;
  const page = this.page;
  const expanded = openDisclosures(this.messages);
  // An unchanged row stays attached, as the Inbox's do (interaction.ts drawChat): a handover's
  // Show less keeps its focus across polls. A day separator whose label moved on (rowShown) is
  // drawn again.
  const kept = drawnRows(this.messages);
  const now = new Date();
  const working = !this.readFailed && !this.host.paused?.() && topicWorking(this.topic, page);
  const showDetails = chatShowDetails();
  const rows = transcriptRows(this.entries, page?.working, page?.subagents);
  const freeWorking = unshownWorking(rows, working, page?.working);
  const longer: [old: HTMLElement, now: HTMLElement][] = [];
  const ownerView = this.hasOwnerDetails();
  const nodes = rows.map(row => {
   const rowLive = row.kind === "work" && row.live && working;
   const rowWorking = rowLive && !showDetails ? freeWorking : null;
   const signature = JSON.stringify(row.kind === "work" ? [rowShown(row, now), rowLive, showDetails, rowWorking ? [rowWorking.tool ?? "", rowWorking.intent ?? ""] : null]
    : row.kind === "entry" && row.entry.kind === "user" ? [rowShown(row, now), ownerView, ownerView && isMcpGuestEntry(row.entry) ? mcpAppNames.lookup(row.entry.author_name ?? "") : null]
    : isAgentRow(row) ? agentRowSignature(row, this.host.agentMessageView(this.unfolded)) : rowShown(row, now));
   const old = kept.get(row.id);
   if (old?.dataset.signature === signature) return old;
   const node = this.host.renderRow(row, this.unfolded, working, this.topic.topic_id, rowWorking, old);
   node.dataset.id = row.id; node.dataset.signature = signature;
   for (const [key, d] of disclosures(node, row.id)) d.open = expanded.has(key);
   if (old && row.kind === "entry" && row.entry.kind === "reply") longer.push([old, node]);
   return node;
  });
  if (ownerView && rows.some(row => row.kind === "entry" && isMcpGuestEntry(row.entry))) mcpAppNames.ensureLoaded();
  const arrived = arrivedRows(kept, nodes);
  // The Inbox's bubble (its files folded under it, its receipt), kept attached while it waits.
  for (const message of this.outgoing) nodes.push(this.host.renderOutgoing(message));
  const plan = currentPlan(page, this.entries);
  const cards: HTMLElement[] = [];
  if (plan.length) cards.push(this.host.renderPlan(plan, this.statusLine.board, page?.session_id));
  const agents = page?.subagents ?? [];
  const reviews = page?.reviews ?? [];
  if (reviews.length && this.host.renderReviews) cards.push(this.host.renderReviews(reviews, this.statusLine.board, this.topic.topic_id));
  const ciChecks = page?.ci_checks ?? [];
  const ciSnap = this.coldCiSnapshot();
  const ciCard = this.host.renderCiChecks?.(ciChecks, this.statusLine.board, this.topic.topic_id, ciSnap.checkingIds) ?? null;
  if (ciCard) cards.push(ciCard);
  if (agents.length) cards.push(this.host.renderSubagents(agents, this.statusLine.board));
  this.statusLine.draw({ working, asking: !!page?.pending_ask, plan, agents, reviews, checks: ciChecks }, cards);
  this.syncColdCiDeadlineTimer(ciSnap.nextDeadlineAtMs);
  const hideWorking = shouldHideWorkingFooter({
   lastRow: rows.findLast(row => !isOwnSent(row)),
   live: working,
   showDetails,
   workingIntent: page?.working?.intent || "",
   hasTrailingRows: this.outgoing.length > 0,
  });
  const workingLabel = showDetails
   ? (page?.working?.intent || "")
   : (freeWorking ? liveStepLabel(freeWorking.tool, false, freeWorking.intent) : "");
  const tail = [this.tail.working(working && !hideWorking, workingLabel), this.tail.recap(page?.recap, !working && !this.outgoing.length), this.tail.model(page?.model, this.host.harness)];
  for (const node of tail) if (node) nodes.push(node);
  // The tail's rows stay attached, so the dots' animation runs on across polls.
  placeRows(this.messages, [this.earlier, ...nodes]);
  enterRows(arrived);
  for (const [old, now] of longer) enterAddedText(old, now);
  if (follow && kept.size && chatMoves()) this.glideToLatest();
  else if (follow) this.messages.scrollTop = this.messages.scrollHeight;
  this.updateJump();
 }
}

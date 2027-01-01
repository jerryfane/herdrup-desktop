// herdrup's Gram screen at regular width (iPad and Mac), from herdrup 9876878: the sidebar
// (App/HerdrApp.swift gramSidebar, GramSidebarConversations; GramCards.swift
// GramConversationRow), the page (App/GramView.swift iPadBody: the floating header over the
// feed, the banner, the composer), the rows and cards (GramView.swift GramRow, GramCards.swift)
// and the composer's parts (App/ComposerView.swift). The data and its rules are Desk's
// (desk_gram*.go); the decisions are in gramModel.ts, gramMention.ts and gramText.ts.
import { avatarFace } from "./avatars";
import { barSlot } from "./bars";
import bubbleTail from "./bubbleTail.svg?raw";
import { paintShape } from "./continuous";
import { codeBlock as sharedCodeBlock } from "./codeBlock";
import { messageTime, rowTime, separator } from "./gramDates";
import { ComposerEditor, composerGlyph as glyph, composerRing as ring, composerAttachment, composerFileDrop, composerClipboardPaste, SavedPromptsMenu } from "./composer";
import { ConversationColumn } from "./conversationColumn";
import { ComposerDictation } from "./dictation";
import { COMPOSER_LINE, COMPOSER_TEXT_PITCH } from "./composerMetrics";
import { animateHeight, motionMode, motionSeconds, setPillVisible, SPEC } from "./motion";
import { onTextSizeChanged } from "./textSize";
import {
  activeQuery,
  addressing,
  complete,
  draftAddress,
  draftHint,
  mentionNames,
  pickStillHolds,
  sharedNames,
  unaddressed,
  type DraftAddress,
  type GramAgent,
} from "./gramMention";
import * as model from "./gramModel";
import { parseGramMessage, renderGramMarkdown, type GramMarkdownBlock } from "./gramMarkdown";
import { agentName, foldToggleLabel, gramTextFolds, rowPreview, savedPreview } from "./gramText";
import { guestGramView, type GuestGramView } from "./guestGramView";
import type { GuestGramGrantInfo } from "./guestGramMerge";
import type { FolderGramMember } from "./folderGram";
import { searchField } from "./searchField";
import { deskOffers } from "./shellModel";
import { menuSelectionReader } from "./selectionCopy";
import {
  Desk,
  events,
  type AvatarFace,
  type GramAttachment,
  type GramDownloadProgress,
  type GramMessage,
  type GramSnapshot,
  type GramUploadProgress,
  type GuestGramSnapshot,
  type SavedGram,
} from "./mygo";
import { errorText } from "./errors";
import { sheetShell } from "./overlay";
import { focusedKey, rovingList, type RovingList } from "./listNav";
import { gramSkeleton } from "./skeleton";
import { spinner } from "./spinner";

/** The guest's one Gram (#697): every shared agent's Gram merged (guestGramView.ts), with the
 *  agent its sidebar selects (null: All agents); null while the owner's Gram shows. */
let guest: { raw: GuestGramSnapshot; selected: string | null; view: GuestGramView } | null = null;
let guestSelected: string | null = null;
/** The agent the guest chose in "Write to", until another is chosen or Gram closes; null follows
 *  the default (the selected agent, else the newest incoming message's). Go's recipient is only
 *  where the next file or post routes (fixRecipient), so a default it was routed to stays a default. */
let guestPicked: string | null = null;
/** Who the guest's composer posts to, as the page shows it. */
function guestRecipient(): GuestGramGrantInfo | null {
  return guest?.view.recipient ?? null;
}
/** The agent the guest chose inside a folder share (`herdr#870`), by terminal ID: herdr takes a
 *  folder guest's Gram only for an agent it chose, and none is ever picked for the guest nor
 *  found by name (folderGram.ts). */
let guestMember: { grant: string; terminal: string } | null = null;
/** recipient's chosen agent while its terminal is still one of its folder's, else null: its name
 *  is the folder's latest, so a rename keeps the choice and a reused name never takes it. */
function guestFolderMember(recipient: GuestGramGrantInfo | null): FolderGramMember | null {
  if (!recipient?.folder || !guestMember || guestMember.grant !== recipient.id) return null;
  const terminal = guestMember.terminal;
  return (recipient.members ?? []).find((m) => m.terminal === terminal) ?? null;
}
/** The guest can write: a recipient, and for a folder share one of its agents chosen. */
function guestCanWrite(): boolean {
  const recipient = guestRecipient();
  return recipient !== null && (!recipient.folder || guestFolderMember(recipient) !== null);
}

/** MyGo runs the page's calls concurrently, in no order, and one render can show a backend and hide
 *  it again: each call waits for the one before, so a backend ends as the page last said. */
let visibleCalls: Promise<void> = Promise.resolve();
function setVisible(on: boolean) {
  const send = guest ? Desk.guestGramSetVisible : Desk.gramSetVisible;
  const call = () => send(on);
  visibleCalls = visibleCalls.then(call, call);
}

/** Switches Gram between the owner's and the guest's (#697). While Gram shows, the outgoing
 *  backend is hidden first and the incoming one shown, so a later showGram(false) hides the one
 *  that is visible: the other's polling and staged uploads never run on behind another page. */
export function setGuestGram(on: boolean) {
  if (on === (guest !== null)) return;
  if (shown) setVisible(false);
  clearScrollSweep();
  cancelLanding();
  markReadScheduler.reset();
  landed = false;
  resetNewMessagesCue();
  knownMessageIDs.clear();
  knownLanes.clear();
  visitBaseline = shown ? new Map() : null;
  armOpening();
  ruleCaptured = false;
  unreadRule = null;
  renderLimit = model.RENDER_WINDOW;
  clearReplyState();
  submittedSend = null;
  if (!on) {
    guest = null;
    guestPicked = null;
    guestMember = null;
    if (shown) setVisible(true);
    void Desk.gramState().then(onSnapshot);
    return;
  }
  const none: GuestGramSnapshot = { active: false, grants: [], recipient: "", saved: [] };
  guest = { raw: none, selected: guestSelected, view: guestGramView(none, guestSelected, guestPicked) };
  if (shown) setVisible(true);
  void Desk.guestGramState().then(onGuestSnapshot);
}

function resetGuestScope() {
  clearScrollSweep();
  cancelLanding();
  markReadScheduler.clearBackoff();
  landed = false;
  resetNewMessagesCue();
  knownMessageIDs.clear();
  knownLanes.clear();
  armOpening();
  ruleCaptured = false;
  unreadRule = null;
  renderLimit = model.RENDER_WINDOW;
}

/** Shows one shared agent's messages (its grant id), or All agents (null). */
export function selectGuestGram(grant: string | null) {
  guestSelected = grant;
  if (!guest) return;
  resetGuestScope();
  onGuestSnapshot(guest.raw);
}

/** The guest's Gram tab: whether any shared agent shares Gram, and its unread badge. */
export function guestGramOffer(): { offered: boolean; badge: number } {
  return { offered: guest?.view.offered ?? false, badge: guest?.view.badge ?? 0 };
}

export function guestGramOffersGrant(grantID: string): boolean {
  return !!guest?.raw.grants.some(g => g.grant.id === grantID && g.grant.gram);
}

let autoPaging = false;
function onGuestSnapshot(s: GuestGramSnapshot) {
  if (!guest) return;
  if (guestSelected !== null && !s.grants.some(g => g.grant.id === guestSelected && g.grant.gram)) {
    guestSelected = null;
    resetGuestScope();
  }
  guest = { raw: s, selected: guestSelected, view: guestGramView(s, guestSelected, guestPicked, guest.view.establishedRecipient) };
  applySnapshot(guest.view.snapshot);
  deps.guestGramChanged();
  // Nothing showable above the safe floor, but older pages remain: load them (#702 @1a8e0bbb),
  // one round at a time, while Gram shows. A page error stops it (one error a feed, @bb941f79):
  // the feed offers Retry, and a page that lands, a refresh or Retry clears it.
  const merge = guest.view.merge;
  if (shown && !autoPaging && !merge.pending && merge.items.length === 0 && merge.hasMore && !guest.view.snapshot.olderError) {
    autoPaging = true;
    // Only while pages grow: a failed or empty round stops here (Earlier still offers it).
    void loadOlder().then(grew => { autoPaging = false; if (grew && guest) onGuestSnapshot(guest.raw); }, () => { autoPaging = false; });
  }
}

// The calls that act on a whole Gram: the owner's, or the guest's shared agents in scope (the
// selected one, else all). Message calls (mark read, files, save) take an id that names its own.
const scope = () => (guest?.selected ? [guest.selected] : []);
const markAllRead = () => (guest ? Desk.guestGramMarkAllRead(scope()) : Desk.gramMarkAllRead()).catch(() => undefined);
const refresh = () => {
  markReadScheduler.clearBackoff();
  return (guest ? Desk.guestGramRefresh(scope()) : Desk.gramRefresh()).catch(() => undefined);
};
/** Earlier: the guest's pages the grants the merge names (its safe floor), together. */
async function loadOlder(): Promise<boolean> {
  if (!guest) {
    const grew = await Desk.gramLoadOlder().catch(() => false);
    installSnapshot(await Desk.gramState(), true);
    return grew;
  }
  const grew = await Desk.guestGramLoadOlder(guest.view.merge.grantsToPage).catch(() => false);
  const raw = await Desk.guestGramState();
  if (guest) {
    guest = { raw, selected: guestSelected, view: guestGramView(raw, guestSelected, guestPicked, guest.view.establishedRecipient) };
    installSnapshot(guest.view.snapshot, true);
  }
  return grew;
}

export type GramDeps = {
  el: <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) => HTMLElementTagNameMap[K];
  symbol: (name: string, size: number, weight: string) => Promise<HTMLElement>;
  /** Puts each initial tile's letter on a device pixel (main.ts placeInitials). */
  placeInitials: (root: ParentNode) => Promise<void>;
  /** The sidebar's top bar changed (title, count or actions): re-place and re-paint it. */
  barChanged: (unread: number) => void;
  /** The guest's Gram changed: its tab and badge may have. */
  guestGramChanged: () => void;
};

let deps: GramDeps;
let el: GramDeps["el"];

// ---- State ----

let snap: GramSnapshot | null = null;
/** The Gram tab is showing. */
let shown = false;
let showingSaved = false;
let search = "";
/** How many of the newest messages the inbox and Saved draw. */
let renderLimit = model.RENDER_WINDOW;
let savedLimit = model.RENDER_WINDOW;
let unreadRule: model.UnreadRule | null = null;
let ruleCaptured = false;
/** The feed has landed on the newest message since it showed. */
let landed = false;
/** Fail-safe opening tracker waiting on in-scope opening head loads before settling. */
const openingTracker = new model.GramOpeningTracker();
/** The sentinel may fetch: once per arrival, re-armed when it leaves. */
let pageArmed = true;
let pageRequested = false;
let searchingOlder = false;
let searchedWithoutMatch: number | null = null;
let showingNew = false;
let feedTip = 0;
/** Read-more segments opened, by message id. */
const expanded = new Map<string, Set<number>>();
const downloads = new Map<string, GramDownloadProgress>();
const uploads = new Map<string, GramUploadProgress>();
/** Image previews by message id: a data URL, or null once one failed. */
const images = new Map<string, string | null>();
/** The code on the clipboard, for "Copied" (a shared receipt, 1.6 s). */
let copied: string | null = null;
let copiedTimer: number | undefined;
let setupCopied = false;
let draft = "";
let caret = 0;
let pickedAgent: GramAgent | null = null;
type SubmittedSend = {
  draftRevision: number;
  /** Posting composer identity: "" for owner, or the shared agent's grant id for guest. */
  composerKey: string;
  /** Active reply batch id when submitted; "" when not replying. */
  replyBatchId: string;
  /** Explicit @recipient agent active when submitted (if replying), carried into pickedAgent
   *  only when draftPosted actually clears this draft while attachments remain unfinished. */
  explicitAgent: GramAgent | null;
};

let replyTargetMessage: model.ReplyTargetMessage | null = null;
let replyBatchSeq = 0;
let activeReplyBatchId = "";
let replyDrainingBatchId = "";
let submittedSend: SubmittedSend | null = null;
let prevLocalMachine = "";
let jumpHighlightTimer: number | undefined;
let jumpHighlightNode: HTMLElement | null = null;
/** Each composer's draft acknowledgement counter as last seen: the owner's (""), or each shared
 *  agent's (its grant id), since each counts its own. A post acknowledged by the composer it went
 *  to clears the draft even if the "to" shown has moved on since (a newer incoming message). */
const draftPosted = new Map<string, number>();
let draftRevision = 0;
let posting = false;
let picking = false;
let wrapped = false;
let composerFocused = false;
let dictation: ComposerDictation | null = null;
let prompts: SavedPromptsMenu | null = null;
const SETUP_DISMISSED = "gram.setupCardDismissed";

/** The setup card's one-liner (GramView.setupCommand). */
const SETUP_COMMAND =
  "curl -fsSL https://raw.githubusercontent.com/jerryfane/herdr/master/" +
  "skills/herdrup-gram-skill/SKILL.md --create-dirs " +
  "-o ~/.claude/skills/herdrup-gram-skill/SKILL.md";

// ---- Elements ----

let page: HTMLElement;
let side: HTMLElement;
let sideSearch: HTMLInputElement;
let conversations: HTMLElement;
let conversationNav: RovingList;
let header: HTMLElement;
let content: HTMLElement;
let banner: HTMLElement;
let composer: HTMLElement;
let hintEl: HTMLElement;
let replyBannerEl: HTMLElement;
let card: HTMLElement;
let input: HTMLTextAreaElement;
let mirror: HTMLElement;
let strip: HTMLElement;
let actions: HTMLElement;
let mentionHost: HTMLElement;
// The @ list (cmdk's model): focus stays in the field, a combobox whose aria-activedescendant is the
// highlighted row; Esc dismisses the list until the @ query changes.
let mentionShown: GramAgent[] = [];
let mentionRows: HTMLElement[] = [];
let mentionIndex = 0;
let mentionKey = "";
let mentionDismissed: string | null = null;
let newButton: HTMLElement;
let column: ConversationColumn;
let scroller: HTMLElement | null = null;
let headerHeight = 0;

// ---- Small builders ----

/** An SF Symbol (or its Phosphor stand-in) that fills in once drawn; `display: contents`, so
 * it lays out as the symbol itself. */
function icon(name: string, size: number, weight: string, cls = ""): HTMLElement {
  const host = el("span", "gi" + (cls ? " " + cls : ""));
  void deps.symbol(name, size, weight).then((s) => host.replaceChildren(s));
  return host;
}


function button(cls: string, label: string, action: () => void): HTMLButtonElement {
  const b = el("button", cls);
  b.type = "button";
  b.setAttribute("aria-label", label);
  b.addEventListener("click", (e) => {
    e.stopPropagation();
    action();
  });
  return b;
}


// ---- Avatars (GramAvatar: the roster agent's face, else the initial tile) ----

const faces = new Map<string, Promise<AvatarFace>>();
const facesKnown = new Map<string, AvatarFace>();

function faceOf(name: string): Promise<AvatarFace> {
  let f = faces.get(name);
  if (!f) {
    f = Desk.gramSenderAvatar(name).then((face) => {
      facesKnown.set(name, face);
      return face;
    });
    faces.set(name, f);
    f.catch(() => faces.delete(name));
  }
  return f;
}

function tile(face: AvatarFace): HTMLElement {
  const t = el("div", `tile tint-${face.tint}`);
  t.append(el("span", "initial", face.initial));
  return t;
}

/** A round avatar of `size` for a Gram sender's routing name; `ring` cuts it out of what it
 * overlaps with a 2 pt ring in that colour (gramRing). */
function gramAvatar(name: string, size: number, ringClass = ""): HTMLElement {
  const a = el("div", "avatar gavatar" + (ringClass ? " " + ringClass : ""));
  a.style.setProperty("--avatar-size", `${size}px`);
  const fill = (face: AvatarFace) => {
    a.replaceChildren(avatarFace(face.avatar, () => tile(face)));
    void deps.placeInitials(a);
  };
  const known = facesKnown.get(name);
  if (known) fill(known);
  else void faceOf(name).then(fill, () => undefined);
  return a;
}

/** A symbol on a surfaceRaised circle, in place of faces (19 semibold brand at 44 pt). */
function symbolAvatar(name: string): HTMLElement {
  const a = el("div", "gsymavatar");
  a.append(icon(name, 19, "semibold"));
  return a;
}

// ---- Sidebar (gramSidebar) ----

/** The Gram section bar's actions: hide-sidebar (where there is a sidebar rail to minimise), then
 * Read all while the inbox shows with something unread, then Refresh. */
export async function barActions(minimize: (() => void) | null): Promise<HTMLElement[]> {
  const hide = minimize ? await barSlot("sidebar.leading", "Hide sidebar", minimize) : null;
  if (hide) {
    hide.classList.add("sidebar-hide-slot");
    hide.setAttribute("aria-expanded", String(!document.body.classList.contains("sidebar-minimized")));
  }
  const out = hide ? [hide] : [];
  if (!showingSaved && (snap?.unreadCount ?? 0) > 0) {
    out.push(await barSlot("envelope.open", "Read all", () => void markAllRead()));
  }
  out.push(await barSlot("arrow.clockwise", "Refresh", () => void refresh()));
  return out;
}

/** The amber unread count after the title (SectionTopBar), or null. */
export function barCount(): HTMLElement | null {
  const n = snap?.unreadCount ?? 0;
  return n > 0 ? el("span", "gcount", String(n)) : null;
}

/** A barActions-relevant fingerprint, so the bar is rebuilt only when it changes. */
let barKey = "";
function updateBar() {
  const key = `${showingSaved}/${snap?.unreadCount ?? 0}`;
  if (key === barKey) return;
  barKey = key;
  deps.barChanged(snap?.unreadCount ?? 0);
}

function buildSidebar(): HTMLElement {
  side = el("div", "gram-side");
  const field = el("label", "search gsearch");
  const mag = el("span", "search-icon");
  mag.append(icon("magnifyingglass", 15, "medium"));
  sideSearch = el("input", "t-search");
  sideSearch.placeholder = "Search";
  sideSearch.autocomplete = "off";
  sideSearch.spellcheck = false;
  sideSearch.setAttribute("autocapitalize", "off");
  sideSearch.addEventListener("input", () => setSearch(sideSearch.value));
  field.append(mag, sideSearch);
  searchField(field, sideSearch, "Search Gram", () => setSearch(sideSearch.value));
  conversations = el("div", "gconversations");
  conversationNav = rovingList(conversations, ".gconv");
  side.append(field, conversations);
  return side;
}

function setSearch(text: string) {
  if (text === search) return;
  search = text;
  // Owner and guest alike: the sidebar keeps only the conversations the search finds.
  renderSidebar();
  // A new search starts from the newest window and ends the last one's search of older history.
  renderLimit = model.RENDER_WINDOW;
  savedLimit = model.RENDER_WINDOW;
  searchedWithoutMatch = null;
  searchingOlder = false;
  pageRequested = false;
  pageArmed = text === "";
  if (text !== "") openingTracker.cancel();
  resetNewMessagesCue();
  landed = false;
  renderContent();
}

function conversationRow(o: {
  /** Finds the row again after a redraw: "gram", "saved", "all" or the grant's id. */
  key: string;
  title: string;
  avatars: string[];
  symbol: string | null;
  preview: HTMLElement;
  time: number | null;
  unread: boolean;
  selected: boolean;
  select: () => void;
}): HTMLElement {
  const row = el("div", "gconv" + (o.selected ? " selected" : ""));
  row.setAttribute("role", "button");
  row.setAttribute("aria-current", String(o.selected));
  row.dataset.key = o.key;
  // One row is the Tab stop (conversationNav); Enter and Space open it, as a click does.
  row.tabIndex = -1;
  const pic = el("div", "gconv-pic");
  const names = model.distinctAgentNames(o.avatars, 2);
  if (o.symbol) pic.append(symbolAvatar(o.symbol));
  else if (names.length === 2) {
    pic.classList.add("pair");
    pic.append(gramAvatar(names[0]!, 29), gramAvatar(names[1]!, 29, "ringed"));
  } else if (names[0] !== undefined) pic.append(gramAvatar(names[0], 44));
  else pic.append(symbolAvatar("bubble.left.and.bubble.right.fill"));
  const text = el("div", "gconv-text");
  const line = el("div", "gconv-line");
  line.append(el("span", "gconv-title", o.title), el("span", "gconv-spacer"));
  if (o.time !== null) line.append(el("span", "gconv-time", rowTime(new Date(o.time), new Date())));
  o.preview.classList.add("gconv-preview");
  text.append(line, o.preview);
  row.append(pic, text);
  if (o.unread) {
    const dot = el("span", "gconv-dot");
    dot.setAttribute("role", "img");
    dot.setAttribute("aria-label", "Unread");
    row.append(dot);
  }
  row.addEventListener("click", o.select);
  row.addEventListener("keydown", (e) => {
    if (e.target !== row || (e.key !== "Enter" && e.key !== " ")) return;
    e.preventDefault();
    o.select();
  });
  return row;
}

/** A row's preview runs for one message. */
function previewOf(m: GramMessage | null): HTMLElement {
  const box = el("div");
  if (!m) return box;
  for (const run of rowPreview({ fromAgent: m.fromAgent, senderName: m.name, to: m.to ?? null, text: m.text, fileName: m.attachmentPreview ?? null })) {
    box.append(run.strong ? el("strong", "", run.text) : document.createTextNode(run.text));
  }
  return box;
}

/** Draws the conversation rows, keeping keyboard focus on the row it was on. */
function drawConversations(nodes: HTMLElement[]) {
  const focused = focusedKey(conversations, (n) => n.dataset.key);
  conversations.replaceChildren(...nodes);
  const refocus = focused === undefined ? null : conversations.querySelector<HTMLElement>(`.gconv[data-key="${CSS.escape(focused)}"]`);
  conversationNav.settle(refocus);
  refocus?.focus({ preventScroll: true });
}

/** The guest's sidebar (3B): All agents, then one row per shared agent under "owner · machine"
 *  when several owners or machines share, each with its count. */
function renderGuestSidebar(view: GuestGramView) {
  const count = (n: number) => { const c = el("span", "gconv-count", n > 99 ? "99+" : String(n)); c.hidden = n === 0; return c; };
  // A search keeps the shared agents it finds: by name, or by a message of theirs.
  const found = (grant: GuestGramGrantInfo) => {
    if (search === "" || grant.label.toLocaleLowerCase().includes(search.toLocaleLowerCase())) return true;
    const state = guest?.raw.grants.find(g => g.grant.id === grant.id);
    return !!state && model.filterMessages(state.gram.messages, search).length > 0;
  };
  const nodes: HTMLElement[] = [];
  for (const group of view.groups) {
    const rows = group.rows.filter(r => found(r.grant));
    if (rows.length && view.labelled) nodes.push(el("div", "gconv-group", group.label));
    for (const r of rows) {
      const row = conversationRow({
        key: r.grant.id,
        title: r.grant.label,
        avatars: [r.grant.agent],
        symbol: null,
        preview: previewOf(r.newest?.row ?? null),
        time: r.newest?.createdUnixMs ?? null,
        unread: r.unread > 0,
        selected: guest?.selected === r.grant.id && !showingSaved,
        select: () => { setSaved(false); selectGuestGram(r.grant.id); },
      });
      row.append(count(r.unread));
      nodes.push(row);
    }
  }
  // "All agents" is the scope control: a search that filters every shared row out still keeps it.
  const all = conversationRow({
    key: "all",
    title: "All agents",
    avatars: view.all.agents,
    symbol: view.all.agents.length === 0 ? "bubble.left.and.bubble.right.fill" : null,
    preview: previewOf(view.all.newest),
    time: view.all.newest?.createdUnixMs ?? null,
    unread: view.all.unread > 0,
    selected: guest?.selected === null && !showingSaved,
    select: () => { setSaved(false); selectGuestGram(null); },
  });
  all.append(count(view.all.unread));
  nodes.unshift(all);
  if (search !== "" && nodes.length === 1) nodes.push(noConversation());
  drawConversations(nodes);
}

/** The sidebar's line when a search finds no conversation. */
function noConversation(): HTMLElement {
  const line = el("p", "search-empty", `No conversations match “${search}”`);
  line.setAttribute("role", "status");
  return line;
}

function renderSidebar() {
  if (!snap) return;
  if (guest) {
    renderGuestSidebar(guest.view);
    return;
  }
  const messages = snap.messages;
  const senders = model.recentAgentSenders(messages);
  // A search keeps the conversations it finds, each previewing its newest match.
  const foundMessages = model.filterMessages(messages, search);
  const foundSaved = model.filterSaved(snap.saved, search);
  const newest = foundMessages[0];
  const gramPreview = el("div");
  if (newest) {
    for (const run of rowPreview({
      fromAgent: newest.fromAgent,
      senderName: newest.name,
      to: newest.to ?? null,
      text: newest.text,
      fileName: newest.attachmentPreview ?? null,
    })) {
      gramPreview.append(run.strong ? el("strong", "", run.text) : document.createTextNode(run.text));
    }
  }
  const saved = foundSaved[0];
  const savedText = saved
    ? savedPreview({ fromAgent: saved.fromAgent, from: saved.from, text: saved.text, fileName: savedFileName(saved) })
    : "No saved messages yet";
  const rows: HTMLElement[] = [];
  if (search === "" || foundMessages.length) rows.push(conversationRow({
    key: "gram",
    title: "Gram",
    avatars: senders,
    symbol: senders.length === 0 ? "bubble.left.and.bubble.right.fill" : null,
    preview: gramPreview,
    time: newest?.createdUnixMs ?? null,
    unread: snap.unreadCount > 0,
    selected: !showingSaved,
    select: () => setSaved(false),
  }));
  if (search === "" || foundSaved.length) rows.push(conversationRow({
    key: "saved",
    title: "Saved",
    avatars: [],
    symbol: "bookmark.fill",
    preview: el("div", "", savedText),
    time: saved?.createdUnixMs ?? null,
    unread: false,
    selected: showingSaved,
    select: () => setSaved(true),
  }));
  drawConversations(rows.length ? rows : [noConversation()]);
}

/** A saved copy's file in a preview: its name, or "<name> (expired)". */
function savedFileName(s: SavedGram): string | null {
  if (s.file) return s.file.name;
  return s.expiredFile ? `${s.expiredFile.name} (expired)` : null;
}

let savedToggled = false;
function setSaved(saved: boolean) {
  if (saved === showingSaved) return;
  clearScrollSweep();
  cancelLanding();
  showingSaved = saved;
  savedToggled = true;
  landed = false;
  resetNewMessagesCue();
  seedKnownHistory(!saved);
  if (saved) openingTracker.cancel();
  else armOpening();
  ruleCaptured = false;
  unreadRule = null;
  if (!saved) markReadScheduler.clearBackoff();
  renderAll();
  // GramView.swift 751: withAnimation(.easeInOut(duration: 0.15)) { showingSaved.toggle() }.
  const quick = motionSeconds("quick");
  if (quick && motionMode() !== "still") content.animate?.([{ opacity: 0 }, { opacity: 1 }], { duration: quick * 1000, easing: "ease-in-out" });
}

// ---- Page (iPadBody) ----

function buildPage(): HTMLElement {
  page = el("section", "gram");
  const body = el("div", "gram-body");
  content = el("div", "gram-content");
  header = el("header", "gram-header gcol");
  newButton = button("gnew glass glass-control glass-pill", "New messages", () => {
    resetNewMessagesCue();
    cancelUserOpening();
    scroller?.scrollTo({ top: scroller.scrollHeight, behavior: "smooth" });
  });
  newButton.setAttribute("data-glass-lens", "");
  newButton.append(icon("chevron.down", 13, "semibold"), el("span", "", "New messages"));
  setPillVisible(newButton, false);
  column = new ConversationColumn(page, () => measureFolds(page));
  body.append(content, header, newButton, ...column.handles, column.readout);
  banner = el("div", "gram-banner gcol");
  composer = buildComposer();
  page.append(body, banner, composer);
  const relayout = () => {
    column.update();
    const h = header.offsetHeight;
    if (Math.abs(h - headerHeight) > 0.5) {
      headerHeight = h;
      page.style.setProperty("--gram-header", `${h}px`);
      observeFeed();
    }
    measureFolds(page);
    void deps.placeInitials(page);
    layoutComposer();
    sweepVisibleUnread();
    requestAnimationFrame(() => { for (const name of page.querySelectorAll<HTMLElement>(".gram-middle-name")) fitMiddleName(name); });
  };
  new ResizeObserver(relayout).observe(page);
  onTextSizeChanged(relayout);
  return page;
}

function renderHeader() {
  // headerIdentity: the cluster over the "Gram ›" pill, which opens the agents sheet.
  const identity = el("button", "gidentity");
  identity.type = "button";
  // The guest's pill names what the feed shows (3B: "All agents ›", or the agent).
  const title = guest ? (guest.selected ? guest.view.grants.get(guest.selected)?.label ?? "Gram" : "All agents") : "Gram";
  identity.setAttribute("aria-label", title);
  const cluster = el("div", "gcluster");
  for (const p of model.clusterPlaces((snap?.messages ?? []).filter((m) => m.fromAgent).map((m) => m.from))) {
    const a = gramAvatar(p.name, p.size, "ringed");
    a.style.left = `${p.x}px`;
    a.style.top = `${p.y}px`;
    cluster.append(a);
  }
  const pill = el("span", "gpill glass glass-pill");
  pill.setAttribute("data-glass-lens", "");
  pill.append(el("span", "", title));
  pill.append(icon("chevron.right", 9, "bold", "faint"));
  identity.append(cluster, pill);
  identity.addEventListener("click", openAgentsSheet);
  // headerTrailing: Saved alone, since the sidebar owns search here.
  const trailing = el("div", "gtrailing glass glass-control glass-pill");
  trailing.setAttribute("data-glass-lens", "");
  const toggle = button("gsaved-toggle" + (showingSaved ? " on" : ""), "Saved", () => setSaved(!showingSaved));
  toggle.append(icon(showingSaved ? "bookmark.fill" : "bookmark", 15, "semibold"));
  trailing.append(toggle);
  header.replaceChildren(identity, trailing);
  if (savedToggled) {
    savedToggled = false;
    if (motionMode() === "full") {
      toggle.firstElementChild?.animate?.(
        [{ transform: "scale(0.75)" }, { transform: "scale(1.18)", offset: 0.55 }, { transform: "scale(1)" }],
        { duration: 240, easing: "ease-out" },
      );
    }
  }
}

function renderBanner() {
  // Saved has no Retry panel to explain an inbox that cannot be reached: the banner says it there.
  const text = snap?.status || (showingSaved && snap?.phase === "unavailable" && snap.unavailable) || "";
  banner.hidden = text === "";
  banner.textContent = text;
}

function showError(error: unknown) {
  banner.hidden = false;
  banner.textContent = errorText(error);
}

// ---- Content ----

function renderAll(arrivedUnread: readonly string[] = []) {
  if (!snap) return;
  renderSidebar();
  updateBar();
  renderHeader();
  renderBanner();
  renderContent(arrivedUnread);
  renderComposer();
}

function visibleMessages(): GramMessage[] {
  return model.filterMessages(snap?.messages ?? [], search);
}

/** The state shown in place of a list (centered: icon 28 textFaint, title 15 medium textDim,
 * body 13 textFaint, spacing 8). */
function stateView(o: { icon?: string; title?: string; body?: string; extra?: HTMLElement; spacing?: number; titleClass?: string }): HTMLElement {
  const box = el("div", "gstate");
  const stack = el("div", "gstate-stack");
  if (o.spacing) stack.style.gap = `${o.spacing}px`;
  if (o.icon) stack.append(icon(o.icon, 28, "regular", "gstate-icon"));
  if (o.title) stack.append(el("div", o.titleClass ?? "gstate-title", o.title));
  if (o.body) stack.append(el("div", "gstate-body", o.body));
  if (o.extra) stack.append(o.extra);
  box.append(stack);
  return box;
}

function capsuleButton(text: string, action: () => void, disabled = false, busy = false): HTMLButtonElement {
  const b = button("gcapsule", text, action);
  if (busy) {
    const s = el("span", "gcapsule-spin");
    s.append(spinner());
    b.append(s);
  }
  b.append(el("span", "", text));
  b.disabled = disabled;
  return b;
}

function renderContent(arrivedUnread: readonly string[] = []) {
  if (!snap) return;
  if (showingSaved) {
    renderSaved();
    return;
  }
  const messages = snap.messages;
  const visible = visibleMessages();
  const setup = !guest && model.showsSetupCard(localStorage.getItem(SETUP_DISMISSED) === "1", messages);
  const view = model.inboxView({
    phase: snap.phase,
    unavailable: snap.unavailable,
    messageCount: messages.length,
    visibleCount: visible.length,
    search,
    showsSetupCard: setup,
    hasMore: snap.hasMore,
  });
  // The guest's floor hides every row while older pages remain (#702 @fd1d1a5e): loading while
  // Earlier runs by itself, a Retry when an older page failed (its own error, not the banner's).
  if (guest && view.kind === "empty" && snap.hasMore) {
    if (snap.olderError) {
      showState(stateView({
        icon: "exclamationmark.triangle", title: snap.olderError, titleClass: "gstate-message", spacing: 12,
        extra: capsuleButton("Retry", () => void loadOlder().then(grew => { if (grew && guest) onGuestSnapshot(guest.raw); })),
      }));
    } else showState(loadingState());
    return;
  }
  switch (view.kind) {
    case "loading":
      showState(loadingState());
      return;
    case "unavailable":
      openingTracker.evaluate(openingLanes(), []);
      showState(
        stateView({
          icon: "bubble.left.and.exclamationmark.bubble.right",
          title: view.text,
          titleClass: "gstate-message",
          spacing: 12,
          extra: capsuleButton("Retry", () => void refresh()),
        }),
      );
      return;
    case "empty":
      openingTracker.evaluate(openingLanes(), []);
      showState(stateView({ icon: "tray", title: "No messages yet" }));
      return;
    case "noMatches": {
      const t = model.noMatchesText(view.hasOlder, view.loadedCount, search, snap.olderError ?? null);
      const extra = t.offersOlder
        ? capsuleButton(searchingOlder ? "Searching older messages…" : "Search older messages", () => void searchOlder(), searchingOlder, searchingOlder)
        : undefined;
      extra?.classList.add("gsearch-older");
      showState(
        stateView({ icon: view.hasOlder && snap.olderError ? "exclamationmark.triangle" : "magnifyingglass", title: t.title, body: t.body, extra }),
      );
      return;
    }
    case "feed":
      renderFeed(visible, setup, arrivedUnread);
  }
}

function discardScroller() {
  clearScrollSweep();
  cancelLanding();
  cleanupScrollerListeners?.();
  cleanupScrollerListeners = null;
  programmaticScrollTop = null;
  landingAtBottom = false;
  scroller = null;
  feedObserver?.disconnect();
}

function resetNewMessagesCue() {
  showingNew = false;
  liveCueIDs = null;
  if (newButton) setPillVisible(newButton, false);
}

function showState(node: HTMLElement) {
  discardScroller();
  resetNewMessagesCue();
  content.replaceChildren(node);
}

/** The feed while its page loads: message-shaped placeholders in the feed's column, at its foot
 *  where the newest rows land (skeleton.ts). */
function loadingState(): HTMLElement {
  const feed = el("div", "gram-feed gcol gloading");
  feed.append(gramSkeleton());
  return feed;
}

// ---- The inbox feed (WindowedBottomFeed) ----

const SCROLL_SWEEP_DELAY_MS = 120;
const markReadScheduler = new model.GramMarkReadScheduler();
let scrollSweepTimer: number | undefined;
let landSeq = 0;
let landFrame: number | undefined;
let programmaticScrollTop: number | null = null;
let landingAtBottom = false;
let cleanupScrollerListeners: (() => void) | null = null;
/** HeadSeq per lane when the current Gram visit called setVisible(true); survives Saved -> Inbox
 *  and grant switches until the visit closes, so in-flight opening heads finish cleanly without
 *  relying on stale badges. */
let visitBaseline: Map<string, number> | null = null;
/** Post-settlement live unread IDs currently backing the New messages cue; cleared once read or
 *  scrolled to bottom so a read acknowledgment does not leave a stale pill visible. */
let liveCueIDs: Set<string> | null = null;
/** Message IDs already seen in the current inbox scope; used to detect newly arrived head unread
 *  rows independently of merged timestamps without treating opening backlogs or older pages as live. */
let knownMessageIDs = new Set<string>();
/** Lanes already seeded in the current inbox scope so newly added lanes' history is not treated as live. */
let knownLanes = new Set<string>();

/** The inbox scope's lanes: the guest merge's grants (one lane per grant in scope, which every
 *  row's `source` names), or the owner's one lane (rows without a `source`). */
function scopeLaneIDs(): Iterable<string> {
  return guest ? guest.view.merge.unreadByGrant.keys() : [""];
}

function seedKnownHistory(fromCurrent: boolean) {
  knownMessageIDs.clear();
  knownLanes.clear();
  if (!fromCurrent || !snap) return;
  for (const id of scopeLaneIDs()) knownLanes.add(id);
  for (const m of snap.messages) if (!m.pending) knownMessageIDs.add(m.id);
}

function installSnapshot(s: GramSnapshot, isOlderPage = false): string[] {
  snap = s;
  const unreadIDs = new Set<string>();
  const arrived: string[] = [];
  const laneHitKnown = new Set<string>();
  for (const m of s.messages) {
    const lane = (m as model.FeedMessage).source ?? "";
    const wasKnown = !m.pending && knownMessageIDs.has(m.id);
    if (m.unread) {
      unreadIDs.add(m.id);
      // Only unread rows arriving at a known lane's head (before its first already-fetched row)
      // qualify as steady-state live arrivals; tail additions from older pages never qualify, and
      // locally displayed pending outgoing posts do not stop the head scan before concurrent replies.
      if (!isOlderPage && !wasKnown && knownLanes.has(lane) && !laneHitKnown.has(lane)) {
        arrived.push(m.id);
      }
    }
    if (wasKnown) laneHitKnown.add(lane);
    else if (!m.pending) knownMessageIDs.add(m.id);
  }
  for (const id of scopeLaneIDs()) knownLanes.add(id);
  markReadScheduler.prune(unreadIDs);
  if (liveCueIDs !== null) {
    for (const id of liveCueIDs) if (!unreadIDs.has(id)) liveCueIDs.delete(id);
    if (liveCueIDs.size === 0) {
      liveCueIDs = null;
      showingNew = false;
    }
  }
  return arrived;
}
let feedList: HTMLElement;
let sentinelEl: HTMLElement | null = null;
let footerEl: HTMLElement;
const rowNodes = new Map<string, { sig: string; node: HTMLElement; row: HTMLElement; hasCode: boolean }>();
let feedObserver: IntersectionObserver | null = null;

function openingLanes(): model.OpeningLane[] {
  if (guest) return guest.view.openingLanes;
  if (!snap) return [];
  return [
    {
      id: "",
      phase: snap.phase,
      headSeq: snap.headSeq ?? 0,
      unreadIDs: snap.messages.filter((m) => m.unread).map((m) => m.id),
    },
  ];
}

function captureVisitBaseline(): Map<string, number> {
  if (guest) {
    return new Map(guest.raw.grants.filter((g) => g.grant.gram).map((g) => [g.grant.id, g.gram.headSeq ?? 0]));
  }
  if (!snap) return new Map();
  return new Map([["", snap.headSeq ?? 0]]);
}

function armOpening() {
  if (shown && !showingSaved && search === "") openingTracker.arm(visitBaseline ?? new Map());
  else openingTracker.cancel();
}

function clearScrollSweep() {
  if (scrollSweepTimer !== undefined) {
    clearTimeout(scrollSweepTimer);
    scrollSweepTimer = undefined;
  }
}

function scheduleScrollSweep() {
  clearScrollSweep();
  scrollSweepTimer = window.setTimeout(() => {
    scrollSweepTimer = undefined;
    sweepVisibleUnread();
  }, SCROLL_SWEEP_DELAY_MS);
}

function setScrollTop(sc: HTMLElement, top: number) {
  sc.scrollTop = top;
  programmaticScrollTop = sc.scrollTop;
  landingAtBottom = atBottom();
}

function cancelLanding() {
  landSeq++;
  if (landFrame !== undefined) {
    cancelAnimationFrame(landFrame);
    landFrame = undefined;
  }
}

function cancelUserOpening() {
  programmaticScrollTop = null;
  landingAtBottom = false;
  openingTracker.cancel();
  cancelLanding();
}

function hasRowBelowViewport(sc: HTMLElement, ids: ReadonlySet<string>): boolean {
  if (ids.size === 0 || atBottom()) return false;
  const viewBottom = sc.getBoundingClientRect().bottom;
  for (const id of ids) {
    const entry = rowNodes.get(id);
    if (!entry || !entry.row.isConnected) continue;
    if (entry.row.getBoundingClientRect().top >= viewBottom) return true;
  }
  return false;
}

function reconcileNewMessagesCue(sc: HTMLElement, openingActive: boolean) {
  if (atBottom()) {
    showingNew = false;
    liveCueIDs = null;
  } else if (liveCueIDs !== null) {
    showingNew = hasRowBelowViewport(sc, liveCueIDs);
  } else if (openingActive) {
    showingNew = false;
  }
  setPillVisible(newButton, showingNew);
}

function applyLandingPosition(sc: HTMLElement, targetID: string | null, openingActive: boolean) {
  scrollToOpenTarget(sc, targetID);
  landingAtBottom = targetID === null || atBottom();
  reconcileNewMessagesCue(sc, openingActive);
}

function scheduleLanding(sc: HTMLElement, targetID: string | null, tip: number, openingActive: boolean) {
  applyLandingPosition(sc, targetID, openingActive);
  if (landed) {
    feedTip = tip;
    sweepVisibleUnread();
  }
  const seq = ++landSeq;
  if (landFrame !== undefined) cancelAnimationFrame(landFrame);
  landFrame = requestAnimationFrame(() => {
    landFrame = undefined;
    if (seq !== landSeq || scroller !== sc || !shown || showingSaved) return;
    const h = header.offsetHeight;
    if (h > 0 && Math.abs(h - headerHeight) > 0.5) {
      headerHeight = h;
      page.style.setProperty("--gram-header", `${h}px`);
      observeFeed();
    }
    applyLandingPosition(sc, targetID, openingActive);
    landed = true;
    feedTip = tip;
    sweepVisibleUnread();
    if (sentinelEl && isOnScreen(sentinelEl)) onSentinelArrival();
  });
}

function ensureScroller(kind: "inbox" | "saved") {
  if (scroller && scroller.dataset.kind === kind && scroller.parentElement === content) return;
  discardScroller();
  const fromSkeleton = [...content.children].some((n) => n.classList.contains("gloading") || !!n.querySelector?.(".sk-region"));
  rowNodes.clear();
  const sc = el("div", "gram-scroll");
  scroller = sc;
  sc.dataset.kind = kind;
  const col = el("div", "gram-feed gcol");
  feedList = el("div", "gram-rows");
  footerEl = el("div", "gram-footer");
  col.append(feedList, footerEl);
  sc.append(col);
  let pointerScrolling = false;
  const endPointerScroll = () => {
    if (!pointerScrolling) return;
    pointerScrolling = false;
    window.removeEventListener("pointerup", endPointerScroll);
    window.removeEventListener("pointercancel", endPointerScroll);
  };
  if (kind === "inbox") {
    sc.addEventListener("wheel", cancelUserOpening, { passive: true });
    sc.addEventListener("touchmove", cancelUserOpening, { passive: true });
    sc.addEventListener("keydown", (e) => {
      if (model.isFeedScrollKey(e, sc)) cancelUserOpening();
    });
    sc.addEventListener("pointerdown", () => {
      if (pointerScrolling) return;
      pointerScrolling = true;
      window.addEventListener("pointerup", endPointerScroll);
      window.addEventListener("pointercancel", endPointerScroll);
    });
    cleanupScrollerListeners = endPointerScroll;
  }
  sc.addEventListener("scroll", () => {
    if (kind === "inbox") {
      if (pointerScrolling) {
        cancelUserOpening();
      } else if (landed) {
        if (programmaticScrollTop !== null && Math.abs(sc.scrollTop - programmaticScrollTop) <= 1) {
          // Own programmatic setScrollTop — ignore.
        } else if (landingAtBottom && atBottom()) {
          // Browser layout clamp at bottom — update baseline without cancelling opening.
          programmaticScrollTop = sc.scrollTop;
        } else {
          cancelUserOpening();
        }
      }
    }
    if (atBottom()) {
      resetNewMessagesCue();
      if (kind === "inbox") {
        clearScrollSweep();
        sweepVisibleUnread();
      }
    } else if (kind === "inbox" && canAutoRead()) {
      scheduleScrollSweep();
    }
  });
  content.replaceChildren(scroller);
  if (fromSkeleton && motionMode() !== "still") {
    scroller.animate?.([{ opacity: 0 }, { opacity: 1 }], { duration: SPEC.fade.duration, easing: "ease-out" });
  }
  observeFeed();
}

function atBottom(): boolean {
  return !!scroller && scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= 24;
}

/** The rows' and the sentinel's visibility below the floating header. */
function observeFeed() {
  feedObserver?.disconnect();
  if (!scroller) return;
  feedObserver = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        const t = e.target as HTMLElement;
        if (t.classList.contains("gsentinel")) {
          if (e.isIntersecting) onSentinelArrival();
          else if (!pageRequested) pageArmed = true;
          continue;
        }
        const id = t.dataset.readId;
        if (!id) continue;
        if (
          e.isIntersecting
          && e.intersectionRect.height > 0
          && e.intersectionRect.width > 0
        ) {
          if (landed) rowSeen(id);
        }
      }
    },
    { root: scroller, rootMargin: `-${Math.round(headerHeight)}px 0px 0px 0px` },
  );
  for (const n of feedList.querySelectorAll<HTMLElement>("[data-read-id]")) feedObserver.observe(n);
  if (sentinelEl && sentinelEl.isConnected) feedObserver.observe(sentinelEl);
}

function canAutoRead(): boolean {
  return shown && !showingSaved && landed && (typeof document === "undefined" || document.visibilityState !== "hidden");
}

function markMessageRead(m: GramMessage) {
  // Only a row on screen while Gram shows and has landed is read: never while hidden (#702),
  // viewing Saved, or before initial scroll lands.
  if (!canAutoRead()) return;
  if (!ruleCaptured) captureRule();
  if (!m.unread) return;
  const token = markReadScheduler.begin(m.id);
  if (token === null) return;
  void Desk.gramMarkRead(m.id).then(
    () => markReadScheduler.finish(m.id, token, true),
    () => markReadScheduler.finish(m.id, token, false),
  );
}

function rowSeen(id: string) {
  if (!canAutoRead()) return;
  const m = snap?.messages.find((x) => x.id === id);
  if (!m) return;
  markMessageRead(m);
}

/** Reconciles every geometrically visible unread message row in the inbox viewport below the header. */
function sweepVisibleUnread() {
  if (!canAutoRead() || !scroller || scroller.dataset.kind !== "inbox") return;
  for (const m of snap?.messages ?? []) {
    if (!m.unread) continue;
    const entry = rowNodes.get(m.id);
    if (!entry || !entry.row.isConnected || !isOnScreen(entry.row)) continue;
    markMessageRead(m);
  }
}

function captureRule() {
  const rule = model.captureUnreadRule(snap?.messages ?? []);
  // Don't lock in an empty rule while unreadCount > 0 or opening is still waiting on a head load.
  if (rule !== null || ((snap?.unreadCount ?? 0) === 0 && !openingTracker.isActive())) {
    ruleCaptured = true;
    unreadRule = rule;
  }
}

function openUnreadTopMargin(): number {
  return parseFloat(getComputedStyle(page).getPropertyValue("--space-stack-large")) || 0;
}

function scrollToOpenTarget(sc: HTMLElement, targetID: string | null) {
  if (targetID) {
    const node = rowNodes.get(targetID)?.node;
    if (node && node.isConnected) {
      setScrollTop(
        sc,
        model.openScrollTop({
          scrollTop: sc.scrollTop,
          scrollHeight: sc.scrollHeight,
          clientHeight: sc.clientHeight,
          viewportTop: sc.getBoundingClientRect().top,
          headerHeight,
          targetTop: node.getBoundingClientRect().top,
          topMargin: openUnreadTopMargin(),
        }),
      );
      return;
    }
  }
  setScrollTop(sc, sc.scrollHeight);
}

/** The first row on screen and how far below the viewport's top it is, to put back after the
 * rows change. */
function anchorRow(): { id: string; offset: number } | null {
  if (!scroller) return null;
  const top = scroller.getBoundingClientRect().top + headerHeight;
  for (const n of feedList.children) {
    const r = (n as HTMLElement).getBoundingClientRect();
    if (r.bottom > top) return { id: (n as HTMLElement).dataset.id ?? "", offset: r.top - top };
  }
  return null;
}

function restoreAnchor(a: { id: string; offset: number } | null) {
  if (!a || !scroller) return;
  const n = rowNodes.get(a.id)?.node;
  if (!n || !n.isConnected) return;
  const top = scroller.getBoundingClientRect().top + headerHeight;
  setScrollTop(scroller, scroller.scrollTop + n.getBoundingClientRect().top - top - a.offset);
}

/** The previously-top row after older rows land, kept where it was. */
let pageAnchor: { id: string; offset: number } | null = null;

function renderFeed(visible: GramMessage[], setup: boolean, arrivedUnread: readonly string[] = []) {
  if (!snap) return;
  const fresh = !scroller || scroller.dataset.kind !== "inbox";
  ensureScroller("inbox");
  const sc = scroller!;
  const wasAtBottom = !fresh && atBottom();
  const keep = fresh ? null : pageAnchor ?? anchorRow();
  const tip = Math.max(0, ...snap.messages.map((m) => m.createdUnixMs));
  const tipIsMine = snap.messages.some((m) => m.createdUnixMs === tip && m.pending);
  const openingDecision = openingTracker.evaluate(openingLanes(), visible);
  const shouldLand = !landed || openingDecision.landTargetID !== null;
  const landingTarget = openingDecision.landTargetID ?? (!landed ? model.openScrollTarget(visible, search) : null);
  if (openingDecision.unreadRule !== undefined) {
    if (openingDecision.unreadRule !== null) {
      ruleCaptured = true;
      unreadRule = openingDecision.unreadRule;
    } else if (openingDecision.settled) {
      ruleCaptured = true;
      unreadRule = null;
    }
  } else if (!ruleCaptured && shown) {
    captureRule();
  }

  if (landingTarget) renderLimit = model.renderLimitForTarget(visible, renderLimit, landingTarget);

  const drawn = model.drawnWindow(visible, renderLimit);
  const entries = model.feedEntries(drawn, unreadRule);
  const now = new Date();
  const nodes: HTMLElement[] = [];
  const newlyObserved: HTMLElement[] = [];
  const seen = new Set<string>();
  const currentSnap = snap;
  const replySupported = !guest && !showingSaved && !!currentSnap.gramReplySupported;
  const loadedByID = new Map<string, GramMessage>();
  for (const msg of currentSnap.messages) loadedByID.set(msg.id, msg);
  entries.forEach((entry, index) => {
    const m = entry.message;
    seen.add(m.id);
    const sep = entry.separator ? separator(entry.separator, now) : null;
    const gaps = model.rowGaps(index, entry);
    const dl = downloads.get(m.id);
    const cached = rowNodes.get(m.id);
    const canReply = replySupported && !m.pending && !m.replyRefused;
    const resolvedPreview = model.resolveReplyPreview(m, loadedByID);
    const canJumpPreview = resolvedPreview !== null && !showingSaved && loadedByID.has(resolvedPreview.id);
    const sigOf = (hasCode: boolean) =>
      JSON.stringify([
        m,
        entry.startsGroup,
        entry.endsGroup,
        entry.unreadCount,
        sep,
        gaps,
        canReply,
        resolvedPreview,
        canJumpPreview,
        [...(expanded.get(m.id) ?? [])],
        dl ? [dl.done, dl.size, dl.state] : null,
        hasCode ? copied : null,
      ]);
    if (cached && cached.sig === sigOf(cached.hasCode)) {
      nodes.push(cached.node);
      return;
    }
    const slot = el("div", "gslot");
    slot.dataset.id = m.id;
    if (sep) {
      const s = el("div", "gseparator", sep);
      s.style.marginTop = `${gaps.separator}px`;
      slot.append(s);
    }
    if (entry.unreadCount !== null) {
      const r = el("div", "gunread");
      r.style.marginTop = `${gaps.rule}px`;
      r.append(el("span", "gunread-line"), el("span", "gunread-text", `${entry.unreadCount} unread`), el("span", "gunread-line"));
      slot.append(r);
    }
    const parsed = parseRowMessage(m.text);
    const row = messageRow(m, parsed, entry.startsGroup, entry.endsGroup, {
      canReply,
      preview: resolvedPreview,
      canJumpPreview,
    });
    row.dataset.readId = m.id;
    row.style.marginTop = `${gaps.row}px`;
    slot.append(row);
    if (cached) feedObserver?.unobserve(cached.row);
    rowNodes.set(m.id, { sig: sigOf(parsed.hasCode), node: slot, row, hasCode: parsed.hasCode });
    newlyObserved.push(row);
    nodes.push(slot);
  });
  for (const [id, r] of rowNodes) {
    if (!seen.has(id)) {
      feedObserver?.unobserve(r.row);
      rowNodes.delete(id);
    }
  }
  // The sentinel: older messages held above the window, or on herdr.
  const wantSentinel = model.showsSentinel(visible.length, renderLimit, snap.hasMore);
  if (wantSentinel) {
    const line = model.sentinelLine({
      pageError: snap.olderError ?? null,
      searching: search !== "",
      searchingOlder,
      searchedWithoutMatch,
    });
    const s = el("div", "gsentinel" + (line.tappable ? " tappable" : ""));
    if (line.icon === "spinner") {
      const sp = el("span", "gsentinel-spin");
      sp.append(spinner());
      s.append(sp);
    } else s.append(icon(line.icon === "retry" ? "arrow.clockwise" : "arrow.up", 12, "semibold"));
    s.append(el("span", "", line.text));
    if (line.tappable) {
      s.addEventListener("click", () => {
        pageArmed = true;
        void requestOlder(true);
      });
    }
    if (sentinelEl) feedObserver?.unobserve(sentinelEl);
    sentinelEl = s;
    newlyObserved.push(s);
    nodes.unshift(s);
  } else {
    if (sentinelEl) feedObserver?.unobserve(sentinelEl);
    sentinelEl = null;
  }
  feedList.replaceChildren(...nodes);
  // Observe only after nodes are attached inside `scroller` so WebKit/WKWebView and Chromium
  // always receive initial intersection entries.
  for (const n of newlyObserved) feedObserver?.observe(n);
  footerEl.replaceChildren(...(setup ? [setupCard()] : []));
  measureFolds(feedList);
  void deps.placeInitials(feedList);

  const openingActive = openingDecision.unreadRule !== undefined;
  if (openingActive) {
    liveCueIDs = openingDecision.settledLiveIDs.size > 0 ? new Set(openingDecision.settledLiveIDs) : null;
  }
  const hasOpeningUnread = openingActive && openingDecision.unreadRule !== null;
  if (shouldLand) {
    scheduleLanding(sc, landingTarget, tip, openingActive);
  } else {
    if (tip > feedTip) {
      cancelLanding();
      // A newer message: followed only at the bottom (once no opening unread anchor holds the feed) or when it is your own post.
      if ((wasAtBottom && !hasOpeningUnread) || tipIsMine) setScrollTop(sc, sc.scrollHeight);
      else {
        restoreAnchor(keep);
        if (!hasOpeningUnread && !atBottom()) showingNew = true;
      }
      feedTip = tip;
      sweepVisibleUnread();
    } else if (wasAtBottom && !pageAnchor && !hasOpeningUnread) {
      cancelLanding();
      setScrollTop(sc, sc.scrollHeight);
      sweepVisibleUnread();
    } else {
      restoreAnchor(keep);
      sweepVisibleUnread();
    }
    // Your own pending post at the tip decides only the follow above (it took the feed to the
    // bottom when it was new); a reply detected beneath it while you read higher up still cues.
    if (!openingActive && !atBottom() && arrivedUnread.length > 0) {
      for (const id of arrivedUnread) (liveCueIDs ??= new Set()).add(id);
    }
    reconcileNewMessagesCue(sc, openingActive);
  }
  pageAnchor = null;
}

function isOnScreen(n: HTMLElement): boolean {
  if (!scroller || !scroller.isConnected || !n.isConnected) return false;
  return model.isRectVisible(n.getBoundingClientRect(), scroller.getBoundingClientRect(), headerHeight);
}

function onSentinelArrival() {
  if (showingSaved) {
    revealOlderSaved();
    return;
  }
  void requestOlder(false);
}

/** One older window per arrival of the sentinel: loaded messages above the window first, else
 * the next page; during a search, older pages until one adds a match. */
async function requestOlder(tapped: boolean) {
  if (!snap || !landed || !pageArmed || pageRequested) return;
  if (snap.olderError && !tapped) return;
  pageArmed = false;
  pageRequested = true;
  const top = anchorRow();
  const visible = visibleMessages();
  let grew = false;
  if (visible.length > renderLimit) {
    renderLimit += model.RENDER_WINDOW;
    grew = true;
  } else if (search === "") {
    grew = await loadOlder();
    if (grew) renderLimit = Math.max(renderLimit, visibleMessages().length);
  } else {
    grew = await loadOlderMatches();
  }
  pageRequested = false;
  if (grew) pageAnchor = top;
  else pageArmed = true;
  renderAll();
}

/** Older pages, at most five per arrival, until one adds a match for the search. */
async function loadOlderMatches(): Promise<boolean> {
  const before = visibleMessages().length;
  searchingOlder = true;
  renderContent();
  let found = false;
  for (let i = 0; i < model.SEARCH_PAGES_PER_ARRIVAL && snap?.hasMore; i++) {
    const grew = await loadOlder();
    if (!grew) break;
    if (visibleMessages().length > before) {
      found = true;
      break;
    }
  }
  searchingOlder = false;
  searchedWithoutMatch = found ? null : (snap?.messages.length ?? 0);
  if (found) renderLimit = Math.max(renderLimit, visibleMessages().length);
  return found;
}

/** "Search older messages" in the No matches state. */
async function searchOlder() {
  if (searchingOlder) return;
  await loadOlderMatches();
  renderAll();
}

function setupCard(): HTMLElement {
  const c = el("div", "gsetup");
  paintShape(c, { radius: 14, fill: "var(--color-surface)", stroke: "var(--color-hairline)", strokeWidth: 1 });
  const top = el("div", "gsetup-top");
  const lines = el("div", "gsetup-lines");
  lines.append(el("div", "gsetup-title", "Set up gram for your agents"), el("div", "gsetup-body", "Paste this to your agents so they can message you here."));
  const close = button("gsetup-close", "Dismiss", () => {
    localStorage.setItem(SETUP_DISMISSED, "1");
    renderContent();
  });
  close.append(icon("xmark", 12, "semibold"));
  top.append(lines, close);
  const cmd = el("div", "gsetup-command", SETUP_COMMAND);
  const copy = button("gsetup-copy button-filled", "Copy command", () => {
    void Desk.gramCopyText(SETUP_COMMAND);
    setupCopied = true;
    copy.textContent = "Copied ✓";
  });
  copy.textContent = setupCopied ? "Copied ✓" : "Copy command";
  c.append(top, cmd, copy);
  return c;
}

// ---- Saved (GramSavedFeed) ----

function renderSaved() {
  if (!snap) return;
  const all = snap.saved;
  const visible = model.filterSaved(all, search);
  const view = model.savedView(all.length, visible.length);
  if (view === "empty") {
    showState(stateView({ icon: "bookmark", title: "No saved messages yet", body: "Tap the bookmark on a message to keep it here." }));
    return;
  }
  if (view === "noMatches") {
    const t = model.noMatchesText(false, all.length, search, null);
    showState(stateView({ icon: "magnifyingglass", title: t.title, body: t.body }));
    return;
  }
  const fresh = !scroller || scroller.dataset.kind !== "saved";
  ensureScroller("saved");
  const sc = scroller!;
  const keep = fresh ? null : pageAnchor ?? anchorRow();
  const drawn = model.drawnWindow(visible, savedLimit);
  const nodes: HTMLElement[] = [];
  const seen = new Set<string>();
  for (const s of drawn) {
    seen.add(s.id);
    const dl = downloads.get(s.id);
    const cached = rowNodes.get(s.id);
    const sigOf = (hasCode: boolean) =>
      JSON.stringify([s, [...(expanded.get(s.id) ?? [])], dl ? [dl.done, dl.size, dl.state] : null, hasCode ? copied : null, Math.floor(Date.now() / 60000)]);
    if (cached && cached.sig === sigOf(cached.hasCode)) {
      nodes.push(cached.node);
      continue;
    }
    const parsed = parseRowMessage(s.text);
    const slot = el("div", "gslot saved");
    slot.dataset.id = s.id;
    const row = savedRow(s, parsed);
    slot.append(row);
    rowNodes.set(s.id, { sig: sigOf(parsed.hasCode), node: slot, row, hasCode: parsed.hasCode });
    nodes.push(slot);
  }
  for (const id of rowNodes.keys()) {
    if (!seen.has(id)) {
      rowNodes.delete(id);
    }
  }
  if (all.length > 0 && visible.length > savedLimit) {
    const s = el("div", "gsentinel");
    const sp = el("span", "gsentinel-spin");
    sp.append(spinner());
    s.append(sp, el("span", "", "Loading older saved messages…"));
    if (sentinelEl) feedObserver?.unobserve(sentinelEl);
    sentinelEl = s;
    nodes.unshift(s);
  } else {
    if (sentinelEl) feedObserver?.unobserve(sentinelEl);
    sentinelEl = null;
  }
  feedList.replaceChildren(...nodes);
  if (sentinelEl) feedObserver?.observe(sentinelEl);
  footerEl.replaceChildren();
  measureFolds(feedList);
  void deps.placeInitials(feedList);
  if (!landed) {
    sc.scrollTop = sc.scrollHeight;
    const seq = ++landSeq;
    if (landFrame !== undefined) cancelAnimationFrame(landFrame);
    landFrame = requestAnimationFrame(() => {
      landFrame = undefined;
      if (seq !== landSeq || scroller !== sc || !shown || !showingSaved) return;
      sc.scrollTop = sc.scrollHeight;
      landed = true;
      if (sentinelEl && isOnScreen(sentinelEl)) revealOlderSaved();
    });
  } else restoreAnchor(keep);
  pageAnchor = null;
  setPillVisible(newButton, false);
}

function revealOlderSaved() {
  if (!landed || !pageArmed) return;
  pageArmed = false;
  pageAnchor = anchorRow();
  savedLimit += model.RENDER_WINDOW;
  renderSaved();
}

// ---- Rows (GramRow, SavedGramRow / GramLoneMessage) ----

interface ParsedRowMessage {
  blocks: GramMarkdownBlock[];
  hasCode: boolean;
}

function parseRowMessage(text: string): ParsedRowMessage {
  const blocks = parseGramMessage(text);
  return { blocks, hasCode: blocks.some((b) => b.kind === "code") };
}

/** Compact curved reply arrow SVG (neutral currentColor stroke). */
function replyArrowIcon(): HTMLElement {
  const host = el("span", "greply-icon");
  host.setAttribute("aria-hidden", "true");
  host.innerHTML =
    `<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">` +
    `<path d="M6.5 4.5L3 8l3.5 3.5"/>` +
    `<path d="M3.5 8H10a3 3 0 0 1 3 3v1"/>` +
    `</svg>`;
  return host;
}

function unfinishedAttachmentsOf(s: GramSnapshot | null): GramAttachment[] {
  return (s?.attachments ?? []).filter((a) => a.state !== "sent");
}

function clearReplyState() {
  if (replyTargetMessage === null && activeReplyBatchId === "" && replyDrainingBatchId === "") return;
  replyTargetMessage = null;
  activeReplyBatchId = "";
  replyDrainingBatchId = "";
  if (pickedAgent && !pickStillHolds(draft, agents(), pickedAgent)) {
    pickedAgent = null;
  }
}

function startReply(m: GramMessage) {
  replyTargetMessage = model.replyTargetFromMessage(m);
  activeReplyBatchId = `r${++replyBatchSeq}`;
  replyDrainingBatchId = "";
  if (pickedAgent && !pickStillHolds(draft, agents(), pickedAgent)) {
    pickedAgent = null;
  }
  renderComposer();
  input?.focus();
}

function clearReply() {
  if (replyTargetMessage === null && activeReplyBatchId === "" && replyDrainingBatchId === "") return;
  clearReplyState();
  renderComposer();
}

function composerDestination(a: DraftAddress = address()): model.EffectiveDestination {
  const reply = !guest && snap?.gramReplySupported ? replyTargetMessage : null;
  const explicit = reply !== null ? pickedAgent : null;
  return model.effectiveDestination(a, explicit, reply);
}

function jumpToMessage(targetID: string) {
  if (!snap || showingSaved) return;
  if (!snap.messages.some((m) => m.id === targetID)) return;
  if (!rowNodes.has(targetID)) {
    let visible = visibleMessages();
    if (search !== "" && !visible.some((m) => m.id === targetID)) {
      if (sideSearch) sideSearch.value = "";
      setSearch("");
      visible = visibleMessages();
    }
    const nextLimit = model.renderLimitForTarget(visible, renderLimit, targetID);
    if (nextLimit !== renderLimit) {
      renderLimit = nextLimit;
      renderContent();
    }
  }
  const entry = rowNodes.get(targetID);
  if (!entry || !entry.node.isConnected) return;
  cancelUserOpening();
  landed = true;
  if (typeof entry.node.scrollIntoView === "function") {
    entry.node.scrollIntoView({ behavior: "smooth", block: "center" });
  } else if (scroller) {
    const top = model.openScrollTop({
      scrollTop: scroller.scrollTop,
      scrollHeight: scroller.scrollHeight,
      clientHeight: scroller.clientHeight,
      viewportTop: scroller.getBoundingClientRect().top,
      headerHeight,
      targetTop: entry.node.getBoundingClientRect().top,
      topMargin: openUnreadTopMargin(),
    });
    if (typeof scroller.scrollTo === "function") scroller.scrollTo({ top, behavior: "smooth" });
    else scroller.scrollTop = top;
  }
  if (jumpHighlightNode && jumpHighlightNode !== entry.row) {
    jumpHighlightNode.classList.remove("grow-jump-highlight");
  }
  clearTimeout(jumpHighlightTimer);
  jumpHighlightNode = entry.row;
  entry.row.classList.remove("grow-jump-highlight");
  entry.row.classList.add("grow-jump-highlight");
  jumpHighlightTimer = window.setTimeout(() => {
    entry.row.classList.remove("grow-jump-highlight");
    if (jumpHighlightNode === entry.row) jumpHighlightNode = null;
  }, 1600);
}

function quotedReplyBlock(preview: model.ResolvedReplyPreview, mine: boolean, canJump: boolean, cls = ""): HTMLElement {
  const baseClass = "gquote" + (mine ? " out" : " in") + (canJump ? "" : " static") + (cls ? " " + cls : "");
  const q = canJump
    ? button(baseClass, preview.from ? `Jump to message from ${preview.from}` : "Jump to original message", () => {
        jumpToMessage(preview.id);
      })
    : el("div", baseClass);
  q.dataset.replyTo = preview.id;
  if (preview.from) q.append(el("span", "gquote-from", preview.from));
  const snippet = preview.textExcerpt || (preview.hasFile ? "Attachment" : "");
  if (snippet) q.append(el("span", "gquote-text", snippet));
  return q;
}

type MessageRowReplyOpts = {
  canReply: boolean;
  preview: model.ResolvedReplyPreview | null;
  canJumpPreview: boolean;
};

function messageRow(
  m: GramMessage,
  parsed: ParsedRowMessage,
  startsGroup: boolean,
  endsGroup: boolean,
  replyOpts: MessageRowReplyOpts,
): HTMLElement {
  const { blocks } = parsed;
  const mine = !m.fromAgent;
  const row = el("div", "grow " + (mine ? "mine" : "theirs") + (m.saved ? " saved" : ""));
  if (startsGroup && !mine) row.append(senderLine(m));
  const line = el("div", "grow-line");
  if (!mine) line.append(endsGroup ? gramAvatar(m.from, 28) : el("div", "gavatar-space"));
  const parts = el("div", "gparts");
  const imageFile = m.file?.isImage ? m.file : undefined;
  const hasCard = (!!m.file && !m.file.isImage) || !!m.expiredFile;
  const hasText = blocks.length > 0 || hasCard;
  const { canReply, preview, canJumpPreview } = replyOpts;
  const items = model.menuItems({ hasFile: !!m.file, hasText: m.text !== "", saved: m.saved, savedCopy: false, canReply, pending: m.pending }).filter(item => !guest || item !== "Delete");
  const menu = (part: HTMLElement) => bindMessageMenu(m.id, items, part);
  if (hasText) {
    const part = textPart(m.id, parsed, mine, hasCard, (embedded) => fileCardFor(m, embedded), preview, canJumpPreview);
    if (model.showsTail({ endsGroup, hasText: blocks.length > 0, hasCard, hasImage: !!imageFile })) part.append(tail(mine));
    if (m.saved) part.append(savedBadge());
    menu(part);
    parts.append(part);
  }
  if (imageFile) {
    const part = el("div", "gpart");
    if (!hasText && preview) part.append(quotedReplyBlock(preview, mine, canJumpPreview, "solo"));
    part.append(imageCard(m.id, imageFile.name, imageFile.sizeLabel, imageFile.preview));
    if (m.saved && !hasText) part.append(savedBadge());
    menu(part);
    parts.append(part);
  }
  const replyBtn = canReply
    ? (() => {
        const b = button("greply-btn", "Reply", () => startReply(m));
        b.title = "Reply";
        b.append(replyArrowIcon());
        return b;
      })()
    : null;
  if (mine && replyBtn) line.append(replyBtn);
  line.append(parts);
  if (!mine && replyBtn) line.append(replyBtn);
  row.append(line);
  const time = timeLine(m.createdUnixMs);
  row.append(time);
  if (mine) {
    const status = model.formatNotificationStatus(m.notification, m.statusVerb, m.statusRest, m.grabbedBy);
    if (status) {
      const st = el("div", "gstatus");
      if (status.dotTone) {
        st.append(el("span", "gstatus-dot " + status.dotTone));
      }
      const statusParts: HTMLElement[] = [];
      if (status.claim) {
        const claim = el("span", "gstatus-claim");
        claim.append(el("strong", "", status.claim.verb));
        if (status.claim.rest) claim.append(document.createTextNode(` ${status.claim.rest}`));
        statusParts.push(claim);
      }
      if (status.notification) {
        const label = status.claim ? ` · ${status.notification}` : status.notification;
        statusParts.push(el("span", "gstatus-detail", label));
      }
      if (statusParts.length > 1) {
        const textWrap = el("span", "gstatus-text");
        textWrap.append(...statusParts);
        st.append(textWrap);
      } else if (statusParts.length === 1) {
        st.append(statusParts[0]!);
      }
      // One line under the bubble: the status, then the time at the bubble's edge.
      time.prepend(st);
    }
  }
  return row;
}

/** The line under a message's bubble, on the bubble's side: its own time. */
function timeLine(ms: number): HTMLElement {
  const line = el("div", "gtime");
  line.append(el("time", "", messageTime(new Date(ms))));
  return line;
}

function senderLine(m: GramMessage): HTMLElement {
  const s = el("div", "gsender");
  s.append(el("span", "", m.name));
  if (m.machine) s.append(el("span", "gsender-machine", ` · ${m.machine}`));
  return s;
}

/** GramRow.age: "now", "Nm", "Nh", "Nd". */
function age(ms: number): string {
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 60) return "now";
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

function savedRow(s: SavedGram, parsed: ParsedRowMessage): HTMLElement {
  const { blocks } = parsed;
  const mine = !s.fromAgent;
  const row = el("div", "grow lone " + (mine ? "mine" : "theirs"));
  const head = el("div", "glone-head");
  const unsave = button("glone-unsave", "Unsave", () => void Desk.gramSetSaved(s.id, false).catch(() => undefined));
  unsave.append(icon("bookmark.fill", 12, "semibold"));
  head.append(el("span", "glone-from", s.fromAgent ? s.from : "You"), el("span", "glone-age", age(s.createdUnixMs)), unsave);
  row.append(head);
  const line = el("div", "grow-line");
  if (!mine) line.append(gramAvatar(s.from, 28));
  const hasCard = !!s.file || !!s.expiredFile;
  if (blocks.length > 0 || hasCard) {
    const parts = el("div", "gparts");
    const part = textPart(s.id, parsed, mine, hasCard, (embedded) =>
      s.file
        ? fileCard(s.id, s.file.name, s.file.mime, sizeLabel(s.file.size), embedded)
        : expiredCard(s.expiredFile!.name, sizeLabel(s.expiredFile!.size), embedded),
    );
    if (blocks.length > 0 && !hasCard) part.append(tail(mine));
    const items = model.menuItems({ hasFile: !!s.file, hasText: s.text !== "", saved: true, savedCopy: true });
    bindMessageMenu(s.id, items, part);
    parts.append(part);
    line.append(parts);
  }
  row.append(line, timeLine(s.createdUnixMs));
  return row;
}

/** herdrup's displaySize: "N B", "N KB", "N.N MB". */
function sizeLabel(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function fileCardFor(m: GramMessage, embedded: boolean): HTMLElement | null {
  if (m.file && !m.file.isImage) return fileCard(m.id, m.file.name, m.file.mime, m.file.sizeLabel, embedded);
  if (m.expiredFile) return expiredCard(m.expiredFile.name, m.expiredFile.sizeLabel, embedded);
  return null;
}

/** GramTextPart: a plain bubble for prose alone; a card the whole cap wide once there is code or
 * a file; the bare file card for a file with no text. */
function textPart(
  id: string,
  parsed: ParsedRowMessage,
  mine: boolean,
  hasCard: boolean,
  cardOf: (embedded: boolean) => HTMLElement | null,
  preview: model.ResolvedReplyPreview | null = null,
  canJumpPreview = false,
): HTMLElement {
  const { blocks, hasCode } = parsed;
  const part = el("div", "gpart");
  const hasTable = blocks.some((b) => b.kind === "markdown" && b.hasTable);
  const fill = mine ? "var(--gram-out-fill)" : "var(--color-surface-raised)";
  if (blocks.length === 0 && hasCard && !preview) {
    const c = cardOf(false);
    if (c) part.append(c);
    part.classList.add("wide");
    return part;
  }
  const bubble = el("div", "gbubble " + (mine ? "out" : "in"));
  if (hasCode || hasCard) {
    part.classList.add("wide");
    bubble.classList.add("card");
    if (preview) bubble.append(quotedReplyBlock(preview, mine, canJumpPreview, "in-card"));
    blocks.forEach((b, i) => {
      if (b.kind === "markdown") {
        const p = prose(id, b, i, mine);
        p.classList.add("in-card");
        bubble.append(p);
      } else bubble.append(codeBlock(b.code, b.language));
    });
    const c = hasCard ? cardOf(true) : null;
    if (c) bubble.append(c);
    else bubble.append(el("div", "gcard-end"));
    paintShape(bubble, { radius: 18, fill, clip: true });
  } else {
    if (hasTable) part.classList.add("wide");
    bubble.classList.add("plain");
    if (preview) bubble.append(quotedReplyBlock(preview, mine, canJumpPreview));
    blocks.forEach((b, i) => {
      if (b.kind === "markdown") bubble.append(prose(id, b, i, mine));
    });
    paintShape(bubble, { radius: 18, fill });
  }
  part.append(bubble);
  return part;
}

/** GramFoldingText: single paragraphs show whole up to eight lines, rich Markdown blocks up to
 *  the fold height cap; past that "Read more" / "Show less" sits under it. The open segments are
 *  the page's, by message and segment. */
function prose(id: string, block: Extract<GramMarkdownBlock, { kind: "markdown" }>, index: number, mine: boolean): HTMLElement {
  const box = el("div", "gprose");
  box.dataset.fold = `${id}:${index}`;
  const open = expanded.get(id)?.has(index) ?? false;
  const body = renderGramMarkdown(block, showError);
  if (!open) body.classList.add("clamp");
  const toggle = button("gfold", foldToggleLabel(open), () => {
    const set = expanded.get(id) ?? new Set<number>();
    if (open) set.delete(index);
    else set.add(index);
    if (set.size === 0) expanded.delete(id);
    else expanded.set(id, set);
    // GramCards.swift 282: withAnimation(.easeOut(duration: 0.2)) { isExpanded.toggle() }.
    const from = box.getBoundingClientRect().height;
    renderContent();
    const now = page.querySelector<HTMLElement>(`.gprose[data-fold="${CSS.escape(box.dataset.fold!)}"]`);
    if (now) animateHeight(now, from, "settle");
  });
  toggle.textContent = foldToggleLabel(open);
  toggle.hidden = true;
  box.dataset.open = open ? "1" : "";
  box.append(body, toggle);
  box.classList.add(mine ? "out" : "in");
  return box;
}

/** Shows "Read more" where the whole text is taller than the folded height, both measured at
 * the shown width. */
function measureFolds(root: ParentNode) {
  for (const box of root.querySelectorAll<HTMLElement>(".gprose")) {
    const body = box.firstElementChild as HTMLElement;
    const toggle = box.lastElementChild as HTMLElement;
    const open = box.dataset.open === "1";
    body.classList.add("clamp");
    const folded = body.getBoundingClientRect().height;
    body.classList.remove("clamp");
    const full = body.getBoundingClientRect().height;
    if (!open) body.classList.add("clamp");
    const folds = gramTextFolds(full, folded);
    body.classList.toggle("folds", folds && !open);
    toggle.hidden = !folds;
  }
}

/** GramCodeBlock (codeBlock.ts) with the shared CopiedCommandReceipt: "Copied" for 1.6 s. */
function codeBlock(code: string, language: string | null): HTMLElement {
  return sharedCodeBlock(code, language, copied === code, () => {
    copied = code;
    clearTimeout(copiedTimer);
    copiedTimer = window.setTimeout(() => {
      copied = null;
      renderContent();
    }, 1600);
    renderContent();
  });
}

const measureCtx = document.createElement("canvas").getContext("2d") as CanvasRenderingContext2D;

/** A name cut in the middle to fit its line once laid out (SwiftUI `.truncationMode(.middle)`). */
function middleName(cls: string, name: string): HTMLElement {
  const n = el("span", `${cls} gram-middle-name`, name);
  n.title = name;
  requestAnimationFrame(() => fitMiddleName(n));
  return n;
}
function fitMiddleName(n: HTMLElement) {
  const name = n.title;
  n.textContent = name;
  const max = n.clientWidth;
  if (max <= 0 || n.scrollWidth <= max) return;
  const s = getComputedStyle(n);
  measureCtx.font = `${s.fontWeight} ${s.fontSize} ${s.fontFamily}`;
  n.textContent = model.middleTruncate(name, max, (t) => measureCtx.measureText(t).width);
}

function openFile(id: string) {
  if (downloads.get(id)?.state === "downloading") return;
  void Desk.gramOpenFile(id).catch((err: unknown) => {
    // A program or script is never opened: saving it is what is left.
    if (String(err).includes("is a program or script")) void Desk.gramSaveFile(id).catch(() => undefined);
  });
}

/** GramFileCard: the document icon with its extension, the name and "<kind> · <size>"; the whole
 * card opens the file. Alone it is an agent card; under text, a hairline rule opens it. */
function fileCard(id: string, name: string, mime: string, size: string, embedded: boolean): HTMLElement {
  const c = el("div", "gfile" + (embedded ? " embedded" : ""));
  c.setAttribute("role", "button");
  c.setAttribute("aria-label", `Open ${name}`);
  const doc = el("div", "gdoc");
  doc.append(el("span", "gdoc-label", model.documentLabel(name)));
  const dl = downloads.get(id);
  if (dl?.state === "downloading") {
    const r = el("span", "gdoc-ring");
    r.append(ring(22, dl.size > 0 ? dl.done / dl.size : null));
    doc.append(r);
  }
  const lines = el("div", "gfile-lines");
  const kind = model.fileKind(name, mime);
  lines.append(middleName("gfile-name", name), el("span", "gfile-detail", [kind, size].filter((s) => s !== "").join(" · ")));
  const rowEl = el("div", "gfile-row");
  rowEl.append(doc, lines);
  c.append(rowEl);
  c.addEventListener("click", () => openFile(id));
  if (!embedded) paintShape(c, { radius: 18, fill: "var(--color-surface-raised)", clip: true });
  return c;
}

function expiredCard(name: string, size: string, embedded: boolean): HTMLElement {
  const c = el("div", "gfile expired" + (embedded ? " embedded" : ""));
  const pic = el("div", "gexpired-icon");
  pic.append(icon("clock.badge.xmark", 22, "regular"));
  const lines = el("div", "gfile-lines");
  lines.append(middleName("gfile-name", name), el("span", "gfile-detail", ["No longer available", size].join(" · ")));
  const rowEl = el("div", "gfile-row");
  rowEl.append(pic, lines);
  c.append(rowEl);
  if (!embedded) paintShape(c, { radius: 18, fill: "var(--color-surface-raised)", clip: true });
  return c;
}

const imageDims = new Map<string, { width: number; height: number }>();
const imageTimers = new Map<string, number>();
let imageObserver: IntersectionObserver | null = null;

/** GramImageCard: the picture once fetched, else a placeholder naming the file; opens on click. */
function imageCard(id: string, name: string, size: string, preview: boolean): HTMLElement {
  const c = el("div", "gimage");
  c.setAttribute("role", "button");
  c.setAttribute("aria-label", `Open ${name}, ${size}`);
  c.dataset.image = id;
  const dl = downloads.get(id);
  const url = images.get(id);
  const box = model.imageBox(url ? (imageDims.get(id) ?? null) : null);
  c.style.setProperty("--box-w", `${box.width}px`);
  c.style.aspectRatio = `${box.width} / ${box.height}`;
  if (url) {
    const img = el("img", "gimage-pic");
    img.alt = "";
    img.src = url;
    c.append(img);
    if (dl?.state === "downloading") {
      const r = el("span", "gimage-ring");
      r.append(ring(28, dl.size > 0 ? dl.done / dl.size : null));
      c.append(r);
    }
  } else {
    const ph = el("div", "gimage-placeholder");
    if (dl?.state === "downloading") ph.append(ring(28, dl.size > 0 ? dl.done / dl.size : null));
    else ph.append(icon("photo", 28, "regular", "faint"));
    const label = el("div", "gimage-label");
    label.append(middleName("gimage-name", name), el("span", "gimage-size", ` · ${size}`));
    ph.append(label);
    c.append(ph);
    if (preview && url === undefined) {
      imageObserver ??= new IntersectionObserver((entries) => {
        for (const e of entries) {
          const t = e.target as HTMLElement;
          const mid = t.dataset.image ?? "";
          if (e.isIntersecting && landed) {
            if (imageTimers.has(mid)) continue;
            // A card must stay on screen a moment: a fling only flies past.
            imageTimers.set(
              mid,
              window.setTimeout(() => {
                imageTimers.delete(mid);
                imageObserver?.unobserve(t);
                void loadImage(mid);
              }, model.IMAGE_PREVIEW_DELAY_MS),
            );
          } else {
            clearTimeout(imageTimers.get(mid));
            imageTimers.delete(mid);
          }
        }
      });
      imageObserver.observe(c);
    }
  }
  paintShape(c, { radius: 18, fill: "var(--color-surface-raised)", clip: true });
  c.addEventListener("click", () => openFile(id));
  return c;
}

async function loadImage(id: string) {
  if (images.has(id)) return;
  try {
    const url = await Desk.gramImage(id);
    const img = new Image();
    img.src = url;
    await img.decode();
    imageDims.set(id, { width: img.naturalWidth, height: img.naturalHeight });
    images.set(id, url);
  } catch {
    images.set(id, null);
    return;
  }
  // Redraw the rows that show it.
  for (const [rid, r] of rowNodes) if (rid === id) r.sig = "";
  renderContent();
}

/** GramSavedBadge: the tapback on the part's top corner. */
function savedBadge(): HTMLElement {
  const b = el("div", "gbadge");
  b.append(el("span", "gbadge-dot small"), el("span", "gbadge-dot"));
  const cap = el("span", "gbadge-cap");
  cap.append(icon("bookmark.fill", 13, "semibold"));
  b.append(cap);
  return b;
}

/** BubbleTail in a 24 x 22 box whose x = 6 is the bubble's edge, mirrored for yours. */
function tail(mine: boolean): HTMLElement {
  const t = el("span", "gtail " + (mine ? "out" : "in"));
  t.innerHTML = bubbleTail;
  return t;
}

// ---- Context menu choices ----

let menuSelection: { id: string; text: string } | null = null;

function bindMessageMenu(id: string, items: string[], part: HTMLElement) {
  const readSelection = menuSelectionReader(part);
  part.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    openMessageMenu(id, items, readSelection());
  });
}

function openMessageMenu(id: string, items: string[], selected: string | null) {
  menuSelection = selected !== null ? { id, text: selected } : null;
  void Desk.gramMenu(id, items).then(
    (shown) => { if (shown === false && menuSelection?.id === id) menuSelection = null; },
    () => { if (menuSelection?.id === id) menuSelection = null; },
  );
}

function chooseMenu(id: string, item: string) {
  const selected = menuSelection?.id === id ? menuSelection.text : null;
  menuSelection = null;
  const m = snap?.messages.find((x) => x.id === id);
  const s = snap?.saved.find((x) => x.id === id);
  const text = m?.text ?? s?.text ?? "";
  switch (item) {
    case "Reply":
      if (m && !m.pending && !m.replyRefused && !guest && snap?.gramReplySupported) startReply(m);
      break;
    case "Save to Files":
      void Desk.gramSaveFile(id).catch(() => undefined);
      break;
    case "Copy":
      void Desk.gramCopyText(selected ?? text);
      break;
    case "Save":
    case "Unsave":
      void Desk.gramSetSaved(id, item === "Save").catch(() => undefined);
      break;
    case "Delete":
      void Desk.gramDelete(id).catch(() => undefined);
      break;
  }
}

// ---- Composer ----

function agents(): GramAgent[] {
  return (snap?.agents ?? []).map((a) => ({ from: a.from, name: a.name, machine: a.machine || null }));
}

function address(): DraftAddress {
  if (guest) return { route: { kind: "queue" }, body: draft, leading: false, accent: null };
  return draftAddress(draft, agents(), pickedAgent);
}

function buildComposer(): HTMLElement {
  const c = el("div", "gram-composer gcol");
  hintEl = el("div", "ghint");
  hintEl.hidden = true;
  replyBannerEl = el("div", "greply-banner");
  replyBannerEl.hidden = true;
  card = el("div", "gcard");
  const field = el("div", "gfield");
  mirror = el("div", "gfield-mirror");
  mirror.setAttribute("aria-hidden", "true");
  input = el("textarea", "gfield-input");
  input.rows = 1;
  input.placeholder = "Queue, or @ an agent…";
  input.setAttribute("aria-label", "Message");
  input.spellcheck = true;
  input.setAttribute("autocapitalize", "sentences");
  field.append(mirror, input);
  strip = el("div", "gstrip");
  actions = el("div", "gactions");
  card.append(field, strip, actions);
  editor = new ComposerEditor(card, input, layoutComposer);
  stopFileDrop?.();
  stopFileDrop = composerFileDrop(card, paths => { void pickFiles(paths); });
  stopClipboardPaste?.();
  stopClipboardPaste = composerClipboardPaste(input, () => {
    if (picking || posting || snap?.sending || !shown) return Promise.reject(new Error("Wait for the current attachment operation to finish."));
    if (guest && !guestCanWrite()) return Promise.reject(new Error("Choose who the message goes to"));
    return fixRecipient().then(() => Desk.gramPasteClipboard());
  }, showError);
  mentionHost = el("div", "gmentions");
  mentionHost.hidden = true;
  input.setAttribute("role", "combobox");
  input.setAttribute("aria-autocomplete", "list");
  input.setAttribute("aria-controls", "gmention-options");
  input.setAttribute("aria-expanded", "false");
  dictation = new ComposerDictation(input, renderComposer, () => editor.collapse(), () => void send());
  field.prepend(dictation.strip);
  // GramView's composer (9845ecf GramView.swift 1415-1421): with nothing to send, the
  // saved prompts menu; a picked prompt becomes the draft and is sent.
  prompts = new SavedPromptsMenu(text => {
    if (posting || picking || snap?.sending || dictation?.busy || (guest && !guestCanWrite())) return;
    setDraft(text, text.length);
    void send();
  }, showError);
  prompts.mount(card);
  c.append(mentionHost, hintEl, replyBannerEl, card);

  const caretMoved = () => {
    caret = input.selectionStart ?? input.value.length;
    renderComposer();
  };
  input.addEventListener("input", () => {
    const currentAgents = agents();
    const prevPickedHeld = pickedAgent !== null && pickStillHolds(draft, currentAgents, pickedAgent);
    draft = input.value;
    draftRevision++;
    caret = input.selectionStart ?? draft.length;
    if (pickedAgent) {
      const stillHolds = pickStillHolds(draft, currentAgents, pickedAgent);
      if (replyTargetMessage === null) {
        if (!stillHolds) pickedAgent = null;
      } else if (prevPickedHeld && !stillHolds) {
        pickedAgent = null;
      } else if (!stillHolds && !guest && address().route.kind === "agent") {
        pickedAgent = null;
      }
    }
    renderComposer();
  });
  input.addEventListener("keyup", caretMoved);
  input.addEventListener("click", caretMoved);
  input.addEventListener("scroll", () => (mirror.scrollTop = input.scrollTop));
  input.addEventListener("focus", () => {
    composerFocused = true;
  });
  input.addEventListener("blur", () => {
    composerFocused = false;
  });
  input.addEventListener("keydown", (e) => {
    if (!mentionHost.hidden && !e.isComposing) {
      const n = mentionShown.length;
      if ((e.key === "ArrowDown" || e.key === "ArrowUp") && n > 0 && !e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey) {
        e.preventDefault();
        highlightMention((mentionIndex + (e.key === "ArrowDown" ? 1 : n - 1)) % n);
        mentionRows[mentionIndex]?.scrollIntoView?.({ block: "nearest" });
        return;
      }
      if (e.key === "Enter" && n > 0 && !e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey) {
        e.preventDefault();
        pick(mentionShown[mentionIndex]!);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        mentionDismissed = mentionKey;
        renderComposer();
        return;
      }
    }
    if (e.key === "Escape" && !e.isComposing && replyTargetMessage !== null && draft === "") {
      e.preventDefault();
      e.stopPropagation();
      clearReply();
      return;
    }
    // ⌘Return sends (Ctrl+Return off the Mac).
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      void send();
    }
  });
  return c;
}

function setDraftSilent(text: string, newCaret: number) {
  draft = text;
  draftRevision++;
  input.value = text;
  caret = newCaret;
  input.setSelectionRange(newCaret, newCaret);
}

function setDraft(text: string, newCaret: number) {
  setDraftSilent(text, newCaret);
  renderComposer();
}

/** The field's text with the addressing mention in brand colour, under the transparent
 * textarea (accentRanges). */
function renderMirror(a: DraftAddress) {
  const text = draft;
  if (!a.accent) mirror.textContent = text + "\n";
  else {
    mirror.replaceChildren(
      document.createTextNode(text.slice(0, a.accent.start)),
      el("span", "gaccent", text.slice(a.accent.start, a.accent.end)),
      document.createTextNode(text.slice(a.accent.end) + "\n"),
    );
  }
  mirror.scrollTop = input.scrollTop;
}

let lineProbe: HTMLElement | null = null;
let editor: ComposerEditor;
let stopFileDrop: (() => void) | undefined;
let stopClipboardPaste: (() => void) | undefined;

/** The text's lines at `width`, measured as the field draws it (ComposerTextMetrics.lines). */
function linesAt(width: number, lineHeight: number): number {
  lineProbe ??= (() => {
    const p = el("div", "gfield-probe");
    document.body.append(p);
    return p;
  })();
  lineProbe.style.width = `${Math.max(1, width)}px`;
  lineProbe.textContent = draft === "" || draft.endsWith("\n") ? draft + " " : draft;
  return Math.max(1, Math.round(lineProbe.getBoundingClientRect().height / lineHeight));
}

/** One row at rest; the stacked layout once a file is attached or the text wraps. The field
 * shows five lines before it scrolls. */
function layoutComposer() {
  if (!card.isConnected) return;
  const contentWidth = card.clientWidth - 12;
  const actionsWidth = actions.offsetWidth;
  // Lines are counted at the drawn pitch; the field is ComposerStyle.lineHeight per line.
  const lineHeight = COMPOSER_LINE, pitch = COMPOSER_TEXT_PITCH;
  // The field's insets: 5 + 7 leading, 2 trailing.
  const inline = contentWidth - actionsWidth - 4 - 14;
  const hasAttachments = (snap?.attachments.length ?? 0) > 0;
  const expand = editor.open || (!!dictation && !dictation.strip.hidden && draft.length > 0) || (contentWidth > 0 && model.composerExpanded(hasAttachments, width => linesAt(width, pitch), inline, wrapped));
  wrapped = expand && !hasAttachments && !editor.open;
  card.classList.toggle("expanded", expand);
  const lines = linesAt(expand ? contentWidth - 14 : inline, pitch);
  const host = card.closest<HTMLElement>(".gram")!;
  const room = Math.max(0, host.clientHeight - headerHeight - banner.offsetHeight - hintEl.offsetHeight - replyBannerEl.offsetHeight - 12 - 56 - 12);
  input.style.height = `${editor.update(lines, room, lineHeight)}px`;
  mirror.style.height = input.style.height;
}

let seenChipPaths = new Set<string>();
let prevGramHasSend: boolean | null = null;
function chip(a: GramAttachment): HTMLElement {
  return composerAttachment(model.mergeChip(a, uploads.get(a.path)), snap?.sending ?? false,
    () => void Desk.gramCancelAttachment(a.path).catch(() => undefined),
    () => void Desk.gramRetryAttachment(a.path).catch(() => undefined),
    deskOffers("gramStagedImage") ? () => Desk.gramStagedImage(a.path) : undefined);
}

/** ComposerActionIcon: a 40 pt circle in a 44 pt target. */
function actionIcon(cls: string, label: string, action: () => void): HTMLButtonElement {
  return button("composer-action " + cls, label, action);
}

function renderComposer() {
  if (!card) return;
  const a = address();
  // The guest writes to the agent its "to" names (3B: "Message"); the owner to the queue or an @agent.
  input.placeholder = guest ? "Message" : "Queue, or @ an agent…";
  const list = guest ? null : activeQuery(draft, caret);
  const key = list ? `${list.start}:${list.query}` : "";
  if (key !== mentionKey) {
    mentionKey = key;
    mentionDismissed = null;
    mentionIndex = 0;
  }
  // An @ query opens the list, an empty one when nothing matches, until Esc dismisses it.
  const listOpen = list !== null && mentionDismissed !== key;
  const matches = list && listOpen ? model.mentionMatches(agents(), list.query) : [];
  if (guest) {
    // The guest's "to" (3B): the agent the message goes to, a picker while no file is attached
    // (attached files have uploaded to that agent's host).
    const to = guestRecipient();
    const locked = (snap?.attachments.length ?? 0) > 0;
    const chip = el("button", "gto-chip");
    chip.type = "button";
    // A folder share's chip names the agent chosen in it; its agents stay choosable with files
    // attached (one host).
    const member = guestFolderMember(to);
    const changeable = !!to && (!locked || to.folder === true);
    const label = to?.folder ? `${member?.name ?? "Choose an agent"} · ${to.label}` : to?.label ?? "";
    chip.disabled = !changeable;
    chip.setAttribute("aria-label", to ? `To ${label}${changeable ? ", change" : ""}` : "No shared agent takes Gram");
    if (to) chip.append(gramAvatar(member?.name ?? to.agent, 22), el("span", "", label));
    if (changeable) chip.append(icon("chevron.up.chevron.down", 13, "medium", "faint"));
    chip.addEventListener("click", openAgentsSheet);
    hintEl.hidden = false;
    hintEl.replaceChildren(chip);
  } else {
    const hint = model.shownHint(draftHint(a.route), listOpen);
    hintEl.hidden = hint === null;
    hintEl.textContent = hint ?? "";
  }
  renderMirror(a);
  renderMentions(listOpen ? list : null, matches);
  renderReplyBanner(guest ? null : model.explicitDestinationTo(composerDestination(a)));

  const attachments = snap?.attachments ?? [];
  strip.hidden = attachments.length === 0;
  const mode = motionMode();
  const nextSeen = new Set<string>();
  const chipNodes = attachments.map(a => {
    nextSeen.add(a.path);
    const node = chip(a);
    if (!seenChipPaths.has(a.path) && mode !== "still") {
      const ms = mode === "reduced" ? SPEC.fade.duration : Math.round((motionSeconds("quick") || 0.15) * 1000);
      node.animate?.(
        mode === "full"
          ? [{ opacity: 0, transform: "scale(0.92) translateY(4px)" }, { opacity: 1, transform: "none" }]
          : [{ opacity: 0 }, { opacity: 1 }],
        { duration: ms, easing: "ease-out" },
      );
    }
    return node;
  });
  seenChipPaths = nextSeen;
  strip.replaceChildren(...chipNodes);

  const sending = snap?.sending ?? false;
  const guestNoTarget = guest !== null && !guestCanWrite();
  const attach = actionIcon("attach", "Attach file", () => void pickFiles());
  attach.append(icon("paperclip", 18, "regular", "dim"));
  attach.disabled = sending || picking || guestNoTarget;
  if (dictation) dictation.button.disabled = sending || posting;
  // The field takes no typing while dictation writes it.
  input.disabled = !!dictation?.busy;
  const nodes: HTMLElement[] = dictation ? [attach, dictation.button] : [attach];
  // Send takes the saved prompts' place once there is something to send.
  const hasSend = attachments.length > 0 || draft.trim() !== "";
  let swappedAction: HTMLElement | null = null;
  if (hasSend) {
    const s = actionIcon("primary", "Send gram", () => void send());
    if (sending && snap?.sendProgressShown) s.append(ring(18, snap.sendProgress));
    else if (sending) s.append(glyph("sending", 18));
    else s.append(glyph("send", 18));
    s.classList.toggle("busy", sending);
    s.disabled = !!dictation?.busy || guestNoTarget || !model.canSend(a, attachments.length, sending, picking);
    nodes.push(s);
    swappedAction = s;
  } else if (prompts) {
    prompts.button.disabled = sending || picking || !!dictation?.busy || guestNoTarget;
    nodes.push(prompts.button);
    swappedAction = prompts.button;
  }
  actions.replaceChildren(...nodes);
  if (prevGramHasSend !== null && hasSend !== prevGramHasSend && swappedAction && mode !== "still") {
    const ms = mode === "reduced" ? SPEC.fade.duration : Math.round((motionSeconds("quick") || 0.15) * 1000);
    swappedAction.animate?.(
      mode === "full"
        ? [{ transform: "scale(0.84)", opacity: 0 }, { transform: "scale(1)", opacity: 1 }]
        : [{ opacity: 0 }, { opacity: 1 }],
      { duration: ms, easing: "ease-out" },
    );
  }
  prevGramHasSend = hasSend;
  layoutComposer();
}

function renderReplyBanner(explicitRecipient: string | null) {
  if (!replyBannerEl) return;
  if (guest || !snap?.gramReplySupported || replyTargetMessage === null) {
    replyBannerEl.hidden = true;
    replyBannerEl.replaceChildren();
    return;
  }
  const meta = model.replyBannerMeta(replyTargetMessage, explicitRecipient);
  const body = el("div", "greply-banner-body");
  const head = el("div", "greply-banner-head");
  head.append(el("span", "greply-banner-title", meta.heading));
  if (meta.targetBadge) {
    head.append(el("span", "greply-banner-badge", `→ ${meta.targetBadge}`));
  }
  body.append(head);
  if (meta.snippet) body.append(el("div", "greply-banner-snippet", meta.snippet));
  const cancel = button("greply-banner-close", "Cancel reply", clearReply);
  cancel.append(icon("xmark", 12, "semibold"));
  replyBannerEl.hidden = false;
  replyBannerEl.replaceChildren(body, cancel);
}

/** What the open @ list currently draws; an unchanged one is left in place so a caret move or
 *  keyup keeps its scroll and hover. */
let mentionDrawn = "";

function renderMentions(query: { query: string } | null, matches: GramAgent[]) {
  mentionHost.hidden = query === null;
  // The guest has no @ picker, so its field is a plain text area, not a combobox.
  if (guest) {
    for (const a of ["role", "aria-autocomplete", "aria-controls", "aria-expanded", "aria-activedescendant"]) input.removeAttribute(a);
  } else {
    input.setAttribute("role", "combobox");
    input.setAttribute("aria-autocomplete", "list");
    input.setAttribute("aria-controls", "gmention-options");
    input.setAttribute("aria-expanded", String(query !== null));
  }
  mentionShown = matches;
  const drawn = query === null ? "" : `${query.query}\n${matches.map(a => `${a.from}\0${a.name}\0${a.machine}`).join("\n")}\n${[...sharedNames(agents())].join("\0")}`;
  if (query !== null && drawn === mentionDrawn) {
    if (mentionIndex >= matches.length) mentionIndex = 0;
    highlightMention(mentionIndex);
    return;
  }
  mentionDrawn = drawn;
  mentionRows = [];
  if (mentionIndex >= matches.length) mentionIndex = 0;
  if (query === null) {
    input.removeAttribute("aria-activedescendant");
    mentionHost.replaceChildren();
    return;
  }
  const shared = sharedNames(agents());
  const panel = el("div", "gmention-list");
  const head = el("div", "gmention-head", "Send to one agent");
  head.id = "gmention-head";
  const options = el("div", "gmention-options");
  options.id = "gmention-options";
  options.setAttribute("role", "listbox");
  options.setAttribute("aria-labelledby", head.id);
  matches.forEach((agent, i) => {
    const row = el("div", "gmention-row");
    row.id = `gmention-opt-${i}`;
    row.setAttribute("role", "option");
    const t = model.agentTitle(agent, shared);
    const lines = el("div", "gmention-lines");
    lines.append(el("span", "gmention-name", t.title));
    if (t.machineLine) lines.append(el("span", "gmention-machine", t.machineLine));
    row.append(gramAvatar(agent.from, 32), lines);
    // Keep the field's focus and caret.
    row.addEventListener("mousedown", (e) => e.preventDefault());
    row.addEventListener("pointermove", () => { if (mentionIndex !== i) highlightMention(i); });
    row.addEventListener("click", () => pick(agent));
    options.append(row);
    mentionRows.push(row);
  });
  panel.append(head, options);
  if (matches.length === 0) {
    const empty = el("p", "gmention-empty", query.query === "" ? "No agents in Gram yet" : `No agent called @${query.query}`);
    empty.setAttribute("role", "status");
    panel.append(empty);
  }
  panel.append(el("div", "gmention-foot", "Without @: shared queue."));
  mentionHost.replaceChildren(panel);
  highlightMention(mentionIndex);
  void deps.placeInitials(panel);
}

/** Marks row `index` of the @ list as the one Enter picks, for the eye and for the field's
 *  aria-activedescendant. */
function highlightMention(index: number) {
  mentionIndex = index;
  mentionRows.forEach((row, i) => row.setAttribute("aria-selected", String(i === index)));
  const row = mentionRows[index];
  if (row) input.setAttribute("aria-activedescendant", row.id);
  else input.removeAttribute("aria-activedescendant");
}

function pick(agent: GramAgent) {
  const active = activeQuery(draft, caret);
  if (!active) return;
  const next = complete(draft, active, agent.name);
  pickedAgent = agent;
  setDraft(next, model.caretAfter(draft, caret, next));
  input.focus();
}

/** The guest's composer posts and uploads through one shared agent's host: before a file or a post
 *  leaves, Go routes it to the "to" the page shows. A route, not a choice: the default keeps
 *  following the feed. */
async function fixRecipient(grantId?: string): Promise<boolean> {
  if (!guest) return true;
  const id = grantId ?? guestRecipient()?.id ?? null;
  if (!id) return false;
  if (guest.raw.recipient !== id) await Desk.guestGramSetRecipient(id);
  return true;
}

async function pickFiles(paths?: string[]) {
  if (picking || posting || snap?.sending || !shown) return;
  const guestTarget = guest ? guestRecipient() : null;
  if (guest && !guestCanWrite()) return;
  picking = true;
  renderComposer();
  try {
    if (!(await fixRecipient(guestTarget?.id))) return;
    if (paths) await Desk.gramAttachFiles(paths); else await Desk.gramPickFiles();
  } catch {
    // The banner names what was skipped.
  } finally {
    picking = false;
    renderComposer();
  }
}

async function send() {
  if (dictation?.busy) return;
  const a = address();
  const attachments = snap?.attachments ?? [];
  const guestTarget = guest ? guestRecipient() : null;
  if (guest && !guestCanWrite()) return;
  const member = guestFolderMember(guestTarget);
  if (!model.canSend(a, attachments.length, (snap?.sending ?? false) || posting, picking)) return;
  // Capture route, composer identity, and revisions. An acknowledgement belongs to this
  // submission, never to text or a reply banner started while its upload or post was pending.
  const dest = composerDestination(a);
  const to = guest ? member?.terminal ?? null : model.explicitDestinationTo(dest);
  const replyID = !guest && snap?.gramReplySupported && replyTargetMessage ? replyTargetMessage.id : "";
  const replyBatchId = replyID !== "" ? activeReplyBatchId : "";
  const explicitAgent = replyID === "" ? null : dest.kind === "agent" ? dest.agent : null;
  const paths = attachments.map((x) => x.path);
  const composerKey = guestTarget ? guestTarget.id : "";
  const sub: SubmittedSend = {
    draftRevision,
    composerKey,
    replyBatchId,
    explicitAgent,
  };
  submittedSend = sub;
  posting = true;
  try {
    if (guestTarget) await fixRecipient(guestTarget.id);
    await Desk.gramPost(a.body, to ? [to] : [], paths, replyID, replyBatchId);
    if (
      replyID !== "" &&
      replyBatchId === activeReplyBatchId &&
      unfinishedAttachmentsOf(snap).length === 0 &&
      draftRevision === sub.draftRevision
    ) {
      clearReplyState();
      renderComposer();
    }
  } catch {
    // The backend's banner reports failure; leave unsent text and reply destination intact.
  } finally {
    posting = false;
  }
}

// ---- Agents sheet (the "Gram ›" pill) ----

/** The agents sheet: an edge sheet (overlay.ts) titled Gram with its close, Read all and Refresh,
 *  then "Write to" and the agents (or a guest's shared agents). Each row is a button; the chosen
 *  one carries the brand check mark. */
function openAgentsSheet() {
  const shell = sheetShell({ title: "Gram", cls: "gsheet" });
  const d = shell.dialog;
  const draw = () => {
    // A redraw replaces the rows: the focus stays on the row at the same place.
    const rows = () => [...shell.body.querySelectorAll<HTMLButtonElement>(".gsheet-row")];
    const focused = rows().findIndex((r) => r === document.activeElement);
    const a = address();
    const first = el("div", "gsheet-group");
    const readAll = sheetRow("envelope.open", "Read all", null, () => void markAllRead());
    readAll.disabled = (snap?.markingAllRead ?? false) || (snap?.unreadCount ?? 0) === 0;
    const refreshRow = sheetRow("arrow.clockwise", "Refresh", null, () => void refresh());
    if (snap?.refreshing) {
      const s = el("span", "gsheet-spin");
      s.append(spinner());
      refreshRow.append(s);
      refreshRow.disabled = true;
    }
    first.append(readAll, refreshRow);
    const label = el("p", "sheet-label", "Write to");
    if (guest) {
      // The guest's composer writes to one shared agent (#697): its "to", grouped by owner.
      const sections: HTMLElement[] = [];
      const to = guestRecipient()?.id ?? null;
      // Files attached have uploaded to "to"'s host and go with it: the choice holds until they are
      // sent or removed (the header's picker as the chip).
      const locked = (snap?.attachments.length ?? 0) > 0;
      for (const group of guest.view.groups) {
        const list = el("div", "gsheet-group");
        for (const r of group.rows) {
          if (r.grant.folder) {
            // A folder share: one row per agent in it, the guest naming the one it writes to.
            const member = r.grant.id === to ? guestFolderMember(guestRecipient()) : null;
            const members = r.grant.members ?? [];
            for (const m of members) {
              const row = sheetRow(null, m.name, `${r.grant.label} · ${r.grant.owner} · ${r.grant.machine}`, () => {
                guestPicked = r.grant.id;
                guestMember = { grant: r.grant.id, terminal: m.terminal };
                if (guest) onGuestSnapshot(guest.raw);
                d.close();
              });
              row.disabled = locked && r.grant.id !== to;
              row.prepend(gramAvatar(m.name, 32));
              if (member?.terminal === m.terminal) chosen(row);
              list.append(row);
            }
            if (!members.length) {
              const row = sheetRow(null, `No agents in ${r.grant.label}`, `${r.grant.owner} · ${r.grant.machine}`, () => {});
              row.disabled = true;
              list.append(row);
            }
            continue;
          }
          const row = sheetRow(null, r.grant.label, `${r.grant.owner} · ${r.grant.machine}`, () => {
            guestPicked = r.grant.id;
            if (guest) onGuestSnapshot(guest.raw);
            d.close();
          });
          row.disabled = locked && r.grant.id !== to;
          row.prepend(gramAvatar(r.grant.agent, 32));
          if (r.grant.id === to) chosen(row);
          list.append(row);
        }
        sections.push(list);
      }
      shell.body.replaceChildren(first, label, ...sections);
    } else {
      const dest = composerDestination(a);
      const write = el("div", "gsheet-group");
      const shared = sharedNames(agents());
      for (const agent of agents()) {
        const t = model.agentTitle(agent, shared);
        const row = sheetRow(null, t.title, t.machineLine, () => {
          pickedAgent = agent;
          const next = addressing(draft, agent.name, mentionNames(agents()));
          setDraft(next, next.length);
          d.close();
        });
        row.prepend(gramAvatar(agent.from, 32));
        if (model.isDestinationSelected(dest, agent)) chosen(row);
        write.append(row);
      }
      const queue = sheetRow("tray.and.arrow.down", "Shared queue", "Any agent can grab it", () => {
        pickedAgent = null;
        clearReplyState();
        const next = unaddressed(draft, mentionNames(agents()));
        setDraft(next, next.length);
        d.close();
      });
      queue.classList.add("queue");
      if (model.isDestinationSelected(dest, null)) chosen(queue);
      write.append(queue);
      shell.body.replaceChildren(first, label, write);
    }
    void deps.placeInitials(shell.body);
    if (focused >= 0) (rows()[focused] ?? shell.close).focus();
  };
  draw();
  const off = guest ? events.guestGramChanged.on(() => queueMicrotask(draw)) : events.gramChanged.on(() => queueMicrotask(draw));
  d.addEventListener("close", () => {
    off();
    d.remove();
  });
  shell.show();
}

/** Marks a row as the one written to: the check mark, and aria-current for a reader. */
function chosen(row: HTMLButtonElement) {
  row.setAttribute("aria-current", "true");
  row.append(icon("checkmark", 17, "semibold", "brand"));
}

function sheetRow(symbolName: string | null, title: string, subtitle: string | null, action: () => void): HTMLButtonElement {
  const row = el("button", "gsheet-row");
  row.type = "button";
  if (symbolName) {
    const i = el("span", "gsheet-icon");
    i.append(icon(symbolName, 15, "semibold"));
    row.append(i);
  }
  const lines = el("span", "gsheet-lines");
  lines.append(el("span", "gsheet-row-title", title));
  if (subtitle) lines.append(el("span", "gsheet-row-sub", subtitle));
  row.append(lines, el("span", "gsheet-spacer"));
  row.addEventListener("click", action);
  return row;
}


// ---- Wiring ----

/** The owner's Gram changed; ignored while the guest's shows. */
function onSnapshot(s: GramSnapshot) {
  if (!guest) applySnapshot(s);
}

function applySnapshot(s: GramSnapshot) {
  const prevUnread = snap?.unreadCount ?? 0;
  const arrivedUnread = installSnapshot(s, false);
  let posted = false, reset = false;
  const counters: [string, number][] = guest ? guest.raw.grants.map(g => [g.grant.id, g.gram.draftPosted]) : [["", s.draftPosted]];
  const subComposer = submittedSend?.composerKey ?? null;
  for (const [composer, n] of counters) {
    const seen = draftPosted.get(composer);
    if (seen !== undefined && (subComposer === null || composer === subComposer)) {
      if (n > seen) posted = true;
      else if (n < seen) reset = true;
    }
    draftPosted.set(composer, n);
  }
  const unfinishedAttachments = unfinishedAttachmentsOf(s);
  if (posted) {
    const sub = submittedSend;
    if (sub && sub.draftRevision === draftRevision) {
      setDraftSilent("", 0);
      if (unfinishedAttachments.length > 0) {
        if (!guest && replyTargetMessage !== null && sub.replyBatchId !== "" && sub.replyBatchId === activeReplyBatchId) {
          pickedAgent = sub.explicitAgent;
          replyDrainingBatchId = activeReplyBatchId;
        } else {
          pickedAgent = null;
        }
      } else {
        pickedAgent = null;
        if (!guest && replyTargetMessage !== null && sub.replyBatchId !== "" && sub.replyBatchId === activeReplyBatchId) {
          clearReplyState();
        }
      }
    }
    submittedSend = null;
  } else if (reset) {
    // Reconnecting replaces the posting backend composer and resets its counter.
    submittedSend = null;
    replyDrainingBatchId = "";
  }
  if (
    !guest &&
    unfinishedAttachments.length === 0 &&
    replyDrainingBatchId !== "" &&
    replyDrainingBatchId === activeReplyBatchId
  ) {
    replyDrainingBatchId = "";
    if (draft.trim().length === 0) {
      clearReplyState();
    }
  }
  const ownerLinkReset =
    !guest &&
    (s.phase === "idle" ||
      (prevLocalMachine !== "" && s.localMachine !== "" && s.localMachine !== prevLocalMachine));
  const guestPostingReset =
    guest !== null &&
    submittedSend !== null &&
    !guest.raw.grants.some(
      (g) => g.grant.id === submittedSend!.composerKey && g.grant.gram && g.gram.phase !== "idle",
    );
  if (ownerLinkReset || !s.gramReplySupported) {
    clearReplyState();
  }
  if (ownerLinkReset || guestPostingReset) {
    submittedSend = null;
  }
  if (s.localMachine !== "") prevLocalMachine = s.localMachine;
  else if (s.phase === "idle") prevLocalMachine = "";
  for (const [path, ev] of uploads) {
    const c = s.attachments.find((a) => a.path === path);
    if (!c || c.state !== ev.state) uploads.delete(path);
  }
  // A new visit's rule: unread went from none to some.
  if (prevUnread === 0 && s.unreadCount > 0 && shown && !openingTracker.isActive()) captureRule();
  if (s.phase === "loading" && s.messages.length === 0) {
    // A new connection or pending multi-share merge: reset feed state only.
    // Do NOT clear `submittedSend` here — in guest All agents, another share still loading
    // holds the merged feed at `loading` with 0 rows while the posting composer is live.
    clearScrollSweep();
    cancelLanding();
    markReadScheduler.reset();
    landed = false;
    resetNewMessagesCue();
    knownMessageIDs.clear();
    knownLanes.clear();
    // Only reset visitBaseline on a real owner connection reset, not a temporary guest merge.pending.
    if (!guest) {
      visitBaseline = shown ? new Map() : null;
      clearReplyState();
    }
    armOpening();
    ruleCaptured = false;
    unreadRule = null;
    renderLimit = model.RENDER_WINDOW;
    images.clear();
    faces.clear();
    facesKnown.clear();
  }
  if (!shown) {
    updateBar();
    return;
  }
  renderAll(arrivedUnread);
}

let visibilityDoc: Document | null = null;
function onDocumentVisibilityChange() {
  if (document.visibilityState === "visible" && canAutoRead()) {
    markReadScheduler.clearBackoff();
    sweepVisibleUnread();
  }
}

/** Builds the Gram page into `detail` and its sidebar into `sidebar`, both hidden until shown. */
export async function initGram(d: GramDeps, detail: HTMLElement, sidebar: HTMLElement, before: HTMLElement) {
  deps = d;
  el = d.el;
  // GramBubble.outFill and the composer card's edge: herdrup literals, not tokens (GramView.swift
  // GramBubble, ComposerView.swift strokeBorder), set here as sessions.ts does its own.
  const root = document.documentElement.style;
  root.setProperty("--gram-out-fill", "#5a4ed6");
  root.setProperty("--gram-readout-fill", "rgb(64 70 110 / 0.96)");
  root.setProperty("--gram-readout-edge", "rgb(255 255 255 / 0.2)");
  root.setProperty("--gram-readout-shadow", "rgb(0 0 0 / 0.7)");
  root.setProperty("--gram-grip-active", "rgb(204 210 230 / 0.9)");
  detail.append(buildPage());
  sidebar.insertBefore(buildSidebar(), before);
  page.hidden = true;
  side.hidden = true;
  if (visibilityDoc !== document) {
    visibilityDoc?.removeEventListener("visibilitychange", onDocumentVisibilityChange);
    visibilityDoc = document;
    document.addEventListener("visibilitychange", onDocumentVisibilityChange);
  }
  events.gramChanged.on(onSnapshot);
  events.guestGramChanged.on(onGuestSnapshot);
  events.gramUpload.on((ev) => {
    if (ev.state === "removed") uploads.delete(ev.path);
    else uploads.set(ev.path, ev);
    if (shown) renderComposer();
  });
  events.gramDownload.on((ev) => {
    if (ev.state === "downloading") downloads.set(ev.id, ev);
    else downloads.delete(ev.id);
    if (shown) renderContent();
  });
  events.gramMenu.on(({ id, item }) => chooseMenu(id, item));
  onSnapshot(await Desk.gramState());
}

/** Shows or hides Gram (the tab). Polling and mark-read follow it, as herdrup's. */
export function showGram(on: boolean) {
  if (on === shown || !page) return;
  shown = on;
  clearScrollSweep();
  cancelLanding();
  if (!on) { dictation?.stop(); menuSelection = null; }
  page.hidden = !on;
  side.hidden = !on;
  if (!on) prompts?.hide();
  setVisible(on);
  if (on) {
    markReadScheduler.clearBackoff();
    landed = false;
    seedKnownHistory(true);
    visitBaseline = captureVisitBaseline();
    armOpening();
    pageArmed = search === "";
    barKey = "";
    column.update();
    renderAll();
  } else {
    // The next visit captures its own "N unread" rule.
    cleanupScrollerListeners?.();
    visitBaseline = null;
    openingTracker.cancel();
    ruleCaptured = false;
    unreadRule = null;
    knownMessageIDs.clear();
    knownLanes.clear();
    resetNewMessagesCue();
  }
}

/** ⌘F on Gram: the cursor goes to the sidebar search. */
export function focusGramSearch() {
  sideSearch.focus();
  sideSearch.select();
}

export function gramShowing(): boolean {
  return shown;
}

export function gramComposerFocused(): boolean {
  return composerFocused;
}

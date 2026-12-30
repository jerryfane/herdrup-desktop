import "core-js/actual/promise/with-resolvers";
import "core-js/actual/url/can-parse";
import { initGlass } from "@themartianapp/glass";
import { initGlisseGlass } from "./glisseGlass";
import { errorDetail, startWithFallback } from "./startup";
import { markFirstRender } from "./shellRendered";
import { symbol, symbolNow } from "./symbol";
import { Desk, events, type AgentTarget, type Board, type BoardUpdate, type ConnState, type Folder, type Row, type Section } from "./mygo";
import { paintShape } from "./continuous";
import { searchField as wireSearch } from "./searchField";
import { wireFindShortcut } from "./findShortcut";
import { loadGlyphFieldFonts } from "./glyphField";
import { LiveGlyphField, Tone, type FieldLine } from "./glyphFieldLive";
import { agentMenu, buildFolderRow, folderRowKey, initFolders, oneIdleAgent, patchFolderRow, revealStep, rosterEmptyLine, rosterEntries, star, type FolderDeps, type FolderScope } from "./folders";
import { backgroundWorkLabel, backgroundWorkTotal, renderBackgroundMark } from "./backgroundWork";
import { closeAgentActionDialogs, endAgentActionScope, expireSwitchToast, initAgentActions } from "./agentActions";
import { avatarFace, boardShown, trackPhotoConnections } from "./avatars";
import { accountLine, initListExtras, renderSessionPills, rowAge, rowMarkers, updateNeedsYou } from "./sessions";
import { barActions, barCount, focusGramSearch, gramShowing, guestGramOffer, guestGramOffersGrant, initGram, selectGuestGram, setGuestGram, showGram } from "./gram";
import { initInteraction, selectInteraction, interactionVisible, interactionShowing, interactionReconnecting, suspendInteractionForReconnect, openInteractionFind, showInteraction, closeInteraction, discardKeptPages, interactionBoard, refreshInteraction, onShownChatChanged, shownChat, fillComposer, terminalsListUpdated } from "./interaction";
import { initVoiceKey } from "./voiceKey";
import { initHosts } from "./hosts";
import { initSettings } from "./settings";
import { closeWriter } from "./composer";
import { onTextSizeChanged } from "./textSize";
import { initSidebarRail } from "./sidebar";
import { showNewAgent, showNewTerminal } from "./create";
import { emptyRosterNewTerminal, onTerminalsChanged, refreshTerminals, terminalRows } from "./terminals";
import type { TerminalCacheSnapshot } from "./terminalListModel";
import { initGuestHome } from "./guestHome";
import { COMPOSER_TEXT_OFFSET, COMPOSER_TEXT_PITCH } from "./composerMetrics";
import { animateDisclosures, applyFlip, applyMotions, motionHoldMs, motionMode, motionSeconds, reconcileChildren, SPEC } from "./motion";
import { initStarAsk } from "./starAsk";
import { initAppUpdateAsk } from "./appUpdateAsk";
import { initWebAccess } from "./webAccess";
import { initMcpConnect } from "./mcpConnect";
import { showToast } from "./notices";
import { errorText } from "./errors";
import { appUpdateNewer, appUpdatesShown, watchAppUpdate } from "./appUpdates";
import { badge, initialTile, placeInitials, rowAvatar, updateRowAvatar } from "./faces";
import { barSlot, commitTabBar, commitTopBar, tabNode } from "./bars";
import { enableLongPress } from "./longPress";
import { boardAfter, connectionChanged, createGuestGramPush, deskOffers, isReconnectingDrop, ownerWrites, parts, promptLogOffered, shareShown } from "./shellModel";
import { openShared, sharedListStale, sharedMachines, syncedSharesNow, type ShareOpen } from "./sharedWithYou";
import { webGuest } from "./platform";
import { grantKey } from "./grantKey";
import { initPromptLog, promptLogButton, promptLogChatChanged, updatePromptLog } from "./promptLog";
import type { OpenedPrompt } from "./chatJumpMine";
import { focusedKey, rovingList } from "./listNav";
import { rosterFocus } from "./rosterFocus";
import { rosterSkeleton } from "./skeleton";
import { wireTooltipWindow } from "./tooltip";
import { initAndroidBack, type AndroidBackController } from "./androidBack";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
// Calibrated @themartianapp/glass v0.1.1 bootstrap (matches owner-tuned smoked glass defaults).
initGlass(document, { bevelPx: 24, refractScale: 0, dispersion: 0 });
// Glisse iOS 26.1 directional SDF rim + interactive specular press & spring flex (0kzh/glisse, MIT).
initGlisseGlass(document);
// Tooltips hear the window's keys and presses from the start (every page that shows one is this).
wireTooltipWindow(window);

const rowsEl = $("rows");
const searchField = $("search-field");
const searchInput = $<HTMLInputElement>("search");
const connectView = $("connect");
const form = $<HTMLFormElement>("connect-form");
// The form never submits as a page would (a GET with the password in the URL): before
// initHosts takes it over, submitting does nothing.
form.addEventListener("submit", event => event.preventDefault());
const select = $("select");
const field = $<HTMLCanvasElement>("field");
// herdrup's DesktopReferenceMock.holdsStill: set by the reference captures (refshot.go).
const holdsStill = (globalThis as { herdrupHoldsStill?: boolean }).herdrupHoldsStill === true;
const liveField = new LiveGlyphField(field, select, holdsStill);
/** The line an agent types into the field: "name › folder · activity" in its status colour
 *  (herdrup HerdrApp.swift glyphFieldLine, 2143-2152). */
const fieldLines = new Map<string, FieldLine>();
function updateFieldLines(b: Board | null) {
  fieldLines.clear();
  for (const section of b?.sections ?? []) for (const row of section.rows) {
    const tone = section.key === "needsYou" || section.key === "unrecognised" ? Tone.waiting
      : section.key === "stopped" ? Tone.died : section.key === "working" ? Tone.working
      : row.status === "done" ? Tone.done : Tone.dim;
    fieldLines.set(row.id, { id: row.id, text: `${row.title} › ${row.preview}`, tone });
  }
  liveField.lines = [...fieldLines.values()];
}

let state: ConnState = { phase: "idle", message: "", machine: "", herdr: "", live: false };
let board: BoardUpdate | null = null;
let tab: "agents" | "gram" | "settings" = "agents";
let choosingHost = false;
// The host home holds a connecting row until the first list (ConnectView #377).
let hostsHold = () => false;
/** initHosts has run: the host screen works. Before, a fallback render shows startupError. */
let hostsReady = false;
let startupError: HTMLElement | null = null;
let settings: ReturnType<typeof initSettings> | null = null;
let rail: Awaited<ReturnType<typeof initSidebarRail>> | null = null;
let starAsk: ReturnType<typeof initStarAsk> | null = null;
let appUpdateAsk: ReturnType<typeof initAppUpdateAsk> | null = null;
// The capsule over the owner's agents list: a newer app first, else the star ask. The two
// share the list's room for it (the star-asking class), which this keeps.
function updateAsks(listVisible: boolean) {
  const updateShows = !!appUpdateAsk?.update(listVisible && appUpdatesShown);
  const starShows = !!starAsk?.update(listVisible && !updateShows);
  $("sidebar").classList.toggle("star-asking", updateShows || starShows);
}
// Settings was asked for from outside its tab (App updates from the update notification or the
// tray, HerdrUp account from the host home's avatar): it shows even with no machine connected,
// as neither needs one, until another tab is chosen.
let settingsAsked = false;
// The owner's tab bar and the sidebar rail choose a tab here, which also leaves that request
// (review of #167).
function selectTab(next: typeof tab) {
  if (shareShown(state) && !choosingHost) {
    if (next === "settings") guestActions.settings();
    else if (next === "gram" && guestGramOffer().offered) guestActions.gram();
    else guestActions.agents();
    return;
  }
  guestGramPush.clear();
  if (next !== "agents") cancelReconnectRestore();
  tab = next; choosingHost = false; settingsAsked = false; settingsPushed = false;
  buildTabBar(); void buildTopBar(); render();
}
// ---- Phone layout (rover, gitmoot 456087) ----
// At 700 px and narrower (style.css, "Phone layout") the window takes herdrup's iPhone
// navigation (HerdrApp.swift detailColumn, the compact TabView): one column, as the browser
// guest's page does (web/main.ts). body[data-detail] says what the detail column shows over
// the list: "page" covers the screen (an agent's page, with its own back button, or a Settings
// page, with compactBack), "bars" sits between the top bar and the tab bar (Gram, as the
// iPhone's Gram tab), and "" leaves the list.
const compactQuery = matchMedia("(max-width: 700px)");
// A Settings page chosen from the index, shown over it in the phone layout until its back.
let settingsPushed = false;
let compactBack: HTMLButtonElement | null = null;
let androidBack: AndroidBackController | null = null;
/** Sets what the phone layout's detail column shows; `back` is the Settings page's back
 *  button, shown only in the phone layout. */
function placeDetail(detail: "page" | "bars" | "", back = false) {
  document.body.dataset.detail = detail;
  const backShown = back && compactQuery.matches;
  document.body.classList.toggle("compact-back", backShown);
  if (compactBack) compactBack.hidden = !backShown;
  androidBack?.sync();
}
/** The owner's detail column, as render() leaves it and again when an agent's page closes. */
function placeOwnerDetail(showConnect: boolean) {
  if (showConnect) placeDetail("page");
  else if (tab === "agents") placeDetail(interactionVisible() ? "page" : "");
  else if (tab === "gram") placeDetail("bars");
  else placeDetail(settingsPushed ? "page" : "", settingsPushed);
}
/** The agent to open once its board is listed, with the prompt to show it at when prompt
 *  history's Open asked for one (promptLog.ts; interaction.ts selectInteraction). Also holds
 *  an open agent suspended across an automatic reconnect (`reconnect`). */
let pendingAgent: { target: AgentTarget; prompt?: OpenedPrompt; draft?: VoiceDraft; plainTerminal?: boolean; reconnect?: { staleBoard: BoardUpdate | null } } | null = null;
function cancelReconnectRestore() {
  if (pendingAgent?.reconnect) pendingAgent = null;
  if (interactionReconnecting()) closeInteraction();
}
/** A voice command's "tell" (voiceKey.ts): its words go in the opened agent's composer. */
interface VoiceDraft { text: string; send: boolean }
let selectedAgent: AgentTarget | null = null;
let activationVersion = 0;
let activationWork = Promise.resolve();
let passwordPromptAbort: AbortController | null = null;
let pageReady = false;
// Connection events retain state immediately; drawing waits for every view's dependencies.
let renderReady = false;
let guestHome: ReturnType<typeof initGuestHome> | null = null;
let hosts: ReturnType<typeof initHosts> | null = null;
let guestTab: "agents" | "gram" | "settings" = "agents";
let accountSignedIn = false;
let autoOpenShareID: string | null = null;
// The agent to open once autoOpenShareID's board comes (a folder member chosen in the guest
// home); null opens its first.
let autoOpenPaneID: string | null = null;
let sharedVersion = 0;
async function refreshShared() {
  const at = ++sharedVersion;
  const [grants, synced] = await Promise.all([Desk.sharedConnections().catch(() => []), syncedSharesNow(accountSignedIn)]);
  if (at !== sharedVersion) return;
  guestHome?.setShares(sharedMachines(grants, synced));
}
function setAccountSignedIn(next: boolean) {
  const changed = next !== accountSignedIn;
  accountSignedIn = next;
  if (changed && guestBar) void buildTopBar();
  void refreshShared();
}
// The guest home's top and tab bars as last built (render): its tab and whether its Gram tab is
// offered; null while the owner's bars show.
let guestBar: { tab: "agents" | "gram" | "settings"; gram: boolean } | null = null;
const openGuestAgent = (target: AgentTarget) => { guestTab = "agents"; void selectInteraction(target).then(render); };
const guestActions = {
  agents: () => { guestGramPush.clear(); guestTab = "agents"; settingsPushed = false; render(); },
  settings: () => { guestGramPush.clear(); closeWriter(); cancelReconnectRestore(); guestTab = "settings"; settingsPushed = false; render(); },
  // The guest's one Gram (#697): every shared agent's, with one selected or All agents.
  gram: (grant: string | null = null) => { guestGramPush.clear(); closeWriter(); cancelReconnectRestore(); selectGuestGram(grant); guestTab = "gram"; settingsPushed = false; render(); },
  hosts: () => {
    guestGramPush.clear(); closeWriter(); cancelReconnectRestore(); closeInteraction();
    if (webGuest && !accountSignedIn) {
      void Desk.sharedConnections().then(grants => {
        const next = grants[0];
        if (next) {
          autoOpenShareID = grantKey(next); autoOpenPaneID = null;
          void Desk.connectGuest(autoOpenShareID).catch(() => location.reload());
          void refreshShared();
        } else {
          location.reload();
        }
      }).catch(() => location.reload());
      return;
    }
    choosingHost = true; render();
  },
  open: (target: AgentTarget) => { guestGramPush.clear(); openGuestAgent(target); },
  switchShare: async (open: ShareOpen, paneID?: string) => {
    guestGramPush.clear(); closeWriter(); cancelReconnectRestore(); closeInteraction();
    autoOpenShareID = open.id;
    autoOpenPaneID = paneID ?? null;
    guestTab = "agents";
    await openShared(open);
    void refreshShared();
  },
};
// Disclosure rows ("Idle", "Archived") start closed, as in herdrup, but a single idle agent is
// shown until someone opens or closes the row.
const open: Record<"idle" | "archived", boolean> = { idle: false, archived: false };
let idleToggled = false;
function setOpen(key: "idle" | "archived", isOpen: boolean) {
  open[key] = isOpen;
  if (key === "idle") idleToggled = true;
}

// ---- SF Symbols (macOS) or their open substitutes, as tinted masks (symbol.ts) ----

/** Puts a symbol into `host`, replacing what was there. */
async function place(host: HTMLElement, name: string, size: number, weight: string) {
  host.replaceChildren(await symbol(name, size, weight));
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

// ---- Top bar (SectionTopBar) ----

let topBarGeneration = 0;
// The Agents sidebar's collapsible floating search bar: opened from the Search icon in #bar-actions
// (or ⌘F/Ctrl+F when focused in the sidebar / with no agent open), collapsed back into the icon
// when closed or on Esc with an empty query.
let agentSearchOpen = false;
let agentSearchButton: HTMLButtonElement | null = null;
function agentSearchAvailable(): boolean {
  if (choosingHost) return false;
  if (guestBar) return guestBar.tab === "agents";
  return !!board && tab === "agents" && !$("roster").hidden;
}
function syncAgentSearchVisibility() {
  const available = agentSearchAvailable();
  const shown = available && (agentSearchOpen || searchInput.value !== "");
  searchField.hidden = !shown;
  searchField.inert = !shown;
  $("sidebar").classList.toggle("search-open", shown);
  if (agentSearchButton) {
    agentSearchButton.setAttribute("aria-pressed", String(shown));
    agentSearchButton.setAttribute("aria-label", shown ? "Close search" : "Search agents");
    if (available) agentSearchButton.removeAttribute("aria-disabled");
    else agentSearchButton.setAttribute("aria-disabled", "true");
  }
}
function syncNeedsYou(): Promise<void> {
  const needsYou = !guestBar && !!board && agentSearchAvailable() && !agentSearchOpen && searchInput.value === ""
    ? (board.board.sections.find((s: Section) => s.key === "needsYou")?.rows ?? [])
    : [];
  const waitingRows = [...rowsEl.querySelectorAll<HTMLElement>('[data-section="needsYou"]')];
  const last = waitingRows[waitingRows.length - 1];
  return updateNeedsYou(needsYou, last ? last.offsetTop + last.offsetHeight : null);
}
function toggleAgentSearch(open?: boolean) {
  const next = open ?? !(agentSearchOpen || searchInput.value !== "");
  if (next && !agentSearchAvailable()) return;
  const hadQuery = searchInput.value !== "";
  if (!next && !agentSearchOpen && !hadQuery) return;
  const hadFocus = !next && searchField.contains(document.activeElement);
  agentSearchOpen = next;
  if (!next && hadQuery) searchInput.value = "";
  syncAgentSearchVisibility();
  if (guestBar) {
    guestHome?.setQuery(searchInput.value);
  } else {
    if (!next && hadQuery) void renderRows();
    else void syncNeedsYou();
  }
  if (next) searchInput.focus();
  else if (hadFocus && agentSearchButton && !agentSearchButton.hidden) agentSearchButton.focus();
}
// The bar's New agent button, while it shows it: built once per bar, it follows the
// connection and the board from render (markCreateButtons), as its click does.
let createButtons: HTMLButtonElement[] = [];
function markCreateButtons() {
  const enabled = !!board && state.phase === "connected";
  // aria-disabled, not disabled: still focusable, so its tooltip says what it would do.
  for (const b of createButtons) {
    if (enabled) b.removeAttribute("aria-disabled");
    else b.setAttribute("aria-disabled", "true");
  }
  syncAgentSearchVisibility();
}
function openHostsScreen() {
  guestGramPush.clear();
  closeWriter();
  cancelReconnectRestore();
  if (state.demo) { closeInteraction(); void Desk.disconnect(); }
  choosingHost = true;
  settingsAsked = false;
  render();
}

async function buildTopBar() {
  const generation = ++topBarGeneration, guestView = guestBar, selectedTab = guestView ? guestView.tab : tab;
  let titleNodes: Node[], actionNodes: HTMLElement[], creates: HTMLButtonElement[] = [];
  let searchToggle: HTMLButtonElement | null = null;
  const chooseHost = guestView ? guestActions.hosts : openHostsScreen;
  const back = await barSlot("chevron.left", guestView ? "Machines" : "Choose host", chooseHost);
  if (selectedTab === "gram") {
    // gramSidebar: "Gram" with the amber unread count, then Read all and Refresh.
    const count = barCount();
    titleNodes = [document.createTextNode("Gram"), ...(count ? [count] : [])];
    actionNodes = await barActions(() => rail?.minimize());
  } else {
    titleNodes = [document.createTextNode(selectedTab === "settings" ? "Settings" : "Agents")];
    const hide = await barSlot("sidebar.leading", "Hide sidebar", () => rail?.minimize());
    hide.classList.add("sidebar-hide-slot");
    hide.setAttribute("aria-expanded", String(!document.body.classList.contains("sidebar-minimized")));
    actionNodes = [hide];
    if (selectedTab === "agents") {
      searchToggle = await barSlot("magnifyingglass", "Search agents", () => toggleAgentSearch());
      searchToggle.setAttribute("aria-pressed", String(agentSearchOpen || searchInput.value !== ""));
      actionNodes.push(searchToggle);
    }
    // New agent creates on the machine: a web owner's needs the creation methods
    // and a terminal-scope link (shellModel.ts deskOffers, ownerWrites).
    if (!guestView && selectedTab === "agents" && ownerWrites(state)) {
      if (deskOffers("openCreation", "createAgent")) {
        const add = await barSlot("plus", "New agent", () => { if (board && state.phase === "connected") void showNewAgent({ machineID: board.machineID, session: board.session, machine: state.machine }); });
        creates.push(add);
        actionNodes.push(add);
      }
    }
  }
  // Prompt history's clock, the owner's only (it shows once the connected herdr answers).
  if (!guestView && promptLogOffered()) actionNodes.push(await promptLogButton());
  // Symbol loads can overlap another tab change. Commit one complete, current bar.
  if (generation !== topBarGeneration) return;
  createButtons = creates;
  agentSearchButton = searchToggle;
  markCreateButtons();
  // Agents and Gram carry the back to the host list (hidden for a signed-out browser guest who has no host list).
  const showBack = selectedTab !== "settings" && !(guestView && webGuest && !accountSignedIn);
  commitTopBar(showBack, back, titleNodes, actionNodes);
}

// ---- Tab bar ----

// Gram's unread count, as the last snapshot reported it (gram.ts barChanged).
let gramUnread = 0;
// Whether a newer Herdrup is out (appUpdates.ts): to install, or to download.
let appUpdateWaiting = false;
watchAppUpdate(s => { appUpdateWaiting = appUpdateNewer(s); setTabBadge(); });
// The unread badges' fill: native's Color(uiColor: .systemRed) in its dark scheme. It is a
// system colour, not a herdrup design token, so it is set here (owner, 2026-11-03: red, as native).
document.documentElement.style.setProperty("--system-red", "#ff453a");
let lastGramUnread = 0;
let lastAppUpdateWaiting = false;
function animateBadgeChange(badge: HTMLElement, kind: "pop" | "pulse") {
  const mode = motionMode();
  if (mode === "still") return;
  if (mode === "reduced") {
    if (kind === "pop") badge.animate?.([{ opacity: 0 }, { opacity: 1 }], { duration: SPEC.fade.duration, easing: "ease-out" });
    return;
  }
  if (kind === "pop") {
    badge.animate?.(
      [{ transform: "scale(0.5)", opacity: 0 }, { transform: "scale(1.12)", opacity: 1, offset: 0.65 }, { transform: "scale(1)", opacity: 1 }],
      { duration: Math.round((motionSeconds("pill") || 0.3) * 1000 * 0.7), easing: "ease-out" },
    );
  } else {
    badge.animate?.(
      [{ transform: "scale(1)" }, { transform: "scale(1.18)", offset: 0.45 }, { transform: "scale(1)" }],
      { duration: 220, easing: "ease-out" },
    );
  }
}
/** sidebarTabItem's tabBadge (HerdrApp.swift 2871-2881): the count on the Gram icon's
 *  top-trailing corner, "99+" past 99, hidden at zero; white on system red. */
function setTabBadge() {
  const unread = guestBar ? guestGramOffer().badge : gramUnread;
  const badge = document.querySelector<HTMLElement>('#tabbar .tab-badge[data-tab="gram"]');
  if (badge) {
    badge.hidden = unread === 0;
    badge.textContent = unread > 99 ? "99+" : String(unread);
    badge.closest(".tab")?.setAttribute("aria-label", unread ? `Gram, ${unread} unread` : "Gram");
    if (unread > 0) {
      if (lastGramUnread === 0) animateBadgeChange(badge, "pop");
      else if (unread > lastGramUnread) animateBadgeChange(badge, "pulse");
    }
  }
  lastGramUnread = unread;
  // The same badge on Settings while a newer Herdrup waits (Settings' suggestion of it).
  const settings = document.querySelector<HTMLElement>('#tabbar .tab-badge[data-tab="settings"]');
  if (settings) {
    // Text only while shown: a hidden "1" still joined the tab's text ("Settings1").
    settings.hidden = !appUpdateWaiting; settings.textContent = appUpdateWaiting ? "1" : "";
    settings.closest(".tab")?.setAttribute("aria-label", appUpdateWaiting ? "Settings, update available" : "Settings");
    if (appUpdateWaiting && !lastAppUpdateWaiting) animateBadgeChange(settings, "pop");
  }
  lastAppUpdateWaiting = appUpdateWaiting;
}
/** The tabs, each an icon over its label (bars.ts tabNode): built and committed at once. */
let ownerGramHidden = false;
function buildTabBar() {
  const guestView = guestBar, selectedTab = guestView ? guestView.tab : tab;
  // A guest's TabView: Agents, Gram while a shared agent shares it (#697), and Settings.
  // An ordinary herdr host has no Gram, so hide the Gram tab there too.
  const showGramTab = guestView ? guestView.gram : !ownerGramHidden;
  const items: Array<[typeof tab, string]> = [["agents", "Agents"], ...(showGramTab ? [["gram", "Gram"] as [typeof tab, string]] : []), ["settings", "Settings"]];
  const nodes = items.map(([key, label]) =>
    // The guest's Settings is its own page, without the app update.
    tabNode(key, label, key === selectedTab, key === "gram" || key === "settings" && !guestView && appUpdatesShown, () => {
      if (guestView) {
        if (key === "settings") guestActions.settings(); else if (key === "gram") guestActions.gram(); else guestActions.agents();
        return;
      }
      selectTab(key);
    }));
  commitTabBar(nodes, items.findIndex(([key]) => key === selectedTab));
  setTabBadge();
}

// ---- Rows ----

const px = (name: string) => parseFloat(cssVar(name));

function refreshRowSelection() {
  const inScope = selectedAgent && board && selectedAgent.machineID === board.machineID &&
    selectedAgent.session === (board.session === "default" ? "" : board.session);
  for (const row of rowsEl.querySelectorAll<HTMLElement>(".row")) {
    const selected = !!inScope && row.dataset.id === selectedAgent!.paneID;
    row.classList.toggle("selected", selected);
    row.setAttribute("aria-current", String(selected));
    let surface = row.querySelector<HTMLElement>(":scope > .row-selection");
    if (selected && !surface) {
      surface = el("div", "row-selection");
      surface.setAttribute("aria-hidden", "true");
      row.prepend(surface);
      paintShape(surface, {
        radius: parseFloat(getComputedStyle(row).getPropertyValue("--radius-selection")),
        fill: "var(--color-surface-raised)",
      });
    }
    if (surface) surface.hidden = !selected;
  }
}

function backgroundMark(count: number, label: string, textClass: string, existing?: HTMLElement | null): HTMLElement {
  return renderBackgroundMark(el, count, label, textClass, existing);
}

function rowBackgroundMark(r: Row, existing?: HTMLElement | null): HTMLElement | null {
  const n = r.backgroundWork ?? backgroundWorkTotal(r.backgroundWorkBreakdown);
  if (n <= 0 || r.badge === "working") return null;
  return backgroundMark(n, backgroundWorkLabel(n, r.backgroundWorkBreakdown), "t-row-age", existing);
}

function agentRow(r: Row, separator: boolean, starEl: HTMLElement | null, existing?: HTMLElement): HTMLElement {
  const row = existing ?? el("div", "row");
  row.classList.toggle("waiting", r.badge === "waiting");
  row.classList.toggle("no-sep", !separator);
  row.classList.toggle("indented", !!r.folderID);
  const age = rowAge(r, Date.now());
  if (existing) {
    const avatar = existing.querySelector<HTMLElement>(":scope > .avatar");
    if (avatar) {
      if (updateRowAvatar(avatar, r)) {
        const nextBadge = avatar.querySelector<HTMLElement>(":scope > .badge");
        if (nextBadge) animateBadgeChange(nextBadge, "pop");
      }
    } else {
      existing.prepend(rowAvatar(r));
    }
    const text = existing.querySelector<HTMLElement>(":scope > .text");
    const line1 = text?.querySelector<HTMLElement>(":scope > .line1");
    if (line1) {
      const name = line1.querySelector<HTMLElement>(":scope > .name") ?? el("span", "name t-row-name");
      if (name.textContent !== r.title) name.textContent = r.title;
      const bg = rowBackgroundMark(r, line1.querySelector<HTMLElement>(":scope > .bg-mark"));
      const spacer = line1.querySelector<HTMLElement>(":scope > .spacer") ?? el("span", "spacer");
      const chev = line1.querySelector<HTMLElement>(":scope > .chev") ?? (() => {
        const c = el("span", "chev");
        c.setAttribute("aria-hidden", "true");
        c.append(symbolNow("chevron.right", 12, "semibold"));
        return c;
      })();
      const chevSym = chev.firstElementChild?.firstElementChild;
      if (!chev.firstElementChild || (chevSym instanceof HTMLElement && chevSym.dataset.symbolMissing === "true")) {
        chev.replaceChildren(symbolNow("chevron.right", 12, "semibold"));
      }
      reconcileChildren(line1, [name, ...(starEl ? [starEl] : []), ...rowMarkers(r), ...(bg ? [bg] : []), spacer, ...(age ? [age] : []), chev]);
    }
    const preview = text?.querySelector<HTMLElement>(":scope > .preview");
    if (preview && preview.textContent !== r.preview) preview.textContent = r.preview;
    if (text) {
      const nextAccount = accountLine(r);
      const prevAccount = text.querySelector<HTMLElement>(":scope > .account");
      if (!nextAccount) {
        prevAccount?.remove();
      } else if (!prevAccount) {
        text.append(nextAccount);
      } else if (prevAccount.textContent !== nextAccount.textContent || prevAccount.className !== nextAccount.className) {
        prevAccount.replaceWith(nextAccount);
      }
    }
    return row;
  }
  row.dataset.id = r.id;
  row.id = `roster-row-${r.id}`;
  row.tabIndex = 0;
  row.setAttribute("role", "button");
  const openDetail = () => {
    if (!board) return;
    void selectInteraction({ machineID: board.machineID, session: board.session === "default" ? "" : board.session, paneID: r.id }).then(render);
    select.hidden = true;
  };
  row.addEventListener("click", openDetail);
  row.addEventListener("keydown", e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openDetail(); } });
  const text = el("div", "text");
  const line1 = el("div", "line1");
  const chev = el("span", "chev");
  chev.setAttribute("aria-hidden", "true");
  chev.append(symbolNow("chevron.right", 12, "semibold"));
  line1.append(el("span", "name t-row-name", r.title));
  if (starEl) line1.append(starEl);
  const bg = rowBackgroundMark(r);
  line1.append(...rowMarkers(r), ...(bg ? [bg] : []), el("span", "spacer"), ...(age ? [age] : []), chev);
  agentMenu(row, r);
  text.append(line1, el("div", "preview t-row-preview", r.preview));
  const account = accountLine(r);
  if (account) text.append(account);
  row.append(rowAvatar(r), text);
  return row;
}

// A group's disclosure (Radix Collapsible trigger): a button that says whether the group shows
// (aria-expanded) and names its rows (aria-controls, renderRows). Its chevron turns a quarter.
async function disclosure(key: "idle" | "archived", title: string, count: number, backgroundCount = 0): Promise<HTMLElement> {
  const d = el("button", "disclosure");
  d.type = "button";
  d.id = `roster-disclosure-${key}`;
  d.dataset.disclosure = key;
  d.setAttribute("aria-expanded", String(open[key]));
  const chev = el("span", "chev");
  chev.setAttribute("aria-hidden", "true");
  chev.append(await symbol("chevron.right", 12, "semibold"));
  const bg = key === "idle" && backgroundCount > 0
    ? backgroundMark(backgroundCount, `${backgroundCount} with background work`, "t-disclosure-count")
    : null;
  d.append(
    el("span", "title t-disclosure-title", title),
    el("span", "spacer"),
    ...(bg ? [bg] : []),
    el("span", "count t-disclosure-count", String(count)),
    chev,
  );
  d.addEventListener("click", () => {
    const nextOpen = !open[key];
    const leaving = nextOpen ? [] : collectDisclosureRows(key);
    setOpen(key, nextOpen);
    disclosureMotion = { key, open: nextOpen, at: performance.now(), leaving };
    void renderRows();
  });
  return d;
}
let disclosureMotion: { key: "idle" | "archived"; open: boolean; at: number; leaving: HTMLElement[] } | null = null;
function collectDisclosureRows(key: "idle" | "archived"): HTMLElement[] {
  const trigger = rowsEl.querySelector<HTMLElement>(`.disclosure[data-disclosure="${key}"]`);
  if (!trigger) return [];
  const rows: HTMLElement[] = [];
  for (let n = trigger.nextElementSibling; n instanceof HTMLElement; n = n.nextElementSibling) {
    if (n.classList.contains("disclosure")) break;
    if (key === "idle" && !n.classList.contains("row")) break;
    if (key === "archived" && !n.classList.contains("archived")) break;
    rows.push(n);
  }
  return rows;
}

/** An open disclosure or folder names the rows it shows (aria-controls): the entries after it,
 *  up to the next disclosure or the next folder's rows. */
function linkControls(nodes: HTMLElement[]) {
  nodes.forEach((node, i) => {
    if (node.getAttribute("aria-expanded") !== "true") {
      node.removeAttribute("aria-controls");
      return;
    }
    const folder = node.dataset.folder, ids: string[] = [];
    for (const next of nodes.slice(i + 1)) {
      if (!next.id || (folder ? next.dataset.folderId !== folder : next.classList.contains("disclosure"))) break;
      ids.push(next.id);
    }
    if (ids.length) node.setAttribute("aria-controls", ids.join(" "));
    else node.removeAttribute("aria-controls");
  });
}

// The roster's rows take arrow keys (listNav.ts): one row in the Tab order.
const rosterNav = rovingList(rowsEl, ".row[role=button], .disclosure");
// A dialog opened from a pane's row gives the focus back by pane ID (terminals.ts Manage
// terminal); each redraw that wins commits it (rosterFocus.ts).
const paneFocus = rosterFocus({
  newest: () => rowsGeneration,
  row: (paneID) => rowsEl.querySelector<HTMLElement>(`.row[data-id="${CSS.escape(paneID)}"]`),
  tabStop: rosterNav.tabStop,
  search: () => !searchField.hidden ? searchInput : (agentSearchButton && !agentSearchButton.hidden && agentSearchAvailable() ? agentSearchButton : null),
  viewport: $("roster"),
});

async function archivedCard(r: Row): Promise<HTMLElement> {
  const c = el("div", "archived");
  c.dataset.id = r.id;
  c.id = `roster-archived-${r.id}`;
  paintShape(c, {
    radius: px("--radius-card"),
    fill: "var(--color-surface)",
    stroke: "var(--color-hairline)",
    strokeWidth: px("--size-hairline"),
  });
  const pic = el("div", "pic");
  pic.append(avatarFace(r.avatar, () => initialTile(r)), await symbol("archivebox.fill", 15, "semibold"));
  const lines = el("div", "lines");
  lines.append(el("span", "title t-card-title", r.title), el("span", "note t-card-subtitle", r.archivedNote ?? "archived"));
  c.append(pic, lines);
  return c;
}

/** The roster in herdrup's order (rosterEntries, App/HerdrApp.swift
 * agentRosterRows): live groups with their folders, then the "Idle" and
 * "Archived" disclosure rows. While searching, every matching agent shows in
 * that order, Idle's included, archived agents are left out, and nothing
 * found says so. */
async function renderRows() {
  if (!renderReady) return;
  const generation = ++rowsGeneration;
  type PreparedItem =
    | { kind: "node"; node: HTMLElement }
    | { kind: "folder"; folder: Folder; chevIcon: HTMLElement; scope: FolderScope }
    | { kind: "agent"; row: Row; section: string; starEl: HTMLElement | null };
  const prepared: PreparedItem[] = [];
  if (!board) {
    if (state.phase === "connecting") {
      prepared.push({ kind: "node", node: rosterSkeleton() });
    } else {
      // A connection that failed before its first list (a web owner's machine just opened) says why.
      prepared.push({ kind: "node", node: el("p", "empty-line t-empty", state.phase === "error" ? (state.message ? `not connected: ${state.message}` : "not connected") : "no machine") });
    }
  } else {
    updateFieldLines(board.board);
    const scope = { machineID: board.machineID, session: board.session };
    const query = searchInput.value;
    const b = board.board;
    // A search lays the list out again in Go (Desk.searchBoard): the
    // matching agents, every folder open (herdrup rosterLayout).
    const shown: Board | null = query === "" ? b : await Desk.searchBoard(query);
    if (generation !== rowsGeneration) return;
    const emptyLine = rosterEmptyLine(b, shown, query !== "");
    if (emptyLine !== null) {
      prepared.push({ kind: "node", node: el("p", "empty-line t-empty", emptyLine) });
    } else if (shown) {
      for (const e of rosterEntries(shown, open, query !== "")) {
        switch (e.kind) {
          case "agent": {
            const starEl = e.row.starred ? await star(folderDeps) : null;
            if (generation !== rowsGeneration) return;
            prepared.push({ kind: "agent", row: e.row, section: e.section, starEl });
            break;
          }
          case "folder": {
            const chevIcon = await symbol("chevron.right", 12, "semibold");
            if (generation !== rowsGeneration) return;
            prepared.push({ kind: "folder", folder: e.folder, chevIcon, scope });
            break;
          }
          case "disclosure":
            prepared.push({ kind: "node", node: await disclosure(e.key, e.title, e.count, e.backgroundCount) });
            if (generation !== rowsGeneration) return;
            break;
          case "archived":
            prepared.push({ kind: "node", node: await archivedCard(e.row) });
            if (generation !== rowsGeneration) return;
            break;
        }
      }
    }
    let hasTerminalRows = false;
    try {
      const terminals = await terminalRows(scope, query, symbol, renderRows, paneFocus.request);
      if (terminals) {
        hasTerminalRows = true;
        prepared.push({ kind: "node", node: terminals });
      }
    } catch (error) {
      prepared.push({ kind: "node", node: el("p", "empty-line t-empty", `Terminals: ${errorText(error)}`) });
    }
    if (emptyLine === "no agents" && !hasTerminalRows && state.phase === "connected" && ownerWrites(state)) {
      const createTerminal = emptyRosterNewTerminal(scope, () => {
        if (board && state.phase === "connected") {
          const currentScope = { machineID: board.machineID, session: board.session };
          void showNewTerminal(currentScope, async () => { await refreshTerminals(currentScope, { force: true }); });
        }
      });
      if (createTerminal) prepared.push({ kind: "node", node: createTerminal });
    }
  }
  if (generation !== rowsGeneration) return; // a newer render won
  // Before this redraw replaces any of the roster: a focus the user moved stays theirs.
  paneFocus.replacing();
  // All async work is resolved; capture live rows/positions and patch + reconcile in one
  // synchronous commit so a superseded render can never overwrite attached roster DOM.
  const existingRows = new Map<string, HTMLElement>();
  const existingFolders = new Map<string, HTMLElement>();
  const beforeTops = new Map<string, number>();
  const fromSkeleton = [...rowsEl.children].some((n) => n.classList.contains("sk-region"));
  const captureFlip = motionMode() === "full" && !fromSkeleton && !folderMotion && !disclosureMotion;
  for (const child of rowsEl.children) {
    if (!(child instanceof HTMLElement) || !child.classList.contains("row")) continue;
    if (child.classList.contains("folder")) {
      if (child.dataset.rowKey) existingFolders.set(child.dataset.rowKey, child);
    } else if (child.dataset.id) {
      existingRows.set(child.dataset.id, child);
      if (captureFlip) beforeTops.set(child.dataset.id, child.getBoundingClientRect().top);
    }
  }
  const nodes: HTMLElement[] = prepared.map((item) => {
    if (item.kind === "node") return item.node;
    if (item.kind === "folder") {
      // Reused only for the same board and folder: another board's row is built anew.
      const existing = existingFolders.get(folderRowKey(item.scope, item.folder.id));
      return existing
        ? patchFolderRow(existing, item.folder, folderDeps, item.chevIcon)
        : buildFolderRow(item.folder, item.scope, folderDeps, item.chevIcon);
    }
    const row = agentRow(item.row, true, item.starEl, existingRows.get(item.row.id));
    // The needs-you pill watches the waiting rows (sessions.ts).
    row.dataset.section = item.section;
    if (item.row.folderID) row.dataset.folderId = item.row.folderID;
    else delete row.dataset.folderId;
    return row;
  });
  // herdrup shows the loading rows or the error in place of the whole list, search
  // field included (App/HerdrApp.swift: `loading && agents.isEmpty`).
  syncAgentSearchVisibility();
  linkControls(nodes);
  // The focused row is drawn again: its replacement takes the focus back.
  const focused = focusedKey(rowsEl, (n) => n.id ? `#${CSS.escape(n.id)}` : n.dataset.id ? `.row[data-id="${CSS.escape(n.dataset.id)}"]` : undefined);
  reconcileChildren(rowsEl, nodes);
  const toLive = nodes.length > 0 && !nodes[0]!.classList.contains("sk-region");
  if (fromSkeleton && toLive && motionMode() !== "still") {
    rowsEl.animate?.([{ opacity: 0 }, { opacity: 1 }], { duration: SPEC.fade.duration, easing: "ease-out" });
  }
  refreshRowSelection();
  if (beforeTops.size > 0 && !folderMotion && !disclosureMotion) {
    applyFlip(rowsEl.querySelectorAll<HTMLElement>(".row[data-id]:not(.folder)"), beforeTops, (n) => n.dataset.id);
  }
  const refocus = focused ? rowsEl.querySelector<HTMLElement>(focused) : null;
  refocus?.focus({ preventScroll: true });
  // This redraw won: what it drew is the roster, which gives the focus a dialog asked for.
  rosterNav.settle(refocus);
  paneFocus.commit(generation);
  applyFolderMotion();
  turnDisclosure();
  renderSessionPills();
  await Promise.all([placeInitials(rowsEl), syncNeedsYou()]);
  if (generation !== rowsGeneration) return;
  drawn = true;
  revealPendingAgent();
}
let rowsGeneration = 0;
let drawn = false;

// A folder's picture shows its first members' avatars without the status
// badge (herdrup AgentFolderPicture).
const folderDeps: FolderDeps = { el, symbol, picture: (r) => avatarFace(r.avatar, () => initialTile(r)), toggled: folderToggled };

// A folder opening or closing (motion spec §2, herdr-round5 motion-spec-send-folders.md). The
// state is saved at the click (folders.ts); this draws the change once the board shows it.
let folderMotion: { id: string; open: boolean; at: number; leaving: HTMLElement[] } | null = null;
function folderToggled(id: string, isOpen: boolean) {
  // Closing: the members drawn now are what collapses away.
  const leaving = isOpen ? [] : [...rowsEl.querySelectorAll<HTMLElement>(".row[data-folder-id]")].filter((r) => r.dataset.folderId === id);
  folderMotion = { id, open: isOpen, at: performance.now(), leaving };
}
// A disclosure just pressed: its redrawn chevron turns from where the old one stood,
// and its rows open/close smoothly inside a clipping box (matching folder motion).
function turnDisclosure() {
  const m = disclosureMotion;
  if (!m) return;
  disclosureMotion = null;
  if (performance.now() - m.at > 3000) return;
  const trigger = rowsEl.querySelector<HTMLElement>(`.disclosure[data-disclosure="${m.key}"]`);
  const chev = trigger?.querySelector<HTMLElement>(".chev");
  if (!trigger || !chev) return;
  const mode = motionMode();
  if (mode === "still") return;
  if (mode === "full") {
    const [from, to] = m.open ? [0, 90] : [90, 0];
    chev.animate?.([{ transform: `rotate(${from}deg)` }, { transform: `rotate(${to}deg)` }], { duration: SPEC.chevron.duration, easing: SPEC.chevron.ease });
  }
  const clip = (rows: HTMLElement[]) => {
    const box = el("div", "folder-motion");
    trigger.after(box); box.append(...rows);
    return { box, height: box.getBoundingClientRect().height };
  };
  if (m.open) {
    const members = collectDisclosureRows(m.key);
    if (!members.length) return;
    if (mode === "reduced") {
      for (const r of members) r.animate?.([{ opacity: 0 }, { opacity: 1 }], { duration: SPEC.fade.duration });
      return;
    }
    const o = SPEC.folderOpen, { box, height } = clip(members);
    const motions: Animation[] = [];
    const boxAnim = box.animate?.([{ height: "0px" }, { height: `${height}px` }], { duration: o.duration, easing: o.ease });
    if (boxAnim) motions.push(boxAnim);
    members.forEach((r, i) => {
      const a = r.animate?.(
        [{ opacity: 0, transform: `translateY(-${o.rise}px)` }, { opacity: 1, transform: "none" }],
        { duration: o.duration, easing: o.ease, delay: Math.min(i, o.staggered - 1) * o.stagger, fill: "backwards" },
      );
      if (a) motions.push(a);
    });
    const unwrap = () => { if (box.isConnected) box.replaceWith(...box.childNodes); };
    if (motions.length) void Promise.all(motions.map((a) => a.finished)).then(unwrap, unwrap);
    else unwrap();
  } else {
    if (mode === "reduced" || !m.leaving.length) return;
    for (const r of m.leaving) { for (const k of Object.keys(r.dataset)) delete r.dataset[k]; r.classList.remove("selected"); }
    const c = SPEC.folderClose, { box, height } = clip(m.leaving);
    box.inert = true; box.setAttribute("aria-hidden", "true");
    const remove = () => box.remove();
    const anim = box.animate?.([{ height: `${height}px`, opacity: 1 }, { height: "0px", opacity: 0 }], { duration: c.duration, easing: c.ease, fill: "forwards" });
    if (anim) void anim.finished.then(remove, remove);
    else remove();
  }
}
function applyFolderMotion() {
  const m = folderMotion;
  if (!m) return;
  if (performance.now() - m.at > 3000) { folderMotion = null; return; }
  const row = [...rowsEl.querySelectorAll<HTMLElement>(".row.folder")].find((r) => r.dataset.folder === m.id);
  const chev = row?.querySelector<HTMLElement>(".chev");
  if (!row || !chev || chev.classList.contains("open") !== m.open) return; // not drawn yet
  folderMotion = null;
  const mode = motionMode();
  if (mode === "still") return;
  if (mode === "full") {
    const [from, to] = m.open ? [0, 90] : [90, 0];
    chev.animate([{ transform: `rotate(${from}deg)` }, { transform: `rotate(${to}deg)` }], { duration: SPEC.chevron.duration, easing: SPEC.chevron.ease });
  }
  // The rows move inside a clipping box whose height animates, so the rows under the folder
  // ride the change; the box unwraps (open) or leaves (close) when it lands.
  const clip = (rows: HTMLElement[]) => {
    const box = el("div", "folder-motion");
    row.after(box); box.append(...rows);
    return { box, height: box.getBoundingClientRect().height };
  };
  if (m.open) {
    const members: HTMLElement[] = [];
    for (let n = row.nextElementSibling; n instanceof HTMLElement && n.dataset.folderId === m.id; n = n.nextElementSibling) members.push(n);
    if (!members.length) return;
    if (mode === "reduced") {
      for (const r of members) r.animate([{ opacity: 0 }, { opacity: 1 }], { duration: SPEC.fade.duration });
      return;
    }
    const o = SPEC.folderOpen, { box, height } = clip(members);
    const motions = [box.animate([{ height: "0px" }, { height: `${height}px` }], { duration: o.duration, easing: o.ease })];
    members.forEach((r, i) => motions.push(r.animate(
      [{ opacity: 0, transform: `translateY(-${o.rise}px)` }, { opacity: 1, transform: "none" }],
      { duration: o.duration, easing: o.ease, delay: Math.min(i, o.staggered - 1) * o.stagger, fill: "backwards" })));
    const unwrap = () => { if (box.isConnected) box.replaceWith(...box.childNodes); };
    void Promise.all(motions.map((a) => a.finished)).then(unwrap, unwrap);
  } else {
    if (mode === "reduced" || !m.leaving.length) return;
    // The rows drawn before the close, now detached: inert copies that count as no row
    // (selection, needs-you, folder lookups).
    for (const r of m.leaving) { for (const key of Object.keys(r.dataset)) delete r.dataset[key]; r.classList.remove("selected"); }
    const c = SPEC.folderClose, { box, height } = clip(m.leaving);
    box.inert = true; box.setAttribute("aria-hidden", "true");
    const remove = () => box.remove();
    box.animate([{ height: `${height}px`, opacity: 1 }, { height: "0px", opacity: 0 }], { duration: c.duration, easing: c.ease, fill: "forwards" }).finished.then(remove, remove);
  }
}

// ---- Detail column ----

function cssVar(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

function drawField() {
  // The field pins the canvas's inline size; clear it so .field's inset:0 box (the detail
  // column now, e.g. after the rail opens) is measured.
  field.style.width = field.style.height = "";
  const r = field.getBoundingClientRect();
  liveField.resize({
    widthPt: r.width,
    heightPt: r.height,
    scale: devicePixelRatio,
    font: cssVar("--font-machine"),
    labelFont: getComputedStyle(select).font,
  });
}

onTextSizeChanged(() => {
  void placeInitials(document);
  if (!field.hidden) drawField();
});

// Neutral offline demo mode banner: shown whenever ConnState.demo is true so
// reviewers and users always know the workspace holds sample data only.
const demoBanner = el("div", "demo-banner");
demoBanner.setAttribute("role", "status");
demoBanner.hidden = true;
const demoBannerLabel = el("span", "demo-banner-label", "Demo mode · sample data only");
const demoBannerExit = el("button", "demo-banner-exit button-plain", "Exit demo");
demoBannerExit.type = "button";
demoBannerExit.onclick = openHostsScreen;
demoBanner.append(demoBannerLabel, demoBannerExit);
document.querySelector(".topbar")?.append(demoBanner);

// The first render places the window without motion; later swaps push (render below).
let renderedOnce = false, pushTimer = 0;
function render() {
  if (!renderReady) return;
  markCreateButtons();
  updatePromptLog(state, board);
  const showConnect = !(settingsAsked && tab === "settings") && (choosingHost || hostsHold() || (!state.guest && !board && state.phase !== "connecting" && state.phase !== "connected"));
  demoBanner.hidden = !state.demo || showConnect;
  $("sidebar").classList.toggle("demo-open", !demoBanner.hidden);
  const guestVisible = shareShown(state) && !showConnect;
  // The guest's Gram is every shared agent's (#697); its tab shows while one shares Gram.
  setGuestGram(guestVisible);
  const gramOffered = guestVisible && guestGramOffer().offered;
  if (guestVisible && gramOffered) guestGramPush.revealIfReady();
  if (guestTab === "gram" && !gramOffered) guestTab = "agents";
  document.body.classList.toggle("guest-mode", guestVisible);
  // The owner's top and tab bars frame the guest home too; rebuild them as it changes.
  const nextBar = guestVisible ? { tab: guestTab, gram: gramOffered } : null;
  if (nextBar?.tab !== guestBar?.tab || nextBar?.gram !== guestBar?.gram) {
    guestBar = nextBar;
    void buildTopBar();
    buildTabBar();
  }
  guestHome?.update(state, board, guestTab === "gram" ? "agents" : guestTab, guestVisible && guestTab !== "gram", interactionVisible() ? selectedAgent?.paneID ?? null : null);
  if (guestVisible) {
    connectView.hidden = true; document.body.classList.remove("host-home-visible");
    rail?.update(guestTab, board?.board ?? null, true);
    field.hidden = true; select.hidden = guestTab !== "agents" || interactionVisible();
    $("roster").hidden = true;
    syncAgentSearchVisibility();
    updateAsks(false);
    // The app's own Settings, with the share's card and page in place of the machine's.
    const share = guestTab === "settings" && guestHome ? guestHome.shareSettings(state.guest!, (!webGuest || accountSignedIn) ? guestActions.hosts : undefined) : null;
    settings?.show(guestTab === "settings", state, board, share);
    showGram(guestTab === "gram");
    showInteraction(guestTab === "agents");
    // Settings as the owner's (a page over its index, with back, on a phone); Gram sits
    // between the bars as the owner's does; the shared agent's page covers them.
    if (guestTab === "settings") placeDetail(settingsPushed ? "page" : "", settingsPushed);
    else placeDetail(guestTab === "gram" ? "bars" : interactionVisible() ? "page" : "");
    revealPendingAgent();
    return;
  }
  const nextOwnerGramHidden = !!state.ordinaryHerdr;
  if (nextOwnerGramHidden !== ownerGramHidden) {
    ownerGramHidden = nextOwnerGramHidden;
    if (ownerGramHidden && tab === "gram") { selectTab("agents"); return; }
    buildTabBar();
  }
  const showsGram = tab === "gram" && !showConnect && !ownerGramHidden;
  const showsSettings = tab === "settings" && !showConnect;
  connectView.hidden = !showConnect;
  // HerdrApp.swift 229-233, 637: opening a machine pushes in from the trailing edge;
  // returning to the host list slides back from the leading edge (popping).
  if (document.body.classList.contains("host-home-visible") !== showConnect && renderedOnce) {
    document.body.classList.remove("pushing", "popping");
    document.body.classList.add(showConnect ? "popping" : "pushing");
    clearTimeout(pushTimer);
    pushTimer = window.setTimeout(() => document.body.classList.remove("pushing", "popping"), motionHoldMs("home"));
  }
  renderedOnce = true;
  document.body.classList.toggle("host-home-visible", showConnect);
  rail?.update(tab, board?.board ?? null, !showConnect);
  const fieldWasHidden = field.hidden;
  field.hidden = showConnect || showsGram || showsSettings;
  if (fieldWasHidden && !field.hidden) drawField();
  liveField.wake();
  select.hidden = showConnect || showsGram || showsSettings || interactionVisible();
  showInteraction(!showConnect && !showsGram && !showsSettings);
  $("roster").hidden = showConnect || showsGram || showsSettings;
  syncAgentSearchVisibility();
  updateAsks(!$("roster").hidden);
  showGram(showsGram);
  settings?.show(showsSettings, state, board);
  void renderRows();
  placeOwnerDetail(showConnect);
}

// ---- Wiring ----


const applyAgentSearchInput = () => {
  syncAgentSearchVisibility();
  if (guestBar) guestHome?.setQuery(searchInput.value);
  else void renderRows();
};
searchInput.addEventListener("input", applyAgentSearchInput);
wireSearch(searchField, searchInput, "Search agents", applyAgentSearchInput, () => toggleAgentSearch(false));


// The shared agent page's Gram button: the guest's Gram with that agent selected (#697).
window.addEventListener("guest-gram", event => {
  // A web owner's agent page (its link is share-shaped) opens the owner's Gram.
  if (!shareShown(state)) { closeWriter(); selectTab("gram"); return; }
  guestActions.gram((event as CustomEvent<string | null>).detail ?? null);
});

// Photos that failed are asked for again once the connection is back up (avatars.ts).
trackPhotoConnections(events);
// Android: a removed machine or share whose alerts could not be turned off (app/desk_push.go).
events.pushStillRegistered.on(({ label }) => {
 showToast({ title: `${label} may still send alerts here`, detail: "It was removed, but could not be reached to turn its alerts off.", tone: "waiting", duration: null });
});
events.stateChanged.on((s) => {
  // A web owner's link admitted under another scope: the bar's create buttons follow it.
  const writesChanged = ownerWrites(s) !== ownerWrites(state);
  // Another connection (a share, or a web owner's machine switched): its own tab, and the last
  // connection's agents must not show as this one's until its first list (boardAfter).
  const changedConnection = connectionChanged(state, s);
  const reconnectingDrop = s.phase !== "connected" && isReconnectingDrop(state, s);
  if (changedConnection) guestTab = "agents";
  if (changedConnection || s.machine !== state.machine || s.phase !== "connected") endAgentActionScope();
  const staleShares = sharedListStale(state, s);
  const prevBoard = board;
  board = boardAfter(state, s, board);
  state = s;
  if (writesChanged) void buildTopBar();
  if (s.phase !== "connected") {
    closeWriter();
    if (reconnectingDrop && (interactionShowing() || interactionReconnecting())) {
      const kept = suspendInteractionForReconnect();
      if (kept && !pendingAgent?.reconnect) {
        pendingAgent = { target: kept.target, plainTerminal: kept.plainTerminal, reconnect: { staleBoard: prevBoard } };
      }
    } else {
      if (pendingAgent?.reconnect) pendingAgent = null;
      closeInteraction();
      discardKeptPages();
    }
  }
  if (s.phase === "idle") board = null;
  if (staleShares) void refreshShared();
  render();
});
/** The ONE way a board becomes the shell's: the board events, the startup snapshot and a folder's
 *  reply all come through here, so the agent page (its Inbox row's line) sees every one. */
function adoptBoard(b: BoardUpdate | null) {
  if (!b) { board = null; return; }
  if (board && (board.machineID !== b.machineID || board.session !== b.session)) endAgentActionScope();
  const nextSession = b.session === "default" ? "" : b.session;
  if (pendingAgent?.reconnect && (b.machineID !== pendingAgent.target.machineID || nextSession !== pendingAgent.target.session)) {
    cancelReconnectRestore();
  }
  boardShown(b.session);
  board = b;
  if (!idleToggled) {
    const holdsOpenAgent = inIdle(selectedAgent, b);
    open.idle = oneIdleAgent(b.board) || (open.idle && holdsOpenAgent);
    // Showing the open agent counts as chosen, like opening it from here: it never closes over it.
    if (open.idle && holdsOpenAgent) idleToggled = true;
  }
  expireSwitchToast();
  interactionBoard(b);
  const scope = { machineID: b.machineID, session: nextSession };
  void refreshTerminals(scope).then(list => { if (list) restorePlainTerminal(scope, list); });
}
/** Whether `target` is one of the agents the board has in its Idle section. */
function inIdle(target: typeof selectedAgent, b: BoardUpdate): boolean {
  return !!target && target.machineID === b.machineID && target.session === (b.session === "default" ? "" : b.session)
    && b.board.sections.some(s => s.key === "idle" && s.rows.some(r => r.id === target.paneID));
}
/** A plain terminal suspended by a dropped connection opens again on the first terminal list asked
 *  for with a board after the connection returned. Not on a list change: the list can be the same. */
function restorePlainTerminal(scope: { machineID: string; session: string }, list: TerminalCacheSnapshot) {
  const pending = pendingAgent;
  if (!pending?.reconnect || !pending.plainTerminal || !list.loaded || list.error || state.phase !== "connected" || choosingHost) return;
  if ((shareShown(state) ? guestTab : tab) !== "agents") return;
  const target = pending.target;
  if (scope.machineID !== target.machineID || scope.session !== target.session) return;
  pendingAgent = null;
  if (list.panes.some(p => p.paneID === target.paneID)) {
    void selectInteraction(target, undefined, true, undefined, { focus: false, animate: false, rebuild: true }).then(render);
  } else {
    closeInteraction();
    render();
  }
}
onTerminalsChanged(({ scope, snapshot }) => {
  terminalsListUpdated(scope, snapshot);
  if (!board || board.machineID !== scope.machineID || (board.session === "default" ? "" : board.session) !== scope.session) return;
  void renderRows();
});
events.boardChanged.on((b) => {
  adoptBoard(b);
  if (autoOpenShareID !== null && b.machineID === `guest:${autoOpenShareID}`) {
    const rows = [...b.board.sections.flatMap(sec => sec.rows), ...b.board.archived];
    const first = rows.find(r => r.id === autoOpenPaneID) ?? rows[0];
    if (first) {
      autoOpenShareID = null; autoOpenPaneID = null;
      openGuestAgent({ machineID: b.machineID, session: b.session, paneID: first.id });
      return;
    }
  }
  render();
});
let pendingAccountOpen: { problem: string } | null = null;
window.addEventListener("open-account-settings", event => {
  const detail = (event as CustomEvent<{ problem?: string } | null>).detail;
  const problem = typeof detail?.problem === "string" ? detail.problem : "";
  if (!settings || !renderReady) {
    pendingAccountOpen = { problem };
    return;
  }
  if (problem) settings.setAccountProblem(problem);
  openSettingsPage("herdrupAccount");
});
events.syncedSharesChanged.on(() => { void refreshShared(); });
events.accountChanged.on((s) => { setAccountSignedIn(s.signedIn === true); });

// Retain activation until the originating board has actually rendered. The
// backend also retains it, so an event before this page exists is not lost.
events.agentOpen.on((target) => openAgent(target));
// The update notification and the tray's update item open Settings, App updates, also while
// a share is open (its Settings are the app's too). Go keeps the request until the page shows
// it, so a click that launched the app, or came before Settings existed, is not lost.
function showAppUpdates() {
  if (!settings || !renderReady) return;
  if (!appUpdatesShown) { void Desk.appUpdatesShown(); return; }
  openSettingsPage("appUpdates");
  void Desk.appUpdatesShown();
}
/** Settings at `page`, with or without a machine connected (settingsAsked), also while a share
 *  is open (its Settings are the app's too). It goes by the connection, not the bar on screen:
 *  from the host chooser over an open share (no guest bar drawn), it leaves the chooser for the
 *  share's Settings, as render would show the share again anyway (review of #261). */
function openSettingsPage(page: Parameters<ReturnType<typeof initSettings>["openPage"]>[0]) {
  if (!settings) return;
  guestGramPush.clear();
  closeWriter();
  cancelReconnectRestore();
  choosingHost = false;
  if (shareShown(state)) {
    guestTab = "settings";
    settings.openPage(page);
  } else {
    tab = "settings";
    settingsAsked = true;
    settings.openPage(page);
    buildTabBar();
    void buildTopBar();
  }
  render();
}
events.appUpdateOpen.on(showAppUpdates);
const guestGramPush = createGuestGramPush({
  getState: () => state,
  isGuestVisible: () => shareShown(state) && !choosingHost && !hostsHold(),
  isGrantOffered: (grantID) => guestGramOffer().offered && guestGramOffersGrant(grantID),
  connectGuest: (grantID) => Desk.connectGuest(grantID),
  openOwnerGram: () => { selectTab("gram"); },
  activateGuestGram: (grantID) => {
    closeWriter();
    cancelReconnectRestore();
    selectGuestGram(grantID);
    guestTab = "gram";
    settingsPushed = false;
  },
  ackGramOpened: () => { void Desk.gramOpened().catch(() => {}); },
  showConnectError: (err) => {
    state = { ...state, phase: "error", message: errorText(err) };
    render();
  },
  prepareGuestSwitch: () => {
    choosingHost = false;
    settingsPushed = false;
  },
  requestRender: () => { render(); },
});
function showGramFromPush(target: string) {
  guestGramPush.handleTap(target);
}
events.gramOpen.on(showGramFromPush);

/** Opens an agent's page; prompt history's Open (promptLog.ts) passes the row's prompt, which the
 *  page then shows in Chat (revealPendingAgent). */
function openAgent(target: AgentTarget, prompt?: OpenedPrompt, draft?: VoiceDraft) {
  // A notification or prompt-log activation can switch the owner while a
  // menu's dialog still names an agent from the previous connection, or while
  // an earlier password prompt is still waiting for the user.
  guestGramPush.clear();
  closeAgentActionDialogs();
  cancelReconnectRestore();
  passwordPromptAbort?.abort();
  passwordPromptAbort = null;
  pendingAgent = { target, prompt, draft };
  const version = ++activationVersion;
  if (!pageReady) return;
  if (target.machineID.startsWith("guest:")) guestTab = "agents";
  else tab = "agents";
  choosingHost = false;
  settingsPushed = false;
  buildTabBar();
  render();
  // Serialize connection/session changes; a superseded request must not
  // finish after the latest one and leave the wrong connection selected.
  // Human prompts run outside this chain so an open password dialog never
  // blocks a later notification tap.
  activationWork = activationWork.then(async () => {
    if (version !== activationVersion) return;
    try {
      await Desk.activateAgent(target);
    } catch (err) {
      if (version !== activationVersion) return;
      const machines = await Desk.machines().catch(() => []);
      if (version !== activationVersion) return;
      const saved = machines.find((m) => m.id === target.machineID);
      const password = form.elements.namedItem("password");
      if (password instanceof HTMLInputElement) password.value = "";
      if (saved) {
        for (const [key, value] of Object.entries({ ...saved, session: target.session })) {
          const input = form.elements.namedItem(key);
          if (input instanceof HTMLInputElement) input.value = String(value ?? "");
        }
      }
      // Password-only machines cannot reconnect unattended. Show the hosts and
      // ask directly for that host's password outside the serialized chain; the
      // activation stays pending on errors so retrying from the host list still
      // opens the target agent, and clears only on explicit cancel.
      choosingHost = true;
      if (saved && !saved.keyPath && hosts) {
        render();
        const controller = new AbortController();
        passwordPromptAbort = controller;
        void hosts.promptPassword(saved, controller.signal).then((outcome) => {
          if (passwordPromptAbort === controller) passwordPromptAbort = null;
          if (version !== activationVersion) return;
          if (outcome === "cancelled" && pendingAgent?.target === target) {
            pendingAgent = null;
            void Desk.agentOpened(target).catch(() => undefined);
          }
        });
        return;
      }
      state = { ...state, phase: "error", message: errorText(err) };
      render();
    }
  });
}

function revealPendingAgent() {
  const pending = pendingAgent;
  if (!pageReady || !pending || !board?.listedAt) return;
  if (pending.reconnect) {
    const onAgentsTab = shareShown(state) ? guestTab === "agents" : tab === "agents";
    if (!onAgentsTab || choosingHost || state.phase !== "connected" || board === pending.reconnect.staleBoard) return;
    if (pending.plainTerminal) return;
    const target = pending.target;
    const session = board.session === "default" ? "" : board.session;
    if (board.machineID !== target.machineID || session !== target.session) {
      cancelReconnectRestore();
      return;
    }
    if (revealStep(board.board, target.paneID, open) === "absent") {
      pendingAgent = null;
      closeInteraction();
      render();
      return;
    }
    pendingAgent = null;
    void selectInteraction(target, undefined, false, undefined, { focus: false, animate: false, rebuild: true }).then(() => { render(); });
    return;
  }
  if (choosingHost || hostsHold()) return;
  const target = pending.target;
  const isGuestTarget = target.machineID.startsWith("guest:");
  if (isGuestTarget) {
    if (!shareShown(state) || guestTab !== "agents" || board.machineID !== target.machineID) return;
    const allRows = board.board.sections.flatMap(s => s.rows);
    if (!allRows.some(r => r.id === target.paneID)) return;
    pendingAgent = null;
    void selectInteraction(target, undefined, false, pending.prompt).then(() => {
      if (pending.draft) fillComposer(target, pending.draft.text, pending.draft.send);
      render();
    });
    void Desk.agentOpened(target).catch(() => undefined);
    return;
  }
  if (tab !== "agents") return;
  const session = board.session === "default" ? "" : board.session;
  if (board.machineID !== target.machineID || session !== target.session) return;
  const row = rowsEl.querySelector<HTMLElement>(`:is(.row, .archived)[data-id="${CSS.escape(target.paneID)}"]`);
  if (!row && searchInput.value !== "") {
    searchInput.value = "";
    agentSearchOpen = false;
    syncAgentSearchVisibility();
    void renderRows();
    return;
  }
  if (!row) {
    const step = revealStep(board.board, target.paneID, open);
    if (step === "absent") return;
    if (step !== "select") {
      setOpen(step, true);
      void renderRows();
      return;
    }
  }
  row?.scrollIntoView({ block: "nearest" });
  pendingAgent = null;
  void selectInteraction(target, undefined, false, pending.prompt).then(() => {
    if (pending.draft) fillComposer(target, pending.draft.text, pending.draft.send);
    render();
  });
  void Desk.agentOpened(target).catch(() => undefined);
}

window.addEventListener("resize", () => {
  drawField();
});

// ⌘F (Ctrl+F off the Mac) routes once by visible surface (Gram, floating Agents search, or
// open agent Find); a covered compact sidebar or minimised desktop sidebar never claims it.
wireFindShortcut(window, () => {
  const sidebar = $("sidebar");
  const active = document.activeElement;
  return {
    compact: compactQuery.matches,
    detail: document.body.dataset.detail ?? "",
    sidebarMinimized: sidebar.inert || document.body.classList.contains("sidebar-minimized"),
    gramShowing: gramShowing(),
    agentSearchAvailable: agentSearchAvailable(),
    agentDetailVisible: interactionShowing(),
    focusInSidebar: !!active && sidebar.contains(active as Node),
  };
}, {
  gram: focusGramSearch,
  sidebar: () => toggleAgentSearch(true),
  agent: openInteractionFind,
});

// ⌘R (Ctrl+R off the Mac) on an agent's page is its Refresh: the app's webview reloads nothing.
// The key the page takes never reaches the macOS menu bar, whose View > Refresh holds ⌘R for
// when WKWebView keeps it from the page (events.refreshChosen).
window.addEventListener("keydown", (e) => {
  if (e.key.toLowerCase() === "r" && (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && refreshInteraction()) e.preventDefault();
});

async function init(rendered: () => void) {
  document.documentElement.style.setProperty("--pixel", `${1 / devicePixelRatio}px`);
  // The composer draft's line pitch and first-line offset (composerMetrics.ts).
  document.documentElement.style.setProperty("--composer-text-pitch", `${COMPOSER_TEXT_PITCH}px`);
  document.documentElement.style.setProperty("--composer-text-offset", `${COMPOSER_TEXT_OFFSET}px`);
  // herdrup's animations as CSS variables (motion.ts); Reduce Motion turns them off.
  const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)");
  applyMotions(document.documentElement, reduceMotion.matches);
  reduceMotion.addEventListener("change", () => applyMotions(document.documentElement, reduceMotion.matches));
  animateDisclosures(document.body);
  enableLongPress();
  // The detail column changes size while the sidebar slides; the field follows it.
  let fieldFrame = 0;
  new ResizeObserver(() => {
    cancelAnimationFrame(fieldFrame);
    fieldFrame = requestAnimationFrame(() => { if (!field.hidden) drawField(); });
  }).observe($("detail"));
  if (holdsStill) document.documentElement.classList.add("holds-still");
  // Hovering an agent row makes it type its line in the field at the row's height
  // (HerdrApp.swift 4274-4283, onContinuousHover).
  let hoveredRow: string | null = null;
  const roster = $("roster");
  roster.addEventListener("pointermove", event => {
    const id = (event.target as Element | null)?.closest<HTMLElement>(".row[data-id]")?.dataset.id ?? null;
    if (id !== hoveredRow && hoveredRow) liveField.hoverEnded(hoveredRow);
    hoveredRow = id;
    const line = id ? fieldLines.get(id) : undefined;
    if (line) liveField.hover(line, event.clientY);
  });
  roster.addEventListener("pointerleave", () => { if (hoveredRow) liveField.hoverEnded(hoveredRow); hoveredRow = null; });
  startupStep("search icon");
  await place($("search-icon"), "magnifyingglass", 15, "medium");
  initFolders(folderDeps);
  initAgentActions({
    row: paneID => board?.board.sections.flatMap(s => s.rows).find(r => r.id === paneID),
    tile: initialTile,
    badge: r => badge(r.badge),
    placeInitials,
    symbol,
  });
  startupStep("sidebar rail");
  rail = await initSidebarRail($("sidebar"), selectTab, () => { if (!field.hidden) drawField(); void renderRows(); }, symbol, compactQuery);
  // The back button of a Settings page in the phone layout (placeDetail): to the index.
  compactBack = el("button", "compact-back-button");
  compactBack.type = "button"; compactBack.hidden = true;
  compactBack.setAttribute("aria-label", "Settings");
  startupStep("back button");
  compactBack.append(await symbol("chevron.left", 17, "semibold"), el("span", "", "Settings"));
  compactBack.onclick = () => { settingsPushed = false; render(); };
  document.body.append(compactBack);
  const canDismissHostChooser = () =>
    choosingHost && (state.phase === "connected" || state.phase === "connecting" || shareShown(state));
  const activeTabNow = () => (shareShown(state) ? guestTab : tab);
  const hostScreenVisible = () => choosingHost || (state.phase === "idle" && !shareShown(state));
  const settingsDetailVisible = () =>
    compactQuery.matches && !hostScreenVisible() && activeTabNow() === "settings" && settingsPushed;
  const agentDetailVisible = () =>
    compactQuery.matches && !hostScreenVisible() && activeTabNow() === "agents" && interactionVisible();
  androidBack = initAndroidBack({
    openDialogs: () => [...document.querySelectorAll<HTMLDialogElement>("dialog[open]")],
    detailOpen: () => canDismissHostChooser() || settingsDetailVisible() || agentDetailVisible(),
    closeDetail: () => {
      if (canDismissHostChooser()) {
        choosingHost = false;
        render();
        return;
      }
      if (settingsDetailVisible()) {
        settingsPushed = false;
        render();
        return;
      }
      if (agentDetailVisible()) {
        closeInteraction();
        render();
      }
    },
  });
  compactQuery.addEventListener("change", render);
  startupStep("bars");
  buildTabBar();
  await buildTopBar();
  if (parts.starAsk) starAsk = initStarAsk($("sidebar"), symbol, render);
  if (parts.appUpdates) appUpdateAsk = initAppUpdateAsk($("sidebar"), symbol, render);
  // Its Settings are the app's own (settings.ts, show's share), not a page of its own.
  guestHome = initGuestHome($("sidebar"), $("detail"), { symbol, rowAvatar, placeInitials }, guestActions, { settings: false, invalidateChat: !webGuest });
  void refreshShared();
  initInteraction($("detail"), symbol, target => {
    if (target === null && pendingAgent?.reconnect) pendingAgent = null;
    // Opening an agent from the shown Idle row counts as choosing it open, so it stays open
    // when that agent later works and rests again alongside another (#1521).
    if (open.idle && board && inIdle(target, board)) setOpen("idle", true);
    selectedAgent = target; refreshRowSelection();
    // The guest home's row shows the open agent selected, as the roster's does; the phone
    // layout returns to the list when the agent's page closes.
    if (shareShown(state) || compactQuery.matches) render();
  }, () => openSettingsPage("voice"));
  hosts = initHosts(connectView, form, () => { closeInteraction(); choosingHost = false; tab = "agents"; buildTabBar(); void buildTopBar(); render(); }, symbol, () => render(), () => openSettingsPage("herdrupAccount"));
  hostsHold = hosts.holdsHome;
  initWebAccess(undefined, hosts.pairingActive);
  initMcpConnect(() => openSettingsPage("herdrupAccount"), () => settings?.refreshMcp());
  hostsReady = true;
  // Compact layout: a page opened pushes over the index. Which tab holds Settings follows the
  // connection, not the bar last drawn: from the host chooser over a share there is no guest bar
  // yet, and the account avatar still opens the share's Settings (#270).
  settings = initSettings($("sidebar"), $("detail"), symbol, hosts.reconnect, hosts.access, () => { if ((shareShown(state) ? guestTab : tab) === "settings" && compactQuery.matches) { settingsPushed = true; render(); } }, setAccountSignedIn);
  initPromptLog(openAgent, shownChat);
  initVoiceKey({
    roster: () => {
      if (!board?.listedAt || shareShown(state)) return null;
      const seen = new Set<string>();
      const agents = board.board.sections.flatMap(section => section.rows)
        .filter(row => !seen.has(row.id) && !!seen.add(row.id))
        .map(row => ({ paneID: row.id, name: row.name, title: row.title }));
      return { machineID: board.machineID, session: board.session === "default" ? "" : board.session, agents };
    },
    guest: () => shareShown(state),
    open: (target, draft) => openAgent(target, undefined, draft),
  });
  onShownChatChanged(promptLogChatChanged);
  startupStep("gram");
  await initGram(
    {
      el,
      symbol,
      placeInitials,
      barChanged: unread => {
        if (guestBar) {
          if (guestTab === "gram") void buildTopBar();
          return;
        }
        rail?.unread(unread);
        gramUnread = unread;
        setTabBadge();
        if (tab === "gram") void buildTopBar();
      },
      // The guest's Gram tab comes and goes with the shares that take Gram; its badge follows.
      guestGramChanged: () => { setTabBadge(); if (guestGramPush.pending() || (guestBar && guestBar.gram !== guestGramOffer().offered)) render(); },
    },
    $("detail"),
    $("sidebar"),
    $("sidebar-foot"),
  );
  startupStep("list extras");
  await initListExtras({
    symbol,
    roster: $("roster"),
    sidebar: $("sidebar"),
    face: (r, size) => {
      const a = el("div", "avatar");
      a.style.setProperty("--avatar-size", `${size}px`);
      a.append(avatarFace(r.avatar, () => initialTile(r)));
      return a;
    },
    needsYou: () => board?.board.needsYou ?? 0,
    rerender: () => void renderRows(),
  });
  startupStep("desk state");
  const [m, s, b] = await Promise.all([Desk.machine(), Desk.state(), Desk.board()]);
  if (m) {
    for (const [k, v] of Object.entries(m)) {
      const input = form.elements.namedItem(k);
      if (input instanceof HTMLInputElement && v) input.value = String(v);
    }
  }
  state = s;
  // The session of a board the page opens on is recorded too, so a photo
  // that fails on it is forgotten at the first switch (#49).
  adoptBoard(b ?? null);
  startupStep("fonts");
  await Promise.all([loadGlyphFieldFonts(cssVar("--font-machine")), document.fonts.ready]);
  drawField();
  showHostScreen();
  rendered();
  markFirstRender();
  startupStep("rendered");
  if (pendingAccountOpen) {
    const req = pendingAccountOpen;
    pendingAccountOpen = null;
    if (req.problem) settings.setAccountProblem(req.problem);
    openSettingsPage("herdrupAccount");
  }
  // An App updates request from before the page was ready (desk openAppUpdates).
  if (parts.appUpdates) void Desk.appUpdatesPending().then((pending) => { if (pending) showAppUpdates(); }).catch(() => {});
  void Desk.pendingGram().then((target) => { if (target) showGramFromPush(target); }).catch(() => {});
  const version = activationVersion;
  const retained = await Desk.pendingAgent();
  if (version === activationVersion) pendingAgent = retained ? { target: retained } : null;
  pageReady = true;
  if (pendingAgent) openAgent(pendingAgent.target, pendingAgent.prompt);
}

// Reference mode hook for the parity harness (refshot.go): tells it when
// the current state is drawn and opens the disclosure rows.
declare global {
  interface Window {
    /** Startup's current step and 1 s ticks (startupStep; app/startup_watch.go). */
    __herdrupStartup?: { step: string; ticks: number; fallback?: string };
    herdrupRef: { ready(): boolean; expand(key: "idle" | "archived" | `folder:${string}`, isOpen: boolean): void };
  }
}
window.herdrupRef = {
  ready: () => drawn && document.fonts.status === "loaded",
  expand(key, isOpen) {
    drawn = false;
    if (key.startsWith("folder:")) {
      // Go sends the board back with the folder open or closed.
      void Desk.setFolderOpen(key.slice("folder:".length), isOpen)
        .then(() => Desk.board())
        .then((b) => {
          adoptBoard(b ?? null);
          return renderRows();
        });
      return;
    }
    setOpen(key as "idle" | "archived", isOpen);
    void renderRows();
  },
};

// Startup that throws or never finishes still renders, and says why in the app's output
// (startup.ts); so does any later uncaught error.
// Where startup is, for a device whose window stays on its empty bars (RoverOS):
// app/startup_watch.go reads it from outside the page's timers when no first render has come,
// and ticks says whether this page's timers run at all.
const startup: { step: string; ticks: number; fallback?: string } = { step: "module", ticks: 0 };
window.__herdrupStartup = startup;
const startupTicks = window.setInterval(() => { startup.ticks++; }, 1000);
function startupStep(step: string) {
  startup.step = step;
  if (step === "rendered") clearInterval(startupTicks);
}

const reportPageError = (message: string) => { void Desk.reportPageError(message).catch(() => {}); };
window.addEventListener("error", event => reportPageError(`uncaught: ${errorDetail(event.error ?? event.message)}`));
window.addEventListener("unhandledrejection", event => reportPageError(`unhandled rejection: ${errorDetail(event.reason)}`));
void startWithFallback(init, {
  firstRender: () => {
    if (renderReady) return;
    // The step stays where startup stopped; the fallback that rendered instead goes beside it.
    if (hostsReady) { startup.fallback = "host screen"; showHostScreen(); } else { startup.fallback = "startup error"; showStartupError(); }
  },
  report: reportPageError,
});

/** The first render: whatever startup has drawn, with no startup-error page left over it (one an
 *  earlier fallback showed before the host screen could work). */
function showHostScreen() {
  startupError?.remove(); startupError = null;
  renderReady = true;
  render();
}

/** Startup stopped before the host screen could work: say so in place of the screen, with a
 *  way to start again. The cause is in the app's log (reportPageError). A startup that still
 *  finishes replaces it (init). */
function showStartupError() {
  if (startupError) return;
  startupError = el("section", "startup-error");
  startupError.setAttribute("role", "alert");
  const again = el("button", "", "Try again");
  again.type = "button";
  again.onclick = () => location.reload();
  startupError.append(el("h1", "", "HerdrUp couldn't finish starting"), el("p", "dim", "The reason is in the app's log."), again);
  connectView.hidden = true;
  document.body.append(startupError);
}

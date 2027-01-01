import { Desk, events } from "./mygo";
import type { AppUpdateState, BoardUpdate, ConnState, Machine, PeerSummary, SavedMachineStatus } from "./mygo";
import { changeTextSize, changeUIFontScale, onTextSizeChanged, textSize, uiFontScale } from "./textSize";
import { predictionMode, changePredictionMode } from "./typingPreference";
import type { PredictionMode } from "./predictiveEcho";
import { typingLatency, latencyLines } from "./typingLatency";
import { chatModeOf, defaultChatMode, changeDefaultChatMode, chatShowDetails, changeChatShowDetails, onChatShowDetailsChanged, foldAgentMessages, changeFoldAgentMessages, onFoldAgentMessagesChanged, keepChatToolsOpen, changeKeepChatToolsOpen } from "./chatPreference";
import { AccountSettings } from "./settingsAccounts";
import { ACCOUNT_TITLE, HerdrUpAccountPanel } from "./herdrupAccount";
import accountIcon from "../third_party/phosphor/web/key.svg?url";
import { GuestSettings } from "./settingsGuests";
import guestsIcon from "../third_party/phosphor/web/users.svg?url";
import herdrupAccountIcon from "../third_party/phosphor/web/user-circle.svg?url";
import { NotificationsSettings } from "./settingsNotifications";
import { McpSettings } from "./settingsMcp";
import { VoiceKeySetting } from "./settingsVoiceKey";
import { VoiceSettingsPage } from "./settingsVoice";
import { SavedSwitch } from "./settingsSwitch";
import { subscribeUsagePing } from "./web/usagePing";
import { ServerUpdateSettings, type UpdateSuggestion } from "./settingsUpdates";
import { AppUpdateSettings, appUpdateNewer, appUpdateSummary, appUpdatesShown, watchAppUpdate } from "./appUpdates";
import notificationIcon from "../third_party/phosphor/web/bell.svg?url";
import { version } from "../package.json";
import "./settings.css";
import textSizeIcon from "../third_party/phosphor/web/text-aa.svg?url";
import reportIcon from "../third_party/phosphor/web/chat-text.svg?url";
import privacyIcon from "../third_party/phosphor/web/shield-check.svg?url";
import termsIcon from "../third_party/phosphor/web/file-text.svg?url";
import codeIcon from "../third_party/phosphor/web/code.svg?url";
import addIcon from "../third_party/phosphor/web/plus-circle.svg?url";
import keyboardIcon from "../third_party/phosphor/web/keyboard.svg?url";
import waveformIcon from "../third_party/phosphor/web/waveform.svg?url";
import checkIcon from "../third_party/phosphor/web/check.svg?url";
import latencyIcon from "../third_party/phosphor/web/gauge.svg?url";
import updateIcon from "../third_party/phosphor/web/arrow-circle-down.svg?url";
import externalLinkIcon from "../third_party/phosphor/web/arrow-up-right-bold.svg?url";
import pickerIcon from "../third_party/phosphor/web/caret-up-down.svg?url";
import chatsIcon from "../third_party/phosphor/web/chats.svg?url";
import sparkleIcon from "../third_party/phosphor/web/sparkle-bold.svg?url";
import usageIcon from "../third_party/phosphor/web/chart-bar.svg?url";
import userCircleFillIcon from "../third_party/phosphor/web/user-circle-fill.svg?url";
import desktopIcon from "../third_party/phosphor/web/desktop.svg?url";
import promptIcon from "../third_party/phosphor/web/chat-centered-text.svg?url";
import syncIcon from "../third_party/phosphor/web/arrows-clockwise.svg?url";
import phoneIcon from "../third_party/phosphor/web/device-mobile.svg?url";
import tabletIcon from "../third_party/phosphor/web/device-tablet.svg?url";
import laptopIcon from "../third_party/phosphor/web/laptop.svg?url";
import globeIcon from "../third_party/phosphor/web/globe.svg?url";
import signOutIcon from "../third_party/phosphor/web/sign-out.svg?url";
import trashIcon from "../third_party/phosphor/web/trash.svg?url";
import moreIcon from "../third_party/phosphor/web/dots-three-circle.svg?url";
import warningIcon from "../third_party/phosphor/web/warning.svg?url";
import { agentGuideFooter } from "./copyForAgent";
import { federationAddCommand, federationAgentPrompt } from "./agentPrompts";
import { errorText } from "./errors";
import { appleSymbols, thisDeviceNoun, webGuest } from "./platform";
import { admittedAccess, browserAccessRows, deskOffers, parts, promptLogOffered, settingsHostOffers } from "./shellModel";
import type { BrowserAccess } from "./hostHome";
import { changeIncludeGuestPrompts, includeGuestPrompts } from "./promptLogPreference";
import { selectPicker } from "./selectPicker";
import { motionMode, motionSeconds, SPEC } from "./motion";

/** The machine's pages this build's Desk serves (shellModel.ts): all on the desktop; in the
 *  browser, each once its method group is registered. A page not served has no row. */
const served = {
  accounts: deskOffers("settingsAccounts"),
  sharedAccess: deskOffers("settingsGuestMachine"),
  notifications: deskOffers("getNotificationSettings"),
  serverUpdate: deskOffers("settingsServerUpdate"),
  mcp: deskOffers("mcpConfig"),
};

const settingIcons: Record<string, string> = {
  "textformat.size": textSizeIcon, "exclamationmark.bubble": reportIcon,
  "lock.shield": privacyIcon, "doc.text": termsIcon,
  "chevron.left.forwardslash.chevron.right": codeIcon, "plus.circle": addIcon,
  "key.horizontal": accountIcon,
  "person.2": guestsIcon,
  "person.crop.circle": herdrupAccountIcon,
  "bell": notificationIcon,
  "keyboard": keyboardIcon,
  "waveform": waveformIcon, "checkmark": checkIcon,
  "arrow.down.circle": updateIcon,
  "gauge.with.needle": latencyIcon, "arrow.up.right": externalLinkIcon,
  "chevron.up.chevron.down": pickerIcon,
  "bubble.left.and.bubble.right": chatsIcon,
  "sparkles": sparkleIcon,
  "chart.bar": usageIcon,
  // The HerdrUp account page (herdrupAccount.ts), as the Swift app's HerdrUpAccountContent.
  "person.crop.circle.fill": userCircleFillIcon, "desktopcomputer": desktopIcon, "text.bubble": promptIcon,
  "arrow.triangle.2.circlepath": syncIcon, "iphone": phoneIcon, "ipad": tabletIcon, "laptopcomputer": laptopIcon,
  "globe": globeIcon, "rectangle.portrait.and.arrow.right": signOutIcon, "trash": trashIcon,
  "ellipsis.circle": moreIcon, "exclamationmark.triangle": warningIcon,
};

type SymbolRenderer = (name: string, size: number, weight: string) => Promise<HTMLElement>;
type Page = "machines" | "herdrupAccount" | "accounts" | "sharedAccess" | "notifications" | "voice" | "mcp" | "textSize" | "typingLatency" | "appUpdates";
/** The Settings of a device viewing a share (guest mode): the share's card and its page
 *  (`details`, guestHome.ts) in place of the machine's, and a way to connect a machine of
 *  its own. `key` changes when the page's content does. */
export interface ShareSettings { key: string; agentName: string; ownerName: string; machineLabel: string; details(): HTMLElement; connectOwn?: () => void }
/** The pages a share's Settings has: the share's ("machines"), and the app's own (its text size,
 *  voice, updates and HerdrUp account, whose row it lists too). */
const shareLeaves = new Set<Page>(["machines", "herdrupAccount", "voice", "mcp", "textSize", "appUpdates"]);
function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = ""): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag); node.className = cls; node.textContent = text; return node;
}
function button(label: string, action: () => void) {
  const node = el("button", "", label); node.type = "button"; node.onclick = action; return node;
}
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** `opened` runs when a page is chosen: the phone layout shows it in place of the index
 *  (main.ts, compact). `access` is the browser's access to the machine it opened (hosts.ts), the
 *  Machines page's ACCESS group; null on the desktop. */
export function initSettings(sidebar: HTMLElement, detail: HTMLElement, symbol: SymbolRenderer, reconnect: () => Promise<void>, access: () => BrowserAccess | null, opened: () => void, onAccountSignedIn?: (signedIn: boolean) => void) {
  const index = el("nav", "settings-index"); index.setAttribute("aria-label", "Settings"); index.hidden = true;
  sidebar.insertBefore(index, document.getElementById("sidebar-foot"));
  const page = el("section", "settings-detail"); page.hidden = true; detail.append(page);
  const title = el("h1", "settings-page-title", "Machines"), body = el("div", "settings-page-body");
  // detailHeader: the page's summary line under the title, amber when it warns.
  const subtitle = el("p", "settings-page-subtitle"); subtitle.hidden = true;
  const message = el("p", "settings-message"); message.hidden = true; message.setAttribute("role", "status");
  page.append(title, subtitle, message, body);
  let visible = false, selected: Page = "machines", generation = 0, identity = "", busy = "";
  let latencyTimer: number | undefined;
  let state: ConnState | null = null, board: BoardUpdate | null = null, machine: Machine | null = null, share: ShareSettings | null = null;
  let statuses: SavedMachineStatus[] = [], peers: PeerSummary[] = [], federationError = "";
  /** Why the machine list may lack one: null while it is loading, "" when it is whole. */
  let machinesProblem: string | null = null;
  let machineNameNodes: HTMLElement[] = [], connectionNodes: HTMLElement[] = [];
  /** Settings → Machines' Access in a browser (admittedAccess), kept current as the link goes: its
   *  row, the value it shows, and its group (hidden with nothing in it). null on any other page. */
  let accessView: { row: HTMLElement; value: HTMLElement; group: HTMLElement; approval: boolean } | null = null;
  let machineVersion = "";
  let versionNodes: HTMLElement[] = [];
  let reconnectButton: HTMLButtonElement | null = null, reach: HTMLElement | null = null;
  let reconnectNote: HTMLElement | null = null;
  let openDialog: HTMLDialogElement | null = null;
  const report = (error: unknown) => { message.textContent = errorText(error); message.hidden = false; };
  // Which host-dependent sections Settings offers for a connection state, worked out once.
  const offers = (nextState: ConnState | null = state, nextShare: ShareSettings | null = share) =>
    settingsHostOffers(nextState, served, parts.federation, nextShare !== null, promptLogOffered());
  let settingsToken = "";
  const accountSummary = el("span", "settings-row-value"), guestSummary = el("span", "settings-row-value"), notificationSummary = el("span", "settings-row-value");
  const textSizeSummary = el("span", "settings-row-value"), voiceSummary = el("span", "settings-row-value");
  const indexRows: Partial<Record<Page, HTMLElement>> = {};
  let textSizeUpdater: (() => void) | null = null;
  const formatTextSizeSummary = () => `${Math.round(uiFontScale() * 100)}% · ${textSize("terminal")} pt`;
  textSizeSummary.textContent = formatTextSizeSummary();
  const headers: Partial<Record<Page, { text: string; warn: boolean }>> = {};
  // Declared before the page models: their constructors report a first summary at once.
  let exhausted: string[] = [], update: UpdateSuggestion | null = null, appUpdate: AppUpdateState | null = null, suggestionsKey = "";
  const suggestions = el("div", "settings-suggestions");
  const setHeader = (at: Page, text: string, warn = false) => { headers[at] = { text, warn }; if (selected === at) showSubtitle(); };
  const accounts = new AccountSettings(report, glyph, summary => {
    accountSummary.textContent = summary.value; setHeader("accounts", summary.header, summary.warn);
    exhausted = summary.exhausted; renderSuggestions();
  });
  // The HerdrUp account (herdrupAccount.ts), not the agents' accounts above: its row shows once
  // the account service offers sign-in.
  const herdrupAccount = new HerdrUpAccountPanel(() => {
    herdrupAccountSummary.textContent = herdrupAccount.summary();
    onAccountSignedIn?.(herdrupAccount.signedIn);
    if (herdrupAccountShown !== herdrupAccount.available) { herdrupAccountShown = herdrupAccount.available; renderIndex(); }
  }, glyph);
  const herdrupAccountSummary = el("span", "settings-row-value");
  let herdrupAccountShown = false;
  void herdrupAccount.refresh();
  // Shared titles a person's page with their name (no summary under it).
  let guestPage: string | null = null;
  const guests = new GuestSettings(report, (value, header) => { guestSummary.textContent = value; setHeader("sharedAccess", header); }, glyph, person => {
    guestPage = person;
    if (selected === "sharedAccess") { title.textContent = person ?? "Shared"; showSubtitle(); }
  });
  const notifications = new NotificationsSettings(report, (value, header, warn) => {
    notificationSummary.textContent = value; notificationSummary.classList.toggle("warn", warn); setHeader("notifications", header, warn);
  }, select => menuPicker(select));
  // usageCountRow (HerdrApp.swift): on by default; Go keeps the install ID and deletes it when off,
  // the browser localStorage (web/usagePing.ts), which sends no crash reports or first steps.
  const usageCount = new SavedSwitch(glyph("chart.bar", 18), {
    title: webGuest ? "Share anonymous usage count" : "Share anonymous usage", fallback: true,
    subtitle: () => webGuest
      ? "Once a day: a random ID, the app version and the platform. Nothing about your agents or machines."
      : "Daily usage, first steps like connecting, and crash reports. No names or content.",
    load: () => Desk.getShareUsageCount(), save: on => Desk.setShareUsageCount(on),
  });
  usageCount.root.id = "settings-usage-count";
  // Voice (settingsVoice.ts) with the global voice key (app/voice_key.go) on it: the desktop's;
  // the browser has no dictation.
  const voiceKey = webGuest ? null : new VoiceKeySetting(glyph("keyboard", 18));
  void voiceKey?.refresh();
  const voice = webGuest ? null : new VoiceSettingsPage(report, (value, warn) => {
    // detailScaffold(title: "Voice", subtitle: summaryLabel) on the iPhone.
    voiceSummary.textContent = value; voiceSummary.classList.toggle("warn", warn); setHeader("voice", value, warn);
  }, select => menuPicker(select), glyph, voiceKey?.root ?? null);
  void voice?.refresh();
  const mcp = served.mcp && !webGuest ? new McpSettings(report, undefined, () => choose("herdrupAccount")) : null;
  // The browser's setting is shared by its tabs: one changed in another tab shows here at once,
  // as it is what this tab's next ping goes by (the desktop's never changes that way).
  subscribeUsagePing(() => { void usageCount.refresh(); });
  // Prompt history's guest toggle (herdrup's "Include guest prompts"): off by default, kept on this device.
  const guestPrompts = new SavedSwitch(glyph("person.2", 18), {
    title: "Include guest prompts", fallback: false,
    load: async () => includeGuestPrompts(), save: async on => changeIncludeGuestPrompts(on),
  });
  void guestPrompts.refresh();
  // The app's own update (appUpdates.ts): the About row's status, its page, and a suggestion while one waits.
  const appUpdateValue = el("span", "settings-row-value"), appUpdates = new AppUpdateSettings(report);
  // Stable releases only unless the owner opts in (desk_updates_app.go SetAppPreviews).
  const appPreviews = new SavedSwitch(glyph("sparkles", 18), {
    title: "Get previews", fallback: false,
    subtitle: () => "Previews come out often and may have rough edges.",
    load: () => Desk.getAppPreviews(), save: on => Desk.setAppPreviews(on),
  });
  appPreviews.root.id = "settings-app-previews";
  // A build that never reads the releases (kiosk, Store, unsigned) has none to choose between.
  const appPreviewsGroup = group("", [appPreviews.root]); appPreviewsGroup.hidden = true;
  if (parts.appUpdates) void Desk.appReadsReleases().then(reads => { appPreviewsGroup.hidden = !reads; }).catch(report);
  watchAppUpdate(next => { appUpdate = next; appUpdateValue.textContent = appUpdateSummary(next); renderSuggestions(); });
  const updates = new ServerUpdateSettings(report, next => { update = next; renderSuggestions(); });
  function closeScope() {
    accounts.setScope("");
    guests.setScope("");
    updates.setScope("");
    const token = settingsToken; settingsToken = "";
    if (token) void Desk.closeSettings(token).catch(report);
    machineVersion = "";
    updateVersion();
  }
  async function openScope(at: number) {
    if (state?.phase !== "connected" || !board) return;
    const token = crypto.randomUUID(), target = board; settingsToken = token;
    try {
      await Desk.openSettings(target.machineID, target.session, token);
      if (at !== generation || !visible) { void Desk.closeSettings(token); return; }
      const host = offers();
      if (host.accounts) accounts.setScope(token);
      if (host.sharedAccess) { guests.setMachines(name(), statuses, peers, machinesProblem); guests.setScope(token); }
      if (host.serverUpdate) updates.setScope(token, name());
      const version = await Desk.settingsMachineVersion(token);
      if (at !== generation || !visible || settingsToken !== token) return;
      machineVersion = version;
      updateVersion();
    } catch (error) { if (at === generation) report(error); }
  }
  function glyph(name: string, size = 20, weight = "regular") {
    const slot = el("span", "settings-glyph"); slot.setAttribute("aria-hidden", "true");
    if (!appleSymbols() && settingIcons[name]) {
      const image = el("span", "settings-portable-glyph");
      image.style.setProperty("--settings-icon", `url("${settingIcons[name]}")`);
      image.style.width = image.style.height = `${size}px`; slot.append(image);
    } else {
      void symbol(name, size, weight).then(node => slot.append(node)).catch(report);
    }
    return slot;
  }
  // The trailing "Auto ⌃⌄" of a picker row: a combobox opening its listbox (selectPicker.ts).
  function menuPicker(select: HTMLSelectElement) {
    return selectPicker(select, glyph("chevron.up.chevron.down", 13, "medium"), "settings-menu-picker");
  }
  function name() { return machine?.nickname || machine?.host || state?.machine || "Machine"; }
  function updateVersion() {
    for (const node of versionNodes) {
      node.textContent = machineVersion;
      node.hidden = !machineVersion;
    }
  }
  function versionLine() {
    const node = el("span", "settings-machine-version", machineVersion);
    node.hidden = !machineVersion;
    versionNodes.push(node);
    return node;
  }
  function disc(size: number, label: string) {
    const node = el("span", "settings-machine-disc", Array.from(label.trim())[0]?.toUpperCase() || "?");
    node.style.setProperty("--disc-size", `${size}px`); node.setAttribute("aria-hidden", "true"); return node;
  }
  /** savedMachineRow's and peerRow's disc: AgentIdentity.gradient(for:) and glyph(for:) of the
   *  label (DesignSystem.swift 141-172), a 40 pt circle (owner, herdrup #594 e189af0). */
  function identityTile(label: string) {
    const kind = label.toLowerCase();
    const [tint, glyph] = kind.includes("claude") ? [1, "\u2731"] : kind.includes("codex") ? [2, "C"]
      : kind.includes("gemini") ? [3, "\u2726"] : [0, Array.from(label.trim())[0]?.toUpperCase() || "?"];
    const node = el("span", `settings-identity-tile tint-${tint}`, glyph);
    node.setAttribute("aria-hidden", "true"); return node;
  }
  function group(label: string, rows: HTMLElement[]) {
    const section = el("section", "settings-section");
    section.append(el("h2", "settings-section-label", label));
    const card = el("div", "settings-group"); card.append(...rows); section.append(card); return section;
  }
  function row(label: string, icon: string | HTMLElement, action: () => void, subtitle = "", value: string | HTMLElement = "") {
    const node = button("", action); node.className = "settings-row";
    const lines = el("span", "settings-row-lines"); lines.append(el("span", "settings-row-label", label));
    if (subtitle) lines.append(el("span", "settings-row-subtitle", subtitle));
    node.append(typeof icon === "string" ? glyph(icon, 18) : icon, lines);
    if (value) node.append(typeof value === "string" ? el("span", "settings-row-value", value) : value);
    return node;
  }
  /** A row that only says something: its label, and its value at the end (an element to change
   *  later, or the words). */
  function info(label: string, value: HTMLElement | string) {
    const node = el("div", "settings-row"), lines = el("span", "settings-row-lines");
    lines.append(el("span", "settings-row-label", label));
    node.append(lines, typeof value === "string" ? el("span", "settings-row-value", value) : value);
    return node;
  }
  function link(label: string, icon: string | HTMLElement, url: string) {
    const node = row(label, icon, () => { void Desk.openExternalURL(url).catch(report); });
    node.append(glyph("arrow.up.right", 12, "semibold")); return node;
  }
  /** discordRow (HerdrApp.swift 9518-9561): Discord's own mark in its own blurple, 18 pt
   *  wide and scaled to fit, never tinted (synced with NOTICE-Discord-Brand.txt). */
  function discordGlyph() {
    const slot = el("span", "settings-glyph"), mark = el("img", "settings-discord-mark") as HTMLImageElement;
    // BASE_URL: the browser build serves public/ under /web/ (vite.web.config.ts runtimeAssets).
    slot.setAttribute("aria-hidden", "true"); mark.src = `${import.meta.env.BASE_URL}herdrup/discord-mark.png`; mark.alt = "";
    slot.append(mark); return slot;
  }
  function showSubtitle() {
    const line = selected === "typingLatency" ? { text: `Key press to screen, on ${thisDeviceNoun()}`, warn: false } : selected === "sharedAccess" && guestPage !== null ? null : headers[selected];
    subtitle.textContent = line?.text ?? ""; subtitle.hidden = !line?.text; subtitle.classList.toggle("warn", !!line?.warn);
  }
  // suggestionsGroup (HerdrApp.swift 8087-8127): only while something waits, under the card.
  function renderSuggestions() {
    const appVersion = appUpdatesShown && appUpdateNewer(appUpdate) ? appUpdate!.version : "";
    const appSubtitle = appUpdate?.phase === "outdated" ? "Download it from its release page" : "A newer version of this app is ready";
    // A share's Settings (show's share) has no machine of its own to update or accounts.
    const key = JSON.stringify([share ? null : update, share ? [] : exhausted, appVersion, appSubtitle]);
    if (key === suggestionsKey) return;
    suggestionsKey = key;
    const rows: HTMLElement[] = [];
    const pill = (count: number, tone: string) => { const node = el("span", `count-pill t-count-pill ${tone}`, String(count)); node.setAttribute("aria-hidden", "true"); return node; };
    if (update && !share) {
      const node = row(update.title, "arrow.down.circle", () => choose("machines"), update.subtitle, pill(1, "waiting"));
      node.id = "settings-suggestion-update"; rows.push(node);
    }
    if (appVersion) {
      const node = row(`Update herdrup to ${appVersion}`, "arrow.down.circle", () => choose("appUpdates"), appSubtitle, pill(1, "waiting"));
      node.id = "settings-suggestion-app-update"; rows.push(node);
    }
    if (exhausted.length && !share) {
      const node = row(exhausted.length === 1 ? exhausted[0]! : `${exhausted.length} accounts are exhausted`, "key.horizontal", () => choose("accounts"),
        exhausted.length === 1 ? "Exhausted. Its agents can move to another account." : "Their agents can move to another account.", pill(exhausted.length, "stopped"));
      node.id = "settings-suggestion-exhausted"; rows.push(node);
    }
    const card = el("div", "settings-group"); card.append(...rows);
    suggestions.replaceChildren(...(rows.length ? [card] : [])); suggestions.hidden = !rows.length;
  }
  function syncIndexSelection() {
    for (const [key, node] of Object.entries(indexRows) as [Page, HTMLElement | undefined][]) {
      node?.setAttribute("aria-current", key === selected ? "page" : "false");
    }
  }
  function choose(next: Page) {
    if (next === "appUpdates" && !appUpdatesShown) next = "machines";
    if (next !== "accounts") accounts.closeDialogs();
    if (next !== "sharedAccess") { guests.closeDialogs(); guests.back(); }
    const changed = next !== selected;
    selected = next; message.hidden = true; syncIndexSelection(); renderPage(changed); opened();
  }
  function renderIndex() {
    machineNameNodes = []; connectionNodes = [];
    versionNodes = [];
    for (const key of Object.keys(indexRows) as Page[]) delete indexRows[key];
    const card = button("", () => choose("machines")); card.className = "settings-machine-card";
    card.setAttribute("aria-current", selected === "machines" ? "page" : "false");
    indexRows.machines = card;
    const lines = el("span", "settings-machine-card-lines");
    if (share) {
      // The share's card in place of the machine's: the agent, who shared it, its machine.
      lines.append(el("strong", "settings-machine-card-name", share.agentName), el("span", "settings-machine-card-status", `Shared by ${share.ownerName}`), el("span", "settings-machine-version", share.machineLabel));
      card.append(disc(60, share.agentName), lines);
      card.setAttribute("aria-label", `Shared with you, ${share.agentName}, shared by ${share.ownerName}`);
    } else {
      const label = el("strong", "settings-machine-card-name", name());
      machineNameNodes.push(label);
      const connection = el("span", "settings-machine-card-status"); connectionNodes.push(connection);
      lines.append(label, connection, versionLine()); card.append(disc(60, name()), lines);
    }
    herdrupAccountSummary.textContent = herdrupAccount.summary();
    const herdrupAccountRow = row(ACCOUNT_TITLE, "person.crop.circle", () => choose("herdrupAccount"), "", herdrupAccountSummary);
    herdrupAccountRow.setAttribute("aria-current", selected === "herdrupAccount" ? "page" : "false");
    indexRows.herdrupAccount = herdrupAccountRow;
    const accountRow = row("Accounts", "key.horizontal", () => choose("accounts"), "", accountSummary);
    accountRow.setAttribute("aria-current", selected === "accounts" ? "page" : "false");
    indexRows.accounts = accountRow;
    const sharedRow = row("Shared", "person.2", () => choose("sharedAccess"), "", guestSummary);
    sharedRow.setAttribute("aria-current", selected === "sharedAccess" ? "page" : "false");
    indexRows.sharedAccess = sharedRow;
    textSizeSummary.textContent = formatTextSizeSummary();
    const sizing = row("Text size", "textformat.size", () => choose("textSize"), "", textSizeSummary);
    sizing.setAttribute("aria-current", selected === "textSize" ? "page" : "false");
    indexRows.textSize = sizing;
    const notificationRow = row("Notifications", "bell", () => choose("notifications"), "", notificationSummary);
    notificationRow.setAttribute("aria-current", selected === "notifications" ? "page" : "false");
    indexRows.notifications = notificationRow;
    const voiceRow = row("Voice", "waveform", () => choose("voice"), "", voiceSummary); voiceRow.id = "settings-voice";
    voiceRow.setAttribute("aria-current", selected === "voice" ? "page" : "false");
    indexRows.voice = voiceRow;
    const mcpRow = row("MCP server", "chevron.left.forwardslash.chevron.right", () => choose("mcp")); mcpRow.id = "settings-mcp";
    mcpRow.setAttribute("aria-current", selected === "mcp" ? "page" : "false");
    indexRows.mcp = mcpRow;
    const chatChoice = el("select", "settings-choice");
    chatChoice.setAttribute("aria-label", "Agents open in");
    for (const [value, label] of [["topics", "Topics"], ["chat", "Chat"], ["terminal", "Terminal"]] as const) {
      const option = el("option", "", label); option.value = value; chatChoice.append(option);
    }
    chatChoice.value = defaultChatMode();
    chatChoice.onchange = () => {
      try { changeDefaultChatMode(chatModeOf(chatChoice.value)); }
      catch (error) { chatChoice.value = defaultChatMode(); report(error); }
    };
    const chatPreferenceRow = el("label", "settings-row"), chatPreferenceLines = el("span", "settings-row-lines");
    chatPreferenceLines.append(el("span", "settings-row-label", "Agents open in"), el("span", "settings-row-subtitle", "Agents without a chat open in the terminal. Topics is for omp."));
    // glyphRow("omp agents open in", systemImage: "bubble.left.and.bubble.right") (HerdrApp.swift 8198): outlined.
    chatPreferenceRow.append(glyph("bubble.left.and.bubble.right", 18), chatPreferenceLines, menuPicker(chatChoice));
    function chatSwitch(id: string, icon: string, label: string, subtitle: string, read: () => boolean, write: (value: boolean) => void) {
      const row = el("label", "settings-row"), lines = el("span", "settings-row-lines");
      lines.append(el("span", "settings-row-label", label), el("span", "settings-row-subtitle", subtitle));
      const toggle = el("input", "settings-switch");
      toggle.type = "checkbox"; toggle.id = id;
      toggle.setAttribute("role", "switch"); toggle.setAttribute("aria-label", label);
      toggle.checked = read();
      toggle.onchange = () => {
        try { write(toggle.checked); }
        catch (error) { toggle.checked = read(); report(error); }
      };
      row.append(glyph(icon, 18), lines, toggle);
      return row;
    }
    const keepToolsRow = chatSwitch("settings-keep-tools-open", "text.bubble", "Keep panel open",
      "Open the right panel in every agent chat when it fits beside the conversation.", keepChatToolsOpen, changeKeepChatToolsOpen);
    const showDetailsRow = chatSwitch("settings-show-details", "doc.text", "Show details",
      "Show every step, command and path in chat.", chatShowDetails, changeChatShowDetails);
    const foldAgentsRow = chatSwitch("settings-fold-agent-messages", "text.bubble", "Fold agent messages",
      "Show messages between agents as one line until you open it.", foldAgentMessages, changeFoldAgentMessages);
    const typingRow = el("label", "settings-row settings-chat-preference"), typingLines = el("span", "settings-row-lines");
    typingLines.append(el("span", "settings-row-label", "Instant typing"), el("span", "settings-row-subtitle", "Shows keystrokes before the server replies."));
    const typingChoice = el("select", "settings-choice"); typingChoice.setAttribute("aria-label", "Instant typing"); typingChoice.id = "settings-instant-typing";
    for (const [value, label] of [["auto", "Auto"], ["always", "Always"], ["off", "Off"]]) {
      const option = el("option", "", label); option.value = value!; typingChoice.append(option);
    }
    typingChoice.value = predictionMode();
    typingChoice.onchange = () => { try { changePredictionMode(typingChoice.value as PredictionMode); } catch (error) { typingChoice.value = predictionMode(); report(error); } };
    typingRow.append(glyph("keyboard", 18), typingLines, menuPicker(typingChoice));
    const latencyRow = row("Typing latency", "gauge.with.needle", () => choose("typingLatency"));
    latencyRow.setAttribute("aria-current", selected === "typingLatency" ? "page" : "false");
    indexRows.typingLatency = latencyRow;
    const appUpdatesRow = row("App updates", "arrow.down.circle", () => choose("appUpdates"), "", appUpdateValue);
    appUpdatesRow.id = "settings-app-updates";
    appUpdatesRow.setAttribute("aria-current", selected === "appUpdates" ? "page" : "false");
    indexRows.appUpdates = appUpdatesRow;
    const footer = el("div", "settings-version");
    footer.append(el("span", "", `herdrup ${version}`));
    suggestionsKey = ""; renderSuggestions();
    // A share's Settings: the app's own settings; what needs a machine of your own (its
    // accounts, sharing, notifications and typing measurements) waits for one.
    const host = offers();
    const herdRows = [...(host.accounts ? [accountRow] : []), ...(host.sharedAccess ? [sharedRow] : []), ...(served.notifications ? [notificationRow] : [])];
    const herd = share
      ? share.connectOwn ? group("YOUR OWN MACHINE", [row("Connect your own machine", "plus.circle", () => share?.connectOwn?.())]) : null
      : herdRows.length ? group("YOUR HERD", herdRows) : null;
    index.replaceChildren(card, suggestions, ...(herdrupAccountShown ? [group(ACCOUNT_TITLE.toUpperCase(), [herdrupAccountRow])] : []), ...(herd ? [herd] : []), group("PREFERENCES", [sizing, ...(voice ? [voiceRow] : []), ...(mcp ? [mcpRow] : []), typingRow, ...(host.chatPreferences ? [chatPreferenceRow, keepToolsRow, showDetailsRow, foldAgentsRow] : []), ...(host.guestPrompts ? [guestPrompts.root] : [])]), group("HELP", [
      ...(share ? [] : [latencyRow]),
      link("Report a bug or request a feature", "exclamationmark.bubble", "https://github.com/themartianapp/herdrup/issues"),
    ]), group("ABOUT", [
      link("Join the Discord", discordGlyph(), "https://discord.gg/pq7qj4dDqt"),
      link("Privacy Policy", "lock.shield", "https://herdrup.app/legal/privacy"),
      link("Terms of Service", "doc.text", "https://herdrup.app/legal/terms"),
      link("Open source on GitHub", "chevron.left.forwardslash.chevron.right", "https://github.com/themartianapp/herdrup"),
      ...(appUpdatesShown ? [appUpdatesRow] : []),
      usageCount.root,
    ]), footer);
    updateConnection();
  }
  function updateConnection() {
    updates.setHost(name());
    for (const node of machineNameNodes) node.textContent = name();
    const connected = state?.phase === "connected";
    if (accessView) {
      const admitted = admittedAccess(state);
      accessView.value.textContent = admitted ?? "";
      accessView.row.hidden = admitted === null;
      accessView.group.hidden = admitted === null && !accessView.approval;
    }
    for (const node of connectionNodes) {
      const status = connected ? "Connected" : "Disconnected";
      if (node.classList.contains("settings-machine-card-status")) {
        node.textContent = `${status} · ${plural(board?.board.total ?? 0, "agent")}`;
        node.closest(".settings-machine-card")?.setAttribute("aria-label", `Machines, ${name()}, ${node.textContent}`);
      } else {
        const dot = el("span", "settings-status-dot"); dot.dataset.state = connected ? "reachable" : "offline";
        node.replaceChildren(dot, document.createTextNode(status));
      }
    }
    if (reconnectButton) {
      const refused = state?.phase === "error" && state.message.includes("refusing to connect");
      reconnectButton.disabled = state?.phase === "connecting" || refused;
      if (reconnectNote) reconnectNote.hidden = !refused;
    }
    if (reach) {
      const offline = peers.filter(peer => peer.reachability === "offline").length;
      const text = offline ? `${offline} offline` : peers.some(peer => peer.reachability === "degraded") ? "some slow" : "all reachable";
      reach.textContent = `${plural(peers.length + 1, "machine")} · ${plural(board?.board.total ?? 0, "agent")} · ${text}`;
    }
  }
  function animatePageSettle() {
    const mode = motionMode();
    if (mode === "still") return;
    if (mode === "reduced") {
      body.animate?.([{ opacity: 0 }, { opacity: 1 }], { duration: SPEC.fade.duration, easing: "ease-out" });
      return;
    }
    body.animate?.(
      [{ opacity: 0, transform: "translateY(4px)" }, { opacity: 1, transform: "none" }],
      { duration: Math.round((motionSeconds("quick") || 0.16) * 1000), easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
    );
  }
  function renderPage(animate = false) {
    clearInterval(latencyTimer);
    reconnectButton = null; reconnectNote = null; reach = null; accessView = null; textSizeUpdater = null;
    machineNameNodes = machineNameNodes.filter(node => index.contains(node));
    connectionNodes = connectionNodes.filter(node => index.contains(node));
    versionNodes = versionNodes.filter(node => index.contains(node));
    showSubtitle();
    title.textContent = selected === "machines" ? "Machines" : selected === "herdrupAccount" ? ACCOUNT_TITLE : selected === "accounts" ? "Accounts" : selected === "sharedAccess" ? guestPage ?? "Shared" : selected === "notifications" ? "Notifications" : selected === "voice" ? "Voice" : selected === "mcp" ? "MCP server" : selected === "typingLatency" ? "Typing latency" : selected === "appUpdates" ? "App updates" : "Text size";
    body.replaceChildren();
    if (animate) animatePageSettle();
    if (share && selected === "machines") { title.textContent = "Shared with you"; body.append(share.details()); return; }
    if (selected === "herdrupAccount") { body.append(herdrupAccount.root); void herdrupAccount.refresh(true); return; }
    if (selected === "accounts") { body.append(accounts.root); return; }
    if (selected === "sharedAccess") { body.append(guests.root); return; }
    if (selected === "notifications") { body.append(notifications.root); void notifications.refresh(); return; }
    if (selected === "voice" && voice) { body.append(voice.root); void voice.refresh(); void voiceKey?.refresh(); return; }
    if (selected === "mcp" && mcp) { body.append(mcp.root); void mcp.refresh(); return; }
    if (selected === "appUpdates" && appUpdatesShown) { body.append(appUpdates.root, appPreviewsGroup); void appPreviews.refresh(); return; }
    if (selected === "typingLatency") {
      const results = el("div");
      const instruction = el("p", "settings-latency-hint", "Type normally in a terminal, then come back here.");
      const refreshLatency = () => {
        const reports = typingLatency.snapshot();
        results.replaceChildren(...reports.map(item => {
          const block = el("div", "settings-latency-report");
          block.append(...latencyLines(item).map(line => el("p", "", line)));
          return group(item.host.toUpperCase(), [block]);
        }));
        if (!reports.length) results.append(group("", [el("p", "settings-latency-report", "No typing measured yet.")]));
      };
      const copy = button("Copy report", () => {
        const reportText = typingLatency.snapshot().map(item => [item.host, ...latencyLines(item)].join("\n")).join("\n\n");
        void Desk.gramCopyText(`herdrup typing latency — xterm render / overlay draw\n${reportText || "No typing measured yet."}`).then(() => { copy.textContent = "Copied"; }).catch(report);
      }); copy.className = "settings-plain-row action";
      const reset = button("Reset", () => { typingLatency.reset(); copy.textContent = "Copy report"; refreshLatency(); }); reset.className = "settings-plain-row action";
      body.append(instruction, results, group("REPORT", [copy, reset]));
      refreshLatency(); if (visible) latencyTimer = window.setInterval(refreshLatency, 1000);
      return;
    }
    if (selected === "textSize") {
      const updaters: Array<() => void> = [];
      for (const size of [
        { key: "app" as const, title: "App text — lists, menus & settings", sample: "The quick brown fox", read: uiFontScale, format: (v: number) => `${Math.round(v * 100)}%`, min: 0.9, max: 1.4, default: 1, step: 0.1, sliderStep: 0.1, change: changeUIFontScale },
        { key: "terminal" as const, title: "Terminal text — agent output", sample: "~ $ herdr", read: () => textSize("terminal"), format: (v: number) => `${v} pt`, min: 9, max: 24, default: 12.5, step: 1, sliderStep: 0.5, change: (delta: number | "reset") => changeTextSize("terminal", delta) },
      ]) {
        const preview = el("div", "settings-size-preview"), text = el("span", `settings-${size.key}-preview`, size.sample);
        const readout = el("span", "settings-size-readout");
        preview.append(text, readout);
        const sliderRow = el("div", "settings-size-slider-row");
        const slider = document.createElement("input");
        slider.type = "range";
        slider.className = "settings-size-slider";
        slider.min = String(size.min);
        slider.max = String(size.max);
        slider.step = String(size.sliderStep);
        slider.dataset.textControl = `${size.key}-slider`;
        slider.setAttribute("aria-label", size.title);
        slider.oninput = () => {
          const target = Number(slider.value);
          const current = size.read();
          const delta = size.key === "app" ? Math.round((target - current) * 10) / 10 : target - current;
          if (delta !== 0) {
            try { size.change(delta); } catch (error) { report(error); sync(); }
          }
        };
        sliderRow.append(slider);
        const controls = el("div", "settings-size-controls");
        const buttons: Array<{ btn: HTMLButtonElement; delta: number | "reset" }> = [];
        for (const [label, delta] of [["A−", -size.step], ["Reset", "reset"], ["A+", size.step]] as const) {
          const control = button(label, () => { try { size.change(delta); } catch (error) { report(error); } });
          control.classList.add("button-secondary");
          control.dataset.textControl = `${size.key}-${label}`;
          controls.append(control);
          buttons.push({ btn: control, delta });
        }
        const sync = () => {
          const val = size.read();
          readout.textContent = size.format(val);
          slider.value = String(val);
          if (size.key === "terminal") text.style.fontSize = `${val}px`;
          else text.style.fontSize = `${Math.round(val * 150) / 10}px`;
          for (const { btn, delta } of buttons) {
            btn.disabled = delta === "reset" ? val === size.default : delta < 0 ? val <= size.min : val >= size.max;
          }
        };
        sync();
        updaters.push(sync);
        body.append(group(size.title, [preview, sliderRow, controls]));
      }
      textSizeUpdater = () => { for (const sync of updaters) sync(); };
      return;
    }
    const hero = el("div", "settings-machine-hero"), label = el("h2", "settings-machine-hero-name", name());
    machineNameNodes.push(label); const connection = el("p", "settings-machine-connection"); connectionNodes.push(connection);
    hero.append(disc(88, name()), label, connection, versionLine());
    reconnectButton = button("Reconnect now", () => { void reconnect().catch(report); }); reconnectButton.className = "settings-plain-row action";
    reconnectNote = el("span", "settings-action-note", "verify the host key first");
    reconnectNote.hidden = true; reconnectButton.append(reconnectNote);
    const copy = button("Copy diagnostics", () => {
      void Desk.gramCopyText(`herdrup-desktop ${version}, host ${name()}`).then(() => {
        copy.textContent = "Copied"; window.setTimeout(() => { copy.textContent = "Copy diagnostics"; }, 2000);
      }).catch(report);
    }); copy.className = "settings-plain-row action";
    // The browser's: the access its live link was admitted under (a renewal may change it from the
    // approval's), then who approved it for this machine and until when (web/hosts.ts), when the
    // approval list still has it.
    const approvalRows = browserAccessRows(share ? null : access(), share !== null);
    let accessGroup: HTMLElement[] = [];
    if (approvalRows !== null) {
      const value = el("span", "settings-row-value"), row = info("Access", value);
      const box = group("ACCESS FROM THIS BROWSER", [row, ...approvalRows.map(([label, text]) => info(label, text))]);
      accessView = { row, value, group: box, approval: approvalRows.length > 0 };
      accessGroup = [box];
    }
    const host = offers();
    body.append(hero, ...accessGroup, ...(host.serverUpdate ? [updates.root] : []), group("CONNECTION", [reconnectButton, copy]), ...(host.federation ? [federation()] : []));
    if (host.federation) { reach = el("p", "settings-reach"); body.append(reach); }
    updateConnection();
  }
  function federation() {
    const rows: HTMLElement[] = [];
    for (const saved of statuses) {
      const item = el("div", "settings-federation-row");
      let status = saved.savedState === "disabled" ? "Disabled" : saved.savedState === "coordinator_disabled" ? "Coordinator off" : saved.hasFederationPolicy ? saved.federationReachability || "Connecting" : "Not federated";
      if (saved.peer) status += ` · ${plural(saved.peer.agentCount, "agent")}`;
      if (saved.stale) status += " (stale)";
      const lines = el("div", "settings-row-lines"); lines.append(el("strong", "", saved.displayLabel), el("span", "settings-row-subtitle", status));
      const change = button(busy === saved.profileID ? "Changing…" : saved.hasFederationPolicy ? "Unfederate" : "Federate", () => {
        if (saved.hasFederationPolicy) void setFederation(saved, false);
        else confirmFederation(saved);
      });
      change.classList.add("button-plain", "button-compact");
      change.disabled = state?.phase !== "connected" || !!busy || (saved.savedState === "disabled" && !saved.hasFederationPolicy);
      item.append(identityTile(saved.displayLabel), lines);
      if (saved.peer) item.append(peerBadge(saved.peer));
      item.append(change); rows.push(item);
    }
    for (const peer of peers.filter(peer => !statuses.some(saved => saved.profileID === peer.alias))) {
      const item = el("div", "settings-federation-row"), lines = el("div", "settings-row-lines");
      lines.append(el("strong", "", peer.label || peer.alias), el("span", "settings-row-subtitle", plural(peer.agentCount, "agent")));
      item.append(identityTile(peer.alias), lines, peerBadge(peer)); rows.push(item);
    }
    if (!rows.length) {
      const empty = el("div", "settings-federation-empty");
      empty.append(el("p", "", "No saved machines yet."), el("p", "settings-row-subtitle", "Save an SSH machine on your home box, then opt it into federation here.")); rows.push(empty);
    }
    if (federationError) rows.push(el("p", "settings-inline-error", federationError));
    rows.push(row("How to add a machine", "plus.circle", showFederationGuide));
    return group("FEDERATION", rows);
  }
  function peerBadge(peer: PeerSummary) {
    const badge = el("span", peer.reachability === "offline" ? "settings-peer-offline" : "settings-status-dot");
    badge.dataset.state = peer.reachability;
    badge.setAttribute("role", "img"); badge.setAttribute("aria-label", peer.reachability);
    if (peer.reachability === "offline") badge.append(glyph("wifi.slash", 11, "bold"));
    return badge;
  }
  function dialog(title: string) {
    openDialog?.close(); const modal = el("dialog", "settings-sheet");
    const header = el("header", "settings-sheet-header"); header.append(el("h2", "", title), button("Close", () => modal.close()));
    modal.append(header); document.body.append(modal); openDialog = modal;
    modal.addEventListener("close", () => { if (openDialog === modal) openDialog = null; modal.remove(); }, { once: true }); return modal;
  }
  function confirmFederation(saved: SavedMachineStatus) {
    const at = generation;
    const modal = dialog(`Federate ${saved.displayLabel}?`);
    modal.append(el("p", "", "Continuous federation gives the home box full SSH authority over this Herdr session. Confirm that this is the machine you intend to trust."));
    modal.append(button("Cancel", () => modal.close()), button("Federate", () => {
      modal.close(); if (at === generation) void setFederation(saved, true);
    })); modal.showModal();
  }
  async function setFederation(saved: SavedMachineStatus, enabled: boolean) {
    if (busy || !visible || state?.phase !== "connected") return;
    const at = generation; busy = saved.profileID; message.hidden = true; renderPage();
    try { await Desk.setMachineFederation(saved.profileID, enabled); }
    catch (error) { if (at === generation) report(error); }
    finally { if (at === generation) { busy = ""; renderPage(); } }
  }
  function showFederationGuide() {
    const modal = dialog("How to add a machine");
    for (const [title, text] of [
      ["Install Herdr", "Install the jerryfane/herdr fork on the other machine and start its Herdr server."],
      ["Connect over SSH", "Join it to your Tailscale tailnet (or another reachable network), check its SSH host key, and authorize your home box's SSH public key."],
      ["Save the machine", "On your home box run the command below. It saves an SSH profile without granting continuous federation access."],
      ["Opt in explicitly", "Tap Federate beside the saved machine here, or run herdr machine federate <label> on the home box. A remote identity change fails closed."],
    ]) { modal.append(el("h3", "", title), el("p", "", text)); }
    modal.append(el("pre", "", federationAddCommand), button("Copy command", () => { void Desk.gramCopyText(federationAddCommand).catch(report); }));
    modal.append(agentGuideFooter(federationAgentPrompt, glyph, report, () => modal.close())); modal.showModal();
  }
  async function refresh() {
    const at = ++generation; busy = ""; federationError = ""; machinesProblem = null;
    closeScope();
    // A share's Settings reads nothing of a machine: there is none of this device's own.
    if (share) { renderIndex(); renderPage(); return; }
    void openScope(at);
    // Federation is the desktop's (saved SSH machines): the browser reads none of it.
    const loadFed = offers().federation;
    const [saved, machines, remotePeers] = await Promise.allSettled([Desk.machine(), loadFed ? Desk.machineStatuses() : [], loadFed ? Desk.peers() : []]);
    if (at !== generation || !visible) return;
    machine = saved.status === "fulfilled" ? saved.value : null;
    statuses = machines.status === "fulfilled" ? machines.value : [];
    peers = remotePeers.status === "fulfilled" ? remotePeers.value : [];
    if (machines.status === "rejected") federationError = String(machines.reason);
    if (saved.status === "rejected") report(saved.reason);
    machinesProblem = federationError || (remotePeers.status === "rejected" ? String(remotePeers.reason) : "");
    guests.setMachines(name(), statuses, peers, machinesProblem);
    renderIndex(); renderPage();
  }
  events.machineStatusChanged.on(next => {
    if (!visible || share) return;
    statuses = next; federationError = ""; if (machinesProblem) machinesProblem = ""; guests.setMachines(name(), statuses, peers, machinesProblem);
    if (selected === "machines") renderPage();
  });
  let peerRead = 0;
  events.boardChanged.on(() => {
    if (!visible || share || state?.phase !== "connected" || !offers().federation) return;
    const at = generation, request = ++peerRead;
    void Desk.peers().then(next => {
      if (at !== generation || request !== peerRead || JSON.stringify(next) === JSON.stringify(peers)) return;
      peers = next;
      statuses = statuses.map(saved => ({ ...saved, peer: peers.find(peer => peer.alias === saved.profileID) ?? null }));
      if (machinesProblem) machinesProblem = federationError;
      guests.setMachines(name(), statuses, peers, machinesProblem);
      if (selected === "machines") renderPage();
    }).catch(error => { if (at === generation) report(error); });
  });
  for (const [id, onChanged] of [["settings-fold-agent-messages", onFoldAgentMessagesChanged], ["settings-show-details", onChatShowDetailsChanged]] as const) onChanged(on => {
    const toggle = index.querySelector<HTMLInputElement>(`#${id}`);
    if (toggle) toggle.checked = on;
  });
  onTextSizeChanged(() => {
    textSizeSummary.textContent = formatTextSizeSummary();
    if (!visible) return;
    if (selected === "textSize" && textSizeUpdater) {
      textSizeUpdater();
      return;
    }
    const focused = (document.activeElement as HTMLElement | null)?.dataset.textControl;
    renderPage();
    if (focused) body.querySelector<HTMLButtonElement>(`[data-text-control="${focused}"]`)?.focus();
  });
  renderIndex(); renderPage();
  return {
    /** Shows one page of Settings (the update notification's and the tray's App updates). */
    openPage(next: Page) { choose(next); },
    /** Refreshes the remote MCP connections list after an AI app is approved. */
    refreshMcp() { void mcp?.refreshRemote(); },
    /** Preserves an OAuth return problem for HerdrUp account settings across background reads. */
    setAccountProblem(problem: string) { herdrupAccount.setReturnProblem(problem); },
    /** `nextShare`: the Settings of a device viewing a share (main.ts, guest mode), the app's
     *  own settings with the share's card and page in place of the machine's. */
    show(show: boolean, nextState: ConnState, nextBoard: BoardUpdate | null, nextShare: ShareSettings | null = null) {
      const nextID = `${nextShare ? `share\0${nextShare.key}` : ""}\0${nextBoard?.machineID ?? ""}\0${nextBoard?.session ?? ""}`;
      // A web owner link's scope and ordinary-herdr state decide which sections the host offers.
      const prevOffers = offers(state, share), nextOffers = offers(nextState, nextShare);
      const reload = show && (!visible || identity !== nextID || state?.phase !== nextState.phase || JSON.stringify(prevOffers) !== JSON.stringify(nextOffers));
      if (nextShare && !shareLeaves.has(selected)) selected = "machines";
      if ((selected === "accounts" && !nextOffers.accounts) || (selected === "sharedAccess" && !nextOffers.sharedAccess)) selected = "machines";
      state = nextState; board = nextBoard; identity = nextID; visible = show; index.hidden = !show; page.hidden = !show; share = nextShare;
      if (!show) { generation++; busy = ""; openDialog?.close(); closeScope(); clearInterval(latencyTimer); }
      updateConnection();
      if (reload) {
        openDialog?.close(); message.hidden = true; machine = null; statuses = []; peers = []; renderIndex(); renderPage(); void refresh();
        void usageCount.refresh();
        if (served.notifications) void notifications.refresh();
      }
    },
  };
}

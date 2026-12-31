import { ChatFilePreview } from "./chatFilePreview";
import { READ_ERRORS, SECRET_FILE_MESSAGE } from "./chatFilePolicy";
import { decodeBase64, shareChatFile } from "./chatFileReader";
import { renderViewerError } from "./chatFileViewers";
import {
 chatFileFromPath,
 isSecretFilePath,
 locateChatFile,
 openViewer as defaultOpenViewer,
 setActiveChatFileToken,
 setActiveCommentSender,
 thumbnail as defaultThumbnail,
 thumbnailFailed,
 type ChatFile,
 type ChatFileKind,
 type ChatFileViewer,
 type CommentSender,
 type ViewerControl,
} from "./chatFiles";
import { openSiteTab, type OpenSiteTabOptions, type SiteInfo } from "./liveBrowser";
import { ChatToolFiles, noticeBanner } from "./chatToolFiles";
import { ChatToolPrompts } from "./chatToolPrompts";
import type { ChatToolTerminals } from "./chatToolTerminals";
import { mountToolsDivider } from "./chatToolsDivider";
import {
 PreviewHistory,
 classifyFileKind,
 extractChatFilesFromEntries,
 fileTabId,
 formatChatFileSubtitle,
 previewContentKind,
 type AttachmentSource,
 type ChatToolName,
 type PaneToolRequest,
 type PreviewFile,
 type RememberedTab,
 type Snapshot,
} from "./chatToolsModel";
import { Desk, events, type AgentView } from "./mygo";
import { subscribeSiteList } from "./siteWatch";
import { reconcileChildren } from "./motion";
import type { Entry } from "./interactionModel";
import { errorText } from "./errors";
import { showToast } from "./notices";
import { setBusy } from "./spinner";
import { isAndroidApp } from "./platform";
import "./chatTools.css";

interface Actions {
 changed(opts?: { focus?: boolean }): void;
 closedByUser?(): void;
 previewChanged?(path: string | undefined): void;
 tabsChanged?(tabs: readonly RememberedTab[], activeTabId: string): void;
 widthChanged?(width: number | undefined): void;
 expandedChanged?(expanded: boolean): void;
 scrollChanged?(tabId: string, scrollTop: number): void;
 listFiles?(): Promise<ChatFile[] | null>;
 siteSupported?(): Promise<boolean>;
 /** The web app cannot reach the agent's computer: a page the agent opens still gets its tab, which says so. */
 sitesNeedApp?: boolean;
 listSites?(): Promise<SiteInfo[]>;
 openSiteViewer?: (paneId: string, hostId: string, siteId?: string, opts?: OpenSiteTabOptions) => ChatFileViewer;
 sendComment?: CommentSender;
 agentName?: string;
 openViewer?: (file: ChatFile) => ChatFileViewer;
 thumbnail?: (file: ChatFile) => HTMLElement;
 initialWidth?: number;
 hostId?: string;
 paneId?: string;
 read(path: string): Promise<PreviewFile>;
 jump(id: string): void;
 latest(): void;
 reuse(text: string): void;
 earlier(): Promise<boolean>;
 terminalView: ChatToolTerminals;
}

type ToolTabKind = "files" | "prompts" | "terminal";

type PanelState = {
 openTabs?: readonly RememberedTab[];
 activeTabId?: string;
 expanded?: boolean;
 scrollPositions?: Readonly<Record<string, number>>;
};

type PreviewTab = {
 id: string;
 kind: "preview";
 title: string;
 icon: string;
 path: string;
 key: string;
 attachment?: AttachmentSource;
 viewer: ChatFilePreview;
 slot: HTMLElement;
 history: PreviewHistory;
 request: number;
 loaded: boolean;
 loading: boolean;
};

type PanelTab =
 | { id: string; kind: "file"; title: string; icon: string; file: ChatFile; viewer: ChatFileViewer | null; slot: HTMLElement }
 | { id: string; kind: "site"; title: string; icon: string; viewer: ChatFileViewer | null; slot: HTMLElement; port?: number; siteId?: string; label?: string; showingOtherSite?: boolean; /** Where an agent's site runs, which it opened by id. */ homePort?: number; /** An agent's request the user has not answered. */ asking?: boolean; /** What that request took the place of, hidden until the answer. */ before?: SiteTab }
 | PreviewTab
 | { id: `tool:${ToolTabKind}`; kind: ToolTabKind; title: string; icon: string };

type SiteTab = Extract<PanelTab, { kind: "site" }>;

const TOOL_TAB_META: Record<ToolTabKind, { title: string; icon: string }> = {
 files: { title: "Files", icon: "files" },
 prompts: { title: "Your messages", icon: "prompts" },
 terminal: { title: "Terminal", icon: "terminal" },
};

function part<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text?: string) {
 const node = document.createElement(tag);
 if (cls) node.className = cls;
 if (text !== undefined) node.textContent = text;
 return node;
}

function nameOf(path: string) {
 return path.slice(path.lastIndexOf("/") + 1) || path;
}

function kindIcon(kind: ChatFileKind): string {
 switch (kind) {
  case "pdf": return "pdf";
  case "page": return "page";
  case "image": return "preview";
  case "sheet": return "sheet";
  case "audio": return "media";
  case "video": return "video";
  case "archive": return "archive";
  default: return "document";
 }
}

function viewerControlIcon(ctrl: ViewerControl): string | null {
 switch (ctrl.icon) {
  case "chevron.left": return "back";
  case "chevron.right": return "next";
  case "minus": return "zoom-out";
  case "plus": return "reuse";
  case "minus.magnifyingglass": return "collapse";
  case "plus.magnifyingglass": return "expand-panel";
  case "magnifyingglass": return "zoom";
  case "arrow.down.circle": return "save";
  case "arrow.up.right": return "expand";
  case "square.and.arrow.up": return "share";
  case "text.alignleft": return "notes";
  case "chevron.left.forwardslash.chevron.right": return "source";
  case "desktopcomputer": return "desktop";
  case "iphone": return "phone";
  case "arrow.clockwise": return "reload";
  case "stop.circle": return "stop";
  case "play.fill": return "play";
  case "pause.fill": return "pause";
  case "speaker.slash.fill": return "mute";
  case "speaker.wave.2.fill": return "media";
  case "comment": return "prompts";
  case "chevron-left": return "back";
  default:
   if (ctrl.icon && /^[a-z0-9-]+$/.test(ctrl.icon)) return ctrl.icon;
   return null;
 }
}

function actionBtn(label: string, click: () => void, icon?: string, compact = false) {
 const b = part("button", "tool-action glass glass-control glass-pill");
 b.type = "button";
 if (icon) b.append(part("span", `tool-icon ti-${icon}`));
 if (compact) {
  b.title = label;
  b.setAttribute("aria-label", label);
 } else {
  b.append(part("span", "tool-label", label));
 }
 b.onclick = click;
 return b;
}

function headerIconBtn(id: string, label: string, icon: string, click: () => void) {
 const b = part("button", "panel-icon-btn");
 b.type = "button";
 b.dataset.headerButton = id;
 b.title = label;
 b.setAttribute("aria-label", label);
 b.append(part("span", `tool-icon ti-${icon}`));
 b.onclick = click;
 return b;
}

let lastInputWasKeyboard = false;
let modalityInstalled = false;

function installInputModalityTracker() {
 if (modalityInstalled || typeof document === "undefined" || typeof document.addEventListener !== "function") return;
 modalityInstalled = true;
 const onPointer = () => { lastInputWasKeyboard = false; };
 const onKey = (e: KeyboardEvent) => {
  if (e.key === "Shift" || e.key === "Control" || e.key === "Alt" || e.key === "Meta") return;
  lastInputWasKeyboard = true;
 };
 document.addEventListener("pointerdown", onPointer, true);
 document.addEventListener("mousedown", onPointer, true);
 document.addEventListener("touchstart", onPointer, { capture: true, passive: true });
 document.addEventListener("keydown", onKey, true);
}

/** Whether the most recent user input was a keyboard press rather than pointer/touch. */
export function hadKeyboardInput(): boolean {
 installInputModalityTracker();
 return lastInputWasKeyboard;
}

/** What a closed chat leaves behind while a page in its side panel runs on: the elements around the
 *  page stay in the document, where they are, because a frame that moves loads again. */
export interface KeptPanel {
 element: HTMLElement;
 body: HTMLElement;
 viewerPane: HTMLElement;
 /** By path. */
 files: Map<string, { slot: HTMLElement; viewer: ChatFileViewer }>;
}

export function discardPanel(panel: KeptPanel) {
 for (const { viewer } of panel.files.values()) viewer.dispose();
 panel.element.remove();
}

function removeOthers(parent: HTMLElement, keep: HTMLElement) {
 for (const child of [...parent.children]) if (child !== keep) child.remove();
}

/** Owned by one Detail. Content-centric side panel with one row of content tabs,
 *  the "Made in this chat" start page, floating item controls, and sheet mode on Android.
 *  Keeps each open tool/viewer mounted so switching tabs preserves state. */
export class ChatTools {
 readonly element: HTMLElement;
 private readonly scrim = part("div", "panel-sheet-scrim");
 private readonly sheetHandle = part("button", "panel-sheet-handle");
 private readonly header = part("header", "panel-header");
 private readonly body: HTMLElement;
 private readonly startPane = part("section", "tool-pane panel-start-pane");
 private readonly shortcuts = part("div", "panel-other-list");
 private shortcutsHaveBrowser?: boolean;
 private readonly startScroll = part("div", "panel-start-scroll");
 private readonly startBody = part("div", "panel-start-body");
 private readonly fileGrid = part("div", "panel-files-grid");
 private fileCards = new Map<string, { file: ChatFile; card: HTMLButtonElement; frame: HTMLElement; meta: HTMLElement }>();
 private readonly viewerPane: HTMLElement;
 /** Pages still running from the last visit, not yet asked for in this one. */
 private readonly keptFiles: KeptPanel["files"];
 /** Ends this panel's listeners on elements that may outlive it. */
 private readonly listening = new AbortController();
 /** The tab strip shrinks with the panel or the window. */
 private readonly headerSize = new ResizeObserver(() => this.scrollActiveTabIntoView());
 private readonly preview = part("section", "tool-pane");
 private readonly panels: Record<Exclude<ChatToolName, "browser">, HTMLElement>;
 private readonly floatBar = part("div", "panel-float-controls");
 /** While its bar is pressed, a viewer's new controls wait: the press would meet nothing. */
 private barPressed = false;
 private barWaits = false;
 private barRelease?: ReturnType<typeof setTimeout>;
 private readonly files: ChatToolFiles;
 private readonly prompts: ChatToolPrompts;
 private readonly removeDivider: () => void;

 private readonly openTabs: PanelTab[] = [];
 private activeId: string = "start";
 private lastNonStartId: string | undefined;
 private lastLoadedPreviewId: string | undefined;
 private expanded = false;
 private sheetMode = false;
 private sheetDetent: "half" | "full" = "half";
 private scrollPositions = new Map<string, number>();

 /** Fallback & server file list for "Made in this chat". */
 private serverFiles: ChatFile[] | null = null;
 private serverFilesSupported: boolean | null = null;
 private serverFilesLoading = false;
 private fallbackFiles?: ChatFile[];
 private toolMentionedPaths: Array<{ path: string; namedAt: number }> = [];
 private lastEntries: readonly Entry[] = [];

 private tab: ChatToolName = "preview";
 /** The machine file Preview is on: shown, still loading, or failed. Undefined for an attachment. */
 private previewPath: string | undefined;
 /** `previewPath` came from an earlier visit and is read when Preview first opens. */
 private previewUnread = false;
 private primedState?: PanelState & { tab: ChatToolName; previewPath?: string };
 private readonly viewToken: string;
 private readonly paneId: string;
 private readonly hostId: string;
 private activeLoad: { tabId: string; key: string; unsubscribe: () => void } | null = null;

 /** Step 4 Browser row & running local sites section appear only when capabilities.site_proxy is advertised. */
 private siteProxySupported = false;
 private siteProxyChecking = false;
 private siteProxyChecked = false;
 private runningSites: SiteInfo[] = [];
 private unsubSiteListChanged: (() => void) | null = null;
 private disposed = false;

 constructor(private readonly actions: Actions, view: AgentView, root: HTMLElement, kept?: KeptPanel) {
  this.element = kept?.element ?? part("aside", "chat-tools");
  this.body = kept?.body ?? part("div", "panel-body");
  this.viewerPane = kept?.viewerPane ?? part("section", "tool-pane panel-viewer-pane");
  this.keptFiles = kept?.files ?? new Map();
  if (kept) {
   this.element.className = "chat-tools";
   this.element.inert = false;
   delete this.element.dataset.sheet; delete this.element.dataset.sheetDetent;
   removeOthers(this.element, this.body);
   removeOthers(this.body, this.viewerPane);
  } else {
   this.body.append(this.viewerPane);
   this.element.append(this.body);
  }
  this.viewToken = view.token;
  this.paneId = actions.paneId ?? view.paneID ?? view.token;
  this.hostId = actions.hostId ?? "";

  this.panels = {
   preview: this.preview,
   terminal: part("section", "tool-pane"),
   prompts: part("section", "tool-pane"),
   files: part("section", "tool-pane"),
  };

  installInputModalityTracker();
  this.element.setAttribute("aria-label", "Side panel");
  this.element.tabIndex = -1;
  this.element.hidden = true;

  this.scrim.hidden = true;
  this.scrim.setAttribute("aria-hidden", "true");
  this.scrim.onclick = () => this.close();
  root.insertBefore(this.scrim, kept ? this.element : null);

  this.sheetHandle.type = "button";
  this.sheetHandle.setAttribute("aria-label", "Resize sheet");
  this.sheetHandle.append(part("span", "panel-sheet-pill"));
  this.bindSheetGestures();

  this.startPane.setAttribute("aria-label", "Made in this chat");
  this.startPane.hidden = true;
  this.shortcuts.setAttribute("role", "group");
  this.shortcuts.setAttribute("aria-label", "Tools");
  this.startScroll.append(this.startBody);
  this.startPane.append(this.shortcuts, this.startScroll);
  this.startScroll.addEventListener("scroll", () => this.recordScroll("start", this.startScroll.scrollTop), { passive: true });

  this.viewerPane.setAttribute("aria-label", "File viewer");
  this.viewerPane.hidden = true;

  this.panels.preview.setAttribute("aria-label", "Preview");
  this.panels.preview.hidden = true;
  this.panels.terminal.setAttribute("aria-label", "Terminal");
  this.panels.terminal.hidden = true;
  this.panels.prompts.setAttribute("aria-label", "Your messages");
  this.panels.prompts.hidden = true;
  this.panels.files.setAttribute("aria-label", "Files");
  this.panels.files.hidden = true;

  this.floatBar.setAttribute("role", "toolbar");
  this.floatBar.setAttribute("aria-label", "Item controls");
  this.floatBar.hidden = true;
  this.floatBar.addEventListener("pointerdown", () => this.holdBar());
  this.floatBar.addEventListener("click", () => this.releaseBar());

  this.panels.terminal.append(actions.terminalView.element);
  this.files = new ChatToolFiles(view, source => void this.read(source.name, source));
  this.prompts = new ChatToolPrompts({
   earlier: actions.earlier,
   jump: id => this.inChat(() => actions.jump(id)),
   reuse: text => this.inChat(() => actions.reuse(text)),
  });
  this.panels.files.append(this.files.element);
  this.panels.prompts.append(this.prompts.element);

  this.body.insertBefore(this.startPane, this.viewerPane);
  this.body.append(
   this.panels.preview,
   this.panels.files,
   this.panels.prompts,
   this.panels.terminal,
   this.floatBar,
  );
  this.element.insertBefore(this.sheetHandle, this.body);
  this.element.insertBefore(this.header, this.body);

  this.element.addEventListener("keydown", e => {
   if (e.key === "Escape" && !e.defaultPrevented && !this.panels.terminal.contains(e.target as Node)) {
    if (e.target instanceof HTMLInputElement && e.target.value) return;
    e.preventDefault();
    this.close();
   }
  }, { signal: this.listening.signal });

  if (isAndroidApp() || document.documentElement?.classList?.contains("platform-android")) {
   this.setSheetMode(true, "half");
  }

  this.renderStartPage();
  this.renderHeader();
  this.headerSize.observe(this.header);
  this.removeDivider = mountToolsDivider(root, this.element, {
   initialWidth: actions.initialWidth,
   onWidthChange: w => this.actions.widthChanged?.(w),
  });
 }

 get activeTab(): ChatToolName { return this.tab; }
 get activeTabId(): string { return this.activeId; }
 get isExpanded(): boolean { return this.expanded; }
 get docked() { return !this.element.hidden && this.activeId === "tool:terminal"; }
 get wouldOverlay() { return this.sheetMode || getComputedStyle(this.element).getPropertyValue("--tools-overlay").trim() === "1"; }
 get overlays() { return !this.element.hidden && (this.wouldOverlay || this.expanded); }
 get currentPreviewPath(): string | undefined { return this.previewPath; }

 get rememberedTabs(): RememberedTab[] {
  const out: RememberedTab[] = [];
  for (const t of this.openTabs) {
   if (t.kind === "file") {
    if (isSecretFilePath(t.file.path)) continue;
    const { viewToken: _omit, ...persisted } = t.file;
    out.push({ kind: "file", file: persisted });
   } else if (t.kind === "site" && t.port && Number.isInteger(t.port) && t.port >= 1 && t.port <= 65535) {
    out.push({ kind: "site", port: t.port, ...(t.label ? { label: t.label } : {}) });
   } else if (t.kind === "preview" && !t.attachment) {
    if (!isSecretFilePath(t.path)) out.push({ kind: "preview", path: t.path });
   } else if (t.kind === "files" || t.kind === "prompts" || t.kind === "terminal") out.push({ kind: "tool", tool: t.kind });
  }
  return out;
 }

 hasPreviewPath(path: string): boolean {
  const active = this.openTabs.find(t => t.id === this.activeId);
  if (active?.kind === "preview") {
   const cur = active.history.current;
   return !!cur && !cur.attachment && cur.path === path;
  }
  return this.openTabs.some(t => t.kind === "preview" && !t.attachment && t.path === path && !!t.history.current);
 }

 prime(
  tab: ChatToolName,
  previewPath?: string,
  extra?: PanelState,
 ) {
  this.tab = tab;
  this.previewPath = previewPath;
  this.previewUnread = !!previewPath;
  this.primedState = { tab, previewPath, ...extra };
 }

 setSheetMode(enabled: boolean, detent: "half" | "full" = this.sheetDetent) {
  this.sheetMode = enabled;
  this.sheetDetent = detent;
  if (enabled) this.element.classList.add("is-sheet");
  else this.element.classList.remove("is-sheet");
  if (enabled) {
   this.element.dataset.sheet = "true";
   this.element.dataset.sheetDetent = detent;
  } else {
   delete this.element.dataset.sheet;
   delete this.element.dataset.sheetDetent;
  }
  this.syncScrim();
 }

 setExpanded(expanded: boolean) {
  if (this.sheetMode) {
   this.sheetDetent = expanded ? "full" : "half";
   this.element.dataset.sheetDetent = this.sheetDetent;
   this.expanded = expanded;
  } else {
   this.expanded = expanded;
   if (expanded) this.element.classList.add("is-expanded");
   else this.element.classList.remove("is-expanded");
  }
  this.actions.expandedChanged?.(expanded);
  this.renderHeader();
  this.actions.changed({ focus: false });
 }

 private bindViewToken(file: ChatFile): ChatFile {
  if (!this.viewToken || file.viewToken === this.viewToken) return file;
  return { ...file, viewToken: this.viewToken };
 }

 setChatFiles(files: readonly ChatFile[] | null) {
  this.serverFiles = files ? files.filter(f => !isSecretFilePath(f.path)).map(f => this.bindViewToken(f)) : null;
  this.renderStartPage();
 }

 findChatFile(path: string): ChatFile | undefined {
  if (isSecretFilePath(path)) return undefined;
  return this.currentFiles().find(f => f.path === path);
 }

 private currentFiles(): readonly ChatFile[] {
  if (this.serverFiles) return this.serverFiles;
  // The prompt panel can page through long transcripts. Only scan replies
  // for files if something actually needs the fallback gallery.
  return this.fallbackFiles ??= extractChatFilesFromEntries(
   this.lastEntries,
   { paneId: this.paneId, hostId: this.hostId, viewToken: this.viewToken },
   this.toolMentionedPaths,
  ).filter(f => !isSecretFilePath(f.path));
 }

 toggle() {
  if (!this.element.hidden) {
   this.close();
   return;
  }
  if (this.openTabs.length === 0 && this.primedState) {
   const primed = this.primedState;
   this.primedState = undefined;
   if (primed.openTabs?.length) {
    this.restoreState(primed);
    return;
   }
   if (primed.tab === "preview" && primed.previewPath) {
    void this.read(primed.previewPath);
    return;
   }
   if (primed.tab !== "preview") {
    this.openTool(primed.tab);
    return;
   }
  }
  if (this.previewUnread && this.previewPath) {
   void this.read(this.previewPath);
   return;
  }
  if (this.openTabs.length > 0 && this.activeId !== "start") {
   this.activateTab(this.activeId);
   return;
  }
  this.openStartPage();
 }

 /** Explicit user close (X, Escape, or toggle off). */
 close() {
  if (this.element.hidden) return;
  this.files.hide();
  this.prompts.hide();
  this.element.inert = true;
  this.element.hidden = true;
  this.syncScrim();
  this.syncSiteWatch();
  this.actions.closedByUser?.();
  this.actions.changed();
 }

 /** Non-user hide (mode switch, Topics sidebar, covering topic, narrow overlay jump). */
 hide() {
  if (this.element.hidden) return;
  this.files.hide();
  this.prompts.hide();
  this.element.inert = true;
  this.element.hidden = true;
  this.syncScrim();
  this.syncSiteWatch();
  this.actions.changed({ focus: false });
 }

 openStartPage(opts: { focus?: boolean } = {}) {
  if (this.activeId !== "start") this.lastNonStartId = this.activeId;
  this.activeId = "start";
  this.element.inert = false;
  this.element.hidden = false;
  this.syncScrim();
  this.refreshServerFilesIfNeeded();
  this.refreshSiteSupportIfNeeded();
  this.syncSiteWatch();
  this.renderStartPage();
  this.syncVisiblePane();
  this.renderHeader();
  this.renderFloatingControls();
  this.restoreScroll("start", this.startScroll);
  this.notifyTabsChanged();
  this.actions.changed(opts);
  if (opts.focus !== false && this.overlays && !this.element.contains(document.activeElement)) {
   if (hadKeyboardInput()) {
    this.header.querySelector<HTMLButtonElement>("button")?.focus();
   } else {
    this.element.focus({ preventScroll: true });
   }
  }
 }

 private mountFileViewer(tab: Extract<PanelTab, { kind: "file" }>) {
  setActiveChatFileToken(this.viewToken);
  if (tab.file.otherPath) {
   this.locateFile(tab);
   return;
  }
  const factory = this.actions.openViewer ?? defaultOpenViewer;
  const viewer = factory(tab.file);
  tab.slot.replaceChildren(viewer.element);
  this.useFileViewer(tab, viewer);
 }

 /** Says that the file opens until the agent's machine has told at which of its two paths it is. */
 private locateFile(tab: Extract<PanelTab, { kind: "file" }>) {
  const status = part("div", "tool-empty");
  status.setAttribute("role", "status");
  status.append(part("span", "", `Opening ${nameOf(tab.file.path)}…`));
  const closed = new AbortController();
  tab.viewer = { element: status, controls: () => [], onControlsChanged() {}, dispose: () => closed.abort() };
  tab.slot.replaceChildren(status);
  // The tab keeps both paths until one is known, so that another try asks for both again.
  const failed = (err: unknown) => {
   if (closed.signal.aborted) return;
   status.className = "cf-viewer";
   renderViewerError(status, "This file could not be opened.", err, { onRetry: () => this.locateFile(tab) });
  };
  void locateChatFile(tab.file, path => this.findChatFile(path)).then(found => {
   if (!found) failed(new Error(READ_ERRORS.notFound));
   else if (!closed.signal.aborted) this.placeFile(tab, this.bindViewToken(found));
  }, failed);
 }

 /** Shows `file` in `tab`, or in the tab of its own path where `tab` is. Never opens a closed panel. */
 private placeFile(tab: Extract<PanelTab, { kind: "file" }>, file: ChatFile) {
  const open = this.openTabs.length;
  const place = this.ensureFileTab(file);
  if (this.openTabs.length > open) this.openTabs.splice(this.openTabs.indexOf(tab) + 1, 0, this.openTabs.pop()!);
  this.showFile(place, file);
  if (place !== tab) {
   if (this.lastNonStartId === tab.id) this.lastNonStartId = place.id;
   if (this.activeId === tab.id) {
    this.activeId = place.id;
    this.setPreviewPath(file.path);
   }
   this.closeTab(tab.id);
  } else {
   this.renderHeader();
   this.notifyTabsChanged();
  }
  this.syncVisiblePane();
  this.renderFloatingControls();
 }

 private showFile(tab: Extract<PanelTab, { kind: "file" }>, file: ChatFile) {
  tab.viewer?.dispose();
  tab.file = file;
  tab.title = file.title || nameOf(file.path);
  tab.icon = kindIcon(file.kind);
  this.mountFileViewer(tab);
 }

 private useFileViewer(tab: Extract<PanelTab, { kind: "file" }>, viewer: ChatFileViewer) {
  setActiveCommentSender(this.actions.sendComment ?? null);
  tab.viewer = viewer;
  viewer.onControlsChanged(() => {
   if (this.activeId === tab.id) {
    const hasTopShare = !!this.header.querySelector('button[aria-label="Share"]');
    const wantTopShare = viewer.controls().length > 0;
    if (hasTopShare !== wantTopShare) this.renderHeader();
    if (this.barPressed) this.barWaits = true;
    else this.renderFloatingControls();
   }
  });
 }

 private ensureFileTab(file: ChatFile): Extract<PanelTab, { kind: "file" }> {
  const bound = this.bindViewToken(file);
  const id = fileTabId(bound.path);
  const existing = this.openTabs.find((t): t is Extract<PanelTab, { kind: "file" }> => t.kind === "file" && t.id === id);
  if (existing) return existing;
  const kept = this.keptFiles.get(bound.path);
  this.keptFiles.delete(bound.path);
  const slot = kept?.slot ?? part("div", "panel-file-slot");
  slot.dataset.tabId = id;
  slot.hidden = true;
  slot.addEventListener("scroll", () => this.recordScroll(id, slot.scrollTop), { passive: true, signal: this.listening.signal });
  if (!kept) this.viewerPane.append(slot);
  const created: Extract<PanelTab, { kind: "file" }> = {
   id,
   kind: "file",
   title: bound.title || nameOf(bound.path),
   icon: kindIcon(bound.kind),
   file: bound,
   viewer: null,
   slot,
  };
  this.openTabs.push(created);
  if (kept) {
   setActiveChatFileToken(this.viewToken);
   this.useFileViewer(created, kept.viewer);
   kept.viewer.resume?.(bound);
  }
  return created;
 }

 private ensureRememberedSiteTab(port: number, label?: string): Extract<PanelTab, { kind: "site" }> {
  const id = `site:port:${port}`;
  const existing = this.openTabs.find((t): t is Extract<PanelTab, { kind: "site" }> => t.id === id && t.kind === "site");
  if (existing) return existing;
  const slot = part("div", "panel-file-slot");
  slot.dataset.tabId = id;
  slot.hidden = true;
  this.viewerPane.append(slot);
  const created: Extract<PanelTab, { kind: "site" }> = {
   id,
   kind: "site",
   title: label || `localhost:${port}`,
   icon: "page",
   viewer: null,
   slot,
   port,
   label,
  };
  this.openTabs.push(created);
  return created;
 }

 private async fetchRunningSites(): Promise<SiteInfo[]> {
  if (this.actions.listSites) {
   try { return await this.actions.listSites(); } catch { return []; }
  }
  try {
   const res = await Desk.siteList(this.viewToken);
   return (res?.sites ?? []) as unknown as SiteInfo[];
  } catch {
   return [];
  }
 }

 private updateSiteTitle(tab: SiteTab, host: string | null, port?: number, siteId?: string) {
  if (host === null && siteId && siteId === tab.siteId) tab.homePort = port;
  // A local site other than the tab's own, typed into its address bar. The port tells them apart: a
  // server that starts again there gets a new id. The id does until the tab's own site has shown.
  const home = tab.port ?? tab.homePort;
  const own = home ? port === home : !tab.siteId || siteId === tab.siteId;
  const other = host === null && port && !own ? `localhost:${port}` : "";
  tab.showingOtherSite = host !== null || other !== "";
  tab.title = host || other || tab.label || (tab.port ? `localhost:${tab.port}` : "Website");
  this.renderHeader();
 }

 private connectRememberedSiteTab(tab: Extract<PanelTab, { kind: "site" }>) {
  const port = tab.port;
  if (!port) return;
  const status = part("div", "tool-empty");
  status.setAttribute("role", "status");
  status.append(part("span", "", `Checking localhost:${port}…`));
  tab.slot.replaceChildren(status);
  void this.fetchRunningSites().then(sites => {
   if (!this.openTabs.includes(tab) || tab.viewer) return;
   const match = sites.find(s => s.port === port);
   if (match) {
    setActiveChatFileToken(this.viewToken);
    setActiveCommentSender(this.actions.sendComment ?? null);
    const factory = this.actions.openSiteViewer ?? openSiteTab;
    const viewer = factory(this.viewToken || this.paneId, this.hostId, match.id, {
     onSiteChanged: (host, port) => this.updateSiteTitle(tab, host, port),
     embedControlsInHost: true,
     onSendComment: this.actions.sendComment,
    });
    tab.siteId = match.id;
    tab.label = tab.label || match.host_label || match.process || `localhost:${port}`;
    tab.title = tab.label;
    tab.viewer = viewer;
    tab.slot.replaceChildren(viewer.element);
    viewer.onControlsChanged(() => {
     if (this.activeId === tab.id) this.renderFloatingControls();
    });
    if (this.activeId === tab.id) {
     this.renderHeader();
     this.renderFloatingControls();
    }
    return;
   }
   const offline = part("div", "tool-empty");
   offline.setAttribute("role", "status");
   const heading = part("strong", "", tab.label || `localhost:${port}`);
   const msg = part("span", "", `This local site on port ${port} is not running.`);
   const retry = actionBtn("Try again", () => this.connectRememberedSiteTab(tab), "reload");
   offline.append(heading, msg, retry);
   tab.slot.replaceChildren(offline);
  });
 }

 openChatFile(file: ChatFile, opts: { focus?: boolean } = {}) {
  if (isSecretFilePath(file.path)) {
   showToast({ title: SECRET_FILE_MESSAGE });
   return;
  }
  const bound = this.bindViewToken(file);
  const tab = this.ensureFileTab(bound);
  this.showFile(tab, bound);
  this.tab = "preview";
  this.setPreviewPath(bound.path);
  this.activateTab(tab.id, opts);
 }

 openBrowser(
  opts: {
   siteId?: string;
   port?: number;
   label?: string;
   initialUrl?: string;
   agentOpened?: { agentName: string };
   focus?: boolean;
  } = {},
 ) {
  setActiveChatFileToken(this.viewToken);
  setActiveCommentSender(this.actions.sendComment ?? null);
  const id = opts.port ? `site:port:${opts.port}` : opts.siteId ? `site:${opts.siteId}` : "site:browser";
  let existing = this.openTabs.find((t): t is SiteTab => t.id === id && t.kind === "site");
  let replaced: SiteTab | undefined;
  if (existing && (opts.initialUrl || opts.agentOpened || (opts.siteId && existing.showingOtherSite))) {
   // An agent only asks, so what is open stays until the user answers.
   if (opts.agentOpened && opts.initialUrl) replaced = existing;
   else this.closeTab(existing.id);
   existing = undefined;
  }
  if (!existing) {
   const slot = part("div", "panel-file-slot");
   slot.dataset.tabId = id;
   const created: SiteTab = {
    id,
    kind: "site",
    title: opts.label || (opts.port ? `localhost:${opts.port}` : "Website"),
    icon: "page",
    viewer: null,
    slot,
    ...(opts.port ? { port: opts.port } : {}),
    ...(opts.siteId ? { siteId: opts.siteId } : {}),
    ...(opts.label ? { label: opts.label } : {}),
    ...(opts.agentOpened && opts.initialUrl ? { asking: true } : {}),
   };
   const factory = this.actions.openSiteViewer ?? openSiteTab;
   const viewer = factory(this.viewToken || this.paneId, this.hostId, opts.siteId, {
    onSiteChanged: (host, port, siteId) => this.updateSiteTitle(created, host, port, siteId),
    initialUrl: opts.initialUrl,
    agentOpened: opts.agentOpened,
    onAgentAnswered: open => this.agentAnswered(created, open),
    embedControlsInHost: true,
    onSendComment: this.actions.sendComment,
   });
   created.viewer = viewer;
   slot.append(viewer.element);
   this.viewerPane.append(slot);
   viewer.onControlsChanged(() => {
    if (this.activeId === id) this.renderFloatingControls();
   });
   if (replaced) {
    this.openTabs[this.openTabs.indexOf(replaced)] = created;
    if (replaced.asking) {
     created.before = replaced.before;
     replaced.before = undefined;
     this.disposeSite(replaced);
    } else {
     created.before = replaced;
     replaced.slot.hidden = true;
    }
   } else {
    this.openTabs.push(created);
   }
   existing = created;
  }
  this.tab = "browser";
  this.activateTab(existing.id, { focus: opts.focus });
 }

 private agentAnswered(tab: SiteTab, open: boolean) {
  const at = this.openTabs.indexOf(tab);
  if (at < 0) return;
  tab.asking = false;
  const before = tab.before;
  if (!before) {
   // The web app has no site to show in its place.
   if (!open && this.actions.sitesNeedApp) this.closeTab(tab.id);
   return;
  }
  tab.before = undefined;
  if (open) {
   this.disposeSite(before);
   return;
  }
  this.disposeSite(tab);
  this.openTabs[at] = before;
  if (this.activeId === before.id) this.activateTab(before.id, { focus: false });
  else this.renderHeader();
 }

 private disposeSite(tab: SiteTab) {
  tab.viewer?.dispose();
  tab.slot.remove();
  if (tab.before) this.disposeSite(tab.before);
 }

 openTool(tab: ChatToolName, opts?: { focus?: boolean }) {
  if (tab === "browser") {
   this.openBrowser({ focus: opts?.focus });
   return;
  }
  if (tab === "preview") {
   if (this.previewUnread && this.previewPath) {
    void this.read(this.previewPath, undefined, opts);
    return;
   }
   const existingPreview = this.openTabs.find(t => t.kind === "preview" || t.kind === "file");
   if (existingPreview) {
    this.activateTab(existingPreview.id, opts);
   } else {
    this.openStartPage(opts);
   }
   return;
  }
  const id: `tool:${ToolTabKind}` = `tool:${tab}`;
  if (!this.openTabs.some(t => t.id === id)) {
   const meta = TOOL_TAB_META[tab];
   this.openTabs.push({ id, kind: tab, title: meta.title, icon: meta.icon });
  }
  this.tab = tab;
  this.activateTab(id, opts);
 }

 showRequest(request: PaneToolRequest) {
  if (request.tool === "preview") {
   if (request.path && !isSecretFilePath(request.path)) {
    this.restoreLastVisit();
    const namedAt = request.requestedAtMs || Date.now();
    this.toolMentionedPaths.push({ path: request.path, namedAt });
    this.fallbackFiles = undefined;
    const file = this.findChatFile(request.path) ?? chatFileFromPath(request.path, {
     paneId: this.paneId,
     hostId: this.hostId,
     viewToken: this.viewToken,
     namedAt,
    });
    this.openChatFile(file, { focus: false });
   }
   return;
  }
  if (request.tool === "terminal") {
   this.restoreLastVisit();
   this.openTool("terminal", { focus: false });
   void this.actions.terminalView.selectTerminal(request.terminalID, { focus: false });
   return;
  }
  if (request.tool === "browser") {
   const openIfAllowed = () => {
    // The answer can come after the chat was left: its running pages wait for the next visit then.
    if ((!this.siteProxySupported && !this.actions.sitesNeedApp) || this.disposed) return;
    this.restoreLastVisit();
    this.openBrowser({
     siteId: request.siteID,
     initialUrl: request.url,
     // The web app can only say what was asked, also when the server kept the address back.
     agentOpened: request.url || (this.actions.sitesNeedApp && !request.siteID)
      ? { agentName: request.agentName || this.actions.agentName || "Agent" }
      : undefined,
     focus: false,
    });
   };
   if (this.siteProxyChecked) {
    openIfAllowed();
   } else {
    const check = this.actions.siteSupported ?? (() => Desk.siteSupported(this.viewToken).catch(() => false));
    void check()
     .then(supported => {
      this.siteProxySupported = Boolean(supported);
      this.siteProxyChecked = true;
      openIfAllowed();
     })
     .catch(() => {
      this.siteProxySupported = false;
      this.siteProxyChecked = true;
     });
   }
   return;
  }
  this.restoreLastVisit();
  this.openTool(request.tool, { focus: false });
 }

 /** The last visit's tabs come back beside what the agent opens, with their running pages. Not
  *  before something opens: the next toggle shows the last visit as it was. */
 private restoreLastVisit() {
  if (this.openTabs.length > 0 || !this.primedState) return;
  this.restoreTabs(this.primedState);
  this.primedState = undefined;
 }

 restoreState(plan: PanelState) {
  this.restoreTabs(plan);
  const { activeTabId } = plan;
  if (activeTabId === "start") {
   this.openStartPage({ focus: false });
  } else if (activeTabId && this.openTabs.some(t => t.id === activeTabId)) {
   this.activateTab(activeTabId, { focus: false });
  } else if (this.openTabs.length > 0) {
   this.activateTab(this.openTabs[this.openTabs.length - 1]!.id, { focus: false });
  }
 }

 /** All of `plan` but which tab is active. */
 private restoreTabs(plan: PanelState): void {
  if (plan.scrollPositions) {
   for (const [k, v] of Object.entries(plan.scrollPositions)) {
    this.scrollPositions.set(k, v);
   }
  }
  if (plan.expanded !== undefined) {
   this.expanded = plan.expanded;
   if (plan.expanded && !this.sheetMode) this.element.classList.add("is-expanded");
   else this.element.classList.remove("is-expanded");
   if (this.sheetMode) {
    this.sheetDetent = plan.expanded ? "full" : "half";
    this.element.dataset.sheetDetent = this.sheetDetent;
   }
  }
  for (const item of plan.openTabs ?? []) {
   if (item.kind === "file") {
    if (!isSecretFilePath(item.file.path)) this.ensureFileTab(item.file);
   } else if (item.kind === "site") {
    this.ensureRememberedSiteTab(item.port, item.label);
   } else if (item.kind === "tool") {
    const id: `tool:${ToolTabKind}` = `tool:${item.tool}`;
    if (!this.openTabs.some(t => t.id === id)) {
     const meta = TOOL_TAB_META[item.tool];
     this.openTabs.push({ id, kind: item.tool, title: meta.title, icon: meta.icon });
    }
   } else if (item.kind === "preview") {
    if (!isSecretFilePath(item.path)) this.ensurePreviewTab(item.path);
   }
  }
  // A page without a tab could not be stopped.
  for (const { viewer, slot } of this.keptFiles.values()) { viewer.dispose(); slot.remove(); }
  this.keptFiles.clear();
 }

 update(entries: readonly Entry[], more: boolean) {
  this.prompts.update(entries, more);
  if (entries !== this.lastEntries) {
   this.lastEntries = entries;
   this.fallbackFiles = undefined;
   if (!this.serverFiles && this.activeId === "start" && !this.element.hidden) {
    this.renderStartPage();
   }
  }
 }

 reset() {
  this.cancelActiveLoad();
  this.previewUnread = false;
  this.disposeOpenTabs();
  this.openTabs.length = 0;
  this.activeId = "start";
  this.lastNonStartId = undefined;
  this.lastLoadedPreviewId = undefined;
  this.serverFiles = null;
  this.fallbackFiles = undefined;
  this.toolMentionedPaths = [];
  this.lastEntries = [];
  this.scrollPositions.clear();
  this.preview.replaceChildren();
  this.files.reset();
  this.prompts.reset();
  this.setPreviewPath(undefined);
  this.renderStartPage();
  this.renderHeader();
  this.renderFloatingControls();
 }

 /** Closes the panel. What it returns runs on until a panel is made with it, or `discardPanel`. */
 dispose(): KeptPanel | null {
  if (this.disposed) return null;
  this.disposed = true;
  this.listening.abort();
  this.headerSize.disconnect();
  this.unsubSiteListChanged?.();
  this.unsubSiteListChanged = null;
  this.cancelActiveLoad();
  for (let i = this.openTabs.length - 1; i >= 0; i--) {
   const tab = this.openTabs[i]!;
   if (tab.kind !== "file" || !tab.viewer?.suspend?.()) continue;
   tab.slot.hidden = true;
   this.keptFiles.set(tab.file.path, { slot: tab.slot, viewer: tab.viewer });
   this.openTabs.splice(i, 1);
  }
  this.disposeOpenTabs();
  this.openTabs.length = 0;
  this.files.dispose();
  this.prompts.hide();
  this.prompts.reset();
  this.scrim.remove();
  this.removeDivider();
  return this.keptFiles.size ? { element: this.element, body: this.body, viewerPane: this.viewerPane, files: this.keptFiles } : null;
 }

 private disposeOpenTabs() {
  for (const t of this.openTabs) {
   if (t.kind === "site") {
    this.disposeSite(t);
   } else if (t.kind === "file") {
    t.viewer?.dispose();
    t.slot.remove();
   } else if (t.kind === "preview") {
    t.request++;
    this.releaseMediaUrls(t.history.mediaUrls());
    t.viewer.dispose();
    t.slot.remove();
   }
  }
 }

 private ensurePreviewTab(path: string, attachment?: AttachmentSource): PreviewTab {
  const tabKey = attachment ? `\0gram:${attachment.key}` : path;
  const tabId = `preview:${tabKey}`;
  const existing = this.openTabs.find((t): t is PreviewTab => t.id === tabId && t.kind === "preview");
  if (existing) return existing;
  const displayName = attachment?.name ?? nameOf(path);
  const slot = part("div", "panel-file-slot");
  slot.dataset.tabId = tabId;
  slot.hidden = true;
  this.preview.append(slot);
  const created: PreviewTab = {
   id: tabId,
   kind: "preview",
   title: displayName,
   icon: kindIcon(classifyFileKind(displayName)),
   path: attachment?.name ?? path,
   key: tabKey,
   attachment,
   viewer: new ChatFilePreview(),
   slot,
   history: new PreviewHistory(),
   request: 0,
   loaded: false,
   loading: false,
  };
  this.openTabs.push(created);
  return created;
 }

 refreshAgentFiles() {
  if (!this.actions.listFiles) return;
  this.serverFilesLoading = true;
  void this.actions.listFiles().then(list => {
   this.serverFilesLoading = false;
   if (list === null) {
    this.serverFiles = null;
    this.serverFilesSupported = false;
   } else {
    this.serverFiles = list.filter(f => !isSecretFilePath(f.path)).map(f => this.bindViewToken(f));
    this.serverFilesSupported = true;
   }
   if (this.activeId === "start") this.renderStartPage();
  }).catch(() => {
   this.serverFilesLoading = false;
  });
 }

 private refreshServerFilesIfNeeded() {
  if (!this.actions.listFiles || this.serverFilesLoading || this.serverFilesSupported !== null) return;
  this.refreshAgentFiles();
 }

 private releaseMediaUrls(urls: string[]) {
  if (urls.length === 0) return;
  void Desk.releaseChatMedia(urls).catch(() => {});
 }

 private cancelActiveLoad(replacingKey?: string) {
  const active = this.activeLoad;
  if (!active) return;
  this.activeLoad = null;
  active.unsubscribe();
  if (replacingKey !== undefined && active.key === replacingKey) return;
  void Desk.cancelChatFilePreview(this.viewToken, active.key).catch(() => {});
 }

 private setPreviewPath(path: string | undefined) {
  this.previewPath = path;
  this.actions.previewChanged?.(path);
 }

 private notifyTabsChanged() {
  this.actions.tabsChanged?.(this.rememberedTabs, this.activeId);
 }

 private recordScroll(tabId: string, scrollTop: number) {
  this.scrollPositions.set(tabId, scrollTop);
  this.actions.scrollChanged?.(tabId, scrollTop);
 }

 private restoreScroll(tabId: string, el: HTMLElement) {
  const saved = this.scrollPositions.get(tabId);
  if (saved !== undefined && saved > 0) el.scrollTop = saved;
 }

 private syncScrim() {
  this.scrim.hidden = !this.sheetMode || this.element.hidden;
 }

 private activateTab(id: string, opts: { focus?: boolean } = {}) {
  const target = this.openTabs.find(t => t.id === id);
  if (!target) {
   this.openStartPage(opts);
   return;
  }
  this.activeId = id;
  this.lastNonStartId = id;
  if (target.kind === "file") {
   if (!target.viewer) this.mountFileViewer(target);
   this.tab = "preview";
   this.setPreviewPath(target.file.path);
  } else if (target.kind === "site") {
   if (!target.viewer && target.port) this.connectRememberedSiteTab(target);
   this.tab = "browser";
  } else if (target.kind === "preview") {
   if (!target.loaded && !target.loading) {
    void this.read(target.path, target.attachment, opts);
    return;
   }
   this.tab = "preview";
   const snap = target.history.current ?? target.history.latest(target.key);
   if (snap) {
    target.history.visit(snap);
    this.setPreviewPath(snap.attachment ? undefined : snap.path);
   } else {
    this.setPreviewPath(target.attachment ? undefined : target.path);
   }
  } else {
   this.tab = target.kind;
  }

  this.element.inert = false;
  this.element.hidden = false;
  this.syncScrim();
  this.syncSiteWatch();
  this.syncVisiblePane();
  this.renderHeader();
  this.renderFloatingControls();
  if (target.kind === "file") {
   this.restoreScroll(id, target.slot);
  }
  this.notifyTabsChanged();
  this.actions.changed(opts);
  if (opts.focus !== false && this.overlays && !this.element.contains(document.activeElement)) {
   if (hadKeyboardInput()) {
    this.header.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]')?.focus();
   } else {
    this.element.focus({ preventScroll: true });
   }
  }
 }

 private closeTab(id: string) {
  const idx = this.openTabs.findIndex(t => t.id === id);
  if (idx < 0) return;
  const [removed] = this.openTabs.splice(idx, 1);
  if (removed?.kind === "site") {
   this.disposeSite(removed);
  } else if (removed?.kind === "file") {
   removed.viewer?.dispose();
   removed.slot.remove();
  } else if (removed?.kind === "preview") {
   removed.request++;
   if (this.activeLoad?.tabId === removed.id) this.cancelActiveLoad();
   this.releaseMediaUrls(removed.history.mediaUrls());
   removed.viewer.dispose();
   removed.slot.remove();
   if (this.lastLoadedPreviewId === removed.id) this.lastLoadedPreviewId = undefined;
  }
  this.scrollPositions.delete(id);

  if (this.activeId === id) {
   const next = this.openTabs[idx] ?? this.openTabs[idx - 1];
   if (next) {
    this.activateTab(next.id, { focus: false });
   } else {
    this.setPreviewPath(undefined);
    this.openStartPage({ focus: false });
   }
  } else {
   this.renderHeader();
   this.notifyTabsChanged();
  }
 }

 private syncVisiblePane() {
  const active = this.openTabs.find(t => t.id === this.activeId);
  this.startPane.hidden = this.activeId !== "start";
  this.viewerPane.hidden = active?.kind !== "file" && active?.kind !== "site";
  this.panels.preview.hidden = active?.kind !== "preview";
  this.panels.files.hidden = active?.kind !== "files";
  this.panels.prompts.hidden = active?.kind !== "prompts";
  this.panels.terminal.hidden = active?.kind !== "terminal";

  for (const t of this.openTabs) {
   if (t.kind === "file" || t.kind === "site" || t.kind === "preview") t.slot.hidden = t.id !== this.activeId;
  }

  if (active?.kind === "files") this.files.show(); else this.files.hide();
  if (active?.kind === "prompts") this.prompts.show(); else this.prompts.hide();
 }

 private renderHeader() {
  // Drawing it again drops its focused button, and with it Escape for the panel.
  const focused = this.header.contains(document.activeElement) ? document.activeElement as HTMLElement : null;
  this.header.replaceChildren();
  const isCleanStart = this.activeId === "start" && this.openTabs.length === 0;

  if (isCleanStart) {
   this.header.append(part("h2", "panel-start-title", "Made in this chat"));
  } else {
   const strip = part("div", "panel-tabs-strip");
   const tablist = part("div", "panel-tablist");
   tablist.setAttribute("role", "tablist");
   tablist.setAttribute("aria-label", "Open items");

   for (const t of this.openTabs) {
    const selected = t.id === this.activeId;
    const item = part("div", "panel-tab");
    item.dataset.active = String(selected);
    item.dataset.tabId = t.id;
    if (t.kind === "file") item.dataset.filePath = t.file.path;
    else if (t.kind === "preview") item.dataset.filePath = t.path;

    const btn = part("button", "panel-tab-btn");
    btn.type = "button";
    btn.setAttribute("role", "tab");
    btn.setAttribute("aria-selected", String(selected));
    btn.tabIndex = selected ? 0 : -1;
    btn.title = t.title;
    btn.append(part("span", `tool-icon ti-${t.icon}`), part("span", "panel-tab-label", t.title));
    btn.onclick = () => this.activateTab(t.id);
    btn.onkeydown = e => this.handleTabKeydown(e, t.id);

    const closeBtn = part("button", "panel-tab-close");
    closeBtn.type = "button";
    closeBtn.setAttribute("aria-label", `Close ${t.title}`);
    closeBtn.title = `Close ${t.title}`;
    closeBtn.append(part("span", "tool-icon ti-close"));
    closeBtn.onclick = e => {
     e.stopPropagation();
     this.closeTab(t.id);
    };

    item.append(btn, closeBtn);
    tablist.append(item);
   }

   const addBtn = part("button", "panel-add-btn");
   addBtn.type = "button";
   addBtn.dataset.headerButton = "start";
   addBtn.setAttribute("aria-label", "Made in this chat");
   addBtn.title = "Made in this chat";
   addBtn.setAttribute("aria-pressed", String(this.activeId === "start"));
   addBtn.append(part("span", "tool-icon ti-reuse"));
   addBtn.onclick = () => {
    if (this.activeId === "start" && this.lastNonStartId && this.openTabs.some(t => t.id === this.lastNonStartId)) {
     this.activateTab(this.lastNonStartId);
    } else {
     this.openStartPage();
    }
   };

   strip.append(tablist, addBtn);
   this.header.append(strip);
  }

  const right = part("div", "panel-actions");
  const active = this.openTabs.find(t => t.id === this.activeId);
  const showTopShare = active && (
   active.kind === "preview" ||
   (active.kind === "file" && !!active.viewer && active.viewer.controls().length > 0)
  );
  if (showTopShare) {
   const share = headerIconBtn("share", "Share", "share", () => {});
   this.showsWork(`${active.id}:share`, share, () => this.shareActive(active));
   right.append(share);
  }
  const expandBtn = headerIconBtn(
   "size",
   this.expanded ? "Exit full size" : "Full size",
   this.expanded ? "collapse" : "expand-panel",
   () => this.setExpanded(!this.expanded),
  );
  expandBtn.setAttribute("aria-pressed", String(this.expanded));
  right.append(expandBtn);
  right.append(headerIconBtn("close", "Close panel", "sidebar", () => this.close()));
  this.header.append(right);
  if (focused) {
   const id = focused.dataset.headerButton;
   const same = id ? this.header.querySelector<HTMLButtonElement>(`[data-header-button="${id}"]`) : null;
   (same ?? this.header.querySelector<HTMLButtonElement>('.panel-tab-btn[aria-selected="true"]') ?? expandBtn).focus({ preventScroll: true });
  }
  this.scrollActiveTabIntoView();
 }

 private scrollActiveTabIntoView() {
  const align = () => {
   if (this.disposed || this.element.hidden) return;
   const tablist = this.header.querySelector<HTMLElement>(".panel-tablist");
   const active = tablist?.querySelector<HTMLElement>('.panel-tab[data-active="true"]');
   if (!tablist || !active) return;
   if (tablist.clientWidth > 0) {
    const left = active.offsetLeft;
    const right = left + active.offsetWidth;
    if (right > tablist.scrollLeft + tablist.clientWidth) {
     tablist.scrollLeft = right - tablist.clientWidth;
    } else if (left < tablist.scrollLeft) {
     tablist.scrollLeft = left;
    }
   } else if (typeof active.scrollIntoView === "function") {
    active.scrollIntoView({ block: "nearest", inline: "nearest" });
   }
  };
  align();
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(align);
 }

 private handleTabKeydown(e: KeyboardEvent, id: string) {
  const idx = this.openTabs.findIndex(t => t.id === id);
  if (idx < 0) return;
  let nextIdx = -1;
  if (e.key === "ArrowRight") nextIdx = (idx + 1) % this.openTabs.length;
  else if (e.key === "ArrowLeft") nextIdx = (idx - 1 + this.openTabs.length) % this.openTabs.length;
  else if (e.key === "Home") nextIdx = 0;
  else if (e.key === "End") nextIdx = this.openTabs.length - 1;
  else if (e.key === "Delete" || e.key === "Backspace") {
   e.preventDefault();
   this.closeTab(id);
   return;
  } else {
   return;
  }
  e.preventDefault();
  const next = this.openTabs[nextIdx];
  if (!next) return;
  this.activateTab(next.id, { focus: false });
 }

 /** Save and Share of each tab that still run, with the button that shows it. */
 private readonly working = new Map<string, HTMLButtonElement>();

 /** `b` runs `press` and shows a spinner until it is done: a large file takes a while to arrive
  *  before the system's own window opens. The bars are drawn anew meanwhile, so it goes by `key`. */
 private showsWork(key: string, b: HTMLButtonElement, press: () => void | Promise<void>) {
  if (this.working.has(key)) {
   this.working.set(key, b);
   setBusy(b, true);
  }
  b.onclick = () => {
   const work = press();
   if (!(work instanceof Promise)) return;
   this.working.set(key, b);
   setBusy(b, true);
   void work.finally(() => {
    const shown = this.working.get(key);
    this.working.delete(key);
    if (shown) setBusy(shown, false);
   });
  };
 }

 private async shareActive(tab: Extract<PanelTab, { kind: "file" | "preview" }>): Promise<void> {
  try {
   if (tab.kind === "preview") return await this.sharePreviewTab(tab);
   setActiveChatFileToken(this.viewToken);
   await shareChatFile(tab.file, tab.viewer?.getData?.());
  } catch (err) {
   this.surfaceShareError((tab.kind === "file" && tab.file.title) || tab.title, err);
  }
 }

 private async sharePreviewTab(tab: PreviewTab): Promise<void> {
  const snap = tab.history.current;
  const attachment = snap?.attachment ?? tab.attachment;
  const sharePath = attachment ? (snap?.file.name || attachment.name || tab.path) : (snap?.path || tab.path);
  if (isSecretFilePath(sharePath) || isSecretFilePath(tab.path) || (attachment && isSecretFilePath(attachment.name))) {
   throw new Error("Secret files cannot be shared.");
  }
  setActiveChatFileToken(this.viewToken);

  let previewFile = snap?.file;
  if (!previewFile && attachment) {
   previewFile = await attachment.load();
  }

  const chatFile = chatFileFromPath(sharePath, {
   paneId: this.paneId,
   hostId: this.hostId,
   viewToken: this.viewToken,
   title: previewFile?.name || tab.title,
   mime: previewFile?.mime || undefined,
   size: previewFile?.size,
  });

  if (previewFile) {
   const hasLoadedBytes = previewFile.dataBase64.length > 0 || (previewFile.size === 0 && !previewFile.mediaUrl);
   if (hasLoadedBytes) {
    await shareChatFile(chatFile, decodeBase64(previewFile.dataBase64));
    return;
   }
  }
  if (attachment) {
   if (!attachment.save) throw new Error("The attachment is not available for sharing.");
   await attachment.save();
   return;
  }
  await shareChatFile(chatFile);
 }

 private surfaceShareError(label: string, err: unknown) {
  if (this.disposed) return;
  const reason = errorText(err);
  showToast({
   title: label ? `Couldn't share ${label}: ${reason}` : `Share failed: ${reason}`,
   tone: "died",
   urgent: true,
  });
 }

 private async refreshRunningSites() {
  if (!this.siteProxySupported || this.disposed) {
   this.runningSites = [];
   return;
  }
  const list = await this.fetchRunningSites();
  if (this.disposed) return;
  this.runningSites = list;
  if (this.activeId === "start" && !this.element.hidden) {
   this.renderStartPage();
  }
 }

 private syncSiteWatch() {
  const want = !this.disposed && !this.element.hidden && this.siteProxySupported && this.activeId === "start";
  if (want) {
   if (!this.unsubSiteListChanged) {
    this.unsubSiteListChanged = subscribeSiteList(this.viewToken, this.paneId, () => {
     if (!this.disposed && this.siteProxySupported) void this.refreshRunningSites();
    });
   }
  } else if (this.unsubSiteListChanged) {
   this.unsubSiteListChanged();
   this.unsubSiteListChanged = null;
  }
 }

 private refreshSiteSupportIfNeeded() {
  if (this.siteProxyChecked) {
   if (this.siteProxySupported) {
    this.syncSiteWatch();
    void this.refreshRunningSites();
   }
   return;
  }
  if (this.siteProxyChecking) return;
  this.siteProxyChecking = true;
  const check = this.actions.siteSupported ?? (() => Desk.siteSupported(this.viewToken).catch(() => false));
  void check()
   .then(supported => {
    this.siteProxySupported = Boolean(supported);
    this.siteProxyChecked = true;
    this.syncSiteWatch();
    if (this.siteProxySupported) {
     void this.refreshRunningSites();
    } else {
     this.runningSites = [];
    }
    if (this.activeId === "start" && !this.element.hidden) {
     this.renderStartPage();
    }
   })
   .catch(() => {
    this.siteProxySupported = false;
    this.siteProxyChecked = true;
    this.runningSites = [];
   })
   .finally(() => {
    this.siteProxyChecking = false;
   });
 }

 private renderStartPage() {
  const sections: HTMLElement[] = [];

  if (this.siteProxySupported && this.runningSites.length > 0) {
   const sitesSection = part("div", "panel-sites-section");
   sitesSection.append(part("h3", "panel-section-label", "Running locally"));
   const sitesList = part("div", "panel-sites-list");
   for (const site of this.runningSites) {
    const addr = `localhost:${site.port}`;
    const label = (site.host_label || site.process || "Local site").trim();
    const showAddrLine = label.toLowerCase() !== addr.toLowerCase();
    const card = part("button", "panel-site-card");
    card.type = "button";
    card.title = showAddrLine ? `${label} — ${addr}` : addr;
    card.setAttribute("aria-label", `Open ${label} on port ${site.port}`);
    const body = part("span", "panel-site-body");
    body.append(part("span", "panel-site-name", label));
    if (showAddrLine) {
     body.append(part("span", "panel-site-port", addr));
    }
    card.append(part("span", "tool-icon ti-page"), body);
    card.onclick = () => this.openBrowser({ siteId: site.id, port: site.port, label });
    sitesList.append(card);
   }
   sitesSection.append(sitesList);
   sections.push(sitesSection);
  }

  if (this.openTabs.length > 0) {
   sections.push(part("h2", "panel-start-heading", "Made in this chat"));
  }

  const files = this.currentFiles();
  const usingFallback = this.serverFiles === null && (this.serverFilesSupported === false || !this.actions.listFiles);
  if (files.length > 0) {
   const cards: typeof this.fileCards = new Map();
   const nodes: HTMLButtonElement[] = [];
   const makeThumb = this.actions.thumbnail ?? defaultThumbnail;
   const now = new Date();
   for (const file of files) {
    // Site events, polling and newly mentioned files must not restart a
    // pending thumbnail read or swap a decoded preview back to its icon.
    const existing = this.fileCards.get(file.path);
    const old = existing?.file;
    const subtitle = formatChatFileSubtitle(file, now);
    if (existing && old && old.id === file.id && old.namedAt === file.namedAt && old.size === file.size &&
        old.kind === file.kind && old.mime === file.mime && old.exists === file.exists && old.title === file.title &&
        old.hostId === file.hostId && old.paneId === file.paneId && old.viewToken === file.viewToken) {
     if (existing.meta.textContent !== subtitle) existing.meta.textContent = subtitle;
     if (thumbnailFailed(existing.frame.firstElementChild)) {
      existing.frame.replaceChildren(makeThumb(file));
     }
     cards.set(file.path, existing);
     nodes.push(existing.card);
     continue;
    }
    const card = part("button", "panel-file-card");
    card.type = "button";
    card.title = file.path;
    const frame = part("div", "panel-file-thumb");
    frame.append(makeThumb(file));
    const title = part("span", "panel-file-title", file.title || nameOf(file.path));
    const meta = part("span", "panel-file-meta", subtitle);
    card.append(frame, title, meta);
    card.onclick = () => this.openChatFile(file);
    cards.set(file.path, { file, card, frame, meta });
    nodes.push(card);
   }
   this.fileCards = cards;
   reconcileChildren(this.fileGrid, nodes);
   sections.push(this.fileGrid);
   if (usingFallback) {
    sections.push(part("p", "panel-files-note", "Showing files from loaded messages."));
   }
  } else {
   this.fileCards.clear();
   this.fileGrid.replaceChildren();
   sections.push(part("p", "panel-files-empty", usingFallback ? "Files from loaded messages appear here." : "Files made in this chat appear here."));
  }

  reconcileChildren(this.startBody, sections);
  this.renderShortcuts();
 }

 private renderShortcuts() {
  // Keep keyboard focus on the shortcuts when the file or site list refreshes.
  if (this.shortcutsHaveBrowser === this.siteProxySupported) return;
  this.shortcutsHaveBrowser = this.siteProxySupported;
  this.shortcuts.replaceChildren();

  const rows: Array<{ label: string; icon: string; run: () => void }> = [];
  if (this.siteProxySupported) {
   rows.push({ label: "Browser", icon: "page", run: () => this.openBrowser() });
  }
  rows.push(
   { label: "Files", icon: "files", run: () => this.openTool("files") },
   { label: "Your messages", icon: "prompts", run: () => this.openTool("prompts") },
   { label: "Terminal", icon: "terminal", run: () => this.openTool("terminal") },
  );

  for (const row of rows) {
   const btn = part("button", "panel-other-row");
   btn.type = "button";
   btn.append(part("span", `tool-icon ti-${row.icon}`), part("span", "panel-other-label", row.label));
   btn.onclick = row.run;
   this.shortcuts.append(btn);
  }
 }

 private microAction(label: string, click: () => void, icon?: string, compact = false) {
  const b = part("button", "tool-micro-btn");
  b.type = "button";
  if (icon) b.append(part("span", `tool-icon ti-${icon}`));
  if (compact) {
   b.title = label;
   b.setAttribute("aria-label", label);
  } else {
   b.append(part("span", "tool-label", label));
  }
  b.onclick = click;
  return b;
 }

 private renderViewerControl(ctrl: ViewerControl, tabId: string): HTMLElement {
  const icon = viewerControlIcon(ctrl);
  if (!icon && ctrl.value) {
   const readout = part("span", "panel-float-value", ctrl.value);
   readout.dataset.controlId = ctrl.id;
   readout.setAttribute("aria-label", ctrl.label || ctrl.value);
   return readout;
  }
  const isComment = ctrl.id === "comment";
  const isActive =
   (isComment && ctrl.value === "on") ||
   (ctrl.id === "width" && ctrl.value === "phone");
  const b = part(
   "button",
   `${icon && !isComment ? "panel-float-btn panel-float-icon" : icon && isComment ? "panel-float-btn has-icon-label" : "panel-float-btn"}${isActive ? " is-active" : ""}`,
  );
  b.type = "button";
  b.dataset.controlId = ctrl.id;
  if (ctrl.disabled) b.disabled = true;
  if (isComment || ctrl.id === "width") {
   b.setAttribute("aria-pressed", String(isActive));
  }
  if (icon) {
   b.append(part("span", `tool-icon ti-${icon}`));
   if (isComment) {
    b.title = ctrl.label;
    b.setAttribute("aria-label", ctrl.label);
    b.append(part("span", "panel-float-label", ctrl.label));
   } else if (ctrl.label) {
    b.title = ctrl.label;
    b.setAttribute("aria-label", ctrl.label);
   }
  } else if (ctrl.label) {
   b.append(part("span", "panel-float-label", ctrl.label));
  }
  this.showsWork(`${tabId}:${ctrl.id}`, b, () => ctrl.run());
  return b;
 }

 private holdBar() {
  clearTimeout(this.barRelease);
  this.barPressed = true;
  const up = () => {
   document.removeEventListener("pointerup", up, true);
   document.removeEventListener("pointercancel", up, true);
   // The click follows a moment after the finger is up; a drag or scroll has none.
   clearTimeout(this.barRelease);
   this.barRelease = setTimeout(() => this.releaseBar(), 300);
  };
  document.addEventListener("pointerup", up, true);
  document.addEventListener("pointercancel", up, true);
 }

 private releaseBar() {
  clearTimeout(this.barRelease);
  this.barPressed = false;
  if (this.barWaits) this.renderFloatingControls();
 }

 private renderFloatingControls() {
  this.barWaits = false;
  const active = this.openTabs.find(t => t.id === this.activeId);
  if (!active) {
   this.floatBar.hidden = true;
   this.floatBar.replaceChildren();
   return;
  }

  const items: HTMLElement[] = [];

  if (active.kind === "file" || active.kind === "site") {
   const controls = active.viewer ? active.viewer.controls() : [];
   for (const ctrl of controls) {
    items.push(this.renderViewerControl(ctrl, active.id));
   }
  } else if (active.kind === "preview") {
   const h = active.history;
   const s = h.current;
   if (s && s.path === active.key) {
    const kind = previewContentKind(s.file.mime);
    const path = s.attachment?.name ?? s.path;
    const latest = h.latest(s.path);
    const previous = h.files.find(other => other.path === s.path && other !== latest);

    const reload = this.microAction(s.attachment ? "Reload attachment" : "Reload from machine", () => void this.read(path, s.attachment), "reload", true);
    if (kind === "html") {
     const back = this.microAction("Previous preview", () => {
      h.move(-1);
      this.renderPreviewTab(active);
     }, "back", true);
     const forward = this.microAction("Next preview", () => {
      h.move(1);
      this.renderPreviewTab(active);
     }, "next", true);
     back.disabled = !h.canBack;
     forward.disabled = !h.canForward;
     items.push(back, forward, reload, active.viewer.controls);
    } else {
     if (!active.viewer.footerActions.hidden) items.push(active.viewer.footerActions);
     if (latest && s !== latest) items.push(this.microAction("View latest", () => this.visit(active, latest)));
     else if (previous) items.push(this.microAction("View earlier", () => this.visit(active, previous)));
     items.push(reload);
    }
   }
  } else if (active.kind === "prompts") {
   items.push(this.microAction("Latest", () => this.inChat(this.actions.latest), "down"));
  }

  if (items.length === 0) {
   this.floatBar.hidden = true;
   this.floatBar.replaceChildren();
  } else {
   const at = document.activeElement as HTMLElement | null;
   const focused = at && this.floatBar.contains(at) ? at.dataset.controlId : undefined;
   this.floatBar.replaceChildren(...items);
   this.floatBar.hidden = false;
   if (focused) items.find(item => item.dataset.controlId === focused)?.focus({ preventScroll: true });
  }
 }

 async read(path: string, attachment?: AttachmentSource, opts?: { focus?: boolean }) {
  if (isSecretFilePath(path) || (attachment && isSecretFilePath(attachment.name))) return;
  const loadKey = attachment ? attachment.key : path;
  const tabKey = attachment ? `\0gram:${attachment.key}` : path;
  const tab = this.ensurePreviewTab(path, attachment);
  const tabId = tab.id;
  if (this.activeLoad && this.activeLoad.tabId !== tabId) {
   const prevTab = this.openTabs.find((t): t is PreviewTab => t.id === this.activeLoad!.tabId && t.kind === "preview");
   if (prevTab) {
    prevTab.request++;
    prevTab.loading = false;
   }
  }
  this.cancelActiveLoad(loadKey);
  this.previewUnread = false;
  const request = ++tab.request;
  tab.loading = true;
  this.setPreviewPath(attachment ? undefined : path);

  this.tab = "preview";
  this.activeId = tabId;
  this.lastNonStartId = tabId;
  this.element.inert = false;
  this.element.hidden = false;
  this.syncScrim();
  this.syncSiteWatch();
  this.syncVisiblePane();
  this.renderHeader();
  this.floatBar.hidden = true;
  this.floatBar.replaceChildren();

  const status = part("div", "tool-empty");
  status.setAttribute("role", "status");
  const titleEl = part("span", "", `Opening ${nameOf(path)}…`);
  const progressBox = part("div", "tool-progress");
  progressBox.hidden = true;
  const track = part("div", "tool-progress-track");
  const fill = part("div", "tool-progress-fill");
  track.append(fill);
  const progressLabel = part("span", "tool-progress-label");
  progressBox.append(track, progressLabel);
  let cancelled = false;
  const cancelBtn = actionBtn("Cancel", () => {
   cancelled = true;
   tab.request++;
   tab.loading = false;
   if (this.activeLoad?.tabId === tabId) this.cancelActiveLoad();
   if (tab.history.current) {
    this.renderPreviewTab(tab);
   } else {
    this.setPreviewPath(undefined);
    this.closeTab(tabId);
   }
  }, "close");
  status.append(titleEl, progressBox, cancelBtn);
  tab.slot.replaceChildren(status);
  this.notifyTabsChanged();
  this.actions.changed(opts);

  const unsubscribe = events.chatFileProgress.on(ev => {
   if (request !== tab.request || ev.token !== this.viewToken || ev.key !== loadKey) return;
   if (ev.state === "downloading") {
    progressBox.hidden = false;
    if (ev.total > 0) {
     const pct = Math.max(0, Math.min(100, Math.round((ev.done / ev.total) * 100)));
     fill.style.width = `${pct}%`;
     progressLabel.textContent = ev.label || `${pct}%`;
    } else {
     progressLabel.textContent = "Preparing…";
    }
   }
  });
  this.activeLoad = { tabId, key: loadKey, unsubscribe };

  try {
   const file = await (attachment ? attachment.load() : this.actions.read(path));
   if (request !== tab.request || !this.openTabs.includes(tab)) {
    if (file.mediaUrl) this.releaseMediaUrls([file.mediaUrl]);
    return;
   }
   if (this.activeLoad?.tabId === tabId) {
    this.activeLoad.unsubscribe();
    this.activeLoad = null;
   }
   tab.loading = false;
   tab.loaded = true;
   this.lastLoadedPreviewId = tab.id;
   const released = tab.history.record(tabKey, file, attachment);
   this.releaseMediaUrls(released);
   tab.icon = kindIcon(classifyFileKind(tab.path, file.mime));
   this.renderPreviewTab(tab);
   if (this.activeId === tabId) {
    this.renderHeader();
    this.renderFloatingControls();
   }
  } catch (error) {
   if (request !== tab.request || cancelled || !this.openTabs.includes(tab)) return;
   if (this.activeLoad?.tabId === tabId) {
    this.activeLoad.unsubscribe();
    this.activeLoad = null;
   }
   tab.loading = false;
   const errorNodes: HTMLElement[] = [part("strong", "", nameOf(path)), part("span", "", errorText(error))];
   if (attachment?.open) {
    errorNodes.push(actionBtn("Open with system viewer", () => void attachment.open!().catch(() => {}), "expand"));
   }
   if (attachment?.save) {
    errorNodes.push(actionBtn("Save", () => void attachment.save!().catch(() => {}), "save"));
   }
   errorNodes.push(actionBtn("Try again", () => void this.read(path, attachment), "reload"));
   errorNodes.push(actionBtn("Browse files", () => this.openTool("files"), "files"));
   const prevPreview = this.openTabs.find((t): t is PreviewTab => t.kind === "preview" && t.id === this.lastLoadedPreviewId && t.id !== tabId && !!t.history.current)
    ?? this.openTabs.find((t): t is PreviewTab => t.kind === "preview" && t.id !== tabId && !!t.history.current);
   if (prevPreview) {
    errorNodes.push(actionBtn("Back to preview", () => {
     if (!tab.history.current) this.closeTab(tabId);
     this.activateTab(prevPreview.id, { focus: false });
    }, "back"));
   }
   status.replaceChildren(...errorNodes);
  }
 }

 private visit(tab: PreviewTab, s: Snapshot) {
  tab.request++;
  if (this.activeLoad?.tabId === tab.id) this.cancelActiveLoad();
  tab.history.visit(s);
  this.renderPreviewTab(tab);
  if (this.activeId === tab.id) {
   this.renderHeader();
   this.renderFloatingControls();
  }
 }

 private renderPreviewTab(tab: PreviewTab) {
  const s = tab.history.current;
  if (!s) {
   if (this.activeId === tab.id) this.openStartPage({ focus: false });
   return;
  }
  if (this.activeId === tab.id) {
   this.setPreviewPath(s.attachment ? undefined : s.path);
  }
  const path = s.attachment?.name ?? s.path;

  const banner = noticeBanner();
  tab.viewer.show(path, s.file, { onLinkProblem: banner.show });

  tab.slot.replaceChildren(banner.element, tab.viewer.element);
  if (this.activeId === tab.id) {
   this.renderFloatingControls();
  }
 }

 private bindSheetGestures() {
  // Vertical drag on the sheet handle to switch between half, full, and closed.
  let startY = 0;
  let dragging = false;
  this.sheetHandle.onpointerdown = e => {
   if (!this.sheetMode || !e.isPrimary) return;
   dragging = true;
   startY = e.clientY;
   this.sheetHandle.setPointerCapture?.(e.pointerId);
  };
  this.sheetHandle.onpointerup = e => {
   if (!dragging) return;
   dragging = false;
   const dy = e.clientY - startY;
   if (dy < -40) {
    this.setExpanded(true);
   } else if (dy > 60) {
    if (this.sheetDetent === "full") this.setExpanded(false);
    else this.close();
   }
  };
  this.sheetHandle.onpointercancel = () => { dragging = false; };
  this.sheetHandle.onkeydown = e => {
   if (!this.sheetMode) return;
   if (e.key === "ArrowUp") { e.preventDefault(); this.setExpanded(true); }
   else if (e.key === "ArrowDown") {
    e.preventDefault();
    if (this.sheetDetent === "full") this.setExpanded(false);
    else this.close();
   }
  };

  // Horizontal swipe on the sheet header to switch between open tabs.
  let swipeX = 0;
  let swipeY = 0;
  let swiping = false;
  this.header.addEventListener("pointerdown", e => {
   if (!this.sheetMode || !e.isPrimary || this.openTabs.length < 2) return;
   swiping = true;
   swipeX = e.clientX;
   swipeY = e.clientY;
  });
  this.header.addEventListener("pointerup", e => {
   if (!swiping) return;
   swiping = false;
   const dx = e.clientX - swipeX;
   const dy = e.clientY - swipeY;
   if (Math.abs(dx) < 56 || Math.abs(dx) < Math.abs(dy) * 1.5) return;
   const idx = this.openTabs.findIndex(t => t.id === this.activeId);
   if (idx < 0) return;
   const nextIdx = dx < 0 ? Math.min(this.openTabs.length - 1, idx + 1) : Math.max(0, idx - 1);
   if (nextIdx !== idx) this.activateTab(this.openTabs[nextIdx]!.id, { focus: false });
  });
  this.header.addEventListener("pointercancel", () => { swiping = false; });
 }

 private inChat(fn: () => void) {
  if (this.overlays) this.hide();
  fn();
 }
}

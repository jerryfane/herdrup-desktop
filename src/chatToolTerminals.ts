import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import terminalTheme from "../third_party/herdrup/terminal-theme.json";
import { Desk, type AgentTarget, type TerminalEvent, type TerminalPane } from "./mygo";
import { bytes, MAX_TERMINAL_INPUT_BYTES, TerminalSequence } from "./interactionModel";
import { applyHostGridViewport, resetHostGridViewport, scrollHostGridCursorIntoView } from "./hostGridViewport";
import { isDocumentHidden } from "./chatPoll";
import { deskOffers } from "./shellModel";
import { errorText } from "./errors";
import { HISTORY_ROWS, prependTerminalHistory, writeResetHistory } from "./terminalHistory";
import { terminalFontFamily } from "./terminalFont";
import { textSize } from "./textSize";
import { scopeToolTerminals } from "./chatToolTerminalsScope";
import "./chatToolTerminals.css";

export const TOOL_TERMINAL_TOKEN_PREFIX = "tool-terminal:";

const AGENT_KEY = "__agent__";
const STREAM_RECONNECT_WINDOW_MS = 30_000;
const STREAM_RECONNECT_DELAYS_MS = [0, 500, 1_000, 2_000, 4_000] as const;
const utf8Encoder = new TextEncoder();

export interface ChatToolTerminalsCapabilities {
 canType: boolean;
 canList: boolean;
 canCreate: boolean;
}

export interface ChatToolTerminalsOptions {
 target: AgentTarget;
 agentPaneID: string;
 agentTitle: string;
 agentCwd?: string;
 agentScopeDirs?: readonly string[];
 canType: boolean;
 canList: boolean;
 canCreate: boolean;
 reconnectAgent(): void;
 expandAgent(): void;
 onActiveChange(opts?: { focus?: boolean }): void;
 onSelectionChange?(terminalID: string | undefined): void;
}

type ShellStreamState = "idle" | "opening" | "ready" | "reconnectScheduled" | "disconnected";

interface ShellRuntime {
 readonly paneID: string;
 readonly slot: HTMLElement;
 readonly canvas: HTMLElement;
 viewToken: string;
 viewOpen: boolean;
 streamID: string;
 state: ShellStreamState;
 openingPromise: Promise<void> | null;
 term: Terminal | null;
 fit: FitAddon | null;
 resize: ResizeObserver | null;
 resizeTimer: ReturnType<typeof setTimeout> | undefined;
 reconnectTimer: ReturnType<typeof setTimeout> | undefined;
 reconnectAttempts: number;
 reconnectAt: number;
 sequence: TerminalSequence;
 streamGrid: { cols: number; rows: number } | null;
 hostGrid: boolean;
 historyCursor: string | null;
 historyLoading: boolean;
 historyRequest: number;
 visSeq: number;
 lastVis: boolean | null;
 lastSentSize: { streamID: string; cols: number; rows: number } | null;
 writeChain: Promise<void>;
 statusText: string;
 statusIsError: boolean;
 focusOnReady: boolean;
 disposed: boolean;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text?: string) {
 const node = document.createElement(tag);
 if (cls) node.className = cls;
 if (text !== undefined) node.textContent = text;
 return node;
}

function normSession(session: string) {
 return session === "default" ? "" : session;
}

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
 return a.length === b.length && a.every((v, i) => v === b[i]);
}

/** Reports whether a failed pane.split refusal indicates the requested cwd no longer exists. */
export function isMissingDirectoryRefusal(message: string | undefined): boolean {
 if (!message) return false;
 const lower = message.toLowerCase();
 return (
  lower.includes("no such file or directory")
  || lower.includes("does not exist")
  || lower.includes("not a directory")
  || lower.includes("cannot find the path specified")
  || lower.includes("directory name is invalid")
  || /\benoent\b|\benotdir\b/.test(lower)
 );
}

/** Manages the Chat Tools Terminal tab: the primary agent terminal alongside
 *  zero or more real shared shell panes on the same machine & session.
 *  Shell panes are never destroyed on tab switch, panel close, or view dispose. */
export class ChatToolTerminals {
 readonly element = el("div", "chat-tool-terminals");
 readonly agentSlot = el("div", "ctt-slot tool-terminal");

 private readonly tabsBar = el("div", "ctt-tabs-bar");
 private readonly tablist = el("div", "ctt-tablist");
 private readonly scopeEmptyNote = el("span", "ctt-scope-empty", "No terminals for this agent");
 private readonly scopeToggle = el("button", "ctt-scope-toggle");
 private readonly addButton = el("button", "ctt-add");
 private readonly metaBar = el("div", "ctt-meta");
 private readonly paneIDPill = el("div", "ctt-pane-id");
 private readonly paneIDCode = el("code");
 private readonly copyButton = el("button", "ctt-copy");
 private readonly copyIcon = el("span", "tool-icon ti-copy ctt-icon-sm");
 private readonly copyLabel = el("span", "", "Copy");
 private readonly copyLive = el("span", "ctt-sr-only");
 private readonly reconnectButton = el("button", "tool-action");
 private readonly expandButton = el("button", "tool-action");
 private readonly noticeBar = el("div", "ctt-notice");
 private readonly noticeText = el("span", "ctt-notice-text");
 private readonly noticeRetry = el("button", "ctt-notice-action", "Retry");
 private readonly noticeDismiss = el("button", "ctt-notice-action", "Dismiss");
 private readonly stage = el("div", "ctt-stage");

 private shells: TerminalPane[] = [];
 private scopeDirs: string[] = [];
 private readonly transientShells = new Map<string, TerminalPane>();
 private readonly createdPaneIDs = new Set<string>();
 private readonly runtimes = new Map<string, ShellRuntime>();
 private selectedKey = AGENT_KEY;
 private showAll = false;
 private restoringKey: string | null = null;
 private selectionWantsFocus = true;
 private visible = false;
 private creating = false;
 private disposed = false;
 private serverSupported = true;
 private listSeq = 0;
 private copyTimer: ReturnType<typeof setTimeout> | undefined;
 private globalNotice: { text: string; isError: boolean; canRetry?: () => void } | null = null;
 private caps: ChatToolTerminalsCapabilities;

 constructor(private readonly options: ChatToolTerminalsOptions) {
  this.scopeDirs = [...(options.agentScopeDirs ?? [])];
  this.caps = {
   canType: options.canType,
   canList: options.canList,
   canCreate: options.canCreate,
  };

  this.tablist.setAttribute("role", "tablist");
  this.tablist.setAttribute("aria-label", "Terminals");
  this.tablist.addEventListener("keydown", e => this.handleTablistKeydown(e));

  this.scopeEmptyNote.hidden = true;

  this.scopeToggle.type = "button";
  this.scopeToggle.hidden = true;
  this.scopeToggle.onclick = () => {
   this.showAll = !this.showAll;
   this.renderTabs();
  };

  this.addButton.type = "button";
  this.addButton.title = "New shell terminal";
  this.addButton.setAttribute("aria-label", "New shell terminal");
  this.addButton.append(el("span", "tool-icon ti-plus ctt-icon-sm"));
  this.addButton.onclick = () => void this.createShell();
  this.tabsBar.append(this.tablist, this.scopeEmptyNote, this.scopeToggle, this.addButton);

  this.copyButton.type = "button";
  this.copyButton.setAttribute("aria-label", "Copy pane ID");
  this.copyButton.title = "Copy pane ID";
  this.copyButton.append(this.copyIcon, this.copyLabel);
  this.copyButton.onclick = () => void this.copyActivePaneID();
  this.copyLive.setAttribute("aria-live", "polite");
  this.paneIDPill.append(el("span", "ctt-pane-id-label", "Pane"), this.paneIDCode, this.copyButton, this.copyLive);

  this.reconnectButton.type = "button";
  this.reconnectButton.title = "Reconnect terminal";
  this.reconnectButton.setAttribute("aria-label", "Reconnect terminal");
  this.reconnectButton.append(el("span", "tool-icon ti-reload ctt-icon-sm"));
  this.reconnectButton.onclick = () => this.reconnectActive();

  this.expandButton.type = "button";
  this.expandButton.append(el("span", "tool-icon ti-expand ctt-icon-sm"), el("span", "tool-label", "Full terminal"));
  this.expandButton.onclick = () => this.options.expandAgent();

  const metaActions = el("div", "ctt-meta-actions");
  metaActions.append(this.reconnectButton, this.expandButton);
  this.metaBar.append(this.paneIDPill, metaActions);

  this.noticeBar.hidden = true;
  this.noticeRetry.type = "button";
  this.noticeRetry.hidden = true;
  this.noticeDismiss.type = "button";
  this.noticeDismiss.setAttribute("aria-label", "Dismiss message");
  this.noticeDismiss.onclick = () => this.clearNotice();
  this.noticeBar.append(this.noticeText, this.noticeRetry, this.noticeDismiss);

  this.agentSlot.setAttribute("role", "tabpanel");
  this.agentSlot.dataset.paneId = options.agentPaneID;
  this.stage.append(this.agentSlot);

  this.element.append(this.tabsBar, this.metaBar, this.noticeBar, this.stage);
  this.syncCapabilitiesUI();
  this.renderTabs();
  this.syncSelectionUI();
 }

 get isAgentSelected(): boolean {
  return this.selectedKey === AGENT_KEY;
 }

 get activePaneID(): string {
  return this.isAgentSelected ? this.options.agentPaneID : this.selectedKey;
 }

 get selectedTerminalID(): string | undefined {
  return this.isAgentSelected ? undefined : this.selectedKey;
 }

 containsActiveFocus(): boolean {
  if (!this.visible || this.isAgentSelected) return false;
  const runtime = this.runtimes.get(this.selectedKey);
  return !!runtime && !!document.activeElement && runtime.slot.contains(document.activeElement);
 }

 setVisible(visible: boolean, opts: { focus?: boolean } = {}) {
  if (this.disposed) return;
  const changed = this.visible !== visible;
  this.visible = visible;
  this.syncSlotInteractivity();
  if (!visible) {
   this.selectionWantsFocus = true;
   return;
  }
  if (opts.focus === false) this.selectionWantsFocus = false;
  const wantFocus = changed && opts.focus !== false && this.selectionWantsFocus;
  if (changed && this.caps.canList) void this.refreshTerminals();
  if (!this.isAgentSelected) {
   if (this.restoringKey === this.selectedKey) return;
   const runtime = this.runtimes.get(this.selectedKey);
   if (runtime) {
    this.fitShell(runtime);
    if (runtime.state === "ready") {
     if (wantFocus) runtime.term?.focus();
    } else if (runtime.state === "opening") {
     runtime.focusOnReady = wantFocus;
    }
   } else {
    void this.ensureShellMounted(this.selectedKey, { focus: wantFocus });
   }
  }
 }

 setCapabilities(next: ChatToolTerminalsCapabilities) {
  if (this.disposed) return;
  const wasList = this.caps.canList;
  this.caps = { ...next };
  for (const runtime of this.runtimes.values()) {
   if (runtime.term) runtime.term.options.disableStdin = !next.canType;
  }
  if (!next.canList) {
   this.teardownAllShellRuntimes();
   this.shells = [];
   this.createdPaneIDs.clear();
   this.showAll = false;
   this.restoringKey = null;
   const wasShell = !this.isAgentSelected;
   this.selectedKey = AGENT_KEY;
   this.globalNotice = null;
   this.syncCapabilitiesUI();
   this.renderTabs();
   this.syncSelectionUI();
   if (wasShell) this.options.onActiveChange({ focus: false });
   return;
  }
  this.syncCapabilitiesUI();
  if (!wasList && this.visible) void this.refreshTerminals();
 }

 setScopeDirs(dirs: readonly string[]) {
  if (this.disposed) return;
  if (sameStringList(this.scopeDirs, dirs)) return;
  this.scopeDirs = [...dirs];
  this.renderTabs();
 }

 onTerminalsUpdated(scope: { machineID: string; session: string }, snapshot: { panes: TerminalPane[]; supported: boolean; error: unknown | null }) {
  if (this.disposed || !this.caps.canList) return;
  if (scope.machineID !== this.options.target.machineID || normSession(scope.session) !== normSession(this.options.target.session)) return;
  if (snapshot.error !== null) {
   if (this.visible) this.showGlobalNotice(`Couldn't load terminals: ${errorText(snapshot.error)}`, true, () => void this.refreshTerminals());
   return;
  }
  this.applyListedTerminals(snapshot.panes, snapshot.supported);
 }

 applyFontSize(size: number) {
  for (const runtime of this.runtimes.values()) {
   if (runtime.term) runtime.term.options.fontSize = size;
  }
  if (this.visible && !this.isAgentSelected) {
   const active = this.runtimes.get(this.selectedKey);
   if (active) this.fitShell(active);
  }
 }

 onTerminalChanged(target: AgentTarget, label: string | null) {
  if (this.disposed) return;
  if (target.machineID !== this.options.target.machineID || normSession(target.session) !== normSession(this.options.target.session)) return;
  if (label === null) {
   this.shells = this.shells.filter(s => s.paneID !== target.paneID);
   this.createdPaneIDs.delete(target.paneID);
   this.teardownShellRuntime(target.paneID);
   if (this.selectedKey === target.paneID) {
    if (this.restoringKey === target.paneID) this.restoringKey = null;
    this.selectedKey = AGENT_KEY;
    this.renderTabs();
    this.syncSelectionUI();
    this.options.onSelectionChange?.(undefined);
    this.options.onActiveChange({ focus: false });
   } else {
    this.renderTabs();
   }
   return;
  }
  let updated = false;
  this.shells = this.shells.map(s => {
   if (s.paneID !== target.paneID) return s;
   updated = true;
   return { ...s, label };
  });
  if (updated) this.renderTabs();
 }

 private applyListedTerminals(listed: TerminalPane[], supported: boolean) {
  const wasRestoring = this.restoringKey !== null && this.restoringKey === this.selectedKey;
  this.restoringKey = null;
  this.serverSupported = supported;
  if (!supported) {
   this.teardownAllShellRuntimes();
   this.shells = [];
   this.createdPaneIDs.clear();
   this.showAll = false;
   const wasShell = !this.isAgentSelected;
   this.selectedKey = AGENT_KEY;
   this.syncCapabilitiesUI();
   this.renderTabs();
   this.syncSelectionUI();
   if (wasShell) {
    this.options.onSelectionChange?.(undefined);
    this.options.onActiveChange({ focus: false });
   }
   return;
  }
  this.syncCapabilitiesUI();
  const seen = new Set<string>();
  this.shells = listed.filter(entry => {
   if (!entry.paneID || entry.paneID === this.options.agentPaneID || seen.has(entry.paneID)) return false;
   seen.add(entry.paneID);
   this.transientShells.delete(entry.paneID);
   return true;
  });
  for (const [paneID, entry] of this.transientShells) {
   if (!seen.has(paneID) && paneID !== this.options.agentPaneID) {
    seen.add(paneID);
    this.shells.push(entry);
   }
  }
  if (!this.isAgentSelected && !this.shells.some(s => s.paneID === this.selectedKey)) {
   this.teardownShellRuntime(this.selectedKey);
   this.selectedKey = AGENT_KEY;
   this.renderTabs();
   this.syncSelectionUI();
   this.options.onSelectionChange?.(undefined);
   this.options.onActiveChange({ focus: false });
   return;
  }
  this.renderTabs();
  this.syncSelectionUI();
  if (wasRestoring && !this.isAgentSelected && this.visible) {
   void this.ensureShellMounted(this.selectedKey, { focus: false });
   this.options.onActiveChange({ focus: false });
  }
 }

 async refreshTerminals(): Promise<void> {
  if (this.disposed || !this.caps.canList) return;
  const seq = ++this.listSeq;
  try {
   const listed = await Desk.terminals(this.options.target.machineID, this.options.target.session);
   if (this.disposed || seq !== this.listSeq || !this.caps.canList) return;
   this.applyListedTerminals(listed.panes, listed.supported);
  } catch (error) {
   if (this.disposed || seq !== this.listSeq) return;
   this.showGlobalNotice(`Couldn't load terminals: ${errorText(error)}`, true, () => void this.refreshTerminals());
  }
 }

 async createShell(): Promise<void> {
  if (this.disposed || this.creating || !this.caps.canCreate) return;
  this.creating = true;
  this.globalNotice = null;
  this.syncCapabilitiesUI();
  this.renderNotice();

  const token = crypto.randomUUID();
  let opened = false;
  try {
   await Desk.openCreation(this.options.target.machineID, this.options.target.session, token);
   opened = true;
   if (this.disposed) return;
   const cwd = this.options.agentCwd?.trim() ?? "";
   let result = await Desk.createTerminal(token, cwd);
   if (this.disposed) return;
   let fellBackToDefaultFolder = false;
   if (cwd && result.phase === "failed" && isMissingDirectoryRefusal(result.message)) {
    result = await Desk.createTerminal(token, "");
    if (this.disposed) return;
    fellBackToDefaultFolder = result.phase === "started" && !!result.terminal;
   }
   if (result.phase !== "started" || !result.terminal) {
    this.showGlobalNotice(result.message || "Could not create a new terminal.", true, result.phase === "failed" ? () => void this.createShell() : undefined);
    return;
   }
   const created = result.terminal;
   this.createdPaneIDs.add(created.paneID);
   if (!this.shells.some(s => s.paneID === created.paneID)) {
    this.shells = [...this.shells, created];
   }
   this.selectTab(created.paneID);
   if (fellBackToDefaultFolder) {
    this.showGlobalNotice("Agent's folder no longer exists; opened in the default folder.", false);
   }
  } catch (error) {
   if (!this.disposed) {
    this.showGlobalNotice(`Could not create terminal: ${errorText(error)}`, true, () => void this.createShell());
   }
  } finally {
   if (opened) void Desk.closeCreation(token).catch(() => undefined);
   this.creating = false;
   if (!this.disposed) this.syncCapabilitiesUI();
  }
 }

 async selectTerminal(terminalID?: string, opts: { focus?: boolean } = {}): Promise<void> {
  if (this.disposed) return;
  const targetID = terminalID?.trim() ?? "";
  if (!targetID || targetID === this.options.agentPaneID) {
   this.selectTab(AGENT_KEY, opts);
   return;
  }
  if (!this.caps.canList) {
   this.selectTab(AGENT_KEY, opts);
   return;
  }
  if (!this.shells.some(s => s.paneID === targetID)) {
   await this.refreshTerminals();
   if (this.disposed) return;
  }
  if (!this.shells.some(s => s.paneID === targetID)) {
   const entry: TerminalPane = { paneID: targetID, label: targetID };
   this.transientShells.set(targetID, entry);
   this.shells = [...this.shells, entry];
  }
  this.selectTab(targetID, opts);
 }

 /** Restores a remembered shell selection without adding it to transientShells or stealing focus.
  *  If the terminal list has not loaded yet, holds the choice until `applyListedTerminals` confirms
  *  it or quietly falls back to the Agent terminal. */
 restoreTerminal(terminalID: string | undefined) {
  if (this.disposed) return;
  const targetID = terminalID?.trim() ?? "";
  if (!targetID || targetID === AGENT_KEY || targetID === this.options.agentPaneID) {
   this.restoringKey = null;
   return;
  }
  if (!this.caps.canList) return;
  this.selectedKey = targetID;
  this.selectionWantsFocus = false;
  if (this.shells.some(s => s.paneID === targetID)) {
   this.restoringKey = null;
   this.renderTabs();
   this.syncSelectionUI();
   if (this.visible) void this.ensureShellMounted(targetID, { focus: false });
  } else {
   this.restoringKey = targetID;
   this.renderTabs();
   this.syncSelectionUI();
  }
 }

 selectTab(key: string, opts: { focus?: boolean } = {}) {
  if (this.disposed) return;
  if (key !== AGENT_KEY && !this.shells.some(s => s.paneID === key)) return;
  const wantFocus = opts.focus !== false;
  const changed = this.selectedKey !== key;
  this.restoringKey = null;
  this.selectedKey = key;
  this.selectionWantsFocus = wantFocus;
  this.globalNotice = null;
  this.renderTabs();
  this.syncSelectionUI();
  if (!this.isAgentSelected) {
   const existing = this.runtimes.get(key);
   if (existing) {
    this.fitShell(existing);
    if (existing.state === "ready") {
     if (wantFocus && this.visible) existing.term?.focus();
    } else if (existing.state === "opening") {
     existing.focusOnReady = wantFocus;
    }
   } else {
    void this.ensureShellMounted(key, { focus: wantFocus });
   }
  }
  if (changed) {
   this.options.onSelectionChange?.(key === AGENT_KEY ? undefined : key);
   this.options.onActiveChange({ focus: wantFocus });
  }
 }

 reconnectActive() {
  if (this.disposed) return;
  if (this.isAgentSelected) {
   this.options.reconnectAgent();
   return;
  }
  const runtime = this.runtimes.get(this.selectedKey);
  if (!runtime) {
   void this.ensureShellMounted(this.selectedKey, { focus: true });
   return;
  }
  runtime.reconnectAttempts = 0;
  void this.reconnectShell(runtime);
 }

 handleTerminalEvent(event: TerminalEvent) {
  if (this.disposed) return;
  const runtime = this.findRuntimeByToken(event.token);
  if (!runtime || runtime.disposed) return;
  if (event.streamID !== runtime.streamID) return;

  if (event.inputError) {
   this.setShellStatus(runtime, `Terminal input failed: ${event.inputError}`, true);
   return;
  }
  if (runtime.state !== "opening" && runtime.state !== "ready") return;

  if (event.error && event.reconnect) {
   const now = Date.now();
   if (now - runtime.reconnectAt > STREAM_RECONNECT_WINDOW_MS) runtime.reconnectAttempts = 0;
   if (runtime.reconnectAttempts < STREAM_RECONNECT_DELAYS_MS.length) {
    const delay = STREAM_RECONNECT_DELAYS_MS[runtime.reconnectAttempts]!;
    runtime.reconnectAttempts++;
    runtime.reconnectAt = now;
    this.setShellStatus(runtime, "Reconnecting terminal…", false);
    if (delay === 0) {
     void this.beginShellStream(runtime, { stopPrevious: true, reconnecting: true, focusOnReady: false });
    } else {
     runtime.state = "reconnectScheduled";
     clearTimeout(runtime.reconnectTimer);
     const timer = setTimeout(() => {
      if (this.disposed || runtime.disposed || runtime.state !== "reconnectScheduled" || runtime.reconnectTimer !== timer) return;
      void this.beginShellStream(runtime, { stopPrevious: true, reconnecting: true, focusOnReady: false });
     }, delay);
     runtime.reconnectTimer = timer;
    }
    return;
   }
  }

  if (event.error) {
   runtime.state = "disconnected";
   this.setShellStatus(runtime, `Terminal disconnected: ${event.error}`, true);
   return;
  }

  const f = event.frame;
  if (!f || !runtime.term) return;
  if (!runtime.sequence.accept(f)) {
   runtime.state = "disconnected";
   this.setShellStatus(runtime, "Terminal stream changed. Reconnect to obtain a fresh screen.", true);
   return;
  }
  if (f.frame === "ping") return;
  try {
   if (f.frame === "reset") {
    runtime.historyRequest++;
    runtime.historyLoading = false;
    runtime.historyCursor = f.history_cursor ?? null;
    runtime.term.reset();
    runtime.hostGrid = !!event.hostGrid;
    if (f.cols && f.rows) runtime.streamGrid = { cols: f.cols, rows: f.rows };
    if (runtime.hostGrid) this.keepShellGrid(runtime, true);
    else {
     resetHostGridViewport(runtime.canvas, runtime.term, textSize("terminal"));
     if (f.cols && f.rows) runtime.term.resize(f.cols, f.rows);
    }
    if (f.history_b64) writeResetHistory(runtime.term, bytes(f.history_b64), runtime.hostGrid);
    const data = bytes(f.data_b64);
    if (data.length) runtime.term.write(data);
   } else if (f.frame === "data") {
    if (runtime.hostGrid) runtime.historyCursor = f.history_cursor ?? null;
    const data = bytes(f.data_b64);
    if (data.length) runtime.term.write(data);
   } else if (f.frame === "resize" && f.cols && f.rows) {
    runtime.streamGrid = { cols: f.cols, rows: f.rows };
    if (runtime.hostGrid) this.keepShellGrid(runtime);
    else runtime.term.resize(f.cols, f.rows);
   } else if (f.frame === "exited") {
    runtime.state = "disconnected";
    this.setShellStatus(runtime, "Pane exited.", true);
   }
  } catch (error) {
   runtime.state = "disconnected";
   this.setShellStatus(runtime, `Invalid terminal frame: ${errorText(error)}`, true);
  }
 }

 dispose() {
  if (this.disposed) return;
  this.disposed = true;
  clearTimeout(this.copyTimer);
  this.teardownAllShellRuntimes();
 }

 private findRuntimeByToken(token: string): ShellRuntime | undefined {
  for (const runtime of this.runtimes.values()) {
   if (runtime.viewToken === token) return runtime;
  }
  return undefined;
 }

 private async ensureShellMounted(paneID: string, opts: { focus?: boolean } = {}): Promise<void> {
  if (this.disposed || !this.caps.canList) return;
  const wantFocus = opts.focus !== false;
  let runtime = this.runtimes.get(paneID);
  if (runtime) {
   runtime.focusOnReady = wantFocus;
   if (runtime.state === "opening" && runtime.openingPromise) return runtime.openingPromise;
   if (runtime.state === "ready") return;
   if (runtime.viewOpen) {
    await this.beginShellStream(runtime, { stopPrevious: false, reconnecting: false, focusOnReady: wantFocus });
    return;
   }
  } else {
   const slot = el("div", "ctt-slot tool-terminal");
   slot.setAttribute("role", "tabpanel");
   slot.dataset.paneId = paneID;
   const canvas = el("div", "ctt-shell-canvas");
   slot.append(canvas);
   this.stage.append(slot);
   runtime = {
    paneID,
    slot,
    canvas,
    viewToken: `${TOOL_TERMINAL_TOKEN_PREFIX}${crypto.randomUUID()}`,
    viewOpen: false,
    streamID: "",
    state: "idle",
    openingPromise: null,
    term: null,
    fit: null,
    resize: null,
    resizeTimer: undefined,
    reconnectTimer: undefined,
    reconnectAttempts: 0,
    reconnectAt: 0,
    sequence: new TerminalSequence(),
    streamGrid: null,
    hostGrid: false,
    historyCursor: null,
    historyLoading: false,
    historyRequest: 0,
    visSeq: 0,
    lastVis: null,
    lastSentSize: null,
    writeChain: Promise.resolve(),
    statusText: "",
    statusIsError: false,
    focusOnReady: wantFocus,
    disposed: false,
   };
   this.runtimes.set(paneID, runtime);
   this.syncSlotInteractivity();
  }

  this.setShellStatus(runtime, "Connecting terminal…", false);
  const target: AgentTarget = {
   machineID: this.options.target.machineID,
   session: normSession(this.options.target.session),
   paneID,
  };
  try {
   await Desk.openTerminalView(target, runtime.viewToken);
   if (this.disposed || runtime.disposed) {
    void Desk.closeAgentView(runtime.viewToken).catch(() => undefined);
    return;
   }
   runtime.viewOpen = true;
   this.mountShellXterm(runtime);
   await this.beginShellStream(runtime, { stopPrevious: false, reconnecting: false, focusOnReady: runtime.focusOnReady });
  } catch (error) {
   if (this.disposed || runtime.disposed) return;
   runtime.state = "disconnected";
   this.setShellStatus(runtime, `Couldn't open terminal: ${errorText(error)}`, true);
  }
 }

 private mountShellXterm(runtime: ShellRuntime) {
  if (runtime.term || runtime.disposed) return;
  const styles = typeof getComputedStyle === "function" ? getComputedStyle(document.documentElement) : null;
  const fontFamily = terminalFontFamily(styles?.getPropertyValue("--font-machine") ?? "");
  const term = new Terminal({
   fontFamily,
   fontSize: textSize("terminal"),
   scrollback: HISTORY_ROWS,
   allowProposedApi: true,
   theme: terminalTheme,
   disableStdin: !this.caps.canType,
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.loadAddon(new WebLinksAddon((_event, uri) => {
   void Desk.openExternalURL(uri).catch(error => this.setShellStatus(runtime, errorText(error), true));
  }));
  term.open(runtime.canvas);
  term.onData(text => {
   this.enqueueShellInput(runtime, text);
  });
  term.onWriteParsed?.(() => {
   if (runtime.hostGrid) scrollHostGridCursorIntoView(runtime.canvas, term, { snapshot: true });
  });
  const maybeLoadOlder = () => { void this.loadOlderShellHistory(runtime); };
  runtime.canvas.addEventListener("wheel", event => { if (event.deltaY < 0) maybeLoadOlder(); }, { passive: true });
  runtime.canvas.addEventListener("touchmove", maybeLoadOlder, { passive: true });
  term.attachCustomKeyEventHandler?.(e => {
   if (e.type === "keydown" && e.shiftKey && (e.key === "PageUp" || e.key === "Home")) maybeLoadOlder();
   return true;
  });
  runtime.term = term;
  runtime.fit = fit;
  if (typeof ResizeObserver !== "undefined") {
   const observer = new ResizeObserver(() => {
    clearTimeout(runtime.resizeTimer);
    runtime.resizeTimer = setTimeout(() => this.fitShell(runtime), 120);
   });
   observer.observe(runtime.canvas);
   runtime.resize = observer;
  }
 }

 private enqueueShellInput(runtime: ShellRuntime, text: string) {
  // Never send input to an inactive, hidden, read-only, or non-ready pane.
  if (this.disposed || runtime.disposed || !this.visible || !this.caps.canType) return;
  if (this.selectedKey !== runtime.paneID) return;
  if (runtime.state !== "ready" || !runtime.streamID || !text) return;
  if (utf8Encoder.encode(text).length > MAX_TERMINAL_INPUT_BYTES) {
   this.setShellStatus(runtime, "Paste exceeds 256 KiB; paste smaller sections.", true);
   return;
  }
  const boundToken = runtime.viewToken;
  const boundStreamID = runtime.streamID;
  runtime.writeChain = runtime.writeChain.then(async () => {
   if (this.disposed || runtime.disposed || runtime.viewToken !== boundToken || runtime.streamID !== boundStreamID || runtime.state !== "ready") return;
   try {
    await Desk.terminalInput(boundToken, boundStreamID, text);
   } catch (error) {
    if (this.disposed || runtime.disposed || runtime.streamID !== boundStreamID) return;
    this.setShellStatus(runtime, `Terminal input failed: ${errorText(error)}`, true);
   }
  });
 }

 private async loadOlderShellHistory(runtime: ShellRuntime): Promise<void> {
  const term = runtime.term, cursor = runtime.historyCursor;
  if (!term || !cursor || runtime.historyLoading || runtime.state !== "ready" || runtime.disposed || this.disposed) return;
  if (term.buffer.active.type !== "normal" || term.buffer.active.viewportY >= term.rows) return;
  const request = ++runtime.historyRequest;
  const streamID = runtime.streamID, seq = runtime.sequence.seq;
  const current = () => !this.disposed && !runtime.disposed && request === runtime.historyRequest && term === runtime.term && streamID === runtime.streamID && cursor === runtime.historyCursor && (!runtime.hostGrid || seq === runtime.sequence.seq);
  runtime.historyLoading = true;
  try {
   const result = await Desk.terminalHistory(runtime.viewToken, cursor);
   if (!current()) return;
   if (result.unavailable) {
    runtime.historyCursor = null;
    this.setShellStatus(runtime, `Earlier output: ${result.unavailable}`, false);
    return;
   }
   const page = result.page;
   if (!page) return;
   const hadScrollback = term.buffer.active.baseY > 0;
   const inserted = await prependTerminalHistory(term, bytes(page.history_b64), current, runtime.hostGrid);
   if (inserted === null) return;
   runtime.historyCursor = inserted === 0 && page.history_b64 ? null : page.cursor ?? null;
   if (inserted > 0 && !hadScrollback) {
    term.scrollLines?.(-Math.min(inserted, Math.max(3, Math.floor(term.rows / 3))));
   }
  } catch (error) {
   if (current()) this.setShellStatus(runtime, `Earlier output: ${errorText(error)}`, true);
  } finally {
   if (request === runtime.historyRequest) runtime.historyLoading = false;
  }
 }

 private keepShellGrid(runtime: ShellRuntime, forceScroll = false) {
  applyHostGridViewport(runtime.canvas, runtime.term, runtime.streamGrid, textSize("terminal"), { force: forceScroll, snapshot: true });
 }

 private fitShell(runtime: ShellRuntime) {
  if (this.disposed || runtime.disposed || !this.visible || this.selectedKey !== runtime.paneID) return;
  if (runtime.state !== "ready" || !runtime.term || !runtime.fit || !runtime.streamID) return;
  if (!runtime.canvas.clientWidth) return;
  if (runtime.hostGrid) { this.keepShellGrid(runtime); return; }
  runtime.fit.fit();
  const cols = runtime.term.cols;
  const rows = runtime.term.rows;
  if (cols < 2 || rows < 1) return;
  const prev = runtime.lastSentSize;
  if (prev && prev.streamID === runtime.streamID && prev.cols === cols && prev.rows === rows) return;
  const sent = { streamID: runtime.streamID, cols, rows };
  runtime.lastSentSize = sent;
  const boundToken = runtime.viewToken;
  void Desk.terminalSize(boundToken, sent.streamID, cols, rows).catch(error => {
   if (runtime.lastSentSize === sent) runtime.lastSentSize = null;
   if (this.disposed || runtime.disposed || runtime.streamID !== sent.streamID) return;
   this.setShellStatus(runtime, `Resize: ${errorText(error)}`, true);
  });
 }

 private async reconnectShell(runtime: ShellRuntime): Promise<void> {
  if (this.disposed || runtime.disposed) return;
  if (!runtime.viewOpen) {
   await this.ensureShellMounted(runtime.paneID, { focus: true });
   return;
  }
  if (runtime.state === "opening" && runtime.openingPromise) return runtime.openingPromise;
  await this.beginShellStream(runtime, { stopPrevious: true, reconnecting: true, focusOnReady: true });
 }

 private beginShellStream(runtime: ShellRuntime, opts: { stopPrevious: boolean; reconnecting: boolean; focusOnReady: boolean }): Promise<void> {
  clearTimeout(runtime.reconnectTimer);
  runtime.reconnectTimer = undefined;
  const oldStreamID = opts.stopPrevious ? runtime.streamID : "";
  const streamID = crypto.randomUUID();
  runtime.streamID = streamID;
  runtime.state = "opening";
  runtime.hostGrid = false;
  runtime.historyRequest++;
  runtime.historyLoading = false;
  runtime.historyCursor = null;
  resetHostGridViewport(runtime.canvas, runtime.term, textSize("terminal"));
  runtime.focusOnReady = opts.focusOnReady;
  runtime.lastSentSize = null;
  runtime.visSeq = 0;
  runtime.lastVis = null;
  runtime.sequence = new TerminalSequence();
  if (opts.reconnecting) this.setShellStatus(runtime, "Reconnecting terminal…", false);

  const run = (async () => {
   try {
    if (oldStreamID) {
     await Desk.stopTerminal(runtime.viewToken, oldStreamID).catch(() => undefined);
     if (this.disposed || runtime.disposed || runtime.streamID !== streamID) return;
    }
    await Desk.startTerminal(runtime.viewToken, streamID);
    if (this.disposed || runtime.disposed || runtime.streamID !== streamID) return;
    runtime.state = "ready";
    this.syncShellPollVisibility(runtime);
    const shouldFocus = runtime.focusOnReady;
    runtime.focusOnReady = false;
    this.setShellStatus(runtime, "", false);
    this.fitShell(runtime);
    if (shouldFocus && this.visible && this.selectedKey === runtime.paneID) runtime.term?.focus();
   } catch (error) {
    if (this.disposed || runtime.disposed || runtime.streamID !== streamID) return;
    runtime.state = "disconnected";
    this.setShellStatus(runtime, `Terminal disconnected: ${errorText(error)}`, true);
   }
  })().finally(() => {
   if (runtime.openingPromise === run) runtime.openingPromise = null;
  });
  runtime.openingPromise = run;
  return run;
 }

 private teardownShellRuntime(paneID: string) {
  const runtime = this.runtimes.get(paneID);
  if (!runtime) return;
  this.runtimes.delete(paneID);
  runtime.disposed = true;
  clearTimeout(runtime.resizeTimer);
  clearTimeout(runtime.reconnectTimer);
  runtime.resize?.disconnect();
  runtime.resize = null;
  runtime.term?.dispose();
  runtime.term = null;
  runtime.fit = null;
  runtime.slot.remove();
  // Release local view/stream only; NEVER destroy the remote shell pane.
  if (runtime.viewOpen) {
   runtime.viewOpen = false;
   void Desk.closeAgentView(runtime.viewToken).catch(() => undefined);
  }
 }

 private teardownAllShellRuntimes() {
  for (const paneID of [...this.runtimes.keys()]) {
   this.teardownShellRuntime(paneID);
  }
 }

 private syncCapabilitiesUI() {
  const canCreate = this.caps.canCreate && this.serverSupported;
  this.addButton.hidden = !canCreate;
  this.addButton.disabled = this.creating || !canCreate;
  this.addButton.setAttribute("aria-busy", String(this.creating));
 }

 private renderTabs() {
  const pinned = new Set<string>(this.createdPaneIDs);
  if (!this.isAgentSelected) pinned.add(this.selectedKey);
  for (const paneID of this.transientShells.keys()) pinned.add(paneID);
  const scoped = scopeToolTerminals(
   this.shells,
   { machineID: this.options.target.machineID, agentDirs: this.scopeDirs },
   { pinnedPaneIDs: pinned, showAll: this.showAll },
  );

  const nodes: HTMLElement[] = [];
  const entries: { key: string; label: string; paneID: string }[] = [
   { key: AGENT_KEY, label: this.options.agentTitle || "Agent", paneID: this.options.agentPaneID },
   ...scoped.visible.map(s => ({ key: s.paneID, label: s.label || s.paneID, paneID: s.paneID })),
  ];
  for (const entry of entries) {
   const selected = this.selectedKey === entry.key;
   const tab = el("button", "ctt-tab");
   tab.type = "button";
   tab.setAttribute("role", "tab");
   tab.setAttribute("aria-selected", String(selected));
   tab.tabIndex = selected ? 0 : -1;
   tab.dataset.terminalKey = entry.key;
   tab.title = `${entry.label} (${entry.paneID})`;
   tab.append(el("span", "tool-icon ti-terminal ctt-icon-sm"), el("span", "ctt-tab-label", entry.label));
   tab.onclick = () => this.selectTab(entry.key);
   nodes.push(tab);
  }
  this.tablist.replaceChildren(...nodes);

  const hasToggle = scoped.scopingActive && scoped.hiddenCount > 0;
  this.scopeToggle.hidden = !hasToggle;
  if (hasToggle) {
   this.scopeToggle.textContent = this.showAll ? "Show fewer" : `Show all (${scoped.hiddenCount})`;
   this.scopeToggle.setAttribute("aria-expanded", String(this.showAll));
   this.scopeToggle.setAttribute(
    "aria-label",
    this.showAll ? "Show fewer terminals" : `Show all terminals (${scoped.hiddenCount} hidden)`,
   );
  }
  this.scopeEmptyNote.hidden = !(scoped.scopingActive && scoped.noneBelong && !this.showAll && scoped.visible.length === 0);
 }

 private handleTablistKeydown(event: KeyboardEvent) {
  const tabs = [...this.tablist.querySelectorAll<HTMLButtonElement>("[role=tab]")];
  if (tabs.length < 2) return;
  const currentIndex = tabs.findIndex(t => t.dataset.terminalKey === this.selectedKey);
  if (currentIndex < 0) return;
  let nextIndex = -1;
  if (event.key === "ArrowRight") nextIndex = (currentIndex + 1) % tabs.length;
  else if (event.key === "ArrowLeft") nextIndex = (currentIndex - 1 + tabs.length) % tabs.length;
  else if (event.key === "Home") nextIndex = 0;
  else if (event.key === "End") nextIndex = tabs.length - 1;
  if (nextIndex < 0) return;
  event.preventDefault();
  const nextTab = tabs[nextIndex]!;
  this.selectTab(nextTab.dataset.terminalKey!);
  this.tablist.querySelector<HTMLButtonElement>(`[data-terminal-key="${CSS.escape(this.selectedKey)}"]`)?.focus();
 }

 private syncSelectionUI() {
  const paneID = this.activePaneID;
  this.paneIDCode.textContent = paneID;
  this.paneIDCode.title = paneID;
  this.paneIDPill.hidden = !paneID;
  this.expandButton.hidden = !this.isAgentSelected;
  this.syncSlotInteractivity();
  this.renderNotice();
 }

 syncPollVisibility() {
  for (const runtime of this.runtimes.values()) this.syncShellPollVisibility(runtime);
 }

 private syncShellPollVisibility(runtime: ShellRuntime) {
  if (runtime.disposed || !runtime.streamID || runtime.state !== "ready" || !deskOffers("setTerminalVisible")) return;
  const visible = !this.disposed && this.visible && this.selectedKey === runtime.paneID && !isDocumentHidden();
  if (runtime.lastVis === visible) return;
  runtime.lastVis = visible;
  const seq = ++runtime.visSeq;
  void Desk.setTerminalVisible(runtime.viewToken, runtime.streamID, visible, seq).catch(() => undefined);
 }

 private syncSlotInteractivity() {
  const agentActive = this.visible && this.isAgentSelected;
  this.agentSlot.hidden = !this.isAgentSelected;
  this.agentSlot.inert = !agentActive;
  this.agentSlot.setAttribute("aria-hidden", String(!agentActive));

  for (const runtime of this.runtimes.values()) {
   const isSelected = this.selectedKey === runtime.paneID;
   const isInteractive = this.visible && isSelected;
   runtime.slot.hidden = !isSelected;
   runtime.slot.inert = !isInteractive;
   runtime.slot.setAttribute("aria-hidden", String(!isInteractive));
   this.syncShellPollVisibility(runtime);
  }
 }

 private setShellStatus(runtime: ShellRuntime, text: string, isError: boolean) {
  runtime.statusText = text;
  runtime.statusIsError = isError;
  if (this.selectedKey === runtime.paneID) this.renderNotice();
 }

 private showGlobalNotice(text: string, isError: boolean, canRetry?: () => void) {
  this.globalNotice = { text, isError, canRetry };
  this.renderNotice();
 }

 private clearNotice() {
  if (this.globalNotice) {
   this.globalNotice = null;
  } else if (!this.isAgentSelected) {
   const runtime = this.runtimes.get(this.selectedKey);
   if (runtime) { runtime.statusText = ""; runtime.statusIsError = false; }
  }
  this.renderNotice();
 }

 private renderNotice() {
  if (this.globalNotice) {
   this.noticeBar.hidden = false;
   this.noticeBar.setAttribute("role", this.globalNotice.isError ? "alert" : "status");
   this.noticeText.textContent = this.globalNotice.text;
   this.noticeRetry.hidden = !this.globalNotice.canRetry;
   this.noticeRetry.onclick = this.globalNotice.canRetry ?? null;
   this.noticeDismiss.hidden = false;
   return;
  }
  if (!this.isAgentSelected) {
   const runtime = this.runtimes.get(this.selectedKey);
   if (runtime?.statusText) {
    this.noticeBar.hidden = false;
    this.noticeBar.setAttribute("role", runtime.statusIsError ? "alert" : "status");
    this.noticeText.textContent = runtime.statusText;
    const canRetry = runtime.statusIsError && runtime.state === "disconnected";
    this.noticeRetry.hidden = !canRetry;
    this.noticeRetry.onclick = canRetry ? () => this.reconnectActive() : null;
    this.noticeDismiss.hidden = !runtime.statusIsError;
    return;
   }
  }
  this.noticeBar.hidden = true;
 }

 private async copyActivePaneID(): Promise<void> {
  const paneID = this.activePaneID;
  if (!paneID) return;
  try {
   if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(paneID);
   } else {
    await Desk.gramCopyText(paneID);
   }
   this.copyIcon.className = "tool-icon ti-check ctt-icon-sm";
   this.copyLabel.textContent = "Copied";
   this.copyLive.textContent = `Copied pane ID ${paneID}`;
   clearTimeout(this.copyTimer);
   this.copyTimer = setTimeout(() => {
    this.copyIcon.className = "tool-icon ti-copy ctt-icon-sm";
    this.copyLabel.textContent = "Copy";
    this.copyLive.textContent = "";
   }, 1800);
  } catch (error) {
   this.showGlobalNotice(`Couldn't copy pane ID: ${errorText(error)}`, true);
  }
 }
}

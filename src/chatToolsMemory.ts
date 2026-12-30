import { isSecretFilePath } from "./chatFilePolicy";
import { classifyFileKind, fileTabId, inferMimeFromPath, type ChatToolName, type RememberedTab } from "./chatToolsModel";
import type { ChatFile, ChatFileKind } from "./chatFiles";

/** Per-agent right-toolbar state remembered across app restarts in Web Storage (desktop, web, Android).
 *  Keyed by `agentToolKey` (`machineID\0session\0paneID`). Bounded by entries, tabs, and bytes (LRU). */
export const TOOL_MEMORY_MAX_AGENTS = 64;
export const TOOL_MEMORY_MAX_TABS = 16;
export const TOOL_MEMORY_MAX_BYTES = 64 * 1024;
export const TOOL_MEMORY_STORAGE_KEY = "herdrup.chatToolsMemory.v1";

const VALID_TOOLS = new Set<ChatToolName>(["preview", "terminal", "files", "prompts", "browser"]);
const VALID_NON_PREVIEW_TOOLS = new Set<Exclude<ChatToolName, "preview" | "browser">>(["terminal", "files", "prompts"]);
const VALID_FILE_KINDS = new Set<ChatFileKind>([
 "image", "pdf", "sheet", "document", "slides", "audio", "video", "page", "text", "archive", "other",
]);

export interface ToolsMemoryStorage {
 getItem(key: string): string | null;
 setItem(key: string, value: string): void;
 removeItem(key: string): void;
}

export interface ChatToolsMemoryOptions {
 storage?: ToolsMemoryStorage | null;
 maxTabs?: number;
 maxBytes?: number;
}

export interface RememberedTools {
 readonly open: boolean;
 readonly tab: ChatToolName;
 readonly terminalID?: string;
 readonly previewPath?: string;
 readonly activeTabId?: string;
 readonly openTabs?: readonly RememberedTab[];
 readonly width?: number;
 readonly expanded?: boolean;
 readonly scrollPositions?: Readonly<Record<string, number>>;
}

export type RestoreToolsPlan =
 | { kind: "none" }
 | { kind: "open"; tab: ChatToolName; terminalID?: string; previewPath?: string; activeTabId?: string; openTabs?: readonly RememberedTab[]; width?: number; expanded?: boolean; scrollPositions?: Readonly<Record<string, number>> };

function safeLocalStorage(): ToolsMemoryStorage | null {
 try {
  const s = (globalThis as { localStorage?: ToolsMemoryStorage }).localStorage;
  if (!s || typeof s.getItem !== "function" || typeof s.setItem !== "function" || typeof s.removeItem !== "function") {
   return null;
  }
  return s;
 } catch {
  return null;
 }
}

function stripUrlQuery(value: string): string {
 const trimmed = value.trim();
 if (!trimmed) return "";
 if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
  const q = trimmed.indexOf("?");
  const h = trimmed.indexOf("#");
  const cut = q >= 0 && h >= 0 ? Math.min(q, h) : Math.max(q, h);
  return cut >= 0 ? trimmed.slice(0, cut) : trimmed;
 }
 return trimmed;
}

function sanitizeFile(raw: unknown): ChatFile | null {
 if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
 const r = raw as Record<string, unknown>;
 const path = typeof r.path === "string" ? stripUrlQuery(r.path) : "";
 if (!path || path.length > 4096 || isSecretFilePath(path)) return null;
 const id = typeof r.id === "string" && r.id.trim() ? r.id.trim().slice(0, 256) : `cf:${path}`;
 const title = typeof r.title === "string" && r.title.trim() ? stripUrlQuery(r.title).slice(0, 200) : path.slice(path.lastIndexOf("/") + 1) || path;
 const mime = typeof r.mime === "string" && r.mime.trim() ? r.mime.trim().slice(0, 128) : inferMimeFromPath(path);
 const kind: ChatFileKind = typeof r.kind === "string" && VALID_FILE_KINDS.has(r.kind as ChatFileKind)
  ? (r.kind as ChatFileKind)
  : classifyFileKind(path, mime);
 const namedAt = typeof r.namedAt === "number" && Number.isFinite(r.namedAt) && r.namedAt >= 0 ? r.namedAt : 0;
 const size = typeof r.size === "number" && Number.isFinite(r.size) && r.size >= 0 ? r.size : undefined;
 const exists = typeof r.exists === "boolean" ? r.exists : true;
 const paneId = typeof r.paneId === "string" ? r.paneId.slice(0, 128) : "";
 const hostId = typeof r.hostId === "string" ? r.hostId.slice(0, 128) : "";
 const otherPath = typeof r.otherPath === "string" ? stripUrlQuery(r.otherPath) : "";
 // Never persist viewToken, dataBase64, or raw file contents.
 return {
  id,
  title,
  path,
  kind,
  mime,
  ...(size !== undefined ? { size } : {}),
  namedAt,
  exists,
  paneId,
  hostId,
  ...(otherPath && otherPath.length <= 4096 && !isSecretFilePath(otherPath) ? { otherPath } : {}),
 };
}

function sanitizeTab(raw: unknown): RememberedTab | null {
 if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
 const r = raw as Record<string, unknown>;
 if (r.kind === "file") {
  const file = sanitizeFile(r.file);
  return file ? { kind: "file", file } : null;
 }
 if (r.kind === "preview") {
  const path = typeof r.path === "string" ? stripUrlQuery(r.path) : "";
  if (!path || path.length > 4096 || isSecretFilePath(path)) return null;
  return { kind: "preview", path };
 }
 if (r.kind === "site") {
  const port = typeof r.port === "number" && Number.isInteger(r.port) && r.port >= 1 && r.port <= 65535 ? r.port : 0;
  if (!port) return null;
  const rawLabel = typeof r.label === "string" ? stripUrlQuery(r.label).slice(0, 120) : "";
  return rawLabel ? { kind: "site", port, label: rawLabel } : { kind: "site", port };
 }
 if (r.kind === "tool") {
  if (typeof r.tool === "string" && VALID_NON_PREVIEW_TOOLS.has(r.tool as Exclude<ChatToolName, "preview" | "browser">)) {
   return { kind: "tool", tool: r.tool as Exclude<ChatToolName, "preview" | "browser"> };
  }
  return null;
 }
 return null;
}

/** A tab id holds at most a path and its kind. */
const MAX_TAB_ID = 4096 + 16;

function tabIdOf(tab: RememberedTab): string {
 if (tab.kind === "file") return fileTabId(tab.file.path);
 if (tab.kind === "preview") return `preview:${tab.path}`;
 if (tab.kind === "site") return `site:port:${tab.port}`;
 return `tool:${tab.tool}`;
}

function capTabs(tabs: readonly RememberedTab[], maxTabs: number, activeTabId?: string): RememberedTab[] {
 const deduped: RememberedTab[] = [];
 const seen = new Set<string>();
 for (const raw of tabs) {
  const clean = sanitizeTab(raw);
  if (!clean) continue;
  const id = tabIdOf(clean);
  if (seen.has(id)) continue;
  seen.add(id);
  deduped.push(clean);
 }
 if (deduped.length <= maxTabs) return deduped;
 // Keep the most recent tabs, ensuring activeTabId stays included if present.
 const kept = deduped.slice(deduped.length - maxTabs);
 if (activeTabId && !kept.some(t => tabIdOf(t) === activeTabId)) {
  const active = deduped.find(t => tabIdOf(t) === activeTabId);
  if (active) {
   kept[0] = active;
  }
 }
 return kept;
}

function sanitizeScrollPositions(raw: unknown): Record<string, number> | undefined {
 if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
 const out: Record<string, number> = {};
 let count = 0;
 for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
  if (count >= 32) break;
  if (typeof k !== "string" || !k || k.length > MAX_TAB_ID) continue;
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0) continue;
  out[k] = Math.round(v);
  count++;
 }
 return count > 0 ? out : undefined;
}

/** An older app named a file's tab after the file's id, so one file could have two: `[old id, id]`. */
function olderFileTabIds(tabs: unknown): Map<string, string> {
 const ids = new Map<string, string>();
 for (const tab of Array.isArray(tabs) ? tabs : []) {
  const clean = sanitizeTab(tab);
  if (clean?.kind === "file") ids.set(`file:${clean.file.id}`, tabIdOf(clean));
 }
 return ids;
}

function sanitizeEntry(raw: unknown, maxTabs: number): RememberedTools | null {
 if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
 const r = raw as Record<string, unknown>;
 if (typeof r.open !== "boolean") return null;
 if (typeof r.tab !== "string" || !VALID_TOOLS.has(r.tab as ChatToolName)) return null;
 const tab = r.tab as ChatToolName;
 const terminalID = typeof r.terminalID === "string" && r.terminalID.trim() ? r.terminalID.trim().slice(0, 128) : undefined;
 const rawPreview = typeof r.previewPath === "string" ? stripUrlQuery(r.previewPath) : "";
 const previewPath = rawPreview && rawPreview.length <= 4096 && !isSecretFilePath(rawPreview) ? rawPreview : undefined;
 const savedActive = typeof r.activeTabId === "string" && r.activeTabId.trim() ? r.activeTabId.trim().slice(0, MAX_TAB_ID) : undefined;
 const older = olderFileTabIds(r.openTabs);
 const activeTabId = savedActive && (older.get(savedActive) ?? savedActive);
 const openTabs = Array.isArray(r.openTabs) ? capTabs(r.openTabs as RememberedTab[], maxTabs, activeTabId) : undefined;
 const width = typeof r.width === "number" && Number.isFinite(r.width) && r.width >= 200 && r.width <= 4000 ? Math.round(r.width) : undefined;
 const expanded = typeof r.expanded === "boolean" ? r.expanded : undefined;
 const savedScroll = sanitizeScrollPositions(r.scrollPositions);
 let scrollPositions = savedScroll;
 if (savedScroll && older.size) {
  scrollPositions = {};
  for (const [id, top] of Object.entries(savedScroll)) scrollPositions[older.get(id) ?? id] ??= top;
  // The place in the tab that was open wins.
  if (activeTabId && savedActive! in savedScroll) scrollPositions[activeTabId] = savedScroll[savedActive!]!;
 }
 return {
  open: r.open,
  tab,
  ...(terminalID ? { terminalID } : {}),
  ...(previewPath ? { previewPath } : {}),
  ...(activeTabId !== undefined ? { activeTabId } : {}),
  ...(openTabs !== undefined ? { openTabs } : {}),
  ...(width !== undefined ? { width } : {}),
  ...(expanded !== undefined ? { expanded } : {}),
  ...(scrollPositions !== undefined ? { scrollPositions } : {}),
 };
}

function utf8ByteLength(s: string): number {
 if (typeof TextEncoder !== "undefined") return new TextEncoder().encode(s).length;
 return s.length * 2;
}

export type ToolMemoryScope = "owner" | "web-owner" | "guest";

function machineMatchesScope(machineID: string, scope: ToolMemoryScope): boolean {
 if (scope === "guest") return machineID.startsWith("guest:");
 if (scope === "web-owner") return machineID.startsWith("owner:");
 return !machineID.startsWith("guest:") && !machineID.startsWith("owner:");
}

export class ChatToolsMemory {
 private readonly entries = new Map<string, RememberedTools>();
 private readonly storage: ToolsMemoryStorage | null;
 private readonly maxTabs: number;
 private readonly maxBytes: number;

 constructor(private readonly maxEntries = TOOL_MEMORY_MAX_AGENTS, opts?: ChatToolsMemoryOptions) {
  this.storage = opts && "storage" in opts ? (opts.storage ?? null) : safeLocalStorage();
  this.maxTabs = opts?.maxTabs ?? TOOL_MEMORY_MAX_TABS;
  this.maxBytes = opts?.maxBytes ?? TOOL_MEMORY_MAX_BYTES;
  this.load();
 }

 get size(): number {
  return this.entries.size;
 }

 get(key: string): RememberedTools | undefined {
  return this.entries.get(key);
 }

 rememberOpen(key: string, tab: ChatToolName, opts?: { terminalID?: string; previewPath?: string; activeTabId?: string; openTabs?: readonly RememberedTab[]; width?: number; expanded?: boolean; scrollPositions?: Readonly<Record<string, number>> }): void {
  const prev = this.entries.get(key);
  const terminalID = opts && "terminalID" in opts ? (opts.terminalID?.trim() || undefined) : prev?.terminalID;
  const rawPreview = opts && "previewPath" in opts ? (opts.previewPath?.trim() || undefined) : prev?.previewPath;
  const previewPath = rawPreview && !isSecretFilePath(rawPreview) ? stripUrlQuery(rawPreview) : undefined;
  const activeTabId = opts && "activeTabId" in opts ? opts.activeTabId : prev?.activeTabId;
  const rawOpenTabs = opts && "openTabs" in opts ? opts.openTabs : prev?.openTabs;
  const openTabs = rawOpenTabs !== undefined ? capTabs(rawOpenTabs, this.maxTabs, activeTabId) : undefined;
  const width = opts && "width" in opts ? opts.width : prev?.width;
  const expanded = opts && "expanded" in opts ? opts.expanded : prev?.expanded;
  const scrollPositions = opts && "scrollPositions" in opts ? opts.scrollPositions : prev?.scrollPositions;
  this.touch(key, {
   open: true,
   tab,
   ...(terminalID ? { terminalID } : {}),
   ...(previewPath ? { previewPath } : {}),
   ...(activeTabId !== undefined ? { activeTabId } : {}),
   ...(openTabs !== undefined ? { openTabs } : {}),
   ...(width !== undefined ? { width } : {}),
   ...(expanded !== undefined ? { expanded } : {}),
   ...(scrollPositions !== undefined ? { scrollPositions } : {}),
  });
 }

 rememberTerminal(key: string, terminalID: string | undefined): void {
  const prev = this.entries.get(key);
  if (!prev) return;
  const cleaned = terminalID?.trim() || undefined;
  const { terminalID: _old, ...rest } = prev;
  this.touch(key, {
   ...rest,
   ...(cleaned ? { terminalID: cleaned } : {}),
  });
 }

 rememberPreview(key: string, previewPath: string | undefined): void {
  const prev = this.entries.get(key);
  if (!prev) return;
  const raw = previewPath?.trim() || undefined;
  const cleaned = raw && !isSecretFilePath(raw) ? stripUrlQuery(raw) : undefined;
  const { previewPath: _old, ...rest } = prev;
  this.touch(key, {
   ...rest,
   ...(cleaned ? { previewPath: cleaned } : {}),
  });
 }

 rememberTabs(key: string, openTabs: readonly RememberedTab[], activeTabId?: string): void {
  const prev = this.entries.get(key);
  if (!prev) return;
  const nextActive = activeTabId !== undefined ? activeTabId : prev.activeTabId;
  this.touch(key, {
   ...prev,
   openTabs: capTabs(openTabs, this.maxTabs, nextActive),
   ...(activeTabId !== undefined ? { activeTabId } : {}),
  });
 }

 rememberWidth(key: string, width: number | undefined): void {
  const prev = this.entries.get(key);
  const cleanWidth = typeof width === "number" && Number.isFinite(width) && width >= 200 && width <= 4000 ? Math.round(width) : undefined;
  if (!prev) {
   if (cleanWidth === undefined) return;
   this.touch(key, { open: false, tab: "preview", width: cleanWidth });
   return;
  }
  const { width: _old, ...rest } = prev;
  this.touch(key, {
   ...rest,
   ...(cleanWidth !== undefined ? { width: cleanWidth } : {}),
  });
 }

 rememberExpanded(key: string, expanded: boolean): void {
  const prev = this.entries.get(key);
  if (!prev) return;
  this.touch(key, { ...prev, expanded });
 }

 rememberScroll(key: string, tabId: string, scrollTop: number): void {
  const prev = this.entries.get(key);
  if (!prev) return;
  const nextScroll = { ...(prev.scrollPositions ?? {}), [tabId]: Math.max(0, Math.round(scrollTop)) };
  this.touch(key, { ...prev, scrollPositions: sanitizeScrollPositions(nextScroll) });
 }

 /** Only an explicit user close (X, Escape, or toggle off) forgets the remembered toolbar. */
 forget(key: string): void {
  if (this.entries.delete(key)) this.save();
 }

 removeMachine(machineID: string): void {
  if (!machineID) return;
  const prefix = `${machineID}\0`;
  let changed = false;
  for (const key of [...this.entries.keys()]) {
   if (key.startsWith(prefix)) {
    this.entries.delete(key);
    changed = true;
   }
  }
  if (changed) this.save();
 }

 pruneMachines(keepMachineIDs: ReadonlySet<string>, scope?: ToolMemoryScope): void {
  let changed = false;
  for (const key of [...this.entries.keys()]) {
   const sep = key.indexOf("\0");
   const machineID = sep >= 0 ? key.slice(0, sep) : "";
   if (!machineID) continue;
   if (scope && !machineMatchesScope(machineID, scope)) continue;
   if (!keepMachineIDs.has(machineID)) {
    this.entries.delete(key);
    changed = true;
   }
  }
  if (changed) this.save();
 }

 clear(): void {
  this.entries.clear();
  try { this.storage?.removeItem(TOOL_MEMORY_STORAGE_KEY); } catch { /* ignore */ }
 }

 planRestore(key: string): RestoreToolsPlan {
  const saved = this.entries.get(key);
  if (!saved || !saved.open) return { kind: "none" };
  const hasTabs = (saved.openTabs?.length ?? 0) > 0;
  if (saved.tab === "preview" && !saved.previewPath && !hasTabs) return { kind: "none" };
  return {
   kind: "open",
   tab: saved.tab,
   ...(saved.terminalID ? { terminalID: saved.terminalID } : {}),
   ...(saved.previewPath ? { previewPath: saved.previewPath } : {}),
   ...(saved.activeTabId !== undefined ? { activeTabId: saved.activeTabId } : {}),
   ...(saved.openTabs !== undefined ? { openTabs: saved.openTabs } : {}),
   ...(saved.width !== undefined ? { width: saved.width } : {}),
   ...(saved.expanded !== undefined ? { expanded: saved.expanded } : {}),
   ...(saved.scrollPositions !== undefined ? { scrollPositions: saved.scrollPositions } : {}),
  };
 }

 private touch(key: string, value: RememberedTools): void {
  this.entries.delete(key);
  this.entries.set(key, value);
  while (this.entries.size > this.maxEntries) {
   const oldest = this.entries.keys().next().value;
   if (oldest === undefined) break;
   this.entries.delete(oldest);
  }
  this.save();
 }

 private load(): void {
  if (!this.storage) return;
  let raw: string | null = null;
  try { raw = this.storage.getItem(TOOL_MEMORY_STORAGE_KEY); } catch { return; }
  if (!raw || raw.length > this.maxBytes * 2) return;
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
  const doc = parsed as { v?: unknown; entries?: unknown };
  if (doc.v !== 1 || !Array.isArray(doc.entries)) return;
  for (const item of doc.entries) {
   if (!Array.isArray(item) || item.length !== 2) continue;
   const [key, val] = item;
   if (typeof key !== "string" || !key || key.length > 512) continue;
   const clean = sanitizeEntry(val, this.maxTabs);
   if (!clean) continue;
   this.entries.set(key, clean);
   while (this.entries.size > this.maxEntries) {
    const oldest = this.entries.keys().next().value;
    if (oldest === undefined) break;
    this.entries.delete(oldest);
   }
  }
 }

 private save(): void {
  if (!this.storage) return;
  if (this.entries.size === 0) {
   try { this.storage.removeItem(TOOL_MEMORY_STORAGE_KEY); } catch { /* ignore */ }
   return;
  }
  let serialized = JSON.stringify({ v: 1, entries: [...this.entries.entries()] });
  while (utf8ByteLength(serialized) > this.maxBytes && this.entries.size > 0) {
   const oldest = this.entries.keys().next().value;
   if (oldest === undefined) break;
   this.entries.delete(oldest);
   serialized = JSON.stringify({ v: 1, entries: [...this.entries.entries()] });
  }
  if (this.entries.size === 0) {
   try { this.storage.removeItem(TOOL_MEMORY_STORAGE_KEY); } catch { /* ignore */ }
   return;
  }
  try { this.storage.setItem(TOOL_MEMORY_STORAGE_KEY, serialized); } catch { /* quota or disabled */ }
 }
}

export const defaultToolMemory = new ChatToolsMemory();

let afterForgetting: () => void = () => {};
/** `run` is called after machines (or all of them) are forgotten, for what else a panel left. */
export function onToolMemoryForgotten(run: () => void): void { afterForgetting = run; }

export function clearToolMemory(): void {
 defaultToolMemory.clear();
 afterForgetting();
}

export function removeToolMemoryMachine(machineID: string): void {
 defaultToolMemory.removeMachine(machineID);
 afterForgetting();
}

export function pruneToolMemoryMachines(keepMachineIDs: ReadonlySet<string>, scope?: ToolMemoryScope): void {
 defaultToolMemory.pruneMachines(keepMachineIDs, scope);
 afterForgetting();
}

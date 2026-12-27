import { type ChatToolName, type RememberedTab } from "./chatToolsModel";

/** Per-agent right-toolbar state remembered in memory for this app run.
 *  Keyed by `agentToolKey` (`machineID\0session\0paneID`). Bounded by LRU. */
export const TOOL_MEMORY_MAX_AGENTS = 64;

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
 | { kind: "prime_only"; tab: ChatToolName; terminalID?: string; previewPath?: string; activeTabId?: string; openTabs?: readonly RememberedTab[]; width?: number; expanded?: boolean; scrollPositions?: Readonly<Record<string, number>> }
 | { kind: "open"; tab: ChatToolName; terminalID?: string; previewPath?: string; activeTabId?: string; openTabs?: readonly RememberedTab[]; width?: number; expanded?: boolean; scrollPositions?: Readonly<Record<string, number>> };

export class ChatToolsMemory {
 private readonly entries = new Map<string, RememberedTools>();

 constructor(private readonly maxEntries = TOOL_MEMORY_MAX_AGENTS) {}

 get size(): number {
  return this.entries.size;
 }

 get(key: string): RememberedTools | undefined {
  return this.entries.get(key);
 }

 rememberOpen(key: string, tab: ChatToolName, opts?: { terminalID?: string; previewPath?: string; activeTabId?: string; openTabs?: readonly RememberedTab[]; width?: number; expanded?: boolean; scrollPositions?: Readonly<Record<string, number>> }): void {
  const prev = this.entries.get(key);
  const terminalID = opts && "terminalID" in opts ? (opts.terminalID?.trim() || undefined) : prev?.terminalID;
  const previewPath = opts && "previewPath" in opts ? (opts.previewPath?.trim() || undefined) : prev?.previewPath;
  const activeTabId = opts && "activeTabId" in opts ? opts.activeTabId : prev?.activeTabId;
  const openTabs = opts && "openTabs" in opts ? opts.openTabs : prev?.openTabs;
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
  const cleaned = previewPath?.trim() || undefined;
  const { previewPath: _old, ...rest } = prev;
  this.touch(key, {
   ...rest,
   ...(cleaned ? { previewPath: cleaned } : {}),
  });
 }

 rememberTabs(key: string, openTabs: readonly RememberedTab[], activeTabId?: string): void {
  const prev = this.entries.get(key);
  if (!prev) return;
  this.touch(key, {
   ...prev,
   openTabs: [...openTabs],
   ...(activeTabId !== undefined ? { activeTabId } : {}),
  });
 }

 rememberWidth(key: string, width: number | undefined): void {
  const prev = this.entries.get(key);
  if (!prev) {
   if (width === undefined) return;
   this.touch(key, { open: false, tab: "preview", width });
   return;
  }
  const { width: _old, ...rest } = prev;
  this.touch(key, {
   ...rest,
   ...(width !== undefined ? { width } : {}),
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
  this.touch(key, { ...prev, scrollPositions: nextScroll });
 }

 /** Only an explicit user close (X, Escape, or toggle off) forgets the remembered toolbar. */
 forget(key: string): void {
  this.entries.delete(key);
 }

 clear(): void {
  this.entries.clear();
 }

 planRestore(key: string, ctx: { hasPendingRequest: boolean; narrow: boolean }): RestoreToolsPlan {
  if (ctx.hasPendingRequest) return { kind: "none" };
  const saved = this.entries.get(key);
  if (!saved || !saved.open) return { kind: "none" };
  const extras = {
   ...(saved.terminalID ? { terminalID: saved.terminalID } : {}),
   ...(saved.previewPath ? { previewPath: saved.previewPath } : {}),
   ...(saved.activeTabId !== undefined ? { activeTabId: saved.activeTabId } : {}),
   ...(saved.openTabs !== undefined ? { openTabs: saved.openTabs } : {}),
   ...(saved.width !== undefined ? { width: saved.width } : {}),
   ...(saved.expanded !== undefined ? { expanded: saved.expanded } : {}),
   ...(saved.scrollPositions !== undefined ? { scrollPositions: saved.scrollPositions } : {}),
  };
  if (ctx.narrow) {
   return {
    kind: "prime_only",
    tab: saved.tab,
    ...extras,
   };
  }
  const hasTabs = (saved.openTabs?.length ?? 0) > 0;
  if (saved.tab === "preview" && !saved.previewPath && !hasTabs && saved.activeTabId !== "start") {
   if (saved.terminalID) {
    return { kind: "prime_only", tab: saved.tab, terminalID: saved.terminalID };
   }
   return { kind: "none" };
  }
  return {
   kind: "open",
   tab: saved.tab,
   ...extras,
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
 }
}

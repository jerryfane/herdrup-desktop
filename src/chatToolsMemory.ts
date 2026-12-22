import { type ChatToolName } from "./chatToolsModel";

/** Per-agent right-toolbar state remembered in memory for this app run.
 *  Keyed by `agentToolKey` (`machineID\0session\0paneID`). Bounded by LRU. */
export const TOOL_MEMORY_MAX_AGENTS = 64;

export interface RememberedTools {
 readonly open: boolean;
 readonly tab: ChatToolName;
 readonly terminalID?: string;
 readonly previewPath?: string;
}

export type RestoreToolsPlan =
 | { kind: "none" }
 | { kind: "prime_only"; tab: ChatToolName; terminalID?: string; previewPath?: string }
 | { kind: "open"; tab: ChatToolName; terminalID?: string; previewPath?: string };

function normSession(session?: string): string {
 return !session || session === "default" ? "" : session;
}

export class ChatToolsMemory {
 private readonly entries = new Map<string, RememberedTools>();

 constructor(private readonly maxEntries = TOOL_MEMORY_MAX_AGENTS) {}

 get size(): number {
  return this.entries.size;
 }

 get(key: string): RememberedTools | undefined {
  return this.entries.get(key);
 }

 rememberOpen(key: string, tab: ChatToolName, opts?: { terminalID?: string; previewPath?: string }): void {
  const prev = this.entries.get(key);
  const terminalID = opts && "terminalID" in opts ? (opts.terminalID?.trim() || undefined) : prev?.terminalID;
  const previewPath = opts && "previewPath" in opts ? (opts.previewPath?.trim() || undefined) : prev?.previewPath;
  this.touch(key, {
   open: true,
   tab,
   ...(terminalID ? { terminalID } : {}),
   ...(previewPath ? { previewPath } : {}),
  });
 }

 rememberTerminal(key: string, terminalID: string | undefined): void {
  const prev = this.entries.get(key);
  if (!prev) return;
  const cleaned = terminalID?.trim() || undefined;
  this.touch(key, {
   open: prev.open,
   tab: prev.tab,
   ...(cleaned ? { terminalID: cleaned } : {}),
   ...(prev.previewPath ? { previewPath: prev.previewPath } : {}),
  });
 }

 rememberPreview(key: string, previewPath: string | undefined): void {
  const prev = this.entries.get(key);
  if (!prev) return;
  const cleaned = previewPath?.trim() || undefined;
  this.touch(key, {
   open: prev.open,
   tab: prev.tab,
   ...(prev.terminalID ? { terminalID: prev.terminalID } : {}),
   ...(cleaned ? { previewPath: cleaned } : {}),
  });
 }

 /** Only an explicit user close (X, Escape, or toggle off) forgets the remembered toolbar. */
 forget(key: string): void {
  this.entries.delete(key);
 }

 /** Drops entries for agents that are no longer present in the given machine+session board. */
 prune(scope: { machineID: string; session?: string }, livePaneIDs: ReadonlySet<string>): void {
  const prefix = `${scope.machineID}\0${normSession(scope.session)}\0`;
  for (const key of [...this.entries.keys()]) {
   if (!key.startsWith(prefix)) continue;
   const paneID = key.slice(prefix.length);
   if (!livePaneIDs.has(paneID)) this.entries.delete(key);
  }
 }

 clear(): void {
  this.entries.clear();
 }

 planRestore(key: string, ctx: { hasPendingRequest: boolean; narrow: boolean }): RestoreToolsPlan {
  if (ctx.hasPendingRequest) return { kind: "none" };
  const saved = this.entries.get(key);
  if (!saved || !saved.open) return { kind: "none" };
  if (ctx.narrow) {
   return {
    kind: "prime_only",
    tab: saved.tab,
    ...(saved.terminalID ? { terminalID: saved.terminalID } : {}),
    ...(saved.previewPath ? { previewPath: saved.previewPath } : {}),
   };
  }
  if (saved.tab === "preview" && !saved.previewPath) {
   if (saved.terminalID) {
    return { kind: "prime_only", tab: saved.tab, terminalID: saved.terminalID };
   }
   return { kind: "none" };
  }
  return {
   kind: "open",
   tab: saved.tab,
   ...(saved.terminalID ? { terminalID: saved.terminalID } : {}),
   ...(saved.previewPath ? { previewPath: saved.previewPath } : {}),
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

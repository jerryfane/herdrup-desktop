import type { Entry, TranscriptPage } from "./interactionModel";
import { clearToolMemory, pruneToolMemoryMachines, removeToolMemoryMachine } from "./chatToolsMemory";

/** Each agent's chat as last read, kept strictly in RAM as a per-scope (owner / web-owner / guest)
 *  LRU cache. Opening an agent again draws it immediately (0 ms network wait) and then refreshes
 *  incrementally in the background, without ever persisting private transcripts to Web Storage. */

/** Agents remembered per scope; the least recently opened goes first. */
export const CHAT_MEMORY_AGENTS = 64;
/** A chat with more loaded entries than this is not kept in memory. */
export const CHAT_MEMORY_MAX_ENTRIES = 2_000;
/** Total in-memory entries retained across all remembered agents in one scope. */
export const CHAT_MEMORY_MAX_TOTAL_ENTRIES = 16_000;
/** Distinct roster-prune entries retained per scope before bumping scopeEpoch to fail closed. */
export const CHAT_MEMORY_MAX_PRUNE_LOG = 64;

/** Legacy Web Storage key prefixes written by older builds (#1050) that must be purged on startup,
 *  sign-out, and connection removal so no orphaned transcripts remain on disk. */
export const LEGACY_CHAT_STORAGE_PREFIXES = ["herdrup.chatCache.", "herdrup.chatMemory."] as const;

export type ChatMemoryScope = "owner" | "web-owner" | "guest";

/** Typed cache target matching `AgentTarget` so key serialization stays internal to `ChatMemory`. */
export interface ChatCacheTarget {
 readonly machineID: string;
 readonly session: string;
 readonly paneID: string;
}

export interface RememberedChat {
 page: TranscriptPage;
 entries: Entry[];
 oldestCursor: string | undefined;
}

/** Fail-closed write token captured before a transcript read starts; commits only if neither the
 *  scope, the target's machine, nor any subsequent roster prune invalidated the target. */
export interface ChatWriteToken {
 readonly scope: ChatMemoryScope;
 readonly target: ChatCacheTarget;
 readonly scopeEpoch: number;
 readonly machineEpoch: number;
 readonly pruneSeq: number;
 readonly valid: boolean;
}

export type ChatWriteTokenSnapshot = Record<ChatMemoryScope, ChatWriteToken>;

/** Minimal delete-only view of Web Storage used solely to sweep legacy persisted keys. */
export interface LegacyChatStorage {
 readonly length?: number;
 key?(index: number): string | null;
 removeItem(key: string): void;
}

export interface ChatMemoryOptions {
 maxAgents?: number;
 maxEntries?: number;
 maxTotalEntries?: number;
 maxPruneLog?: number;
 legacyStorages?: () => readonly (LegacyChatStorage | null | undefined)[];
}

interface CachedEntry {
 readonly target: ChatCacheTarget;
 readonly chat: RememberedChat;
}

interface PruneRecord {
 readonly seq: number;
 readonly keep: ReadonlySet<string>;
}

interface ScopeState {
 readonly entries: Map<string, CachedEntry>;
 scopeEpoch: number;
 readonly machineEpochs: Map<string, number>;
 pruneSeq: number;
 pruneLog: PruneRecord[];
 confirmedRoster: ReadonlySet<string> | null;
}

const KNOWN_SCOPES: readonly ChatMemoryScope[] = ["owner", "web-owner", "guest"];

function targetKey(target: ChatCacheTarget): string {
 return JSON.stringify([target.machineID, target.session, target.paneID]);
}

function sameTarget(a: ChatCacheTarget, b: ChatCacheTarget): boolean {
 return a.machineID === b.machineID && a.session === b.session && a.paneID === b.paneID;
}

function setsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
 if (a.size !== b.size) return false;
 for (const value of a) {
  if (!b.has(value)) return false;
 }
 return true;
}

function safeLegacyStorage(kind: "localStorage" | "sessionStorage"): LegacyChatStorage | null {
 try {
  const s = (globalThis as Record<string, unknown>)[kind] as LegacyChatStorage | undefined;
  if (!s || typeof s.removeItem !== "function") return null;
  return s;
 } catch {
  return null;
 }
}

function defaultLegacyStorages(): readonly (LegacyChatStorage | null)[] {
 return [safeLegacyStorage("localStorage"), safeLegacyStorage("sessionStorage")];
}

/** Removes any legacy `#1050` chat-cache keys (`herdrup.chatCache.*` / `herdrup.chatMemory.*`)
 *  from Web Storage without reading or writing transcript payloads or touching unrelated keys. */
export function purgeLegacyChatStorage(storages: readonly (LegacyChatStorage | null | undefined)[] = defaultLegacyStorages()) {
 const seen = new Set<LegacyChatStorage>();
 for (const storage of storages) {
  if (!storage || seen.has(storage)) continue;
  seen.add(storage);
  if (typeof storage.key !== "function") continue;
  const toRemove: string[] = [];
  try {
   const len = storage.length;
   if (typeof len !== "number") continue;
   for (let i = 0; i < len; i++) {
    const key = storage.key(i);
    if (key !== null && LEGACY_CHAT_STORAGE_PREFIXES.some(prefix => key.startsWith(prefix))) {
     toRemove.push(key);
    }
   }
  } catch {
   /* ignore */
  }
  for (const key of toRemove) {
   try { storage.removeItem(key); } catch { /* ignore */ }
  }
 }
}

/** Scoped RAM-only LRU cache for agent transcripts with fail-closed write-token fencing. */
export class ChatMemory {
 private readonly maxAgents: number;
 private readonly maxEntries: number;
 private readonly maxTotalEntries: number;
 private readonly maxPruneLog: number;
 private readonly legacyStorages: () => readonly (LegacyChatStorage | null | undefined)[];
 private readonly scopes = new Map<ChatMemoryScope, ScopeState>();
 private writesBlocked = false;

 constructor(options: ChatMemoryOptions = {}) {
  this.maxAgents = options.maxAgents ?? CHAT_MEMORY_AGENTS;
  this.maxEntries = options.maxEntries ?? CHAT_MEMORY_MAX_ENTRIES;
  this.maxTotalEntries = options.maxTotalEntries ?? CHAT_MEMORY_MAX_TOTAL_ENTRIES;
  this.maxPruneLog = options.maxPruneLog ?? CHAT_MEMORY_MAX_PRUNE_LOG;
  this.legacyStorages = options.legacyStorages ?? defaultLegacyStorages;
  this.purgeLegacyStorage();
 }

 private stateOf(scope: ChatMemoryScope): ScopeState {
  let state = this.scopes.get(scope);
  if (!state) {
   state = {
    entries: new Map(),
    scopeEpoch: 0,
    machineEpochs: new Map(),
    pruneSeq: 0,
    pruneLog: [],
    confirmedRoster: null,
   };
   this.scopes.set(scope, state);
  }
  return state;
 }

 private enforceRamBudgets(map: Map<string, CachedEntry>) {
  while (map.size > this.maxAgents) {
   const oldest = map.keys().next().value;
   if (oldest === undefined) break;
   map.delete(oldest);
  }
  let total = 0;
  for (const { chat } of map.values()) total += chat.entries.length;
  while (total > this.maxTotalEntries && map.size > 1) {
   const oldest = map.keys().next().value;
   if (oldest === undefined) break;
   const removed = map.get(oldest);
   map.delete(oldest);
   if (removed) total -= removed.chat.entries.length;
  }
 }

 /** Fences new and in-flight writes while an account sign-out transition is pending. */
 setWritesBlocked(blocked: boolean) {
  this.writesBlocked = blocked;
 }

 /** Sweeps any leftover legacy Web Storage keys without touching unrelated storage keys. */
 purgeLegacyStorage() {
  purgeLegacyChatStorage(this.legacyStorages());
 }

 /** Captures a fail-closed write token for `(scope, target)` before a view reads transcripts. */
 beginWrite(scope: ChatMemoryScope, target: ChatCacheTarget): ChatWriteToken {
  const state = this.stateOf(scope);
  const frozenTarget: ChatCacheTarget = {
   machineID: target.machineID,
   session: target.session,
   paneID: target.paneID,
  };
  const valid = !this.writesBlocked
   && (state.confirmedRoster === null || state.confirmedRoster.has(frozenTarget.machineID));
  return {
   scope,
   target: frozenTarget,
   scopeEpoch: state.scopeEpoch,
   machineEpoch: state.machineEpochs.get(frozenTarget.machineID) ?? 0,
   pruneSeq: state.pruneSeq,
   valid,
  };
 }

 /** Captures write tokens across all 3 scopes when a view opens before its scope is known. */
 beginWriteAll(target: ChatCacheTarget): ChatWriteTokenSnapshot {
  return {
   owner: this.beginWrite("owner", target),
   "web-owner": this.beginWrite("web-owner", target),
   guest: this.beginWrite("guest", target),
  };
 }

 /** Reports whether `token` is still valid (not issued while sign-out was pending or outside a
  *  confirmed roster, and no scope clear, targeted machine removal, or excluding roster prune
  *  occurred since `beginWrite`). */
 isTokenValid(token: ChatWriteToken): boolean {
  if (!token.valid || this.writesBlocked) return false;
  const state = this.stateOf(token.scope);
  if (token.scopeEpoch !== state.scopeEpoch) return false;
  if (token.machineEpoch !== (state.machineEpochs.get(token.target.machineID) ?? 0)) return false;
  if (state.confirmedRoster !== null && !state.confirmedRoster.has(token.target.machineID)) return false;
  for (const record of state.pruneLog) {
   if (record.seq > token.pruneSeq && !record.keep.has(token.target.machineID)) {
    return false;
   }
  }
  return true;
 }

 /** Commits `chat` into RAM only if `token` is still valid and `chat` fits within entry budgets. */
 commitWrite(token: ChatWriteToken, chat: RememberedChat): boolean {
  if (!this.isTokenValid(token)) return false;
  const map = this.stateOf(token.scope).entries;
  const key = targetKey(token.target);
  map.delete(key);
  if (chat.entries.length > this.maxEntries) return false;
  map.set(key, { target: token.target, chat });
  this.enforceRamBudgets(map);
  return true;
 }

 /** The chat last read for `(scope, target)`, now the most recently used; undefined when absent
  *  or when an optional `token` has already been invalidated. */
 recall(scope: ChatMemoryScope, target: ChatCacheTarget, token?: ChatWriteToken): RememberedChat | undefined {
  if (token !== undefined) {
   if (token.scope !== scope || !sameTarget(token.target, target) || !this.isTokenValid(token)) {
    return undefined;
   }
  }
  const map = this.stateOf(scope).entries;
  const key = targetKey(target);
  const cached = map.get(key);
  if (!cached) return undefined;
  map.delete(key);
  map.set(key, cached);
  return cached.chat;
 }

 /** Deletes cached entries for `machineID` in `scope`, bumps its machine epoch so in-flight reads
  *  cannot commit, and sweeps any legacy Web Storage keys. */
 removeMachine(scope: ChatMemoryScope, machineID: string) {
  if (!machineID) return;
  const state = this.stateOf(scope);
  state.machineEpochs.set(machineID, (state.machineEpochs.get(machineID) ?? 0) + 1);
  for (const [key, entry] of state.entries) {
   if (entry.target.machineID === machineID) state.entries.delete(key);
  }
  this.purgeLegacyStorage();
 }

 /** Deletes cached entries in `scope` whose `machineID` is not in `keepMachineIDs`, updates the
  *  scope's confirmed roster so removed hosts cannot admit new writes until re-added, and records
  *  the prune in a bounded per-scope log so even a removed machine's first in-flight read fails closed. */
 pruneMachines(scope: ChatMemoryScope, keepMachineIDs: ReadonlySet<string>) {
  const state = this.stateOf(scope);
  const keep = new Set(keepMachineIDs);
  for (const [key, entry] of state.entries) {
   if (!keep.has(entry.target.machineID)) state.entries.delete(key);
  }
  state.pruneSeq++;
  const last = state.pruneLog[state.pruneLog.length - 1];
  if (last && setsEqual(last.keep, keep)) {
   state.pruneLog[state.pruneLog.length - 1] = { seq: state.pruneSeq, keep: last.keep };
   state.confirmedRoster = last.keep;
   return;
  }
  state.confirmedRoster = keep;
  state.pruneLog.push({ seq: state.pruneSeq, keep });
  if (state.pruneLog.length > this.maxPruneLog) {
   state.scopeEpoch++;
   state.pruneLog = [];
  }
 }

 /** Clears every cached entry in `scope`, bumps `scopeEpoch`, resets `pruneLog` and
  *  `confirmedRoster`, and sweeps legacy Web Storage keys. */
 clearScope(scope: ChatMemoryScope) {
  const state = this.stateOf(scope);
  state.scopeEpoch++;
  state.entries.clear();
  state.machineEpochs.clear();
  state.pruneLog = [];
  state.confirmedRoster = null;
  this.purgeLegacyStorage();
 }

 /** Clears all 3 scopes, bumps every `scopeEpoch`, resets confirmed rosters, and sweeps legacy
  *  Web Storage keys once. */
 clearAll() {
  for (const scope of KNOWN_SCOPES) {
   const state = this.stateOf(scope);
   state.scopeEpoch++;
   state.entries.clear();
   state.machineEpochs.clear();
   state.pruneLog = [];
   state.confirmedRoster = null;
  }
  this.purgeLegacyStorage();
 }

 /** Clears one scope, or all 3 known scopes when omitted. */
 forget(scope?: ChatMemoryScope) {
  if (scope !== undefined) {
   this.clearScope(scope);
   return;
  }
  this.clearAll();
 }
}

/** Tracks account sign-in transitions so one sign-out, account deletion, or current-device removal
 *  invalidates cached chats once immediately when initiated and does not repeat the clear when
 *  follow-up `accountChanged` / `accountDeleted` events arrive for the same transition. */
export class AccountCacheTransition {
 private signedIn: boolean | null = null;
 private cleared = false;
 private unscopedPending = false;
 private scopedPending = 0;

 constructor(
  private readonly onClear: () => void,
  private readonly onPendingChange?: (pending: boolean) => void,
 ) {}

 /** Whether a sign-out or current-device removal transition is currently in flight. */
 get pending(): boolean {
  return this.unscopedPending || this.scopedPending > 0;
 }

 private syncPending(wasPending: boolean) {
  const nowPending = this.pending;
  if (nowPending !== wasPending) this.onPendingChange?.(nowPending);
 }

 /** Seeds initial account state at startup without clearing. */
 seed(signedIn: boolean) {
  if (this.signedIn !== null || this.cleared || this.pending) return;
  this.signedIn = signedIn;
  this.cleared = !signedIn;
 }

 /** Immediately invalidates chats when a sign-out or current-device removal begins and fences
  *  write tokens opened while it is in flight. When `scoped` is true, holds the fence across
  *  intermediate `accountChanged(false)` events until the returned settlement callback runs. */
 beginSignOut(scoped = false): (signedIn: boolean) => void {
  const wasPending = this.pending;
  if (scoped) this.scopedPending++;
  else this.unscopedPending = true;
  this.syncPending(wasPending);
  this.signedIn = false;
  if (!this.cleared) {
   this.cleared = true;
   this.onClear();
  }
  let finished = false;
  return (signedIn: boolean) => {
   if (finished) return;
   finished = true;
   const prevPending = this.pending;
   if (scoped) this.scopedPending = Math.max(0, this.scopedPending - 1);
   else this.unscopedPending = false;
   this.syncPending(prevPending);
   this.observe(signedIn);
  };
 }

 /** Reconciles an observed account state change; clears once when leaving a signed-in session
  *  and releases an unscoped sign-out fence without repeating the legacy-storage sweep. */
 observe(signedIn: boolean) {
  const wasPending = this.pending;
  if (this.unscopedPending) {
   this.unscopedPending = false;
   this.syncPending(wasPending);
  }
  if (signedIn) {
   this.signedIn = true;
   this.cleared = false;
   return;
  }
  const was = this.signedIn;
  this.signedIn = false;
  if (this.cleared || was === false) return;
  this.cleared = true;
  this.onClear();
 }
}

const defaultMemory = new ChatMemory();
const defaultAccountTransition = new AccountCacheTransition(
 () => { defaultMemory.clearAll(); clearToolMemory(); },
 pending => defaultMemory.setWritesBlocked(pending),
);
let idleChatClearSuppressed = 0;

/** Captures a fail-closed write token for `(scope, target)` before reading transcripts. */
export function beginChatWrite(scope: ChatMemoryScope, target: ChatCacheTarget): ChatWriteToken {
 return defaultMemory.beginWrite(scope, target);
}

/** Captures write tokens across all scopes when a view opens before its scope is resolved. */
export function beginChatWriteAll(target: ChatCacheTarget): ChatWriteTokenSnapshot {
 return defaultMemory.beginWriteAll(target);
}

/** Commits `chat` into RAM only while `token` remains valid. */
export function commitChatWrite(token: ChatWriteToken, chat: RememberedChat): boolean {
 return defaultMemory.commitWrite(token, chat);
}

/** The chat last read for `(scope, target)`, now the most recently used; undefined when absent. */
export function recallChat(scope: ChatMemoryScope, target: ChatCacheTarget, token?: ChatWriteToken): RememberedChat | undefined {
 return defaultMemory.recall(scope, target, token);
}

/** Forgets every cached chat belonging to `machineID` in `scope` and fences its in-flight reads. */
export function removeChatMachine(scope: ChatMemoryScope, machineID: string) {
 defaultMemory.removeMachine(scope, machineID);
 removeToolMemoryMachine(machineID);
}

/** Prunes cached chats in `scope` whose `machineID` is not in `keepMachineIDs` and fences in-flight reads. */
export function pruneChatMachines(scope: ChatMemoryScope, keepMachineIDs: ReadonlySet<string>) {
 defaultMemory.pruneMachines(scope, keepMachineIDs);
 pruneToolMemoryMachines(keepMachineIDs, scope);
}

/** Forgets cached chats in `scope` (or all scopes when omitted) and sweeps legacy Web Storage keys. */
export function forgetChats(scope?: ChatMemoryScope) {
 defaultMemory.forget(scope);
 if (scope) pruneToolMemoryMachines(new Set(), scope);
 else clearToolMemory();
}

/** Runs `fn` while suppressing redundant chat-cache clears on `stateChanged({ phase: "idle" })`
 *  when the caller's teardown (account session end or explicit share removal) already owns chat
 *  invalidation. Terminal-screen clearing on `idle` still runs. */
export function withoutIdleChatClear<T>(fn: () => T): T {
 idleChatClearSuppressed++;
 try {
  return fn();
 } finally {
  idleChatClearSuppressed--;
 }
}

/** Clears cached chats on a connection `idle` transition unless suppressed by an owning account
 *  teardown or share-removal boundary. */
export function forgetChatsOnIdle() {
 if (idleChatClearSuppressed > 0 || defaultAccountTransition.pending) return;
 defaultMemory.clearAll();
}

/** Seeds initial account sign-in state without clearing. */
export function seedAccountChatState(signedIn: boolean) {
 defaultAccountTransition.seed(signedIn);
}

/** Immediately invalidates cached chats once when sign-out or current-device removal starts and
 *  fences writes opened while it is in flight. */
export function beginAccountSignOutChatClear(scoped = false): (signedIn: boolean) => void {
 return defaultAccountTransition.beginSignOut(scoped);
}

/** Observes an `accountChanged` state and clears cached chats once when transitioning out of sign-in. */
export function observeAccountChatState(signedIn: boolean) {
 defaultAccountTransition.observe(signedIn);
}

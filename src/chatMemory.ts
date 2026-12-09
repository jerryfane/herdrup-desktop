import type { Entry, TranscriptPage } from "./interactionModel";

/** Each agent's chat as last read, cached in memory and persisted per scope (owner / web-owner /
 *  guest) under strict byte and entry LRU budgets. Opening an agent again draws it immediately
 *  (0 ms network wait) and then refreshes incrementally in the background. */

/** Agents remembered per scope; the least recently opened goes first. */
export const CHAT_MEMORY_AGENTS = 64;
/** A chat with more loaded entries than this is not kept in memory. */
export const CHAT_MEMORY_MAX_ENTRIES = 2_000;
/** Total in-memory entries retained across all remembered agents in one scope. */
export const CHAT_MEMORY_MAX_TOTAL_ENTRIES = 16_000;
/** Maximum newest entries persisted per agent to keep localStorage fast and compact. */
export const CHAT_PERSIST_MAX_ENTRIES = 80;
/** Maximum serialized UTF-8 bytes persisted for a single agent. */
export const CHAT_PERSIST_MAX_AGENT_BYTES = 64 * 1024;
/** Maximum total serialized UTF-8 bytes persisted across all agents in one scope. */
export const CHAT_PERSIST_MAX_TOTAL_BYTES = 1_024 * 1024;

export type ChatMemoryScope = "owner" | "web-owner" | "guest";

export interface RememberedChat {
 page: TranscriptPage;
 entries: Entry[];
 oldestCursor: string | undefined;
 /** True when older entries were trimmed to fit persistence budgets; triggers a clean newest-page
  *  background refresh after painting the cached tail immediately. */
 trimmed?: boolean;
}

export interface ChatCacheEpoch {
 readonly scope: number;
 readonly connection: number;
}

export type ChatCacheEpochSnapshot = Record<ChatMemoryScope, ChatCacheEpoch>;

export interface ChatStorage {
 readonly length?: number;
 key?(index: number): string | null;
 getItem(key: string): string | null;
 setItem(key: string, value: string): void;
 removeItem(key: string): void;
}

export interface ChatMemoryOptions {
 storage?: (scope: ChatMemoryScope) => ChatStorage | null;
 maxAgents?: number;
 maxEntries?: number;
 maxTotalEntries?: number;
 persistMaxEntries?: number;
 persistMaxAgentBytes?: number;
 persistMaxTotalBytes?: number;
 prefix?: string;
}

interface IndexEntry {
 key: string;
 id: string;
 bytes: number;
}

const DEFAULT_PREFIX = "herdrup.chatCache.v1";
const KNOWN_SCOPES: readonly ChatMemoryScope[] = ["owner", "web-owner", "guest"];
const utf8Encoder = typeof TextEncoder !== "undefined" ? new TextEncoder() : null;

function utf8Bytes(text: string): number {
 return utf8Encoder ? utf8Encoder.encode(text).byteLength : text.length * 2;
}

function machineIDOfChatKey(key: string): string | null {
 try {
  const parsed = JSON.parse(key);
  if (parsed && typeof parsed === "object" && typeof (parsed as { machineID?: unknown }).machineID === "string") {
   return (parsed as { machineID: string }).machineID;
  }
 } catch {
  /* non-JSON custom key */
 }
 return null;
}

function safeStorage(kind: "localStorage" | "sessionStorage"): ChatStorage | null {
 try {
  const s = (globalThis as Record<string, unknown>)[kind] as ChatStorage | undefined;
  if (!s || typeof s.getItem !== "function" || typeof s.setItem !== "function" || typeof s.removeItem !== "function") return null;
  return s;
 } catch {
  return null;
 }
}

function defaultStorageFor(scope: ChatMemoryScope): ChatStorage | null {
 // Guest shares stay strictly in sessionStorage so they never share localStorage with owner chats.
 return scope === "guest" ? safeStorage("sessionStorage") : safeStorage("localStorage");
}

function isValidRememberedChat(value: unknown): value is RememberedChat {
 if (!value || typeof value !== "object") return false;
 const v = value as Record<string, unknown>;
 if (!v.page || typeof v.page !== "object") return false;
 const p = v.page as Record<string, unknown>;
 if (typeof p.after !== "string" || typeof p.session_id !== "string") return false;
 if (!Array.isArray(v.entries)) return false;
 if (v.oldestCursor !== undefined && typeof v.oldestCursor !== "string") return false;
 if (v.trimmed !== undefined && typeof v.trimmed !== "boolean") return false;
 return true;
}

/** Scoped LRU cache for agent transcripts with optional synchronous Web Storage persistence. */
export class ChatMemory {
 private readonly storageFor: (scope: ChatMemoryScope) => ChatStorage | null;
 private readonly maxAgents: number;
 private readonly maxEntries: number;
 private readonly maxTotalEntries: number;
 private readonly persistMaxEntries: number;
 private readonly persistMaxAgentBytes: number;
 private readonly persistMaxTotalBytes: number;
 private readonly prefix: string;
 private readonly scopes = new Map<ChatMemoryScope, Map<string, RememberedChat>>();
 private readonly lastPersisted = new Map<ChatMemoryScope, Map<string, string>>();
 private readonly scopeEpochs = new Map<ChatMemoryScope, number>();
 private readonly connectionEpochs = new Map<string, number>();
 private idSeq = 0;

 constructor(options: ChatMemoryOptions = {}) {
  this.storageFor = options.storage ?? defaultStorageFor;
  this.maxAgents = options.maxAgents ?? CHAT_MEMORY_AGENTS;
  this.maxEntries = options.maxEntries ?? CHAT_MEMORY_MAX_ENTRIES;
  this.maxTotalEntries = options.maxTotalEntries ?? CHAT_MEMORY_MAX_TOTAL_ENTRIES;
  this.persistMaxEntries = options.persistMaxEntries ?? CHAT_PERSIST_MAX_ENTRIES;
  this.persistMaxAgentBytes = options.persistMaxAgentBytes ?? CHAT_PERSIST_MAX_AGENT_BYTES;
  this.persistMaxTotalBytes = options.persistMaxTotalBytes ?? CHAT_PERSIST_MAX_TOTAL_BYTES;
  this.prefix = options.prefix ?? DEFAULT_PREFIX;
 }

 private scopePrefix(scope: ChatMemoryScope): string { return `${this.prefix}:${scope}:`; }
 private indexKey(scope: ChatMemoryScope): string { return `${this.prefix}:${scope}:index`; }
 private itemKey(scope: ChatMemoryScope, id: string): string { return `${this.prefix}:${scope}:item:${id}`; }

 private scopeEpoch(scope: ChatMemoryScope): number { return this.scopeEpochs.get(scope) ?? 0; }
 private bumpScopeEpoch(scope: ChatMemoryScope) { this.scopeEpochs.set(scope, this.scopeEpoch(scope) + 1); }

 private connectionEpochKey(scope: ChatMemoryScope, machineID: string): string { return `${scope}\0${machineID}`; }
 private connectionEpoch(scope: ChatMemoryScope, machineID: string): number {
  return this.connectionEpochs.get(this.connectionEpochKey(scope, machineID)) ?? 0;
 }
 private bumpConnectionEpoch(scope: ChatMemoryScope, machineID: string) {
  const k = this.connectionEpochKey(scope, machineID);
  this.connectionEpochs.set(k, (this.connectionEpochs.get(k) ?? 0) + 1);
 }

 /** Monotonic epoch pair for `(scope, machineID)`: any `forget()` or targeted connection purge
  *  bumps the relevant counter so in-flight or retained pre-sign-out polls cannot write back. */
 epoch(scope: ChatMemoryScope, machineID = ""): ChatCacheEpoch {
  return {
   scope: this.scopeEpoch(scope),
   connection: machineID ? this.connectionEpoch(scope, machineID) : 0,
  };
 }

 /** Captures the current epoch for every scope (and `machineID` if provided) when a view opens. */
 snapshotEpochs(machineID = ""): ChatCacheEpochSnapshot {
  return {
   owner: this.epoch("owner", machineID),
   "web-owner": this.epoch("web-owner", machineID),
   guest: this.epoch("guest", machineID),
  };
 }

 private ramMap(scope: ChatMemoryScope): Map<string, RememberedChat> {
  let map = this.scopes.get(scope);
  if (!map) { map = new Map(); this.scopes.set(scope, map); }
  return map;
 }

 private persistedMap(scope: ChatMemoryScope): Map<string, string> {
  let map = this.lastPersisted.get(scope);
  if (!map) { map = new Map(); this.lastPersisted.set(scope, map); }
  return map;
 }

 private readIndex(storage: ChatStorage, scope: ChatMemoryScope): IndexEntry[] {
  try {
   const raw = storage.getItem(this.indexKey(scope));
   if (!raw) return [];
   const parsed = JSON.parse(raw);
   if (!Array.isArray(parsed)) return [];
   return parsed.filter((e): e is IndexEntry =>
    !!e && typeof e === "object"
    && typeof (e as IndexEntry).key === "string"
    && typeof (e as IndexEntry).id === "string"
    && typeof (e as IndexEntry).bytes === "number"
    && Number.isFinite((e as IndexEntry).bytes)
    && (e as IndexEntry).bytes >= 0,
   );
  } catch {
   return [];
  }
 }

 private writeIndex(storage: ChatStorage, scope: ChatMemoryScope, index: IndexEntry[]): boolean {
  try {
   if (!index.length) {
    storage.removeItem(this.indexKey(scope));
    return true;
   }
   storage.setItem(this.indexKey(scope), JSON.stringify(index));
   return true;
  } catch {
   return false;
  }
 }

 private sweepPrefix(storage: ChatStorage, prefix: string) {
  if (typeof storage.length !== "number" || typeof storage.key !== "function") return;
  try {
   for (let i = storage.length - 1; i >= 0; i--) {
    const k = storage.key(i);
    if (k !== null && k.startsWith(prefix)) {
     try { storage.removeItem(k); } catch { /* ignore */ }
    }
   }
  } catch {
   /* ignore */
  }
 }

 private allocateId(index: readonly IndexEntry[]): string {
  const used = new Set(index.map(e => e.id));
  for (;;) {
   const candidate = `${Date.now().toString(36)}_${(++this.idSeq).toString(36)}`;
   if (!used.has(candidate)) return candidate;
  }
 }

 private enforceRamBudgets(map: Map<string, RememberedChat>) {
  while (map.size > this.maxAgents) {
   const oldest = map.keys().next().value;
   if (oldest === undefined) break;
   map.delete(oldest);
  }
  let total = 0;
  for (const chat of map.values()) total += chat.entries.length;
  while (total > this.maxTotalEntries && map.size > 1) {
   const oldest = map.keys().next().value;
   if (oldest === undefined) break;
   const removed = map.get(oldest);
   map.delete(oldest);
   if (removed) total -= removed.entries.length;
  }
 }

 /** Serializes a compact tail snapshot that fits within persistMaxEntries and persistMaxAgentBytes. */
 private serializeForStorage(chat: RememberedChat): { raw: string; bytes: number } | null {
  const slimPage: TranscriptPage = { ...chat.page, entries: [] };
  let trimmed = !!chat.trimmed;
  let entries = chat.entries;
  if (entries.length > this.persistMaxEntries) {
   entries = entries.slice(-this.persistMaxEntries);
   trimmed = true;
  }
  const encode = (slice: Entry[], isTrimmed: boolean) => {
   const payload: RememberedChat = {
    page: slimPage,
    entries: slice,
    oldestCursor: isTrimmed ? undefined : chat.oldestCursor,
    ...(isTrimmed ? { trimmed: true } : {}),
   };
   const raw = JSON.stringify(payload);
   return { raw, bytes: utf8Bytes(raw) };
  };
  let encoded = encode(entries, trimmed);
  if (encoded.bytes <= this.persistMaxAgentBytes) return encoded;

  // Binary search for the largest tail suffix of entries that fits within persistMaxAgentBytes.
  const emptyEncoded = encode([], true);
  if (emptyEncoded.bytes > this.persistMaxAgentBytes) return null;
  let lo = 0, hi = entries.length - 1;
  let best = emptyEncoded;
  while (lo <= hi) {
   const mid = (lo + hi) >> 1;
   const candidate = encode(entries.slice(entries.length - mid), true);
   if (candidate.bytes <= this.persistMaxAgentBytes) {
    best = candidate;
    lo = mid + 1;
   } else {
    hi = mid - 1;
   }
  }
  return best;
 }

 private removePersistedKey(scope: ChatMemoryScope, key: string) {
  this.lastPersisted.get(scope)?.delete(key);
  const storage = this.storageFor(scope);
  if (!storage) return;
  const index = this.readIndex(storage, scope);
  const at = index.findIndex(e => e.key === key);
  if (at < 0) return;
  const [removed] = index.splice(at, 1);
  try { storage.removeItem(this.itemKey(scope, removed!.id)); } catch { /* ignore */ }
  this.writeIndex(storage, scope, index);
 }

 private persist(scope: ChatMemoryScope, key: string, chat: RememberedChat) {
  const storage = this.storageFor(scope);
  if (!storage) return;
  const serialized = this.serializeForStorage(chat);
  if (!serialized || serialized.bytes > this.persistMaxTotalBytes) {
   this.removePersistedKey(scope, key);
   return;
  }
  const persisted = this.persistedMap(scope);
  const index = this.readIndex(storage, scope);
  const existingAt = index.findIndex(e => e.key === key);
  if (persisted.get(key) === serialized.raw && existingAt >= 0) {
   // Payload unchanged: only touch LRU order if it is not already the newest entry.
   if (existingAt !== index.length - 1) {
    const [item] = index.splice(existingAt, 1);
    index.push(item!);
    this.writeIndex(storage, scope, index);
   }
   return;
  }
  const id = existingAt >= 0 ? index.splice(existingAt, 1)[0]!.id : this.allocateId(index);
  index.push({ key, id, bytes: serialized.bytes });

  // Enforce persisted count and byte budgets (LRU eviction).
  const totalBytes = () => index.reduce((sum, e) => sum + e.bytes, 0);
  while ((index.length > this.maxAgents || totalBytes() > this.persistMaxTotalBytes) && index.length > 1) {
   const evicted = index.shift()!;
   persisted.delete(evicted.key);
   try { storage.removeItem(this.itemKey(scope, evicted.id)); } catch { /* ignore */ }
  }

  // Write payload; on QuotaExceededError, evict oldest entries and retry. If even a single entry
  // cannot be written, explicitly remove `id` so Web Storage never keeps a replaced value unindexed.
  for (;;) {
   try {
    storage.setItem(this.itemKey(scope, id), serialized.raw);
    break;
   } catch {
    if (index.length <= 1) {
     try { storage.removeItem(this.itemKey(scope, id)); } catch { /* ignore */ }
     index.pop();
     persisted.delete(key);
     this.writeIndex(storage, scope, index);
     return;
    }
    const evicted = index.shift()!;
    persisted.delete(evicted.key);
    try { storage.removeItem(this.itemKey(scope, evicted.id)); } catch { /* ignore */ }
   }
  }

  // Commit index; if QuotaExceededError hits on the index write, evict oldest entries and retry,
  // rolling back the payload key if even a 1-entry index cannot be persisted.
  for (;;) {
   if (this.writeIndex(storage, scope, index)) {
    persisted.set(key, serialized.raw);
    return;
   }
   if (index.length <= 1) {
    try { storage.removeItem(this.itemKey(scope, id)); } catch { /* ignore */ }
    index.pop();
    persisted.delete(key);
    this.writeIndex(storage, scope, index);
    return;
   }
   const evicted = index.shift()!;
   persisted.delete(evicted.key);
   try { storage.removeItem(this.itemKey(scope, evicted.id)); } catch { /* ignore */ }
  }
 }

 /** The chat last read for `key` in `scope`, now the most recently used; undefined when none. */
 recall(key: string, scope: ChatMemoryScope = "owner"): RememberedChat | undefined {
  const map = this.ramMap(scope);
  const cached = map.get(key);
  if (cached) {
   map.delete(key);
   map.set(key, cached);
   const storage = this.storageFor(scope);
   if (storage) {
    const index = this.readIndex(storage, scope);
    const at = index.findIndex(e => e.key === key);
    if (at >= 0 && at !== index.length - 1) {
     const [entry] = index.splice(at, 1);
     index.push(entry!);
     this.writeIndex(storage, scope, index);
    }
   }
   return cached;
  }
  const storage = this.storageFor(scope);
  if (!storage) return undefined;
  const index = this.readIndex(storage, scope);
  const at = index.findIndex(e => e.key === key);
  if (at < 0) return undefined;
  const entry = index[at]!;
  let raw: string | null = null;
  try { raw = storage.getItem(this.itemKey(scope, entry.id)); } catch { return undefined; }
  if (!raw) {
   index.splice(at, 1);
   this.writeIndex(storage, scope, index);
   return undefined;
  }
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch {
   index.splice(at, 1);
   try { storage.removeItem(this.itemKey(scope, entry.id)); } catch { /* ignore */ }
   this.writeIndex(storage, scope, index);
   return undefined;
  }
  if (!isValidRememberedChat(parsed)) {
   index.splice(at, 1);
   try { storage.removeItem(this.itemKey(scope, entry.id)); } catch { /* ignore */ }
   this.writeIndex(storage, scope, index);
   return undefined;
  }
  // Touch LRU in storage index and hydrate RAM cache.
  if (at !== index.length - 1) {
   index.splice(at, 1);
   index.push(entry);
   this.writeIndex(storage, scope, index);
  }
  map.set(key, parsed);
  this.enforceRamBudgets(map);
  this.persistedMap(scope).set(key, raw);
  return parsed;
 }

 /** Keeps `chat` for `key` in `scope` (dropping it when it has too many entries) and enforces LRU
  *  budgets. When `expectedEpoch` is provided and no longer matches the current scope/connection
  *  epoch (because `forget()` or a targeted connection purge happened since the view opened), the
  *  write is dropped for both RAM and storage. */
 remember(key: string, chat: RememberedChat, scope: ChatMemoryScope = "owner", expectedEpoch?: ChatCacheEpoch) {
  if (expectedEpoch !== undefined) {
   const machineID = machineIDOfChatKey(key) ?? "";
   const current = this.epoch(scope, machineID);
   if (expectedEpoch.scope !== current.scope || (machineID !== "" && expectedEpoch.connection !== current.connection)) {
    return;
   }
  }
  const map = this.ramMap(scope);
  map.delete(key);
  if (chat.entries.length > this.maxEntries) {
   this.removePersistedKey(scope, key);
   return;
  }
  map.set(key, chat);
  this.enforceRamBudgets(map);
  this.persist(scope, key, chat);
 }

 /** Forgets one key from `scope` in both memory and storage. */
 forgetKey(key: string, scope: ChatMemoryScope = "owner") {
  this.scopes.get(scope)?.delete(key);
  this.removePersistedKey(scope, key);
 }

 /** Forgets every cached chat in `scope` whose key satisfies `predicate`, in memory and storage. */
 forgetMatching(scope: ChatMemoryScope, predicate: (key: string) => boolean) {
  const bumped = new Set<string>();
  const bumpKey = (key: string) => {
   const id = machineIDOfChatKey(key);
   if (id !== null && !bumped.has(id)) {
    bumped.add(id);
    this.bumpConnectionEpoch(scope, id);
   }
  };
  const map = this.scopes.get(scope);
  if (map) {
   for (const key of [...map.keys()]) {
    if (predicate(key)) {
     map.delete(key);
     bumpKey(key);
    }
   }
  }
  const persisted = this.lastPersisted.get(scope);
  if (persisted) {
   for (const key of [...persisted.keys()]) {
    if (predicate(key)) {
     persisted.delete(key);
     bumpKey(key);
    }
   }
  }
  const storage = this.storageFor(scope);
  if (!storage) return;
  const index = this.readIndex(storage, scope);
  const kept: IndexEntry[] = [];
  let changed = false;
  for (const entry of index) {
   if (predicate(entry.key)) {
    changed = true;
    bumpKey(entry.key);
    try { storage.removeItem(this.itemKey(scope, entry.id)); } catch { /* ignore */ }
   } else {
    kept.push(entry);
   }
  }
  if (changed) this.writeIndex(storage, scope, kept);
 }

 /** Forgets every cached chat belonging to `machineID` in `scope` (whether active or inactive). */
 forgetConnection(machineID: string, scope: ChatMemoryScope) {
  if (!machineID) return;
  this.bumpConnectionEpoch(scope, machineID);
  this.forgetMatching(scope, key => machineIDOfChatKey(key) === machineID);
 }

 /** Prunes any cached chat in `scope` whose `machineID` is no longer in `allowedMachineIDs`. */
 pruneConnections(allowedMachineIDs: ReadonlySet<string>, scope: ChatMemoryScope) {
  this.forgetMatching(scope, key => {
   const id = machineIDOfChatKey(key);
   return id !== null && !allowedMachineIDs.has(id);
  });
 }

 /** Forgets every chat in `scope`, or across all 3 known scopes when omitted (disconnect, removed
  *  machine, left share, or sign-out). Increments the monotonic epoch so in-flight or retained
  *  pre-sign-out polls cannot write back cleared history, and sweeps every storage key under our
  *  prefix so orphaned items are guaranteed deleted. */
 forget(scope?: ChatMemoryScope) {
  if (scope !== undefined) {
   this.bumpScopeEpoch(scope);
   this.clearScope(scope);
   return;
  }
  const storages = new Set<ChatStorage>();
  for (const s of KNOWN_SCOPES) {
   this.bumpScopeEpoch(s);
   this.clearScope(s);
   const st = this.storageFor(s);
   if (st) storages.add(st);
  }
  const rootPrefix = `${this.prefix}:`;
  for (const st of storages) this.sweepPrefix(st, rootPrefix);
 }

 private clearScope(scope: ChatMemoryScope) {
  this.scopes.delete(scope);
  this.lastPersisted.delete(scope);
  const storage = this.storageFor(scope);
  if (!storage) return;
  const index = this.readIndex(storage, scope);
  for (const entry of index) {
   try { storage.removeItem(this.itemKey(scope, entry.id)); } catch { /* ignore */ }
  }
  try { storage.removeItem(this.indexKey(scope)); } catch { /* ignore */ }
  this.sweepPrefix(storage, this.scopePrefix(scope));
 }
}

const defaultMemory = new ChatMemory();

/** Current monotonic cache epoch for `(scope, machineID)`. */
export function chatCacheEpoch(scope: ChatMemoryScope, machineID = ""): ChatCacheEpoch {
 return defaultMemory.epoch(scope, machineID);
}

/** Captures the current cache epochs across all scopes for `machineID` when a view opens. */
export function snapshotChatCacheEpochs(machineID = ""): ChatCacheEpochSnapshot {
 return defaultMemory.snapshotEpochs(machineID);
}

/** The chat last read for `key`, now the most recently used; undefined when none. */
export function recallChat(key: string, scope: ChatMemoryScope = "owner"): RememberedChat | undefined {
 return defaultMemory.recall(key, scope);
}

/** Keeps `chat` for `key` (dropping it when it has too many entries) and the newest agents only. */
export function rememberChat(key: string, chat: RememberedChat, scope: ChatMemoryScope = "owner", expectedEpoch?: ChatCacheEpoch) {
 defaultMemory.remember(key, chat, scope, expectedEpoch);
}

/** Forgets every chat belonging to `machineID` in `scope` (active or inactive). */
export function forgetChatConnection(machineID: string, scope: ChatMemoryScope) {
 defaultMemory.forgetConnection(machineID, scope);
}

/** Prunes cached chats in `scope` whose `machineID` is no longer in `allowedMachineIDs`. */
export function pruneChatConnections(allowedMachineIDs: ReadonlySet<string>, scope: ChatMemoryScope) {
 defaultMemory.pruneConnections(allowedMachineIDs, scope);
}

/** Forgets every chat: the connection ended (disconnect, a removed machine, a left share, sign-out). */
export function forgetChats(scope: ChatMemoryScope | undefined = undefined) {
 defaultMemory.forget(scope);
}

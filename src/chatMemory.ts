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

export type ChatMemoryScope = "owner" | "web-owner" | "guest" | (string & {});

export interface RememberedChat {
 page: TranscriptPage;
 entries: Entry[];
 oldestCursor: string | undefined;
 /** True when older entries were trimmed to fit persistence budgets; triggers a clean newest-page
  *  background refresh after painting the cached tail immediately. */
 trimmed?: boolean;
}

export interface ChatStorage {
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

 private scopesKey(): string { return `${this.prefix}:scopes`; }
 private indexKey(scope: ChatMemoryScope): string { return `${this.prefix}:${scope}:index`; }
 private itemKey(scope: ChatMemoryScope, id: string): string { return `${this.prefix}:${scope}:item:${id}`; }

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
   this.registerScope(storage, scope);
   return true;
  } catch {
   return false;
  }
 }

 private registerScope(storage: ChatStorage, scope: ChatMemoryScope) {
  try {
   const raw = storage.getItem(this.scopesKey());
   const list: string[] = raw ? JSON.parse(raw) : [];
   if (!Array.isArray(list) || list.includes(scope)) return;
   list.push(scope);
   storage.setItem(this.scopesKey(), JSON.stringify(list));
  } catch {
   /* best-effort scope registry */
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

  // Write payload; on QuotaExceededError, evict oldest entries and retry gracefully.
  for (;;) {
   try {
    storage.setItem(this.itemKey(scope, id), serialized.raw);
    break;
   } catch {
    if (index.length <= 1) {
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
  persisted.set(key, serialized.raw);
  this.writeIndex(storage, scope, index);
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

 /** Keeps `chat` for `key` in `scope` (dropping it when it has too many entries) and enforces LRU budgets. */
 remember(key: string, chat: RememberedChat, scope: ChatMemoryScope = "owner") {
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

 /** Forgets every chat in `scope`, or across every scope when omitted (disconnect, removed machine,
  *  left share, or sign-out). */
 forget(scope?: ChatMemoryScope) {
  if (scope !== undefined) {
   this.clearScope(scope);
   return;
  }
  const allScopes = new Set<ChatMemoryScope>([...KNOWN_SCOPES, ...this.scopes.keys(), ...this.lastPersisted.keys()]);
  // Also discover any custom scopes persisted in storage.
  const storages = new Set<ChatStorage>();
  for (const s of allScopes) {
   const st = this.storageFor(s);
   if (st) storages.add(st);
  }
  for (const st of storages) {
   try {
    const raw = st.getItem(this.scopesKey());
    if (raw) {
     const parsed = JSON.parse(raw);
     if (Array.isArray(parsed)) for (const s of parsed) if (typeof s === "string") allScopes.add(s);
    }
   } catch { /* ignore */ }
  }
  for (const s of allScopes) this.clearScope(s);
  for (const st of storages) {
   try { st.removeItem(this.scopesKey()); } catch { /* ignore */ }
  }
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
 }
}

const defaultMemory = new ChatMemory();

/** The chat last read for `key`, now the most recently used; undefined when none. */
export function recallChat(key: string, scope: ChatMemoryScope = "owner"): RememberedChat | undefined {
 return defaultMemory.recall(key, scope);
}

/** Keeps `chat` for `key` (dropping it when it has too many entries) and the newest agents only. */
export function rememberChat(key: string, chat: RememberedChat, scope: ChatMemoryScope = "owner") {
 defaultMemory.remember(key, chat, scope);
}

/** Forgets every chat: the connection ended (disconnect, a removed machine, a left share, sign-out). */
export function forgetChats(scope: ChatMemoryScope | undefined = undefined) {
 defaultMemory.forget(scope);
}

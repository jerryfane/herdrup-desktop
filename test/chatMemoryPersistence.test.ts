import { expect, test } from "bun:test";
import {
 CHAT_MEMORY_AGENTS,
 CHAT_MEMORY_MAX_TOTAL_ENTRIES,
 CHAT_PERSIST_MAX_ENTRIES,
 ChatMemory,
 type ChatStorage,
} from "../src/chatMemory";
import type { Entry, TranscriptPage } from "../src/interactionModel";

class MapStorage implements ChatStorage {
 readonly data = new Map<string, string>();
 setCalls = 0;
 maxKeys = Infinity;
 maxBytes = Infinity;
 failPredicate: ((key: string, value: string) => boolean) | null = null;

 get length(): number {
  return this.data.size;
 }
 key(index: number): string | null {
  let i = 0;
  for (const k of this.data.keys()) {
   if (i === index) return k;
   i++;
  }
  return null;
 }
 getItem(key: string): string | null {
  return this.data.get(key) ?? null;
 }
 setItem(key: string, value: string): void {
  this.setCalls++;
  if (this.failPredicate?.(key, value)) {
   throw new Error("QuotaExceededError");
  }
  if (!this.data.has(key) && this.data.size >= this.maxKeys) {
   throw new Error("QuotaExceededError");
  }
  let bytes = 0;
  for (const [k, v] of this.data) {
   if (k !== key) bytes += k.length + v.length;
  }
  if (bytes + key.length + value.length > this.maxBytes) {
   throw new Error("QuotaExceededError");
  }
  this.data.set(key, value);
 }
 removeItem(key: string): void {
  this.data.delete(key);
 }
}

const page = (after: string, session = "s1"): TranscriptPage => ({ after, session_id: session, entries: [] });
const makeEntries = (n: number, text = "x"): Entry[] =>
 Array.from({ length: n }, (_, i) => ({ kind: "user", id: `u${i}`, ts_ms: i + 1, text }) as Entry);

test("persists up to 64 agents across ChatMemory re-instantiation with LRU eviction", () => {
 expect(CHAT_MEMORY_AGENTS).toBe(64);
 const store = new MapStorage();
 const mem1 = new ChatMemory({ storage: () => store });
 for (let i = 0; i < CHAT_MEMORY_AGENTS; i++) {
  mem1.remember(`agent-${i}`, { page: page(`c${i}`), entries: makeEntries(2), oldestCursor: `b${i}` }, "owner");
 }
 // Touch agent-0 so it becomes MRU; inserting agent-64 evicts agent-1, not agent-0.
 expect(mem1.recall("agent-0", "owner")?.page.after).toBe("c0");
 mem1.remember("agent-64", { page: page("c64"), entries: makeEntries(2), oldestCursor: "b64" }, "owner");

 // Simulate full app restart with a fresh ChatMemory over the same storage.
 const mem2 = new ChatMemory({ storage: () => store });
 expect(mem2.recall("agent-1", "owner")).toBeUndefined();
 expect(mem2.recall("agent-0", "owner")?.page.after).toBe("c0");
 expect(mem2.recall("agent-0", "owner")?.oldestCursor).toBe("b0");
 expect(mem2.recall("agent-64", "owner")?.page.after).toBe("c64");
 expect(mem2.recall("agent-63", "owner")?.page.after).toBe("c63");
});

test("strictly isolates owner, web-owner, and guest scopes even for identical keys on shared storage", () => {
 const store = new MapStorage();
 const mem1 = new ChatMemory({ storage: () => store });
 const sameKey = JSON.stringify({ machineID: "m1", session: "", paneID: "p1" });

 mem1.remember(sameKey, { page: page("owner-after", "s-owner"), entries: makeEntries(1, "owner secret"), oldestCursor: "bo" }, "owner");
 mem1.remember(sameKey, { page: page("guest-after", "s-guest"), entries: makeEntries(1, "guest view"), oldestCursor: "bg" }, "guest");
 mem1.remember(sameKey, { page: page("web-after", "s-web"), entries: makeEntries(1, "web owner"), oldestCursor: "bw" }, "web-owner");

 const mem2 = new ChatMemory({ storage: () => store });
 expect(mem2.recall(sameKey, "owner")?.entries[0]?.text).toBe("owner secret");
 expect(mem2.recall(sameKey, "guest")?.entries[0]?.text).toBe("guest view");
 expect(mem2.recall(sameKey, "web-owner")?.entries[0]?.text).toBe("web owner");

 // Forgetting guest leaves owner and web-owner untouched.
 mem2.forget("guest");
 const mem3 = new ChatMemory({ storage: () => store });
 expect(mem3.recall(sameKey, "guest")).toBeUndefined();
 expect(mem3.recall(sameKey, "owner")?.entries[0]?.text).toBe("owner secret");
 expect(mem3.recall(sameKey, "web-owner")?.entries[0]?.text).toBe("web owner");

 // No persisted scope registry key is written (fixed 3-value scope union).
 expect([...store.data.keys()].some(k => k.endsWith(":scopes"))).toBe(false);

 // Forgetting all (disconnect / sign-out) wipes every scope and leaves storage empty.
 mem3.forget();
 expect(store.data.size).toBe(0);
 const mem4 = new ChatMemory({ storage: () => store });
 expect(mem4.recall(sameKey, "owner")).toBeUndefined();
 expect(mem4.recall(sameKey, "web-owner")).toBeUndefined();
});

test("enforces per-agent entry/byte trimming and total byte LRU eviction on persistence", () => {
 const store = new MapStorage();
 const mem1 = new ChatMemory({
  storage: () => store,
  persistMaxEntries: 10,
  persistMaxAgentBytes: 2_000,
  persistMaxTotalBytes: 3_500,
 });

 // Exceeding persistMaxEntries trims to the newest 10 entries, marks trimmed: true, and clears oldestCursor.
 mem1.remember("long-chat", { page: page("c-long"), entries: makeEntries(CHAT_PERSIST_MAX_ENTRIES + 5, "msg"), oldestCursor: "old-cur" }, "owner");
 const mem2 = new ChatMemory({ storage: () => store, persistMaxEntries: 10, persistMaxAgentBytes: 2_000, persistMaxTotalBytes: 3_500 });
 const recalledLong = mem2.recall("long-chat", "owner");
 expect(recalledLong).toBeDefined();
 expect(recalledLong!.entries).toHaveLength(10);
 expect(recalledLong!.entries[0]!.id).toBe(`u${CHAT_PERSIST_MAX_ENTRIES + 5 - 10}`);
 expect(recalledLong!.trimmed).toBe(true);
 expect(recalledLong!.oldestCursor).toBeUndefined();

 // Total byte budget evicts oldest persisted agents cleanly.
 const bigText = "A".repeat(400);
 mem2.remember("b1", { page: page("c1"), entries: makeEntries(3, bigText), oldestCursor: "o1" }, "owner");
 mem2.remember("b2", { page: page("c2"), entries: makeEntries(3, bigText), oldestCursor: "o2" }, "owner");
 mem2.remember("b3", { page: page("c3"), entries: makeEntries(3, bigText), oldestCursor: "o3" }, "owner");

 const mem3 = new ChatMemory({ storage: () => store, persistMaxEntries: 10, persistMaxAgentBytes: 2_000, persistMaxTotalBytes: 3_500 });
 expect(mem3.recall("long-chat", "owner")).toBeUndefined();
 expect(mem3.recall("b1", "owner")).toBeUndefined();
 expect(mem3.recall("b3", "owner")?.page.after).toBe("c3");
});

test("handles QuotaExceededError, corrupt storage records, and no-op rewrite skipping cleanly", () => {
 const store = new MapStorage();
 const mem = new ChatMemory({ storage: () => store });
 const chat = { page: page("c1"), entries: makeEntries(2, "steady"), oldestCursor: "b1" };
 mem.remember("a1", chat, "owner");
 const writesAfterFirst = store.setCalls;
 // Unchanged payload does not rewrite localStorage on idle polls.
 mem.remember("a1", chat, "owner");
 expect(store.setCalls).toBe(writesAfterFirst);

 // Corrupt item JSON is discarded gracefully on recall without throwing.
 for (const k of store.data.keys()) {
  if (k.includes(":item:")) store.data.set(k, "{corrupt json");
 }
 const fresh = new ChatMemory({ storage: () => store });
 expect(fresh.recall("a1", "owner")).toBeUndefined();

 // QuotaExceededError triggers LRU eviction and never throws to callers.
 const tight = new MapStorage();
 tight.maxKeys = 3; // index + 2 items max
 const qMem = new ChatMemory({ storage: () => tight });
 qMem.remember("k1", { page: page("1"), entries: makeEntries(1), oldestCursor: undefined }, "owner");
 qMem.remember("k2", { page: page("2"), entries: makeEntries(1), oldestCursor: undefined }, "owner");
 expect(() => qMem.remember("k3", { page: page("3"), entries: makeEntries(1), oldestCursor: undefined }, "owner")).not.toThrow();
 const qReload = new ChatMemory({ storage: () => tight });
 expect(qReload.recall("k3", "owner")?.page.after).toBe("3");
 expect(qReload.recall("k1", "owner")).toBeUndefined();
});

 test("enforces total in-memory entry budget across agents", () => {
 const mem = new ChatMemory({ storage: () => null, maxTotalEntries: 100 });
 expect(CHAT_MEMORY_MAX_TOTAL_ENTRIES).toBe(16_000);
 mem.remember("a1", { page: page("1"), entries: makeEntries(60), oldestCursor: undefined }, "owner");
 mem.remember("a2", { page: page("2"), entries: makeEntries(60), oldestCursor: undefined }, "owner");
 // Inserting a2 pushes total to 120 > 100, evicting a1.
 expect(mem.recall("a1", "owner")).toBeUndefined();
 expect(mem.recall("a2", "owner")?.entries).toHaveLength(60);
});

test("P1 #1a: quota failure on index write rolls back payload and forget() leaves storage empty", () => {
 const indexFailStore = new MapStorage();
 indexFailStore.failPredicate = key => key.endsWith(":index");
 const memA = new ChatMemory({ storage: () => indexFailStore });
 memA.remember("a1", { page: page("c1"), entries: makeEntries(1, "TOP_SECRET_INDEX_FAIL"), oldestCursor: undefined }, "owner");
 expect([...indexFailStore.data.values()].some(v => v.includes("TOP_SECRET_INDEX_FAIL"))).toBe(false);
 memA.forget();
 expect(indexFailStore.data.size).toBe(0);
});

test("P1 #1b: quota failure replacing an existing item removes the old unindexed payload so forget() leaves nothing behind", () => {
 const replaceFailStore = new MapStorage();
 const memB = new ChatMemory({ storage: () => replaceFailStore });
 memB.remember("a1", { page: page("c1"), entries: makeEntries(1, "OLD_PRIVATE_TRANSCRIPT"), oldestCursor: undefined }, "owner");
 expect([...replaceFailStore.data.values()].some(v => v.includes("OLD_PRIVATE_TRANSCRIPT"))).toBe(true);
 // Next update is larger and exceeds storage quota: Web Storage preserves OLD_PRIVATE_TRANSCRIPT unless explicitly removed.
 replaceFailStore.failPredicate = key => key.includes(":item:");
 memB.remember("a1", { page: page("c2"), entries: makeEntries(2, "LARGER_NEW_TRANSCRIPT"), oldestCursor: undefined }, "owner");
 replaceFailStore.failPredicate = null;
 expect([...replaceFailStore.data.values()].some(v => v.includes("OLD_PRIVATE_TRANSCRIPT"))).toBe(false);
 memB.forget();
 expect(replaceFailStore.data.size).toBe(0);
});

test("P1 #1c: forget() sweeps crash-orphaned keys under the chat cache prefix while leaving unrelated keys intact", () => {
 const orphanStore = new MapStorage();
 orphanStore.data.set("herdrup.chatCache.v1:owner:item:orphan_1", JSON.stringify({ entries: [{ text: "CRASH_ORPHAN_SECRET" }] }));
 orphanStore.data.set("unrelated.key", "keep-me");
 const memC = new ChatMemory({ storage: () => orphanStore });
 memC.forget("owner");
 expect(orphanStore.data.has("herdrup.chatCache.v1:owner:item:orphan_1")).toBe(false);
 expect(orphanStore.data.get("unrelated.key")).toBe("keep-me");
});

test("forgetConnection and pruneConnections remove target connections and invalidate in-flight epochs", () => {
 const store = new MapStorage();
 const mem = new ChatMemory({ storage: () => store });
 const kA1 = JSON.stringify({ machineID: "mA", session: "", paneID: "p1" });
 const kA2 = JSON.stringify({ machineID: "mA", session: "s2", paneID: "p2" });
 const kB1 = JSON.stringify({ machineID: "mB", session: "", paneID: "p1" });
 const kC1 = JSON.stringify({ machineID: "mC", session: "", paneID: "p1" });

 const epochA = mem.epoch("owner", "mA");
 const epochB = mem.epoch("owner", "mB");
 mem.remember(kA1, { page: page("a1"), entries: makeEntries(1, "SEC_A1"), oldestCursor: undefined }, "owner", epochA);
 mem.remember(kA2, { page: page("a2"), entries: makeEntries(1, "SEC_A2"), oldestCursor: undefined }, "owner", epochA);
 mem.remember(kB1, { page: page("b1"), entries: makeEntries(1, "SEC_B1"), oldestCursor: undefined }, "owner", epochB);
 mem.remember(kC1, { page: page("c1"), entries: makeEntries(1, "SEC_C1"), oldestCursor: undefined }, "owner");

 mem.forgetConnection("mA", "owner");
 expect(mem.recall(kA1, "owner")).toBeUndefined();
 expect(mem.recall(kA2, "owner")).toBeUndefined();
 expect([...store.data.values()].some(v => v.includes("SEC_A1") || v.includes("SEC_A2"))).toBe(false);
 // Stale in-flight write with pre-removal epoch for mA is dropped, while mB is still allowed.
 mem.remember(kA1, { page: page("a3"), entries: makeEntries(1, "LATE_A"), oldestCursor: undefined }, "owner", epochA);
 expect(mem.recall(kA1, "owner")).toBeUndefined();
 expect([...store.data.values()].some(v => v.includes("LATE_A"))).toBe(false);
 mem.remember(kB1, { page: page("b2"), entries: makeEntries(1, "FRESH_B"), oldestCursor: undefined }, "owner", epochB);
 expect(mem.recall(kB1, "owner")?.entries[0]?.text).toBe("FRESH_B");

 // pruneConnections keeps only allowed machineIDs.
 mem.pruneConnections(new Set(["mB"]), "owner");
 expect(mem.recall(kC1, "owner")).toBeUndefined();
 expect([...store.data.values()].some(v => v.includes("SEC_C1"))).toBe(false);
 expect(mem.recall(kB1, "owner")?.entries[0]?.text).toBe("FRESH_B");
});

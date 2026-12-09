import { expect, test } from "bun:test";
import {
 AccountCacheTransition,
 CHAT_MEMORY_AGENTS,
 CHAT_MEMORY_MAX_ENTRIES,
 CHAT_MEMORY_MAX_PRUNE_LOG,
 CHAT_MEMORY_MAX_TOTAL_ENTRIES,
 ChatMemory,
 type ChatCacheTarget,
 type LegacyChatStorage,
} from "../src/chatMemory";
import type { Entry, TranscriptPage } from "../src/interactionModel";

class SpyStorage implements LegacyChatStorage {
 readonly data = new Map<string, string>();
 setCalls = 0;
 getCalls = 0;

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
  this.getCalls++;
  return this.data.get(key) ?? null;
 }
 setItem(key: string, value: string): void {
  this.setCalls++;
  this.data.set(key, value);
 }
 removeItem(key: string): void {
  this.data.delete(key);
 }
}

const page = (after: string, session = "s1"): TranscriptPage => ({ after, session_id: session, entries: [] });
const makeEntries = (n: number, text = "x"): Entry[] =>
 Array.from({ length: n }, (_, i) => ({ kind: "user", id: `u${i}`, ts_ms: i + 1, text }) as Entry);
const target = (machineID: string, paneID = "p1", session = ""): ChatCacheTarget => ({ machineID, session, paneID });

test("keeps up to 64 agents per scope in RAM with LRU and total-entry budgets, never touching Web Storage", () => {
 expect(CHAT_MEMORY_AGENTS).toBe(64);
 expect(CHAT_MEMORY_MAX_TOTAL_ENTRIES).toBe(16_000);
 const local = new SpyStorage();
 const session = new SpyStorage();
 local.data.set("unrelated.pref", "dark");

 const mem = new ChatMemory({ legacyStorages: () => [local, session] });
 for (let i = 0; i < CHAT_MEMORY_AGENTS; i++) {
  const t = target("m1", `p${i}`);
  expect(mem.commitWrite(mem.beginWrite("owner", t), { page: page(`c${i}`), entries: makeEntries(2, `secret-${i}`), oldestCursor: `b${i}` })).toBe(true);
 }
 // Touch p0 so it becomes MRU; inserting p64 evicts p1, not p0.
 expect(mem.recall("owner", target("m1", "p0"))?.page.after).toBe("c0");
 expect(mem.commitWrite(mem.beginWrite("owner", target("m1", "p64")), { page: page("c64"), entries: makeEntries(2), oldestCursor: "b64" })).toBe(true);
 expect(mem.recall("owner", target("m1", "p1"))).toBeUndefined();
 expect(mem.recall("owner", target("m1", "p0"))?.oldestCursor).toBe("b0");
 expect(mem.recall("owner", target("m1", "p64"))?.page.after).toBe("c64");

 // Total RAM entry budget evicts oldest chats cleanly.
 const bounded = new ChatMemory({ maxTotalEntries: 100, legacyStorages: () => [] });
 bounded.commitWrite(bounded.beginWrite("owner", target("m1", "a1")), { page: page("1"), entries: makeEntries(60), oldestCursor: undefined });
 bounded.commitWrite(bounded.beginWrite("owner", target("m1", "a2")), { page: page("2"), entries: makeEntries(60), oldestCursor: undefined });
 expect(bounded.recall("owner", target("m1", "a1"))).toBeUndefined();
 expect(bounded.recall("owner", target("m1", "a2"))?.entries).toHaveLength(60);

 // Oversized chats are dropped rather than retained.
 expect(bounded.commitWrite(bounded.beginWrite("owner", target("m1", "huge")), { page: page("h"), entries: makeEntries(CHAT_MEMORY_MAX_ENTRIES + 1), oldestCursor: undefined })).toBe(false);
 expect(bounded.recall("owner", target("m1", "huge"))).toBeUndefined();

 // Zero reads or writes ever hit Web Storage.
 expect(local.setCalls).toBe(0);
 expect(local.getCalls).toBe(0);
 expect(session.setCalls).toBe(0);
 expect(session.getCalls).toBe(0);
 expect(local.data.get("unrelated.pref")).toBe("dark");
});

test("isolates owner, web-owner, and guest scopes for identical typed targets regardless of property order", () => {
 const mem = new ChatMemory({ legacyStorages: () => [] });
 const t1: ChatCacheTarget = { machineID: "m1", session: "s", paneID: "p1" };
 const tReordered = { paneID: "p1", machineID: "m1", session: "s" } as ChatCacheTarget;

 mem.commitWrite(mem.beginWrite("owner", t1), { page: page("o"), entries: makeEntries(1, "owner secret"), oldestCursor: undefined });
 mem.commitWrite(mem.beginWrite("web-owner", t1), { page: page("w"), entries: makeEntries(1, "web owner"), oldestCursor: undefined });
 mem.commitWrite(mem.beginWrite("guest", t1), { page: page("g"), entries: makeEntries(1, "guest view"), oldestCursor: undefined });

 expect(mem.recall("owner", tReordered)?.entries[0]?.text).toBe("owner secret");
 expect(mem.recall("web-owner", tReordered)?.entries[0]?.text).toBe("web owner");
 expect(mem.recall("guest", tReordered)?.entries[0]?.text).toBe("guest view");

 mem.clearScope("guest");
 expect(mem.recall("guest", t1)).toBeUndefined();
 expect(mem.recall("owner", t1)?.entries[0]?.text).toBe("owner secret");
 expect(mem.recall("web-owner", t1)?.entries[0]?.text).toBe("web owner");
});

test("P1 #1: two tabs sharing localStorage never persist or resurrect private transcripts across sign-out", () => {
 const sharedLocal = new SpyStorage();
 const sharedSession = new SpyStorage();
 // Pre-seed legacy #1050 keys in both storages alongside an unrelated key.
 sharedLocal.data.set("herdrup.chatCache.v1:web-owner:index", JSON.stringify([{ key: "k", id: "1", bytes: 42 }]));
 sharedLocal.data.set("herdrup.chatCache.v1:web-owner:item:1", JSON.stringify({ entries: [{ text: "LEGACY_SECRET" }] }));
 sharedLocal.data.set("herdrup.chatMemory.legacy", "OLD_SECRET");
 sharedSession.data.set("herdrup.chatCache.v1:guest:item:2", JSON.stringify({ entries: [{ text: "LEGACY_GUEST" }] }));
 sharedLocal.data.set("herdrup.theme", "system");

 const tabA = new ChatMemory({ legacyStorages: () => [sharedLocal, sharedSession] });
 const tabB = new ChatMemory({ legacyStorages: () => [sharedLocal, sharedSession] });

 // Startup cleanup already removed all legacy keys without touching unrelated keys.
 expect([...sharedLocal.data.keys()]).toEqual(["herdrup.theme"]);
 expect(sharedSession.data.size).toBe(0);

 // Tab A caches a private transcript; Tab B never sees it via storage, and nothing is written to storage.
 const t = target("owner:host1", "p1");
 const tokA = tabA.beginWrite("web-owner", t);
 expect(tabA.commitWrite(tokA, { page: page("a1"), entries: makeEntries(1, "TAB_A_PRIVATE"), oldestCursor: undefined })).toBe(true);
 expect(tabB.recall("web-owner", t)).toBeUndefined();
 expect(sharedLocal.setCalls).toBe(0);
 expect(sharedSession.setCalls).toBe(0);
 expect([...sharedLocal.data.keys()]).toEqual(["herdrup.theme"]);

 // Even if legacy keys were re-injected by an older tab, sign-out / clear sweeps them and keeps storage clean.
 sharedLocal.data.set("herdrup.chatCache.v1:web-owner:item:late", "RESURRECTED_SECRET");
 sharedLocal.data.set("herdrup.chatMemory.late", "RESURRECTED_SECRET_2");
 tabA.clearAll();
 expect(tabA.recall("web-owner", t)).toBeUndefined();
 expect([...sharedLocal.data.keys()]).toEqual(["herdrup.theme"]);
 expect(sharedLocal.setCalls).toBe(0);
});

test("P1 #2: removing an inactive connection leaves zero orphans on disk and sweeps legacy #1050 keys", () => {
 const local = new SpyStorage();
 const mem = new ChatMemory({ legacyStorages: () => [local] });

 const activeTarget = target("user@active:22", "p1");
 const inactiveTarget = target("user@inactive:22", "p2");
 mem.commitWrite(mem.beginWrite("owner", activeTarget), { page: page("a1"), entries: makeEntries(1, "ACTIVE_TEXT"), oldestCursor: undefined });
 mem.commitWrite(mem.beginWrite("owner", inactiveTarget), { page: page("a2"), entries: makeEntries(1, "INACTIVE_TEXT"), oldestCursor: undefined });

 // Seed a leftover #1050 orphan payload and an unrelated key.
 local.data.set("herdrup.chatCache.v1:owner:item:orphan_inactive", JSON.stringify({ entries: [{ text: "DISK_ORPHAN" }] }));
 local.data.set("herdrup.chatMemory.orphan", "DISK_ORPHAN_2");
 local.data.set("keep.me", "ok");

 mem.removeMachine("owner", "user@inactive:22");
 expect(mem.recall("owner", inactiveTarget)).toBeUndefined();
 expect(mem.recall("owner", activeTarget)?.entries[0]?.text).toBe("ACTIVE_TEXT");
 expect([...local.data.keys()]).toEqual(["keep.me"]);
 expect(local.setCalls).toBe(0);
});

test("P1 #3: roster pruning invalidates a removed connection's first in-flight read even with no prior cached entry", () => {
 const local = new SpyStorage();
 const mem = new ChatMemory({ legacyStorages: () => [local] });
 const removedTarget = target("owner:host-removed", "p1");
 const keptTarget = target("owner:host-kept", "p1");

 // 1. Capture write tokens BEFORE either machine has any cached entry (first page in flight).
 const removedTokenBeforePrune = mem.beginWrite("web-owner", removedTarget);
 const keptTokenBeforePrune = mem.beginWrite("web-owner", keptTarget);

 // 2. Roster refresh removes owner:host-removed (only owner:host-kept remains).
 mem.pruneMachines("web-owner", new Set(["owner:host-kept"]));

 // 3. Held first-page reply for removed machine MUST fail closed (neither RAM nor storage gets it).
 expect(
  mem.commitWrite(removedTokenBeforePrune, {
   page: page("r1"),
   entries: makeEntries(1, "REMOVED_HOST_FIRST_PAGE_SECRET"),
   oldestCursor: undefined,
  }),
 ).toBe(false);
 expect(mem.recall("web-owner", removedTarget)).toBeUndefined();
 expect(mem.recall("web-owner", removedTarget, removedTokenBeforePrune)).toBeUndefined();
 expect(local.data.size).toBe(0);

 // Kept machine's in-flight read still commits cleanly.
 expect(
  mem.commitWrite(keptTokenBeforePrune, {
   page: page("k1"),
   entries: makeEntries(1, "KEPT_HOST_TEXT"),
   oldestCursor: undefined,
  }),
 ).toBe(true);
 expect(mem.recall("web-owner", keptTarget)?.entries[0]?.text).toBe("KEPT_HOST_TEXT");

 // 4. Re-adding owner:host-removed MUST STILL reject the pre-removal read while allowing a fresh read!
 mem.pruneMachines("web-owner", new Set(["owner:host-kept", "owner:host-removed"]));
 expect(
  mem.commitWrite(removedTokenBeforePrune, {
   page: page("r2"),
   entries: makeEntries(1, "STALE_PRE_REMOVAL_SECRET"),
   oldestCursor: undefined,
  }),
 ).toBe(false);
 expect(mem.recall("web-owner", removedTarget)).toBeUndefined();

 const freshTokenAfterReadd = mem.beginWrite("web-owner", removedTarget);
 expect(
  mem.commitWrite(freshTokenAfterReadd, {
   page: page("r3"),
   entries: makeEntries(1, "FRESH_POST_READD_TEXT"),
   oldestCursor: undefined,
  }),
 ).toBe(true);
 expect(mem.recall("web-owner", removedTarget)?.entries[0]?.text).toBe("FRESH_POST_READD_TEXT");
});

test("P1 #3b: pruneLog deduplicates repeated identical keep sets and fails closed past 64 distinct prunes", () => {
 const mem = new ChatMemory({ legacyStorages: () => [] });
 const keptTarget = target("owner:kept", "p1");
 const excludedTarget = target("owner:excluded", "p1");

 // Repeating the exact same keep set 100 times must NOT bump scopeEpoch (kept token stays valid),
 // yet a token captured between two identical prunes for an excluded machine MUST still be rejected.
 mem.pruneMachines("web-owner", new Set(["owner:kept"]));
 const keptToken = mem.beginWrite("web-owner", keptTarget);
 const excludedBetweenIdentical = mem.beginWrite("web-owner", excludedTarget);
 for (let i = 0; i < 100; i++) {
  mem.pruneMachines("web-owner", new Set(["owner:kept"]));
 }
 expect(mem.commitWrite(excludedBetweenIdentical, { page: page("x"), entries: makeEntries(1, "EXCLUDED"), oldestCursor: undefined })).toBe(false);
 expect(mem.commitWrite(keptToken, { page: page("k"), entries: makeEntries(1, "STILL_KEPT"), oldestCursor: undefined })).toBe(true);

 // Exceeding CHAT_MEMORY_MAX_PRUNE_LOG (64) distinct keep sets bumps scopeEpoch so ancient tokens fail closed.
 const ancientToken = mem.beginWrite("web-owner", keptTarget);
 for (let i = 0; i <= CHAT_MEMORY_MAX_PRUNE_LOG; i++) {
  mem.pruneMachines("web-owner", new Set(["owner:kept", `owner:churn-${i}`]));
 }
 expect(mem.commitWrite(ancientToken, { page: page("old"), entries: makeEntries(1, "ANCIENT"), oldestCursor: undefined })).toBe(false);
 const freshToken = mem.beginWrite("web-owner", keptTarget);
 expect(mem.commitWrite(freshToken, { page: page("new"), entries: makeEntries(1, "FRESH"), oldestCursor: undefined })).toBe(true);
 expect(mem.recall("web-owner", keptTarget)?.entries[0]?.text).toBe("FRESH");
});

test("P1 #3c: removeMachine rejects pre-removal reads even after re-add while allowing fresh reads", () => {
 const mem = new ChatMemory({ legacyStorages: () => [] });
 const tA = target("mA", "p1");
 const tB = target("mB", "p1");
 const tokA = mem.beginWrite("owner", tA);
 const tokB = mem.beginWrite("owner", tB);

 mem.commitWrite(tokA, { page: page("a1"), entries: makeEntries(1, "A1"), oldestCursor: undefined });
 mem.commitWrite(tokB, { page: page("b1"), entries: makeEntries(1, "B1"), oldestCursor: undefined });

 mem.removeMachine("owner", "mA");
 expect(mem.recall("owner", tA)).toBeUndefined();
 expect(mem.commitWrite(tokA, { page: page("a2"), entries: makeEntries(1, "STALE_A"), oldestCursor: undefined })).toBe(false);
 expect(mem.commitWrite(tokB, { page: page("b2"), entries: makeEntries(1, "FRESH_B"), oldestCursor: undefined })).toBe(true);

 const freshA = mem.beginWrite("owner", tA);
 expect(mem.commitWrite(freshA, { page: page("a3"), entries: makeEntries(1, "RECONNECTED_A"), oldestCursor: undefined })).toBe(true);
 expect(mem.recall("owner", tA)?.entries[0]?.text).toBe("RECONNECTED_A");
});

test("P3 #5: AccountCacheTransition clears exactly once per sign-out or deletion transition", () => {
 let clears = 0;
 const transition = new AccountCacheTransition(() => { clears++; });

 // Booted signed in -> sign-out initiated synchronously -> follow-up accountChanged(false) + accountDeleted(true).
 transition.seed(true);
 expect(clears).toBe(0);
 transition.beginSignOut();
 expect(clears).toBe(1);
 transition.observe(false);
 transition.observe(false);
 transition.beginSignOut();
 expect(clears).toBe(1);

 // Sign back in -> background session expiry (401) -> duplicate signed-out notice.
 transition.observe(true);
 expect(clears).toBe(1);
 transition.observe(false);
 expect(clears).toBe(2);
 transition.observe(false);
 expect(clears).toBe(2);

 // Booted signed out -> signed-out event does not clear local SSH chats.
 let signedOutClears = 0;
 const signedOutBoot = new AccountCacheTransition(() => { signedOutClears++; });
 signedOutBoot.seed(false);
 signedOutBoot.observe(false);
 expect(signedOutClears).toBe(0);
});

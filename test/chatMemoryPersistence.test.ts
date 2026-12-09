import { expect, test } from "bun:test";
import {
 AccountCacheTransition,
 CHAT_MEMORY_AGENTS,
 CHAT_MEMORY_MAX_ENTRIES,
 CHAT_MEMORY_MAX_PRUNE_LOG,
 CHAT_MEMORY_MAX_TOTAL_ENTRIES,
 ChatMemory,
 purgeLegacyChatStorage,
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

test("R2 P1 #1: purgeLegacyChatStorage snapshots keys before deleting so Chromium-style reordering leaves zero survivors", () => {
 class ReorderingStorage implements LegacyChatStorage {
  private entries: Array<[string, string]> = [];
  setItem(key: string, value: string) {
   const idx = this.entries.findIndex(([k]) => k === key);
   if (idx >= 0) this.entries[idx] = [key, value];
   else this.entries.push([key, value]);
  }
  get length(): number { return this.entries.length; }
  key(index: number): string | null { return this.entries[index]?.[0] ?? null; }
  removeItem(key: string) {
   const idx = this.entries.findIndex(([k]) => k === key);
   if (idx < 0) return;
   this.entries.splice(idx, 1);
   // Simulate Chromium StorageArea hash-table reordering on every deletion.
   if (this.entries.length > 1) {
    const moved = this.entries.shift()!;
    this.entries.push(moved);
   }
  }
  keys(): string[] { return this.entries.map(([k]) => k); }
 }

 const local = new ReorderingStorage();
 const session = new ReorderingStorage();
 for (let i = 0; i < 64; i++) {
  local.setItem(`herdrup.chatCache.v1:owner:item:${i}`, `local-secret-${i}`);
  session.setItem(`herdrup.chatMemory.v1:guest:item:${i}`, `session-secret-${i}`);
 }
 local.setItem("herdrup.theme", "dark");
 session.setItem("unrelated.pref", "keep");

 purgeLegacyChatStorage([local, session]);

 expect(local.keys()).toEqual(["herdrup.theme"]);
 expect(session.keys()).toEqual(["unrelated.pref"]);
});

test("R2 P2 #2: sign-out pending fences tokens opened during sign-out and settles without a second legacy sweep", () => {
 let sweeps = 0;
 const storage: LegacyChatStorage = {
  get length() { sweeps++; return 0; },
  key: () => null,
  removeItem: () => {},
 };
 const mem = new ChatMemory({ legacyStorages: () => [storage] });
 sweeps = 0; // exclude constructor startup sweep

 const transition = new AccountCacheTransition(
  () => mem.clearAll(),
  pending => mem.setWritesBlocked(pending),
 );
 const t = target("m1", "p1");
 transition.seed(true);
 expect(mem.commitWrite(mem.beginWrite("owner", t), { page: page("before"), entries: makeEntries(1, "BEFORE"), oldestCursor: undefined })).toBe(true);

 // Scoped sign-out begins: clears once, blocks writes even across intermediate accountChanged(false).
 const finish = transition.beginSignOut(true);
 expect(sweeps).toBe(1);
 expect(mem.recall("owner", t)).toBeUndefined();

 const tokenBeforeEvent = mem.beginWrite("owner", t);
 transition.observe(false); // e.g. Web synchronous sign-out-sending
 const tokenAfterIntermediateEvent = mem.beginWrite("owner", t);
 expect(sweeps).toBe(1);

 // Sign-out settles signed out -> releases fence with NO second sweep.
 finish(false);
 expect(sweeps).toBe(1);

 // Held reads started while sign-out was pending MUST still fail closed after settlement.
 expect(mem.commitWrite(tokenBeforeEvent, { page: page("p1"), entries: makeEntries(1, "HELD_1"), oldestCursor: undefined })).toBe(false);
 expect(mem.commitWrite(tokenAfterIntermediateEvent, { page: page("p2"), entries: makeEntries(1, "HELD_2"), oldestCursor: undefined })).toBe(false);
 expect(mem.recall("owner", t)).toBeUndefined();

 // Fresh view opened AFTER settlement caches normally.
 expect(mem.commitWrite(mem.beginWrite("owner", t), { page: page("after"), entries: makeEntries(1, "FRESH"), oldestCursor: undefined })).toBe(true);
 expect(mem.recall("owner", t)?.entries[0]?.text).toBe("FRESH");

 // Refused/failed sign-out that stays signed in also releases the fence without a second sweep and allows a retry to clear.
 transition.observe(true);
 const finishRefused = transition.beginSignOut(true);
 expect(sweeps).toBe(2);
 const tokenDuringRefused = mem.beginWrite("owner", t);
 finishRefused(true);
 expect(sweeps).toBe(2);
 expect(mem.commitWrite(tokenDuringRefused, { page: page("ref"), entries: makeEntries(1, "REFUSED_HELD"), oldestCursor: undefined })).toBe(false);
 expect(mem.commitWrite(mem.beginWrite("owner", t), { page: page("ok"), entries: makeEntries(1, "AFTER_REFUSED"), oldestCursor: undefined })).toBe(true);
 // Retry sign-out clears again cleanly.
 const finishRetry = transition.beginSignOut(true);
 expect(sweeps).toBe(3);
 finishRetry(false);
 expect(sweeps).toBe(3);
});

test("R2 P2 #3: confirmedRoster rejects fresh tokens for a pruned host until reapproved, while unpruned scopes cache normally", () => {
 const mem = new ChatMemory({ legacyStorages: () => [] });
 const firstAgent = target("owner:host-removed", "p1");
 const secondAgent = target("owner:host-removed", "p2");
 const thirdAgent = target("owner:host-removed", "p3");
 const ownerDesktop = target("ssh-host", "p1");

 // Pre-prune token for first agent on host-removed.
 const firstToken = mem.beginWrite("web-owner", firstAgent);
 // Prune web-owner roster to only host-kept.
 mem.pruneMachines("web-owner", new Set(["owner:host-kept"]));

 const firstCommitted = mem.commitWrite(firstToken, { page: page("1"), entries: makeEntries(1, "FIRST"), oldestCursor: undefined });
 expect(firstCommitted).toBe(false);

 // Opening a second agent on the SAME removed host without reapproval MUST also be rejected.
 const secondToken = mem.beginWrite("web-owner", secondAgent);
 const secondCommitted = mem.commitWrite(secondToken, { page: page("2"), entries: makeEntries(1, "SECOND"), oldestCursor: undefined });
 expect(secondCommitted).toBe(false);
 expect(mem.recall("web-owner", secondAgent)).toBeUndefined();

 // Unpruned desktop/guest scopes keep confirmedRoster === null and cache normally.
 expect(mem.commitWrite(mem.beginWrite("owner", ownerDesktop), { page: page("d1"), entries: makeEntries(1, "DESKTOP"), oldestCursor: undefined })).toBe(true);
 expect(mem.commitWrite(mem.beginWrite("guest", target("guest:H1/G1", "p1")), { page: page("g1"), entries: makeEntries(1, "GUEST"), oldestCursor: undefined })).toBe(true);

 // Re-adding host-removed in a subsequent prune allows fresh writes while still rejecting pre-removal & removed-window tokens.
 mem.pruneMachines("web-owner", new Set(["owner:host-kept", "owner:host-removed"]));
 expect(mem.commitWrite(firstToken, { page: page("1b"), entries: makeEntries(1, "STALE_1"), oldestCursor: undefined })).toBe(false);
 expect(mem.commitWrite(secondToken, { page: page("2b"), entries: makeEntries(1, "STALE_2"), oldestCursor: undefined })).toBe(false);

 const thirdToken = mem.beginWrite("web-owner", thirdAgent);
 const thirdCommitted = mem.commitWrite(thirdToken, { page: page("3"), entries: makeEntries(1, "THIRD_REAPPROVED"), oldestCursor: undefined });
 expect(thirdCommitted).toBe(true);
 expect(mem.recall("web-owner", thirdAgent)?.entries[0]?.text).toBe("THIRD_REAPPROVED");

 // clearScope resets confirmedRoster to null.
 mem.clearScope("web-owner");
 expect(mem.commitWrite(mem.beginWrite("web-owner", target("owner:any-new", "p1")), { page: page("4"), entries: makeEntries(1, "POST_CLEAR"), oldestCursor: undefined })).toBe(true);
});

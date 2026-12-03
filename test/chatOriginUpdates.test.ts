import { expect, test } from "bun:test";
import { drawnTurns, isMine, outlineTarget, promptSpot, type OpenedPrompt } from "../src/chatJumpMine";
import { mergeOlder, mergeTranscript, readLive, rereadMerge, type Entry, type OriginUpdate, type TranscriptPage } from "../src/interactionModel";

// The origin-updates contract (owner 2026-12-03): herdr sends a held entry's changed origin as a
// small { id, origin } update on an after page instead of re-sending the whole entry; the chat
// applies it by id, and Jump, Open and auto-read read the entry's origin as updated.
const T = 1_700_000_000_000;
const said = (id: string, ts_ms: number, text: string, kind = "user", extra: Record<string, unknown> = {}): Entry => ({ kind, id, ts_ms, text, ...extra });
// A prompt sent from the app that replied with "done", hours after any turn here.
const logged = (text: string): OpenedPrompt =>
  ({ text, created_unix_ms: T, via: "chat", author: "owner", state: "replied", replied_unix_ms: T + 4 * 3_600_000, reply: "done", twinned: false });
const reply = said("r", T + 1_000, "done", "reply");
const drawn = new Set(["u", "r"]);

/** One live read of `page` after the held page "a1", over the chat's `entries`. */
async function poll(entries: Entry[], page: Omit<TranscriptPage, "after" | "session_id">): Promise<Entry[]> {
 const live = await readLive({ after: "a1", session_id: "s", entries: [] }, () => ({ entries, hasOlder: false }), async () => ({ after: "a2", session_id: "s", ...page }), () => true);
 expect(live!.reset).toBe(false);
 return live!.entries;
}

/** What each owner-origin decision makes of the chat's turn "u" on a host marking the owner's turns. */
const decisions = (entries: readonly Entry[]) => ({
 autoRead: drawnTurns(entries, logged("hi"), drawn, true),
 jump: isMine(entries.find(e => e.id === "u")!, true),
 open: promptSpot(entries, outlineTarget(logged("hi"), true)!, false).kind,
});

test("a held turn updated to other is no longer auto read or jumped to or opened", async () => {
 const held = [said("u", T + 500, "hi", "user", { origin: "mine" }), reply];
 expect(decisions(held)).toEqual({ autoRead: ["u"], jump: true, open: "found" });
 const entries = await poll(held, { entries: [], resent: [], origin_updates: [{ id: "u", origin: "other" }] });
 expect(entries[0]!.origin).toBe("other");
 expect(decisions(entries)).toEqual({ autoRead: [], jump: false, open: "absent" });
 // Only the updated entry is a new object: every other row keeps its signature and is not redrawn.
 expect(entries[1]).toBe(reply);
});

test("a held turn updated to mine becomes eligible on a capable host", async () => {
 const held = [said("u", T + 500, "hi"), reply];
 expect(decisions(held)).toEqual({ autoRead: [], jump: false, open: "absent" });
 const entries = await poll(held, { entries: [], resent: [], origin_updates: [{ id: "u", origin: "mine" }] });
 expect(decisions(entries)).toEqual({ autoRead: ["u"], jump: true, open: "found" });
 // A host that does not mark the owner's turns takes it either way.
 expect(drawnTurns(entries, logged("hi"), drawn, false)).toEqual(["u"]);
});

test("an update for an id the chat does not hold is ignored", async () => {
 const held = [said("u", T + 500, "hi", "user", { origin: "mine" }), reply];
 const entries = await poll(held, { entries: [], resent: [], origin_updates: [{ id: "unloaded", origin: "other" }] });
 // Nothing changed: the held array itself, so the transcript reads as unchanged (PromptSeeker).
 expect(entries).toBe(held);
 expect(await poll(held, { entries: [], resent: [], origin_updates: [{ id: "unloaded", origin: "mine" }, { id: "u", origin: "mine" }] })).toBe(held);
});

test("a null update clears the mark", async () => {
 const held = [said("u", T + 500, "hi", "user", { origin: "mine" }), reply];
 const entries = await poll(held, { entries: [], resent: [], origin_updates: [{ id: "u", origin: null }] });
 expect("origin" in entries[0]!).toBe(false);
 expect(entries[0]).toEqual(said("u", T + 500, "hi"));
 // Unmarked: fail-closed where the host marks the owner's turns, any owner turn elsewhere.
 expect(decisions(entries)).toEqual({ autoRead: [], jump: false, open: "absent" });
 expect(isMine(entries[0]!, false)).toBe(true);
});

test("a page without origin updates merges as before", async () => {
 const held = [said("u", T + 500, "hi", "user", { origin: "mine" }), reply];
 const appended = said("n", T + 2_000, "next");
 const page = { entries: [{ ...held[0]!, origin: "other" }, appended], resent: ["u"] };
 expect(await poll(held, page)).toEqual(mergeTranscript(held, page.entries, { resent: page.resent }));
 expect(await poll(held, { entries: [], resent: [] })).toBe(held);
 expect(await poll(held, { entries: [], resent: [], origin_updates: [] })).toBe(held);
});

test("a page that starts the chat over ignores its origin updates", async () => {
 const held = [said("u", T + 500, "hi", "user", { origin: "mine" }), reply];
 const fresh = said("u", T + 500, "hi", "user", { origin: "mine" });
 const live = await readLive({ after: "a1", session_id: "s", entries: [] }, () => ({ entries: held, hasOlder: false }),
  async () => ({ after: "b1", session_id: "t", entries: [fresh], origin_updates: [{ id: "u", origin: "other" }] }), () => true);
 expect([live!.reset, live!.entries]).toEqual([true, [fresh]]);
});

test("the re-read keeps the ambiguous page origin updates", () => {
 const prompt = said("p", T + 100, "earlier", "user", { origin: "mine" }), u = said("u", T + 500, "hi");
 const merged = rereadMerge([prompt, u], { entries: [], origin_updates: [{ id: "p", origin: "other" }, { id: "gone", origin: "mine" }] }, [u, reply])!;
 expect(merged.map(e => [e.id, e.origin ?? null])).toEqual([["p", "other"], ["u", null], ["r", null]]);
});

// Seeded property test: a host with a conversation whose turns' origins change at random, a chat
// holding its tail and paging older history in, live polls carrying new entries, re-sent held
// entries and at most CAP owed origin updates (the rest owed to later polls), plus updates for
// ids the chat does not hold. After every step each held entry's origin is the latest value the
// chat was sent for it; once nothing is owed, it is the host's.
const CASES = 300, CAP = 3, SEED = 0x0883;
function mulberry32(seed: number): () => number {
 return () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), seed | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
 };
}
const ORIGINS = ["mine", "other", null] as const;

async function runCase(seed: number): Promise<void> {
 const rand = mulberry32(seed);
 const pick = <V>(values: readonly V[]): V => values[Math.floor(rand() * values.length)]!;
 // The host: its entries in order, each one's origin now.
 const host: { id: string; kind: string }[] = [];
 const origin = new Map<string, string | null>();
 const add = () => {
  const id = `e${host.length}`;
  host.push({ id, kind: host.length % 2 ? "reply" : "user" });
  origin.set(id, pick(ORIGINS));
 };
 const entry = (id: string): Entry => {
  const value = origin.get(id)!;
  return { kind: host.find(e => e.id === id)!.kind, id, ts_ms: T + Number(id.slice(1)), text: id, ...(value === null ? {} : { origin: value }) };
 };
 for (let n = 4 + Math.floor(rand() * 12); n > 0; n--) add();
 // What the host has delivered to this chat, what it owes, and where its after cursor stands.
 const delivered = new Set<string>(), owed = new Set<string>();
 let tail = host.length, oldest = Math.max(0, host.length - 1 - Math.floor(rand() * 4));
 // The latest origin the chat was sent for each id, page entry or update, in reply order.
 const sent = new Map<string, string | null>();
 const deliver = (entries: Entry[]) => { for (const e of entries) { delivered.add(e.id); owed.delete(e.id); sent.set(e.id, (e.origin as string | undefined) ?? null); } };
 const first = host.slice(oldest).map(e => entry(e.id));
 deliver(first);
 let held: TranscriptPage = { after: "c0", session_id: "s", entries: first, before: oldest ? "b" : undefined };
 let entries = first;
 const check = (step: string) => {
  for (const e of entries) {
   if ((e.origin ?? null) !== sent.get(e.id)) throw new Error(`seed ${seed} ${step}: ${e.id} holds ${String(e.origin)}, last sent ${String(sent.get(e.id))}`);
  }
 };
 const livePoll = async () => {
  const fresh = host.slice(tail).map(e => entry(e.id));
  tail = host.length;
  const resent = [...delivered].filter(() => rand() < 0.15);
  const updates: OriginUpdate[] = [...owed].slice(0, CAP).map(id => ({ id, origin: origin.get(id)! }));
  // Ids the chat does not hold: a stranger, and history it has not paged in.
  if (rand() < 0.3) updates.push({ id: `x${Math.floor(rand() * 100)}`, origin: pick(ORIGINS) });
  if (oldest > 0 && rand() < 0.3) updates.push({ id: host[Math.floor(rand() * oldest)]!.id, origin: pick(ORIGINS) });
  const page: TranscriptPage = { after: `c${tail}`, session_id: "s", entries: [...resent.map(entry), ...fresh], resent, ...(updates.length ? { origin_updates: updates } : {}) };
  const live = await readLive(held, () => ({ entries, hasOlder: oldest > 0 }), async () => page, () => true);
  if (!live || live.reset) throw new Error(`seed ${seed}: the live poll started over`);
  deliver(page.entries);
  for (const u of updates) if (delivered.has(u.id)) { sent.set(u.id, u.origin); owed.delete(u.id); }
  entries = live.entries; held = page;
 };
 for (let steps = 10 + Math.floor(rand() * 30); steps > 0; steps--) {
  const roll = rand();
  if (roll < 0.35) {
   const id = pick(host).id;
   origin.set(id, pick(ORIGINS));
   if (delivered.has(id)) owed.add(id);
  } else if (roll < 0.5) add();
  else if (roll < 0.85) await livePoll();
  else if (oldest > 0) {
   const from = Math.max(0, oldest - 1 - Math.floor(rand() * 3));
   const older = host.slice(from, oldest).map(e => entry(e.id));
   oldest = from;
   entries = mergeOlder(held, entries, { after: "", session_id: "s", entries: older })!;
   deliver(older);
  }
  check("step");
 }
 while (owed.size) await livePoll();
 check("settled");
 for (const e of entries) {
  if ((e.origin ?? null) !== origin.get(e.id)) throw new Error(`seed ${seed}: ${e.id} settled at ${String(e.origin)}, host has ${String(origin.get(e.id))}`);
 }
}

test("every held entry carries the latest origin sent for it across random pages and updates", async () => {
 const started = performance.now();
 for (let i = 0; i < CASES; i++) await runCase(SEED + i);
 expect(performance.now() - started).toBeLessThan(2_000);
});

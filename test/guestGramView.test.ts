import { expect, test } from "bun:test";
import { GRANT_SEP, guestGramView } from "../src/guestGramView";
import { feedEntries } from "../src/gramModel";
import type { GramMessage, GramSnapshot, GuestGramSnapshot, GuestGramState } from "../src/mygo";

const msg = (grant: string, id: string, ms: number, o: Partial<GramMessage> = {}): GramMessage => ({
 id: grant + GRANT_SEP + id, fromAgent: true, from: "a", name: "a", senderName: "a", machine: "host", text: id, createdUnixMs: ms, unread: false, saved: false, pending: false, ...o,
});
const snap = (messages: GramMessage[], o: Partial<GramSnapshot> = {}): GramSnapshot => ({
 phase: "loaded", messages, unreadCount: 0, headSeq: 0, hasMore: false, loadingOlder: false, refreshing: false, markingAllRead: false, agents: [], saved: [],
 localMachine: "", attachments: [], sending: false, sendProgress: 0, sendProgressShown: false, draftPosted: 0, visible: true, ...o,
});
const grant = (id: string, owner: string, messages: GramMessage[], o: { gram?: boolean; hasMore?: boolean; status?: string; unread?: number } = {}): GuestGramState => ({
 grant: { id, agent: id, owner, machine: owner === "Jerry" ? "Mac Studio" : "lab-box", terminal: "w1", gram: o.gram ?? true, ready: true },
 // A shared agent's own count: its inbox's, or its unread-only walk while Gram is hidden.
 gram: snap(messages, { hasMore: o.hasMore ?? false, unreadCount: o.unread ?? messages.filter(m => m.unread).length, ...(o.status ? { status: o.status } : {}) }),
});

const s: GuestGramSnapshot = {
 active: true, recipient: "", saved: [],
 grants: [
  grant("market", "Jerry", [msg("market", "m2", 300, { unread: true }), msg("market", "m1", 100)]),
  grant("ledger", "Alex", [msg("ledger", "l1", 200, { unread: true }), msg("ledger", "mine", 250, { fromAgent: false })], { status: "Couldn't send" }),
  grant("quiet", "Alex", [msg("quiet", "q", 400)], { gram: false }),
 ],
};

test("All agents draws the merged feed newest first, with the owner on agent sender lines", () => {
 const v = guestGramView(s, null);
 expect(v.snapshot.messages.map(m => m.id)).toEqual(["market\u001fm2", "ledger\u001fmine", "ledger\u001fl1", "market\u001fm1"]);
 expect(v.snapshot.messages.filter(m => m.fromAgent).map(m => m.machine)).toEqual(["Jerry", "Alex", "Jerry"]);
 expect(v.snapshot.messages.find(m => !m.fromAgent)?.machine).toBe("host");
 expect(v.snapshot.unreadCount).toBe(2);
 expect(v.badge).toBe(2);
 expect(v.offered).toBe(true);
 expect([...v.grants.keys()]).toEqual(["market", "ledger"]);
 expect(v.all.agents).toEqual(["market", "ledger"]);
 expect(v.all.newest?.id).toBe("market\u001fm2");
 // The newest agent message is market's: the composer writes to it, and shows its banner state.
 expect(v.recipient?.id).toBe("market");
});

test("one agent selected shows its messages only, and the composer writes to it", () => {
 const v = guestGramView(s, "ledger");
 expect(v.snapshot.messages.map(m => m.id)).toEqual(["ledger\u001fmine", "ledger\u001fl1"]);
 expect(v.snapshot.unreadCount).toBe(1);
 expect(v.recipient?.id).toBe("ledger");
 expect(v.snapshot.status).toBe("Couldn't send");
 expect(v.badge).toBe(2);
});

test("an explicit pick wins over the default, and the safe floor holds the feed back", () => {
 const paged: GuestGramSnapshot = { ...s, grants: [grant("market", "Jerry", [msg("market", "m2", 300)], { hasMore: true }), s.grants[1]!] };
 const v = guestGramView(paged, null, "ledger");
 expect(v.recipient?.id).toBe("ledger");
 // market may still hold messages older than 300, and others of its 300 millisecond: nothing
 // shows yet (strict floor, #702 @1a8e0bbb); Earlier pages market.
 expect(v.snapshot.messages.map(m => m.id)).toEqual([]);
 expect(v.snapshot.hasMore).toBe(true);
 expect(v.merge.grantsToPage).toEqual(["market"]);
});

// #227 review: a post routes Go to the "to" shown (its recipient); that route must not become a
// choice, or the default stops following the feed.
test("Go's routing pin is not a choice: the default keeps following the newest incoming message", () => {
 const routed: GuestGramSnapshot = { ...s, recipient: "market" };
 expect(guestGramView(routed, null).recipient?.id).toBe("market");
 const newer: GuestGramSnapshot = { ...routed, grants: [s.grants[0]!, grant("ledger", "Alex", [msg("ledger", "l9", 900, { unread: true })])] };
 expect(guestGramView(newer, null).recipient?.id).toBe("ledger");
});

// #227 review: files attached have uploaded to the pinned host and go with it, so "to" holds there
// over a pick or the default until they are sent or removed.
test("attached files hold the to on the agent they uploaded to", () => {
 const market = grant("market", "Jerry", [msg("market", "m2", 300)]);
 market.gram.attachments = [{ path: "/a.pdf", name: "a.pdf", mime: "application/pdf", isImage: false, size: 1, state: "uploaded", label: "", fraction: 1, determinate: true, indeterminate: false, failed: false }];
 const attached: GuestGramSnapshot = { ...s, recipient: "market", grants: [market, grant("ledger", "Alex", [msg("ledger", "l9", 900)])] };
 expect(guestGramView(attached, null, "ledger").recipient?.id).toBe("market");
 expect(guestGramView(attached, null, "ledger").snapshot.attachments.length).toBe(1);
});

test("no shared agent with Gram offers no Gram tab", () => {
 const v = guestGramView({ active: true, recipient: "", saved: [], grants: [s.grants[2]!] }, null);
 expect(v.offered).toBe(false);
 expect(v.recipient).toBeNull();
 expect(v.snapshot.phase).toBe("idle");
});

// The real app's probe: with Gram hidden, a shared agent's new message raises its count (the
// unread-only walk) before any list loads it; the tab, All agents and its row still show it.
test("the counts are each shared agent's own, not the messages loaded", () => {
 const hidden: GuestGramSnapshot = { ...s, grants: [grant("market", "Jerry", [msg("market", "m1", 100)], { unread: 3 }), s.grants[1]!] };
 const v = guestGramView(hidden, null);
 expect(v.badge).toBe(4);
 expect(v.all.unread).toBe(4);
 expect(v.groups.flatMap(g => g.rows.map(r => [r.grant.id, r.unread]))).toEqual([["ledger", 1], ["market", 3]]);
 expect(guestGramView(hidden, "market").snapshot.unreadCount).toBe(3);
});

// #227 review: the merged feed's rows name their shared agent, so two same-named agents of two
// grants draw as two senders.
test("same-named agents of two grants are two sender groups in the merged feed", () => {
 const two: GuestGramSnapshot = { ...s, grants: [grant("g1", "Jerry", [msg("g1", "x", 1000, { from: "enyo-ui" })]), grant("g2", "Alex", [msg("g2", "y", 1001, { from: "enyo-ui" })])] };
 const rows = [...guestGramView(two, null).snapshot.messages].reverse();
 expect(feedEntries(rows, null, () => true).map(e => e.startsGroup)).toEqual([true, true]);
});

// #1101 review: a folder lane holds many members' messages; each keeps its sender's name, with the
// folder label and owner as the secondary part, not the folder label as every sender.
test("a folder lane keeps each member as its message's sender", () => {
 const folder: GuestGramState = { ...grant("Studio", "Jerry", [msg("Studio", "x", 1000, { from: "enyo", name: "enyo" }), msg("Studio", "y", 1001, { from: "jarvis", name: "jarvis" })]) };
 folder.grant = { ...folder.grant, folder: true, members: ["enyo", "jarvis"] };
 const rows = guestGramView({ ...s, grants: [folder] }, null).snapshot.messages.filter(m => m.fromAgent);
 expect(rows.map(m => [m.name, m.machine])).toEqual([["jarvis", "Studio · Jerry"], ["enyo", "Studio · Jerry"]]);
});

test("openingLanes carries real per-grant headSeq from scope while merged snapshot keeps headSeq 0", () => {
 const g1 = grant("market", "Jerry", [msg("market", "m2", 300, { unread: true }), msg("market", "m1", 100)], { unread: 4, hasMore: true });
 g1.gram.headSeq = 7;
 const g2 = grant("ledger", "Alex", [msg("ledger", "l1", 200, { unread: true })]);
 g2.gram.headSeq = 3;
 const pending: GuestGramState = {
  grant: { id: "pending", agent: "pending", owner: "Alex", machine: "lab-box", terminal: "w2", gram: false, ready: false },
  gram: snap([], { phase: "idle", headSeq: 0 }),
 };
 const quiet = grant("quiet", "Alex", [msg("quiet", "q1", 50)], { gram: false });
 quiet.gram.headSeq = 9;
 const multi: GuestGramSnapshot = { active: true, recipient: "", saved: [], grants: [g1, g2, pending, quiet] };

 const allView = guestGramView(multi, null);
 expect(allView.snapshot.headSeq).toBe(0);
 expect(allView.openingLanes).toEqual([
  { id: "market", phase: "loaded", headSeq: 7, unreadIDs: [`market${GRANT_SEP}m2`] },
  { id: "ledger", phase: "loaded", headSeq: 3, unreadIDs: [`ledger${GRANT_SEP}l1`] },
  { id: "pending", phase: "loading", headSeq: 0, unreadIDs: [] },
 ]);

 const singleView = guestGramView(multi, "ledger");
 expect(singleView.snapshot.headSeq).toBe(0);
 expect(singleView.openingLanes).toEqual([
  { id: "ledger", phase: "loaded", headSeq: 3, unreadIDs: [`ledger${GRANT_SEP}l1`] },
 ]);
});

test("All agents picks an eligible ready grant when the first listed share is still loading, and null when none are ready", () => {
 const loadingFirst: GuestGramState = {
  grant: { id: "g1", agent: "docs", owner: "Jerry", machine: "Mac Studio", terminal: "w1", gram: false, ready: false },
  gram: snap([], { phase: "loading" }),
 };
 const readySecond = grant("g2", "Alex", [msg("g2", "m1", 200)]);
 const mixed: GuestGramSnapshot = { active: true, recipient: "g2", saved: [], grants: [loadingFirst, readySecond] };
 const vMixed = guestGramView(mixed, null);
 expect(vMixed.recipient?.id).toBe("g2");

 const allLoading: GuestGramSnapshot = {
  active: true,
  recipient: "g2",
  saved: [],
  grants: [
   loadingFirst,
   { grant: { id: "g2", agent: "ops", owner: "Alex", machine: "lab-box", terminal: "w2", gram: false, ready: false }, gram: snap([], { phase: "loading" }) },
  ],
 };
 expect(guestGramView(allLoading, null).recipient).toBeNull();
});

test("All agents leaves recipient null while Gram-sharing grants have not loaded their first inbox yet", () => {
 const discoveringDocs: GuestGramState = {
  grant: { id: "g1", agent: "docs", owner: "Jerry", machine: "Mac Studio", terminal: "w1", gram: false, ready: false },
  gram: snap([], { phase: "idle" }),
 };
 const loadingOps: GuestGramState = {
  grant: { id: "g2", agent: "ops", owner: "Alex", machine: "lab-box", terminal: "w2", gram: true, ready: true },
  gram: snap([], { phase: "loading" }),
 };
 const idleOps: GuestGramState = {
  grant: { id: "g2", agent: "ops", owner: "Alex", machine: "lab-box", terminal: "w2", gram: true, ready: true },
  gram: snap([], { phase: "idle" }),
 };
 // Neither a still-loading nor an idle-before-first-list Gram-sharing grant may become an automatic All agents target.
 expect(guestGramView({ active: true, recipient: "", saved: [], grants: [discoveringDocs, loadingOps] }, null).recipient).toBeNull();
 expect(guestGramView({ active: true, recipient: "g2", saved: [], grants: [discoveringDocs, loadingOps] }, null).recipient).toBeNull();
 expect(guestGramView({ active: true, recipient: "", saved: [], grants: [discoveringDocs, idleOps] }, null).recipient).toBeNull();

 // An existing attachment pin still holds on its uploading grant, without establishing it as the automatic recipient.
 const pinnedOps: GuestGramState = {
  ...loadingOps,
  gram: snap([], {
   phase: "loading",
   attachments: [{ path: "/a.pdf", name: "a.pdf", mime: "application/pdf", isImage: false, size: 1, state: "uploaded", label: "", fraction: 1, determinate: true, indeterminate: false, failed: false }],
  }),
 };
 const pinnedView = guestGramView({ active: true, recipient: "g2", saved: [], grants: [discoveringDocs, pinnedOps] }, null);
 expect(pinnedView.recipient?.id).toBe("g2");
 expect(pinnedView.establishedRecipient).toBeNull();
 // Once the attachment is removed before ops's first inbox loads, All agents has no recipient.
 expect(guestGramView({ active: true, recipient: "g2", saved: [], grants: [discoveringDocs, loadingOps] }, null, null, pinnedView.establishedRecipient).recipient).toBeNull();

 // Once ops finishes its first load, All agents selects it automatically.
 const loadedOps: GuestGramState = { ...loadingOps, gram: snap([], { phase: "loaded" }) };
 expect(guestGramView({ active: true, recipient: "", saved: [], grants: [discoveringDocs, loadedOps] }, null).recipient?.id).toBe("g2");
});

test("when every inbox fails the Retry panel leaves the banner for a missing share", () => {
 const failed = (id: string, reason: string): GuestGramState => ({
  ...grant(id, "Alex", []), gram: snap([], { phase: "unavailable", unavailable: reason }),
 });
 const a = failed("ops", "Timed out"), b = failed("docs", "Disconnected");
 const state = { active: true, grants: [a, b], recipient: "", saved: [], discoveryNotice: "Retrying missing folder" };
 const all = guestGramView(state, null, "docs").snapshot;
 expect(all.phase).toBe("unavailable");
 expect(all.unavailable).toBe("Timed out");
 expect(all.status).toBe(state.discoveryNotice);
 expect(guestGramView({ ...state, discoveryNotice: undefined }, null).snapshot.status).toBeUndefined();
 expect(guestGramView(state, "docs").snapshot.status).toBeUndefined();
 const loaded = grant("test", "Alex", []);
 expect(guestGramView({ ...state, grants: [a, b, loaded] }, null, "docs").snapshot.status).toBe("Disconnected");
 b.gram = snap([], { ...b.gram, status: "Couldn't send", statusKind: "action" });
 expect(guestGramView(state, null).snapshot.status).toBe("Couldn't send");
});

test("All agents keeps an established recipient across a transient refresh timeout instead of jumping to another grant", () => {
 const opsLoaded = grant("ops", "Alex", []);
 const docsLoaded = grant("docs", "Jerry", []);
 // Both empty inboxes load -> ops is established as the automatic recipient.
 const initial = guestGramView({ active: true, recipient: "", saved: [], grants: [opsLoaded, docsLoaded] }, null);
 expect(initial.recipient?.id).toBe("ops");

 // Transient gram.list timeout flips ops to unavailable (or loading) while docs stays loaded.
 const opsTimeout: GuestGramState = { ...opsLoaded, gram: snap([], { phase: "unavailable", unavailable: "Timed out" }) };
 const afterTimeout = guestGramView({ active: true, recipient: "", saved: [], grants: [opsTimeout, docsLoaded] }, null, null, initial.recipient?.id ?? null);
 expect(afterTimeout.recipient?.id).toBe("ops");
 expect(afterTimeout.snapshot.status).toBe("Timed out");
 const ok = { ...docsLoaded, gram: snap([], { phase: "loaded", status: "Up to date", statusKind: "ack" }) };
 const mixed = { active: true, recipient: "", saved: [], grants: [ok, opsTimeout], discoveryNotice: "Retrying" };
 expect(guestGramView(mixed, null, "docs").snapshot.status).toBe("Timed out");
 expect(guestGramView(mixed, "docs").snapshot.status).toBe("Up to date");
 const one = guestGramView(mixed, "ops").snapshot;
 expect(one.phase).toBe("unavailable");
 expect(one.unavailable).toBe("Timed out");
 expect(one.status).toBeUndefined();
 expect(guestGramView({ ...mixed, grants: [ok, opsLoaded] }, null).snapshot.status).toBe("Retrying");

 const opsRefreshing: GuestGramState = { ...opsLoaded, gram: snap([], { phase: "loading" }) };
 const afterLoading = guestGramView({ active: true, recipient: "", saved: [], grants: [opsRefreshing, docsLoaded] }, null, null, initial.recipient?.id ?? null);
 expect(afterLoading.recipient?.id).toBe("ops");

 // A newer incoming message from docs still takes precedence, and withdrawing ops falls back to docs.
 const docsIncoming = grant("docs", "Jerry", [msg("docs", "d1", 500, { unread: true })]);
 expect(guestGramView({ active: true, recipient: "", saved: [], grants: [opsTimeout, docsIncoming] }, null, null, "ops").recipient?.id).toBe("docs");

 const opsWithdrawn = grant("ops", "Alex", [], { gram: false });
 expect(guestGramView({ active: true, recipient: "", saved: [], grants: [opsWithdrawn, docsLoaded] }, null, null, "ops").recipient?.id).toBe("docs");
});

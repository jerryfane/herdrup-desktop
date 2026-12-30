import { expect, test } from "bun:test";
import type { PromptLogListEntry, PromptLogPage } from "../src/mygo";
import { AUTO_PAGES, badgeText, buildBoard, classify, clearReconnectedPeers, clearReconnectedUnsupportedPeers, displayPrompt, historicalAgent, markReadLocally, markTargets, mergeFailures, mergeReads, olderPages, promptAgent, promptLogAgents, PromptLogAutoRead, PromptLogClocks, promptLogView, qualifiedID, readLog, selectRefreshMachines, settleMarks, sharedSets, shortAge, subtitle, twinned, twinnedReading, UNSUPPORTED_PEER_REPROBE_MS, updateUnsupportedPeers, withMarks, type PromptLogBatch, type PromptLogChat, type PromptLogFailure, type PromptLogMark } from "../src/promptLogModel";
import { nameFace } from "../src/agentPresentation";
import { displayName } from "../src/web/board";
import { federatedMachines } from "../src/shellModel";
import { drawnTurns, PromptSeeker, type PromptChat } from "../src/chatJumpMine";
import { groupTranscript, type Entry } from "../src/interactionModel";

const entry = (over: Partial<PromptLogListEntry>): PromptLogListEntry => ({
  id: "p1", author: "owner", created_unix_ms: 1_000, needs_you: false, pane_id: "w1:p1", terminal_id: "t1", state: "working", via: "chat", text: "fix the build", ...over,
});
const local = { alias: "", label: "Home" }, pi = { alias: "pi", label: "Pi" };
const page = (entries: PromptLogListEntry[], over: Partial<PromptLogPage> = {}): PromptLogPage => ({ machineID: "m", session: "default", entries, open: 0, unread: 0, revision: 1, ...over });
const scope = { machineID: "m", session: "default" };
const batch = (machine: { alias: string; label: string }, entries: PromptLogListEntry[], over: Partial<PromptLogBatch> = {}): PromptLogBatch =>
  ({ machine, entries, open: entries.filter(e => e.state === "queued" || e.state === "working").length, unread: entries.filter(e => !["queued", "working"].includes(e.state) && !e.read).length, guests: false, older: "", pages: 1, ...over });

test("sections: needs you, working, new replies, earlier; unknown states are finished", () => {
  expect(classify(entry({ state: "working", needs_you: true }))).toBe("needsYou");
  expect(classify(entry({ state: "queued" }))).toBe("working");
  expect(classify(entry({ state: "replied" }))).toBe("newReplies");
  expect(classify(entry({ state: "gone", read: true }))).toBe("earlier");
  expect(classify(entry({ state: "archived" as PromptLogListEntry["state"] }))).toBe("newReplies");
});

test("the board merges machines newest first, guests only when included, and counts the badge", () => {
  const batches: PromptLogBatch[] = [
    batch(local, [entry({ id: "a", created_unix_ms: 1 }), entry({ id: "g", author: "guest", created_unix_ms: 5, state: "replied" })], { open: 1, unread: 0 }),
    batch(pi, [entry({ id: "b", created_unix_ms: 3, needs_you: true }), entry({ id: "c", created_unix_ms: 2, state: "stopped", read: true })]),
  ];
  const owner = buildBoard(batches, false);
  expect(owner.needsYou.map(i => i.key)).toEqual(["pi|b"]);
  expect(owner.working.map(i => i.key)).toEqual(["|a"]);
  expect(owner.newReplies).toEqual([]);
  expect(owner.earlier.map(i => i.key)).toEqual(["pi|c"]);
  expect(buildBoard(batches, true).newReplies.map(i => i.key)).toEqual(["|g"]);
  expect([badgeText(0), badgeText(7), badgeText(100)]).toEqual(["", "7", "99+"]);
});

test("the view builds the board and its count together: unread replies and prompts needing you, not working ones", () => {
  const batches = new Map([["", batch(local, [entry({ id: "a" }), entry({ id: "n", needs_you: true, terminal_id: "t2" }), entry({ id: "g", author: "guest", state: "replied" })], { open: 2, unread: 0 })]]);
  const owner = promptLogView(batches, false);
  expect(owner.board.working.map(i => i.key)).toEqual(["|a"]);
  expect([owner.count, owner.older]).toEqual([1, false]);
  // Read without guests: until the read for the new filter, the entries read are counted.
  const guests = promptLogView(batches, true);
  expect([guests.board.newReplies.map(i => i.key), guests.count]).toEqual([["|g"], 2]);
  // Only working prompts: no badge.
  const working = new Map([["", batch(local, [entry({ id: "a" }), entry({ id: "q", state: "queued" })], { open: 2, unread: 0 })]]);
  expect(badgeText(promptLogView(working, false).count)).toBe("");
});

test("the open sections show one prompt per agent: the one needing you, else the newest", () => {
  const batches = new Map([
    ["", batch(local, [
      entry({ id: "a1", created_unix_ms: 1, state: "working" }),
      entry({ id: "a2", created_unix_ms: 2, state: "queued" }),
      entry({ id: "a3", created_unix_ms: 3, state: "queued" }),
      entry({ id: "b1", created_unix_ms: 4, terminal_id: "t2", state: "working", needs_you: true }),
      entry({ id: "b2", created_unix_ms: 5, terminal_id: "t2", state: "queued", needs_you: true }),
      entry({ id: "c1", created_unix_ms: 7, terminal_id: "t3", state: "working", needs_you: true }),
      entry({ id: "c2", created_unix_ms: 8, terminal_id: "t3", state: "queued" }),
      entry({ id: "old", created_unix_ms: 0, state: "replied" }),
    ], { open: 5, unread: 1 })],
    // The same terminal id on another machine is another agent.
    ["pi", batch(pi, [entry({ id: "p1", created_unix_ms: 6, state: "queued" })], { open: 1, unread: 0 })],
  ]);
  const view = promptLogView(batches, false);
  expect(view.board.working.map(i => i.key)).toEqual(["pi|p1", "|a3"]);
  expect(view.board.needsYou.map(i => i.key)).toEqual(["|c1", "|b2"]);
  expect(view.board.newReplies.map(i => i.key)).toEqual(["|old"]);
  // Each agent needing you counts once, beside the unread reply.
  expect(view.count).toBe(3);
});

test("the count is herdr's unread replies over the whole log, a reply past the pages read included", () => {
  // The first page is 200 read prompts; herdr counts one open prompt and one unread reply older.
  const read = Array.from({ length: 200 }, (_, i) => entry({ id: `r${i}`, state: "replied", read: true }));
  const view = promptLogView(new Map([["", batch(local, read, { open: 1, unread: 1, older: "r199" })]]), false);
  expect(view.board.needsYou.length + view.board.working.length + view.board.newReplies.length).toBe(0);
  expect([view.count, view.older]).toEqual([1, true]);
});

test("a log is read page by page until it holds what herdr counts, Show older's pages at least", async () => {
  const log = [entry({ id: "p3", state: "replied", read: true }), entry({ id: "p2", state: "replied", read: true }), entry({ id: "p1", state: "replied" }), entry({ id: "p0", state: "replied", read: true })];
  const asked: string[] = [];
  // One entry a page, newest first; herdr counts one unread reply (p1, on the third page).
  const reader = (fail = "") => async (before: string) => {
    asked.push(before);
    if (fail && before === fail) return page([], { error: "busy" });
    const at = before ? log.findIndex(e => e.id === before) + 1 : 0;
    return page(log.slice(at, at + 1), { unread: 1, nextBeforeID: at + 1 < log.length ? log[at]!.id : undefined });
  };
  let got = await readLog(reader(), 1);
  expect([got.page.entries!.map(e => e.id), asked]).toEqual([["p3", "p2", "p1"], ["", "p3", "p2"]]);
  asked.length = 0;
  got = await readLog(reader(), 4);
  expect([got.page.entries!.map(e => e.id), got.page.nextBeforeID]).toEqual([["p3", "p2", "p1", "p0"], undefined]);
  asked.length = 0;
  got = await readLog(reader("p2"), 1);
  expect([got.page.entries!.map(e => e.id), got.error]).toEqual([["p3", "p2"], "busy"]);
  // Nothing counted past the pages: AUTO_PAGES at most, and a prompt seen twice kept once.
  asked.length = 0;
  got = await readLog(async before => { asked.push(before); return page([entry({ id: "same", state: "working" })], { open: 9, nextBeforeID: "more" }); }, 1);
  expect([asked.length, got.page.entries!.length]).toEqual([AUTO_PAGES, 1]);
});

test("a log is read at one revision: a page of a later one starts the read over, rows and counts alike", async () => {
  const x = entry({ id: "x", state: "replied" }), middle = entry({ id: "m", state: "replied", read: true }), y = entry({ id: "y", state: "replied" });
  let revision = 1;
  const asked: string[] = [];
  // Three pages; Mark read on x (shown, sent) lands once the first page is read.
  const reader = async (before: string) => {
    asked.push(before);
    if (before === "") return page([{ ...x, read: revision > 1 }], { revision, unread: revision > 1 ? 1 : 2, nextBeforeID: "x" });
    revision = 2;
    return before === "x" ? page([middle], { revision, unread: 1, nextBeforeID: "m" }) : page([y], { revision, unread: 1 });
  };
  const got = await readLog(reader, 1);
  // The mark stays shown until a read started after herdr took it: y's reply stays on the badge.
  const view = promptLogView(withMarks(mergeReads(new Map(), [{ machine: local, guests: false, ...got }], scope).batches, [{ alias: "", ids: ["x"], all: false, acked: 1 }]), false);
  expect([view.count, view.board.newReplies.map(i => i.entry.id)]).toEqual([1, ["y"]]);
  expect([asked, got.page.entries!.map(e => e.id), got.page.revision, got.pages]).toEqual([["", "x", "", "x", "m"], ["x", "m", "y"], 2, 3]);
  // A log changing under every read: after READ_RESTARTS the newest page's revision alone.
  asked.length = 0;
  let changes = 0;
  const busy = await readLog(async before => { asked.push(before); changes++; return page([entry({ id: `n${changes}`, state: "replied" })], { revision: changes, unread: 5, nextBeforeID: "more" }); }, 1);
  expect([asked.length, busy.page.entries!.map(e => e.id), busy.page.revision, busy.pages, busy.error]).toEqual([6, ["n5"], 5, 1, undefined]);
});

test("text: the prompt on one line, the subtitle, the age and the pane on the board", () => {
  expect(displayPrompt(entry({ text: " one\n two " }))).toBe("one two");
  expect(displayPrompt(entry({ via: "terminal", text: undefined }))).toBe("Typed in terminal");
  expect(subtitle(entry({ state: "replied", reply: "done\nok" }), "claude")).toBe("claude: done ok");
  expect(subtitle(entry({ author: "guest", guest: { id: "g", name: "Ana" } }), "claude")).toBe("claude · Ana · Working");
  expect(subtitle(entry({ via: "terminal", text: "" }), "shell")).toBe("shell · Typed in terminal");
  expect(subtitle(entry({ state: "gone" }), "claude")).toBe("claude · Gone");
  const now = 10 * 86_400_000;
  expect([0, 30_000, 5 * 60_000, 3 * 3_600_000, 2 * 86_400_000].map(ago => shortAge({ created_unix_ms: now - ago }, now))).toEqual(["now", "now", "5m", "3h", "2d"]);
  expect(shortAge({ created_unix_ms: 0 }, now)).toBe("");
  expect([qualifiedID("", "w1:p1"), qualifiedID("pi", "w1:p1"), qualifiedID("pi", "pi/w1:p1")]).toEqual(["w1:p1", "pi/w1:p1", "pi/w1:p1"]);
});

test("reads keep a failed machine's last entries and drop one without the feature", () => {
  const previous = new Map<string, PromptLogBatch>([["pi", batch(pi, [entry({ id: "old" })])]]);
  const merged = mergeReads(previous, [{ machine: local, guests: false, pages: 1, page: page([entry({ id: "new" })], { open: 1, nextBeforeID: "new" }) }, { machine: pi, guests: false, error: "offline" }, { machine: { alias: "nas", label: "NAS" }, guests: false, pages: 0, page: page([], { missingFeature: true }) }], scope);
  expect([...merged.batches.keys()]).toEqual(["", "pi"]);
  expect(merged.batches.get("")).toMatchObject({ open: 1, unread: 0, guests: false, older: "new" });
  expect(merged.batches.get("pi")!.entries.map(e => e.id)).toEqual(["old"]);
  expect(merged.errors).toEqual([{ label: "Pi", error: "offline" }]);
  expect(merged.supported).toBe(true);
  expect(mergeReads(new Map(), [{ machine: local, guests: false, pages: 0, page: page([], { missingFeature: true }) }], scope).supported).toBe(false);
  expect(mergeReads(new Map(), [{ machine: local, guests: false, error: "not connected" }], scope).supported).toBeUndefined();
  // Pages read but an older one refused: the pages show, and why the rest did not.
  const partial = mergeReads(new Map(), [{ machine: pi, guests: false, pages: 1, page: page([entry({ id: "n" })]), error: "busy" }], scope);
  expect([partial.batches.get("pi")!.entries.map(e => e.id), partial.errors]).toEqual([["n"], [{ label: "Pi", error: "busy" }]]);
});

test("a page of another board keeps the last entries: a stale read never shows there", () => {
  const previous = new Map([["", batch(local, [entry({ id: "mine", state: "replied" })])]]);
  const other = page([entry({ id: "theirs", state: "replied" })], { machineID: "other", unread: 1 });
  const merged = mergeReads(previous, [{ machine: local, guests: false, pages: 1, page: other }], scope);
  expect(merged.batches.get("")!.entries.map(e => e.id)).toEqual(["mine"]);
  expect(merged.supported).toBeUndefined();
  const session = mergeReads(previous, [{ machine: local, guests: false, pages: 1, page: page([], { session: "work" }) }], scope);
  expect(session.batches.get("")!.entries.map(e => e.id)).toEqual(["mine"]);
});

test("marking read here touches only finished replies and lowers herdr's unread count by those it shows read", () => {
  const batches = new Map<string, PromptLogBatch>([["", batch(local, [entry({ id: "r", state: "replied" }), entry({ id: "w" }), entry({ id: "s", state: "stopped" })], { unread: 4 })]]);
  const one = markReadLocally(batches, { alias: "", ids: ["r"], all: false }).get("")!;
  expect([one.entries.map(e => !!e.read), one.unread]).toEqual([[true, false, false], 3]);
  // Sent as all: still only its ids, and herdr's count of those on pages not read stays.
  const all = markReadLocally(batches, { alias: "", ids: ["r", "w", "s"], all: true }).get("")!;
  expect([all.entries.map(e => !!e.read), all.unread]).toEqual([[true, false, true], 2]);
  expect(markReadLocally(batches, { alias: "pi", ids: ["r"], all: true })).toBe(batches);
});

test("a refused mark then a failed read leaves the reply unread", () => {
  // promptLog.ts keeps the last reads apart from the marks being sent.
  const confirmed = new Map([["", batch(local, [entry({ id: "r", state: "replied" })])]]);
  const mark = { alias: "", ids: ["r"], all: false };
  const sending = promptLogView(withMarks(confirmed, [mark]), false);
  expect([sending.board.newReplies.length, sending.count]).toEqual([0, 0]);
  // The mark is refused: it goes from those sent and is not kept.
  const kept = withMarks(confirmed, []);
  // The read after fails: the machine keeps its last entries, the reply still unread.
  const after = mergeReads(kept, [{ machine: local, guests: false, error: "offline" }], scope);
  const shown = promptLogView(withMarks(after.batches, []), false);
  expect([shown.board.newReplies.map(i => i.key), shown.count]).toEqual([["|r"], 1]);
  // Taken, it is kept read through a failed read.
  const failed = mergeReads(confirmed, [{ machine: local, guests: false, error: "offline" }], scope);
  expect(promptLogView(withMarks(failed.batches, settleMarks([{ ...mark, acked: 1 }], failed, 2)), false).count).toBe(0);
});

test("a read started before a mark was taken, then a failed read, leaves the reply read", () => {
  const confirmed = new Map([["", batch(local, [entry({ id: "r", state: "replied" })])]]);
  // promptLog.ts's sequence: a read starts (1), the mark is taken (2), then that read lands.
  let marks: PromptLogMark[] = [{ alias: "", ids: ["r"], all: false, acked: 2 }];
  let merged = mergeReads(confirmed, [{ machine: local, guests: false, pages: 1, page: page([entry({ id: "r", state: "replied" })], { unread: 1 }) }], scope);
  marks = settleMarks(marks, merged, 1);
  // The next read (3) fails: the stale entries stay, and the mark over them.
  merged = mergeReads(merged.batches, [{ machine: local, guests: false, error: "offline" }], scope);
  marks = settleMarks(marks, merged, 3);
  const shown = promptLogView(withMarks(merged.batches, marks), false);
  expect([shown.board.newReplies.length, shown.board.earlier.map(i => i.key), shown.count]).toEqual([0, ["|r"], 0]);
  // A read started after the mark was taken (4) confirms it: herdr's answer shows, the mark goes.
  merged = mergeReads(merged.batches, [{ machine: local, guests: false, pages: 1, page: page([entry({ id: "r", state: "replied", read: true })]) }], scope);
  expect(settleMarks(marks, merged, 4)).toEqual([]);
  // One still being sent stays, whatever is read.
  expect(settleMarks([{ alias: "", ids: ["r"], all: true }], merged, 4)).toHaveLength(1);
});

test("an acknowledged Mark all read leaves a reply that finished after the write new, through a failed read", () => {
  // Mark all read with guests shown: all goes to herdr, and only the reply shown shows read here.
  const confirmed = new Map([["", batch(local, [entry({ id: "w" }), entry({ id: "r", state: "replied" })], { guests: true })]]);
  const [mark] = markTargets(promptLogView(confirmed, true).board.newReplies, true);
  expect(mark).toEqual({ alias: "", ids: ["r"], all: true });
  // A read starts (1), herdr takes the mark (2), then that read lands with a later snapshot: w
  // finished after the write, unread.
  let marks: PromptLogMark[] = [{ ...mark!, acked: 2 }];
  let merged = mergeReads(confirmed, [{ machine: local, guests: true, pages: 1, page: page([entry({ id: "w", state: "replied" }), entry({ id: "r", state: "replied", read: true })], { unread: 1 }) }], scope);
  marks = settleMarks(marks, merged, 1);
  // The next read (3) fails: that snapshot stays, and the mark over it.
  merged = mergeReads(merged.batches, [{ machine: local, guests: true, error: "offline" }], scope);
  marks = settleMarks(marks, merged, 3);
  expect(marks).toHaveLength(1);
  const shown = promptLogView(withMarks(merged.batches, marks), true);
  expect([shown.board.newReplies.map(i => i.key), shown.board.earlier.map(i => i.key), shown.count]).toEqual([["|w"], ["|r"], 1]);
  // A snapshot from before the write still shows r unread: the mark shows it read, off herdr's count.
  const stale = mergeReads(confirmed, [{ machine: local, guests: true, pages: 1, page: page([entry({ id: "w" }), entry({ id: "r", state: "replied" })], { open: 1, unread: 1 }) }], scope);
  const before = promptLogView(withMarks(stale.batches, marks), true);
  expect([before.board.working.map(i => i.key), before.board.newReplies, before.count]).toEqual([["|w"], [], 0]);
  // Pages read across the write: r unread on the older page, w finished on the newer one, whose
  // count is herdr's. The count is never below the unread replies shown.
  const mixed = mergeReads(confirmed, [{ machine: local, guests: true, pages: 2, page: page([entry({ id: "r", state: "replied" }), entry({ id: "w", state: "replied" })], { unread: 1 }) }], scope);
  const across = promptLogView(withMarks(mixed.batches, marks), true);
  expect([across.board.newReplies.map(i => i.key), across.count]).toEqual([["|w"], 1]);
});

test("Show older reads past the pages loaded, however many the read followed on its own", async () => {
  // 490 prompts, 200 a page; one unread reply on page two, which the first read follows to.
  const log = Array.from({ length: 490 }, (_, i) => entry({ id: `p${i}`, state: "replied", read: i !== 250 }));
  const asked: string[] = [];
  const reader = async (before: string) => {
    asked.push(before);
    const at = before ? log.findIndex(e => e.id === before) + 1 : 0, end = Math.min(at + 200, log.length);
    return page(log.slice(at, end), { unread: 1, nextBeforeID: end < log.length ? log[end - 1]!.id : undefined });
  };
  let merged = mergeReads(new Map(), [{ machine: local, guests: false, ...await readLog(reader, 1) }], scope);
  expect([merged.batches.get("")!.entries.length, merged.batches.get("")!.pages, asked.length]).toEqual([400, 2, 2]);
  // One Show older reaches page three.
  const least = olderPages(merged.batches, new Map());
  asked.length = 0;
  merged = mergeReads(merged.batches, [{ machine: local, guests: false, ...await readLog(reader, least.get("") ?? 1) }], scope);
  expect([merged.batches.get("")!.entries.length, asked.length, merged.batches.get("")!.older]).toEqual([490, 3, ""]);
  // A machine with nothing older keeps its pages; a second Show older while the first's read is
  // out asks for one more still.
  expect(olderPages(merged.batches, least)).toEqual(least);
  expect(olderPages(new Map([["", batch(local, [], { older: "x", pages: 2 })]]), new Map([["", 3]]))).toEqual(new Map([["", 4]]));
});

test("an older page whose read rejects keeps the pages before it, as one herdr refuses does", async () => {
  const got = await readLog(async before => {
    if (before) throw new Error("connection lost");
    return page([entry({ id: "n", state: "replied" })], { unread: 2, nextBeforeID: "n" });
  }, 1);
  expect([got.page.entries!.map(e => e.id), got.pages, got.error]).toEqual([["n"], 1, "connection lost"]);
  const merged = mergeReads(new Map(), [{ machine: pi, guests: false, ...got }], scope);
  expect([merged.batches.get("pi")!.entries.map(e => e.id), merged.errors]).toEqual([["n"], [{ label: "Pi", error: "connection lost" }]]);
  // Another board's pages still go.
  const other = await readLog(async before => {
    if (before) throw new Error("connection lost");
    return page([entry({ id: "t" })], { machineID: "other", open: 2, nextBeforeID: "t" });
  }, 1);
  expect(mergeReads(new Map(), [{ machine: pi, guests: false, ...other }], scope).batches.size).toBe(0);
});

test("a clock made before its toolbar is in the page is painted", () => {
  const clocks = new PromptLogClocks<{ connected: boolean }>();
  const clock = { connected: false };
  clocks.add(clock);
  expect([...clocks]).toEqual([clock]);
  clock.connected = true;
  expect([...clocks]).toEqual([clock]);
});

test("a prompt finds its agent by terminal after a move to another workspace, else by pane", () => {
  const moved = { id: "w2:p4", terminalID: "t1" }, remote = { id: "pi/w3:p1", terminalID: "pi/t1" }, old = { id: "w1:p9" };
  const agents = promptLogAgents([moved, remote, old]);
  expect(promptAgent(agents, "", entry({ pane_id: "w1:p1", terminal_id: "t1" }))).toBe(moved);
  expect(promptAgent(agents, "pi", entry({ pane_id: "w1:p1", terminal_id: "t1" }))).toBe(remote);
  expect(promptAgent(agents, "", entry({ pane_id: "w1:p9", terminal_id: "gone" }))).toBe(old);
  expect(promptAgent(agents, "", entry({ pane_id: "w1:p5", terminal_id: "gone" }))).toBeUndefined();
});

test("an agent gone from the board is named and drawn as the board would, else neutrally", () => {
  expect(historicalAgent("", "", entry({ agent_name: "builder", agent: "claude" }))).toEqual({ name: "builder", ...nameFace("builder") });
  // A saved machine's agent: the label its machine's agents report replaces the alias, as on the
  // live board; without one the alias stays, as there.
  const live = displayName({ pane_id: "pi/w1:p1", name: "pi/builder", machine_id: "pi", machine_label: "Pi 5" });
  expect(historicalAgent("pi", "Pi 5", entry({ agent_name: "builder" }))).toEqual({ name: live, ...nameFace(live) });
  expect(historicalAgent("pi", "", entry({ agent_name: "builder" })).name).toBe(displayName({ pane_id: "pi/w1:p1", name: "pi/builder", machine_id: "pi" }));
  expect(historicalAgent("", "", entry({ agent: "codex" }))).toEqual({ name: "codex", initial: "C", tint: null });
});

test("mark all read sends the unread replies shown by machine, as all only with guests shown", () => {
  const batches = new Map<string, PromptLogBatch>([
    ["", batch(local, [entry({ id: "r", state: "replied" }), entry({ id: "g", author: "guest", state: "replied" }), entry({ id: "w" }), entry({ id: "old", state: "stopped", read: true })])],
    ["pi", batch(pi, [entry({ id: "pg", author: "guest", state: "gone" })])],
    ["nas", batch({ alias: "nas", label: "NAS" }, [entry({ id: "w2" })])],
  ]);
  expect(markTargets(promptLogView(batches, false).board.newReplies, false)).toEqual([{ alias: "", ids: ["r"], all: false }]);
  expect(markTargets(promptLogView(batches, true).board.newReplies, true)).toEqual([{ alias: "", ids: ["r", "g"], all: true }, { alias: "pi", ids: ["pg"], all: true }]);
  // A row's Mark read: its id alone.
  expect(markTargets(promptLogView(batches, true).board.newReplies.filter(i => i.entry.id === "pg"), false)).toEqual([{ alias: "pi", ids: ["pg"], all: false }]);
});

test("the machines read: this one, then federated ones by label", () => {
  expect(federatedMachines("Home", [{ profileID: "pi", displayLabel: "Pi", hasFederationPolicy: true }, { profileID: "x", displayLabel: "X", hasFederationPolicy: false }], [{ alias: "nas", label: "" }]))
    .toEqual([{ alias: "", label: "Home" }, { alias: "nas", label: "nas" }, { alias: "pi", label: "Pi" }]);
});

// Read once seen: the chat of pane w1:p1 shows; its agent's finished unread replies are marked.
const chatRows = promptLogAgents([{ id: "w1:p1", terminalID: "t1" }, { id: "w1:p2", terminalID: "t2" }, { id: "pi/w9:p1", terminalID: "pi/t9" }]);
// Each logged reply its own drawn turn: no two compete.
const drawnAll = (shown: PromptLogListEntry) => [shown.id];
const chatOf = (paneID: string) => ({ machineID: "m", session: "", paneID, turns: drawnAll });
const ids = (items: { key: string }[]) => items.map(item => item.key);

test("read once seen: only the shown chat's agent's finished unread replies, never open ones or other panes'", () => {
  const auto = new PromptLogAutoRead();
  const batches = [
    batch(local, [
      entry({ id: "mine", state: "replied" }),
      entry({ id: "read", state: "replied", read: true }),
      entry({ id: "open", state: "working" }),
      entry({ id: "asks", state: "working", needs_you: true }),
      entry({ id: "queued", state: "queued" }),
      entry({ id: "other", state: "replied", pane_id: "w1:p2", terminal_id: "t2" }),
      // Moved to another workspace: its terminal finds the agent shown, not its old pane.
      entry({ id: "moved", state: "stopped", pane_id: "w0:p7", terminal_id: "t1" }),
    ]),
    // The same ids on a saved machine are its own agents'.
    batch(pi, [entry({ id: "mine", state: "replied", pane_id: "w1:p1", terminal_id: "t9" })]),
  ];
  expect(ids(auto.next(chatOf("w1:p1"), scope, batches, chatRows))).toEqual(["|mine", "|moved"]);
  expect(ids(new PromptLogAutoRead().next(chatOf("pi/w9:p1"), scope, batches, chatRows))).toEqual(["pi|mine"]);
});

test("read once seen: nothing without a chat shown, or a chat of another board", () => {
  const auto = new PromptLogAutoRead(), batches = [batch(local, [entry({ id: "a", state: "replied" })])];
  expect(auto.next(null, scope, batches, chatRows)).toEqual([]);
  expect(auto.next({ machineID: "other", session: "", paneID: "w1:p1", turns: drawnAll }, scope, batches, chatRows)).toEqual([]);
  expect(auto.next({ machineID: "m", session: "s2", paneID: "w1:p1", turns: drawnAll }, scope, batches, chatRows)).toEqual([]);
  // "default" and "" are the same session.
  expect(ids(auto.next({ machineID: "m", session: "default", paneID: "w1:p1", turns: drawnAll }, scope, batches, chatRows))).toEqual(["|a"]);
});

test("read once seen: a reply is sent once while the chat shows; newly finished ones follow; showing again retries", () => {
  const auto = new PromptLogAutoRead();
  const first = [batch(local, [entry({ id: "a", state: "replied" }), entry({ id: "b", state: "working" })])];
  expect(ids(auto.next(chatOf("w1:p1"), scope, first, chatRows))).toEqual(["|a"]);
  // In flight, or refused (still unread in the log): not sent again while the chat stays shown.
  expect(auto.next(chatOf("w1:p1"), scope, first, chatRows)).toEqual([]);
  // b finished while the chat shows: only b goes.
  const later = [batch(local, [entry({ id: "a", state: "replied" }), entry({ id: "b", state: "replied" })])];
  expect(ids(auto.next(chatOf("w1:p1"), scope, later, chatRows))).toEqual(["|b"]);
  // Hidden (window blurred, page left), then shown again: what is still unread is sent again.
  expect(auto.next(null, scope, later, chatRows)).toEqual([]);
  expect(ids(auto.next(chatOf("w1:p1"), scope, later, chatRows))).toEqual(["|a", "|b"]);
  // Marks shown over the batches (withMarks) leave nothing to send.
  const marked = withMarks(new Map([["", later[0]!]]), [{ alias: "", ids: ["a", "b"], all: false }]);
  expect(new PromptLogAutoRead().next(chatOf("w1:p1"), scope, marked.values(), chatRows)).toEqual([]);
});

test("Open on a reply whose chat already shows marks it, once, and only that chat's", () => {
  const auto = new PromptLogAutoRead();
  const reply = { key: "|a", machine: local, entry: entry({ id: "a", state: "replied" }) };
  const log = [batch(local, [reply.entry])];
  expect(ids(auto.open(chatOf("w1:p1"), scope, reply, log, chatRows))).toEqual(["|a"]);
  expect(auto.open(chatOf("w1:p1"), scope, reply, log, chatRows)).toEqual([]);
  expect(new PromptLogAutoRead().open(chatOf("w1:p2"), scope, reply, log, chatRows)).toEqual([]);
  expect(new PromptLogAutoRead().open(null, scope, reply, log, chatRows)).toEqual([]);
  expect(new PromptLogAutoRead().open(chatOf("w1:p1"), scope, { ...reply, entry: entry({ id: "a", state: "working" }) }, log, chatRows)).toEqual([]);
});

test("replies with the same preview stay unread unless the chat's drawn turns can't be accounted for without them", () => {
  // Long replies that differ only past herdr's 512-byte cut. The chat draws a window of
  // transcript's grouped rows, and its real matcher (drawnTurns) says which turns each entry
  // could be.
  const T = 1_700_000_000_000, cut = "x".repeat(512);
  const said = (id: string, ts_ms: number, text: string, kind = "user", extra: Partial<Entry> = {}): Entry => ({ kind, id, ts_ms, text, ...extra });
  /** The chat over transcript drawing its grouped rows from the one with id first through the
   *  one with id last (all of them by default), as Chat draws a window of them. */
  const chatOver = (transcript: Entry[], first?: string, last?: string): PromptLogChat => {
    const rows = groupTranscript([...transcript], null), at = (id: string | undefined, or: number) => id ? rows.findIndex(row => row.id === id) : or;
    const drawn = new Set(rows.slice(at(first, 0), at(last, rows.length - 1) + 1).flatMap(row => row.kind === "entry" ? [row.id] : []));
    return { machineID: "m", session: "", paneID: "w1:p1", turns: shown => drawnTurns(transcript, shown, drawn, false) };
  };
  const reply = (id: string, created: number, replied: number, over: Partial<PromptLogListEntry> = {}) =>
    entry({ id, state: "replied", reply: cut, created_unix_ms: created, replied_unix_ms: replied, ...over });
  const marked = (chat: PromptLogChat, entries: PromptLogListEntry[]) => {
    const log = [batch(local, entries)];
    const opened = entries.flatMap(e => ids(new PromptLogAutoRead().open(chat, scope, { key: `|${e.id}`, machine: local, entry: e }, log, chatRows)));
    const next = ids(new PromptLogAutoRead().next(chat, scope, log, chatRows));
    expect(opened).toEqual(next);
    return next;
  };
  // Two queued copies of a prompt, the log reporting the second before the chat draws its turn:
  // the one drawn turn could be either's, read or not, so neither is marked.
  const oneTurn = [said("u1", T + 2_000, "fix the build"), said("r1", T + 30_000, `${cut} first`, "reply")];
  const a = reply("a", T, T + 60_000), b = reply("b", T + 1_000, T + 120_000);
  expect(marked(chatOver(oneTurn), [a, b])).toEqual([]);
  expect(marked(chatOver(oneTurn), [{ ...a, state: "read", read: true }, b])).toEqual([]);
  // The same with an earlier message of that turn sharing the preview: still one turn, not two.
  const progress = [said("u1", T + 2_000, "fix the build"), said("i1", T + 10_000, `${cut} so far`, "reply"), said("r1", T + 30_000, `${cut} first`, "reply"),
    said("u2", T + 40_000, "fix the build"), said("r2", T + 50_000, `${cut} second`, "reply")];
  expect(marked(chatOver(progress, "u1", "r1"), [a, b])).toEqual([]);
  // A transcript that lags the log: the turn's last loaded row is progress herdr marks nonfinal,
  // its answer (a's, other words) not loaded yet. Its preview matching b's proves nothing.
  const lagging = [said("u1", T + 2_000, "fix the build"), said("p1", T + 10_000, `${cut} so far`, "reply", { final: false })];
  expect(marked(chatOver(lagging), [reply("a", T, T + 60_000, { state: "read", read: true, reply: "Fixed: two imports." }), b])).toEqual([]);
  // Once both turns are drawn there is a turn for each: both are read.
  const twoTurns = [...oneTurn, said("u2", T + 40_000, "fix the build"), said("r2", T + 50_000, `${cut} second`, "reply")];
  expect(marked(chatOver(twoTurns), [reply("a", T, T + 35_000), b])).toEqual(["|a", "|b"]);
  // An entry's drawn turn another can't take away: a (read) can only be the first turn, b (read)
  // either, c only the second; a and b account for both, so c, not in the chat, stays unread.
  const readA = reply("a", T, T + 35_000, { state: "read", read: true }), readB = reply("b", T + 1_000, T + 60_000, { state: "read", read: true });
  expect(marked(chatOver(twoTurns), [readA, readB, reply("c", T + 39_000, T + 120_000)])).toEqual([]);
  // A separate run of the prompt minutes earlier, read, can't be the drawn turn: the unread one
  // is marked whether or not the earlier run is drawn too.
  const runs = [...oneTurn, said("u2", T + 240_000, "fix the build"), said("r2", T + 270_000, `${cut} second`, "reply")];
  const earlier = reply("a", T, T + 60_000, { state: "read", read: true }), later = reply("b", T + 200_000, T + 300_000);
  expect(marked(chatOver(runs, "u2"), [earlier, later])).toEqual(["|b"]);
  expect(marked(chatOver(runs), [earlier, later])).toEqual(["|b"]);
  // Another agent's reply, or another prompt's in the same pane, can't be the drawn turn either.
  const otherAgent = reply("c", T + 1_000, T + 120_000, { state: "read", read: true, pane_id: "w1:p2", terminal_id: "t2" });
  const otherPrompt = reply("d", T + 1_000, T + 120_000, { text: "write the release notes" });
  expect(marked(chatOver(oneTurn), [a, otherAgent, otherPrompt])).toEqual(["|a"]);
  // A short preview proves the same text, not the same turn: two copies both answered "Done."
  // over one drawn turn are both left unread, read copy or not; with both turns drawn, both go.
  const done = [said("u1", T + 2_000, "fix the build"), said("r1", T + 30_000, "Done.", "reply")];
  const doneA = { ...a, reply: "Done." }, doneB = { ...b, reply: "Done." };
  expect(marked(chatOver(done), [doneA, doneB])).toEqual([]);
  expect(marked(chatOver(done), [{ ...doneA, state: "read", read: true }, doneB])).toEqual([]);
  const bothDone = [...done, said("u2", T + 40_000, "fix the build"), said("r2", T + 50_000, "Done.", "reply")];
  expect(marked(chatOver(bothDone), [{ ...doneA, replied_unix_ms: T + 35_000 }, doneB])).toEqual(["|a", "|b"]);
  // One decision reads each entry's turns once, however many alike entries there are; forty
  // copies over two drawn turns can't all be proven, so none is.
  let reads = 0;
  const twice = chatOver(twoTurns), counting: PromptLogChat = { ...twice, turns: shown => { reads++; return twice.turns(shown); } };
  const copies = Array.from({ length: 40 }, (_, i) => reply(`m${i}`, T + i, T + 120_000));
  expect(new PromptLogAutoRead().next(counting, scope, [batch(local, copies)], chatRows)).toEqual([]);
  expect(reads).toBe(40);
  // Open on a reply it can't take decides without reading the log.
  const unread: Iterable<PromptLogBatch> = { [Symbol.iterator]: () => { throw new Error("log read"); } };
  for (const shown of [{ ...a, state: "read" as const, read: true }, { ...a, state: "working" as const }]) {
    expect(new PromptLogAutoRead().open(chatOver(oneTurn), scope, { key: "|a", machine: local, entry: shown }, unread, chatRows)).toEqual([]);
  }
});

test("read once seen waits for the chat to show the reply: a chat that has not landed marks nothing, and a later one does", () => {
  const auto = new PromptLogAutoRead();
  const batches = [batch(local, [entry({ id: "a", state: "replied" }), entry({ id: "b", state: "replied", created_unix_ms: 9_000 })])];
  let landed = false;
  const chat = { ...chatOf("w1:p1"), turns: (shown: PromptLogListEntry) => landed && shown.id === "a" ? ["u"] : [] };
  // Opening, timed out or failed: the transcript holds no reply yet, so none is taken (nor spent).
  expect(auto.next(chat, scope, batches, chatRows)).toEqual([]);
  expect(auto.open(chat, scope, { key: "|a", machine: local, entry: batches[0]!.entries[0]! }, batches, chatRows)).toEqual([]);
  // A read landed holding only reply a: b, not in the transcript, stays unread.
  landed = true;
  expect(ids(auto.next(chat, scope, batches, chatRows))).toEqual(["|a"]);
  expect(auto.next(chat, scope, batches, chatRows)).toEqual([]);
});

test("a reply whose drawn turn an entry on an unread older page could own stays unread", () => {
  const T = 1_700_000_000_000;
  const transcript: Entry[] = [{ kind: "user", id: "u1", ts_ms: T + 2_000, text: "fix the build" }, { kind: "reply", id: "r1", ts_ms: T + 30_000, text: "Done." }];
  const chat: PromptLogChat = { machineID: "m", session: "", paneID: "w1:p1", turns: shown => drawnTurns(transcript, shown, new Set(["r1"]), false) };
  const b = entry({ id: "b", state: "replied", reply: "Done.", created_unix_ms: T + 1_000, replied_unix_ms: T + 120_000 });
  const next = (entries: PromptLogListEntry[], older: string) => ids(new PromptLogAutoRead().next(chat, scope, [batch(local, entries, { older })], chatRows));
  const open = (entries: PromptLogListEntry[], older: string) =>
    ids(new PromptLogAutoRead().open(chat, scope, { key: "|b", machine: local, entry: b }, [batch(local, entries, { older })], chatRows));
  // The whole log loaded: b alone could be the drawn turn.
  expect(next([b], "")).toEqual(["|b"]);
  // Older pages unread (or refused): a read copy there could own that turn, so b stays unread.
  expect(next([b], "cursor")).toEqual([]);
  expect(open([b], "cursor")).toEqual([]);
  // A loaded entry of the agent finished before b was sent: every older one finished before it.
  const earlier = entry({ id: "z", state: "replied", read: true, created_unix_ms: T - 100_000, replied_unix_ms: T - 50_000, text: "lint" });
  expect(next([b, earlier], "cursor")).toEqual(["|b"]);
  expect(open([b, earlier], "cursor")).toEqual(["|b"]);
  // Another agent's finished entry says nothing of this agent's older prompts.
  expect(next([b, { ...earlier, pane_id: "w1:p2", terminal_id: "t2" }], "cursor")).toEqual([]);
});

test("an entry on an unread older page that competes through a loaded one leaves a reply unread, as the whole log does", () => {
  // The agent took X, lint, B, then I: X's and B's turns are drawn, both answered "Done."; I's
  // has not loaded. X (on the older page) could own only the first turn, B (read) either, I only
  // the second; lint finished between the two turns' starts, before I was sent.
  const T = 1_700_000_000_000;
  const said = (kind: string, id: string, ts_ms: number, text: string): Entry => ({ kind, id, ts_ms, text });
  const transcript = [said("user", "u1", T + 2_000, "fix the build"), said("reply", "r1", T + 30_000, "Done."), said("user", "ul", T + 31_000, "lint"),
    said("reply", "rl", T + 40_000, "Clean."), said("user", "u2", T + 50_000, "fix the build"), said("reply", "r2", T + 60_000, "Done.")];
  const chat: PromptLogChat = { machineID: "m", session: "", paneID: "w1:p1", turns: shown => drawnTurns(transcript, shown, new Set(["r1", "rl", "r2"]), false) };
  const done = (id: string, created: number, replied: number, over: Partial<PromptLogListEntry> = {}) =>
    entry({ id, state: "replied", reply: "Done.", created_unix_ms: created, replied_unix_ms: replied, ...over });
  const x = done("x", T, T + 30_000, { read: true }), lint = done("l", T + 500, T + 40_000, { read: true, text: "lint", reply: "Clean." });
  const b = done("b", T + 1_000, T + 60_000, { read: true }), i = done("i", T + 45_000, T + 90_000);
  const marked = (entries: PromptLogListEntry[], older: string) => {
    const log = [batch(local, entries, { older })];
    const next = ids(new PromptLogAutoRead().next(chat, scope, log, chatRows));
    expect(ids(new PromptLogAutoRead().open(chat, scope, { key: "|i", machine: local, entry: i }, log, chatRows))).toEqual(next);
    return next;
  };
  // The whole log: X and B account for both turns, so I stays unread; so it does from the page
  // without X, as B's first turn is one X could own.
  expect(marked([i, b, lint, x], "")).toEqual([]);
  expect(marked([i, b, lint], "cursor")).toEqual([]);
  // A loaded entry finished before B's earliest turn: no older entry competes, and I alone could
  // be the second turn (the whole log agrees, its older entry finished before that one).
  const z = done("z", T - 100_000, T - 50_000, { read: true, text: "lint", reply: "Clean." });
  expect(marked([i, b, lint, z], "cursor")).toEqual(["|i"]);
  expect(marked([i, b, lint, z, done("x", T - 200_000, T - 150_000, { read: true })], "")).toEqual(["|i"]);
});

test("many entries sharing one drawn turn are linked once each, not once per sharer", () => {
  // 400 unread copies of a reply could own the one drawn turn, older pages unread: one connected
  // set, none marked read.
  const copies = Array.from({ length: 400 }, (_, n) => entry({ id: `c${n}`, state: "replied", reply: "Done.", created_unix_ms: 1_000 + n, replied_unix_ms: 900_000 }));
  const chat: PromptLogChat = { machineID: "m", session: "", paneID: "w1:p1", turns: () => ["u1"] };
  expect(ids(new PromptLogAutoRead().next(chat, scope, [batch(local, copies, { older: "cursor" })], chatRows))).toEqual([]);
  // The linking walks the shared turn's sharer list once rather than once per member (160,000
  // visits): counted by the items' own key reads.
  let visits = 0;
  const items = copies.map(({ id }) => ({ get key() { visits++; return id; } }));
  const sets = sharedSets(items, () => ["u1"]);
  expect(sets.map(set => set.length)).toEqual([copies.length]);
  expect(visits).toBeLessThan(5 * copies.length);
});

test("Open's twin check: any same-agent prompt with its words and its reply preview, or none known, back to the anchor, leaves it unoutlined", () => {
  const opened = entry({ id: "o", text: "Say Done.", created_unix_ms: 10_000, state: "replied", replied_unix_ms: 40_000, reply: "Done." });
  // Completed before the send: whatever the agent took before it ran before the send.
  const anchor = entry({ id: "b", text: "build", created_unix_ms: 5_000, state: "replied", replied_unix_ms: 7_000, reply: "Built." });
  const at = (rows: PromptLogListEntry[], older = "more") => twinned(rows, older, opened);
  expect(at([opened, anchor])).toBe(false);
  // An earlier twin with the same preview, however its completion is stamped (late, or after a
  // prompt sent after it: out of order), and a later one, even sent before this one completed.
  const late = entry({ id: "t", text: "Say  Done. ", created_unix_ms: 9_000, state: "replied", replied_unix_ms: 41_000, reply: "Done." });
  expect(at([opened, late, anchor])).toBe(true);
  const afterIt = entry({ id: "x", text: "lint", created_unix_ms: 9_500, state: "replied", replied_unix_ms: 15_000, reply: "ok" });
  const outOfOrder = entry({ id: "t2", text: "Say Done.", created_unix_ms: 9_000, state: "replied", replied_unix_ms: 30_000, reply: "Done." });
  expect(at([opened, afterIt, outOfOrder, anchor])).toBe(true);
  expect(at([entry({ id: "l", text: "Say Done.", created_unix_ms: 11_000, state: "replied", replied_unix_ms: 60_000, reply: "Done." }), opened, anchor])).toBe(true);
  // Unknown previews: not replied (queued, stopped, gone), replied with none; a terminal prompt
  // herdr has not resolved may have the words.
  for (const unknown of [{ state: "queued" }, { state: "stopped" }, { state: "gone" }, { state: "replied", replied_unix_ms: 20_000 }] as Partial<PromptLogListEntry>[])
    expect(at([opened, entry({ id: "u", text: "Say Done.", created_unix_ms: 9_000, ...unknown }), anchor])).toBe(true);
  expect(at([opened, entry({ id: "v", via: "terminal", text: undefined, created_unix_ms: 9_000, state: "replied", replied_unix_ms: 21_000, reply: "Done." }), anchor])).toBe(true);
  // A twin replied with another preview, another agent's, other words: apart.
  expect(at([opened, entry({ id: "d", text: "Say Done.", created_unix_ms: 9_000, state: "replied", replied_unix_ms: 20_000, reply: "Finished." }), anchor])).toBe(false);
  expect(at([opened, entry({ id: "e", terminal_id: "t2", pane_id: "w1:p2", text: "Say Done.", created_unix_ms: 9_000, state: "stopped" }), anchor])).toBe(false);
  expect(at([opened, entry({ id: "w", text: "lint", created_unix_ms: 9_000, state: "stopped" }), anchor])).toBe(false);
  // Past the anchor no row counts; one sent in the anchor's millisecond may have been taken after it.
  expect(at([opened, anchor, entry({ id: "a", text: "Say Done.", created_unix_ms: 1_000, state: "stopped" })])).toBe(false);
  expect(at([opened, anchor, entry({ id: "s", text: "Say Done.", created_unix_ms: 5_000, state: "stopped" })])).toBe(true);
  // No anchor read: older pages to read; at the log's end (rows may have been evicted), a twin.
  expect(at([opened, late])).toBe(true);
  expect(at([opened])).toBe("unbounded");
  expect(at([opened], "")).toBe(true);
});

// #810: an app send made after the opened prompt's recorded completion starts its turn after
// that window closed: it can't be the turn Open picks, so it vetoes nothing. A terminal prompt
// logged then may have started its turn before herdr detected it: still a twin.
test("reviewer non-overlapping-repeat probe: a later app send past the completion is no twin", () => {
  const opened = entry({ id: "o", text: "Say Done.", created_unix_ms: 10_000, state: "replied", replied_unix_ms: 40_000, reply: "Done." });
  const anchor = entry({ id: "b", text: "build", created_unix_ms: 5_000, state: "replied", replied_unix_ms: 7_000, reply: "Built." });
  const repeat = entry({ id: "r", text: "Say Done.", created_unix_ms: 60_000, state: "replied", replied_unix_ms: 70_000, reply: "Done." });
  expect(twinned([repeat, opened, anchor], "more", opened)).toBe(false);
  expect(twinned([{ ...repeat, created_unix_ms: 40_000 }, opened, anchor], "more", opened)).toBe(true);
  expect(twinned([{ ...repeat, via: "terminal" }, opened, anchor], "more", opened)).toBe(true);
});

test("Open reads older log pages for the anchor, up to the automatic page limit", async () => {
  const opened = entry({ id: "o", text: "Say Done.", created_unix_ms: 10_000, state: "replied", replied_unix_ms: 40_000, reply: "Done." });
  const anchor = entry({ id: "b", text: "build", created_unix_ms: 5_000, state: "replied", replied_unix_ms: 7_000, reply: "Built." });
  const filler = (n: number) => entry({ id: `f${n}`, text: "wait", created_unix_ms: 9_000 - n, state: "queued" });
  const reads: string[] = [];
  const pages = (older: PromptLogPage[]) => (before: string) => { reads.push(before); return Promise.resolve(older[Number(before.slice(1))]!); };
  expect(await twinnedReading(batch(local, [opened], { older: "c0" }), opened, pages([page([filler(1)], { nextBeforeID: "c1" }), page([anchor], { nextBeforeID: "c2" })]))).toBe(false);
  expect(reads).toEqual(["c0", "c1"]);
  // A twin on the page read before the anchor.
  expect(await twinnedReading(batch(local, [opened], { older: "c0" }), opened, pages([page([entry({ id: "t", text: "Say Done.", created_unix_ms: 9_000, state: "stopped" }), anchor])]))).toBe(true);
  // The log's end with no anchor: herdr evicts rows, so a twin may have been sent before them.
  expect(await twinnedReading(batch(local, [opened], { older: "c0" }), opened, pages([page([filler(1)])]))).toBe(true);
  // The limit reached first, a page failing or refused, nothing read: unoutlined.
  reads.length = 0;
  const endless = Array.from({ length: AUTO_PAGES }, (_, i) => page([filler(i)], { nextBeforeID: `c${i + 1}` }));
  expect(await twinnedReading(batch(local, [opened], { older: "c0" }), opened, pages(endless))).toBe(true);
  expect(reads).toHaveLength(AUTO_PAGES - 1);
  expect(await twinnedReading(batch(local, [opened], { older: "c0" }), opened, () => Promise.reject(new Error("down")))).toBe(true);
  expect(await twinnedReading(batch(local, [opened], { older: "c0" }), opened, () => Promise.resolve(page([], { error: "nope" })))).toBe(true);
  expect(await twinnedReading(undefined, opened, pages([]))).toBe(true);
});

test("reviewer eviction probe: the twin evicted by 499 newer rows, the opened row the oldest retained, is no outline", async () => {
  // Two "Say Done." sends queued; the earlier (the twin) replied with the same preview. 499
  // newer rows from another agent then pushed the twin out of herdr's 500-row log, leaving the
  // opened row its oldest: the exhausted log holds no anchor, so nothing proves no twin.
  const opened = entry({ id: "o", text: "Say Done.", created_unix_ms: 10_000, state: "replied", replied_unix_ms: 40_000, reply: "Done." });
  const newer = Array.from({ length: 499 }, (_, n) => entry({ id: `n${n}`, terminal_id: "t2", pane_id: "w1:p2", text: `other ${n}`, created_unix_ms: 999_000 - n, state: "replied", replied_unix_ms: 999_500 - n, reply: "ok" }));
  const retained = [...newer, opened];
  const verdict = await twinnedReading(batch(local, retained.slice(0, 250), { older: "c0" }), opened, () => Promise.resolve(page(retained.slice(250))));
  expect(verdict).toBe(true);
  // Open fed that verdict outlines nothing, though the transcript holds one turn it could match;
  // told no twin, the same chat would outline it.
  const transcript: Entry[] = [
    { kind: "user", id: "prev", ts_ms: 5_000, text: "build", author: "owner" },
    { kind: "user", id: "own", ts_ms: 12_000, text: "Say Done.", author: "owner" },
    { kind: "reply", id: "or", ts_ms: 30_000, text: "Done." },
  ];
  const openOn = async (twinnedVerdict: boolean) => {
    const shown: string[] = [];
    let tails = 0, reads = 0;
    // A read the search asks for lands at once with the same entries.
    const chat: PromptChat = {
      prepare: async () => {}, entries: () => transcript, hasOlder: () => false, loadOlder: async () => "none", stale: () => false, hostMarksOwner: () => false,
      reading: () => false, readStarted: () => reads, readLanded: () => reads, read: () => { reads++; }, showTail: () => { tails++; }, show: id => { shown.push(id); },
    };
    await new PromptSeeker(10).seek(chat, { ...opened, twinned: twinnedVerdict }, 0);
    return { shown, tails };
  };
  expect(await openOn(verdict)).toEqual({ shown: [], tails: 1 });
  expect(await openOn(false)).toEqual({ shown: ["own"], tails: 0 });
  // Before eviction, the twin retained: the same verdict.
  const twin = entry({ id: "t", text: "Say Done.", created_unix_ms: 9_000, state: "replied", replied_unix_ms: 20_000, reply: "Done." });
  expect(twinned([...retained, twin], "", opened)).toBe(true);
});

test("unsupported peers are skipped until re-probe interval or saved-machine status change", () => {
  const burj = { alias: "pi-burj", label: "pi-burj" };
  const all = [local, pi, burj];
  const t0 = 1_000_000;

  // After pi-burj answers missingFeature, it is remembered and excluded from full refreshes.
  const unsupported = updateUnsupportedPeers(new Map(), [
    { machine: local, guests: false, pages: 1, page: page([]) },
    { machine: burj, guests: false, pages: 0, page: page([], { missingFeature: true }) },
  ], scope, t0);
  expect(selectRefreshMachines(all, unsupported, t0 + 30_000).map(m => m.alias)).toEqual(["", "pi"]);

  // Local-only refresh (prompt_log.changed) queries only "" and never fans out to peers.
  expect(selectRefreshMachines(all, unsupported, t0 + 30_000, new Set([""])).map(m => m.alias)).toEqual([""]);

  // After UNSUPPORTED_PEER_REPROBE_MS, the peer is re-probed automatically.
  expect(selectRefreshMachines(all, unsupported, t0 + UNSUPPORTED_PEER_REPROBE_MS).map(m => m.alias)).toEqual(["", "pi", "pi-burj"]);

  // A saved-machine reachability change clears the cached unsupported entry immediately.
  const prevSaved = [{ profileID: "pi-burj", savedState: "coordinated", federationReachability: "offline" }];
  const nextSaved = [{ profileID: "pi-burj", savedState: "coordinated", federationReachability: "reachable" }];
  const cleared = clearReconnectedUnsupportedPeers(unsupported, prevSaved, nextSaved);
  expect(cleared.cleared).toEqual(["pi-burj"]);
  // One that goes offline is not asked again: it would only add a read error.
  const gone = clearReconnectedUnsupportedPeers(unsupported, nextSaved, prevSaved);
  expect(gone.cleared).toEqual([]);
  expect(gone.map.has("pi-burj")).toBe(true);
  expect(selectRefreshMachines(all, cleared.map, t0 + 1_000).map(m => m.alias)).toEqual(["", "pi", "pi-burj"]);

  // Once the upgraded peer succeeds, it is removed from unsupportedPeers.
  const upgraded = updateUnsupportedPeers(unsupported, [
    { machine: burj, guests: false, pages: 1, page: page([entry({ id: "u1" })]) },
  ], scope, t0 + 60_000);
  expect(upgraded.has("pi-burj")).toBe(false);

  // Explicit popover open (`includeUnsupported: true`) always re-probes unsupported peers (#1290).
  expect(selectRefreshMachines(all, unsupported, t0 + 30_000, undefined, true).map(m => m.alias)).toEqual(["", "pi", "pi-burj"]);

  // Live PeerSummary.reachability change (boardChanged -> Desk.peers()) clears unsupportedPeers,
  // and a stale missingFeature from a pass started BEFORE that clear cannot re-poison it (#1290).
  const peerCleared = clearReconnectedPeers(
    unsupported,
    [{ alias: "pi-burj", reachability: "unreachable" }],
    [{ alias: "pi-burj", reachability: "reachable" }],
  );
  expect(peerCleared.cleared).toEqual(["pi-burj"]);
  expect(peerCleared.map.has("pi-burj")).toBe(false);
  const clearedSeq = new Map([["pi-burj", 10]]);
  const afterStalePass = updateUnsupportedPeers(
    peerCleared.map,
    [{ machine: burj, guests: false, pages: 0, page: page([], { missingFeature: true }) }],
    scope,
    t0 + 40_000,
    9, // started BEFORE clear seq 10
    clearedSeq,
  );
  expect(afterStalePass.has("pi-burj")).toBe(false);
  // A fresh pass started AFTER seq 10 CAN re-record missingFeature if the peer is still old.
  const afterFreshPass = updateUnsupportedPeers(
    afterStalePass,
    [{ machine: burj, guests: false, pages: 0, page: page([], { missingFeature: true }) }],
    scope,
    t0 + 45_000,
    11,
    clearedSeq,
  );
  expect(afterFreshPass.has("pi-burj")).toBe(true);

  // A federated machine with no agents on the board is absent from PeerSummary[]; unrelated peer
  // list changes must NOT drop its unsupported cache entry (#1309).
  const idleCleared = clearReconnectedPeers(
    afterFreshPass,
    [{ alias: "other", reachability: "reachable" }],
    [{ alias: "other", reachability: "degraded" }],
  );
  expect(idleCleared.cleared).toEqual([]);
  expect(idleCleared.map.has("pi-burj")).toBe(true);

  // Parity with herdrup#1451: peer upgrades and reconnects while its VERY FIRST probe
  // (started=1) is still in flight and `unsupportedPeers` is still empty. `clearReconnectedPeers`
  // still reports it so `readPeers` stamps `unsupportedClearedSeq`, preventing the stale first
  // probe's `missingFeature` from poisoning it.
  const firstReconnect = clearReconnectedPeers(
    new Map(),
    [{ alias: "pi-burj", reachability: "unreachable" }],
    [{ alias: "pi-burj", reachability: "reachable" }],
  );
  expect(firstReconnect.cleared).toEqual(["pi-burj"]);
  const firstClearedSeq = new Map([["pi-burj", 2]]);
  const afterStaleFirst = updateUnsupportedPeers(
    firstReconnect.map,
    [{ machine: burj, guests: false, pages: 0, page: page([], { missingFeature: true }) }],
    scope,
    t0 + 10_000,
    1,
    firstClearedSeq,
  );
  expect(afterStaleFirst.has("pi-burj")).toBe(false);

  // Same first-probe fence for a saved machine with no agents on the board (absent from
  // Desk.peers()): machineStatusChanged transitions federationReachability to "reachable" while
  // unsupportedPeers is still empty (#1325).
  const firstSavedReconnect = clearReconnectedUnsupportedPeers(
    new Map(),
    [{ profileID: "pi-burj", savedState: "coordinated", federationReachability: "unreachable" }],
    [{ profileID: "pi-burj", savedState: "coordinated", federationReachability: "reachable" }],
  );
  expect(firstSavedReconnect.cleared).toEqual(["pi-burj"]);
  const afterStaleSavedFirst = updateUnsupportedPeers(
    firstSavedReconnect.map,
    [{ machine: burj, guests: false, pages: 0, page: page([], { missingFeature: true }) }],
    scope,
    t0 + 10_000,
    1,
    new Map([["pi-burj", 2]]),
  );
  expect(afterStaleSavedFirst.has("pi-burj")).toBe(false);

  // Unchanged or non-reachable saved-machine updates when uncached do not report a clear, and
  // removed saved machines are pruned from unsupportedPeers without triggering a refresh.
  expect(
    clearReconnectedUnsupportedPeers(
      new Map(),
      [{ profileID: "pi-burj", savedState: "coordinated", federationReachability: "reachable" }],
      [{ profileID: "pi-burj", savedState: "coordinated", federationReachability: "reachable" }],
    ).cleared,
  ).toEqual([]);
  expect(
    clearReconnectedUnsupportedPeers(
      new Map(),
      [{ profileID: "pi-burj", savedState: "coordinated", federationReachability: "reachable" }],
      [{ profileID: "pi-burj", savedState: "coordinated", federationReachability: "unreachable" }],
    ).cleared,
  ).toEqual([]);
  const removedSaved = clearReconnectedUnsupportedPeers(
    unsupported,
    [{ profileID: "pi-burj", savedState: "coordinated", federationReachability: "unreachable" }],
    [],
  );
  expect(removedSaved.cleared).toEqual([]);
  expect(removedSaved.map.has("pi-burj")).toBe(false);
});

test("partial local refresh preserves remote batches, pending marks, and remote error banners", () => {
  const all = [local, pi];
  const previous = new Map<string, PromptLogBatch>([
    ["", batch(local, [entry({ id: "l1", state: "working" })])],
    ["pi", batch(pi, [entry({ id: "r1", state: "replied" })])],
  ]);
  const prevFailures = new Map<string, PromptLogFailure>([
    ["pi", { alias: "pi", label: "Pi", error: "offline" }],
  ]);

  // Only local "" is queried on prompt_log.changed; remote "pi" keeps its batch, acked mark, and error.
  const reads = [{ machine: local, guests: false, pages: 1, page: page([entry({ id: "l2", state: "replied" })], { unread: 1 }) }];
  const merged = mergeReads(previous, reads, scope, all);
  expect([...merged.batches.keys()].sort()).toEqual(["", "pi"]);
  expect(merged.batches.get("")!.entries.map(e => e.id)).toEqual(["l2"]);
  expect(merged.batches.get("pi")!.entries.map(e => e.id)).toEqual(["r1"]);
  expect(merged.fresh.has("")).toBe(true);
  expect(merged.fresh.has("pi")).toBe(false);

  const settled = settleMarks([{ alias: "pi", ids: ["r1"], all: false, acked: 1 }], merged, 2);
  expect(settled).toHaveLength(1);

  const failures = mergeFailures(prevFailures, reads, scope, all);
  expect([...failures.values()]).toEqual([{ alias: "pi", label: "Pi", error: "offline" }]);

  // If "pi" is removed from active machines, both its batch and its error are dropped.
  const pruned = mergeReads(previous, reads, scope, [local]);
  expect([...pruned.batches.keys()]).toEqual([""]);
  expect(mergeFailures(prevFailures, reads, scope, [local]).size).toBe(0);
});

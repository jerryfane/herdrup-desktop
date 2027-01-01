// The Gram screen's decisions (src/gramModel.ts), against herdrup 9876878's GramView.swift,
// GramCards.swift, ComposerView.swift and HerdrKit ConversationColumnWidth.
import { describe, expect, test } from "bun:test";
import { draftAddress, type GramAgent } from "../src/gramMention";
import * as m from "../src/gramModel";

const H = 3_600_000;
const t0 = Date.UTC(2026, 9, 29, 9, 0);
const utcDay = (a: Date, b: Date) => a.toISOString().slice(0, 10) === b.toISOString().slice(0, 10);
const agent = (id: string, from: string, at: number) => ({ id, fromAgent: true, from, createdUnixMs: at });
const mine = (id: string, to: string | undefined, at: number) => ({ id, fromAgent: false, from: "owner", to, createdUnixMs: at });

describe("feedEntries", () => {
  test("separators go above the first row and on a new day; more than an hour only breaks the group", () => {
    const rows = [agent("a", "v", t0), agent("b", "v", t0 + H), agent("c", "v", t0 + 2 * H + 1000), agent("d", "v", t0 + 15 * H)];
    const e = m.feedEntries(rows, null, utcDay);
    expect(e.map((x) => x.separator !== null)).toEqual([true, false, false, true]);
    expect(e.map((x) => [x.startsGroup, x.endsGroup])).toEqual([[true, false], [false, true], [true, true], [true, true]]);
    expect(m.rowGaps(2, e[2]!).row).toBe(10);
  });

  test("groups are one side and one sender (theirs) or recipient (yours); markers break them", () => {
    const rows = [agent("a", "v", t0), agent("b", "v", t0 + 1), agent("c", "w", t0 + 2), mine("d", "v", t0 + 3), mine("e", "v", t0 + 4), mine("f", undefined, t0 + 5)];
    const e = m.feedEntries(rows, { messageID: "b", count: 2 }, utcDay);
    expect(e.map((x) => [x.startsGroup, x.endsGroup])).toEqual([
      [true, true], // the rule above b breaks the a-b group
      [true, true],
      [true, true],
      [true, false],
      [false, true],
      [true, true],
    ]);
    expect(e[1]!.unreadCount).toBe(2);
    expect(e[0]!.unreadCount).toBeNull();
  });

  test("row gaps: 0 at the top, 2 inside a group, 10 between and after a marker", () => {
    const e = m.feedEntries([agent("a", "v", t0), agent("b", "v", t0 + 1), agent("c", "w", t0 + 2)], null, utcDay);
    expect(e.map((x, i) => m.rowGaps(i, x))).toEqual([
      { separator: 0, rule: 12, row: 10 },
      { separator: 16, rule: 12, row: 2 },
      { separator: 16, rule: 12, row: 10 },
    ]);
    expect(m.rowGaps(0, { ...e[1]!, separator: null })).toEqual({ separator: 0, rule: 0, row: 0 });
  });
});

describe("unread rule and window", () => {
  test("the rule sits on the oldest unread, counting every unread held", () => {
    const msgs = [{ ...agent("n", "v", 3), unread: true }, { ...agent("o", "v", 2), unread: false }, { ...agent("p", "v", 1), unread: true }];
    expect(m.captureUnreadRule(msgs)).toEqual({ messageID: "p", count: 2 });
    expect(m.captureUnreadRule([{ ...agent("x", "v", 1), unread: false }])).toBeNull();
  });

  test("the window is the newest N, oldest first", () => {
    expect(m.drawnWindow(["c", "b", "a"], 2)).toEqual(["b", "c"]);
  });

  test("the sentinel shows with hidden older rows or more on herdr", () => {
    expect(m.showsSentinel(81, 80, false)).toBe(true);
    expect(m.showsSentinel(80, 80, false)).toBe(false);
    expect(m.showsSentinel(10, 80, true)).toBe(true);
  });
});

describe("search", () => {
  const msgs = [
    { text: "deploy", from: "a/vetrina", senderName: "Mac/vetrina", to: undefined },
    { text: "x", from: "owner", senderName: "You", to: "clientloop" },
    { text: "y", from: "llm", senderName: "llm", file: { name: "Bench.csv" } },
    { text: "z", from: "llm", senderName: "llm", expiredFile: { name: "logs.tar" } },
  ];
  test("matches text, sender, recipient and file name, ignoring case", () => {
    expect(m.filterMessages(msgs, "DEPLOY").length).toBe(1);
    expect(m.filterMessages(msgs, "mac/").length).toBe(1);
    expect(m.filterMessages(msgs, "clientloop").length).toBe(1);
    expect(m.filterMessages(msgs, "bench").length).toBe(1);
    expect(m.filterMessages(msgs, "logs").length).toBe(1);
    expect(m.filterMessages(msgs, "").length).toBe(4);
  });
  test("saved copies match sender, text and file name", () => {
    expect(m.filterSaved([{ text: "a", from: "vetrina", file: { name: "k.png" } }], "K.PNG").length).toBe(1);
  });
});

describe("states", () => {
  const base = { phase: "loaded", messageCount: 3, visibleCount: 3, search: "", showsSetupCard: false, hasMore: false };
  test("without a search the feed shows, whatever the visible count says", () => {
    expect(m.inboxView({ phase: "loaded", messageCount: 3, visibleCount: 0, search: "", showsSetupCard: false, hasMore: false }).kind).toBe("feed");
  });
  test("loading, unavailable, empty, no matches, feed", () => {
    expect(m.inboxView({ ...base, phase: "loading" }).kind).toBe("loading");
    expect(m.inboxView({ ...base, phase: "unavailable", unavailable: "x" })).toEqual({ kind: "unavailable", text: "x" });
    expect(m.inboxView({ ...base, messageCount: 0, visibleCount: 0 }).kind).toBe("empty");
    expect(m.inboxView({ ...base, messageCount: 0, visibleCount: 0, showsSetupCard: true }).kind).toBe("feed");
    expect(m.inboxView({ ...base, search: "q", visibleCount: 0, hasMore: true })).toEqual({ kind: "noMatches", hasOlder: true, loadedCount: 3 });
    expect(m.inboxView(base).kind).toBe("feed");
  });
  test("saved: empty, no matches, feed", () => {
    expect([m.savedView(0, 0), m.savedView(2, 0), m.savedView(2, 1)]).toEqual(["empty", "noMatches", "feed"]);
  });
  test("the setup card hides once an agent wrote or it was dismissed", () => {
    expect(m.showsSetupCard(false, [{ fromAgent: false }])).toBe(true);
    expect(m.showsSetupCard(false, [{ fromAgent: true }])).toBe(false);
    expect(m.showsSetupCard(true, [])).toBe(false);
  });
  test("sentinel and no-matches wording", () => {
    const s = { pageError: null, searching: false, searchingOlder: false, searchedWithoutMatch: null };
    expect(m.sentinelLine(s).text).toBe("Loading older messages…");
    expect(m.sentinelLine({ ...s, pageError: "Couldn't load older messages." })).toEqual({ text: "Couldn't load older messages. Tap to retry.", icon: "retry", tappable: true });
    expect(m.sentinelLine({ ...s, searching: true }).text).toBe("Tap or scroll up to search older messages");
    expect(m.sentinelLine({ ...s, searching: true, searchedWithoutMatch: 120 }).text).toBe("No older matches in 120 messages. Tap or scroll up to search further");
    expect(m.sentinelLine({ ...s, searching: true, searchingOlder: true }).text).toBe("Searching older messages…");
    expect(m.noMatchesText(true, 40, "q", null).body).toBe("Nothing in the 40 most recent messages matches “q”.");
    expect(m.noMatchesText(false, 40, "q", null)).toEqual({ title: "No matches", body: "Nothing in this list matches “q”.", offersOlder: false });
  });
});

describe("cards", () => {
  test("an image card takes the picture's shape, clamped to 3:4 … 4:1, within 440 x 236", () => {
    expect(m.imageBox(null)).toEqual({ width: 440, height: 236 });
    expect(m.imageBox({ width: 1000, height: 100 })).toEqual({ width: 440, height: 110 });
    expect(m.imageBox({ width: 100, height: 1000 })).toEqual({ width: 177, height: 236 });
  });
  test("the tail goes only on a group's last text part with no card", () => {
    const s = { endsGroup: true, hasText: true, hasCard: false, hasImage: false };
    expect(m.showsTail(s)).toBe(true);
    expect(m.showsTail({ ...s, endsGroup: false })).toBe(false);
    expect(m.showsTail({ ...s, hasCard: true })).toBe(false);
    expect(m.showsTail({ ...s, hasImage: true })).toBe(false);
  });
  test("the context menu in herdrup's order", () => {
    expect(m.menuItems({ hasFile: true, hasText: true, saved: false, savedCopy: false })).toEqual(["Save to Files", "Copy", "Save", "Delete"]);
    expect(m.menuItems({ hasFile: false, hasText: true, saved: true, savedCopy: false })).toEqual(["Copy", "Unsave", "Delete"]);
    expect(m.menuItems({ hasFile: true, hasText: false, saved: true, savedCopy: true })).toEqual(["Save to Files"]);
  });
  test("document label, file kind and middle truncation", () => {
    expect(m.documentLabel("a.markdown")).toBe("MARK");
    expect(m.documentLabel("Makefile")).toBe("");
    expect(m.fileKind("bench.CSV", "text/csv")).toBe("comma-separated values");
    expect(m.fileKind("x.unknown", "image/x")).toBe("Image");
    expect(m.middleTruncate("abcdefghij", 6, (s) => s.length)).toBe("abc…ij");
    expect(m.middleTruncate("abc", 6, (s) => s.length)).toBe("abc");
  });
});

describe("avatars and the sidebar", () => {
  test("the header cluster: newest 38 pt in the middle, the next two 26 pt either side", () => {
    expect(m.clusterPlaces(["a/v", "v", "w", "x", "y"])).toEqual([
      { name: "w", size: 26, x: 0, y: 16 },
      { name: "x", size: 26, x: 52, y: 16 },
      { name: "a/v", size: 38, x: 20, y: 2 },
    ]);
  });
  test("the Gram row's two most recent distinct agents", () => {
    expect(m.recentAgentSenders([{ fromAgent: false, name: "o" }, { fromAgent: true, name: "v" }, { fromAgent: true, name: "v" }, { fromAgent: true, name: "w" }, { fromAgent: true, name: "z" }])).toEqual(["v", "w"]);
  });
});

describe("composer", () => {
  const agents: GramAgent[] = [
    { from: "vetrina", name: "vetrina", machine: "hz" },
    { from: "a/vet", name: "vet", machine: "Mac" },
    { from: "b/ovet", name: "ovet", machine: null },
  ];
  test("@ matches: names starting with the query, then containing it", () => {
    expect(m.mentionMatches(agents, "VET").map((a) => a.name)).toEqual(["vetrina", "vet", "ovet"]);
    expect(m.mentionMatches(agents, "o").map((a) => a.name)).toEqual(["ovet"]);
    expect(m.mentionMatches(agents, "").length).toBe(3);
  });
  test("a shared name carries its machine in the title", () => {
    expect(m.agentTitle(agents[0]!, new Set(["vetrina"]))).toEqual({ title: "vetrina · hz", machineLine: null });
    expect(m.agentTitle(agents[2]!, new Set(["ovet"])).title).toBe("ovet · this device");
    expect(m.agentTitle(agents[1]!, new Set())).toEqual({ title: "vet", machineLine: "Mac" });
  });
  test("Send: routed, something to say, nothing in flight", () => {
    const ok = draftAddress("@vetrina hi", agents, null);
    expect(m.canSend(ok, 0, false, false)).toBe(true);
    expect(m.canSend(ok, 0, true, false)).toBe(false);
    expect(m.canSend(ok, 0, false, true)).toBe(false);
    expect(m.canSend(draftAddress("@nobody hi", agents, null), 1, false, false)).toBe(false);
    expect(m.canSend(draftAddress("@vetrina", agents, null), 0, false, false)).toBe(false);
    expect(m.canSend(draftAddress("@vetrina", agents, null), 1, false, false)).toBe(true);
  });
  test("the sheet's checkmark and the hint", () => {
    const a = draftAddress("@vet hi", agents, null);
    const dest = m.effectiveDestination(a, null, null);
    expect(m.isDestinationSelected(dest, agents[1]!)).toBe(true);
    expect(m.isDestinationSelected(dest, agents[0]!)).toBe(false);
    expect(m.isDestinationSelected(m.effectiveDestination(draftAddress("hi", agents, null), null, null), null)).toBe(true);
    expect(m.shownHint("x", true)).toBeNull();
    expect(m.shownHint("x", false)).toBe("x");
  });
  test("chips: glyph, ring and the latest upload event", () => {
    expect(m.chipGlyph({ state: "uploaded", failed: false, isImage: true })).toBe("check");
    expect(m.chipGlyph({ state: "uploadFailed", failed: true, isImage: false })).toBe("alert");
    expect(m.chipGlyph({ state: "ready", failed: false, isImage: true })).toBe("photo");
    expect(m.chipRing({ determinate: true, indeterminate: false, fraction: 0.4 })).toBe(0.4);
    expect(m.chipRing({ determinate: false, indeterminate: true, fraction: 0 })).toBe("spin");
    expect(m.chipRing({ determinate: false, indeterminate: false, fraction: 0 })).toBeNull();
    const chip = { path: "/f", state: "uploading", fraction: 0.1, label: "10%" };
    expect(m.mergeChip(chip, { path: "/f", state: "uploading", fraction: 0.5, label: "50%" }).label).toBe("50%");
    expect(m.mergeChip(chip, { path: "/f", state: "uploaded", fraction: 1, label: "Ready" })).toBe(chip);
  });
  test("the field leaves its row once a file is attached or the text wraps, with hysteresis", () => {
    const lines = (w: number) => (w < 100 ? 2 : 1);
    expect(m.composerExpanded(true, lines, 500, false)).toBe(true);
    expect(m.composerExpanded(false, lines, 99, false)).toBe(true);
    expect(m.composerExpanded(false, lines, 110, false)).toBe(false);
    expect(m.composerExpanded(false, lines, 110, true)).toBe(true);
  });
  test("a pick keeps the caret's distance from the end", () => {
    expect(m.caretAfter("hi @ve x", 6, "hi @vetrina  x")).toBe(12);
  });
});

describe("column width", () => {
  test("displayed, dragged with snaps, stored and read out", () => {
    expect(m.displayedWidth(Number.NaN, 2000)).toBe(1000);
    expect(m.displayedWidth(300, 2000)).toBe(560);
    expect(m.displayedWidth(1000, 800)).toBe(800);
    expect(m.draggedWidth(700, 4, "trailing", 2000)).toBe(720);
    expect(m.draggedWidth(700, 4, "leading", 2000)).toBe(692);
    expect(m.draggedWidth(600, -100, "trailing", 2000)).toBe(560);
    expect(m.storedWidth(1500, 1500)).toBe(100_000);
    expect(m.widthReadout(720, 2000)).toBe("720 pt · Readable");
    expect(m.widthReadout(800, 2000)).toBe("800 pt");
  });
  // herdrup #658: a conversation narrower than 560 (a window 701-880 px wide beside the
  // sidebar) snapped every drag back to the whole width. It can now be narrowed by 200.
  test("a narrow conversation can still be narrowed by 200", () => {
    expect(m.minimumWidth(1400)).toBe(560);
    expect(m.minimumWidth(760)).toBe(560);
    expect(m.minimumWidth(700)).toBe(500);
    expect(m.minimumWidth(547)).toBe(347);
    expect(m.draggedWidth(547, -60, "trailing", 547)).toBe(427);
    expect(m.draggedWidth(547, 60, "leading", 547)).toBe(427);
    expect(m.draggedWidth(547, -400, "trailing", 547)).toBe(347);
    expect(m.draggedWidth(347, 400, "trailing", 547)).toBe(547);
    expect(m.displayedWidth(450, 650)).toBe(450);
    expect(m.displayedWidth(450, 1200)).toBe(560);
    expect(m.displayedWidth(300, 650)).toBe(450);
  });
  test("under 520 the conversation shows whole, without handles, and keeps the stored width", () => {
    expect(m.isResizable(520)).toBe(true);
    expect(m.isResizable(519)).toBe(false);
    const stored = m.storedWidth(m.draggedWidth(547, -100, "trailing", 547), 547);
    expect(stored).toBe(347);
    expect(m.displayedWidth(stored, 349)).toBe(349);
    expect(m.displayedWidth(stored, 519)).toBe(519);
    expect(m.displayedWidth(stored, 547)).toBe(347);
    expect(m.displayedWidth(stored, 1400)).toBe(560);
  });
});

// #227 review: in the guest's one Gram two shared agents with the same name are two senders: a run
// breaks where the message's source (its shared agent) changes, so each keeps its sender line.
test("same-named agents of two sources start their own groups", () => {
  const msg = (id: string, ms: number, source?: string) => ({ id, fromAgent: true, from: "enyo-ui", createdUnixMs: ms, source });
  const entries = m.feedEntries([msg("a", 1000, "g1"), msg("b", 1001, "g2"), msg("c", 1002, "g2")], null, () => true);
  expect(entries.map(e => [e.startsGroup, e.endsGroup])).toEqual([[true, true], [true, false], [false, true]]);
  expect(m.sameRun(msg("a", 1), msg("b", 2))).toBe(true);
});

describe("auto-read scheduler, geometric visibility, and open target", () => {
  test("GramMarkReadScheduler deduplicates in-flight calls and backs off exponentially up to maxMs", () => {
    const s = new m.GramMarkReadScheduler(4_000, 60_000);
    // In-flight deduplication.
    const t1 = s.begin("m1", 1_000);
    expect(t1).not.toBeNull();
    expect(s.begin("m1", 1_000)).toBeNull();

    // First failure -> 4s cooldown (retryAt = 5_000).
    s.finish("m1", t1!, false, 1_000);
    expect(s.begin("m1", 4_999)).toBeNull();
    const t2 = s.begin("m1", 5_000);
    expect(t2).not.toBeNull();

    // Consecutive failures double: 8s, 16s, 32s, 60s (capped).
    s.finish("m1", t2!, false, 5_000); // retryAt = 13_000
    expect(s.begin("m1", 12_999)).toBeNull();
    const t3 = s.begin("m1", 13_000)!;
    s.finish("m1", t3, false, 13_000); // retryAt = 29_000
    expect(s.begin("m1", 28_999)).toBeNull();
    const t4 = s.begin("m1", 29_000)!;
    s.finish("m1", t4, false, 29_000); // retryAt = 61_000
    expect(s.begin("m1", 60_999)).toBeNull();
    const t5 = s.begin("m1", 61_000)!;
    s.finish("m1", t5, false, 61_000); // retryAt = 121_000 (capped at 60s)
    expect(s.begin("m1", 120_999)).toBeNull();
    const t6 = s.begin("m1", 121_000)!;
    expect(t6).not.toBeNull();

    // Success clears backoff immediately.
    s.finish("m1", t6, true, 121_000);
    const t7 = s.begin("m1", 121_000);
    expect(t7).not.toBeNull();
    s.finish("m1", t7!, true, 121_000);
  });

  test("GramMarkReadScheduler prune, clearBackoff, and reset isolate stale completions", () => {
    const s = new m.GramMarkReadScheduler(4_000, 60_000);
    const a = s.begin("a", 0)!;
    s.finish("a", a, false, 0);
    const b = s.begin("b", 0)!;
    // clearBackoff unlocks failed `a` without unlocking in-flight `b`.
    s.clearBackoff();
    expect(s.begin("b", 100)).toBeNull();
    const a2 = s.begin("a", 100)!;
    expect(a2).not.toBeNull();
    s.finish("a", a2, false, 100);
    // prune drops backoff once no longer unread.
    s.prune(new Set(["other"]));
    expect(s.begin("a", 200)).not.toBeNull();

    // reset invalidates stale in-flight completion `b`.
    s.reset();
    const bNew = s.begin("b", 300)!;
    expect(bNew).not.toBeNull();
    // Stale failure from pre-reset `b` must neither clear `bNew` nor add backoff.
    s.finish("b", b, false, 300);
    expect(s.begin("b", 300)).toBeNull();
    s.finish("b", bNew, true, 350);
    expect(s.begin("b", 350)).not.toBeNull();
  });

  test("isRectVisible checks intersection below header and rejects hidden/empty boxes", () => {
    const vp: m.Rect = { top: 0, bottom: 400, left: 0, right: 600 };
    const box = (top: number, bottom: number, left = 10, right = 500): m.Rect => ({ top, bottom, left, right });
    expect(m.isRectVisible(box(90, 190), vp, 80)).toBe(true);
    expect(m.isRectVisible(box(50, 81), vp, 80)).toBe(true);
    expect(m.isRectVisible(box(0, 80), vp, 80)).toBe(false); // completely behind header
    expect(m.isRectVisible(box(400, 500), vp, 80)).toBe(false); // below viewport
    expect(m.isRectVisible(box(399, 450), vp, 80)).toBe(true);
    expect(m.isRectVisible({ top: 0, bottom: 0, left: 0, right: 0 }, { top: 0, bottom: 0, left: 0, right: 0 }, 0)).toBe(false); // hidden 0x0
    expect(m.isRectVisible(box(100, 100), vp, 80)).toBe(false); // zero-height row
    expect(m.isRectVisible(box(100, 200), { top: 0, bottom: 80, left: 0, right: 600 }, 80)).toBe(false); // zero visible band
    expect(m.isRectVisible(box(100, 200), { top: 0, bottom: 400, left: 0, right: 0 }, 80)).toBe(false); // zero-width viewport
    expect(m.isRectVisible(box(100, 200, 0, 0), vp, 80)).toBe(false); // zero-width row
    expect(m.isRectVisible(box(100, 200, 600, 800), vp, 80)).toBe(false); // zero-width edge contact
    expect(m.isRectVisible(box(100, 200, 10, 500), vp, 80)).toBe(true);
  });

  test("openScrollTarget, renderLimitForTarget, and openScrollTop", () => {
    const msgs = [
      { ...agent("m3", "v", 3), unread: true },
      { ...agent("m2", "v", 2), unread: true },
      { ...agent("m1", "v", 1), unread: false },
    ];
    expect(m.openScrollTarget(msgs, "")).toBe("m2");
    expect(m.openScrollTarget(msgs, "query")).toBeNull();
    expect(m.openScrollTarget(msgs.map((x) => ({ ...x, unread: false })), "")).toBeNull();

    const many = Array.from({ length: 100 }, (_, i) => ({ id: `n${i}` }));
    expect(m.renderLimitForTarget(many, 80, "n5")).toBe(80);
    expect(m.renderLimitForTarget(many, 80, "n85")).toBe(86);
    expect(m.renderLimitForTarget(many, 90, "n85")).toBe(90);
    expect(m.renderLimitForTarget(many, 80, null)).toBe(80);

    // Overflowing tail lands just below header + topMargin.
    expect(m.openScrollTop({ scrollTop: 0, scrollHeight: 1200, clientHeight: 400, viewportTop: 0, headerHeight: 80, targetTop: 400, topMargin: 12 })).toBe(308);
    // Zero topMargin places target directly below header.
    expect(m.openScrollTop({ scrollTop: 0, scrollHeight: 1200, clientHeight: 400, viewportTop: 0, headerHeight: 80, targetTop: 400, topMargin: 0 })).toBe(320);
    // Short remaining tail clamps cleanly to maxScrollTop (bottom).
    expect(m.openScrollTop({ scrollTop: 0, scrollHeight: 1200, clientHeight: 400, viewportTop: 0, headerHeight: 80, targetTop: 1050, topMargin: 12 })).toBe(800);
    // Short feed fitting inside viewport clamps to 0.
    expect(m.openScrollTop({ scrollTop: 0, scrollHeight: 300, clientHeight: 400, viewportTop: 0, headerHeight: 80, targetTop: 150, topMargin: 12 })).toBe(0);
  });

  test("isFeedScrollKey distinguishes feed scroll keys from native interactive descendants and editable elements", () => {
    const scroller = { tagName: "DIV", parentElement: null };
    const row = { tagName: "DIV", parentElement: scroller };
    const button = { tagName: "BUTTON", parentElement: row };
    const buttonIcon = { tagName: "SPAN", parentElement: button };
    const input = { tagName: "INPUT", parentElement: row };
    const editable = { tagName: "DIV", parentElement: row, getAttribute: (a: string) => (a === "contenteditable" ? "true" : null) };
    const inertAriaDiv = { tagName: "DIV", parentElement: row, getAttribute: (a: string) => (a === "role" ? "button" : null) };

    // Space on native buttons / nested spans / inputs / contenteditable does NOT scroll the feed.
    expect(m.isFeedScrollKey({ key: " ", target: button }, scroller)).toBe(false);
    expect(m.isFeedScrollKey({ key: " ", target: buttonIcon }, scroller)).toBe(false);
    expect(m.isFeedScrollKey({ key: " ", target: input }, scroller)).toBe(false);
    expect(m.isFeedScrollKey({ key: " ", target: editable }, scroller)).toBe(false);

    // Arrow/Page keys inside native text inputs/contenteditable do NOT scroll the feed.
    expect(m.isFeedScrollKey({ key: "ArrowDown", target: input }, scroller)).toBe(false);
    expect(m.isFeedScrollKey({ key: "PageUp", target: editable }, scroller)).toBe(false);

    // Space or Arrow/Page keys on the scroller, plain rows, or inert ARIA divs (unless defaultPrevented) DO scroll.
    expect(m.isFeedScrollKey({ key: " ", target: scroller }, scroller)).toBe(true);
    expect(m.isFeedScrollKey({ key: " ", target: row }, scroller)).toBe(true);
    expect(m.isFeedScrollKey({ key: " ", target: inertAriaDiv }, scroller)).toBe(true);
    expect(m.isFeedScrollKey({ key: " ", target: inertAriaDiv, defaultPrevented: true }, scroller)).toBe(false);
    expect(m.isFeedScrollKey({ key: "ArrowUp", target: row }, scroller)).toBe(true);
    expect(m.isFeedScrollKey({ key: "PageDown", target: button }, scroller)).toBe(true);

    // Modified, defaultPrevented, or non-scroll keys never cancel opening.
    expect(m.isFeedScrollKey({ key: " ", target: row, defaultPrevented: true }, scroller)).toBe(false);
    expect(m.isFeedScrollKey({ key: "ArrowUp", target: row, metaKey: true }, scroller)).toBe(false);
    expect(m.isFeedScrollKey({ key: "Enter", target: row }, scroller)).toBe(false);
  });

  test("GramOpeningTracker waits for fresh headSeq per lane, captures unmerged floor-hidden unread IDs, isolates settled live arrivals, and supports visit baseline + passive mode", () => {
    const t = new m.GramOpeningTracker();
    // 1. Cached zero open -> fresh head.
    t.arm(new Map([["", 5]]));
    expect(t.evaluate([{ id: "", phase: "loaded", headSeq: 5, unreadIDs: [] }], [])).toEqual({
      landTargetID: null,
      unreadRule: null,
      settled: false,
      settledLiveIDs: new Set(),
    });
    expect(t.isActive()).toBe(true);
    expect(
      t.evaluate(
        [{ id: "", phase: "loaded", headSeq: 6, unreadIDs: ["m1"] }],
        [{ id: "m1", createdUnixMs: 100, unread: true }],
      ),
    ).toEqual({
      landTargetID: "m1",
      unreadRule: { messageID: "m1", count: 1 },
      settled: true,
      settledLiveIDs: new Set(),
    });
    expect(t.isActive()).toBe(false);

    // 2. Staggered two-grant open: Grant A settles first, auto-read marks a1 read (forward shift ignored AND a1 kept),
    //    live message a3 arrives on settled g1 (reported in settledLiveIDs without inflating divider),
    //    then Grant B arrives with older b1 (re-lands and keeps combined opening count 3, excluding live a3).
    t.arm(new Map([["g1", 2], ["g2", 3]]));
    const aOnly = [
      { id: "a2", createdUnixMs: 202, unread: true, source: "g1" },
      { id: "a1", createdUnixMs: 201, unread: true, source: "g1" },
    ];
    expect(
      t.evaluate(
        [
          { id: "g1", phase: "loaded", headSeq: 3, unreadIDs: ["a2", "a1"] },
          { id: "g2", phase: "loaded", headSeq: 3, unreadIDs: [] },
        ],
        aOnly,
      ),
    ).toEqual({ landTargetID: "a1", unreadRule: { messageID: "a1", count: 2 }, settled: false, settledLiveIDs: new Set() });
    expect(t.isActive()).toBe(true);

    const aAfterRead = [
      { id: "a2", createdUnixMs: 202, unread: true, source: "g1" },
      { id: "a1", createdUnixMs: 201, unread: false, source: "g1" },
    ];
    expect(
      t.evaluate(
        [
          { id: "g1", phase: "loaded", headSeq: 3, unreadIDs: ["a2"] },
          { id: "g2", phase: "loaded", headSeq: 3, unreadIDs: [] },
        ],
        aAfterRead,
      ),
    ).toEqual({ landTargetID: null, unreadRule: { messageID: "a1", count: 2 }, settled: false, settledLiveIDs: new Set() });

    const aWithLive = [
      { id: "a3", createdUnixMs: 300, unread: true, source: "g1" },
      ...aAfterRead,
    ];
    expect(
      t.evaluate(
        [
          { id: "g1", phase: "loaded", headSeq: 4, unreadIDs: ["a3", "a2"] },
          { id: "g2", phase: "loaded", headSeq: 3, unreadIDs: [] },
        ],
        aWithLive,
      ),
    ).toEqual({ landTargetID: null, unreadRule: { messageID: "a1", count: 2 }, settled: false, settledLiveIDs: new Set(["a3"]) });

    const both = [
      ...aWithLive,
      { id: "b1", createdUnixMs: 101, unread: true, source: "g2" },
    ];
    expect(
      t.evaluate(
        [
          { id: "g1", phase: "loaded", headSeq: 4, unreadIDs: ["a3", "a2"] },
          { id: "g2", phase: "loaded", headSeq: 4, unreadIDs: ["b1"] },
        ],
        both,
      ),
    ).toEqual({ landTargetID: "b1", unreadRule: { messageID: "b1", count: 3 }, settled: true, settledLiveIDs: new Set(["a3"]) });
    expect(t.isActive()).toBe(false);

    // 3. Floor-hidden opening rows on a settling grant stay opening unread when later revealed in visible.
    t.arm(new Map([["g1", 1], ["g2", 1]]));
    expect(
      t.evaluate(
        [
          { id: "g1", phase: "loaded", headSeq: 2, unreadIDs: ["a2", "a1"] },
          { id: "g2", phase: "loaded", headSeq: 1, unreadIDs: [] },
        ],
        // g1's rows hidden behind g2's paging floor on this evaluation!
        [{ id: "bRead", createdUnixMs: 500, unread: false, source: "g2" }],
      ),
    ).toEqual({ landTargetID: null, unreadRule: null, settled: false, settledLiveIDs: new Set() });
    // Now g2 settles and lowers the floor so a2, a1 appear in visible -> treated as opening unread, NOT live!
    expect(
      t.evaluate(
        [
          { id: "g1", phase: "loaded", headSeq: 2, unreadIDs: ["a2", "a1"] },
          { id: "g2", phase: "loaded", headSeq: 2, unreadIDs: [] },
        ],
        [
          { id: "bRead", createdUnixMs: 500, unread: false, source: "g2" },
          { id: "a2", createdUnixMs: 202, unread: true, source: "g1" },
          { id: "a1", createdUnixMs: 201, unread: true, source: "g1" },
        ],
      ),
    ).toEqual({ landTargetID: "a1", unreadRule: { messageID: "a1", count: 2 }, settled: true, settledLiveIDs: new Set() });

    // 4. Failed cached opening refresh advances headSeq -> settles immediately!
    t.arm(new Map([["g1", 2], ["g2", 5]]));
    expect(
      t.evaluate(
        [
          { id: "g1", phase: "loaded", headSeq: 3, unreadIDs: [] },
          { id: "g2", phase: "loaded", headSeq: 6, unreadIDs: [] },
        ],
        [],
      ),
    ).toEqual({ landTargetID: null, unreadRule: null, settled: true, settledLiveIDs: new Set() });
    expect(t.isActive()).toBe(false);

    // 5. Empty baseline settles loaded lanes with nonzero headSeq immediately while waiting on loading/idle.
    t.arm(new Map());
    expect(
      t.evaluate(
        [
          { id: "g1", phase: "loaded", headSeq: 4, unreadIDs: [] },
          { id: "g2", phase: "loading", headSeq: 0, unreadIDs: [] },
        ],
        [],
      ),
    ).toEqual({ landTargetID: null, unreadRule: null, settled: false, settledLiveIDs: new Set() });
    expect(
      t.evaluate(
        [
          { id: "g1", phase: "loaded", headSeq: 4, unreadIDs: [] },
          { id: "g2", phase: "unavailable", headSeq: 0, unreadIDs: [] },
        ],
        [],
      ),
    ).toEqual({ landTargetID: null, unreadRule: null, settled: true, settledLiveIDs: new Set() });
    expect(t.isActive()).toBe(false);
    expect(t.evaluate([{ id: "g1", phase: "loaded", headSeq: 5, unreadIDs: ["x"] }], [{ id: "x", createdUnixMs: 1, unread: true, source: "g1" }])).toEqual({
      landTargetID: null,
      unreadRule: undefined,
      settled: false,
      settledLiveIDs: new Set(),
    });
  });

  test("GramOpeningTracker keeps floor-hidden opening unread eligible when the older page lands after every head settled", () => {
    const t = new m.GramOpeningTracker();
    t.arm(new Map([["g1", 1], ["g2", 1]]));
    // Grant A's opening holds a3 (above Grant B's paging floor) and a2, a1 (below it).
    const aUnread = ["a3", "a2", "a1"];
    const bRow = { id: "b1", createdUnixMs: 400, unread: false, source: "g2" };
    const a3 = { id: "a3", createdUnixMs: 300, unread: true, source: "g1" };
    expect(
      t.evaluate(
        [
          { id: "g1", phase: "loaded", headSeq: 2, unreadIDs: aUnread },
          { id: "g2", phase: "loading", headSeq: 1, unreadIDs: [] },
        ],
        [bRow, a3],
      ),
    ).toEqual({ landTargetID: "a3", unreadRule: { messageID: "a3", count: 1 }, settled: false, settledLiveIDs: new Set() });
    // Grant B's unchanged head settles before the automatic older page returns.
    expect(
      t.evaluate(
        [
          { id: "g1", phase: "loaded", headSeq: 2, unreadIDs: aUnread },
          { id: "g2", phase: "loaded", headSeq: 2, unreadIDs: [] },
        ],
        [bRow, a3],
      ),
    ).toEqual({ landTargetID: null, unreadRule: { messageID: "a3", count: 1 }, settled: true, settledLiveIDs: new Set() });
    expect(t.isActive()).toBe(true);
    // The older page lowers the floor: the divider and the landing move to the oldest opening row.
    const revealed = [
      bRow,
      a3,
      { id: "a2", createdUnixMs: 200, unread: true, source: "g1" },
      { id: "a1", createdUnixMs: 100, unread: true, source: "g1" },
    ];
    const lanes: m.OpeningLane[] = [
      { id: "g1", phase: "loaded", headSeq: 2, unreadIDs: aUnread },
      { id: "g2", phase: "loaded", headSeq: 2, unreadIDs: [] },
    ];
    expect(t.evaluate(lanes, revealed)).toEqual({
      landTargetID: "a1",
      unreadRule: { messageID: "a1", count: 3 },
      settled: true,
      settledLiveIDs: new Set(),
    });
    expect(t.isActive()).toBe(false);

    // An explicit cancel still ends opening while rows are hidden.
    t.arm(new Map([["g1", 1]]));
    t.evaluate([{ id: "g1", phase: "loaded", headSeq: 2, unreadIDs: aUnread }], [a3]);
    expect(t.isActive()).toBe(true);
    t.cancel();
    expect(t.evaluate(lanes, revealed).unreadRule).toBeUndefined();
  });

  test("property/fuzz: 300 seeded GramOpeningTracker schedules preserve cancel, monotonic target, floor-hidden capture, per-lane settled live isolation, and settle invariants", () => {
    let seed = 0x51a7_2026;
    const nextInt = (max: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed % max;
    };

    for (let trial = 0; trial < 300; trial++) {
      const t = new m.GramOpeningTracker();
      const laneCount = 1 + nextInt(4);
      const useKnownBaseline = nextInt(2) === 1;
      const baseSeqs = Array.from({ length: laneCount }, () => nextInt(5));
      const initialPhases = baseSeqs.map(() => (nextInt(3) === 0 ? "loading" : "loaded"));
      const baseline = useKnownBaseline ? new Map(baseSeqs.map((seq, idx) => [`g${idx}`, seq])) : new Map<string, number>();
      t.arm(baseline);

      const curSeqs = [...baseSeqs];
      const phases = [...initialPhases];
      const allRows: { id: string; createdUnixMs: number; unread: boolean; source: string }[] = [];
      let floorTs = 0;
      const seenOpeningUnread = new Set<string>();
      const settledLanes = new Set<string>();
      let landedTimestamp: number | null = null;
      let cancelled = false;

      for (let step = 0; step < 12; step++) {
        const action = nextInt(7);
        const idx = nextInt(laneCount);
        if (action === 0 && !cancelled && step > 2) {
          t.cancel();
          cancelled = true;
        } else if (action === 1) {
          curSeqs[idx] = curSeqs[idx]! + 1;
          phases[idx] = "loaded";
          const added = 1 + nextInt(2);
          for (let k = 0; k < added; k++) {
            const ts = 100 + nextInt(500);
            allRows.push({ id: `g${idx}-s${step}-k${k}`, createdUnixMs: ts, unread: true, source: `g${idx}` });
          }
          allRows.sort((a, b) => b.createdUnixMs - a.createdUnixMs || a.id.localeCompare(b.id));
        } else if (action === 2 && allRows.length > 0) {
          const oldest = [...allRows].reverse().find((x) => x.unread);
          if (oldest) oldest.unread = false;
        } else if (action === 3) {
          phases[idx] = "unavailable";
        } else if (action === 4) {
          curSeqs[idx] = curSeqs[idx]! + 1;
          phases[idx] = "loaded";
        } else if (action === 5) {
          // Simulate paging floor raising or releasing.
          floorTs = nextInt(2) === 0 ? 0 : 200 + nextInt(300);
        }

        const lanes: m.OpeningLane[] = curSeqs.map((seq, i) => ({
          id: `g${i}`,
          phase: phases[i]!,
          headSeq: seq,
          unreadIDs: allRows.filter((r) => r.source === `g${i}` && r.unread).map((r) => r.id),
        }));
        const visible = allRows.filter((r) => r.createdUnixMs >= floorTs);
        const wasActive = t.isActive();
        const decision = t.evaluate(lanes, visible);

        if (cancelled || !wasActive) {
          expect(decision).toEqual({ landTargetID: null, unreadRule: undefined, settled: false, settledLiveIDs: new Set() });
          expect(t.isActive()).toBe(false);
          continue;
        }
        for (const l of lanes) {
          if (!settledLanes.has(l.id)) {
            for (const id of l.unreadIDs) seenOpeningUnread.add(id);
          }
        }
        const expectedLive = new Set<string>();
        for (const row of visible) {
          if (!seenOpeningUnread.has(row.id) && row.unread && settledLanes.has(row.source)) {
            expectedLive.add(row.id);
          }
        }
        const expectedOpening = visible.filter((row) => seenOpeningUnread.has(row.id));
        const expectedRule =
          expectedOpening.length > 0
            ? { messageID: expectedOpening[expectedOpening.length - 1]!.id, count: expectedOpening.length }
            : null;
        expect(decision.unreadRule).toEqual(expectedRule);
        expect(decision.settledLiveIDs).toEqual(expectedLive);

        if (decision.landTargetID !== null) {
          const msg = visible.find((x) => x.id === decision.landTargetID);
          expect(msg).toBeDefined();
          if (landedTimestamp !== null) {
            expect(msg!.createdUnixMs).toBeLessThanOrEqual(landedTimestamp);
          }
          landedTimestamp = msg!.createdUnixMs;
        }
        let anyStillPending = false;
        for (let i = 0; i < lanes.length; i++) {
          const l = lanes[i]!;
          const base = baseline.get(l.id);
          const pending =
            l.phase === "unavailable"
              ? false
              : l.phase === "loading" || l.phase === "idle"
                ? true
                : base !== undefined
                  ? l.headSeq <= base
                  : l.headSeq === 0;
          if (pending) anyStillPending = true;
          else settledLanes.add(l.id);
        }
        expect(decision.settled).toBe(!anyStillPending);
        if (!anyStillPending) {
          // Settled heads end opening unless a captured, still-unread opening row is floor-hidden.
          const hidesOpening = lanes.some((l) =>
            l.unreadIDs.some((id) => seenOpeningUnread.has(id) && !visible.some((v) => v.id === id)),
          );
          expect(t.isActive()).toBe(hidesOpening);
        }
      }
    }
  });
});

describe("gram reply & notification model", () => {
  test("menuItems gates Reply on canReply, non-savedCopy, and non-pending", () => {
    expect(m.menuItems({ hasFile: false, hasText: true, saved: false, savedCopy: false, canReply: true, pending: false })).toEqual([
      "Reply", "Copy", "Save", "Delete",
    ]);
    expect(m.menuItems({ hasFile: false, hasText: true, saved: false, savedCopy: false, canReply: false, pending: false })).toEqual([
      "Copy", "Save", "Delete",
    ]);
    expect(m.menuItems({ hasFile: false, hasText: true, saved: false, savedCopy: false, canReply: true, pending: true })).toEqual([
      "Copy", "Save", "Delete",
    ]);
    expect(m.menuItems({ hasFile: true, hasText: true, saved: true, savedCopy: true, canReply: true, pending: false })).toEqual([
      "Save to Files", "Copy",
    ]);
  });

  test("replyTargetFromMessage & replyBannerMeta handle live target, differing target badge, explicit @recipient override, neutral absent target, and truncation", () => {
    const sameTarget = m.replyTargetFromMessage({
      id: "m1", from: "vetrina", name: "vetrina", fromAgent: true, text: "line 1\n  line 2", replyTarget: "vetrina",
    });
    expect(m.replyBannerMeta(sameTarget)).toEqual({
      heading: "Replying to vetrina", targetBadge: null, snippet: "line 1 line 2",
    });

    const diffTarget = m.replyTargetFromMessage({
      id: "m2", from: "studio/docs", name: "docs", fromAgent: true, text: "check build", replyTarget: "mac-studio/docs",
    });
    expect(m.replyBannerMeta(diffTarget)).toEqual({
      heading: "Replying to studio/docs", targetBadge: "mac-studio/docs", snippet: "check build",
    });

    // Explicit @recipient in draft overrides the parent-derived target.
    expect(m.replyBannerMeta(diffTarget, "jarvis")).toEqual({
      heading: "Replying to studio/docs", targetBadge: "jarvis", snippet: "check build",
    });

    // Absent replyTarget uses neutral banner wording (never claims "offline / won't notify").
    const noPaneTarget = m.replyTargetFromMessage({
      id: "m3", from: "cron-script", name: "cron-script", fromAgent: true, text: "", file: { name: "report.pdf" },
    });
    expect(m.replyBannerMeta(noPaneTarget)).toEqual({
      heading: "Replying to cron-script", targetBadge: null, snippet: "report.pdf",
    });
    expect(m.replyBannerMeta(noPaneTarget, "vetrina")).toEqual({
      heading: "Replying to cron-script", targetBadge: "vetrina", snippet: "report.pdf",
    });

    const ownMessage = m.replyTargetFromMessage({
      id: "m4", from: "owner", name: "owner", fromAgent: false, text: "a".repeat(200),
    });
    const ownMeta = m.replyBannerMeta(ownMessage);
    expect(ownMeta.heading).toBe("Replying to You");
    expect(ownMeta.targetBadge).toBeNull();
    expect(ownMeta.snippet.length).toBe(120);
    expect(ownMeta.snippet.endsWith("…")).toBe(true);
    expect(m.replyBannerMeta(ownMessage, "vetrina").targetBadge).toBe("vetrina");
  });

  test("resolveReplyPreview uses wire replyPreview, falls back to ReplyPreviewSource Map lookup, or Original message", () => {
    const emptyMap = new Map<string, m.ReplyPreviewSource>();
    const feedMap = new Map<string, m.ReplyPreviewSource>([
      ["m1", { id: "m1", from: "vetrina", fromAgent: true, text: "deploy?" }],
      ["m2", { id: "m2", from: "owner", fromAgent: false, text: "yes" }],
      ["m3", { id: "m3", from: "docs", fromAgent: true, text: "", file: { name: "logs.txt" } }],
      ["m4", { id: "m4", from: "docs", fromAgent: true, text: "", expiredFile: { name: "old.bin" } }],
    ]);
    expect(m.resolveReplyPreview({ replyPreview: { id: "m1", from: "vetrina", textExcerpt: "deploy?", hasFile: false } }, emptyMap)).toEqual({
      id: "m1", from: "vetrina", textExcerpt: "deploy?", hasFile: false,
    });
    expect(m.resolveReplyPreview({ replyPreview: { id: "m2", from: "owner", textExcerpt: "yes", hasFile: false } }, emptyMap)).toEqual({
      id: "m2", from: "You", textExcerpt: "yes", hasFile: false,
    });
    expect(m.resolveReplyPreview({ replyTo: "m1" }, feedMap)).toEqual({
      id: "m1", from: "vetrina", textExcerpt: "deploy?", hasFile: false,
    });
    expect(m.resolveReplyPreview({ replyTo: "m2" }, feedMap)).toEqual({
      id: "m2", from: "You", textExcerpt: "yes", hasFile: false,
    });
    expect(m.resolveReplyPreview({ replyTo: "m3" }, feedMap)).toEqual({
      id: "m3", from: "docs", textExcerpt: "logs.txt", hasFile: true,
    });
    expect(m.resolveReplyPreview({ replyTo: "m4" }, feedMap)).toEqual({
      id: "m4", from: "docs", textExcerpt: "old.bin", hasFile: true,
    });
    expect(m.resolveReplyPreview({ replyTo: "m-old" }, feedMap)).toEqual({
      id: "m-old", from: "", textExcerpt: "Original message", hasFile: false,
    });
    expect(m.resolveReplyPreview({}, feedMap)).toBeNull();
  });

  test("formatNotificationStatus returns unified structured claim and notification labels", () => {
    const cases: [string, string | undefined, string, m.StatusDotTone | undefined][] = [
      ["pending", "vetrina", "Notifying vetrina…", "pending"],
      ["delivered_inbox", "vetrina", "Notified vetrina via inbox", "delivered"],
      ["delivered_prompt", "vetrina", "Notified vetrina in terminal", "delivered"],
      ["agent_blocked", "vetrina", "Saved · vetrina blocked on dialog", "warning"],
      ["agent_offline", "vetrina", "Saved · vetrina offline", undefined],
      ["no_target", undefined, "Saved · not from a live agent", undefined],
      ["failed", "vetrina", "Saved · notification failed", "warning"],
      ["unknown_future_status", undefined, "Saved", undefined],
    ];
    for (const [status, target, wantLabel, wantDotTone] of cases) {
      const got = m.formatNotificationStatus({ status, target, updatedUnixMs: 1000 }, "Delivered", "to vetrina");
      expect(got).toEqual({
        notification: wantLabel,
        ...(wantDotTone ? { dotTone: wantDotTone } : {}),
      });
    }
    // Queue claim (`grabbedBy`) returns one structured claim and optional notification label (no "Saved · " prefix).
    expect(
      m.formatNotificationStatus(
        { status: "delivered_inbox", target: "vetrina", updatedUnixMs: 1000 },
        "Grabbed",
        "by vetrina",
        "vetrina",
      ),
    ).toEqual({
      claim: { verb: "Grabbed", rest: "by vetrina" },
      notification: "Notified vetrina via inbox",
      dotTone: "grabbed",
    });
    expect(
      m.formatNotificationStatus(
        { status: "no_target", updatedUnixMs: 1000 },
        "Grabbed",
        "by docs",
        "docs",
      ),
    ).toEqual({
      claim: { verb: "Grabbed", rest: "by docs" },
      notification: "not from a live agent",
      dotTone: "grabbed",
    });
    expect(
      m.formatNotificationStatus(
        { status: "unknown_future_status", updatedUnixMs: 1000 },
        "Grabbed",
        "by docs",
        "docs",
      ),
    ).toEqual({
      claim: { verb: "Grabbed", rest: "by docs" },
      dotTone: "grabbed",
    });
    expect(m.formatNotificationStatus(undefined, "Delivered", "to vetrina")).toEqual({
      claim: { verb: "Delivered", rest: "to vetrina" },
    });
    expect(m.formatNotificationStatus(undefined, "Grabbed", "by vetrina", "vetrina")).toEqual({
      claim: { verb: "Grabbed", rest: "by vetrina" },
      dotTone: "grabbed",
    });
    expect(m.formatNotificationStatus(undefined)).toBeNull();
  });

  test("effectiveDestination and isDestinationSelected unify banner, Write to sheet, and send routing", () => {
    const docs = { from: "docs", name: "docs", machine: "hetzner" };
    const build = { from: "build", name: "build", machine: "hetzner" };
    const agents = [docs, build];
    const replyDocs = m.replyTargetFromMessage({
      id: "m1", from: "docs", name: "docs", fromAgent: true, text: "hello", replyTarget: "docs",
    });
    const replyOwn = m.replyTargetFromMessage({
      id: "m2", from: "owner", name: "owner", fromAgent: false, text: "self",
    });

    // Plain composer, no reply -> Shared queue (even if pickedAgent were stale, never invisible outside reply).
    const plain = m.effectiveDestination(draftAddress("hello", agents, null), null, null);
    expect(plain).toEqual({ kind: "queue" });
    expect(m.explicitDestinationTo(plain)).toBeNull();
    expect(m.effectiveDestinationTo(plain)).toBeNull();
    expect(m.isDestinationSelected(plain, null)).toBe(true);
    expect(m.isDestinationSelected(plain, docs)).toBe(false);
    expect(m.effectiveDestination(draftAddress("hello", agents, null), build, null)).toEqual({ kind: "queue" });

    // Implicit reply to docs -> docs selected, NOT Shared queue.
    const implicit = m.effectiveDestination(draftAddress("hello", agents, null), null, replyDocs);
    expect(implicit).toEqual({ kind: "reply", effectiveTo: "docs" });
    expect(m.explicitDestinationTo(implicit)).toBeNull();
    expect(m.effectiveDestinationTo(implicit)).toBe("docs");
    expect(m.isDestinationSelected(implicit, docs)).toBe(true);
    expect(m.isDestinationSelected(implicit, build)).toBe(false);
    expect(m.isDestinationSelected(implicit, null)).toBe(false);

    // Carried pickedAgent on reply -> build selected, NOT docs or Shared queue.
    const carried = m.effectiveDestination(draftAddress("follow-up", agents, null), build, replyDocs);
    expect(carried).toEqual({ kind: "agent", agent: build });
    expect(m.explicitDestinationTo(carried)).toBe("build");
    expect(m.effectiveDestinationTo(carried)).toBe("build");
    expect(m.isDestinationSelected(carried, build)).toBe(true);
    expect(m.isDestinationSelected(carried, docs)).toBe(false);
    expect(m.isDestinationSelected(carried, null)).toBe(false);

    // Explicit @docs in draft overrides pickedAgent build.
    const explicit = m.effectiveDestination(draftAddress("@docs ok", agents, null), build, replyDocs);
    expect(explicit).toEqual({ kind: "agent", agent: docs });
    expect(m.explicitDestinationTo(explicit)).toBe("docs");
    expect(m.effectiveDestinationTo(explicit)).toBe("docs");
    expect(m.isDestinationSelected(explicit, docs)).toBe(true);
    expect(m.isDestinationSelected(explicit, build)).toBe(false);

    // Unknown @mention -> invalid destination (nothing selected).
    const unknown = m.effectiveDestination(draftAddress("@nobody hi", agents, null), build, replyDocs);
    expect(unknown).toEqual({ kind: "invalid" });
    expect(m.explicitDestinationTo(unknown)).toBeNull();
    expect(m.effectiveDestinationTo(unknown)).toBeNull();
    expect(m.isDestinationSelected(unknown, null)).toBe(false);
    expect(m.isDestinationSelected(unknown, build)).toBe(false);

    // Reply to own message without explicit recipient -> reply with null effectiveTo (not plain queue).
    const own = m.effectiveDestination(draftAddress("note", agents, null), null, replyOwn);
    expect(own).toEqual({ kind: "reply", effectiveTo: null });
    expect(m.isDestinationSelected(own, null)).toBe(false);
  });
});

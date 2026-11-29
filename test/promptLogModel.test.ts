import { expect, test } from "bun:test";
import type { PromptLogListEntry, PromptLogPage } from "../src/mygo";
import { badgeCount, badgeText, buildBoard, classify, displayPrompt, markAllTargets, markReadLocally, mergeReads, qualifiedPaneID, shortAge, subtitle, type PromptLogBatch } from "../src/promptLogModel";
import { federatedMachines } from "../src/shellModel";

const entry = (over: Partial<PromptLogListEntry>): PromptLogListEntry => ({
  id: "p1", author: "owner", created_unix_ms: 1_000, needs_you: false, pane_id: "w1:p1", terminal_id: "t1", state: "working", via: "chat", text: "fix the build", ...over,
});
const local = { alias: "", label: "Home" }, pi = { alias: "pi", label: "Pi" };
const page = (entries: PromptLogListEntry[], over: Partial<PromptLogPage> = {}): PromptLogPage => ({ machineID: "m", session: "default", entries, open: 0, unread: 0, revision: 1, ...over });

test("sections: needs you, working, new replies, earlier; unknown states are finished", () => {
  expect(classify(entry({ state: "working", needs_you: true }))).toBe("needsYou");
  expect(classify(entry({ state: "queued" }))).toBe("working");
  expect(classify(entry({ state: "replied" }))).toBe("newReplies");
  expect(classify(entry({ state: "gone", read: true }))).toBe("earlier");
  expect(classify(entry({ state: "archived" as PromptLogListEntry["state"] }))).toBe("newReplies");
});

test("the board merges machines newest first, guests only when included, and counts the badge", () => {
  const batches: PromptLogBatch[] = [
    { machine: local, entries: [entry({ id: "a", created_unix_ms: 1 }), entry({ id: "g", author: "guest", created_unix_ms: 5, state: "replied" })] },
    { machine: pi, entries: [entry({ id: "b", created_unix_ms: 3, needs_you: true }), entry({ id: "c", created_unix_ms: 2, state: "stopped", read: true })] },
  ];
  const owner = buildBoard(batches, false);
  expect(owner.needsYou.map(i => i.key)).toEqual(["pi|b"]);
  expect(owner.working.map(i => i.key)).toEqual(["|a"]);
  expect(owner.newReplies).toEqual([]);
  expect(owner.earlier.map(i => i.key)).toEqual(["pi|c"]);
  expect(badgeCount(owner)).toBe(2);
  expect(buildBoard(batches, true).newReplies.map(i => i.key)).toEqual(["|g"]);
  expect([badgeText(0), badgeText(7), badgeText(100)]).toEqual(["", "7", "99+"]);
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
  expect([qualifiedPaneID("", "w1:p1"), qualifiedPaneID("pi", "w1:p1"), qualifiedPaneID("pi", "pi/w1:p1")]).toEqual(["w1:p1", "pi/w1:p1", "pi/w1:p1"]);
});

test("reads keep a failed machine's last entries and drop one without the feature", () => {
  const previous = new Map<string, PromptLogBatch>([["pi", { machine: pi, entries: [entry({ id: "old" })] }]]);
  const merged = mergeReads(previous, [{ machine: local, page: page([entry({ id: "new" })]) }, { machine: pi, error: "offline" }, { machine: { alias: "nas", label: "NAS" }, page: page([], { missingFeature: true }) }]);
  expect([...merged.batches.keys()]).toEqual(["", "pi"]);
  expect(merged.batches.get("pi")!.entries.map(e => e.id)).toEqual(["old"]);
  expect(merged.errors).toEqual([{ label: "Pi", error: "offline" }]);
  expect(merged.supported).toBe(true);
  expect(mergeReads(new Map(), [{ machine: local, page: page([], { missingFeature: true }) }]).supported).toBe(false);
  expect(mergeReads(new Map(), [{ machine: local, error: "not connected" }]).supported).toBeUndefined();
});

test("marking read here touches only finished replies", () => {
  const batches = new Map<string, PromptLogBatch>([["", { machine: local, entries: [entry({ id: "r", state: "replied" }), entry({ id: "w" }), entry({ id: "s", state: "stopped" })] }]]);
  const one = markReadLocally(batches, "", ["r"]).get("")!.entries;
  expect(one.map(e => !!e.read)).toEqual([true, false, false]);
  expect(markReadLocally(batches, "", null).get("")!.entries.map(e => !!e.read)).toEqual([true, false, true]);
  expect(markReadLocally(batches, "pi", null)).toBe(batches);
});

test("mark all read sends all only with guests shown, else the shown unread replies' ids", () => {
  const batches = new Map<string, PromptLogBatch>([
    ["", { machine: local, entries: [entry({ id: "r", state: "replied" }), entry({ id: "g", author: "guest", state: "replied" }), entry({ id: "w" }), entry({ id: "old", state: "stopped", read: true })] }],
    ["pi", { machine: pi, entries: [entry({ id: "pg", author: "guest", state: "gone" })] }],
    ["nas", { machine: { alias: "nas", label: "NAS" }, entries: [entry({ id: "w2" })] }],
  ]);
  expect([...markAllTargets(batches, false)]).toEqual([["", ["r"]]]);
  expect([...markAllTargets(batches, true)]).toEqual([["", null], ["pi", null]]);
});

test("the machines read: this one, then federated ones by label", () => {
  expect(federatedMachines("Home", [{ profileID: "pi", displayLabel: "Pi", hasFederationPolicy: true }, { profileID: "x", displayLabel: "X", hasFederationPolicy: false }], [{ alias: "nas", label: "" }]))
    .toEqual([{ alias: "", label: "Home" }, { alias: "nas", label: "nas" }, { alias: "pi", label: "Pi" }]);
});

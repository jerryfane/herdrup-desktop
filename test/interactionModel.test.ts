import { expect, test } from "bun:test";
import { chatDayLabel, chatReceipt, groupByCount, groupTranscript, mergeTranscript, needsDaySeparator, remainingDraft, TerminalSequence, type WorkRow } from "../src/interactionModel";
import { relayLabel } from "../src/chatRelay";

test("the Inbox's receipt is typed at its binding; one in another shape is an unconfirmed send, never a failure", () => {
 expect(chatReceipt(`{"delivery":"submitted"}`)).toEqual({ delivery: "submitted" });
 expect(chatReceipt(`{"delivery":"unconfirmed","note":"Check the terminal."}`)).toEqual({ delivery: "unconfirmed", note: "Check the terminal." });
 expect(chatReceipt(`{"delivery":"unconfirmed","note":"Waiting for Enter in terminal","needsEnter":true}`)).toEqual({ delivery: "unconfirmed", note: "Waiting for Enter in terminal", needsEnter: true });
 expect([chatReceipt("not json"), chatReceipt("null"), chatReceipt(`{"delivery":1}`)]).toEqual([{ delivery: "unconfirmed" }, { delivery: "unconfirmed" }, { delivery: "unconfirmed" }]);
});

test("incremental transcript replaces changed entries without duplicating older pages", () => {
 const initial = [{ kind: "reply", id: "r", ts_ms: 2, text: "Partial" }];
 const update = [{ kind: "reply", id: "r", ts_ms: 2, text: "Complete" }, { kind: "step", id: "s", ts_ms: 3, status: "done" }];
 const merged = mergeTranscript(initial, update);
 const earlier = [{ kind: "user", id: "u", ts_ms: 1, text: "Prompt" }, update[0]!];
 const paged = mergeTranscript(merged, earlier, { older: true });
 expect(paged.map(e => e.id)).toEqual(["u", "r", "s"]);
 expect(paged[1]?.text).toBe("Complete");
 expect(mergeTranscript(paged, earlier, { older: true })).toEqual(paged);
});

test("prompt acknowledgement clears only the submitted draft", () => {
 expect(remainingDraft("first", "first")).toBe("");
 expect(remainingDraft("first\nnew instructions", "first")).toBe("first\nnew instructions");
 expect(remainingDraft("replacement", "first")).toBe("replacement");
});

test("terminal rejects deltas from another runtime until its reset", () => {
 const stream = new TerminalSequence();
 expect(stream.accept({ frame: "data", epoch: 1, seq: 1 })).toBe(false);
 expect(stream.accept({ frame: "reset", epoch: 1, seq: 100 })).toBe(true);
 expect(stream.accept({ frame: "data", epoch: 1, seq: 110 })).toBe(true);
 expect(stream.accept({ frame: "data", epoch: 1, seq: 105 })).toBe(false);
 expect(stream.accept({ frame: "data", epoch: 2, seq: 120 })).toBe(false);
 expect(stream.accept({ frame: "reset", epoch: 2, seq: 0 })).toBe(true);
 expect(stream.accept({ frame: "data", epoch: 2, seq: 10 })).toBe(true);
});

test("chat work groups end at a visible reply and keep only the unfinished run live", () => {
 const rows = groupTranscript([
  { kind: "user", id: "u", ts_ms: 1000, text: "Review the changes" },
  { kind: "thinking", id: "t", ts_ms: 2000, text: "  Read the changed paths.  " },
  { kind: "step", id: "s", ts_ms: 3000, tool: "read", intent: "Reading changes", status: "done" },
  { kind: "reply", id: "empty", ts_ms: 4000, text: " " },
  { kind: "reply", id: "r", ts_ms: 5000, text: "The interface changed." },
  { kind: "step", id: "next", ts_ms: 6000, tool: "bash", intent: "Checking callers", status: "running" },
 ], true);
 expect(rows.map(row => row.id)).toEqual(["day:u", "u", "t", "r", "next"]);
 expect(rows[2]).toMatchObject({ kind: "work", thoughts: ["Read the changed paths."], startMs: 2000, endMs: 5000, live: false });
 expect(rows[4]).toMatchObject({ kind: "work", steps: [{ id: "next", status: "running" }], live: true });
});

test("chat plans replace within a turn without erasing previous turns or summaries", () => {
 const rows = groupTranscript([
  { kind: "user", id: "u1", ts_ms: 1 },
  { kind: "plan", id: "old", ts_ms: 2, items: [{ text: "Read", done: false }] },
  { kind: "plan", id: "updated", ts_ms: 3, items: [{ text: "Read", done: true }] },
  { kind: "turn_end", id: "end", ts_ms: 4, status: "done" },
  { kind: "user", id: "u2", ts_ms: 5 },
  { kind: "plan", id: "second", ts_ms: 6, items: [{ text: "Write", done: false }] },
  { kind: "summary", id: "summary", ts_ms: 7, text: "Read complete" },
  { kind: "plan", id: "after-summary", ts_ms: 8, items: [{ text: "Verify", done: false }] },
  { kind: "future-entry", id: "unknown", ts_ms: 9 },
  { kind: "turn_end", id: "failed", ts_ms: 10, status: "failed", error: "Connection lost" },
 ], false);
 expect(rows.map(row => row.id)).toEqual(["day:u1", "u1", "updated", "u2", "second", "summary", "after-summary", "failed"]);
 expect(rows.at(-1)).toMatchObject({ kind: "entry", entry: { error: "Connection lost" } });
});

// ChatDay.needsSeparator: the first prompt, a new local day, or an hour's quiet between prompts.
test("chat day rows mark the first prompt, a new day and an hour's quiet", () => {
 const at = (day: number, hour: number, minute = 0) => new Date(2026, 9, day, hour, minute).getTime();
 const rows = groupTranscript([
  { kind: "user", id: "a", ts_ms: at(27, 23, 30) },
  { kind: "reply", id: "ar", ts_ms: at(27, 23, 31), text: "ok" },
  { kind: "user", id: "b", ts_ms: at(28, 0, 10) },
  { kind: "user", id: "c", ts_ms: at(28, 1, 9) },
  { kind: "user", id: "d", ts_ms: at(28, 2, 9) },
 ], false);
 expect(rows.filter(row => row.kind === "day").map(row => row.id)).toEqual(["day:a", "day:b", "day:d"]);
 expect(needsDaySeparator(at(28, 1), at(28, 1, 59))).toBe(false);
});

test("chat day labels follow ChatDay.label", () => {
 const now = new Date(2026, 9, 28, 9, 41);
 const at = (y: number, m: number, d: number) => new Date(y, m, d, 16, 12).getTime();
 const day = (ms: number) => chatDayLabel(ms, now, "en-US").day;
 expect(chatDayLabel(at(2026, 9, 28), now, "en-US")).toEqual({ day: "Today", time: "4:12 PM" });
 expect(day(at(2026, 9, 27))).toBe("Yesterday");
 expect(day(at(2026, 9, 23))).toBe("Friday");
 expect(day(at(2026, 9, 20))).toBe("Oct 20");
 expect(day(at(2025, 9, 20))).toBe("Oct 20, 2025");
});

test("a handover (relay) is a row of its own and starts a turn as a prompt does, without a day label", () => {
 const rows = groupTranscript([
  { kind: "user", id: "u", ts_ms: 1_000, text: "Prompt" },
  { kind: "plan", id: "p", ts_ms: 2_000, items: [{ text: "One" }] },
  { kind: "thinking", id: "t", ts_ms: 3_000, text: "Hmm" },
  { kind: "relay", id: "r", ts_ms: 4_000, from: "Inbox", direction: "to_topic", text: "Handed over" },
  { kind: "reply", id: "a", ts_ms: 5_000, text: "On it" },
 ], false);
 expect(rows.map(r => r.kind === "entry" ? r.entry.id : r.kind)).toEqual(["day", "u", "p", "work", "r", "a"]);
 // A new turn: its plan doesn't replace the one of the turn before.
 const later = groupTranscript([
  { kind: "plan", id: "p1", ts_ms: 1, items: [] },
  { kind: "relay", id: "r", ts_ms: 2, from: "Board pack", direction: "to_inbox", text: "Done" },
  { kind: "plan", id: "p2", ts_ms: 3, items: [] },
 ], false);
 expect(later.map(r => r.id)).toEqual(["p1", "r", "p2"]);
});

test("a handover's label names who sent it: From topic <from> when a topic sent it (topic_id), else From <from>", () => {
 // herdr #521: the Inbox's handover has from "Inbox" and no topic_id; a topic's has its title and id.
 expect(relayLabel({ from: "Inbox" })).toBe("From Inbox");
 expect(relayLabel({ from: "Board pack", topic_id: "t1" })).toBe("From topic Board pack");
 // One topic handing to another arrives "to_topic" too: the topic_id, not the way, makes it a topic.
 const sibling = { kind: "relay", id: "r", ts_ms: 1, from: "Trip", topic_id: "t2", direction: "to_topic" };
 expect(relayLabel(sibling)).toBe("From topic Trip");
 expect(relayLabel({ from: "", topic_id: "" })).toBe("From Inbox");
 expect(relayLabel({ from: "", topic_id: "t1" })).toBe("From topic a topic");
});

// herdrup #890: agy can reply while a background command is still running. The current working
// snapshot identifies that active command even after a later reply closed its work group, without
// reviving historical steps that were left marked running.
test("a running command matched by the working snapshot stays live past a later reply, without promoting stale running steps (#890)", () => {
 const entries = [
  { kind: "user", id: "u1", ts_ms: 100, text: "First turn" },
  { kind: "step", id: "old-stale", ts_ms: 200, tool: "run_command", intent: "Run command", detail: "old-cmd", status: "running" },
  { kind: "reply", id: "r1", ts_ms: 300, text: "Old reply" },
  { kind: "user", id: "u2", ts_ms: 900, text: "Run background job" },
  { kind: "step", id: "same-group-stale", ts_ms: 950, tool: "bash", intent: "Prep", detail: "prep", status: "running" },
  { kind: "step", id: "bg-live", ts_ms: 1000, tool: "run_command", intent: "Run command", detail: "sleep 60", status: "running" },
  { kind: "reply", id: "r2", ts_ms: 1200, text: "Started in the background." },
 ];
 const snapshot = { tool: "run_command", intent: "Run command", since_ms: 1000 };
 const rows = groupTranscript(entries, snapshot);
 const workRows = rows.filter((r): r is WorkRow => r.kind === "work");
 expect(workRows).toHaveLength(2);
 // Earlier turn's orphaned running step is not active.
 expect(workRows[0]!.live).toBe(false);
 // Background command's work group stays live past the later reply, naming only the matched step.
 expect(workRows[1]!.live).toBe(true);
 expect(workRows[1]!.activeStepIds).toEqual(["bg-live"]);
 // An unrelated working snapshot never resurrects historical running steps.
 const unrelated = groupTranscript(entries, { tool: "read_file", intent: "Reading", since_ms: 2000 });
 expect(unrelated.filter((r): r is WorkRow => r.kind === "work").map(w => w.live)).toEqual([false, false]);
});

// #892 review P1: a live reread (no resent metadata) that both extends and rekeys the work group
// at the front and appends replies at the tail. The old group was the only row the place noted
// (count 1): counting from the end would land on the last new reply, so the count is not used.
test("a reread that rekeys the work group and appends replies after it does not count to a new reply", () => {
 const mark = { count: 1, last: null };
 const drawn = [{ id: "u0", loose: false }, { id: "k1", loose: true }, { id: "r1", loose: false }, { id: "r2", loose: false }];
 expect(groupByCount(drawn, mark)).toBeNull();
 // Rows after a group that was not last: one appended after the noted last row.
 expect(groupByCount([{ id: "k1", loose: true }, { id: "r1", loose: false }, { id: "r2", loose: false }], { count: 2, last: "r1" })).toBeNull();
});

// #884/#892: an older page that extends and rekeys the group changes only the rows above it; the
// group's new row is found by its count from the end.
test("an older page that rekeys the work group finds its new row by its count from the end", () => {
 expect(groupByCount([{ id: "u0", loose: false }, { id: "k1", loose: true }], { count: 1, last: null })).toBe(1);
 expect(groupByCount([{ id: "u0", loose: false }, { id: "k1", loose: true }, { id: "r1", loose: false }], { count: 2, last: "r1" })).toBe(1);
});

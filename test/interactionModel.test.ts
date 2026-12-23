import { expect, test } from "bun:test";
import { chatDayLabel, chatReceipt, groupTranscript, mergeNewest, mergeTranscript, needsDaySeparator, remainingDraft, TerminalSequence, workGroupHolding, type Entry, type WorkRow } from "../src/interactionModel";
import { relayLabel } from "../src/chatRelay";

test("the Inbox's receipt is typed at its binding; one in another shape is an unconfirmed send, never a failure", () => {
 expect(chatReceipt(`{"delivery":"submitted"}`)).toEqual({ delivery: "submitted" });
 expect(chatReceipt(`{"delivery":"unconfirmed","note":"Check the terminal."}`)).toEqual({ delivery: "unconfirmed", note: "Check the terminal." });
 expect(chatReceipt(`{"delivery":"unconfirmed","note":"Waiting for Enter in terminal","needsEnter":true}`)).toEqual({ delivery: "unconfirmed", note: "Waiting for Enter in terminal", needsEnter: true });
 expect(chatReceipt(`{"delivery":"written_to_pty","verifying":true,"verifyID":"pv-7"}`)).toEqual({ delivery: "written_to_pty", verifying: true, verifyID: "pv-7" });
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

// #884/#892/#900/#901 review P1s: the work group the reader was in is remembered by one entry of
// its run (its key when noted) and found again as the group whose run holds it, whatever a merge
// prepended (rekeying it) or appended (extending the same run, a turn_end marker, replies, a new
// turn with its own group).
test("the work group holding a remembered entry is found after merges prepend to it and append after it", () => {
 const thought = (id: string): Entry => ({ kind: "thinking", id, ts_ms: 1, text: `Weighing ${id}.` });
 const prompt = (id: string): Entry => ({ kind: "user", id, ts_ms: 1, text: "ask" });
 const answer = (id: string, text = "ok"): Entry => ({ kind: "reply", id, ts_ms: 1, text });
 const held = [prompt("u1"), thought("k2"), thought("k3")];
 expect(workGroupHolding(held, "k2")).toBe("k2");
 // An older page or a reread prepends k1 (rekeying the group) and appends k4 to the same run.
 const reread = [prompt("u1"), thought("k1"), thought("k2"), thought("k3"), thought("k4")];
 expect(workGroupHolding(reread, "k2")).toBe("k1");
 // A done turn_end marker (no row), replies and a new turn with its own group after it.
 const later = [...reread, { kind: "turn_end", id: "e1", ts_ms: 1, status: "done" } as Entry, answer("r1"), prompt("u2"), thought("k5")];
 expect([workGroupHolding(later, "k2"), workGroupHolding(later, "k5")]).toEqual(["k1", "k5"]);
 // An empty reply or a kind drawn as nothing leaves the run open; a drawn reply closes it.
 const open = [thought("k1"), answer("r0", ""), { kind: "progress", id: "p0", ts_ms: 1 } as Entry, thought("k2"), answer("r1"), thought("k3")];
 expect([workGroupHolding(open, "k2"), workGroupHolding(open, "k3")]).toEqual(["k1", "k3"]);
 // Not loaded, or no thought or step: no group.
 expect([workGroupHolding(later, "k9"), workGroupHolding(later, "r1"), workGroupHolding(later, "e1")]).toEqual([null, null, null]);
});

// #901 review P1, over the model: random histories with runs of thoughts and steps (an empty reply
// or an undrawn kind inside some), replies and turn_end markers (done: no row). The chat holds a
// window of it, which may start or end inside a run; one of its work groups is marked by its key,
// often the last. Random merges then move the window: older pages prepend (extending and rekeying
// a run the window starts in), live pages append (extending the run it ends in, a turn_end marker,
// replies, new turns with their own groups), newest pages read again do both, or start the chat
// over from a page that may no longer hold the marked entry. While it is loaded, the group found
// is the one whose run holds it (oracle: the last groupTranscript row starting at or before it);
// else none (the place falls back). Each case named above is checked to occur.
test("the work group holding the marked entry is found after random merges while the entry is loaded", () => {
 const seed0 = 0x901b, seen = { midRun: 0, rekeyed: 0, sameRun: 0, turnEnd: 0, replies: 0, newGroup: 0, lost: 0 };
 for (let c = 0; c < 1000; c++) {
  const seed = seed0 + c;
  let s = seed;
  const rand = (n: number) => { s = (Math.imul(s ^ (s >>> 15), 0x2c1b3c6d) + 0x9e3779b9) >>> 0; s ^= s >>> 13; return (s >>> 0) % n; };
  let n = 0;
  const e = (kind: string, extra: Record<string, unknown> = {}): Entry => ({ kind, id: `${kind[0]}${n}`, ts_ms: 1_000_000 + n++, text: "x", ...extra } as Entry);
  const turn = (): Entry[] => {
   const out = [e("user")];
   for (let part = rand(3); part >= 0; part--) {
    for (let k = rand(4); k >= 0; k--) {
     out.push(e(rand(2) ? "thinking" : "step"));
     if (!rand(6)) out.push(rand(2) ? e("reply", { text: "" }) : e("progress"));
    }
    if (rand(2)) out.push(e("reply"));
   }
   if (rand(3)) out.push(e("turn_end", { status: rand(4) ? "done" : "failed" }));
   return out;
  };
  const full: Entry[] = [];
  for (let t = rand(6) + 3; t > 0; t--) full.push(...turn());
  const at = new Map(full.map((x, i) => [x.id, i]));
  let lo = 0, hi = 0;
  do { lo = rand(full.length); hi = lo + 1 + rand(full.length - lo); } while (!groupTranscript(full.slice(lo, hi), false).some(r => r.kind === "work"));
  let entries = full.slice(lo, hi);
  const hi0 = hi, works = groupTranscript(entries, false).filter(r => r.kind === "work");
  const member = (rand(2) ? works.at(-1)! : works[rand(works.length)]!).id;
  if (member === entries[0]!.id && ["thinking", "step"].includes(full[lo - 1]?.kind ?? "")) seen.midRun++;
  for (let op = rand(4) + 1; op > 0; op--) {
   const way = rand(3);
   if (way === 0) { const from = rand(lo + 1); entries = mergeTranscript(entries, full.slice(from, lo), { older: true }); lo = from; }
   else if (way === 1) { const to = hi + rand(full.length - hi + 1); entries = mergeTranscript(entries, full.slice(hi, to)); hi = to; }
   else {
    const from = rand(full.length), to = from + 1 + rand(full.length - from), page = full.slice(from, to);
    const merged = mergeNewest(entries, page);
    if (merged === null) { entries = page; lo = from; hi = to; } else { lo = Math.min(lo, from); hi = Math.max(hi, to); entries = merged; }
   }
   if (entries.map(x => x.id).join() !== full.slice(lo, hi).map(x => x.id).join()) throw new Error(`seed ${seed}: the merges left no window of the history`);
  }
  const got = workGroupHolding(entries, member);
  const pos = new Map(entries.map((x, i) => [x.id, i]));
  const rows = groupTranscript(entries, false).filter(r => r.kind !== "day");
  const holder = pos.has(member) ? rows.findLast(r => pos.get(r.id)! <= pos.get(member)!) : undefined;
  const want = holder?.kind === "work" ? holder.id : null;
  if (got !== want || (pos.has(member) && want === null)) throw new Error(`seed ${seed}: got ${got} want ${want}`);
  if (want === null) { seen.lost++; continue; }
  if (want !== member) seen.rekeyed++;
  // The run's last entry (the last thought or step before the next row) and what the merges
  // appended after the window first held.
  const after = rows[rows.indexOf(holder!) + 1];
  let end = (after ? pos.get(after.id)! : entries.length) - 1;
  while (!["thinking", "step"].includes(entries[end]!.kind)) end--;
  if (at.get(entries[end]!.id)! >= hi0) seen.sameRun++;
  const next = entries[end + 1], appended = entries.slice(end + 1).filter(x => at.get(x.id)! >= hi0);
  if (next?.kind === "turn_end" && next.status === "done" && at.get(next.id)! >= hi0) seen.turnEnd++;
  if (appended.some(x => x.kind === "reply" && x.text)) seen.replies++;
  if (rows.some(r => r.kind === "work" && at.get(r.id)! >= hi0 && pos.get(r.id)! > end)) seen.newGroup++;
 }
 expect(Object.values(seen).every(count => count > 0) || seen).toBe(true);
});

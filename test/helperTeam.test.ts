import { expect, test } from "bun:test";
import { noticeWords } from "../src/chatJob";
import { helperMessage } from "../src/helperTeam";
import { rowHolding, transcriptRows } from "../src/jobTimeline";
import { planTopics } from "../src/planTopics";
import type { Entry, TeamRow, TranscriptSubagent } from "../src/interactionModel";

const MIN = 60_000;
const ANSWER = "If response expected, reply via `write` (`path: \"agent://Scout\"`, `content: \"…\"`); may finish current step first. No one replies on your behalf.";
const said = (id: string, at: number, from: string, text: string, trailer = `\n\n${ANSWER}`): Entry =>
 ({ kind: "note", id, ts_ms: at * MIN, source: "other", from, title: `Incoming IRC message from agent \`${from}\`:`, body: `${text}${trailer}` });
const step = (id: string, at: number): Entry => ({ kind: "step", id, ts_ms: at * MIN, tool: "read", intent: "Reading the log", status: "ok" });
const reply = (id: string, at: number): Entry => ({ kind: "reply", id, ts_ms: at * MIN, text: "Half of it is done." });
const helper = (id: string, status: string): TranscriptSubagent => ({ id, status, has_transcript: true });
const teams = (entries: Entry[], agents: TranscriptSubagent[] = []) => transcriptRows(entries, true, agents).filter((row): row is TeamRow => row.kind === "team");

test("a helper's message is its own words, without what omp tells the agent under it", () => {
 expect(helperMessage(said("a", 1, "Scout", "Done.\n\nAll 42 tests pass."))).toEqual({ from: "Scout", text: "Done.\n\nAll 42 tests pass." });
 expect(helperMessage(said("a", 1, "Scout", "Done.", `\n\nSent while waiting/working. Active interruptible wait stopped early for immediate reading.\n\n${ANSWER}`))!.text).toBe("Done.");
 expect(helperMessage({ ...said("a", 1, "Scout", "Yes."), title: "Incoming IRC message from agent `Scout` (reply to 1607d6e9e3eca098):" })).toEqual({ from: "Scout", text: "Yes." });
 // The helper's own words may speak of a response.
 expect(helperMessage(said("a", 1, "Scout", "If response expected is empty, I skip it."))!.text).toBe("If response expected is empty, I skip it.");
 expect(helperMessage({ ...said("a", 1, "Scout", "x"), title: "Late LSP diagnostics arrived after the edit returned:" })).toBeNull();
});

test("helpers share one card where the first message came in, until the chat says something else", () => {
 const entries = [step("s1", 1), said("a", 2, "Scout", "One"), step("s2", 3), said("b", 4, "Writer", "Two"), step("s3", 5), said("c", 6, "Scout", "Three"), reply("r", 7), said("d", 8, "Scout", "Four")];
 expect(transcriptRows(entries, true).map(row => `${row.kind}:${row.id}`)).toEqual(["work:s1", "team:a", "work:s2", "entry:r", "team:d"]);
 expect(teams(entries).map(row => row.helpers.map(one => [one.name, one.messages.map(message => message.text)]))).toEqual([[["Scout", ["One", "Three"]], ["Writer", ["Two"]]], [["Scout", ["Four"]]]]);
 // The place a reader left at a message that moved into the card is still found.
 expect([rowHolding(entries, "c"), rowHolding(entries, "s3")]).toEqual(["a", "s2"]);
});

test("a card knows which of its helpers still work, also a helper's helper", () => {
 const entries = [said("a", 1, "Scout", "One"), said("b", 2, "Writer", "Two"), said("c", 3, "Old", "Three")];
 expect(teams(entries, [helper("Scout", "completed"), helper("Lead.Writer", "running")])[0]!.helpers.map(one => one.status)).toEqual(["completed", "running", undefined]);
 // Another helper's own "Scout" is not this one.
 expect(teams(entries, [helper("Scout", "running"), helper("Lead.Scout", "completed")])[0]!.helpers[0]!.status).toBe("running");
});

test("a notice only the agent needed reads as one line", () => {
 const note = (title: string, from?: string): Entry => ({ kind: "note", id: "n", ts_ms: MIN, source: "other", title, body: "", ...(from ? { from } : {}) });
 expect([noticeWords(note("Late LSP diagnostics arrived after the edit returned:")), noticeWords(note("Context was cut:")), noticeWords(note("New rules", "jarvis"))]).toEqual(["Code check finished", "Context was cut", "New rules · from jarvis"]);
});

test("a to-do is told by topic: what is left, what is done, and the one the agent works on", () => {
 const item = (phase: string | undefined, text: string, status: string) => ({ text, status, ...(phase ? { phase } : {}) });
 const seen = (items: ReturnType<typeof item>[]) => planTopics(items).map(topic => [topic.name, topic.left.map(one => one.text), topic.done.length, topic.current]);
 expect(seen([item("A", "a1", "completed"), item("B", "b1", "pending"), item("C", "c1", "in_progress"), item("A", "a2", "completed"), item("B", "b2", "completed")]))
  .toEqual([["A", [], 2, false], ["B", ["b1"], 1, false], ["C", ["c1"], 0, true]]);
 // Nothing in progress: the topic with the next task.
 expect(seen([item("A", "a1", "completed"), item("B", "b1", "blocked"), item("C", "c1", "pending")]).map(topic => topic[3])).toEqual([false, true, false]);
 // Topics that take turns: the open one holds the task the status line names, not the first topic.
 for (const status of ["in_progress", "pending"]) {
  const turns = [item("A", "a1", "completed"), item("B", "b1", status), item("A", "a2", status)];
  expect(seen(turns).map(topic => topic[3])).toEqual([false, true]);
 }
 expect(seen([item(undefined, "x", "pending"), item(undefined, "y", "completed")])).toEqual([["", ["x"], 1, true]]);
 expect(seen([item("A", "a1", "completed")])).toEqual([["A", [], 1, false]]);
});

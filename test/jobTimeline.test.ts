import { expect, test } from "bun:test";
import { jobSince, jobTimelines, reportLine, shownReports, transcriptRows } from "../src/jobTimeline";
import { workGroupHolding, type Entry, type JobRow } from "../src/interactionModel";

const MIN = 60_000;
const COMMAND = "/usr/local/bin/fleet-job auto --spare 300s -- bun test";
const start = (id: string, at: number, intent = "Running all tests", command = COMMAND): Entry => ({ kind: "step", id, ts_ms: at * MIN, tool: "bash", intent, status: "ok", detail: `cd /work\n${command} --all\necho done` });
const report = (id: string, at: number, body: string, label = "fleet-job-7", command = COMMAND): Entry => ({ kind: "note", id, ts_ms: at * MIN, source: "other", title: `Background job ${label} (( ${command}…`, body });
const end = (id: string, at: number, status = "completed", label = "fleet-job-7"): Entry => ({ kind: "note", id, ts_ms: at * MIN, source: "async_result", title: `Background job ${label} (( ${COMMAND}…`, body: "Resume your work using the result below.\nall output", job_statuses: [status] });
const wait = (id: string, at: number): Entry => ({ kind: "step", id, ts_ms: at * MIN, tool: "wait", intent: "Waiting for the tests", status: "ok" });
const step = (id: string, at: number): Entry => ({ kind: "step", id, ts_ms: at * MIN, tool: "read", intent: "Reading the log", status: "ok" });
const reply = (id: string, at: number): Entry => ({ kind: "reply", id, ts_ms: at * MIN, text: "Half of them passed." });
const rows = (entries: Entry[], working = false) => transcriptRows(entries, working);
const jobs = (entries: Entry[], working = false) => rows(entries, working).filter((row): row is JobRow => row.kind === "job");

test("a job's reports share one row, without the lines that say the agent waited, up to its end", () => {
 const entries = [start("s", 1), report("a", 2, "built"), wait("w1", 3), report("b", 4, "120 passed"), wait("w2", 5), report("c", 6, "251 passed"), wait("w3", 7), end("z", 9), reply("r", 10)];
 expect(rows(entries).map(row => `${row.kind}:${row.id}`)).toEqual(["work:s", "job:a", "entry:r"]);
 const [job] = jobs(entries);
 expect([job!.name, job!.reports.map(entry => entry.id), job!.end?.id, jobSince(job!)]).toEqual(["Running all tests", ["a", "b", "c"], "z", "took 8 min"]);
});

test("a report after the agent said something stands below it, in a timeline of its own", () => {
 const entries = [start("s", 1), report("a", 2, "built"), reply("r", 3), report("b", 4, "120 passed"), end("z", 5)];
 expect(rows(entries).map(row => `${row.kind}:${row.id}`)).toEqual(["work:s", "job:a", "entry:r", "job:b"]);
 expect(jobs(entries).map(job => [job.name, job.end?.id])).toEqual([["Running all tests", undefined], ["Running all tests", "z"]]);
});

test("two jobs at once keep a timeline each, and work between the reports is one run", () => {
 const entries = [report("a", 1, "one", "job-1"), step("x", 2), report("b", 3, "two", "job-2"), step("y", 4), report("c", 5, "three", "job-1"), step("z", 6)];
 expect(rows(entries).map(row => [row.kind, row.id, row.kind === "work" ? row.steps.length : row.kind === "job" ? row.reports.length : 0])).toEqual([["job", "a", 2], ["work", "x", 1], ["job", "b", 1], ["work", "y", 2]]);
 // The place a reader left in that run is still found.
 expect(workGroupHolding(jobTimelines(entries, false).entries, "z")).toBe("y");
});

test("a label used again for another command is another job", () => {
 expect(jobs([report("a", 1, "one"), report("b", 2, "two", "fleet-job-7", "bun run a-quite-different-script")]).map(job => job.reports.length)).toEqual([1, 1]);
});

test("a job runs only while the agent works, the chat has not moved on and no ending names it", () => {
 const running = (entries: Entry[], working = true) => jobs(entries, working).map(job => job.running);
 const reports = [start("s", 1), report("a", 2, "built")];
 expect(running(reports)).toEqual([true]);
 expect(jobSince(jobs(reports, true)[0]!)).toBe("running for 1 min");
 expect(running(reports, false)).toEqual([false]);
 expect(running([...reports, reply("r", 3)])).toEqual([false]);
 // Several endings in one note keep their own line, and still end this job.
 const both: Entry = { kind: "note", id: "z", ts_ms: 3 * MIN, source: "async_result", title: "2 background jobs have completed. Resume your work using the results below.", body: "── Job fleet-job-7 (x) ──\nok\n── Job other (y) ──\nok" };
 expect(running([...reports, both])).toEqual([false]);
 expect(rows([...reports, both]).map(row => row.id)).toEqual(["s", "a", "z"]);
});

test("without the step that started it a job goes by its label, until an older page brings the step", () => {
 const reports = [report("a", 2, "built"), report("b", 3, "120 passed")];
 expect(jobs(reports).map(job => [job.name, jobSince(job)])).toEqual([["fleet-job-7", ""]]);
 expect(jobs([start("s", 1), ...reports]).map(job => job.name)).toEqual(["Running all tests"]);
});

test("other notes and a job that ended without a report stay as they were", () => {
 const note: Entry = { kind: "note", id: "n", ts_ms: MIN, source: "other", title: "Incoming IRC message from agent `Scout`:", body: "hi" };
 expect(rows([note, end("z", 2)]).map(row => `${row.kind}:${row.id}`)).toEqual(["entry:n", "entry:z"]);
 expect(rows([note, wait("w", 2), reply("r", 3)]).map(row => row.kind)).toEqual(["entry", "work", "entry"]);
});

test("a long run shows its first and latest reports, and less of them once it ended", () => {
 const [job] = jobs(Array.from({ length: 17 }, (_, i) => report(`r${i}`, i + 1, `${i} passed`)));
 const counts = (row: JobRow) => { const shown = shownReports(row); return [shown.before.length, shown.folded.length, shown.after.length]; };
 expect(counts(job!)).toEqual([1, 13, 3]);
 expect(counts({ ...job!, end: end("z", 20) })).toEqual([1, 15, 1]);
 expect(counts({ ...job!, reports: job!.reports.slice(0, 5) })).toEqual([5, 0, 0]);
 expect(counts({ ...job!, reports: job!.reports.slice(0, 3), end: end("z", 20) })).toEqual([3, 0, 0]);
});

test("a report reads as the last line the job wrote", () => {
 expect(reportLine(report("a", 1, "building\n251 of 340 passed\n\n"))).toBe("251 of 340 passed");
 expect(reportLine(report("a", 1, ""))).toBe("New output");
});

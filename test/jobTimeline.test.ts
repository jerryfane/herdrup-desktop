import { expect, test } from "bun:test";
import { jobSince, reportLine, rowHolding, shownReports, transcriptRows } from "../src/jobTimeline";
import { jobWords, noticeWords } from "../src/chatJob";
import type { Entry, JobRow } from "../src/interactionModel";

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
 expect(rowHolding(entries, "z")).toBe("y");
});

test("a label used again for another command is another job", () => {
 expect(jobs([report("a", 1, "one"), report("b", 2, "two", "fleet-job-7", "bun run a-quite-different-script")]).map(job => job.reports.length)).toEqual([1, 1]);
});

test("a job stays one as its first line changes from running to ended, wherever the title was cut", () => {
 // herdr's cut: 119 characters and "…".
 const cut = (text: string) => text.length > 120 ? `${text.slice(0, 119)}…` : text;
 for (let length = 4; length < 120; length++) {
  const command = "x".repeat(length), note = (id: string, at: number, state: string): Entry => ({ ...report(id, at, id), title: cut(`Background job sh-1 (${command}) ${state}. Its output matched /x/:`) });
  const reports = [note("a", 1, "is still running"), note("b", 2, "is still running"), note("c", 3, "has since ended")];
  expect([length, ...jobs(reports, true).map(job => job.reports.length)]).toEqual([length, 3]);
  if (length < 80) expect(jobs(reports, true)[0]!.running).toBe(false);
 }
});

test("a note about several jobs gives each its own report", () => {
 const line = (label: string, state = "is still running") => `Background job ${label} (run ${label} with everything on) ${state}. Its output matched /passed/:`;
 const note = (id: string, at: number, labels: string[]): Entry => ({ kind: "note", id, ts_ms: at * MIN, source: "other", title: line(labels[0]!), body: labels.map((label, i) => `${i ? `${line(label)}\n` : ""}${label} says ${id}`).join("\n\n") });
 const seen = (entries: Entry[]) => jobs(entries).map(job => [job.id, job.name, job.reports.map(reportLine)]);
 expect(seen([note("a", 1, ["one", "two"]), note("b", 2, ["two"]), note("c", 3, ["two", "one"])])).toEqual([["a", "one", ["one says a", "one says c"]], ["a/1", "two", ["two says a", "two says b", "two says c"]]]);
 // One of them already has a timeline: only the other begins one here.
 expect(seen([note("a", 1, ["one"]), step("x", 2), note("b", 3, ["one", "two"])])).toEqual([["a", "one", ["one says a", "one says b"]], ["b/1", "two", ["two says b"]]]);
});

test("only a wait for the job is left out: not what the agent thought, nor a wait after the job ended", () => {
 const thought: Entry = { kind: "thinking", id: "t", ts_ms: 2 * MIN, text: "The second half is slower." };
 expect(rows([report("a", 1, "built"), thought, wait("w", 3), report("b", 4, "done")]).map(row => row.id)).toEqual(["a", "t"]);
 expect(rows([report("a", 1, "built"), wait("w1", 2), report("b", 3, "passed"), end("z", 4), wait("w2", 5)]).map(row => row.id)).toEqual(["a", "w1"]);
 expect(rows([report("a", 1, "built"), { ...wait("w", 2), error: "lost" }]).map(row => row.id)).toEqual(["a", "w"]);
 const service = (id: string, at: number, state: string): Entry => ({ kind: "note", id, ts_ms: at * MIN, source: "other", title: `Supervised process web ${state}.`, body: id });
 expect(rows([service("a", 1, "is still running"), wait("w1", 2), service("b", 3, "has since ended"), wait("w2", 4)]).map(row => row.id)).toEqual(["a", "w1"]);
});

test("a plan the agent updates does not end a timeline", () => {
 const plan: Entry = { kind: "plan", id: "p", ts_ms: 2 * MIN };
 expect(jobs([report("a", 1, "built"), plan, wait("w", 3), report("b", 4, "passed")]).map(job => job.reports.length)).toEqual([2]);
});

test("a timeline an older page rekeyed is found by any report it holds", () => {
 const page = [report("b", 3, "120 passed"), wait("w", 4), report("c", 5, "251 passed"), end("z", 6)], all = [start("s", 1), report("a", 2, "built"), ...page];
 expect(["b", "c", "z"].map(id => rowHolding(page, id))).toEqual(["b", "b", "b"]);
 expect(["b", "c", "z"].map(id => rowHolding(all, id))).toEqual(["a", "a", "a"]);
 expect(rowHolding(all, "gone")).toBe(null);
});

test("a job runs only while the agent works, the chat has not moved on and no ending names it", () => {
 const running = (entries: Entry[], working = true) => jobs(entries, working).map(job => job.running);
 const reports = [start("s", 1), report("a", 2, "built")];
 expect(running(reports)).toEqual([true]);
 expect(jobSince(jobs(reports, true)[0]!, 40 * MIN)).toBe("running for 39 min");
 // A clock behind the machine's does not take back what the reports show.
 expect(jobSince(jobs(reports, true)[0]!, 0)).toBe("running for 1 min");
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

test("a service's own closing line ends its timeline, and says how", () => {
 const note = (id: string, at: number, title: string): Entry => ({ kind: "note", id, ts_ms: at * MIN, source: "other", title, body: "" });
 const running = note("a", 1, "Supervised process web is still running. Its output matched /MARK/:");
 const ends = (title: string) => { const all = [running, wait("w1", 2), note("z", 3, title), wait("w2", 4)], [job] = jobs(all, true); return [rows(all, true).map(row => row.id), job!.running, job!.end?.id, jobWords(job!.end!).ending, jobWords(job!.end!).outcome]; };
 expect(ends("Supervised process web exited with exit code 0.")).toEqual([["a", "w1"], false, "z", "finished", "done"]);
 expect(ends("Supervised process web failed with exit code 1.")).toEqual([["a", "w1"], false, "z", "failed", "failed"]);
 expect(ends("Supervised process web exited without an exit code.")).toEqual([["a", "w1"], false, "z", "ended", "unknown"]);
 // Another service's end is not this one's.
 expect(jobs([running, note("z", 3, "Supervised process api exited with exit code 0.")], true).map(job => [job.running, job.end])).toEqual([[true, undefined]]);
});
test("a note with the endings of several services ends each, and stays while one has no timeline", () => {
 const note = (id: string, at: number, title: string, body = ""): Entry => ({ kind: "note", id, ts_ms: at * MIN, source: "other", title, body });
 const running = (id: string, name: string) => note(id, 1, `Supervised process ${name} is still running.`), both = note("z", 3, "Supervised process web exited with exit code 0.", "Supervised process api failed with exit code 3.");
 const all = [running("a", "web"), running("b", "api"), both];
 expect(jobs(all, true).map(job => [job.name, job.running, jobWords(job.end!).ending])).toEqual([["web", false, "finished"], ["api", false, "failed"]]);
 expect(rows(all, true).map(row => row.id)).toEqual(["a", "b"]);
 expect([rowHolding(all, "z"), rowHolding(all, "z/1")]).toEqual(["a", "b"]);
 expect(rows([running("a", "web"), both], true).map(row => row.id)).toEqual(["a", "z"]);
 expect(noticeWords(both)).toBe("2 supervised processes ended, 1 failed");
});
test("a job never takes another command's name", () => {
 const names = (entries: Entry[]) => jobs(entries).map(job => job.name);
 // A note with all of the command in its title; `report` has it cut.
 const uncut = (id: string, at: number, command: string, label = "job-1"): Entry => ({ kind: "note", id, ts_ms: at * MIN, source: "other", title: `Background job ${label} (${command}) is still running.`, body: "built" });
 const step = (id: string, at: number, intent: string, detail: string): Entry => ({ kind: "step", id, ts_ms: at * MIN, tool: "bash", intent, status: "ok", detail });
 // The same first line in another command: the whole command decides.
 const test = step("s1", 1, "Testing the app", "cd /work/herdrup-desktop\nbun test --all"), status = step("s2", 2, "Checking the status", "cd /work/herdrup-desktop\ngit status");
 expect(names([test, status, uncut("a", 3, "cd /work/herdrup-desktop\\nbun test --all", "job-1")])).toEqual(["Testing the app"]);
 // bash prints a command again with its own line breaks and spaces.
 const loop = step("s1", 1, "Counting to three", "for i in 1 2 3; do sleep 2; echo \"MARK $i\"; done");
 expect(names([loop, uncut("a", 2, "for i in 1 2 3;\\ndo\\n    sleep 2; echo \"MARK $i\";\\ndone", "job-1")])).toEqual(["Counting to three"]);
 // Only the first line is the same, and the step that started the job is on an older page: no guess.
 expect(names([status, uncut("a", 3, "cd /work/herdrup-desktop\\nbun test --all", "job-1")])).toEqual(["job-1"]);
 // omp leaves a leading "cd dir &&" out of the title. A step that runs more than that is another command.
 for (const dir of ["/work/app", `"/work/my app"`, "/work/my\\ app"]) expect(names([step("s1", 1, "Testing the app", `cd ${dir} && bun test --all`), uncut("a", 2, "bun test --all")])).toEqual(["Testing the app"]);
 for (const more of ["cd /work/app && bun test --all && git push", "cd /work/app || bun test --all", "cd /work/app && make && bun test --all"]) expect(names([step("s1", 1, "Something else", more), uncut("a", 2, "bun test --all")])).toEqual(["job-1"]);
 // Two commands that begin alike, and the title is cut before they differ: no guess.
 const long = "/usr/local/bin/fleet-job auto --spare 300s -- env PATH=/opt/swift/usr/bin swift test";
 const relay = step("s1", 1, "Testing the relay", `${long} --filter Relay`), chat = step("s2", 2, "Testing the chat", `${long} --filter Chat`);
 expect(names([relay, chat, report("a", 3, "built", "job-1", long)])).toEqual(["job-1"]);
 // The very command beats a later, longer one that holds it; twice for two different things: no guess.
 const all = step("s1", 1, "Running all tests", "bun run test"), one = step("s2", 20, "Testing the timeline only", "bun run test test/jobTimeline.test.ts");
 expect(names([all, one, uncut("a", 21, "bun run test", "job-1")])).toEqual(["Running all tests"]);
 expect(names([all, step("s2", 2, "Testing once more", "bun run test"), uncut("a", 3, "bun run test", "job-1")])).toEqual(["job-1"]);
 // Started from a script, which counts as the very command: the newest start, not an earlier plain run.
 const script = step("s2", 20, "Second run", "cd /work\n(bun run test) &\necho started");
 expect(names([all, script, uncut("a", 21, "bun run test", "job-1")])).toEqual(["Second run"]);
 expect(names([all, uncut("a", 2, "bun run test", "job-1"), script, uncut("b", 21, "bun run test", "job-2")])).toEqual(["Running all tests", "Second run"]);
 // A title cuts a long command where the job's label leaves it room: the same command all the same.
 const many = `bun run test ${"--only one/two.test.ts ".repeat(8)}`, cut = (id: string, at: number, label: string, room: number): Entry => ({ kind: "note", id, ts_ms: at * MIN, source: "other", title: `Background job ${label} (${many.slice(0, room)}…`, body: "x" });
 expect(names([step("s1", 1, "First run", many), cut("a", 2, "job-9", 90), step("s2", 20, "", many), cut("b", 21, "job-10", 89)])).toEqual(["First run", "job-10"]);
 // A command that ends in a backslash, on many continued lines, is read at once.
 expect(names([step("s1", 1, "Listing", `find . -exec ls {} \\;${"\\\n".repeat(60)}echo done`), uncut("a", 2, "find . -exec ls {} \\;", "job-1")])).toEqual(["job-1"]);
 // The only step that fits started another job: no guess.
 expect(names([all, uncut("a", 2, "bun run test", "job-1"), uncut("b", 21, "bun run test", "job-2")])).toEqual(["Running all tests", "job-2"]);
 // Started again long after: the newest start, and each job keeps the step that started it.
 const later = step("s3", 20, "Testing the relay again", `${long} --filter Relay2`);
 expect(names([relay, report("a", 2, "built", "job-1", long), later, report("b", 21, "built", "job-2", long)])).toEqual(["Testing the relay", "Testing the relay again"]);
 // Two starts within minutes: the second job keeps its label, though the first has claimed one of them.
 expect(names([relay, report("a", 1, "built", "job-1", long), chat, report("b", 3, "built", "job-2", long)])).toEqual(["Testing the relay", "job-2"]);
 // A job keeps the step that started it while it runs, whatever starts later with the same command.
 const run = (id: string, at: number, intent: string) => step(id, at, intent, "bun run test"), told = (id: string, at: number, label: string, command = "bun run test") => uncut(id, at, command, label);
 expect(names([run("s1", 1, "First run"), told("a", 2, "job-1"), reply("r", 3), run("s2", 20, "Second run"), told("b", 21, "job-1"), told("c", 22, "job-2")])).toEqual(["First run", "First run", "Second run"]);
 // The same command in the foreground of a later script started no job.
 expect(names([all, step("s2", 20, "Committing", "cd /work\nbun run test\ngit commit -m done"), told("a", 21, "job-1")])).toEqual(["Running all tests"]);
 // A title that is not cut: a longer command that begins the same is another one.
 expect(names([one, uncut("a", 21, "bun run test")])).toEqual(["job-1"]);
 // It started the job if it sent the command to the background, however that is written.
 for (const script of ["cd /work; bun run test &", "(\ncd /work\nbun run test\n) &\necho started", "bun run test & disown", "cd /work && (bun run test\n) &"])
  expect(names([all, step("s2", 20, "Second run", script), uncut("a", 21, "bun run test")])).toEqual(["Second run"]);
 // Run in the foreground or only mentioned, it did not: not even when no other step is there.
 for (const script of ["cd /work\nbun run test &&\ngit commit -m done", "cd /work\nbun run test &> /tmp/out.log", "cd /work && bun run test | tail -5", "pgrep -f 'bun run test'", "ssh build 'bun run test' &", "echo bun run test \\& more"]) {
  expect(names([all, step("s2", 20, "Something else", script), uncut("a", 21, "bun run test")])).toEqual(["Running all tests"]);
  expect(names([step("s2", 20, "Something else", script), uncut("a", 21, "bun run test")])).toEqual(["job-1"]);
 }
 // A command that ends in a quote.
 const quoted = "ssh build 'tail -f /var/log/app.log'";
 expect(names([step("s1", 1, "Earlier run", quoted), step("s2", 20, "Second run", `cd /work\n${quoted} &`), uncut("a", 21, quoted)])).toEqual(["Second run"]);
 // The word that it ended, below a reply, still belongs to the step that started it.
 expect(names([run("s1", 1, "First run"), uncut("a", 2, "bun run test"), reply("r", 3), run("s2", 20, "Second run"), { ...uncut("z", 21, "bun run test"), title: "Background job job-1 (bun run test) has since ended" }, uncut("b", 22, "bun run test", "job-2")])).toEqual(["First run", "First run", "Second run"]);
 // A job that said it has ended is over: the next with its label has its own step.
 const over: Entry = { kind: "note", id: "z", ts_ms: 3 * MIN, source: "other", title: "Background job job-1 (bun run test) has since ended", body: "done" };
 expect(names([run("s1", 1, "First run"), uncut("a", 2, "bun run test"), over, reply("r", 4), run("s2", 20, "Second run"), uncut("b", 21, "bun run test")])).toEqual(["First run", "Second run"]);
 // One step that starts two jobs names both; neither takes an older step.
 const two = step("s2", 60, "Starting both loops", "(bun run loop-a) &\n(bun run loop-b) &"), old = step("s1", 1, "Trying loop b", "bun run loop-b");
 expect(names([old, two, told("a", 61, "job-1", "bun run loop-a"), told("b", 61, "job-2", "bun run loop-b")])).toEqual(["Starting both loops", "Starting both loops"]);
 // What stands between the command and its "&": its own ending, a semicolon, a line break. A quote it does not end in only mentions it.
 const sent = (command: string, line: string) => names([step("s1", 1, "Ran it before", command), step("s2", 30, "Sent it off", line), uncut("a", 31, command)])[0];
 expect(sent("for i in 1; do sleep 9; done", "(for i in 1; do sleep 9; done;) &\necho on")).toBe("Sent it off");
 expect(sent("bash -c 'sleep 90;'", "bash -c 'sleep 90;' &\necho on")).toBe("Sent it off");
 expect(sent("find . -exec ls {} \\;", "find . -exec ls {} \\; &\necho on")).toBe("Sent it off");
 expect(sent("bun run test:all", "bun run test:all \\\n &\necho on")).toBe("Sent it off");
 expect(sent("bash -c 'sleep 90'", "echo \"bash -c 'sleep 90'\" & true")).toBe("Ran it before");
 expect(sent("grep -c \"sleep 90\"", "echo 'grep -c \"sleep 90\"' & true")).toBe("Ran it before");
 // The same words for both starts: no doubt.
 expect(names([step("s1", 1, "Testing the relay", long), step("s2", 2, "Testing the relay", long), report("a", 3, "built", "job-1", long)])).toEqual(["Testing the relay"]);
});
test("other notes and a job that ended without a report stay as they were", () => {
 const note: Entry = { kind: "note", id: "n", ts_ms: MIN, source: "other", title: "Late LSP diagnostics arrived after the edit returned:", body: "hi" };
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
 expect(reportLine(report("a", 1, "251 of 340 passed\n… plus 12 not shown; read proc://fleet-job-7 for the output.\nIt matched too often: `notify` is off for it."))).toBe("251 of 340 passed");
});

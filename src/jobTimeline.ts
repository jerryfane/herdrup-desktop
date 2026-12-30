// What a background job reports while it runs, as one timeline in the chat (owner 2026-12-29, his
// pick 3): omp writes a note for every new matching line, which used to be a card each.
import { isStepFailed } from "./activityWords";
import { jobWords, serviceEnd, serviceEnds } from "./chatJob";
import { agentMessageRows } from "./agentMessages";
import { helperTeams, movesOn } from "./helperTeam";
import { chatShowDetails, foldAgentMessages } from "./chatPreference";
import { chatDuration, groupTranscript, workGroupHolding, type ChatRow, type Entry, type JobRow, type TeamRow, type TranscriptSubagent, type TranscriptWorking } from "./interactionModel";

/** What one job reported in a note: `entry` is the note, or the job's part of a note about several.
 *  `label` is omp's, `command` as far as a title holds it. */
interface Report { entry: Entry; label: string; command: string; ended: boolean }
const RUNNING = "is still running", ENDED = "has since ended";
/** herdr's cut of a title (NOTE_TITLE_MAX_CHARS). */
const TITLE_MAX = 120;
const PART = /^(?:Background job \S+ \(.*\)|Supervised process \S+) (?:is still running|has since ended)\b.*$/gm;

/** What a report's first line says. A job's line changes behind its command as the job ends, also
 *  where the title is cut within those words, so they are no part of the command. */
function readHead(line: string): Omit<Report, "entry"> | null {
 const service = /^Supervised process (\S+) (is still running|has since ended)\b/.exec(line);
 if (service) return { label: service[1]!, command: "", ended: service[2] === ENDED };
 const ended = line.includes(`) ${ENDED}`), chars = Array.from(line);
 const job = /^Background job (\S+) \(([\s\S]*)$/.exec(chars.length > TITLE_MAX ? `${chars.slice(0, TITLE_MAX - 1).join("")}…` : line);
 if (!job) return null;
 let command = job[2]!;
 const state = command.search(/\) (?:is still running|has since ended)\b/);
 if (state >= 0) command = command.slice(0, state);
 else if (command.endsWith("…")) {
  const at = command.lastIndexOf(") "), cut = command.slice(at + 2, -1);
  if (at >= 0 && (RUNNING.startsWith(cut) || ENDED.startsWith(cut))) command = command.slice(0, at);
 }
 return { label: job[1]!, command, ended };
}
const reports = new WeakMap<Entry, readonly Report[]>();
/** The reports a note holds: omp puts those of several jobs into one, each under its own line. */
function reported(entry: Entry): readonly Report[] {
 if (entry.kind !== "note" || (entry.source ?? "other") !== "other") return [];
 const known = reports.get(entry);
 if (known) return known;
 const found: Report[] = [], head = readHead(entry.title ?? "");
 if (head) {
  const body = entry.body ?? "", lines = [...body.matchAll(PART)];
  found.push({ ...head, entry: lines.length ? { ...entry, body: body.slice(0, lines[0]!.index).trim() } : entry });
  lines.forEach((line, i) => found.push({ ...readHead(line[0])!, entry: { ...entry, id: `${entry.id}/${i + 1}`, title: line[0], body: body.slice(line.index + line[0].length, lines[i + 1]?.index).trim() } }));
 }
 reports.set(entry, found);
 return found;
}
/** The labels of the jobs an ending is about, each with the note that says how it ended, if one
 *  tells only that. */
function endings(entry: Entry): { label: string; end?: Entry }[] {
 if (entry.kind !== "note") return [];
 const services = serviceEnds(entry);
 if (services.length) return services.map(end => ({ label: serviceEnd(end)!.name, end }));
 if (entry.source !== "async_result") return [];
 const one = /^Background job (\S+) (?:\(|has )/.exec(entry.title ?? "")?.[1];
 return one ? [{ label: one, end: entry }] : [...(entry.body ?? "").matchAll(/^── Job (\S+) \(/gm)].map(match => ({ label: match[1]! }));
}

/** The step that started a job, by its first report. Looked for again only once an older page has
 *  arrived. */
const starts = new WeakMap<Entry, { oldest: string; step: Entry | null }>();
/** A command without what differs between what the agent wrote and a title: the title holds it as
 *  bash prints it again, with other line breaks (spelled "\n"), spaces and semicolons. */
const IGNORED = String.raw`\\n|[\s;\\"']`, ignored = new RegExp(IGNORED, "g");
const bare = (command: string) => command.replace(ignored, "");
const details = new WeakMap<Entry, string>();
function bareDetail(step: Entry): string {
 let known = details.get(step);
 if (known === undefined) details.set(step, known = bare(step.detail ?? ""));
 return known;
}
/** Finds `whole` (a bare command) where the agent sent it to the background: a single "&" follows
 *  ("&&" runs it in the foreground, and so does "&>", which names a file for its output). A quote or
 *  a backslash before the "&" is one that `command` ends in, or the line only mentions the command. */
function inBackground(whole: string, command: string): RegExp {
 const close = [`"`, `'`, "\\"].filter(mark => /(?:\\n|[\s;)&\\"'])*$/.exec(command)![0].replaceAll("\\n", "").includes(mark)).join("").replace("\\", "\\\\");
 // Each character matches in one way only, or a run of continued lines takes for ever.
 const continued = close.includes("\\") ? "" : "\\\\\\n|";
 return new RegExp(`${[...whole].map(letter => letter.replace(/[\\^$.*+?()[\]{}|/-]/g, "\\$&")).join(`(?:${IGNORED})*`)}(?:\\\\n|${continued}[\\s;)${close}])*&(?![&>])`);
}
const MIN_COMMAND = 8, RIVAL_MS = 5 * 60_000;
/** The job's name is what the agent said it was doing as it started it: a label ("fleet-job-7")
 *  says little. The newest step that is the command the title holds, or sent it to the
 *  background; where the title is cut, one that holds all of it will do. Not if it started another job
 *  with this command (`claimed`) or one that fits as well began within RIVAL_MS before it.
 *  The start time comes from it too, so the label is better than a guess: of 282 real jobs 192 get
 *  their name, 5 another's, 85 the label. */
function startedBy(entries: readonly Entry[], at: number, first: Entry, label: string, command: string, claimed: Claims): Entry | null {
 const oldest = entries[0]!.id, known = starts.get(first);
 if (known?.oldest === oldest) return known.step;
 const trimmed = (text: string) => bare(text).replace(/^\(+/, "").replace(/[)&]+$/, "");
 const whole = trimmed(command.split("…")[0]!);
 // Only a title that is not cut says where the command ends. A step that ran it in the foreground,
 // ran a longer one or only mentions it did not start the job.
 const background = command.includes("…") ? null : inBackground(whole, command);
 const wholes: Entry[] = [];
 if (whole.length >= MIN_COMMAND) for (let i = at - 1; i >= 0; i--) {
  const entry = entries[i]!;
  if (entry.kind !== "step" || !entry.intent?.trim() || !entry.detail) continue;
  if (bareDetail(entry).includes(whole) && (!background || trimmed(entry.detail) === whole || background.test(entry.detail))) wholes.push(entry);
 }
 // A step that started another job may have started this one too, or not: no guess at an older one.
 const taken = wholes[0] && claimed.get(wholes[0].id)?.some(job => job.label !== label && sameCommand(job.command, command));
 const newest = taken ? undefined : wholes[0];
 const rival = newest && wholes.some(entry => entry.intent!.trim() !== newest.intent!.trim() && newest.ts_ms - entry.ts_ms < RIVAL_MS);
 const step = !newest || rival ? null : newest;
 starts.set(first, { oldest, step });
 return step;
}

/** The jobs a step started, by its id: it can start several, each with a command of its own. */
type Claims = Map<string, { label: string; command: string }[]>;
/** Where a title cuts a command depends on the job's label, so only what both hold is compared. */
function sameCommand(a: string, b: string): boolean {
 const starts = (long: string, cut: string) => cut.includes("…") && long.startsWith(cut.split("…")[0]!);
 return a === b || starts(a, b) || starts(b, a);
}

export interface JobTimelines {
 /** The timelines by the note with their first report, whose place in the chat they take. */
 rows: Map<string, JobRow[]>;
 /** The entries without the later reports and endings a timeline holds. */
 entries: Entry[];
 /** The timeline of each report and ending. */
 holders: Map<string, string>;
}
/** A job's reports share one timeline until the chat says something else: a report after that
 *  begins a new one below it. Work, a plan and other agents' messages in between do not end it. */
export function jobTimelines(entries: Entry[], working: boolean): JobTimelines {
 const rows = new Map<string, JobRow[]>(), holders = new Map<string, string>(), held = new Set<Entry>();
 const open = new Map<string, { row: JobRow; last: Report }>(), claimed: Claims = new Map();
 /** The step of each job that has not ended: no later step can have started it. */
 const started = new Map<string, { command: string; step: Entry | null }>();
 entries.forEach((entry, at) => {
  const reports = reported(entry);
  if (reports.length) {
   const begun: JobRow[] = [];
   for (const report of reports) {
    const job = open.get(report.label);
    // A report can be the last word: a supervised process that ended just after it.
    const endMs = report.ended ? entry.ts_ms : undefined;
    const known = started.get(report.label);
    if (report.ended) started.delete(report.label);
    if (job?.last.command === report.command) { job.row.reports.push(report.entry); job.row.endMs = endMs; job.last = report; holders.set(report.entry.id, job.row.id); continue; }
    const step = known?.command === report.command ? known.step : startedBy(entries, at, report.entry, report.label, report.command, claimed);
    if (step) claimed.set(step.id, [...claimed.get(step.id) ?? [], { label: report.label, command: report.command }]);
    if (!report.ended) started.set(report.label, { command: report.command, step });
    const row: JobRow = { kind: "job", id: report.entry.id, name: step?.intent?.trim() || report.label, reports: [report.entry], startMs: step?.ts_ms ?? 0, endMs, running: false };
    begun.push(row); holders.set(row.id, row.id); open.set(report.label, { row, last: report });
   }
   if (begun.length) rows.set(entry.id, begun); else held.add(entry);
   return;
  }
  const ended = endings(entry);
  let told = 0;
  for (const { label, end } of ended) {
   started.delete(label);
   const row = open.get(label)?.row;
   if (!row) continue;
   row.endMs = entry.ts_ms; open.delete(label);
   if (end) { row.end = end; holders.set(end.id, row.id); told++; }
  }
  // The timelines say all of it, or the note stays: it also tells of a job without one.
  if (told && told === ended.length) held.add(entry);
  if (movesOn(entry)) open.clear();
 });
 if (working) for (const { row, last } of open.values()) row.running = !last.ended;
 return { rows, entries: held.size ? entries.filter(entry => !held.has(entry)) : entries, holders };
}
/** The key of the timeline, helpers' card or work group (workGroupHolding) that holds entry `id`:
 *  an older page with an earlier report of the same job, an earlier message or an earlier step of
 *  the same run rekeys it. */
export function rowHolding(all: Entry[], id: string): string | null {
 const teams = helperTeams(all, []), { entries, holders } = jobTimelines(teams.entries, false);
 return teams.holders.get(id) ?? holders.get(id) ?? workGroupHolding(entries, id);
}

/** The rows of a chat. `agents`: the helpers herdr lists for it. */
export function transcriptRows(all: Entry[], working: boolean | TranscriptWorking | null | undefined, agents: readonly TranscriptSubagent[] = []): ChatRow[] {
 const teams = helperTeams(all, agents), { rows, entries } = jobTimelines(teams.entries, !!working), showDetails = chatShowDetails();
 const grouped = groupTranscript(entries, working);
 return agentMessageRows(rows.size || teams.rows.size ? placed(grouped, rows, teams.rows, showDetails) : grouped, foldAgentMessages());
}
/** `rows` with the timelines and the helpers' cards in their places, and without the lines that
 *  only say the agent waited while the jobs above ran, unless the reader asked for every step. */
function placed(rows: readonly ChatRow[], jobs: ReadonlyMap<string, readonly JobRow[]>, teams: ReadonlyMap<string, TeamRow>, showDetails: boolean): ChatRow[] {
 const out: ChatRow[] = [];
 let until = -1;
 for (const row of rows) {
  const begun = row.kind === "entry" ? jobs.get(row.id) : undefined;
  if (begun) { for (const job of begun) { until = Math.max(until, job.endMs ?? Infinity); out.push(job); } continue; }
  const team = row.kind === "entry" ? teams.get(row.id) : undefined;
  if (team) { out.push(team); continue; }
  if (row.kind === "work") {
   if (!showDetails && !row.live && !row.thoughts.length && row.steps.length && row.steps.every(step => step.tool === "wait" && step.ts_ms <= until && !isStepFailed(step))) continue;
  } else if (row.kind !== "entry" || row.entry.kind !== "note" && row.entry.kind !== "plan") until = -1;
  out.push(row);
 }
 return out;
}

/** omp's own last lines under what the job wrote. */
const TRAILER = /^(?:… plus \d+ not shown\b|It matched too often: )/;
/** A report in a line: the newest of what the job wrote. */
export function reportLine(entry: Entry): string {
 const lines = (entry.body ?? "").split("\n").map(line => line.trim()).filter(line => line && !TRAILER.test(line));
 return lines.at(-1)?.slice(0, 300) ?? "New output";
}
/** The reports a timeline shows, and how many it folds between the first and the latest: a job
 *  that ended needs only its last. */
export function shownReports(row: JobRow): { before: Entry[]; folded: Entry[]; after: Entry[] } {
 const { reports } = row, latest = row.end ? 1 : 3;
 // Never a fold for one report: its line would be as long.
 if (reports.length <= latest + 2) return { before: reports, folded: [], after: [] };
 return { before: reports.slice(0, 1), folded: reports.slice(1, -latest), after: reports.slice(-latest) };
}
/** What stands after the job's name. */
export function jobSince(row: JobRow, now = Date.now()): string {
 const last = (row.end ?? row.reports.at(-1)!).ts_ms, until = row.running ? Math.max(last, now) : last;
 const took = row.startMs > 0 && until > row.startMs ? chatDuration(until - row.startMs) : "";
 return row.end ? took && `took ${took}` : !row.running ? "" : took ? `running for ${took}` : "running";
}

const SVG = "http://www.w3.org/2000/svg";
/** The mark of how a job ended, or of a notice. */
export function jobMark(outcome: "done" | "failed" | "unknown" | "notice"): SVGElement {
 const mark = document.createElementNS(SVG, "svg"), path = document.createElementNS(SVG, "path");
 mark.setAttribute("viewBox", "0 0 16 16"); mark.setAttribute("aria-hidden", "true");
 for (const [name, value] of [["fill", "none"], ["stroke", "currentColor"], ["stroke-width", "1.5"], ["stroke-linecap", "round"], ["stroke-linejoin", "round"], ["d", { done: "M3.2 8.6l3 3 6.6-7", failed: "M4 4l8 8M12 4l-8 8", unknown: "M4 8h8", notice: "M8 7.4v3.4M8 5.2v.01M8 1.9a6.1 6.1 0 1 0 0 12.2 6.1 6.1 0 0 0 0-12.2" }[outcome]]] as const) path.setAttribute(name, value);
 mark.append(path); return mark;
}
function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text?: string): HTMLElementTagNameMap[K] {
 const node = document.createElement(tag);
 if (className) node.className = className;
 if (text !== undefined) node.textContent = text;
 return node;
}
let counting: number | undefined;
/** A running job's time goes on between two reports, which is when nothing else redraws its row. */
function keepCounting() {
 counting ??= window.setInterval(() => {
  for (const since of document.querySelectorAll<HTMLElement>(".chat-timeline-since")) {
   const row = runningRows.get(since);
   if (row) since.textContent = jobSince(row);
  }
 }, 15_000);
}
const runningRows = new WeakMap<HTMLElement, JobRow>();
/** `open` shows a report whole. */
export function renderJobTimeline(row: JobRow, open: (entry: Entry, title: string) => void): HTMLElement {
 const root = el("section", "chat-timeline"), head = el("p", "chat-timeline-head"), rail = el("ol", "chat-timeline-rail");
 head.append(el("b", "", row.name));
 const since = jobSince(row);
 if (since) {
  const words = el("span", "chat-timeline-since", since); head.append(words);
  if (row.running) { runningRows.set(words, row); keepCounting(); }
 }
 const latest = row.reports.at(-1)!;
 const clock = (entry: Entry) => entry.ts_ms > 0 ? new Date(entry.ts_ms).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }) : "";
 const longest = Math.max(...[...row.reports, ...(row.end ? [row.end] : [])].map(entry => clock(entry).length));
 if (longest) root.style.setProperty("--timeline-time", `${longest - 0.6}ch`);
 const line = (entry: Entry, text: string, mark: Element, title: string): HTMLElement => {
  const item = el("li"), press = el("button", "chat-timeline-report"), place = el("span", "chat-timeline-mark");
  press.type = "button"; press.addEventListener("click", () => open(entry, title));
  place.append(mark);
  press.append(place, el("time", "chat-timeline-time", clock(entry)), el("span", "chat-timeline-text", text)); item.append(press);
  if (entry === (row.end ?? latest)) item.className = "is-latest";
  return item;
 };
 const dot = (state = "") => el("i", `chat-timeline-dot${state}`);
 const report = (entry: Entry) => line(entry, reportLine(entry), dot(row.running && entry === latest ? " is-running" : ""), row.name);
 const { before, folded, after } = shownReports(row);
 rail.append(...before.map(report));
 if (folded.length) {
  const more = el("li"), fold = el("details", "chat-timeline-more"), summary = el("summary"), place = el("span", "chat-timeline-mark");
  place.append(dot());
  const chevron = el("span", "chat-quiet-chevron"); chevron.setAttribute("aria-hidden", "true");
  summary.append(place, el("span", "chat-timeline-time"), el("span", "chat-timeline-text", `${folded.length} more reports`), chevron);
  const list = el("ol", "chat-timeline-rail"); list.append(...folded.map(report));
  fold.append(summary, list); more.append(fold); rail.append(more);
 }
 rail.append(...after.map(report));
 if (row.end) {
  const { ending, outcome, text } = jobWords(row.end);
  rail.append(line(row.end, ending.charAt(0).toUpperCase() + ending.slice(1), jobMark(outcome), text));
 }
 root.append(head, rail); return root;
}

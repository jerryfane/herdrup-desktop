// What a background job reports while it runs, as one timeline in the chat (owner 2026-12-29, his
// pick 3): omp writes a note for every new matching line, which used to be a card each.
import { isStepFailed } from "./activityWords";
import { jobWords } from "./chatJob";
import { agentMessageRows } from "./agentMessages";
import { chatShowDetails, foldAgentMessages } from "./chatPreference";
import { chatDuration, groupTranscript, runPart, workGroupHolding, type ChatRow, type Entry, type JobRow, type TranscriptWorking } from "./interactionModel";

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
/** The labels of the jobs an ending is about. */
function endedLabels(entry: Entry): string[] {
 if (entry.kind !== "note" || entry.source !== "async_result") return [];
 const one = /^Background job (\S+) (?:\(|has )/.exec(entry.title ?? "")?.[1];
 return one ? [one] : [...(entry.body ?? "").matchAll(/^── Job (\S+) \(/gm)].map(match => match[1]!);
}

/** The step that started a job, by its first report. A step not found is looked for again only
 *  once an older page has arrived. */
const starts = new WeakMap<Entry, { oldest: string; step: Entry | null }>();
/** The job's name is what the agent said it was doing as it started it: a label ("fleet-job-7")
 *  says little. The title holds the command's first line, its line breaks spelled out and its end
 *  cut. */
function startedBy(entries: readonly Entry[], at: number, first: Entry, command: string): Entry | null {
 const oldest = entries[0]!.id, known = starts.get(first);
 if (known && (known.step || known.oldest === oldest)) return known.step;
 const line = command.split(/\\n|\n|…/)[0]!.replace(/^[\s(]+/, "").replace(/[\s)]+$/, "");
 let step: Entry | null = null;
 if (line.length >= 12) for (let i = at - 1; i >= 0 && !step; i--) {
  const entry = entries[i]!;
  if (entry.kind === "step" && entry.intent?.trim() && entry.detail?.includes(line)) step = entry;
 }
 starts.set(first, { oldest, step });
 return step;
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
 const open = new Map<string, { row: JobRow; last: Report }>();
 entries.forEach((entry, at) => {
  const reports = reported(entry);
  if (reports.length) {
   const begun: JobRow[] = [];
   for (const report of reports) {
    const job = open.get(report.label);
    // A supervised process has no ending note of its own: its last report says it.
    const endMs = report.ended ? entry.ts_ms : undefined;
    if (job?.last.command === report.command) { job.row.reports.push(report.entry); job.row.endMs = endMs; job.last = report; holders.set(report.entry.id, job.row.id); continue; }
    const step = startedBy(entries, at, report.entry, report.command);
    const row: JobRow = { kind: "job", id: report.entry.id, name: step?.intent?.trim() || report.label, reports: [report.entry], startMs: step?.ts_ms ?? 0, endMs, running: false };
    begun.push(row); holders.set(row.id, row.id); open.set(report.label, { row, last: report });
   }
   if (begun.length) rows.set(entry.id, begun); else held.add(entry);
   return;
  }
  const ended = endedLabels(entry);
  for (const label of ended) {
   const row = open.get(label)?.row;
   if (!row) continue;
   row.endMs = entry.ts_ms; open.delete(label);
   if (ended.length === 1) { row.end = entry; held.add(entry); holders.set(entry.id, row.id); }
  }
  if (entry.kind !== "note" && entry.kind !== "plan" && runPart(entry) === "row" && !(entry.kind === "turn_end" && entry.status === "done")) open.clear();
 });
 if (working) for (const { row, last } of open.values()) row.running = !last.ended;
 return { rows, entries: held.size ? entries.filter(entry => !held.has(entry)) : entries, holders };
}
/** The key of the timeline or work group (workGroupHolding) that holds entry `id`: an older page
 *  with an earlier report of the same job, or an earlier step of the same run, rekeys it. */
export function rowHolding(all: Entry[], id: string): string | null {
 const { entries, holders } = jobTimelines(all, false);
 return holders.get(id) ?? workGroupHolding(entries, id);
}

/** The rows of a chat. */
export function transcriptRows(all: Entry[], working: boolean | TranscriptWorking | null | undefined): ChatRow[] {
 const { rows, entries } = jobTimelines(all, !!working), showDetails = chatShowDetails();
 const grouped = groupTranscript(entries, working);
 return agentMessageRows(rows.size ? placed(grouped, rows, showDetails) : grouped, foldAgentMessages());
}
/** `rows` with the timelines in their places, and without the lines that only say the agent waited
 *  while the jobs above ran, unless the reader asked for every step. */
function placed(rows: readonly ChatRow[], jobs: ReadonlyMap<string, readonly JobRow[]>, showDetails: boolean): ChatRow[] {
 const out: ChatRow[] = [];
 let until = -1;
 for (const row of rows) {
  const begun = row.kind === "entry" ? jobs.get(row.id) : undefined;
  if (begun) { for (const job of begun) { until = Math.max(until, job.endMs ?? Infinity); out.push(job); } continue; }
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
export function jobSince(row: JobRow): string {
 const until = (row.end ?? row.reports.at(-1)!).ts_ms, took = row.startMs > 0 && until > row.startMs ? chatDuration(until - row.startMs) : "";
 return row.end ? took && `took ${took}` : !row.running ? "" : took ? `running for ${took}` : "running";
}

const SVG = "http://www.w3.org/2000/svg";
/** The mark of how a job ended. */
export function jobMark(outcome: "done" | "failed" | "unknown"): SVGElement {
 const mark = document.createElementNS(SVG, "svg"), path = document.createElementNS(SVG, "path");
 mark.setAttribute("viewBox", "0 0 16 16"); mark.setAttribute("aria-hidden", "true");
 for (const [name, value] of [["fill", "none"], ["stroke", "currentColor"], ["stroke-width", "1.5"], ["stroke-linecap", "round"], ["stroke-linejoin", "round"], ["d", { done: "M3.2 8.6l3 3 6.6-7", failed: "M4 4l8 8M12 4l-8 8", unknown: "M4 8h8" }[outcome]]] as const) path.setAttribute(name, value);
 mark.append(path); return mark;
}
function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text?: string): HTMLElementTagNameMap[K] {
 const node = document.createElement(tag);
 if (className) node.className = className;
 if (text !== undefined) node.textContent = text;
 return node;
}
/** `open` shows a report whole. */
export function renderJobTimeline(row: JobRow, open: (entry: Entry, title: string) => void): HTMLElement {
 const root = el("section", "chat-timeline"), head = el("p", "chat-timeline-head"), rail = el("ol", "chat-timeline-rail");
 head.append(el("b", "", row.name));
 const since = jobSince(row);
 if (since) head.append(el("span", "", since));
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

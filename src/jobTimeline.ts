// What a background job reports while it runs, as one timeline in the chat (owner 2026-12-29, his
// pick 3): omp writes a note for every new matching line, which used to be a card each.
import { jobWords } from "./chatJob";
import { agentMessageRows } from "./agentMessages";
import { chatShowDetails, foldAgentMessages } from "./chatPreference";
import { chatDuration, groupTranscript, runPart, type ChatRow, type Entry, type JobRow, type TranscriptWorking } from "./interactionModel";

/** omp's label of the job a report is about, and its command as far as the title holds it. */
function reported(entry: Entry): { label: string; command: string } | null {
 if (entry.kind !== "note" || (entry.source ?? "other") !== "other") return null;
 const title = entry.title ?? "";
 const job = /^Background job (\S+) \(([\s\S]*)$/.exec(title);
 if (job) return { label: job[1]!, command: job[2]! };
 const service = /^Supervised process (\S+) (?:is still running|has since ended)\b/.exec(title);
 return service && { label: service[1]!, command: "" };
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
function startedBy(entries: readonly Entry[], at: number, command: string): Entry | null {
 const oldest = entries[0]!.id, first = entries[at]!, known = starts.get(first);
 if (known && (known.step || known.oldest === oldest)) return known.step;
 const line = command.split(/\\n|\n|…/)[0]!.replace(/^[\s(]+/, "").replace(/\) (?:is still running|has since ended)\b.*$/, "").replace(/[\s)]+$/, "");
 let step: Entry | null = null;
 if (line.length >= 12) for (let i = at - 1; i >= 0 && !step; i--) {
  const entry = entries[i]!;
  if (entry.kind === "step" && entry.intent?.trim() && entry.detail?.includes(line)) step = entry;
 }
 starts.set(first, { oldest, step });
 return step;
}

export interface JobTimelines {
 /** Each timeline by its first report, whose place in the chat it takes. */
 rows: Map<string, JobRow>;
 /** The entries without the later reports and endings a timeline holds. */
 entries: Entry[];
}
/** A job's reports share one timeline until the chat says something else: a report after that
 *  begins a new one below it. Work and other agents' messages in between do not end it. */
export function jobTimelines(entries: Entry[], working: boolean): JobTimelines {
 const rows = new Map<string, JobRow>(), open = new Map<string, { row: JobRow; command: string }>(), held = new Set<Entry>();
 entries.forEach((entry, at) => {
  const report = reported(entry);
  if (report) {
   const last = open.get(report.label);
   if (last && !last.row.end && last.command === report.command) { last.row.reports.push(entry); held.add(entry); return; }
   const step = startedBy(entries, at, report.command);
   const row: JobRow = { kind: "job", id: entry.id, name: step?.intent?.trim() || report.label, reports: [entry], startMs: step?.ts_ms ?? 0, running: false };
   rows.set(entry.id, row); open.set(report.label, { row, command: report.command });
   return;
  }
  const ended = endedLabels(entry);
  if (ended.length === 1) {
   const row = open.get(ended[0]!)?.row;
   if (row && !row.end) { row.end = entry; held.add(entry); }
  }
  for (const label of ended) open.delete(label);
  if (entry.kind !== "note" && runPart(entry) === "row" && !(entry.kind === "turn_end" && entry.status === "done")) open.clear();
 });
 if (working) for (const { row } of open.values()) row.running = !/ has since ended\b/.test(row.reports.at(-1)!.title ?? "");
 return { rows, entries: held.size ? entries.filter(entry => !held.has(entry)) : entries };
}

/** The rows of a chat. */
export function transcriptRows(all: Entry[], working: boolean | TranscriptWorking | null | undefined): ChatRow[] {
 const { rows, entries } = jobTimelines(all, !!working), showDetails = chatShowDetails();
 const grouped = groupTranscript(entries, working);
 return agentMessageRows(rows.size ? placed(grouped, rows, showDetails) : grouped, foldAgentMessages());
}
/** `rows` with the timelines in their places, and without the lines that only say the agent waited
 *  for them, unless the reader asked for every step. */
function placed(rows: readonly ChatRow[], jobs: ReadonlyMap<string, JobRow>, showDetails: boolean): ChatRow[] {
 const out: ChatRow[] = [];
 let below = false;
 for (const row of rows) {
  const job = row.kind === "entry" ? jobs.get(row.id) : undefined;
  if (job) { below = true; out.push(job); continue; }
  if (row.kind === "work") {
   if (below && !showDetails && !row.live && row.steps.length && row.steps.every(step => step.tool === "wait" && step.status !== "error" && step.status !== "failed")) continue;
  } else if (row.kind !== "entry" || row.entry.kind !== "note") below = false;
  out.push(row);
 }
 return out;
}

/** A report in a line: the newest of what the job wrote. */
export function reportLine(entry: Entry): string {
 const lines = (entry.body ?? "").split("\n").map(line => line.trim()).filter(Boolean);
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
  const words = jobWords(row.end), text = words.text.replace(/^Background job /, "");
  rail.append(line(row.end, text.charAt(0).toUpperCase() + text.slice(1), jobMark(words.outcome), words.text));
 }
 root.append(head, rail); return root;
}

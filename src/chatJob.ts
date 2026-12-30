// A background job's result in a chat, in words (owner 2026-12-29): the note holds the command and
// what it wrote, the chat's line only how it ended.
import type { Entry } from "./interactionModel";

type JobEnd = "completed" | "failed" | "cancelled";

/** How one job ended by its part of the note's text, for a server that does not say
 *  (`job_statuses`). omp closes a job's text with lines in brackets, a failed command's code or
 *  its timeout among them. A command left running says it on its first line ("exit 1", "timed out
 *  after 6s", "killed by TERM", "cancelled") and closes with "Output: <where it is>" if it wrote
 *  any; without that line, the first one is the command's own. Null where no such line tells,
 *  which is not a success: most texts just end. */
function endInText(part: string): JobEnd | null {
 const lines = part.replace(/^\s*Resume your work[^\n]*/, "").trim().split("\n").map(line => line.trim());
 for (let i = lines.length - 1; i >= 0; i--) {
  const line = lines[i]!, code = /^\[exit code (\d+)\]$/.exec(line)?.[1];
  if (code !== undefined) return Number(code) === 0 ? "completed" : "failed";
  if (timedOut(line)) return "failed";
  if (line && !/^\[.*\]$/.test(line)) break;
 }
 const first = lines[0]!;
 if (timedOut(first)) return "failed";
 if (lines.length > 1 && !lines.at(-1)!.startsWith("Output: ")) return null;
 const code = /^exit (\d+)$/.exec(first)?.[1];
 if (code !== undefined) return Number(code) === 0 ? "completed" : "failed";
 if (first === "cancelled") return "cancelled";
 return /^(?:timed out after [\d.]+s|killed by [A-Z]+\d*)$/.test(first) ? "failed" : null;
}

const timedOut = (line: string): boolean => /^\[(?:command )?timed out after .*\]$/i.test(line);

/** The end of a supervised process, which omp tells in the title of a note of its own. */
export function serviceEnd(entry: Entry): { name: string; end: JobEnd | null } | null {
 const [, name, verb, code] = /^Supervised process (\S+) (exited|failed)\b(?: with exit code (-?\d+))?/.exec(entry.title ?? "") ?? [];
 return name ? { name, end: verb === "failed" || (code && Number(code) !== 0) ? "failed" : code ? "completed" : null } : null;
}

/** The parts of a note that omp put together from several, each a note of its own: what stands before
 *  the first line `heads` matches, then one per such line. A note without such a line is its own part. */
export function noteParts(entry: Entry, heads: RegExp): [Entry, ...Entry[]] {
 const body = entry.body ?? "", lines = [...body.matchAll(heads)];
 if (!lines.length) return [entry];
 return [{ ...entry, body: body.slice(0, lines[0]!.index).trim() },
  ...lines.map((line, i) => ({ ...entry, id: `${entry.id}/${i + 1}`, title: line[0], body: body.slice(line.index + line[0].length, lines[i + 1]?.index).trim() }))];
}

const SERVICE_END = /^Supervised process \S+ (?:exited|failed)\b.*$/gm;
const serviceParts = new WeakMap<Entry, readonly Entry[]>();
/** The endings of supervised processes a note holds, each as a note of its own: omp puts those that
 *  come together into one, a line each. */
export function serviceEnds(entry: Entry): readonly Entry[] {
 if (!serviceEnd(entry)) return [];
 const known = serviceParts.get(entry);
 if (known) return known;
 const parts = noteParts(entry, SERVICE_END);
 serviceParts.set(entry, parts);
 return parts;
}

/** What a notice only the agent needed says in a line: omp's own words, without the end that leads
 *  to the text under them. */
export function noticeWords(entry: Entry): string {
 const title = (entry.title ?? "").trim(), services = serviceEnds(entry);
 if (services.length > 1) {
  const failed = services.filter(part => serviceEnd(part)!.end === "failed").length;
  return `${services.length} supervised processes ended${failed ? `, ${failed} failed` : ""}`;
 }
 if (title.startsWith("Late LSP diagnostics")) return "Code check finished";
 return `${title.replace(/:$/, "") || "Notice"}${entry.from ? ` · from ${entry.from}` : ""}`;
}
/** How the job or jobs of an `async_result` note, or a supervised process, ended. `outcome` is "unknown" when nothing says
 *  how one of them did, unless another is known to have failed. `ending` is the word for it. */
export function jobWords(entry: Entry): { text: string; ending: string; outcome: "done" | "failed" | "unknown" } {
 const many = Number(/^(\d+) background jobs\b/i.exec(entry.title ?? "")?.[1] ?? 1);
 const service = serviceEnd(entry), statuses = service ? [service.end] : entry.job_statuses ?? [];
 const parts = many > 1 ? (entry.body ?? "").split(/^── Job [^\n]*$/m).slice(1) : [entry.body ?? ""];
 const ends: readonly (string | null)[] = statuses.length === many ? statuses : parts.length <= many ? parts.map(endInText) : [];
 const count = (end: JobEnd): number => ends.filter(e => e === end).length;
 const failed = count("failed"), stopped = count("cancelled"), known = count("completed") + failed + stopped === many;
 const done = known && !stopped, outcome = failed ? "failed" : done ? "done" : "unknown", verb = done ? "finished" : "ended";
 if (many > 1) return { text: `${many} background jobs ${verb}${failed ? `, ${failed} failed` : ""}${stopped ? `, ${stopped} stopped` : ""}`, ending: verb, outcome };
 const ending = failed ? "failed" : stopped ? "stopped" : verb;
 return { text: `Background job ${ending}`, ending, outcome };
}

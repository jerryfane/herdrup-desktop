import table from "./activityWords.json";
import { liveWorkSteps, type ChatRow, type TranscriptWorking, type WorkRow } from "./interactionModel";

export interface ActivityStepLike {
  tool?: string | null;
  status?: string | null;
  error?: string | null;
}

interface ActivityGroup {
  id: string;
  one: string;
  many: string;
  live: string;
  tools: readonly string[];
}

const GROUPS: readonly ActivityGroup[] = table.groups;
const OTHER_GROUP: ActivityGroup = GROUPS.find(g => g.id === "other") ?? {
  id: "other",
  one: "used a tool",
  many: "used {n} tools",
  live: "Using a tool",
  tools: [],
};

const TOOL_TO_GROUP = new Map<string, ActivityGroup>();
for (const group of GROUPS) {
  for (const name of group.tools) {
    TOOL_TO_GROUP.set(name.toLowerCase(), group);
  }
}

const SHELL_SYNTAX = /[|&;`$><=]/;
const CLI_FLAG = /(?:^|\s)--?[a-zA-Z0-9]/;
const FILE_EXT_TOKEN = /^[\w.~/@-]+\.[a-zA-Z0-9]{1,5}$/;
const PATH_TOKEN = /^(?:\/|~\/|\.\.?\/|[a-zA-Z]:\\)/;

function classifyTool(rawTool?: string | null): ActivityGroup {
  const normalized = (rawTool ?? "").trim().toLowerCase();
  if (!normalized) return OTHER_GROUP;
  const direct = TOOL_TO_GROUP.get(normalized);
  if (direct) return direct;
  for (const prefix of table.mcpPrefixes) {
    if (normalized.startsWith(prefix)) return OTHER_GROUP;
  }
  return OTHER_GROUP;
}

export function isStepFailed(step: ActivityStepLike): boolean {
  const status = (step.status ?? "").trim().toLowerCase();
  if (status === "error" || status === "failed") return true;
  return typeof step.error === "string" && step.error.trim().length > 0;
}

function capitalize(text: string): string {
  return text ? text[0]!.toUpperCase() + text.slice(1) : text;
}

function formatFailedCount(failedCount: number): string {
  return failedCount === 1
    ? table.failedOne
    : table.failedMany.replace("{n}", String(failedCount));
}

function normalizeForCommandMatch(text: string): string {
  return text.trim().replace(/\s+/g, " ").toLowerCase();
}

function isCommandBoundary(ch: string | undefined): boolean {
  return ch === undefined || /[\s/\-=:;]/.test(ch);
}

/** Reject an intent that equals or starts the step's own command/detail (or the reverse). */
function matchesStepDetail(intent: string, detail?: string | null): boolean {
  const normDetail = normalizeForCommandMatch(detail ?? "");
  if (!normDetail) return false;
  const rawIntent = normalizeForCommandMatch(intent);
  if (!rawIntent) return false;
  const trimmed = rawIntent.endsWith("...")
    ? rawIntent.slice(0, -3).trimEnd()
    : rawIntent.endsWith("…")
      ? rawIntent.slice(0, -1).trimEnd()
      : rawIntent;
  const hadEllipsis = trimmed.length !== rawIntent.length;
  if (!trimmed) return false;
  if (trimmed === normDetail) return true;
  if (normDetail.startsWith(trimmed) && (hadEllipsis || isCommandBoundary(normDetail[trimmed.length]))) {
    return true;
  }
  if (trimmed.startsWith(normDetail) && isCommandBoundary(trimmed[normDetail.length])) {
    return true;
  }
  return false;
}

/** Returns the agent's own plain-language intent sentence when it is safe to show, or null if
 *  absent or if it looks like a raw command, file path, URL, or tool name. A sentence starts with
 *  a capital (or a letter without case); commands do not, so what starts small is not shown. */
export function plainLiveIntent(
  intent?: string | null,
  rawTool?: string | null,
  detail?: string | null,
): string | null {
  const text = (intent ?? "").trim();
  if (!text || /[\r\n]/.test(text)) return null;
  if (matchesStepDetail(text, detail)) return null;
  if (text[0] !== text[0]!.toUpperCase()) return null;
  const lower = text.toLowerCase();
  const normalizedTool = (rawTool ?? "").trim().toLowerCase();
  if (normalizedTool && lower === normalizedTool) return null;
  if (TOOL_TO_GROUP.has(lower)) return null;
  for (const prefix of table.mcpPrefixes) {
    if (lower.startsWith(prefix)) return null;
  }
  if (text.includes("://") || text.includes("\\") || SHELL_SYNTAX.test(text) || CLI_FLAG.test(text)) {
    return null;
  }
  const tokens = text.split(/\s+/);
  if (tokens.length === 1) {
    // Reject raw identifiers (snake_case, kebab-case, camelCase, ns:tool, paths, lowercase commands).
    if (/[_:/.\-]/.test(text) || /[a-z][A-Z]/.test(text)) {
      return null;
    }
    return text;
  }
  for (const rawTok of tokens) {
    const tok = rawTok.replace(/^[("'[]+|[)"'.,:;!?]+$/g, "");
    if (!tok) continue;
    if (PATH_TOKEN.test(tok) || FILE_EXT_TOKEN.test(tok)) return null;
    if (tok.includes("/") && (tok.split("/").length >= 3 || tok.includes(".") || tok.includes("_"))) {
      return null;
    }
  }
  return text;
}

/** One quiet plain-word summary line for a finished work group.
 *  Never exposes raw tool names, paths, or commands; reports failed steps. */
export function summarizeWorkSteps(
  steps: readonly ActivityStepLike[],
  hasThoughts = false,
): { text: string; failedCount: number } {
  if (!steps.length) {
    return { text: hasThoughts ? table.thinkingLabel : "", failedCount: 0 };
  }
  const counts = new Map<string, number>();
  let failedCount = 0;
  for (const step of steps) {
    if (isStepFailed(step)) failedCount++;
    const group = classifyTool(step.tool);
    counts.set(group.id, (counts.get(group.id) ?? 0) + 1);
  }
  const phrases: string[] = [];
  for (const group of GROUPS) {
    const n = counts.get(group.id) ?? 0;
    if (n <= 0) continue;
    phrases.push(n === 1 ? group.one : group.many.replace("{n}", String(n)));
  }
  const capped = phrases.length > table.maxParts
    ? [...phrases.slice(0, table.maxParts), table.moreLabel]
    : phrases;
  let text = capitalize(capped.join(", "));
  if (failedCount > 0) {
    const failedText = formatFailedCount(failedCount);
    text = text ? `${text} · ${failedText}` : capitalize(failedText);
  }
  return { text, failedCount };
}

/** Plain-word label for an active/running step: prefers the agent's own sentence when safe,
 *  falling back to the shared table. Never exposes raw commands, paths, or tool names. */
export function liveStepLabel(
  tool?: string | null,
  hasThoughts = false,
  intent?: string | null,
  detail?: string | null,
): string {
  const sentence = plainLiveIntent(intent, tool, detail);
  if (sentence) return sentence;
  const normalized = (tool ?? "").trim();
  if (!normalized) {
    return hasThoughts ? table.thinkingLiveLabel : table.workingLiveLabel;
  }
  return classifyTool(normalized).live;
}

/** Plain-word label for a live work group: uses the active running step (or the page's working
 *  snapshot when no step is marked running) and keeps failed step counts visible while live. */
export function liveWorkLabel(
  work: WorkRow,
  working?: TranscriptWorking | null,
  failedCount?: number,
): string {
  const running = liveWorkSteps(work, true);
  const activeStep = running.at(-1);
  const hasThoughtsOnly = work.steps.length === 0 && work.thoughts.length > 0;
  const base = activeStep
    ? liveStepLabel(activeStep.tool, false, activeStep.intent, activeStep.detail)
    : liveStepLabel(working?.tool, hasThoughtsOnly, working?.intent);
  const failed = failedCount ?? work.steps.reduce((n, step) => n + (isStepFailed(step) ? 1 : 0), 0);
  if (failed <= 0) return base;
  return `${base} · ${formatFailedCount(failed)}`;
}

/** The working snapshot, for a line that has no running step of its own. It describes a running
 *  step: while one of `drawn` shows that step, no other line may repeat its sentence. */
export function unshownWorking(drawn: (ChatRow | { kind: "suggestion" | "mark" })[], live: boolean, working?: TranscriptWorking | null): TranscriptWorking | null {
  return drawn.some(row => row.kind === "work" && liveWorkSteps(row, live).length > 0) ? null : working ?? null;
}

/** Whether the working footer at the tail of a chat would duplicate the final live work row.
 *  In simple view, always hide when the last row is already the live work row.
 *  In detailed view, hide when both display the same running step text. */
export function shouldHideWorkingFooter(opts: {
  lastRow: ChatRow | undefined;
  live: boolean;
  showDetails: boolean;
  workingIntent: string;
  hasTrailingRows?: boolean;
}): boolean {
  if (opts.hasTrailingRows || !opts.live || opts.lastRow?.kind !== "work" || !opts.lastRow.live) {
    return false;
  }
  if (!opts.lastRow.steps.length && !opts.lastRow.thoughts.length) return false;
  if (!opts.showDetails) return true;
  const running = liveWorkSteps(opts.lastRow, opts.live);
  if (!running.length) return false;
  const stepIntent = (running.at(-1)?.intent ?? "").trim();
  return stepIntent === opts.workingIntent.trim();
}

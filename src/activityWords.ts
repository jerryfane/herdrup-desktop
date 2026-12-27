import table from "./activityWords.json";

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
    const failedText = failedCount === 1
      ? table.failedOne
      : table.failedMany.replace("{n}", String(failedCount));
    text = text ? `${text} · ${failedText}` : capitalize(failedText);
  }
  return { text, failedCount };
}

/** Plain-word label for an active/running step. Never exposes raw tool names or commands. */
export function liveStepLabel(tool?: string | null, hasThoughts = false): string {
  const normalized = (tool ?? "").trim();
  if (!normalized) {
    return hasThoughts ? table.thinkingLiveLabel : table.workingLiveLabel;
  }
  return classifyTool(normalized).live;
}

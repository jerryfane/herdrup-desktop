// Shared pure helpers for agent and folder background-work summation, breakdown
// labels, and the inline [spinner] N indicator (option D, herdrup-desktop#1052).
import type { AgentBackgroundWork } from "./mygo";

export interface BackgroundWorkInput {
  subagents?: number;
  reviews?: number;
  ci_checks?: number;
}

export interface BackgroundWorkMember {
  backgroundWorkBreakdown?: BackgroundWorkInput | null;
  badge?: string;
}

export interface BackgroundWorkSummary {
  total: number;
  breakdown: AgentBackgroundWork | null;
}

function nonNegInt(n: number | undefined): number {
  if (typeof n !== "number" || !Number.isFinite(n) || n <= 0) return 0;
  return Math.trunc(n);
}

/** Normalises raw background_work counts; returns null when absent or total is 0. */
export function normalizeBackgroundWork(bw?: BackgroundWorkInput | null): AgentBackgroundWork | null {
  if (bw == null) return null;
  const subagents = nonNegInt(bw.subagents);
  const reviews = nonNegInt(bw.reviews);
  const ci_checks = nonNegInt(bw.ci_checks);
  if (subagents + reviews + ci_checks === 0) return null;
  return { subagents, reviews, ci_checks };
}

/** Total running background work items (herdrapi/background_work.go Total). */
export function backgroundWorkTotal(bw?: BackgroundWorkInput | null): number {
  if (bw == null) return 0;
  return nonNegInt(bw.subagents) + nonNegInt(bw.reviews) + nonNegInt(bw.ci_checks);
}

/** Pure summation helper for a folder's visible non-working member rows.
 *  Matches rowBackgroundMark and Section.BackgroundWorkCount by excluding
 *  working rows (`badge === "working"`). Sums normalized component breakdowns
 *  once and derives `total = subagents + reviews + ci_checks` from the result;
 *  returns `{ total: 0, breakdown: null }` when no member has running background work. */
export function sumBackgroundWork(members: Iterable<BackgroundWorkMember | null | undefined>): BackgroundWorkSummary {
  let subagents = 0;
  let reviews = 0;
  let ci_checks = 0;

  for (const m of members) {
    if (m == null || m.badge === "working") continue;
    const norm = normalizeBackgroundWork(m.backgroundWorkBreakdown);
    if (norm === null) continue;
    subagents += norm.subagents;
    reviews += norm.reviews;
    ci_checks += norm.ci_checks;
  }

  const total = subagents + reviews + ci_checks;
  if (total === 0) return { total: 0, breakdown: null };
  return { total, breakdown: { subagents, reviews, ci_checks } };
}

/** Spoken phrase and tooltip for `[spinner] N`: includes the full
 *  subagent / review / CI check breakdown when known, else `"N running in background"`. */
export function backgroundWorkLabel(count: number, breakdown?: AgentBackgroundWork | null): string {
  const norm = normalizeBackgroundWork(breakdown);
  if (norm !== null && backgroundWorkTotal(norm) === count) {
    const parts: string[] = [];
    if (norm.subagents > 0) parts.push(`${norm.subagents} ${norm.subagents === 1 ? "subagent" : "subagents"}`);
    if (norm.reviews > 0) parts.push(`${norm.reviews} ${norm.reviews === 1 ? "review" : "reviews"}`);
    if (norm.ci_checks > 0) parts.push(`${norm.ci_checks} ${norm.ci_checks === 1 ? "CI check" : "CI checks"}`);
    if (parts.length > 0) return `${count} running: ${parts.join(", ")}`;
  }
  return `${count} running in background`;
}

type ElFactory = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) => HTMLElementTagNameMap[K];

/** Builds or patches the inline `[spinner] N` background-work mark in place so
 *  live count transitions never restart the spinner animation. The spoken phrase
 *  is visually hidden text, not an `aria-label`: the mark is a generic span, which
 *  ARIA does not allow to be named, so the spinner and visible number stay hidden
 *  and the phrase is what assistive technology reads. */
export function renderBackgroundMark(
  el: ElFactory,
  count: number,
  label: string,
  textClass: string,
  existing?: HTMLElement | null,
): HTMLElement {
  const cls = `bg-mark ${textClass}`;
  if (existing && existing.children.length === 3 && existing.children[0]?.classList.contains("activity-spinner")) {
    if (existing.className !== cls) existing.className = cls;
    if (existing.title !== label) existing.title = label;
    const num = existing.children[1]!;
    const text = String(count);
    if (num.textContent !== text) num.textContent = text;
    const spoken = existing.children[2]!;
    if (spoken.textContent !== label) spoken.textContent = label;
    return existing;
  }
  const m = el("span", cls);
  m.title = label;
  const spinner = el("span", "activity-spinner");
  spinner.setAttribute("aria-hidden", "true");
  const num = el("span", "", String(count));
  num.setAttribute("aria-hidden", "true");
  m.append(spinner, num, el("span", "sr-only", label));
  return m;
}

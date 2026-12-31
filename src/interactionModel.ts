import type { AskForm, AskFormAnswer, AskFormStatus } from "./askFormModel";
import { herdrErrorCode } from "./errors";
export interface Question { question: string; options: string[]; multi: boolean; recommended?: number }
export interface PlanItem { text: string; status?: string; done?: boolean; phase?: string; blocker?: string }
export interface Entry {
 kind: string; id: string; ts_ms: number; text?: string; body?: string; title?: string;
 intent?: string; detail?: string; tool?: string; status?: string; error?: string;
 source?: string; from?: string;
 author?: string;
 author_name?: string;
 /** Optional wire field for guest prompts: "mcp" when sent via an AI app; absent via HerdrUp. */
 author_via?: "mcp";
 /** Gitmoot message IDs referenced by a note (herdr #943; absent on older servers). */
 message_ids?: string[];
 /** How each background job of an `async_result` note ended, in its order: "completed", "failed"
  *  or "cancelled" (herdr #1248; absent on older servers and when omp did not say). */
 job_statuses?: string[];
 /** The Gitmoot messages a step sent, told by its receipt (owner only; absent on older servers). */
 messages_sent?: SentMessage[];
 /** A relay's way (chatRelay.ts): "to_topic" into the topic whose page shows it, "to_inbox" from
  *  a topic into the Inbox. */
 direction?: string;
 /** A relay's sending topic (chatRelay.ts); absent when the Inbox sent it. */
 topic_id?: string;
 questions?: Question[]; answer?: string[]; items?: PlanItem[];
 /** omp's HTML-form ask (herdr ask-form contract): the form, and once the tool result arrives
  *  its answers and how it ended. */
 form?: AskForm | null; form_answer?: AskFormAnswer[] | null; form_status?: AskFormStatus | null;
 [key: string]: unknown;
}
export interface TranscriptWorking { intent?: string; tool?: string; since_ms?: number; [key: string]: unknown }
export interface TranscriptPage {
 after: string; before?: string; session_id: string; entries: Entry[];
 /** On an after page from herdr with #452: the ids of the entries re-sent from before the cursor
  *  (origin-mark replays, changed steps), `[]` when none. Absent on older servers. */
 resent?: string[];
 /** On an after page from a herdr with transcript_origin_updates: entries this cursor's client
  *  holds from earlier pages whose origin changed since (a held turn resolved, a mark evicted
  *  fail-closed), oldest change first, one per id; absent when none. applyOriginUpdates. */
 origin_updates?: OriginUpdate[];
 plan?: PlanItem[] | null;
 /** `dismissable`: this caller may close the ask as cancelled (agent.dismiss_ask, herdr #484);
  *  absent from an older herdr, which offers no Dismiss. */
 pending_ask?: { id: string; answerable: boolean; questions: Question[]; form?: AskForm | null; form_answerable?: boolean; dismissable?: boolean };
 working?: TranscriptWorking | null;
 subagents?: TranscriptSubagent[];
 reviews?: TranscriptReview[];
 ci_checks?: TranscriptCiCheck[];
 /** The model omp runs and its effort (herdr TranscriptModel); the newest page's. */
 model?: TranscriptModel | null;
 /** omp's recap of its last finished turn (herdr TranscriptRecap); the newest page's. */
 recap?: TranscriptRecap | null;
 /** herdr #521: the page shows the handovers between the Inbox and its topics as `relay` entries
  *  (asked with relay_entries, and the session's topics could be read); absent when it shows them
  *  as the user entries or notes they were sent as. herdr may leave it off a fallback page and set
  *  it on a later page of the same session (#555): sameHandovers. */
 relay_entries?: boolean;
}
/** One origin change herdr sends by id (TranscriptPage.origin_updates): null or absent (the app
 *  drops a null origin when it passes the page on) is no mark, read as an unmarked turn is
 *  (ownerOriginMayBe). */
export interface OriginUpdate { id: string; origin?: string | null }
/** The held entries with each origin update applied by id: a value sets the entry's `origin`,
 *  null clears it, and an id the chat does not hold is ignored (history not loaded, which an older
 *  page brings current). Only a changed entry becomes a new object, so only its row's signature
 *  changes and only it is drawn again (drawChat); nothing changed leaves the array itself, whose
 *  identity says the transcript is unchanged (PromptSeeker). */
export function applyOriginUpdates(entries: Entry[], updates: readonly OriginUpdate[] | undefined): Entry[] {
 if (!updates?.length) return entries;
 // One per id per reply, oldest first; were one repeated, the later one is the latest value.
 const latest = new Map(updates.map(u => [u.id, u.origin ?? null]));
 let applied: Entry[] | null = null;
 for (let i = 0; i < entries.length; i++) {
  const entry = entries[i]!;
  if (!latest.has(entry.id)) continue;
  const origin = latest.get(entry.id)!;
  if ((entry.origin ?? null) === origin) continue;
  const { origin: _cleared, ...rest } = entry;
  (applied ??= entries.slice())[i] = origin === null ? rest as Entry : { ...rest, origin };
 }
 return applied ?? entries;
}
export interface TranscriptModel { id: string; provider: string; harness?: string | null; thinking_level?: string | null; thinking_auto?: boolean | null }
export interface TranscriptRecap { turn_id: string; text: string }
/** omp's `task` subagent, as herdr reports it (TranscriptSubagent); a guest gets no `task`. */
export interface TranscriptSubagent {
 id: string; agent?: string; label?: string | null; task?: string | null; status?: string;
 started_ms?: number; finished_ms?: number | null; duration_ms?: number | null;
 last_intent?: string | null; last_ms?: number | null; has_transcript: boolean;
}
/** ChatDay.duration (ChatView.swift): "1 s" at least, then whole minutes, then "2 h 5 min". */
export function chatDuration(ms: number): string {
 const seconds = Math.max(0, Math.floor(ms / 1000));
 if (seconds < 60) return `${Math.max(seconds, 1)} s`;
 const minutes = Math.floor(seconds / 60);
 if (minutes < 60) return `${minutes} min`;
 const hours = Math.floor(minutes / 60), rest = minutes % 60;
 return rest ? `${hours} h ${rest} min` : `${hours} h`;
}
export type SubagentMark = "running" | "completed" | "failed" | "unknown";
/** One row of the chat's Subagents card, worded as ChatSubagentRow (ChatView.swift): running,
 *  its newest intent and how long it has run; finished, how it ended and how long it took. A
 *  status this build doesn't know reads "status unknown", as TranscriptSubagentStatus.unknown. */
export function subagentRow(agent: TranscriptSubagent, nowMs: number): { mark: SubagentMark; title: string; label: string; detail: string; spoken: string } {
 const status = ["running", "completed", "failed", "aborted"].includes(agent.status ?? "") ? agent.status! : "unknown";
 const word = status === "unknown" ? "status unknown" : status;
 const started = agent.started_ms ?? 0, running = status === "running";
 let duration: string | null = null;
 if (agent.duration_ms != null) duration = chatDuration(agent.duration_ms);
 else if (agent.finished_ms != null && agent.finished_ms > started && started > 0) duration = chatDuration(agent.finished_ms - started);
 const elapsed = started > 0 && nowMs > started ? chatDuration(nowMs - started) : null;
 const intent = agent.last_intent || null;
 const detail = running
  ? [intent, elapsed].filter(Boolean).join(" · ")
  : [word.replace(/\b\w/g, letter => letter.toUpperCase()), duration].filter(Boolean).join(" · ");
 const spoken = [agent.id, agent.label || null, word, running ? intent : duration].filter(Boolean).join(", ");
 return {
  mark: status === "aborted" ? "failed" : status as SubagentMark,
  title: agent.id, label: agent.label != null ? `: ${agent.label}` : "", detail, spoken,
 };
}
/** The card's heading count: the running ones, else the finished ones. */
export function subagentsSummary(agents: TranscriptSubagent[]): string {
 const running = agents.filter(agent => agent.status === "running").length;
 return running ? `${running} running` : `${agents.length - running} finished`;
}
export type TranscriptReviewStatus = "queued" | "running" | "approved" | "changes_requested" | "blocked" | "failed" | "cancelled" | "unknown";
export type TranscriptReviewLocation = "local" | "remote" | "unknown";
export type ReviewDot = "idle" | "working" | "done" | "waiting" | "died";
/** A gitmoot review the agent requested (`gitmoot review request`), as herdr reports it;
 *  a guest gets no `summary` and `has_transcript` is false. */
export interface TranscriptReview {
 run_id: string;
 repo?: string | null;
 pull_request?: number | null;
 head_sha?: string | null;
 reviewer?: string | null;
 model?: string | null;
 status?: string;
 location?: string;
 machine?: string | null;
 sandbox?: string | null;
 requested_ms?: number;
 finished_ms?: number | null;
 summary?: string | null;
 findings?: number | null;
 has_transcript: boolean;
}
const REVIEW_STATUSES = new Set<TranscriptReviewStatus>([
 "queued", "running", "approved", "changes_requested", "blocked", "failed", "cancelled", "unknown",
]);
const REVIEW_LOCATIONS = new Set<TranscriptReviewLocation>(["local", "remote", "unknown"]);
/** Known gitmoot review status, or "unknown" for an unrecognised/missing one. */
export function reviewStatus(raw?: string | null): TranscriptReviewStatus {
 return raw && REVIEW_STATUSES.has(raw as TranscriptReviewStatus) ? raw as TranscriptReviewStatus : "unknown";
}
export function reviewLocation(raw?: string | null): TranscriptReviewLocation {
 return raw && REVIEW_LOCATIONS.has(raw as TranscriptReviewLocation) ? raw as TranscriptReviewLocation : "unknown";
}
/** Finished: a final status, or gitmoot's finish time (herdrup #1121). `unknown` without
 *  `finished_ms` is a newly requested run gitmoot has not answered for yet: it stays pending. */
export function reviewIsFinished(review: TranscriptReview): boolean {
 const status = reviewStatus(review.status);
 if (status === "queued" || status === "running") return false;
 return status !== "unknown" || review.finished_ms != null;
}
/** `PR #697 · herdr`: the pull request and the repo's short name; the repo alone without a
 *  pull request, the run id without either (ChatView.swift TranscriptReview.chatTitle). */
export function reviewTitle(review: TranscriptReview): string {
 const repoName = review.repo ? review.repo.split("/").filter(Boolean).pop() ?? null : null;
 if (review.pull_request == null) return repoName ?? review.run_id;
 return [`PR #${review.pull_request}`, repoName].filter(Boolean).join(" · ");
}
/** The sandbox template's short name: `gitmoot-omp-review-rust-v1` reads `rust`. */
export function reviewSandboxName(sandbox?: string | null): string | null {
 if (!sandbox) return null;
 let name = sandbox;
 const prefix = "gitmoot-omp-review-";
 if (name.startsWith(prefix)) name = name.slice(prefix.length);
 name = name.replace(/-v\d+$/, "");
 return name || null;
}
/** Sheet header title (ChatView.swift ChatReadOnlySheet.Source.review.title). */
export function reviewSheetTitle(review: TranscriptReview): string {
 return review.pull_request != null ? `Gitmoot review · PR #${review.pull_request}` : "Gitmoot review";
}
const REVIEW_STATUS_WORD: Record<TranscriptReviewStatus, string> = {
 queued: "queued",
 running: "running",
 approved: "approved",
 changes_requested: "changes requested",
 blocked: "blocked",
 failed: "failed",
 cancelled: "cancelled",
 unknown: "status unknown",
};
const REVIEW_STATUS_DOT: Record<TranscriptReviewStatus, ReviewDot> = {
 queued: "idle",
 running: "working",
 approved: "done",
 changes_requested: "waiting",
 blocked: "died",
 failed: "died",
 cancelled: "idle",
 unknown: "idle",
};
/** One row of the chat's Gitmoot review card, worded as ChatReviewRow (ChatView.swift). */
export function reviewRow(review: TranscriptReview, nowMs: number): {
 dot: ReviewDot;
 status: TranscriptReviewStatus;
 pending: boolean;
 title: string;
 reviewer: string | null;
 location: TranscriptReviewLocation;
 placePrefix: string;
 machine: string | null;
 outcome: string;
 hasElapsed: boolean;
 spoken: string;
} {
 const status = reviewStatus(review.status);
 const location = reviewLocation(review.location);
 const pending = !reviewIsFinished(review);
 const title = reviewTitle(review);
 const reviewer = review.reviewer || null;
 const sandbox = reviewSandboxName(review.sandbox);
 const machine = location === "local" && review.machine ? review.machine : null;
 let placePrefix: string;
 let placeWords: string;
 const reviewerSpoken = reviewer ? `${reviewer}, ` : "";
 if (location === "remote") {
  placePrefix = ["remote sandbox", sandbox].filter(Boolean).join(" · ");
  placeWords = reviewerSpoken + ["remote sandbox", sandbox].filter(Boolean).join(", ");
 } else if (location === "local") {
  placePrefix = "this machine";
  placeWords = reviewerSpoken + ["this machine", machine].filter(Boolean).join(", ");
 } else {
  placePrefix = "location unknown";
  placeWords = `${reviewerSpoken}location unknown`;
 }
 const word = REVIEW_STATUS_WORD[status];
 const requested = review.requested_ms ?? 0;
 const hasElapsed = pending && requested > 0 && nowMs > requested;
 const verdict = review.findings != null && review.findings > 0
  ? `${word} · ${review.findings} ${review.findings === 1 ? "finding" : "findings"}`
  : word;
 const outcome = pending ? (hasElapsed ? chatDuration(nowMs - requested) : word) : verdict;
 const spoken = [title, placeWords, pending ? word : verdict.replace(" · ", ", ")].join(", ");
 return {
  dot: REVIEW_STATUS_DOT[status],
  status,
  pending,
  title,
  reviewer,
  location,
  placePrefix,
  machine,
  outcome,
  hasElapsed,
  spoken,
 };
}
/** The card's heading count: running/queued pending ones, else finished ones (ChatView.swift). */
export function reviewsSummary(reviews: TranscriptReview[]): string {
 const pending = reviews.filter(r => !reviewIsFinished(r));
 const finished = reviews.length - pending.length;
 if (!pending.length) return `${finished} finished`;
 const running = pending.filter(r => reviewStatus(r.status) === "running").length;
 const queued = pending.length - running;
 const counts: string[] = [];
 if (running > 0) counts.push(`${running} running`);
 if (queued > 0) counts.push(`${queued} queued`);
 return counts.join(" · ");
}
export type TranscriptCiCheckKind = "pull_request" | "workflow_run";
export type TranscriptCiCheckStatus = "queued" | "running" | "passed" | "failed" | "cancelled" | "unknown";
export type CiDot = "idle" | "working" | "done" | "died" | "muted";
/** One individual check-run or workflow job inside a CI check summary (herdr TranscriptCiJob). */
export interface TranscriptCiJob {
 name: string;
 status?: string;
 conclusion?: string | null;
 detail?: string | null;
 started_ms?: number | null;
 completed_ms?: number | null;
 url?: string | null;
}
/** CI / check summary for a PR or GitHub Actions workflow run referenced in the agent's tool calls
 *  (owner only; herdr TranscriptCiCheck). */
export interface TranscriptCiCheck {
 id: string;
 kind?: string;
 repo: string;
 pull_request?: number | null;
 run_id?: number | null;
 title?: string | null;
 branch?: string | null;
 head_sha?: string | null;
 pr_state?: string | null;
 status?: string;
 passed?: number;
 failed?: number;
 running?: number;
 skipped?: number;
 total?: number;
 rate_limited?: boolean;
 updated_ms?: number;
 fetched_ms?: number | null;
 url?: string | null;
 jobs?: TranscriptCiJob[];
}
const CI_STATUSES = new Set<TranscriptCiCheckStatus>([
 "queued", "running", "passed", "failed", "cancelled", "unknown",
]);
const CI_STATUS_WORD: Record<TranscriptCiCheckStatus, string> = {
 queued: "queued",
 running: "running",
 passed: "passed",
 failed: "failed",
 cancelled: "cancelled",
 unknown: "unknown",
};
const CI_STATUS_DOT: Record<TranscriptCiCheckStatus, CiDot> = {
 queued: "idle",
 running: "working",
 passed: "done",
 failed: "died",
 cancelled: "muted",
 unknown: "idle",
};
/** Known CI check status, or "unknown" for an unrecognised/missing value. */
export function ciCheckStatus(raw?: string | null): TranscriptCiCheckStatus {
 return raw && CI_STATUSES.has(raw as TranscriptCiCheckStatus) ? raw as TranscriptCiCheckStatus : "unknown";
}
/** Completed CI runs (passed, failed, cancelled) with no outstanding jobs fold below active ones. */
export function ciCheckIsFinished(check: TranscriptCiCheck): boolean {
 const status = ciCheckStatus(check.status);
 if (nonNegInt(check.running) > 0) return false;
 return status === "passed" || status === "failed" || status === "cancelled";
}
/** Whether a CI check is still awaiting its initial GitHub fetch (`fetched_ms == null`). */
export function ciCheckIsCold(check: TranscriptCiCheck): boolean {
 return ciCheckStatus(check.status) === "unknown"
  && !check.rate_limited
  && positiveMs(check.fetched_ms) === 0;
}
const GITHUB_ORIGIN = "https://github.com";
/** Validates an external GitHub check/PR URL: strictly `https://github.com/<path>` with no
 *  credentials, non-default port, control characters, or backslashes. Rejects javascript:, data:,
 *  http:, and non-github.com hosts. */
export function safeGitHubUrl(raw?: string | null): string | null {
 if (typeof raw !== "string") return null;
 if (/[\u0000-\u001f\u007f]/.test(raw)) return null;
 const trimmed = raw.trim();
 if (!trimmed || trimmed.includes("\\") || !/^https:\/\//i.test(trimmed)) return null;
 try {
  const parsed = new URL(trimmed);
  if (parsed.origin !== GITHUB_ORIGIN) return null;
  if (parsed.username !== "" || parsed.password !== "") return null;
  if (!parsed.pathname.startsWith("/") || parsed.pathname.length <= 1) return null;
  return parsed.href;
 } catch {
  return null;
 }
}
function nonNegInt(n?: number | null): number {
 return typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}
function positiveMs(n?: number | null): number {
 return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : 0;
}
/** `PR #748 · herdr` or `Run #12345 · herdr` matching `reviewTitle`. */
export function ciCheckTitle(check: TranscriptCiCheck): string {
 const repoName = check.repo ? check.repo.split("/").filter(Boolean).pop() ?? null : null;
 if (check.pull_request != null && Number.isFinite(check.pull_request)) {
  return [`PR #${Math.floor(check.pull_request)}`, repoName].filter(Boolean).join(" · ");
 }
 if (check.run_id != null && Number.isFinite(check.run_id)) {
  return [`Run #${Math.floor(check.run_id)}`, repoName].filter(Boolean).join(" · ");
 }
 return repoName ?? check.id;
}
/** Detail sheet header title matching `reviewSheetTitle`. */
export function ciCheckSheetTitle(check: TranscriptCiCheck): string {
 if (check.pull_request != null && Number.isFinite(check.pull_request)) return `CI checks · PR #${Math.floor(check.pull_request)}`;
 if (check.run_id != null && Number.isFinite(check.run_id)) return `CI checks · Run #${Math.floor(check.run_id)}`;
 return "CI checks";
}
/** Best available start timestamp (epoch ms) for ticking elapsed time on an active CI check. */
export function ciCheckStartedMs(check: TranscriptCiCheck): number {
 let earliest = 0;
 for (const job of check.jobs ?? []) {
  const s = positiveMs(job.started_ms);
  if (s > 0 && (earliest === 0 || s < earliest)) earliest = s;
 }
 if (earliest > 0) return earliest;
 return positiveMs(check.updated_ms);
}
/** Total completed duration across jobs when timestamps are present, else null. */
export function ciCheckDurationMs(check: TranscriptCiCheck): number | null {
 let earliest = 0, latest = 0;
 for (const job of check.jobs ?? []) {
  const s = positiveMs(job.started_ms), c = positiveMs(job.completed_ms);
  if (s > 0 && (earliest === 0 || s < earliest)) earliest = s;
  if (c > latest) latest = c;
 }
 return earliest > 0 && latest > earliest ? latest - earliest : null;
}
/** One job row inside the CI Checks detail sheet. When `stale` is true (parent status is
 *  "unknown"), cached jobs are shown as last-known and never live-ticking. */
export function ciJobRow(job: TranscriptCiJob, nowMs: number, options?: { stale?: boolean }): {
 dot: CiDot;
 status: TranscriptCiCheckStatus;
 name: string;
 statusText: string;
 detail: string | null;
 duration: string | null;
 live: boolean;
 startedMs: number;
 url: string | null;
 spoken: string;
} {
 const stale = !!options?.stale;
 const status = ciCheckStatus(job.status);
 const conclusion = job.conclusion?.trim() || null;
 const skipped = conclusion === "skipped" || conclusion === "neutral";
 const dot: CiDot = stale ? "muted" : skipped ? "muted" : CI_STATUS_DOT[status];
 const baseStatusText = skipped
  ? conclusion!
  : status === "failed" && conclusion && conclusion !== "failure" && conclusion !== "failed"
   ? conclusion.replace(/_/g, " ")
   : CI_STATUS_WORD[status];
 const statusText = stale ? `last known: ${baseStatusText}` : baseStatusText;
 const startedMs = positiveMs(job.started_ms);
 const completedMs = positiveMs(job.completed_ms);
 const live = !stale && (status === "running" || status === "queued") && startedMs > 0 && completedMs === 0;
 let duration: string | null = null;
 if (completedMs > startedMs && startedMs > 0) duration = chatDuration(completedMs - startedMs);
 else if (live && nowMs > startedMs) duration = chatDuration(nowMs - startedMs);
 const detail = job.detail?.trim() || null;
 const url = safeGitHubUrl(job.url);
 const name = job.name || "Check";
 const spoken = [name, statusText, detail, duration].filter(Boolean).join(", ");
 return { dot, status, name, statusText, detail, duration, live, startedMs, url, spoken };
}
export interface CiCheckPresentation {
 status: TranscriptCiCheckStatus;
 checking: boolean;
 stale: boolean;
 pending: boolean;
 dot: CiDot;
 title: string;
 subtitle: string;
 outcomeLabel: string;
 sheetStatusLabel: string;
 sheetSectionHeader: "CHECKS" | "LAST-KNOWN CHECKS";
 sheetNotice: string | null;
 sheetEmptyText: string;
 url: string | null;
}
/** Single source of truth for a CI check snapshot's presentation across the card row and detail
 *  sheet. Provisional "Checking…" state applies only while a cold check (`fetched_ms == null`)
 *  is explicitly marked provisional (`isChecking === true`) and is not omitted; omitting
 *  `isChecking` fails safe to `false` ("Status unknown"). */
export function describeCiCheck(
 check: TranscriptCiCheck,
 options?: { isChecking?: boolean; omitted?: boolean },
): CiCheckPresentation {
 const status = ciCheckStatus(check.status);
 const omitted = !!options?.omitted;
 const cold = ciCheckIsCold(check);
 const checking = !omitted && cold && !!options?.isChecking;
 const pending = !ciCheckIsFinished(check);
 const stale = omitted || status === "unknown";
 const title = ciCheckTitle(check);
 const passed = nonNegInt(check.passed);
 const failed = nonNegInt(check.failed);
 const running = nonNegInt(check.running);
 const skipped = nonNegInt(check.skipped);
 const total = nonNegInt(check.total);
 const jobs = check.jobs ?? [];
 const hasCached = jobs.length > 0 || total > 0;
 const failedJobs = jobs.filter(job => ciCheckStatus(job.status) === "failed" && (job.name ?? "").trim());
 // herdr's `running` counter aggregates both queued and in-progress jobs (ci_checks.rs:805-813).
 const outstandingLabel = status === "queued" ? `${running} queued` : `${running} pending`;
 const counters: string[] = [];
 if (status === "failed" || failed > 0) {
  if (failedJobs.length === 1) counters.push(`${failedJobs[0]!.name.trim()} failed`);
  else if (failedJobs.length > 1) counters.push(`${failedJobs[0]!.name.trim()} +${failedJobs.length - 1} failed`);
  else counters.push(total > 0 ? `${failed}/${total} failed` : `${failed || 1} failed`);
  if (running > 0) counters.push(outstandingLabel);
 } else if (total > 0 || running > 0 || passed > 0 || skipped > 0) {
  if (total > 0 && (passed > 0 || status === "passed")) counters.push(`${passed}/${total} passed`);
  if (running > 0) counters.push(outstandingLabel);
  if (!counters.length && skipped > 0) counters.push(`${skipped} skipped`);
 }
 const parts: string[] = [];
 if (counters.length) {
  parts.push(status === "unknown" ? `last known: ${counters.join(" · ")}` : counters.join(" · "));
 } else if (check.rate_limited) {
  parts.push("rate limited");
 } else if (status === "unknown") {
  parts.push(checking ? "Waiting for GitHub" : "GitHub status unavailable");
 } else {
  parts.push(CI_STATUS_WORD[status]);
 }
 if (check.rate_limited && !parts.includes("rate limited")) parts.push("rate limited");
 const subtitle = parts.join(" · ");
 const dot: CiDot = omitted ? "muted" : CI_STATUS_DOT[status];
 const outcomeLabel = status === "unknown"
  ? (check.rate_limited ? "paused" : (checking ? "Checking…" : "Status unknown"))
  : CI_STATUS_WORD[status];
 const sheetStatusLabel = !omitted && status === "unknown" && !check.rate_limited && !hasCached
  ? (checking ? "Checking…" : "Status unknown")
  : subtitle;
 const sheetSectionHeader: "CHECKS" | "LAST-KNOWN CHECKS" = stale && !checking ? "LAST-KNOWN CHECKS" : "CHECKS";
 const sheetNotice = omitted
  ? "This check is no longer in recent checks."
  : check.rate_limited
   ? "GitHub rate limit reached; updates are paused."
   : stale && hasCached
    ? "Updates paused; showing last known status."
    : null;
 const sheetEmptyText = omitted
  ? "No individual checks reported."
  : check.rate_limited
   ? "No cached checks available."
   : status === "unknown"
    ? (checking ? "Waiting for GitHub check runs…" : "Check status is currently unavailable.")
    : pending
     ? "Waiting for GitHub check runs…"
     : "No individual checks reported.";
 const url = safeGitHubUrl(check.url);
 return {
  status,
  checking,
  stale,
  pending,
  dot,
  title,
  subtitle,
  outcomeLabel,
  sheetStatusLabel,
  sheetSectionHeader,
  sheetNotice,
  sheetEmptyText,
  url,
 };
}
/** One row of the chat's CI Checks card. */
export function ciCheckRow(check: TranscriptCiCheck, nowMs: number, options?: { isChecking?: boolean }): {
 dot: CiDot;
 status: TranscriptCiCheckStatus;
 pending: boolean;
 title: string;
 subtitle: string;
 outcome: string;
 hasElapsed: boolean;
 startedMs: number;
 url: string | null;
 spoken: string;
} {
 const view = describeCiCheck(check, { isChecking: options?.isChecking });
 const startedMs = ciCheckStartedMs(check);
 const active = view.status === "running" || view.status === "queued";
 const hasElapsed = active && startedMs > 0 && nowMs > startedMs;
 const doneDuration = !view.pending ? ciCheckDurationMs(check) : null;
 let outcome: string;
 if (active) {
  outcome = hasElapsed ? chatDuration(nowMs - startedMs) : view.outcomeLabel;
 } else if (view.status === "unknown") {
  outcome = view.outcomeLabel;
 } else {
  outcome = doneDuration ? `${view.outcomeLabel} · ${chatDuration(doneDuration)}` : view.outcomeLabel;
 }
 const spoken = [view.title, view.subtitle.replace(/ · /g, ", "), active ? view.outcomeLabel : outcome.replace(/ · /g, ", ")].filter(Boolean).join(", ");
 return {
  dot: view.dot,
  status: view.status,
  pending: view.pending,
  title: view.title,
  subtitle: view.subtitle,
  outcome,
  hasElapsed,
  startedMs,
  url: view.url,
  spoken,
 };
}
/** The CI Checks card's heading count: e.g. `1 running · 2 passed`, `1 failed · 1 passed`,
 *  `1 checking`, or `1 unknown`. Provisional cold checks in `checkingIds` count as `checking`;
 *  settled or rate-limited unknown checks count as `unknown` (never `pending`). */
export function ciChecksSummary(
 checks: readonly TranscriptCiCheck[],
 checkingIds?: ReadonlySet<string>,
): string {
 let running = 0, queued = 0, failed = 0, passed = 0, cancelled = 0, checking = 0, unknown = 0;
 for (const check of checks) {
  switch (ciCheckStatus(check.status)) {
   case "running": running++; break;
   case "queued": queued++; break;
   case "failed": failed++; break;
   case "passed": passed++; break;
   case "cancelled": cancelled++; break;
   default:
    if (ciCheckIsCold(check) && checkingIds?.has(check.id)) checking++;
    else unknown++;
    break;
  }
 }
 const counts: string[] = [];
 if (running > 0) counts.push(`${running} running`);
 if (queued > 0) counts.push(`${queued} queued`);
 if (checking > 0) counts.push(`${checking} checking`);
 if (failed > 0) counts.push(`${failed} failed`);
 if (passed > 0) counts.push(`${passed} passed`);
 if (cancelled > 0) counts.push(`${cancelled} cancelled`);
 if (unknown > 0) counts.push(`${unknown} unknown`);
 return counts.join(" · ");
}
/** The chat's model line, as AgentTranscript.swift TranscriptModel words it:
 *  "omp · claude-opus-5-5 · high", "agy · Gemini 4 Neon · high", "high (auto)" once omp's auto
 *  picked a level, "auto" before it has, or without harness/effort when absent. */
export function modelLine(model: TranscriptModel, fallbackHarness?: string | null): { label: string; accessibilityLabel: string } {
 const rawHarness = (model.harness ?? fallbackHarness ?? "").trim().toLowerCase();
 const harness = rawHarness || null;
 const level = model.thinking_level || null, auto = !!model.thinking_auto;
 const effort = level ? (auto ? `${level} (auto)` : level) : auto ? "auto" : null;
 const parts = [harness, model.id, effort].filter(Boolean);
 return {
  label: parts.join(" · "),
  accessibilityLabel: `Model: ${harness ? `${harness}, ` : ""}${model.provider}, ${model.id}` + (effort ? `, effort ${effort}` : ""),
 };
}
/** First non-empty line of a running step's detail (e.g. a shell command), for the collapsed preview. */
export function runningCommandPreview(detail?: string | null): string | null {
 if (!detail) return null;
 for (const line of detail.split(/\r?\n/)) {
  const trimmed = line.trim();
  if (trimmed) return trimmed;
 }
 return null;
}
/** A live (`after`) page's entries the chat takes (TranscriptStore.mergeAfter, herdrup #684, #710,
 *  #736). When the pane's remembered non-owner prompts change, herdr re-sends earlier entries
 *  before the cursor. A page that lists them (`resent`, herdr #452) says exactly which: a listed
 *  entry the chat holds is updated in place, one it does not hold is history not loaded yet (an
 *  older page brings it) and is dropped, and every unlisted entry is new and appended, whatever
 *  its timestamp or origin. Without the list (servers before herdr #454) every entry is kept: the
 *  after cursor moves past it, so a dropped one is lost. The one page that might hold an unloaded
 *  replay (replayUnknown) is read again as the newest page first (refreshChat), never guessed at. */
export function liveEntries(current: readonly Entry[], page: Entry[], resent?: readonly string[]): Entry[] {
 if (!resent) return page;
 const held = new Set(current.map(e => e.id));
 const listed = new Set(resent);
 return page.filter(e => held.has(e.id) || !listed.has(e.id));
}
/** An after page without `resent` that may re-send history the chat has not loaded: a prompt it
 *  does not hold, marked origin "other", older than the oldest it holds, while older history is
 *  unloaded. A new guest prompt (clock skew) looks the same, so neither is guessed: the chat reads
 *  the newest page instead, which holds only the conversation's tail (herdrup #736). */
export function replayUnknown(current: readonly Entry[], page: TranscriptPage, hasOlder: boolean): boolean {
 const oldest = current[0]?.ts_ms;
 if (page.resent || !hasOlder || !oldest) return false;
 const held = new Set(current.map(e => e.id));
 return (page.entries ?? []).some(e => !held.has(e.id) && e.kind === "user" && e.origin === "other" && e.ts_ms > 0 && e.ts_ms < oldest);
}
/** The ambiguous after page (replayUnknown) replaced by the newest page read after it: first the
 *  ambiguous page's updates to entries the chat holds (a prompt newly marked, a changed step, an
 *  origin update; no later poll sends them again, herdrup-desktop #242), then the newest page by
 *  position (mergeNewest); null when the newest page shares nothing with the chat. */
export function rereadMerge(current: Entry[], ambiguous: Pick<TranscriptPage, "entries" | "origin_updates">, newest: Entry[]): Entry[] | null {
 const held = new Set(current.map(e => e.id));
 return mergeNewest(applyOriginUpdates(mergeTranscript(current, (ambiguous.entries ?? []).filter(e => held.has(e.id))), ambiguous.origin_updates), newest);
}
/** The newest page read in place of an ambiguous after page (replayUnknown), merged by position:
 *  herdr renders it in conversation order, so entries before the first one the chat holds are
 *  older history (they go above, as an older page's do) and every other one it does not hold is
 *  new. A page sharing nothing with the chat leaves a gap: null, and the chat starts over from it. */
export function mergeNewest(current: Entry[], page: Entry[]): Entry[] | null {
 const held = new Set(current.map(e => e.id));
 const first = page.findIndex(e => held.has(e.id));
 if (first < 0) return current.length ? null : page;
 return mergeTranscript(mergeTranscript(current, page.slice(0, first), { older: true }), page.slice(first), { resent: [] });
}
/** herdr's cursor_expired: the transcript changed under a cursor (an after or before cursor, or
 *  held_from), e.g. a herdr update that projects held entries otherwise, so the history read with
 *  it can't be continued. The chat starts over from its newest page: readLive(null, …). */
export function cursorExpired(error: unknown): boolean {
 return herdrErrorCode(error) === "cursor_expired";
}
/** Whether two pages show the Inbox's and its topics' handovers alike: both as relay entries, or
 *  both as the entries they were sent as (TranscriptPage.relay_entries). History built from one
 *  is never merged with a page of the other (#555): the chat starts over from its newest page,
 *  readLive(null, …). */
export function sameHandovers(a: Pick<TranscriptPage, "relay_entries">, b: Pick<TranscriptPage, "relay_entries">): boolean {
 return (a.relay_entries === true) === (b.relay_entries === true);
}
/** One live read of a chat's tail, the agent's or a topic's (herdrup #736 / #749 review F2).
 *  `read(after)` fetches a page after that cursor ("" for the newest page) and returns null once
 *  the reply is stale. An after page that may re-send unloaded history (replayUnknown) is replaced
 *  by the newest page, merged by position (rereadMerge). A page continuing the held entries
 *  applies its origin updates after its entries (applyOriginUpdates). `reset`: the chat starts
 *  over from `page` (a new session, a first read, or a newest page sharing nothing with it).
 *  A null `held` is the one way a chat starts over from its newest page, dropping its history and
 *  cursors: a first read, Refresh, a read whose cursor herdr expired (cursorExpired), and a page
 *  that shows handovers otherwise than the held one (sameHandovers).
 *  `restart()` is called when readLive starts over itself (those last two): the chat marks its
 *  next read to start over too (chatRestart, a topic's restart) until a newest page lands, so a
 *  failed newest-page read never leaves the held cursor to be sent again. It returns false once
 *  this read no longer owns the chat (a later poll or Refresh took over): no newest page is read
 *  then, and readLive returns null.
 *  `current()` is the chat's entries now and whether older history is left: it is read after each
 *  request, never before, so history loaded while a read is pending is kept (#253). */
export interface LiveRead { page: TranscriptPage; entries: Entry[]; reset: boolean }
export async function readLive(held: TranscriptPage | null, current: () => { entries: Entry[]; hasOlder: boolean }, read: (after: string) => Promise<TranscriptPage | null>, restart: () => boolean): Promise<LiveRead | null> {
 let page: TranscriptPage | null;
 try {
  page = await read(held?.after ?? "");
 } catch (error) {
  if (held && cursorExpired(error)) return restart() ? readLive(null, current, read, restart) : null;
  throw error;
 }
 if (!page) return null;
 if (held && held.session_id === page.session_id && !sameHandovers(held, page)) return restart() ? readLive(null, current, read, restart) : null;
 const now = current();
 const reread = !!held && held.session_id === page.session_id && replayUnknown(now.entries, page, now.hasOlder);
 const ambiguous = page;
 if (reread) {
  const newest = await read("");
  if (!newest) return null;
  page = newest;
 }
 const entries = current().entries;
 // The newest page that replaced the after page is merged only when it shows handovers alike.
 const kept = !!held && held.session_id === page.session_id && sameHandovers(held, page);
 const merged = reread && kept ? rereadMerge(entries, ambiguous, page.entries ?? []) : undefined;
 if (merged) return { page, reset: false, entries: merged };
 const reset = !kept || merged === null;
 const live = mergeTranscript(reset ? [] : entries, page.entries ?? [], { resent: page.resent });
 return { page, reset, entries: reset ? live : applyOriginUpdates(live, page.origin_updates) };
}
/** An older page merged above the chat's entries; null when it shows handovers otherwise than the
 *  chat's newest page `held` (sameHandovers): it is not merged, and the chat starts over from its
 *  newest page. */
export function mergeOlder(held: TranscriptPage, entries: Entry[], older: TranscriptPage): Entry[] | null {
 return sameHandovers(held, older) ? mergeTranscript(entries, older.entries ?? [], { older: true }) : null;
}
/** Merges a transcript page into the held entries: an older page before them, a live page after
 *  (liveEntries; resent is the page's list). A page that brings nothing (an empty poll) leaves the
 *  held array itself: its identity says the transcript is unchanged (PromptSeeker). */
export function mergeTranscript(current: Entry[], page: Entry[], opts: { older?: boolean; resent?: readonly string[] } = {}): Entry[] {
 const older = opts.older ?? false;
 if (!older) page = liveEntries(current, page, opts.resent);
 if (!page.length) return current;
 const updates = new Map(page.map(e => [e.id, e]));
 const oldIDs = new Set(current.map(e => e.id));
 const merged = current.map(e => updates.get(e.id) ?? e);
 const added = page.filter(e => !oldIDs.has(e.id));
 return older ? [...added, ...merged] : [...merged, ...added];
}
/** A composer send's receipt, as the page settles it: how it went (submitted, unconfirmed, a plain
 *  terminal's written), what to say about it, whether it is waiting for Enter in the terminal,
 *  and whether background submission verification is still running (`verifying` + `verifyID`). */
export interface ComposerReceipt { delivery: string; note?: string; needsEnter?: boolean; verifying?: boolean; verifyID?: string }
/** Desk.chatPrompt's receipt, JSON at that binding. The text already went out, so a reply in
 *  another shape is an unconfirmed send, never a failed one (which would put the text back). */
export function chatReceipt(raw: string): ComposerReceipt {
 try {
  const r = JSON.parse(raw) as { delivery?: unknown; note?: unknown; needsEnter?: unknown; verifying?: unknown; verifyID?: unknown } | null;
  if (typeof r?.delivery === "string") {
   const out: ComposerReceipt = { delivery: r.delivery };
   if (typeof r.note === "string") out.note = r.note;
   if (r.needsEnter === true) out.needsEnter = true;
   if (r.verifying === true) out.verifying = true;
   if (typeof r.verifyID === "string" && r.verifyID) out.verifyID = r.verifyID;
   return out;
  }
 } catch { /* below */ }
 return { delivery: "unconfirmed" };
}
export function remainingDraft(current: string, sent: string): string {
 return current === sent ? "" : current;
}
export interface WorkRow {
 kind: "work"; id: string; thoughts: string[]; steps: Entry[];
 startMs: number; endMs: number; live: boolean;
 /** When a closed work group stays live because of an active background command matched by the
  *  current working snapshot, names only that matched step so historical steps left marked
  *  running in the same group are not treated as active. */
 activeStepIds?: string[];
}
/** A Gitmoot message the agent sent. `text` is absent when the command did not hold it. */
export interface SentMessage {
 id: string; to: string; reply_to?: string | null;
 text?: string | null; text_truncated?: boolean;
}
export interface SentRow { kind: "sent"; id: string; items: (SentMessage & { ts_ms: number })[] }
/** One message in a Gitmoot note. `from` is absent when the note does not say who wrote it, `text`
 *  when it names only the number. */
export interface IncomingMessage { id: string; from?: string; text?: string; truncated: boolean; quiet: boolean;
 /** All the message says is this mark, in words ("Accepted the task"), and it asks for nothing. */
 update?: string }
/** Messages by one sender in a row; the answers belong to the last of them. */
export interface Exchange { from?: string; messages: IncomingMessage[]; answers: SentRow["items"] }
/** The rows agentMessages.ts makes and draws. */
export type AgentRow = SentRow | { kind: "messages"; id: string; entry: Entry; exchanges: Exchange[]; /** Its first sender also wrote the row above, just before. */ goesOn?: boolean }
 | { kind: "quiet"; id: string; items: { message: IncomingMessage; entry: Entry }[] }
 | GroupRow;
/** A run of agents' messages the chat shows as one line until it is opened. */
export interface GroupRow { kind: "group"; id: string; rows: Exclude<AgentRow, GroupRow>[] }
/** What a background job reported while it ran, oldest first, and the note that tells its end once
 *  there is one. `startMs` is 0 where the chat does not hold the step that started it. */
export interface JobRow { kind: "job"; id: string; name: string; reports: Entry[]; end?: Entry; startMs: number; endMs?: number; running: boolean }
/** What the agent's own helpers wrote to it, each by its first message; `status` is a
 *  TranscriptSubagent's, where herdr lists the helper. */
export interface TeamRow { kind: "team"; id: string; helpers: { name: string; status?: string; messages: { id: string; ts_ms: number; text: string }[] }[] }
/** groupTranscript makes the first three; agentMessageRows (agentMessages.ts) the agents' own,
 *  transcriptRows (jobTimeline.ts) the jobs' and the helpers' (helperTeam.ts). */
export type ChatRow = WorkRow | { kind: "entry"; id: string; entry: Entry } | { kind: "day"; id: string; ms: number } | AgentRow | JobRow | TeamRow;

/** ChatDay.needsSeparator (herdrup 9845ecf ChatView.swift 1948-1955): before the first prompt,
 *  a prompt on a new local day, or one an hour or more after the previous prompt. */
export function needsDaySeparator(previousMs: number | null, ms: number): boolean {
 if (previousMs === null) return true;
 const a = new Date(previousMs), b = new Date(ms);
 if (a.getFullYear() !== b.getFullYear() || a.getMonth() !== b.getMonth() || a.getDate() !== b.getDate()) return true;
 return ms > previousMs && ms - previousMs >= 60 * 60 * 1000;
}

/** ChatDay.label (ChatView.swift 1957-1972): ("Today", "4:12 PM"), ("Yesterday", …), the
 *  weekday within seven days, "Oct 28" this year, else "Oct 28, 2025". */
export function chatDayLabel(ms: number, now: Date, locale?: string): { day: string; time: string } {
 const date = new Date(ms);
 const time = date.toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" });
 const sameDay = (a: Date, b: Date) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
 if (sameDay(date, now)) return { day: "Today", time };
 const yesterday = new Date(now); yesterday.setDate(now.getDate() - 1);
 if (sameDay(date, yesterday)) return { day: "Yesterday", time };
 // Calendar.dateComponents([.day], from: date, to: now): whole days elapsed.
 if (Math.trunc((now.getTime() - ms) / 86_400_000) < 7) return { day: date.toLocaleDateString(locale, { weekday: "long" }), time };
 if (date.getFullYear() === now.getFullYear()) return { day: date.toLocaleDateString(locale, { month: "short", day: "numeric" }), time };
 return { day: date.toLocaleDateString(locale, { month: "short", day: "numeric", year: "numeric" }), time };
}

/** When something happened, on one line: the time alone today, else "<day>, <time>". */
export function chatTimeLabel(ms: number, now: Date, locale?: string): string {
 const { day, time } = chatDayLabel(ms, now, locale);
 return day === "Today" ? time : `${day}, ${time}`;
}

/** A transcript row as its kept node is matched against (interaction.ts drawChat, topicsView.ts
 *  TopicChat.draw): a day separator with the label it reads now (chatDayLabel), which turns from
 *  Today to Yesterday at midnight while the row stays the same; any other row as it is. */
export function rowShown(row: ChatRow, now: Date): unknown {
 return row.kind === "day" ? [row, chatDayLabel(row.ms, now)] : row;
}

/** Identifies the single running step that matches the current working snapshot, regardless of
 *  whether a later reply closed its work group (e.g. an agy background command followed by a
 *  reply). Does not promote historical steps still marked running that do not match the snapshot. */
export function activeWorkingStepId(entries: readonly Entry[], working?: TranscriptWorking | null): string | null {
 if (!working) return null;
 const tool = typeof working.tool === "string" ? working.tool.trim() : "";
 const intent = typeof working.intent === "string" ? working.intent.trim() : "";
 const since = typeof working.since_ms === "number" && Number.isFinite(working.since_ms) && working.since_ms > 0 ? working.since_ms : 0;
 if (!tool && !intent && !since) return null;
 const matches = (e: Entry) =>
  e.kind === "step" && e.status === "running"
  && (!tool || (e.tool ?? "").trim() === tool)
  && (!intent || (e.intent ?? "").trim() === intent);
 if (since > 0) {
  for (let i = entries.length - 1; i >= 0; i--) {
   const e = entries[i]!;
   if (matches(e) && e.ts_ms === since) return e.id;
  }
  if (tool || intent) {
   for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]!;
    if (matches(e) && (e.ts_ms === 0 || e.ts_ms >= since)) return e.id;
   }
  }
  return null;
 }
 for (let i = entries.length - 1; i >= 0; i--) {
  const e = entries[i]!;
  if (matches(e)) return e.id;
 }
 return null;
}

/** The steps in a work group that should display live running state and command previews. */
export function liveWorkSteps(work: WorkRow, liveChat: boolean): Entry[] {
 if (!liveChat || !work.live) return [];
 const active = work.activeStepIds ? new Set(work.activeStepIds) : null;
 return work.steps.filter(step => step.status === "running" && (!active || active.has(step.id)));
}

/** The entries that start a new turn: a prompt, a handover from the Inbox or a topic (relay), a
 *  compaction (summary). Prompt history's auto-read ends a prompt's turn at one too (drawnTurns). */
export const TURN_START_KINDS: ReadonlySet<string> = new Set(["user", "relay", "summary"]);

/** The entry kinds groupTranscript draws a row for, besides thoughts and steps. */
const ROW_KINDS: ReadonlySet<string> = new Set(["user", "relay", "reply", "note", "plan", "ask", "turn_end", "summary", "topic_suggestion"]);
/** How groupTranscript takes an entry: a thought or a step joins the run of work it is in
 *  ("work"); an empty reply or a kind it draws nothing for leaves that run open ("skip"); any
 *  other closes it ("row"). */
export function runPart(entry: Entry): "work" | "skip" | "row" {
 if (entry.kind === "thinking" || entry.kind === "step") return "work";
 if (entry.kind === "reply" && !(entry.text ?? "").trim()) return "skip";
 return ROW_KINDS.has(entry.kind) ? "row" : "skip";
}

// TranscriptGrouping.turns: consecutive thoughts/steps form one run. A turn start
// (TURN_START_KINDS) starts a new turn; only that turn's newest plan remains visible.
export function groupTranscript(entries: Entry[], working: boolean | TranscriptWorking | null | undefined): ChatRow[] {
 const rows: (ChatRow | null)[] = [];
 let work: WorkRow | null = null;
 let plan: number | null = null;
 let previousPrompt: number | null = null;
 const close = (at?: number) => {
  if (!work) return;
  if (at !== undefined) work.endMs = Math.max(work.endMs, at);
  rows.push(work); work = null;
 };
 for (const entry of entries) {
  const part = runPart(entry);
  if (part === "work") {
   work ??= { kind: "work", id: entry.id, thoughts: [], steps: [], startMs: entry.ts_ms, endMs: entry.ts_ms, live: false };
   work.endMs = Math.max(work.endMs, entry.ts_ms);
   if (entry.kind === "thinking") { const text = (entry.text ?? "").trim(); if (text) work.thoughts.push(text); }
   else work.steps.push(entry);
   continue;
  }
  if (part === "skip") continue;
  close(entry.ts_ms);
  if (TURN_START_KINDS.has(entry.kind)) plan = null;
  if (entry.kind === "user" && entry.ts_ms > 0) {
   if (needsDaySeparator(previousPrompt, entry.ts_ms)) rows.push({ kind: "day", id: `day:${entry.id}`, ms: entry.ts_ms });
   previousPrompt = entry.ts_ms;
  }
  if (entry.kind === "turn_end" && entry.status === "done") continue;
  if (entry.kind === "plan") { if (plan !== null) rows[plan] = null; plan = rows.length; }
  rows.push({ kind: "entry", id: entry.id, entry });
 }
 const isWorking = Boolean(working);
 const snapshot = typeof working === "object" && working !== null ? working : null;
 if (work && isWorking) work.live = true;
 close();
 const activeId = snapshot ? activeWorkingStepId(entries, snapshot) : null;
 if (activeId) {
  for (const row of rows) {
   if (row?.kind === "work" && !row.live && row.steps.some(step => step.id === activeId)) {
    row.live = true;
    row.activeStepIds = [activeId];
    break;
   }
  }
 }
 return rows.filter((row): row is ChatRow => row !== null);
}
/** The key of the work group (groupTranscript's work row, keyed by the first thought or step of
 *  its run) whose run holds entry `id`; null when `id` is not loaded or no thought or step
 *  (herdrup #884, #892, #900, #901 reviews). Every merge keeps the entries the chat holds and puts
 *  the ones it adds before them (an older page, a reread's older part) or after them, so a run
 *  member stays in its run whatever was prepended (rekeying the group) or appended (extending it,
 *  a reply, a turn_end marker, a new turn with its own group). */
export function workGroupHolding(entries: readonly Entry[], id: string): string | null {
 let key: string | null = null;
 for (const entry of entries) {
  const part = runPart(entry);
  if (part === "work") key ??= entry.id;
  else if (part === "row") key = null;
  if (entry.id === id) return part === "work" ? key : null;
 }
 return null;
}

// The latest live snapshot wins, including an explicitly empty plan. Older
// transcript pages contribute history, never live metadata.
export function currentPlan(page: TranscriptPage | null, entries: Entry[]): PlanItem[] {
 if (page?.plan != null) return page.plan;
 for (let i = entries.length - 1; i >= 0; i--) if (entries[i]!.kind === "plan") return entries[i]!.items ?? [];
 return [];
}
export function planDone(item: PlanItem): boolean {
 if (["pending", "completed", "blocked", "unknown", "in_progress"].includes(item.status ?? "")) return item.status === "completed";
 return item.done ?? false;
}

/** The task the agent works on: the first in progress, else the first one left. */
export function nextTask(items: readonly PlanItem[]): PlanItem | undefined {
 return items.find(item => item.status === "in_progress") ?? items.find(item => !planDone(item));
}

/** Maximum UTF-8 bytes per single terminal input IPC write (matches app/desk_interaction.go). */
export const MAX_TERMINAL_INPUT_BYTES = 256 * 1024;
export interface ByteFrame { frame: string; seq: number; epoch: number; data_b64?: string; history_b64?: string; cols?: number; rows?: number; history_cursor?: string }
type Uint8ArrayWithBase64 = Uint8ArrayConstructor & { fromBase64?: (encoded: string) => Uint8Array };
export function bytes(encoded: string | undefined): Uint8Array {
 if (!encoded) return new Uint8Array(0);
 const fromBase64 = (Uint8Array as Uint8ArrayWithBase64).fromBase64;
 if (typeof fromBase64 === "function") return fromBase64(encoded);
 const binary = atob(encoded);
 const out = new Uint8Array(binary.length);
 for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
 return out;
}
// SSH preserves frame order. A new epoch requires a reset; offsets may not
// go backwards. A reset is a rendered seed, not a raw offset-length payload.
export class TerminalSequence {
 epoch: number | null = null;
 seq = 0;
 accept(frame: ByteFrame): boolean {
  if (frame.frame === "reset") { this.epoch = frame.epoch; this.seq = frame.seq; return true; }
  if (frame.epoch !== this.epoch || frame.seq < this.seq) return false;
  this.seq = frame.seq;
  return true;
 }
}

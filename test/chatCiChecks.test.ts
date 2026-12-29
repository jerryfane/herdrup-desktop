import { afterAll, beforeAll, beforeEach, expect, mock, setDefaultTimeout, test } from "bun:test";
setDefaultTimeout(20_000);
import { FakeDocument, FakeElement } from "./fakeDom";
import { openStatus } from "./openStatus";
import { importPage } from "./importPage";
import {
 ciCheckDurationMs,
 ciCheckIsFinished,
 ciCheckRow,
 ciCheckSheetTitle,
 ciCheckStartedMs,
 ciCheckStatus,
 ciChecksSummary,
 ciCheckTitle,
 ciJobRow,
 safeGitHubUrl,
 type TranscriptCiCheck,
 type TranscriptCiJob,
} from "../src/interactionModel";
import type * as Interaction from "../src/interaction";
import * as chatMarkdown from "../src/chatMarkdown";
import type { AgentTarget } from "../src/mygo";

mock.module("../src/chatMarkdown", () => ({
 ...chatMarkdown,
 markdown: (text: string) => {
  const body = document.createElement("div");
  body.className = "chat-markdown";
  body.textContent = text;
  return body;
 },
}));

const now = 1_700_000_000_000;

test("ciCheckStatus and ciCheckIsFinished classify active vs completed runs", () => {
 expect(ciCheckStatus("queued")).toBe("queued");
 expect(ciCheckStatus("running")).toBe("running");
 expect(ciCheckStatus("passed")).toBe("passed");
 expect(ciCheckStatus("failed")).toBe("failed");
 expect(ciCheckStatus("cancelled")).toBe("cancelled");
 expect(ciCheckStatus("unknown")).toBe("unknown");
 expect(ciCheckStatus("bogus")).toBe("unknown");
 expect(ciCheckStatus(undefined)).toBe("unknown");

 expect(ciCheckIsFinished({ id: "1", repo: "o/r", status: "queued" })).toBe(false);
 expect(ciCheckIsFinished({ id: "2", repo: "o/r", status: "running" })).toBe(false);
 expect(ciCheckIsFinished({ id: "3", repo: "o/r", status: "unknown" })).toBe(false);
 expect(ciCheckIsFinished({ id: "4", repo: "o/r", status: "passed" })).toBe(true);
 expect(ciCheckIsFinished({ id: "5", repo: "o/r", status: "failed" })).toBe(true);
 expect(ciCheckIsFinished({ id: "6", repo: "o/r", status: "cancelled" })).toBe(true);
});

test("ciCheckTitle and ciCheckSheetTitle format PRs, workflow runs, and fallbacks", () => {
 expect(ciCheckTitle({ id: "pr:jerryfane/herdr#748", repo: "jerryfane/herdr", pull_request: 748 })).toBe("PR #748 · herdr");
 expect(ciCheckTitle({ id: "run:jerryfane/herdr/12345", repo: "jerryfane/herdr", run_id: 12345 })).toBe("Run #12345 · herdr");
 expect(ciCheckTitle({ id: "x", repo: "jerryfane/herdr" })).toBe("herdr");
 expect(ciCheckTitle({ id: "fallback-id", repo: "" })).toBe("fallback-id");

 expect(ciCheckSheetTitle({ id: "1", repo: "jerryfane/herdr", pull_request: 748 })).toBe("CI checks · PR #748");
 expect(ciCheckSheetTitle({ id: "2", repo: "jerryfane/herdr", run_id: 12345 })).toBe("CI checks · Run #12345");
 expect(ciCheckSheetTitle({ id: "3", repo: "jerryfane/herdr" })).toBe("CI checks");
});

test("safeGitHubUrl allows only canonical https://github.com/<path> URLs", () => {
 expect(safeGitHubUrl("https://github.com/jerryfane/herdr/pull/748")).toBe("https://github.com/jerryfane/herdr/pull/748");
 expect(safeGitHubUrl("https://github.com/jerryfane/herdr/actions/runs/99/job/101?check_suite_focus=true#step:4:1"))
  .toBe("https://github.com/jerryfane/herdr/actions/runs/99/job/101?check_suite_focus=true#step:4:1");
 expect(safeGitHubUrl("  https://GITHUB.COM/jerryfane/herdr/pull/1  ")).toBe("https://github.com/jerryfane/herdr/pull/1");

 const rejected = [
  null,
  undefined,
  "",
  "   ",
  "http://github.com/jerryfane/herdr/pull/748",
  "javascript:alert(1)",
  "JAVASCRIPT:alert(1)",
  "data:text/html,<script>alert(1)</script>",
  "vbscript:msgbox(1)",
  "file:///etc/passwd",
  "https://github.com",
  "https://github.com/",
  "https://evil.com/github.com/jerryfane/herdr",
  "https://github.com.evil.com/jerryfane/herdr",
  "https://evilgithub.com/jerryfane/herdr",
  "https://sub.github.com/jerryfane/herdr",
  "https://user:pass@github.com/jerryfane/herdr",
  "https://user@github.com/jerryfane/herdr",
  "https://github.com:8443/jerryfane/herdr",
  "https://github.com\\@evil.com/a",
  "https://github.com/jerryfane/herdr\n",
  "https://github.com/jerryfane/herdr\t",
  "\u0000https://github.com/jerryfane/herdr",
 ];
 for (const raw of rejected) {
  expect(safeGitHubUrl(raw)).toBeNull();
 }
});

test("ciCheckRow formats running checks, named failures, durations, and rate-limited states", () => {
 const running: TranscriptCiCheck = {
  id: "pr:jerryfane/herdr#748",
  kind: "pull_request",
  repo: "jerryfane/herdr",
  pull_request: 748,
  status: "running",
  passed: 5,
  failed: 0,
  running: 2,
  skipped: 0,
  total: 7,
  updated_ms: now - 10_000,
  jobs: [
   { name: "test (linux)", status: "running", started_ms: now - 95_000 },
   { name: "lint", status: "passed", started_ms: now - 80_000, completed_ms: now - 50_000 },
  ],
 };
 expect(ciCheckStartedMs(running)).toBe(now - 95_000);
 expect(ciCheckRow(running, now)).toMatchObject({
  dot: "working",
  status: "running",
  pending: true,
  title: "PR #748 · herdr",
  subtitle: "5/7 passed · 2 pending",
  outcome: "1 min",
  hasElapsed: true,
 });

 const failing: TranscriptCiCheck = {
  id: "pr:jerryfane/herdr#749",
  kind: "pull_request",
  repo: "jerryfane/herdr",
  pull_request: 749,
  status: "failed",
  passed: 4,
  failed: 1,
  running: 0,
  skipped: 0,
  total: 5,
  updated_ms: now - 60_000,
  jobs: [
   { name: "check (macos-latest)", status: "failed", conclusion: "failure", started_ms: now - 180_000, completed_ms: now - 60_000 },
  ],
 };
 expect(ciCheckDurationMs(failing)).toBe(120_000);
 expect(ciCheckRow(failing, now)).toMatchObject({
  dot: "died",
  status: "failed",
  pending: false,
  title: "PR #749 · herdr",
  subtitle: "check (macos-latest) failed",
  outcome: "failed · 2 min",
  hasElapsed: false,
 });

 const multiFail: TranscriptCiCheck = {
  ...failing,
  failed: 2,
  jobs: [
   { name: "check (macos-latest)", status: "failed" },
   { name: "check (ubuntu-latest)", status: "failed" },
  ],
 };
 expect(ciCheckRow(multiFail, now).subtitle).toBe("check (macos-latest) +1 failed");

 const rateLimited: TranscriptCiCheck = {
  id: "run:jerryfane/herdr/99",
  kind: "workflow_run",
  repo: "jerryfane/herdr",
  run_id: 99,
  status: "unknown",
  total: 0,
  rate_limited: true,
  updated_ms: now - 5_000,
 };
 expect(ciCheckRow(rateLimited, now)).toMatchObject({
  dot: "idle",
  pending: true,
  title: "Run #99 · herdr",
  subtitle: "rate limited",
  outcome: "paused",
 });
});

test("ciChecksSummary formats status counts for card header", () => {
 const mk = (status: string, over?: Partial<TranscriptCiCheck>): TranscriptCiCheck => ({ id: status, repo: "o/r", status, ...over });
 expect(ciChecksSummary([mk("running"), mk("passed"), mk("passed")])).toBe("1 running · 2 passed");
 expect(ciChecksSummary([mk("failed"), mk("passed")])).toBe("1 failed · 1 passed");
 expect(ciChecksSummary([mk("queued"), mk("cancelled"), mk("unknown")])).toBe("1 queued · 1 cancelled · 1 unknown");
 expect(ciChecksSummary([mk("queued"), mk("cancelled"), mk("unknown", { fetched_ms: null })], new Set(["unknown"]))).toBe("1 queued · 1 checking · 1 cancelled");
 expect(ciChecksSummary([mk("unknown", { fetched_ms: now - 1_000 })], new Set(["unknown"]))).toBe("1 unknown");
 expect(ciChecksSummary([mk("unknown", { fetched_ms: null, rate_limited: true })], new Set(["unknown"]))).toBe("1 unknown");
});

test("seeded property/fuzz test: 360 randomized TranscriptCiCheck payloads and adversarial URLs hold invariants", () => {
 // Deterministic xorshift32 PRNG.
 let seed = 0x5eedc174;
 const nextU32 = () => {
  seed ^= seed << 13;
  seed ^= seed >>> 17;
  seed ^= seed << 5;
  return seed >>> 0;
 };
 const pick = <T>(xs: readonly T[]): T => xs[nextU32() % xs.length]!;

 const statuses = ["queued", "running", "passed", "failed", "cancelled", "unknown", "weird", "", undefined] as const;
 const conclusions = ["success", "failure", "skipped", "neutral", "timed_out", "cancelled", "", null, undefined] as const;
 const urls = [
  "https://github.com/jerryfane/herdr/actions/runs/1/job/2",
  "https://github.com/jerryfane/herdr/pull/748/checks",
  "http://github.com/jerryfane/herdr/pull/748",
  "javascript:alert(1)",
  "javascript://github.com/%0aalert(1)",
  "data:text/html;base64,PHNjcmlwdD4=",
  "https://github.com.evil.example/a/b",
  "https://user:pw@github.com/a/b",
  "https://github.com:444/a/b",
  "https://github.com\\@evil.com/a",
  "https://github.com/",
  "https://github.com/a/b\r\nX-Injected: 1",
  "",
  null,
  undefined,
 ] as const;
 const nums = [0, 1, 2, 7, 40, -5, Number.NaN, Number.POSITIVE_INFINITY, undefined] as const;
 const validDots = new Set(["idle", "working", "done", "died", "muted"]);

 const t0 = Date.now();
 for (let i = 0; i < 360; i++) {
  const jobCount = nextU32() % 8;
  const jobs: TranscriptCiJob[] = [];
  for (let j = 0; j < jobCount; j++) {
   const started = nextU32() % 3 === 0 ? now - (nextU32() % 500_000) : (nextU32() % 2 === 0 ? null : -10);
   const completed = started && started > 0 && nextU32() % 2 === 0 ? started + (nextU32() % 120_000) : null;
   jobs.push({
    name: nextU32() % 10 === 0 ? "" : `job-${j} (os-${nextU32() % 3})`,
    status: pick(statuses),
    conclusion: pick(conclusions),
    detail: nextU32() % 3 === 0 ? `step ${j}` : null,
    started_ms: started,
    completed_ms: completed,
    url: pick(urls),
   });
  }
  const check: TranscriptCiCheck = {
   id: `id-${i}`,
   kind: pick(["pull_request", "workflow_run", "other", undefined]),
   repo: pick(["jerryfane/herdr", "a/b/c", "", "///"]),
   pull_request: nextU32() % 2 === 0 ? (nextU32() % 999) + 1 : null,
   run_id: nextU32() % 2 === 0 ? (nextU32() % 99_999) + 1 : null,
   title: nextU32() % 2 === 0 ? `PR title ${i}` : null,
   branch: nextU32() % 2 === 0 ? `feat/branch-${i}` : null,
   head_sha: nextU32() % 2 === 0 ? "abcdef1234567890" : null,
   pr_state: pick(["open", "draft", "merged", "closed", null]),
   status: pick(statuses),
   passed: pick(nums),
   failed: pick(nums),
   running: pick(nums),
   skipped: pick(nums),
   total: pick(nums),
   rate_limited: nextU32() % 5 === 0,
   updated_ms: nextU32() % 3 === 0 ? now - (nextU32() % 200_000) : 0,
   url: pick(urls),
   jobs,
  };

  const row = ciCheckRow(check, now);
  expect(validDots.has(row.dot)).toBe(true);
  expect(row.title.length).toBeGreaterThan(0);
  expect(row.subtitle.length).toBeGreaterThan(0);
  expect(row.outcome.length).toBeGreaterThan(0);
  expect(row.title).not.toContain("NaN");
  expect(row.subtitle).not.toContain("NaN");
  expect(row.outcome).not.toContain("NaN");
  if (row.url !== null) {
   expect(row.url.startsWith("https://github.com/")).toBe(true);
   const parsed = new URL(row.url);
   expect(parsed.protocol).toBe("https:");
   expect(parsed.hostname).toBe("github.com");
   expect(parsed.username).toBe("");
   expect(parsed.password).toBe("");
   expect(parsed.port).toBe("");
  }

  const stale = ciCheckStatus(check.status) === "unknown";
  for (const job of jobs) {
   const jr = ciJobRow(job, now, { stale });
   expect(validDots.has(jr.dot)).toBe(true);
   expect(jr.name.length).toBeGreaterThan(0);
   expect(jr.statusText.length).toBeGreaterThan(0);
   expect(jr.duration ?? "").not.toContain("NaN");
   if (stale) {
    expect(jr.live).toBe(false);
    expect(jr.dot).toBe("muted");
    expect(jr.statusText.startsWith("last known: ")).toBe(true);
   }
   if (jr.url !== null) {
    expect(jr.url.startsWith("https://github.com/")).toBe(true);
    const parsed = new URL(jr.url);
    expect(parsed.protocol).toBe("https:");
    expect(parsed.hostname).toBe("github.com");
   }
  }
  expect(ciChecksSummary([check]).length).toBeGreaterThan(0);
  expect(ciChecksSummary([check], new Set([check.id])).length).toBeGreaterThan(0);
  expect(ciCheckRow(check, now, { isChecking: true }).outcome.length).toBeGreaterThan(0);
 }
 expect(Date.now() - t0).toBeLessThan(2000);
});

// ---- DOM card + detail sheet + live poll tests ----

const doc = new FakeDocument();
const G = globalThis as Record<string, unknown>;
const saved: Record<string, unknown> = {};
let calls: { method: string; args: unknown[] }[] = [];
let answers: Record<string, (...args: unknown[]) => unknown> = {};
let pageMod: typeof Interaction;

async function settle() {
 for (let i = 0; i < 40; i++) await new Promise<void>(resolve => setImmediate(resolve));
 openStatus(doc.body);
}

beforeAll(async () => {
 const globals: Record<string, unknown> = {
  document: doc,
  HTMLElement: FakeElement,
  HTMLDetailsElement: class {},
  HTMLInputElement: class {},
  Node: FakeElement,
  window: Object.assign(doc.defaultView, { setTimeout, clearTimeout, setInterval, clearInterval, devicePixelRatio: 1 }),
  devicePixelRatio: 1,
  localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  getComputedStyle: () => ({ getPropertyValue: () => "" }),
  CSS: { escape: (text: string) => text },
  matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
  requestAnimationFrame: (run: () => void) => setImmediate(run),
  cancelAnimationFrame: () => {},
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} },
  mygo: {
   callWith(method: string, args: unknown[]) { return this.call(method, ...args); },
   call: async (method: string, ...args: unknown[]) => {
    calls.push({ method, args });
    return answers[method]?.(...args);
   },
   on: () => () => {},
   once: () => () => {},
  },
 };
 for (const [k, v] of Object.entries(globals)) {
  saved[k] = G[k];
  G[k] = v;
 }
 pageMod = await importPage(() => import("../src/interaction"));
 const detail = doc.createElement("div");
 doc.body.append(detail);
 pageMod.initInteraction(detail as unknown as HTMLElement, async () => doc.createElement("span") as unknown as Element, () => {});
});

afterAll(() => {
 pageMod?.closeInteraction();
 for (const dialog of doc.body.all().filter(n => n.tagName === "dialog")) dialog.close();
 for (const [k, v] of Object.entries(saved)) {
  if (v === undefined) delete G[k];
  else G[k] = v;
 }
});

beforeEach(() => {
 pageMod.closeInteraction();
 calls = [];
 answers = {};
});

function ciSheet() {
 return doc.body.all().find(n => n.tagName === "dialog" && n.classList.contains("ci-sheet"));
}

async function withFakeClock<T>(initialNow: number, fn: (clock: {
 now(): number;
 advance(ms: number): void;
 tick(): void;
 activeIntervals: Map<number, () => void>;
 clearedCount(): number;
}) => Promise<T>): Promise<T> {
 const win = G.window as { setInterval: typeof setInterval; clearInterval: typeof clearInterval };
 const realSet = win.setInterval, realClear = win.clearInterval, realNow = Date.now;
 const activeIntervals = new Map<number, () => void>();
 let nextId = 1, cleared = 0, fakeNow = initialNow;
 win.setInterval = ((cb: () => void) => { const id = nextId++; activeIntervals.set(id, cb); return id; }) as unknown as typeof setInterval;
 win.clearInterval = ((id: number) => { if (activeIntervals.delete(id)) cleared++; }) as unknown as typeof clearInterval;
 Date.now = () => fakeNow;
 try {
  return await fn({
   now: () => fakeNow,
   advance: (ms: number) => { fakeNow += ms; },
   tick: () => { for (const cb of [...activeIntervals.values()]) cb(); },
   activeIntervals,
   clearedCount: () => cleared,
  });
 } finally {
  Date.now = realNow;
  win.setInterval = realSet;
  win.clearInterval = realClear;
  pageMod.closeInteraction();
 }
}

async function mountChatWithCiChecks(
 transcriptFn: () => unknown,
 guest = false,
 ownerScope?: string,
 overrides?: {
  view?: Record<string, unknown>;
  answers?: Record<string, (...args: unknown[]) => unknown>;
 },
) {
 answers = {
  "Desk.OpenAgentView": (_target: unknown, token: unknown) => ({
   token, paneID: "p1", name: "herdr-app", harness: "omp",
   heading: "herdr-app · omp", group: "idle", status: "Idle",
   guest, guestGram: false, plainTerminal: false, askForm: false, topicSessions: [],
   ...overrides?.view,
  }),
  "Desk.CloseAgentView": () => undefined,
  "Desk.ChatTranscript": transcriptFn,
  "Desk.OpenExternalURL": () => undefined,
  "Desk.TopicsAvailable": () => false,
  "Desk.PaneMuted": () => false,
  "Desk.SavedPrompts": () => [],
  "Desk.ComposerAttachments": () => ({ chips: [] }),
  "Desk.GuestChatAvailable": () => ({ available: true, ownerOrigin: false }),
  "Desk.State": () => ({ phase: "connected", guest: { features: { gram: false }, ...(ownerScope === undefined ? {} : { ownerScope }) } }),
  ...overrides?.answers,
 };
 await pageMod.selectInteraction({ machineID: "m1", session: "", paneID: "p1" } as unknown as AgentTarget);
 await settle();
 return { root: doc.body };
}

test("CI Checks card renders active runs, folds completed runs, opens detail sheet, and enforces GitHub URL sanitization", async () => {
 const base = Date.now();
 const checks: TranscriptCiCheck[] = [
  {
   id: "pr:jerryfane/herdr#748",
   kind: "pull_request",
   repo: "jerryfane/herdr",
   pull_request: 748,
   title: "CI checks panel",
   branch: "feat/ci-panel",
   head_sha: "ab36a121db524b211ceba6ab36fef0adf653faef",
   pr_state: "open",
   status: "running",
   passed: 5,
   failed: 0,
   running: 2,
   skipped: 0,
   total: 7,
   updated_ms: base - 65_000,
   url: "https://github.com/jerryfane/herdr/pull/748",
   jobs: [
    {
     name: "check (macos-latest)",
     status: "running",
     detail: "cargo test",
     started_ms: base - 65_000,
     url: "https://github.com/jerryfane/herdr/actions/runs/100/job/201",
    },
    {
     name: "malicious-link-job",
     status: "passed",
     started_ms: base - 120_000,
     completed_ms: base - 90_000,
     url: "javascript:alert(1)",
    },
    {
     name: "untrusted-host-job",
     status: "passed",
     url: "https://evil.example/jerryfane/herdr/actions/runs/1",
    },
   ],
  },
  {
   id: "run:jerryfane/herdr/8811",
   kind: "workflow_run",
   repo: "jerryfane/herdr",
   run_id: 8811,
   status: "passed",
   passed: 3,
   failed: 0,
   running: 0,
   skipped: 0,
   total: 3,
   updated_ms: base - 300_000,
   jobs: [
    { name: "release-check", status: "passed", started_ms: base - 400_000, completed_ms: base - 340_000 },
   ],
  },
 ];

 const { root } = await mountChatWithCiChecks(() => JSON.stringify({
  after: "a1", session_id: "s1", entries: [], ci_checks: checks,
 }));
 try {
  const card = root.all().find(n => n.classList.contains("chat-ci"));
  expect(card).toBeDefined();
  const heading = card!.all().find(n => n.classList.contains("chat-plan-heading"));
  expect(heading?.text()).toContain("CHECKS · 1 RUNNING · 1 PASSED");

  // Only active run is visible before expanding completed runs.
  let rows = card!.all().filter(n => n.classList.contains("chat-ci-row"));
  expect(rows).toHaveLength(1);
  expect(rows[0]!.tagName).toBe("button");
  expect(rows[0]!.text()).toContain("PR #748 · herdr");
  expect(rows[0]!.text()).toContain("5/7 passed · 2 pending");

  // Unfold completed runs.
  const completedToggle = card!.all().find(n => n.classList.contains("chat-subagents-finished"));
  expect(completedToggle?.text()).toContain("1 completed");
  completedToggle!.click();
  rows = card!.all().filter(n => n.classList.contains("chat-ci-row"));
  expect(rows).toHaveLength(2);
  expect(rows[1]!.text()).toContain("Run #8811 · herdr");
  expect(rows[1]!.text()).toContain("3/3 passed");

  // Click the running check to open the detail sheet.
  rows[0]!.click();
  await settle();
  const sheet = ciSheet();
  expect(sheet).toBeDefined();
  expect(sheet!.all().find(n => n.tagName === "header")?.text()).toContain("CI checks · PR #748");
  expect(sheet!.text()).toContain("feat/ci-panel");
  expect(sheet!.text()).toContain("ab36a12");

  const jobRows = sheet!.all().filter(n => n.classList.contains("ci-job-row"));
  expect(jobRows).toHaveLength(3);

  // First job has a safe GitHub URL -> <a> that routes through Desk.OpenExternalURL.
  expect(jobRows[0]!.tagName).toBe("a");
  expect(jobRows[0]!.getAttribute("href")).toBe("https://github.com/jerryfane/herdr/actions/runs/100/job/201");
  jobRows[0]!.click();
  await settle();
  expect(calls.filter(c => c.method === "Desk.OpenExternalURL").map(c => c.args[0]))
   .toEqual(["https://github.com/jerryfane/herdr/actions/runs/100/job/201"]);

  // Malicious javascript: and untrusted host URLs render as non-link <div>s with no href.
  expect(jobRows[1]!.tagName).toBe("div");
  expect(jobRows[1]!.getAttribute("href")).toBeNull();
  expect(jobRows[2]!.tagName).toBe("div");
  expect(jobRows[2]!.getAttribute("href")).toBeNull();
  jobRows[1]!.click();
  jobRows[2]!.click();
  await settle();
  expect(calls.filter(c => c.method === "Desk.OpenExternalURL")).toHaveLength(1);

  // Header "Open on GitHub" link works too.
  const headerLink = sheet!.all().find(n => n.classList.contains("ci-sheet-link"));
  expect(headerLink?.getAttribute("href")).toBe("https://github.com/jerryfane/herdr/pull/748");
  headerLink!.click();
  await settle();
  expect(calls.filter(c => c.method === "Desk.OpenExternalURL").map(c => c.args[0])).toEqual([
   "https://github.com/jerryfane/herdr/actions/runs/100/job/201",
   "https://github.com/jerryfane/herdr/pull/748",
  ]);

  sheet!.close();
  expect(doc.activeElement).toBe(rows[0]!);
 } finally {
  pageMod.closeInteraction();
 }
});

test("CI detail sheet live-updates from transcript polls without stealing scroll or focus", async () => {
 const base = Date.now();
 let currentChecks: TranscriptCiCheck[] = [
  {
   id: "pr:jerryfane/herdr#748",
   kind: "pull_request",
   repo: "jerryfane/herdr",
   pull_request: 748,
   status: "running",
   passed: 1,
   failed: 0,
   running: 1,
   skipped: 0,
   total: 2,
   updated_ms: base - 40_000,
   url: "https://github.com/jerryfane/herdr/pull/748",
   jobs: [
    { name: "lint", status: "passed", started_ms: base - 40_000, completed_ms: base - 20_000, url: "https://github.com/jerryfane/herdr/actions/runs/1/job/1" },
    { name: "test", status: "running", detail: "running suite", started_ms: base - 30_000, url: "https://github.com/jerryfane/herdr/actions/runs/1/job/2" },
   ],
  },
 ];
 let polls = 0;
 const { root } = await mountChatWithCiChecks(() => {
  polls++;
  return JSON.stringify({ after: `a${polls}`, session_id: "s1", entries: [], ci_checks: currentChecks });
 });
 try {
  const row = root.all().find(n => n.classList.contains("chat-ci-row"))!;
  row.click();
  await settle();
  const sheet = ciSheet()!;
  const sheetBody = sheet.all().find(n => n.classList.contains("ci-sheet-body"))!;
  const lintRowBefore = sheet.all().filter(n => n.classList.contains("ci-job-row"))[0]!;
  sheetBody.scrollTop = 140;
  lintRowBefore.focus();
  expect(doc.activeElement).toBe(lintRowBefore);

  // Trigger a refresh with an updated status on the second job while the first job is unchanged.
  currentChecks = [
   {
    ...currentChecks[0]!,
    status: "passed",
    passed: 2,
    running: 0,
    jobs: [
     currentChecks[0]!.jobs![0]!,
     { name: "test", status: "passed", conclusion: "success", started_ms: base - 30_000, completed_ms: base - 2_000, url: "https://github.com/jerryfane/herdr/actions/runs/1/job/2" },
    ],
   },
  ];
  const refreshBtn = doc.body.all().find(n => n.tagName === "button" && n.getAttribute("aria-label") === "Refresh");
  expect(refreshBtn).toBeDefined();
  refreshBtn!.click();
  await settle();

  // Sheet updated in place: second job is now passed, scrollTop preserved, and focus stayed on lintRowBefore!
  const jobRowsAfter = sheet.all().filter(n => n.classList.contains("ci-job-row"));
  expect(jobRowsAfter[0]).toBe(lintRowBefore);
  expect(doc.activeElement).toBe(lintRowBefore);
  expect(sheetBody.scrollTop).toBe(140);
  expect(jobRowsAfter[1]!.dataset.status).toBe("passed");
  expect(sheet.text()).toContain("2/2 passed");

  // Unchanged poll keeps every job row node identical too.
  const secondRowBefore = jobRowsAfter[1]!;
  refreshBtn!.click();
  await settle();
  expect(sheet.all().filter(n => n.classList.contains("ci-job-row"))[1]).toBe(secondRowBefore);
  expect(doc.activeElement).toBe(lintRowBefore);

  // If the check drops out of ci_checks on a later poll, the sheet shows a quiet notice without closing.
  currentChecks = [];
  refreshBtn!.click();
  await settle();
  const notice = sheet.all().find(n => n.classList.contains("ci-sheet-notice"))!;
  expect(notice.hidden).toBe(false);
  expect(notice.text()).toContain("no longer in recent checks");
  sheet.close();
  // Trigger row is gone after ci_checks cleared: focus falls back past it instead of staying on body (#1009).
  expect(doc.activeElement).not.toBe(doc.body);
 } finally {
  pageMod.closeInteraction();
 }
});

test("tickCiChecks updates active row and open detail sheet job elapsed times locally", async () => {
 await withFakeClock(1_700_000_100_000, async (clock) => {
  const check: TranscriptCiCheck = {
   id: "pr:jerryfane/herdr#748",
   kind: "pull_request",
   repo: "jerryfane/herdr",
   pull_request: 748,
   status: "running",
   passed: 0,
   failed: 0,
   running: 1,
   skipped: 0,
   total: 1,
   updated_ms: clock.now() - 15_000,
   jobs: [{ name: "test", status: "running", started_ms: clock.now() - 15_000 }],
  };
  const { root } = await mountChatWithCiChecks(() => JSON.stringify({
   after: "a1", session_id: "s1", entries: [], ci_checks: [check],
  }));
  const row = root.all().find(n => n.classList.contains("chat-ci-row"))!;
  expect(row.all().find(n => n.classList.contains("chat-ci-outcome"))?.textContent).toBe("15 s");
  row.click();
  await settle();
  const sheet = ciSheet()!;
  expect(sheet.all().find(n => n.classList.contains("ci-job-duration"))?.textContent).toBe("15 s");

  // Advance clock by 60 seconds and invoke captured interval tick.
  clock.advance(60_000);
  expect(clock.activeIntervals.size).toBeGreaterThanOrEqual(1);
  clock.tick();

  expect(row.all().find(n => n.classList.contains("chat-ci-outcome"))?.textContent).toBe("1 min");
  expect(sheet.all().find(n => n.classList.contains("ci-job-duration"))?.textContent).toBe("1 min");
  sheet.close();
 });
});

test("owner links open CI checks sheet; guest share links stay strictly non-interactive", async () => {
 const check: TranscriptCiCheck = {
  id: "pr:jerryfane/herdr#748",
  kind: "pull_request",
  repo: "jerryfane/herdr",
  pull_request: 748,
  status: "running",
  passed: 1,
  failed: 0,
  running: 1,
  skipped: 0,
  total: 2,
  updated_ms: Date.now() - 10_000,
  url: "https://github.com/jerryfane/herdr/pull/748",
  jobs: [{ name: "ci", status: "running", url: "https://github.com/jerryfane/herdr/actions/runs/1/job/1" }],
 };
 const page = () => JSON.stringify({ after: "a1", session_id: "s1", entries: [], ci_checks: [check] });

 for (const scope of ["chat", "terminal"]) {
  const { root } = await mountChatWithCiChecks(page, true, scope);
  try {
   const row = root.all().find(n => n.classList.contains("chat-ci-row"))!;
   expect(row.tagName).toBe("button");
   row.click();
   await settle();
   expect(ciSheet()).toBeDefined();
   ciSheet()!.close();
  } finally {
   pageMod.closeInteraction();
   calls = [];
  }
 }

 // Guest share (guest: true, ownerScope: undefined): never clickable, never opens sheet or URLs.
 const { root } = await mountChatWithCiChecks(page, true, undefined);
 try {
  const row = root.all().find(n => n.classList.contains("chat-ci-row"))!;
  expect(row.tagName).toBe("div");
  row.click();
  await settle();
  expect(ciSheet()).toBeUndefined();
  expect(calls.filter(c => c.method === "Desk.OpenExternalURL")).toHaveLength(0);
 } finally {
  pageMod.closeInteraction();
 }
});

test("P1a regression: queued checks report queued (not running) and failed checks with outstanding jobs stay unfinished", () => {
 const queuedCheck: TranscriptCiCheck = {
  id: "pr:jerryfane/herdr#801",
  kind: "pull_request",
  repo: "jerryfane/herdr",
  pull_request: 801,
  status: "queued",
  passed: 0,
  failed: 0,
  running: 2,
  skipped: 0,
  total: 2,
  updated_ms: now - 10_000,
 };
 const queuedRow = ciCheckRow(queuedCheck, now);
 expect(queuedRow.subtitle).toBe("2 queued");
 expect(queuedRow.subtitle).not.toContain("running");

 const mixedRunningCheck: TranscriptCiCheck = {
  id: "pr:jerryfane/herdr#802",
  kind: "pull_request",
  repo: "jerryfane/herdr",
  pull_request: 802,
  status: "running",
  passed: 3,
  failed: 0,
  running: 2,
  skipped: 0,
  total: 5,
  updated_ms: now - 10_000,
 };
 expect(ciCheckRow(mixedRunningCheck, now).subtitle).toBe("3/5 passed · 2 pending");

 const failedWithRunning: TranscriptCiCheck = {
  id: "pr:jerryfane/herdr#803",
  kind: "pull_request",
  repo: "jerryfane/herdr",
  pull_request: 803,
  status: "failed",
  passed: 2,
  failed: 1,
  running: 1,
  skipped: 0,
  total: 4,
  updated_ms: now - 10_000,
  jobs: [
   { name: "lint", status: "failed", conclusion: "failure" },
   { name: "test", status: "running", started_ms: now - 10_000 },
  ],
 };
 expect(ciCheckIsFinished(failedWithRunning)).toBe(false);
 expect(ciCheckRow(failedWithRunning, now)).toMatchObject({
  dot: "died",
  status: "failed",
  pending: true,
  subtitle: "lint failed · 1 pending",
 });

 const cancelledWithRunning: TranscriptCiCheck = {
  id: "pr:jerryfane/herdr#804",
  repo: "jerryfane/herdr",
  status: "cancelled",
  running: 1,
  total: 2,
 };
 expect(ciCheckIsFinished(cancelledWithRunning)).toBe(false);
});

test("P1b regression: unknown/rate-limited CI snapshot presents cached jobs as last-known and non-live", async () => {
 const base = Date.now();
 const staleCheck: TranscriptCiCheck = {
  id: "pr:jerryfane/herdr#805",
  kind: "pull_request",
  repo: "jerryfane/herdr",
  pull_request: 805,
  status: "unknown",
  rate_limited: true,
  passed: 3,
  failed: 0,
  running: 1,
  skipped: 0,
  total: 4,
  updated_ms: base - 45_000,
  jobs: [
   { name: "build", status: "running", started_ms: base - 45_000, url: "https://github.com/jerryfane/herdr/actions/runs/5/job/1" },
   { name: "lint", status: "passed", started_ms: base - 90_000, completed_ms: base - 60_000 },
  ],
 };

 const cardModel = ciCheckRow(staleCheck, base);
 expect(cardModel.subtitle).toContain("last known");
 expect(cardModel.subtitle).not.toContain("1 running");
 expect(cardModel.hasElapsed).toBe(false);

 const { root } = await mountChatWithCiChecks(() => JSON.stringify({
  after: "a1", session_id: "s1", entries: [], ci_checks: [staleCheck],
 }));
 try {
  const row = root.all().find(n => n.classList.contains("chat-ci-row"))!;
  expect(row.text()).toContain("last known");
  expect(row.text()).not.toContain("1 running");
  row.click();
  await settle();
  const sheet = ciSheet()!;
  const jobRows = sheet.all().filter(n => n.classList.contains("ci-job-row"));
  expect(jobRows).toHaveLength(2);
  // Cached running job must NOT be live-ticking or pulsing while updates are paused/unknown.
  expect(jobRows[0]!.dataset.dot).toBe("muted");
  expect(jobRows[0]!.text()).toContain("last known: running");
  const dur = jobRows[0]!.all().find(n => n.classList.contains("ci-job-duration"));
  expect(dur?.dataset.started).toBeUndefined();
  sheet.close();
 } finally {
  pageMod.closeInteraction();
 }
});

test("P2a regression: CI refresh preserves keyboard focus on the focused job link when it transitions running to passed with same URL", async () => {
 const base = Date.now();
 const jobUrl = "https://github.com/jerryfane/herdr/actions/runs/77/job/202";
 let currentChecks: TranscriptCiCheck[] = [
  {
   id: "pr:jerryfane/herdr#806",
   kind: "pull_request",
   repo: "jerryfane/herdr",
   pull_request: 806,
   status: "running",
   passed: 0,
   failed: 0,
   running: 1,
   skipped: 0,
   total: 1,
   updated_ms: base - 30_000,
   jobs: [
    { name: "test", status: "running", detail: "running suite", started_ms: base - 30_000, url: jobUrl },
   ],
  },
 ];
 let polls = 0;
 const { root } = await mountChatWithCiChecks(() => {
  polls++;
  return JSON.stringify({ after: `a${polls}`, session_id: "s1", entries: [], ci_checks: currentChecks });
 });
 try {
  root.all().find(n => n.classList.contains("chat-ci-row"))!.click();
  await settle();
  const sheet = ciSheet()!;
  const jobBefore = sheet.all().filter(n => n.classList.contains("ci-job-row"))[0]!;
  expect(jobBefore.tagName).toBe("a");
  jobBefore.focus();
  expect(doc.activeElement).toBe(jobBefore);

  // Same job transitions running -> passed with the same URL.
  currentChecks = [
   {
    ...currentChecks[0]!,
    status: "passed",
    passed: 1,
    running: 0,
    jobs: [
     { name: "test", status: "passed", conclusion: "success", started_ms: base - 30_000, completed_ms: base - 2_000, url: jobUrl },
    ],
   },
  ];
  const refreshBtn = doc.body.all().find(n => n.tagName === "button" && n.getAttribute("aria-label") === "Refresh")!;
  refreshBtn.click();
  await settle();

  const jobAfter = sheet.all().filter(n => n.classList.contains("ci-job-row"))[0]!;
  expect(jobAfter).toBe(jobBefore);
  expect(jobBefore.isConnected).toBe(true);
  expect(jobBefore.inserted).toBe(1);
  expect(doc.activeElement).toBe(jobAfter);
  expect(jobAfter.dataset.status).toBe("passed");
  expect(jobAfter.dataset.dot).toBe("done");
  expect(jobAfter.text()).toContain("passed");
  sheet.close();
 } finally {
  pageMod.closeInteraction();
 }
});

test("P2b regression: missing-check notice clears when the exact same check snapshot returns", async () => {
 const base = Date.now();
 const snapshot: TranscriptCiCheck = {
  id: "pr:jerryfane/herdr#807",
  kind: "pull_request",
  repo: "jerryfane/herdr",
  pull_request: 807,
  status: "passed",
  passed: 2,
  failed: 0,
  running: 0,
  skipped: 0,
  total: 2,
  updated_ms: base - 60_000,
  jobs: [
   { name: "lint", status: "passed", started_ms: base - 60_000, completed_ms: base - 30_000 },
  ],
 };
 let currentChecks: TranscriptCiCheck[] = [snapshot];
 let polls = 0;
 const { root } = await mountChatWithCiChecks(() => {
  polls++;
  return JSON.stringify({ after: `a${polls}`, session_id: "s1", entries: [], ci_checks: currentChecks });
 });
 try {
  // Completed check starts folded; expand and open sheet.
  const completedToggle = root.all().find(n => n.classList.contains("chat-subagents-finished"))!;
  completedToggle.click();
  root.all().find(n => n.classList.contains("chat-ci-row"))!.click();
  await settle();
  const sheet = ciSheet()!;
  const notice = sheet.all().find(n => n.classList.contains("ci-sheet-notice"))!;
  expect(notice.hidden).toBe(true);

  const refreshBtn = doc.body.all().find(n => n.tagName === "button" && n.getAttribute("aria-label") === "Refresh")!;
  // Poll 1: check omitted -> notice appears.
  currentChecks = [];
  refreshBtn.click();
  await settle();
  expect(notice.hidden).toBe(false);
  expect(notice.text()).toContain("no longer in recent checks");

  // Poll 2: exact same snapshot returns -> notice must clear!
  currentChecks = [snapshot];
  refreshBtn.click();
  await settle();
  expect(notice.hidden).toBe(true);
  expect(notice.text()).toBe("");
  sheet.close();
 } finally {
  pageMod.closeInteraction();
 }
});

test("P1b model + P2a duplicate/tag-change + P3b interval lifecycle: stale jobs stay non-live, duplicate job names do not collide, and ticker stops when idle", async () => {
 // Direct ciJobRow stale check.
 const cachedRunning = ciJobRow({ name: "build", status: "running", started_ms: now - 40_000 }, now, { stale: true });
 expect(cachedRunning).toMatchObject({ dot: "muted", statusText: "last known: running", live: false, duration: null });
 const cachedDone = ciJobRow({ name: "lint", status: "passed", started_ms: now - 90_000, completed_ms: now - 60_000 }, now, { stale: true });
 expect(cachedDone).toMatchObject({ dot: "muted", statusText: "last known: passed", live: false, duration: "30 s" });

 await withFakeClock(Date.now(), async (clock) => {
  const base = clock.now();
  let currentChecks: TranscriptCiCheck[] = [
   {
    id: "pr:jerryfane/herdr#808",
    kind: "pull_request",
    repo: "jerryfane/herdr",
    pull_request: 808,
    status: "running",
    passed: 0,
    failed: 0,
    running: 3,
    skipped: 0,
    total: 3,
    updated_ms: base - 20_000,
    jobs: [
     { name: "test", status: "running", started_ms: base - 20_000 },
     { name: "test", status: "queued", started_ms: base - 10_000 },
     { name: "test#2", status: "running", started_ms: base - 15_000, url: "https://github.com/jerryfane/herdr/actions/runs/9/job/3" },
    ],
   },
  ];
  let polls = 0;
  const { root } = await mountChatWithCiChecks(() => {
   polls++;
   return JSON.stringify({ after: `a${polls}`, session_id: "s1", entries: [], ci_checks: currentChecks });
  });
  // Active running check starts exactly one interval.
  expect(clock.activeIntervals.size).toBe(1);

  // Open detail sheet and check distinct non-colliding jobKeys for [test, test, test#2].
  root.all().find(n => n.classList.contains("chat-ci-row"))!.click();
  await settle();
  const sheet = ciSheet()!;
  const jobRows = sheet.all().filter(n => n.classList.contains("ci-job-row"));
  expect(jobRows).toHaveLength(3);
  const keys = new Set(jobRows.map(r => r.dataset.jobKey));
  expect(keys.size).toBe(3);

  // Focus the <a> job (test#2), then remove its URL so it transitions <a> -> <div>; focus stays in dialog.
  const linkedJob = jobRows[2]!;
  expect(linkedJob.tagName).toBe("a");
  linkedJob.focus();
  expect(doc.activeElement).toBe(linkedJob);

  const refreshBtn = doc.body.all().find(n => n.tagName === "button" && n.getAttribute("aria-label") === "Refresh")!;
  currentChecks = [
   {
    ...currentChecks[0]!,
    status: "passed",
    passed: 3,
    running: 0,
    jobs: [
     { name: "test", status: "passed", started_ms: base - 20_000, completed_ms: base - 5_000 },
     { name: "test", status: "passed", started_ms: base - 10_000, completed_ms: base - 5_000 },
     { name: "test#2", status: "passed", started_ms: base - 15_000, completed_ms: base - 5_000, url: null },
    ],
   },
  ];
  refreshBtn.click();
  await settle();

  const updatedRows = sheet.all().filter(n => n.classList.contains("ci-job-row"));
  expect(updatedRows[2]!.tagName).toBe("div");
  expect(sheet.contains(doc.activeElement)).toBe(true);
  // Once no live checks or jobs remain, the 1-second interval is stopped immediately!
  expect(clock.activeIntervals.size).toBe(0);
  expect(clock.clearedCount()).toBeGreaterThanOrEqual(1);

  // Flipping to failed-with-running keeps the check in active (not collapsed) with died dot.
  currentChecks = [
   {
    ...currentChecks[0]!,
    status: "failed",
    passed: 1,
    failed: 1,
    running: 1,
    jobs: [
     { name: "lint", status: "failed", conclusion: "failure" },
     { name: "test", status: "running", started_ms: base - 10_000 },
    ],
   },
  ];
  refreshBtn.click();
  await settle();
  const card = root.all().find(n => n.classList.contains("chat-ci"))!;
  const visibleRows = card.all().filter(n => n.classList.contains("chat-ci-row"));
  expect(visibleRows).toHaveLength(1);
  expect(visibleRows[0]!.dataset.dot).toBe("died");
  expect(visibleRows[0]!.dataset.status).toBe("failed");
  // The open sheet has a live job so interval is active again; closing sheet stops it because card outcome is "failed" (not ticking).
  expect(clock.activeIntervals.size).toBe(1);
  sheet.close();
  expect(clock.activeIntervals.size).toBe(0);
 });
});

test("P1 regression: collapsing a topic CI card does not freeze a visibly expanded Inbox CI timer on unchanged refresh", async () => {
 await withFakeClock(1_700_000_200_000, async (clock) => {
  const inboxCheck: TranscriptCiCheck = {
   id: "pr:jerryfane/herdr#901",
   kind: "pull_request",
   repo: "jerryfane/herdr",
   pull_request: 901,
   status: "running",
   passed: 1,
   failed: 0,
   running: 1,
   skipped: 0,
   total: 2,
   updated_ms: clock.now() - 15_000,
   jobs: [{ name: "inbox-test", status: "running", started_ms: clock.now() - 15_000 }],
  };
  const topicCheck: TranscriptCiCheck = {
   id: "pr:jerryfane/herdr#902",
   kind: "pull_request",
   repo: "jerryfane/herdr",
   pull_request: 902,
   status: "running",
   passed: 0,
   failed: 0,
   running: 1,
   skipped: 0,
   total: 1,
   updated_ms: clock.now() - 20_000,
   jobs: [{ name: "topic-test", status: "running", started_ms: clock.now() - 20_000 }],
  };

  let inboxPolls = 0;
  const { root } = await mountChatWithCiChecks(
   () => {
    inboxPolls++;
    return JSON.stringify({ after: `i${inboxPolls}`, session_id: "s1", entries: [], ci_checks: [inboxCheck] });
   },
   false,
   undefined,
   {
    view: { topicSessions: [{ topicID: "t1", title: "Release prep", createdMs: clock.now() - 60_000 }] },
    answers: {
     "Desk.TopicsAvailable": () => true,
     "Desk.TopicsFollowInbox": () => undefined,
     "Desk.TopicTranscript": () => JSON.stringify({ after: "ta1", session_id: "ts1", entries: [], ci_checks: [topicCheck] }),
    },
   },
  );

  // Start in Inbox: Inbox CI card is expanded with a live timer.
  const inboxTranscript = root.all().find(n => n.classList.contains("chat-surface"))!;
  const inboxCard = inboxTranscript.all().find(n => n.classList.contains("chat-ci"))!;
  expect(inboxCard).toBeDefined();
  expect(inboxCard.firstElementChild?.getAttribute("aria-expanded")).toBe("true");
  expect(inboxCard.all().find(n => n.classList.contains("chat-ci-outcome"))?.textContent).toBe("15 s");
  expect(clock.activeIntervals.size).toBe(1);

  // Open Topics sidebar, open topic "Release prep", and collapse the topic's CI card.
  const topicsBtn = root.all().find(n => n.tagName === "button" && n.text().includes("Topics"));
  topicsBtn?.click();
  await settle();
  const topicRow = root.all().find(n => n.tagName === "button" && n.text().includes("Release prep"))!;
  expect(topicRow).toBeDefined();
  topicRow.click();
  await settle();
  const topicChat = root.all().find(n => n.className === "topic-chat")!;
  expect(topicChat).toBeDefined();
  const topicCard = topicChat.all().find(n => n.classList.contains("chat-ci"))!;
  expect(topicCard).toBeDefined();
  const topicHeading = topicCard.all().find(n => n.classList.contains("chat-plan-heading"))!;
  expect(topicHeading.getAttribute("aria-expanded")).toBe("true");
  topicHeading.click();
  await settle();
  expect(topicCard.firstElementChild?.getAttribute("aria-expanded")).toBe("false");

  // Return to Inbox and refresh with unchanged checks: Inbox card is STILL visibly expanded!
  const inboxNav = root.all().find(n => n.tagName === "button" && n.classList.contains("topics-inbox"))!;
  inboxNav.click();
  await settle();
  const refreshBtn = root.all().find(n => n.tagName === "button" && n.getAttribute("aria-label") === "Refresh")!;
  refreshBtn.click();
  await settle();

  const inboxCardAfter = inboxTranscript.all().find(n => n.classList.contains("chat-ci"))!;
  expect(inboxCardAfter).toBe(inboxCard);
  expect(inboxCardAfter.firstElementChild?.getAttribute("aria-expanded")).toBe("true");
  // Ticker MUST still be active for the visibly expanded Inbox card!
  expect(clock.activeIntervals.size).toBe(1);

  clock.advance(60_000);
  clock.tick();
  expect(inboxCardAfter.all().find(n => n.classList.contains("chat-ci-outcome"))?.textContent).toBe("1 min");
 });
});

test("P2 #1044 regression: omitted check's cached job stops ticking even while another running check keeps the interval alive, then resumes on return", async () => {
 await withFakeClock(1_700_000_300_000, async (clock) => {
  const checkA: TranscriptCiCheck = {
   id: "pr:jerryfane/herdr#910",
   kind: "pull_request",
   repo: "jerryfane/herdr",
   pull_request: 910,
   status: "running",
   passed: 0,
   failed: 0,
   running: 1,
   skipped: 0,
   total: 1,
   updated_ms: clock.now() - 15_000,
   jobs: [{ name: "build-a", status: "running", started_ms: clock.now() - 15_000 }],
  };
  const checkB: TranscriptCiCheck = {
   id: "pr:jerryfane/herdr#911",
   kind: "pull_request",
   repo: "jerryfane/herdr",
   pull_request: 911,
   status: "running",
   passed: 0,
   failed: 0,
   running: 1,
   skipped: 0,
   total: 1,
   updated_ms: clock.now() - 15_000,
   jobs: [{ name: "build-b", status: "running", started_ms: clock.now() - 15_000 }],
  };

  let currentChecks: TranscriptCiCheck[] = [checkA, checkB];
  let polls = 0;
  const { root } = await mountChatWithCiChecks(() => {
   polls++;
   return JSON.stringify({ after: `a${polls}`, session_id: "s1", entries: [], ci_checks: currentChecks });
  });

  // Open detail sheet for checkA while checkB is also running.
  const rows = root.all().filter(n => n.classList.contains("chat-ci-row"));
  expect(rows).toHaveLength(2);
  rows[0]!.click();
  await settle();
  const sheet = ciSheet()!;
  expect(sheet).toBeDefined();
  let jobRow = sheet.all().find(n => n.classList.contains("ci-job-row"))!;
  let dur = jobRow.all().find(n => n.classList.contains("ci-job-duration"));
  expect(jobRow.dataset.dot).toBe("working");
  expect(dur?.dataset.started).toBe(String(clock.now() - 15_000));
  expect(dur?.textContent).toBe("15 s");
  expect(clock.activeIntervals.size).toBe(1);

  // Poll 1: checkA disappears from recent checks while checkB keeps the shared 1s interval alive.
  currentChecks = [checkB];
  const refreshBtn = root.all().find(n => n.tagName === "button" && n.getAttribute("aria-label") === "Refresh")!;
  refreshBtn.click();
  await settle();

  const notice = sheet.all().find(n => n.classList.contains("ci-sheet-notice"))!;
  expect(notice.hidden).toBe(false);
  expect(notice.text()).toContain("no longer in recent checks");
  expect(clock.activeIntervals.size).toBe(1);

  // Omitted check's cached job MUST be downgraded to last-known/stale with NO data-started!
  jobRow = sheet.all().find(n => n.classList.contains("ci-job-row"))!;
  dur = jobRow.all().find(n => n.classList.contains("ci-job-duration"));
  expect(jobRow.dataset.dot).toBe("muted");
  expect(jobRow.text()).toContain("last known: running");
  expect(dur?.dataset.started).toBeUndefined();

  // Advance clock by 60s and fire the shared interval: checkB ticks, omitted checkA sheet job does NOT!
  clock.advance(60_000);
  clock.tick();
  const checkBRow = root.all().find(n => n.classList.contains("chat-ci-row") && n.dataset.checkId === checkB.id)!;
  expect(checkBRow.all().find(n => n.classList.contains("chat-ci-outcome"))?.textContent).toBe("1 min");
  expect(sheet.all().find(n => n.classList.contains("ci-job-duration"))?.textContent ?? "").not.toBe("1 min");

  // Poll 2: exact same checkA returns -> notice clears, live dot & data-started resume, and timer ticks!
  currentChecks = [checkA, checkB];
  refreshBtn.click();
  await settle();
  expect(notice.hidden).toBe(true);
  jobRow = sheet.all().find(n => n.classList.contains("ci-job-row"))!;
  dur = jobRow.all().find(n => n.classList.contains("ci-job-duration"));
  expect(jobRow.dataset.dot).toBe("working");
  expect(dur?.dataset.started).toBe(String(checkA.jobs![0]!.started_ms));

  clock.advance(60_000);
  clock.tick();
  expect(dur?.textContent).toBe("2 min");
  sheet.close();
 });
});

test("P1 regression: automatic poll keeps Open on GitHub link node and keyboard focus across omission, return, and summary updates", async () => {
 const base = 1_700_000_400_000;
 const check: TranscriptCiCheck = {
  id: "pr:jerryfane/herdr#920",
  kind: "pull_request",
  repo: "jerryfane/herdr",
  pull_request: 920,
  title: "Keep link focus",
  branch: "fix/ci-focus",
  head_sha: "abcdef1234567890",
  pr_state: "open",
  status: "passed",
  passed: 2,
  failed: 0,
  running: 0,
  skipped: 0,
  total: 2,
  updated_ms: base - 30_000,
  url: "https://github.com/jerryfane/herdr/pull/920",
  jobs: [
   { name: "lint", status: "passed", started_ms: base - 45_000, completed_ms: base - 30_000 },
  ],
 };
 let currentChecks: TranscriptCiCheck[] = [check];
 let polls = 0;
 try {
  const { root } = await mountChatWithCiChecks(() => {
   polls++;
   return JSON.stringify({ after: `f${polls}`, session_id: "s1", entries: [], ci_checks: currentChecks });
  });
  const card = root.all().find(n => n.classList.contains("chat-ci"))!;
  card.all().find(n => n.classList.contains("chat-subagents-finished"))!.click();
  card.all().find(n => n.classList.contains("chat-ci-row"))!.click();
  await settle();

  const sheet = ciSheet()!;
  expect(sheet).toBeDefined();
  const linkBefore = sheet.all().find(n => n.classList.contains("ci-sheet-link"))!;
  expect(linkBefore).toBeDefined();
  const insertedBefore = linkBefore.inserted;
  linkBefore.focus();
  expect(doc.activeElement).toBe(linkBefore);
  expect(linkBefore.isConnected).toBe(true);

  const refreshBtn = root.all().find(n => n.tagName === "button" && n.getAttribute("aria-label") === "Refresh")!;

  // Poll 1: check is omitted from recent checks -> metaDot flips to "muted".
  currentChecks = [];
  refreshBtn.click();
  await settle();

  const metaDotOmitted = sheet.all().find(n => n.classList.contains("ci-sheet-summary"))!.all().find(n => n.classList.contains("chat-ci-dot"))!;
  expect(metaDotOmitted.dataset.dot).toBe("muted");
  const linkAfterOmit = sheet.all().find(n => n.classList.contains("ci-sheet-link"))!;
  expect(linkAfterOmit).toBe(linkBefore);
  expect(linkBefore.isConnected).toBe(true);
  expect(linkBefore.inserted).toBe(insertedBefore);
  expect(sheet.contains(doc.activeElement)).toBe(true);
  expect(doc.activeElement).toBe(linkBefore);

  // Poll 2: check returns -> metaDot flips back to "done".
  currentChecks = [check];
  refreshBtn.click();
  await settle();

  const metaDotReturned = sheet.all().find(n => n.classList.contains("ci-sheet-summary"))!.all().find(n => n.classList.contains("chat-ci-dot"))!;
  expect(metaDotReturned.dataset.dot).toBe("done");
  const linkAfterReturn = sheet.all().find(n => n.classList.contains("ci-sheet-link"))!;
  expect(linkAfterReturn).toBe(linkBefore);
  expect(linkBefore.isConnected).toBe(true);
  expect(linkBefore.inserted).toBe(insertedBefore);
  expect(doc.activeElement).toBe(linkBefore);

  // Poll 3: URL changes to another safe GitHub URL -> same <a> stays focused and opens new URL.
  const nextUrl = "https://github.com/jerryfane/herdr/pull/920/checks";
  currentChecks = [{ ...check, url: nextUrl }];
  refreshBtn.click();
  await settle();

  const linkAfterUrlChange = sheet.all().find(n => n.classList.contains("ci-sheet-link"))!;
  expect(linkAfterUrlChange).toBe(linkBefore);
  expect(linkAfterUrlChange.getAttribute("href")).toBe(nextUrl);
  expect(linkBefore.inserted).toBe(insertedBefore);
  expect(doc.activeElement).toBe(linkBefore);
  linkAfterUrlChange.click();
  await settle();
  expect(calls.filter(c => c.method === "Desk.OpenExternalURL").at(-1)?.args[0]).toBe(nextUrl);

  // Poll 4: URL disappears while focused -> focus moves cleanly to Done inside the sheet.
  currentChecks = [{ ...check, url: null }];
  refreshBtn.click();
  await settle();

  expect(sheet.all().find(n => n.classList.contains("ci-sheet-link"))).toBeUndefined();
  expect(sheet.contains(doc.activeElement)).toBe(true);
  expect(doc.activeElement?.tagName).toBe("button");
  sheet.close();
 } finally {
  pageMod.closeInteraction();
 }
});

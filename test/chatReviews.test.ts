import { afterAll, beforeAll, beforeEach, expect, mock, setDefaultTimeout, test } from "bun:test";
setDefaultTimeout(20_000);
import { FakeDocument, FakeElement } from "./fakeDom";
import { openStatus } from "./openStatus";
import { importPage } from "./importPage";
import {
 reviewIsFinished,
 reviewLocation,
 reviewRow,
 reviewSandboxName,
 reviewSheetTitle,
 reviewStatus,
 reviewsSummary,
 reviewTitle,
 type TranscriptReview,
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

const now = 1_000_000_000;

test("reviewStatus keeps blocked as blocked and maps unknown values to unknown", () => {
 expect(reviewStatus("queued")).toBe("queued");
 expect(reviewStatus("running")).toBe("running");
 expect(reviewStatus("approved")).toBe("approved");
 expect(reviewStatus("changes_requested")).toBe("changes_requested");
 expect(reviewStatus("blocked")).toBe("blocked");
 expect(reviewStatus("failed")).toBe("failed");
 expect(reviewStatus("cancelled")).toBe("cancelled");
 expect(reviewStatus("unknown")).toBe("unknown");
 expect(reviewStatus("paused")).toBe("unknown");
 expect(reviewStatus(undefined)).toBe("unknown");
 expect(reviewLocation("local")).toBe("local");
 expect(reviewLocation("remote")).toBe("remote");
 expect(reviewLocation("moon")).toBe("unknown");
});

test("unknown status never counts as finished without finished_ms (herdrup #1121)", () => {
 expect(reviewIsFinished({ run_id: "r1", status: "unknown", requested_ms: 1, has_transcript: false })).toBe(false);
 expect(reviewIsFinished({ run_id: "r2", status: "paused", requested_ms: 1, has_transcript: false })).toBe(false);
 expect(reviewIsFinished({ run_id: "r3", status: "unknown", requested_ms: 1, finished_ms: 2, has_transcript: false })).toBe(true);
 expect(reviewIsFinished({ run_id: "r4", status: "running", requested_ms: 1, has_transcript: false })).toBe(false);
 expect(reviewIsFinished({ run_id: "r5", status: "queued", requested_ms: 1, has_transcript: false })).toBe(false);
 expect(reviewIsFinished({ run_id: "r6", status: "blocked", requested_ms: 1, has_transcript: false })).toBe(true);
 expect(reviewIsFinished({ run_id: "r7", status: "approved", requested_ms: 1, has_transcript: false })).toBe(true);
});

test("review titles, sandbox template short names, and sheet titles", () => {
 expect(reviewTitle({ run_id: "run-1", repo: "jerryfane/herdr", pull_request: 698, has_transcript: true })).toBe("PR #698 · herdr");
 expect(reviewTitle({ run_id: "run-1", repo: "jerryfane/herdr", has_transcript: true })).toBe("herdr");
 expect(reviewTitle({ run_id: "run-1", has_transcript: true })).toBe("run-1");
 expect(reviewSandboxName("gitmoot-omp-review-rust-v1")).toBe("rust");
 expect(reviewSandboxName("gitmoot-omp-review-node-ts-v12")).toBe("node-ts");
 expect(reviewSandboxName("custom-image")).toBe("custom-image");
 expect(reviewSandboxName(null)).toBeNull();
 expect(reviewSheetTitle({ run_id: "run-1", pull_request: 698, has_transcript: true })).toBe("Gitmoot review · PR #698");
 expect(reviewSheetTitle({ run_id: "run-1", has_transcript: true })).toBe("Gitmoot review");
});

test("reviewRow formats remote sandbox, local machine, blocked status, and findings", () => {
 const running: TranscriptReview = {
  run_id: "local-review-herdr-698-1",
  repo: "jerryfane/herdr",
  pull_request: 698,
  reviewer: "herdr-astra-review",
  status: "running",
  location: "remote",
  sandbox: "gitmoot-omp-review-rust-v1",
  requested_ms: now - 95_000,
  has_transcript: true,
 };
 expect(reviewRow(running, now)).toEqual({
  dot: "working",
  status: "running",
  pending: true,
  title: "PR #698 · herdr",
  reviewer: "herdr-astra-review",
  location: "remote",
  placePrefix: "remote sandbox · rust",
  machine: null,
  outcome: "1 min",
  hasElapsed: true,
  spoken: "PR #698 · herdr, herdr-astra-review, remote sandbox, rust, running",
 });

 const changes: TranscriptReview = {
  run_id: "local-review-herdrup-1115-1",
  repo: "jerryfane/herdrup",
  pull_request: 1115,
  reviewer: "herdrup-kimi-review",
  status: "changes_requested",
  location: "local",
  machine: "hetzner-1",
  requested_ms: now - 900_000,
  finished_ms: now - 420_000,
  findings: 3,
  has_transcript: true,
 };
 expect(reviewRow(changes, now)).toEqual({
  dot: "waiting",
  status: "changes_requested",
  pending: false,
  title: "PR #1115 · herdrup",
  reviewer: "herdrup-kimi-review",
  location: "local",
  placePrefix: "this machine",
  machine: "hetzner-1",
  outcome: "changes requested · 3 findings",
  hasElapsed: false,
  spoken: "PR #1115 · herdrup, herdrup-kimi-review, this machine, hetzner-1, changes requested, 3 findings",
 });

 const blocked: TranscriptReview = {
  run_id: "local-review-herdr-700-1",
  repo: "jerryfane/herdr",
  pull_request: 700,
  status: "blocked",
  location: "unknown",
  requested_ms: now - 30_000,
  findings: 1,
  has_transcript: false,
 };
 expect(reviewRow(blocked, now)).toMatchObject({
  dot: "died",
  status: "blocked",
  pending: false,
  placePrefix: "location unknown",
  outcome: "blocked · 1 finding",
 });
});

test("reviewsSummary counts running/queued pending reviews first, else finished", () => {
 const mk = (status: string, finished_ms?: number): TranscriptReview => ({
  run_id: status,
  status,
  requested_ms: now - 10_000,
  finished_ms: finished_ms ?? null,
  has_transcript: false,
 });
 expect(reviewsSummary([mk("running"), mk("queued"), mk("approved")])).toBe("1 running · 1 queued");
 expect(reviewsSummary([mk("unknown"), mk("approved")])).toBe("1 queued");
 expect(reviewsSummary([mk("approved"), mk("blocked")])).toBe("2 finished");
});

// ---- DOM card + sheet rendering tests ----

const doc = new FakeDocument();
const G = globalThis as Record<string, unknown>;
const saved: Record<string, unknown> = {};
let calls: { method: string; args: unknown[] }[] = [];
let answers: Record<string, (...args: unknown[]) => unknown> = {};
let pageMod: typeof Interaction;

async function settle() {
 for (let i = 0; i < 40; i++) await new Promise<void>(resolve => setImmediate(resolve));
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

async function mountChatWithReviews(reviews: TranscriptReview[], reviewTranscriptHandler: (...args: unknown[]) => unknown, guest = false, ownerScope?: string) {
 answers = {
  "Desk.OpenAgentView": (_target: unknown, token: unknown) => ({
   token, paneID: "p1", name: "herdr-app", harness: "omp",
   heading: "herdr-app · omp", group: "idle", status: "Idle",
   guest, guestGram: false, plainTerminal: false, askForm: false, topicSessions: [],
  }),
  "Desk.CloseAgentView": () => undefined,
  "Desk.ChatTranscript": () => JSON.stringify({
   after: "a1", session_id: "parent-session", entries: [], reviews,
  }),
  "Desk.ReviewTranscript": reviewTranscriptHandler,
  "Desk.TopicsAvailable": () => false,
  "Desk.PaneMuted": () => false,
  "Desk.SavedPrompts": () => [],
  // Listen loads its settings when the chat mounts (initReplyListenerSettings).
  "Voice.Settings": () => ({ listenEnabled: false, listenVoice: "", listenSpeed: 1 }),
  "Desk.ComposerAttachments": () => ({ chips: [] }),
  "Desk.GuestChatAvailable": () => ({ available: true, ownerOrigin: false }),
  // A web owner's link carries its grant scope; a share's connection has none (mygo.ts ownerScope).
  "Desk.State": () => ({ phase: "connected", guest: { features: { gram: false }, ...(ownerScope === undefined ? {} : { ownerScope }) } }),
 };
 await pageMod.selectInteraction({ machineID: "m1", session: "", paneID: "p1" } as unknown as AgentTarget);
 await settle();
 openStatus(doc.body);
 return { root: doc.body };
}

test("Gitmoot review card renders pending rows, folds finished rows, and opens review sheet on click", async () => {
 const reviews: TranscriptReview[] = [
  {
   run_id: "local-review-herdr-698-1",
   repo: "jerryfane/herdr",
   pull_request: 698,
   reviewer: "herdr-astra-review",
   status: "running",
   location: "remote",
   sandbox: "gitmoot-omp-review-rust-v1",
   requested_ms: Date.now() - 65_000,
   has_transcript: true,
  },
  {
   run_id: "local-review-herdr-700-1",
   repo: "jerryfane/herdr",
   pull_request: 700,
   reviewer: "herdr-kimi-review",
   status: "blocked",
   location: "local",
   machine: "hetzner-1",
   requested_ms: Date.now() - 300_000,
   finished_ms: Date.now() - 120_000,
   findings: 2,
   has_transcript: true,
  },
 ];
 const { root } = await mountChatWithReviews(reviews, (_token, runID) => JSON.stringify({
  after: "r1",
  session_id: runID,
  entries: [
   { kind: "user", id: "u1", ts_ms: 1000, text: "Review PR #698." },
   { kind: "reply", id: "r1", ts_ms: 2000, text: "Looks solid.", final: true },
  ],
 }));
 try {
  const card = root.all().find(n => n.classList.contains("chat-reviews"));
  expect(card).not.toBeUndefined();
  const heading = card!.all().find(n => n.classList.contains("chat-plan-heading"));
  expect(heading?.text()).toContain("Reviews 1 running");
  // Only the pending row shows before unfolding finished.
  let rows = card!.all().filter(n => n.classList.contains("chat-review-row"));
  expect(rows.length).toBe(1);
  expect(rows[0]!.text()).toContain("PR #698 · herdr");
  expect(rows[0]!.text()).toContain("remote sandbox · rust");

  // Unfold finished reviews.
  const finishedToggle = card!.all().find(n => n.classList.contains("chat-subagents-finished"));
  expect(finishedToggle?.text()).toContain("1 finished");
  finishedToggle!.click();
  rows = card!.all().filter(n => n.classList.contains("chat-review-row"));
  expect(rows.length).toBe(2);
  expect(rows[1]!.text()).toContain("PR #700 · herdr");
  expect(rows[1]!.text()).toContain("this machine · hetzner-1");
  expect(rows[1]!.text()).toContain("blocked · 2 findings");

  // Click the running review row to open its read-only sheet.
  rows[0]!.click();
  await settle();
  const reviewCalls = calls.filter(c => c.method === "Desk.ReviewTranscript");
  expect(reviewCalls.length).toBeGreaterThanOrEqual(1);
  expect(reviewCalls[0]!.args[1]).toBe("local-review-herdr-698-1");
  const sheet = doc.body.all().find(n => n.tagName === "dialog" && n.classList.contains("review-sheet"));
  expect(sheet).not.toBeUndefined();
  expect(sheet!.all().find(n => n.tagName === "header")?.text()).toContain("Gitmoot review · PR #698");
  expect(sheet!.text()).toContain("Looks solid.");
  sheet!.close();
 } finally {
  pageMod.closeInteraction();
 }
});

// herdrup #1154 review P1: the browser Desk marks an owner link's view as a guest's. An owner link
// under either scope opens a review's conversation; a share's rows stay read-only.
test("an owner link's review rows open the review; a share's do not", async () => {
 const reviews: TranscriptReview[] = [{
  run_id: "local-review-herdr-723-1", repo: "jerryfane/herdr", pull_request: 723,
  reviewer: "herdr-astra-review", status: "running", location: "remote",
  requested_ms: Date.now() - 65_000, has_transcript: true,
 }];
 const read = (_token: unknown, runID: unknown) => JSON.stringify({
  after: "r1", session_id: runID, entries: [{ kind: "reply", id: "r1", ts_ms: 2000, text: "Reading the diff.", final: true }],
 });
 const rowOf = (root: FakeElement) => root.all().find(n => n.classList.contains("chat-review-row"));
 for (const scope of ["chat", "terminal"]) {
  const { root } = await mountChatWithReviews(reviews, read, true, scope);
  try {
   const row = rowOf(root);
   expect(row?.tagName).toBe("button");
   row!.click();
   await settle();
   expect(calls.filter(c => c.method === "Desk.ReviewTranscript").map(c => c.args[1])).toEqual(["local-review-herdr-723-1"]);
   const sheet = doc.body.all().find(n => n.tagName === "dialog" && n.classList.contains("review-sheet"));
   expect(sheet?.text()).toContain("Reading the diff.");
   sheet!.close();
  } finally {
   pageMod.closeInteraction();
   calls = [];
  }
 }
 const { root } = await mountChatWithReviews(reviews, read, true);
 try {
  const row = rowOf(root);
  expect(row).not.toBeUndefined();
  expect(row!.tagName).not.toBe("button");
  row!.click();
  await settle();
  expect(calls.filter(c => c.method === "Desk.ReviewTranscript")).toHaveLength(0);
 } finally {
  pageMod.closeInteraction();
 }
});

test("review sheet rejects a mismatched session_id page and shows unavailable notice", async () => {
 const reviews: TranscriptReview[] = [
  {
   run_id: "local-review-herdr-698-1",
   repo: "jerryfane/herdr",
   pull_request: 698,
   status: "running",
   location: "remote",
   requested_ms: Date.now() - 10_000,
   has_transcript: true,
  },
 ];
 const { root } = await mountChatWithReviews(reviews, () => JSON.stringify({
  after: "p1",
  session_id: "parent-session",
  entries: [{ kind: "reply", id: "leak", ts_ms: 1000, text: "Parent agent secret reply", final: true }],
 }));
 try {
  const row = root.all().find(n => n.classList.contains("chat-review-row"));
  expect(row).not.toBeUndefined();
  row!.click();
  await settle();
  const sheet = doc.body.all().find(n => n.tagName === "dialog" && n.classList.contains("review-sheet"));
  expect(sheet).not.toBeUndefined();
  expect(sheet!.text()).not.toContain("Parent agent secret reply");
  expect(sheet!.all().find(n => n.classList.contains("interaction-status"))?.text()).toContain("This server can't show a review's conversation.");
  sheet!.close();
 } finally {
  pageMod.closeInteraction();
 }
});

/** The sheet's next read, captured: `window.setTimeout` holds each timer instead of running it. */
function holdTimers() {
 const win = G.window as { setTimeout: typeof setTimeout };
 const real = win.setTimeout;
 const held: { run: () => void; ms: number }[] = [];
 win.setTimeout = ((run: () => void, ms: number) => { held.push({ run, ms }); return 0; }) as unknown as typeof setTimeout;
 return { held, restore: () => { win.setTimeout = real; } };
}

const reviewSheet = () => doc.body.all().find(n => n.tagName === "dialog" && n.classList.contains("review-sheet"));

test("a running review's sheet says what the agent is doing while no step runs (#1477)", async () => {
 const running: TranscriptReview = {
  run_id: "run-5", repo: "jerryfane/herdr", pull_request: 5, status: "running", location: "remote",
  requested_ms: Date.now() - 10_000, has_transcript: true,
 };
 const { root } = await mountChatWithReviews([running], () => JSON.stringify({
  after: "c1", session_id: "run-5", working: { tool: "bash", intent: "Running the relay tests" },
  entries: [{ kind: "step", id: "s1", ts_ms: 1000, tool: "read", intent: "Reading the diff", status: "ok" }],
 }));
 try {
  root.all().find(n => n.classList.contains("chat-review-row"))!.click();
  await settle();
  expect(reviewSheet()!.all().find(n => n.classList.contains("chat-work-simple-text"))?.text()).toBe("Running the relay tests");
  reviewSheet()!.close();
 } finally {
  pageMod.closeInteraction();
 }
});

test("a finished review's sheet reads again, so a final export served later shows its verdict", async () => {
 const finished: TranscriptReview = {
  run_id: "run-9", repo: "jerryfane/herdr", pull_request: 9, status: "approved", location: "local",
  requested_ms: Date.now() - 60_000, finished_ms: Date.now() - 1_000, has_transcript: true,
 };
 const reads: unknown[][] = [];
 const { root } = await mountChatWithReviews([finished], (...args: unknown[]) => {
  reads.push(args);
  // herdr's first answer is the cached export from before the run finished; the next, the final one.
  return reads.length === 1
   ? JSON.stringify({ after: "c1", session_id: "run-9", entries: [{ kind: "reply", id: "r1", ts_ms: 1000, text: "Still reviewing.", final: true }] })
   : JSON.stringify({ after: "c2", session_id: "run-9", entries: [{ kind: "reply", id: "r2", ts_ms: 2000, text: "Verdict: approved.", final: true }] });
 });
 const timers = holdTimers();
 try {
  const card = root.all().find(n => n.classList.contains("chat-reviews"))!;
  card.all().find(n => n.classList.contains("chat-subagents-finished"))!.click();
  timers.held.length = 0;
  card.all().find(n => n.classList.contains("chat-review-row"))!.click();
  await settle();
  expect(reviewSheet()!.text()).toContain("Still reviewing.");
  const next = timers.held.filter(t => t.ms === 5000);
  expect(next).toHaveLength(1);
  next[0]!.run();
  await settle();
  expect(reads).toHaveLength(2);
  // args: token, run, topic, after, before, held_from
  expect(reads[1]!.slice(1, 4)).toEqual(["run-9", "", "c1"]);
  expect(reviewSheet()!.text()).toContain("Verdict: approved.");
  reviewSheet()!.close();
 } finally {
  timers.restore();
  pageMod.closeInteraction();
 }
});

test("a read with nothing new keeps the drawn sheet, and a refusal for good stops reading", async () => {
 const running: TranscriptReview = {
  run_id: "run-7", repo: "jerryfane/herdr", pull_request: 7, status: "running", location: "remote",
  requested_ms: Date.now() - 10_000, has_transcript: true,
 };
 let reads = 0;
 const { root } = await mountChatWithReviews([running], () => {
  reads++;
  if (reads === 1) return JSON.stringify({ after: "c1", session_id: "run-7", entries: [{ kind: "reply", id: "r1", ts_ms: 1000, text: "Reading the diff.", final: true }] });
  if (reads === 2) return JSON.stringify({ after: "c1", session_id: "run-7", entries: [] });
  throw new Error("This review's conversation can't be found.");
 });
 const timers = holdTimers();
 try {
  timers.held.length = 0;
  root.all().find(n => n.classList.contains("chat-review-row"))!.click();
  await settle();
  const messages = reviewSheet()!.all().find(n => n.className === "chat-transcript")!;
  const drawn = [...messages.children];
  const poll = () => { const next = timers.held.filter(t => t.ms === 1500); timers.held.length = 0; expect(next).toHaveLength(1); next[0]!.run(); };
  poll();
  await settle();
  expect(reads).toBe(2);
  expect(messages.children).toHaveLength(drawn.length);
  expect(messages.children.every((node, i) => node === drawn[i])).toBe(true);
  poll();
  await settle();
  expect(reads).toBe(3);
  expect(reviewSheet()!.all().find(n => n.classList.contains("interaction-status"))?.text()).toContain("This review's conversation can't be found.");
  expect(timers.held.filter(t => t.ms === 1500)).toHaveLength(0);
  reviewSheet()!.close();
 } finally {
  timers.restore();
  pageMod.closeInteraction();
 }
});

test("an open fold of agent messages opens no other disclosure when the sheet is drawn again", async () => {
 const running: TranscriptReview = {
  run_id: "run-7", repo: "jerryfane/herdr", pull_request: 7, status: "running", location: "remote",
  requested_ms: Date.now() - 10_000, has_transcript: true,
 };
 let reads = 0;
 const quiet = { kind: "note", id: "n1", ts_ms: 1000, source: "gitmoot", body: "gitmoot reply event for org-reply:me: message 5 [message, no answer needed] thread 5 from ci; gitmoot message show 5: Built." };
 const { root } = await mountChatWithReviews([running], () => {
  reads++;
  return JSON.stringify({ after: `c${reads}`, session_id: "run-7", entries: reads === 1 ? [quiet] : [{ kind: "reply", id: "r1", ts_ms: 2000, text: "Done.", final: true }] });
 });
 const timers = holdTimers();
 try {
  timers.held.length = 0;
  root.all().find(n => n.classList.contains("chat-review-row"))!.click();
  await settle();
  const fold = reviewSheet()!.all().find(n => n.classList.contains("chat-group"))!;
  fold.open = true; fold.dispatchEvent(new Event("toggle"));
  // What markdown's ":::details" draws: a disclosure without an id of its own.
  const closed = doc.createElement("details");
  fold.all().find(n => n.classList.contains("chat-agent-text"))!.append(closed);
  timers.held.find(t => t.ms === 1500)!.run();
  await settle();
  expect([reads, fold.isConnected, fold.open, closed.open]).toEqual([2, true, true, false]);
  reviewSheet()!.close();
 } finally {
  timers.restore();
  pageMod.closeInteraction();
 }
});

test("a background read keeps Earlier attached, enabled and focused, and an Earlier press waits for it", async () => {
 const running: TranscriptReview = {
  run_id: "run-5", repo: "jerryfane/herdr", pull_request: 5, status: "running", location: "remote",
  requested_ms: Date.now() - 10_000, has_transcript: true,
 };
 const reads: unknown[][] = [];
 let release: () => void = () => {};
 const { root } = await mountChatWithReviews([running], async (...args: unknown[]) => {
  reads.push(args);
  const read = reads.length;
  if (read === 1) return JSON.stringify({ after: "c1", before: "b0", session_id: "run-5", entries: [{ kind: "reply", id: "r1", ts_ms: 2000, text: "Reading the diff.", final: true }] });
  if (read === 2) {
   await new Promise<void>(resolve => { release = resolve; });
   return JSON.stringify({ after: "c2", session_id: "run-5", entries: [{ kind: "reply", id: "r2", ts_ms: 3000, text: "Checking the tests.", final: true }] });
  }
  return JSON.stringify({ after: "c2", before: null, session_id: "run-5", entries: [{ kind: "user", id: "r0", ts_ms: 1000, text: "Review pull request #5.", final: true }] });
 });
 const timers = holdTimers();
 try {
  timers.held.length = 0;
  root.all().find(n => n.classList.contains("chat-review-row"))!.click();
  await settle();
  const earlier = reviewSheet()!.all().find(n => n.classList.contains("chat-earlier"))!;
  expect(earlier.hidden).toBe(false);
  const inserted = earlier.inserted;
  earlier.focus();
  // A background read starts and is held in flight.
  const next = timers.held.filter(t => t.ms === 1500); timers.held.length = 0;
  expect(next).toHaveLength(1);
  next[0]!.run();
  await settle();
  expect(reads).toHaveLength(2);
  expect(earlier.disabled).toBe(false);
  // Earlier pressed meanwhile: its read follows the one in flight, with the held cursor.
  earlier.click();
  await settle();
  expect(reads).toHaveLength(2);
  release();
  await settle();
  expect(reads).toHaveLength(3);
  // args: token, run, topic, after, before, held_from
  expect(reads[2]!.slice(3, 5)).toEqual(["", "b0"]);
  expect(reviewSheet()!.text()).toContain("Checking the tests.");
  expect(reviewSheet()!.text()).toContain("Review pull request #5.");
  expect(earlier.inserted).toBe(inserted);
  expect(doc.activeElement).toBe(earlier);
  reviewSheet()!.close();
 } finally {
  timers.restore();
  pageMod.closeInteraction();
 }
});

test("an Earlier press queued behind a read that is refused for good never reads (herdrup-desktop #984)", async () => {
 const running: TranscriptReview = {
  run_id: "run-6", repo: "jerryfane/herdr", pull_request: 6, status: "running", location: "remote",
  requested_ms: Date.now() - 10_000, has_transcript: true,
 };
 const reads: unknown[][] = [];
 let release: () => void = () => {};
 const { root } = await mountChatWithReviews([running], async (...args: unknown[]) => {
  reads.push(args);
  if (reads.length === 1) return JSON.stringify({ after: "c1", before: "b0", session_id: "run-6", entries: [{ kind: "reply", id: "r1", ts_ms: 2000, text: "Reading the diff.", final: true }] });
  if (reads.length === 2) {
   await new Promise<void>(resolve => { release = resolve; });
   throw new Error("This review's conversation can't be found.");
  }
  return JSON.stringify({ after: "c2", before: null, session_id: "run-6", entries: [{ kind: "user", id: "r0", ts_ms: 1000, text: "Review pull request #6.", final: true }] });
 });
 const timers = holdTimers();
 try {
  timers.held.length = 0;
  root.all().find(n => n.classList.contains("chat-review-row"))!.click();
  await settle();
  const earlier = reviewSheet()!.all().find(n => n.classList.contains("chat-earlier"))!;
  const next = timers.held.filter(t => t.ms === 1500); timers.held.length = 0;
  expect(next).toHaveLength(1);
  next[0]!.run();
  await settle();
  expect(reads).toHaveLength(2);
  earlier.click();
  release();
  await settle();
  expect(reads).toHaveLength(2);
  expect(reviewSheet()!.all().find(n => n.classList.contains("interaction-status"))?.text()).toContain("This review's conversation can't be found.");
  earlier.click();
  await settle();
  expect(reads).toHaveLength(2);
  reviewSheet()!.close();
 } finally {
  timers.restore();
  pageMod.closeInteraction();
 }
});

import { afterAll, beforeAll, beforeEach, expect, mock, setDefaultTimeout, test } from "bun:test";
setDefaultTimeout(20_000);
import { FakeDocument, FakeElement } from "./fakeDom";
import { importPage } from "./importPage";
import { ciCheckRow, type TranscriptCiCheck } from "../src/interactionModel";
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
const doc = new FakeDocument();
const G = globalThis as Record<string, unknown>;
const saved: Record<string, unknown> = {};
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
   call: async (method: string, ...args: unknown[]) => answers[method]?.(...args),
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
 answers = {};
});

function ciSheet() {
 return doc.body.all().find(n => n.tagName === "dialog" && n.classList.contains("ci-sheet"));
}

async function mountChatWithCiChecks(transcriptFn: () => unknown) {
 answers = {
  "Desk.OpenAgentView": (_target: unknown, token: unknown) => ({
   token, paneID: "p1", name: "herdr-app", harness: "omp",
   heading: "herdr-app · omp", group: "idle", status: "Idle",
   guest: false, guestGram: false, plainTerminal: false, askForm: false, topicSessions: [],
  }),
  "Desk.CloseAgentView": () => undefined,
  "Desk.ChatTranscript": transcriptFn,
  "Desk.OpenExternalURL": () => undefined,
  "Desk.TopicsAvailable": () => false,
  "Desk.PaneMuted": () => false,
  "Desk.SavedPrompts": () => [],
  "Desk.ComposerAttachments": () => ({ chips: [] }),
  "Desk.GuestChatAvailable": () => ({ available: true, ownerOrigin: false }),
  "Desk.State": () => ({ phase: "connected", guest: { features: { gram: false } } }),
 };
 await pageMod.selectInteraction({ machineID: "m1", session: "", paneID: "p1" } as unknown as AgentTarget);
 await settle();
 return { root: doc.body };
}

test("cold CI check shows Checking… with neutral dot while fetched unknown shows Status unknown", async () => {
 const coldNull: TranscriptCiCheck = {
  id: "pr:jerryfane/herdr#930",
  kind: "pull_request",
  repo: "jerryfane/herdr",
  pull_request: 930,
  status: "unknown",
  fetched_ms: null,
  updated_ms: now - 1_000,
 };
 const coldOmitted: TranscriptCiCheck = {
  ...coldNull,
  id: "pr:jerryfane/herdr#931",
  pull_request: 931,
  fetched_ms: undefined,
 };
 const fetchedUnknown: TranscriptCiCheck = {
  ...coldNull,
  fetched_ms: now - 2_000,
 };
 const fetchedUnknownWithCached: TranscriptCiCheck = {
  ...fetchedUnknown,
  passed: 2,
  running: 1,
  total: 3,
 };
 const rateLimitedCold: TranscriptCiCheck = {
  ...coldNull,
  rate_limited: true,
 };

 expect(ciCheckRow(coldNull, now)).toMatchObject({
  dot: "idle",
  status: "unknown",
  pending: true,
  outcome: "Checking…",
 });
 expect(ciCheckRow(coldNull, now).subtitle).not.toContain("Status unknown");
 expect(ciCheckRow(coldOmitted, now)).toMatchObject({
  dot: "idle",
  outcome: "Checking…",
 });
 expect(ciCheckRow(fetchedUnknown, now)).toMatchObject({
  dot: "idle",
  status: "unknown",
  pending: true,
  outcome: "Status unknown",
 });
 expect(ciCheckRow(fetchedUnknown, now).subtitle).not.toContain("Checking");
 expect(ciCheckRow(fetchedUnknownWithCached, now)).toMatchObject({
  subtitle: "last known: 2/3 passed · 1 pending",
  outcome: "Status unknown",
 });
 expect(ciCheckRow(rateLimitedCold, now)).toMatchObject({
  subtitle: "rate limited",
  outcome: "paused",
 });

 let currentChecks: TranscriptCiCheck[] = [coldNull];
 let polls = 0;
 try {
  const { root } = await mountChatWithCiChecks(() => {
   polls++;
   return JSON.stringify({ after: `cold-${polls}`, session_id: "s1", entries: [], ci_checks: currentChecks });
  });
  const row = root.all().find(n => n.classList.contains("chat-ci-row"))!;
  expect(row.dataset.dot).toBe("idle");
  expect(row.all().find(n => n.classList.contains("chat-ci-outcome"))?.textContent).toBe("Checking…");
  expect(row.text()).not.toContain("Status unknown");

  row.click();
  await settle();
  const sheet = ciSheet()!;
  expect(sheet.all().find(n => n.classList.contains("ci-sheet-summary-text"))?.textContent).toBe("Checking…");
  expect(sheet.text()).toContain("Waiting for GitHub check runs…");
  expect(sheet.text()).not.toContain("Status unknown");

  // Once a fetch completes (fetched_ms != null) and still returns unknown, both card and sheet switch to Status unknown.
  currentChecks = [fetchedUnknown];
  const refreshBtn = root.all().find(n => n.tagName === "button" && n.getAttribute("aria-label") === "Refresh")!;
  refreshBtn.click();
  await settle();

  const updatedRow = root.all().find(n => n.classList.contains("chat-ci-row"))!;
  expect(updatedRow.all().find(n => n.classList.contains("chat-ci-outcome"))?.textContent).toBe("Status unknown");
  expect(updatedRow.text()).not.toContain("Checking…");
  expect(sheet.all().find(n => n.classList.contains("ci-sheet-summary-text"))?.textContent).toBe("Status unknown");
  expect(sheet.text()).toContain("Check status is currently unavailable.");
  sheet.close();
 } finally {
  pageMod.closeInteraction();
 }
});

test("cold open with unfetched CI check schedules bounded fast follow-up polls then backs off", async () => {
 const win = G.window as { setTimeout: typeof setTimeout; clearTimeout: typeof clearTimeout };
 const realSet = win.setTimeout, realClear = win.clearTimeout;
 const scheduled: { id: number; ms: number; run: () => void; cleared: boolean }[] = [];
 let nextId = 1;
 win.setTimeout = ((cb: () => void, ms?: number) => {
  const delay = ms ?? 0;
  if (delay >= 1_000) {
   const entry = { id: nextId++, ms: delay, run: cb, cleared: false };
   scheduled.push(entry);
   return entry.id as unknown as ReturnType<typeof setTimeout>;
  }
  return realSet(cb, delay);
 }) as typeof setTimeout;
 win.clearTimeout = ((id?: ReturnType<typeof setTimeout>) => {
  const found = scheduled.find(t => t.id === (id as unknown as number));
  if (found) found.cleared = true;
  else realClear(id);
 }) as typeof clearTimeout;

 const coldCheck: TranscriptCiCheck = {
  id: "pr:jerryfane/herdr#932",
  kind: "pull_request",
  repo: "jerryfane/herdr",
  pull_request: 932,
  status: "unknown",
  fetched_ms: null,
  updated_ms: now - 500,
 };
 let polls = 0;
 try {
  await mountChatWithCiChecks(() => {
   polls++;
   return JSON.stringify({ after: `cold-poll-${polls}`, session_id: "s1", entries: [], ci_checks: [coldCheck] });
  });
  expect(polls).toBe(1);
  const firstTimer = scheduled.filter(t => !t.cleared).at(-1)!;
  expect(firstTimer.ms).toBe(2_500);

  firstTimer.run();
  await settle();
  expect(polls).toBe(2);
  const secondTimer = scheduled.filter(t => !t.cleared).at(-1)!;
  expect(secondTimer.ms).toBe(2_500);

  secondTimer.run();
  await settle();
  expect(polls).toBe(3);
  const thirdTimer = scheduled.filter(t => !t.cleared).at(-1)!;
  expect(thirdTimer.ms).toBe(7_500);

  thirdTimer.run();
  await settle();
  expect(polls).toBe(4);
  expect(scheduled.filter(t => !t.cleared).at(-1)!.ms).toBe(7_500);
 } finally {
  pageMod.closeInteraction();
  win.setTimeout = realSet;
  win.clearTimeout = realClear;
 }
});

test("cold open fast follow-up stops once fetched_ms arrives and skips rate-limited checks", async () => {
 const win = G.window as { setTimeout: typeof setTimeout; clearTimeout: typeof clearTimeout };
 const realSet = win.setTimeout, realClear = win.clearTimeout;
 const scheduled: { id: number; ms: number; run: () => void; cleared: boolean }[] = [];
 let nextId = 1;
 win.setTimeout = ((cb: () => void, ms?: number) => {
  const delay = ms ?? 0;
  if (delay >= 1_000) {
   const entry = { id: nextId++, ms: delay, run: cb, cleared: false };
   scheduled.push(entry);
   return entry.id as unknown as ReturnType<typeof setTimeout>;
  }
  return realSet(cb, delay);
 }) as typeof setTimeout;
 win.clearTimeout = ((id?: ReturnType<typeof setTimeout>) => {
  const found = scheduled.find(t => t.id === (id as unknown as number));
  if (found) found.cleared = true;
  else realClear(id);
 }) as typeof clearTimeout;

 let currentChecks: TranscriptCiCheck[] = [{
  id: "pr:jerryfane/herdr#933",
  kind: "pull_request",
  repo: "jerryfane/herdr",
  pull_request: 933,
  status: "unknown",
  fetched_ms: null,
  updated_ms: now - 500,
 }];
 let polls = 0;
 try {
  await mountChatWithCiChecks(() => {
   polls++;
   return JSON.stringify({ after: `cold-resolve-${polls}`, session_id: "s1", entries: [], ci_checks: currentChecks });
  });
  const t1 = scheduled.filter(t => !t.cleared).at(-1)!;
  expect(t1.ms).toBe(2_500);

  currentChecks = [{
   ...currentChecks[0]!,
   status: "running",
   running: 1,
   total: 2,
   passed: 1,
   fetched_ms: now + 2_000,
  }];
  t1.run();
  await settle();
  const t2 = scheduled.filter(t => !t.cleared).at(-1)!;
  expect(t2.ms).toBe(7_500);

  currentChecks = [{
   ...currentChecks[0]!,
   status: "passed",
   running: 0,
   passed: 2,
   total: 2,
   fetched_ms: now + 9_500,
  }];
  t2.run();
  await settle();
  expect(scheduled.filter(t => !t.cleared).at(-1)!.ms).toBe(30_000);

  pageMod.closeInteraction();
  scheduled.length = 0;
  currentChecks = [{
   id: "pr:jerryfane/herdr#934",
   kind: "pull_request",
   repo: "jerryfane/herdr",
   pull_request: 934,
   status: "unknown",
   fetched_ms: null,
   rate_limited: true,
   updated_ms: now - 500,
  }];
  await mountChatWithCiChecks(() => {
   polls++;
   return JSON.stringify({ after: `cold-rl-${polls}`, session_id: "s1", entries: [], ci_checks: currentChecks });
  });
  expect(scheduled.filter(t => !t.cleared).at(-1)!.ms).toBe(7_500);
 } finally {
  pageMod.closeInteraction();
  win.setTimeout = realSet;
  win.clearTimeout = realClear;
 }
});

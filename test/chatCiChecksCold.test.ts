import { afterAll, beforeAll, beforeEach, expect, mock, setDefaultTimeout, test } from "bun:test";
setDefaultTimeout(20_000);
import { FakeDocument, FakeElement } from "./fakeDom";
import { openStatus } from "./openStatus";
import { importPage } from "./importPage";
import { ciCheckRow, type TranscriptCiCheck } from "../src/interactionModel";
import * as interactionModel from "../src/interactionModel";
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

async function mountChatWithCiChecks(
 transcriptFn: (...args: unknown[]) => unknown,
 overrides?: {
  target?: Partial<AgentTarget>;
  view?: Record<string, unknown>;
  answers?: Record<string, (...args: unknown[]) => unknown>;
 },
) {
 const target = { machineID: "m1", session: "", paneID: "p1", ...overrides?.target } as unknown as AgentTarget;
 answers = {
  "Desk.OpenAgentView": (_target: unknown, token: unknown) => ({
   token, paneID: target.paneID, name: "herdr-app", harness: "omp",
   heading: "herdr-app · omp", group: "idle", status: "Idle",
   guest: false, guestGram: false, plainTerminal: false, askForm: false, topicSessions: [],
   ...overrides?.view,
  }),
  "Desk.CloseAgentView": () => undefined,
  "Desk.ChatTranscript": transcriptFn,
  "Desk.OpenExternalURL": () => undefined,
  "Voice.Settings": () => ({ listenEnabled: false, listenVoice: "", listenSpeed: 1, keySaved: false }),
  "Desk.TopicsAvailable": () => false,
  "Desk.PaneMuted": () => false,
  "Desk.SavedPrompts": () => [],
  "Desk.ComposerAttachments": () => ({ chips: [] }),
  "Desk.GuestChatAvailable": () => ({ available: true, ownerOrigin: false }),
  "Desk.State": () => ({ phase: "connected", guest: { features: { gram: false } } }),
  ...overrides?.answers,
 };
 await pageMod.selectInteraction(target);
 await settle();
 return { root: doc.body };
}

function captureLongTimers(options?: { includeZero?: boolean }) {
 const win = G.window as { setTimeout: typeof setTimeout; clearTimeout: typeof clearTimeout };
 const realWinSet = win.setTimeout, realWinClear = win.clearTimeout, realGlobalClear = G.clearTimeout;
 const scheduled: { id: number; ms: number; run: () => void; cleared: boolean; fired: boolean }[] = [];
 let nextId = 1;
 const includeZero = !!options?.includeZero;
 win.setTimeout = ((cb: () => void, ms?: number) => {
  const delay = ms ?? 0;
  if (delay >= 1_000 || (includeZero && delay === 0)) {
   const entry = {
    id: nextId++,
    ms: delay,
    cleared: false,
    fired: false,
    run: () => {
     if (entry.cleared || entry.fired) return;
     entry.fired = true;
     cb();
    },
   };
   scheduled.push(entry);
   return entry.id as unknown as ReturnType<typeof setTimeout>;
  }
  return realWinSet(cb, delay);
 }) as typeof setTimeout;
 const clear = ((id?: ReturnType<typeof setTimeout>) => {
  const found = scheduled.find(t => t.id === (id as unknown as number));
  if (found) found.cleared = true;
  else realWinClear(id);
 }) as typeof clearTimeout;
 win.clearTimeout = clear;
 G.clearTimeout = clear;
 return {
  scheduled,
  active: () => scheduled.filter(t => !t.cleared && !t.fired),
  restore: () => {
   win.setTimeout = realWinSet;
   win.clearTimeout = realWinClear;
   G.clearTimeout = realGlobalClear;
  },
 };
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

 expect(ciCheckRow(coldNull, now, { isChecking: true })).toMatchObject({
  dot: "idle",
  status: "unknown",
  pending: true,
  outcome: "Checking…",
 });
 expect(ciCheckRow(coldNull, now, { isChecking: true }).subtitle).not.toContain("Status unknown");
 // Omitting isChecking must fail safe to Status unknown (never unbounded Checking…).
 expect(ciCheckRow(coldNull, now)).toMatchObject({
  dot: "idle",
  status: "unknown",
  pending: true,
  outcome: "Status unknown",
 });
 expect(ciCheckRow(coldOmitted, now, { isChecking: true })).toMatchObject({
  dot: "idle",
  outcome: "Checking…",
 });
 expect(ciCheckRow(coldOmitted, now)).toMatchObject({
  dot: "idle",
  outcome: "Status unknown",
 });
 expect(ciCheckRow(fetchedUnknown, now, { isChecking: true })).toMatchObject({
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
 expect(ciCheckRow(rateLimitedCold, now, { isChecking: true })).toMatchObject({
  subtitle: "rate limited",
  outcome: "paused",
 });

 const timers = captureLongTimers();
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

  // Once a live poll completes with fetched_ms != null and still returns unknown, both card and open sheet switch to Status unknown.
  currentChecks = [fetchedUnknown];
  timers.active().at(-1)!.run();
  await settle();

  const updatedRow = root.all().find(n => n.classList.contains("chat-ci-row"))!;
  expect(updatedRow).toBe(row);
  expect(updatedRow.all().find(n => n.classList.contains("chat-ci-outcome"))?.textContent).toBe("Status unknown");
  expect(updatedRow.text()).not.toContain("Checking…");
  expect(sheet.all().find(n => n.classList.contains("ci-sheet-summary-text"))?.textContent).toBe("Status unknown");
  expect(sheet.text()).toContain("Check status is currently unavailable.");
  sheet.close();
 } finally {
  pageMod.closeInteraction();
  timers.restore();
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

test("P1 regression: settled 404 transitions card and open sheet from Checking… to Status unknown on unchanged payload, while new cold ID gets fresh budget", async () => {
 const timers = captureLongTimers();
 const settled404: TranscriptCiCheck = {
  id: "pr:jerryfane/herdr#940",
  kind: "pull_request",
  repo: "jerryfane/herdr",
  pull_request: 940,
  status: "unknown",
  fetched_ms: null,
  rate_limited: false,
  updated_ms: now - 500,
 };
 const newerCold: TranscriptCiCheck = {
  id: "pr:jerryfane/herdr#941",
  kind: "pull_request",
  repo: "jerryfane/herdr",
  pull_request: 941,
  status: "unknown",
  fetched_ms: null,
  rate_limited: false,
  updated_ms: now - 100,
 };
 let currentChecks: TranscriptCiCheck[] = [settled404];
 let polls = 0;
 try {
  const { root } = await mountChatWithCiChecks(() => {
   polls++;
   return JSON.stringify({ after: `s404-${polls}`, session_id: "s1", entries: [], ci_checks: currentChecks });
  });
  // Poll 1: provisional Checking… on card and open detail sheet.
  const row1 = root.all().find(n => n.classList.contains("chat-ci-row") && n.dataset.checkId === settled404.id)!;
  expect(row1.all().find(n => n.classList.contains("chat-ci-outcome"))?.textContent).toBe("Checking…");
  expect(row1.all().find(n => n.classList.contains("chat-ci-summary"))?.textContent).toBe("Waiting for GitHub");
  row1.click();
  await settle();
  const sheet = ciSheet()!;
  expect(sheet.all().find(n => n.classList.contains("ci-sheet-summary-text"))?.textContent).toBe("Checking…");
  expect(sheet.text()).toContain("Waiting for GitHub check runs…");
  const jobsList = sheet.all().find(n => n.classList.contains("ci-sheet-jobs"))!;
  expect(jobsList.tagName).toBe("section");
  expect(jobsList.getAttribute("aria-label")).toBe("CHECKS");
  expect(jobsList.dataset.section).toBeUndefined();

  // Fast poll 1 fires -> still 1 attempt left -> stays Checking….
  const t1 = timers.active().at(-1)!;
  expect(t1.ms).toBe(2_500);
  t1.run();
  await settle();
  expect(polls).toBe(2);
  expect(root.all().find(n => n.classList.contains("chat-ci-row") && n.dataset.checkId === settled404.id)!.all().find(n => n.classList.contains("chat-ci-outcome"))?.textContent).toBe("Checking…");
  expect(sheet.all().find(n => n.classList.contains("ci-sheet-summary-text"))?.textContent).toBe("Checking…");

  // Fast poll 2 fires -> payload is 100% identical settled 404 -> budget exhausted -> both card and open sheet transition to Status unknown!
  const t2 = timers.active().at(-1)!;
  expect(t2.ms).toBe(2_500);
  t2.run();
  await settle();
  expect(polls).toBe(3);
  const settledRow = root.all().find(n => n.classList.contains("chat-ci-row") && n.dataset.checkId === settled404.id)!;
  expect(settledRow.all().find(n => n.classList.contains("chat-ci-outcome"))?.textContent).toBe("Status unknown");
  expect(settledRow.all().find(n => n.classList.contains("chat-ci-summary"))?.textContent).toBe("GitHub status unavailable");
  expect(settledRow.text()).not.toContain("Checking…");
  expect(sheet.all().find(n => n.classList.contains("ci-sheet-summary-text"))?.textContent).toBe("Status unknown");
  expect(sheet.text()).toContain("Check status is currently unavailable.");
  expect(sheet.text()).not.toContain("Waiting for GitHub check runs…");
  expect(sheet.all().find(n => n.classList.contains("ci-sheet-jobs"))?.getAttribute("aria-label")).toBe("LAST-KNOWN CHECKS");
  expect(timers.active().at(-1)!.ms).toBe(7_500);

  // A genuinely new cold check ID arriving later gets its own Checking… + 2.5s budget while the exhausted 404 stays Status unknown.
  currentChecks = [settled404, newerCold];
  timers.active().at(-1)!.run();
  await settle();
  const oldRow = root.all().find(n => n.classList.contains("chat-ci-row") && n.dataset.checkId === settled404.id)!;
  const newRow = root.all().find(n => n.classList.contains("chat-ci-row") && n.dataset.checkId === newerCold.id)!;
  expect(oldRow.all().find(n => n.classList.contains("chat-ci-outcome"))?.textContent).toBe("Status unknown");
  expect(newRow.all().find(n => n.classList.contains("chat-ci-outcome"))?.textContent).toBe("Checking…");
  expect(timers.active().at(-1)!.ms).toBe(2_500);
  sheet.close();
 } finally {
  pageMod.closeInteraction();
  timers.restore();
 }
});

test("P1 + P2 regression in TopicChat: settled 404 transitions to Status unknown, same-session Refresh keeps budget exhausted, session rollover resets", async () => {
 const timers = captureLongTimers();
 const topic404: TranscriptCiCheck = {
  id: "pr:jerryfane/herdr#942",
  kind: "pull_request",
  repo: "jerryfane/herdr",
  pull_request: 942,
  status: "unknown",
  fetched_ms: null,
  rate_limited: false,
  updated_ms: now - 500,
 };
 let topicSession = "ts1";
 let topicPolls = 0;
 try {
  const { root } = await mountChatWithCiChecks(
   () => JSON.stringify({ after: "i1", session_id: "s1", entries: [] }),
   {
    view: { topicSessions: [{ topicID: "t1", title: "CI follow-up", createdMs: now - 60_000 }] },
    answers: {
     "Desk.TopicsAvailable": () => true,
     "Desk.TopicsFollowInbox": () => undefined,
     "Desk.TopicsRefresh": () => undefined,
     "Desk.TopicTranscript": () => {
      topicPolls++;
      return JSON.stringify({ after: `t-${topicPolls}`, session_id: topicSession, entries: [], ci_checks: [topic404] });
     },
    },
   },
  );
  // Open Topics sidebar and select topic t1.
  root.all().find(n => n.tagName === "button" && n.text().includes("Topics"))!.click();
  await settle();
  root.all().find(n => n.tagName === "button" && n.text().includes("CI follow-up"))!.click();
  await settle();
  const topicChat = root.all().find(n => n.className === "topic-chat")!;
  expect(topicPolls).toBe(1);

  const row1 = topicChat.all().find(n => n.classList.contains("chat-ci-row"))!;
  expect(row1.all().find(n => n.classList.contains("chat-ci-outcome"))?.textContent).toBe("Checking…");
  row1.click();
  await settle();
  const sheet = ciSheet()!;
  expect(sheet.all().find(n => n.classList.contains("ci-sheet-summary-text"))?.textContent).toBe("Checking…");

  // Run the 2 fast cold polls for the topic.
  const t1 = timers.active().find(t => t.ms === 2_500)!;
  t1.run();
  await settle();
  expect(topicPolls).toBe(2);
  const t2 = timers.active().find(t => t.ms === 2_500)!;
  t2.run();
  await settle();
  expect(topicPolls).toBe(3);

  // Both topic card and open sheet transition to Status unknown on unchanged payload.
  expect(topicChat.all().find(n => n.classList.contains("chat-ci-row"))!.all().find(n => n.classList.contains("chat-ci-outcome"))?.textContent).toBe("Status unknown");
  expect(sheet.all().find(n => n.classList.contains("ci-sheet-summary-text"))?.textContent).toBe("Status unknown");
  expect(sheet.text()).toContain("Check status is currently unavailable.");
  expect(timers.active().some(t => t.ms === 2_500)).toBe(false);
  expect(timers.active().at(-1)!.ms).toBe(7_500);

  // Close the modal sheet via Done before clicking the background toolbar Refresh button.
  sheet.all().find(n => n.tagName === "button" && n.textContent === "Done")!.click();
  await settle();
  expect(ciSheet()).toBeUndefined();

  // Same-session manual Refresh on the topic MUST NOT replenish budget or flip back to Checking….
  const refreshBtn = root.all().find(n => n.tagName === "button" && n.getAttribute("aria-label") === "Refresh")!;
  refreshBtn.click();
  await settle();
  expect(topicPolls).toBe(4);
  expect(topicChat.all().find(n => n.classList.contains("chat-ci-row"))!.all().find(n => n.classList.contains("chat-ci-outcome"))?.textContent).toBe("Status unknown");
  expect(timers.active().some(t => t.ms === 2_500)).toBe(false);

  // Genuine session rollover inside the topic resets budget and returns to Checking… + 2.5s.
  topicSession = "ts2";
  refreshBtn.click();
  await settle();
  const rolledRow = topicChat.all().find(n => n.classList.contains("chat-ci-row"))!;
  expect(rolledRow.all().find(n => n.classList.contains("chat-ci-outcome"))?.textContent).toBe("Checking…");
  expect(timers.active().some(t => t.ms === 2_500)).toBe(true);
  rolledRow.click();
  await settle();
  const reopenedSheet = ciSheet()!;
  expect(reopenedSheet.all().find(n => n.classList.contains("ci-sheet-summary-text"))?.textContent).toBe("Checking…");
  reopenedSheet.close();
 } finally {
  pageMod.closeInteraction();
  timers.restore();
 }
});

test("P2 regression (#1080): same-session Refresh and cursor expiry keep exhausted budget; session rollover and switching agents reset it", async () => {
 const timers = captureLongTimers();
 const check404: TranscriptCiCheck = {
  id: "pr:jerryfane/herdr#943",
  kind: "pull_request",
  repo: "jerryfane/herdr",
  pull_request: 943,
  status: "unknown",
  fetched_ms: null,
  rate_limited: false,
  updated_ms: now - 500,
 };
 let sessionId = "s1";
 let expireNext = false;
 let polls = 0;
 const transcriptFn = (_token: unknown, after: unknown) => {
  if (expireNext && after) {
   expireNext = false;
   throw new Error("herdr: cursor_expired: the transcript changed under this cursor; reload the newest page");
  }
  polls++;
  return JSON.stringify({ after: `r-${polls}`, session_id: sessionId, entries: [], ci_checks: [check404] });
 };
 try {
  const { root } = await mountChatWithCiChecks(transcriptFn);
  // Exhaust the 2 fast cold polls.
  timers.active().at(-1)!.run();
  await settle();
  timers.active().at(-1)!.run();
  await settle();
  expect(root.all().find(n => n.classList.contains("chat-ci-outcome"))?.textContent).toBe("Status unknown");
  expect(timers.active().at(-1)!.ms).toBe(7_500);

  // Same-session manual Refresh: live.reset is true, same session_id -> budget stays exhausted!
  const refreshBtn = root.all().find(n => n.tagName === "button" && n.getAttribute("aria-label") === "Refresh")!;
  refreshBtn.click();
  await settle();
  expect(root.all().find(n => n.classList.contains("chat-ci-outcome"))?.textContent).toBe("Status unknown");
  expect(timers.active().at(-1)!.ms).toBe(7_500);

  // Same-session cursor_expired recovery: live.reset is true, same session_id -> budget stays exhausted!
  expireNext = true;
  timers.active().at(-1)!.run();
  await settle();
  expect(root.all().find(n => n.classList.contains("chat-ci-outcome"))?.textContent).toBe("Status unknown");
  expect(timers.active().at(-1)!.ms).toBe(7_500);

  // Different session_id rollover: budget resets -> Checking… and 2.5s!
  sessionId = "s2";
  refreshBtn.click();
  await settle();
  expect(root.all().find(n => n.classList.contains("chat-ci-outcome"))?.textContent).toBe("Checking…");
  expect(timers.active().at(-1)!.ms).toBe(2_500);

  // Exhaust again, then switch to a different agent target -> fresh Detail gets fresh budget!
  timers.active().at(-1)!.run();
  await settle();
  timers.active().at(-1)!.run();
  await settle();
  expect(root.all().find(n => n.classList.contains("chat-ci-outcome"))?.textContent).toBe("Status unknown");
  expect(timers.active().at(-1)!.ms).toBe(7_500);

  await mountChatWithCiChecks(transcriptFn, { target: { paneID: "p2" } });
  expect(root.all().find(n => n.classList.contains("chat-ci-outcome"))?.textContent).toBe("Checking…");
  expect(timers.active().at(-1)!.ms).toBe(2_500);
 } finally {
  pageMod.closeInteraction();
  timers.restore();
 }
});

test("P3 regression: canceling a scheduled cold-CI timer before it fires does not consume a poll attempt", async () => {
 const timers = captureLongTimers();
 const check404: TranscriptCiCheck = {
  id: "pr:jerryfane/herdr#944",
  kind: "pull_request",
  repo: "jerryfane/herdr",
  pull_request: 944,
  status: "unknown",
  fetched_ms: null,
  rate_limited: false,
  updated_ms: now - 500,
 };
 let polls = 0;
 try {
  const { root } = await mountChatWithCiChecks(() => {
   polls++;
   return JSON.stringify({ after: `c-${polls}`, session_id: "s1", entries: [], ci_checks: [check404] });
  });
  expect(polls).toBe(1);
  const canceled1 = timers.active().at(-1)!;
  expect(canceled1.ms).toBe(2_500);

  // Cancel timer 1 twice via manual Refresh before it ever fires: neither cancel burns an attempt!
  const refreshBtn = root.all().find(n => n.tagName === "button" && n.getAttribute("aria-label") === "Refresh")!;
  refreshBtn.click();
  await settle();
  expect(canceled1.cleared).toBe(true);
  const canceled2 = timers.active().at(-1)!;
  expect(canceled2.ms).toBe(2_500);

  refreshBtn.click();
  await settle();
  expect(canceled2.cleared).toBe(true);
  const live1 = timers.active().at(-1)!;
  expect(live1.ms).toBe(2_500);

  // Both real fast-poll attempts are still intact!
  live1.run();
  await settle();
  expect(root.all().find(n => n.classList.contains("chat-ci-outcome"))?.textContent).toBe("Checking…");
  const live2 = timers.active().at(-1)!;
  expect(live2.ms).toBe(2_500);

  live2.run();
  await settle();
  expect(root.all().find(n => n.classList.contains("chat-ci-outcome"))?.textContent).toBe("Status unknown");
  expect(timers.active().at(-1)!.ms).toBe(7_500);
 } finally {
  pageMod.closeInteraction();
  timers.restore();
 }
});

test("P3 regression in TopicChat: canceling a pending cold-CI timer does not consume an attempt, and guests never stall on Checking…", async () => {
 const timers = captureLongTimers();
 const check404: TranscriptCiCheck = {
  id: "pr:jerryfane/herdr#947",
  kind: "pull_request",
  repo: "jerryfane/herdr",
  pull_request: 947,
  status: "unknown",
  fetched_ms: null,
  rate_limited: false,
  updated_ms: now - 500,
 };
 let topicPolls = 0;
 try {
  const { root } = await mountChatWithCiChecks(
   () => JSON.stringify({ after: "i1", session_id: "s1", entries: [] }),
   {
    view: { topicSessions: [{ topicID: "t2", title: "Cancel timer", createdMs: now - 60_000 }] },
    answers: {
     "Desk.TopicsAvailable": () => true,
     "Desk.TopicsFollowInbox": () => undefined,
     "Desk.TopicsRefresh": () => undefined,
     "Desk.TopicTranscript": () => {
      topicPolls++;
      return JSON.stringify({ after: `tc-${topicPolls}`, session_id: "ts1", entries: [], ci_checks: [check404] });
     },
    },
   },
  );
  root.all().find(n => n.tagName === "button" && n.text().includes("Topics"))!.click();
  await settle();
  root.all().find(n => n.tagName === "button" && n.text().includes("Cancel timer"))!.click();
  await settle();
  const topicChat = root.all().find(n => n.className === "topic-chat")!;
  const canceled1 = timers.active().find(t => t.ms === 2_500)!;
  expect(canceled1).toBeDefined();

  // Cancel topic's pending 2.5s timer twice via Refresh before firing: neither burns an attempt!
  const refreshBtn = root.all().find(n => n.tagName === "button" && n.getAttribute("aria-label") === "Refresh")!;
  refreshBtn.click();
  await settle();
  expect(canceled1.cleared).toBe(true);
  const canceled2 = timers.active().find(t => t.ms === 2_500)!;
  expect(canceled2).toBeDefined();
  refreshBtn.click();
  await settle();
  expect(canceled2.cleared).toBe(true);

  // Both real fast-poll attempts remain intact!
  const live1 = timers.active().find(t => t.ms === 2_500)!;
  live1.run();
  await settle();
  expect(topicChat.all().find(n => n.classList.contains("chat-ci-outcome"))?.textContent).toBe("Checking…");
  const live2 = timers.active().find(t => t.ms === 2_500)!;
  live2.run();
  await settle();
  expect(topicChat.all().find(n => n.classList.contains("chat-ci-outcome"))?.textContent).toBe("Status unknown");
  expect(timers.active().some(t => t.ms === 2_500)).toBe(false);
 } finally {
  pageMod.closeInteraction();
  timers.restore();
 }

 // Guest views do not schedule 2.5s cold polls, so cold checks render Status unknown instead of stalling on Checking….
 try {
  const { root } = await mountChatWithCiChecks(
   () => JSON.stringify({ after: "g1", session_id: "s1", entries: [], ci_checks: [check404] }),
   { view: { guest: true } },
  );
  expect(root.all().find(n => n.classList.contains("chat-ci-outcome"))?.textContent).toBe("Status unknown");
  expect(root.all().find(n => n.classList.contains("chat-ci-summary"))?.textContent).toBe("GitHub status unavailable");
 } finally {
  pageMod.closeInteraction();
 }
});

test("P3 regression: rate-limited empty CI detail sheet explains rate limiting once", async () => {
 const rateLimitedEmpty: TranscriptCiCheck = {
  id: "pr:jerryfane/herdr#945",
  kind: "pull_request",
  repo: "jerryfane/herdr",
  pull_request: 945,
  status: "unknown",
  fetched_ms: null,
  rate_limited: true,
  total: 0,
  jobs: [],
  updated_ms: now - 500,
 };
 try {
  const { root } = await mountChatWithCiChecks(() => JSON.stringify({
   after: "rl-1", session_id: "s1", entries: [], ci_checks: [rateLimitedEmpty],
  }));
  root.all().find(n => n.classList.contains("chat-ci-row"))!.click();
  await settle();
  const sheet = ciSheet()!;
  const notice = sheet.all().find(n => n.classList.contains("ci-sheet-notice"))!;
  const empty = sheet.all().find(n => n.classList.contains("ci-sheet-empty"))!;
  const jobsList = sheet.all().find(n => n.classList.contains("ci-sheet-jobs"))!;
  expect(notice.hidden).toBe(false);
  expect(notice.textContent).toBe("GitHub rate limit reached; updates are paused.");
  expect(empty.textContent).toBe("No cached checks available.");
  expect(jobsList.tagName).toBe("section");
  expect(jobsList.getAttribute("aria-label")).toBe("LAST-KNOWN CHECKS");
  expect(jobsList.dataset.section).toBeUndefined();
  expect(sheet.text().match(/GitHub rate limit reached/gi) ?? []).toHaveLength(1);
  sheet.close();
 } finally {
  pageMod.closeInteraction();
 }
});

test("describeCiCheck unifies card and sheet presentation across cold, settled, and rate-limited states", () => {
 const describe = interactionModel.describeCiCheck;
 expect(typeof describe).toBe("function");
 const rateLimitedEmpty: TranscriptCiCheck = {
  id: "pr:jerryfane/herdr#945",
  kind: "pull_request",
  repo: "jerryfane/herdr",
  pull_request: 945,
  status: "unknown",
  fetched_ms: null,
  rate_limited: true,
  total: 0,
  jobs: [],
  updated_ms: now - 500,
 };
 const desc = describe(rateLimitedEmpty, { isChecking: true });
 expect(desc).toMatchObject({
  status: "unknown",
  checking: false,
  stale: true,
  dot: "idle",
  subtitle: "rate limited",
  outcomeLabel: "paused",
  sheetStatusLabel: "rate limited",
  sheetSectionHeader: "LAST-KNOWN CHECKS",
  sheetNotice: "GitHub rate limit reached; updates are paused.",
  sheetEmptyText: "No cached checks available.",
 });
 expect(desc.sheetEmptyText).not.toMatch(/rate limit/i);

 const coldCheck: TranscriptCiCheck = {
  id: "pr:jerryfane/herdr#946",
  kind: "pull_request",
  repo: "jerryfane/herdr",
  pull_request: 946,
  status: "unknown",
  fetched_ms: null,
  rate_limited: false,
 };
 expect(describe(coldCheck, { isChecking: true })).toMatchObject({
  checking: true,
  subtitle: "Waiting for GitHub",
  outcomeLabel: "Checking…",
  sheetStatusLabel: "Checking…",
  sheetSectionHeader: "CHECKS",
  sheetNotice: null,
  sheetEmptyText: "Waiting for GitHub check runs…",
 });
 expect(describe(coldCheck, { isChecking: false })).toMatchObject({
  checking: false,
  subtitle: "GitHub status unavailable",
  outcomeLabel: "Status unknown",
  sheetStatusLabel: "Status unknown",
  sheetSectionHeader: "LAST-KNOWN CHECKS",
  sheetNotice: null,
  sheetEmptyText: "Check status is currently unavailable.",
 });
 // Omitting isChecking must fail safe to false (Status unknown), never unbounded Checking….
 expect(describe(coldCheck)).toMatchObject({
  checking: false,
  subtitle: "GitHub status unavailable",
  outcomeLabel: "Status unknown",
  sheetStatusLabel: "Status unknown",
  sheetSectionHeader: "LAST-KNOWN CHECKS",
  sheetNotice: null,
  sheetEmptyText: "Check status is currently unavailable.",
 });
});

test("P1-1 regression: settled 404 transitions from Checking… to Status unknown while agent is working (1.5s polling) in Inbox and TopicChat", async () => {
 const timers = captureLongTimers();
 const inbox404: TranscriptCiCheck = {
  id: "pr:jerryfane/herdr#951",
  kind: "pull_request",
  repo: "jerryfane/herdr",
  pull_request: 951,
  status: "unknown",
  fetched_ms: null,
  rate_limited: false,
  updated_ms: now - 500,
 };
 const topic404: TranscriptCiCheck = {
  id: "pr:jerryfane/herdr#952",
  kind: "pull_request",
  repo: "jerryfane/herdr",
  pull_request: 952,
  status: "unknown",
  fetched_ms: null,
  rate_limited: false,
  updated_ms: now - 500,
 };
 let inboxPolls = 0;
 let topicPolls = 0;
 try {
  // 1) Inbox while working (1.5s cadence): settled 404 must expire after 2 follow-up reads.
  const { root } = await mountChatWithCiChecks(
   () => {
    inboxPolls++;
    return JSON.stringify({
     after: `w-${inboxPolls}`,
     session_id: "s-work",
     entries: [],
     working: { intent: "Running tests" },
     ci_checks: [inbox404],
    });
   },
   {
    view: {
     group: "working",
     status: "Working",
     topicSessions: [{ topicID: "t-work", title: "Working CI", state: "running", createdMs: now - 60_000 }],
    },
    answers: {
     "Desk.TopicsAvailable": () => true,
     "Desk.TopicsFollowInbox": () => undefined,
     "Desk.TopicsRefresh": () => undefined,
     "Desk.TopicTranscript": () => {
      topicPolls++;
      return JSON.stringify({
       after: `tw-${topicPolls}`,
       session_id: "ts-work",
       entries: [],
       working: { intent: "Investigating CI" },
       ci_checks: [topic404],
      });
     },
    },
   },
  );
  expect(inboxPolls).toBe(1);
  const inboxCard = root.all().find(n => n.classList.contains("chat-ci"))!;
  const inboxHeading = inboxCard.all().find(n => n.classList.contains("chat-plan-heading"))!;
  const inboxRow = inboxCard.all().find(n => n.classList.contains("chat-ci-row"))!;
  expect(inboxRow.all().find(n => n.classList.contains("chat-ci-outcome"))?.textContent).toBe("Checking…");
  inboxRow.click();
  await settle();
  const inboxSheet = ciSheet()!;
  expect(inboxSheet.all().find(n => n.classList.contains("ci-sheet-summary-text"))?.textContent).toBe("Checking…");

  // Working poll 1 (1.5s): still 1 follow-up left -> Checking….
  const w1 = timers.active().at(-1)!;
  expect(w1.ms).toBe(1_500);
  w1.run();
  await settle();
  expect(inboxPolls).toBe(2);
  expect(inboxRow.all().find(n => n.classList.contains("chat-ci-outcome"))?.textContent).toBe("Checking…");
  expect(inboxSheet.all().find(n => n.classList.contains("ci-sheet-summary-text"))?.textContent).toBe("Checking…");

  // Working poll 2 (1.5s): exhausted -> transitions to Status unknown across row, heading, and open sheet while keeping 1.5s working poll!
  const w2 = timers.active().at(-1)!;
  expect(w2.ms).toBe(1_500);
  w2.run();
  await settle();
  expect(inboxPolls).toBe(3);
  expect(root.all().find(n => n.classList.contains("chat-ci-row"))!.all().find(n => n.classList.contains("chat-ci-outcome"))?.textContent).toBe("Status unknown");
  expect(inboxHeading.text()).toContain("Checks 1 unknown");
  expect(inboxHeading.getAttribute("aria-label")).toBe("Checks, 1 unknown");
  expect(inboxSheet.all().find(n => n.classList.contains("ci-sheet-summary-text"))?.textContent).toBe("Status unknown");
  expect(inboxSheet.text()).toContain("Check status is currently unavailable.");
  expect(timers.active().at(-1)!.ms).toBe(1_500);
  inboxSheet.all().find(n => n.tagName === "button" && n.textContent === "Done")!.click();
  await settle();

  // 2) TopicChat while working (1.5s cadence): settled 404 also expires cleanly after 2 follow-up reads.
  root.all().find(n => n.tagName === "button" && n.text().includes("Topics"))!.click();
  await settle();
  root.all().find(n => n.tagName === "button" && n.text().includes("Working CI"))!.click();
  await settle();
  const topicChat = root.all().find(n => n.className === "topic-chat")!;
  expect(topicPolls).toBe(1);
  const topicCard = topicChat.all().find(n => n.classList.contains("chat-ci"))!;
  const topicHeading = topicCard.all().find(n => n.classList.contains("chat-plan-heading"))!;
  const topicRow = topicCard.all().find(n => n.classList.contains("chat-ci-row"))!;
  expect(topicRow.all().find(n => n.classList.contains("chat-ci-outcome"))?.textContent).toBe("Checking…");
  topicRow.click();
  await settle();
  const topicSheet = ciSheet()!;
  expect(topicSheet.all().find(n => n.classList.contains("ci-sheet-summary-text"))?.textContent).toBe("Checking…");

  const tw1 = timers.active().filter(t => t.ms === 1_500).at(-1)!;
  tw1.run();
  await settle();
  expect(topicPolls).toBe(2);
  expect(topicChat.all().find(n => n.classList.contains("chat-ci-row"))!.all().find(n => n.classList.contains("chat-ci-outcome"))?.textContent).toBe("Checking…");

  const tw2 = timers.active().filter(t => t.ms === 1_500).at(-1)!;
  tw2.run();
  await settle();
  expect(topicPolls).toBe(3);
  expect(topicChat.all().find(n => n.classList.contains("chat-ci-row"))!.all().find(n => n.classList.contains("chat-ci-outcome"))?.textContent).toBe("Status unknown");
  expect(topicHeading.text()).toContain("Checks 1 unknown");
  expect(topicHeading.getAttribute("aria-label")).toBe("Checks, 1 unknown");
  expect(topicSheet.all().find(n => n.classList.contains("ci-sheet-summary-text"))?.textContent).toBe("Status unknown");
  expect(topicSheet.text()).toContain("Check status is currently unavailable.");
  expect(timers.active().filter(t => t.ms === 1_500).length).toBeGreaterThanOrEqual(1);
  topicSheet.close();
 } finally {
  pageMod.closeInteraction();
  timers.restore();
 }
});

test("P1-2 regression: focused CI row button preserves DOM identity and keyboard focus when Checking… expires and opens settled sheet", async () => {
 const timers = captureLongTimers();
 const check404: TranscriptCiCheck = {
  id: "pr:jerryfane/herdr#953",
  kind: "pull_request",
  repo: "jerryfane/herdr",
  pull_request: 953,
  status: "unknown",
  fetched_ms: null,
  rate_limited: false,
  updated_ms: now - 500,
 };
 let polls = 0;
 try {
  const { root } = await mountChatWithCiChecks(() => {
   polls++;
   return JSON.stringify({ after: `focus-${polls}`, session_id: "s-focus", entries: [], ci_checks: [check404] });
  });
  const cardBefore = root.all().find(n => n.classList.contains("chat-ci"))!;
  const rowBtn = cardBefore.all().find(n => n.classList.contains("chat-ci-row"))!;
  expect(rowBtn.tagName).toBe("button");
  expect(rowBtn.all().find(n => n.classList.contains("chat-ci-outcome"))?.textContent).toBe("Checking…");

  // User Tabs to the CI row button while it says Checking….
  rowBtn.focus();
  const insertedBefore = rowBtn.inserted;
  expect(doc.activeElement).toBe(rowBtn);
  expect(rowBtn.isConnected).toBe(true);

  // Fast poll 1 (still Checking…): exact same button stays focused and never detached.
  timers.active().at(-1)!.run();
  await settle();
  expect(doc.activeElement).toBe(rowBtn);
  expect(rowBtn.isConnected).toBe(true);
  expect(rowBtn.inserted).toBe(insertedBefore);

  // Fast poll 2 (Checking… -> Status unknown): card and row patch in place, focus NEVER drops!
  timers.active().at(-1)!.run();
  await settle();
  const cardAfter = root.all().find(n => n.classList.contains("chat-ci"))!;
  const rowAfter = cardAfter.all().find(n => n.classList.contains("chat-ci-row"))!;
  expect(cardAfter).toBe(cardBefore);
  expect(rowAfter).toBe(rowBtn);
  expect(rowBtn.isConnected).toBe(true);
  expect(rowBtn.inserted).toBe(insertedBefore);
  expect(doc.activeElement).toBe(rowBtn);
  expect(rowBtn.all().find(n => n.classList.contains("chat-ci-outcome"))?.textContent).toBe("Status unknown");
  expect(rowBtn.getAttribute("aria-label")).toContain("Status unknown");

  // Pressing Enter / activating the still-focused button opens the detail sheet with the settled Status unknown state.
  rowBtn.click();
  await settle();
  const sheet = ciSheet()!;
  expect(sheet).toBeDefined();
  expect(sheet.all().find(n => n.classList.contains("ci-sheet-summary-text"))?.textContent).toBe("Status unknown");
  expect(sheet.text()).toContain("Check status is currently unavailable.");

  // Closing the sheet restores focus to the exact same connected row button.
  sheet.close();
  expect(doc.activeElement).toBe(rowBtn);
  expect(rowBtn.isConnected).toBe(true);
 } finally {
  pageMod.closeInteraction();
  timers.restore();
 }
});

test("P1-3 regression: CI card heading reports checking while provisional and unknown once settled (never pending), keeping 7.5s poll cadence", async () => {
 const timers = captureLongTimers();
 const settled404: TranscriptCiCheck = {
  id: "pr:jerryfane/herdr#954",
  kind: "pull_request",
  repo: "jerryfane/herdr",
  pull_request: 954,
  status: "unknown",
  fetched_ms: null,
  rate_limited: false,
  updated_ms: now - 500,
 };
 const newerCold: TranscriptCiCheck = {
  id: "pr:jerryfane/herdr#955",
  kind: "pull_request",
  repo: "jerryfane/herdr",
  pull_request: 955,
  status: "unknown",
  fetched_ms: null,
  rate_limited: false,
  updated_ms: now - 100,
 };
 let currentChecks: TranscriptCiCheck[] = [settled404];
 let polls = 0;
 try {
  const { root } = await mountChatWithCiChecks(() => {
   polls++;
   return JSON.stringify({ after: `head-${polls}`, session_id: "s-head", entries: [], ci_checks: currentChecks });
  });
  const heading = root.all().find(n => n.classList.contains("chat-ci"))!.all().find(n => n.classList.contains("chat-plan-heading"))!;
  expect(heading.text()).toContain("Checks 1 checking");
  expect(heading.text()).not.toContain("PENDING");
  expect(heading.getAttribute("aria-label")).toBe("Checks, 1 checking");

  // Exhaust fast polls -> settled 404 heading and aria-label switch to unknown, NOT pending, while keeping 7.5s active-watch cadence.
  timers.active().at(-1)!.run();
  await settle();
  timers.active().at(-1)!.run();
  await settle();

  expect(heading.text()).toContain("Checks 1 unknown");
  expect(heading.text()).not.toContain("PENDING");
  expect(heading.text()).not.toContain("CHECKING");
  expect(heading.getAttribute("aria-label")).toBe("Checks, 1 unknown");
  expect(timers.active().at(-1)!.ms).toBe(7_500);

  // Mixed provisional + settled unknown counts both distinctly.
  currentChecks = [settled404, newerCold];
  timers.active().at(-1)!.run();
  await settle();
  expect(heading.text()).toContain("Checks 1 checking · 1 unknown");
  expect(heading.text()).not.toContain("PENDING");
  expect(heading.getAttribute("aria-label")).toBe("Checks, 1 checking · 1 unknown");
  expect(timers.active().at(-1)!.ms).toBe(2_500);
 } finally {
  pageMod.closeInteraction();
  timers.restore();
 }
});

test("P1 regression (#1084 review): 8s deadline timer expires Checking… to Status unknown in Inbox while transcript read is held in flight, preserving focus and updating open sheet with zero extra RPCs", async () => {
 const realDateNow = Date.now;
 let clock = now;
 Date.now = () => clock;
 const timers = captureLongTimers();
 const checkA: TranscriptCiCheck = {
  id: "pr:jerryfane/herdr#960",
  kind: "pull_request",
  repo: "jerryfane/herdr",
  pull_request: 960,
  status: "unknown",
  fetched_ms: null,
  rate_limited: false,
  updated_ms: now - 500,
 };
 const checkB: TranscriptCiCheck = {
  id: "pr:jerryfane/herdr#961",
  kind: "pull_request",
  repo: "jerryfane/herdr",
  pull_request: 961,
  status: "unknown",
  fetched_ms: null,
  rate_limited: false,
  updated_ms: now - 100,
 };
 let polls = 0;
 try {
  // 1) Focused CI row button + heading transition at 8s while poll 2 is held in flight (never resolving).
  const { root } = await mountChatWithCiChecks(() => {
   polls++;
   if (polls === 1) {
    return JSON.stringify({ after: "dl-1", session_id: "s-dl-1", entries: [], ci_checks: [checkA] });
   }
   return new Promise<string>(() => {});
  });
  expect(polls).toBe(1);
  const card = root.all().find(n => n.classList.contains("chat-ci"))!;
  const heading = card.all().find(n => n.classList.contains("chat-plan-heading"))!;
  const rowBtn = card.all().find(n => n.classList.contains("chat-ci-row"))!;
  expect(heading.text()).toContain("Checks 1 checking");
  expect(rowBtn.all().find(n => n.classList.contains("chat-ci-outcome"))?.textContent).toBe("Checking…");

  rowBtn.focus();
  const insertedBefore = rowBtn.inserted;
  expect(doc.activeElement).toBe(rowBtn);

  // Start poll 2 at 2.5s and hold it in flight.
  clock += 2_500;
  const pollTimer = timers.active().find(t => t.ms === 2_500)!;
  pollTimer.run();
  await settle();
  expect(polls).toBe(2);
  expect(rowBtn.all().find(n => n.classList.contains("chat-ci-outcome"))?.textContent).toBe("Checking…");

  // Advance past 8s cutoff while poll 2 is still in flight: deadline timer repaints in place with ZERO extra RPCs!
  const deadlineTimer = timers.active().find(t => t.ms === 8_000);
  expect(deadlineTimer).toBeDefined();
  clock = now + 8_000;
  deadlineTimer!.run();
  await settle();

  expect(polls).toBe(2);
  expect(doc.activeElement).toBe(rowBtn);
  expect(rowBtn.isConnected).toBe(true);
  expect(rowBtn.inserted).toBe(insertedBefore);
  expect(rowBtn.all().find(n => n.classList.contains("chat-ci-outcome"))?.textContent).toBe("Status unknown");
  expect(rowBtn.all().find(n => n.classList.contains("chat-ci-summary"))?.textContent).toBe("GitHub status unavailable");
  expect(heading.text()).toContain("Checks 1 unknown");
  expect(heading.getAttribute("aria-label")).toBe("Checks, 1 unknown");
  expect(timers.active().some(t => t.ms === 8_000)).toBe(false);

  // 2) Open CI detail sheet + staggered later-arriving cold check: sheet updates at 8s, later check reschedules for its remaining window, zero extra RPCs!
  pageMod.closeInteraction();
  timers.scheduled.length = 0;
  polls = 0;
  clock = now;
  const { root: root2 } = await mountChatWithCiChecks(() => {
   polls++;
   if (polls === 1) {
    return JSON.stringify({ after: "dl2-1", session_id: "s-dl-2", entries: [], ci_checks: [checkA] });
   }
   if (polls === 2) {
    return JSON.stringify({ after: "dl2-2", session_id: "s-dl-2", entries: [], ci_checks: [checkA, checkB] });
   }
   return new Promise<string>(() => {});
  }, { target: { paneID: "p-dl-2" } });
  const rowA = root2.all().find(n => n.classList.contains("chat-ci-row") && n.dataset.checkId === checkA.id)!;
  rowA.click();
  await settle();
  const sheet = ciSheet()!;
  expect(sheet.all().find(n => n.classList.contains("ci-sheet-summary-text"))?.textContent).toBe("Checking…");

  // At t+2.5s, poll 2 lands introducing checkB (observed at now+2500, expires at now+10500).
  clock = now + 2_500;
  timers.active().find(t => t.ms === 2_500)!.run();
  await settle();
  expect(polls).toBe(2);

  // At t+5.0s, poll 3 starts and hangs in flight.
  clock = now + 5_000;
  timers.active().find(t => t.ms === 2_500)!.run();
  await settle();
  expect(polls).toBe(3);

  // At t+8.0s, checkA's deadline fires: checkA + open sheet switch to Status unknown, checkB stays Checking…, and a 2.5s deadline timer is armed for checkB!
  const deadlineA = timers.active().find(t => t.ms > 2_500);
  expect(deadlineA).toBeDefined();
  clock = now + 8_000;
  deadlineA!.run();
  await settle();
  expect(polls).toBe(3);
  expect(root2.all().find(n => n.classList.contains("chat-ci-row") && n.dataset.checkId === checkA.id)!.all().find(n => n.classList.contains("chat-ci-outcome"))?.textContent).toBe("Status unknown");
  expect(root2.all().find(n => n.classList.contains("chat-ci-row") && n.dataset.checkId === checkB.id)!.all().find(n => n.classList.contains("chat-ci-outcome"))?.textContent).toBe("Checking…");
  expect(sheet.all().find(n => n.classList.contains("ci-sheet-summary-text"))?.textContent).toBe("Status unknown");
  expect(sheet.text()).toContain("Check status is currently unavailable.");
  expect(sheet.all().find(n => n.classList.contains("ci-sheet-jobs"))?.getAttribute("aria-label")).toBe("LAST-KNOWN CHECKS");

  // At t+10.5s, checkB's rescheduled deadline fires: checkB transitions to Status unknown with zero extra RPCs!
  const deadlineB = timers.active().find(t => t.ms === 2_500);
  expect(deadlineB).toBeDefined();
  clock = now + 10_500;
  deadlineB!.run();
  await settle();
  expect(polls).toBe(3);
  expect(root2.all().find(n => n.classList.contains("chat-ci-row") && n.dataset.checkId === checkB.id)!.all().find(n => n.classList.contains("chat-ci-outcome"))?.textContent).toBe("Status unknown");
  expect(root2.all().find(n => n.classList.contains("chat-ci"))!.all().find(n => n.classList.contains("chat-plan-heading"))!.text()).toContain("Checks 2 unknown");
  sheet.close();

  // 3) Switching agents and closing interaction cancel any pending deadline timer cleanly.
  timers.scheduled.length = 0;
  clock = now;
  await mountChatWithCiChecks(() => JSON.stringify({ after: "dl3-1", session_id: "s-dl-3", entries: [], ci_checks: [checkA] }), { target: { paneID: "p-dl-3" } });
  const timer3 = timers.active().find(t => t.ms === 8_000)!;
  expect(timer3).toBeDefined();
  expect(timer3.cleared).toBe(false);

  await mountChatWithCiChecks(() => JSON.stringify({ after: "dl4-1", session_id: "s-dl-4", entries: [], ci_checks: [checkB] }), { target: { paneID: "p-dl-4" } });
  expect(timer3.cleared).toBe(true);
  const timer4 = timers.active().find(t => t.ms === 8_000)!;
  expect(timer4).toBeDefined();
  expect(timer4.cleared).toBe(false);

  pageMod.closeInteraction();
  expect(timer4.cleared).toBe(true);
 } finally {
  pageMod.closeInteraction();
  timers.restore();
  Date.now = realDateNow;
 }
});

test("P1 regression (#1084 review) in TopicChat: 8s deadline timer expires Checking… while topic read is held in flight, preserving focus, updating open sheet, and canceling on close/switch", async () => {
 const realDateNow = Date.now;
 let clock = now;
 Date.now = () => clock;
 const timers = captureLongTimers();
 const topicCheckA: TranscriptCiCheck = {
  id: "pr:jerryfane/herdr#962",
  kind: "pull_request",
  repo: "jerryfane/herdr",
  pull_request: 962,
  status: "unknown",
  fetched_ms: null,
  rate_limited: false,
  updated_ms: now - 500,
 };
 const topicCheckB: TranscriptCiCheck = {
  id: "pr:jerryfane/herdr#963",
  kind: "pull_request",
  repo: "jerryfane/herdr",
  pull_request: 963,
  status: "unknown",
  fetched_ms: null,
  rate_limited: false,
  updated_ms: now - 500,
 };
 const topicCheckC: TranscriptCiCheck = {
  id: "pr:jerryfane/herdr#964",
  kind: "pull_request",
  repo: "jerryfane/herdr",
  pull_request: 964,
  status: "unknown",
  fetched_ms: null,
  rate_limited: false,
  updated_ms: now - 500,
 };
 const topicPolls: Record<string, number> = { "t-dl-1": 0, "t-dl-2": 0, "t-dl-3": 0 };
 try {
  const { root } = await mountChatWithCiChecks(
   () => JSON.stringify({ after: "i-dl", session_id: "s-i-dl", entries: [] }),
   {
    view: {
     topicSessions: [
      { topicID: "t-dl-1", title: "Deadline Focus", createdMs: now - 60_000 },
      { topicID: "t-dl-2", title: "Deadline Sheet", createdMs: now - 50_000 },
      { topicID: "t-dl-3", title: "Deadline Cancel", createdMs: now - 40_000 },
     ],
    },
    answers: {
     "Desk.TopicsAvailable": () => true,
     "Desk.TopicsFollowInbox": () => undefined,
     "Desk.TopicsRefresh": () => undefined,
     "Desk.TopicTranscript": (_token: unknown, topicId: unknown) => {
      const id = String(topicId);
      topicPolls[id] = (topicPolls[id] ?? 0) + 1;
      const check = id === "t-dl-1" ? topicCheckA : id === "t-dl-2" ? topicCheckB : topicCheckC;
      if (topicPolls[id] === 1) {
       return JSON.stringify({ after: `${id}-1`, session_id: `ts-${id}`, entries: [], ci_checks: [check] });
      }
      return new Promise<string>(() => {});
     },
    },
   },
  );

  // 1) Focused CI row button + heading in TopicChat expire at 8s while read #2 is held in flight.
  root.all().find(n => n.tagName === "button" && n.text().includes("Topics"))!.click();
  await settle();
  root.all().find(n => n.tagName === "button" && n.text().includes("Deadline Focus"))!.click();
  await settle();
  expect(topicPolls["t-dl-1"]).toBe(1);
  const topicChat1 = root.all().find(n => n.className === "topic-chat")!;
  const heading1 = topicChat1.all().find(n => n.classList.contains("chat-ci"))!.all().find(n => n.classList.contains("chat-plan-heading"))!;
  const row1 = topicChat1.all().find(n => n.classList.contains("chat-ci-row"))!;
  expect(heading1.text()).toContain("Checks 1 checking");
  expect(row1.all().find(n => n.classList.contains("chat-ci-outcome"))?.textContent).toBe("Checking…");

  row1.focus();
  const insertedBefore = row1.inserted;
  expect(doc.activeElement).toBe(row1);

  clock += 2_500;
  timers.active().find(t => t.ms === 2_500)!.run();
  await settle();
  expect(topicPolls["t-dl-1"]).toBe(2);

  const deadline1 = timers.active().find(t => t.ms === 8_000);
  expect(deadline1).toBeDefined();
  clock = now + 8_000;
  deadline1!.run();
  await settle();

  expect(topicPolls["t-dl-1"]).toBe(2);
  expect(doc.activeElement).toBe(row1);
  expect(row1.isConnected).toBe(true);
  expect(row1.inserted).toBe(insertedBefore);
  expect(row1.all().find(n => n.classList.contains("chat-ci-outcome"))?.textContent).toBe("Status unknown");
  expect(heading1.text()).toContain("Checks 1 unknown");
  expect(heading1.getAttribute("aria-label")).toBe("Checks, 1 unknown");

  // 2) Open CI detail sheet in TopicChat expires at 8s while read #2 is held in flight.
  clock = now;
  root.all().find(n => n.tagName === "button" && n.text().includes("Deadline Sheet"))!.click();
  await settle();
  expect(topicPolls["t-dl-2"]).toBe(1);
  const topicChat2 = root.all().find(n => n.className === "topic-chat")!;
  const row2 = topicChat2.all().find(n => n.classList.contains("chat-ci-row"))!;
  row2.click();
  await settle();
  const sheet = ciSheet()!;
  expect(sheet.all().find(n => n.classList.contains("ci-sheet-summary-text"))?.textContent).toBe("Checking…");

  clock += 2_500;
  timers.active().find(t => t.ms === 2_500)!.run();
  await settle();
  expect(topicPolls["t-dl-2"]).toBe(2);

  const deadline2 = timers.active().find(t => t.ms === 8_000);
  expect(deadline2).toBeDefined();
  clock = now + 8_000;
  deadline2!.run();
  await settle();

  expect(topicPolls["t-dl-2"]).toBe(2);
  expect(row2.all().find(n => n.classList.contains("chat-ci-outcome"))?.textContent).toBe("Status unknown");
  expect(topicChat2.all().find(n => n.classList.contains("chat-ci"))!.all().find(n => n.classList.contains("chat-plan-heading"))!.text()).toContain("Checks 1 unknown");
  expect(sheet.all().find(n => n.classList.contains("ci-sheet-summary-text"))?.textContent).toBe("Status unknown");
  expect(sheet.text()).toContain("Check status is currently unavailable.");
  sheet.close();

  // 3) Returning to Inbox and closing interaction cancel TopicChat's deadline timer cleanly.
  clock = now;
  root.all().find(n => n.tagName === "button" && n.text().includes("Deadline Cancel"))!.click();
  await settle();
  const deadline3 = timers.active().find(t => t.ms === 8_000)!;
  expect(deadline3).toBeDefined();
  expect(deadline3.cleared).toBe(false);

  // Clicking Inbox deactivates TopicChat and cancels its deadline timer.
  const inboxLink = root.all().find(n => n.classList.contains("topic-inbox-link"))!;
  inboxLink.click();
  await settle();
  expect(deadline3.cleared).toBe(true);

  // Re-opening topic arms deadline timer for remaining window, and closeInteraction() cancels it.
  clock += 1_000;
  root.all().find(n => n.tagName === "button" && n.text().includes("Deadline Cancel"))!.click();
  await settle();
  const deadline3Resumed = timers.active().find(t => t.ms === 7_000)!;
  expect(deadline3Resumed).toBeDefined();
  expect(deadline3Resumed.cleared).toBe(false);

  pageMod.closeInteraction();
  expect(deadline3Resumed.cleared).toBe(true);
 } finally {
  pageMod.closeInteraction();
  timers.restore();
  Date.now = realDateNow;
 }
});

test("P1 regression (#1086 review) in Inbox: transcript reply crossing 8s boundary (7999ms snapshot -> 8000ms timer arm) schedules 0ms timer that settles focused row and open sheet with zero extra RPCs", async () => {
 const realDateNow = Date.now;
 let clockFn = () => now;
 Date.now = () => clockFn();
 const timers = captureLongTimers({ includeZero: true });
 const checkA: TranscriptCiCheck = {
  id: "pr:jerryfane/herdr#970",
  kind: "pull_request",
  repo: "jerryfane/herdr",
  pull_request: 970,
  status: "unknown",
  fetched_ms: null,
  rate_limited: false,
  updated_ms: now - 500,
 };
 let polls = 0;
 const armBoundaryClock = () => {
  // Poll 2 calls Date.now() in observe(), reconcileOutgoing(), and snapshot()/checkingIds() (calls 1-3 -> 7999ms),
  // then crosses the 8000ms cutoff right before syncColdCiDeadlineTimer() arms the timer (call 4+ -> 8000ms).
  let reads = 0;
  clockFn = () => (++reads <= 3 ? now + 7_999 : now + 8_000);
 };
 try {
  // 1) Focused CI row button in Inbox: boundary crossing must arm a 0ms presentation timer that settles in place without dropping focus.
  const { root } = await mountChatWithCiChecks(() => {
   polls++;
   return JSON.stringify({ after: `race-i-${polls}`, session_id: "s-race-i-1", entries: [], ci_checks: [checkA] });
  }, { target: { paneID: "p-race-i-1" } });
  expect(polls).toBe(1);
  const card = root.all().find(n => n.classList.contains("chat-ci"))!;
  const heading = card.all().find(n => n.classList.contains("chat-plan-heading"))!;
  const rowBtn = card.all().find(n => n.classList.contains("chat-ci-row"))!;
  expect(rowBtn.all().find(n => n.classList.contains("chat-ci-outcome"))?.textContent).toBe("Checking…");

  rowBtn.focus();
  const insertedBefore = rowBtn.inserted;
  expect(doc.activeElement).toBe(rowBtn);

  const pollTimer1 = timers.active().find(t => t.ms === 2_500)!;
  armBoundaryClock();
  pollTimer1.run();
  await settle();

  expect(polls).toBe(2);
  expect(rowBtn.all().find(n => n.classList.contains("chat-ci-outcome"))?.textContent).toBe("Checking…");
  const zeroTimer1 = timers.active().find(t => t.ms === 0);
  expect(zeroTimer1).toBeDefined();

  zeroTimer1!.run();
  await settle();
  expect(polls).toBe(2);
  expect(doc.activeElement).toBe(rowBtn);
  expect(rowBtn.isConnected).toBe(true);
  expect(rowBtn.inserted).toBe(insertedBefore);
  expect(rowBtn.all().find(n => n.classList.contains("chat-ci-outcome"))?.textContent).toBe("Status unknown");
  expect(rowBtn.all().find(n => n.classList.contains("chat-ci-summary"))?.textContent).toBe("GitHub status unavailable");
  expect(heading.text()).toContain("Checks 1 unknown");
  expect(timers.active().some(t => t.ms === 0)).toBe(false);

  // 2) Open CI detail sheet in Inbox: boundary crossing must settle both row and open sheet via the 0ms timer with zero extra RPCs.
  pageMod.closeInteraction();
  timers.scheduled.length = 0;
  polls = 0;
  clockFn = () => now;
  const { root: root2 } = await mountChatWithCiChecks(() => {
   polls++;
   return JSON.stringify({ after: `race-is-${polls}`, session_id: "s-race-i-2", entries: [], ci_checks: [checkA] });
  }, { target: { paneID: "p-race-i-2" } });
  const row2 = root2.all().find(n => n.classList.contains("chat-ci-row"))!;
  row2.click();
  await settle();
  const sheet = ciSheet()!;
  expect(sheet.all().find(n => n.classList.contains("ci-sheet-summary-text"))?.textContent).toBe("Checking…");

  const pollTimer2 = timers.active().find(t => t.ms === 2_500)!;
  armBoundaryClock();
  pollTimer2.run();
  await settle();

  expect(polls).toBe(2);
  expect(row2.all().find(n => n.classList.contains("chat-ci-outcome"))?.textContent).toBe("Checking…");
  expect(sheet.all().find(n => n.classList.contains("ci-sheet-summary-text"))?.textContent).toBe("Checking…");
  const zeroTimer2 = timers.active().find(t => t.ms === 0);
  expect(zeroTimer2).toBeDefined();

  zeroTimer2!.run();
  await settle();
  expect(polls).toBe(2);
  expect(row2.all().find(n => n.classList.contains("chat-ci-outcome"))?.textContent).toBe("Status unknown");
  expect(sheet.all().find(n => n.classList.contains("ci-sheet-summary-text"))?.textContent).toBe("Status unknown");
  expect(sheet.text()).toContain("Check status is currently unavailable.");
  expect(sheet.all().find(n => n.classList.contains("ci-sheet-jobs"))?.getAttribute("aria-label")).toBe("LAST-KNOWN CHECKS");
  expect(timers.active().some(t => t.ms === 0)).toBe(false);
  sheet.close();
 } finally {
  pageMod.closeInteraction();
  timers.restore();
  Date.now = realDateNow;
 }
});

test("P1 regression (#1086 review) in TopicChat: transcript reply crossing 8s boundary (7999ms snapshot -> 8000ms timer arm) schedules 0ms timer that settles focused row and open sheet with zero extra RPCs", async () => {
 const realDateNow = Date.now;
 let clockFn = () => now;
 Date.now = () => clockFn();
 const timers = captureLongTimers({ includeZero: true });
 const topicCheckA: TranscriptCiCheck = {
  id: "pr:jerryfane/herdr#971",
  kind: "pull_request",
  repo: "jerryfane/herdr",
  pull_request: 971,
  status: "unknown",
  fetched_ms: null,
  rate_limited: false,
  updated_ms: now - 500,
 };
 const topicCheckB: TranscriptCiCheck = {
  id: "pr:jerryfane/herdr#972",
  kind: "pull_request",
  repo: "jerryfane/herdr",
  pull_request: 972,
  status: "unknown",
  fetched_ms: null,
  rate_limited: false,
  updated_ms: now - 500,
 };
 const topicPolls: Record<string, number> = { "t-race-1": 0, "t-race-2": 0 };
 const armBoundaryClock = () => {
  let reads = 0;
  clockFn = () => (++reads <= 3 ? now + 7_999 : now + 8_000);
 };
 try {
  const { root } = await mountChatWithCiChecks(
   () => JSON.stringify({ after: "i-race", session_id: "s-i-race", entries: [] }),
   {
    view: {
     topicSessions: [
      { topicID: "t-race-1", title: "Boundary Focus", createdMs: now - 60_000 },
      { topicID: "t-race-2", title: "Boundary Sheet", createdMs: now - 50_000 },
     ],
    },
    answers: {
     "Desk.TopicsAvailable": () => true,
     "Desk.TopicsFollowInbox": () => undefined,
     "Desk.TopicsRefresh": () => undefined,
     "Desk.TopicTranscript": (_token: unknown, topicId: unknown) => {
      const id = String(topicId);
      topicPolls[id] = (topicPolls[id] ?? 0) + 1;
      const check = id === "t-race-1" ? topicCheckA : topicCheckB;
      return JSON.stringify({ after: `${id}-${topicPolls[id]}`, session_id: `ts-${id}`, entries: [], ci_checks: [check] });
     },
    },
   },
  );

  // 1) Focused CI row button in TopicChat: boundary crossing arms a 0ms timer and settles in place without dropping focus.
  root.all().find(n => n.tagName === "button" && n.text().includes("Topics"))!.click();
  await settle();
  root.all().find(n => n.tagName === "button" && n.text().includes("Boundary Focus"))!.click();
  await settle();
  expect(topicPolls["t-race-1"]).toBe(1);
  const topicChat1 = root.all().find(n => n.className === "topic-chat")!;
  const heading1 = topicChat1.all().find(n => n.classList.contains("chat-ci"))!.all().find(n => n.classList.contains("chat-plan-heading"))!;
  const row1 = topicChat1.all().find(n => n.classList.contains("chat-ci-row"))!;
  expect(row1.all().find(n => n.classList.contains("chat-ci-outcome"))?.textContent).toBe("Checking…");

  row1.focus();
  const insertedBefore = row1.inserted;
  expect(doc.activeElement).toBe(row1);

  const pollTimer1 = timers.active().find(t => t.ms === 2_500)!;
  armBoundaryClock();
  pollTimer1.run();
  await settle();

  expect(topicPolls["t-race-1"]).toBe(2);
  expect(row1.all().find(n => n.classList.contains("chat-ci-outcome"))?.textContent).toBe("Checking…");
  const zeroTimer1 = timers.active().find(t => t.ms === 0);
  expect(zeroTimer1).toBeDefined();

  zeroTimer1!.run();
  await settle();
  expect(topicPolls["t-race-1"]).toBe(2);
  expect(doc.activeElement).toBe(row1);
  expect(row1.isConnected).toBe(true);
  expect(row1.inserted).toBe(insertedBefore);
  expect(row1.all().find(n => n.classList.contains("chat-ci-outcome"))?.textContent).toBe("Status unknown");
  expect(heading1.text()).toContain("Checks 1 unknown");
  expect(timers.active().some(t => t.ms === 0)).toBe(false);

  // 2) Open CI detail sheet in TopicChat: boundary crossing arms a 0ms timer and settles both row and open sheet with zero extra RPCs.
  clockFn = () => now;
  root.all().find(n => n.tagName === "button" && n.text().includes("Boundary Sheet"))!.click();
  await settle();
  expect(topicPolls["t-race-2"]).toBe(1);
  const topicChat2 = root.all().find(n => n.className === "topic-chat")!;
  const row2 = topicChat2.all().find(n => n.classList.contains("chat-ci-row"))!;
  row2.click();
  await settle();
  const sheet = ciSheet()!;
  expect(sheet.all().find(n => n.classList.contains("ci-sheet-summary-text"))?.textContent).toBe("Checking…");

  const pollTimer2 = timers.active().find(t => t.ms === 2_500)!;
  armBoundaryClock();
  pollTimer2.run();
  await settle();

  expect(topicPolls["t-race-2"]).toBe(2);
  expect(row2.all().find(n => n.classList.contains("chat-ci-outcome"))?.textContent).toBe("Checking…");
  expect(sheet.all().find(n => n.classList.contains("ci-sheet-summary-text"))?.textContent).toBe("Checking…");
  const zeroTimer2 = timers.active().find(t => t.ms === 0);
  expect(zeroTimer2).toBeDefined();

  zeroTimer2!.run();
  await settle();
  expect(topicPolls["t-race-2"]).toBe(2);
  expect(row2.all().find(n => n.classList.contains("chat-ci-outcome"))?.textContent).toBe("Status unknown");
  expect(topicChat2.all().find(n => n.classList.contains("chat-ci"))!.all().find(n => n.classList.contains("chat-plan-heading"))!.text()).toContain("Checks 1 unknown");
  expect(sheet.all().find(n => n.classList.contains("ci-sheet-summary-text"))?.textContent).toBe("Status unknown");
  expect(sheet.text()).toContain("Check status is currently unavailable.");
  expect(sheet.all().find(n => n.classList.contains("ci-sheet-jobs"))?.getAttribute("aria-label")).toBe("LAST-KNOWN CHECKS");
  expect(timers.active().some(t => t.ms === 0)).toBe(false);
  sheet.close();
 } finally {
  pageMod.closeInteraction();
  timers.restore();
  Date.now = realDateNow;
 }
});

test("P1 regression (herdrup#1220) in Inbox: approved browser owners show Checking… with 2.5s cold-CI polling and 8s deadline while shared guests stay Status unknown with unchanged polling", async () => {
 const realDateNow = Date.now;
 let clock = now;
 Date.now = () => clock;
 const timers = captureLongTimers();
 const coldCheck: TranscriptCiCheck = {
  id: "pr:jerryfane/herdr#1220",
  kind: "pull_request",
  repo: "jerryfane/herdr",
  pull_request: 1220,
  status: "unknown",
  fetched_ms: null,
  rate_limited: false,
  updated_ms: now - 500,
 };
 try {
  // 1) Approved browser owner (guest: true, ownerScope: "chat") gets Checking…, 2.5s follow-ups, and settles after 2 polls.
  let polls = 0;
  const { root } = await mountChatWithCiChecks(
   () => {
    polls++;
    return JSON.stringify({ after: `bo-${polls}`, session_id: "s-bo-1", entries: [], ci_checks: [coldCheck] });
   },
   {
    target: { paneID: "p-bo-1" },
    view: { guest: true },
    answers: { "Desk.State": () => ({ phase: "connected", guest: { features: { gram: false }, ownerScope: "chat" } }) },
   },
  );
  expect(polls).toBe(1);
  const card = root.all().find(n => n.classList.contains("chat-ci"))!;
  const heading = card.all().find(n => n.classList.contains("chat-plan-heading"))!;
  const rowBtn = card.all().find(n => n.classList.contains("chat-ci-row"))!;
  expect(rowBtn.tagName).toBe("button");
  expect(rowBtn.all().find(n => n.classList.contains("chat-ci-outcome"))?.textContent).toBe("Checking…");
  expect(heading.text()).toContain("Checks 1 checking");
  const poll1 = timers.active().find(t => t.ms === 2_500);
  const deadline1 = timers.active().find(t => t.ms === 8_000);
  expect(poll1).toBeDefined();
  expect(deadline1).toBeDefined();

  // Follow-up 1 still checks and schedules follow-up 2.
  clock += 2_500;
  poll1!.run();
  await settle();
  expect(polls).toBe(2);
  expect(rowBtn.all().find(n => n.classList.contains("chat-ci-outcome"))?.textContent).toBe("Checking…");
  const poll2 = timers.active().find(t => t.ms === 2_500);
  expect(poll2).toBeDefined();

  // Follow-up 2 settles to Status unknown and returns to 30s idle polling.
  clock += 2_500;
  poll2!.run();
  await settle();
  expect(polls).toBe(3);
  expect(rowBtn.all().find(n => n.classList.contains("chat-ci-outcome"))?.textContent).toBe("Status unknown");
  expect(heading.text()).toContain("Checks 1 unknown");
  expect(timers.active().some(t => t.ms === 2_500)).toBe(false);
  expect(timers.active().some(t => t.ms === 30_000)).toBe(true);

  // 2) Approved browser owner (guest: true, ownerScope: "terminal"): 8s deadline settles focused row while a read is held in flight.
  pageMod.closeInteraction();
  timers.scheduled.length = 0;
  clock = now;
  let polls2 = 0;
  let heldRead: ((v: string) => void) | null = null;
  const { root: root2 } = await mountChatWithCiChecks(
   () => {
    polls2++;
    if (polls2 === 2) return new Promise<string>(resolve => { heldRead = resolve; });
    return JSON.stringify({ after: `bo2-${polls2}`, session_id: "s-bo-2", entries: [], ci_checks: [coldCheck] });
   },
   {
    target: { paneID: "p-bo-2" },
    view: { guest: true },
    answers: { "Desk.State": () => ({ phase: "connected", guest: { features: { gram: false }, ownerScope: "terminal" } }) },
   },
  );
  const row2 = root2.all().find(n => n.classList.contains("chat-ci-row"))!;
  const heading2 = root2.all().find(n => n.classList.contains("chat-ci"))!.all().find(n => n.classList.contains("chat-plan-heading"))!;
  expect(row2.all().find(n => n.classList.contains("chat-ci-outcome"))?.textContent).toBe("Checking…");
  row2.focus();
  const insertedBefore = row2.inserted;
  expect(doc.activeElement).toBe(row2);

  // Kick off follow-up read and hold it in flight across the 8s deadline.
  clock += 2_500;
  timers.active().find(t => t.ms === 2_500)!.run();
  await Promise.resolve();
  expect(polls2).toBe(2);
  expect(heldRead).not.toBeNull();

  const deadline2 = timers.active().find(t => t.ms === 8_000)!;
  expect(deadline2).toBeDefined();
  clock = now + 8_000;
  deadline2.run();
  await settle();
  expect(polls2).toBe(2);
  expect(doc.activeElement).toBe(row2);
  expect(row2.isConnected).toBe(true);
  expect(row2.inserted).toBe(insertedBefore);
  expect(row2.all().find(n => n.classList.contains("chat-ci-outcome"))?.textContent).toBe("Status unknown");
  expect(heading2.text()).toContain("Checks 1 unknown");

  // 3) Shared guest (guest: true, ownerScope: undefined): immediately Status unknown, NO 2.5s poll, NO 8s deadline.
  pageMod.closeInteraction();
  timers.scheduled.length = 0;
  clock = now;
  const { root: guestRoot } = await mountChatWithCiChecks(
   () => JSON.stringify({ after: "sg-1", session_id: "s-sg-1", entries: [], ci_checks: [coldCheck] }),
   {
    target: { paneID: "p-sg-1" },
    view: { guest: true },
    answers: { "Desk.State": () => ({ phase: "connected", guest: { features: { gram: false } } }) },
   },
  );
  const guestCard = guestRoot.all().find(n => n.classList.contains("chat-ci"))!;
  expect(guestCard.all().find(n => n.classList.contains("chat-ci-outcome"))?.textContent).toBe("Status unknown");
  expect(guestCard.all().find(n => n.classList.contains("chat-plan-heading"))!.text()).toContain("Checks 1 unknown");
  expect(timers.active().some(t => t.ms === 2_500)).toBe(false);
  expect(timers.active().some(t => t.ms === 8_000)).toBe(false);
  expect(timers.active().some(t => t.ms === 30_000)).toBe(true);
 } finally {
  pageMod.closeInteraction();
  timers.restore();
  Date.now = realDateNow;
 }
});

test("P1 regression (herdrup#1220) in TopicChat: approved browser owners get Checking…, 2.5s cold-CI polling, and 8s deadline while shared guests stay Status unknown with unchanged polling", async () => {
 const realDateNow = Date.now;
 let clock = now;
 Date.now = () => clock;
 const timers = captureLongTimers();
 const topicCheckA: TranscriptCiCheck = {
  id: "pr:jerryfane/herdr#1221",
  kind: "pull_request",
  repo: "jerryfane/herdr",
  pull_request: 1221,
  status: "unknown",
  fetched_ms: null,
  rate_limited: false,
  updated_ms: now - 500,
 };
 const topicCheckB: TranscriptCiCheck = {
  id: "pr:jerryfane/herdr#1222",
  kind: "pull_request",
  repo: "jerryfane/herdr",
  pull_request: 1222,
  status: "unknown",
  fetched_ms: null,
  rate_limited: false,
  updated_ms: now - 500,
 };
 try {
  // 1) Approved browser owner (guest: true, ownerScope: "chat") in TopicChat: 2.5s cold-CI follow-ups + 8s deadline while in flight.
  const topicPolls: Record<string, number> = { "t-bo-1": 0, "t-bo-2": 0 };
  let heldTopicRead: ((v: string) => void) | null = null;
  const { root } = await mountChatWithCiChecks(
   () => JSON.stringify({ after: "i-bo", session_id: "s-i-bo", entries: [] }),
   {
    target: { paneID: "p-t-bo" },
    view: {
     guest: true,
     topicSessions: [
      { topicID: "t-bo-1", title: "Browser Owner Polls", createdMs: now - 60_000 },
      { topicID: "t-bo-2", title: "Browser Owner Deadline", createdMs: now - 50_000 },
     ],
    },
    answers: {
     "Desk.State": () => ({ phase: "connected", guest: { features: { gram: false }, ownerScope: "chat" } }),
     "Desk.TopicsAvailable": () => true,
     "Desk.TopicsFollowInbox": () => undefined,
     "Desk.TopicsRefresh": () => undefined,
     "Desk.TopicTranscript": (_token: unknown, topicId: unknown) => {
      const id = String(topicId);
      topicPolls[id] = (topicPolls[id] ?? 0) + 1;
      if (id === "t-bo-2" && topicPolls[id] === 2) {
       return new Promise<string>(resolve => { heldTopicRead = resolve; });
      }
      const check = id === "t-bo-1" ? topicCheckA : topicCheckB;
      return JSON.stringify({ after: `${id}-${topicPolls[id]}`, session_id: `ts-${id}`, entries: [], ci_checks: [check] });
     },
    },
   },
  );
  root.all().find(n => n.tagName === "button" && n.text().includes("Topics"))!.click();
  await settle();
  root.all().find(n => n.tagName === "button" && n.text().includes("Browser Owner Polls"))!.click();
  await settle();
  expect(topicPolls["t-bo-1"]).toBe(1);
  const topicChat1 = root.all().find(n => n.className === "topic-chat")!;
  const heading1 = topicChat1.all().find(n => n.classList.contains("chat-ci"))!.all().find(n => n.classList.contains("chat-plan-heading"))!;
  const row1 = topicChat1.all().find(n => n.classList.contains("chat-ci-row"))!;
  expect(row1.tagName).toBe("button");
  expect(row1.all().find(n => n.classList.contains("chat-ci-outcome"))?.textContent).toBe("Checking…");
  expect(heading1.text()).toContain("Checks 1 checking");
  const tPoll1 = timers.active().find(t => t.ms === 2_500);
  expect(tPoll1).toBeDefined();
  expect(timers.active().find(t => t.ms === 8_000)).toBeDefined();

  // Two follow-ups settle to Status unknown and back off to 30s.
  clock += 2_500;
  tPoll1!.run();
  await settle();
  expect(topicPolls["t-bo-1"]).toBe(2);
  expect(row1.all().find(n => n.classList.contains("chat-ci-outcome"))?.textContent).toBe("Checking…");
  const tPoll2 = timers.active().find(t => t.ms === 2_500)!;
  clock += 2_500;
  tPoll2.run();
  await settle();
  expect(topicPolls["t-bo-1"]).toBe(3);
  expect(row1.all().find(n => n.classList.contains("chat-ci-outcome"))?.textContent).toBe("Status unknown");
  expect(heading1.text()).toContain("Checks 1 unknown");
  expect(timers.active().some(t => t.ms === 2_500)).toBe(false);

  // Switch to second topic: hold read in flight across 8s deadline, preserving focus on row2.
  clock = now;
  timers.scheduled.length = 0;
  root.all().find(n => n.tagName === "button" && n.text().includes("Browser Owner Deadline"))!.click();
  await settle();
  expect(topicPolls["t-bo-2"]).toBe(1);
  const topicChat2 = root.all().find(n => n.className === "topic-chat")!;
  const row2 = topicChat2.all().find(n => n.classList.contains("chat-ci-row"))!;
  expect(row2.all().find(n => n.classList.contains("chat-ci-outcome"))?.textContent).toBe("Checking…");
  row2.focus();
  const insertedBefore = row2.inserted;
  expect(doc.activeElement).toBe(row2);

  clock += 2_500;
  timers.active().find(t => t.ms === 2_500)!.run();
  await Promise.resolve();
  expect(topicPolls["t-bo-2"]).toBe(2);
  expect(heldTopicRead).not.toBeNull();

  const tDeadline2 = timers.active().find(t => t.ms === 8_000)!;
  clock = now + 8_000;
  tDeadline2.run();
  await settle();
  expect(topicPolls["t-bo-2"]).toBe(2);
  expect(doc.activeElement).toBe(row2);
  expect(row2.isConnected).toBe(true);
  expect(row2.inserted).toBe(insertedBefore);
  expect(row2.all().find(n => n.classList.contains("chat-ci-outcome"))?.textContent).toBe("Status unknown");

  // 2) Shared guest (guest: true, ownerScope: undefined) in TopicChat: Status unknown immediately, no 2.5s/8s timers.
  pageMod.closeInteraction();
  timers.scheduled.length = 0;
  clock = now;
  const { root: guestRoot } = await mountChatWithCiChecks(
   () => JSON.stringify({ after: "i-sg", session_id: "s-i-sg", entries: [] }),
   {
    target: { paneID: "p-t-sg" },
    view: {
     guest: true,
     topicSessions: [{ topicID: "t-sg-1", title: "Shared Guest Topic", createdMs: now - 60_000 }],
    },
    answers: {
     "Desk.State": () => ({ phase: "connected", guest: { features: { gram: false } } }),
     "Desk.TopicsAvailable": () => true,
     "Desk.TopicsFollowInbox": () => undefined,
     "Desk.TopicsRefresh": () => undefined,
     "Desk.TopicTranscript": () => JSON.stringify({ after: "t-sg-1", session_id: "ts-sg", entries: [], ci_checks: [topicCheckA] }),
    },
   },
  );
  guestRoot.all().find(n => n.tagName === "button" && n.text().includes("Topics"))!.click();
  await settle();
  guestRoot.all().find(n => n.tagName === "button" && n.text().includes("Shared Guest Topic"))!.click();
  await settle();
  const guestTopicChat = guestRoot.all().find(n => n.className === "topic-chat")!;
  expect(guestTopicChat.all().find(n => n.classList.contains("chat-ci-outcome"))?.textContent).toBe("Status unknown");
  expect(timers.active().some(t => t.ms === 2_500)).toBe(false);
  expect(timers.active().some(t => t.ms === 8_000)).toBe(false);
  expect(timers.active().some(t => t.ms === 30_000)).toBe(true);
 } finally {
  pageMod.closeInteraction();
  timers.restore();
  Date.now = realDateNow;
 }
});

test("a GitHub link the browser cannot open says why in the checks window", async () => {
 const check: TranscriptCiCheck = {
  id: "pr:jerryfane/herdr#921",
  kind: "pull_request",
  repo: "jerryfane/herdr",
  pull_request: 921,
  title: "Say why a link stays shut",
  branch: "fix/ci-link",
  head_sha: "abcdef1234567890",
  pr_state: "open",
  status: "passed",
  passed: 1,
  failed: 0,
  running: 0,
  skipped: 0,
  total: 1,
  updated_ms: 1_700_000_000_000,
  url: "https://github.com/jerryfane/herdr/pull/921",
  jobs: [{ name: "lint", status: "passed", started_ms: 1_699_999_900_000, completed_ms: 1_700_000_000_000, url: "https://github.com/jerryfane/herdr/actions/runs/1/job/2" }],
 };
 let currentChecks: TranscriptCiCheck[] = [check];
 let opens = false, polls = 0;
 try {
  const { root } = await mountChatWithCiChecks(() => JSON.stringify({ after: `l${++polls}`, session_id: "s1", entries: [], ci_checks: currentChecks }), {
   answers: { "Desk.OpenExternalURL": () => { if (!opens) throw new Error("no browser found"); } },
  });
  const card = root.all().find(n => n.classList.contains("chat-ci"))!;
  card.all().find(n => n.classList.contains("chat-subagents-finished"))!.click();
  card.all().find(n => n.classList.contains("chat-ci-row"))!.click();
  await settle();
  const sheet = ciSheet()!;
  // The check's own notice, then why a link did not open.
  const notice = sheet.all().filter(n => n.classList.contains("ci-sheet-notice"))[1]!;
  const link = (name: string) => sheet.all().find(n => n.tagName === "a" && n.classList.contains(name))!;
  expect(notice.hidden).toBe(true);

  for (const name of ["ci-sheet-link", "ci-job-row"]) {
   opens = false;
   link(name).click();
   await settle();
   expect({ name, hidden: notice.hidden, text: notice.text() }).toEqual({ name, hidden: false, text: "no browser found" });

   // The next poll redraws the window and keeps the reason.
   currentChecks = [{ ...check, passed: currentChecks[0]!.passed! + 1, total: 9 }];
   root.all().find(n => n.tagName === "button" && n.getAttribute("aria-label") === "Refresh")!.click();
   await settle();
   expect(notice.text()).toBe("no browser found");

   opens = true;
   link(name).click();
   await settle();
   expect(notice.hidden).toBe(true);
  }
  sheet.close();
 } finally {
  pageMod.closeInteraction();
 }
});

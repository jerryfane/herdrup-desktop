import { afterAll, beforeAll, beforeEach, expect, mock, test } from "bun:test";
import { Terminal } from "@xterm/xterm";
import { FakeDocument, FakeElement } from "./fakeDom";
import { importPage } from "./importPage";
import type { AgentTarget, BoardUpdate } from "../src/mygo";
import type * as Interaction from "../src/interaction";
import * as chatMarkdown from "../src/chatMarkdown";
import { CHAT_POLL_IDLE_MS, CHAT_POLL_OWNER_ACTIVE_MS, CHAT_POLL_OWNER_IDLE_MS, CHAT_POLL_OWNER_MS, chatPollDelay } from "../src/chatPoll";
import { CHAT_MEMORY_AGENTS, forgetChats, recallChat, rememberChat } from "../src/chatMemory";
import type { TranscriptPage } from "../src/interactionModel";

mock.module("../src/chatMarkdown", () => ({
 ...chatMarkdown,
 markdown: (text: string) => {
  const body = document.createElement("div");
  body.className = "chat-markdown";
  body.textContent = text;
  return body;
 },
}));

type Answer = (...args: unknown[]) => unknown;

const doc = new FakeDocument();
const G = globalThis as Record<string, unknown>;
const saved: Record<string, unknown> = {};
const stored = new Map<string, string>();
const listeners = new Map<string, Set<(payload: unknown) => void>>();
let calls: { method: string; args: unknown[] }[] = [];
let answers: Record<string, Answer> = {};
let scheduledTimers: { run: () => void; ms: number }[] = [];
let symbolGate: { hold: boolean; pending: Array<{ name: string; resolve: () => void }> } = { hold: false, pending: [] };
let page: typeof Interaction;

async function settle() {
 for (let i = 0; i < 40; i++) await new Promise<void>(resolve => setImmediate(resolve));
}

const target = { machineID: "m1", session: "", paneID: "p1" } as unknown as AgentTarget;
function makePage(over: Record<string, unknown> = {}) {
 return JSON.stringify({ after: "a1", session_id: "s1", entries: [], ...over });
}
function boardFor(group: string, label: string, opts: { since?: number; activity?: string } = {}): BoardUpdate {
 return {
  machineID: "m1",
  session: "",
  listedAt: "now",
  board: {
   sections: [
    {
     key: group,
     label,
     rows: [
      {
       id: "p1",
       title: "herdr-app",
       agent: "omp",
       status: label,
       badge: group === "working" ? "working" : "none",
       preview: opts.activity ?? "",
       initial: "H",
       tint: 0,
       match: ["herdr-app"],
       name: "herdr-app",
       starred: false,
       avatar: { style: "default" },
       statusSinceUnixMs: opts.since,
       activity: opts.activity ?? "",
      },
     ],
    },
   ],
   archived: [],
   total: 1,
  },
 } as unknown as BoardUpdate;
}

beforeAll(async () => {
 const realSetTimeout = setTimeout;
 const globals: Record<string, unknown> = {
  document: doc,
  HTMLElement: FakeElement,
  HTMLButtonElement: class {},
  HTMLDetailsElement: class {},
  HTMLInputElement: class {},
  Node: FakeElement,
  window: Object.assign(doc.defaultView, {
   setTimeout: (run: () => void, ms = 0) => {
    if (ms >= 1_000) {
     scheduledTimers.push({ run, ms });
     return scheduledTimers.length;
    }
    return realSetTimeout(run, ms);
   },
   clearTimeout,
   setInterval: () => 0,
   clearInterval: () => {},
   devicePixelRatio: 1,
  }),
  devicePixelRatio: 1,
  localStorage: {
   getItem: (k: string) => stored.get(k) ?? null,
   setItem: (k: string, v: string) => { stored.set(k, String(v)); },
   removeItem: (k: string) => { stored.delete(k); },
  },
  getComputedStyle: () => ({ getPropertyValue: () => "" }),
  CSS: { escape: (text: string) => text },
  matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
  requestAnimationFrame: (run: () => void) => setImmediate(run),
  cancelAnimationFrame: clearImmediate,
  innerWidth: 1000,
  innerHeight: 800,
  ResizeObserver: class {
   observe() {}
   unobserve() {}
   disconnect() {}
  },
  mygo: {
   on: (name: string, l: (payload: unknown) => void) => {
    if (!listeners.has(name)) listeners.set(name, new Set());
    listeners.get(name)!.add(l);
    return () => listeners.get(name)!.delete(l);
   },
   once: () => () => {},
   call: (method: string, ...args: unknown[]) => {
    calls.push({ method, args });
    const answer = answers[method];
    return answer ? Promise.resolve().then(() => answer(...args)) : new Promise(() => {});
   },
  },
 };
 for (const [k, v] of Object.entries(globals)) { saved[k] = G[k]; G[k] = v; }
 page = await importPage(() => import("../src/interaction"));
 const detail = doc.createElement("div");
 doc.body.append(detail);
 page.initInteraction(
  detail as unknown as HTMLElement,
  async (name: string) => {
   if (symbolGate.hold) {
    await new Promise<void>(resolve => { symbolGate.pending.push({ name, resolve }); });
   }
   return doc.createElement("span") as unknown as HTMLElement;
  },
  () => {},
 );
});

afterAll(() => {
 page.closeInteraction();
 for (const [k, v] of Object.entries(saved)) G[k] = v;
});

beforeEach(() => {
 page.closeInteraction();
 forgetChats();
 calls = [];
 stored.clear();
 scheduledTimers = [];
 symbolGate = { hold: false, pending: [] };
 doc.visibilityState = "visible";
});

function setupOwnerAnswers(transcript: string | ((...args: unknown[]) => string | Promise<string>) = makePage(), viewOver: Record<string, unknown> = {}) {
 stored.set("chat.ompOpensIn", "chat");
 answers = {
  "Desk.OpenAgentView": (_target: unknown, token: unknown) => ({
   token, paneID: "p1", name: "herdr-app", harness: "omp", heading: "herdr-app",
   group: "idle", status: "idle", guest: false, guestGram: false, plainTerminal: false,
   askForm: false, topicSessions: [], ...viewOver,
  }),
  "Desk.TopicsAvailable": () => true,
  "Desk.TopicsFollowInbox": () => undefined,
  "Desk.TopicsFollow": () => undefined,
  "Desk.TopicsRefresh": () => undefined,
  "Desk.PaneMuted": () => false,
  "Desk.ChatTranscript": typeof transcript === "function" ? transcript : () => transcript,
  "Desk.SavedPrompts": () => [],
  "Desk.CloseAgentView": () => undefined,
 };
}

test("RED/GREEN #1: idle owner ChatView backs off to 20-30s and wakes immediately on board status change", async () => {
 // Pure model check: idle owner no longer polls at 1.5s.
 const idleDelay = chatPollDelay({ guest: false, working: false, sendPending: false, followUntil: 0, now: 0 });
 expect(idleDelay).toBeGreaterThanOrEqual(20_000);
 expect(idleDelay).toBeLessThanOrEqual(CHAT_POLL_IDLE_MS);

 // Integration check on Detail: idle owner schedules slow poll, then wakes immediately on board change.
 let reads = 0;
 setupOwnerAnswers(() => {
  reads++;
  return makePage({ after: `a${reads}` });
 });
 await page.selectInteraction(target);
 await settle();
 expect(reads).toBe(1);
 const idlePollTimers = scheduledTimers.filter(t => t.ms >= 1_500);
 expect(idlePollTimers.at(-1)?.ms).toBeGreaterThanOrEqual(20_000);

 // Board reports agent transitioned to working -> immediate transcript refresh without waiting for 30s timer!
 scheduledTimers = [];
 page.interactionBoard(boardFor("working", "working", { since: Date.now() }));
 await settle();
 expect(reads).toBe(2);
 // While working, the next scheduled poll is fast (1.5s).
 expect(scheduledTimers.at(-1)?.ms).toBe(CHAT_POLL_OWNER_MS);
});

test("RED/GREEN #2: opening OMP ChatView triggers only one topics read (no duplicate TopicsRefresh)", async () => {
 setupOwnerAnswers();
 await page.selectInteraction(target);
 await settle();

 const followInbox = calls.filter(c => c.method === "Desk.TopicsFollowInbox" && c.args[1] === true);
 const refresh = calls.filter(c => c.method === "Desk.TopicsRefresh");
 expect(followInbox).toHaveLength(1);
 expect(refresh).toHaveLength(0);
});

test("RED/GREEN #3: renderPlan reuses existing DOM node when plan items and session are unchanged", async () => {
 let reads = 0;
 const plan = [
  { text: "Audit polling", status: "completed", done: true },
  { text: "Optimize DOM", status: "in_progress" },
 ];
 setupOwnerAnswers(() => {
  reads++;
  return makePage({ after: `a${reads}`, session_id: "s-plan", plan });
 });
 await page.selectInteraction(target);
 await settle();

 const cardBefore = doc.body.all().find(n => n.className.includes("chat-plan"))!;
 expect(cardBefore).toBeDefined();
 const insertedBefore = cardBefore.inserted;

 // Trigger another poll with identical plan data.
 const nextTimer = scheduledTimers.at(-1);
 expect(nextTimer).toBeDefined();
 nextTimer!.run();
 await settle();
 expect(reads).toBe(2);

 const cardAfter = doc.body.all().find(n => n.className.includes("chat-plan"))!;
 expect(cardAfter).toBe(cardBefore);
 expect(cardAfter.inserted).toBe(insertedBefore);
});

test("RED/GREEN #4: chat cache remembers 64 agents and persists across restart", async () => {
 expect(CHAT_MEMORY_AGENTS).toBeGreaterThanOrEqual(64);
 const samplePage = (after: string): TranscriptPage => ({ after, session_id: "s", entries: [] });
 for (let i = 0; i < 20; i++) {
  rememberChat(`agent-${i}`, { page: samplePage(`c${i}`), entries: [{ kind: "user", id: `u${i}`, ts_ms: i, text: "hi" }], oldestCursor: undefined });
 }
 expect(recallChat("agent-0")?.page.after).toBe("c0");

 // Simulate cold restart by importing a fresh chatMemory module against the same localStorage.
 const fresh = await import(`../src/chatMemory.ts?fresh=${Date.now()}`) as typeof import("../src/chatMemory");
 expect(fresh.recallChat("agent-0")?.page.after).toBe("c0");
 expect(fresh.recallChat("agent-19")?.page.after).toBe("c19");
});

test("idle owner with active CI check or pending review polls at 7.5s, then drops to 30s when finished", async () => {
 let ciStatus = "running";
 setupOwnerAnswers(() => makePage({
  after: `ci-${ciStatus}`,
  ci_checks: [{ id: "pr:o/r#1", repo: "o/r", pull_request: 1, status: ciStatus, running: ciStatus === "running" ? 1 : 0, passed: 1, total: 2 }],
 }));
 await page.selectInteraction(target);
 await settle();
 expect(scheduledTimers.at(-1)?.ms).toBe(CHAT_POLL_OWNER_ACTIVE_MS);

 ciStatus = "passed";
 const timer = scheduledTimers.at(-1)!;
 scheduledTimers = [];
 timer.run();
 await settle();
 expect(scheduledTimers.at(-1)?.ms).toBe(CHAT_POLL_OWNER_IDLE_MS);
});

test("visibilitychange slows active poll while hidden and wakes immediately when visible again", async () => {
 let reads = 0;
 setupOwnerAnswers(() => {
  reads++;
  return makePage({ after: `v${reads}`, working: { intent: "building" } });
 });
 await page.selectInteraction(target);
 await settle();
 expect(reads).toBe(1);
 expect(scheduledTimers.at(-1)?.ms).toBe(CHAT_POLL_OWNER_MS);

 // Going hidden reschedules the fast timer to the 30s idle backstop.
 scheduledTimers = [];
 doc.visibilityState = "hidden";
 doc.dispatchEvent(new Event("visibilitychange"));
 await settle();
 expect(scheduledTimers.at(-1)?.ms).toBe(CHAT_POLL_OWNER_IDLE_MS);
 expect(reads).toBe(1);

 // Returning to visible wakes immediately without waiting for the 30s timer.
 scheduledTimers = [];
 doc.visibilityState = "visible";
 doc.dispatchEvent(new Event("visibilitychange"));
 await settle();
 expect(reads).toBe(2);
});

test("board status change arriving mid-poll triggers one immediate follow-up read when in-flight read settles", async () => {
 let reads = 0;
 let releaseFirst!: (v: string) => void;
 setupOwnerAnswers(() => {
  reads++;
  if (reads === 1) return new Promise<string>(r => { releaseFirst = r; });
  return makePage({ after: "a2", entries: [{ kind: "reply", id: "r2", ts_ms: 2, text: "Done!" }] });
 });
 await page.selectInteraction(target);
 await settle();
 expect(reads).toBe(1);

 // Board event arrives while read #1 is still in flight.
 page.interactionBoard(boardFor("working", "working", { since: Date.now() }));
 expect(reads).toBe(1);

 // Once read #1 lands, read #2 fires immediately instead of sleeping.
 releaseFirst(makePage({ after: "a1" }));
 await settle();
 expect(reads).toBe(2);
});

test("opening OMP in Terminal mode still calls Desk.TopicsRefresh once", async () => {
 const terminalTarget = { machineID: "m1", session: "", paneID: "p-terminal-mode" } as unknown as AgentTarget;
 setupOwnerAnswers(makePage(), { paneID: "p-terminal-mode" });
 stored.set("chat.ompOpensIn", "terminal");
 for (const method of ["StartTerminal", "StopTerminal", "ResizeTerminal"]) answers[`Desk.${method}`] = () => undefined;
 answers["Desk.TerminalHistory"] = () => JSON.stringify({ lines: [], before: "" });
 const realOpen = Terminal.prototype.open;
 Terminal.prototype.open = function (parent: HTMLElement) {
  const screen = doc.createElement("div");
  screen.className = "xterm-screen";
  (parent as unknown as FakeElement).append(screen);
  Object.defineProperty(this, "element", { value: parent, configurable: true });
 };
 try {
  await page.selectInteraction(terminalTarget);
  await settle();
 } finally {
  Terminal.prototype.open = realOpen;
 }

 expect(calls.filter(c => c.method === "Desk.TopicsFollowInbox" && c.args[1] === true)).toHaveLength(0);
 expect(calls.filter(c => c.method === "Desk.TopicsRefresh")).toHaveLength(1);
});

test("Detail.open fetches toolbar symbols concurrently via Promise.all instead of sequentially", async () => {
 setupOwnerAnswers();
 symbolGate = { hold: true, pending: [] };
 const openPromise = page.selectInteraction(target);
 await settle();

 // All 6 core toolbar symbols must be in flight simultaneously before any resolves!
 expect(symbolGate.pending.length).toBeGreaterThanOrEqual(6);
 const requested = new Set(symbolGate.pending.map(p => p.name));
 expect(requested.has("paperclip")).toBe(true);
 expect(requested.has("chevron.left")).toBe(true);
 expect(requested.has("arrow.clockwise")).toBe(true);
 expect(requested.has("magnifyingglass")).toBe(true);
 expect(requested.has("chevron.up")).toBe(true);
 expect(requested.has("chevron.down")).toBe(true);

 for (const p of symbolGate.pending) p.resolve();
 symbolGate.hold = false;
 await openPromise;
 await settle();
});

test("renderPlan rebuilds cleanly when plan items change and preserves expanded state", async () => {
 let plan = [
  { text: "Step 1", status: "in_progress" },
  { text: "Step 2", status: "pending" },
  { text: "Step 3", status: "pending" },
  { text: "Step 4", status: "pending" },
  { text: "Step 5", status: "pending" },
 ];
 let seq = 0;
 setupOwnerAnswers(() => makePage({ after: `p${++seq}`, session_id: "s-plan-2", plan }));
 await page.selectInteraction(target);
 await settle();

 const card1 = doc.body.all().find(n => n.className.includes("chat-plan"))!;
 expect(card1.dataset.open).toBe("false");
 // Expand the plan card.
 card1.all().find(n => n.className === "chat-plan-heading")!.click();
 expect(card1.dataset.open).toBe("true");

 // Mutate plan -> card rebuilds with updated progress while preserving open="true".
 plan = [
  { text: "Step 1", status: "completed", done: true },
  { text: "Step 2", status: "in_progress" },
  { text: "Step 3", status: "pending" },
  { text: "Step 4", status: "pending" },
  { text: "Step 5", status: "pending" },
 ];
 scheduledTimers.at(-1)!.run();
 await settle();

 const card2 = doc.body.all().find(n => n.className.includes("chat-plan"))!;
 expect(card2).not.toBe(card1);
 expect(card2.dataset.open).toBe("true");
 expect(card2.dataset.percent).toBe("20");
});

test("opening a cached agent paints immediately without waiting for Desk.ChatTranscript and refreshes incrementally", async () => {
 rememberChat(
  JSON.stringify(target),
  {
   page: { after: "cached-after", session_id: "s-cached", entries: [] },
   entries: [{ kind: "reply", id: "r-cached", ts_ms: 100, text: "Instant cached reply" }],
   oldestCursor: "b0",
  },
  "owner",
 );
 let seenAfter: unknown = null;
 let releaseNetwork!: (v: string) => void;
 setupOwnerAnswers((_token: unknown, after: unknown) => {
  seenAfter = after;
  return new Promise<string>(r => { releaseNetwork = r; });
 });

 await page.selectInteraction(target);
 await settle();

 // Even while Desk.ChatTranscript has not resolved yet, cached text is already painted with no skeleton!
 expect(doc.body.text()).toContain("Instant cached reply");
 expect(doc.body.all().some(n => n.className.includes("sk-region"))).toBe(false);
 expect(seenAfter).toBe("cached-after");

 releaseNetwork(makePage({ after: "fresh-after", session_id: "s-cached", entries: [{ kind: "reply", id: "r-new", ts_ms: 200, text: "Fresh follow-up" }] }));
 await settle();
 expect(doc.body.text()).toContain("Fresh follow-up");
});

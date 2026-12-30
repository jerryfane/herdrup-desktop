import { afterAll, beforeAll, beforeEach, expect, mock, test } from "bun:test";
import { Terminal } from "@xterm/xterm";
import { FakeDocument, FakeElement } from "./fakeDom";
import { openStatus } from "./openStatus";
import { importPage } from "./importPage";
import type { AgentTarget, BoardUpdate } from "../src/mygo";
import type * as Interaction from "../src/interaction";
import * as chatMarkdown from "../src/chatMarkdown";
import { CHAT_POLL_IDLE_MS, CHAT_POLL_OWNER_ACTIVE_MS, CHAT_POLL_OWNER_IDLE_MS, CHAT_POLL_OWNER_MS, selectChatPollDelay } from "../src/chatPoll";
import {
 CHAT_MEMORY_AGENTS,
 ChatMemory,
 beginAccountSignOutChatClear,
 beginChatWrite,
 commitChatWrite,
 forgetChats,
 observeAccountChatState,
 recallChat,
} from "../src/chatMemory";
import { machineWrites } from "../src/pairing";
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
   get length() { return stored.size; },
   key: (index: number) => [...stored.keys()][index] ?? null,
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
   callWith(method: string, args: unknown[]) { return this.call(method, ...args); },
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
 const idleDelay = selectChatPollDelay({ guest: false, working: false, sendPending: false, followUntil: 0, now: 0 });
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

test("RED/GREEN #4: chat cache remembers 64 agents in RAM without persisting private transcripts to localStorage", () => {
 expect(CHAT_MEMORY_AGENTS).toBeGreaterThanOrEqual(64);
 const samplePage = (after: string): TranscriptPage => ({ after, session_id: "s", entries: [] });
 for (let i = 0; i < CHAT_MEMORY_AGENTS; i++) {
  const t = { machineID: "m1", session: "", paneID: `agent-${i}` };
  commitChatWrite(beginChatWrite("owner", t), { page: samplePage(`c${i}`), entries: [{ kind: "user", id: `u${i}`, ts_ms: i, text: "hi" }], oldestCursor: undefined });
 }
 expect(recallChat("owner", { machineID: "m1", session: "", paneID: "agent-0" })?.page.after).toBe("c0");
 expect(recallChat("owner", { machineID: "m1", session: "", paneID: "agent-63" })?.page.after).toBe("c63");

 // Private transcripts are RAM-only: nothing is written to localStorage and a fresh instance starts empty.
 expect([...stored.keys()].some(k => k.startsWith("herdrup.chatCache.") || k.startsWith("herdrup.chatMemory."))).toBe(false);
 const fresh = new ChatMemory();
 expect(fresh.recall("owner", { machineID: "m1", session: "", paneID: "agent-0" })).toBeUndefined();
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

test("the to-do follows the agent from topic to topic, and keeps what the reader opened", async () => {
 let plan = [
  { text: "Step 1", status: "in_progress", phase: "One" },
  { text: "Step 2", status: "pending", phase: "Two" },
  { text: "Step 3", status: "pending", phase: "Two" },
  { text: "Step 4", status: "pending", phase: "Three" },
 ];
 let seq = 0;
 setupOwnerAnswers(() => makePage({ after: `p${++seq}`, session_id: "s-plan-2", plan }));
 await page.selectInteraction(target);
 await settle();

 openStatus(doc.body);
 const card = () => doc.body.all().find(n => n.className.includes("chat-plan"))!;
 const headings = () => card().all().filter(n => n.className === "chat-plan-heading");
 const shown = () => [headings().map(n => n.text()), card().all().filter(n => n.className === "chat-plan-text").map(n => n.text())];
 expect(shown()).toEqual([["One1 left", "Two2 left", "Three1 left"], ["Step 1"]]);
 // The reader opens the last topic himself.
 headings()[2]!.click();
 expect(shown()[1]).toEqual(["Step 1", "Step 4"]);

 // He stands on it with the keyboard while the agent goes on.
 headings()[2]!.focus();
 plan = plan.map((item, i) => i === 0 ? { ...item, status: "completed" } : i === 1 ? { ...item, status: "in_progress" } : item);
 scheduledTimers.at(-1)!.run();
 await settle();
 expect(shown()).toEqual([["Two2 left", "Three1 left"], ["Step 2", "Step 3", "Step 4"]]);
 expect(doc.activeElement).toBe(headings()[1]);
 expect(card().text()).toContain("1 finished topic");

 // A press elsewhere does not play again how far a topic came.
 const bars = () => card().all().filter(n => n.className === "chat-plan-progress-fill").map(n => n.style.width);
 plan = plan.map((item, i) => i === 1 ? { ...item, status: "completed" } : i === 2 ? { ...item, status: "in_progress" } : item);
 scheduledTimers.at(-1)!.run();
 await settle();
 expect(bars()).toEqual(["50%", "0%"]);
 headings()[1]!.click();
 expect(bars()).toEqual(["50%", "0%"]);

 // The topic he stands on finishes: the keyboard goes to the line that holds it now.
 headings()[0]!.focus();
 plan = plan.map((item, i) => i === 2 ? { ...item, status: "completed" } : item);
 scheduledTimers.at(-1)!.run();
 await settle();
 expect(doc.activeElement?.text()).toBe("2 finished topics");

 // It gets another task: its bar shrinks from full, not from where it stood before it finished.
 plan = [...plan.slice(0, 3), { phase: plan[2]!.phase, text: "One more", status: "pending" }, ...plan.slice(3)];
 const frame = globalThis.requestAnimationFrame, frames: FrameRequestCallback[] = [];
 globalThis.requestAnimationFrame = run => frames.push(run);
 scheduledTimers.at(-1)!.run();
 await settle();
 globalThis.requestAnimationFrame = frame;
 expect(bars()[0]).toBe("100%");
 for (const run of frames) run(0);
 expect(bars()[0]).toBe("67%");

 // The agent goes on elsewhere and the topic folds: from its "done" line the keyboard goes to the topic.
 card().all().find(n => n.text() === "2 done")!.focus();
 plan = plan.map(item => item.text === "Step 4" ? { ...item, status: "in_progress" } : item);
 scheduledTimers.at(-1)!.run();
 await settle();
 expect(doc.activeElement).toBe(headings()[0]);
 expect(headings()[0]!.text()).toBe("Two1 left");
});

test("opening a cached agent paints immediately without waiting for Desk.ChatTranscript and refreshes incrementally", async () => {
 commitChatWrite(
  beginChatWrite("owner", target),
  {
   page: { after: "cached-after", session_id: "s-cached", entries: [] },
   entries: [{ kind: "reply", id: "r-cached", ts_ms: 100, text: "Instant cached reply" }],
   oldestCursor: "b0",
  },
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

test("P1 #2: sign-out / forgetChats while Detail stays alive behind Settings prevents in-flight and subsequent polls from restoring cached history", async () => {
 let pollCount = 0;
 let releaseSecond!: (v: string) => void;
 setupOwnerAnswers(() => {
  pollCount++;
  if (pollCount === 1) {
   return makePage({ after: "a1", entries: [{ kind: "reply", id: "r1", ts_ms: 1, text: "PRIVATE_BEFORE_SIGNOUT" }] });
  }
  if (pollCount === 2) {
   return new Promise<string>(r => { releaseSecond = r; });
  }
  return makePage({ after: `a${pollCount}`, entries: [{ kind: "reply", id: `r${pollCount}`, ts_ms: pollCount, text: "SUBSEQUENT_POLL_TEXT" }] });
 });

 await page.selectInteraction(target);
 await settle();
 expect(pollCount).toBe(1);
 expect(recallChat("owner", target)?.entries[0]?.text).toBe("PRIVATE_BEFORE_SIGNOUT");
 expect([...stored.values()].some(v => v.includes("PRIVATE_BEFORE_SIGNOUT"))).toBe(false);

 // Start poll #2 (in-flight) while Detail is hidden behind Settings.
 const pollTimer = scheduledTimers.at(-1)!;
 scheduledTimers = [];
 pollTimer.run();
 await settle();
 expect(pollCount).toBe(2);

 page.showInteraction(false);
 // Sign-out clears chats while Detail remains mounted behind Settings.
 forgetChats();
 expect(recallChat("owner", target)).toBeUndefined();

 // The in-flight poll lands AFTER sign-out: it must NOT write private transcript back to RAM or localStorage.
 releaseSecond(makePage({ after: "a2", entries: [{ kind: "reply", id: "r2", ts_ms: 2, text: "IN_FLIGHT_AFTER_SIGNOUT" }] }));
 await settle();
 expect([...stored.values()].some(v => v.includes("PRIVATE_BEFORE_SIGNOUT") || v.includes("IN_FLIGHT_AFTER_SIGNOUT"))).toBe(false);
 expect(recallChat("owner", target)).toBeUndefined();

 // Even a subsequent poll on that retained pre-sign-out view must NOT restore private history.
 page.showInteraction(true);
 await settle();
 expect(pollCount).toBe(3);
 expect([...stored.values()].some(v => v.includes("PRIVATE_BEFORE_SIGNOUT") || v.includes("SUBSEQUENT_POLL_TEXT"))).toBe(false);
 expect(recallChat("owner", target)).toBeUndefined();

 // Opening a fresh Detail view after sign-out captures a fresh write token and caches in RAM normally again.
 page.closeInteraction();
 await page.selectInteraction(target);
 await settle();
 expect(recallChat("owner", target)?.entries[0]?.text).toBe("SUBSEQUENT_POLL_TEXT");
 expect([...stored.values()].some(v => v.includes("SUBSEQUENT_POLL_TEXT"))).toBe(false);
});

test("P1 #3a: removing an inactive saved machine purges its cached transcript and legacy storage without disconnecting the active machine", async () => {
 const activeTarget = { machineID: "user@active:22", session: "", paneID: "p1" };
 const inactiveTarget = { machineID: "user@inactive:22", session: "", paneID: "p2" };
 stored.set("herdrup.chatCache.v1:owner:item:legacy", JSON.stringify({ entries: [{ text: "LEGACY_INACTIVE_DISK" }] }));
 commitChatWrite(beginChatWrite("owner", activeTarget), { page: { after: "a1", session_id: "s1", entries: [] }, entries: [{ kind: "reply", id: "r1", ts_ms: 1, text: "ACTIVE_SECRET" }], oldestCursor: undefined });
 commitChatWrite(beginChatWrite("owner", inactiveTarget), { page: { after: "a2", session_id: "s2", entries: [] }, entries: [{ kind: "reply", id: "r2", ts_ms: 2, text: "INACTIVE_SECRET" }], oldestCursor: undefined });

 const writes = machineWrites(() => {}, {
  editMachine: async () => {},
  editPairedMachine: async () => true,
  removeMachine: async () => {}, // inactive machine removal does NOT publish idle
  removePairedMachine: async () => true,
 });
 await writes.remove("user@inactive:22");

 expect(recallChat("owner", inactiveTarget)).toBeUndefined();
 expect([...stored.values()].some(v => v.includes("INACTIVE_SECRET") || v.includes("LEGACY_INACTIVE_DISK"))).toBe(false);
 expect(recallChat("owner", activeTarget)?.entries[0]?.text).toBe("ACTIVE_SECRET");
});

test("P1 #4: board wakeup while a topic covers the Inbox refreshes the Inbox immediately upon returning to Inbox", async () => {
 let inboxReads = 0;
 let topicReads = 0;
 const topicInfo = { topic_id: "t1", title: "Topic 1", state: "idle", created_unix_ms: 1, last_activity_unix_ms: 2, turns: 1, queued: 0 };
 setupOwnerAnswers(
  () => {
   inboxReads++;
   return makePage({ after: `inbox-${inboxReads}`, entries: [{ kind: "reply", id: `ir${inboxReads}`, ts_ms: inboxReads, text: `Inbox ${inboxReads}` }] });
  },
  { topicSessions: [{ topicID: "t1", title: "Topic 1", createdMs: 1 }] },
 );
 stored.set("chat.ompOpensIn", "topics");
 answers["Desk.TopicTranscript"] = () => {
  topicReads++;
  return makePage({ after: `topic-${topicReads}` });
 };

 await page.selectInteraction(target);
 await settle();
 expect(inboxReads).toBe(1);

 const token = String(calls.find(c => c.method === "Desk.OpenAgentView")!.args[1]);
 for (const l of listeners.get("topics:changed") ?? []) {
  l({ token, loaded: true, offered: true, topics: [topicInfo], suggestions: [], suggestionsServed: false });
 }
 await settle();

 // Open topic t1 so it covers the Inbox.
 const topicRow = doc.body.all().find(n => n.tagName === "button" && n.text().includes("Topic 1"));
 expect(topicRow).toBeDefined();
 topicRow!.click();
 await settle();
 const topicReadsBeforeWake = topicReads;

 // Board reports a new agent turn while the topic covers the Inbox.
 page.interactionBoard(boardFor("working", "working", { since: Date.now(), activity: "New inbox turn" }));
 await settle();
 expect(topicReads).toBeGreaterThan(topicReadsBeforeWake);
 expect(inboxReads).toBe(1); // Inbox stayed covered and did not poll while covered

 // Return to Inbox: must refresh immediately instead of waiting for the 30s idle timer!
 const inboxBtn = doc.body.all().find(n => n.tagName === "button" && n.className.includes("topics-inbox"));
 expect(inboxBtn).toBeDefined();
 inboxBtn!.click();
 await settle();
 expect(inboxReads).toBe(2);
});

test("R2 P2 #2: Detail opened while account sign-out is in flight cannot refill cache after sign-out completes", async () => {
 let reads = 0;
 let releaseHeldTranscript!: (v: string) => void;
 setupOwnerAnswers(() => {
  reads++;
  if (reads === 1) return new Promise<string>(resolve => { releaseHeldTranscript = resolve; });
  return makePage({ after: `post-${reads}`, entries: [{ kind: "reply", id: `r${reads}`, ts_ms: reads, text: "POST_SIGNOUT_FRESH" }] });
 });

 // Ensure signed-in state before starting sign-out.
 observeAccountChatState(true);
 const finishSignOut = beginAccountSignOutChatClear(true);
 try {
  // Open Detail WHILE sign-out is still in flight; its Desk.ChatTranscript stays held.
  await page.selectInteraction(target);
  await settle();
  expect(reads).toBe(1);

  // Sign-out completes: accountChanged(false) fires and the sign-out request settles.
  for (const l of listeners.get("account:changed") ?? []) l({ signedIn: false, persistent: true });
  finishSignOut(false);

  // Now the held transcript read from during sign-out resolves: MUST NOT refill RAM cache!
  releaseHeldTranscript(makePage({ after: "held", entries: [{ kind: "reply", id: "r-held", ts_ms: 1, text: "LEAKED_DURING_SIGNOUT" }] }));
  await settle();
  expect(recallChat("owner", target)).toBeUndefined();

  // Opening a fresh Detail view AFTER sign-out completes caches normally.
  page.closeInteraction();
  await page.selectInteraction(target);
  await settle();
  expect(recallChat("owner", target)?.entries[0]?.text).toBe("POST_SIGNOUT_FRESH");
 } finally {
  finishSignOut(false);
 }
});

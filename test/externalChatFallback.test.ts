// Claude Code and Codex Chat view behavior: opening in Chat when the server advertises
// transcript_claude / transcript_codex, falling back cleanly to Terminal without an error card
// when an awake claude/codex agent answers transcript_unsupported, recovering calmly in the
// background while visible or on status change without moving a user typing in the terminal,
// preserving omp/agy poll-recovery and sleeping degradation, and keeping older servers on Terminal.
import { afterAll, beforeAll, beforeEach, expect, mock, test } from "bun:test";
import { Terminal } from "@xterm/xterm";
import { FakeDocument, FakeElement } from "./fakeDom";
import { importPage } from "./importPage";
import type { AgentTarget, BoardUpdate } from "../src/mygo";
import type * as Interaction from "../src/interaction";
import * as chatMarkdown from "../src/chatMarkdown";
import { CHAT_RECOVERY_INTERVAL_MS } from "../src/topicsModel";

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
interface ScheduledTimer { id: number; fn: () => void; delay: number; cleared: boolean }

const doc = new FakeDocument();
const G = globalThis as Record<string, unknown>;
const saved: Record<string, unknown> = {};
const stored = new Map<string, string>();
let calls: { method: string; args: unknown[] }[] = [];
let answers: Record<string, Answer> = {};
let page: typeof Interaction;
let detail: FakeElement;
let docHidden = false;
let timers: ScheduledTimer[] = [];
let nextTimerId = 1;
let lastTerminalOnData: ((data: string) => void) | null = null;
const docListeners = new Map<string, Set<() => void>>();

const realTerminalOpen = Terminal.prototype.open;
const realTerminalOnDataDesc = Object.getOwnPropertyDescriptor(Terminal.prototype, "onData");

async function settle() {
 for (let i = 0; i < 40; i++) await new Promise<void>(resolve => setImmediate(resolve));
}

function makeTarget(paneID: string): AgentTarget {
 return { machineID: "m1", session: "", paneID } as unknown as AgentTarget;
}

function pageJSON(over: Record<string, unknown> = {}) {
 return JSON.stringify({ after: "a1", session_id: "s1", entries: [], ...over });
}

function activeTimers(minDelay = 0): ScheduledTimer[] {
 return timers.filter(t => !t.cleared && t.delay >= minDelay);
}

function fireTimer(t: ScheduledTimer) {
 t.cleared = true;
 t.fn();
}

function setDocumentHidden(hidden: boolean) {
 docHidden = hidden;
 for (const fn of docListeners.get("visibilitychange") ?? []) fn();
}

function boardUpdate(paneID: string, sectionKey: string, sectionLabel: string, activity = ""): BoardUpdate {
 return {
  machineID: "m1",
  session: "",
  listedAt: new Date().toISOString(),
  board: {
   sections: [{
    key: sectionKey,
    label: sectionLabel,
    rows: [{ id: paneID, name: "helper", activity, statusSinceUnixMs: Date.now() }],
   }],
  },
 } as unknown as BoardUpdate;
}

beforeAll(async () => {
 Object.defineProperty(doc, "hidden", { get: () => docHidden, configurable: true });
 Object.defineProperty(doc, "visibilityState", { get: () => (docHidden ? "hidden" : "visible"), configurable: true });
 const origAddListener = doc.addEventListener.bind(doc);
 doc.addEventListener = (type: string, listener: EventListenerOrEventListenerObject, ...rest: unknown[]) => {
  if (typeof listener === "function") {
   if (!docListeners.has(type)) docListeners.set(type, new Set());
   docListeners.get(type)!.add(listener as () => void);
  }
  return origAddListener(type, listener, ...(rest as []));
 };

 const fakeSetTimeout = (fn: () => void, delay = 0) => {
  const id = nextTimerId++;
  timers.push({ id, fn, delay: Number(delay) || 0, cleared: false });
  return id;
 };
 const fakeClearTimeout = (id?: number) => {
  const t = timers.find(item => item.id === id);
  if (t) t.cleared = true;
 };

 const globals: Record<string, unknown> = {
  document: doc,
  HTMLElement: FakeElement,
  HTMLButtonElement: class {},
  HTMLDetailsElement: class {},
  HTMLInputElement: class {},
  Node: FakeElement,
  setTimeout: fakeSetTimeout,
  clearTimeout: fakeClearTimeout,
  window: Object.assign(doc.defaultView, {
   setTimeout: fakeSetTimeout,
   clearTimeout: fakeClearTimeout,
   setInterval,
   clearInterval,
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
   callWith(method: string, args: unknown[]) { return this.call(method, ...args); },
   on: () => () => {},
   once: () => () => {},
   call: (method: string, ...args: unknown[]) => {
    calls.push({ method, args });
    const answer = answers[method];
    return answer ? Promise.resolve().then(() => answer(...args)) : new Promise(() => {});
   },
  },
 };
 for (const [k, v] of Object.entries(globals)) { saved[k] = G[k]; G[k] = v; }
 Terminal.prototype.open = function (parent: HTMLElement) {
  const screen = doc.createElement("div");
  screen.className = "xterm-screen";
  (parent as unknown as FakeElement).append(screen);
  Object.defineProperty(this, "element", { value: parent, configurable: true });
 };
 Object.defineProperty(Terminal.prototype, "onData", {
  configurable: true,
  get() {
   return (listener: (data: string) => void) => {
    lastTerminalOnData = listener;
    return { dispose() {} };
   };
  },
 });
 page = await importPage(() => import("../src/interaction"));
 detail = doc.createElement("div");
 doc.body.append(detail);
 page.initInteraction(detail as unknown as HTMLElement, async () => doc.createElement("span") as unknown as Element, () => {});
});

afterAll(() => {
 page.closeInteraction();
 Terminal.prototype.open = realTerminalOpen;
 if (realTerminalOnDataDesc) Object.defineProperty(Terminal.prototype, "onData", realTerminalOnDataDesc);
 for (const [k, v] of Object.entries(saved)) G[k] = v;
});

beforeEach(() => {
 page.closeInteraction();
 calls = [];
 stored.clear();
 timers = [];
 docHidden = false;
 lastTerminalOnData = null;
});

async function openAgent(
 paneID: string,
 view: Record<string, unknown>,
 extraAnswers: Record<string, Answer> = {},
) {
 stored.set("chat.ompOpensIn", "chat");
 answers = {
  "Desk.OpenAgentView": (_target: unknown, token: unknown) => ({
   token,
   paneID,
   name: "helper",
   harness: "claude",
   heading: "helper · claude",
   group: "idle",
   status: "idle",
   guest: false,
   guestGram: false,
   plainTerminal: false,
   askForm: false,
   topicSessions: [],
   ...view,
  }),
  "Desk.PaneMuted": () => false,
  "Desk.TopicsAvailable": () => false,
  "Desk.SavedPrompts": () => [],
  "Desk.CloseAgentView": () => undefined,
  "Desk.TerminalHistory": () => ({ data: "" }),
  "Desk.StartTerminal": () => undefined,
  "Desk.StopTerminal": () => undefined,
  "Desk.TerminalSize": () => undefined,
  "Desk.TerminalInput": () => undefined,
  ...extraAnswers,
 };
 await page.selectInteraction(makeTarget(paneID));
 await settle();
}

const bodyEl = () => detail.all().find(n => n.className.split(" ").includes("interaction-body"))!;
const modeSwitchEl = () => detail.all().find(n => n.className.includes("chat-terminal-switch"))!;
const statusEl = () => detail.all().find(n => n.className.split(" ").includes("interaction-status"))!;

test("omp agent keeps today's poll-recovery behavior on transcript_unsupported and recovers when session opens", async () => {
 let attempt = 0;
 await openAgent("p-omp-fresh", { harness: "omp" }, {
  "Desk.ChatTranscript": () => {
   attempt++;
   if (attempt === 1) throw new Error("herdr: transcript_unsupported: the agent has not reported a session file");
   return pageJSON({
    entries: [{ id: "e1", kind: "reply", text: "Session ready.", ts_ms: 1_700_000_000_000 }],
    model: { id: "claude-opus-4", provider: "anthropic", harness: "omp" },
   });
  },
 });

 // Stays on Chat with normal poll retry (does not fall back to Terminal).
 expect(attempt).toBe(1);
 expect(bodyEl().dataset.mode).toBe("chat");
 expect(modeSwitchEl().hidden).toBe(false);
 expect(statusEl().text()).toContain("Chat:");

 const pollTimers = activeTimers(1000);
 expect(pollTimers.length).toBeGreaterThan(0);
 fireTimer(pollTimers[pollTimers.length - 1]!);
 await settle();

 expect(attempt).toBe(2);
 expect(bodyEl().dataset.mode).toBe("chat");
 expect(statusEl().text().trim()).toBe("");
 expect(detail.all().some(n => n.text().includes("Session ready."))).toBe(true);
});

test("awake claude agent falls back to terminal on transcript_unsupported without an error card, then recovers calmly on >= 10s timer", async () => {
 let attempt = 0;
 await openAgent("p-claude-recover-timer", { harness: "claude", transcriptClaude: true }, {
  "Desk.ChatTranscript": () => {
   attempt++;
   if (attempt === 1) throw new Error("herdr: transcript_unsupported: the agent has not reported a session");
   return pageJSON({
    entries: [{ id: "e1", kind: "reply", text: "Claude session ready.", ts_ms: 1_700_000_000_000 }],
    model: { id: "claude-sonnet-4-5", provider: "anthropic", harness: "claude" },
   });
  },
 });

 expect(attempt).toBe(1);
 expect(bodyEl().dataset.mode).toBe("terminal");
 expect(modeSwitchEl().hidden).toBe(true);
 expect(statusEl().text().trim()).toBe("");
 expect(detail.all().some(n => n.text().includes("Chat:"))).toBe(false);
 expect(detail.all().some(n => n.className === "xterm-screen")).toBe(true);

 // Calm recovery timer scheduled at >= 10 s.
 const recovery = activeTimers(CHAT_RECOVERY_INTERVAL_MS);
 expect(recovery.length).toBe(1);
 expect(recovery[0]!.delay).toBeGreaterThanOrEqual(CHAT_RECOVERY_INTERVAL_MS);

 // When the session becomes readable and user has not typed, switch reappears and Chat opens.
 fireTimer(recovery[0]!);
 await settle();

 expect(attempt).toBeGreaterThanOrEqual(2);
 expect(modeSwitchEl().hidden).toBe(false);
 expect(bodyEl().dataset.mode).toBe("chat");
 expect(detail.all().some(n => n.text().includes("Claude session ready."))).toBe(true);
});

test("claude recovery does not move someone already typing in the terminal, but shows the Chat/Terminal switch again", async () => {
 let attempt = 0;
 await openAgent("p-claude-typing", { harness: "claude", transcriptClaude: true }, {
  "Desk.ChatTranscript": () => {
   attempt++;
   if (attempt === 1) throw new Error("herdr: transcript_unsupported: the agent has not reported a session");
   return pageJSON({
    entries: [{ id: "e1", kind: "reply", text: "Recovered reply.", ts_ms: 1_700_000_000_000 }],
    model: { id: "claude-sonnet-4-5", provider: "anthropic", harness: "claude" },
   });
  },
 });

 expect(bodyEl().dataset.mode).toBe("terminal");
 expect(modeSwitchEl().hidden).toBe(true);
 expect(lastTerminalOnData).not.toBeNull();

 // User types in the terminal before recovery fires.
 lastTerminalOnData!("ls\r");
 const recovery = activeTimers(CHAT_RECOVERY_INTERVAL_MS);
 expect(recovery.length).toBe(1);
 fireTimer(recovery[0]!);
 await settle();

 // Chat/Terminal switch reappears, but user stays in Terminal.
 expect(attempt).toBe(2);
 expect(modeSwitchEl().hidden).toBe(false);
 expect(bodyEl().dataset.mode).toBe("terminal");
 expect(statusEl().text().trim()).toBe("");
});

test("codex recovery pauses while hidden and wakes on status change when visible", async () => {
 let attempt = 0;
 await openAgent("p-codex-wake", { harness: "codex", transcriptCodex: true }, {
  "Desk.ChatTranscript": () => {
   attempt++;
   if (attempt === 1) throw new Error("herdr: transcript_unsupported: no rollout yet");
   return pageJSON({
    entries: [{ id: "e1", kind: "reply", text: "Codex ready.", ts_ms: 1_700_000_000_000 }],
    model: { id: "gpt-5-codex", provider: "openai", harness: "codex" },
   });
  },
 });

 expect(bodyEl().dataset.mode).toBe("terminal");
 expect(activeTimers(CHAT_RECOVERY_INTERVAL_MS).length).toBe(1);

 // Hiding the document cancels the calm recovery timer; status changes while hidden do not poll yet.
 setDocumentHidden(true);
 expect(activeTimers(CHAT_RECOVERY_INTERVAL_MS).length).toBe(0);
 page.interactionBoard(boardUpdate("p-codex-wake", "working", "Working", "Running tests"));
 await settle();
 expect(attempt).toBe(1);

 // Returning to visible runs the deferred check and restores Chat.
 setDocumentHidden(false);
 await settle();
 expect(attempt).toBeGreaterThanOrEqual(2);
 expect(modeSwitchEl().hidden).toBe(false);
 expect(bodyEl().dataset.mode).toBe("chat");
 expect(detail.all().some(n => n.text().includes("Codex ready."))).toBe(true);
});

test("awake codex agent with transcript_codex opens in chat with codex model line and without Topics", async () => {
 await openAgent("p-codex-chat", { harness: "codex", transcriptCodex: true }, {
  "Desk.ChatTranscript": () => pageJSON({
   entries: [{ id: "e1", kind: "reply", text: "Ready to review.", ts_ms: 1_700_000_000_000 }],
   model: { id: "gpt-5-codex", provider: "openai", harness: "codex", thinking_level: "high" },
  }),
 });

 expect(bodyEl().dataset.mode).toBe("chat");
 expect(modeSwitchEl().hidden).toBe(false);
 expect(statusEl().text().trim()).toBe("");
 const model = detail.all().find(n => n.className.split(" ").includes("chat-model"));
 expect(model?.textContent).toBe("codex · gpt-5-codex · high");
 const topicsButton = modeSwitchEl().all().find(n => n.text().trim() === "Topics");
 expect(topicsButton?.hidden).toBe(true);
 expect(calls.some(c => c.method === "Desk.TopicsAvailable")).toBe(false);
});

test("guest claude agent opens chat when guestChatAvailable advertises transcriptClaude, and falls back on transcript_unsupported", async () => {
 await openAgent("p-claude-guest-ok", { harness: "claude", guest: true }, {
  "Desk.GuestChatAvailable": () => ({ available: true, ownerOrigin: false, transcriptClaude: true }),
  "Desk.State": () => ({ phase: "connected", guest: { availability: "available", features: { gram: false } } }),
  "Desk.ChatTranscript": () => pageJSON({
   entries: [{ id: "e1", kind: "reply", text: "Shared reply.", ts_ms: 1_700_000_000_000 }],
   model: { id: "claude-sonnet-4-5", provider: "anthropic", harness: "claude" },
  }),
 });

 expect(bodyEl().dataset.mode).toBe("chat");
 expect(modeSwitchEl().hidden).toBe(false);
 expect(detail.all().find(n => n.className.split(" ").includes("chat-model"))?.textContent).toBe("claude · claude-sonnet-4-5");

 page.closeInteraction();
 calls = [];
 timers = [];
 await openAgent("p-claude-guest-fallback", { harness: "claude", guest: true }, {
  "Desk.GuestChatAvailable": () => ({ available: true, ownerOrigin: false, transcriptClaude: true }),
  "Desk.State": () => ({ phase: "connected", guest: { availability: "available", features: { gram: false } } }),
  "Desk.ChatTranscript": () => {
   throw new Error("herdr: transcript_unsupported: no readable session");
  },
 });

 expect(bodyEl().dataset.mode).toBe("terminal");
 expect(modeSwitchEl().hidden).toBe(true);
 expect(statusEl().text().trim()).toBe("");
 expect(detail.all().some(n => n.text().includes("Chat:"))).toBe(false);
 expect(detail.all().some(n => n.className === "xterm-screen")).toBe(true);
});

test("older server without transcript_claude or transcript_codex stays on terminal without calling chatTranscript", async () => {
 await openAgent("p-codex-older", { harness: "codex" }, {
  "Desk.ChatTranscript": () => {
   throw new Error("should not call ChatTranscript on older server");
  },
 });

 expect(bodyEl().dataset.mode).toBe("terminal");
 expect(modeSwitchEl().hidden).toBe(true);
 expect(calls.some(c => c.method === "Desk.ChatTranscript")).toBe(false);
});

test("sleeping claude agent keeps sleeping-degraded note on transcript_unsupported", async () => {
 await openAgent("p-claude-sleeping", { harness: "claude", transcriptClaude: true, hibernated: true, hibernatedSinceUnixMs: 1_700_000_000_000 }, {
  "Desk.ChatTranscript": () => {
   throw new Error("herdr: transcript_unsupported: pane is hibernated");
  },
 });

 expect(bodyEl().dataset.mode).toBe("chat");
 expect(statusEl().text().trim()).toBe("");
 const degraded = detail.all().find(n => n.dataset.testid === "sleeping-transcript-degraded");
 expect(degraded).toBeDefined();
});

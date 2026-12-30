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
let lastTerminalOnKey: ((ev: { key: string; domEvent: KeyboardEvent }) => void) | null = null;
let lastTerminalTextarea: FakeElement | null = null;
let terminalFocusCalls = 0;
const mygoListeners = new Map<string, Set<(...args: unknown[]) => void>>();
const docListeners = new Map<string, Set<() => void>>();

const realTerminalOpen = Terminal.prototype.open;
const realTerminalFocus = Terminal.prototype.focus;
const realTerminalOnDataDesc = Object.getOwnPropertyDescriptor(Terminal.prototype, "onData");
const realTerminalOnKeyDesc = Object.getOwnPropertyDescriptor(Terminal.prototype, "onKey");

async function settle() {
 for (let i = 0; i < 40; i++) await new Promise<void>(resolve => setImmediate(resolve));
}

function makeTarget(paneID: string, machineID = "m1"): AgentTarget {
 return { machineID, session: "", paneID } as unknown as AgentTarget;
}

function emitMygo(event: string, ...args: unknown[]) {
 for (const fn of mygoListeners.get(event) ?? []) fn(...args);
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
   on: (event: string, fn: (...args: unknown[]) => void) => {
    if (!mygoListeners.has(event)) mygoListeners.set(event, new Set());
    mygoListeners.get(event)!.add(fn);
    return () => { mygoListeners.get(event)?.delete(fn); };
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
 Terminal.prototype.open = function (parent: HTMLElement) {
  const screen = doc.createElement("div");
  screen.className = "xterm-screen";
  const textarea = doc.createElement("textarea");
  textarea.className = "xterm-helper-textarea";
  (parent as unknown as FakeElement).append(screen, textarea);
  Object.defineProperty(this, "element", { value: parent, configurable: true });
  Object.defineProperty(this, "textarea", { value: textarea, configurable: true });
  lastTerminalTextarea = textarea;
 };
 Terminal.prototype.focus = function () {
  terminalFocusCalls++;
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
 Object.defineProperty(Terminal.prototype, "onKey", {
  configurable: true,
  get() {
   return (listener: (ev: { key: string; domEvent: KeyboardEvent }) => void) => {
    lastTerminalOnKey = listener;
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
 Terminal.prototype.focus = realTerminalFocus;
 if (realTerminalOnDataDesc) Object.defineProperty(Terminal.prototype, "onData", realTerminalOnDataDesc);
 if (realTerminalOnKeyDesc) Object.defineProperty(Terminal.prototype, "onKey", realTerminalOnKeyDesc);
 for (const [k, v] of Object.entries(saved)) G[k] = v;
});

beforeEach(() => {
 page.closeInteraction();
 calls = [];
 stored.clear();
 timers = [];
 docHidden = false;
 lastTerminalOnData = null;
 lastTerminalOnKey = null;
 lastTerminalTextarea = null;
 terminalFocusCalls = 0;
 doc.activeElement = null;
});

async function openAgent(
 paneID: string,
 view: Record<string, unknown>,
 extraAnswers: Record<string, Answer> = {},
 machineID = "m1",
 options?: Parameters<typeof page.selectInteraction>[4],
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
 await page.selectInteraction(makeTarget(paneID, machineID), undefined, false, undefined, options);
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
 expect(lastTerminalOnKey).not.toBeNull();

 // User types in the terminal before recovery fires.
 lastTerminalOnKey!({ key: "l", domEvent: {} as KeyboardEvent });
 const recovery = activeTimers(CHAT_RECOVERY_INTERVAL_MS);
 expect(recovery.map(t => t.delay)).toEqual([CHAT_RECOVERY_INTERVAL_MS]);
 fireTimer(recovery[0]!);
 await settle();

 // Chat/Terminal switch reappears, but user stays in Terminal.
 expect(attempt).toBe(2);
 expect(modeSwitchEl().hidden).toBe(false);
 expect(bodyEl().dataset.mode).toBe("terminal");
 expect(statusEl().text().trim()).toBe("");
});

test("recovery on a new session shows only that session, with what belonged to the old one gone (#1435)", async () => {
 let answer = () => pageJSON({ session_id: "old", entries: [{ id: "o1", kind: "reply", text: "Old session reply.", ts_ms: 1_700_000_000_000 }] });
 await openAgent("p-claude-rollover", { harness: "claude", transcriptClaude: true }, {
  "Desk.ChatTranscript": () => answer(),
  "Desk.ChatPrompt": () => JSON.stringify({ delivery: "submitted" }),
 });
 expect(bodyEl().dataset.mode).toBe("chat");
 expect(detail.all().some(n => n.text().includes("Old session reply."))).toBe(true);
 const composer = detail.all().find(n => n.className.split(" ").includes("chat-input"))!;
 composer.value = "sent to the old session";
 composer.dispatchEvent(new Event("input"));
 composer.dispatchEvent(Object.assign(new Event("keydown"), { key: "Enter" }));
 await settle();
 const sending = () => detail.all().some(n => n.className.split(" ").includes("chat-outgoing"));
 expect(sending()).toBe(true);

 answer = () => { throw new Error("herdr: transcript_unsupported: session restarted"); };
 fireTimer(activeTimers(1000).at(-1)!);
 await settle();
 expect(bodyEl().dataset.mode).toBe("terminal");

 answer = () => pageJSON({ after: "n1", session_id: "new", entries: [{ id: "n1", kind: "reply", text: "New session reply.", ts_ms: 1_700_000_100_000 }] });
 fireTimer(activeTimers(CHAT_RECOVERY_INTERVAL_MS)[0]!);
 await settle();
 expect(bodyEl().dataset.mode).toBe("chat");
 expect(detail.all().some(n => n.text().includes("New session reply."))).toBe(true);
 expect(detail.all().some(n => n.text().includes("Old session reply."))).toBe(false);
 expect(sending()).toBe(false);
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

test("transient error during recovery probe reschedules and still recovers; permanent refusal stops (#1442)", async () => {
 let attempt = 0;
 await openAgent("p-claude-transient", { harness: "claude", transcriptClaude: true }, {
  "Desk.ChatTranscript": () => {
   attempt++;
   if (attempt === 1) throw new Error("herdr: transcript_unsupported: no session yet");
   if (attempt === 2) throw new Error("request timed out");
   return pageJSON({
    entries: [{ id: "e1", kind: "reply", text: "Recovered after timeout.", ts_ms: 1_700_000_000_000 }],
    model: { id: "claude-sonnet-4-5", provider: "anthropic", harness: "claude" },
   });
  },
 });

 expect(bodyEl().dataset.mode).toBe("terminal");
 const first = activeTimers(CHAT_RECOVERY_INTERVAL_MS);
 expect(first.length).toBe(1);

 // Transient error on probe 2 must NOT stop recovery.
 fireTimer(first[0]!);
 await settle();
 expect(attempt).toBe(2);
 expect(bodyEl().dataset.mode).toBe("terminal");

 const second = activeTimers(CHAT_RECOVERY_INTERVAL_MS);
 expect(second.length).toBe(1);
 fireTimer(second[0]!);
 await settle();

 expect(attempt).toBeGreaterThanOrEqual(3);
 expect(modeSwitchEl().hidden).toBe(false);
 expect(bodyEl().dataset.mode).toBe("chat");
 expect(detail.all().some(n => n.text().includes("Recovered after timeout."))).toBe(true);

 // Known permanent refusal stops recovery polling.
 page.closeInteraction();
 timers = [];
 let permAttempt = 0;
 await openAgent("p-claude-forbidden", { harness: "claude", transcriptClaude: true }, {
  "Desk.ChatTranscript": () => {
   permAttempt++;
   if (permAttempt === 1) throw new Error("herdr: transcript_unsupported: no session yet");
   throw new Error("herdr: guest_forbidden: transcript access refused");
  },
 });
 const permTimer = activeTimers(CHAT_RECOVERY_INTERVAL_MS);
 expect(permTimer.length).toBe(1);
 fireTimer(permTimer[0]!);
 await settle();
 expect(permAttempt).toBe(2);
 expect(activeTimers(CHAT_RECOVERY_INTERVAL_MS).length).toBe(0);
});

test("xterm automatic onData replies (focus reports, DA/DSR) do not block Chat recovery (#1443)", async () => {
 let attempt = 0;
 await openAgent("p-claude-xterm-reply", { harness: "claude", transcriptClaude: true }, {
  "Desk.ChatTranscript": () => {
   attempt++;
   if (attempt === 1) throw new Error("herdr: transcript_unsupported: no session yet");
   return pageJSON({
    entries: [{ id: "e1", kind: "reply", text: "Auto-reply ignored.", ts_ms: 1_700_000_000_000 }],
    model: { id: "claude-sonnet-4-5", provider: "anthropic", harness: "claude" },
   });
  },
 });

 expect(bodyEl().dataset.mode).toBe("terminal");
 expect(lastTerminalOnData).not.toBeNull();

 // xterm emits focus-in and device-attributes replies via onData without user key/paste input.
 lastTerminalOnData!("\x1b[I");
 lastTerminalOnData!("\x1b[?62;c");

 const recovery = activeTimers(CHAT_RECOVERY_INTERVAL_MS);
 expect(recovery.length).toBe(1);
 fireTimer(recovery[0]!);
 await settle();

 expect(attempt).toBeGreaterThanOrEqual(2);
 expect(modeSwitchEl().hidden).toBe(false);
 expect(bodyEl().dataset.mode).toBe("chat");
 expect(detail.all().some(n => n.text().includes("Auto-reply ignored."))).toBe(true);
});

test("guest pause and resume restarts Chat recovery polling (#1444)", async () => {
 let attempt = 0;
 const guestAccess = { endpoint: { hostID: "h1" }, guestID: "g1" };
 await openAgent("p-claude-guest-pause", { harness: "claude", guest: true }, {
  "Desk.GuestChatAvailable": () => ({ available: true, ownerOrigin: false, transcriptClaude: true }),
  "Desk.State": () => ({ phase: "connected", guest: { access: guestAccess, availability: "available", features: { gram: false } } }),
  "Desk.ChatTranscript": () => {
   attempt++;
   if (attempt === 1) throw new Error("herdr: transcript_unsupported: no session yet");
   return pageJSON({
    entries: [{ id: "e1", kind: "reply", text: "Recovered after resume.", ts_ms: 1_700_000_000_000 }],
    model: { id: "claude-sonnet-4-5", provider: "anthropic", harness: "claude" },
   });
  },
 }, "guest:h1/g1");

 expect(bodyEl().dataset.mode).toBe("terminal");
 const beforePause = activeTimers(CHAT_RECOVERY_INTERVAL_MS);
 expect(beforePause.length).toBe(1);

 // Guest pauses: timer is cleared (and even if one fired while paused, resume must recover).
 emitMygo("state:changed", { phase: "connected", guest: { access: guestAccess, availability: "paused", features: { gram: false } } });
 await settle();
 // Fire any remaining timer while paused (old code leaves it armed and drops it).
 for (const t of activeTimers(CHAT_RECOVERY_INTERVAL_MS)) fireTimer(t);
 await settle();
 expect(attempt).toBe(1);

 // Guest resumes: recovery restarts and restores Chat.
 emitMygo("state:changed", { phase: "connected", guest: { access: guestAccess, availability: "available", features: { gram: false } } });
 await settle();
 for (const t of activeTimers(CHAT_RECOVERY_INTERVAL_MS)) fireTimer(t);
 await settle();

 expect(attempt).toBeGreaterThanOrEqual(2);
 expect(modeSwitchEl().hidden).toBe(false);
 expect(bodyEl().dataset.mode).toBe("chat");
 expect(detail.all().some(n => n.text().includes("Recovered after resume."))).toBe(true);
});

test("mid-session fallback to terminal does not steal focus from the reply composer (#1445)", async () => {
 let attempt = 0;
 await openAgent("p-claude-focus", { harness: "claude", transcriptClaude: true }, {
  "Desk.ChatTranscript": () => {
   attempt++;
   if (attempt <= 2) {
    return pageJSON({
     entries: [{ id: "e1", kind: "reply", text: "Working chat.", ts_ms: 1_700_000_000_000 }],
     model: { id: "claude-sonnet-4-5", provider: "anthropic", harness: "claude" },
    });
   }
   throw new Error("herdr: transcript_unsupported: session restarted");
  },
 });

 expect(bodyEl().dataset.mode).toBe("chat");

 // Open Terminal once so terminalOpened is true, then return to Chat.
 const buttons = modeSwitchEl().all().filter(n => n.tagName.toLowerCase() === "button");
 const termBtn = buttons.find(b => b.text().trim() === "Terminal")!;
 const chatBtn = buttons.find(b => b.text().trim() === "Chat")!;
 termBtn.click();
 await settle();
 expect(bodyEl().dataset.mode).toBe("terminal");

 chatBtn.click();
 await settle();
 expect(bodyEl().dataset.mode).toBe("chat");

 // User is typing in the reply composer.
 const composer = detail.all().find(n => n.className.split(" ").includes("chat-input"))!;
 composer.focus();
 expect(doc.activeElement).toBe(composer);
 terminalFocusCalls = 0;

 // Next Chat poll gets transcript_unsupported -> mid-session fallback to Terminal.
 const pollTimers = activeTimers(1000);
 expect(pollTimers.length).toBeGreaterThan(0);
 fireTimer(pollTimers[pollTimers.length - 1]!);
 await settle();

 expect(bodyEl().dataset.mode).toBe("terminal");
 expect(terminalFocusCalls).toBe(0);
 expect(doc.activeElement).toBe(composer);
});

test("first-open fallback focuses the terminal unless another text field has focus or reconnect asked not to (#1468)", async () => {
 await openAgent("p-claude-first-open-focus", { harness: "claude", transcriptClaude: true }, {
  "Desk.ChatTranscript": () => {
   throw new Error("herdr: transcript_unsupported: no session yet");
  },
 });

 expect(bodyEl().dataset.mode).toBe("terminal");
 expect(terminalFocusCalls).toBeGreaterThan(0);

 // When another text field already has focus, first-open fallback must not steal it.
 page.closeInteraction();
 terminalFocusCalls = 0;
 const otherField = doc.createElement("input");
 doc.body.append(otherField);
 otherField.focus();
 expect(doc.activeElement).toBe(otherField);

 await openAgent("p-claude-other-field", { harness: "claude", transcriptClaude: true }, {
  "Desk.ChatTranscript": () => {
   throw new Error("herdr: transcript_unsupported: no session yet");
  },
 });

 expect(bodyEl().dataset.mode).toBe("terminal");
 expect(terminalFocusCalls).toBe(0);
 expect(doc.activeElement).toBe(otherField);

 // Reconnect with focus: false while writing in another field must also keep the cursor there.
 page.closeInteraction();
 terminalFocusCalls = 0;
 otherField.focus();
 stored.set("chat.ompOpensIn", "chat");
 answers = {
  "Desk.OpenAgentView": (_target: unknown, token: unknown) => ({
   token,
   paneID: "p-codex-reconnect-quiet",
   name: "helper",
   harness: "codex",
   heading: "helper · codex",
   group: "idle",
   status: "idle",
   guest: false,
   guestGram: false,
   plainTerminal: false,
   askForm: false,
   topicSessions: [],
   transcriptCodex: true,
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
  "Desk.ChatTranscript": () => {
   throw new Error("herdr: transcript_unsupported: no rollout yet");
  },
 };
 await page.selectInteraction(makeTarget("p-codex-reconnect-quiet"), undefined, false, undefined, { focus: false, animate: false, rebuild: true });
 await settle();

 expect(bodyEl().dataset.mode).toBe("terminal");
 expect(terminalFocusCalls).toBe(0);
 expect(doc.activeElement).toBe(otherField);

 // Nor may it take the cursor from a button (#1491).
 page.closeInteraction();
 const button = doc.createElement("button");
 doc.body.append(button);
 button.focus();
 await page.selectInteraction(makeTarget("p-codex-reconnect-quiet"), undefined, false, undefined, { focus: false, animate: false, rebuild: true });
 await settle();
 expect(bodyEl().dataset.mode).toBe("terminal");
 expect(terminalFocusCalls).toBe(0);
 button.remove();
 otherField.remove();
});

test("after a quiet rebuild on Chat, pressing Terminal puts the cursor there (#1481)", async () => {
 await openAgent("p-claude-rebuilt", { harness: "claude", transcriptClaude: true }, {
  "Desk.ChatTranscript": () => pageJSON({
   entries: [{ id: "e1", kind: "reply", text: "A reply.", ts_ms: 1_700_000_000_000 }],
   model: { id: "claude-sonnet-4-5", provider: "anthropic", harness: "claude" },
  }),
 }, "m1", { focus: false, animate: false, rebuild: true });
 expect(bodyEl().dataset.mode).toBe("chat");
 expect(terminalFocusCalls).toBe(0);
 modeSwitchEl().all().find(b => b.tagName.toLowerCase() === "button" && b.text().trim() === "Terminal")!.click();
 await settle();
 expect(bodyEl().dataset.mode).toBe("terminal");
 expect(terminalFocusCalls).toBeGreaterThan(0);
});

test("soft-keyboard, emoji and dictated textarea input counts as terminal typing for recovery (#1469)", async () => {
 let attempt = 0;
 await openAgent("p-claude-soft-input", { harness: "claude", transcriptClaude: true }, {
  "Desk.ChatTranscript": () => {
   attempt++;
   if (attempt === 1) throw new Error("herdr: transcript_unsupported: no session yet");
   return pageJSON({
    entries: [{ id: "e1", kind: "reply", text: "Recovered reply.", ts_ms: 1_700_000_000_000 }],
    model: { id: "claude-sonnet-4-5", provider: "anthropic", harness: "claude" },
   });
  },
 });

 expect(bodyEl().dataset.mode).toBe("terminal");
 expect(lastTerminalTextarea).not.toBeNull();
 expect(lastTerminalOnData).not.toBeNull();

 // Soft keyboard (keydown 229), emoji picker, or dictation raises textarea input + onData without onKey/compositionend.
 lastTerminalTextarea!.dispatchEvent(new Event("input"));
 lastTerminalOnData!("😀");

 const recovery = activeTimers(CHAT_RECOVERY_INTERVAL_MS);
 expect(recovery.length).toBe(1);
 fireTimer(recovery[0]!);
 await settle();

 expect(attempt).toBe(2);
 expect(modeSwitchEl().hidden).toBe(false);
 expect(bodyEl().dataset.mode).toBe("terminal");
});

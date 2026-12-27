// Claude Code and Codex Chat view behavior: opening in Chat when the server advertises
// transcript_claude / transcript_codex, falling back cleanly to Terminal without an error card
// when an awake agent answers transcript_unsupported, preserving sleeping degradation, and
// keeping older servers on Terminal.
import { afterAll, beforeAll, beforeEach, expect, mock, test } from "bun:test";
import { Terminal } from "@xterm/xterm";
import { FakeDocument, FakeElement } from "./fakeDom";
import { importPage } from "./importPage";
import type { AgentTarget } from "../src/mygo";
import type * as Interaction from "../src/interaction";
import * as chatMarkdown from "../src/chatMarkdown";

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
let calls: { method: string; args: unknown[] }[] = [];
let answers: Record<string, Answer> = {};
let page: typeof Interaction;
let detail: FakeElement;
const realTerminalOpen = Terminal.prototype.open;

async function settle() {
 for (let i = 0; i < 40; i++) await new Promise<void>(resolve => setImmediate(resolve));
}

function makeTarget(paneID: string): AgentTarget {
 return { machineID: "m1", session: "", paneID } as unknown as AgentTarget;
}

function pageJSON(over: Record<string, unknown> = {}) {
 return JSON.stringify({ after: "a1", session_id: "s1", entries: [], ...over });
}

beforeAll(async () => {
 const globals: Record<string, unknown> = {
  document: doc,
  HTMLElement: FakeElement,
  HTMLButtonElement: class {},
  HTMLDetailsElement: class {},
  HTMLInputElement: class {},
  Node: FakeElement,
  window: Object.assign(doc.defaultView, { setTimeout, clearTimeout, setInterval, clearInterval, devicePixelRatio: 1 }),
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
 page = await importPage(() => import("../src/interaction"));
 detail = doc.createElement("div");
 doc.body.append(detail);
 page.initInteraction(detail as unknown as HTMLElement, async () => doc.createElement("span") as unknown as Element, () => {});
});

afterAll(() => {
 page.closeInteraction();
 Terminal.prototype.open = realTerminalOpen;
 for (const [k, v] of Object.entries(saved)) G[k] = v;
});

beforeEach(() => {
 page.closeInteraction();
 calls = [];
 stored.clear();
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
  ...extraAnswers,
 };
 await page.selectInteraction(makeTarget(paneID));
 await settle();
}

const bodyEl = () => detail.all().find(n => n.className.split(" ").includes("interaction-body"))!;
const modeSwitchEl = () => detail.all().find(n => n.className.includes("chat-terminal-switch"))!;
const statusEl = () => detail.all().find(n => n.className.split(" ").includes("interaction-status"))!;

test("awake claude agent without a readable session falls back to terminal on transcript_unsupported without an error card", async () => {
 let transcriptCalls = 0;
 await openAgent("p-claude-unsupported", { harness: "claude", transcriptClaude: true }, {
  "Desk.ChatTranscript": () => {
   transcriptCalls++;
   throw new Error("herdr: transcript_unsupported: the agent has not reported a session");
  },
 });

 expect(transcriptCalls).toBe(1);
 expect(bodyEl().dataset.mode).toBe("terminal");
 expect(modeSwitchEl().hidden).toBe(true);
 expect(statusEl().text().trim()).toBe("");
 expect(detail.all().some(n => n.text().includes("Chat:"))).toBe(false);
 expect(detail.all().some(n => n.className === "xterm-screen")).toBe(true);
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
 // Topics lookup is omp-only and must not run for codex.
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

 // Now a guest claude agent whose session is not readable falls back cleanly to terminal.
 page.closeInteraction();
 calls = [];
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

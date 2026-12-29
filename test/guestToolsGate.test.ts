import { afterAll, beforeAll, beforeEach, expect, mock, setDefaultTimeout, test } from "bun:test";
setDefaultTimeout(20_000);
import { FakeDocument, FakeElement } from "./fakeDom";
import { openStatus } from "./openStatus";
import { importPage } from "./importPage";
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
 for (const dialog of doc.body.all().filter(n => n.tagName === "dialog")) dialog.close();
 calls = [];
 answers = {};
});

async function mountGuestChat(opts: { guestTools?: boolean; paneShowTool?: boolean; guestGram?: boolean } = {}) {
 pageMod.closeInteraction();
 for (const dialog of doc.body.all().filter(n => n.tagName === "dialog")) dialog.close();
 const guestGram = !!opts.guestGram;
 answers = {
  "Desk.OpenAgentView": (_target: unknown, token: unknown) => ({
   token, paneID: "p1", name: "herdr-app", harness: "omp",
   heading: "herdr-app · omp", group: "idle", status: "Idle",
   guest: true, guestGram, plainTerminal: false, askForm: false, topicSessions: [],
  }),
  "Desk.CloseAgentView": () => undefined,
  "Desk.ChatTranscript": () => JSON.stringify({
   after: "a1",
   session_id: "parent-session",
   entries: [
    { id: "u1", kind: "user", text: "Check README.md", ts_ms: 1_700_000_000_000 },
    { id: "r1", kind: "reply", text: "Done", ts_ms: 1_700_000_001_000 },
   ],
   subagents: [
    { id: "sub-1", status: "running", role: "Researcher", started_ms: 1_700_000_000_000, has_transcript: true },
   ],
   reviews: [
    { run_id: "rev-1", repo: "jerryfane/herdr", pull_request: 12, status: "running", requested_ms: 1_700_000_000_000, has_transcript: true },
   ],
   ci_checks: [
    { id: "ci-1", title: "CI", status: "running", summary: "1 running", started_ms: 1_700_000_000_000, jobs: [{ name: "test", status: "running" }] },
   ],
  }),
  "Desk.ReviewTranscript": () => JSON.stringify({ after: "r1", session_id: "rev-1", entries: [] }),
  "Desk.TopicsAvailable": () => false,
  "Desk.PaneMuted": () => false,
  "Desk.SavedPrompts": () => [],
  "Voice.Settings": () => ({ listenEnabled: false, listenVoice: "", listenSpeed: 1 }),
  "Desk.ComposerAttachments": () => ({ chips: [] }),
  "Desk.GuestChatAvailable": () => ({
   available: true,
   ownerOrigin: false,
   ...(opts.guestTools ? { guestTools: true } : {}),
   ...(opts.paneShowTool ? { paneShowTool: true } : {}),
  }),
  "Desk.State": () => ({ phase: "connected", guest: { features: { gram: guestGram } } }),
 };
 await pageMod.selectInteraction({ machineID: "m1", session: "", paneID: "p1" } as unknown as AgentTarget);
 await settle();
 openStatus(doc.body);
 return doc.body;
}

test("item 1: per-agent prompt history clock opens for guest only when guest_tools is advertised", async () => {
 const rootOff = await mountGuestChat({ guestTools: false });
 const btnOff = rootOff.all().find(n => n.classList.contains("agent-prompt-history-button"));
 expect(btnOff).toBeTruthy();
 expect(btnOff!.hidden).toBe(true);

 const rootOn = await mountGuestChat({ guestTools: true });
 const btnOn = rootOn.all().find(n => n.classList.contains("agent-prompt-history-button"));
 expect(btnOn).toBeTruthy();
 expect(btnOn!.hidden).toBe(false);
 btnOn!.click();
 await settle();
 const dialog = rootOn.all().find(n => n.tagName === "dialog" && n.classList.contains("agent-prompt-history"));
 expect(dialog).toBeTruthy();
});

test("item 2: chat tools toggle opens for guest when guest_tools is advertised and stays hidden without it", async () => {
 const rootOff = await mountGuestChat({ guestTools: false, paneShowTool: false });
 expect(rootOff.all().find(n => n.classList.contains("tools-toggle"))).toBeUndefined();

 const rootOn = await mountGuestChat({ guestTools: true, paneShowTool: false });
 expect(rootOn.all().find(n => n.classList.contains("tools-toggle"))).toBeTruthy();
});

test("item 3: subagent, review, and CI detail rows open for guest only when guest_tools is advertised", async () => {
 const rootOff = await mountGuestChat({ guestTools: false });
 expect(rootOff.all().find(n => n.classList.contains("chat-subagent-row"))?.tagName).toBe("div");
 expect(rootOff.all().find(n => n.classList.contains("chat-review-row"))?.tagName).toBe("div");
 expect(rootOff.all().find(n => n.classList.contains("chat-ci-row"))?.tagName).toBe("div");

 const rootOn = await mountGuestChat({ guestTools: true });
 const subRow = rootOn.all().find(n => n.classList.contains("chat-subagent-row"));
 const revRow = rootOn.all().find(n => n.classList.contains("chat-review-row"));
 const ciRow = rootOn.all().find(n => n.classList.contains("chat-ci-row"));
 expect(subRow?.tagName).toBe("button");
 expect(revRow?.tagName).toBe("button");
 expect(ciRow?.tagName).toBe("button");

 ciRow!.click();
 await settle();
 expect(rootOn.all().find(n => n.tagName === "dialog" && n.classList.contains("ci-sheet"))).toBeTruthy();
});

test("item 4: composer paperclip is shown for guest without share_gram when guest_tools is advertised, hidden when not", async () => {
 const rootOff = await mountGuestChat({ guestTools: false, guestGram: false });
 const attachOff = rootOff.all().find(n => n.getAttribute("aria-label") === "Attach file");
 expect(attachOff).toBeTruthy();
 expect(attachOff!.hidden).toBe(true);

 const rootOn = await mountGuestChat({ guestTools: true, guestGram: false });
 const attachOn = rootOn.all().find(n => n.getAttribute("aria-label") === "Attach file");
 expect(attachOn).toBeTruthy();
 expect(attachOn!.hidden).toBe(false);
});

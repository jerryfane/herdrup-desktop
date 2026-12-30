import { afterAll, beforeAll, beforeEach, expect, mock, test } from "bun:test";
import { FakeDocument, FakeElement } from "./fakeDom";
import { importPage } from "./importPage";
import type { AgentTarget } from "../src/mygo";
import type * as Interaction from "../src/interaction";
import * as chatMarkdown from "../src/chatMarkdown";
import { forgetChats } from "../src/chatMemory";
import activityWordsTable from "../src/activityWords.json";
import { liveStepLabel, summarizeWorkSteps, type ActivityStepLike } from "../src/activityWords";
import { changeChatShowDetails, chatShowDetails, onChatShowDetailsChanged } from "../src/chatPreference";
import { webPaneMenu } from "../src/web/desk";

mock.module("../src/chatMarkdown", () => ({
 ...chatMarkdown,
 markdown: (text: string) => {
  const body = document.createElement("div");
  body.className = "chat-markdown";
  body.textContent = text;
  // ":::details" is a disclosure without an id of its own.
  if (text.includes(":::details")) body.append(document.createElement("details"));
  return body;
 },
 inlineMarkdown: (text: string) => {
  const span = document.createElement("span");
  span.textContent = text;
  return span;
 },
}));

type Answer = (...args: unknown[]) => unknown;
const doc = new FakeDocument();
const G = globalThis as Record<string, unknown>;
const saved: Record<string, unknown> = {};
const stored = new Map<string, string>();
const listeners = new Map<string, Set<(payload: unknown) => void>>();
let answers: Record<string, Answer> = {};
let page: typeof Interaction;
let lastPaneMenuOptions: Record<string, unknown> | null = null;

async function settle() {
 for (let i = 0; i < 30; i++) await new Promise<void>(resolve => setImmediate(resolve));
}

const target = { machineID: "m1", session: "", paneID: "p1" } as unknown as AgentTarget;
function makePage(over: Record<string, unknown> = {}) {
 return JSON.stringify({ after: "a1", session_id: "s1", entries: [], ...over });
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
   setTimeout: (run: () => void, ms = 0) => (ms >= 1_000 ? 0 : realSetTimeout(run, ms)),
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
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  mygo: {
   callWith(method: string, args: unknown[]) { return this.call(method, ...args); },
   on: (name: string, l: (payload: unknown) => void) => {
    if (!listeners.has(name)) listeners.set(name, new Set());
    listeners.get(name)!.add(l);
    return () => listeners.get(name)!.delete(l);
   },
   once: () => () => {},
   call: (method: string, ...args: unknown[]) => {
    if (method === "Desk.PaneMenu") lastPaneMenuOptions = (args[0] as Record<string, unknown>) ?? null;
    const answer = answers[method];
    return answer ? Promise.resolve().then(() => answer(...args)) : new Promise(() => {});
   },
  },
 };
 for (const [k, v] of Object.entries(globals)) { saved[k] = G[k]; G[k] = v; }
 page = await importPage(() => import("../src/interaction"));
 const detail = doc.createElement("div");
 doc.body.append(detail);
 page.initInteraction(detail as unknown as HTMLElement, async () => doc.createElement("span") as unknown as HTMLElement, () => {});
});

afterAll(() => {
 page.closeInteraction();
 for (const [k, v] of Object.entries(saved)) G[k] = v;
});

beforeEach(() => {
 page.closeInteraction();
 forgetChats();
 stored.clear();
 lastPaneMenuOptions = null;
 doc.visibilityState = "visible";
});

function setupChat(transcript: string | (() => string), viewOver: Record<string, unknown> = {}) {
 stored.set("chat.ompOpensIn", "chat");
 answers = {
  "Desk.OpenAgentView": (_target: unknown, token: unknown) => ({
   token, paneID: "p1", name: "shop-helper", harness: "omp", heading: "Shop helper",
   group: "idle", status: "idle", guest: false, guestGram: false, plainTerminal: false,
   askForm: false, topicSessions: [], ...viewOver,
  }),
  "Desk.TopicsAvailable": () => false,
  "Desk.PaneMuted": () => false,
  "Desk.ChatTranscript": typeof transcript === "function" ? transcript : () => transcript,
  "Desk.SavedPrompts": () => [],
  "Desk.CloseAgentView": () => undefined,
  "Desk.PaneMenu": () => true,
 };
}

test("shared activity-words.json conformance cases all pass", () => {
 expect(activityWordsTable.cases.length).toBeGreaterThanOrEqual(30);
 for (const tc of activityWordsTable.cases) {
  if ("expectLive" in tc && typeof tc.expectLive === "string") {
   const liveIntent = "liveIntent" in tc && typeof tc.liveIntent === "string" ? tc.liveIntent : undefined;
   const liveDetail = "liveDetail" in tc && typeof tc.liveDetail === "string" ? tc.liveDetail : undefined;
   expect(liveStepLabel(tc.liveTool, tc.hasThoughts ?? false, liveIntent, liveDetail)).toBe(tc.expectLive);
  } else if ("expect" in tc && typeof tc.expect === "string") {
   const res = summarizeWorkSteps((tc.steps ?? []) as ActivityStepLike[], tc.hasThoughts ?? false);
   expect(res.text).toBe(tc.expect);
  } else {
   throw new Error(`Invalid test case: ${tc.name}`);
  }
 }
});

test("unknown and MCP tools never leak raw tool names in simple view", () => {
 const finished = summarizeWorkSteps([
  { tool: "secret_internal_tool_xyz" },
  { tool: "mcp__private_crm__fetch_customer" },
 ]);
 expect(finished.text).toBe("Used 2 tools");
 expect(finished.text).not.toContain("secret");
 expect(finished.text).not.toContain("crm");

 const live = liveStepLabel("secret_internal_tool_xyz");
 expect(live).toBe("Using a tool");
 expect(live).not.toContain("secret");
});

test("chatShowDetails defaults to false, remembers choice, and notifies subscribers", () => {
 expect(chatShowDetails()).toBe(false);
 const seen: boolean[] = [];
 const unsub = onChatShowDetailsChanged(v => seen.push(v));
 changeChatShowDetails(true);
 expect(chatShowDetails()).toBe(true);
 expect(stored.get("chat.showDetails")).toBe("true");
 expect(seen).toEqual([true]);

 changeChatShowDetails(false);
 expect(chatShowDetails()).toBe(false);
 expect(stored.get("chat.showDetails")).toBe("false");
 expect(seen).toEqual([true, false]);
 unsub();
});

test("simple view is default, hides raw tool details while collapsed, expands on click, and Show details toggles live", async () => {
 setupChat(makePage({
  entries: [
   { kind: "user", id: "u1", ts_ms: 1_000, text: "How did the shop do this month?" },
   { kind: "thinking", id: "th1", ts_ms: 1_100, text: "Let me inspect the sales files first." },
   { kind: "step", id: "s1", ts_ms: 1_200, tool: "read", intent: "Read /private/sales.csv", detail: "/private/sales.csv", status: "done" },
   { kind: "step", id: "s2", ts_ms: 1_300, tool: "fetch", intent: "Fetch stats", detail: "https://example.com/stats", status: "done" },
   { kind: "step", id: "s3", ts_ms: 1_400, tool: "bash", intent: "Run pytest", detail: "pytest -q", status: "failed" },
   { kind: "reply", id: "r1", ts_ms: 2_000, text: "December was your best month." },
  ],
 }));
 await page.selectInteraction(target);
 await settle();

 // Default is simple view: one quiet summary line, no separate Thought disclosure, failed step reported.
 const simpleDetails = doc.body.all().find(n => n.className === "chat-work-simple");
 expect(simpleDetails).toBeDefined();
 expect(simpleDetails!.dataset.failed).toBe("true");
 const summaryLine = simpleDetails!.all().find(n => n.className === "chat-work-simple-text");
 expect(summaryLine?.text()).toBe("Read a file, checked a web page, ran a command · 1 failed");
 expect(doc.body.all().some(n => n.className === "chat-work-steps")).toBe(false);

 // Clicking opens the steps list inside the disclosure (same step items as today).
 const tools = simpleDetails!.all().filter(n => n.className === "chat-tool");
 expect(tools).toHaveLength(3);

 // Pane menu exposes inChat + showDetails: false.
 const moreBtn = doc.body.all().find(n => n.tagName === "button" && n.getAttribute("aria-label") === "Agent actions")!;
 moreBtn.click();
 expect(lastPaneMenuOptions?.inChat).toBe(true);
 expect(lastPaneMenuOptions?.showDetails).toBe(false);

 // Toggling via paneActionChosen ("toggle-details") switches to Show details immediately.
 for (const l of listeners.get("paneActionChosen") ?? []) l({ paneID: "p1", action: "toggle-details" });
 await settle();
 expect(chatShowDetails()).toBe(true);
 expect(doc.body.all().some(n => n.className === "chat-work-simple")).toBe(false);
 expect(doc.body.all().some(n => n.className === "chat-work-steps")).toBe(true);
 expect(doc.body.all().some(n => n.className === "chat-thought")).toBe(true);
 expect(doc.body.text()).toContain("Worked for");
 expect(doc.body.text()).toContain("Read /private/sales.csv");

 // Toggling back restores simple view.
 for (const l of listeners.get("paneActionChosen") ?? []) l({ paneID: "p1", action: "toggle-details" });
 await settle();
 expect(chatShowDetails()).toBe(false);
 expect(doc.body.all().some(n => n.className === "chat-work-simple")).toBe(true);
});

test("while work runs, simple view prefers agent intent sentence, rejects raw commands, and hides duplicate working footer in both views", async () => {
 // Case 1: agent gives a plain sentence ("Run supplier stock check") -> shown once in simple view, footer hidden in both views when identical.
 setupChat(makePage({
  entries: [
   { kind: "user", id: "u1", ts_ms: 1_000, text: "Check the numbers" },
   { kind: "step", id: "s1", ts_ms: 1_200, tool: "bash", intent: "Run supplier stock check", detail: "python3 scripts/sync_stock.py --retry", status: "running" },
  ],
  working: { tool: "bash", intent: "Run supplier stock check", since_ms: 1_200 },
 }));
 await page.selectInteraction(target);
 await settle();

 expect(doc.body.all().find(n => n.className === "chat-work-simple-text")?.text()).toBe("Run supplier stock check");
 expect(doc.body.all().some(n => n.className === "chat-running-steps")).toBe(false);
 expect(doc.body.all().some(n => n.className === "chat-working")).toBe(false);

 // Switching to Show details reveals the running command and still hides the duplicate working footer because both say the same.
 changeChatShowDetails(true);
 await settle();
 // Find leaves these steps out: they stand in the full list as well (chatFind.ts).
 expect(doc.body.all().filter(n => n.className === "chat-running-steps").map(n => n.dataset.findSkip)).toEqual([""]);
 expect(doc.body.all().some(n => n.className === "chat-working")).toBe(false);

 // Case 2: raw command in intent ("pytest --verbose") -> simple view falls back to table ("Running a command"), still hiding footer.
 page.closeInteraction();
 changeChatShowDetails(false);
 setupChat(makePage({
  entries: [
   { kind: "user", id: "u1", ts_ms: 1_000, text: "Check the numbers" },
   { kind: "step", id: "s1", ts_ms: 1_200, tool: "bash", intent: "pytest --verbose", detail: "pytest --verbose", status: "running" },
  ],
  working: { tool: "bash", intent: "Finishing up", since_ms: 1_200 },
 }));
 await page.selectInteraction(target);
 await settle();
 expect(doc.body.all().find(n => n.className === "chat-work-simple-text")?.text()).toBe("Running a command");
 expect(doc.body.all().some(n => n.className === "chat-working")).toBe(false);

 // In Show details, when the working footer says something different from the running step, both remain visible.
 changeChatShowDetails(true);
 await settle();
 expect(doc.body.all().find(n => n.className === "chat-working-text")?.text()).toBe("Finishing up");
});

test("questions, stopped runs and failed runs are always visible in both simple and details views", async () => {
 setupChat(makePage({
  entries: [
   { kind: "user", id: "u1", ts_ms: 1_000, text: "Prepare the report" },
   { kind: "step", id: "s1", ts_ms: 1_100, tool: "read", status: "done" },
   { kind: "ask", id: "ask1", ts_ms: 1_200, questions: [{ question: "Include last year?", options: ["Yes", "No"], multi: false }] },
   { kind: "turn_end", id: "te1", ts_ms: 1_300, status: "aborted" },
   { kind: "turn_end", id: "te2", ts_ms: 1_400, status: "failed", error: "Network error" },
  ],
  pending_ask: { id: "ask1", answerable: true, questions: [{ question: "Include last year?", options: ["Yes", "No"], multi: false }] },
 }));
 await page.selectInteraction(target);
 await settle();

 const checkAlwaysVisible = () => {
  expect(doc.body.all().some(n => n.className === "chat-question")).toBe(true);
  expect(doc.body.text()).toContain("Include last year?");
  const failedRows = doc.body.all().filter(n => n.className === "chat-turn-failed");
  expect(failedRows).toHaveLength(2);
  expect(failedRows.map(r => r.text())).toEqual(["Stopped", "Failed · Network error"]);
 };

 // Simple view
 expect(chatShowDetails()).toBe(false);
 checkAlwaysVisible();

 // Details view
 changeChatShowDetails(true);
 await settle();
 checkAlwaysVisible();
});

test("webPaneMenu offers Show details / Hide details in chat for both owner and guest without leaking owner items", () => {
 const guestSimple = webPaneMenu({ paneID: "p1", plain: false, hasSelection: false, canShare: false, inChat: true, showDetails: false }, null);
 expect(guestSimple.map(e => e.label)).toContain("Show details");
 expect(guestSimple.map(e => e.label)).not.toContain("Share with someone");
 expect(guestSimple.map(e => e.label)).not.toContain("Close agent");

 const guestDetails = webPaneMenu({ paneID: "p1", plain: false, hasSelection: false, canShare: false, inChat: true, showDetails: true }, null);
 expect(guestDetails.map(e => e.label)).toContain("Hide details");

 const terminalMenu = webPaneMenu({ paneID: "p1", plain: true, hasSelection: false, canShare: false, inChat: true, showDetails: false }, null);
 expect(terminalMenu.map(e => e.label)).not.toContain("Show details");
});

test("unchanged poll keeps the same simple work DOM node attached (no rebuild per poll)", async () => {
 let seq = 0;
 setupChat(() => makePage({
  after: `a${++seq}`,
  entries: [
   { kind: "user", id: "u1", ts_ms: 1_000, text: "Check files" },
   { kind: "step", id: "s1", ts_ms: 1_100, tool: "read", status: "done" },
   { kind: "step", id: "s2", ts_ms: 1_200, tool: "read", status: "done" },
   { kind: "reply", id: "r1", ts_ms: 1_300, text: "All good." },
  ],
 }));
 await page.selectInteraction(target);
 await settle();

 const workBefore = doc.body.all().find(n => n.className.includes("chat-work-is-simple"))!;
 expect(workBefore).toBeDefined();

 // Trigger a redraw with unchanged data (same as an unchanged poll).
 page.refreshInteraction?.();
 await settle();
 const workAfter = doc.body.all().find(n => n.className.includes("chat-work-is-simple"))!;
 expect(workAfter).toBe(workBefore);
});

test("a block opened in a thought stays open when the first step arrives and in the other view (#1608)", async () => {
 const entries: Record<string, unknown>[] = [
  { kind: "user", id: "u1", ts_ms: 1_000, text: "Check the numbers" },
  { kind: "thinking", id: "th1", ts_ms: 1_100, text: "Plan\n:::details Why\nBecause.\n:::" },
 ];
 let seq = 0;
 setupChat(() => makePage({ after: `a${++seq}`, entries }));
 await page.selectInteraction(target);
 await settle();
 const block = () => doc.body.all().find(n => n.className === "chat-markdown" && n.text().startsWith("Plan"))!.all().find(n => n.tagName === "details")!;
 const first = block();
 first.open = true;

 entries.push({ kind: "step", id: "s1", ts_ms: 1_200, tool: "read", status: "done" });
 page.refreshInteraction?.();
 await settle();
 expect(doc.body.all().some(n => n.className === "chat-thought")).toBe(true);
 expect([block() === first, block().open]).toEqual([false, true]);

 changeChatShowDetails(true);
 await settle();
 expect(doc.body.all().some(n => n.className === "chat-work-steps")).toBe(true);
 expect(block().open).toBe(true);
 changeChatShowDetails(false);
});

test("regression #1471: thoughts-only row switches between Thinking and Thought when liveness changes", async () => {
 setupChat(makePage({
  entries: [
   { kind: "user", id: "u1", ts_ms: 1_000, text: "Check the numbers" },
   { kind: "thinking", id: "th1", ts_ms: 1_100, text: "Looking over the ledger." },
  ],
  working: { tool: "", intent: "", since_ms: 1_100 },
 }), { group: "working", status: "working" });
 await page.selectInteraction(target);
 await settle();

 expect(doc.body.all().find(n => n.className === "chat-work-simple-text")?.text()).toBe("Thinking");
 expect(doc.body.all().some(n => n.className.includes("working-dots"))).toBe(true);

 // Agent stops while the transcript snapshot is unchanged: row must become Thought without dots.
 page.interactionBoard({
  machineID: "m1",
  session: "",
  board: { sections: [{ key: "stopped", label: "Stopped", rows: [{ id: "p1", name: "shop-helper" }] }] },
 } as never);
 page.refreshInteraction?.();
 await settle();
 expect(doc.body.all().find(n => n.className === "chat-work-simple-text")?.text()).toBe("Thought");
 expect(doc.body.all().some(n => n.className.includes("working-dots"))).toBe(false);

 // Agent becomes live again: row must switch back to Thinking with dots.
 page.interactionBoard({
  machineID: "m1",
  session: "",
  board: { sections: [{ key: "working", label: "Working", rows: [{ id: "p1", name: "shop-helper" }] }] },
 } as never);
 page.refreshInteraction?.();
 await settle();
 expect(doc.body.all().find(n => n.className === "chat-work-simple-text")?.text()).toBe("Thinking");
 expect(doc.body.all().some(n => n.className.includes("working-dots"))).toBe(true);
});

test("regression #1472: live simple work row reports failed step counts", async () => {
 setupChat(makePage({
  entries: [
   { kind: "user", id: "u1", ts_ms: 1_000, text: "Sync stock" },
   { kind: "step", id: "s1", ts_ms: 1_100, tool: "bash", intent: "First try", status: "failed" },
   { kind: "step", id: "s2", ts_ms: 1_200, tool: "bash", intent: "Retry supplier check", detail: "python3 scripts/sync.py", status: "running" },
  ],
  working: { tool: "bash", intent: "Retry supplier check", since_ms: 1_200 },
 }), { group: "working", status: "working" });
 await page.selectInteraction(target);
 await settle();
 expect(doc.body.all().find(n => n.className === "chat-work-simple-text")?.text()).toBe("Retry supplier check · 1 failed");

 page.closeInteraction();
 setupChat(makePage({
  entries: [
   { kind: "user", id: "u1", ts_ms: 1_000, text: "Sync stock" },
   { kind: "step", id: "s1", ts_ms: 1_100, tool: "bash", status: "error" },
   { kind: "step", id: "s2", ts_ms: 1_150, tool: "bash", error: "exit 1", status: "done" },
   { kind: "step", id: "s3", ts_ms: 1_200, tool: "bash", intent: "Retry supplier check", status: "running" },
  ],
  working: { tool: "bash", intent: "Retry supplier check", since_ms: 1_200 },
 }), { group: "working", status: "working" });
 await page.selectInteraction(target);
 await settle();
 expect(doc.body.all().find(n => n.className === "chat-work-simple-text")?.text()).toBe("Retry supplier check · 2 failed");
});

test("regression #1473: live simple work row falls back to page.working sentence when no step is running", async () => {
 setupChat(makePage({
  entries: [
   { kind: "user", id: "u1", ts_ms: 1_000, text: "Check sales" },
   { kind: "step", id: "s1", ts_ms: 1_100, tool: "read", status: "done" },
  ],
  working: { tool: "", intent: "Checking December sales", since_ms: 1_200 },
 }), { group: "working", status: "working" });
 await page.selectInteraction(target);
 await settle();
 expect(doc.body.all().find(n => n.className === "chat-work-simple-text")?.text()).toBe("Checking December sales");
 expect(doc.body.all().some(n => n.className === "chat-working")).toBe(false);

 // Raw command in page.working still goes through the plain-sentence filter.
 page.closeInteraction();
 setupChat(makePage({
  entries: [
   { kind: "user", id: "u1", ts_ms: 1_000, text: "Check sales" },
   { kind: "step", id: "s1", ts_ms: 1_100, tool: "read", status: "done" },
  ],
  working: { tool: "bash", intent: "bun test", since_ms: 1_200 },
 }), { group: "working", status: "working" });
 await page.selectInteraction(target);
 await settle();
 expect(doc.body.all().find(n => n.className === "chat-work-simple-text")?.text()).toBe("Running a command");
});

test("regression #1474: raw commands matching step detail are rejected while ordinary find/make/go sentences stay allowed", async () => {
 expect(liveStepLabel("bash", false, "systemctl status nginx", "systemctl status nginx")).toBe("Running a command");
 expect(liveStepLabel("bash", false, "systemctl status", "systemctl status nginx")).toBe("Running a command");
 expect(liveStepLabel("bash", false, "uptime pretty", "uptime")).toBe("Running a command");
 expect(liveStepLabel("bash", false, "Find the slow query", "rg slow_query src/")).toBe("Find the slow query");
 expect(liveStepLabel("edit", false, "Make the header smaller", "src/header.css")).toBe("Make the header smaller");
 expect(liveStepLabel("read", false, "Go over the release notes", "README.md")).toBe("Go over the release notes");

 setupChat(makePage({
  entries: [
   { kind: "user", id: "u1", ts_ms: 1_000, text: "Check server" },
   { kind: "step", id: "s1", ts_ms: 1_100, tool: "bash", intent: "systemctl status nginx", detail: "systemctl status nginx", status: "running" },
  ],
  working: { tool: "bash", intent: "systemctl status nginx", since_ms: 1_100 },
 }), { group: "working", status: "working" });
 await page.selectInteraction(target);
 await settle();
 expect(doc.body.all().find(n => n.className === "chat-work-simple-text")?.text()).toBe("Running a command");
});

test("a command without a known detail shows as plain words (#1486)", async () => {
 setupChat(makePage({
  entries: [{ kind: "user", id: "u1", ts_ms: 1_000, text: "Build it" }],
  working: { tool: "bash", intent: "make build", since_ms: 1_200 },
 }), { group: "working", status: "working" });
 await page.selectInteraction(target);
 await settle();
 expect(doc.body.all().some(n => n.text().includes("make build"))).toBe(false);
});

test("a later work row does not take the sentence of an earlier background command (#1487)", async () => {
 setupChat(makePage({
  entries: [
   { kind: "user", id: "u1", ts_ms: 1_000, text: "Import the orders" },
   { kind: "step", id: "s1", ts_ms: 1_100, tool: "bash", intent: "Importing all orders", status: "running" },
   { kind: "reply", id: "r1", ts_ms: 1_200, text: "It runs in the background." },
   { kind: "thinking", id: "t1", ts_ms: 1_300, text: "What next?" },
  ],
  working: { tool: "bash", intent: "Importing all orders", since_ms: 1_100 },
 }), { group: "working", status: "working" });
 await page.selectInteraction(target);
 await settle();
 expect(doc.body.all().filter(n => n.className === "chat-work-simple-text").map(n => n.text())).toEqual(["Importing all orders", "Thinking"]);
});

test("the footer does not repeat the sentence of a background command above a reply (#1492)", async () => {
 setupChat(makePage({
  entries: [
   { kind: "user", id: "u1", ts_ms: 1_000, text: "Import the orders" },
   { kind: "step", id: "s1", ts_ms: 1_100, tool: "bash", intent: "Importing all orders", status: "running" },
   { kind: "reply", id: "r1", ts_ms: 1_200, text: "It runs in the background." },
  ],
  working: { tool: "bash", intent: "Importing all orders", since_ms: 1_100 },
 }), { group: "working", status: "working" });
 await page.selectInteraction(target);
 await settle();
 expect(doc.body.all().filter(n => n.className === "chat-work-simple-text").map(n => n.text())).toEqual(["Importing all orders"]);
 const footer = () => doc.body.all().find(n => n.className === "chat-working-text")?.text();
 expect(footer()).toBe("Working");

 // A board update with nothing new for this agent leaves it so (#1494).
 page.interactionBoard({
  machineID: "m1",
  session: "",
  board: { sections: [{ key: "working", label: "Working", rows: [{ id: "p1", name: "shop-helper" }] }] },
 } as never);
 expect(footer()).toBe("Working");
});

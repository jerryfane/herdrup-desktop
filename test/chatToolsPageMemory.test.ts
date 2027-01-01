import { afterAll, beforeAll, beforeEach, expect, mock, setDefaultTimeout, test } from "bun:test";
setDefaultTimeout(20_000);
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import DOMPurify from "dompurify";
import { FakeDocument, FakeElement } from "./fakeDom";
import { importPage } from "./importPage";
import type * as Interaction from "../src/interaction";
import { clearToolMemory } from "../src/chatToolsMemory";
import * as chatMarkdown from "../src/chatMarkdown";
import type { AgentTarget, TerminalPane } from "../src/mygo";

mock.module("../src/chatMarkdown", () => ({
 ...chatMarkdown,
 markdown: (text: string) => {
  const body = document.createElement("div");
  body.className = "chat-markdown";
  body.append(document.createTextNode(text));
  return body;
 },
}));

const doc = new FakeDocument();
const G = globalThis as Record<string, unknown>;
const saved: Record<string, unknown> = {};
let calls: { method: string; args: unknown[] }[] = [];
let answers: Record<string, (...args: unknown[]) => unknown> = {};
let eventHandlers = new Map<string, Set<(payload: unknown) => void>>();
let pageMod: typeof Interaction;
let toolsOverlayCSS = "";
let detailWidthPx = 1200;
let realOpen: typeof Terminal.prototype.open;
let realDispose: typeof Terminal.prototype.dispose;
let realFocus: typeof Terminal.prototype.focus;
let realWrite: typeof Terminal.prototype.write;
let realFit: typeof FitAddon.prototype.fit;
let savedPurifySanitize: unknown;
let terminalFocusCount = 0;

async function settle() {
 for (let i = 0; i < 40; i++) await new Promise<void>(resolve => setImmediate(resolve));
}

function emitEvent(name: string, payload: unknown) {
 for (const cb of eventHandlers.get(name) ?? []) cb(payload);
}

function findAll(root: FakeElement, selector: string): FakeElement[] {
 return root.all().filter(n => n !== root && n.matches(selector));
}

const preferences = new Map<string, string>();

beforeAll(async () => {
 (doc as unknown as { createDocumentFragment(): FakeElement }).createDocumentFragment = () => new FakeElement("#fragment", doc);
const origCreate = doc.createElement.bind(doc);
 doc.createElement = (tag: string) => {
  const node = origCreate(tag);
  (node as unknown as { cloneNode: () => FakeElement }).cloneNode = () => {
   const copy = origCreate(tag);
   copy.className = node.className;
   return copy;
  };
  const classes = () => new Set(node.className.split(" ").filter(Boolean));
  (node as unknown as { classList: Record<string, unknown> }).classList = {
   add: (...names: string[]) => {
    const s = classes();
    for (const n of names) s.add(n);
    node.className = [...s].join(" ");
   },
   remove: (...names: string[]) => {
    const s = classes();
    for (const n of names) s.delete(n);
    node.className = [...s].join(" ");
   },
   toggle: (name: string, force?: boolean) => {
    const s = classes();
    const on = force === undefined ? !s.has(name) : force;
    if (on) s.add(name); else s.delete(name);
    node.className = [...s].join(" ");
    return on;
   },
   contains: (name: string) => classes().has(name),
  };
  (node.style as unknown as { removeProperty?: (k: string) => void }).removeProperty = () => {};
  const origRemove = node.remove.bind(node);
  node.remove = () => {
   origRemove();
   if (doc.activeElement && !doc.activeElement.connected()) doc.activeElement = doc.body;
  };
  return node;
 };

 const globals: Record<string, unknown> = {
  document: doc,
  HTMLElement: FakeElement,
  HTMLButtonElement: FakeElement,
  HTMLDetailsElement: class {},
  HTMLInputElement: FakeElement,
  Node: FakeElement,
  window: Object.assign(doc.defaultView, {
   setTimeout,
   clearTimeout,
   setInterval,
   clearInterval,
   devicePixelRatio: 1,
   innerWidth: 1200,
   innerHeight: 800,
  }),
  innerWidth: 1200,
  innerHeight: 800,
  devicePixelRatio: 1,
  localStorage: {
   getItem: (key: string) => preferences.get(key) ?? null,
   setItem: (key: string, value: string) => preferences.set(key, value),
   removeItem: (key: string) => preferences.delete(key),
  },
  getComputedStyle: (el?: unknown) => ({
   getPropertyValue: (name: string) => {
    if (name === "--tools-overlay" && (el as FakeElement | undefined)?.className?.includes("chat-tools")) {
     return toolsOverlayCSS;
    }
    return "";
   },
  }),
  CSS: { escape: (text: string) => text },
  matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
  requestAnimationFrame: (run: () => void) => setImmediate(() => run(performance.now())),
  cancelAnimationFrame: (id: ReturnType<typeof setImmediate>) => clearImmediate(id),
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} },
  mygo: {
   callWith(method: string, args: unknown[]) { return this.call(method, ...args); },
   call: async (method: string, ...args: unknown[]) => {
    calls.push({ method, args });
    return answers[method]?.(...args);
   },
   on: (name: string, cb: (payload: unknown) => void) => {
    let set = eventHandlers.get(name);
    if (!set) { set = new Set(); eventHandlers.set(name, set); }
    set.add(cb);
    return () => { set?.delete(cb); };
   },
   once: () => () => {},
  },
 };
 for (const [k, v] of Object.entries(globals)) {
  saved[k] = G[k];
  G[k] = v;
 }

 realOpen = Terminal.prototype.open;
 realDispose = Terminal.prototype.dispose;
 realFocus = Terminal.prototype.focus;
 realWrite = Terminal.prototype.write;
 realFit = FitAddon.prototype.fit;
 savedPurifySanitize = (DOMPurify as unknown as { sanitize: unknown }).sanitize;
 (DOMPurify as unknown as { sanitize: (html: string) => string }).sanitize = (html: string) => html;

 Terminal.prototype.open = function (this: Terminal, parent: HTMLElement) {
  const fake = parent as unknown as FakeElement;
  fake.clientWidth = 600;
  fake.clientHeight = 320;
  const xterm = doc.createElement("div");
  xterm.className = "xterm";
  const screen = doc.createElement("div");
  screen.className = "xterm-screen";
  xterm.append(screen);
  fake.append(xterm);
  Object.defineProperty(this, "element", { configurable: true, value: xterm });
  Object.defineProperty(this, "onData", {
   configurable: true,
   value: () => ({ dispose: () => {} }),
  });
 };
 Terminal.prototype.dispose = function () {};
 Terminal.prototype.focus = function () { terminalFocusCount++; };
 Terminal.prototype.write = function () {};
 FitAddon.prototype.fit = function () {};

 pageMod = await importPage(() => import("../src/interaction"));
 const detail = doc.createElement("div");
 doc.body.append(detail);
 pageMod.initInteraction(detail as unknown as HTMLElement, async () => doc.createElement("span") as unknown as Element, () => {});
});

afterAll(() => {
 pageMod?.closeInteraction();
 Terminal.prototype.open = realOpen;
 Terminal.prototype.dispose = realDispose;
 Terminal.prototype.focus = realFocus;
 Terminal.prototype.write = realWrite;
 FitAddon.prototype.fit = realFit;
 (DOMPurify as unknown as { sanitize: unknown }).sanitize = savedPurifySanitize;
 for (const [k, v] of Object.entries(saved)) {
  if (v === undefined) delete G[k];
  else G[k] = v;
 }
});

function setupHandlers(opts: {
 terminals?: () => { panes: TerminalPane[]; supported: boolean } | Promise<{ panes: TerminalPane[]; supported: boolean }>;
 files?: Record<string, { name: string; mime: string; size: number; dataBase64: string }>;
} = {}) {
 answers = {
  "Desk.AccountState": () => ({ signedIn: false }),
  "Desk.OpenAgentView": (target: unknown, token: unknown) => {
   const t = target as AgentTarget;
   return {
    token,
    paneID: t.paneID,
    name: `agent-${t.paneID}`,
    harness: "omp",
    heading: `agent-${t.paneID}`,
    group: "idle",
    status: "Idle",
    guest: false,
    guestGram: false,
    plainTerminal: false,
    askForm: false,
    topicSessions: [],
   };
  },
  "Desk.OpenTerminalView": (target: unknown, token: unknown) => {
   const t = target as AgentTarget;
   return {
    token,
    paneID: t.paneID,
    name: `shell-${t.paneID}`,
    heading: `shell-${t.paneID}`,
    group: "terminal",
    status: "Terminal",
    guest: false,
    guestGram: false,
    plainTerminal: true,
    askForm: false,
    topicSessions: [],
   };
  },
  "Desk.CloseAgentView": () => undefined,
  "Desk.StartTerminal": () => undefined,
  "Desk.StopTerminal": () => undefined,
  "Desk.TerminalInput": () => undefined,
  "Desk.TerminalSize": () => undefined,
  "Desk.Terminals": () => opts.terminals ? opts.terminals() : { panes: [{ paneID: "pane-s1", label: "Build" }], supported: true },
  "Desk.ChatFileStat": () => {
   throw new Error("fs_read_range_unsupported");
  },
  "Desk.ChatFileRange": () => {
   throw new Error("fs_read_range_unsupported");
  },
  "Desk.ChatFile": (_token: unknown, path: unknown) => {
   const p = String(path);
   const f = opts.files?.[p];
   if (!f) throw new Error(`missing ${p}`);
   return f;
  },
  "Desk.ChatTranscript": () => JSON.stringify({
   after: "a1",
   session_id: "s1",
   entries: [
    { id: "u1", kind: "user", text: "Hello", ts_ms: 1_700_000_000_000, origin: "mine" },
    { id: "r1", kind: "reply", text: "Hi there", ts_ms: 1_700_000_001_000 },
   ],
  }),
  "Desk.TopicsAvailable": () => false,
  "Desk.PaneMuted": () => false,
  "Desk.SavedPrompts": () => [],
  "Voice.Settings": () => ({ listenEnabled: false, listenVoice: "", listenSpeed: 1 }),
  "Desk.ComposerAttachments": () => ({ chips: [] }),
 };
}

beforeEach(() => {
 pageMod.closeInteraction();
 emitEvent("state:changed", { phase: "idle" });
 clearToolMemory();
 preferences.clear();
 calls = [];
 terminalFocusCount = 0;
 toolsOverlayCSS = "";
 detailWidthPx = 1200;
 const agentDetail = doc.body.all().find(n => n.className.includes("agent-detail"));
 if (agentDetail) agentDetail.clientWidth = detailWidthPx;
});

function agentDetailEl(): FakeElement {
 return doc.body.all().find(n => n.className.includes("agent-detail"))!;
}

function toolsEl(): FakeElement | undefined {
 return agentDetailEl().all().find(n => n.className.includes("chat-tools"));
}

function toolsToggleBtn(): FakeElement {
 return agentDetailEl().all().find(n => n.className.includes("tools-toggle"))!;
}

const TOOL_ROW_LABEL: Record<"terminal" | "prompts" | "files", string> = {
 terminal: "Terminal",
 prompts: "Your messages",
 files: "Files",
};

function openToolInPanel(name: "terminal" | "prompts" | "files") {
 const existing = contentTabBtn(`tool:${name}`);
 if (existing) {
  existing.click();
  return;
 }
 const startPane = toolsEl()!.all().find(n => n.className.includes("panel-start") && n.tagName === "section");
 if (startPane?.hidden) {
  const addBtn = toolsEl()!.all().find(n => n.getAttribute("aria-label") === "Made in this chat");
  addBtn?.click();
 }
 const label = TOOL_ROW_LABEL[name];
 const row = toolsEl()!.all().find(n => n.className.includes("panel-other-row") && n.text() === label)!;
 row.click();
}

function contentTabBtn(tabId: string): FakeElement | undefined {
 const tab = toolsEl()?.all().find(n => n.dataset.tabId === tabId);
 return tab?.all().find(n => n.getAttribute("role") === "tab");
}

function toolTabBtn(name: "terminal" | "prompts" | "files"): FakeElement {
 return contentTabBtn(`tool:${name}`)!;
}

function previewTabBtn(path: string): FakeElement {
 const byId = contentTabBtn(`preview:${path}`);
 if (byId) return byId;
 const byPath = toolsEl()?.all().find(n => n.dataset.filePath === path);
 return byPath?.all().find(n => n.getAttribute("role") === "tab")!;
}

function closePanelBtn(): FakeElement {
 return toolsEl()!.all().find(n => n.getAttribute("aria-label") === "Close panel")!;
}

function terminalTabBtn(key: string): FakeElement | undefined {
 return toolsEl()?.all().find(n => n.getAttribute("role") === "tab" && n.dataset.terminalKey === key);
}

test("Your messages pages without inserting a spinner above the chat or replacing the current prompt", async () => {
 setupHandlers();
 const observer = G.IntersectionObserver;
 let enter: (() => void) | undefined;
 G.IntersectionObserver = class {
  constructor(private callback: (entries: { isIntersecting: boolean }[]) => void) {}
  observe(el: FakeElement) {
   if (el.className === "tool-history-status") enter = () => this.callback([{ isIntersecting: true }]);
  }
  disconnect() {}
  unobserve() {}
 };
 const older = Promise.withResolvers<string>();
 const message = (id: string) => ({ id, kind: "user", text: id, ts_ms: 1_700_000_000_000, origin: "mine" });
 answers["Desk.ChatTranscript"] = (_token, _after, before) => before ? older.promise
  : JSON.stringify({ after: "a1", before: "b1", session_id: "history", entries: [message("Recent")] });
 try {
  await pageMod.selectInteraction({ machineID: "m1", session: "", paneID: "history" });
  await settle();
  toolsToggleBtn().click();
  openToolInPanel("prompts");
  await settle();
  const top = agentDetailEl().all().find(n => n.classList.contains("chat-earlier"))!;
  const recent = findAll(toolsEl()!, ".tool-prompt-jump")[0]!;
  const before = [top.hidden, top.text()];
  enter!();
  await settle();
  expect(toolsEl()!.text()).toContain("Loading prompts…");
  expect([top.hidden, top.text()]).toEqual(before);
  older.resolve(JSON.stringify({ after: "a1", session_id: "history", entries: [message("Older")] }));
  await settle();
  const buttons = findAll(toolsEl()!, ".tool-prompt-jump");
  expect(buttons.map(b => b.text())).toEqual(["Recent", "Older"]);
  expect(buttons[0]).toBe(recent);
 } finally {
  older.resolve("");
  G.IntersectionObserver = observer;
 }
});

test("Keep panel open follows each wide chat, respects a close for this visit and preserves the agent's tab", async () => {
 setupHandlers();
 const visit = async (paneID: string) => {
  await pageMod.selectInteraction({ machineID: "m1", session: "", paneID });
  await settle();
 };
 preferences.set("chat.keepToolsOpen", "true");
 await visit("first");
 expect(toolsToggleBtn().getAttribute("aria-expanded")).toBe("true");
 expect(toolsEl()!.text()).toContain("Made in this chat");
 closePanelBtn().click();
 pageMod.showInteraction(false);
 pageMod.showInteraction(true);
 await settle();
 expect(toolsEl()!.hidden).toBe(true);
 const suspended = pageMod.suspendInteractionForReconnect()!;
 await pageMod.selectInteraction(suspended.target, undefined, suspended.plainTerminal, undefined, { rebuild: true });
 await settle();
 expect(toolsEl()?.hidden ?? true).toBe(true);

 await visit("second");
 expect(toolsEl()!.hidden).toBe(false);
 openToolInPanel("prompts");
 await settle();
 await visit("first");
 expect(toolsEl()!.hidden).toBe(false);
 await visit("second");
 expect(toolTabBtn("prompts").getAttribute("aria-selected")).toBe("true");

 toolsOverlayCSS = "1";
 agentDetailEl().clientWidth = 390;
 await visit("narrow");
 expect(toolsEl()?.hidden ?? true).toBe(true);
 toolsOverlayCSS = "";
 agentDetailEl().clientWidth = 1200;
 preferences.set("chat.keepToolsOpen", "false");
 await visit("first");
 expect(toolsEl()?.hidden ?? true).toBe(true);
});

test("A -> B -> A keeps right toolbar open on Terminal tab with the same shell, without stealing focus or sending input", async () => {
 setupHandlers();
 const agentA: AgentTarget = { machineID: "m1", session: "", paneID: "pane-a" };
 const agentB: AgentTarget = { machineID: "m1", session: "", paneID: "pane-b" };

 await pageMod.selectInteraction(agentA);
 await settle();

 // Open toolbar, switch to Terminal, select shell pane-s1.
 toolsToggleBtn().click();
 openToolInPanel("terminal");
 await settle();
 terminalTabBtn("pane-s1")!.click();
 await settle();
 expect(toolsEl()!.hidden).toBe(false);
 expect(toolTabBtn("terminal").getAttribute("aria-selected")).toBe("true");
 expect(terminalTabBtn("pane-s1")!.getAttribute("aria-selected")).toBe("true");

 // Switch to B: toolbar stays closed on B.
 await pageMod.selectInteraction(agentB);
 await settle();
 expect(toolsEl()?.hidden ?? true).toBe(true);

 // Prepare to check focus and sends on returning to A.
 const sendsBefore = calls.filter(c => c.method === "Desk.TerminalInput" || c.method === "Desk.SendPrompt").length;
 terminalFocusCount = 0;

 // Switch back to A: toolbar is open again on Terminal tab with pane-s1 selected.
 await pageMod.selectInteraction(agentA);
 await settle();

 expect(toolsEl()).toBeDefined();
 expect(toolsEl()!.hidden).toBe(false);
 expect(toolTabBtn("terminal").getAttribute("aria-selected")).toBe("true");
 expect(terminalTabBtn("pane-s1")?.getAttribute("aria-selected")).toBe("true");
 expect(terminalFocusCount).toBe(0);
 expect(calls.filter(c => c.method === "Desk.TerminalInput" || c.method === "Desk.SendPrompt").length).toBe(sendsBefore);
});

test("user close (X) forgets toolbar; Chat -> Terminal -> Chat preserves it", async () => {
 setupHandlers();
 const agentA: AgentTarget = { machineID: "m1", session: "", paneID: "pane-a" };
 const agentB: AgentTarget = { machineID: "m1", session: "", paneID: "pane-b" };

 await pageMod.selectInteraction(agentA);
 await settle();
 toolsToggleBtn().click();
 openToolInPanel("prompts");
 await settle();
 expect(toolsEl()!.hidden).toBe(false);

 // Switch Chat -> Terminal -> Chat on A: toolbar hides then reopens on Prompts.
 const termModeBtn = agentDetailEl().all().find(b => b.tagName === "button" && b.textContent === "Terminal")!;
 const chatModeBtn = agentDetailEl().all().find(b => b.tagName === "button" && b.textContent === "Chat")!;
 termModeBtn.click();
 await settle();
 expect(toolsEl()!.hidden).toBe(true);
 chatModeBtn.click();
 await settle();
 expect(toolsEl()!.hidden).toBe(false);
 expect(toolTabBtn("prompts").getAttribute("aria-selected")).toBe("true");

 // Close with X -> switch A -> B -> A -> stays closed.
 const closeBtn = closePanelBtn();
 closeBtn.click();
 await settle();
 expect(toolsEl()!.hidden).toBe(true);

 await pageMod.selectInteraction(agentB);
 await settle();
 await pageMod.selectInteraction(agentA);
 await settle();
 expect(toolsEl()?.hidden ?? true).toBe(true);
});

test("gone shell falls back quietly to Agent terminal and keeps toolbar open; list failure preserves choice", async () => {
 let mode: "with_shell" | "fail" | "without_shell" = "with_shell";
 setupHandlers({
  terminals: () => {
   if (mode === "fail") throw new Error("network down");
   if (mode === "without_shell") return { panes: [], supported: true };
   return { panes: [{ paneID: "pane-s1", label: "Build" }], supported: true };
  },
 });
 const agentA: AgentTarget = { machineID: "m1", session: "", paneID: "pane-a" };
 const agentB: AgentTarget = { machineID: "m1", session: "", paneID: "pane-b" };

 await pageMod.selectInteraction(agentA);
 await settle();
 toolsToggleBtn().click();
 openToolInPanel("terminal");
 await settle();
 terminalTabBtn("pane-s1")!.click();
 await settle();

 // List fails when returning to A: choice must NOT be dropped.
 mode = "fail";
 await pageMod.selectInteraction(agentB);
 await settle();
 await pageMod.selectInteraction(agentA);
 await settle();
 expect(toolsEl()!.hidden).toBe(false);

 // List succeeds on next visit: pane-s1 is still restored!
 mode = "with_shell";
 await pageMod.selectInteraction(agentB);
 await settle();
 await pageMod.selectInteraction(agentA);
 await settle();
 expect(terminalTabBtn("pane-s1")?.getAttribute("aria-selected")).toBe("true");

 // Now shell is gone: falls back quietly to Agent, toolbar stays open, no error notice.
 mode = "without_shell";
 await pageMod.selectInteraction(agentB);
 await settle();
 await pageMod.selectInteraction(agentA);
 await settle();
 expect(toolsEl()!.hidden).toBe(false);
 expect(toolTabBtn("terminal").getAttribute("aria-selected")).toBe("true");
 expect(terminalTabBtn("__agent__")?.getAttribute("aria-selected")).toBe("true");
 const notice = toolsEl()!.all().find(n => n.className === "ctt-notice");
 expect(notice?.hidden).toBe(true);
});

test("phone-width screen restores nothing visible, but remembers terminal for when opened", async () => {
 setupHandlers();
 const agentA: AgentTarget = { machineID: "m1", session: "", paneID: "pane-a" };
 const agentB: AgentTarget = { machineID: "m1", session: "", paneID: "pane-b" };

 await pageMod.selectInteraction(agentA);
 await settle();
 toolsToggleBtn().click();
 openToolInPanel("terminal");
 await settle();
 terminalTabBtn("pane-s1")!.click();
 await settle();

 // Switch to B, then narrow to phone width, then return to A.
 await pageMod.selectInteraction(agentB);
 await settle();
 toolsOverlayCSS = "1";
 agentDetailEl().clientWidth = 390;

 await pageMod.selectInteraction(agentA);
 await settle();
 // Nothing visible restored over chat.
 expect(toolsEl()?.hidden ?? true).toBe(true);

 // Opening the toolbar manually restores Terminal tab with pane-s1.
 toolsToggleBtn().click();
 await settle();
 expect(toolsEl()!.hidden).toBe(false);
 expect(toolTabBtn("terminal").getAttribute("aria-selected")).toBe("true");
 expect(terminalTabBtn("pane-s1")?.getAttribute("aria-selected")).toBe("true");
});

test("ChatToolRouter agent request wins over restored tab", async () => {
 setupHandlers({
  files: {
   "/work/report.md": { name: "report.md", mime: "text/markdown", size: 12, dataBase64: btoa("# Report\n") },
  },
 });
 const agentA: AgentTarget = { machineID: "m1", session: "", paneID: "pane-a" };
 const agentB: AgentTarget = { machineID: "m1", session: "", paneID: "pane-b" };

 await pageMod.selectInteraction(agentA);
 await settle();
 toolsToggleBtn().click();
 openToolInPanel("terminal");
 await settle();
 terminalTabBtn("pane-s1")!.click();
 await settle();

 // Switch to B, emit pane.tool_requested for A to show /work/report.md, switch back to A.
 await pageMod.selectInteraction(agentB);
 await settle();
 emitEvent("pane:tool-requested", {
  machineID: "m1",
  session: "",
  paneID: "pane-a",
  tool: "preview",
  path: "/work/report.md",
  requestedAtMs: 100,
 });

 await pageMod.selectInteraction(agentA);
 await settle();
 expect(toolsEl()!.hidden).toBe(false);
 expect(previewTabBtn("/work/report.md").getAttribute("aria-selected")).toBe("true");
 expect(calls.some(c => c.method === "Desk.ChatFile" && c.args[1] === "/work/report.md")).toBe(true);
});

test("same paneID on two machines never mixes, and a searched list without the agent keeps its toolbar", async () => {
 setupHandlers();
 const m1p1: AgentTarget = { machineID: "m1", session: "", paneID: "p1" };
 const m2p1: AgentTarget = { machineID: "m2", session: "", paneID: "p1" };

 await pageMod.selectInteraction(m1p1);
 await settle();
 toolsToggleBtn().click();
 openToolInPanel("files");
 await settle();

 // Same paneID on m2 starts closed.
 await pageMod.selectInteraction(m2p1);
 await settle();
 expect(toolsEl()?.hidden ?? true).toBe(true);

 // Returning to m1/p1 restores Files tab.
 await pageMod.selectInteraction(m1p1);
 await settle();
 expect(toolsEl()?.hidden).toBe(false);
 expect(toolTabBtn("files").getAttribute("aria-selected")).toBe("true");

 // Switch away; the board lists only the agents a search matches, so p1 missing is not p1 gone.
 await pageMod.selectInteraction(m2p1);
 await settle();
 pageMod.interactionBoard({
  machineID: "m1",
  session: "",
  board: { sections: [{ key: "idle", label: "Idle", rows: [{ id: "p-other" }] }] },
 } as never);

 await pageMod.selectInteraction(m1p1);
 await settle();
 expect(toolsEl()?.hidden).toBe(false);
 expect(toolTabBtn("files").getAttribute("aria-selected")).toBe("true");
});

test("a page in the panel runs on across A -> B -> A, and ends with the panel or the machine", async () => {
 setupHandlers();
 const opened: string[] = [], closed: string[] = [];
 const handle = (token: string) => ({ token, url: `herdrup-page://${token}/m.html`, origin: "", entryPath: "m.html", version: "v" });
 answers["Desk.OpenInteractivePage"] = () => { const token = `page-${opened.length}`; opened.push(token); return handle(token); };
 answers["Desk.ResumeInteractivePage"] = (_view: unknown, _path: unknown, token: unknown) => handle(token as string);
 answers["Desk.CloseInteractivePage"] = (token: unknown) => { closed.push(token as string); };
 const agent = (paneID: string): AgentTarget => ({ machineID: "m1", session: "", paneID });
 const show = async (paneID: string) => { await pageMod.selectInteraction(agent(paneID)); await settle(); };
 const openPage = async (paneID: string) => {
  emitEvent("pane:tool-requested", { machineID: "m1", session: "", paneID, tool: "preview", path: "/work/m.html", requestedAtMs: 50 });
  await settle();
 };
 const frames = () => agentDetailEl().all().filter(n => n.tagName.toLowerCase() === "iframe");

 await show("pane-a");
 await openPage("pane-a");
 expect(opened.length).toBe(1);
 const frame = frames()[0]!, panel = toolsEl()!;
 await show("pane-b");
 expect(frames().length === 1 && frames()[0] === frame).toBe(true);
 expect(panel.hidden).toBe(true);
 expect(panel.className).toBe("chat-tools-kept");
 await show("pane-a");
 expect(frames().length === 1 && frames()[0] === frame).toBe(true);
 expect(toolsEl() === panel).toBe(true);
 expect(panel.hidden).toBe(false);
 expect([opened.length, closed.length]).toEqual([1, 0]);

 // Another file asked for while the chat was closed: the page keeps its tab, and runs on.
 await show("pane-b");
 emitEvent("pane:tool-requested", { machineID: "m1", session: "", paneID: "pane-a", tool: "preview", path: "/work/other.html", requestedAtMs: 60 });
 await show("pane-a");
 expect([opened.length, closed.length, frames().length, frames().includes(frame)]).toEqual([2, 0, 2, true]);
 expect(toolsEl()!.all().filter(n => n.classList.contains("panel-tab-label")).map(n => n.textContent)).toEqual(["M", "Other"]);

 // The answer whether a website may open comes after its chat was left: the page waits for the next visit.
 let allow = (_: boolean) => {};
 answers["Desk.SiteSupported"] = () => new Promise<boolean>(resolve => { allow = resolve; });
 await show("pane-b");
 emitEvent("pane:tool-requested", { machineID: "m1", session: "", paneID: "pane-a", tool: "browser", url: "http://localhost:5173", requestedAtMs: 65 });
 await show("pane-a");
 await show("pane-b");
 let resumed = 0;
 const resume = answers["Desk.ResumeInteractivePage"]!;
 answers["Desk.ResumeInteractivePage"] = (...args) => { resumed++; return resume(...args); };
 allow(true);
 await settle();
 expect(resumed).toBe(0);
 expect([opened.length, closed.length, frames().length, frames().includes(frame)]).toEqual([2, 0, 2, true]);
 answers["Desk.ResumeInteractivePage"] = resume;

 // A website asked for that may not open changes nothing: the last visit comes back as it was.
 answers["Desk.SiteSupported"] = () => false;
 await show("pane-b");
 emitEvent("pane:tool-requested", { machineID: "m1", session: "", paneID: "pane-a", tool: "browser", url: "http://localhost:5173", requestedAtMs: 70 });
 await show("pane-a");
 if (toolsToggleBtn().getAttribute("aria-expanded") !== "true") toolsToggleBtn().click();
 await settle();
 const tabs = toolsEl()!.all().filter(n => n.classList.contains("panel-tab-btn"));
 expect(tabs.map(n => n.getAttribute("aria-selected"))).toEqual(["false", "true"]);
 expect([opened.length, closed.length, frames().includes(frame)]).toEqual([2, 0, true]);

 // Closed by hand: the panel is forgotten, so nothing runs on.
 closePanelBtn().click();
 await show("pane-b");
 expect(frames().length).toBe(0);
 expect(closed.sort()).toEqual(["page-0", "page-1"]);

 // At most three run on; forgetting the machine ends them.
 for (const pane of ["pane-a", "pane-c", "pane-d", "pane-e"]) { await show(pane); await openPage(pane); }
 await show("pane-b");
 expect(frames().length).toBe(3);
 clearToolMemory();
 await settle();
 expect(frames().length).toBe(0);
 expect(closed.length).toBe(opened.length);
});

test("a page stopped for holding the app stays stopped across A -> B -> A, until Reload", async () => {
 setupHandlers();
 const asks: unknown[] = [];
 answers["Desk.OpenInteractivePage"] = (_view: unknown, _path: unknown, asked: unknown) => {
  asks.push(asked);
  if (!asked) throw new Error("herdrup stopped responding while this was open, so it was stopped.");
  return { token: "page-0", url: "herdrup-page://page-0/m.html", origin: "", entryPath: "m.html", version: "v" };
 };
 const show = async (paneID: string) => { await pageMod.selectInteraction({ machineID: "m1", session: "", paneID }); await settle(); };
 const frames = () => agentDetailEl().all().filter(n => n.tagName.toLowerCase() === "iframe");

 await show("pane-a");
 emitEvent("pane:tool-requested", { machineID: "m1", session: "", paneID: "pane-a", tool: "preview", path: "/work/m.html", requestedAtMs: 50 });
 await settle();
 await show("pane-b");
 await show("pane-a");
 expect(asks).toEqual([false, false]);
 expect(frames().length).toBe(0);
 agentDetailEl().all().find(n => n.tagName.toLowerCase() === "button" && n.textContent === "Reload")!.click();
 await settle();
 expect(asks).toEqual([false, false, true]);
 expect(frames().length).toBe(1);
});

test("a page that crashed starts over when its chat is opened again", async () => {
 setupHandlers();
 const opened: string[] = [], closed: string[] = [];
 const handle = (token: string) => ({ token, url: `herdrup-page://${token}/m.html`, origin: "", entryPath: "m.html", version: "v" });
 answers["Desk.OpenInteractivePage"] = () => { const token = `page-${opened.length}`; opened.push(token); return handle(token); };
 answers["Desk.ResumeInteractivePage"] = (_view: unknown, _path: unknown, token: unknown) => handle(token as string);
 answers["Desk.CloseInteractivePage"] = (token: unknown) => { closed.push(token as string); };
 const show = async (paneID: string) => { await pageMod.selectInteraction({ machineID: "m1", session: "", paneID }); await settle(); };
 const crash = () => window.dispatchEvent(Object.assign(new Event("message"), { data: { __herdrupPage: 1, type: "crashed", reason: "x" }, origin: "null" }));

 await show("pane-a");
 emitEvent("pane:tool-requested", { machineID: "m1", session: "", paneID: "pane-a", tool: "preview", path: "/work/m.html", requestedAtMs: 50 });
 await settle();
 crash();
 await show("pane-b");
 expect(closed).toEqual(["page-0"]);
 await show("pane-a");
 expect([opened.length, closed.length]).toEqual([2, 1]);

 // The same when it crashes while its chat is closed.
 await show("pane-b");
 expect(closed.length).toBe(1);
 crash();
 await show("pane-a");
 expect([opened.length, closed]).toEqual([3, ["page-0", "page-1"]]);
});

test("Preview tab restores open machine file via Desk.ChatFile, and skips restoring empty Preview", async () => {
 setupHandlers({
  files: {
   "/work/notes.md": { name: "notes.md", mime: "text/markdown", size: 11, dataBase64: btoa("# Notes\n") },
  },
 });
 const agentA: AgentTarget = { machineID: "m1", session: "", paneID: "pane-a" };
 const agentB: AgentTarget = { machineID: "m1", session: "", paneID: "pane-b" };

 // Empty start page (no open tabs / no preview file) on A -> B -> A stays closed.
 await pageMod.selectInteraction(agentA);
 await settle();
 toolsToggleBtn().click();
 await settle();
 expect(toolsEl()!.hidden).toBe(false);
 expect(toolsEl()!.all().some(n => n.className.includes("panel-start-title"))).toBe(true);
 await pageMod.selectInteraction(agentB);
 await settle();
 await pageMod.selectInteraction(agentA);
 await settle();
 expect(toolsEl()?.hidden ?? true).toBe(true);

 // Machine file preview via link/router on A -> B -> A restores /work/notes.md.
 emitEvent("pane:tool-requested", {
  machineID: "m1",
  session: "",
  paneID: "pane-a",
  tool: "preview",
  path: "/work/notes.md",
  requestedAtMs: 50,
 });
 await settle();
 expect(toolsEl()!.hidden).toBe(false);
 calls = [];

 await pageMod.selectInteraction(agentB);
 await settle();
 await pageMod.selectInteraction(agentA);
 await settle();
 expect(toolsEl()!.hidden).toBe(false);
 expect(previewTabBtn("/work/notes.md").getAttribute("aria-selected")).toBe("true");
 expect(calls.some(c => c.method === "Desk.ChatFile" && c.args[1] === "/work/notes.md")).toBe(true);
});

test("#1263: A -> B -> A with default Agent terminal selected mounts and starts the agent terminal in the panel", async () => {
 setupHandlers();
 const agentA: AgentTarget = { machineID: "m1", session: "", paneID: "pane-a" };
 const agentB: AgentTarget = { machineID: "m1", session: "", paneID: "pane-b" };

 await pageMod.selectInteraction(agentA);
 await settle();
 toolsToggleBtn().click();
 openToolInPanel("terminal");
 await settle();
 expect(terminalTabBtn("__agent__")?.getAttribute("aria-selected")).toBe("true");

 await pageMod.selectInteraction(agentB);
 await settle();
 calls = [];
 terminalFocusCount = 0;

 await pageMod.selectInteraction(agentA);
 await settle();

 expect(toolsEl()!.hidden).toBe(false);
 expect(toolTabBtn("terminal").getAttribute("aria-selected")).toBe("true");
 expect(terminalTabBtn("__agent__")?.getAttribute("aria-selected")).toBe("true");
 const agentSlot = toolsEl()!.all().find(n => n.getAttribute("role") === "tabpanel" && n.dataset.paneId === "pane-a");
 expect(agentSlot).toBeDefined();
 expect(agentSlot!.children.length).toBeGreaterThan(0);
 expect(agentSlot!.all().some(n => n.className.includes("xterm"))).toBe(true);
 expect(calls.filter(c => c.method === "Desk.StartTerminal").length).toBe(1);
 expect(terminalFocusCount).toBe(0);
});

test("#1264: closing and reopening the toolbar keeps the shown shell and preview file across A -> B -> A", async () => {
 setupHandlers({
  files: {
   "/work/notes.md": { name: "notes.md", mime: "text/markdown", size: 11, dataBase64: btoa("# Notes\n") },
  },
 });
 const agentA: AgentTarget = { machineID: "m1", session: "", paneID: "pane-a" };
 const agentB: AgentTarget = { machineID: "m1", session: "", paneID: "pane-b" };

 // Shell: select pane-s1, close via toggle, reopen via toggle, switch A -> B -> A.
 await pageMod.selectInteraction(agentA);
 await settle();
 toolsToggleBtn().click();
 openToolInPanel("terminal");
 await settle();
 terminalTabBtn("pane-s1")!.click();
 await settle();

 toolsToggleBtn().click();
 await settle();
 expect(toolsEl()!.hidden).toBe(true);
 toolsToggleBtn().click();
 await settle();
 expect(toolsEl()!.hidden).toBe(false);

 await pageMod.selectInteraction(agentB);
 await settle();
 await pageMod.selectInteraction(agentA);
 await settle();
 expect(toolsEl()!.hidden).toBe(false);
 expect(toolTabBtn("terminal").getAttribute("aria-selected")).toBe("true");
 expect(terminalTabBtn("pane-s1")?.getAttribute("aria-selected")).toBe("true");

 // Preview: open /work/notes.md, close via toggle, reopen via toggle, switch A -> B -> A.
 emitEvent("pane:tool-requested", {
  machineID: "m1",
  session: "",
  paneID: "pane-a",
  tool: "preview",
  path: "/work/notes.md",
  requestedAtMs: 60,
 });
 await settle();
 expect(previewTabBtn("/work/notes.md").getAttribute("aria-selected")).toBe("true");

 toolsToggleBtn().click();
 await settle();
 expect(toolsEl()!.hidden).toBe(true);
 toolsToggleBtn().click();
 await settle();
 expect(toolsEl()!.hidden).toBe(false);
 calls = [];

 await pageMod.selectInteraction(agentB);
 await settle();
 await pageMod.selectInteraction(agentA);
 await settle();
 expect(toolsEl()!.hidden).toBe(false);
 expect(previewTabBtn("/work/notes.md").getAttribute("aria-selected")).toBe("true");
 expect(calls.some(c => c.method === "Desk.ChatFile" && c.args[1] === "/work/notes.md")).toBe(true);
});

test("#1265: Dismiss hides the terminal list-failure notice while a remembered shell is still restoring", async () => {
 let failList = false;
 setupHandlers({
  terminals: () => {
   if (failList) throw new Error("network down");
   return { panes: [{ paneID: "pane-s1", label: "Build" }], supported: true };
  },
 });
 const agentA: AgentTarget = { machineID: "m1", session: "", paneID: "pane-a" };
 const agentB: AgentTarget = { machineID: "m1", session: "", paneID: "pane-b" };

 await pageMod.selectInteraction(agentA);
 await settle();
 toolsToggleBtn().click();
 openToolInPanel("terminal");
 await settle();
 terminalTabBtn("pane-s1")!.click();
 await settle();

 failList = true;
 await pageMod.selectInteraction(agentB);
 await settle();
 await pageMod.selectInteraction(agentA);
 await settle();

 const notice = toolsEl()!.all().find(n => n.className === "ctt-notice")!;
 expect(notice.hidden).toBe(false);
 const dismissBtn = notice.all().find(n => n.getAttribute("aria-label") === "Dismiss message")!;
 dismissBtn.click();
 expect(notice.hidden).toBe(true);
});

test("#1266: clicking the Preview tab loads a remembered preview file after returning to an agent on another tab", async () => {
 setupHandlers({
  files: {
   "/work/notes.md": { name: "notes.md", mime: "text/markdown", size: 11, dataBase64: btoa("# Notes\n") },
  },
 });
 const agentA: AgentTarget = { machineID: "m1", session: "", paneID: "pane-a" };
 const agentB: AgentTarget = { machineID: "m1", session: "", paneID: "pane-b" };

 await pageMod.selectInteraction(agentA);
 await settle();
 emitEvent("pane:tool-requested", {
  machineID: "m1",
  session: "",
  paneID: "pane-a",
  tool: "preview",
  path: "/work/notes.md",
  requestedAtMs: 70,
 });
 await settle();
 openToolInPanel("files");
 await settle();

 await pageMod.selectInteraction(agentB);
 await settle();
 calls = [];
 await pageMod.selectInteraction(agentA);
 await settle();
 expect(toolsEl()!.hidden).toBe(false);
 expect(toolTabBtn("files").getAttribute("aria-selected")).toBe("true");

 previewTabBtn("/work/notes.md").click();
 await settle();
 expect(previewTabBtn("/work/notes.md").getAttribute("aria-selected")).toBe("true");
 expect(calls.some(c => c.method === "Desk.ChatFile" && c.args[1] === "/work/notes.md")).toBe(true);
});

for (const outcome of ["loads", "fails"] as const) {
 test(`#1271: changing tabs while a preview is loading keeps its file across A -> B -> A (then it ${outcome})`, async () => {
  const file = (name: string) => ({ name, mime: "text/markdown", size: 4, dataBase64: btoa("# x\n") });
  const gate = Promise.withResolvers<void>();
  const files: Record<string, unknown> = { "/work/a.md": file("a.md") };
  Object.defineProperty(files, "/work/b.md", {
   get: () => gate.promise.then(() => {
    if (outcome === "fails") throw new Error("Machine unreachable");
    return file("b.md");
   }),
  });
  setupHandlers({ files } as Parameters<typeof setupHandlers>[0]);
  const agentA: AgentTarget = { machineID: "m1", session: "", paneID: "pane-a" };
  const agentB: AgentTarget = { machineID: "m1", session: "", paneID: "pane-b" };
  const show = async (path: string, requestedAtMs: number) => {
   emitEvent("pane:tool-requested", { machineID: "m1", session: "", paneID: "pane-a", tool: "preview", path, requestedAtMs });
   await settle();
  };
  await pageMod.selectInteraction(agentA);
  await settle();
  await show("/work/a.md", 80);
  await show("/work/b.md", 81);
  openToolInPanel("files");
  previewTabBtn("/work/b.md").click();
  gate.resolve();
  await settle();

  await pageMod.selectInteraction(agentB);
  await settle();
  calls = [];
  await pageMod.selectInteraction(agentA);
  await settle();
  expect(toolsEl()!.hidden).toBe(false);
  expect(previewTabBtn("/work/b.md").getAttribute("aria-selected")).toBe("true");
  expect(calls.filter(c => c.method === "Desk.ChatFile").map(c => c.args[1])).toContain("/work/b.md");
 });
}

// #1488: Chat's tools reopen the agent's stream without leaving Chat.
test("in Chat, 'Pane exited.' leaves the footer once the terminal reconnects", async () => {
 setupHandlers();
 await pageMod.selectInteraction({ machineID: "m1", session: "", paneID: "pane-a" });
 await settle();
 toolsToggleBtn().click();
 openToolInPanel("terminal");
 await settle();
 const footer = () => agentDetailEl().all().find(n => n.className === "interaction-status")!.text();
 const started = () => calls.filter(c => c.method === "Desk.StartTerminal");
 const frame = async (frame: object) => {
  const [token, streamID] = started().at(-1)!.args;
  emitEvent("terminal:changed", { token, streamID, frame });
  await settle();
 };
 await frame({ frame: "reset", epoch: 1, seq: 1, data_b64: "" });
 await frame({ frame: "exited", epoch: 1, seq: 2 });
 expect(footer()).toBe("Pane exited.");

 const before = started().length;
 toolsEl()!.all().find(n => n.getAttribute("aria-label") === "Reconnect terminal")!.click();
 await settle();
 expect(started()).toHaveLength(before + 1);
 await frame({ frame: "reset", epoch: 1, seq: 1, data_b64: "" });
 expect(footer()).toBe("");
});

test("idle state on startup or plain disconnect keeps remembered panel tabs, while revoked guest share forgets only that share", async () => {
 setupHandlers({
  files: {
   "/work/report.md": { name: "report.md", mime: "text/markdown", size: 12, dataBase64: btoa("# Report\n") },
  },
 });
 const ownerAgent: AgentTarget = { machineID: "m1", session: "", paneID: "pane-a" };
 const guestAgent: AgentTarget = { machineID: "guest:host-1/grant-1", session: "", paneID: "pane-a" };

 // Owner opens panel with a tab.
 await pageMod.selectInteraction(ownerAgent);
 await settle();
 toolsToggleBtn().click();
 openToolInPanel("files");
 await settle();
 expect(toolsEl()!.hidden).toBe(false);

 // Guest opens panel on its own share.
 await pageMod.selectInteraction(guestAgent);
 await settle();
 toolsToggleBtn().click();
 openToolInPanel("prompts");
 await settle();
 expect(toolsEl()!.hidden).toBe(false);

 // App startup / plain disconnect emits state:changed { phase: "idle" }.
 emitEvent("state:changed", { phase: "idle" });
 await settle();

 // Reconnecting / selecting owner agent must STILL restore remembered panel tabs!
 await pageMod.selectInteraction(ownerAgent);
 await settle();
 expect(toolsEl()!.hidden).toBe(false);
 expect(toolTabBtn("files").getAttribute("aria-selected")).toBe("true");

 // Guest share ends (availability === "lost"): forgets ONLY that guest share, not the owner machine.
 emitEvent("state:changed", {
  phase: "error",
  guest: {
   availability: "lost",
   access: { endpoint: { hostID: "host-1" }, guestID: "grant-1" },
   features: {},
  },
 });
 await settle();

 // Guest share no longer restores its panel.
 await pageMod.selectInteraction(guestAgent);
 await settle();
 expect(toolsEl()?.hidden ?? true).toBe(true);

 // Owner machine still remembers its panel.
 await pageMod.selectInteraction(ownerAgent);
 await settle();
 expect(toolsEl()!.hidden).toBe(false);
 expect(toolTabBtn("files").getAttribute("aria-selected")).toBe("true");
});

test("the message menu copies a reply's current text while its page runs inside it", async () => {
 setupHandlers();
 const agent: AgentTarget = { machineID: "m1", session: "", paneID: "pane-a" };
 let text = "First words, see /work/page.html";
 let menuID = "";
 const copied: unknown[] = [];
 answers["Desk.ChatTranscript"] = () => JSON.stringify({
  after: "a1", session_id: "s1", entries: [{ id: "r1", kind: "reply", text, ts_ms: 1_700_000_001_000 }],
 });
 answers["Desk.ChatMenu"] = id => { menuID = String(id); };
 answers["Desk.GramCopyText"] = value => { copied.push(value); };
 await pageMod.selectInteraction(agent);
 await settle();

 const article = () => agentDetailEl().all().find(n => n.tagName === "article" && n.dataset.id === "r1")!;
 const reply = article();
 findAll(reply, ".cf-inline-toggle")[0]!.click();
 await settle();
 expect(findAll(reply, ".cf-inline-toggle")[0]!.textContent).toBe("Hide");

 text = "Second words, see /work/page.html";
 for (const mode of ["Terminal", "Chat"]) {
  agentDetailEl().all().find(b => b.tagName === "button" && b.textContent === mode)!.click();
  await settle();
 }
 expect(article()).toBe(reply);
 expect(reply.text()).toContain("Second words");

 reply.dispatchEvent(new Event("contextmenu", { cancelable: true }));
 await settle();
 emitEvent("chat:menu", { id: menuID, item: "Copy as Markdown" });
 await settle();
 expect(copied).toEqual([text]);
});

import { afterAll, beforeAll, beforeEach, expect, mock, setDefaultTimeout, test } from "bun:test";
setDefaultTimeout(20_000);
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { FakeDocument, FakeElement } from "./fakeDom";
import { importPage } from "./importPage";
import type * as Interaction from "../src/interaction";
import type * as PromptLog from "../src/promptLog";
import type * as Terminals from "../src/terminals";
import { webPaneMenu } from "../src/web/desk";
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
let answers: Record<string, (...args: unknown[]) => unknown> = {};
let calls: { method: string; args: unknown[] }[] = [];
const listeners = new Map<string, Set<(payload: unknown) => void>>();
let pageMod: typeof Interaction;
let promptLogMod: typeof PromptLog;
let terminalsMod: typeof Terminals;

async function settle() {
 for (let i = 0; i < 40; i++) await new Promise<void>(resolve => setImmediate(resolve));
}

beforeAll(async () => {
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
  if (tag === "dialog") {
   node.show = () => { node.open = true; };
  }
  return node;
 };

 const globals: Record<string, unknown> = {
  document: doc,
  HTMLElement: FakeElement,
  HTMLButtonElement: class {},
  HTMLDetailsElement: class {},
  HTMLInputElement: class {},
  Node: FakeElement,
  window: Object.assign(doc.defaultView, { setTimeout, clearTimeout, setInterval, clearInterval, devicePixelRatio: 1, innerWidth: 1280, innerHeight: 800 }),
  innerWidth: 1280,
  innerHeight: 800,
  devicePixelRatio: 1,
  localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  getComputedStyle: () => ({ getPropertyValue: () => "" }),
  CSS: { escape: (text: string) => text },
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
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
   on: (name: string, fn: (payload: unknown) => void) => {
    let set = listeners.get(name);
    if (!set) listeners.set(name, set = new Set());
    set.add(fn);
    return () => { set!.delete(fn); };
   },
   once: () => () => {},
  },
 };
 for (const [k, v] of Object.entries(globals)) {
  saved[k] = G[k];
  G[k] = v;
 }
 pageMod = await importPage(() => import("../src/interaction"));
 promptLogMod = await importPage(() => import("../src/promptLog"));
 terminalsMod = await importPage(() => import("../src/terminals"));
 const detail = doc.createElement("div");
 detail.id = "detail";
 doc.body.append(detail);
 pageMod.initInteraction(detail as unknown as HTMLElement, async () => doc.createElement("span") as unknown as Element, () => {});
});

afterAll(() => {
 pageMod?.closeInteraction();
 promptLogMod?.updatePromptLog({ phase: "idle" } as never, null);
 for (const dialog of doc.body.all().filter(n => n.tagName === "dialog")) dialog.close();
 for (const [k, v] of Object.entries(saved)) {
  if (v === undefined) delete G[k];
  else G[k] = v;
 }
});

beforeEach(() => {
 pageMod.closeInteraction();
 promptLogMod.updatePromptLog({ phase: "idle" } as never, null);
 terminalsMod.resetTerminalsCache();
 for (const dialog of doc.body.all().filter(n => n.tagName === "dialog")) dialog.close();
 calls = [];
 answers = {};
});

function setupOwnerPromptLog(unread: number) {
 const now = Date.now();
 answers["Desk.MachineStatuses"] = () => [];
 answers["Desk.Peers"] = () => [];
 answers["Desk.PromptLog"] = () => ({
  machineID: "m1",
  session: "default",
  revision: 1,
  entries: Array.from({ length: unread }, (_, i) => ({
   id: `pl-${i + 1}`,
   terminal_id: `t-${i + 1}`,
   pane_id: `p-${i + 1}`,
   agent_name: `agent-${i + 1}`,
   via: "chat",
   author: "owner",
   state: "replied",
   read: false,
   needs_you: false,
   text: `Prompt ${i + 1}`,
   reply: `Reply ${i + 1}`,
   created_unix_ms: now - (i + 1) * 10_000,
   replied_unix_ms: now - i * 5_000,
  })),
  open: 0,
  unread,
  nextBeforeID: "",
 });
 promptLogMod.initPromptLog(() => {}, () => null);
 promptLogMod.updatePromptLog(
  { phase: "connected", machine: "Home" } as never,
  {
   machineID: "m1",
   session: "default",
   board: {
    sections: [{ key: "idle", label: "Idle", rows: [{ id: "p-1", terminalID: "t-1", title: "agent-1", initial: "A", tint: 0 }] }],
    archived: [],
   },
  } as never,
 );
}

test("A: Agents list top bar does not add a New terminal button, keeping search, New agent, and prompt history clock", () => {
 const mainSource = readFileSync(resolve(import.meta.dir, "../src/main.ts"), "utf8");
 const buildTopBarMatch = mainSource.match(/async function buildTopBar\(\)[\s\S]*?commitTopBar\([^)]*\);/);
 expect(buildTopBarMatch).not.toBeNull();
 const body = buildTopBarMatch![0];
 expect(body).not.toContain('barSlot("terminal"');
 expect(body).not.toContain("New terminal");
 expect(body).toContain('barSlot("magnifyingglass", "Search agents"');
 expect(body).toContain('barSlot("plus", "New agent"');
 expect(body).toContain("promptLogButton()");
});

test("B: Owner agent view bar (Chat and terminal-only Claude Code) shares the all-agents clock, live badge, and single popover with the list bar", async () => {
 setupOwnerPromptLog(3);
 const listClock = (await promptLogMod.promptLogButton()) as unknown as FakeElement;
 doc.body.append(listClock);
 await settle();

 answers["Desk.OpenAgentView"] = (_target: unknown, token: unknown) => ({
  token, paneID: "p-claude", name: "claude-bot", harness: "claude",
  heading: "claude-bot · claude", group: "idle", status: "Idle",
  guest: false, guestGram: false, plainTerminal: false, askForm: false, topicSessions: [],
 });
 answers["Desk.CloseAgentView"] = () => undefined;
 answers["Desk.TopicsAvailable"] = () => false;
 answers["Desk.PaneMuted"] = () => false;
 answers["Desk.SavedPrompts"] = () => [];
 answers["Desk.ComposerAttachments"] = () => ({ chips: [] });
 answers["Desk.OpenTerminal"] = () => ({ streamID: "s1" });
 answers["Desk.CloseTerminal"] = () => undefined;
 answers["Desk.Terminals"] = () => ({ panes: [], supported: true });
 answers["Voice.Settings"] = () => ({ listenEnabled: false, listenVoice: "", listenSpeed: 1 });
 answers["Symbols.Image"] = () => ({ width: 12, height: 12, dataURL: "data:image/png;base64," });

 await pageMod.selectInteraction({ machineID: "m1", session: "default", paneID: "p-claude" } as unknown as AgentTarget);
 await settle();

 const detail = doc.getElementById("detail")!;
 const agentClock = detail.all().find(n => n.classList.contains("prompt-log-button"))!;
 expect(agentClock).toBeDefined();
 expect(agentClock.classList.contains("agent-prompt-history-button")).toBe(false);
 expect(agentClock.hidden).toBe(false);
 expect(listClock.querySelector(".prompt-log-badge")?.textContent).toBe("3");
 expect(agentClock.querySelector(".prompt-log-badge")?.textContent).toBe("3");
 expect(agentClock.getAttribute("aria-label")).toBe("Prompt history, 3 waiting");

 // Opening from list, then from agent bar, keeps only one popover open.
 listClock.dispatchEvent(Object.assign(new Event("click"), { detail: 1 }));
 await settle();
 agentClock.dispatchEvent(Object.assign(new Event("click"), { detail: 1 }));
 await settle();
 const openDialogs = doc.body.all().filter(n => n.tagName === "dialog" && n.open);
 expect(openDialogs.length).toBe(1);
 expect(openDialogs[0]!.text()).toContain("Waiting on agents");
 openDialogs[0]!.close();

 // Terminal-only agent has no right toolbar, so More menu offers New terminal.
 await terminalsMod.refreshTerminals({ machineID: "m1", session: "default" }, { force: true });
 const moreBtn = detail.all().find(n => n.getAttribute("aria-label") === "Agent actions")!;
 moreBtn.click();
 await settle();
 const paneMenuCall = calls.find(c => c.method === "Desk.PaneMenu");
 expect(paneMenuCall).toBeDefined();
 expect((paneMenuCall!.args[0] as Record<string, unknown>).canNewTerminal).toBe(true);
 expect((paneMenuCall!.args[0] as Record<string, unknown>).canPromptHistory).toBeUndefined();
 listClock.remove();
});

test("Guest rule: shared-agent guests never see the all-agents clock or badge, keeping only per-agent clock when guest_tools is on", async () => {
 setupOwnerPromptLog(4);
 await settle();

 answers["Desk.OpenAgentView"] = (_target: unknown, token: unknown) => ({
  token, paneID: "p-guest", name: "shared-omp", harness: "omp",
  heading: "shared-omp · omp", group: "idle", status: "Idle",
  guest: true, guestGram: false, plainTerminal: false, askForm: false, topicSessions: [],
 });
 answers["Desk.CloseAgentView"] = () => undefined;
 answers["Desk.ChatTranscript"] = () => JSON.stringify({ after: "a1", session_id: "sg", entries: [] });
 answers["Desk.TopicsAvailable"] = () => false;
 answers["Desk.PaneMuted"] = () => false;
 answers["Desk.SavedPrompts"] = () => [];
 answers["Desk.ComposerAttachments"] = () => ({ chips: [] });
 answers["Desk.GuestChatAvailable"] = () => ({ available: true, ownerOrigin: false, guestTools: true });
 answers["Desk.State"] = () => ({ phase: "connected", guest: { features: { gram: false } } });
 answers["Voice.Settings"] = () => ({ listenEnabled: false, listenVoice: "", listenSpeed: 1 });
 answers["Symbols.Image"] = () => ({ width: 12, height: 12, dataURL: "data:image/png;base64," });

 await pageMod.selectInteraction({ machineID: "guest:h/g1", session: "", paneID: "p-guest" } as unknown as AgentTarget);
 await settle();

 const detail = doc.getElementById("detail")!;
 const clock = detail.all().find(n => n.classList.contains("prompt-log-button"))!;
 expect(clock).toBeDefined();
 expect(clock.classList.contains("agent-prompt-history-button")).toBe(true);
 expect(clock.querySelector(".prompt-log-badge")).toBeNull();
 clock.click();
 await settle();
 const openDialog = doc.body.all().find(n => n.tagName === "dialog" && n.open)!;
 expect(openDialog.classList.contains("agent-prompt-history")).toBe(true);
 expect(openDialog.text()).not.toContain("Waiting on agents");
 openDialog.close();
});

test("webPaneMenu exposes Agent prompt history and New terminal only for owners when requested, never for guests", () => {
 const ownerLabels = webPaneMenu(
  { paneID: "p1", plain: false, hasSelection: false, canShare: true, canPromptHistory: true, canNewTerminal: true },
  false,
  { avatar: false, close: true },
 ).map(e => e.separator ? "—" : e.label);
 expect(ownerLabels).toContain("Agent prompt history");
 expect(ownerLabels).toContain("New terminal");

 const plainOwnerLabels = webPaneMenu(
  { paneID: "t1", plain: true, hasSelection: false, canShare: false, canNewTerminal: true },
  false,
 ).map(e => e.separator ? "—" : e.label);
 expect(plainOwnerLabels).toContain("New terminal");

 const guestLabels = webPaneMenu(
  { paneID: "p1", plain: false, hasSelection: false, canShare: false, canPromptHistory: true, canNewTerminal: true },
  null,
 ).map(e => e.separator ? "—" : e.label);
 expect(guestLabels).not.toContain("Agent prompt history");
 expect(guestLabels).not.toContain("New terminal");
});

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { FakeDocument, type FakeElement } from "./fakeDom";
import { importPage } from "./importPage";
import type * as ChatToolTerminalsMod from "../src/chatToolTerminals";
import type { TerminalPane } from "../src/mygo";

type Handler = (...args: unknown[]) => unknown;
const G = globalThis as Record<string, unknown>;

interface MountedTerm {
 instance: Terminal;
 onData: ((data: string) => void)[];
 writes: string[];
 disposed: boolean;
 focused: number;
}

describe("ChatToolTerminals", () => {
 let doc: FakeDocument;
 let calls: { method: string; args: unknown[] }[];
 let handlers: Record<string, Handler>;
 let mountedTerms: MountedTerm[];
 let clipboardWrites: string[];
 let savedGlobals: Record<string, unknown>;
 let realOpen: typeof Terminal.prototype.open;
 let realDispose: typeof Terminal.prototype.dispose;
 let realFocus: typeof Terminal.prototype.focus;
 let realWrite: typeof Terminal.prototype.write;
 let realFit: typeof FitAddon.prototype.fit;
 let mod: typeof ChatToolTerminalsMod;

 const settle = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
 };

 beforeEach(async () => {
  doc = new FakeDocument();
  calls = [];
  handlers = {};
  mountedTerms = [];
  clipboardWrites = [];
  savedGlobals = {
   mygo: G.mygo,
   document: G.document,
   window: G.window,
   getComputedStyle: G.getComputedStyle,
   CSS: G.CSS,
   navigator: G.navigator,
   ResizeObserver: G.ResizeObserver,
  };
  G.document = doc;
  G.window = G;
  G.CSS = { escape: (v: string) => v };
  G.getComputedStyle = () => ({ getPropertyValue: () => "" });
  G.navigator = { clipboard: { writeText: async (t: string) => { clipboardWrites.push(t); } } };
  G.ResizeObserver = class {
   observe() {}
   disconnect() {}
  };
  G.mygo = {
   call: async (method: string, ...args: unknown[]) => {
    calls.push({ method, args });
    return handlers[method]?.(...args);
   },
   on: () => () => {},
   once: () => () => {},
  };

  realOpen = Terminal.prototype.open;
  realDispose = Terminal.prototype.dispose;
  realFocus = Terminal.prototype.focus;
  realWrite = Terminal.prototype.write;
  realFit = FitAddon.prototype.fit;

  Terminal.prototype.open = function (this: Terminal, parent: HTMLElement) {
   const rec: MountedTerm = { instance: this, onData: [], writes: [], disposed: false, focused: 0 };
   mountedTerms.push(rec);
   const fake = parent as unknown as FakeElement;
   fake.clientWidth = 600;
   fake.clientHeight = 320;
   fake.append(doc.createElement("div"));
   Object.defineProperty(this, "onData", {
    configurable: true,
    value: (cb: (d: string) => void) => {
     rec.onData.push(cb);
     return { dispose: () => {} };
    },
   });
  };
  Terminal.prototype.dispose = function (this: Terminal) {
   const rec = mountedTerms.find(t => t.instance === this);
   if (rec) rec.disposed = true;
  };
  Terminal.prototype.focus = function (this: Terminal) {
   const rec = mountedTerms.find(t => t.instance === this);
   if (rec) rec.focused++;
  };
  Terminal.prototype.write = function (this: Terminal, data: string | Uint8Array) {
   const rec = mountedTerms.find(t => t.instance === this);
   if (rec) rec.writes.push(typeof data === "string" ? data : new TextDecoder().decode(data));
  };
  FitAddon.prototype.fit = function () {};

  mod = await importPage(() => import("../src/chatToolTerminals"));
 });

 afterEach(() => {
  Terminal.prototype.open = realOpen;
  Terminal.prototype.dispose = realDispose;
  Terminal.prototype.focus = realFocus;
  Terminal.prototype.write = realWrite;
  FitAddon.prototype.fit = realFit;
  for (const [k, v] of Object.entries(savedGlobals)) G[k] = v;
 });

 test("lists scoped terminals, creates multiple shells, copies active pane ID, and isolates input per pane without duplicate streams or destroying shells", async () => {
  const existing: TerminalPane[] = [{ paneID: "pane-existing", terminalID: "pane-existing", label: "Build", workspaceID: "w1", tabID: "t1" }];
  let nextPane = 2;
  handlers = {
   "Desk.Terminals": () => [...existing],
   "Desk.OpenCreation": () => ({ machineID: "m1", session: "", host: "m1", hosts: [], agents: [], defaultAgent: "", recentDirs: [] }),
   "Desk.CreateTerminal": () => {
    const id = `pane-new-${nextPane++}`;
    const terminal: TerminalPane = { paneID: id, terminalID: id, label: `Terminal ${nextPane - 1}`, workspaceID: "w1", tabID: "t1" };
    existing.push(terminal);
    return { phase: "started", terminal, message: "" };
   },
   "Desk.CloseCreation": () => undefined,
   "Desk.OpenTerminalView": (target: unknown, token: unknown) => ({
    token,
    paneID: (target as { paneID: string }).paneID,
    name: "Shell",
    heading: "Shell",
    group: "terminal",
    status: "Terminal",
    guest: false,
    guestGram: false,
    askForm: false,
    topicSessions: [],
    plainTerminal: true,
   }),
   "Desk.StartTerminal": () => undefined,
   "Desk.StopTerminal": () => undefined,
   "Desk.TerminalInput": () => undefined,
   "Desk.TerminalSize": () => undefined,
   "Desk.CloseAgentView": () => undefined,
  };

  let agentReconnects = 0;
  let agentExpands = 0;
  let activeChanges = 0;
  const ctrl = new mod.ChatToolTerminals({
   target: { machineID: "m1", session: "", paneID: "pane-agent" },
   agentPaneID: "pane-agent",
   agentTitle: "My Agent",
   canType: true,
   canList: true,
   canCreate: true,
   reconnectAgent: () => { agentReconnects++; },
   expandAgent: () => { agentExpands++; },
   onActiveChange: () => { activeChanges++; },
  });
  doc.body.append(ctrl.element as unknown as FakeElement);
  ctrl.setVisible(true);
  await settle();

  // Agent tab + existing scoped terminal tab loaded.
  const tabs = () => (ctrl.element as unknown as FakeElement).all().filter(n => n.getAttribute("role") === "tab");
  expect(tabs().map(t => t.dataset.terminalKey)).toEqual(["__agent__", "pane-existing"]);
  expect(ctrl.isAgentSelected).toBe(true);
  expect(ctrl.activePaneID).toBe("pane-agent");

  // Copy active pane ID works for agent.
  const copyBtn = (ctrl.element as unknown as FakeElement).all().find(n => n.className === "ctt-copy")!;
  copyBtn.click();
  await settle();
  expect(clipboardWrites).toEqual(["pane-agent"]);

  // Agent reconnect and expand preserved when Agent tab is selected.
  const reconnectBtn = (ctrl.element as unknown as FakeElement).all().find(n => n.getAttribute("aria-label") === "Reconnect terminal")!;
  const expandBtn = (ctrl.element as unknown as FakeElement).all().find(n => n.tagName === "button" && n.all().some(c => c.textContent === "Full terminal"))!;
  reconnectBtn.click();
  expandBtn.click();
  expect(agentReconnects).toBe(1);
  expect(agentExpands).toBe(1);

  // Create two new shell panes via '+' button.
  const addBtn = (ctrl.element as unknown as FakeElement).all().find(n => n.className === "ctt-add")!;
  addBtn.click();
  await settle();
  expect(ctrl.activePaneID).toBe("pane-new-2");
  expect(ctrl.isAgentSelected).toBe(false);

  addBtn.click();
  await settle();
  expect(ctrl.activePaneID).toBe("pane-new-3");
  expect(tabs().map(t => t.dataset.terminalKey)).toEqual(["__agent__", "pane-existing", "pane-new-2", "pane-new-3"]);

  // Both openTerminalView calls used the tool-terminal: prefix and opened exactly 1 stream each.
  const opens = calls.filter(c => c.method === "Desk.OpenTerminalView");
  expect(opens.length).toBe(2);
  expect(String(opens[0]!.args[1]).startsWith(mod.TOOL_TERMINAL_TOKEN_PREFIX)).toBe(true);
  expect(String(opens[1]!.args[1]).startsWith(mod.TOOL_TERMINAL_TOKEN_PREFIX)).toBe(true);
  expect(calls.filter(c => c.method === "Desk.StartTerminal").length).toBe(2);

  // Copy pane ID now copies pane-new-3.
  copyBtn.click();
  await settle();
  expect(clipboardWrites).toEqual(["pane-agent", "pane-new-3"]);

  // Input isolation: typing on inactive pane-new-2 (mountedTerms[0]) sends NOTHING;
  // typing on active pane-new-3 (mountedTerms[1]) sends ONLY to pane-new-3's token/stream!
  mountedTerms[0]!.onData.forEach(cb => cb("wrong-pane\n"));
  mountedTerms[1]!.onData.forEach(cb => cb("right-pane\n"));
  await settle();
  const inputs = calls.filter(c => c.method === "Desk.TerminalInput");
  expect(inputs.length).toBe(1);
  expect(inputs[0]!.args[0]).toBe(opens[1]!.args[1]);
  expect(inputs[0]!.args[2]).toBe("right-pane\n");

  // Switching back to pane-new-2 reuses existing stream (no duplicate StartTerminal) and never calls CloseTerminal.
  ctrl.selectTab("pane-new-2");
  await settle();
  expect(calls.filter(c => c.method === "Desk.StartTerminal").length).toBe(2);
  expect(calls.filter(c => c.method === "Desk.CloseTerminal").length).toBe(0);

  // Hiding panel does NOT destroy shells or close views.
  ctrl.setVisible(false);
  await settle();
  expect(calls.filter(c => c.method === "Desk.CloseTerminal").length).toBe(0);
  expect(calls.filter(c => c.method === "Desk.CloseAgentView").length).toBe(0);

  // Typing while panel is hidden sends nothing.
  mountedTerms[0]!.onData.forEach(cb => cb("while-hidden\n"));
  await settle();
  expect(calls.filter(c => c.method === "Desk.TerminalInput").length).toBe(1);

  // Disposing releases local views via CloseAgentView, NEVER CloseTerminal.
  ctrl.dispose();
  await settle();
  expect(calls.filter(c => c.method === "Desk.CloseAgentView").length).toBe(2);
  expect(calls.filter(c => c.method === "Desk.CloseTerminal").length).toBe(0);
  expect(activeChanges).toBeGreaterThanOrEqual(3);
 });

 test("surfaces creation failure inline and enforces auth/capability downgrade", async () => {
  handlers = {
   "Desk.Terminals": () => [{ paneID: "pane-s1", terminalID: "pane-s1", label: "Shell 1", workspaceID: "w1", tabID: "t1" }],
   "Desk.OpenCreation": () => ({ machineID: "m1", session: "", host: "m1", hosts: [], agents: [], defaultAgent: "", recentDirs: [] }),
   "Desk.CreateTerminal": () => ({ phase: "failed", message: "pane.split refused by host" }),
   "Desk.CloseCreation": () => undefined,
   "Desk.OpenTerminalView": (target: unknown, token: unknown) => ({
    token,
    paneID: (target as { paneID: string }).paneID,
    name: "Shell 1",
    heading: "Shell 1",
    group: "terminal",
    status: "Terminal",
    guest: false,
    guestGram: false,
    askForm: false,
    topicSessions: [],
    plainTerminal: true,
   }),
   "Desk.StartTerminal": () => undefined,
   "Desk.CloseAgentView": () => undefined,
  };

  const ctrl = new mod.ChatToolTerminals({
   target: { machineID: "m1", session: "", paneID: "pane-agent" },
   agentPaneID: "pane-agent",
   agentTitle: "Agent",
   canType: true,
   canList: true,
   canCreate: true,
   reconnectAgent: () => {},
   expandAgent: () => {},
   onActiveChange: () => {},
  });
  ctrl.setVisible(true);
  await settle();

  // Trigger creation failure.
  const addBtn = (ctrl.element as unknown as FakeElement).all().find(n => n.className === "ctt-add")!;
  addBtn.click();
  await settle();
  const notice = (ctrl.element as unknown as FakeElement).all().find(n => n.className === "ctt-notice")!;
  const noticeText = (ctrl.element as unknown as FakeElement).all().find(n => n.className === "ctt-notice-text")!;
  expect(notice.hidden).toBe(false);
  expect(notice.getAttribute("role")).toBe("alert");
  expect(noticeText.textContent).toContain("pane.split refused by host");
  // Creation token was closed even on failure.
  expect(calls.filter(c => c.method === "Desk.CloseCreation").length).toBe(1);

  // Select Shell 1, then downgrade scope (canList=false, canCreate=false, canType=false).
  ctrl.selectTab("pane-s1");
  await settle();
  expect(ctrl.activePaneID).toBe("pane-s1");

  ctrl.setCapabilities({ canType: false, canList: false, canCreate: false });
  await settle();
  expect(ctrl.isAgentSelected).toBe(true);
  expect(addBtn.hidden).toBe(true);
  expect(calls.filter(c => c.method === "Desk.CloseAgentView").length).toBe(1);
  expect(calls.filter(c => c.method === "Desk.CloseTerminal").length).toBe(0);
  ctrl.dispose();
 });

 test("routes stream frames strictly by viewToken+streamID, reconnects active shell cleanly, and handles external rename/forget", async () => {
  handlers = {
   "Desk.Terminals": () => [
    { paneID: "pane-s1", terminalID: "pane-s1", label: "Shell 1", workspaceID: "w1", tabID: "t1" },
    { paneID: "pane-s2", terminalID: "pane-s2", label: "Shell 2", workspaceID: "w1", tabID: "t1" },
   ],
   "Desk.OpenTerminalView": (target: unknown, token: unknown) => ({
    token,
    paneID: (target as { paneID: string }).paneID,
    name: "Shell",
    heading: "Shell",
    group: "terminal",
    status: "Terminal",
    guest: false,
    guestGram: false,
    askForm: false,
    topicSessions: [],
    plainTerminal: true,
   }),
   "Desk.StartTerminal": () => undefined,
   "Desk.StopTerminal": () => undefined,
   "Desk.CloseAgentView": () => undefined,
  };

  let agentReconnects = 0;
  const ctrl = new mod.ChatToolTerminals({
   target: { machineID: "m1", session: "", paneID: "pane-agent" },
   agentPaneID: "pane-agent",
   agentTitle: "Agent",
   canType: true,
   canList: true,
   canCreate: true,
   reconnectAgent: () => { agentReconnects++; },
   expandAgent: () => {},
   onActiveChange: () => {},
  });
  ctrl.setVisible(true);
  await settle();

  ctrl.selectTab("pane-s1");
  await settle();
  ctrl.selectTab("pane-s2");
  await settle();

  const starts = calls.filter(c => c.method === "Desk.StartTerminal");
  expect(starts.length).toBe(2);
  const [tok1, stream1] = starts[0]!.args as [string, string];
  const [tok2, stream2] = starts[1]!.args as [string, string];

  // Frame for shell 1 goes ONLY to mountedTerms[0], never mountedTerms[1]; stale streamID is ignored.
  const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");
  ctrl.handleTerminalEvent({ token: tok1, streamID: "stale-stream", frame: { frame: "reset", epoch: 1, seq: 1, data_b64: b64("STALE") } });
  ctrl.handleTerminalEvent({ token: tok1, streamID: stream1, frame: { frame: "reset", epoch: 1, seq: 1, data_b64: b64("ONE") } });
  ctrl.handleTerminalEvent({ token: tok2, streamID: stream2, frame: { frame: "reset", epoch: 1, seq: 1, data_b64: b64("TWO") } });
  expect(mountedTerms[0]!.writes).toEqual(["ONE"]);
  expect(mountedTerms[1]!.writes).toEqual(["TWO"]);

  // Reconnecting active shell (pane-s2) stops old stream2, starts new stream3, does NOT call reconnectAgent.
  ctrl.reconnectActive();
  await settle();
  expect(agentReconnects).toBe(0);
  const stops = calls.filter(c => c.method === "Desk.StopTerminal");
  expect(stops.length).toBe(1);
  expect(stops[0]!.args).toEqual([tok2, stream2]);
  const startsAfter = calls.filter(c => c.method === "Desk.StartTerminal");
  expect(startsAfter.length).toBe(3);
  expect(startsAfter[2]!.args[0]).toBe(tok2);
  expect(startsAfter[2]!.args[1]).not.toBe(stream2);

  // External rename updates tab label; external forget (null) removes tab and falls back to Agent.
  ctrl.onSavedTerminalChanged({ machineID: "m1", session: "", paneID: "pane-s1" }, "Logs");
  const labels = () => (ctrl.element as unknown as FakeElement).all().filter(n => n.className === "ctt-tab-label").map(n => n.textContent);
  expect(labels()).toEqual(["Agent", "Logs", "Shell 2"]);

  ctrl.onSavedTerminalChanged({ machineID: "m1", session: "", paneID: "pane-s2" }, null);
  expect(ctrl.isAgentSelected).toBe(true);
  expect(labels()).toEqual(["Agent", "Logs"]);
  expect(calls.filter(c => c.method === "Desk.CloseTerminal").length).toBe(0);

  ctrl.dispose();
 });

 test("request-driven terminal open ({ focus: false }) never steals focus on mount, stream ready, or setVisible", async () => {
  handlers = {
   "Desk.Terminals": () => [
    { paneID: "pane-s1", terminalID: "pane-s1", label: "Shell 1", workspaceID: "w1", tabID: "t1" },
    { paneID: "pane-s2", terminalID: "pane-s2", label: "Shell 2", workspaceID: "w1", tabID: "t1" },
   ],
   "Desk.OpenTerminalView": (target: unknown, token: unknown) => ({
    token,
    paneID: (target as { paneID: string }).paneID,
    name: "Shell",
    heading: "Shell",
    group: "terminal",
    status: "Terminal",
    guest: false,
    guestGram: false,
    askForm: false,
    topicSessions: [],
    plainTerminal: true,
   }),
   "Desk.StartTerminal": () => undefined,
   "Desk.StopTerminal": () => undefined,
   "Desk.TerminalSize": () => undefined,
   "Desk.CloseAgentView": () => undefined,
  };

  const ctrl = new mod.ChatToolTerminals({
   target: { machineID: "m1", session: "", paneID: "pane-agent" },
   agentPaneID: "pane-agent",
   agentTitle: "Agent",
   canType: true,
   canList: true,
   canCreate: true,
   reconnectAgent: () => {},
   expandAgent: () => {},
   onActiveChange: () => {},
  });
  doc.body.append(ctrl.element as unknown as FakeElement);

  // Visible panel, request-driven open of a not-yet-mounted shell.
  ctrl.setVisible(true);
  await settle();
  await ctrl.selectTerminal("pane-s1", { focus: false });
  await settle();
  expect(mountedTerms.length).toBe(1);
  expect(mountedTerms.map(t => t.focused)).toEqual([0]);

  // Repeated setVisible(true) while selected via request must not steal focus.
  ctrl.setVisible(true);
  await settle();
  expect(mountedTerms.map(t => t.focused)).toEqual([0]);

  // Hidden panel, request-driven open of another not-yet-mounted shell, then setVisible(true).
  ctrl.setVisible(false);
  await ctrl.selectTerminal("pane-s2", { focus: false });
  await settle();
  ctrl.setVisible(true);
  await settle();
  expect(mountedTerms.length).toBe(2);
  expect(mountedTerms.map(t => t.focused)).toEqual([0, 0]);

  // Request-driven re-selection of an already-mounted ready shell still does not focus.
  await ctrl.selectTerminal("pane-s1", { focus: false });
  await settle();
  expect(mountedTerms.map(t => t.focused)).toEqual([0, 0]);

  // Explicit user tab selection DOES focus.
  ctrl.selectTab("pane-s1");
  await settle();
  expect(mountedTerms.map(t => t.focused)).toEqual([1, 0]);

  // Closing and reopening the panel as a user action focuses the user-selected shell.
  ctrl.setVisible(false);
  ctrl.setVisible(true);
  await settle();
  expect(mountedTerms.map(t => t.focused)).toEqual([2, 0]);

  ctrl.dispose();
 });
});

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { FakeDocument, type FakeElement } from "./fakeDom";
import { importPage } from "./importPage";
import type * as ChatToolTerminalsMod from "../src/chatToolTerminals";
import { Desk, type TerminalPane } from "../src/mygo";
import { TerminalListCache } from "../src/terminalListModel";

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

 let lists: TerminalListCache;
 const refreshList = (scope: { machineID: string; session: string }) => lists.refresh(scope, { force: true });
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
   callWith(method: string, args: unknown[]) { return this.call(method, ...args); },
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
  lists = new TerminalListCache((machineID, session) => Desk.terminals(machineID, session));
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
  const existing: TerminalPane[] = [{ paneID: "pane-existing", label: "Build" }];
  let nextPane = 2;
  handlers = {
   "Desk.Terminals": () => ({ panes: [...existing], supported: true }),
   "Desk.OpenCreation": () => ({ machineID: "m1", session: "", host: "m1", hosts: [], agents: [], defaultAgent: "", recentDirs: [] }),
   "Desk.CreateTerminal": () => {
    const id = `pane-new-${nextPane++}`;
    const terminal: TerminalPane = { paneID: id, label: `Terminal ${nextPane - 1}` };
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
   expandAgent: () => { agentExpands++; }, refreshList,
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
   "Desk.Terminals": () => ({ panes: [{ paneID: "pane-s1", label: "Shell 1" }], supported: true }),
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
   expandAgent: () => {}, refreshList,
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
   "Desk.Terminals": () => ({
    panes: [
     { paneID: "pane-s1", label: "Shell 1" },
     { paneID: "pane-s2", label: "Shell 2" },
    ],
    supported: true,
   }),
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
   expandAgent: () => {}, refreshList,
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

  // External rename updates tab label; external close (null) removes tab and falls back to Agent.
  ctrl.onTerminalChanged({ machineID: "m1", session: "", paneID: "pane-s1" }, "Logs");
  const labels = () => (ctrl.element as unknown as FakeElement).all().filter(n => n.className === "ctt-tab-label").map(n => n.textContent);
  expect(labels()).toEqual(["Agent", "Logs", "Shell 2"]);

  ctrl.onTerminalChanged({ machineID: "m1", session: "", paneID: "pane-s2" }, null);
  expect(ctrl.isAgentSelected).toBe(true);
  expect(labels()).toEqual(["Agent", "Logs"]);
  expect(calls.filter(c => c.method === "Desk.CloseTerminal").length).toBe(0);

  ctrl.dispose();
 });

 test("request-driven terminal open ({ focus: false }) never steals focus on mount, stream ready, or setVisible", async () => {
  handlers = {
   "Desk.Terminals": () => ({
    panes: [
     { paneID: "pane-s1", label: "Shell 1" },
     { paneID: "pane-s2", label: "Shell 2" },
    ],
    supported: true,
   }),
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
   expandAgent: () => {}, refreshList,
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

 test("a link in a shell that cannot be opened says why in the panel", async () => {
  handlers = {
   "Desk.Terminals": () => ({ panes: [{ paneID: "pane-s1", label: "Shell 1" }], supported: true }),
   "Desk.OpenTerminalView": (target: unknown, token: unknown) => ({ token, paneID: (target as { paneID: string }).paneID, plainTerminal: true }),
   "Desk.OpenExternalURL": () => { throw new Error("no browser found"); },
  };
  // xterm finds links only in a drawn terminal: take the click handler the panel gives the addon.
  let clickLink: (event: MouseEvent, uri: string) => void = () => {};
  const realActivate = WebLinksAddon.prototype.activate;
  WebLinksAddon.prototype.activate = function () { clickLink = (this as unknown as { _handler: typeof clickLink })._handler; };
  try {
   const ctrl = new mod.ChatToolTerminals({
    target: { machineID: "m1", session: "", paneID: "pane-agent" },
    agentPaneID: "pane-agent", agentTitle: "Agent",
    canType: true, canList: true, canCreate: true,
    reconnectAgent: () => {}, expandAgent: () => {}, refreshList, onActiveChange: () => {},
   });
   doc.body.append(ctrl.element as unknown as FakeElement);
   ctrl.setVisible(true);
   await settle();
   await ctrl.selectTerminal("pane-s1");
   await settle();
   clickLink({} as MouseEvent, "https://example.com/");
   await settle();
   const alerts = doc.body.all().filter(n => n.getAttribute("role") === "alert" && n.shown());
   expect(alerts.some(n => n.text().includes("no browser found"))).toBe(true);
   ctrl.dispose();
  } finally { WebLinksAddon.prototype.activate = realActivate; }
 });

 test("shows all authorized terminals in prioritized order with no Show all toggle or empty note and never opens runtimes just to list", async () => {
  const existing: TerminalPane[] = [
   { paneID: "pane-other-1", label: "Other 1", cwd: "/root/other" },
   { paneID: "pane-mine", label: "Build", cwd: "/root/project/sub" },
   { paneID: "pane-other-2", label: "Other 2", cwd: "/root/project-2" },
  ];
  handlers = {
   "Desk.Terminals": () => ({ panes: [...existing], supported: true }),
   "Desk.OpenCreation": () => ({ machineID: "m1", session: "", host: "m1", hosts: [], agents: [], defaultAgent: "", recentDirs: [] }),
   "Desk.CreateTerminal": () => {
    const created: TerminalPane = { paneID: "pane-created", label: "Terminal 1", cwd: "/tmp" };
    existing.push(created);
    return { phase: "started", terminal: created, message: "" };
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
   "Desk.TerminalSize": () => undefined,
   "Desk.CloseAgentView": () => undefined,
  };

  const ctrl = new mod.ChatToolTerminals({
   target: { machineID: "m1", session: "", paneID: "pane-agent" },
   agentPaneID: "pane-agent",
   agentTitle: "Agent",
   agentScopeDirs: ["/root/project"],
   canType: true,
   canList: true,
   canCreate: true,
   reconnectAgent: () => {},
   expandAgent: () => {}, refreshList,
   onActiveChange: () => {},
  });
  doc.body.append(ctrl.element as unknown as FakeElement);
  ctrl.setVisible(true);
  await settle();

  const rootEl = ctrl.element as unknown as FakeElement;
  const tabKeys = () => rootEl.all().filter(n => n.getAttribute("role") === "tab").map(t => t.dataset.terminalKey);

  // Agent first, then matching project terminal, then others in server order; no toggle or empty note.
  expect(tabKeys()).toEqual(["__agent__", "pane-mine", "pane-other-1", "pane-other-2"]);
  expect(rootEl.all().find(n => n.className === "ctt-scope-toggle")).toBeUndefined();
  expect(rootEl.all().find(n => n.className === "ctt-scope-empty")).toBeUndefined();
  // Listing never opens any shell runtime.
  expect(calls.filter(c => c.method === "Desk.OpenTerminalView").length).toBe(0);

  // Creating a new terminal makes it visible and selected immediately even if its cwd is outside agent dir.
  await ctrl.createShell();
  await settle();
  expect(tabKeys()).toEqual(["__agent__", "pane-mine", "pane-other-1", "pane-other-2", "pane-created"]);
  expect(ctrl.selectedTerminalID).toBe("pane-created");
  expect(calls.filter(c => c.method === "Desk.OpenTerminalView").length).toBe(1);

  ctrl.dispose();

  // Even when no terminal matches the agent's dir, every authorized terminal stays visible in server order.
  const noneCtrl = new mod.ChatToolTerminals({
   target: { machineID: "m1", session: "", paneID: "pane-agent-2" },
   agentPaneID: "pane-agent-2",
   agentTitle: "Other Agent",
   agentScopeDirs: ["/root/unrelated"],
   canType: true,
   canList: true,
   canCreate: true,
   reconnectAgent: () => {},
   expandAgent: () => {}, refreshList,
   onActiveChange: () => {},
  });
  doc.body.append(noneCtrl.element as unknown as FakeElement);
  noneCtrl.setVisible(true);
  await settle();

  const noneRoot = noneCtrl.element as unknown as FakeElement;
  expect(noneRoot.all().filter(n => n.getAttribute("role") === "tab").map(t => t.dataset.terminalKey)).toEqual([
   "__agent__",
   "pane-other-1",
   "pane-mine",
   "pane-other-2",
   "pane-created",
  ]);
  expect(noneRoot.all().find(n => n.className === "ctt-scope-toggle")).toBeUndefined();
  expect(noneRoot.all().find(n => n.className === "ctt-scope-empty")).toBeUndefined();

  noneCtrl.dispose();
 });

 test("createShell passes agentCwd (or empty when unknown)", async () => {
  handlers = {
   "Desk.Terminals": () => ({ panes: [], supported: true }),
   "Desk.OpenCreation": () => undefined,
   "Desk.CreateTerminal": (_token: unknown, cwd: unknown) => ({
    phase: "started",
    terminal: { paneID: "pane-created", label: "Terminal 1", ...(typeof cwd === "string" && cwd ? { cwd } : {}) },
    message: "",
   }),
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
   "Desk.CloseAgentView": () => undefined,
  };

  const withDir = new mod.ChatToolTerminals({
   target: { machineID: "m1", session: "", paneID: "pane-agent" },
   agentPaneID: "pane-agent",
   agentTitle: "Agent",
   agentCwd: " /work/repo ",
   agentScopeDirs: ["/work/repo"],
   canType: true,
   canList: true,
   canCreate: true,
   reconnectAgent: () => {},
   expandAgent: () => {}, refreshList,
   onActiveChange: () => {},
  });
  await withDir.createShell();
  withDir.dispose();

  const withoutDir = new mod.ChatToolTerminals({
   target: { machineID: "m1", session: "", paneID: "pane-agent" },
   agentPaneID: "pane-agent",
   agentTitle: "Agent",
   canType: true,
   canList: true,
   canCreate: true,
   reconnectAgent: () => {},
   expandAgent: () => {}, refreshList,
   onActiveChange: () => {},
  });
  await withoutDir.createShell();
  withoutDir.dispose();

  const createCalls = calls.filter(c => c.method === "Desk.CreateTerminal");
  expect(createCalls.length).toBe(2);
  expect(createCalls[0]!.args[1]).toBe("/work/repo");
  expect(createCalls[1]!.args[1]).toBe("");
 });

 test("1284: setScopeDirs reprioritizes live without re-rendering on identical dirs", async () => {
  handlers = {
   "Desk.Terminals": () => ({
    panes: [
     { paneID: "pane-gamma", label: "Gamma", cwd: "/work/gamma" },
     { paneID: "pane-beta", label: "Beta", cwd: "/work/beta" },
     { paneID: "pane-alpha", label: "Alpha", cwd: "/work/alpha" },
    ],
    supported: true,
   }),
  };

  const ctrl = new mod.ChatToolTerminals({
   target: { machineID: "m1", session: "", paneID: "pane-agent" },
   agentPaneID: "pane-agent",
   agentTitle: "Alpha Agent",
   agentCwd: "/work/alpha",
   agentScopeDirs: ["/work/alpha"],
   canType: true,
   canList: true,
   canCreate: true,
   reconnectAgent: () => {},
   expandAgent: () => {}, refreshList,
   onActiveChange: () => {},
  });
  doc.body.append(ctrl.element as unknown as FakeElement);
  ctrl.setVisible(true);
  await settle();

  const root = ctrl.element as unknown as FakeElement;
  const tablist = root.all().find(n => n.className === "ctt-tablist")!;
  const tabKeys = () => root.all().filter(n => n.getAttribute("role") === "tab").map(t => t.dataset.terminalKey);

  // Initially alpha is prioritized before gamma and beta (which keep server order).
  expect(tabKeys()).toEqual(["__agent__", "pane-alpha", "pane-gamma", "pane-beta"]);

  // Folder document loads with sibling beta -> beta and alpha are prioritized in server order ahead of gamma.
  ctrl.setScopeDirs(["/work/alpha", "/work/beta"]);
  expect(tabKeys()).toEqual(["__agent__", "pane-beta", "pane-alpha", "pane-gamma"]);

  // Identical dirs do not re-render the tablist.
  const firstTabBefore = tablist.children[0];
  ctrl.setScopeDirs(["/work/alpha", "/work/beta"]);
  expect(tablist.children[0]).toBe(firstTabBefore);

  // Narrowing scope back demotes beta without hiding it.
  ctrl.setScopeDirs(["/work/alpha"]);
  expect(tabKeys()).toEqual(["__agent__", "pane-alpha", "pane-gamma", "pane-beta"]);

  ctrl.dispose();
 });

 test("1285: createShell falls back to default folder when agent cwd no longer exists, keeps other refusals", async () => {
  let mode: "missing" | "denied" = "missing";
  handlers = {
   "Desk.Terminals": () => ({
    panes: [
     { paneID: "pane-other", label: "Other", cwd: "/work/other" },
     ...(calls.some(c => c.method === "Desk.CreateTerminal" && c.args[1] === "") ? [{ paneID: "pane-fallback", label: "Terminal 1" }] : []),
    ],
    supported: true,
   }),
   "Desk.OpenCreation": () => undefined,
   "Desk.CreateTerminal": (_token: unknown, cwd: unknown) => {
    if (mode === "missing" && cwd === "/deleted/worktree") {
     return { phase: "failed", message: "pane_split_failed: No such file or directory (os error 2)" };
    }
    if (mode === "denied") {
     return { phase: "failed", message: "permission denied" };
    }
    return {
     phase: "started",
     terminal: { paneID: "pane-fallback", label: "Terminal 1", cwd: "/root" },
     message: "",
    };
   },
   "Desk.CloseCreation": () => undefined,
   "Desk.OpenTerminalView": (target: unknown, token: unknown) => ({
    token,
    paneID: (target as { paneID: string }).paneID,
    name: "Terminal 1",
    heading: "Terminal 1",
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
   agentCwd: "/deleted/worktree",
   agentScopeDirs: ["/deleted/worktree"],
   canType: true,
   canList: true,
   canCreate: true,
   reconnectAgent: () => {},
   expandAgent: () => {}, refreshList,
   onActiveChange: () => {},
  });
  doc.body.append(ctrl.element as unknown as FakeElement);
  ctrl.setVisible(true);
  await settle();

  await ctrl.createShell();
  await settle();

  const createCalls = calls.filter(c => c.method === "Desk.CreateTerminal");
  expect(createCalls.map(c => c.args[1])).toEqual(["/deleted/worktree", ""]);
  expect(ctrl.selectedTerminalID).toBe("pane-fallback");

  const root = ctrl.element as unknown as FakeElement;
  const notice = root.all().find(n => n.className === "ctt-notice")!;
  const noticeText = root.all().find(n => n.className === "ctt-notice-text")!;
  const retry = root.all().find(n => n.className === "ctt-notice-action" && n.textContent === "Retry")!;
  expect(notice.hidden).toBe(false);
  expect(notice.getAttribute("role")).toBe("status");
  expect(noticeText.textContent.toLowerCase()).toContain("no longer exists");
  expect(retry.hidden).toBe(true);

  // Other refusals do NOT fall back and keep today's message + Retry.
  mode = "denied";
  calls.length = 0;
  await ctrl.createShell();
  await settle();
  const deniedCalls = calls.filter(c => c.method === "Desk.CreateTerminal");
  expect(deniedCalls.map(c => c.args[1])).toEqual(["/deleted/worktree"]);
  expect(notice.hidden).toBe(false);
  expect(notice.getAttribute("role")).toBe("alert");
  expect(noticeText.textContent).toBe("permission denied");
  expect(retry.hidden).toBe(false);

  ctrl.dispose();
 });

 test("keyboard navigation and selection scroll only the tablist horizontally without moving ancestors", async () => {
  handlers = {
   "Desk.Terminals": () => ({
    panes: [
     { paneID: "pane-1", label: "Build", cwd: "/work/app" },
     { paneID: "pane-2", label: "Tests", cwd: "/work/other" },
     { paneID: "pane-3", label: "Logs", cwd: "/work/other" },
    ],
    supported: true,
   }),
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
   "Desk.CloseAgentView": () => undefined,
  };

  const ctrl = new mod.ChatToolTerminals({
   target: { machineID: "m1", session: "", paneID: "pane-agent" },
   agentPaneID: "pane-agent",
   agentTitle: "Agent",
   agentScopeDirs: ["/work/app"],
   canType: true,
   canList: true,
   canCreate: true,
   reconnectAgent: () => {},
   expandAgent: () => {}, refreshList,
   onActiveChange: () => {},
  });
  doc.body.append(ctrl.element as unknown as FakeElement);
  const root = ctrl.element as unknown as FakeElement;
  const tablist = root.all().find(n => n.className === "ctt-tablist")!;
  tablist.clientWidth = 200;
  (tablist as unknown as { scrollLeft: number }).scrollLeft = 0;

  // Give each rendered tab a deterministic horizontal layout via live getBoundingClientRect.
  const patchRects = () => {
   (tablist as unknown as { getBoundingClientRect: () => DOMRect }).getBoundingClientRect = () =>
    ({ left: 0, right: 200, width: 200, top: 0, bottom: 32, height: 32 } as DOMRect);
   tablist.children.forEach((child, index) => {
    (child as unknown as { getBoundingClientRect: () => DOMRect }).getBoundingClientRect = () => {
     const scroll = (tablist as unknown as { scrollLeft: number }).scrollLeft;
     const left = index * 100 - scroll;
     return { left, right: left + 95, width: 95, top: 0, bottom: 30, height: 30 } as DOMRect;
    };
   });
  };
  const origReplace = tablist.replaceChildren.bind(tablist);
  tablist.replaceChildren = (...nodes: (FakeElement | string)[]) => {
   origReplace(...nodes);
   patchRects();
  };

  ctrl.setVisible(true);
  await settle();
  expect(doc.scrolled.length).toBe(0);

  const strip = tablist as unknown as { scrollLeft: number };
  strip.scrollLeft = 130;
  ctrl.setScopeDirs(["/work/other"]);
  ctrl.setVisible(true);
  expect(strip.scrollLeft).toBe(130);
  ctrl.setScopeDirs(["/work/app"]);
  strip.scrollLeft = 0;

  // Keyboard End jumps to last tab (pane-3 at 300..395) and scrolls only tablist.scrollLeft to 195.
  const endEvent = new Event("keydown", { bubbles: true, cancelable: true });
  Object.defineProperty(endEvent, "key", { value: "End" });
  tablist.dispatchEvent(endEvent);
  await settle();
  expect(ctrl.selectedTerminalID).toBe("pane-3");
  expect((tablist as unknown as { scrollLeft: number }).scrollLeft).toBe(195);
  expect(doc.scrolled.length).toBe(0);

  // Keyboard Home jumps back to Agent (0..95) and scrolls tablist.scrollLeft back to 0.
  const homeEvent = new Event("keydown", { bubbles: true, cancelable: true });
  Object.defineProperty(homeEvent, "key", { value: "Home" });
  tablist.dispatchEvent(homeEvent);
  await settle();
  expect(ctrl.isAgentSelected).toBe(true);
  expect((tablist as unknown as { scrollLeft: number }).scrollLeft).toBe(0);
  expect(doc.scrolled.length).toBe(0);

  ctrl.dispose();
 });

 test("a list asked for before a terminal was created does not hide the new one", async () => {
  const build = { paneID: "pane-build", label: "Build" }, fresh = { paneID: "pane-new", label: "Terminal 1" };
  const slow = Promise.withResolvers<{ panes: TerminalPane[]; supported: boolean }>();
  let asked = 0;
  handlers["Desk.Terminals"] = () => asked++ ? { panes: [build, fresh], supported: true } : slow.promise;
  const ctrl = new mod.ChatToolTerminals({
   target: { machineID: "m1", session: "", paneID: "pane-agent" },
   agentPaneID: "pane-agent",
   agentTitle: "Agent",
   canType: true,
   canList: true,
   canCreate: true,
   reconnectAgent: () => {},
   expandAgent: () => {}, refreshList,
   onActiveChange: () => {},
  });
  doc.body.append(ctrl.element as unknown as FakeElement);
  lists.onChange(({ scope, snapshot }) => ctrl.onTerminalsUpdated(scope, snapshot));
  ctrl.setVisible(true);
  await settle();
  // Another view asks as well, for a terminal just created.
  void refreshList({ machineID: "m1", session: "" });
  await settle();
  slow.resolve({ panes: [build], supported: true });
  await settle();
  const tabs = (ctrl.element as unknown as FakeElement).all().filter(n => n.getAttribute("role") === "tab").map(t => t.dataset.terminalKey);
  expect(tabs).toEqual(["__agent__", "pane-build", "pane-new"]);
  ctrl.dispose();
 });

 test("a terminal created here stays while the list asked for before it answers, and goes once a later list lacks it", async () => {
  const build = { paneID: "pane-build", label: "Build" }, fresh = { paneID: "pane-new", label: "Terminal 1" };
  const slow = Promise.withResolvers<{ panes: TerminalPane[]; supported: boolean }>(), later = Promise.withResolvers<{ panes: TerminalPane[]; supported: boolean }>();
  const answers = [slow.promise, later.promise];
  handlers = {
   "Desk.Terminals": () => answers.shift() ?? { panes: [build], supported: true },
   "Desk.OpenCreation": () => undefined,
   "Desk.CreateTerminal": () => ({ phase: "started", terminal: fresh, message: "" }),
   "Desk.CloseCreation": () => undefined,
   "Desk.OpenTerminalView": () => ({ paneID: "pane-new" }),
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
   expandAgent: () => {}, refreshList,
   onActiveChange: () => {},
  });
  doc.body.append(ctrl.element as unknown as FakeElement);
  lists.onChange(({ scope, snapshot }) => ctrl.onTerminalsUpdated(scope, snapshot));
  ctrl.setVisible(true);
  await settle();
  await ctrl.createShell();
  expect(ctrl.selectedTerminalID).toBe("pane-new");
  slow.resolve({ panes: [build], supported: true });
  await settle();
  expect(ctrl.selectedTerminalID).toBe("pane-new");
  later.resolve({ panes: [build, fresh], supported: true });
  await settle();
  expect(ctrl.selectedTerminalID).toBe("pane-new");
  // Closed elsewhere since.
  await refreshList({ machineID: "m1", session: "" });
  await settle();
  expect(ctrl.selectedTerminalID).toBeUndefined();
  ctrl.dispose();
 });

 for (const { name, ends } of [
  { name: "a later list lacks it", ends: async () => { await refreshList({ machineID: "m1", session: "" }); } },
  { name: "it is reported closed, and later lists do not bring it back", ends: async (ctrl: InstanceType<typeof mod.ChatToolTerminals>) => {
   ctrl.onTerminalChanged({ machineID: "m1", session: "", paneID: "pane-new" }, null);
   await refreshList({ machineID: "m1", session: "" });
  } },
 ]) test(`a terminal created here stays when the list after it fails, and goes once ${name}`, async () => {
  const build = { paneID: "pane-build", label: "Build" };
  let failing = false;
  handlers = {
   "Desk.Terminals": () => { if (failing) throw new Error("offline"); return { panes: [build], supported: true }; },
   "Desk.OpenCreation": () => undefined,
   "Desk.CreateTerminal": () => ({ phase: "started", terminal: { paneID: "pane-new", label: "Terminal 1" }, message: "" }),
   "Desk.CloseCreation": () => undefined,
   "Desk.OpenTerminalView": () => ({ paneID: "pane-new" }),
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
   expandAgent: () => {}, refreshList,
   onActiveChange: () => {},
  });
  doc.body.append(ctrl.element as unknown as FakeElement);
  lists.onChange(({ scope, snapshot }) => ctrl.onTerminalsUpdated(scope, snapshot));
  ctrl.setVisible(true);
  await settle();
  failing = true;
  await ctrl.createShell();
  await settle();
  expect(ctrl.selectedTerminalID).toBe("pane-new");
  failing = false;
  await ends(ctrl);
  await settle();
  const tabs = (ctrl.element as unknown as FakeElement).all().filter(n => n.getAttribute("role") === "tab").map(t => t.dataset.terminalKey);
  expect(tabs).toEqual(["__agent__", "pane-build"]);
  ctrl.dispose();
 });

 test("shell terminals report visibility to pause polling when deselected or hidden", async () => {
  handlers["Desk.Terminals"] = async () => ({
   panes: [{ paneID: "pane-shell", label: "Shell", cwd: "/root" }],
   supported: true,
  });
  handlers["Desk.OpenTerminalView"] = async () => ({ paneID: "pane-shell" });
  handlers["Desk.StartTerminal"] = async () => undefined;
  handlers["Desk.SetTerminalVisible"] = async () => undefined;

  const ctrl = new mod.ChatToolTerminals({
   target: { machineID: "m1", session: "s1", paneID: "pane-agent" },
   agentPaneID: "pane-agent",
   agentTitle: "Agent",
   agentCwd: "/root",
   agentScopeDirs: ["/root"],
   canType: true,
   canList: true,
   canCreate: true,
   reconnectAgent: () => {},
   expandAgent: () => {}, refreshList,
   onActiveChange: () => {},
  });
  doc.body.append(ctrl.element as unknown as FakeElement);
  ctrl.setVisible(true);
  await settle();

  ctrl.selectTab("pane-shell");
  await settle();

  const visCalls = () => calls.filter(c => c.method === "Desk.SetTerminalVisible").map(c => ({ visible: c.args[2], seq: c.args[3] }));

  // Switch away to agent tab -> shell must pause polling.
  ctrl.selectTab("__agent__");
  await settle();
  expect(visCalls().some(c => c.visible === false)).toBe(true);

  // Switch back -> shell resumes with higher sequence number.
  const beforeShow = visCalls().length;
  ctrl.selectTab("pane-shell");
  await settle();
  const afterShow = visCalls().slice(beforeShow);
  expect(afterShow.length).toBeGreaterThan(0);
  expect(afterShow.at(-1)!.visible).toBe(true);

  // Hide panel -> shell pauses polling.
  const beforeHide = visCalls().length;
  ctrl.setVisible(false);
  await settle();
  const afterHide = visCalls().slice(beforeHide);
  expect(afterHide.at(-1)!.visible).toBe(false);
  expect(Number(afterHide.at(-1)!.seq)).toBeGreaterThan(Number(afterShow.at(-1)!.seq));

  ctrl.dispose();
 });

 test("hostGrid on polled reset locks shell to remote grid and clears on a new non-hostGrid stream", async () => {
  let token = "";
  let streamID = "";
  let sendHostGrid = true;
  handlers["Desk.Terminals"] = async () => ({
   panes: [{ paneID: "pane-shell", label: "Shell", cwd: "/root" }],
   supported: true,
  });
  handlers["Desk.OpenTerminalView"] = async (_target: unknown, tok: unknown) => {
   token = String(tok);
   return { paneID: "pane-shell" };
  };
  handlers["Desk.StartTerminal"] = async (_tok: unknown, sid: unknown) => {
   streamID = String(sid);
   ctrl.handleTerminalEvent({
    token,
    streamID,
    hostGrid: sendHostGrid,
    frame: {
     stream: "pane",
     frame: "reset",
     epoch: 1,
     seq: 1,
     cols: 120,
     rows: 40,
     data_b64: btoa("$ ready\r\n"),
    },
   });
  };
  handlers["Desk.StopTerminal"] = async () => undefined;
  handlers["Desk.TerminalSize"] = async () => undefined;
  handlers["Desk.SetTerminalVisible"] = async () => undefined;

  const ctrl = new mod.ChatToolTerminals({
   target: { machineID: "m1", session: "s1", paneID: "pane-agent" },
   agentPaneID: "pane-agent",
   agentTitle: "Agent",
   agentCwd: "/root",
   agentScopeDirs: ["/root"],
   canType: true,
   canList: true,
   canCreate: true,
   reconnectAgent: () => {},
   expandAgent: () => {}, refreshList,
   onActiveChange: () => {},
  });
  doc.body.append(ctrl.element as unknown as FakeElement);
  ctrl.setVisible(true);
  await settle();

  ctrl.selectTab("pane-shell");
  await settle();

  // First stream had hostGrid=true: must NOT call Desk.TerminalSize and must enable host-grid-scroll.
  expect(calls.filter(c => c.method === "Desk.TerminalSize").length).toBe(0);
  const canvas = (ctrl.element as unknown as FakeElement).querySelector(".ctt-shell-canvas")!;
  expect(canvas.classList.contains("host-grid-scroll")).toBe(true);

  // A polled picture does not carry the real cursor: typing must not pull the reader to where xterm's ends up.
  Object.assign(canvas, { clientHeight: 300, clientWidth: 374, scrollTop: 233, scrollLeft: 250 });
  mountedTerms.at(-1)!.onData.forEach(cb => cb("a"));
  expect([(canvas as any).scrollTop, (canvas as any).scrollLeft]).toEqual([233, 250]);

  // Now host gains resizing; reconnect opens a new stream with hostGrid=false.
  sendHostGrid = false;
  const reconnectBtn = (ctrl.element as unknown as FakeElement).querySelector(".ctt-reconnect") as FakeElement | null;
  if (reconnectBtn) {
   reconnectBtn.dispatchEvent({ type: "click" });
  } else {
   ctrl.handleTerminalEvent({ token, streamID, error: "stream ended", reconnect: true });
  }
  await settle();

  expect(canvas.classList.contains("host-grid-scroll")).toBe(false);
  expect(calls.filter(c => c.method === "Desk.TerminalSize").length).toBeGreaterThan(0);

  ctrl.dispose();
 });
});

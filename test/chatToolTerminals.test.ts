import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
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
    reconnectAgent: () => {}, expandAgent: () => {}, onActiveChange: () => {},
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

 test("scopes toolbar terminals to agent dirs with Show all / Show fewer, keeps selected outsider and newly created terminal visible, and handles none-belong", async () => {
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
   expandAgent: () => {},
   onActiveChange: () => {},
  });
  doc.body.append(ctrl.element as unknown as FakeElement);
  ctrl.setVisible(true);
  await settle();

  const rootEl = ctrl.element as unknown as FakeElement;
  const tabKeys = () => rootEl.all().filter(n => n.getAttribute("role") === "tab").map(t => t.dataset.terminalKey);
  const toggle = rootEl.all().find(n => n.className === "ctt-scope-toggle")!;
  const emptyNote = rootEl.all().find(n => n.className === "ctt-scope-empty")!;

  // Filtered by default: only Agent + pane-mine; 2 hidden.
  expect(tabKeys()).toEqual(["__agent__", "pane-mine"]);
  expect(toggle.hidden).toBe(false);
  expect(toggle.textContent).toBe("Show all (2)");
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(emptyNote.hidden).toBe(true);

  // Show all reveals all in original order.
  toggle.click();
  expect(tabKeys()).toEqual(["__agent__", "pane-other-1", "pane-mine", "pane-other-2"]);
  expect(toggle.textContent).toBe("Show fewer");
  expect(toggle.getAttribute("aria-expanded")).toBe("true");

  // Select outsider, then Show fewer: selected outsider stays visible, hidden count drops to 1.
  ctrl.selectTab("pane-other-1");
  await settle();
  toggle.click();
  expect(tabKeys()).toEqual(["__agent__", "pane-other-1", "pane-mine"]);
  expect(toggle.textContent).toBe("Show all (1)");

  // Creating a new terminal from here makes it visible immediately even if its cwd is outside agent dir.
  await ctrl.createShell();
  await settle();
  expect(tabKeys()).toEqual(["__agent__", "pane-mine", "pane-created"]);
  expect(toggle.textContent).toBe("Show all (2)");

  ctrl.dispose();

  // None belong: shows plain note + Show all (N), and fresh visit resets showAll to false.
  const noneCtrl = new mod.ChatToolTerminals({
   target: { machineID: "m1", session: "", paneID: "pane-agent-2" },
   agentPaneID: "pane-agent-2",
   agentTitle: "Other Agent",
   agentScopeDirs: ["/root/unrelated"],
   canType: true,
   canList: true,
   canCreate: true,
   reconnectAgent: () => {},
   expandAgent: () => {},
   onActiveChange: () => {},
  });
  doc.body.append(noneCtrl.element as unknown as FakeElement);
  noneCtrl.setVisible(true);
  await settle();

  const noneRoot = noneCtrl.element as unknown as FakeElement;
  expect(noneRoot.all().filter(n => n.getAttribute("role") === "tab").map(t => t.dataset.terminalKey)).toEqual(["__agent__"]);
  expect(noneRoot.all().find(n => n.className === "ctt-scope-empty")!.hidden).toBe(false);
  expect(noneRoot.all().find(n => n.className === "ctt-scope-toggle")!.hidden).toBe(false);
  expect(noneRoot.all().find(n => n.className === "ctt-scope-toggle")!.textContent).toBe("Show all (4)");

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
   expandAgent: () => {},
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
   expandAgent: () => {},
   onActiveChange: () => {},
  });
  await withoutDir.createShell();
  withoutDir.dispose();

  const createCalls = calls.filter(c => c.method === "Desk.CreateTerminal");
  expect(createCalls.length).toBe(2);
  expect(createCalls[0]!.args[1]).toBe("/work/repo");
  expect(createCalls[1]!.args[1]).toBe("");
 });

 test("1284: setScopeDirs updates scope live without losing Show all or re-rendering on identical dirs", async () => {
  handlers = {
   "Desk.Terminals": () => ({
    panes: [
     { paneID: "pane-alpha", label: "Alpha", cwd: "/work/alpha" },
     { paneID: "pane-beta", label: "Beta", cwd: "/work/beta" },
     { paneID: "pane-gamma", label: "Gamma", cwd: "/work/gamma" },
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
   expandAgent: () => {},
   onActiveChange: () => {},
  });
  doc.body.append(ctrl.element as unknown as FakeElement);
  ctrl.setVisible(true);
  await settle();

  const root = ctrl.element as unknown as FakeElement;
  const tablist = root.all().find(n => n.className === "ctt-tablist")!;
  const toggle = root.all().find(n => n.className === "ctt-scope-toggle")!;
  const tabKeys = () => root.all().filter(n => n.getAttribute("role") === "tab").map(t => t.dataset.terminalKey);

  // Initially only alpha belongs; beta and gamma are hidden.
  expect(tabKeys()).toEqual(["__agent__", "pane-alpha"]);
  expect(toggle.textContent).toBe("Show all (2)");

  // Folder document loads with sibling beta -> beta becomes visible immediately.
  ctrl.setScopeDirs(["/work/alpha", "/work/beta"]);
  expect(tabKeys()).toEqual(["__agent__", "pane-alpha", "pane-beta"]);
  expect(toggle.textContent).toBe("Show all (1)");

  // Identical dirs do not re-render/recount the tablist.
  const firstTabBefore = tablist.children[0];
  ctrl.setScopeDirs(["/work/alpha", "/work/beta"]);
  expect(tablist.children[0]).toBe(firstTabBefore);

  // Per-visit Show all choice is preserved across subsequent folder changes.
  toggle.click();
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(tabKeys()).toEqual(["__agent__", "pane-alpha", "pane-beta", "pane-gamma"]);

  ctrl.setScopeDirs(["/work/alpha"]);
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(toggle.textContent).toBe("Show fewer");
  expect(tabKeys()).toEqual(["__agent__", "pane-alpha", "pane-beta", "pane-gamma"]);

  ctrl.dispose();
 });

 test("1285: createShell falls back to default folder when agent cwd no longer exists, keeps other refusals", async () => {
  let mode: "missing" | "denied" = "missing";
  handlers = {
   "Desk.Terminals": () => ({
    panes: [{ paneID: "pane-other", label: "Other", cwd: "/work/other" }],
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
   expandAgent: () => {},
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

 test("1286: an older terminal list never removes a newer created pane's always-visible mark", async () => {
  let resolveOlderList!: (v: unknown) => void;
  let listCount = 0;
  handlers = {
   "Desk.Terminals": () => {
    listCount++;
    if (listCount === 1) {
     return new Promise(resolve => { resolveOlderList = resolve; });
    }
    return {
     panes: [
      { paneID: "pane-other", label: "Other", cwd: "/work/other" },
      { paneID: "pane-created", label: "Terminal 1", cwd: "/root" },
     ],
     supported: true,
    };
   },
   "Desk.OpenCreation": () => undefined,
   "Desk.CreateTerminal": () => ({
    phase: "started",
    terminal: { paneID: "pane-created", label: "Terminal 1", cwd: "/root" },
    message: "",
   }),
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
   agentTitle: "Broad Agent",
   agentCwd: "/root",
   agentScopeDirs: ["/root"],
   canType: true,
   canList: true,
   canCreate: true,
   reconnectAgent: () => {},
   expandAgent: () => {},
   onActiveChange: () => {},
  });
  doc.body.append(ctrl.element as unknown as FakeElement);
  // 1. Opening starts an initial list request (deferred).
  ctrl.setVisible(true);
  // 2. Quick click on + finishes before that older list arrives.
  await ctrl.createShell();
  await settle();
  // 3. The older list arrives without pane-created (via onTerminalsUpdated or resolving the initial list).
  resolveOlderList({
   panes: [{ paneID: "pane-other", label: "Other", cwd: "/work/other" }],
   supported: true,
  });
  await settle();
  // 4. A fresh list brings pane-created back; it must still be visible without Show all.
  await ctrl.refreshTerminals();
  await settle();

  const root = ctrl.element as unknown as FakeElement;
  const tabKeys = root.all().filter(n => n.getAttribute("role") === "tab").map(t => t.dataset.terminalKey);
  expect(tabKeys).toEqual(["__agent__", "pane-created"]);

  ctrl.dispose();
 });

 test("1282: CSS wraps tabs bar, keeps readable tablist min-width, and places empty-scope note on its own row", async () => {
  const css = await Bun.file(new URL("../src/chatToolTerminals.css", import.meta.url)).text();
  const tabsBar = css.match(/\.ctt-tabs-bar\s*\{[^}]*\}/)?.[0] ?? "";
  const tablist = css.match(/\.ctt-tablist\s*\{[^}]*\}/)?.[0] ?? "";
  const emptyNote = css.match(/\.ctt-scope-empty\s*\{[^}]*\}/)?.[0] ?? "";

  expect(tabsBar).toContain("flex-wrap: wrap");
  expect(tablist).not.toMatch(/min-width:\s*0\s*;/);
  expect(tablist).toMatch(/min-width:\s*min\(140px,\s*100%\)/);
  expect(emptyNote).toMatch(/flex:\s*1 0 100%/);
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
   expandAgent: () => {},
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
   expandAgent: () => {},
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

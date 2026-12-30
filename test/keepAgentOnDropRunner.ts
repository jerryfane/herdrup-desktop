// Isolated child-process runner for full-shell src/main.ts reconnect-retention tests.
// Invoked by test/keepAgentOnDrop.test.ts so src/main.ts's module-level timers and
// singletons never leak into other test files sharing the parent bun test process.
import assert from "node:assert/strict";
import { FakeDocument, FakeElement } from "./fakeDom";

const scenario = process.argv[2];

function enhance(node: FakeElement): FakeElement {
  const classes = () => new Set(node.className.split(/\s+/).filter(Boolean));
  const setClasses = (set: Set<string>) => { node.className = [...set].join(" "); };
  Object.defineProperty(node, "classList", {
    configurable: true,
    value: {
      add(...names: string[]) { const s = classes(); for (const n of names) if (n) s.add(n); setClasses(s); },
      remove(...names: string[]) { const s = classes(); for (const n of names) s.delete(n); setClasses(s); },
      toggle(name: string, force?: boolean) {
        const s = classes();
        const next = force !== undefined ? force : !s.has(name);
        if (next) s.add(name); else s.delete(name);
        setClasses(s);
        return next;
      },
      contains(name: string) { return classes().has(name); },
    },
  });
  Object.assign(node, {
    inert: false,
    offsetTop: 0,
    offsetLeft: 0,
    blur() {
      if (node.ownerDocument.activeElement === node) node.ownerDocument.activeElement = node.ownerDocument.body;
    },
    scrollTo(opts?: { top?: number }) { if (typeof opts?.top === "number") node.scrollTop = opts.top; },
    insertAdjacentHTML() {},
    cloneNode() { return enhance(node.ownerDocument.createElement(node.tagName)); },
  });
  if (node.tagName === "select") {
    Object.defineProperty(node, "options", {
      configurable: true,
      get: () => node.children.filter(c => c.tagName === "option"),
    });
    Object.defineProperty(node, "selectedOptions", {
      configurable: true,
      get: () => {
        const opts = node.children.filter(c => c.tagName === "option");
        const hit = opts.find(o => o.value === node.value);
        return hit ? [hit] : opts.slice(0, 1);
      },
    });
  }
  if (node.tagName === "canvas") {
    const ctx = {
      setTransform() {}, clearRect() {}, fillRect() {}, fillText() {}, drawImage() {}, measureText: () => ({ width: 8 }),
      save() {}, restore() {}, beginPath() {}, arc() {}, fill() {}, stroke() {}, moveTo() {}, lineTo() {},
      closePath() {}, roundRect() {}, clip() {}, translate() {}, scale() {},
      font: "", fillStyle: "", strokeStyle: "", textBaseline: "", globalAlpha: 1,
    };
    Object.assign(node, { getContext: () => ctx });
  }
  const origMatches = node.matches.bind(node);
  node.matches = (selector: string) => {
    const dataAttr = /^\[data-([\w-]+)="([^"]*)"\]$/.exec(selector);
    if (dataAttr) {
      const camel = dataAttr[1]!.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
      return node.dataset[camel] === dataAttr[2];
    }
    const idSel = /^#([\w-]+)$/.exec(selector);
    if (idSel) return node.id === idSel[1];
    const notClass = /^(\.[\w-]+)\[data-id\]:not\(\.([\w-]+)\)$/.exec(selector);
    if (notClass) return node.classList.contains(notClass[1]!.slice(1)) && !!node.dataset.id && !node.classList.contains(notClass[2]!);
    return origMatches(selector);
  };
  node.querySelectorAll = (selector: string) =>
    node.all().filter(n => n !== node && (n.matches(selector) || n.tagName === selector));
  return node;
}

const doc = new FakeDocument();
const origCreate = doc.createElement.bind(doc);
doc.createElement = (tag: string) => enhance(origCreate(tag));
enhance(doc.body);
enhance(doc.documentElement);
doc.documentElement.classList.add("desk");
const head = doc.createElement("head");
Object.assign(doc, {
  head,
  fonts: { ready: Promise.resolve(), status: "loaded", load: () => Promise.resolve([]) },
  createElementNS: (_ns: string, tag: string) => doc.createElement(tag),
  querySelectorAll: (selector: string) => doc.body.querySelectorAll(selector),
});

/** What Desk.ChatPrompt answers; a scenario sets a promise it settles later. */
let promptAnswer: unknown = undefined;
/** The machine's plain terminals; null keeps the machine without them. */
const plainPanes: { paneID: string; label: string }[] | null = scenario === "drop-plain-terminal" ? [{ paneID: "t1", label: "shell" }] : null;
const stored = new Map<string, string>();
const listeners = new Map<string, Set<(payload: unknown) => void>>();

function emit(name: string, payload: unknown) {
  for (const fn of [...(listeners.get(name) ?? [])]) fn(payload);
}

let compactMatches = false;
const compactListeners = new Set<() => void>();
function setCompact(matches: boolean) {
  compactMatches = matches;
  for (const l of compactListeners) l();
}

function makeEl(tag: string, id?: string, className?: string): FakeElement {
  const el = doc.createElement(tag);
  if (id) el.id = id;
  if (className) el.className = className;
  return el;
}

function buildShellDom() {
  const detail = makeEl("main", "detail", "detail");
  detail.append(makeEl("canvas", "field", "field"), makeEl("p", "select", "select"));
  const connect = makeEl("section", "connect", "connect");
  connect.hidden = true;
  const form = makeEl("form", "connect-form");
  const formInputs = new Map<string, FakeElement>();
  for (const name of ["user", "host", "keyPath", "password", "session", "port"]) {
    const inp = makeEl("input", undefined, "text-input");
    inp.name = name;
    inp.type = name === "password" ? "password" : "text";
    form.append(inp);
    formInputs.set(name, inp);
  }
  Object.assign(form, { elements: { namedItem: (k: string) => formInputs.get(k) ?? null } });
  connect.append(form);
  detail.append(connect);

  const sidebar = makeEl("aside", "sidebar", "sidebar");
  const topbar = makeEl("header", undefined, "topbar");
  const barRow = makeEl("div", undefined, "bar-row");
  const barTitle = makeEl("div", "bar-title", "bar-title");
  barTitle.append(makeEl("span", undefined, "bar-title-text"));
  barRow.append(
    makeEl("div", "bar-leading", "capsule glass glass-pill"),
    barTitle,
    makeEl("div", "bar-actions", "capsule glass glass-pill"),
  );
  const searchField = makeEl("label", "search-field", "search glass glass-pill");
  searchField.hidden = true;
  const searchInput = makeEl("input", "search");
  searchInput.type = "text";
  searchField.append(makeEl("span", "search-icon", "search-icon"), searchInput);
  topbar.append(barRow, searchField);

  const roster = makeEl("div", "roster", "roster");
  roster.append(makeEl("div", "rows"));
  const foot = makeEl("div", "sidebar-foot", "sidebar-foot");
  foot.append(makeEl("nav", "tabbar", "tabbar glass glass-pill"));
  sidebar.append(topbar, roster, foot);

  doc.body.append(detail, sidebar);
}

const WAITING_ROW = {
  id: "a1",
  title: "alpha",
  preview: "Needs your approval",
  status: "waiting",
  badge: "waiting",
  activity: "Waiting for input",
  avatar: { kind: "initial", label: "A", tone: "amber" },
};
const WORKING_ROW = {
  id: "a2",
  title: "beta",
  preview: "Running tests",
  status: "working",
  badge: "working",
  activity: "Running tests",
  avatar: { kind: "initial", label: "B", tone: "teal" },
};

function makeBoard(machineID: string, rows = [WAITING_ROW, WORKING_ROW], listedAt = new Date().toISOString()) {
  return {
    machineID,
    session: "default",
    listedAt,
    board: {
      needsYou: rows.some(r => r.id === "a1") ? 1 : 0,
      sections: [
        ...(rows.some(r => r.id === "a1") ? [{ key: "needsYou", label: "Waiting", collapsed: false, agentCount: 1, rows: [WAITING_ROW], items: [{ kind: "row", row: WAITING_ROW }] }] : []),
        ...(rows.some(r => r.id === "a2") ? [{ key: "working", label: "Working", collapsed: false, agentCount: 1, rows: [WORKING_ROW], items: [{ kind: "row", row: WORKING_ROW }] }] : []),
      ],
      archived: [],
      emptyFolders: [],
    },
  };
}

/** Idle agents only: i1, and i2 with `two`. */
function makeIdleBoard(two: boolean) {
  const rows = (two ? ["i1", "i2"] : ["i1"]).map(id => ({ ...WORKING_ROW, id, title: id, status: "idle", badge: "idle", activity: "", preview: "" }));
  const b = makeBoard("m1", []);
  return { ...b, board: { ...b.board, sections: [{ key: "idle", label: "Idle", collapsed: true, agentCount: rows.length, rows, items: rows.map(row => ({ kind: "row", row })) }] } };
}

/** Agent i1 working (no idle agents), used to test working then resting again (#1521). */
function makeWorkingBoard() {
  const row = { ...WORKING_ROW, id: "i1", title: "i1" };
  const b = makeBoard("m1", []);
  return { ...b, board: { ...b.board, sections: [{ key: "working", label: "Working", collapsed: false, agentCount: 1, rows: [row], items: [{ kind: "row", row }] }] } };
}

const INITIAL_BOARD = makeBoard("m1", [WAITING_ROW, WORKING_ROW], "2026-12-26T09:00:00Z");

const openViewCalls: { target: { machineID: string; session: string; paneID: string }; token: string }[] = [];
const closeViewCalls: string[] = [];
let gramOpened = 0;
const chatPromptCalls: { token: string; text: string }[] = [];

function keyEvent(key: string, mods: Partial<{ ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean }> = {}): Event {
  return Object.assign(new Event("keydown", { cancelable: true, bubbles: true }), {
    key,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    isComposing: false,
    ...mods,
  });
}

async function settle(ticks = 60) {
  for (let i = 0; i < ticks; i++) await new Promise<void>(resolve => setImmediate(resolve));
}

buildShellDom();
const win = Object.assign(doc.defaultView, {
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
  devicePixelRatio: 1,
  innerWidth: 1280,
  innerHeight: 800,
  location: { href: "http://localhost/", origin: "http://localhost", hash: "", reload() {} },
  navigator: { platform: "Linux x86_64", userAgent: "test" },
});
Object.assign(globalThis, {
  document: doc,
  window: win,
  HTMLElement: FakeElement,
  HTMLButtonElement: FakeElement,
  HTMLInputElement: FakeElement,
  HTMLFormElement: FakeElement,
  HTMLCanvasElement: FakeElement,
  HTMLDetailsElement: class {},
  Node: FakeElement,
  Element: FakeElement,
  devicePixelRatio: 1,
  herdrupHoldsStill: true,
  navigator: win.navigator,
  localStorage: {
    getItem: (k: string) => stored.get(k) ?? null,
    setItem: (k: string, v: string) => { stored.set(k, String(v)); },
    removeItem: (k: string) => { stored.delete(k); },
  },
  getComputedStyle: () => ({ getPropertyValue: (name: string) => name === "--size-sidebar-min" ? "320" : name === "--size-sidebar-max" ? "460" : "280" }),
  CSS: { escape: (text: string) => text },
  matchMedia: (query: string) => {
    if (query.includes("max-width: 700px")) {
      return {
        get matches() { return compactMatches; },
        addEventListener: (_: string, fn: () => void) => compactListeners.add(fn),
        removeEventListener: (_: string, fn: () => void) => compactListeners.delete(fn),
      };
    }
    return { matches: true, addEventListener() {}, removeEventListener() {} };
  },
  requestAnimationFrame: (run: () => void) => setImmediate(run),
  cancelAnimationFrame: clearImmediate,
  innerWidth: 1280,
  innerHeight: 800,
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  MutationObserver: class { observe() {} disconnect() {} },
  mygo: {
    callWith(method: string, args: unknown[]) { return this.call(method, ...args); },
    on: (name: string, l: (payload: unknown) => void) => {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name)!.add(l);
      return () => listeners.get(name)!.delete(l);
    },
    once: () => () => {},
    call: (method: string, ...args: unknown[]) => {
      const answers: Record<string, () => unknown> = {
        "Desk.Machine": () => null,
        "Desk.State": () => ({ phase: "connected", message: "", machine: "dev", herdr: "1.0", live: true }),
        "Desk.Board": () => INITIAL_BOARD,
        "Desk.PendingAgent": () => null,
        "Desk.Machines": () => [],
        "Desk.SharedConnections": () => [],
        "Desk.SessionPills": () => [],
        "Desk.Accounts": () => ({}),
        "Symbols.Image": () => ({ width: 15, height: 15, dataURL: "data:image/png;base64," }),
        "Desk.AccountState": () => ({ signedIn: false }),
        "Desk.AccountProviders": () => [],
        "Desk.PairRequestCurrent": () => null,
        "Desk.TakeGuestInvitation": () => "",
        "Desk.TakePairingLink": () => "",
        "Desk.HasGuestInvitationClipboardText": () => false,
        "Desk.AppUpdate": () => ({ state: "idle" }),
        "Desk.AppUpdatesPending": () => false,
        "Desk.AppUpdateState": () => ({ phase: "idle" }),
        "Desk.GramOpened": () => { gramOpened++; },
        "Desk.GuestGramState": () => ({ active: false, grants: [], recipient: "", saved: [] }),
        "Desk.StarAskState": () => ({ show: false }),
        "Desk.PromptLogOffered": () => false,
        "Desk.PromptLog": () => ({ entries: [], hasMore: false }),
        "Desk.MachineStatuses": () => [],
        "Desk.Peers": () => [],
        "Desk.GramState": () => ({ phase: "ready", unreadCount: 0, draftPosted: 0, messages: [], attachments: [], agents: [], saved: [] }),
        "Desk.GramThreads": () => ({ threads: [], unread: 0 }),
        "Desk.OpenAgentView": () => {
          const target = args[0] as { machineID: string; session: string; paneID: string };
          const token = String(args[1] ?? "tok");
          openViewCalls.push({ target, token });
          return {
            token,
            paneID: target.paneID,
            name: target.paneID === "a1" ? "alpha" : "beta",
            harness: "omp",
            heading: target.paneID === "a1" ? "alpha" : "beta",
            group: "needsYou",
            status: "waiting",
            guest: false,
            guestGram: false,
            plainTerminal: false,
            askForm: false,
            topicSessions: [],
          };
        },
        "Desk.TopicsAvailable": () => false,
        "Desk.PaneMuted": () => false,
        "Desk.CloseAgentView": () => { closeViewCalls.push(String(args[0] ?? "")); },
        "Desk.ChatTranscript": () => JSON.stringify({
          after: "a1",
          session_id: "s1",
          entries: [
            { kind: "user", text: "Hello alpha", ts: 1000, seq: 1 },
            { kind: "assistant", text: "Waiting on your call", ts: 2000, seq: 2 },
          ],
        }),
        "Desk.ChatPrompt": () => {
          chatPromptCalls.push({ token: String(args[0] ?? ""), text: String(args[1] ?? "") });
          return promptAnswer;
        },
        "Desk.SavedPrompts": () => [],
        "Desk.Terminals": () => plainPanes ? { supported: true, panes: plainPanes } : [],
        "Desk.OpenTerminalView": () => {
          const target = args[0] as { machineID: string; session: string; paneID: string }, token = String(args[1] ?? "tok");
          openViewCalls.push({ target, token });
          return { token, paneID: target.paneID, name: "shell", harness: "", heading: "shell", group: "", status: "", guest: false, guestGram: false, plainTerminal: true, askForm: false, topicSessions: [] };
        },
        "Desk.VoiceSettings": () => ({ listenEnabled: false, listenVoice: "", listenSpeed: 1, keySaved: false }),
        "Desk.ReportPageError": () => undefined,
      };
      const fn = answers[method];
      return Promise.resolve(fn ? fn() : null);
    },
  },
});

await import("../src/main");
await settle(80);

function interactionRoot(): FakeElement {
  const el = doc.body.all().find(n => n.classList.contains("agent-detail"));
  assert.ok(el, "interaction root should exist");
  return el;
}

function composerTextarea(): FakeElement {
  const el = interactionRoot().all().find(n => n.tagName === "textarea");
  assert.ok(el, "composer textarea should exist");
  return el;
}

function sendButton(): FakeElement {
  const el = interactionRoot().all().find(n => n.tagName === "button" && n.getAttribute("aria-label") === "Send reply");
  assert.ok(el, "send button should exist");
  return el;
}

function statusCaption(): FakeElement {
  const el = interactionRoot().all().find(n => n.getAttribute("role") === "status");
  assert.ok(el, "status caption should exist");
  return el;
}

function backButton(): FakeElement {
  const el = interactionRoot().all().find(n => n.tagName === "button" && n.getAttribute("aria-label") === "Back");
  assert.ok(el, "back button should exist");
  return el;
}

async function openAlpha(compact = false) {
  setCompact(compact);
  await settle(20);
  const row = doc.getElementById("roster-row-a1")!;
  assert.ok(row, "roster row a1 should render");
  row.dispatchEvent(new Event("click", { bubbles: true }));
  await settle(60);
  assert.equal(openViewCalls.length, 1, "alpha view should open once");
  assert.equal(interactionRoot().hidden, false, "agent page should be visible");
}

if (scenario === "drop-reconnect-chat") {
  await openAlpha(true);
  assert.equal(doc.body.dataset.detail, "page");

  // Type an unsent draft in the composer.
  const input = composerTextarea();
  input.value = "unsent message across drop";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await settle(10);

  // Drop connection with automatic retry.
  emit("state:changed", { phase: "error", message: "broken pipe — retrying in 2s", machine: "dev", herdr: "", live: false });
  await settle(30);

  assert.equal(doc.body.dataset.detail, "page", "narrow layout must keep agent page open during reconnect");
  assert.equal(interactionRoot().hidden, false, "agent page stays visible during reconnect");
  assert.equal(statusCaption().textContent, "Reconnecting…", "neutral Reconnecting… caption shown");
  assert.equal(sendButton().disabled, true, "Send button disabled while reconnecting");
  assert.equal(composerTextarea().value, "unsent message across drop", "draft stays visible while reconnecting");

  // Attempting to send while down must not dispatch any prompt.
  sendButton().dispatchEvent(new Event("click", { bubbles: true }));
  composerTextarea().dispatchEvent(keyEvent("Enter"));
  await settle(20);
  assert.equal(chatPromptCalls.length, 0, "no prompt sent while reconnecting");

  // Reconnect dialing phase keeps the suspended page in place.
  emit("state:changed", { phase: "connecting", message: "", machine: "dev", herdr: "", live: false });
  await settle(20);
  assert.equal(interactionRoot().hidden, false);
  assert.equal(statusCaption().textContent, "Reconnecting…");
  assert.equal(openViewCalls.length, 1, "must not reopen before connected + fresh board");

  // Connection returns, then fresh board arrives.
  emit("state:changed", { phase: "connected", message: "", machine: "dev", herdr: "1.0", live: true });
  await settle(20);
  assert.equal(openViewCalls.length, 1, "waits for fresh board after reconnect");

  emit("board:changed", makeBoard("m1", [WAITING_ROW, WORKING_ROW], "2026-12-26T09:00:05Z"));
  await settle(80);

  assert.equal(openViewCalls.length, 2, "agent view rebuilt once connected with fresh board");
  assert.equal(openViewCalls[1]!.target.paneID, "a1", "rebuilt on the same agent");
  assert.notEqual(openViewCalls[1]!.token, openViewCalls[0]!.token, "uses a fresh backend view token");
  assert.equal(doc.body.dataset.detail, "page", "still on agent page in phone layout");
  assert.equal(interactionRoot().hidden, false, "agent page visible after rebuild");
  assert.equal(statusCaption().textContent, "", "Reconnecting… cleared after rebuild");
  assert.equal(sendButton().disabled, false, "Send re-enabled after rebuild");
  assert.equal(composerTextarea().value, "unsent message across drop", "unsent draft survived reconnect");
  assert.notEqual(doc.activeElement, composerTextarea(), "restore does not focus composer (no Android keyboard popup)");
} else if (scenario === "drop-navigated-back") {
  await openAlpha(true);
  emit("state:changed", { phase: "error", message: "broken pipe — retrying in 2s", machine: "dev", herdr: "", live: false });
  await settle(20);
  assert.equal(interactionRoot().hidden, false);

  // User taps Back to return to the list while disconnected.
  backButton().dispatchEvent(new Event("click", { bubbles: true }));
  await settle(30);
  assert.equal(doc.body.dataset.detail, "", "Back returned to agent list");
  assert.ok(interactionRoot().hidden || (interactionRoot() as unknown as { inert?: boolean }).inert, "agent page closed or leaving");

  // Reconnect completes: must NOT reopen alpha.
  emit("state:changed", { phase: "connected", message: "", machine: "dev", herdr: "1.0", live: true });
  emit("board:changed", makeBoard("m1", [WAITING_ROW, WORKING_ROW], "2026-12-26T09:00:05Z"));
  await settle(80);

  assert.equal(openViewCalls.length, 1, "navigating back while down cancels restore");
  assert.equal(doc.body.dataset.detail, "", "remains on agent list after reconnect");
} else if (scenario === "drop-navigated-gram") {
  await openAlpha(false);
  emit("state:changed", { phase: "error", message: "broken pipe — retrying in 2s", machine: "dev", herdr: "", live: false });
  await settle(20);
  assert.equal(interactionRoot().hidden, false);

  // User switches to Gram tab while down, then back to Agents.
  const tabbar = doc.getElementById("tabbar")!;
  const gramTab = tabbar.all().find(n => n.dataset.tab === "gram");
  const agentsTab = tabbar.all().find(n => n.dataset.tab === "agents");
  assert.ok(gramTab && agentsTab, "Gram and Agents tabs should exist");
  gramTab.dispatchEvent(new Event("click", { bubbles: true }));
  await settle(20);
  agentsTab.dispatchEvent(new Event("click", { bubbles: true }));
  await settle(20);

  emit("state:changed", { phase: "connected", message: "", machine: "dev", herdr: "1.0", live: true });
  emit("board:changed", makeBoard("m1", [WAITING_ROW, WORKING_ROW], "2026-12-26T09:00:05Z"));
  await settle(80);

  assert.equal(openViewCalls.length, 1, "switching to Gram while down cancels restore");
  assert.equal(interactionRoot().hidden, true, "does not reopen agent after returning from Gram");
} else if (scenario === "drop-machine-switched") {
  await openAlpha(false);
  emit("state:changed", { phase: "error", message: "broken pipe — retrying in 2s", machine: "dev", herdr: "", live: false });
  await settle(20);
  assert.equal(interactionRoot().hidden, false);

  // Switch to a different machine while down.
  emit("state:changed", { phase: "connecting", message: "", machine: "other-host", herdr: "", live: false });
  await settle(20);
  assert.equal(interactionRoot().hidden, true, "switching machine closes suspended agent");

  emit("state:changed", { phase: "connected", message: "", machine: "other-host", herdr: "1.0", live: true });
  emit("board:changed", makeBoard("m2", [WAITING_ROW, WORKING_ROW], "2026-12-26T09:00:05Z"));
  await settle(80);

  assert.equal(openViewCalls.length, 1, "machine switch cancels restore");
  assert.equal(interactionRoot().hidden, true, "agent from old machine is not restored on new machine");
} else if (scenario === "drop-explicit-disconnect") {
  await openAlpha(false);

  // User explicitly disconnects -> phase "idle".
  emit("state:changed", { phase: "idle", message: "", machine: "", herdr: "", live: false });
  await settle(20);
  assert.equal(interactionRoot().hidden, true, "explicit disconnect closes agent page");

  // Reconnecting later does not restore the closed agent.
  emit("state:changed", { phase: "connecting", message: "", machine: "dev", herdr: "", live: false });
  emit("state:changed", { phase: "connected", message: "", machine: "dev", herdr: "1.0", live: true });
  emit("board:changed", makeBoard("m1", [WAITING_ROW, WORKING_ROW], "2026-12-26T09:00:05Z"));
  await settle(80);

  assert.equal(openViewCalls.length, 1, "explicit disconnect cancels restore");
  assert.equal(interactionRoot().hidden, true);
} else if (scenario === "drop-final-error") {
  await openAlpha(false);
  emit("state:changed", { phase: "error", message: "broken pipe — retrying in 2s", machine: "dev", herdr: "", live: false });
  await settle(20);
  assert.equal(interactionRoot().hidden, false);

  // Permanent error (no retrying suffix) closes the page and cancels restore.
  emit("state:changed", { phase: "error", message: "host key changed", machine: "dev", herdr: "", live: false });
  await settle(20);
  assert.equal(interactionRoot().hidden, true, "final connection error closes agent page");

  emit("state:changed", { phase: "connected", message: "", machine: "dev", herdr: "1.0", live: true });
  emit("board:changed", makeBoard("m1", [WAITING_ROW, WORKING_ROW], "2026-12-26T09:00:05Z"));
  await settle(80);

  assert.equal(openViewCalls.length, 1, "final connection error cancels restore");
  assert.equal(interactionRoot().hidden, true);
} else if (scenario === "drop-agent-gone") {
  await openAlpha(true);
  emit("state:changed", { phase: "error", message: "broken pipe — retrying in 2s", machine: "dev", herdr: "", live: false });
  await settle(20);
  assert.equal(interactionRoot().hidden, false);

  // Reconnects, but alpha is no longer on the board.
  emit("state:changed", { phase: "connected", message: "", machine: "dev", herdr: "1.0", live: true });
  emit("board:changed", makeBoard("m1", [WORKING_ROW], "2026-12-26T09:00:05Z"));
  await settle(80);

  assert.equal(openViewCalls.length, 1, "absent agent is not reopened");
  assert.equal(interactionRoot().hidden, true, "falls back to agent list when agent is gone");
  assert.equal(doc.body.dataset.detail, "", "phone layout returns to list when agent is gone");
} else if (scenario === "drop-while-sending") {
  await openAlpha();
  let fail!: (error: Error) => void;
  promptAnswer = new Promise((_, reject) => { fail = reject; });
  composerTextarea().value = "in flight";
  composerTextarea().dispatchEvent(new Event("input", { bubbles: true }));
  sendButton().dispatchEvent(new Event("click", { bubbles: true }));
  await settle(20);
  assert.equal(chatPromptCalls.length, 1, "the send is in flight");
  emit("state:changed", { phase: "error", message: "broken pipe — retrying in 2s", machine: "dev", herdr: "", live: false });
  await settle(20);
  fail(new Error("broken pipe"));
  await settle(40);
  assert.equal(sendButton().disabled, true, "a failed send must not enable Send while reconnecting");
  assert.equal(composerTextarea().value, "in flight", "the text comes back");
} else if (
  scenario === "idle-one-opened"
  || scenario === "idle-one-left"
  || scenario === "idle-one-closed"
  || scenario === "idle-one-works-and-rests"
  || scenario === "idle-one-notification-works-and-rests"
  || scenario === "idle-one-opened-while-working"
) {
  const press = async (id: string) => { doc.getElementById(id)!.dispatchEvent(new Event("click", { bubbles: true })); await settle(80); };
  const show = async (two: boolean) => { emit("board:changed", makeIdleBoard(two)); await settle(80); };
  const showWorking = async () => { emit("board:changed", makeWorkingBoard()); await settle(80); };
  const listed = () => !!doc.getElementById("roster-row-i1");
  await show(false);
  assert.ok(listed(), "a single idle agent is listed at once");
  if (scenario === "idle-one-opened") {
    await press("roster-row-i1");
    await show(true);
    assert.ok(listed(), "the open agent stays listed when a second one starts");
  } else if (scenario === "idle-one-opened-while-working") {
    await showWorking();
    await press("roster-row-i1");
    await show(false);
    await show(true);
    assert.ok(listed(), "an agent opened while it worked stays listed when a second one rests");
  } else if (scenario === "idle-one-left") {
    await show(true);
    assert.ok(!listed(), "nobody opened it: two idle agents start closed");
  } else if (scenario === "idle-one-works-and-rests" || scenario === "idle-one-notification-works-and-rests") {
    if (scenario === "idle-one-notification-works-and-rests") {
      emit("agent:open", { machineID: "m1", session: "", paneID: "i1" });
      await settle(80);
      assert.equal(openViewCalls.length, 1, "notification opens the idle agent");
      assert.equal(openViewCalls[0]!.target.paneID, "i1");
    } else {
      await press("roster-row-i1");
    }
    await showWorking();
    await show(true);
    assert.ok(listed(), "Idle stays open when the open agent works and rests again with two idle agents");
    await press("roster-disclosure-idle");
    assert.ok(!listed(), "manual collapse closes Idle");
    await show(true);
    assert.ok(!listed(), "manual collapse stays closed with two idle agents");
    await show(false);
    assert.ok(!listed(), "manual collapse stays closed with one idle agent");
  } else {
    await press("roster-disclosure-idle");
    assert.ok(!listed(), "the row closes");
    await show(false);
    assert.ok(!listed(), "and stays closed on the next list");
  }
} else if (scenario === "drop-same-row-pressed") {
  await openAlpha();
  emit("state:changed", { phase: "error", message: "broken pipe — retrying in 2s", machine: "dev", herdr: "", live: false });
  emit("state:changed", { phase: "connecting", message: "", machine: "dev", herdr: "", live: false });
  await settle(20);
  doc.getElementById("roster-row-a1")!.dispatchEvent(new Event("click", { bubbles: true }));
  await settle(40);
  assert.equal(openViewCalls.length, 1, "nothing opens on the dead connection");
  assert.equal(statusCaption().textContent, "Reconnecting…");
  emit("state:changed", { phase: "connected", message: "", machine: "dev", herdr: "1.0", live: true });
  emit("board:changed", makeBoard("m1", [WAITING_ROW, WORKING_ROW], "2026-12-26T09:00:05Z"));
  await settle(80);
  assert.equal(openViewCalls.length, 2, "the page is rebuilt once the connection is back");
  assert.equal(sendButton().disabled, false);
} else if (scenario === "gram-alert-left" || scenario === "gram-alert-left-settings") {
  const tabs = () => doc.body.all().filter(n => n.classList.contains("tab") && !!n.dataset.tab);
  const current = () => tabs().find(n => n.getAttribute("aria-current") === "page")?.dataset.tab;
  emit("gram:open", "guest:h1/g7");
  await settle(20);
  if (scenario === "gram-alert-left-settings") {
    win.dispatchEvent(new CustomEvent("open-account-settings"));
  } else {
    const back = doc.body.all().find(n => n.getAttribute("aria-label") === "Choose host");
    assert.ok(back, "the owner's bar offers the hosts screen");
    back.dispatchEvent(new Event("click", { bubbles: true }));
  }
  await settle(20);
  assert.equal(gramOpened, 1, "the alert is done with, so a reload does not replay it");
  // The share is opened later, from the hosts screen, and shares Gram.
  const access = { guestID: "g7", guestName: "", machineLabel: "h1", ownerName: "Olga", agentName: "vera", agentTarget: "", endpoint: { relay: "", hostID: "h1", hostPublic: "" }, acceptedAt: "" };
  emit("state:changed", { phase: "connected", message: "", machine: "h1", herdr: "1.0", live: true, guest: { access, features: { gram: true, push: true, multi_request: true }, fingerprint: "" } });
  await settle(20);
  const grant = { id: "h1/g7", agent: "vera", owner: "Olga", machine: "h1", terminal: "", gram: true, ready: true };
  const gram = { phase: "ready", unreadCount: 0, draftPosted: 0, messages: [], attachments: [], agents: [], saved: [] };
  tabs().find(n => n.dataset.tab === "agents")!.click();
  await settle(20);
  emit("guest-gram:changed", { active: true, grants: [{ grant, gram }], recipient: "", saved: [] });
  await settle(20);
  assert.deepEqual(tabs().map(n => n.dataset.tab), ["agents", "gram", "settings"], "the share offers Gram");
  assert.equal(current(), "agents", "the share opens on its agents");
} else if (scenario === "drop-plain-terminal") {
  const row = doc.body.all().find(n => n.classList.contains("saved-terminal-row") && n.dataset.id === "t1");
  assert.ok(row, "the plain terminal's row should render");
  row.dispatchEvent(new Event("click", { bubbles: true }));
  await settle(60);
  assert.equal(openViewCalls.length, 1);
  emit("state:changed", { phase: "error", message: "EOF — retrying in 2s", machine: "dev", herdr: "", live: false });
  // The web link outlives the error: a board and the same terminal list still arrive before "connected".
  emit("board:changed", makeBoard("m1", [WAITING_ROW, WORKING_ROW], "2026-12-26T09:00:02Z"));
  await settle(1200);
  assert.equal(openViewCalls.length, 1, "nothing opens while the connection is down");
  emit("state:changed", { phase: "connected", message: "", machine: "dev", herdr: "1.0", live: true });
  emit("board:changed", makeBoard("m1", [WAITING_ROW, WORKING_ROW], "2026-12-26T09:00:05Z"));
  await new Promise(resolve => setTimeout(resolve, 1500)); // the cache asks at most once a second
  assert.equal(openViewCalls.length, 2, "an unchanged terminal list still restores the terminal");
  assert.equal(openViewCalls[1]!.target.paneID, "t1");
} else {
  throw new Error(`unknown scenario: ${scenario}`);
}

process.exit(0);

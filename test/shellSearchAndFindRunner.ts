// Isolated child-process runner for full-shell src/main.ts behavioral tests.
// Invoked by test/shellSearchAndFind.test.ts so src/main.ts's module-level timers and
// singletons never leak into other test files sharing the parent bun test process.
import assert from "node:assert/strict";
import { FakeDocument, FakeElement } from "./fakeDom";

const scenario = process.argv[2];

/** Enhances a FakeElement instance with real classList mutations, blur(), inert, offsetTop,
 *  scrollTo(), insertAdjacentHTML(), cloneNode(), select options, and attribute-aware querySelectorAll(). */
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

const stored = new Map<string, string>();
const listeners = new Map<string, Set<(payload: unknown) => void>>();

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
const BOARD_UPDATE = {
  machineID: "m1",
  session: "default",
  listedAt: Date.now(),
  board: {
    needsYou: 1,
    sections: [
      { key: "needsYou", label: "Waiting", collapsed: false, agentCount: 1, rows: [WAITING_ROW], items: [{ kind: "row", row: WAITING_ROW }] },
      { key: "working", label: "Working", collapsed: false, agentCount: 1, rows: [WORKING_ROW], items: [{ kind: "row", row: WORKING_ROW }] },
    ],
    archived: [],
    emptyFolders: [],
  },
};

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
  // The sidebar's bounds as tokens.css carries them (320…460, default 400), so its resizer has a
  // width to reset; every other token reads 280.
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
        "Desk.Board": () => BOARD_UPDATE,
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
        "Desk.StarAskState": () => ({ show: false }),
        "Desk.PromptLogOffered": () => false,
        "Desk.PromptLog": () => ({ entries: [], hasMore: false }),
        "Desk.MachineStatuses": () => [],
        "Desk.Peers": () => [],
        "Desk.GramState": () => ({ phase: "ready", unreadCount: 0, draftPosted: 0, messages: [], attachments: [], agents: [], saved: [] }),
        "Desk.GramThreads": () => ({ threads: [], unread: 0 }),
        "Desk.OpenAgentView": () => ({
          token: args[1] ?? "tok-1",
          paneID: "a1",
          name: "alpha",
          harness: "omp",
          heading: "alpha",
          group: "needsYou",
          status: "waiting",
          guest: false,
          guestGram: false,
          plainTerminal: false,
          askForm: false,
          topicSessions: [],
        }),
        "Desk.TopicsAvailable": () => false,
        "Desk.PaneMuted": () => false,
        "Desk.CloseAgentView": () => undefined,
        "Desk.ChatTranscript": () => JSON.stringify({
          after: "a1",
          session_id: "s1",
          entries: [
            { kind: "user", text: "Hello alpha", ts: 1000, seq: 1 },
            { kind: "assistant", text: "Waiting on your call", ts: 2000, seq: 2 },
          ],
        }),
        "Desk.SavedPrompts": () => [],
        "Desk.Terminals": () => [],
        "Desk.ReportPageError": () => undefined,
      };
      const fn = answers[method];
      return Promise.resolve(fn ? fn() : null);
    },
  },
});

// Boot the real desktop shell module inside this isolated child process.
await import("../src/main");
await settle(80);

if (scenario === "compact-ctrl-f") {
  setCompact(true);
  await settle(20);

  const row = doc.getElementById("roster-row-a1")!;
  assert.ok(row, "roster row a1 should render");
  // Focus roster row and press Enter to open Chat covering the sidebar in phone layout.
  row.focus();
  row.dispatchEvent(keyEvent("Enter"));
  await settle(60);

  assert.equal(doc.body.dataset.detail, "page", "compact Chat should set body[data-detail=page]");
  assert.equal(doc.activeElement, row, "covered roster row retains DOM focus behind Chat");

  const searchField = doc.getElementById("search-field")!;
  const findBar = doc.body.all().find(n => n.classList.contains("pane-find"))!;
  const findInput = findBar.all().find(n => n.tagName === "input")!;
  assert.equal(searchField.hidden, true);
  assert.equal(findBar.hidden, true);

  // Shift+Ctrl+F must be ignored consistently on both surfaces.
  const shifted = keyEvent("f", { ctrlKey: true, shiftKey: true });
  doc.defaultView.dispatchEvent(shifted);
  assert.equal(shifted.defaultPrevented, false, "Shift+Ctrl+F should not be captured");
  assert.equal(findBar.hidden, true);
  assert.equal(searchField.hidden, true);

  // Ctrl+F must open and focus the visible agent Find, NOT the covered roster #search.
  const ev = keyEvent("f", { ctrlKey: true });
  doc.defaultView.dispatchEvent(ev);
  assert.equal(ev.defaultPrevented, true, "Ctrl+F should be handled by agent Find");
  assert.equal(findBar.hidden, false, "visible agent Find should open in compact layout");
  assert.equal(doc.activeElement, findInput, "agent Find input should receive focus");
  assert.equal(searchField.hidden, true, "covered roster search must stay closed");

  // In split layout (both panes visible), focus inside #sidebar routes Ctrl+F to sidebar #search.
  setCompact(false);
  await settle(20);
  findInput.dispatchEvent(keyEvent("Escape"));
  assert.equal(findBar.hidden, true);
  row.focus();
  const splitFromSidebar = keyEvent("f", { ctrlKey: true });
  doc.defaultView.dispatchEvent(splitFromSidebar);
  assert.equal(splitFromSidebar.defaultPrevented, true);
  assert.equal(searchField.hidden, false, "split-view sidebar focus should open roster Search");
  assert.equal(doc.activeElement, doc.getElementById("search"));
  assert.equal(findBar.hidden, true);

  // Close sidebar search and minimise sidebar on desktop: Ctrl+F opens agent Find, not inert #search.
  const searchInput = doc.getElementById("search")!;
  searchInput.dispatchEvent(keyEvent("Escape"));
  await settle(20);
  assert.equal(searchField.hidden, true);
  const sidebar = doc.getElementById("sidebar")! as FakeElement & { inert: boolean };
  sidebar.inert = true;
  doc.body.classList.add("sidebar-minimized");
  row.focus();
  const minimizedFind = keyEvent("f", { ctrlKey: true });
  doc.defaultView.dispatchEvent(minimizedFind);
  assert.equal(minimizedFind.defaultPrevented, true);
  assert.equal(findBar.hidden, false, "minimised desktop sidebar must route Ctrl+F to agent Find");
  assert.equal(doc.activeElement, findInput);
  assert.equal(searchField.hidden, true);
} else if (scenario === "needs-you-after-search-dismiss") {
  const roster = doc.getElementById("roster")!;
  const searchField = doc.getElementById("search-field")!;
  const searchInput = doc.getElementById("search")!;
  const sidebar = doc.getElementById("sidebar")!;
  const pill = doc.body.all().find(n => n.classList.contains("needs-you-pill"))!;
  const searchToggle = doc.body.all().find(n => n.tagName === "button" && n.getAttribute("aria-label") === "Search agents")!;
  assert.ok(pill, "needs-you pill should mount");
  assert.ok(searchToggle, "Search agents button should mount");

  // Open Search, type a query, press Escape once to clear the query while keeping Search open.
  searchToggle.click();
  await settle(20);
  searchInput.value = "alpha";
  searchInput.dispatchEvent(new Event("input"));
  await settle(30);
  searchInput.focus();
  searchInput.dispatchEvent(keyEvent("Escape"));
  await settle(30);
  assert.equal(searchInput.value, "");
  assert.equal(searchField.hidden, false);
  assert.equal((searchField as FakeElement & { inert?: boolean }).inert, false, "open Search field must not be inert");
  assert.equal(sidebar.classList.contains("search-open"), true);

  // Give the waiting row layout geometry and scroll past Waiting while Search is still open.
  const redrawnWaiting = doc.getElementById("roster-row-a1")! as FakeElement & { offsetTop: number };
  redrawnWaiting.offsetTop = 80;
  redrawnWaiting.offsetHeight = 72;
  roster.scrollTop = 1100;
  roster.dispatchEvent(new Event("scroll"));
  assert.equal(pill.classList.contains("shown"), false, "pill stays hidden while Search is open");

  // Second Escape closes the already-empty Search, restores focus to the visible Search toggle,
  // and recomputes Needs You so the pill returns immediately at scrollTop 1100.
  searchInput.focus();
  searchInput.dispatchEvent(keyEvent("Escape"));
  await settle(40);
  assert.equal(searchField.hidden, true, "Search field should close on second Escape");
  assert.equal((searchField as FakeElement & { inert?: boolean }).inert, true, "closing Search field must immediately become inert so Tab skips it during exit animation");
  assert.equal(sidebar.classList.contains("search-open"), false);
  assert.equal(doc.activeElement, searchToggle, "dismissing focused Search restores focus to Search toggle");
  assert.equal(pill.classList.contains("shown"), true, "Needs You pill should be restored after Search closes");
} else if (scenario === "find-escape-resizer") {
  // Open alpha's page in the split layout and open its Find.
  const row = doc.getElementById("roster-row-a1")!;
  row.focus();
  row.dispatchEvent(keyEvent("Enter"));
  await settle(60);
  const findBar = doc.body.all().find(n => n.classList.contains("pane-find"))!;
  const findToggle = doc.body.all().find(n => n.tagName === "button" && n.getAttribute("aria-label") === "Search")!;
  assert.ok(findToggle, "the page's Search toggle should mount");
  findToggle.click();
  assert.equal(findBar.hidden, false, "Find should open");

  // The focused resizer keeps its own Escape: the width goes back to the default, Find stays.
  const handle = doc.body.all().find(n => n.classList.contains("sidebar-resizer"))! as FakeElement & { onkeydown: ((e: Event) => void) | null };
  // The fake runs no onkeydown; a browser runs it with the target's own listeners, which a
  // capture listener's stopPropagation skips.
  handle.addEventListener("keydown", event => handle.onkeydown?.(event));
  handle.focus();
  handle.dispatchEvent(keyEvent("ArrowRight"));
  assert.equal(handle.getAttribute("aria-valuenow"), "410");
  handle.dispatchEvent(keyEvent("Escape"));
  assert.equal(handle.getAttribute("aria-valuenow"), "400", "Escape on the focused resizer resets the sidebar width");
  assert.equal(findBar.hidden, false, "Escape on the resizer leaves Find open");
  assert.equal(doc.activeElement, handle);

  // Escape from inside the page still closes Find.
  findToggle.focus();
  findToggle.dispatchEvent(keyEvent("Escape"));
  assert.equal(findBar.hidden, true, "Escape inside the page closes Find");
} else {
  throw new Error(`unknown scenario: ${scenario}`);
}

process.exit(0);

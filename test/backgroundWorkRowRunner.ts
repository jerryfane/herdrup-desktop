// Isolated child-process runner for background work indicator behavioral tests on src/main.ts.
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
    return origMatches(selector);
  };
  const origQuerySelector = node.querySelector.bind(node);
  node.querySelector = (selector: string) => {
    const scoped = /^:scope\s*>\s*(.+)$/.exec(selector);
    if (scoped) return node.children.find(c => c.matches(scoped[1]!)) ?? null;
    return origQuerySelector(selector);
  };
  node.querySelectorAll = (selector: string) => {
    const scoped = /^:scope\s*>\s*(.+)$/.exec(selector);
    if (scoped) return node.children.filter(c => c.matches(scoped[1]!));
    return node.all().filter(n => n !== node && (n.matches(selector) || n.tagName === selector));
  };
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

const mkRow = (id: string, title: string, badge: string, extra: Record<string, unknown> = {}) => ({
  id,
  title,
  agent: "omp",
  status: badge === "working" ? "working" : "idle",
  badge,
  preview: `${title} preview`,
  initial: title[0]!.toUpperCase(),
  tint: 0,
  match: [title],
  name: title,
  terminalID: `t-${id}`,
  starred: false,
  avatar: { kind: "default" },
  ...extra,
});

function makeBoard(opts: { p1Bg?: number; p2Bg?: number; p5Bg?: number; p3Bg?: number }) {
  const working = [mkRow("p3", "gitmoot", "working", opts.p3Bg !== undefined ? { backgroundWork: opts.p3Bg } : {})];
  const idle = [
    mkRow("p1", "herdr-app", "none", opts.p1Bg !== undefined ? { backgroundWork: opts.p1Bg } : {}),
    mkRow("p2", "agy", "none", { starred: true, stale: true, ...(opts.p2Bg !== undefined ? { backgroundWork: opts.p2Bg } : {}) }),
    mkRow("p5", "notes", "none", opts.p5Bg !== undefined ? { backgroundWork: opts.p5Bg } : {}),
    mkRow("p6", "relay", "none"), // backgroundWork absent
  ];
  return {
    machineID: "m1",
    session: "default",
    listedAt: new Date().toISOString(),
    board: {
      needsYou: 0,
      total: working.length + idle.length,
      sections: [
        { key: "working", label: "working", collapsed: false, agentCount: working.length, rows: working, items: working.map(r => ({ kind: "row", row: r })) },
        // backgroundWorkCount is Go's post-layout count (internal/herdr/folders.go); no folders here.
        { key: "idle", label: "idle", collapsed: true, agentCount: idle.length, backgroundWorkCount: idle.filter(r => (r.backgroundWork ?? 0) > 0).length, rows: idle, items: idle.map(r => ({ kind: "row", row: r })) },
      ],
      archived: [],
      emptyFolders: [],
    },
  };
}

const setFolderOpenCalls: Array<{ id: string; open: boolean }> = [];
const mkFolder = (
  id: string,
  name: string,
  open: boolean,
  count: string,
  extra: Record<string, unknown> = {},
) => ({
  id,
  name,
  open,
  waiting: 0,
  stopped: 0,
  count,
  summary: "idle",
  picture: [],
  ...extra,
});

function makeFolderBoard(opts: {
  agyOpen: boolean;
  agyBg?: number;
  agyBreakdown?: { subagents: number; reviews: number; ci_checks: number };
  quietOpen?: boolean;
}) {
  const memberA = mkRow("p-agy-a", "agy", "none", {
    folderID: "f-agy",
    ...(opts.agyBg ? { backgroundWork: opts.agyBg, ...(opts.agyBreakdown ? { backgroundWorkBreakdown: opts.agyBreakdown } : {}) } : {}),
  });
  const memberB = mkRow("p-agy-b", "agy-helper", "none", { folderID: "f-agy" });
  const quietMember = mkRow("p-q1", "quiet-agent", "none", { folderID: "f-quiet" });
  const agyFolder = mkFolder("f-agy", "agy", opts.agyOpen, "2 agents", {
    picture: [memberA, memberB],
    ...(opts.agyBg !== undefined && opts.agyBg > 0 ? { backgroundWork: opts.agyBg } : {}),
    ...(opts.agyBreakdown ? { backgroundWorkBreakdown: opts.agyBreakdown } : {}),
  });
  const quietFolder = mkFolder("f-quiet", "quiet", opts.quietOpen ?? false, "1 agent", {
    picture: [quietMember],
  });
  const items: Array<Record<string, unknown>> = [
    { kind: "folder", folder: agyFolder },
    ...(opts.agyOpen ? [{ kind: "agent", row: memberA }, { kind: "agent", row: memberB }] : []),
    { kind: "folder", folder: quietFolder },
    ...(opts.quietOpen ? [{ kind: "agent", row: quietMember }] : []),
  ];
  const rows = [memberA, memberB, quietMember];
  return {
    machineID: "m1",
    session: "default",
    listedAt: new Date().toISOString(),
    board: {
      needsYou: 0,
      total: rows.length,
      sections: [
        { key: "needsYou", label: "needs you", collapsed: false, agentCount: rows.length, rows, items },
      ],
      archived: [],
      emptyFolders: [],
    },
  };
}

let currentBoard: Record<string, unknown> = scenario === "folder-background-work"
  ? makeFolderBoard({ agyOpen: false })
  : makeBoard({ p1Bg: 3, p2Bg: 1, p5Bg: 0, p3Bg: 2 });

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
  getComputedStyle: () => ({ getPropertyValue: () => "280" }),
  CSS: { escape: (text: string) => text },
  matchMedia: (query: string) => ({
    matches: !query.includes("max-width: 700px"),
    addEventListener() {},
    removeEventListener() {},
  }),
  requestAnimationFrame: (run: () => void) => setImmediate(run),
  cancelAnimationFrame: clearImmediate,
  innerWidth: 1280,
  innerHeight: 800,
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  MutationObserver: class { observe() {} disconnect() {} },
  mygo: {
    on: (name: string, l: (payload: unknown) => void) => {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name)!.add(l);
      return () => listeners.get(name)!.delete(l);
    },
    once: () => () => {},
    call: (method: string, ...args: unknown[]) => {
      if (method === "Desk.SetFolderOpen") {
        setFolderOpenCalls.push({ id: String(args[0]), open: Boolean(args[1]) });
        return Promise.resolve(null);
      }
      const answers: Record<string, () => unknown> = {
        "Desk.Machine": () => null,
        "Desk.State": () => ({ phase: "connected", message: "", machine: "dev", herdr: "1.0", live: true }),
        "Desk.Board": () => currentBoard,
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
        "Desk.SavedPrompts": () => [],
        "Desk.SavedTerminals": () => [],
        "Desk.ReportPageError": () => undefined,
      };
      const fn = answers[method];
      return Promise.resolve(fn ? fn() : null);
    },
  },
});

await import("../src/main");
await settle(80);

function emitBoard(next: Record<string, unknown>) {
  currentBoard = next;
  for (const fn of listeners.get("board:changed") ?? []) fn(next);
}

function assertBgMark(container: FakeElement, expectedCount: string, expectedLabel: string, expectedClass: string) {
  const mark = container.querySelector(".bg-mark");
  assert.ok(mark, `expected .bg-mark in ${container.id || container.className}`);
  assert.ok(mark.classList.contains(expectedClass), `expected .${expectedClass} on .bg-mark, got "${mark.className}"`);
  assert.equal(mark.getAttribute("aria-label"), expectedLabel);
  assert.equal(mark.children.length, 2, "expected spinner and count inside .bg-mark");
  const spinner = mark.children[0]!;
  assert.ok(spinner.classList.contains("activity-spinner"), "expected .activity-spinner first inside .bg-mark");
  assert.equal(spinner.getAttribute("aria-hidden"), "true");
  assert.equal(mark.children[1]!.textContent, expectedCount);
  assert.equal(mark.children[1]!.getAttribute("aria-hidden"), "true");
  return mark;
}

if (scenario === "rows-and-disclosure") {
  // Collapsed Idle disclosure shows spinner + 2 before .count.
  const discClosed = doc.getElementById("roster-disclosure-idle");
  assert.ok(discClosed, "expected Idle disclosure");
  const markClosed = assertBgMark(discClosed, "2", "2 with background work", "t-disclosure-count");
  const countIdxClosed = discClosed.children.findIndex(c => c.classList.contains("count"));
  const markIdxClosed = discClosed.children.indexOf(markClosed);
  assert.ok(markIdxClosed >= 0 && markIdxClosed < countIdxClosed, "disclosure .bg-mark must come before .count");

  // Working row suppresses .bg-mark even when backgroundWork > 0.
  const workingRow = doc.getElementById("roster-row-p3");
  assert.ok(workingRow, "expected working row p3");
  assert.equal(workingRow.querySelector(".bg-mark"), null, "working row must not show .bg-mark");

  // Open Idle disclosure to inspect idle rows and open disclosure.
  discClosed.dispatchEvent(new Event("click", { bubbles: true }));
  await settle(60);

  const discOpen = doc.getElementById("roster-disclosure-idle");
  assert.ok(discOpen, "expected open Idle disclosure");
  assertBgMark(discOpen, "2", "2 with background work", "t-disclosure-count");

  // Idle row p1 (backgroundWork: 3): after .name, before .spacer.
  const row1 = doc.getElementById("roster-row-p1");
  assert.ok(row1, "expected idle row p1");
  const line1 = row1.querySelector(".line1")!;
  const mark1 = assertBgMark(line1, "3", "3 running in background", "t-row-age");
  const nameIdx1 = line1.children.findIndex(c => c.classList.contains("name"));
  const spacerIdx1 = line1.children.findIndex(c => c.classList.contains("spacer"));
  const markIdx1 = line1.children.indexOf(mark1);
  assert.ok(markIdx1 > nameIdx1 && markIdx1 < spacerIdx1, "p1 .bg-mark must sit after .name and before .spacer");

  // Idle row p2 (backgroundWork: 1, starred + stale): after star and markers.
  const row2 = doc.getElementById("roster-row-p2");
  assert.ok(row2, "expected idle row p2");
  const line2 = row2.querySelector(".line1")!;
  const mark2 = assertBgMark(line2, "1", "1 running in background", "t-row-age");
  const staleIdx2 = line2.children.findIndex(c => c.classList.contains("stale"));
  const markIdx2 = line2.children.indexOf(mark2);
  assert.ok(staleIdx2 >= 0 && markIdx2 > staleIdx2, "p2 .bg-mark must sit after star and rowMarkers");

  // Idle row p5 (backgroundWork: 0) and p6 (absent): no .bg-mark.
  const row5 = doc.getElementById("roster-row-p5");
  assert.ok(row5, "expected idle row p5");
  assert.equal(row5.querySelector(".bg-mark"), null, "zero backgroundWork must not show .bg-mark");

  const row6 = doc.getElementById("roster-row-p6");
  assert.ok(row6, "expected idle row p6");
  assert.equal(row6.querySelector(".bg-mark"), null, "absent backgroundWork must not show .bg-mark");
} else if (scenario === "in-place-update") {
  // Open Idle first so rows are mounted for in-place patching.
  const disc = doc.getElementById("roster-disclosure-idle");
  assert.ok(disc, "expected Idle disclosure");
  disc.dispatchEvent(new Event("click", { bubbles: true }));
  await settle(60);

  const row1Before = doc.getElementById("roster-row-p1")!;
  assertBgMark(row1Before.querySelector(".line1")!, "3", "3 running in background", "t-row-age");

  // Update in place: p1 drops to 0, p5 rises to 4, p2 stays 1 -> Idle disclosure still 2.
  emitBoard(makeBoard({ p1Bg: 0, p2Bg: 1, p5Bg: 4, p3Bg: 2 }));
  await settle(60);

  assert.equal(doc.getElementById("roster-row-p1")!.querySelector(".bg-mark"), null, "p1 .bg-mark must be removed in place");
  assertBgMark(doc.getElementById("roster-row-p5")!.querySelector(".line1")!, "4", "4 running in background", "t-row-age");
  assertBgMark(doc.getElementById("roster-disclosure-idle")!, "2", "2 with background work", "t-disclosure-count");

  // Clear all idle background work -> Idle disclosure drops .bg-mark.
  emitBoard(makeBoard({ p1Bg: 0, p2Bg: 0, p5Bg: 0, p3Bg: 2 }));
  await settle(60);

  assert.equal(doc.getElementById("roster-disclosure-idle")!.querySelector(".bg-mark"), null, "disclosure .bg-mark must vanish when 0 idle agents have background work");
} else if (scenario === "folder-background-work") {
  // Starts at 0 -> neither folder shows .bg-mark.
  const agyRow0 = doc.getElementById("roster-folder-f-agy");
  const quietRow0 = doc.getElementById("roster-folder-f-quiet");
  assert.ok(agyRow0, "expected agy folder row");
  assert.ok(quietRow0, "expected quiet folder row");
  assert.equal(agyRow0.querySelector(".bg-mark"), null, "folder with 0 background work must not show .bg-mark");
  assert.equal(quietRow0.querySelector(".bg-mark"), null, "quiet folder must not show .bg-mark");

  // Focus the folder row before live updates to prove focus and DOM node identity are preserved.
  agyRow0.focus();
  assert.equal(doc.activeElement, agyRow0);

  // Transition 0 -> 5 (2 subagents, 1 review, 2 CI checks) while collapsed.
  emitBoard(makeFolderBoard({
    agyOpen: false,
    agyBg: 5,
    agyBreakdown: { subagents: 2, reviews: 1, ci_checks: 2 },
  }));
  await settle(60);

  const agyRow5 = doc.getElementById("roster-folder-f-agy")!;
  assert.equal(agyRow5, agyRow0, "folder row must patch in place on live background-work update");
  assert.equal(doc.activeElement, agyRow5, "focus on folder row must be preserved across live updates");
  const line1Collapsed = agyRow5.querySelector(".line1")!;
  const wantLabel5 = "5 running: 2 subagents, 1 review, 2 CI checks";
  const mark5 = assertBgMark(line1Collapsed, "5", wantLabel5, "t-row-age");
  assert.equal(mark5.title, wantLabel5, "folder .bg-mark must carry breakdown tooltip in title");
  const countIdx = line1Collapsed.children.findIndex(c => c.classList.contains("count"));
  const spacerIdx = line1Collapsed.children.findIndex(c => c.classList.contains("spacer"));
  const markIdx = line1Collapsed.children.indexOf(mark5);
  assert.ok(markIdx > countIdx && markIdx < spacerIdx, "folder .bg-mark must sit right after .count and before .spacer");
  assert.equal(doc.getElementById("roster-folder-f-quiet")!.querySelector(".bg-mark"), null, "quiet folder must remain without .bg-mark");

  // Clicking toggles collapsed -> open.
  agyRow5.dispatchEvent(new Event("click", { bubbles: true }));
  assert.deepEqual(setFolderOpenCalls.at(-1), { id: "f-agy", open: true });

  // Expand folder with 5 -> 3 (1 subagent, 2 CI checks) and verify both folder and member row.
  const spinnerBefore = mark5.children[0]!;
  emitBoard(makeFolderBoard({
    agyOpen: true,
    agyBg: 3,
    agyBreakdown: { subagents: 1, reviews: 0, ci_checks: 2 },
  }));
  await settle(60);

  const agyRowExpanded = doc.getElementById("roster-folder-f-agy")!;
  assert.equal(agyRowExpanded, agyRow0, "expanded folder row must remain patched in place");
  assert.equal(agyRowExpanded.getAttribute("aria-expanded"), "true");
  const wantLabel3 = "3 running: 1 subagent, 2 CI checks";
  const mark3 = assertBgMark(agyRowExpanded.querySelector(".line1")!, "3", wantLabel3, "t-row-age");
  assert.equal(mark3.title, wantLabel3);
  assert.equal(mark3.children[0], spinnerBefore, "spinner element must be reused in place without restarting animation");
  // Member row inside expanded folder also renders matching breakdown tooltip.
  const memberMark = assertBgMark(doc.getElementById("roster-row-p-agy-a")!.querySelector(".line1")!, "3", wantLabel3, "t-row-age");
  assert.equal(memberMark.title, wantLabel3);

  // Clicking expanded folder toggles open -> closed using live aria-expanded state.
  agyRowExpanded.dispatchEvent(new Event("click", { bubbles: true }));
  assert.deepEqual(setFolderOpenCalls.at(-1), { id: "f-agy", open: false });

  // Transition 3 -> 0 removes .bg-mark cleanly.
  emitBoard(makeFolderBoard({ agyOpen: false, agyBg: 0 }));
  await settle(60);

  const agyRowDone = doc.getElementById("roster-folder-f-agy")!;
  assert.equal(agyRowDone.getAttribute("aria-expanded"), "false");
  assert.equal(agyRowDone.getAttribute("aria-controls"), null, "closed folder must clear stale aria-controls");
  assert.equal(agyRowDone.querySelector(".bg-mark"), null, "folder .bg-mark must vanish when total drops to 0");
} else {
  throw new Error(`unknown scenario: ${scenario}`);
}

process.exit(0);

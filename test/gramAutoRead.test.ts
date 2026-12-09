// Gram auto-read, retry-backoff, observe-after-attach DOM order, and open-at-first-unread tests
// driving the real src/gram.ts screen on FakeDocument with controlled geometry, rAF, IO, and clock.
import { afterAll, beforeAll, beforeEach, expect, mock, setSystemTime, test } from "bun:test";
import { FakeDocument, FakeElement } from "./fakeDom";
import { importPage } from "./importPage";
import * as gramMarkdown from "../src/gramMarkdown";
import type * as GramModule from "../src/gram";
import type { GramMessage, GramSnapshot, GuestGramSnapshot } from "../src/mygo";

mock.module("../src/bubbleTail.svg?raw", () => ({ default: "<svg></svg>" }));
mock.module("../src/gramMarkdown", () => ({
  ...gramMarkdown,
  renderGramMarkdown: (block: Extract<gramMarkdown.GramMarkdownBlock, { kind: "markdown" }>) => {
    const body = document.createElement("div");
    body.className = block.rich ? "gprose-md" : "gprose-text";
    body.textContent = block.html;
    return body;
  },
}));

const ROW_H = 100;
const HEADER_H = 80;
const VIEWPORT_H = 380; // visible band below 80px header is 300px = 3 rows

/** FakeElement with dynamic feed geometry and selector support needed by src/gram.ts. */
class GramFakeElement extends FakeElement {
  private _scrollTop = 0;
  private _scrollHeight = 0;
  constructor(tagName: string, ownerDocument: FakeDocument) {
    super(tagName, ownerDocument);
    // FakeElement defines `scrollTop = 0` and `scrollHeight = 0` as own fields; replace them with
    // browser-faithful accessors so `.gram-scroll` computes `scrollHeight` from its live rows and
    // clamps `scrollTop` to `[0, scrollHeight - clientHeight]`.
    Object.defineProperty(this, "scrollHeight", {
      configurable: true,
      get: () => {
        if (this.className.split(" ").includes("gram-scroll")) {
          const rowsHost = this.querySelector(".gram-rows");
          const count = rowsHost?.children.length ?? 0;
          return Math.max(this.clientHeight || VIEWPORT_H, HEADER_H + 16 + count * ROW_H + 16);
        }
        return this._scrollHeight;
      },
      set: (v: number) => {
        this._scrollHeight = v;
      },
    });
    Object.defineProperty(this, "scrollTop", {
      configurable: true,
      get: () => this._scrollTop,
      set: (v: number) => {
        const max = Math.max(0, this.scrollHeight - this.clientHeight);
        this._scrollTop = Math.max(0, Math.min(max, v));
      },
    });
  }
  override querySelectorAll(selector: string): FakeElement[] {
    if (selector === "[data-id]") return this.all().filter((n) => n !== this && n.dataset.id !== undefined);
    if (selector.startsWith(".")) {
      const cls = selector.slice(1);
      return this.all().filter((n) => n !== this && n.className.split(" ").includes(cls));
    }
    return super.querySelectorAll(selector);
  }
  override closest(selector: string): FakeElement | null {
    if (selector.startsWith(".")) {
      const cls = selector.slice(1);
      for (let n: FakeElement | null = this; n; n = n.parent) {
        if (n.className.split(" ").includes(cls)) return n;
      }
      return null;
    }
    return super.closest(selector);
  }
  get lastElementChild(): FakeElement | null {
    for (let i = this.children.length - 1; i >= 0; i--) {
      if (this.children[i]!.tagName !== "#text") return this.children[i]!;
    }
    return null;
  }
  cloneNode(_deep?: boolean): GramFakeElement {
    const copy = new GramFakeElement(this.tagName, this.ownerDocument);
    copy.className = this.className;
    copy.textContent = this.textContent;
    return copy;
  }
  getContext() {
    return { font: "", measureText: (t: string) => ({ width: t.length * 7 }) };
  }
  override getBoundingClientRect() {
    if (!this.connected() || !this.shown()) {
      return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
    }
    if (this.className.split(" ").includes("gram-scroll")) {
      return { left: 0, top: 0, right: 600, bottom: this.clientHeight, width: 600, height: this.clientHeight };
    }
    if (this.className.split(" ").includes("gslot") || this.className.split(" ").includes("gsentinel")) {
      const scroller = this.closest(".gram-scroll");
      const rowsHost = this.parent;
      if (scroller && rowsHost) {
        const idx = rowsHost.children.indexOf(this);
        const contentTop = HEADER_H + 16 + idx * ROW_H;
        const top = contentTop - scroller.scrollTop;
        return { left: 0, top, right: 560, bottom: top + ROW_H, width: 560, height: ROW_H };
      }
    }
    return { left: 0, top: 0, right: 560, bottom: 40, width: 560, height: 40 };
  }
  scrollTo(o: { top?: number }) {
    if (typeof o.top === "number") this.scrollTop = o.top;
  }
}

class GramFakeDocument extends FakeDocument {
  override createElement(tag: string) {
    const node = new GramFakeElement(tag, this);
    if (tag === "header") node.offsetHeight = HEADER_H;
    return node;
  }
  createElementNS(_ns: string, tag: string) {
    return new GramFakeElement(tag, this);
  }
}

type Answer = (...args: unknown[]) => unknown;
type IOCallback = (entries: { target: FakeElement; isIntersecting: boolean }[]) => void;

const doc = new GramFakeDocument();
const G = globalThis as Record<string, unknown>;
const saved: Record<string, unknown> = {};
const stored = new Map<string, string>();
const listeners = new Map<string, Set<(payload: unknown) => void>>();
let calls: { method: string; args: unknown[] }[] = [];
let answers: Record<string, Answer> = {};
let rafQueue: { id: number; fn: () => void }[] = [];
let nextRafId = 1;
let observeLog: { target: FakeElement; connectedAtObserve: boolean }[] = [];
let ioInstances: { cb: IOCallback; observed: Set<FakeElement> }[] = [];
let gram: typeof GramModule;
let detail: FakeElement;
let sidebar: FakeElement;

function emit(name: string, payload: unknown) {
  for (const l of listeners.get(name) ?? []) l(payload);
}

function flushRAF() {
  const batch = rafQueue.splice(0);
  for (const item of batch) item.fn();
}

async function flushMicrotasks(turns = 10) {
  for (let i = 0; i < turns; i++) await Promise.resolve();
}

function layoutScroller(): GramFakeElement {
  const sc = detail.querySelector(".gram-scroll") as GramFakeElement | null;
  if (!sc) throw new Error("expected .gram-scroll");
  const rowsHost = sc.querySelector(".gram-rows") as GramFakeElement | null;
  const count = rowsHost?.children.length ?? 0;
  sc.clientHeight = VIEWPORT_H;
  sc.scrollHeight = Math.max(VIEWPORT_H, HEADER_H + 16 + count * ROW_H + 16);
  const hdr = detail.querySelector(".gram-header") as GramFakeElement | null;
  if (hdr) hdr.offsetHeight = HEADER_H;
  return sc;
}

function clampScroll(sc: GramFakeElement) {
  const max = Math.max(0, sc.scrollHeight - sc.clientHeight);
  sc.scrollTop = Math.max(0, Math.min(max, sc.scrollTop));
}

function msg(id: string, createdUnixMs: number, unread: boolean, fromAgent = true): GramMessage {
  return {
    id,
    fromAgent,
    from: fromAgent ? "jarvis" : "owner",
    name: fromAgent ? "jarvis" : "owner",
    senderName: fromAgent ? "jarvis" : "You",
    machine: fromAgent ? "hetzner" : "",
    text: `Message ${id}`,
    createdUnixMs,
    unread,
    saved: false,
    pending: false,
  };
}

function snap(messages: GramMessage[], over: Partial<GramSnapshot> = {}): GramSnapshot {
  const unreadCount = over.unreadCount ?? messages.filter((m) => m.unread).length;
  return {
    phase: "loaded",
    messages,
    unreadCount,
    hasMore: false,
    loadingOlder: false,
    refreshing: false,
    markingAllRead: false,
    agents: [{ from: "jarvis", name: "jarvis", machine: "hetzner" }],
    saved: [],
    localMachine: "mac",
    attachments: [],
    sending: false,
    sendProgress: 0,
    sendProgressShown: false,
    draftPosted: 0,
    visible: true,
    ...over,
  };
}

function markReadCalls(): string[] {
  return calls.filter((c) => c.method === "Desk.GramMarkRead").map((c) => String(c.args[0]));
}

const T0 = Date.UTC(2026, 11, 9, 8, 0, 0);

beforeAll(async () => {
  setSystemTime(new Date(T0));
  const globals: Record<string, unknown> = {
    document: doc,
    HTMLElement: FakeElement,
    HTMLButtonElement: class {},
    HTMLDetailsElement: class {},
    HTMLInputElement: class {},
    Node: FakeElement,
    window: Object.assign(doc.defaultView, { setTimeout, clearTimeout, setInterval, clearInterval, devicePixelRatio: 1 }),
    devicePixelRatio: 1,
    localStorage: {
      getItem: (k: string) => stored.get(k) ?? null,
      setItem: (k: string, v: string) => { stored.set(k, String(v)); },
      removeItem: (k: string) => { stored.delete(k); },
    },
    getComputedStyle: () => ({ fontWeight: "400", fontSize: "15px", fontFamily: "sans-serif", getPropertyValue: () => "" }),
    CSS: { escape: (text: string) => text },
    matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
    requestAnimationFrame: (fn: () => void) => {
      const id = nextRafId++;
      rafQueue.push({ id, fn });
      return id;
    },
    cancelAnimationFrame: (id: number) => {
      rafQueue = rafQueue.filter((item) => item.id !== id);
    },
    ResizeObserver: class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
    IntersectionObserver: class {
      readonly observed = new Set<FakeElement>();
      constructor(readonly cb: IOCallback) {
        ioInstances.push({ cb, observed: this.observed });
      }
      observe(target: FakeElement) {
        this.observed.add(target);
        observeLog.push({ target, connectedAtObserve: target.isConnected });
      }
      unobserve(target: FakeElement) {
        this.observed.delete(target);
      }
      disconnect() {
        this.observed.clear();
      }
    },
    mygo: {
      on: (name: string, l: (payload: unknown) => void) => {
        if (!listeners.has(name)) listeners.set(name, new Set());
        listeners.get(name)!.add(l);
        return () => listeners.get(name)!.delete(l);
      },
      once: () => () => {},
      call: (method: string, ...args: unknown[]) => {
        calls.push({ method, args });
        const answer = answers[method];
        return answer ? Promise.resolve().then(() => answer(...args)) : Promise.resolve(undefined);
      },
    },
  };
  for (const [k, v] of Object.entries(globals)) {
    saved[k] = G[k];
    G[k] = v;
  }
  gram = await importPage(() => import("../src/gram"));
  detail = doc.createElement("div");
  sidebar = doc.createElement("div");
  const anchor = doc.createElement("div");
  sidebar.append(anchor);
  doc.body.append(detail, sidebar);

  answers = {
    "Desk.GramState": () => snap([]),
    "Desk.GramSenderAvatar": () => ({ avatar: { kind: "initial" }, initial: "J", tint: 0 }),
    "Symbols.Image": () => ({ width: 15, height: 15, dataURL: "data:image/png;base64," }),
  };

  await gram.initGram(
    {
      el: <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) => {
        const n = doc.createElement(tag) as unknown as HTMLElementTagNameMap[K];
        if (cls) n.className = cls;
        if (text !== undefined) n.textContent = text;
        return n;
      },
      symbol: async () => doc.createElement("span") as unknown as HTMLElement,
      placeInitials: async () => {},
      barChanged: () => {},
      guestGramChanged: () => {},
    },
    detail as unknown as HTMLElement,
    sidebar as unknown as HTMLElement,
    anchor as unknown as HTMLElement,
  );
});

afterAll(() => {
  setSystemTime();
  for (const [k, v] of Object.entries(saved)) G[k] = v;
});

beforeEach(() => {
  setSystemTime(new Date(T0));
  doc.visibilityState = "visible";
  gram.setGuestGram(false);
  gram.showGram(false);
  flushRAF();
  calls = [];
  observeLog = [];
  answers = {
    "Desk.GramState": () => snap([]),
    "Desk.GramSenderAvatar": () => ({ avatar: { kind: "initial" }, initial: "J", tint: 0 }),
    "Symbols.Image": () => ({ width: 15, height: 15, dataURL: "data:image/png;base64," }),
    "Desk.GramMarkRead": () => undefined,
    "Desk.GramSetVisible": () => undefined,
    "Desk.GuestGramSetVisible": () => undefined,
    "Desk.GuestGramState": () => ({ active: false, grants: [], recipient: "", saved: [] }),
  };
  emit("gram:changed", snap([]));
  calls = [];
  observeLog = [];
});

test("observe-after-attach: feedObserver.observe is never called on detached rows or sentinel", () => {
  const messages = [msg("m3", T0 + 3000, true), msg("m2", T0 + 2000, true), msg("m1", T0 + 1000, false)];
  emit("gram:changed", snap(messages, { hasMore: true }));
  gram.showGram(true);
  layoutScroller();
  flushRAF();

  expect(observeLog.length).toBeGreaterThanOrEqual(4); // 3 slots + sentinel
  const detached = observeLog.filter((entry) => !entry.connectedAtObserve);
  expect(detached.length).toBe(0);
});

test("tab return sweeps visible unread rows geometrically even when IntersectionObserver never fires before rAF", async () => {
  // Open Gram first with read messages, then leave Gram.
  const initial = [msg("m2", T0 + 2000, false), msg("m1", T0 + 1000, false)];
  emit("gram:changed", snap(initial));
  gram.showGram(true);
  layoutScroller();
  flushRAF();
  gram.showGram(false);
  calls = [];

  // Two new unread messages arrive while Gram is hidden: must NOT mark read while hidden (#702).
  const withUnread = [msg("m4", T0 + 4000, true), msg("m3", T0 + 3000, true), ...initial];
  emit("gram:changed", snap(withUnread));
  await flushMicrotasks();
  expect(markReadCalls()).toEqual([]);

  // Return to Gram: IntersectionObserver does NOT deliver any entries before rAF.
  gram.showGram(true);
  const sc = layoutScroller();
  clampScroll(sc);
  // Before landing rAF fires (`!landed`), nothing is marked read.
  expect(markReadCalls()).toEqual([]);

  flushRAF();
  clampScroll(sc);
  await flushMicrotasks();
  // Both visible unread rows must be marked read geometrically.
  expect(markReadCalls().sort()).toEqual(["m3", "m4"]);
});

test("failed gramMarkRead respects backoff cooldown and retries on subsequent snapshot/poll once cooldown elapses", async () => {
  let shouldFail = true;
  answers["Desk.GramMarkRead"] = () => {
    if (shouldFail) return Promise.reject(new Error("transient network error"));
    return undefined;
  };

  const messages = [msg("m2", T0 + 2000, true), msg("m1", T0 + 1000, false)];
  emit("gram:changed", snap(messages));
  gram.showGram(true);
  const sc = layoutScroller();
  clampScroll(sc);
  flushRAF();
  await flushMicrotasks();

  // First attempt happened and failed.
  expect(markReadCalls()).toEqual(["m2"]);

  // Immediate poll/snapshot 1s later (within cooldown) must NOT spin-retry.
  setSystemTime(new Date(T0 + 1_000));
  emit("gram:changed", snap(messages));
  await flushMicrotasks();
  expect(markReadCalls()).toEqual(["m2"]);

  // Next poll 6s later (past 4s cooldown) retries and succeeds.
  shouldFail = false;
  setSystemTime(new Date(T0 + 6_000));
  emit("gram:changed", snap(messages));
  await flushMicrotasks();
  expect(markReadCalls()).toEqual(["m2", "m2"]);
});

test("scroll settle and atBottom sweep geometrically visible unread rows without IntersectionObserver transitions", async () => {
  // 10 messages (newest-first: m10..m1); m5..m10 are unread (6 unread, taller than 3-row viewport).
  const messages: GramMessage[] = [];
  for (let i = 10; i >= 1; i--) {
    messages.push(msg(`m${i}`, T0 + i * 1000, i >= 5));
  }
  emit("gram:changed", snap(messages));
  gram.showGram(true);
  const sc = layoutScroller();
  flushRAF();
  await flushMicrotasks();

  // Opened at first unread (m5): m5, m6, m7 are visible; m8, m9, m10 are below the viewport.
  expect(markReadCalls()).toContain("m5");
  expect(markReadCalls()).not.toContain("m10");

  // Simulate m5..m7 marked read in snapshot; m8..m10 remain unread below.
  const remaining = messages.map((m) => (["m5", "m6", "m7"].includes(m.id) ? { ...m, unread: false } : m));
  emit("gram:changed", snap(remaining));
  calls = [];

  // User scrolls partway down so m8 is visible (not yet atBottom), without IO firing.
  sc.scrollTop = sc.scrollHeight - sc.clientHeight - 150;
  sc.dispatchEvent(new Event("scroll"));
  // Wait for scroll settle debounce (~120ms).
  await new Promise((r) => setTimeout(r, 160));
  await flushMicrotasks();
  expect(markReadCalls()).toContain("m8");

  // User scrolls to bottom (atBottom): m10 is swept immediately without waiting for debounce.
  calls = [];
  sc.scrollTop = sc.scrollHeight - sc.clientHeight;
  sc.dispatchEvent(new Event("scroll"));
  await flushMicrotasks();
  expect(markReadCalls()).toContain("m10");
});

test("never marks read while hidden, viewing Saved, or document is hidden", async () => {
  const messages = [msg("m2", T0 + 2000, true), msg("m1", T0 + 1000, true)];
  emit("gram:changed", snap(messages, { saved: [{ id: "m1", fromAgent: true, from: "jarvis", text: "saved", createdUnixMs: T0 + 1000 }] }));

  // 1. Tab hidden (!shown).
  await flushMicrotasks();
  expect(markReadCalls()).toEqual([]);

  // 2. Document hidden (background browser tab) even while Gram tab is shown.
  doc.visibilityState = "hidden";
  gram.showGram(true);
  layoutScroller();
  flushRAF();
  await flushMicrotasks();
  expect(markReadCalls()).toEqual([]);

  // Becoming visible sweeps immediately.
  doc.visibilityState = "visible";
  doc.dispatchEvent(new Event("visibilitychange"));
  await flushMicrotasks();
  expect(markReadCalls().sort()).toEqual(["m1", "m2"]);

  // 3. Viewing Saved never marks inbox rows read.
  const savedToggle = detail.querySelector(".gsaved-toggle") as FakeElement;
  savedToggle.click();
  flushRAF();
  calls = [];
  const newer = [msg("m3", T0 + 3000, true), ...messages.map((m) => ({ ...m, unread: false }))];
  emit("gram:changed", snap(newer, { saved: [{ id: "m1", fromAgent: true, from: "jarvis", text: "saved", createdUnixMs: T0 + 1000 }] }));
  flushRAF();
  await flushMicrotasks();
  expect(markReadCalls()).toEqual([]);
  // Leave Saved view clean for subsequent tests.
  savedToggle.click();
  flushRAF();
});

test("open target scrolls to first unread message when unread rows overflow viewport, and bottom when none unread", () => {
  // 10 messages (newest-first: m10..m1); oldest unread is m4 (index 3 in oldest-first DOM).
  const withUnread: GramMessage[] = [];
  for (let i = 10; i >= 1; i--) {
    withUnread.push(msg(`m${i}`, T0 + i * 1000, i >= 4));
  }
  emit("gram:changed", snap(withUnread));
  gram.showGram(true);
  const sc = layoutScroller();
  flushRAF();

  const maxScrollTop = sc.scrollHeight - sc.clientHeight;
  // m4 is at idx 3 -> contentTop = 80 + 16 + 300 = 396; desired scrollTop = 396 - (80 + 12) = 304 < maxScrollTop (732).
  expect(sc.scrollTop).toBeLessThan(maxScrollTop);
  expect(sc.scrollTop).toBeCloseTo(304, 0);

  // Switch away, mark all read, reopen -> lands at bottom (maxScrollTop).
  gram.showGram(false);
  const allRead = withUnread.map((m) => ({ ...m, unread: false }));
  emit("gram:changed", snap(allRead));
  gram.showGram(true);
  const sc2 = layoutScroller();
  flushRAF();
  clampScroll(sc2);
  expect(sc2.scrollTop).toBe(sc2.scrollHeight - sc2.clientHeight);
});

test("guest Gram sweeps visible prefixed message IDs and retries transient mark-read failures", async () => {
  let failOnce = true;
  answers["Desk.GramMarkRead"] = () => {
    if (failOnce) {
      failOnce = false;
      return Promise.reject(new Error("relay busy"));
    }
    return undefined;
  };
  const grantID = "grant-alpha";
  const prefixed = `${grantID}\u001fg1`;
  const guestSnap: GuestGramSnapshot = {
    active: true,
    recipient: grantID,
    saved: [],
    grants: [
      {
        grant: { id: grantID, agent: "jarvis", owner: "Jerry", machine: "hetzner", terminal: "t1", gram: true, ready: true },
        gram: snap([msg(prefixed, T0 + 1000, true)]),
      },
    ],
  };
  answers["Desk.GuestGramState"] = () => guestSnap;

  gram.setGuestGram(true);
  await flushMicrotasks();
  gram.showGram(true);
  const sc = layoutScroller();
  clampScroll(sc);
  flushRAF();
  await flushMicrotasks();

  expect(markReadCalls()).toEqual([prefixed]);

  // Retry after cooldown via guest snapshot update.
  setSystemTime(new Date(T0 + 5_000));
  emit("guest-gram:changed", guestSnap);
  await flushMicrotasks();
  expect(markReadCalls()).toEqual([prefixed, prefixed]);
});

test("tab return clears retry backoff and hiding cancels pending scroll-sweep timers", async () => {
  let shouldFail = true;
  answers["Desk.GramMarkRead"] = () => (shouldFail ? Promise.reject(new Error("offline")) : undefined);

  const messages: GramMessage[] = [];
  for (let i = 10; i >= 1; i--) messages.push(msg(`m${i}`, T0 + i * 1000, i >= 5));
  emit("gram:changed", snap(messages));
  gram.showGram(true);
  const sc = layoutScroller();
  flushRAF();
  await flushMicrotasks();
  const initialCalls = markReadCalls();
  expect(initialCalls).toContain("m5");

  // Schedule a non-bottom scroll sweep, then hide Gram BEFORE the 120ms debounce fires.
  calls = [];
  shouldFail = false;
  sc.scrollTop = sc.scrollHeight - sc.clientHeight - 150;
  sc.dispatchEvent(new Event("scroll"));
  gram.showGram(false);
  await new Promise((r) => setTimeout(r, 160));
  await flushMicrotasks();
  // Timer must have been cancelled on hide — zero calls while hidden.
  expect(markReadCalls()).toEqual([]);

  // Returning to Gram immediately (still at T0, within 4s failure cooldown) clears backoff and retries!
  gram.showGram(true);
  layoutScroller();
  flushRAF();
  await flushMicrotasks();
  expect(markReadCalls()).toContain("m5");
});

test("IntersectionObserver firing while landed marks read and deduplicates with geometric sweep", async () => {
  const pending = Promise.withResolvers<void>();
  answers["Desk.GramMarkRead"] = () => pending.promise;

  const messages = [msg("m2", T0 + 2000, true), msg("m1", T0 + 1000, false)];
  emit("gram:changed", snap(messages));
  gram.showGram(true);
  layoutScroller();
  flushRAF();
  await flushMicrotasks();
  expect(markReadCalls()).toEqual(["m2"]);

  // IntersectionObserver fires for m2 while the first call is still in flight -> must not duplicate.
  const latestIO = ioInstances.at(-1)!;
  const m2Slot = [...latestIO.observed].find((n) => n.dataset.id === "m2")!;
  expect(m2Slot).toBeDefined();
  latestIO.cb([{ target: m2Slot, isIntersecting: true }]);
  await flushMicrotasks();
  expect(markReadCalls()).toEqual(["m2"]);

  pending.resolve();
  await flushMicrotasks();
});

test("tab return with background badge count waits for fresh unread messages before locking unreadRule", async () => {
  // Stale cached messages (all read) with background badge unreadCount = 2.
  const stale = [msg("m2", T0 + 2000, false), msg("m1", T0 + 1000, false)];
  emit("gram:changed", snap(stale, { unreadCount: 2 }));
  gram.showGram(true);
  layoutScroller();
  flushRAF();
  await flushMicrotasks();
  expect(detail.querySelector(".gunread")).toBeNull();

  // Fresh head load arrives with the 2 unread messages.
  const fresh = [msg("m4", T0 + 4000, true), msg("m3", T0 + 3000, true), ...stale];
  emit("gram:changed", snap(fresh, { unreadCount: 2 }));
  layoutScroller();
  await flushMicrotasks();

  // Unread rule is drawn above m3 and both newly arrived visible messages are marked read.
  expect(detail.querySelector(".gunread")?.text()).toContain("2 unread");
  expect(markReadCalls().sort()).toEqual(["m3", "m4"]);
});

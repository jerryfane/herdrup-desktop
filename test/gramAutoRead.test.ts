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
const SEP_H = 24;
const RULE_H = 16;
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
    if (selector === "[data-read-id]") return this.all().filter((n) => n !== this && n.dataset.readId !== undefined);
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
    const classes = this.className.split(" ");
    if (classes.includes("gram-scroll")) {
      return { left: 0, top: 0, right: 600, bottom: this.clientHeight, width: 600, height: this.clientHeight };
    }
    if (classes.includes("gslot") || classes.includes("gsentinel")) {
      const scroller = this.closest(".gram-scroll");
      const rowsHost = this.parent;
      if (scroller && rowsHost) {
        const idx = rowsHost.children.indexOf(this);
        const contentTop = HEADER_H + 16 + idx * ROW_H;
        const top = contentTop - scroller.scrollTop;
        return { left: 0, top, right: 560, bottom: top + ROW_H, width: 560, height: ROW_H };
      }
    }
    if (classes.includes("grow")) {
      const slot = this.closest(".gslot");
      if (slot) {
        const slotRect = slot.getBoundingClientRect();
        let markerOffset = 0;
        for (const child of slot.children) {
          if (child === this) break;
          const childClasses = child.className.split(" ");
          if (childClasses.includes("gseparator")) markerOffset += SEP_H;
          if (childClasses.includes("gunread")) markerOffset += RULE_H;
        }
        const top = slotRect.top + markerOffset;
        return { left: 0, top, right: 560, bottom: slotRect.bottom, width: 560, height: Math.max(0, slotRect.bottom - top) };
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
type IOCallback = (entries: { target: FakeElement; isIntersecting: boolean; intersectionRect: { width: number; height: number } }[]) => void;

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
    headSeq: 0,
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
    getComputedStyle: () => ({
      fontWeight: "400",
      fontSize: "15px",
      fontFamily: "sans-serif",
      getPropertyValue: (name: string) => (name === "--space-stack-large" ? "12px" : ""),
    }),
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
      callWith(method: string, args: unknown[]) { return this.call(method, ...args); },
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
  // An inbox that cannot be reached: Saved keeps its list and says so in the banner; the inbox
  // itself explains it with its Retry panel instead.
  const banner = detail.querySelector(".gram-banner") as FakeElement;
  expect(banner.hidden).toBe(true);
  const failed = snap(newer, { phase: "unavailable", unavailable: "Timed out", saved: [{ id: "m1", fromAgent: true, from: "jarvis", text: "saved", createdUnixMs: T0 + 1000 }] });
  emit("gram:changed", failed);
  flushRAF();
  expect([banner.hidden, banner.textContent]).toEqual([false, "Timed out"]);
  expect(detail.querySelectorAll("[data-id]").map((n) => n.dataset.id)).toEqual(["m1"]);
  savedToggle.click();
  flushRAF();
  expect(banner.hidden).toBe(true);
  savedToggle.click();
  emit("gram:changed", snap(newer));
  flushRAF();
  expect(banner.hidden).toBe(true);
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

  // IntersectionObserver fires for m2's .grow while the first call is still in flight -> must not duplicate.
  const latestIO = ioInstances.at(-1)!;
  const m2Row = [...latestIO.observed].find((n) => n.dataset.readId === "m2")!;
  expect(m2Row).toBeDefined();
  expect(m2Row.className.split(" ")).toContain("grow");
  latestIO.cb([{ target: m2Row, isIntersecting: true, intersectionRect: { width: 560, height: 100 } }]);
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

test("delayed-head unread open scrolls to oldest unread (owner Gram) instead of skipping to bottom, unless user scrolled up", async () => {
  // 1. Stale cached read-only messages (m1..m4) with nonzero badge unreadCount = 16.
  const stale: GramMessage[] = [];
  for (let i = 4; i >= 1; i--) stale.push(msg(`m${i}`, T0 + i * 1000, false));
  emit("gram:changed", snap(stale, { unreadCount: 16 }));
  gram.showGram(true);
  const sc = layoutScroller();
  flushRAF();
  await flushMicrotasks();
  expect(sc.scrollTop).toBe(sc.scrollHeight - sc.clientHeight);
  expect(markReadCalls()).toEqual([]);

  // Fresh head load arrives with 16 unread messages (m5..m20).
  const fresh: GramMessage[] = [];
  for (let i = 20; i >= 5; i--) fresh.push(msg(`m${i}`, T0 + i * 1000, true));
  fresh.push(...stale);
  emit("gram:changed", snap(fresh, { unreadCount: 16 }));
  flushRAF();
  await flushMicrotasks();

  const maxScrollTop = sc.scrollHeight - sc.clientHeight;
  // m5 is at idx 4 -> contentTop = 80 + 16 + 400 = 496; desired scrollTop = 496 - (80 + 12) = 404 < maxScrollTop (1732).
  expect(sc.scrollTop).toBeLessThan(maxScrollTop);
  expect(sc.scrollTop).toBeCloseTo(404, 0);
  expect(detail.querySelector(".gunread")?.text()).toContain("16 unread");
  expect(markReadCalls()).toContain("m5");
  expect(markReadCalls()).not.toContain("m20");

  // 2. If the user deliberately scrolls up before the delayed unread head arrives, do NOT override their scroll.
  gram.showGram(false);
  calls = [];
  const stale10: GramMessage[] = [];
  for (let i = 10; i >= 1; i--) stale10.push(msg(`m${i}`, T0 + i * 1000, false));
  emit("gram:changed", snap(stale10, { unreadCount: 16 }));
  gram.showGram(true);
  const sc2 = layoutScroller();
  flushRAF();
  await flushMicrotasks();
  expect(sc2.scrollTop).toBe(sc2.scrollHeight - sc2.clientHeight);

  // User scrolls deliberately up away from the bottom.
  sc2.scrollTop = 100;
  sc2.dispatchEvent(new Event("scroll"));
  const topBeforeFresh = sc2.scrollTop;

  const fresh26: GramMessage[] = [];
  for (let i = 26; i >= 11; i--) fresh26.push(msg(`m${i}`, T0 + i * 1000, true));
  fresh26.push(...stale10);
  emit("gram:changed", snap(fresh26, { unreadCount: 16 }));
  flushRAF();
  await flushMicrotasks();

  // Scroll stays anchored near user's position (not jumped to m11 or bottom).
  expect(sc2.scrollTop).toBeCloseTo(topBeforeFresh, 0);
  expect(markReadCalls()).not.toContain("m11");
  expect(markReadCalls()).not.toContain("m26");
});

test("delayed-head unread open scrolls to oldest unread in guest Gram too", async () => {
  const grantID = "grant-alpha";
  const gmsg = (n: number, unread: boolean) => msg(`${grantID}\u001fg${n}`, T0 + n * 1000, unread);
  const stale: GramMessage[] = [];
  for (let i = 4; i >= 1; i--) stale.push(gmsg(i, false));
  const mkGuest = (messages: GramMessage[], unreadCount: number): GuestGramSnapshot => ({
    active: true,
    recipient: grantID,
    saved: [],
    grants: [
      {
        grant: { id: grantID, agent: "jarvis", owner: "Jerry", machine: "hetzner", terminal: "t1", gram: true, ready: true },
        gram: snap(messages, { unreadCount }),
      },
    ],
  });

  answers["Desk.GuestGramState"] = () => mkGuest(stale, 16);
  gram.setGuestGram(true);
  await flushMicrotasks();
  gram.showGram(true);
  const sc = layoutScroller();
  flushRAF();
  await flushMicrotasks();
  expect(sc.scrollTop).toBe(sc.scrollHeight - sc.clientHeight);

  const fresh: GramMessage[] = [];
  for (let i = 20; i >= 5; i--) fresh.push(gmsg(i, true));
  fresh.push(...stale);
  emit("guest-gram:changed", mkGuest(fresh, 16));
  flushRAF();
  await flushMicrotasks();

  const maxScrollTop = sc.scrollHeight - sc.clientHeight;
  expect(sc.scrollTop).toBeLessThan(maxScrollTop);
  expect(sc.scrollTop).toBeCloseTo(404, 0);
  expect(detail.querySelector(".gunread")?.text()).toContain("16 unread");
  expect(markReadCalls()).toContain(`${grantID}\u001fg5`);
  expect(markReadCalls()).not.toContain(`${grantID}\u001fg20`);
});

test("delayed-head unread open clears when fresh loaded snapshot has unreadCount === 0, and arms on Saved -> Inbox", async () => {
  // 1. Cached read-only messages with stale badge unreadCount = 4, then fresh loaded snapshot reports 0 unread.
  const base: GramMessage[] = [];
  for (let i = 10; i >= 1; i--) base.push(msg(`m${i}`, T0 + i * 1000, false));
  emit("gram:changed", snap(base, { unreadCount: 4 }));
  gram.showGram(true);
  const sc = layoutScroller();
  flushRAF();
  await flushMicrotasks();

  // Confirmed 0 unread on a fresh head load clears opening tracker.
  emit("gram:changed", snap(base, { unreadCount: 0, headSeq: 1 }));
  await flushMicrotasks();

  // Later, a batch of new unread messages arrives while user sits at the bottom -> follows bottom normally.
  const later: GramMessage[] = [];
  for (let i = 16; i >= 11; i--) later.push(msg(`m${i}`, T0 + i * 1000, true));
  later.push(...base);
  emit("gram:changed", snap(later, { unreadCount: 6, headSeq: 2 }));
  flushRAF();
  await flushMicrotasks();
  expect(sc.scrollTop).toBe(sc.scrollHeight - sc.clientHeight);

  // 2. Switching Saved -> Inbox lands on unread rows that arrived while in Saved, and waits if the feed is still loading.
  const savedToggle = detail.querySelector(".gsaved-toggle") as FakeElement;
  savedToggle.click();
  flushRAF();
  const stale: GramMessage[] = [];
  for (let i = 4; i >= 1; i--) stale.push(msg(`s${i}`, T0 + i * 1000, false));
  const fresh: GramMessage[] = [];
  for (let i = 20; i >= 5; i--) fresh.push(msg(`s${i}`, T0 + i * 1000, true));
  fresh.push(...stale);
  emit("gram:changed", snap(fresh, { unreadCount: 16, headSeq: 3 }));
  savedToggle.click();
  const scInbox = layoutScroller();
  flushRAF();
  await flushMicrotasks();
  expect(scInbox.scrollTop).toBeCloseTo(404, 0);

  // 3. If the user scrolls between the delayed-open sync scroll and its settle rAF, the rAF does NOT override them.
  gram.showGram(false);
  emit("gram:changed", snap(stale, { unreadCount: 16, headSeq: 3 }));
  gram.showGram(true);
  const sc3 = layoutScroller();
  flushRAF();
  await flushMicrotasks();
  emit("gram:changed", snap(fresh, { unreadCount: 16, headSeq: 4 }));
  // Sync scroll jumped to s5 (~404), and a settle rAF is queued; user scrolls down to 900 before rAF runs.
  expect(sc3.scrollTop).toBeCloseTo(404, 0);
  sc3.scrollTop = 900;
  sc3.dispatchEvent(new Event("scroll"));
  flushRAF();
  await flushMicrotasks();
  expect(sc3.scrollTop).toBe(900);
});

test("separator-only visibility below viewport does not mark unseen message read via sweep or IntersectionObserver", async () => {
  // m1..m4 read; m5..m10 unread; m8 is >1h after m7 so m8's .gslot has a 24px .gseparator above its .grow.
  const H = 3_600_000;
  const messages: GramMessage[] = [
    msg("m10", T0 + 2 * H + 3000, true),
    msg("m9", T0 + 2 * H + 2000, true),
    msg("m8", T0 + 2 * H + 1000, true),
    msg("m7", T0 + 7000, true),
    msg("m6", T0 + 6000, true),
    msg("m5", T0 + 5000, true),
    msg("m4", T0 + 4000, false),
    msg("m3", T0 + 3000, false),
    msg("m2", T0 + 2000, false),
    msg("m1", T0 + 1000, false),
  ];
  emit("gram:changed", snap(messages));
  gram.showGram(true);
  const sc = layoutScroller();
  flushRAF();
  await flushMicrotasks();

  // Verify m8's slot actually rendered a .gseparator above its .grow.
  const m8Slot = detail.querySelectorAll(".gslot").find((n) => n.dataset.id === "m8")!;
  const m8Row = m8Slot.querySelector(".grow")!;
  expect(m8Slot.querySelector(".gseparator")).not.toBeNull();
  expect(m8Row).not.toBeNull();

  // Clear initial calls for m5..m7 and mark them read in snapshot.
  const remaining = messages.map((m) => (["m5", "m6", "m7"].includes(m.id) ? { ...m, unread: false } : m));
  emit("gram:changed", snap(remaining));
  calls = [];

  // Position scroll so 10px of m8's .gseparator peeks into bottom of viewport (slot.top = 370 < 380),
  // while m8's .grow message row starts 14px BELOW viewport (row.top = 394 >= 380).
  // m8 is at idx 7 -> contentTop = 80 + 16 + 700 = 796. scrollTop = 796 - 370 = 426.
  sc.scrollTop = 426;
  expect(m8Slot.getBoundingClientRect().top).toBe(370);
  expect(m8Row.getBoundingClientRect().top).toBe(394);

  // 1. Geometric sweep (via snapshot update and scroll settle) must NOT mark m8 read.
  emit("gram:changed", snap(remaining));
  sc.dispatchEvent(new Event("scroll"));
  await new Promise((r) => setTimeout(r, 160));
  await flushMicrotasks();
  expect(markReadCalls()).not.toContain("m8");

  // 2. IntersectionObserver must observe .grow (not .gslot); intersecting .gslot alone must NOT mark m8 read.
  const latestIO = ioInstances.at(-1)!;
  expect(latestIO.observed.has(m8Slot)).toBe(false);
  expect(latestIO.observed.has(m8Row)).toBe(true);
  latestIO.cb([{ target: m8Slot, isIntersecting: true, intersectionRect: { width: 560, height: 10 } }]);
  await flushMicrotasks();
  expect(markReadCalls()).not.toContain("m8");

  // 3. Scroll 20px further so m8's .grow intersects the viewport (row.top = 374 < 380) -> marks m8 read!
  sc.scrollTop = 446;
  expect(m8Row.getBoundingClientRect().top).toBe(374);
  sc.dispatchEvent(new Event("scroll"));
  await new Promise((r) => setTimeout(r, 160));
  await flushMicrotasks();
  expect(markReadCalls()).toContain("m8");

  // 4. IntersectionObserver firing on an actual .grow element (m9) marks it read.
  calls = [];
  const m9Slot = detail.querySelectorAll(".gslot").find((n) => n.dataset.id === "m9")!;
  const m9Row = m9Slot.querySelector(".grow")!;
  latestIO.cb([{ target: m9Row, isIntersecting: true, intersectionRect: { width: 560, height: 100 } }]);
  await flushMicrotasks();
  expect(markReadCalls()).toContain("m9");
});

test("staggered All agents two-grant open lands on Grant B's older unread with combined divider, unless user scrolled", async () => {
  const grantA = "grant-a";
  const grantB = "grant-b";
  const amsg = (n: number, ts: number, unread: boolean) => msg(`${grantA}\u001fa${n}`, ts, unread);
  const bmsg = (n: number, ts: number, unread: boolean) => msg(`${grantB}\u001fb${n}`, ts, unread);

  const mkTwo = (
    a: { messages: GramMessage[]; unreadCount: number; headSeq: number },
    b: { messages: GramMessage[]; unreadCount: number; headSeq: number },
  ): GuestGramSnapshot => ({
    active: true,
    recipient: grantA,
    saved: [],
    grants: [
      {
        grant: { id: grantA, agent: "alpha", owner: "Jerry", machine: "hetzner", terminal: "t1", gram: true, ready: true },
        gram: snap(a.messages, { unreadCount: a.unreadCount, headSeq: a.headSeq }),
      },
      {
        grant: { id: grantB, agent: "beta", owner: "Jerry", machine: "hetzner", terminal: "t2", gram: true, ready: true },
        gram: snap(b.messages, { unreadCount: b.unreadCount, headSeq: b.headSeq }),
      },
    ],
  });

  const aBase = [amsg(0, T0 + 1_000, false)];
  const bBase = [bmsg(0, T0 + 2_000, false)];
  const aUnread: GramMessage[] = [];
  for (let i = 16; i >= 1; i--) aUnread.push(amsg(i, T0 + 100_000 + i * 1_000, true));
  const bUnread: GramMessage[] = [];
  for (let i = 18; i >= 1; i--) bUnread.push(bmsg(i, T0 + 50_000 + i * 1_000, true));

  // 1. Open All agents with cached zero-unread snapshots on both grants.
  const cached = mkTwo(
    { messages: aBase, unreadCount: 0, headSeq: 2 },
    { messages: bBase, unreadCount: 0, headSeq: 3 },
  );
  answers["Desk.GuestGramState"] = () => cached;
  gram.setGuestGram(true);
  await flushMicrotasks();
  gram.showGram(true);
  const sc = layoutScroller();
  flushRAF();
  await flushMicrotasks();

  // Grant A finishes first with 16 unread -> lands on a1 with "16 unread" divider.
  emit("guest-gram:changed", mkTwo(
    { messages: [...aUnread, ...aBase], unreadCount: 16, headSeq: 3 },
    { messages: bBase, unreadCount: 0, headSeq: 3 },
  ));
  flushRAF();
  await flushMicrotasks();
  expect(detail.querySelector(".gunread")?.text()).toContain("16 unread");
  // Oldest-first DOM: [a0, b0, a1..a16] -> a1 is at idx 2 -> contentTop = 296, desired scrollTop = 296 - 92 = 204.
  expect(sc.scrollTop).toBeCloseTo(204, 0);
  expect(markReadCalls()).toContain(`${grantA}\u001fa1`);

  // Grant B finishes second with 18 OLDER unread -> re-lands on b1 with combined "34 unread" divider!
  calls = [];
  emit("guest-gram:changed", mkTwo(
    { messages: [...aUnread, ...aBase], unreadCount: 16, headSeq: 3 },
    { messages: [...bUnread, ...bBase], unreadCount: 18, headSeq: 4 },
  ));
  flushRAF();
  await flushMicrotasks();
  expect(detail.querySelector(".gunread")?.text()).toContain("34 unread");
  // Oldest-first DOM: [a0, b0, b1..b18, a1..a16] -> b1 is at idx 2 -> scrollTop = 204, b1 is now on screen & marked read.
  expect(sc.scrollTop).toBeCloseTo(204, 0);
  expect(markReadCalls()).toContain(`${grantB}\u001fb1`);
  expect(markReadCalls()).not.toContain(`${grantA}\u001fa16`);

  // 2. If user scrolls after Grant A lands, Grant B arriving must NOT hijack their scroll.
  gram.showGram(false);
  calls = [];
  emit("guest-gram:changed", mkTwo(
    { messages: aBase, unreadCount: 0, headSeq: 10 },
    { messages: bBase, unreadCount: 0, headSeq: 20 },
  ));
  gram.showGram(true);
  const sc2 = layoutScroller();
  flushRAF();
  await flushMicrotasks();

  // Grant A lands on a1.
  emit("guest-gram:changed", mkTwo(
    { messages: [...aUnread, ...aBase], unreadCount: 16, headSeq: 11 },
    { messages: bBase, unreadCount: 0, headSeq: 20 },
  ));
  flushRAF();
  await flushMicrotasks();
  expect(sc2.scrollTop).toBeCloseTo(204, 0);

  // User deliberately scrolls down to read newer Grant A messages.
  sc2.scrollTop = 900;
  sc2.dispatchEvent(new Event("scroll"));
  calls = [];

  // Grant B finishes with 18 older unread -> scroll stays anchored to user's rows, does NOT jump up to b1.
  emit("guest-gram:changed", mkTwo(
    { messages: [...aUnread, ...aBase], unreadCount: 16, headSeq: 11 },
    { messages: [...bUnread, ...bBase], unreadCount: 18, headSeq: 21 },
  ));
  flushRAF();
  await flushMicrotasks();
  expect(sc2.scrollTop).toBeGreaterThan(1000);
  expect(markReadCalls()).not.toContain(`${grantB}\u001fb1`);
});

test("late badge delivered after cached-zero open still lands on oldest unread when opening head arrives", async () => {
  const stale: GramMessage[] = [];
  for (let i = 4; i >= 1; i--) stale.push(msg(`m${i}`, T0 + i * 1_000, false));

  // Open Gram with cached zero-unread snapshot (headSeq: 5).
  emit("gram:changed", snap(stale, { unreadCount: 0, headSeq: 5 }));
  gram.showGram(true);
  const sc = layoutScroller();
  flushRAF();
  await flushMicrotasks();
  expect(sc.scrollTop).toBe(sc.scrollHeight - sc.clientHeight);

  // Late badge-only poll delivers unreadCount = 22 while headSeq is still 5.
  emit("gram:changed", snap(stale, { unreadCount: 22, headSeq: 5 }));
  flushRAF();
  await flushMicrotasks();

  // Opening head load arrives with 22 unread rows (m5..m26) and headSeq = 6.
  const fresh: GramMessage[] = [];
  for (let i = 26; i >= 5; i--) fresh.push(msg(`m${i}`, T0 + i * 1_000, true));
  fresh.push(...stale);
  emit("gram:changed", snap(fresh, { unreadCount: 22, headSeq: 6 }));
  flushRAF();
  await flushMicrotasks();

  const maxScrollTop = sc.scrollHeight - sc.clientHeight;
  expect(sc.scrollTop).toBeLessThan(maxScrollTop);
  // m5 is at idx 4 -> contentTop = 80 + 16 + 400 = 496; desired scrollTop = 496 - 92 = 404.
  expect(sc.scrollTop).toBeCloseTo(404, 0);
  expect(detail.querySelector(".gunread")?.text()).toContain("22 unread");
  expect(markReadCalls()).toContain("m5");
  expect(markReadCalls()).not.toContain("m26");
});

test("genuine zero-unread open settles on opening head so new unread arriving later follows bottom", async () => {
  const base: GramMessage[] = [];
  for (let i = 10; i >= 1; i--) base.push(msg(`m${i}`, T0 + i * 1_000, false));

  // Open Gram with cached 0 unread (headSeq: 5).
  emit("gram:changed", snap(base, { unreadCount: 0, headSeq: 5 }));
  gram.showGram(true);
  const sc = layoutScroller();
  flushRAF();
  await flushMicrotasks();
  expect(sc.scrollTop).toBe(sc.scrollHeight - sc.clientHeight);

  // Unchanged opening head completes (headSeq: 6, still 0 unread) -> settles opening.
  emit("gram:changed", snap(base, { unreadCount: 0, headSeq: 6 }));
  flushRAF();
  await flushMicrotasks();

  // 10s later, 6 new unread messages arrive (headSeq: 7) -> follows bottom normally, does NOT jump up as opening.
  const later: GramMessage[] = [];
  for (let i = 16; i >= 11; i--) later.push(msg(`m${i}`, T0 + 10_000 + i * 1_000, true));
  later.push(...base);
  emit("gram:changed", snap(later, { unreadCount: 6, headSeq: 7 }));
  flushRAF();
  await flushMicrotasks();
  expect(sc.scrollTop).toBe(sc.scrollHeight - sc.clientHeight);
});

test("zero-area IntersectionObserver edge contact does not mark unread message read (#1023)", async () => {
  const messages: GramMessage[] = [];
  for (let i = 10; i >= 1; i--) messages.push(msg(`m${i}`, T0 + i * 1_000, i >= 5));
  emit("gram:changed", snap(messages));
  gram.showGram(true);
  layoutScroller();
  flushRAF();
  await flushMicrotasks();

  // Mark m5..m7 read so m8..m10 remain unread below the viewport.
  const remaining = messages.map((m) => (["m5", "m6", "m7"].includes(m.id) ? { ...m, unread: false } : m));
  emit("gram:changed", snap(remaining));
  calls = [];

  const latestIO = ioInstances.at(-1)!;
  const m9Row = [...latestIO.observed].find((n) => n.dataset.readId === "m9")!;
  expect(m9Row).toBeDefined();

  // Zero-height and zero-width edge contact with isIntersecting: true must NOT mark read.
  latestIO.cb([{ target: m9Row, isIntersecting: true, intersectionRect: { height: 0, width: 400 } }]);
  latestIO.cb([{ target: m9Row, isIntersecting: true, intersectionRect: { height: 100, width: 0 } }]);
  await flushMicrotasks();
  expect(markReadCalls()).toEqual([]);

  // Positive height AND width DOES mark read.
  latestIO.cb([{ target: m9Row, isIntersecting: true, intersectionRect: { height: 1, width: 400 } }]);
  await flushMicrotasks();
  expect(markReadCalls()).toEqual(["m9"]);
});

test("layout clamp at bottom does not cancel opening, while explicit wheel at bottom does cancel opening", async () => {
  // 1. Open owner Gram with 20 cached read rows (m1..m20) and pending unread badge 25.
  const cached: GramMessage[] = [];
  for (let i = 20; i >= 1; i--) cached.push(msg(`m${i}`, T0 + i * 1_000, false));
  emit("gram:changed", snap(cached, { unreadCount: 25, headSeq: 5 }));
  gram.showGram(true);
  const sc = layoutScroller();
  flushRAF();
  await flushMicrotasks();
  const bottomBeforeClamp = sc.scrollHeight - sc.clientHeight;
  expect(sc.scrollTop).toBe(bottomBeforeClamp);

  // Simulate Chromium layout clamp shrinking scrollTop downward by 96px while staying at bottom.
  sc.clientHeight = VIEWPORT_H + 96;
  const bottomAfterClamp = sc.scrollHeight - sc.clientHeight;
  expect(bottomBeforeClamp - bottomAfterClamp).toBe(96);
  sc.scrollTop = bottomAfterClamp;
  sc.dispatchEvent(new Event("scroll"));

  // Opening head arrives with 25 unread rows (m21..m45) -> MUST still land on oldest unread (m21).
  const fresh: GramMessage[] = [];
  for (let i = 45; i >= 21; i--) fresh.push(msg(`m${i}`, T0 + i * 1_000, true));
  fresh.push(...cached);
  emit("gram:changed", snap(fresh, { unreadCount: 25, headSeq: 6 }));
  flushRAF();
  await flushMicrotasks();

  const maxScrollTop = sc.scrollHeight - sc.clientHeight;
  // m21 is at oldest-first idx 20 -> contentTop = 80 + 16 + 2000 = 2096; desired scrollTop = 2096 - 92 = 2004.
  expect(sc.scrollTop).toBeLessThan(maxScrollTop);
  expect(sc.scrollTop).toBeCloseTo(2004, 0);
  expect(detail.querySelector(".gunread")?.text()).toContain("25 unread");
  expect(markReadCalls()).toContain("m21");
  expect(markReadCalls()).not.toContain("m45");

  // 2. A real user wheel event while at bottom DOES cancel opening.
  gram.showGram(false);
  calls = [];
  emit("gram:changed", snap(cached, { unreadCount: 25, headSeq: 10 }));
  gram.showGram(true);
  const sc2 = layoutScroller();
  flushRAF();
  await flushMicrotasks();
  expect(sc2.scrollTop).toBe(sc2.scrollHeight - sc2.clientHeight);

  sc2.dispatchEvent(new Event("wheel"));
  emit("gram:changed", snap(fresh, { unreadCount: 25, headSeq: 11 }));
  flushRAF();
  await flushMicrotasks();

  // Opening was cancelled by wheel, so atBottom follows the newest bottom rows instead of jumping to m21.
  expect(sc2.scrollTop).toBe(sc2.scrollHeight - sc2.clientHeight);
  expect(markReadCalls()).toContain("m45");
  expect(markReadCalls()).not.toContain("m21");

  // 3. Pointer scrollbar drag (pointerdown + scroll at bottom) and ArrowUp keydown also cancel opening.
  gram.showGram(false);
  calls = [];
  emit("gram:changed", snap(cached, { unreadCount: 25, headSeq: 20 }));
  gram.showGram(true);
  const sc3 = layoutScroller();
  flushRAF();
  await flushMicrotasks();
  sc3.dispatchEvent(new Event("pointerdown"));
  sc3.dispatchEvent(new Event("scroll"));
  doc.defaultView.dispatchEvent(new Event("pointerup"));
  emit("gram:changed", snap(fresh, { unreadCount: 25, headSeq: 21 }));
  flushRAF();
  await flushMicrotasks();
  expect(sc3.scrollTop).toBe(sc3.scrollHeight - sc3.clientHeight);

  gram.showGram(false);
  calls = [];
  emit("gram:changed", snap(cached, { unreadCount: 25, headSeq: 30 }));
  gram.showGram(true);
  const sc4 = layoutScroller();
  flushRAF();
  await flushMicrotasks();
  sc4.dispatchEvent(Object.assign(new Event("keydown"), { key: "ArrowUp" }));
  emit("gram:changed", snap(fresh, { unreadCount: 25, headSeq: 31 }));
  flushRAF();
  await flushMicrotasks();
  expect(sc4.scrollTop).toBe(sc4.scrollHeight - sc4.clientHeight);
});

test("failed cached grant opening refresh settles opening in All agents so later new messages follow bottom", async () => {
  const grantA = "grant-a";
  const grantB = "grant-b";
  const amsg = (n: number, ts: number, unread: boolean) => msg(`${grantA}\u001fa${n}`, ts, unread);
  const bmsg = (n: number, ts: number, unread: boolean) => msg(`${grantB}\u001fb${n}`, ts, unread);

  const mkTwo = (
    a: { messages: GramMessage[]; unreadCount: number; headSeq: number; status?: string },
    b: { messages: GramMessage[]; unreadCount: number; headSeq: number; status?: string },
  ): GuestGramSnapshot => ({
    active: true,
    recipient: grantA,
    saved: [],
    grants: [
      {
        grant: { id: grantA, agent: "alpha", owner: "Jerry", machine: "hetzner", terminal: "t1", gram: true, ready: true },
        gram: snap(a.messages, { unreadCount: a.unreadCount, headSeq: a.headSeq, ...(a.status ? { status: a.status } : {}) }),
      },
      {
        grant: { id: grantB, agent: "beta", owner: "Jerry", machine: "hetzner", terminal: "t2", gram: true, ready: true },
        gram: snap(b.messages, { unreadCount: b.unreadCount, headSeq: b.headSeq, ...(b.status ? { status: b.status } : {}) }),
      },
    ],
  });

  const aBase: GramMessage[] = [];
  for (let i = 5; i >= 1; i--) aBase.push(amsg(i, T0 + i * 1_000, false));
  const bBase: GramMessage[] = [];
  for (let i = 5; i >= 1; i--) bBase.push(bmsg(i, T0 + 10_000 + i * 1_000, false));

  // Both grants are cached (phase: "loaded"), Grant B has a stale unread badge of 4.
  const cached = mkTwo(
    { messages: aBase, unreadCount: 0, headSeq: 2 },
    { messages: bBase, unreadCount: 4, headSeq: 3 },
  );
  answers["Desk.GuestGramState"] = () => cached;
  gram.setGuestGram(true);
  await flushMicrotasks();
  gram.showGram(true);
  const sc = layoutScroller();
  flushRAF();
  await flushMicrotasks();
  expect(sc.scrollTop).toBe(sc.scrollHeight - sc.clientHeight);

  // Grant A succeeds with 0 unread (headSeq 2 -> 3); Grant B fails its opening refresh (headSeq 3 -> 4, stays phase: "loaded").
  emit("guest-gram:changed", mkTwo(
    { messages: aBase, unreadCount: 0, headSeq: 3 },
    { messages: bBase, unreadCount: 4, headSeq: 4, status: "Refresh failed. Showing the last loaded messages." },
  ));
  flushRAF();
  await flushMicrotasks();
  expect(sc.scrollTop).toBe(sc.scrollHeight - sc.clientHeight);

  // Later, Grant A receives 10 new unread messages -> opening already settled, so feed follows bottom instead of jumping to a6!
  const aNew: GramMessage[] = [];
  for (let i = 15; i >= 6; i--) aNew.push(amsg(i, T0 + 100_000 + i * 1_000, true));
  emit("guest-gram:changed", mkTwo(
    { messages: [...aNew, ...aBase], unreadCount: 10, headSeq: 4 },
    { messages: bBase, unreadCount: 4, headSeq: 4, status: "Refresh failed. Showing the last loaded messages." },
  ));
  flushRAF();
  await flushMicrotasks();
  expect(sc.scrollTop).toBe(sc.scrollHeight - sc.clientHeight);
});

test("staggered All agents combined divider updates for newer-second grant and preserves auto-read rows for older-second grant", async () => {
  const grantA = "grant-a";
  const grantB = "grant-b";
  const amsg = (n: number, ts: number, unread: boolean) => msg(`${grantA}\u001fa${n}`, ts, unread);
  const bmsg = (n: number, ts: number, unread: boolean) => msg(`${grantB}\u001fb${n}`, ts, unread);

  const mkTwo = (
    a: { messages: GramMessage[]; unreadCount: number; headSeq: number },
    b: { messages: GramMessage[]; unreadCount: number; headSeq: number },
  ): GuestGramSnapshot => ({
    active: true,
    recipient: grantA,
    saved: [],
    grants: [
      {
        grant: { id: grantA, agent: "alpha", owner: "Jerry", machine: "hetzner", terminal: "t1", gram: true, ready: true },
        gram: snap(a.messages, { unreadCount: a.unreadCount, headSeq: a.headSeq }),
      },
      {
        grant: { id: grantB, agent: "beta", owner: "Jerry", machine: "hetzner", terminal: "t2", gram: true, ready: true },
        gram: snap(b.messages, { unreadCount: b.unreadCount, headSeq: b.headSeq }),
      },
    ],
  });

  const aBase = [amsg(0, T0 + 1_000, false)];
  const bBase = [bmsg(0, T0 + 2_000, false)];

  // 1. Newer-second: Grant A arrives with 25 unread, then Grant B arrives with 28 NEWER unread -> divider updates to 53 without moving scroll off a1.
  const a25Older: GramMessage[] = [];
  for (let i = 25; i >= 1; i--) a25Older.push(amsg(i, T0 + 50_000 + i * 1_000, true));
  const b28Newer: GramMessage[] = [];
  for (let i = 28; i >= 1; i--) b28Newer.push(bmsg(i, T0 + 100_000 + i * 1_000, true));

  answers["Desk.GuestGramState"] = () => mkTwo(
    { messages: aBase, unreadCount: 0, headSeq: 2 },
    { messages: bBase, unreadCount: 0, headSeq: 3 },
  );
  gram.setGuestGram(true);
  await flushMicrotasks();
  gram.showGram(true);
  const sc = layoutScroller();
  flushRAF();
  await flushMicrotasks();

  emit("guest-gram:changed", mkTwo(
    { messages: [...a25Older, ...aBase], unreadCount: 25, headSeq: 3 },
    { messages: bBase, unreadCount: 0, headSeq: 3 },
  ));
  flushRAF();
  await flushMicrotasks();
  expect(detail.querySelector(".gunread")?.text()).toContain("25 unread");
  const scrollAfterA = sc.scrollTop;
  expect(scrollAfterA).toBeCloseTo(204, 0);

  emit("guest-gram:changed", mkTwo(
    { messages: [...a25Older, ...aBase], unreadCount: 25, headSeq: 3 },
    { messages: [...b28Newer, ...bBase], unreadCount: 28, headSeq: 4 },
  ));
  flushRAF();
  await flushMicrotasks();
  expect(detail.querySelector(".gunread")?.text()).toContain("53 unread");
  expect(sc.scrollTop).toBeCloseTo(scrollAfterA, 0);

  // 2. Older-second-after-auto-read: Grant A arrives with 25 unread, 12 get auto-read, then Grant B arrives with 28 OLDER unread -> divider shows 53 (not 41) and lands on b1.
  gram.showGram(false);
  calls = [];
  const a25Newer: GramMessage[] = [];
  for (let i = 25; i >= 1; i--) a25Newer.push(amsg(i, T0 + 100_000 + i * 1_000, true));
  const b28Older: GramMessage[] = [];
  for (let i = 28; i >= 1; i--) b28Older.push(bmsg(i, T0 + 50_000 + i * 1_000, true));

  emit("guest-gram:changed", mkTwo(
    { messages: aBase, unreadCount: 0, headSeq: 10 },
    { messages: bBase, unreadCount: 0, headSeq: 20 },
  ));
  gram.showGram(true);
  const sc2 = layoutScroller();
  flushRAF();
  await flushMicrotasks();

  // Grant A arrives with 25 unread.
  emit("guest-gram:changed", mkTwo(
    { messages: [...a25Newer, ...aBase], unreadCount: 25, headSeq: 11 },
    { messages: bBase, unreadCount: 0, headSeq: 20 },
  ));
  flushRAF();
  await flushMicrotasks();
  expect(detail.querySelector(".gunread")?.text()).toContain("25 unread");

  // 12 of Grant A's rows (a1..a12) are auto-read before Grant B finishes.
  const aAfterAutoRead = a25Newer.map((m, idx) => (idx >= 13 ? { ...m, unread: false } : m));
  emit("guest-gram:changed", mkTwo(
    { messages: [...aAfterAutoRead, ...aBase], unreadCount: 13, headSeq: 11 },
    { messages: bBase, unreadCount: 0, headSeq: 20 },
  ));
  flushRAF();
  await flushMicrotasks();

  // Grant B finishes with 28 older unread rows -> divider must be 53 unread (not 41) and scroll lands on b1.
  calls = [];
  emit("guest-gram:changed", mkTwo(
    { messages: [...aAfterAutoRead, ...aBase], unreadCount: 13, headSeq: 11 },
    { messages: [...b28Older, ...bBase], unreadCount: 28, headSeq: 21 },
  ));
  flushRAF();
  await flushMicrotasks();
  expect(detail.querySelector(".gunread")?.text()).toContain("53 unread");
  expect(sc2.scrollTop).toBeCloseTo(204, 0);
  expect(markReadCalls()).toContain(`${grantB}\u001fb1`);
});

test("Space on Copy code button does not cancel unread landing, while Space on non-interactive row does", async () => {
  const cached: GramMessage[] = [];
  for (let i = 20; i >= 1; i--) {
    const m = msg(`m${i}`, T0 + i * 1_000, false);
    if (i === 20) m.text = "```ts\nconst x = 1;\n```";
    cached.push(m);
  }
  const fresh: GramMessage[] = [];
  for (let i = 45; i >= 21; i--) fresh.push(msg(`m${i}`, T0 + i * 1_000, true));
  fresh.push(...cached);

  // 1. Open cached Gram with unread head still pending; press Space on Copy code button.
  emit("gram:changed", snap(cached, { unreadCount: 25, headSeq: 5 }));
  gram.showGram(true);
  const sc = layoutScroller();
  flushRAF();
  await flushMicrotasks();

  const copyBtn = sc.querySelector(".gcode button") ?? sc.querySelectorAll("button")[0];
  expect(copyBtn).toBeTruthy();
  copyBtn!.dispatchEvent(Object.assign(new Event("keydown", { bubbles: true }), { key: " " }));

  // Delayed opening head arrives -> must still land on oldest unread (m21) and mark it read.
  emit("gram:changed", snap(fresh, { unreadCount: 25, headSeq: 6 }));
  flushRAF();
  await flushMicrotasks();
  expect(sc.scrollTop).toBeCloseTo(2004, 0);
  expect(detail.querySelector(".gunread")?.text()).toContain("25 unread");
  expect(markReadCalls()).toContain("m21");
  expect(markReadCalls()).not.toContain("m45");

  // 2. Pressing Space directly on a non-interactive row DOES cancel opening.
  gram.showGram(false);
  calls = [];
  emit("gram:changed", snap(cached, { unreadCount: 25, headSeq: 10 }));
  gram.showGram(true);
  const sc2 = layoutScroller();
  flushRAF();
  await flushMicrotasks();
  const row = sc2.querySelector(".grow");
  expect(row).toBeTruthy();
  row!.dispatchEvent(Object.assign(new Event("keydown", { bubbles: true }), { key: " " }));

  emit("gram:changed", snap(fresh, { unreadCount: 25, headSeq: 11 }));
  flushRAF();
  await flushMicrotasks();
  expect(sc2.scrollTop).toBe(sc2.scrollHeight - sc2.clientHeight);
  expect(markReadCalls()).toContain("m45");
});

test("live message from an already-settled grant in All agents preserves opening divider count and shows New messages pill", async () => {
  const grantA = "grant-a";
  const grantB = "grant-b";
  const amsg = (n: number, ts: number, unread: boolean) => msg(`${grantA}\u001fa${n}`, ts, unread);
  const bmsg = (n: number, ts: number, unread: boolean) => msg(`${grantB}\u001fb${n}`, ts, unread);
  const mkTwo = (
    a: { messages: GramMessage[]; unreadCount: number; headSeq: number },
    b: { messages: GramMessage[]; unreadCount: number; headSeq: number },
  ): GuestGramSnapshot => ({
    active: true,
    recipient: grantA,
    saved: [],
    grants: [
      {
        grant: { id: grantA, agent: "alpha", owner: "Jerry", machine: "hetzner", terminal: "t1", gram: true, ready: true },
        gram: snap(a.messages, { unreadCount: a.unreadCount, headSeq: a.headSeq }),
      },
      {
        grant: { id: grantB, agent: "beta", owner: "Jerry", machine: "hetzner", terminal: "t2", gram: true, ready: true },
        gram: snap(b.messages, { unreadCount: b.unreadCount, headSeq: b.headSeq }),
      },
    ],
  });

  const aBase = [amsg(0, T0 + 1_000, false)];
  const bBase = [bmsg(0, T0 + 2_000, false)];
  const a25: GramMessage[] = [];
  for (let i = 25; i >= 1; i--) a25.push(amsg(i, T0 + 50_000 + i * 1_000, true));

  answers["Desk.GuestGramState"] = () => mkTwo(
    { messages: aBase, unreadCount: 0, headSeq: 2 },
    { messages: bBase, unreadCount: 0, headSeq: 3 },
  );
  gram.setGuestGram(true);
  await flushMicrotasks();
  gram.showGram(true);
  const sc = layoutScroller();
  flushRAF();
  await flushMicrotasks();

  // Grant A finishes its opening head with 25 unread; Grant B is still pending.
  emit("guest-gram:changed", mkTwo(
    { messages: [...a25, ...aBase], unreadCount: 25, headSeq: 3 },
    { messages: bBase, unreadCount: 0, headSeq: 3 },
  ));
  flushRAF();
  await flushMicrotasks();
  expect(detail.querySelector(".gunread")?.text()).toContain("25 unread");
  const newPill = detail.querySelector(".gnew") as FakeElement;
  expect(newPill.hidden).toBe(true);

  // Settled Grant A receives a live message below the viewport while Grant B is still pending.
  const aLive = amsg(26, T0 + 200_000, true);
  emit("guest-gram:changed", mkTwo(
    { messages: [aLive, ...a25, ...aBase], unreadCount: 26, headSeq: 4 },
    { messages: bBase, unreadCount: 0, headSeq: 3 },
  ));
  flushRAF();
  await flushMicrotasks();
  // Opening divider must remain 25 unread (not inflated to 26), and New messages pill must show.
  expect(detail.querySelector(".gunread")?.text()).toContain("25 unread");
  expect(newPill.hidden).toBe(false);
  expect(sc.scrollTop).toBeCloseTo(204, 0);

  // Grant B finishes with 28 newer opening unread rows -> combined divider is 53 (excludes live a26), pill stays visible.
  const b28: GramMessage[] = [];
  for (let i = 28; i >= 1; i--) b28.push(bmsg(i, T0 + 100_000 + i * 1_000, true));
  emit("guest-gram:changed", mkTwo(
    { messages: [aLive, ...a25, ...aBase], unreadCount: 26, headSeq: 4 },
    { messages: [...b28, ...bBase], unreadCount: 28, headSeq: 4 },
  ));
  flushRAF();
  await flushMicrotasks();
  expect(detail.querySelector(".gunread")?.text()).toContain("53 unread");
  expect(newPill.hidden).toBe(false);
});

test("returning from Saved settles a failed cached grant so later new messages follow bottom", async () => {
  const grantA = "grant-a";
  const grantB = "grant-b";
  const amsg = (n: number, ts: number, unread: boolean) => msg(`${grantA}\u001fa${n}`, ts, unread);
  const bmsg = (n: number, ts: number, unread: boolean) => msg(`${grantB}\u001fb${n}`, ts, unread);
  const mkTwo = (
    a: { messages: GramMessage[]; unreadCount: number; headSeq: number },
    b: { messages: GramMessage[]; unreadCount: number; headSeq: number; status?: string },
  ): GuestGramSnapshot => ({
    active: true,
    recipient: grantA,
    saved: [{ id: `${grantA}\u001fa1`, fromAgent: true, from: "alpha", text: "saved", createdUnixMs: T0 + 1_000 }],
    grants: [
      {
        grant: { id: grantA, agent: "alpha", owner: "Jerry", machine: "hetzner", terminal: "t1", gram: true, ready: true },
        gram: snap(a.messages, { unreadCount: a.unreadCount, headSeq: a.headSeq }),
      },
      {
        grant: { id: grantB, agent: "beta", owner: "Jerry", machine: "hetzner", terminal: "t2", gram: true, ready: true },
        gram: snap(b.messages, { unreadCount: b.unreadCount, headSeq: b.headSeq, ...(b.status ? { status: b.status } : {}) }),
      },
    ],
  });

  const aBase: GramMessage[] = [];
  for (let i = 5; i >= 1; i--) aBase.push(amsg(i, T0 + i * 1_000, false));
  const bBase: GramMessage[] = [];
  for (let i = 5; i >= 1; i--) bBase.push(bmsg(i, T0 + 10_000 + i * 1_000, false));

  answers["Desk.GuestGramState"] = () => mkTwo(
    { messages: aBase, unreadCount: 0, headSeq: 3 },
    { messages: bBase, unreadCount: 4, headSeq: 4, status: "Refresh failed. Showing the last loaded messages." },
  );
  gram.setGuestGram(true);
  await flushMicrotasks();
  gram.showGram(true);
  layoutScroller();
  flushRAF();
  await flushMicrotasks();

  // Initial opening settles on headSeq advance.
  emit("guest-gram:changed", mkTwo(
    { messages: aBase, unreadCount: 0, headSeq: 4 },
    { messages: bBase, unreadCount: 4, headSeq: 5, status: "Refresh failed. Showing the last loaded messages." },
  ));
  flushRAF();
  await flushMicrotasks();

  // Open Saved, then return to Inbox.
  const savedToggle = detail.querySelector(".gsaved-toggle") as FakeElement;
  savedToggle.click();
  flushRAF();
  savedToggle.click();
  const sc = layoutScroller();
  flushRAF();
  await flushMicrotasks();
  expect(sc.scrollTop).toBe(sc.scrollHeight - sc.clientHeight);

  // Grant B fails another refresh (headSeq 5 -> 6) with stale unreadCount 4.
  emit("guest-gram:changed", mkTwo(
    { messages: aBase, unreadCount: 0, headSeq: 4 },
    { messages: bBase, unreadCount: 4, headSeq: 6, status: "Refresh failed. Showing the last loaded messages." },
  ));
  flushRAF();
  await flushMicrotasks();

  // Healthy Grant A receives 25 new messages -> must follow bottom, NOT jump back to oldest unread!
  const aNew: GramMessage[] = [];
  for (let i = 30; i >= 6; i--) aNew.push(amsg(i, T0 + 100_000 + i * 1_000, true));
  emit("guest-gram:changed", mkTwo(
    { messages: [...aNew, ...aBase], unreadCount: 25, headSeq: 5 },
    { messages: bBase, unreadCount: 4, headSeq: 6, status: "Refresh failed. Showing the last loaded messages." },
  ));
  flushRAF();
  await flushMicrotasks();
  expect(sc.scrollTop).toBe(sc.scrollHeight - sc.clientHeight);
});

test("pointerdown tracking removes both window listeners on pointerup, pointercancel, and scroller replacement", () => {
  const messages = [msg("m2", T0 + 2_000, false), msg("m1", T0 + 1_000, false)];
  emit("gram:changed", snap(messages, { headSeq: 2, saved: [{ id: "m1", fromAgent: true, from: "jarvis", text: "saved", createdUnixMs: T0 + 1_000 }] }));
  gram.showGram(true);
  const sc = layoutScroller();
  flushRAF();

  const beforeUp = doc.defaultView.count("pointerup");
  const beforeCancel = doc.defaultView.count("pointercancel");

  // pointerup cleans up BOTH pointerup and pointercancel.
  sc.dispatchEvent(new Event("pointerdown"));
  expect(doc.defaultView.count("pointerup")).toBe(beforeUp + 1);
  expect(doc.defaultView.count("pointercancel")).toBe(beforeCancel + 1);
  doc.defaultView.dispatchEvent(new Event("pointerup"));
  expect(doc.defaultView.count("pointerup")).toBe(beforeUp);
  expect(doc.defaultView.count("pointercancel")).toBe(beforeCancel);

  // pointercancel cleans up BOTH pointerup and pointercancel.
  sc.dispatchEvent(new Event("pointerdown"));
  doc.defaultView.dispatchEvent(new Event("pointercancel"));
  expect(doc.defaultView.count("pointerup")).toBe(beforeUp);
  expect(doc.defaultView.count("pointercancel")).toBe(beforeCancel);

  // Discarding the scroller (switching to Saved mid-press) also removes both listeners.
  sc.dispatchEvent(new Event("pointerdown"));
  const savedToggle = detail.querySelector(".gsaved-toggle") as FakeElement;
  savedToggle.click();
  flushRAF();
  expect(doc.defaultView.count("pointerup")).toBe(beforeUp);
  expect(doc.defaultView.count("pointercancel")).toBe(beforeCancel);
  // Restore inbox view for clean teardown.
  savedToggle.click();
  flushRAF();
});

test("All agents paging floor release preserves settled grant's opening unread instead of treating them as live", async () => {
  const grantA = "grant-a";
  const grantB = "grant-b";
  const amsg = (n: number, ts: number, unread: boolean) => msg(`${grantA}\u001fa${n}`, ts, unread);
  const bmsg = (n: number, ts: number, unread: boolean) => msg(`${grantB}\u001fb${n}`, ts, unread);
  const mkTwo = (
    a: { messages: GramMessage[]; unreadCount: number; headSeq: number; hasMore?: boolean },
    b: { messages: GramMessage[]; unreadCount: number; headSeq: number; hasMore?: boolean },
  ): GuestGramSnapshot => ({
    active: true,
    recipient: grantA,
    saved: [],
    grants: [
      {
        grant: { id: grantA, agent: "alpha", owner: "Jerry", machine: "hetzner", terminal: "t1", gram: true, ready: true },
        gram: snap(a.messages, { unreadCount: a.unreadCount, headSeq: a.headSeq, hasMore: a.hasMore ?? false }),
      },
      {
        grant: { id: grantB, agent: "beta", owner: "Jerry", machine: "hetzner", terminal: "t2", gram: true, ready: true },
        gram: snap(b.messages, { unreadCount: b.unreadCount, headSeq: b.headSeq, hasMore: b.hasMore ?? false }),
      },
    ],
  });

  // Grant B has newer read rows with hasMore: true (safe floor at T0 + 500_000).
  const bNewerRead: GramMessage[] = [];
  for (let i = 10; i >= 1; i--) bNewerRead.push(bmsg(i, T0 + 500_000 + i * 1_000, false));
  const aBase = [amsg(0, T0 + 1_000, false)];

  answers["Desk.GuestGramState"] = () => mkTwo(
    { messages: aBase, unreadCount: 0, headSeq: 2, hasMore: false },
    { messages: bNewerRead, unreadCount: 0, headSeq: 3, hasMore: true },
  );
  gram.setGuestGram(true);
  await flushMicrotasks();
  gram.showGram(true);
  const sc = layoutScroller();
  flushRAF();
  await flushMicrotasks();

  // Grant A settles first with 25 opening unread rows all older than Grant B's safe paging floor (hidden in merge!).
  const a25: GramMessage[] = [];
  for (let i = 25; i >= 1; i--) a25.push(amsg(i, T0 + 100_000 + i * 1_000, true));
  emit("guest-gram:changed", mkTwo(
    { messages: [...a25, ...aBase], unreadCount: 25, headSeq: 3, hasMore: false },
    { messages: bNewerRead, unreadCount: 0, headSeq: 3, hasMore: true },
  ));
  flushRAF();
  await flushMicrotasks();

  // Grant B finishes its opening head with older page loaded (hasMore: false), releasing the safe floor!
  calls = [];
  const bOlder = [bmsg(0, T0 + 50_000, false)];
  emit("guest-gram:changed", mkTwo(
    { messages: [...a25, ...aBase], unreadCount: 25, headSeq: 3, hasMore: false },
    { messages: [...bNewerRead, ...bOlder], unreadCount: 0, headSeq: 4, hasMore: false },
  ));
  flushRAF();
  await flushMicrotasks();

  // Grant A's 25 opening unread rows must be recognized as opening unread, land on a1, mark a1 read, and NOT show New messages.
  expect(detail.querySelector(".gunread")?.text()).toContain("25 unread");
  expect(sc.scrollTop).toBeLessThan(sc.scrollHeight - sc.clientHeight);
  expect(markReadCalls()).toContain(`${grantA}\u001fa1`);
  expect((detail.querySelector(".gnew") as FakeElement).hidden).toBe(true);
});

test("All agents older page that lands after every head settled still moves the divider and landing to floor-hidden opening unread", async () => {
  const grantA = "grant-a";
  const grantB = "grant-b";
  const amsg = (n: number, ts: number, unread: boolean) => msg(`${grantA}\u001fa${n}`, ts, unread);
  const bmsg = (n: number, ts: number, unread: boolean) => msg(`${grantB}\u001fb${n}`, ts, unread);
  const mkTwo = (
    a: { messages: GramMessage[]; unreadCount: number; headSeq: number },
    b: { messages: GramMessage[]; unreadCount: number; headSeq: number; hasMore: boolean },
  ): GuestGramSnapshot => ({
    active: true,
    recipient: grantA,
    saved: [],
    grants: [
      {
        grant: { id: grantA, agent: "alpha", owner: "Jerry", machine: "hetzner", terminal: "t1", gram: true, ready: true },
        gram: snap(a.messages, { unreadCount: a.unreadCount, headSeq: a.headSeq, hasMore: false }),
      },
      {
        grant: { id: grantB, agent: "beta", owner: "Jerry", machine: "hetzner", terminal: "t2", gram: true, ready: true },
        gram: snap(b.messages, { unreadCount: b.unreadCount, headSeq: b.headSeq, hasMore: b.hasMore }),
      },
    ],
  });

  // Grant B's newer read rows page (hasMore: true), so its paging floor sits at T0 + 501_000.
  const bNewerRead: GramMessage[] = [];
  for (let i = 10; i >= 1; i--) bNewerRead.push(bmsg(i, T0 + 500_000 + i * 1_000, false));
  const aBase = [amsg(0, T0 + 1_000, false)];
  answers["Desk.GuestGramState"] = () => mkTwo(
    { messages: aBase, unreadCount: 0, headSeq: 2 },
    { messages: bNewerRead, unreadCount: 0, headSeq: 3, hasMore: true },
  );
  gram.setGuestGram(true);
  await flushMicrotasks();
  gram.showGram(true);
  const sc = layoutScroller();
  flushRAF();
  await flushMicrotasks();

  // Grant A's opening head: 25 unread, a25 above Grant B's floor, a24..a1 below it.
  const a25: GramMessage[] = [amsg(25, T0 + 600_000, true)];
  for (let i = 24; i >= 1; i--) a25.push(amsg(i, T0 + 100_000 + i * 1_000, true));
  const aOpen = { messages: [...a25, ...aBase], unreadCount: 25, headSeq: 3 };
  emit("guest-gram:changed", mkTwo(aOpen, { messages: bNewerRead, unreadCount: 0, headSeq: 3, hasMore: true }));
  flushRAF();
  await flushMicrotasks();
  expect(detail.querySelector(".gunread")?.text()).toContain("1 unread");

  // Grant B's unchanged head settles before the automatic older page returns.
  emit("guest-gram:changed", mkTwo(aOpen, { messages: bNewerRead, unreadCount: 0, headSeq: 4, hasMore: true }));
  flushRAF();
  await flushMicrotasks();

  // The older page releases the floor without a head change.
  calls = [];
  emit("guest-gram:changed", mkTwo(aOpen, {
    messages: [...bNewerRead, bmsg(0, T0 + 50_000, false)], unreadCount: 0, headSeq: 4, hasMore: false,
  }));
  flushRAF();
  await flushMicrotasks();

  expect(detail.querySelector(".gunread")?.text()).toContain("25 unread");
  expect(markReadCalls()).toContain(`${grantA}\u001fa1`);
  expect((detail.querySelector(".gnew") as FakeElement).hidden).toBe(true);
  expect(sc.scrollTop).toBeLessThan(sc.scrollHeight - sc.clientHeight);
});

test("returning from Saved before the initial opening head completes still lands on first unread", async () => {
  const cached: GramMessage[] = [];
  for (let i = 20; i >= 1; i--) cached.push(msg(`m${i}`, T0 + i * 1_000, false));
  const savedItem = [{ id: "m1", fromAgent: true, from: "jarvis", text: "saved", createdUnixMs: T0 + 1_000 }];

  emit("gram:changed", snap(cached, { unreadCount: 25, headSeq: 5, saved: savedItem }));
  gram.showGram(true);
  layoutScroller();
  flushRAF();
  await flushMicrotasks();

  // Open Saved and return to Inbox BEFORE headSeq 5 -> 6 arrives.
  const savedToggle = detail.querySelector(".gsaved-toggle") as FakeElement;
  savedToggle.click();
  flushRAF();
  savedToggle.click();
  const sc = layoutScroller();
  flushRAF();
  await flushMicrotasks();
  expect(sc.scrollTop).toBe(sc.scrollHeight - sc.clientHeight);

  // Now the initial opening head arrives (headSeq 5 -> 6) with 25 unread rows -> must land on m21!
  const fresh: GramMessage[] = [];
  for (let i = 45; i >= 21; i--) fresh.push(msg(`m${i}`, T0 + i * 1_000, true));
  fresh.push(...cached);
  emit("gram:changed", snap(fresh, { unreadCount: 25, headSeq: 6, saved: savedItem }));
  flushRAF();
  await flushMicrotasks();

  expect(sc.scrollTop).toBeCloseTo(2004, 0);
  expect(detail.querySelector(".gunread")?.text()).toContain("25 unread");
  expect(markReadCalls()).toContain("m21");
  expect(markReadCalls()).not.toContain("m45");
});

test("settled live unread shows New messages pill on simultaneous re-land and when merged tip does not advance, and clears on grant switch", async () => {
  const grantA = "grant-a";
  const grantB = "grant-b";
  const amsg = (n: number, ts: number, unread: boolean) => msg(`${grantA}\u001fa${n}`, ts, unread);
  const bmsg = (n: number, ts: number, unread: boolean) => msg(`${grantB}\u001fb${n}`, ts, unread);
  const mkTwo = (
    a: { messages: GramMessage[]; unreadCount: number; headSeq: number },
    b: { messages: GramMessage[]; unreadCount: number; headSeq: number },
  ): GuestGramSnapshot => ({
    active: true,
    recipient: grantA,
    saved: [],
    grants: [
      {
        grant: { id: grantA, agent: "alpha", owner: "Jerry", machine: "hetzner", terminal: "t1", gram: true, ready: true },
        gram: snap(a.messages, { unreadCount: a.unreadCount, headSeq: a.headSeq }),
      },
      {
        grant: { id: grantB, agent: "beta", owner: "Jerry", machine: "hetzner", terminal: "t2", gram: true, ready: true },
        gram: snap(b.messages, { unreadCount: b.unreadCount, headSeq: b.headSeq }),
      },
    ],
  });

  // 1. SAME_SNAPSHOT_LIVE_AND_RELAND: A settles with 25 unread, then one snapshot delivers A's live row AND B's older 25 unread together.
  const aBase = [amsg(0, T0 + 1_000, false)];
  const bBase = [bmsg(0, T0 + 2_000, false)];
  const a25: GramMessage[] = [];
  for (let i = 25; i >= 1; i--) a25.push(amsg(i, T0 + 100_000 + i * 1_000, true));
  const b25Older: GramMessage[] = [];
  for (let i = 25; i >= 1; i--) b25Older.push(bmsg(i, T0 + 50_000 + i * 1_000, true));

  answers["Desk.GuestGramState"] = () => mkTwo(
    { messages: aBase, unreadCount: 0, headSeq: 2 },
    { messages: bBase, unreadCount: 0, headSeq: 3 },
  );
  gram.setGuestGram(true);
  await flushMicrotasks();
  gram.showGram(true);
  const sc = layoutScroller();
  flushRAF();
  await flushMicrotasks();

  emit("guest-gram:changed", mkTwo(
    { messages: [...a25, ...aBase], unreadCount: 25, headSeq: 3 },
    { messages: bBase, unreadCount: 0, headSeq: 3 },
  ));
  flushRAF();
  await flushMicrotasks();
  const newPill = detail.querySelector(".gnew") as FakeElement;
  expect(newPill.hidden).toBe(true);

  const aLive = amsg(26, T0 + 300_000, true);
  emit("guest-gram:changed", mkTwo(
    { messages: [aLive, ...a25, ...aBase], unreadCount: 26, headSeq: 4 },
    { messages: [...b25Older, ...bBase], unreadCount: 25, headSeq: 4 },
  ));
  flushRAF();
  await flushMicrotasks();
  expect(detail.querySelector(".gunread")?.text()).toContain("50 unread");
  expect(sc.scrollTop).toBeCloseTo(204, 0);
  expect(newPill.hidden).toBe(false);

  // 2. PILL_AFTER_SWITCH_TO_OTHER_GRANT: switching from All agents (pill visible) to Grant B clears the pill!
  gram.selectGuestGram(grantB);
  flushRAF();
  await flushMicrotasks();
  expect(newPill.hidden).toBe(true);

  // 3. LIVE_WITH_UNCHANGED_MERGED_TIP: Grant B holds a newer read message (T0 + 900_000), so A's live arrival does not advance tip.
  gram.selectGuestGram(null);
  gram.showGram(false);
  const bNewerRead = [bmsg(99, T0 + 900_000, false)];
  emit("guest-gram:changed", mkTwo(
    { messages: aBase, unreadCount: 0, headSeq: 10 },
    { messages: bNewerRead, unreadCount: 0, headSeq: 20 },
  ));
  gram.showGram(true);
  layoutScroller();
  flushRAF();
  await flushMicrotasks();

  emit("guest-gram:changed", mkTwo(
    { messages: [...a25, ...aBase], unreadCount: 25, headSeq: 11 },
    { messages: bNewerRead, unreadCount: 0, headSeq: 20 },
  ));
  flushRAF();
  await flushMicrotasks();
  expect(newPill.hidden).toBe(true);

  // Live arrival from settled Grant A with timestamp T0 + 200_000 (< B's T0 + 900_000) -> pill MUST still show!
  const aLiveOlderTip = amsg(27, T0 + 200_000, true);
  emit("guest-gram:changed", mkTwo(
    { messages: [aLiveOlderTip, ...a25, ...aBase], unreadCount: 26, headSeq: 12 },
    { messages: bNewerRead, unreadCount: 0, headSeq: 20 },
  ));
  flushRAF();
  await flushMicrotasks();
  expect(detail.querySelector(".gunread")?.text()).toContain("25 unread");
  expect(newPill.hidden).toBe(false);

  // 4. Marking that live row read elsewhere clears the New messages pill immediately!
  emit("guest-gram:changed", mkTwo(
    { messages: [{ ...aLiveOlderTip, unread: false }, ...a25, ...aBase], unreadCount: 25, headSeq: 12 },
    { messages: bNewerRead, unreadCount: 0, headSeq: 20 },
  ));
  flushRAF();
  await flushMicrotasks();
  expect(newPill.hidden).toBe(true);

  // 5. Pin opening-cue replacement: deliver aLive1 as the last grant settles, then acknowledge aLive1
  //    AND deliver aLive2 in the same snapshot -> pill stays visible; read-only ack of aLive2 clears it.
  gram.showGram(false);
  emit("guest-gram:changed", mkTwo(
    { messages: aBase, unreadCount: 0, headSeq: 30 },
    { messages: bBase, unreadCount: 0, headSeq: 40 },
  ));
  gram.showGram(true);
  layoutScroller();
  flushRAF();
  await flushMicrotasks();

  // Grant A settles first with 25 unread.
  emit("guest-gram:changed", mkTwo(
    { messages: [...a25, ...aBase], unreadCount: 25, headSeq: 31 },
    { messages: bBase, unreadCount: 0, headSeq: 40 },
  ));
  flushRAF();
  await flushMicrotasks();
  expect(newPill.hidden).toBe(true);

  // Deliver aLive1 from settled Grant A on the exact snapshot that settles Grant B.
  const aLive1 = amsg(28, T0 + 950_000, true);
  emit("guest-gram:changed", mkTwo(
    { messages: [aLive1, ...a25, ...aBase], unreadCount: 26, headSeq: 32 },
    { messages: bBase, unreadCount: 0, headSeq: 41 },
  ));
  flushRAF();
  await flushMicrotasks();
  expect(newPill.hidden).toBe(false);

  // Acknowledge aLive1 and deliver newer aLive2 in the same snapshot -> pill stays visible.
  const aLive2 = amsg(29, T0 + 960_000, true);
  emit("guest-gram:changed", mkTwo(
    { messages: [aLive2, { ...aLive1, unread: false }, ...a25, ...aBase], unreadCount: 26, headSeq: 33 },
    { messages: bBase, unreadCount: 0, headSeq: 41 },
  ));
  flushRAF();
  await flushMicrotasks();
  expect(newPill.hidden).toBe(false);

  // Read-only ack of aLive2 clears the pill.
  emit("guest-gram:changed", mkTwo(
    { messages: [{ ...aLive2, unread: false }, { ...aLive1, unread: false }, ...a25, ...aBase], unreadCount: 25, headSeq: 33 },
    { messages: bBase, unreadCount: 0, headSeq: 41 },
  ));
  flushRAF();
  await flushMicrotasks();
  expect(newPill.hidden).toBe(true);

  // 6. Delayed-peer steady-state cue: after both grants settle, B delivers bLive at T0+980_000 (raises pill),
  //    then A delivers aDelayed at T0+979_000 (1s older, tip does not move), then bLive is marked read ->
  //    pill MUST stay visible while aDelayed remains unread below viewport, and clear once aDelayed is read.
  const bLive = bmsg(30, T0 + 980_000, true);
  emit("guest-gram:changed", mkTwo(
    { messages: [{ ...aLive2, unread: false }, { ...aLive1, unread: false }, ...a25, ...aBase], unreadCount: 25, headSeq: 33 },
    { messages: [bLive, ...bBase], unreadCount: 1, headSeq: 42 },
  ));
  flushRAF();
  await flushMicrotasks();
  expect(newPill.hidden).toBe(false);

  const aDelayed = amsg(31, T0 + 979_000, true);
  emit("guest-gram:changed", mkTwo(
    { messages: [aDelayed, { ...aLive2, unread: false }, { ...aLive1, unread: false }, ...a25, ...aBase], unreadCount: 26, headSeq: 34 },
    { messages: [bLive, ...bBase], unreadCount: 1, headSeq: 42 },
  ));
  flushRAF();
  await flushMicrotasks();
  expect(newPill.hidden).toBe(false);

  // Marking bLive read must NOT hide the pill while aDelayed is still unread below the viewport!
  emit("guest-gram:changed", mkTwo(
    { messages: [aDelayed, { ...aLive2, unread: false }, { ...aLive1, unread: false }, ...a25, ...aBase], unreadCount: 26, headSeq: 34 },
    { messages: [{ ...bLive, unread: false }, ...bBase], unreadCount: 0, headSeq: 42 },
  ));
  flushRAF();
  await flushMicrotasks();
  expect(newPill.hidden).toBe(false);

  // Marking aDelayed read clears the pill.
  emit("guest-gram:changed", mkTwo(
    { messages: [{ ...aDelayed, unread: false }, { ...aLive2, unread: false }, { ...aLive1, unread: false }, ...a25, ...aBase], unreadCount: 25, headSeq: 34 },
    { messages: [{ ...bLive, unread: false }, ...bBase], unreadCount: 0, headSeq: 42 },
  ));
  flushRAF();
  await flushMicrotasks();
  expect(newPill.hidden).toBe(true);
});

test("pending undiscovered guest grant does not erase visit baseline for cached grants with heads in flight", async () => {
  const grantA = "grant-a";
  const grantPending = "grant-pending";
  const amsg = (n: number, ts: number, unread: boolean) => msg(`${grantA}\u001fa${n}`, ts, unread);

  const aCached: GramMessage[] = [];
  for (let i = 20; i >= 1; i--) aCached.push(amsg(i, T0 + i * 1_000, false));

  const mkState = (a: { messages: GramMessage[]; unreadCount: number; headSeq: number }, includePending: boolean): GuestGramSnapshot => ({
    active: true,
    recipient: grantA,
    saved: [],
    grants: [
      {
        grant: { id: grantA, agent: "alpha", owner: "Jerry", machine: "hetzner", terminal: "t1", gram: true, ready: true },
        gram: snap(a.messages, { unreadCount: a.unreadCount, headSeq: a.headSeq }),
      },
      ...(includePending
        ? [{
            grant: { id: grantPending, agent: "beta", owner: "Jerry", machine: "hetzner", terminal: "t2", gram: false, ready: false },
            gram: snap([], { phase: "idle", headSeq: 0, unreadCount: 0 }),
          }]
        : []),
    ],
  });

  // Open Gram with cached Grant A (headSeq: 5) and no pending grant yet -> visitBaseline captures grantA => 5.
  answers["Desk.GuestGramState"] = () => mkState({ messages: aCached, unreadCount: 0, headSeq: 5 }, false);
  gram.setGuestGram(true);
  await flushMicrotasks();
  gram.showGram(true);
  layoutScroller();
  flushRAF();
  await flushMicrotasks();

  // An undiscovered sibling grant appears -> All agents merged view temporarily becomes loading/empty.
  emit("guest-gram:changed", mkState({ messages: aCached, unreadCount: 0, headSeq: 5 }, true));
  flushRAF();
  await flushMicrotasks();

  // User selects cached Grant A before Grant A's fresh head (headSeq 5 -> 6) returns.
  gram.selectGuestGram(grantA);
  const sc = layoutScroller();
  flushRAF();
  await flushMicrotasks();
  expect(sc.scrollTop).toBe(sc.scrollHeight - sc.clientHeight);

  // Grant A's fresh opening head arrives (headSeq 5 -> 6) with 25 unread rows -> MUST still land on a21!
  const aFresh: GramMessage[] = [];
  for (let i = 45; i >= 21; i--) aFresh.push(amsg(i, T0 + i * 1_000, true));
  aFresh.push(...aCached);
  emit("guest-gram:changed", mkState({ messages: aFresh, unreadCount: 25, headSeq: 6 }, true));
  flushRAF();
  await flushMicrotasks();

  expect(sc.scrollTop).toBeCloseTo(2004, 0);
  expect(detail.querySelector(".gunread")?.text()).toContain("25 unread");
  expect(markReadCalls()).toContain(`${grantA}\u001fa21`);
  expect(markReadCalls()).not.toContain(`${grantA}\u001fa45`);
});

test("older-page broadcast with unread history does not raise New messages pill, while overlapping live head arrival does across a held GramLoadOlder RPC", async () => {
  // Initial 20 read messages (m20..m1); user scrolls up to top (scrollTop = 0) and triggers sentinel paging.
  const head: GramMessage[] = [];
  for (let i = 20; i >= 1; i--) head.push(msg(`m${i}`, T0 + 100_000 + i * 1_000, false));
  const olderHistory: GramMessage[] = [];
  for (let i = 40; i >= 1; i--) olderHistory.push(msg(`old${i}`, T0 + i * 1_000, true));
  const liveHead = msg("m21", T0 + 200_000, true);
  let resolveLoadOlder!: (grew: boolean) => void;
  let latestState = snap([...head, ...olderHistory], { unreadCount: 40, headSeq: 2, hasMore: false });
  answers["Desk.GramLoadOlder"] = () => new Promise<boolean>((r) => { resolveLoadOlder = r; });
  answers["Desk.GramState"] = () => latestState;

  emit("gram:changed", snap(head, { unreadCount: 40, headSeq: 1, hasMore: true }));
  gram.showGram(true);
  const sc = layoutScroller();
  flushRAF();
  await flushMicrotasks();

  // Settle opening head with 20 read rows and whole-store unread badge 40 (older unread history).
  emit("gram:changed", snap(head, { unreadCount: 40, headSeq: 2, hasMore: true }));
  flushRAF();
  await flushMicrotasks();
  const newPill = detail.querySelector(".gnew") as FakeElement;
  expect(newPill.hidden).toBe(true);

  // User scrolls up to top so the sentinel enters the viewport and starts the held Desk.GramLoadOlder RPC.
  sc.scrollTop = 0;
  sc.dispatchEvent(new Event("scroll"));
  const sentinel = sc.querySelector(".gsentinel") as FakeElement;
  expect(sentinel).toBeTruthy();
  ioInstances.at(-1)!.cb([{ target: sentinel, isIntersecting: true, intersectionRect: { width: 560, height: 100 } }]);
  await flushMicrotasks();
  expect(calls.some((c) => c.method === "Desk.GramLoadOlder")).toBe(true);

  // Backend broadcasts a 40-row older unread history page BEFORE GramLoadOlder resolves.
  emit("gram:changed", snap([...head, ...olderHistory], { unreadCount: 40, headSeq: 2, hasMore: false }));
  flushRAF();
  await flushMicrotasks();
  // Older history appended at the tail must NOT raise New messages!
  expect(newPill.hidden).toBe(true);

  // Now a genuine live head arrival overlaps at the top while GramLoadOlder is still in flight -> MUST raise New messages!
  latestState = snap([liveHead, ...head, ...olderHistory], { unreadCount: 41, headSeq: 3, hasMore: false });
  emit("gram:changed", latestState);
  flushRAF();
  await flushMicrotasks();
  expect(newPill.hidden).toBe(false);

  // Resolving the held GramLoadOlder RPC preserves the New messages pill for the overlapping live arrival.
  resolveLoadOlder(true);
  await flushMicrotasks();
  flushRAF();
  await flushMicrotasks();
  expect(newPill.hidden).toBe(false);
});

test("optimistic outgoing post does not hide New messages pill for a concurrent agent reply revealed on next head refresh", async () => {
  const base: GramMessage[] = [];
  for (let i = 20; i >= 1; i--) base.push(msg(`m${i}`, T0 + i * 1_000, false));
  emit("gram:changed", snap(base, { unreadCount: 0, headSeq: 1 }));
  gram.showGram(true);
  const sc = layoutScroller();
  flushRAF();
  await flushMicrotasks();

  // Settle opening head.
  emit("gram:changed", snap(base, { unreadCount: 0, headSeq: 2 }));
  flushRAF();
  await flushMicrotasks();
  const newPill = detail.querySelector(".gnew") as FakeElement;
  expect(newPill.hidden).toBe(true);

  // Owner sends a newer message (displayed immediately as pending: true before next head refresh).
  const optimisticPost: GramMessage = { ...msg("out1", T0 + 50_000, false, false), pending: true };
  emit("gram:changed", snap([optimisticPost, ...base], { unreadCount: 0, headSeq: 2 }));
  flushRAF();
  await flushMicrotasks();
  expect(newPill.hidden).toBe(true);

  // Owner scrolls up before the next head refresh.
  sc.scrollTop = 0;
  sc.dispatchEvent(new Event("scroll"));

  // Next head refresh confirms out1 (pending: false) AND reveals a concurrent unread agent reply beneath it.
  const concurrentReply = msg("reply1", T0 + 45_000, true, true);
  emit("gram:changed", snap([{ ...optimisticPost, pending: false }, concurrentReply, ...base], { unreadCount: 1, headSeq: 3 }));
  flushRAF();
  await flushMicrotasks();

  // The concurrent unread reply below the viewport MUST raise New messages!
  expect(newPill.hidden).toBe(false);
});

test("a pending outgoing tip does not swallow an offscreen agent reply detected before the post is confirmed", async () => {
  const base: GramMessage[] = [];
  for (let i = 20; i >= 1; i--) base.push(msg(`m${i}`, T0 + i * 1_000, false));
  emit("gram:changed", snap(base, { unreadCount: 0, headSeq: 1 }));
  gram.showGram(true);
  const sc = layoutScroller();
  flushRAF();
  await flushMicrotasks();
  emit("gram:changed", snap(base, { unreadCount: 0, headSeq: 2 }));
  flushRAF();
  await flushMicrotasks();
  const newPill = detail.querySelector(".gnew") as FakeElement;
  expect(newPill.hidden).toBe(true);

  // Owner posts (shown as pending: true), then scrolls up.
  const optimisticPost: GramMessage = { ...msg("out1", T0 + 50_000, false, false), pending: true };
  emit("gram:changed", snap([optimisticPost, ...base], { unreadCount: 0, headSeq: 2 }));
  flushRAF();
  await flushMicrotasks();
  sc.scrollTop = 0;
  sc.dispatchEvent(new Event("scroll"));

  // A head refresh captured before the post brings an unread agent reply while out1 is still pending at the tip.
  const concurrentReply = msg("reply1", T0 + 45_000, true, true);
  emit("gram:changed", snap([optimisticPost, concurrentReply, ...base], { unreadCount: 1, headSeq: 3 }));
  flushRAF();
  await flushMicrotasks();
  expect(newPill.hidden).toBe(false);

  // The delayed confirmation keeps the cue: the reply is already known, still unread and below the view.
  emit("gram:changed", snap([{ ...optimisticPost, pending: false }, concurrentReply, ...base], { unreadCount: 1, headSeq: 4 }));
  flushRAF();
  await flushMicrotasks();
  expect(newPill.hidden).toBe(false);
});

test("automatic fallback from an unshared selected grant to All agents does not mark remaining grant's existing unread history as New messages", async () => {
  const grantA = "grant-a";
  const grantB = "grant-b";
  const amsg = (n: number, ts: number, unread: boolean) => msg(`${grantA}\u001fa${n}`, ts, unread);
  const bmsg = (n: number, ts: number, unread: boolean) => msg(`${grantB}\u001fb${n}`, ts, unread);

  const aRead: GramMessage[] = [];
  for (let i = 15; i >= 1; i--) aRead.push(amsg(i, T0 + 200_000 + i * 1_000, false));
  const bUnread: GramMessage[] = [];
  for (let i = 25; i >= 1; i--) bUnread.push(bmsg(i, T0 + 50_000 + i * 1_000, true));

  const bothGrants: GuestGramSnapshot = {
    active: true,
    recipient: grantA,
    saved: [],
    grants: [
      {
        grant: { id: grantA, agent: "alpha", owner: "Jerry", machine: "hetzner", terminal: "t1", gram: true, ready: true },
        gram: snap(aRead, { unreadCount: 0, headSeq: 2 }),
      },
      {
        grant: { id: grantB, agent: "beta", owner: "Jerry", machine: "hetzner", terminal: "t2", gram: true, ready: true },
        gram: snap(bUnread, { unreadCount: 25, headSeq: 2 }),
      },
    ],
  };

  answers["Desk.GuestGramState"] = () => bothGrants;
  gram.setGuestGram(true);
  await flushMicrotasks();
  gram.selectGuestGram(grantA);
  gram.showGram(true);
  const sc = layoutScroller();
  flushRAF();
  await flushMicrotasks();

  // Settle opening for selected Grant A (all read).
  emit("guest-gram:changed", {
    ...bothGrants,
    grants: bothGrants.grants.map((g) => ({ ...g, gram: { ...g.gram, headSeq: 3 } })),
  });
  flushRAF();
  await flushMicrotasks();
  const newPill = detail.querySelector(".gnew") as FakeElement;
  expect(newPill.hidden).toBe(true);

  // Scroll up in Grant A so feed is not at bottom.
  sc.scrollTop = 0;
  sc.dispatchEvent(new Event("scroll"));

  // Sync removes selected Grant A while Grant B remains with its pre-existing 25 unread rows ->
  // automatic fallback to All agents must NOT show New messages for Grant B's existing history!
  const onlyB: GuestGramSnapshot = {
    active: true,
    recipient: grantB,
    saved: [],
    grants: [
      {
        grant: { id: grantB, agent: "beta", owner: "Jerry", machine: "hetzner", terminal: "t2", gram: true, ready: true },
        gram: snap(bUnread, { unreadCount: 25, headSeq: 3 }),
      },
    ],
  };
  emit("guest-gram:changed", onlyB);
  flushRAF();
  await flushMicrotasks();
  expect(newPill.hidden).toBe(true);
});

// Leaving a shared agent for the hosts screen from its Gram shows the owner's Gram and hides it in
// one render. Go runs both calls at once: here a show takes effect after a hide sent right behind it.
test("Gram ends hidden when one render shows a backend and hides it again", async () => {
  const visible: Record<string, unknown> = {};
  const settling = (method: string) => async (on: unknown) => {
    if (on) await flushMicrotasks(3);
    visible[method] = on;
  };
  answers["Desk.GramSetVisible"] = settling("owner");
  answers["Desk.GuestGramSetVisible"] = settling("guest");
  gram.setGuestGram(true);
  gram.showGram(true);
  await flushMicrotasks(40);
  expect(visible).toEqual({ guest: true });

  gram.setGuestGram(false);
  gram.showGram(false);
  await flushMicrotasks(40);
  expect(visible).toEqual({ guest: false, owner: false });
});

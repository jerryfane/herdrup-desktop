// Gram reply UI & notification status line tests driving the real src/gram.ts screen on FakeDocument.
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

class ReplyFakeElement extends FakeElement {
  scrollIntoViewCalls: unknown[] = [];
  focused = false;
  override readonly classList = {
    toggle: (name: string, force?: boolean) => {
      const has = this.className.split(" ").filter(Boolean).includes(name);
      const want = force === undefined ? !has : force;
      if (want && !has) this.className = (this.className ? this.className + " " : "") + name;
      else if (!want && has) this.className = this.className.split(" ").filter((c) => c && c !== name).join(" ");
    },
    add: (...names: string[]) => {
      const parts = new Set(this.className.split(" ").filter(Boolean));
      for (const n of names) parts.add(n);
      this.className = [...parts].join(" ");
    },
    remove: (...names: string[]) => {
      const drop = new Set(names);
      this.className = this.className.split(" ").filter((c) => c && !drop.has(c)).join(" ");
    },
    contains: (name: string) => this.className.split(" ").filter(Boolean).includes(name),
  };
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
  override focus() {
    this.focused = true;
    super.focus();
  }
  get lastElementChild(): FakeElement | null {
    for (let i = this.children.length - 1; i >= 0; i--) {
      if (this.children[i]!.tagName !== "#text") return this.children[i]!;
    }
    return null;
  }
  cloneNode(_deep?: boolean): ReplyFakeElement {
    const copy = new ReplyFakeElement(this.tagName, this.ownerDocument);
    copy.className = this.className;
    copy.textContent = this.textContent;
    return copy;
  }
  scrollIntoView(opts?: unknown) {
    this.scrollIntoViewCalls.push(opts ?? true);
  }
  scrollTo(_opts?: unknown) {}
  getContext() {
    return { font: "", measureText: (t: string) => ({ width: t.length * 7 }) };
  }
}

class ReplyFakeDocument extends FakeDocument {
  override createElement(tag: string) {
    return new ReplyFakeElement(tag, this);
  }
  createElementNS(_ns: string, tag: string) {
    return new ReplyFakeElement(tag, this);
  }
}

const doc = new ReplyFakeDocument();
const G = globalThis as Record<string, unknown>;
const saved: Record<string, unknown> = {};
const stored = new Map<string, string>();
const listeners = new Map<string, Set<(payload: unknown) => void>>();
let calls: { method: string; args: unknown[] }[] = [];
let answers: Record<string, (...args: unknown[]) => unknown> = {};
let gram: typeof GramModule;
let detail: FakeElement;
let sidebar: FakeElement;

function emit(name: string, payload: unknown) {
  for (const l of listeners.get(name) ?? []) l(payload);
}

function ev(type: string, props: Record<string, unknown> = {}): Event {
  return Object.assign(new Event(type, { bubbles: true, cancelable: true }), props);
}

function textOf(node: FakeElement | null | undefined): string {
  if (!node) return "";
  if (node.children.length === 0) return node.textContent;
  return node.children.map((c) => textOf(c)).join("");
}

async function flush(turns = 8) {
  for (let i = 0; i < turns; i++) await Promise.resolve();
}

function makeMsg(id: string, over: Partial<GramMessage> = {}): GramMessage {
  return {
    id,
    fromAgent: true,
    from: "vetrina",
    name: "vetrina",
    senderName: "vetrina",
    machine: "hetzner",
    text: `Hello from ${id}`,
    createdUnixMs: 1_700_000_000_000,
    unread: false,
    saved: false,
    pending: false,
    ...over,
  };
}

function makeSnap(messages: GramMessage[], over: Partial<GramSnapshot> = {}): GramSnapshot {
  return {
    phase: "loaded",
    messages,
    unreadCount: 0,
    headSeq: 1,
    hasMore: false,
    loadingOlder: false,
    refreshing: false,
    markingAllRead: false,
    agents: [{ from: "vetrina", name: "vetrina", machine: "hetzner" }],
    saved: [],
    localMachine: "hetzner",
    attachments: [],
    sending: false,
    sendProgress: 0,
    sendProgressShown: false,
    draftPosted: 0,
    visible: true,
    gramReplySupported: true,
    ...over,
  };
}

beforeAll(async () => {
  setSystemTime(new Date(1_700_000_050_000));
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
      getPropertyValue: () => "12px",
    }),
    CSS: { escape: (text: string) => text },
    matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
    requestAnimationFrame: (fn: () => void) => { fn(); return 1; },
    cancelAnimationFrame: () => {},
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} },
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
    "Desk.GramState": () => makeSnap([]),
    "Desk.GuestGramState": () => ({ active: false, grants: [], recipient: "", saved: [] }),
    "Desk.GramSenderAvatar": () => ({ avatar: { kind: "initial" }, initial: "V", tint: 0 }),
    "Symbols.Image": () => ({ width: 15, height: 15, dataURL: "data:image/png;base64," }),
  };
  await gram.initGram(
    {
      el: <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) => {
        const n = doc.createElement(tag);
        if (cls) n.className = cls;
        if (text !== undefined) n.textContent = text;
        return n as unknown as HTMLElementTagNameMap[K];
      },
      symbol: async (name) => {
        const s = doc.createElement("span");
        s.className = "sym";
        s.dataset.symbol = name;
        return s as unknown as HTMLElement;
      },
      placeInitials: async () => {},
      barChanged: () => {},
      guestGramChanged: () => {},
    },
    detail as unknown as HTMLElement,
    sidebar as unknown as HTMLElement,
    anchor as unknown as HTMLElement,
  );
  gram.showGram(true);
});

afterAll(() => {
  setSystemTime();
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete G[k];
    else G[k] = v;
  }
});

beforeEach(() => {
  calls = [];
  answers = {
    "Desk.GramState": () => makeSnap([]),
    "Desk.GuestGramState": () => ({ active: false, grants: [], recipient: "", saved: [] }),
    "Desk.GramSenderAvatar": () => ({ avatar: { kind: "initial" }, initial: "V", tint: 0 }),
    "Symbols.Image": () => ({ width: 15, height: 15, dataURL: "data:image/png;base64," }),
  };
  gram.setGuestGram(false);
  emit("gram:changed", makeSnap([]));
});

test("Reply hover button and context menu are gated on gramReplySupported and non-pending", async () => {
  const mLive = makeMsg("m1", { replyTarget: "vetrina" });
  const mPending = makeMsg("m2", { fromAgent: false, from: "owner", name: "owner", pending: true, text: "sending" });

  emit("gram:changed", makeSnap([mPending, mLive], { gramReplySupported: false }));
  expect(detail.querySelectorAll(".greply-btn").length).toBe(0);
  const bubbleOld = detail.querySelector(".gpart")!;
  bubbleOld.dispatchEvent(ev("contextmenu"));
  const oldMenu = calls.find((c) => c.method === "Desk.GramMenu")?.args[1] as string[];
  expect(oldMenu).not.toContain("Reply");

  calls = [];
  emit("gram:changed", makeSnap([mPending, mLive], { gramReplySupported: true }));
  // Only the non-pending message gets a hover Reply button.
  expect(detail.querySelectorAll(".greply-btn").length).toBe(1);
  const parts = detail.querySelectorAll(".gpart");
  parts[0]!.dispatchEvent(ev("contextmenu"));
  const liveMenu = calls.find((c) => c.method === "Desk.GramMenu")?.args[1] as string[];
  expect(liveMenu[0]).toBe("Reply");

  // Guest mode hides Reply completely even if messages exist.
  const guestSnap: GuestGramSnapshot = {
    active: true,
    recipient: "g1",
    saved: [],
    grants: [
      {
        grant: { id: "g1", agent: "vetrina", owner: "owner", machine: "hetzner", terminal: "t1", gram: true, ready: true },
        gram: makeSnap([makeMsg("g1\u001fm1")], { gramReplySupported: false }),
      },
    ],
  };
  answers["Desk.GuestGramState"] = () => guestSnap;
  gram.setGuestGram(true);
  emit("guest-gram:changed", guestSnap);
  await flush();
  expect(detail.querySelectorAll(".greply-btn").length).toBe(0);
});

test("clicking Reply shows banner (with target badge / offline hint), focuses input, sends replyTo, and clears on send or cancel", async () => {
  const mDiff = makeMsg("m1", { from: "studio/docs", name: "docs", text: "deploy ready", replyTarget: "mac-studio/docs" });
  const mOffline = makeMsg("m2", { from: "nightly-cron", name: "nightly-cron", text: "backup complete" });
  emit("gram:changed", makeSnap([mOffline, mDiff], { gramReplySupported: true }));

  const replyBtns = detail.querySelectorAll(".greply-btn");
  expect(replyBtns.length).toBe(2);
  // First rendered (oldest first) is mDiff.
  replyBtns[0]!.dispatchEvent(ev("click"));
  const banner = detail.querySelector(".greply-banner")!;
  expect(banner.hidden).toBe(false);
  expect(banner.querySelector(".greply-banner-title")?.textContent).toBe("Replying to studio/docs");
  expect(banner.querySelector(".greply-banner-badge")?.textContent).toBe("→ mac-studio/docs");
  expect(banner.querySelector(".greply-banner-snippet")?.textContent).toBe("deploy ready");
  const input = detail.querySelector(".gfield-input") as ReplyFakeElement;
  expect(input.focused).toBe(true);

  // Cancel via Escape when draft is empty.
  input.dispatchEvent(ev("keydown", { key: "Escape", isComposing: false }));
  expect(banner.hidden).toBe(true);

  // Trigger Reply on offline sender via context menu event.
  emit("gram:menu", { id: "m2", item: "Reply" });
  expect(banner.hidden).toBe(false);
  expect(banner.querySelector(".greply-banner-title")?.textContent).toBe("Replying to nightly-cron");
  expect(banner.querySelector(".greply-banner-hint")?.textContent).toBe("offline / won't notify");

  // Type a reply: Escape with non-empty draft does NOT clear the reply banner.
  input.value = "thanks!";
  input.selectionStart = 7;
  input.dispatchEvent(ev("input"));
  input.dispatchEvent(ev("keydown", { key: "Escape", isComposing: false }));
  expect(banner.hidden).toBe(false);

  // Sending calls Desk.GramPost with replyTo="m2" and clears the banner on success.
  input.dispatchEvent(ev("keydown", { key: "Enter", metaKey: true, ctrlKey: false, isComposing: false }));
  await flush();
  const postCall = calls.find((c) => c.method === "Desk.GramPost");
  expect(postCall?.args).toEqual(["thanks!", [], [], "m2"]);
  expect(banner.hidden).toBe(true);

  // Cancel button clears banner as well; switching machines clears banner.
  emit("gram:menu", { id: "m1", item: "Reply" });
  expect(banner.hidden).toBe(false);
  banner.querySelector(".greply-banner-close")!.dispatchEvent(ev("click"));
  expect(banner.hidden).toBe(true);

  emit("gram:menu", { id: "m1", item: "Reply" });
  expect(banner.hidden).toBe(false);
  emit("gram:changed", makeSnap([mDiff], { localMachine: "other-box", gramReplySupported: true }));
  expect(banner.hidden).toBe(true);
});

test("quoted reply preview renders in bubble, jumps to parent on click, and notification status renders all 7 states + fallback", async () => {
  const parent = makeMsg("p-orig", { from: "vetrina", name: "vetrina", text: "Need sign-off on PR #42", createdUnixMs: 1_700_000_001_000 });
  const statuses: [string, string, string | undefined, string][] = [
    ["s1", "pending", "vetrina", "Notifying vetrina…"],
    ["s2", "delivered_inbox", "vetrina", "Notified vetrina via inbox"],
    ["s3", "delivered_prompt", "vetrina", "Notified vetrina in terminal"],
    ["s4", "agent_blocked", "vetrina", "Saved · vetrina blocked on dialog"],
    ["s5", "agent_offline", "vetrina", "Saved · vetrina offline"],
    ["s6", "no_target", undefined, "Saved · not from a live agent"],
    ["s7", "failed", "vetrina", "Saved · notification failed"],
  ];
  const replies = statuses.map(([id, status, target], idx) =>
    makeMsg(id, {
      fromAgent: false,
      from: "owner",
      name: "owner",
      text: `Reply ${id}`,
      createdUnixMs: 1_700_000_002_000 + idx * 1000,
      replyTo: "p-orig",
      replyPreview: { id: "p-orig", from: "vetrina", textExcerpt: "Need sign-off on PR #42", hasFile: false },
      notification: { status, ...(target ? { target } : {}), updatedUnixMs: 1_700_000_002_500 + idx * 1000 },
    }),
  );
  const legacy = makeMsg("s-legacy", {
    fromAgent: false,
    from: "owner",
    name: "owner",
    to: "vetrina",
    statusVerb: "Delivered",
    statusRest: "to vetrina",
    text: "Legacy message",
    createdUnixMs: 1_700_000_020_000,
  });

  emit("gram:changed", makeSnap([legacy, ...replies.slice().reverse(), parent], { gramReplySupported: true }));

  const statusTexts = detail.querySelectorAll(".gstatus").map((n) => textOf(n).trim());
  for (const [, , , want] of statuses) {
    expect(statusTexts).toContain(want);
  }
  expect(statusTexts).toContain("Delivered to vetrina");

  // Click quoted reply preview -> scrolls to & highlights parent row.
  const quote = detail.querySelector(".gquote")!;
  expect(quote.querySelector(".gquote-from")?.textContent).toBe("vetrina");
  expect(quote.querySelector(".gquote-text")?.textContent).toBe("Need sign-off on PR #42");
  quote.dispatchEvent(ev("click"));

  const parentSlot = detail.querySelectorAll("[data-id]").find((n) => n.dataset.id === "p-orig") as ReplyFakeElement;
  expect(parentSlot.scrollIntoViewCalls.length).toBe(1);
  expect(parentSlot.querySelector(".grow")?.className).toContain("grow-jump-highlight");
});

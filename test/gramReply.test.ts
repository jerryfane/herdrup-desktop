// Gram reply UI & notification status line tests driving the real src/gram.ts screen on FakeDocument.
import { afterAll, beforeAll, beforeEach, expect, mock, setSystemTime, test } from "bun:test";
import { FakeDocument, FakeElement } from "./fakeDom";
import { importPage } from "./importPage";
import * as gramMarkdown from "../src/gramMarkdown";
import { messageTime } from "../src/gramDates";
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
  const searchInput = sidebar.querySelector(".t-search") as ReplyFakeElement | null;
  if (searchInput && searchInput.value !== "") {
    searchInput.value = "";
    searchInput.dispatchEvent(ev("input"));
  }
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

test("a message herdr refuses replies to has no Reply button and no Reply in its menu", async () => {
  const relayed = makeMsg("m1", { from: "studio/docs", name: "docs", replyRefused: true });
  const local = makeMsg("m2");
  emit("gram:changed", makeSnap([local, relayed]));

  const rows = detail.querySelectorAll(".grow");
  expect(rows.map((r) => [(r as FakeElement).dataset.readId, r.querySelectorAll(".greply-btn").length])).toEqual([["m1", 0], ["m2", 1]]);
  for (const part of detail.querySelectorAll(".gpart")) part.dispatchEvent(ev("contextmenu"));
  const menus = calls.filter((c) => c.method === "Desk.GramMenu").map((c) => [c.args[0], (c.args[1] as string[]).includes("Reply")]);
  expect(menus).toEqual([["m1", false], ["m2", true]]);
});

test("clicking Reply shows banner (with target badge, explicit @recipient override, and neutral absent target), focuses input, sends replyTo, and clears on send or cancel", async () => {
  const mDiff = makeMsg("m1", { from: "studio/docs", name: "docs", text: "deploy ready", replyTarget: "mac-studio/docs" });
  const mNoPane = makeMsg("m2", { from: "nightly-cron", name: "nightly-cron", text: "backup complete" });
  emit(
    "gram:changed",
    makeSnap([mNoPane, mDiff], {
      gramReplySupported: true,
      agents: [
        { from: "vetrina", name: "vetrina", machine: "hetzner" },
        { from: "jarvis", name: "jarvis", machine: "hetzner" },
      ],
    }),
  );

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

  // Typing an explicit @recipient overrides the banner's effective target badge.
  input.value = "@jarvis check this";
  input.selectionStart = input.value.length;
  input.dispatchEvent(ev("input"));
  expect(banner.querySelector(".greply-banner-badge")?.textContent).toBe("→ jarvis");

  // Clear draft and cancel via Escape when draft is empty.
  input.value = "";
  input.selectionStart = 0;
  input.dispatchEvent(ev("input"));
  input.dispatchEvent(ev("keydown", { key: "Escape", isComposing: false }));
  expect(banner.hidden).toBe(true);

  // Trigger Reply on sender without a live pane target: neutral banner, no false "offline / won't notify".
  emit("gram:menu", { id: "m2", item: "Reply" });
  expect(banner.hidden).toBe(false);
  expect(banner.querySelector(".greply-banner-title")?.textContent).toBe("Replying to nightly-cron");
  expect(banner.querySelector(".greply-banner-badge")).toBeNull();
  expect(textOf(banner)).not.toContain("won't notify");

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
  expect(postCall?.args.slice(0, 4)).toEqual(["thanks!", [], [], "m2"]);
  expect(String(postCall?.args[4] ?? "")).toMatch(/^r\d+$/);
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

test("held gramPost acknowledgement does not clear a newer draft's reply banner for the same message", async () => {
  const m1 = makeMsg("m1", { from: "vetrina", name: "vetrina", text: "status?", replyTarget: "vetrina" });
  emit("gram:changed", makeSnap([m1], { gramReplySupported: true, draftPosted: 1 }));

  const held = Promise.withResolvers<void>();
  answers["Desk.GramPost"] = () => held.promise;

  const input = detail.querySelector(".gfield-input") as ReplyFakeElement;
  const banner = detail.querySelector(".greply-banner")!;

  // Start first reply to m1 and submit it (held in flight).
  emit("gram:menu", { id: "m1", item: "Reply" });
  expect(banner.hidden).toBe(false);
  input.value = "first reply";
  input.selectionStart = 11;
  input.dispatchEvent(ev("input"));
  input.dispatchEvent(ev("keydown", { key: "Enter", metaKey: true, ctrlKey: false, isComposing: false }));
  await flush();

  // While first send is still in flight, user starts typing a second reply to the same m1.
  input.value = "second reply";
  input.selectionStart = 12;
  input.dispatchEvent(ev("input"));

  // Backend emits draftPosted=2 for the first send, and then the held Desk.GramPost resolves.
  emit("gram:changed", makeSnap([m1], { gramReplySupported: true, draftPosted: 2 }));
  held.resolve();
  await flush();

  // Second draft's text AND reply banner must both survive intact.
  expect(input.value).toBe("second reply");
  expect(banner.hidden).toBe(false);
  expect(banner.querySelector(".greply-banner-title")?.textContent).toBe("Replying to vetrina");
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
  expect(quote.tagName.toLowerCase()).toBe("button");
  expect(quote.querySelector(".gquote-from")?.textContent).toBe("vetrina");
  expect(quote.querySelector(".gquote-text")?.textContent).toBe("Need sign-off on PR #42");
  quote.dispatchEvent(ev("click"));

  const parentSlot = detail.querySelectorAll("[data-id]").find((n) => n.dataset.id === "p-orig") as ReplyFakeElement;
  expect(parentSlot.scrollIntoViewCalls.length).toBe(1);
  expect(parentSlot.querySelector(".grow")?.className).toContain("grow-jump-highlight");
});

test("every message shows its own time once: inside a group, sent and received, and saved", async () => {
  const at = (min: number) => 1_700_000_000_000 + min * 60_000;
  const time = (min: number) => messageTime(new Date(at(min)));
  const sent = { fromAgent: false, from: "owner", name: "owner", to: "vetrina" };
  const messages = [
    makeMsg("t3", { ...sent, statusVerb: "Delivered", statusRest: "to vetrina", createdUnixMs: at(3) }),
    makeMsg("t2", { ...sent, createdUnixMs: at(2) }),
    makeMsg("t1", { createdUnixMs: at(1) }),
    makeMsg("t0", { createdUnixMs: at(0) }),
  ];
  const saved = [{ id: "s1", fromAgent: true, from: "vetrina", text: "Kept", createdUnixMs: at(7) }] as GramSnapshot["saved"];
  const times = () => detail.querySelectorAll(".grow").map((r) => r.querySelectorAll(".gtime").map((n) => textOf(n)));
  emit("gram:changed", makeSnap(messages, { saved }));
  expect(times()).toEqual([[time(0)], [time(1)], [time(2)], [`Delivered to vetrina${time(3)}`]]);

  const toggle = detail.querySelector(".gsaved-toggle")!;
  toggle.click();
  expect(times()).toEqual([[time(7)]]);
  toggle.click();
});

test("quoted reply jump clears active search to reveal loaded parent, and renders unloaded parent as static div", async () => {
  const parent = makeMsg("p-hidden", {
    from: "vetrina",
    name: "vetrina",
    text: "Original database migration note",
    createdUnixMs: 1_700_000_001_000,
  });
  const replyLoaded = makeMsg("r-loaded", {
    fromAgent: false,
    from: "owner",
    name: "owner",
    text: "UNIQUE_SEARCH_TOKEN approved",
    createdUnixMs: 1_700_000_002_000,
    replyTo: "p-hidden",
    replyPreview: { id: "p-hidden", from: "vetrina", textExcerpt: "Original database migration note", hasFile: false },
  });
  const replyUnloaded = makeMsg("r-unloaded", {
    fromAgent: false,
    from: "owner",
    name: "owner",
    text: "UNIQUE_SEARCH_TOKEN old thread",
    createdUnixMs: 1_700_000_003_000,
    replyTo: "p-aged-out",
    replyPreview: { id: "p-aged-out", from: "vetrina", textExcerpt: "Aged out parent", hasFile: false },
  });

  emit("gram:changed", makeSnap([replyUnloaded, replyLoaded, parent], { gramReplySupported: true, hasMore: true }));

  // Filter feed so only the two replies match, hiding `parent`.
  const searchInput = sidebar.querySelector(".t-search") as ReplyFakeElement;
  searchInput.value = "UNIQUE_SEARCH_TOKEN";
  searchInput.dispatchEvent(ev("input"));
  expect(detail.querySelectorAll("[data-id]").map((n) => n.dataset.id)).toEqual(["r-loaded", "r-unloaded"]);

  // Unloaded parent renders as a static non-interactive <div>, not a <button>.
  const quotes = detail.querySelectorAll(".gquote");
  const loadedQuote = quotes.find((q) => q.dataset.replyTo === "p-hidden")!;
  const unloadedQuote = quotes.find((q) => q.dataset.replyTo === "p-aged-out")!;
  expect(loadedQuote.tagName.toLowerCase()).toBe("button");
  expect(loadedQuote.className).not.toContain("static");
  expect(unloadedQuote.tagName.toLowerCase()).toBe("div");
  expect(unloadedQuote.className).toContain("static");

  // Clicking the loaded-but-filtered quote clears search, reveals parent, scrolls & highlights it.
  loadedQuote.dispatchEvent(ev("click"));
  expect(searchInput.value).toBe("");
  const revealedParent = detail.querySelectorAll("[data-id]").find((n) => n.dataset.id === "p-hidden") as ReplyFakeElement;
  expect(revealedParent).toBeDefined();
  expect(revealedParent.scrollIntoViewCalls.length).toBe(1);
  expect(revealedParent.querySelector(".grow")?.className).toContain("grow-jump-highlight");
});

test("notification status renders grabbedBy claims uniformly with or without historical notification detail", async () => {
  const claimedWithNotif = makeMsg("c1", {
    fromAgent: false,
    from: "owner",
    name: "owner",
    text: "pick this up",
    createdUnixMs: 1_700_000_005_000,
    grabbedBy: "vetrina",
    statusVerb: "Grabbed",
    statusRest: "by vetrina",
    notification: { status: "delivered_inbox", target: "vetrina", updatedUnixMs: 1_700_000_005_000 },
  });
  const claimedOnly = makeMsg("c2", {
    fromAgent: false,
    from: "owner",
    name: "owner",
    text: "legacy queue item",
    createdUnixMs: 1_700_000_006_000,
    grabbedBy: "docs",
    statusVerb: "Grabbed",
    statusRest: "by docs",
  });
  emit("gram:changed", makeSnap([claimedOnly, claimedWithNotif], { gramReplySupported: true }));

  const statuses = detail.querySelectorAll(".gstatus");
  expect(statuses).toHaveLength(2);
  const stWithNotif = statuses[0]!;
  expect(stWithNotif.className).not.toContain("grabbed");
  expect(stWithNotif.querySelector(".gstatus-dot")?.className).toContain("grabbed");
  expect(textOf(stWithNotif.querySelector(".gstatus-claim"))).toBe("Grabbed by vetrina");
  expect(textOf(stWithNotif.querySelector(".gstatus-detail"))).toBe(" · Notified vetrina via inbox");
  expect(textOf(stWithNotif)).toBe("Grabbed by vetrina · Notified vetrina via inbox");

  const stOnly = statuses[1]!;
  expect(stOnly.querySelector(".gstatus-dot")?.className).toContain("grabbed");
  expect(textOf(stOnly.querySelector(".gstatus-claim"))).toBe("Grabbed by docs");
  expect(stOnly.querySelector(".gstatus-detail")).toBeNull();
  expect(textOf(stOnly)).toBe("Grabbed by docs");
});

test("a picture attached in Gram opens in full (#1205)", async () => {
  answers["Desk.GramStagedImage"] = (path) => `full:${path}`;
  const picture = {
    path: "/tmp/shot.png", name: "shot.png", mime: "image/png", isImage: true, size: 12, thumbnail: "data:image/jpeg;base64,AAAA",
    state: "uploaded", label: "12 B · Ready", fraction: 1, determinate: false, indeterminate: false, failed: false,
  };
  emit("gram:changed", makeSnap([], { attachments: [picture] }));
  detail.querySelector(".gchip-thumb")!.click();
  await flush();
  const shown = doc.body.querySelector("img.chat-reply-image-lightbox-img")!;
  expect(shown.src).toBe("full:/tmp/shot.png");
  doc.body.querySelector("dialog.chat-reply-image-lightbox")!.remove();
});

test("retrying a partially failed multi-attachment reply keeps replyTo after caption draftPosted clears", async () => {
  const target = makeMsg("m-docs", { from: "docs", name: "docs", text: "send both files", replyTarget: "docs" });
  const f1 = {
    path: "/tmp/one.txt", name: "one.txt", mime: "text/plain", isImage: false, size: 12,
    state: "uploaded", label: "12 B · Ready", fraction: 1, determinate: false, indeterminate: false, failed: false,
  };
  const f2 = {
    path: "/tmp/two.txt", name: "two.txt", mime: "text/plain", isImage: false, size: 18,
    state: "uploaded", label: "18 B · Ready", fraction: 1, determinate: false, indeterminate: false, failed: false,
  };
  const f1Sent = { ...f1, state: "sent", label: "Sent · 12 B" };
  const f2Failed = { ...f2, state: "failed", label: "Failed · tap send to retry", failed: true };

  emit("gram:changed", makeSnap([target], { gramReplySupported: true, draftPosted: 10, attachments: [f1, f2] }));
  emit("gram:menu", { id: "m-docs", item: "Reply" });

  const input = detail.querySelector(".gfield-input") as ReplyFakeElement;
  const banner = detail.querySelector(".greply-banner")!;
  expect(banner.hidden).toBe(false);

  input.value = "here are both";
  input.selectionStart = input.value.length;
  input.dispatchEvent(ev("input"));

  let attempt = 0;
  answers["Desk.GramPost"] = async () => {
    attempt++;
    if (attempt === 1) {
      // File 1 succeeds and increments draftPosted (clearing caption), while file 2 fails and remains staged.
      emit("gram:changed", makeSnap([target], { gramReplySupported: true, draftPosted: 11, sending: true, attachments: [f1Sent, f2] }));
      emit("gram:changed", makeSnap([target], { gramReplySupported: true, draftPosted: 11, sending: false, attachments: [f2Failed] }));
      throw new Error("Sent 1 of 2. Couldn't send. Try again.");
    }
    // Retry succeeds and clears remaining staged attachment.
    emit("gram:changed", makeSnap([target], { gramReplySupported: true, draftPosted: 12, sending: false, attachments: [] }));
  };

  // First send: caption posts on file 1, file 2 fails.
  input.dispatchEvent(ev("keydown", { key: "Enter", metaKey: true, ctrlKey: false, isComposing: false }));
  await flush();
  const postCalls1 = calls.filter((c) => c.method === "Desk.GramPost");
  expect(postCalls1).toHaveLength(1);
  expect(postCalls1[0]?.args.slice(0, 4)).toEqual(["here are both", [], ["/tmp/one.txt", "/tmp/two.txt"], "m-docs"]);
  expect(String(postCalls1[0]?.args[4] ?? "")).toMatch(/^r\d+$/);
  // Caption cleared, but reply banner MUST stay active for remaining failed attachment f2.
  expect(input.value).toBe("");
  expect(banner.hidden).toBe(false);

  // User taps Send again for the remaining failed file: replyTo MUST still be "m-docs" and same replyBatchId.
  const sendBtn = detail.querySelector(".composer-action.primary")!;
  sendBtn.dispatchEvent(ev("click"));
  await flush();
  const postCalls2 = calls.filter((c) => c.method === "Desk.GramPost");
  expect(postCalls2).toHaveLength(2);
  expect(postCalls2[1]?.args.slice(0, 4)).toEqual(["", [], ["/tmp/two.txt"], "m-docs"]);
  expect(postCalls2[1]?.args[4]).toBe(postCalls1[0]?.args[4]);
  // Once all staged attachments succeed, the reply banner clears.
  expect(banner.hidden).toBe(true);
});

test("removing the last failed attachment of a partially sent reply clears the retained reply banner", async () => {
  const target = makeMsg("m-docs2", { from: "docs", name: "docs", text: "send logs", replyTarget: "docs" });
  const f1 = {
    path: "/tmp/a.txt", name: "a.txt", mime: "text/plain", isImage: false, size: 10,
    state: "uploaded", label: "10 B · Ready", fraction: 1, determinate: false, indeterminate: false, failed: false,
  };
  const f2 = {
    path: "/tmp/b.txt", name: "b.txt", mime: "text/plain", isImage: false, size: 10,
    state: "uploaded", label: "10 B · Ready", fraction: 1, determinate: false, indeterminate: false, failed: false,
  };
  const f2Failed = { ...f2, state: "failed", label: "Failed · tap send to retry", failed: true };

  emit("gram:changed", makeSnap([target], { gramReplySupported: true, draftPosted: 20, attachments: [f1, f2] }));
  emit("gram:menu", { id: "m-docs2", item: "Reply" });
  const input = detail.querySelector(".gfield-input") as ReplyFakeElement;
  const banner = detail.querySelector(".greply-banner")!;
  input.value = "logs";
  input.selectionStart = 4;
  input.dispatchEvent(ev("input"));

  answers["Desk.GramPost"] = async () => {
    emit("gram:changed", makeSnap([target], { gramReplySupported: true, draftPosted: 21, sending: false, attachments: [f2Failed] }));
    throw new Error("Sent 1 of 2. Couldn't send. Try again.");
  };
  input.dispatchEvent(ev("keydown", { key: "Enter", metaKey: true, ctrlKey: false, isComposing: false }));
  await flush();
  expect(banner.hidden).toBe(false);

  // User discards f2 -> snapshot reports attachments: [] -> retained reply banner clears.
  emit("gram:changed", makeSnap([target], { gramReplySupported: true, draftPosted: 21, sending: false, attachments: [] }));
  expect(banner.hidden).toBe(true);
});

test("P1 #1: retrying a partially failed reply addressed to @build retains explicit recipient in banner and send", async () => {
  const target = makeMsg("m-docs-p1", { from: "docs", name: "docs", text: "send to build", replyTarget: "docs" });
  const f1 = {
    path: "/tmp/p1-one.txt", name: "p1-one.txt", mime: "text/plain", isImage: false, size: 12,
    state: "uploaded", label: "12 B · Ready", fraction: 1, determinate: false, indeterminate: false, failed: false,
  };
  const f2 = {
    path: "/tmp/p1-two.txt", name: "p1-two.txt", mime: "text/plain", isImage: false, size: 18,
    state: "uploaded", label: "18 B · Ready", fraction: 1, determinate: false, indeterminate: false, failed: false,
  };
  const f1Sent = { ...f1, state: "sent", label: "Sent · 12 B" };
  const f2Failed = { ...f2, state: "failed", label: "Failed · tap send to retry", failed: true };
  const agents = [
    { from: "docs", name: "docs", machine: "hetzner" },
    { from: "build", name: "build", machine: "hetzner" },
  ];

  emit("gram:changed", makeSnap([target], { gramReplySupported: true, agents, draftPosted: 30, attachments: [f1, f2] }));
  emit("gram:menu", { id: "m-docs-p1", item: "Reply" });

  const input = detail.querySelector(".gfield-input") as ReplyFakeElement;
  const banner = detail.querySelector(".greply-banner")!;
  input.value = "@build here are both";
  input.selectionStart = input.value.length;
  input.dispatchEvent(ev("input"));
  expect(banner.querySelector(".greply-banner-badge")?.textContent).toBe("→ build");

  let attempt = 0;
  answers["Desk.GramPost"] = async () => {
    attempt++;
    if (attempt === 1) {
      // File 1 succeeds (clearing caption @build), file 2 fails and remains staged.
      emit("gram:changed", makeSnap([target], { gramReplySupported: true, agents, draftPosted: 31, sending: true, attachments: [f1Sent, f2] }));
      emit("gram:changed", makeSnap([target], { gramReplySupported: true, agents, draftPosted: 31, sending: false, attachments: [f2Failed] }));
      throw new Error("Sent 1 of 2. Couldn't send. Try again.");
    }
    if (attempt === 2) {
      // Second attempt also fails before posting f2: retained @build must survive for attempt 3.
      throw new Error("Couldn't send. Try again.");
    }
    emit("gram:changed", makeSnap([target], { gramReplySupported: true, agents, draftPosted: 32, sending: false, attachments: [] }));
  };

  input.dispatchEvent(ev("keydown", { key: "Enter", metaKey: true, ctrlKey: false, isComposing: false }));
  await flush();
  // Caption cleared, but reply banner MUST still show → build!
  expect(input.value).toBe("");
  expect(banner.hidden).toBe(false);
  expect(banner.querySelector(".greply-banner-title")?.textContent).toBe("Replying to docs");
  expect(banner.querySelector(".greply-banner-badge")?.textContent).toBe("→ build");

  // Retry 1 (fails again): MUST pass to=["build"] and replyTo="m-docs-p1".
  detail.querySelector(".composer-action.primary")!.dispatchEvent(ev("click"));
  await flush();
  expect(banner.hidden).toBe(false);
  expect(banner.querySelector(".greply-banner-badge")?.textContent).toBe("→ build");

  // Retry 2 (succeeds): MUST still pass to=["build"] and replyTo="m-docs-p1", then clear banner.
  detail.querySelector(".composer-action.primary")!.dispatchEvent(ev("click"));
  await flush();
  const postCalls = calls.filter((c) => c.method === "Desk.GramPost");
  expect(postCalls.map((c) => c.args.slice(0, 4))).toEqual([
    ["here are both", ["build"], ["/tmp/p1-one.txt", "/tmp/p1-two.txt"], "m-docs-p1"],
    ["", ["build"], ["/tmp/p1-two.txt"], "m-docs-p1"],
    ["", ["build"], ["/tmp/p1-two.txt"], "m-docs-p1"],
  ]);
  expect(postCalls[1]?.args[4]).toBe(postCalls[0]?.args[4]);
  expect(postCalls[2]?.args[4]).toBe(postCalls[0]?.args[4]);
  expect(banner.hidden).toBe(true);
});

test("P1 #2 & #3: Cancel reply drops retained route on retry, and editing @recipient overrides retained route", async () => {
  const target = makeMsg("m-docs-p2", { from: "docs", name: "docs", text: "attach file", replyTarget: "docs" });
  const f1 = {
    path: "/tmp/p2-one.txt", name: "p2-one.txt", mime: "text/plain", isImage: false, size: 10,
    state: "uploaded", label: "10 B · Ready", fraction: 1, determinate: false, indeterminate: false, failed: false,
  };
  const f2 = {
    path: "/tmp/p2-two.txt", name: "p2-two.txt", mime: "text/plain", isImage: false, size: 10,
    state: "uploaded", label: "10 B · Ready", fraction: 1, determinate: false, indeterminate: false, failed: false,
  };
  const f1Failed = { ...f1, state: "failed", label: "Failed · tap send to retry", failed: true };
  const f2Failed = { ...f2, state: "failed", label: "Failed · tap send to retry", failed: true };
  const agents = [
    { from: "docs", name: "docs", machine: "hetzner" },
    { from: "build", name: "build", machine: "hetzner" },
  ];

  // P1 #2 single-file case: fails before posting -> Cancel reply -> sends with empty to & empty replyTo.
  emit("gram:changed", makeSnap([target], { gramReplySupported: true, agents, draftPosted: 40, attachments: [f1] }));
  emit("gram:menu", { id: "m-docs-p2", item: "Reply" });
  const banner = detail.querySelector(".greply-banner")!;
  const input = detail.querySelector(".gfield-input") as ReplyFakeElement;

  let failFirst = true;
  answers["Desk.GramPost"] = async () => {
    if (failFirst) {
      failFirst = false;
      emit("gram:changed", makeSnap([target], { gramReplySupported: true, agents, draftPosted: 40, attachments: [f1Failed] }));
      throw new Error("rejected");
    }
    emit("gram:changed", makeSnap([target], { gramReplySupported: true, agents, draftPosted: 41, attachments: [] }));
  };
  detail.querySelector(".composer-action.primary")!.dispatchEvent(ev("click"));
  await flush();
  banner.querySelector(".greply-banner-close")!.dispatchEvent(ev("click"));
  expect(banner.hidden).toBe(true);
  detail.querySelector(".composer-action.primary")!.dispatchEvent(ev("click"));
  await flush();
  const p2SinglePosts = calls.filter((c) => c.method === "Desk.GramPost");
  expect(p2SinglePosts.map((c) => c.args.slice(0, 4))).toEqual([
    ["", [], ["/tmp/p2-one.txt"], "m-docs-p2"],
    ["", [], ["/tmp/p2-one.txt"], ""],
  ]);
  expect(p2SinglePosts[1]?.args[4]).toBe("");

  // P1 #2 two-file partial failure with @build -> Cancel reply -> clears BOTH replyTo AND retained @build.
  calls = [];
  emit("gram:changed", makeSnap([target], { gramReplySupported: true, agents, draftPosted: 41, attachments: [f1, f2] }));
  emit("gram:menu", { id: "m-docs-p2", item: "Reply" });
  input.value = "@build cap";
  input.selectionStart = input.value.length;
  input.dispatchEvent(ev("input"));
  let partial = true;
  answers["Desk.GramPost"] = async () => {
    if (partial) {
      partial = false;
      emit("gram:changed", makeSnap([target], { gramReplySupported: true, agents, draftPosted: 42, attachments: [f2Failed] }));
      throw new Error("Sent 1 of 2.");
    }
    emit("gram:changed", makeSnap([target], { gramReplySupported: true, agents, draftPosted: 43, attachments: [] }));
  };
  detail.querySelector(".composer-action.primary")!.dispatchEvent(ev("click"));
  await flush();
  expect(banner.querySelector(".greply-banner-badge")?.textContent).toBe("→ build");
  banner.querySelector(".greply-banner-close")!.dispatchEvent(ev("click"));
  expect(banner.hidden).toBe(true);
  detail.querySelector(".composer-action.primary")!.dispatchEvent(ev("click"));
  await flush();
  const p2TwoPosts = calls.filter((c) => c.method === "Desk.GramPost");
  expect(p2TwoPosts.map((c) => c.args.slice(0, 4))).toEqual([
    ["cap", ["build"], ["/tmp/p2-one.txt", "/tmp/p2-two.txt"], "m-docs-p2"],
    ["", [], ["/tmp/p2-two.txt"], ""],
  ]);
  expect(p2TwoPosts[1]?.args[4]).toBe("");

  // P1 #3: implicit reply to docs fails on file 2 -> user addresses @build -> sends to=["build"], replyTo="m-docs-p2".
  calls = [];
  emit("gram:changed", makeSnap([target], { gramReplySupported: true, agents, draftPosted: 43, attachments: [f1, f2] }));
  emit("gram:menu", { id: "m-docs-p2", item: "Reply" });
  input.value = "for docs";
  input.selectionStart = input.value.length;
  input.dispatchEvent(ev("input"));
  partial = true;
  answers["Desk.GramPost"] = async () => {
    if (partial) {
      partial = false;
      emit("gram:changed", makeSnap([target], { gramReplySupported: true, agents, draftPosted: 44, attachments: [f2Failed] }));
      throw new Error("Sent 1 of 2.");
    }
    emit("gram:changed", makeSnap([target], { gramReplySupported: true, agents, draftPosted: 45, attachments: [] }));
  };
  detail.querySelector(".composer-action.primary")!.dispatchEvent(ev("click"));
  await flush();
  input.value = "@build";
  input.selectionStart = input.value.length;
  input.dispatchEvent(ev("input"));
  expect(banner.querySelector(".greply-banner-badge")?.textContent).toBe("→ build");
  detail.querySelector(".composer-action.primary")!.dispatchEvent(ev("click"));
  await flush();
  const p3Posts = calls.filter((c) => c.method === "Desk.GramPost");
  expect(p3Posts.map((c) => c.args.slice(0, 4))).toEqual([
    ["for docs", [], ["/tmp/p2-one.txt", "/tmp/p2-two.txt"], "m-docs-p2"],
    ["", ["build"], ["/tmp/p2-two.txt"], "m-docs-p2"],
  ]);
  expect(p3Posts[1]?.args[4]).toBe(p3Posts[0]?.args[4]);
});

test("P1 #4: last attachment acknowledgement does not strip reply banner from a newly typed follow-up draft", async () => {
  const target = makeMsg("m-docs-p4", { from: "docs", name: "docs", text: "send both", replyTarget: "docs" });
  const f1 = {
    path: "/tmp/p4-one.txt", name: "p4-one.txt", mime: "text/plain", isImage: false, size: 10,
    state: "uploaded", label: "10 B · Ready", fraction: 1, determinate: false, indeterminate: false, failed: false,
  };
  const f2 = {
    path: "/tmp/p4-two.txt", name: "p4-two.txt", mime: "text/plain", isImage: false, size: 10,
    state: "uploaded", label: "10 B · Ready", fraction: 1, determinate: false, indeterminate: false, failed: false,
  };
  const f1Sent = { ...f1, state: "sent", label: "Sent · 10 B" };
  const f2Sending = { ...f2, state: "sending", label: "Sending…", indeterminate: true };

  emit("gram:changed", makeSnap([target], { gramReplySupported: true, draftPosted: 50, attachments: [f1, f2] }));
  emit("gram:menu", { id: "m-docs-p4", item: "Reply" });

  const input = detail.querySelector(".gfield-input") as ReplyFakeElement;
  const banner = detail.querySelector(".greply-banner")!;
  input.value = "here are both";
  input.selectionStart = input.value.length;
  input.dispatchEvent(ev("input"));

  const finishFile2 = Promise.withResolvers<void>();
  answers["Desk.GramPost"] = async () => {
    // File 1 succeeds (clearing caption via draftPosted), while file 2 is still in flight.
    emit("gram:changed", makeSnap([target], { gramReplySupported: true, draftPosted: 51, sending: true, attachments: [f1Sent, f2Sending] }));
    await finishFile2.promise;
    // File 2 finishes and attachments empty.
    emit("gram:changed", makeSnap([target], { gramReplySupported: true, draftPosted: 51, sending: false, attachments: [] }));
  };

  input.dispatchEvent(ev("keydown", { key: "Enter", metaKey: true, ctrlKey: false, isComposing: false }));
  await flush();
  expect(input.value).toBe("");
  expect(banner.hidden).toBe(false);

  // While file 2 is still in flight, user types a follow-up draft under the still-visible Replying to docs banner.
  input.value = "follow-up note";
  input.selectionStart = input.value.length;
  input.dispatchEvent(ev("input"));

  // File 2 finishes and drains attachments, then Desk.GramPost resolves.
  finishFile2.resolve();
  await flush();

  // The newly typed draft AND its reply banner MUST both survive intact!
  expect(input.value).toBe("follow-up note");
  expect(banner.hidden).toBe(false);
  expect(banner.querySelector(".greply-banner-title")?.textContent).toBe("Replying to docs");

  // Sending the follow-up sends it as a reply to m-docs-p4, not to the shared queue.
  answers["Desk.GramPost"] = async () => {
    emit("gram:changed", makeSnap([target], { gramReplySupported: true, draftPosted: 52, sending: false, attachments: [] }));
  };
  input.dispatchEvent(ev("keydown", { key: "Enter", metaKey: true, ctrlKey: false, isComposing: false }));
  await flush();
  const postCalls = calls.filter((c) => c.method === "Desk.GramPost");
  expect(postCalls[1]?.args.slice(0, 4)).toEqual(["follow-up note", [], [], "m-docs-p4"]);
  expect(String(postCalls[1]?.args[4] ?? "")).toMatch(/^r\d+$/);
  expect(banner.hidden).toBe(true);
});

test("P1 #1 (1059 follow-up): guest and legacy-owner sends clear draft even when a sending snapshot with gramReplySupported=false arrives before draftPosted", async () => {
  // 1. Legacy owner (daemon without gram_reply): sending snapshot arrives before draftPosted.
  const legacyMsg = makeMsg("m-legacy", { from: "docs", name: "docs", text: "hello" });
  emit("gram:changed", makeSnap([legacyMsg], { gramReplySupported: false, draftPosted: 60 }));

  const input = detail.querySelector(".gfield-input") as ReplyFakeElement;
  input.value = "Publish the deploy note";
  input.selectionStart = input.value.length;
  input.dispatchEvent(ev("input"));

  const heldLegacy = Promise.withResolvers<void>();
  answers["Desk.GramPost"] = () => heldLegacy.promise;

  input.dispatchEvent(ev("keydown", { key: "Enter", metaKey: true, ctrlKey: false, isComposing: false }));
  await flush();
  // Ordinary sending snapshot with gramReplySupported=false arrives before draftPosted advances.
  emit("gram:changed", makeSnap([legacyMsg], { gramReplySupported: false, sending: true, draftPosted: 60 }));
  expect(input.value).toBe("Publish the deploy note");
  // Resolve GramPost BEFORE draftPosted settles (testing late event arrival too).
  heldLegacy.resolve();
  await flush();
  emit("gram:changed", makeSnap([legacyMsg], { gramReplySupported: false, sending: false, draftPosted: 61 }));
  expect(input.value).toBe("");

  // Pressing Send again must NOT repost a duplicate.
  input.dispatchEvent(ev("keydown", { key: "Enter", metaKey: true, ctrlKey: false, isComposing: false }));
  await flush();
  expect(calls.filter((c) => c.method === "Desk.GramPost")).toHaveLength(1);

  // 2. Guest mode: gramReplySupported is always false; ordinary sending snapshot before draftPosted must not strand draft.
  calls = [];
  const makeGuestSnap = (draftPosted: number, sending: boolean): GuestGramSnapshot => ({
    active: true,
    recipient: "g1",
    saved: [],
    grants: [
      {
        grant: { id: "g1", agent: "docs", owner: "owner", machine: "hetzner", terminal: "t1", gram: true, ready: true },
        gram: makeSnap([makeMsg("g1\u001fm1")], { gramReplySupported: false, draftPosted, sending }),
      },
    ],
  });
  const initialGuest = makeGuestSnap(70, false);
  answers["Desk.GuestGramState"] = () => initialGuest;
  gram.setGuestGram(true);
  emit("guest-gram:changed", initialGuest);
  await flush();

  input.value = "Publish the deploy note";
  input.selectionStart = input.value.length;
  input.dispatchEvent(ev("input"));

  const heldGuest = Promise.withResolvers<void>();
  answers["Desk.GramPost"] = () => heldGuest.promise;
  input.dispatchEvent(ev("keydown", { key: "Enter", metaKey: true, ctrlKey: false, isComposing: false }));
  await flush();

  emit("guest-gram:changed", makeGuestSnap(70, true));
  expect(input.value).toBe("Publish the deploy note");
  emit("guest-gram:changed", makeGuestSnap(71, false));
  heldGuest.resolve();
  await flush();
  expect(input.value).toBe("");

  // Pressing Send again must NOT repost a duplicate.
  input.dispatchEvent(ev("keydown", { key: "Enter", metaKey: true, ctrlKey: false, isComposing: false }));
  await flush();
  expect(calls.filter((c) => c.method === "Desk.GramPost")).toHaveLength(1);
});

test("P1 #2 (1059 follow-up): editing retry caption or typing space+backspace preserves retained @build recipient on failed attachment", async () => {
  const target = makeMsg("m-docs-cap", { from: "docs", name: "docs", text: "send logs to build", replyTarget: "docs" });
  const f1 = {
    path: "/tmp/cap-one.txt", name: "cap-one.txt", mime: "text/plain", isImage: false, size: 12,
    state: "uploaded", label: "12 B · Ready", fraction: 1, determinate: false, indeterminate: false, failed: false,
  };
  const f2 = {
    path: "/tmp/cap-two.txt", name: "cap-two.txt", mime: "text/plain", isImage: false, size: 18,
    state: "uploaded", label: "18 B · Ready", fraction: 1, determinate: false, indeterminate: false, failed: false,
  };
  const f1Sent = { ...f1, state: "sent", label: "Sent · 12 B" };
  const f2Failed = { ...f2, state: "failed", label: "Failed · tap send to retry", failed: true };
  const agents = [
    { from: "docs", name: "docs", machine: "hetzner" },
    { from: "build", name: "build", machine: "hetzner" },
  ];

  // Case A: Type a new caption ("Please check the second log too") after file 1 posts and file 2 fails.
  emit("gram:changed", makeSnap([target], { gramReplySupported: true, agents, draftPosted: 80, attachments: [f1, f2] }));
  emit("gram:menu", { id: "m-docs-cap", item: "Reply" });

  const input = detail.querySelector(".gfield-input") as ReplyFakeElement;
  const banner = detail.querySelector(".greply-banner")!;
  input.value = "@build first log";
  input.selectionStart = input.value.length;
  input.dispatchEvent(ev("input"));
  expect(banner.querySelector(".greply-banner-badge")?.textContent).toBe("→ build");

  let attempt = 0;
  answers["Desk.GramPost"] = async () => {
    attempt++;
    if (attempt === 1) {
      emit("gram:changed", makeSnap([target], { gramReplySupported: true, agents, draftPosted: 81, sending: true, attachments: [f1Sent, f2] }));
      emit("gram:changed", makeSnap([target], { gramReplySupported: true, agents, draftPosted: 81, sending: false, attachments: [f2Failed] }));
      throw new Error("Sent 1 of 2. Couldn't send. Try again.");
    }
    emit("gram:changed", makeSnap([target], { gramReplySupported: true, agents, draftPosted: 82, sending: false, attachments: [] }));
  };

  input.dispatchEvent(ev("keydown", { key: "Enter", metaKey: true, ctrlKey: false, isComposing: false }));
  await flush();
  expect(input.value).toBe("");
  expect(banner.querySelector(".greply-banner-badge")?.textContent).toBe("→ build");

  // User types a new caption without choosing a different @recipient.
  input.value = "Please check the second log too";
  input.selectionStart = input.value.length;
  input.dispatchEvent(ev("input"));
  expect(banner.querySelector(".greply-banner-badge")?.textContent).toBe("→ build");

  // Retry sends to=["build"] + replyTo="m-docs-cap" with the edited caption.
  detail.querySelector(".composer-action.primary")!.dispatchEvent(ev("click"));
  await flush();
  const capPosts1 = calls.filter((c) => c.method === "Desk.GramPost");
  expect(capPosts1.map((c) => c.args.slice(0, 4))).toEqual([
    ["first log", ["build"], ["/tmp/cap-one.txt", "/tmp/cap-two.txt"], "m-docs-cap"],
    ["Please check the second log too", ["build"], ["/tmp/cap-two.txt"], "m-docs-cap"],
  ]);
  expect(capPosts1[1]?.args[4]).toBe(capPosts1[0]?.args[4]);
  expect(input.value).toBe("");
  expect(banner.hidden).toBe(true);

  // Case B: Typing a space and deleting it (backspace) also keeps → build and sends to=["build"].
  calls = [];
  attempt = 0;
  emit("gram:changed", makeSnap([target], { gramReplySupported: true, agents, draftPosted: 82, attachments: [f1, f2] }));
  emit("gram:menu", { id: "m-docs-cap", item: "Reply" });
  input.value = "@build batch 2";
  input.selectionStart = input.value.length;
  input.dispatchEvent(ev("input"));

  answers["Desk.GramPost"] = async () => {
    attempt++;
    if (attempt === 1) {
      emit("gram:changed", makeSnap([target], { gramReplySupported: true, agents, draftPosted: 83, sending: false, attachments: [f2Failed] }));
      throw new Error("Sent 1 of 2. Couldn't send. Try again.");
    }
    emit("gram:changed", makeSnap([target], { gramReplySupported: true, agents, draftPosted: 84, sending: false, attachments: [] }));
  };
  input.dispatchEvent(ev("keydown", { key: "Enter", metaKey: true, ctrlKey: false, isComposing: false }));
  await flush();

  input.value = " ";
  input.selectionStart = 1;
  input.dispatchEvent(ev("input"));
  input.value = "";
  input.selectionStart = 0;
  input.dispatchEvent(ev("input"));
  expect(banner.querySelector(".greply-banner-badge")?.textContent).toBe("→ build");

  detail.querySelector(".composer-action.primary")!.dispatchEvent(ev("click"));
  await flush();
  const capPosts2 = calls.filter((c) => c.method === "Desk.GramPost");
  expect(capPosts2.map((c) => c.args.slice(0, 4))).toEqual([
    ["batch 2", ["build"], ["/tmp/cap-one.txt", "/tmp/cap-two.txt"], "m-docs-cap"],
    ["", ["build"], ["/tmp/cap-two.txt"], "m-docs-cap"],
  ]);
  expect(capPosts2[1]?.args[4]).toBe(capPosts2[0]?.args[4]);
  expect(banner.hidden).toBe(true);
});

test("single-state carried pickedAgent stays visible across replacement attachment and clears when all attachments drain with empty draft", async () => {
  const target = makeMsg("m-docs-paths", { from: "docs", name: "docs", text: "need logs", replyTarget: "docs" });
  const f1 = {
    path: "/tmp/id-one.txt", name: "id-one.txt", mime: "text/plain", isImage: false, size: 10,
    state: "uploaded", label: "10 B · Ready", fraction: 1, determinate: false, indeterminate: false, failed: false,
  };
  const f2 = {
    path: "/tmp/id-two.txt", name: "id-two.txt", mime: "text/plain", isImage: false, size: 10,
    state: "uploaded", label: "10 B · Ready", fraction: 1, determinate: false, indeterminate: false, failed: false,
  };
  const f3 = {
    path: "/tmp/id-three.txt", name: "id-three.txt", mime: "text/plain", isImage: false, size: 10,
    state: "uploaded", label: "10 B · Ready", fraction: 1, determinate: false, indeterminate: false, failed: false,
  };
  const f2Failed = { ...f2, state: "failed", label: "Failed · tap send to retry", failed: true };
  const agents = [
    { from: "docs", name: "docs", machine: "hetzner" },
    { from: "build", name: "build", machine: "hetzner" },
  ];

  emit("gram:changed", makeSnap([target], { gramReplySupported: true, agents, draftPosted: 90, attachments: [f1, f2] }));
  emit("gram:menu", { id: "m-docs-paths", item: "Reply" });
  const input = detail.querySelector(".gfield-input") as ReplyFakeElement;
  const banner = detail.querySelector(".greply-banner")!;
  input.value = "@build first";
  input.selectionStart = input.value.length;
  input.dispatchEvent(ev("input"));

  answers["Desk.GramPost"] = async () => {
    emit("gram:changed", makeSnap([target], { gramReplySupported: true, agents, draftPosted: 91, sending: false, attachments: [f2Failed] }));
    throw new Error("Sent 1 of 2.");
  };
  input.dispatchEvent(ev("keydown", { key: "Enter", metaKey: true, ctrlKey: false, isComposing: false }));
  await flush();
  expect(banner.querySelector(".greply-banner-badge")?.textContent).toBe("→ build");

  // Replacing f2 with f3 keeps the single visible destination (→ build) consistent across banner and send.
  emit("gram:changed", makeSnap([target], { gramReplySupported: true, agents, draftPosted: 91, sending: false, attachments: [f3] }));
  expect(banner.hidden).toBe(false);
  expect(banner.querySelector(".greply-banner-title")?.textContent).toBe("Replying to docs");
  expect(banner.querySelector(".greply-banner-badge")?.textContent).toBe("→ build");

  // Draining all attachments while draft is empty clears both reply banner and carried pickedAgent.
  emit("gram:changed", makeSnap([target], { gramReplySupported: true, agents, draftPosted: 91, sending: false, attachments: [] }));
  expect(banner.hidden).toBe(true);
});

test("P1 #1 (1061 follow-up): follow-up drafted under build badge keeps build destination when the last file finishes", async () => {
  const target = makeMsg("m-docs-followup", { from: "docs", name: "docs", text: "send deploy logs", replyTarget: "docs" });
  const f1 = {
    path: "/tmp/fu-one.txt", name: "fu-one.txt", mime: "text/plain", isImage: false, size: 12,
    state: "uploaded", label: "12 B · Ready", fraction: 1, determinate: false, indeterminate: false, failed: false,
  };
  const f2 = {
    path: "/tmp/fu-two.txt", name: "fu-two.txt", mime: "text/plain", isImage: false, size: 18,
    state: "uploaded", label: "18 B · Ready", fraction: 1, determinate: false, indeterminate: false, failed: false,
  };
  const f1Sent = { ...f1, state: "sent", label: "Sent · 12 B" };
  const f2Sending = { ...f2, state: "sending", label: "Sending…", indeterminate: true };
  const agents = [
    { from: "docs", name: "docs", machine: "hetzner" },
    { from: "build", name: "build", machine: "hetzner" },
  ];

  emit("gram:changed", makeSnap([target], { gramReplySupported: true, agents, draftPosted: 100, attachments: [f1, f2] }));
  emit("gram:menu", { id: "m-docs-followup", item: "Reply" });

  const input = detail.querySelector(".gfield-input") as ReplyFakeElement;
  const banner = detail.querySelector(".greply-banner")!;
  input.value = "@build deploy logs";
  input.selectionStart = input.value.length;
  input.dispatchEvent(ev("input"));
  expect(banner.querySelector(".greply-banner-badge")?.textContent).toBe("→ build");

  const finishFile2 = Promise.withResolvers<void>();
  answers["Desk.GramPost"] = async () => {
    emit("gram:changed", makeSnap([target], { gramReplySupported: true, agents, draftPosted: 101, sending: true, attachments: [f1Sent, f2Sending] }));
    await finishFile2.promise;
    emit("gram:changed", makeSnap([target], { gramReplySupported: true, agents, draftPosted: 101, sending: false, attachments: [] }));
  };

  // Send 2 files addressed to @build replying to docs.
  input.dispatchEvent(ev("keydown", { key: "Enter", metaKey: true, ctrlKey: false, isComposing: false }));
  await flush();
  expect(input.value).toBe("");
  expect(banner.hidden).toBe(false);
  expect(banner.querySelector(".greply-banner-badge")?.textContent).toBe("→ build");

  // While file 2 is still sending, type a follow-up under the visible → build badge.
  input.value = "Please verify the deployment";
  input.selectionStart = input.value.length;
  input.dispatchEvent(ev("input"));
  expect(banner.querySelector(".greply-banner-badge")?.textContent).toBe("→ build");

  // Let file 2 finish: banner AND destination MUST stay → build, never silently switch to docs!
  finishFile2.resolve();
  await flush();
  expect(input.value).toBe("Please verify the deployment");
  expect(banner.hidden).toBe(false);
  expect(banner.querySelector(".greply-banner-title")?.textContent).toBe("Replying to docs");
  expect(banner.querySelector(".greply-banner-badge")?.textContent).toBe("→ build");

  // Write to sheet MUST also show build checked (not docs or Shared queue) after file 2 finishes.
  detail.querySelector(".gidentity")!.dispatchEvent(ev("click"));
  await flush();
  const sheet = doc.body.querySelector(".gsheet")!;
  const rows = sheet.querySelectorAll(".gsheet-row");
  const findRow = (title: string) => rows.find((r) => r.querySelector(".gsheet-row-title")?.textContent === title)!;
  expect(findRow("build").getAttribute("aria-current")).toBe("true");
  expect(findRow("docs").getAttribute("aria-current")).toBeNull();
  expect(findRow("Shared queue").getAttribute("aria-current")).toBeNull();
  (sheet as unknown as { close: () => void }).close();
  await flush();

  // Send follow-up without changing address -> MUST go to ["build"], not docs.
  answers["Desk.GramPost"] = async () => {
    emit("gram:changed", makeSnap([target], { gramReplySupported: true, agents, draftPosted: 102, sending: false, attachments: [] }));
  };
  input.dispatchEvent(ev("keydown", { key: "Enter", metaKey: true, ctrlKey: false, isComposing: false }));
  await flush();
  const fuPosts = calls.filter((c) => c.method === "Desk.GramPost");
  expect(fuPosts.map((c) => c.args.slice(0, 4))).toEqual([
    ["deploy logs", ["build"], ["/tmp/fu-one.txt", "/tmp/fu-two.txt"], "m-docs-followup"],
    ["Please verify the deployment", ["build"], [], "m-docs-followup"],
  ]);
  expect(fuPosts[1]?.args[4]).toBe(fuPosts[0]?.args[4]);
  expect(input.value).toBe("");
  expect(banner.hidden).toBe(true);

  // Reverse settlement order (Desk.GramPost resolves BEFORE final attachments:[] snapshot arrives)
  // AND explicit @ops override while file 2 is sending does NOT resurrect @build when @ops is removed.
  calls = [];
  const agents3 = [...agents, { from: "ops", name: "ops", machine: "hetzner" }];
  emit("gram:changed", makeSnap([target], { gramReplySupported: true, agents: agents3, draftPosted: 102, attachments: [f1, f2] }));
  emit("gram:menu", { id: "m-docs-followup", item: "Reply" });
  input.value = "@build second batch";
  input.selectionStart = input.value.length;
  input.dispatchEvent(ev("input"));
  answers["Desk.GramPost"] = async () => {
    emit("gram:changed", makeSnap([target], { gramReplySupported: true, agents: agents3, draftPosted: 103, sending: true, attachments: [f1Sent, f2Sending] }));
    // Resolve GramPost BEFORE final attachments:[] arrives.
  };
  input.dispatchEvent(ev("keydown", { key: "Enter", metaKey: true, ctrlKey: false, isComposing: false }));
  await flush();
  input.value = "@ops check this";
  input.selectionStart = input.value.length;
  input.dispatchEvent(ev("input"));
  expect(banner.querySelector(".greply-banner-badge")?.textContent).toBe("→ ops");
  // Final attachments:[] arrives after GramPost resolved.
  emit("gram:changed", makeSnap([target], { gramReplySupported: true, agents: agents3, draftPosted: 103, sending: false, attachments: [] }));
  expect(banner.querySelector(".greply-banner-badge")?.textContent).toBe("→ ops");
  // Removing @ops falls back to implicit docs, NOT stale @build.
  input.value = "check this";
  input.selectionStart = input.value.length;
  input.dispatchEvent(ev("input"));
  expect(banner.querySelector(".greply-banner-badge")).toBeNull();
});

test("P1 #2 (1061 follow-up): guest All agents clears sent draft while a second share is still loading its first list", async () => {
  const makeMultiShareGuest = (g1DraftPosted: number, g1Sending: boolean, g2Ready = false, g2DraftPosted = 0): GuestGramSnapshot => ({
    active: true,
    recipient: "g1",
    saved: [],
    grants: [
      {
        grant: { id: "g1", agent: "docs", owner: "owner", machine: "hetzner", terminal: "t1", gram: true, ready: true },
        gram: makeSnap([makeMsg("g1\u001fm1")], { gramReplySupported: false, draftPosted: g1DraftPosted, sending: g1Sending }),
      },
      {
        // Second share still loading its first agent list -> merge.pending === true -> merged phase="loading", messages=[]
        grant: { id: "g2", agent: "ops", owner: "owner", machine: "studio", terminal: "t2", gram: g2Ready, ready: g2Ready },
        gram: makeSnap([], { phase: g2Ready ? "loaded" : "loading", gramReplySupported: false, draftPosted: g2DraftPosted, sending: false }),
      },
    ],
  });

  const initial = makeMultiShareGuest(110, false, false, 5);
  answers["Desk.GuestGramState"] = () => initial;
  gram.setGuestGram(true);
  gram.selectGuestGram(null);
  emit("guest-gram:changed", initial);
  await flush();

  const input = detail.querySelector(".gfield-input") as ReplyFakeElement;
  input.value = "Publish the deploy note";
  input.selectionStart = input.value.length;
  input.dispatchEvent(ev("input"));

  const held = Promise.withResolvers<void>();
  answers["Desk.GramPost"] = () => held.promise;
  input.dispatchEvent(ev("keydown", { key: "Enter", metaKey: true, ctrlKey: false, isComposing: false }));
  await flush();

  // Sending snapshot arrives while g2 is still loading AND g2's counter resets (reconnect on another share).
  emit("guest-gram:changed", makeMultiShareGuest(110, true, false, 0));
  expect(input.value).toBe("Publish the deploy note");

  // Acknowledgement snapshot arrives before g2 finishes loading.
  emit("guest-gram:changed", makeMultiShareGuest(111, false, false, 0));
  held.resolve();
  await flush();
  expect(input.value).toBe("");

  // Pressing Send again must NOT repost the already-sent text.
  input.dispatchEvent(ev("keydown", { key: "Enter", metaKey: true, ctrlKey: false, isComposing: false }));
  await flush();
  expect(calls.filter((c) => c.method === "Desk.GramPost")).toHaveLength(1);
});

test("P1 #3 (1061 follow-up): Write to sheet shows effective reply destination and choosing Shared queue detaches reply on failed attachment", async () => {
  const target = makeMsg("m-docs-queue", { from: "docs", name: "docs", text: "send logs", replyTarget: "docs" });
  const f1 = {
    path: "/tmp/q-one.txt", name: "q-one.txt", mime: "text/plain", isImage: false, size: 12,
    state: "uploaded", label: "12 B · Ready", fraction: 1, determinate: false, indeterminate: false, failed: false,
  };
  const f2 = {
    path: "/tmp/q-two.txt", name: "q-two.txt", mime: "text/plain", isImage: false, size: 18,
    state: "uploaded", label: "18 B · Ready", fraction: 1, determinate: false, indeterminate: false, failed: false,
  };
  const f1Sent = { ...f1, state: "sent", label: "Sent · 12 B" };
  const f2Failed = { ...f2, state: "failed", label: "Failed · tap send to retry", failed: true };
  const agents = [
    { from: "docs", name: "docs", machine: "hetzner" },
    { from: "build", name: "build", machine: "hetzner" },
  ];

  emit("gram:changed", makeSnap([target], { gramReplySupported: true, agents, draftPosted: 120, attachments: [f1, f2] }));
  emit("gram:menu", { id: "m-docs-queue", item: "Reply" });

  const input = detail.querySelector(".gfield-input") as ReplyFakeElement;
  const banner = detail.querySelector(".greply-banner")!;
  input.value = "@build batch";
  input.selectionStart = input.value.length;
  input.dispatchEvent(ev("input"));

  let attempt = 0;
  answers["Desk.GramPost"] = async () => {
    attempt++;
    if (attempt === 1) {
      emit("gram:changed", makeSnap([target], { gramReplySupported: true, agents, draftPosted: 121, sending: true, attachments: [f1Sent, f2] }));
      emit("gram:changed", makeSnap([target], { gramReplySupported: true, agents, draftPosted: 121, sending: false, attachments: [f2Failed] }));
      throw new Error("Sent 1 of 2.");
    }
    emit("gram:changed", makeSnap([target], { gramReplySupported: true, agents, draftPosted: 122, sending: false, attachments: [] }));
  };

  input.dispatchEvent(ev("keydown", { key: "Enter", metaKey: true, ctrlKey: false, isComposing: false }));
  await flush();
  expect(banner.hidden).toBe(false);
  expect(banner.querySelector(".greply-banner-badge")?.textContent).toBe("→ build");

  // Open Gram → Write to sheet: `build` must be checked, NOT `Shared queue`.
  detail.querySelector(".gidentity")!.dispatchEvent(ev("click"));
  await flush();
  const sheet = doc.body.querySelector(".gsheet")!;
  const sheetRows = sheet.querySelectorAll(".gsheet-row");
  const rowByTitle = (title: string) =>
    sheetRows.find((r) => r.querySelector(".gsheet-row-title")?.textContent === title);
  const buildRow = rowByTitle("build")!;
  const docsRow = rowByTitle("docs")!;
  const queueRow = rowByTitle("Shared queue")!;
  expect(buildRow.getAttribute("aria-current")).toBe("true");
  expect(docsRow.getAttribute("aria-current")).toBeNull();
  expect(queueRow.getAttribute("aria-current")).toBeNull();

  // Choose Shared queue -> MUST detach replyTarget without calling any separate GramDetachReply RPC!
  queueRow.dispatchEvent(ev("click"));
  await flush();
  expect(banner.hidden).toBe(true);
  expect(calls.some((c) => c.method === "Desk.GramDetachReply")).toBe(false);

  // Send remaining failed attachment -> empty to, empty replyTo, AND empty replyBatchId!
  detail.querySelector(".composer-action.primary")!.dispatchEvent(ev("click"));
  await flush();
  const qPosts = calls.filter((c) => c.method === "Desk.GramPost");
  expect(qPosts.map((c) => c.args.slice(0, 4))).toEqual([
    ["batch", ["build"], ["/tmp/q-one.txt", "/tmp/q-two.txt"], "m-docs-queue"],
    ["", [], ["/tmp/q-two.txt"], ""],
  ]);
  expect(String(qPosts[0]?.args[4] ?? "")).toMatch(/^r\d+$/);
  expect(qPosts[1]?.args[4]).toBe("");
});

test("P1 #1 (1065 redesign): total send failure followed by deleting @build drops badge and retries to docs", async () => {
  const target = makeMsg("m-docs-fail", { from: "docs", name: "docs", text: "send log", replyTarget: "docs" });
  const f1 = {
    path: "/tmp/fail-one.txt", name: "fail-one.txt", mime: "text/plain", isImage: false, size: 12,
    state: "uploaded", label: "12 B · Ready", fraction: 1, determinate: false, indeterminate: false, failed: false,
  };
  const f1Failed = { ...f1, state: "failed", label: "Failed · tap send to retry", failed: true };
  const agents = [
    { from: "docs", name: "docs", machine: "hetzner" },
    { from: "build", name: "build", machine: "hetzner" },
  ];

  // Case A: manually typed @build + 1 file fails completely (draftPosted never increments).
  emit("gram:changed", makeSnap([target], { gramReplySupported: true, agents, draftPosted: 130, attachments: [f1] }));
  emit("gram:menu", { id: "m-docs-fail", item: "Reply" });
  const input = detail.querySelector(".gfield-input") as ReplyFakeElement;
  const banner = detail.querySelector(".greply-banner")!;
  input.value = "@build deploy log";
  input.selectionStart = input.value.length;
  input.dispatchEvent(ev("input"));
  expect(banner.querySelector(".greply-banner-badge")?.textContent).toBe("→ build");

  let attempt = 0;
  answers["Desk.GramPost"] = async () => {
    attempt++;
    if (attempt === 1) {
      emit("gram:changed", makeSnap([target], { gramReplySupported: true, agents, draftPosted: 130, sending: false, attachments: [f1Failed] }));
      throw new Error("Couldn't send. Try again.");
    }
    emit("gram:changed", makeSnap([target], { gramReplySupported: true, agents, draftPosted: 131, sending: false, attachments: [] }));
  };

  input.dispatchEvent(ev("keydown", { key: "Enter", metaKey: true, ctrlKey: false, isComposing: false }));
  await flush();
  expect(input.value).toBe("@build deploy log");

  // Delete @build from textarea -> badge MUST disappear immediately and retry MUST go to docs (to=[]).
  input.value = "deploy log";
  input.selectionStart = input.value.length;
  input.dispatchEvent(ev("input"));
  expect(banner.querySelector(".greply-banner-badge")).toBeNull();

  detail.querySelector(".composer-action.primary")!.dispatchEvent(ev("click"));
  await flush();
  const postCallsA = calls.filter((c) => c.method === "Desk.GramPost");
  expect(postCallsA.map((c) => c.args.slice(0, 4))).toEqual([
    ["deploy log", ["build"], ["/tmp/fail-one.txt"], "m-docs-fail"],
    ["deploy log", [], ["/tmp/fail-one.txt"], "m-docs-fail"],
  ]);

  // Case B: @build picked from Write to sheet + 1 file fails completely -> delete @build -> retry goes to docs.
  calls = [];
  attempt = 0;
  emit("gram:changed", makeSnap([target], { gramReplySupported: true, agents, draftPosted: 131, attachments: [f1] }));
  emit("gram:menu", { id: "m-docs-fail", item: "Reply" });
  detail.querySelector(".gidentity")!.dispatchEvent(ev("click"));
  await flush();
  const sheet = doc.body.querySelector(".gsheet")!;
  const buildRow = sheet.querySelectorAll(".gsheet-row").find((r) => r.querySelector(".gsheet-row-title")?.textContent === "build")!;
  buildRow.dispatchEvent(ev("click"));
  await flush();
  input.value = "@build picked log";
  input.selectionStart = input.value.length;
  input.dispatchEvent(ev("input"));
  expect(banner.querySelector(".greply-banner-badge")?.textContent).toBe("→ build");

  input.dispatchEvent(ev("keydown", { key: "Enter", metaKey: true, ctrlKey: false, isComposing: false }));
  await flush();
  input.value = "picked log";
  input.selectionStart = input.value.length;
  input.dispatchEvent(ev("input"));
  expect(banner.querySelector(".greply-banner-badge")).toBeNull();

  detail.querySelector(".composer-action.primary")!.dispatchEvent(ev("click"));
  await flush();
  const postCallsB = calls.filter((c) => c.method === "Desk.GramPost");
  expect(postCallsB.map((c) => c.args.slice(0, 4))).toEqual([
    ["picked log", ["build"], ["/tmp/fail-one.txt"], "m-docs-fail"],
    ["picked log", [], ["/tmp/fail-one.txt"], "m-docs-fail"],
  ]);
});

test("P1 #2 (1065 redesign): early edit before first ack keeps docs destination through partial failure, file removal, and send", async () => {
  const target = makeMsg("m-docs-early", { from: "docs", name: "docs", text: "send logs", replyTarget: "docs" });
  const f1 = {
    path: "/tmp/early-one.txt", name: "early-one.txt", mime: "text/plain", isImage: false, size: 12,
    state: "uploaded", label: "12 B · Ready", fraction: 1, determinate: false, indeterminate: false, failed: false,
  };
  const f2 = {
    path: "/tmp/early-two.txt", name: "early-two.txt", mime: "text/plain", isImage: false, size: 18,
    state: "uploaded", label: "18 B · Ready", fraction: 1, determinate: false, indeterminate: false, failed: false,
  };
  const f1Sent = { ...f1, state: "sent", label: "Sent · 12 B" };
  const f2Failed = { ...f2, state: "failed", label: "Failed · tap send to retry", failed: true };
  const agents = [
    { from: "docs", name: "docs", machine: "hetzner" },
    { from: "build", name: "build", machine: "hetzner" },
  ];

  emit("gram:changed", makeSnap([target], { gramReplySupported: true, agents, draftPosted: 140, attachments: [f1, f2] }));
  emit("gram:menu", { id: "m-docs-early", item: "Reply" });
  const input = detail.querySelector(".gfield-input") as ReplyFakeElement;
  const banner = detail.querySelector(".greply-banner")!;
  input.value = "@build deploy logs";
  input.selectionStart = input.value.length;
  input.dispatchEvent(ev("input"));
  expect(banner.querySelector(".greply-banner-badge")?.textContent).toBe("→ build");

  const firstAckGate = Promise.withResolvers<void>();
  answers["Desk.GramPost"] = async () => {
    await firstAckGate.promise;
    emit("gram:changed", makeSnap([target], { gramReplySupported: true, agents, draftPosted: 141, sending: true, attachments: [f1Sent, f2] }));
    emit("gram:changed", makeSnap([target], { gramReplySupported: true, agents, draftPosted: 141, sending: false, attachments: [f2Failed] }));
    throw new Error("Sent 1 of 2. Couldn't send. Try again.");
  };

  input.dispatchEvent(ev("keydown", { key: "Enter", metaKey: true, ctrlKey: false, isComposing: false }));
  await flush();

  // Before file 1's draftPosted ack arrives, user replaces textarea with a plain follow-up for docs.
  input.value = "Please verify";
  input.selectionStart = input.value.length;
  input.dispatchEvent(ev("input"));
  expect(banner.hidden).toBe(false);
  expect(banner.querySelector(".greply-banner-badge")).toBeNull();

  // File 1 posts (draftPosted increments) and file 2 fails: draft MUST stay "Please verify" and badge MUST stay null (docs).
  firstAckGate.resolve();
  await flush();
  expect(input.value).toBe("Please verify");
  expect(banner.hidden).toBe(false);
  expect(banner.querySelector(".greply-banner-badge")).toBeNull();

  // User removes failed file 2: banner MUST stay on docs (no → build) and Write to MUST check docs.
  emit("gram:changed", makeSnap([target], { gramReplySupported: true, agents, draftPosted: 141, sending: false, attachments: [] }));
  expect(input.value).toBe("Please verify");
  expect(banner.hidden).toBe(false);
  expect(banner.querySelector(".greply-banner-badge")).toBeNull();

  // Send follow-up -> MUST go to docs (to=[]), NOT build.
  answers["Desk.GramPost"] = async () => {
    emit("gram:changed", makeSnap([target], { gramReplySupported: true, agents, draftPosted: 142, sending: false, attachments: [] }));
  };
  input.dispatchEvent(ev("keydown", { key: "Enter", metaKey: true, ctrlKey: false, isComposing: false }));
  await flush();
  const postCalls = calls.filter((c) => c.method === "Desk.GramPost");
  expect(postCalls.map((c) => c.args.slice(0, 4))).toEqual([
    ["deploy logs", ["build"], ["/tmp/early-one.txt", "/tmp/early-two.txt"], "m-docs-early"],
    ["Please verify", [], [], "m-docs-early"],
  ]);
});

test("P1 #3 (1065 redesign): guest All agents selects eligible posting grant while first share loads and disables send when none ready", async () => {
  const makeFirstLoadingGuest = (g2DraftPosted: number, g2Sending: boolean, g2Ready = true): GuestGramSnapshot => ({
    active: true,
    recipient: "g2",
    saved: [],
    grants: [
      {
        // First listed share is still loading its first agent list -> not yet Gram-eligible.
        grant: { id: "g1", agent: "docs", owner: "owner", machine: "hetzner", terminal: "t1", gram: false, ready: false },
        gram: makeSnap([], { phase: "loading", gramReplySupported: false, draftPosted: 0, sending: false }),
      },
      {
        // Second listed share is connected and was previously posted to (backend recipient="g2").
        grant: { id: "g2", agent: "ops", owner: "owner", machine: "studio", terminal: "t2", gram: g2Ready, ready: g2Ready },
        gram: makeSnap(g2Ready ? [makeMsg("g2\u001fm1")] : [], {
          phase: g2Ready ? "loaded" : "loading",
          gramReplySupported: false,
          draftPosted: g2DraftPosted,
          sending: g2Sending,
        }),
      },
    ],
  });

  // Subcase A: g1 loading, g2 ready -> All agents binds to eligible g2, clears draft on g2's ack, no duplicate post.
  const initial = makeFirstLoadingGuest(150, false, true);
  answers["Desk.GuestGramState"] = () => initial;
  gram.setGuestGram(true);
  gram.selectGuestGram(null);
  emit("guest-gram:changed", initial);
  await flush();

  const chip = detail.querySelector(".gto-chip")!;
  expect(textOf(chip)).toContain("ops");

  const input = detail.querySelector(".gfield-input") as ReplyFakeElement;
  input.value = "Publish the deploy note";
  input.selectionStart = input.value.length;
  input.dispatchEvent(ev("input"));

  const sendBtn = detail.querySelector(".composer-action.primary") as ReplyFakeElement;
  expect(sendBtn.disabled).toBe(false);

  const held = Promise.withResolvers<void>();
  answers["Desk.GramPost"] = () => held.promise;
  input.dispatchEvent(ev("keydown", { key: "Enter", metaKey: true, ctrlKey: false, isComposing: false }));
  await flush();

  emit("guest-gram:changed", makeFirstLoadingGuest(150, true, true));
  emit("guest-gram:changed", makeFirstLoadingGuest(151, false, true));
  held.resolve();
  await flush();
  expect(input.value).toBe("");

  // Pressing Send again must NOT repost a duplicate.
  input.dispatchEvent(ev("keydown", { key: "Enter", metaKey: true, ctrlKey: false, isComposing: false }));
  await flush();
  expect(calls.filter((c) => c.method === "Desk.GramPost")).toHaveLength(1);

  // Subcase B: NO guest share is ready yet (even with stale backend recipient="g2") -> Send & Attach disabled, send() refuses.
  calls = [];
  const noneReady = makeFirstLoadingGuest(151, false, false);
  emit("guest-gram:changed", noneReady);
  await flush();
  input.value = "Should not post without eligible recipient";
  input.selectionStart = input.value.length;
  input.dispatchEvent(ev("input"));
  const disabledSend = detail.querySelector(".composer-action.primary") as ReplyFakeElement;
  const disabledAttach = detail.querySelector(".composer-action.attach") as ReplyFakeElement;
  expect(disabledSend.disabled).toBe(true);
  expect(disabledAttach.disabled).toBe(true);

  input.dispatchEvent(ev("keydown", { key: "Enter", metaKey: true, ctrlKey: false, isComposing: false }));
  await flush();
  expect(calls.filter((c) => c.method === "Desk.GramPost")).toHaveLength(0);
});

test("P3 #1 (1065 redesign): cancel reply and immediate re-reply advances synchronous replyBatchId on Desk.GramPost without GramDetachReply", async () => {
  const target = makeMsg("m-docs-sync", { from: "docs", name: "docs", text: "send logs", replyTarget: "docs" });
  const f1 = {
    path: "/tmp/sync-one.txt", name: "sync-one.txt", mime: "text/plain", isImage: false, size: 10,
    state: "uploaded", label: "10 B · Ready", fraction: 1, determinate: false, indeterminate: false, failed: false,
  };
  const f2 = {
    path: "/tmp/sync-two.txt", name: "sync-two.txt", mime: "text/plain", isImage: false, size: 10,
    state: "uploaded", label: "10 B · Ready", fraction: 1, determinate: false, indeterminate: false, failed: false,
  };
  const f2Failed = { ...f2, state: "failed", label: "Failed · tap send to retry", failed: true };

  emit("gram:changed", makeSnap([target], { gramReplySupported: true, draftPosted: 160, attachments: [f1, f2] }));
  emit("gram:menu", { id: "m-docs-sync", item: "Reply" });
  const input = detail.querySelector(".gfield-input") as ReplyFakeElement;
  const banner = detail.querySelector(".greply-banner")!;
  input.value = "first batch";
  input.selectionStart = input.value.length;
  input.dispatchEvent(ev("input"));

  let attempt = 0;
  answers["Desk.GramPost"] = async () => {
    attempt++;
    if (attempt === 1) {
      emit("gram:changed", makeSnap([target], { gramReplySupported: true, draftPosted: 161, sending: false, attachments: [f2Failed] }));
      throw new Error("Sent 1 of 2.");
    }
    emit("gram:changed", makeSnap([target], { gramReplySupported: true, draftPosted: 162, sending: false, attachments: [] }));
  };

  input.dispatchEvent(ev("keydown", { key: "Enter", metaKey: true, ctrlKey: false, isComposing: false }));
  await flush();

  // Cancel reply and immediately start a brand-new reply to the SAME message, then send remaining f2.
  banner.querySelector(".greply-banner-close")!.dispatchEvent(ev("click"));
  emit("gram:menu", { id: "m-docs-sync", item: "Reply" });
  input.value = "fresh reply";
  input.selectionStart = input.value.length;
  input.dispatchEvent(ev("input"));
  input.dispatchEvent(ev("keydown", { key: "Enter", metaKey: true, ctrlKey: false, isComposing: false }));
  await flush();

  expect(calls.some((c) => c.method === "Desk.GramDetachReply")).toBe(false);
  const postCalls = calls.filter((c) => c.method === "Desk.GramPost");
  expect(postCalls).toHaveLength(2);
  const batch1 = String(postCalls[0]?.args[4] ?? "");
  const batch2 = String(postCalls[1]?.args[4] ?? "");
  expect(batch1).toMatch(/^r\d+$/);
  expect(batch2).toMatch(/^r\d+$/);
  expect(batch2).not.toBe(batch1);
});

test("P1 (1067 follow-up): guest All agents keeps established ops recipient across transient gram.list timeout on refresh", async () => {
  const makeGrant = (id: string, phase: "loaded" | "unavailable" | "loading", draftPosted = 0) => ({
    grant: { id, agent: id, owner: id === "ops" ? "Alex" : "Jerry", machine: "lab-box", terminal: "w1", gram: true, ready: true },
    gram: makeSnap([], {
      phase,
      draftPosted,
      ...(phase === "unavailable" ? { unavailable: "gram.list timed out" } : {}),
    }),
  });

  const initialGuest = {
    active: true,
    recipient: "",
    saved: [],
    grants: [makeGrant("ops", "loaded", 0), makeGrant("docs", "loaded", 0)],
  };
  answers["Desk.GuestGramState"] = () => initialGuest;
  gram.setGuestGram(true);
  gram.selectGuestGram(null);
  await flush();
  emit("guest-gram:changed", initialGuest);
  await flush();

  const chip = detail.querySelector(".gto-chip")!;
  expect(textOf(chip)).toContain("ops");

  // Type a draft while composer names ops.
  const input = detail.querySelector(".gfield-input") as ReplyFakeElement;
  input.value = "Please update the ops release notes";
  input.selectionStart = input.value.length;
  input.dispatchEvent(ev("input"));

  // Refresh hits a transient gram.list timeout on ops while docs still answers.
  emit("guest-gram:changed", {
    active: true,
    recipient: "",
    saved: [],
    grants: [makeGrant("ops", "unavailable", 0), makeGrant("docs", "loaded", 0)],
  });
  await flush();
  // Query the live rendered chip (not a pre-refresh detached node).
  expect(textOf(detail.querySelector(".gto-chip")!)).toContain("ops");

  // Send MUST still route to ops (never silently jump to docs!).
  calls = [];
  answers["Desk.GuestGramSetRecipient"] = async () => {};
  answers["Desk.GramPost"] = async () => {
    emit("guest-gram:changed", {
      active: true,
      recipient: "ops",
      saved: [],
      grants: [makeGrant("ops", "unavailable", 1), makeGrant("docs", "loaded", 0)],
    });
  };
  input.dispatchEvent(ev("keydown", { key: "Enter", metaKey: true, ctrlKey: false, isComposing: false }));
  await flush();

  const recipientCalls = calls.filter((c) => c.method === "Desk.GuestGramSetRecipient");
  expect(recipientCalls.map((c) => c.args[0])).toEqual(["ops"]);
  const postCalls = calls.filter((c) => c.method === "Desk.GramPost");
  expect(postCalls).toHaveLength(1);
  expect(postCalls[0]?.args[0]).toBe("Please update the ops release notes");
  expect(input.value).toBe("");
});

test("P1 (1071 follow-up): removing the last attachment on an unloaded grant does not establish an All agents recipient", async () => {
  const file = {
    path: "/tmp/release-notes.txt", name: "release-notes.txt", mime: "text/plain", isImage: false, size: 12,
    state: "uploaded", label: "12 B · Ready", fraction: 1, determinate: false, indeterminate: false, failed: false,
  };
  const opsGrant = (phase: "loading" | "unavailable", attachments: typeof file[]) => ({
    grant: { id: "ops", agent: "ops", owner: "Alex", machine: "lab-box", terminal: "w1", gram: true, ready: true },
    gram: makeSnap([], {
      phase,
      attachments,
      ...(phase === "unavailable" ? { unavailable: "gram.list timed out" } : {}),
    }),
  });

  // Attach file while viewing Ops's individual Gram before its first inbox has ever loaded.
  const attachedOnOps = { active: true, recipient: "ops", saved: [], grants: [opsGrant("loading", [file])] };
  answers["Desk.GuestGramState"] = () => attachedOnOps;
  gram.setGuestGram(true);
  gram.selectGuestGram("ops");
  await flush();
  emit("guest-gram:changed", attachedOnOps);
  await flush();

  // Switch to All agents while the file pin holds, then Ops's first list times out and the file is removed.
  gram.selectGuestGram(null);
  emit("guest-gram:changed", { active: true, recipient: "ops", saved: [], grants: [opsGrant("unavailable", [file])] });
  await flush();
  expect(textOf(detail.querySelector(".gto-chip")!)).toContain("ops");

  emit("guest-gram:changed", { active: true, recipient: "ops", saved: [], grants: [opsGrant("unavailable", [])] });
  await flush();

  // Removing the last attachment MUST leave All agents with no recipient and Send disabled.
  const input = detail.querySelector(".gfield-input") as ReplyFakeElement;
  input.value = "Publish the deploy note.";
  input.selectionStart = input.value.length;
  input.dispatchEvent(ev("input"));
  const sendBtn = detail.querySelector(".composer-action.primary") as ReplyFakeElement;
  expect(sendBtn.disabled).toBe(true);

  calls = [];
  input.dispatchEvent(ev("keydown", { key: "Enter", metaKey: true, ctrlKey: false, isComposing: false }));
  await flush();
  expect(calls.filter((c) => c.method === "Desk.GramPost")).toHaveLength(0);
});

test("P1 (1073 follow-up): removing an Ops attachment does not redirect its draft to an unshown Docs fallback", async () => {
  const file = {
    path: "/tmp/release-notes.txt", name: "release-notes.txt", mime: "text/plain", isImage: false, size: 12,
    state: "uploaded", label: "12 B · Ready", fraction: 1, determinate: false, indeterminate: false, failed: false,
  };
  const makeGrant = (id: string, phase: "loading" | "loaded" | "unavailable", attachments: typeof file[] = [], draftPosted = 0) => ({
    grant: { id, agent: id, owner: id === "ops" ? "Alex" : "Jerry", machine: "lab-box", terminal: "w1", gram: true, ready: true },
    gram: makeSnap([], {
      phase,
      attachments,
      draftPosted,
      ...(phase === "unavailable" ? { unavailable: "gram.list timed out" } : {}),
    }),
  });

  // 1. Attach file from Ops's individual inbox while Ops is still loading and Docs is loaded empty.
  const step1 = { active: true, recipient: "ops", saved: [], grants: [makeGrant("docs", "loaded"), makeGrant("ops", "loading", [file])] };
  answers["Desk.GuestGramState"] = () => step1;
  gram.setGuestGram(true);
  gram.selectGuestGram("ops");
  await flush();
  emit("guest-gram:changed", step1);
  await flush();

  // 2. Open All agents while Docs is loaded empty and Ops is pinned by the attachment.
  gram.selectGuestGram(null);
  emit("guest-gram:changed", step1);
  await flush();
  expect(textOf(detail.querySelector(".gto-chip")!)).toContain("ops");

  // 3. Ops finishes loading and Docs times out while the file remains attached.
  emit("guest-gram:changed", {
    active: true,
    recipient: "ops",
    saved: [],
    grants: [makeGrant("docs", "unavailable"), makeGrant("ops", "loaded", [file])],
  });
  await flush();
  expect(textOf(detail.querySelector(".gto-chip")!)).toContain("ops");

  // 4. Type draft with chip showing Ops, then remove the file.
  const input = detail.querySelector(".gfield-input") as ReplyFakeElement;
  input.value = "Please publish the Ops deployment note";
  input.selectionStart = input.value.length;
  input.dispatchEvent(ev("input"));

  emit("guest-gram:changed", {
    active: true,
    recipient: "ops",
    saved: [],
    grants: [makeGrant("docs", "unavailable"), makeGrant("ops", "loaded", [])],
  });
  await flush();
  expect(textOf(detail.querySelector(".gto-chip")!)).toContain("ops");

  // 5. Send MUST route to Ops, never to the hidden Docs fallback.
  calls = [];
  answers["Desk.GuestGramSetRecipient"] = async () => {};
  answers["Desk.GramPost"] = async () => {
    emit("guest-gram:changed", {
      active: true,
      recipient: "ops",
      saved: [],
      grants: [makeGrant("docs", "unavailable"), makeGrant("ops", "loaded", [], 1)],
    });
  };
  input.dispatchEvent(ev("keydown", { key: "Enter", metaKey: true, ctrlKey: false, isComposing: false }));
  await flush();

  expect(calls.filter((c) => c.method === "Desk.GuestGramSetRecipient")).toEqual([]);
  const postCalls = calls.filter((c) => c.method === "Desk.GramPost");
  expect(postCalls).toHaveLength(1);
  expect(postCalls[0]?.args[0]).toBe("Please publish the Ops deployment note");
  expect(input.value).toBe("");
});

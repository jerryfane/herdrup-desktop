// Gram context menu Copy selection tests driving the real src/gram.ts screen on FakeDocument.
import { afterAll, beforeAll, beforeEach, expect, mock, setSystemTime, test } from "bun:test";
import { FakeDocument, FakeElement } from "./fakeDom";
import { importPage } from "./importPage";
import * as gramMarkdown from "../src/gramMarkdown";
import type * as GramModule from "../src/gram";
import type { GramMessage, GramSnapshot, SavedGram } from "../src/mygo";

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

class GramFakeElement extends FakeElement {
 override readonly classList = {
  toggle: (name: string, force?: boolean) => {
   const has = this.className.split(" ").filter(Boolean).includes(name);
   const want = force === undefined ? !has : force;
   if (want && !has) this.className = (this.className ? this.className + " " : "") + name;
   else if (!want && has) this.className = this.className.split(" ").filter(c => c && c !== name).join(" ");
  },
  add: (...names: string[]) => {
   const parts = new Set(this.className.split(" ").filter(Boolean));
   for (const n of names) parts.add(n);
   this.className = [...parts].join(" ");
  },
  remove: (...names: string[]) => {
   const drop = new Set(names);
   this.className = this.className.split(" ").filter(c => c && !drop.has(c)).join(" ");
  },
  contains: (name: string) => this.className.split(" ").includes(name),
 };
 override querySelectorAll(selector: string): FakeElement[] {
  if (selector === "[data-id]") return this.all().filter(n => n !== this && n.dataset.id !== undefined);
  if (selector === "[data-read-id]") return this.all().filter(n => n !== this && n.dataset.readId !== undefined);
  if (selector.startsWith(".")) {
   const cls = selector.slice(1);
   return this.all().filter(n => n !== this && n.className.split(" ").includes(cls));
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
 cloneNode(_deep?: boolean): GramFakeElement {
  const copy = new GramFakeElement(this.tagName, this.ownerDocument);
  copy.className = this.className;
  copy.textContent = this.textContent;
  return copy;
 }
 get lastElementChild(): FakeElement | null {
  for (let i = this.children.length - 1; i >= 0; i--) {
   if (this.children[i]!.tagName !== "#text") return this.children[i]!;
  }
  return null;
 }
 scrollIntoView() {}
 scrollTo() {}
 getContext() { return { font: "", measureText: (t: string) => ({ width: t.length * 7 }) }; }
}

class GramFakeDocument extends FakeDocument {
 override createElement(tag: string) { return new GramFakeElement(tag, this); }
 createElementNS(_ns: string, tag: string) { return new GramFakeElement(tag, this); }
}

const doc = new GramFakeDocument();
const G = globalThis as Record<string, unknown>;
const saved: Record<string, unknown> = {};
const stored = new Map<string, string>();
const listeners = new Map<string, Set<(payload: unknown) => void>>();
let answers: Record<string, (...args: unknown[]) => unknown> = {};
let gram: typeof GramModule;
let detail: FakeElement;
let sidebar: FakeElement;
let activeSelection: Selection | null = null;

function emit(name: string, payload: unknown) {
 for (const l of listeners.get(name) ?? []) l(payload);
}

function makeMockSelection(text: string, startContainer: FakeElement, endContainer: FakeElement = startContainer): Selection {
 const range = { startContainer, endContainer } as unknown as Range;
 return {
  isCollapsed: false,
  rangeCount: 1,
  toString: () => text,
  getRangeAt: () => range,
 } as unknown as Selection;
}

async function flush(turns = 8) {
 for (let i = 0; i < turns; i++) await Promise.resolve();
}

function makeMsg(id: string, text: string): GramMessage {
 return {
  id,
  fromAgent: true,
  from: "vetrina",
  name: "vetrina",
  senderName: "vetrina",
  machine: "hetzner",
  text,
  createdUnixMs: 1_700_000_000_000,
  unread: false,
  saved: false,
  pending: false,
 };
}

function makeSnap(messages: GramMessage[], savedList: SavedGram[] = []): GramSnapshot {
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
  saved: savedList,
  localMachine: "hetzner",
  attachments: [],
  sending: false,
  sendProgress: 0,
  sendProgressShown: false,
  draftPosted: 0,
  visible: true,
  gramReplySupported: true,
 };
}

beforeAll(async () => {
 setSystemTime(new Date(1_700_000_050_000));
 const win = Object.assign(doc.defaultView, {
  setTimeout, clearTimeout, setInterval, clearInterval, devicePixelRatio: 1,
  getSelection: () => activeSelection,
 });
 const globals: Record<string, unknown> = {
  document: doc,
  HTMLElement: FakeElement,
  HTMLButtonElement: class {},
  HTMLDetailsElement: class {},
  HTMLInputElement: class {},
  Node: FakeElement,
  window: win,
  getSelection: () => activeSelection,
  devicePixelRatio: 1,
  localStorage: {
   getItem: (k: string) => stored.get(k) ?? null,
   setItem: (k: string, v: string) => { stored.set(k, String(v)); },
   removeItem: (k: string) => { stored.delete(k); },
  },
  getComputedStyle: () => ({ fontWeight: "400", fontSize: "15px", fontFamily: "sans-serif", getPropertyValue: () => "12px" }),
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
    const answer = answers[method];
    return answer ? Promise.resolve().then(() => answer(...args)) : Promise.resolve(undefined);
   },
  },
 };
 for (const [k, v] of Object.entries(globals)) {
  saved[k] = G[k];
  G[k] = v;
 }
 // Its own copy: gram.ts holds one page for the process, and gramAutoRead.test.ts mounts that one.
 const copy = "../src/gram?copySelection";
 gram = await importPage(() => import(copy) as Promise<typeof GramModule>);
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
   symbol: async name => {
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
 activeSelection = null;
 answers = {
  "Desk.GramState": () => makeSnap([]),
  "Desk.GuestGramState": () => ({ active: false, grants: [], recipient: "", saved: [] }),
  "Desk.GramSenderAvatar": () => ({ avatar: { kind: "initial" }, initial: "V", tint: 0 }),
  "Symbols.Image": () => ({ width: 15, height: 15, dataURL: "data:image/png;base64," }),
 };
 gram.setGuestGram(false);
});

test("Gram message menu Copy copies selected text remembered on open and falls back to full message", async () => {
 const copied: string[] = [];
 const menuOpens: { id: string; items: string[] }[] = [];
 answers["Desk.GramMenu"] = (id: unknown, items: unknown) => {
  menuOpens.push({ id: String(id), items: items as string[] });
  // Simulate opening the menu clearing the browser selection.
  activeSelection = null;
  return true;
 };
 answers["Desk.GramCopyText"] = (text: unknown) => {
  copied.push(String(text));
 };

 emit("gram:changed", makeSnap([
  makeMsg("g1", "First gram message text"),
  makeMsg("g2", "Second gram message text"),
 ]));
 await flush();

 const partOf = (id: string) => {
  const slot = detail.all().find(n => n.dataset.id === id);
  expect(slot).toBeDefined();
  const part = slot!.all().find(n => n.className.split(" ").includes("gpart"));
  expect(part).toBeDefined();
  return part!;
 };
 const firstPart = partOf("g1");
 const secondPart = partOf("g2");

 // 1. Selected slice inside first message -> Copy copies only the selection even after menu clears it.
 activeSelection = makeMockSelection("gram message", firstPart);
 firstPart.dispatchEvent(new Event("contextmenu", { bubbles: true, cancelable: true }));
 await flush();
 expect(menuOpens.at(-1)?.id).toBe("g1");
 expect(activeSelection).toBeNull();
 emit("gram:menu", { id: "g1", item: "Copy" });
 await flush();
 expect(copied).toEqual(["gram message"]);

 // 2. Selection in first message, right-click on second message -> copies whole second message.
 activeSelection = makeMockSelection("gram message", firstPart);
 secondPart.dispatchEvent(new Event("contextmenu", { bubbles: true, cancelable: true }));
 await flush();
 emit("gram:menu", { id: "g2", item: "Copy" });
 await flush();
 expect(copied[1]).toBe("Second gram message text");

 // 3. Selection spanning both messages -> copies the spanned selection.
 activeSelection = makeMockSelection("message text\nSecond gram", firstPart, secondPart);
 secondPart.dispatchEvent(new Event("contextmenu", { bubbles: true, cancelable: true }));
 await flush();
 emit("gram:menu", { id: "g2", item: "Copy" });
 await flush();
 expect(copied[2]).toBe("message text\nSecond gram");

 // 4. No selection -> copies whole message.
 activeSelection = null;
 firstPart.dispatchEvent(new Event("contextmenu", { bubbles: true, cancelable: true }));
 await flush();
 emit("gram:menu", { id: "g1", item: "Copy" });
 await flush();
 expect(copied[3]).toBe("First gram message text");
});

test("Gram saved message menu Copy copies selected text remembered on open", async () => {
 const copied: string[] = [];
 answers["Desk.GramMenu"] = () => {
  activeSelection = null;
  return true;
 };
 answers["Desk.GramCopyText"] = (text: unknown) => {
  copied.push(String(text));
 };

 const savedItem: SavedGram = {
  id: "s1",
  fromAgent: true,
  from: "vetrina",
  text: "Saved gram note body",
  createdUnixMs: 1_700_000_000_000,
 };
 emit("gram:changed", makeSnap([], [savedItem]));
 await flush();

 // Click the "Saved" conversation row in the sidebar to render savedRow().
 const savedTab = sidebar.all().find(n => n.textContent.includes("Saved"));
 expect(savedTab).toBeDefined();
 savedTab!.dispatchEvent(new Event("click", { bubbles: true, cancelable: true }));
 await flush();

 const slot = detail.all().find(n => n.dataset.id === "s1");
 expect(slot).toBeDefined();
 const part = slot!.all().find(n => n.className.split(" ").includes("gpart"));
 expect(part).toBeDefined();

 activeSelection = makeMockSelection("gram note", part!);
 part!.dispatchEvent(new Event("contextmenu", { bubbles: true, cancelable: true }));
 await flush();
 emit("gram:menu", { id: "s1", item: "Copy" });
 await flush();
 expect(copied).toEqual(["gram note"]);

 activeSelection = null;
 part!.dispatchEvent(new Event("contextmenu", { bubbles: true, cancelable: true }));
 await flush();
 emit("gram:menu", { id: "s1", item: "Copy" });
 await flush();
 expect(copied[1]).toBe("Saved gram note body");
});

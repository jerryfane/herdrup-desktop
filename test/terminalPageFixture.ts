// Shared fake-DOM / IPC / xterm fixture for terminal page suites (test/terminalInputUx.test.ts
// and test/paneQueueProperty.test.ts) so both suites exercise the exact same event delivery,
// xterm paste/focus/dispose overrides, and mount/teardown behavior.
import { mock } from "bun:test";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { FakeDocument, FakeElement } from "./fakeDom";
import { importPage } from "./importPage";
import type * as Interaction from "../src/interaction";
import * as chatMarkdown from "../src/chatMarkdown";

mock.module("../src/chatMarkdown", () => ({
 ...chatMarkdown,
 markdown: (text: string) => {
  const body = document.createElement("div");
  body.className = "chat-markdown";
  body.textContent = text;
  return body;
 },
}));

export type Answer = (...args: unknown[]) => unknown;

export interface MountedTerm {
 instance: Terminal;
 onData: ((data: string) => void)[];
 onRender: (() => void)[];
 screen: FakeElement;
 textarea: FakeElement;
 disposed: boolean;
}

export interface TerminalPageFixture {
 readonly doc: FakeDocument;
 readonly stored: Map<string, string>;
 readonly calls: { method: string; args: unknown[] }[];
 readonly observers: { run: () => void; watched: Set<unknown> }[];
 readonly mountedTerms: MountedTerm[];
 answers: Record<string, Answer>;
 screenRectCalls: number;
 page: typeof Interaction;
 emit(name: string, payload: unknown): void;
 settle(): Promise<void>;
 flush(): Promise<void>;
 sendKeys(term: MountedTerm, text: string): void;
 setup(): Promise<void>;
 reset(): void;
 teardown(): void;
}

export function createTerminalPageFixture(): TerminalPageFixture {
 const doc = new FakeDocument();
 const G = globalThis as Record<string, unknown>;
 const saved: Record<string, unknown> = {};
 const stored = new Map<string, string>();
 const listeners = new Map<string, Set<(payload: unknown) => void>>();
 const calls: { method: string; args: unknown[] }[] = [];
 const observers: { run: () => void; watched: Set<unknown> }[] = [];
 const mountedTerms: MountedTerm[] = [];

 let realOpen: typeof Terminal.prototype.open;
 let realDispose: typeof Terminal.prototype.dispose;
 let realFocus: typeof Terminal.prototype.focus;
 let realFit: typeof FitAddon.prototype.fit;

 const fx: TerminalPageFixture = {
  doc,
  stored,
  calls,
  observers,
  mountedTerms,
  answers: {},
  screenRectCalls: 0,
  page: undefined as unknown as typeof Interaction,

  emit(name: string, payload: unknown) {
   for (const l of listeners.get(name) ?? []) l(payload);
  },

  async settle() {
   for (let i = 0; i < 40; i++) await new Promise<void>(resolve => setImmediate(resolve));
  },

  async flush() {
   for (let i = 0; i < 20; i++) await Promise.resolve();
  },

  sendKeys(term: MountedTerm, text: string) {
   for (const cb of term.onData) cb(text);
  },

  async setup() {
   const globals: Record<string, unknown> = {
    document: doc,
    HTMLElement: FakeElement,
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
    getComputedStyle: () => ({ getPropertyValue: () => "" }),
    CSS: { escape: (text: string) => text },
    matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
    requestAnimationFrame: (run: () => void) => setImmediate(run),
    cancelAnimationFrame: clearImmediate,
    innerWidth: 1000,
    innerHeight: 800,
    ResizeObserver: class {
     readonly watched = new Set<unknown>();
     constructor(run: () => void) { observers.push({ run, watched: this.watched }); }
     observe(node: unknown) { this.watched.add(node); }
     unobserve(node: unknown) { this.watched.delete(node); }
     disconnect() { this.watched.clear(); }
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
      const answer = fx.answers[method];
      return answer ? Promise.resolve().then(() => answer(...args)) : new Promise(() => {});
     },
    },
   };
   for (const [k, v] of Object.entries(globals)) {
    saved[k] = G[k];
    G[k] = v;
   }

   realOpen = Terminal.prototype.open;
   realDispose = Terminal.prototype.dispose;
   realFocus = Terminal.prototype.focus;
   realFit = FitAddon.prototype.fit;

   const termMap = new WeakMap<Terminal, MountedTerm>();
   Terminal.prototype.open = function (parent: HTMLElement) {
    const screen = doc.createElement("div");
    screen.className = "xterm-screen";
    const origRects = screen.getClientRects.bind(screen);
    screen.getClientRects = () => {
     fx.screenRectCalls++;
     return origRects();
    };
    const textarea = doc.createElement("textarea");
    textarea.className = "xterm-helper-textarea";
    (parent as unknown as FakeElement).clientWidth = 800;
    (parent as unknown as FakeElement).clientHeight = 400;
    (parent as unknown as FakeElement).append(screen, textarea);
    Object.defineProperty(this, "element", { value: parent, configurable: true });
    Object.defineProperty(this, "textarea", { value: textarea, configurable: true });
    const rec: MountedTerm = { instance: this, onData: [], onRender: [], screen, textarea, disposed: false };
    termMap.set(this, rec);
    mountedTerms.push(rec);
    // Mirror xterm 6.0.0 Clipboard.ts pasteHandler: stopPropagation + synchronous onData emit.
    textarea.addEventListener("paste", event => {
     event.stopPropagation();
     const clip = (event as Event & { clipboardData?: { getData(type: string): string } }).clipboardData;
     const text = clip?.getData("text/plain") ?? "";
     if (text) for (const cb of rec.onData) cb(text);
    });
    Object.defineProperty(this, "paste", {
     configurable: true,
     writable: true,
     value: (data: string) => { if (data) for (const cb of rec.onData) cb(data); },
    });
    Object.defineProperty(this, "onData", {
     configurable: true,
     value: (cb: (data: string) => void) => { rec.onData.push(cb); return { dispose() {} }; },
    });
    Object.defineProperty(this, "onRender", {
     configurable: true,
     value: (cb: (ev: { start: number; end: number }) => void) => { rec.onRender.push(() => cb({ start: 0, end: 0 })); return { dispose() {} }; },
    });
   };
   Terminal.prototype.focus = function () {
    const rec = termMap.get(this);
    if (rec) doc.activeElement = rec.textarea;
   };
   Terminal.prototype.dispose = function () {
    const rec = termMap.get(this);
    if (rec) {
     rec.disposed = true;
     if (doc.activeElement === rec.textarea) doc.activeElement = null;
    }
    realDispose.call(this);
   };
   FitAddon.prototype.fit = function () { /* no-op in fake DOM */ };

   fx.page = await importPage(() => import("../src/interaction"));
   const detail = doc.createElement("div");
   doc.body.append(detail);
   fx.page.initInteraction(detail as unknown as HTMLElement, async () => doc.createElement("span") as unknown as Element, () => {});
  },

  reset() {
   fx.page.closeInteraction();
   calls.length = 0;
   stored.clear();
   mountedTerms.length = 0;
   fx.screenRectCalls = 0;
   observers.length = 0;
   doc.activeElement = null;
  },

  teardown() {
   fx.page?.closeInteraction();
   Terminal.prototype.open = realOpen;
   Terminal.prototype.dispose = realDispose;
   Terminal.prototype.focus = realFocus;
   FitAddon.prototype.fit = realFit;
   for (const [k, v] of Object.entries(saved)) G[k] = v;
  },
 };

 return fx;
}

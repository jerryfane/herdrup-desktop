import { afterEach, expect, test } from "bun:test";
import { initSidebarRail, SIDEBAR_WIDTH_DEFAULT, SIDEBAR_WIDTH_KEY, storedSidebarWidth } from "../src/sidebar";
import { FakeDocument, FakeElement } from "./fakeDom";

// HerdrApp.swift recordSidebarWidth keeps the width inside sidebarWidthRange (320…460); a damaged
// or missing value falls back to the 400 pt default (floating sidebar proposal v3).
test("a stored sidebar width is clamped to the bounds and falls back to the default (400)", () => {
 expect(SIDEBAR_WIDTH_DEFAULT).toBe(400);
 expect(storedSidebarWidth(null, 320, 460)).toBe(400);
 expect(storedSidebarWidth("", 320, 460)).toBe(400);
 expect(storedSidebarWidth("wide", 320, 460)).toBe(400);
 expect(storedSidebarWidth("380.6", 320, 460)).toBe(381);
 expect(storedSidebarWidth("100", 320, 460)).toBe(320);
 expect(storedSidebarWidth("9999", 320, 460)).toBe(460);
});

const G = globalThis as Record<string, unknown>;
const saved = {
 document: G.document,
 window: G.window,
 localStorage: G.localStorage,
 getComputedStyle: G.getComputedStyle,
 matchMedia: G.matchMedia,
 ResizeObserver: G.ResizeObserver,
};
afterEach(() => {
 for (const [k, v] of Object.entries(saved)) G[k] = v;
});

test("floating sidebar collapse/expand uses Show-sidebar glass button and resizer supports ARIA + arrow keys ±10", async () => {
 const store = new Map<string, string>();
 G.localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => { store.set(k, v); },
  removeItem: (k: string) => { store.delete(k); },
 };
 G.ResizeObserver = class { observe() {} unobserve() {} };
 const doc = Object.assign(new FakeDocument(), {
  createElementNS(_ns: string, tag: string) { return new FakeElement(tag, doc); },
 });
 G.document = doc;
 const delays: number[] = [];
 G.window = {
  addEventListener() {},
  removeEventListener() {},
  setTimeout: (_fn: () => void, ms: number) => { delays.push(ms); return 0; },
  clearTimeout() {},
 };
 // Reduce Motion on, with its values (motion.ts applyMotions): the slide is 0 s, the fade that replaces it is not.
 G.getComputedStyle = () => ({
  getPropertyValue(name: string) {
   if (name === "--size-sidebar-min") return "320px";
   if (name === "--size-sidebar-max") return "460px";
   if (name === "--radius-group") return "18px";
   if (name === "--motion-sidebar-duration") return "0s";
   if (name === "--motion-fade-duration") return "120ms";
   return "";
  },
 });
 G.matchMedia = (query: string) => ({ matches: query.includes("reduce"), addEventListener() {}, removeEventListener() {} });

 const detail = doc.createElement("main"); detail.id = "detail";
 const sidebar = doc.createElement("aside"); sidebar.id = "sidebar";
 const hideBtn = doc.createElement("button"); hideBtn.className = "sidebar-hide-slot";
 sidebar.append(hideBtn);
 doc.body.append(detail, sidebar);
 const attachClassList = (el: FakeElement) => {
  const classes = new Set<string>(el.className ? el.className.split(" ").filter(Boolean) : []);
  Object.defineProperty(el, "classList", {
   value: {
    add: (...cs: string[]) => { for (const c of cs) classes.add(c); el.className = [...classes].join(" "); },
    remove: (...cs: string[]) => { for (const c of cs) classes.delete(c); el.className = [...classes].join(" "); },
    toggle: (c: string, force?: boolean) => {
     const on = force === undefined ? !classes.has(c) : force;
     if (on) classes.add(c); else classes.delete(c);
     el.className = [...classes].join(" ");
    },
    contains: (c: string) => classes.has(c),
   },
  });
 };
 attachClassList(doc.body);
 attachClassList(sidebar);
 const origCreateNS = doc.createElementNS.bind(doc);
 doc.createElementNS = (ns: string, tag: string) => {
  const el = origCreateNS(ns, tag);
  attachClassList(el);
  return el;
 };

 const compact = { matches: false, addEventListener() {}, removeEventListener() {} } as unknown as MediaQueryList;
 const ctrl = await initSidebarRail(
  sidebar as unknown as HTMLElement,
  () => {},
  () => {},
  async () => doc.createElement("span") as unknown as HTMLElement,
  compact,
 );

 // No obsolete rail; Show-sidebar glass-control button lives in #detail.
 expect(doc.body.querySelector(".sidebar-rail")).toBeNull();
 const showBtn = detail.querySelector(".sidebar-show")!;
 expect(showBtn).not.toBeNull();
 expect(showBtn.classList.contains("glass")).toBe(true);
 expect(showBtn.classList.contains("glass-control")).toBe(true);
 expect(showBtn.classList.contains("glass-pill")).toBe(true);
 expect(showBtn.getAttribute("aria-label")).toBe("Show sidebar");
 expect(showBtn.tabIndex).toBe(-1);
 expect(showBtn.inert).toBe(true);
 expect(showBtn.getAttribute("aria-hidden")).toBe("true");
 expect(hideBtn.getAttribute("aria-expanded")).toBe("true");

 // Floating panel continuous shape with inner hairline edge.
 expect(sidebar.classList.contains("shaped")).toBe(true);
 expect(sidebar.querySelector("svg.continuous-shape")).not.toBeNull();
 expect(sidebar.querySelector("svg.continuous-shape-edge")).not.toBeNull();

 // Resizer defaults to 400 with separator ARIA and ±10 arrow keys.
 const handle = doc.body.querySelector(".sidebar-resizer")!;
 expect(handle.getAttribute("role")).toBe("separator");
 expect(handle.getAttribute("aria-orientation")).toBe("vertical");
 expect(handle.getAttribute("aria-valuemin")).toBe("320");
 expect(handle.getAttribute("aria-valuemax")).toBe("460");
 expect(handle.getAttribute("aria-valuenow")).toBe("400");
 expect(doc.documentElement.style["--sidebar-width-preference"]).toBe("400px");

 const key = (k: string) => ({ key: k, preventDefault() {} } as unknown as KeyboardEvent);
 handle.onkeydown!(key("ArrowRight"));
 expect(handle.getAttribute("aria-valuenow")).toBe("410");
 handle.onkeydown!(key("ArrowLeft"));
 handle.onkeydown!(key("ArrowLeft"));
 expect(handle.getAttribute("aria-valuenow")).toBe("390");
 handle.onkeydown!(key("Escape"));
 expect(handle.getAttribute("aria-valuenow")).toBe("400");
 expect(store.get(SIDEBAR_WIDTH_KEY)).toBe("400");

 // Collapse & expand.
 delays.length = 0;
 ctrl.minimize();
 expect(doc.body.classList.contains("sidebar-minimized")).toBe(true);
 // .sidebar-moving carries the reduced-motion fade, so it outlives the fade rather than the 0 s slide.
 expect(doc.body.classList.contains("sidebar-moving")).toBe(true);
 expect(delays.at(-1)!).toBeGreaterThanOrEqual(120);
 expect(sidebar.inert).toBe(true);
 expect(handle.hidden).toBe(true);
 expect(showBtn.tabIndex).toBe(0);
 expect(showBtn.inert).toBe(false);
 expect(showBtn.getAttribute("aria-hidden")).toBeNull();
 expect(hideBtn.getAttribute("aria-expanded")).toBe("false");
 expect(store.get("sidebarMinimized")).toBe("true");

 showBtn.onclick!();
 expect(doc.body.classList.contains("sidebar-minimized")).toBe(false);
 expect(sidebar.inert).toBe(false);
 expect(handle.hidden).toBe(false);
 expect(showBtn.tabIndex).toBe(-1);
 expect(showBtn.inert).toBe(true);
 expect(hideBtn.getAttribute("aria-expanded")).toBe("true");
 expect(store.get("sidebarMinimized")).toBe("false");
});

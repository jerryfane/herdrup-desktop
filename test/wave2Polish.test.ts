import { describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";
import * as motion from "../src/motion";
import * as spinnerMod from "../src/spinner";
import * as faces from "../src/faces";
import * as dictation from "../src/dictation";
import * as codeFieldMod from "../src/codeField";
import * as sidebarMod from "../src/sidebar";
import { ServerUpdateSettings } from "../src/settingsUpdates";
import { AppUpdateSettings } from "../src/appUpdates";
import { initAppUpdateAsk } from "../src/appUpdateAsk";
import { Desk, events, type AppUpdateState, type Row } from "../src/mygo";

class TestElement {
  id = "";
  className = "";
  type = "";
  disabled = false;
  hidden = false;
  inert = false;
  tabIndex = 0;
  value = "";
  inputMode = "";
  autocomplete = "";
  maxLength = 0;
  selectionStart: number | null = 0;
  selectionEnd: number | null = 0;
  offsetWidth = 80;
  offsetHeight = 32;
  offsetLeft = 0;
  readonly dataset: Record<string, string> = {};
  readonly attributes = new Map<string, string>();
  readonly children: TestElement[] = [];
  parentElement: TestElement | null = null;
  ownerDocument: TestDocument;
  onclick: ((e?: unknown) => void) | null = null;
  ondblclick: ((e?: unknown) => void) | null = null;
  onkeydown: ((e?: unknown) => void) | null = null;
  onpointerdown: ((e?: unknown) => void) | null = null;
  onpointermove: ((e?: unknown) => void) | null = null;
  onpointerup: ((e?: unknown) => void) | null = null;
  onpointercancel: ((e?: unknown) => void) | null = null;
  readonly animations: Array<{ frames: unknown; options: unknown }> = [];
  rect = { top: 0, left: 0, right: 80, bottom: 32, width: 80, height: 32 };
  #text = "";
  #listeners = new Map<string, Array<(e: unknown) => void>>();
  readonly style: Record<string, string> & {
    setProperty: (k: string, v: string) => void;
    getPropertyValue: (k: string) => string;
  };
  readonly classList: {
    add: (...cs: string[]) => void;
    remove: (...cs: string[]) => void;
    toggle: (c: string, force?: boolean) => boolean;
    contains: (c: string) => boolean;
  };

  constructor(readonly tagName: string, doc: TestDocument) {
    this.ownerDocument = doc;
    const props = new Map<string, string>();
    const styleObj: Record<string, string> & {
      setProperty: (k: string, v: string) => void;
      getPropertyValue: (k: string) => string;
    } = {
      setProperty: (k: string, v: string) => { props.set(k, v); styleObj[k] = v; },
      getPropertyValue: (k: string) => props.get(k) ?? styleObj[k] ?? "",
    };
    this.style = styleObj;
    const classes = () => this.className.split(/\s+/).filter(Boolean);
    const setClasses = (list: string[]) => { this.className = [...new Set(list)].join(" "); };
    this.classList = {
      add: (...cs: string[]) => setClasses([...classes(), ...cs]),
      remove: (...cs: string[]) => setClasses(classes().filter(c => !cs.includes(c))),
      toggle: (c: string, force?: boolean) => {
        const has = classes().includes(c);
        const next = force ?? !has;
        if (next) this.classList.add(c); else this.classList.remove(c);
        return next;
      },
      contains: (c: string) => classes().includes(c),
    };
  }

  get textContent(): string {
    return this.#text + this.children.map(c => c.textContent).join("");
  }
  set textContent(v: string) {
    this.#text = v;
    for (const c of this.children) c.parentElement = null;
    this.children.length = 0;
  }
  get childNodes() { return this.children; }
  get firstElementChild() { return this.children[0] ?? null; }
  get nextElementSibling(): TestElement | null {
    if (!this.parentElement) return null;
    const i = this.parentElement.children.indexOf(this);
    return i >= 0 ? this.parentElement.children[i + 1] ?? null : null;
  }
  set innerHTML(_: string) {}
  insertAdjacentHTML(_pos: string, _html: string) {}
  setAttribute(k: string, v: string) { this.attributes.set(k, v); }
  getAttribute(k: string) { return this.attributes.get(k) ?? null; }
  removeAttribute(k: string) { this.attributes.delete(k); }
  getBoundingClientRect() { return { ...this.rect }; }
  setSelectionRange(start: number | null, end: number | null) { this.selectionStart = start; this.selectionEnd = end; }
  hasPointerCapture() { return false; }
  setPointerCapture() {}
  releasePointerCapture() {}
  focus() {}
  showModal() {}
  close() {}

  appendChild(node: TestElement): TestElement {
    node.remove();
    node.parentElement = this;
    this.children.push(node);
    return node;
  }
  append(...nodes: Array<TestElement | string>) {
    for (const n of nodes) {
      if (typeof n === "string") {
        const t = new TestElement("#text", this.ownerDocument);
        t.textContent = n;
        this.appendChild(t);
      } else {
        this.appendChild(n);
      }
    }
  }
  prepend(...nodes: TestElement[]) {
    for (let i = nodes.length - 1; i >= 0; i--) {
      const n = nodes[i]!;
      n.remove();
      n.parentElement = this;
      this.children.unshift(n);
    }
  }
  insertBefore(node: TestElement, ref: TestElement | null) {
    node.remove();
    node.parentElement = this;
    const i = ref ? this.children.indexOf(ref) : -1;
    if (i < 0) this.children.push(node);
    else this.children.splice(i, 0, node);
    return node;
  }
  replaceChildren(...nodes: Array<TestElement | string>) {
    for (const c of this.children) c.parentElement = null;
    this.children.length = 0;
    this.#text = "";
    this.append(...nodes);
  }
  replaceWith(next: TestElement) {
    if (!this.parentElement) return;
    const parent = this.parentElement;
    const idx = parent.children.indexOf(this);
    if (idx < 0) return;
    next.remove();
    next.parentElement = parent;
    parent.children.splice(idx, 1, next);
    this.parentElement = null;
  }
  remove() {
    if (!this.parentElement) return;
    const idx = this.parentElement.children.indexOf(this);
    if (idx >= 0) this.parentElement.children.splice(idx, 1);
    this.parentElement = null;
  }
  addEventListener(type: string, fn: (e: unknown) => void) {
    const list = this.#listeners.get(type) ?? [];
    list.push(fn);
    this.#listeners.set(type, list);
  }
  removeEventListener(type: string, fn: (e: unknown) => void) {
    const list = this.#listeners.get(type);
    if (list) this.#listeners.set(type, list.filter(x => x !== fn));
  }
  animate(frames: unknown, options?: unknown) {
    this.animations.push({ frames, options });
    return { finished: Promise.resolve(), cancel() {} };
  }
  all(): TestElement[] {
    return this.children.flatMap(c => [c, ...c.all()]);
  }
  matchesSimple(sel: string): boolean {
    const clean = sel.replace(/^:scope\s*>\s*/, "").trim();
    if (clean.startsWith(".")) return this.classList.contains(clean.slice(1));
    if (clean.startsWith("#")) return this.id === clean.slice(1);
    return this.tagName.toLowerCase() === clean.toLowerCase();
  }
  querySelector(sel: string): TestElement | null {
    if (sel.startsWith(":scope >")) {
      return this.children.find(c => c.matchesSimple(sel)) ?? null;
    }
    return this.all().find(c => c.matchesSimple(sel)) ?? null;
  }
  querySelectorAll(sel: string): TestElement[] {
    if (sel.startsWith(":scope >")) {
      return this.children.filter(c => c.matchesSimple(sel));
    }
    return this.all().filter(c => c.matchesSimple(sel));
  }
}

class TestDocument {
  readonly documentElement: TestElement;
  readonly body: TestElement;
  readonly defaultView: Record<string, unknown>;
  constructor(win: Record<string, unknown>) {
    this.defaultView = win;
    this.documentElement = new TestElement("html", this);
    this.body = new TestElement("body", this);
  }
  createElement(tag: string) { return new TestElement(tag, this); }
  createTextNode(text: string) { const t = new TestElement("#text", this); t.textContent = text; return t; }
  querySelector(sel: string) { return this.body.querySelector(sel); }
  addEventListener() {}
  removeEventListener() {}
}

function withTestEnv<T>(run: (env: { doc: TestDocument; win: Record<string, unknown>; setReduced: (on: boolean) => void; setStill: (on: boolean) => void }) => T | Promise<T>): Promise<T> {
  const saved = {
    document: Reflect.get(globalThis, "document"),
    window: Reflect.get(globalThis, "window"),
    getComputedStyle: Reflect.get(globalThis, "getComputedStyle"),
    matchMedia: Reflect.get(globalThis, "matchMedia"),
    localStorage: Reflect.get(globalThis, "localStorage"),
    navigator: Reflect.get(globalThis, "navigator"),
    devicePixelRatio: Reflect.get(globalThis, "devicePixelRatio"),
    mygo: Reflect.get(globalThis, "mygo"),
  };
  let reduced = false;
  const storage = new Map<string, string>();
  const win: Record<string, unknown> = {
    addEventListener() {},
    removeEventListener() {},
    setTimeout: (_fn: () => void) => 0,
    clearTimeout() {},
  };
  const doc = new TestDocument(win);
  doc.documentElement.style.setProperty("--size-sidebar-min", "320");
  doc.documentElement.style.setProperty("--size-sidebar-max", "520");
  doc.documentElement.style.setProperty("--size-status-badge", "16");
  doc.documentElement.style.setProperty("--size-status-badge-stroke", "2.5");
  doc.documentElement.style.setProperty("--radius-badge-square", "4");
  doc.documentElement.style.setProperty("--motion-pill-duration", "0.28s");
  doc.documentElement.style.setProperty("--motion-quick-duration", "0.15s");

  Reflect.set(globalThis, "window", win);
  Reflect.set(globalThis, "document", doc);
  Reflect.set(globalThis, "getComputedStyle", (el: TestElement) => ({
    getPropertyValue: (name: string) => el.style.getPropertyValue(name) || doc.documentElement.style.getPropertyValue(name) || "",
  }));
  Reflect.set(globalThis, "matchMedia", () => ({
    matches: reduced,
    addEventListener() {},
    removeEventListener() {},
  }));
  Reflect.set(globalThis, "localStorage", {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => { storage.set(k, v); },
    removeItem: (k: string) => { storage.delete(k); },
  });
  Reflect.set(globalThis, "navigator", { platform: "MacIntel" });
  Reflect.set(globalThis, "devicePixelRatio", 1);
  Reflect.set(globalThis, "mygo", { callWith(method: string, args: unknown[]) { return this.call(method, ...args); }, call: () => new Promise(() => {}), on: () => () => {} });

  const setReduced = (on: boolean) => { reduced = on; };
  const setStill = (on: boolean) => { doc.documentElement.classList.toggle("holds-still", on); };

  return Promise.resolve()
    .then(() => run({ doc, win, setReduced, setStill }))
    .finally(() => {
      for (const [k, v] of Object.entries(saved)) Reflect.set(globalThis, k, v);
    });
}

const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

describe("Wave 2 motion & micro-interaction upgrades (#13-#26)", () => {
  test("#13 reconcileChildren & applyFlip preserve nodes and FLIP-animate vertical moves (respecting holds-still)", async () => {
    await withTestEnv(({ doc, setStill }) => {
      const reconcileChildren = Reflect.get(motion, "reconcileChildren") as ((p: HTMLElement, n: HTMLElement[]) => void) | undefined;
      const applyFlip = Reflect.get(motion, "applyFlip") as ((items: Iterable<HTMLElement>, tops: Map<string, number>, keyOf: (el: HTMLElement) => string | undefined, ms?: number) => void) | undefined;
      expect(typeof reconcileChildren).toBe("function");
      expect(typeof applyFlip).toBe("function");

      const list = doc.createElement("div");
      const a = doc.createElement("div"); a.dataset.id = "a"; a.rect.top = 0;
      const b = doc.createElement("div"); b.dataset.id = "b"; b.rect.top = 60;
      const c = doc.createElement("div"); c.dataset.id = "c"; c.rect.top = 120;
      list.append(a, b, c);

      const beforeTops = new Map<string, number>([["a", 0], ["b", 60], ["c", 120]]);
      // Reorder: b moves to top, c is dropped, a stays below b.
      reconcileChildren!(list as unknown as HTMLElement, [b, a] as unknown as HTMLElement[]);
      expect(list.children).toEqual([b, a]);

      b.rect.top = 0;
      a.rect.top = 60;
      applyFlip!([b, a] as unknown as HTMLElement[], beforeTops, (el) => el.dataset.id, 280);
      expect(b.animations.length).toBe(1);
      expect(b.animations[0]!.frames).toEqual([{ transform: "translateY(60px)" }, { transform: "translateY(0)" }]);
      expect(a.animations.length).toBe(1);
      expect(a.animations[0]!.frames).toEqual([{ transform: "translateY(-60px)" }, { transform: "translateY(0)" }]);

      // Under holds-still, FLIP must not animate.
      setStill(true);
      applyFlip!([b, a] as unknown as HTMLElement[], beforeTops, (el) => el.dataset.id, 280);
      expect(b.animations.length).toBe(1);
    });
  });

  test("#13 updateRowAvatar keeps working ring DOM node intact when badge stays working and swaps when status changes", async () => {
    await withTestEnv(() => {
      const updateRowAvatar = Reflect.get(faces, "updateRowAvatar") as ((av: HTMLElement, r: Row) => boolean) | undefined;
      expect(typeof updateRowAvatar).toBe("function");

      const baseRow: Row = {
        id: "pane-1", title: "Alpha", preview: "Running", badge: "working",
        tint: 1, initial: "A", starred: false, noAccount: false, stale: false,
        statusSinceUnixMs: 0, account: "", folderID: "",
      };
      const avatar = faces.rowAvatar(baseRow) as unknown as TestElement;
      const initialBadge = avatar.querySelector(":scope > .badge");
      expect(initialBadge).not.toBeNull();

      // Polling again with badge === "working" MUST keep the exact same .badge node.
      expect(updateRowAvatar!(avatar as unknown as HTMLElement, { ...baseRow, preview: "Still running" })).toBe(false);
      expect(avatar.querySelector(":scope > .badge")).toBe(initialBadge);

      // Status transitions to waiting -> badge node replaces and returns true.
      expect(updateRowAvatar!(avatar as unknown as HTMLElement, { ...baseRow, badge: "waiting" })).toBe(true);
      const nextBadge = avatar.querySelector(":scope > .badge");
      expect(nextBadge).not.toBe(initialBadge);
      expect(nextBadge?.classList.contains("waiting")).toBe(true);
    });
  });

  test("#15 appUpdateAsk renders 2.5px bottom progress track and busy spinner while downloading", async () => {
    await withTestEnv(({ doc }) => {
      const savedWatch = Desk.appUpdate;
      const listeners: Array<(s: AppUpdateState) => void> = [];
      const savedOn = events.appUpdateChanged.on;
      let currentHandler: ((s: AppUpdateState) => void) | null = null;
      (events.appUpdateChanged as { on: (fn: (s: AppUpdateState) => void) => () => void }).on = (fn) => {
        listeners.push(fn);
        currentHandler = fn;
        return () => {};
      };
      Desk.appUpdate = async () => ({
        phase: "installing", version: "2.0.0", current: "1.9.0", notes: "", reason: "", error: "",
        checkedAt: 0, downloaded: 50, total: 100,
      });
      try {
        const sidebar = doc.createElement("aside");
        const symbol = async () => doc.createElement("span") as unknown as HTMLElement;
        const ask = initAppUpdateAsk(sidebar as unknown as HTMLElement, symbol, () => {}, { getItem: () => null, setItem() {} });
        const emit = (s: AppUpdateState) => { for (const fn of listeners) fn(s); if (currentHandler && !listeners.includes(currentHandler)) currentHandler(s); };
        emit({ phase: "installing", version: "2.0.0", current: "1.9.0", notes: "", reason: "", error: "", checkedAt: 0, downloaded: 50, total: 100 });
        ask.update(true);

        const capsule = sidebar.querySelector("#app-update-ask")!;
        const track = capsule.querySelector(".app-update-progress");
        const fill = capsule.querySelector(".app-update-progress-fill");
        const btn = capsule.querySelector(".star-ask-star");
        expect(track).not.toBeNull();
        expect(track!.hidden).toBe(false);
        expect(fill!.style.width).toBe("50%");
        expect(btn!.getAttribute("aria-busy")).toBe("true");
        expect(btn!.querySelector(".button-spinner")).not.toBeNull();

        // Indeterminate download when total === 0.
        emit({ phase: "installing", version: "2.0.0", current: "1.9.0", notes: "", reason: "", error: "", checkedAt: 0, downloaded: 0, total: 0 });
        ask.update(true);
        expect(track!.classList.contains("app-update-progress-indeterminate")).toBe(true);
      } finally {
        Desk.appUpdate = savedWatch;
        (events.appUpdateChanged as { on: typeof savedOn }).on = savedOn;
      }
    });
  });

  test("#16 double-clicking sidebar resizer resets width preference back to default (400)", async () => {
    await withTestEnv(async ({ doc }) => {
      localStorage.setItem(sidebarMod.SIDEBAR_WIDTH_KEY, "460");
      const sidebar = doc.createElement("aside");
      const compact = { matches: false, addEventListener() {}, removeEventListener() {} } as unknown as MediaQueryList;
      await sidebarMod.initSidebarRail(
        sidebar as unknown as HTMLElement,
        () => {},
        () => {},
        async () => doc.createElement("span") as unknown as HTMLElement,
        compact,
      );
      const handle = doc.body.querySelector(".sidebar-resizer")!;
      expect(doc.documentElement.style.getPropertyValue("--sidebar-width-preference")).toBe("460px");
      expect(typeof handle.ondblclick).toBe("function");
      handle.ondblclick!();
      expect(doc.documentElement.style.getPropertyValue("--sidebar-width-preference")).toBe("400px");
      expect(handle.getAttribute("aria-valuenow")).toBe("400");
    });
  });

  test("#20 ServerUpdateSettings updates running progress bars in place and renders active Check step as indeterminate (not static 100%)", async () => {
    await withTestEnv(async ({ win }) => {
      const savedRead = Desk.settingsServerUpdate;
      let due: (() => void) | null = null;
      win.setTimeout = (f: () => void) => { due = f; return 0; };
      let snapshot = JSON.stringify({
        known: true, version: "0.9.5", flow: "running", code: "", message: "", forbidden: false, restartLater: false, missing: [],
        attempt: { from: "0.9.5", to: "0.9.6", phase: "downloading", bytes_done: 2 * 1048576, bytes_total: 10 * 1048576 },
      });
      Desk.settingsServerUpdate = async () => snapshot;
      try {
        const card = new ServerUpdateSettings(() => {});
        card.setScope("tok-1", "dev");
        await settle();

        const root = card.root as unknown as TestElement;
        const bars1 = root.querySelectorAll(".progress");
        expect(bars1.length).toBe(3);
        expect(bars1[0]!.getAttribute("aria-valuenow")).toBe("20");
        expect((bars1[0]!.firstElementChild as TestElement).style.width).toBe("20%");

        // Tick 2: download reaches 70% — exact same .progress DOM nodes must be preserved!
        snapshot = JSON.stringify({
          known: true, version: "0.9.5", flow: "running", code: "", message: "", forbidden: false, restartLater: false, missing: [],
          attempt: { from: "0.9.5", to: "0.9.6", phase: "downloading", bytes_done: 7 * 1048576, bytes_total: 10 * 1048576 },
        });
        due?.();
        await settle();
        const bars2 = root.querySelectorAll(".progress");
        expect(bars2[0]).toBe(bars1[0]);
        expect(bars2[1]).toBe(bars1[1]);
        expect(bars2[2]).toBe(bars1[2]);
        expect(bars2[0]!.getAttribute("aria-valuenow")).toBe("70");
        expect((bars2[0]!.firstElementChild as TestElement).style.width).toBe("70%");

        // Tick 3: phase enters "verifying" (Check step) — Check MUST be indeterminate (null), NOT static 100%!
        snapshot = JSON.stringify({
          known: true, version: "0.9.5", flow: "running", code: "", message: "", forbidden: false, restartLater: false, missing: [],
          attempt: { from: "0.9.5", to: "0.9.6", phase: "verifying", bytes_done: 10 * 1048576, bytes_total: 10 * 1048576 },
        });
        due?.();
        await settle();
        const bars3 = root.querySelectorAll(".progress");
        expect(bars3[1]).toBe(bars1[1]);
        expect(bars3[0]!.getAttribute("aria-valuenow")).toBe("100");
        expect(bars3[1]!.classList.contains("progress-indeterminate")).toBe(true);
        expect(bars3[1]!.getAttribute("aria-valuenow")).toBeNull();
        expect(bars3[2]!.getAttribute("aria-valuenow")).toBe("0");
      } finally {
        Desk.settingsServerUpdate = savedRead;
      }
    });
  });

  test("#20 AppUpdateSettings preserves progress bar DOM node across installing ticks", async () => {
    await withTestEnv(() => {
      const updateProgressBar = Reflect.get(spinnerMod, "updateProgressBar");
      expect(typeof updateProgressBar).toBe("function");

      const card = new AppUpdateSettings(() => {});
      const root = card.root as unknown as TestElement;
      const setState = (s: AppUpdateState) => {
        Reflect.set(card, "state", s);
        card.render();
      };
      setState({ phase: "installing", version: "2.1.0", current: "2.0.0", notes: "", reason: "", error: "", checkedAt: 0, downloaded: 25, total: 100 });
      const bar1 = root.querySelector(".progress");
      expect(bar1).not.toBeNull();
      expect(bar1!.getAttribute("aria-valuenow")).toBe("25");

      setState({ phase: "installing", version: "2.1.0", current: "2.0.0", notes: "", reason: "", error: "", checkedAt: 0, downloaded: 80, total: 100 });
      const bar2 = root.querySelector(".progress");
      expect(bar2).toBe(bar1);
      expect(bar2!.getAttribute("aria-valuenow")).toBe("80");
      expect((bar2!.firstElementChild as TestElement).style.width).toBe("80%");
    });
  });

  test("#21 codeField animates digit pop-in and horizontal error shake (respecting holds-still)", async () => {
    await withTestEnv(({ setStill }) => {
      const cf = codeFieldMod.codeField("Code", "Approval code") as unknown as {
        field: TestElement;
        input: TestElement;
        slots: () => void;
        shake?: () => void;
        close: () => void;
      };
      expect(typeof cf.shake).toBe("function");

      cf.input.value = "4";
      cf.slots();
      const firstDigit = cf.field.querySelector(".web-access-digit");
      expect(firstDigit).not.toBeNull();
      expect(firstDigit!.textContent).toBe("4");
      expect(firstDigit!.animations.length).toBe(1);

      const boxes = cf.field.querySelector(".web-access-boxes")!;
      cf.shake!();
      expect(boxes.animations.length).toBe(1);

      // Under holds-still, shake must not animate.
      setStill(true);
      cf.shake!();
      expect(boxes.animations.length).toBe(1);
      cf.close();
    });
  });

  test("#24 lerpWaveformLevel smooths 10fps jumps at 60fps and snaps under reduced motion; dictation.css uses var(--font-machine)", () => {
    const lerpWaveformLevel = Reflect.get(dictation, "lerpWaveformLevel") as ((cur: number, target: number, dt: number, smooth: boolean) => number) | undefined;
    expect(typeof lerpWaveformLevel).toBe("function");

    const mid = lerpWaveformLevel!(0, 1, 16, true);
    expect(mid).toBeGreaterThan(0.1);
    expect(mid).toBeLessThan(0.5);
    expect(lerpWaveformLevel!(0, 1, 16, false)).toBe(1);

    const css = readFileSync(join(import.meta.dir, "../src/dictation.css"), "utf8");
    expect(css).toContain("var(--font-machine)");
    expect(css).not.toMatch(/font:[^;]*\bmonospace\b/);
    expect(css).toContain("recording-dot-breathe");
  });

  test("#17/#23/#25/#26 CSS upgrades use tokenized brand ink, directional Back pop, plan progress & sticky Ctrl cue", () => {
    const interactionCss = readFileSync(join(import.meta.dir, "../src/interaction.css"), "utf8");
    const styleCss = readFileSync(join(import.meta.dir, "../src/style.css"), "utf8");

    // #23: Search highlights & arrival ring use --color-brand (no --status-waiting yellow)
    expect(interactionCss).toMatch(/\.pane-find-hit\s*\{[^}]*var\(--color-brand\)/);
    expect(interactionCss).toMatch(/@keyframes\s+chat-prompt-found[\s\S]*var\(--color-brand\)/);
    // #25: Plan progress bar + subagent live spinner + tabular monospaced elapsed
    expect(interactionCss).toContain(".chat-plan-progress-fill");
    expect(interactionCss).toContain(".chat-subagent-mark .activity-spinner");
    expect(interactionCss).toContain(".chat-subagent-elapsed");
    // #26: Sticky Ctrl uses --color-brand + Ctrl+… cue + tactile keycap press
    expect(interactionCss).toMatch(/\.terminal-key-row\s+button\[aria-pressed="true"\]\s*\{[^}]*var\(--color-brand\)/);
    expect(interactionCss).toContain(".terminal-ctrl-cue");
    expect(interactionCss).toContain("scale(0.93)");
    // #17: Directional Back pop animation for Host Home
    expect(styleCss).toContain("@keyframes motion-pop");
    expect(styleCss).toContain(".popping > .detail");
    // #14: Sliding session thumb
    expect(styleCss).toContain(".session-thumb");
  });

  test("#13 P1 regression: agentRow is synchronous and renderRows checks generation before patching attached rows", () => {
    const mainTs = readFileSync(join(import.meta.dir, "../src/main.ts"), "utf8");
    const agentRowIdx = mainTs.indexOf("function agentRow(");
    expect(agentRowIdx).toBeGreaterThan(-1);
    expect(mainTs.slice(Math.max(0, agentRowIdx - 12), agentRowIdx)).not.toContain("async");

    const renderStart = mainTs.indexOf("async function renderRows()");
    const renderEnd = mainTs.indexOf("let rowsGeneration = 0;", renderStart);
    expect(renderStart).toBeGreaterThan(-1);
    expect(renderEnd).toBeGreaterThan(renderStart);
    const body = mainTs.slice(renderStart, renderEnd);

    const terminalAwait = body.indexOf("await terminalRows(");
    const guardIdx = body.indexOf("if (generation !== rowsGeneration) return; // a newer render won");
    const patchIdx = body.indexOf("agentRow(");
    const reconcileIdx = body.indexOf("reconcileChildren(rowsEl, nodes)");

    expect(terminalAwait).toBeGreaterThan(-1);
    expect(guardIdx).toBeGreaterThan(terminalAwait);
    expect(patchIdx).toBeGreaterThan(guardIdx);
    expect(reconcileIdx).toBeGreaterThan(patchIdx);
    // No await between the final generation guard and reconcileChildren.
    expect(body.slice(guardIdx, reconcileIdx)).not.toContain("await ");
  });
});

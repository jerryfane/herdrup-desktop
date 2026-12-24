import { expect, test } from "bun:test";
import { initAndroidBack } from "../src/androidBack";

function makeFakeEnv() {
  const listeners = new Map<string, Set<() => void>>();
  const stack: unknown[] = [{ root: true }];
  let idx = 0;

  const win = {
    history: {
      pushState(state: unknown) {
        stack.splice(idx + 1);
        stack.push(state);
        idx = stack.length - 1;
      },
      back() {
        if (idx > 0) {
          idx--;
          for (const fn of [...(listeners.get("popstate") ?? [])]) fn();
        }
      },
    } as unknown as History,
    addEventListener(type: string, fn: () => void) {
      let set = listeners.get(type);
      if (!set) listeners.set(type, set = new Set());
      set.add(fn);
    },
    removeEventListener(type: string, fn: () => void) {
      listeners.get(type)?.delete(fn);
    },
    canGoBack: () => idx > 0,
    triggerSystemBack: () => {
      if (idx > 0) {
        idx--;
        for (const fn of [...(listeners.get("popstate") ?? [])]) fn();
      }
    },
  };

  const classes = new Set<string>();
  const doc = {
    documentElement: {
      classList: {
        add: (c: string) => classes.add(c),
        remove: (c: string) => classes.delete(c),
        contains: (c: string) => classes.has(c),
      },
    },
    body: {
      addEventListener() {},
      removeEventListener() {},
    },
  } as unknown as Document;

  return { win, doc, classes };
}

test("initAndroidBack closes topmost dialog, then detail view, then clears history guard", () => {
  const { win, doc, classes } = makeFakeEnv();
  let detailOpen = false;
  let detailClosedCount = 0;
  const dialogs: Array<{ closed: boolean; close(): void }> = [];

  const ctl = initAndroidBack(
    {
      openDialogs: () => dialogs.filter(d => !d.closed) as unknown as HTMLDialogElement[],
      detailOpen: () => detailOpen,
      closeDetail: () => {
        detailOpen = false;
        detailClosedCount++;
      },
    },
    { enabled: true, win, doc, observe: false },
  );

  expect(classes.has("platform-android")).toBe(true);
  expect(win.canGoBack()).toBe(false);

  // Open detail view -> guard entry pushed so WebView.canGoBack() is true.
  detailOpen = true;
  ctl.sync();
  expect(win.canGoBack()).toBe(true);

  // Open a dialog over detail view -> back closes the dialog first, keeps guard for detail.
  const d1 = { closed: false, close() { this.closed = true; } };
  dialogs.push(d1);
  ctl.sync();
  win.triggerSystemBack();
  expect(d1.closed).toBe(true);
  expect(detailOpen).toBe(true);
  expect(win.canGoBack()).toBe(true);

  // Second back closes detail view -> guard clears so next back leaves the app.
  win.triggerSystemBack();
  expect(detailOpen).toBe(false);
  expect(detailClosedCount).toBe(1);
  expect(win.canGoBack()).toBe(false);

  // Programmatic close of detail clears the guard without invoking closeDetail.
  detailOpen = true;
  ctl.sync();
  expect(win.canGoBack()).toBe(true);
  detailOpen = false;
  ctl.sync();
  expect(win.canGoBack()).toBe(false);
  expect(detailClosedCount).toBe(1);

  ctl.dispose();
  expect(classes.has("platform-android")).toBe(false);
});

test("initAndroidBack is a no-op when disabled (desktop and web guests)", () => {
  const { win, doc, classes } = makeFakeEnv();
  const ctl = initAndroidBack(
    { openDialogs: () => [], detailOpen: () => true, closeDetail: () => {} },
    { enabled: false, win, doc, observe: false },
  );
  ctl.sync();
  expect(classes.has("platform-android")).toBe(false);
  expect(win.canGoBack()).toBe(false);
  ctl.dispose();
});

test("initAndroidBack observes subtree for nested dialog open attribute changes", () => {
  const { win, doc } = makeFakeEnv();
  let observedOpts: MutationObserverInit | undefined;
  let callback: MutationCallback | undefined;
  const origObserver = globalThis.MutationObserver;
  class FakeObserver {
    constructor(cb: MutationCallback) { callback = cb; }
    observe(_target: Node, opts?: MutationObserverInit) { observedOpts = opts; }
    disconnect() {}
    takeRecords() { return []; }
  }
  (globalThis as unknown as { MutationObserver: typeof MutationObserver }).MutationObserver =
    FakeObserver as unknown as typeof MutationObserver;
  try {
    let dialogOpen = false;
    const ctl = initAndroidBack(
      {
        openDialogs: () => (dialogOpen ? [{ close() { dialogOpen = false; } } as unknown as HTMLDialogElement] : []),
        detailOpen: () => false,
        closeDetail: () => {},
      },
      { enabled: true, win, doc, observe: true },
    );
    expect(observedOpts?.subtree).toBe(true);
    expect(observedOpts?.attributeFilter).toContain("open");
    expect(win.canGoBack()).toBe(false);

    dialogOpen = true;
    callback?.([], {} as MutationObserver);
    expect(win.canGoBack()).toBe(true);

    win.triggerSystemBack();
    expect(dialogOpen).toBe(false);
    expect(win.canGoBack()).toBe(false);
    ctl.dispose();
  } finally {
    (globalThis as unknown as { MutationObserver: typeof MutationObserver }).MutationObserver = origObserver;
  }
});

test("initAndroidBack respects dialogs that prevent cancel and re-arms guard", () => {
  const { win, doc } = makeFakeEnv();
  let closed = false;
  const dialog = {
    close() { closed = true; },
    dispatchEvent(ev: Event) {
      ev.preventDefault();
      return !ev.defaultPrevented;
    },
  } as unknown as HTMLDialogElement;

  const ctl = initAndroidBack(
    {
      openDialogs: () => (closed ? [] : [dialog]),
      detailOpen: () => false,
      closeDetail: () => {},
    },
    { enabled: true, win, doc, observe: false },
  );

  expect(win.canGoBack()).toBe(true);
  win.triggerSystemBack();
  expect(closed).toBe(false);
  expect(win.canGoBack()).toBe(true);
  ctl.dispose();
});

test("initAndroidBack never traps Back on root connect screen when detailOpen is false", () => {
  const { win, doc } = makeFakeEnv();
  const ctl = initAndroidBack(
    { openDialogs: () => [], detailOpen: () => false, closeDetail: () => {} },
    { enabled: true, win, doc, observe: false },
  );
  expect(win.canGoBack()).toBe(false);
  ctl.sync();
  expect(win.canGoBack()).toBe(false);
  ctl.dispose();
});

test("initAndroidBack keeps guard armed when a new layer opens before async history.back popstate arrives", () => {
  const listeners = new Map<string, Set<() => void>>();
  const stack: unknown[] = [{ root: true }];
  let idx = 0;
  const pendingPops: Array<() => void> = [];

  const win = {
    history: {
      pushState(state: unknown) {
        stack.splice(idx + 1);
        stack.push(state);
        idx = stack.length - 1;
      },
      back() {
        // Real browser history.back() schedules an async traversal to the
        // target entry (idx - 1), which lands at targetIdx even if pushState
        // was called before popstate fired.
        const targetIdx = Math.max(0, idx - 1);
        pendingPops.push(() => {
          if (idx !== targetIdx) {
            idx = targetIdx;
            for (const fn of [...(listeners.get("popstate") ?? [])]) fn();
          }
        });
      },
    } as unknown as History,
    addEventListener(type: string, fn: () => void) {
      let set = listeners.get(type);
      if (!set) listeners.set(type, set = new Set());
      set.add(fn);
    },
    removeEventListener(type: string, fn: () => void) {
      listeners.get(type)?.delete(fn);
    },
    canGoBack: () => idx > 0,
    triggerSystemBack: () => {
      if (idx > 0) {
        idx--;
        for (const fn of [...(listeners.get("popstate") ?? [])]) fn();
      }
    },
    flushPendingPop: () => {
      const fn = pendingPops.shift();
      fn?.();
    },
  };
  const doc = {
    documentElement: { classList: { add() {}, remove() {}, contains: () => false } },
    body: { addEventListener() {}, removeEventListener() {} },
  } as unknown as Document;

  let detailOpen = true;
  const dialogs: Array<{ closed: boolean; close(): void }> = [];
  const ctl = initAndroidBack(
    {
      openDialogs: () => dialogs.filter(d => !d.closed) as unknown as HTMLDialogElement[],
      detailOpen: () => detailOpen,
      closeDetail: () => { detailOpen = false; },
    },
    { enabled: true, win, doc, observe: false },
  );
  expect(win.canGoBack()).toBe(true);

  // Close layer 1 (schedules async history.back), then immediately open layer 2 before popstate arrives.
  detailOpen = false;
  ctl.sync();
  const d2 = { closed: false, close() { this.closed = true; } };
  dialogs.push(d2);
  ctl.sync();

  // Pending popstate from closing layer 1 now arrives -> must re-arm guard for d2.
  win.flushPendingPop();
  expect(d2.closed).toBe(false);
  expect(win.canGoBack()).toBe(true);

  // System Back now dismisses d2 cleanly instead of leaving the app.
  win.triggerSystemBack();
  expect(d2.closed).toBe(true);
  win.flushPendingPop();
  expect(win.canGoBack()).toBe(false);
  ctl.dispose();
});

import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, test } from "bun:test";
import postcss from "postcss";
import { showAnchoredDialog } from "../src/anchoredDialog";
import { FakeDocument, FakeElement } from "./fakeDom";

const G = globalThis as Record<string, unknown>;
const saved: Record<string, unknown> = {};
let doc: FakeDocument;

beforeEach(() => {
  doc = new FakeDocument();
  const globals: Record<string, unknown> = {
    document: doc,
    window: Object.assign(doc.defaultView, { setTimeout, clearTimeout, setInterval, clearInterval, devicePixelRatio: 1 }),
    HTMLElement: FakeElement,
    addEventListener: doc.defaultView.addEventListener.bind(doc.defaultView),
    removeEventListener: doc.defaultView.removeEventListener.bind(doc.defaultView),
    devicePixelRatio: 1,
    innerWidth: 1200,
    innerHeight: 800,
    CSS: { escape: (text: string) => text },
    getComputedStyle: () => ({ getPropertyValue: () => "" }),
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    mygo: { callWith(method: string, args: unknown[]) { return this.call(method, ...args); }, call: () => new Promise(() => {}), on: () => () => {}, once: () => () => {} },
  };
  for (const [k, v] of Object.entries(globals)) {
    saved[k] = G[k];
    G[k] = v;
  }
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) G[k] = v;
  for (const k of Object.keys(saved)) delete saved[k];
});

function makePopoverDialog() {
  const d = doc.createElement("dialog") as FakeElement & { show?: () => void; tabIndex?: number };
  d.show = () => { d.open = true; };
  const origQS = d.querySelector.bind(d);
  d.querySelector = (sel: string) => {
    if (sel.includes("button:not(:disabled)")) {
      return d.all().find(n => n !== d && n.tagName === "button" && !n.disabled) ?? null;
    }
    return origQS(sel);
  };
  return d;
}

test("Focus=F1: showAnchoredDialog focuses dialog container on pointer open (focusFirst: false) and first button on keyboard open", () => {
  const anchor = doc.createElement("button");
  doc.body.append(anchor);

  const pointerDialog = makePopoverDialog();
  const rowBtn = doc.createElement("button");
  rowBtn.textContent = "Row 1";
  pointerDialog.append(rowBtn);

  showAnchoredDialog(pointerDialog as unknown as HTMLDialogElement, anchor as unknown as HTMLElement, true, () => {}, { focusFirst: false });
  expect(pointerDialog.tabIndex).toBe(-1);
  expect(doc.activeElement).toBe(pointerDialog);
  expect(doc.activeElement).not.toBe(rowBtn);
  pointerDialog.close();

  const kbDialog = makePopoverDialog();
  const kbBtn = doc.createElement("button");
  kbBtn.textContent = "Row 1";
  kbDialog.append(kbBtn);

  showAnchoredDialog(kbDialog as unknown as HTMLDialogElement, anchor as unknown as HTMLElement, true, () => {}, { focusFirst: true });
  expect(doc.activeElement).toBe(kbBtn);
  kbDialog.close();
});

test("MarkRead=P3: promptLog renders full-width row with unread dot in age slot and circular icon-only Mark read button", async () => {
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  let markedArgs: unknown[] | null = null;
  G.mygo = {
    callWith(method: string, args: unknown[]) { return this.call(method, ...args); },
    on: (name: string, l: (payload: unknown) => void) => {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name)!.add(l);
      return () => listeners.get(name)?.delete(l);
    },
    once: () => () => {},
    call: (method: string, ...args: unknown[]) => {
      if (method === "Desk.PromptLog") {
        return Promise.resolve({
          machineID: "m1",
          session: "default",
          open: 0,
          unread: 1,
          revision: 1,
          entries: [{
            id: "p1",
            author: "owner",
            created_unix_ms: Date.now() - 120_000,
            needs_you: false,
            pane_id: "w1:p1",
            terminal_id: "t1",
            state: "replied",
            via: "chat",
            text: "Ship UI picks",
            reply: "Done",
            read: false,
          }],
        });
      }
      if (method === "Desk.PromptLogMarkRead") {
        markedArgs = args;
        return Promise.resolve();
      }
      if (method === "Desk.MachineStatuses" || method === "Desk.Peers") return Promise.resolve([]);
      if (method === "Symbols.Image") return Promise.resolve({ width: 12, height: 12, dataURL: "data:image/png;base64," });
      return Promise.resolve();
    },
  };

  // Patch FakeDocument.createElement so <dialog> supports show()/focusable querySelector and elements support cloneNode (symbol.ts).
  const origCreate = doc.createElement.bind(doc);
  doc.createElement = (tag: string) => {
    const node = origCreate(tag) as FakeElement & { show?: () => void; tabIndex?: number; cloneNode?: () => FakeElement };
    node.cloneNode = () => {
      const copy = origCreate(tag);
      copy.className = node.className;
      return copy;
    };
    if (tag === "dialog") {
      node.show = () => { node.open = true; };
      const origQS = node.querySelector.bind(node);
      node.querySelector = (sel: string) => {
        if (sel.includes("button:not(:disabled)")) {
          return node.all().find(n => n !== node && n.tagName === "button" && !n.disabled) ?? null;
        }
        return origQS(sel);
      };
    }
    return node;
  };

  const mod = await import("../src/promptLog");
  try {
    mod.initPromptLog(() => {}, () => null);
    const btn = (await mod.promptLogButton()) as unknown as FakeElement;
    doc.body.append(btn);
    mod.updatePromptLog(
      { phase: "connected", machine: "Home" } as never,
      {
        machineID: "m1",
        session: "default",
        board: {
          sections: [{ key: "idle", label: "Idle", rows: [{ id: "w1:p1", terminalID: "t1", title: "agy", initial: "A", tint: 1 }] }],
          archived: [],
        },
      } as never,
    );
    for (let i = 0; i < 20; i++) await Promise.resolve();

    // Mouse click (detail === 1): opens popover without focusing first button.
    btn.dispatchEvent(Object.assign(new Event("click"), { detail: 1 }));
    for (let i = 0; i < 10; i++) await Promise.resolve();

    const dialog = doc.body.all().find(n => n.tagName === "dialog")!;
    expect(dialog).toBeDefined();
    expect(doc.activeElement).toBe(dialog);

    const row = dialog.all().find(n => n.className === "prompt-log-row")!;
    const openBtn = row.all().find(n => n.className === "prompt-log-open")!;
    const ageSlot = openBtn.all().find(n => n.className === "prompt-log-age-slot")!;
    const unreadDot = ageSlot.all().find(n => n.className === "prompt-log-unread-dot")!;
    const markBtn = row.all().find(n => n.className === "prompt-log-action")!;

    expect(openBtn.tagName).toBe("button");
    expect(unreadDot.getAttribute("aria-hidden")).toBe("true");
    expect(markBtn.tagName).toBe("button");
    expect(markBtn.getAttribute("aria-label")).toBe("Mark read");
    expect(markBtn.title).toBe("Mark read");
    expect(markBtn.getAttribute("data-prompt-focus-key")).toBe("read:|p1");
    // Icon-only button: no visible "Mark read" text splitting the row.
    expect(markBtn.text()).toBe("");

    markBtn.click();
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(markedArgs).toEqual(["m1", "default", "", ["p1"], false]);
    dialog.close();
  } finally {
    // Clear the 30s poll interval and scope so promptLog never fires in later test files.
    mod.updatePromptLog({ phase: "idle" } as never, null);
  }
});

test("CSS picks: Focus=F1 inset ring, MarkRead=P3 hover swap + touch fallback, Composer=24px, Notice=N3 footer", () => {
  const parse = (rel: string) => postcss.parse(readFileSync(new URL(rel, import.meta.url), "utf8"));

  // Focus=F1 & MarkRead=P3 (src/promptLog.css)
  const promptCss = parse("../src/promptLog.css");
  let sectionGap = "";
  let insetRing = false;
  let actionFocusClobbersPosition = false;
  let actionAbsolute = false;
  let touchFallback = false;
  promptCss.walkRules(rule => {
    if (rule.selector === ".prompt-log-section") {
      rule.walkDecls("gap", d => { sectionGap = d.value; });
    }
    if (rule.selector.includes(".prompt-log-open") && rule.selector.includes(":focus-visible")) {
      let hasOffset = false;
      rule.walkDecls("outline-offset", d => { if (d.value.includes("-1 * var(--size-focus-ring)")) hasOffset = true; });
      if (hasOffset) insetRing = true;
      if (rule.selector.includes(".prompt-log-action")) {
        rule.walkDecls("position", d => { if (d.value === "relative") actionFocusClobbersPosition = true; });
      }
    }
    if (rule.selector === ".prompt-log-action" && rule.parent?.type === "root") {
      rule.walkDecls("position", d => { if (d.value === "absolute") actionAbsolute = true; });
    }
  });
  promptCss.walkAtRules("media", at => {
    if (at.params.includes("hover: none")) {
      at.walkRules(r => {
        if (r.selector.includes(".prompt-log-open")) {
          r.walkDecls("padding-right", d => { if (d.value === "40px") touchFallback = true; });
        }
      });
    }
  });
  expect(sectionGap).toBe("var(--space-stack-tight)");
  expect(insetRing).toBe(true);
  expect(actionAbsolute).toBe(true);
  expect(actionFocusClobbersPosition).toBe(false);
  expect(touchFallback).toBe(true);

  // Composer=24px (src/components/forms.css)
  const formsCss = parse("../src/components/forms.css");
  let composerRadius = "";
  formsCss.walkRules(rule => {
    if (rule.selector === ":is(.chat-composer, .gcard)") {
      rule.walkDecls("border-radius", d => { composerRadius = d.value; });
    }
  });
  expect(composerRadius).toBe("24px");

  // Notice=N3 (src/interaction.css)
  const interactionCss = parse("../src/interaction.css");
  let statusBottom = "";
  let chatStatusWidth = "";
  let composerLinesBottom = "";
  interactionCss.walkRules(rule => {
    if (rule.selector === ".interaction-body > .interaction-status") {
      rule.walkDecls("bottom", d => { statusBottom = d.value; });
    }
    if (rule.selector === '.interaction-body[data-mode="chat"] > .interaction-status') {
      rule.walkDecls("width", d => { chatStatusWidth = d.value; });
    }
    if (rule.selector === ".interaction-body > .composer-lines") {
      rule.walkDecls("bottom", d => { composerLinesBottom = d.value; });
    }
  });
  expect(statusBottom).toBe("0");
  expect(chatStatusWidth).toContain("var(--gram-column, 720px) - 24px");
  expect(composerLinesBottom).toBe("var(--note-height, 0px)");
});

test("Host list: outer host-home-row corners match host-home-rows card radius so connecting/focus rings are not clipped", () => {
  const hostsCss = postcss.parse(readFileSync(new URL("../src/hosts.css", import.meta.url), "utf8"));
  let cardRadius = "";
  let firstTopLeft = "";
  let firstTopRight = "";
  let lastBottomLeft = "";
  let lastBottomRight = "";
  hostsCss.walkRules(rule => {
    if (rule.selector === ".host-home-rows") {
      rule.walkDecls("border-radius", d => { cardRadius = d.value; });
    }
    if (rule.selector.includes(".host-home-rows > .host-home-row:nth-child(1")) {
      rule.walkDecls("border-top-left-radius", d => { firstTopLeft = d.value; });
      rule.walkDecls("border-top-right-radius", d => { firstTopRight = d.value; });
    }
    if (rule.selector.includes(".host-home-rows > .host-home-row:nth-last-child(1")) {
      rule.walkDecls("border-bottom-left-radius", d => { lastBottomLeft = d.value; });
      rule.walkDecls("border-bottom-right-radius", d => { lastBottomRight = d.value; });
    }
  });
  expect(cardRadius).toBe("18px");
  expect(firstTopLeft).toBe(cardRadius);
  expect(firstTopRight).toBe(cardRadius);
  expect(lastBottomLeft).toBe(cardRadius);
  expect(lastBottomRight).toBe(cardRadius);
});

import { afterAll, beforeAll, beforeEach, expect, mock, setDefaultTimeout, test } from "bun:test";
setDefaultTimeout(20_000);
import { Terminal } from "@xterm/xterm";
import { FakeDocument, FakeElement } from "./fakeDom";
import { importPage } from "./importPage";
import type * as Interaction from "../src/interaction";
import type * as PromptLog from "../src/promptLog";
import { forgetChats } from "../src/chatMemory";
import * as chatMarkdown from "../src/chatMarkdown";
import type { AgentTarget } from "../src/mygo";

mock.module("../src/chatMarkdown", () => ({
 ...chatMarkdown,
 markdown: (text: string) => {
  const body = document.createElement("div");
  body.className = "chat-markdown";
  body.textContent = text;
  return body;
 },
}));

const doc = new FakeDocument();
const G = globalThis as Record<string, unknown>;
const saved: Record<string, unknown> = {};
const stored = new Map<string, string>();
let answers: Record<string, (...args: unknown[]) => unknown> = {};
let pageMod: typeof Interaction;
let promptLogMod: typeof PromptLog;
let glideDurationCSS = "300ms";
let toolbarHeightPx = 0;

async function settle() {
 for (let i = 0; i < 40; i++) await new Promise<void>(resolve => setImmediate(resolve));
}

beforeAll(async () => {
 const origCreate = doc.createElement.bind(doc);
 doc.createElement = (tag: string) => {
  const node = origCreate(tag);
  (node as unknown as { cloneNode: () => FakeElement }).cloneNode = () => {
   const copy = origCreate(tag);
   copy.className = node.className;
   return copy;
  };
  const classes = () => new Set(node.className.split(" ").filter(Boolean));
  (node as unknown as { classList: Record<string, unknown> }).classList = {
   add: (...names: string[]) => {
    const s = classes();
    for (const n of names) s.add(n);
    node.className = [...s].join(" ");
   },
   remove: (...names: string[]) => {
    const s = classes();
    for (const n of names) s.delete(n);
    node.className = [...s].join(" ");
   },
   toggle: (name: string, force?: boolean) => {
    const s = classes();
    const on = force === undefined ? !s.has(name) : force;
    if (on) s.add(name); else s.delete(name);
    node.className = [...s].join(" ");
    return on;
   },
   contains: (name: string) => classes().has(name),
  };
  const origRemove = node.remove.bind(node);
  node.remove = () => {
   origRemove();
   if (doc.activeElement && !doc.activeElement.connected()) doc.activeElement = doc.body;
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

 const globals: Record<string, unknown> = {
  document: doc,
  HTMLElement: FakeElement,
  HTMLButtonElement: class {},
  HTMLDetailsElement: class {},
  HTMLInputElement: class {},
  Node: FakeElement,
  window: Object.assign(doc.defaultView, {
   setTimeout,
   clearTimeout,
   setInterval,
   clearInterval,
   devicePixelRatio: 1,
   innerWidth: 1200,
   innerHeight: 800,
  }),
  innerWidth: 1200,
  innerHeight: 800,
  devicePixelRatio: 1,
  localStorage: {
   getItem: (k: string) => stored.get(k) ?? null,
   setItem: (k: string, v: string) => { stored.set(k, String(v)); },
   removeItem: (k: string) => { stored.delete(k); },
  },
  getComputedStyle: () => ({
   getPropertyValue: (name: string) => {
    if (name === "--motion-glide-duration") return glideDurationCSS;
    if (name === "--space-stack-medium") return "8px";
    return "";
   },
  }),
  CSS: { escape: (text: string) => text },
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  requestAnimationFrame: (run: () => void) => setImmediate(() => run(performance.now())),
  cancelAnimationFrame: (id: ReturnType<typeof setImmediate>) => clearImmediate(id),
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} },
  mygo: {
   call: async (method: string, ...args: unknown[]) => answers[method]?.(...args),
   on: () => () => {},
   once: () => () => {},
  },
 };
 for (const [k, v] of Object.entries(globals)) {
  saved[k] = G[k];
  G[k] = v;
 }
 pageMod = await importPage(() => import("../src/interaction"));
 promptLogMod = await importPage(() => import("../src/promptLog"));
 const detail = doc.createElement("div");
 detail.id = "detail";
 doc.body.append(detail);
 pageMod.initInteraction(detail as unknown as HTMLElement, async () => doc.createElement("span") as unknown as Element, () => {});
});

afterAll(() => {
 pageMod?.closeInteraction();
 promptLogMod?.updatePromptLog({ phase: "idle" } as never, null);
 for (const dialog of doc.body.all().filter(n => n.tagName === "dialog")) dialog.close();
 for (const [k, v] of Object.entries(saved)) {
  if (v === undefined) delete G[k];
  else G[k] = v;
 }
});

beforeEach(() => {
 pageMod.closeInteraction();
 forgetChats();
 stored.clear();
 promptLogMod.updatePromptLog({ phase: "idle" } as never, null);
 for (const dialog of doc.body.all().filter(n => n.tagName === "dialog")) dialog.close();
 for (const child of [...doc.body.children]) {
  if (child.id !== "detail") child.remove();
 }
 answers = {
  "Symbols.Image": () => ({ width: 12, height: 12, dataURL: "data:image/png;base64," }),
 };
 glideDurationCSS = "300ms";
 toolbarHeightPx = 0;
});

function installLinearLayout(scroll: FakeElement, rowHeight = 100, overrides: Record<string, number> = {}) {
 const origRect = FakeElement.prototype.getBoundingClientRect;
 const transcript = scroll.all().find(n => n.classList.contains("chat-transcript"))!;
 scroll.clientHeight = 600;
 const syncHeight = () => {
  const count = transcript.children.length;
  scroll.scrollHeight = Math.max(count * rowHeight, ...Object.values(overrides).map(v => v + rowHeight));
 };
 syncHeight();
 FakeElement.prototype.getBoundingClientRect = function (this: FakeElement) {
  if (this === scroll) return { left: 0, top: 0, right: 800, bottom: scroll.clientHeight, width: 800, height: scroll.clientHeight };
  if (this.classList.contains("interaction-toolbar")) {
   return { left: 0, top: 0, right: 800, bottom: toolbarHeightPx, width: 800, height: toolbarHeightPx };
  }
  if (this.parentElement === transcript) {
   syncHeight();
   const id = this.dataset.id ?? "";
   const idx = transcript.children.indexOf(this);
   const contentTop = id in overrides ? overrides[id]! : idx * rowHeight;
   const top = contentTop - scroll.scrollTop;
   return { left: 0, top, right: 800, bottom: top + rowHeight, width: 800, height: rowHeight };
  }
  return origRect.call(this);
 };
 return {
  syncHeight,
  restore: () => { FakeElement.prototype.getBoundingClientRect = origRect; },
 };
}

async function mountAgentChat(
 name: string,
 transcriptFn: (...args: unknown[]) => unknown,
 extraAnswers: Record<string, (...args: unknown[]) => unknown> = {},
 paneID = "p-alpha",
) {
 answers = {
  "Desk.OpenAgentView": (_target: unknown, token: unknown) => ({
   token, paneID, name, harness: "omp",
   heading: `${name} · omp`, group: "idle", status: "Idle",
   guest: false, guestGram: false, plainTerminal: false, askForm: false, topicSessions: [],
  }),
  "Desk.CloseAgentView": () => undefined,
  "Desk.ChatTranscript": transcriptFn,
  "Desk.TopicsAvailable": () => false,
  "Desk.PaneMuted": () => false,
  "Desk.SavedPrompts": () => [],
  "Desk.ComposerAttachments": () => ({ chips: [] }),
  "Desk.GuestChatAvailable": () => ({ available: true, ownerOrigin: false }),
  "Desk.State": () => ({ phase: "connected", guest: { features: { gram: false } } }),
  "Desk.MachineStatuses": () => [],
  "Desk.Peers": () => [],
  "Symbols.Image": () => ({ width: 12, height: 12, dataURL: "data:image/png;base64," }),
  ...extraAnswers,
 };
 await pageMod.selectInteraction({ machineID: "m1", session: "", paneID } as unknown as AgentTarget);
 await settle();
 const detail = doc.getElementById("detail")!;
 const scroll = detail.all().find(n => n.className === "chat-scroll")!;
 return { detail, scroll };
}

test("Agents list prompt-history icon shows cross-agent history while Agent ChatView icon shows only that open agent prompts", async () => {
 const now = Date.now();
 answers["Desk.MachineStatuses"] = () => [];
 answers["Desk.Peers"] = () => [];
 answers["Desk.PromptLog"] = () => ({
  machineID: "m1",
  session: "default",
  revision: 1,
  entries: [
   {
    id: "pl-beta", terminal_id: "t-beta", pane_id: "p-beta", agent_name: "beta",
    via: "chat", author: "owner", state: "replied", read: false, needs_you: false,
    text: "Deploy beta service", reply: "Beta deployed.",
    created_unix_ms: now - 30_000, replied_unix_ms: now - 10_000,
   },
   {
    id: "pl-alpha", terminal_id: "t-alpha", pane_id: "p-alpha", agent_name: "alpha",
    via: "chat", author: "owner", state: "replied", read: false, needs_you: false,
    text: "Cross-agent alpha log entry", reply: "Done.",
    created_unix_ms: now - 60_000, replied_unix_ms: now - 40_000,
   },
  ],
  open: 0,
  unread: 2,
  older: "",
 });

 // 1. Agents list (sidebar) icon keeps showing cross-agent "Waiting on agents" history.
 promptLogMod.initPromptLog(() => {}, () => null);
 const listClock = (await promptLogMod.promptLogButton()) as unknown as FakeElement;
 doc.body.append(listClock);
 promptLogMod.updatePromptLog(
  { phase: "connected", machine: "Home" } as never,
  {
   machineID: "m1",
   session: "default",
   board: {
    sections: [{
     key: "idle",
     label: "Idle",
     rows: [
      { id: "p-alpha", terminalID: "t-alpha", title: "alpha", initial: "A", tint: 0 },
      { id: "p-beta", terminalID: "t-beta", title: "beta", initial: "B", tint: 1 },
     ],
    }],
    archived: [],
   },
  } as never,
 );
 await settle();

 listClock.dispatchEvent(Object.assign(new Event("click"), { detail: 1 }));
 await settle();
 const listDialog = doc.body.all().find(n => n.tagName === "dialog" && n.open)!;
 expect(listDialog).toBeDefined();
 expect(listDialog.text()).toContain("Waiting on agents");
 expect(listDialog.text()).toContain("Deploy beta service");
 expect(listDialog.text()).toContain("Cross-agent alpha log entry");
 listDialog.close();

 // 2. Inside Agent `alpha` ChatView, the toolbar prompt-history icon opens ONLY `alpha`'s conversation prompts.
 const { detail } = await mountAgentChat("alpha", () => JSON.stringify({
  after: "a1",
  session_id: "s-alpha",
  entries: [
   { kind: "user", id: "u1", ts_ms: now - 120_000, text: "First alpha prompt", author: "owner" },
   { kind: "reply", id: "r1", ts_ms: now - 110_000, text: "First alpha reply", final: true },
   { kind: "user", id: "u2", ts_ms: now - 60_000, text: "Second alpha prompt", author: "owner" },
   { kind: "reply", id: "r2", ts_ms: now - 50_000, text: "Second alpha reply", final: true },
  ],
 }), { "Desk.PromptLog": answers["Desk.PromptLog"]! });

 const chatClock = detail.all().find(n => n.classList.contains("prompt-log-button"))!;
 expect(chatClock).toBeDefined();
 expect(chatClock.hidden).toBe(false);
 chatClock.dispatchEvent(Object.assign(new Event("click"), { detail: 1 }));
 await settle();

 const agentDialog = doc.body.all().find(n => n.tagName === "dialog" && n.open)!;
 expect(agentDialog).toBeDefined();
 expect(agentDialog.text()).not.toContain("Waiting on agents");
 expect(agentDialog.text()).not.toContain("Deploy beta service");
 const promptRows = agentDialog.all().filter(n => n.classList.contains("prompt-log-open"));
 expect(promptRows.map(r => r.all().find(n => n.classList.contains("prompt-log-prompt"))?.textContent)).toEqual([
  "Second alpha prompt",
  "First alpha prompt",
 ]);
 expect(agentDialog.text()).toContain("Second alpha reply");
 expect(agentDialog.text()).toContain("First alpha reply");
 agentDialog.close();
});

test("clicking a historical prompt far back in a long transcript widens the window directly and jumps straight without snapback", async () => {
 const win = G.window as { setTimeout: typeof setTimeout; clearTimeout: typeof clearTimeout };
 const realSet = win.setTimeout, realClear = win.clearTimeout;
 const pollTimers: { id: number; run: () => void; cleared: boolean }[] = [];
 let nextTimerId = 1;
 win.setTimeout = ((cb: () => void, ms?: number) => {
  if ((ms ?? 0) >= 1_000) {
   const t = { id: nextTimerId++, run: cb, cleared: false };
   pollTimers.push(t);
   return t.id as unknown as ReturnType<typeof setTimeout>;
  }
  return realSet(cb, ms);
 }) as typeof setTimeout;
 win.clearTimeout = ((id?: ReturnType<typeof setTimeout>) => {
  const found = pollTimers.find(t => t.id === (id as unknown as number));
  if (found) found.cleared = true;
  else realClear(id);
 }) as typeof clearTimeout;

 const now = Date.now();
 const entries: Record<string, unknown>[] = [];
 for (let i = 0; i < 100; i++) {
  entries.push({ kind: "user", id: `u${i}`, ts_ms: now - (200 - i * 2) * 1_000, text: `Prompt ${i}`, author: "owner" });
  entries.push({ kind: "reply", id: `r${i}`, ts_ms: now - (199 - i * 2) * 1_000, text: `Reply ${i}`, final: true });
 }
 let pollCount = 0;
 try {
  const { detail, scroll } = await mountAgentChat("alpha", (_token, after) => {
   pollCount++;
   if (after) {
    // Live follow-up poll appends a new assistant reply at the tail.
    return JSON.stringify({
     after: `a${pollCount}`,
     session_id: "s-long",
     entries: [{ kind: "reply", id: `r-live-${pollCount}`, ts_ms: now + pollCount * 1_000, text: "Late tail output", final: true }],
    });
   }
   return JSON.stringify({ after: "a1", session_id: "s-long", entries });
  });

  const layout = installLinearLayout(scroll, 100);
  try {
   // Initially only the newest ~40 rows are drawn; u5 is NOT yet rendered in DOM.
   expect(scroll.querySelector('[data-id="u5"]')).toBeNull();
   scroll.scrollTop = scroll.scrollHeight - scroll.clientHeight;

   // Open per-agent prompt history and click Prompt 5 (190 rows above the tail).
   const chatClock = detail.all().find(n => n.classList.contains("prompt-log-button"))!;
   chatClock.dispatchEvent(Object.assign(new Event("click"), { detail: 1 }));
   await settle();
   const agentDialog = doc.body.all().find(n => n.tagName === "dialog" && n.open)!;
   const targetBtn = agentDialog.all().find(n => n.classList.contains("prompt-log-open") && n.dataset.promptId === "u5")!;
   expect(targetBtn).toBeDefined();

   targetBtn.click();
   // Synchronous microtask settle only: must jump IMMEDIATELY even with 300ms glide duration!
   await Promise.resolve();
   await Promise.resolve();

   const u5Node = scroll.querySelector('[data-id="u5"]')!;
   expect(u5Node).not.toBeNull();
   const transcript = scroll.all().find(n => n.classList.contains("chat-transcript"))!;
   const u5ExpectedTop = Math.max(0, transcript.children.indexOf(u5Node) * 100 - 12);
   expect(scroll.scrollTop).toBe(u5ExpectedTop);
   expect(u5Node.classList.contains("found")).toBe(true);

   // Simulated async scroll event for the jump + live poll appending output at the tail must NOT snap back to bottom!
   (scroll as unknown as { onscroll?: () => void }).onscroll?.();
   await settle();
   expect(scroll.scrollTop).toBe(u5ExpectedTop);

   const activePoll = pollTimers.filter(t => !t.cleared).at(-1)!;
   activePoll.run();
   await settle();
   expect(pollCount).toBe(2);
   expect(scroll.querySelector('[data-id="u5"]')).not.toBeNull();
   expect(scroll.scrollTop).toBe(u5ExpectedTop);
  } finally {
   layout.restore();
  }
 } finally {
  pageMod.closeInteraction();
  win.setTimeout = realSet;
  win.clearTimeout = realClear;
 }
});

test("up-arrow prompt jump reaches an older loaded prompt far above the drawn window in one step without incremental 40-row redraws or glide lag", async () => {
 const now = Date.now();
 const entries: Record<string, unknown>[] = [
  { kind: "user", id: "u-early", ts_ms: now - 500_000, text: "Earliest owner prompt", author: "owner" },
 ];
 // 180 non-owner replies between u-early and u-recent so u-early sits 4+ RENDER_WINDOW chunks above the drawn window.
 for (let i = 0; i < 180; i++) {
  entries.push({ kind: "reply", id: `r-${i}`, ts_ms: now - (499 - i) * 1_000, text: `Step output ${i}`, final: true });
 }
 entries.push({ kind: "user", id: "u-recent", ts_ms: now - 20_000, text: "Recent owner prompt", author: "owner" });
 // Add 10 replies after u-recent so u-recent sits above the 600px viewport when at the tail.
 for (let j = 0; j < 10; j++) {
  entries.push({ kind: "reply", id: `r-tail-${j}`, ts_ms: now - (15 - j) * 1_000, text: `Tail reply ${j}`, final: true });
 }

 const { detail, scroll } = await mountAgentChat("alpha", () => JSON.stringify({
  after: "a1",
  session_id: "s-arrow",
  entries,
 }));

 const layout = installLinearLayout(scroll, 100);
 try {
  const transcript = scroll.all().find(n => n.classList.contains("chat-transcript"))!;
  expect(scroll.querySelector('[data-id="u-early"]')).toBeNull();
  expect(scroll.querySelector('[data-id="u-recent"]')).not.toBeNull();

  // Start at tail.
  layout.syncHeight();
  scroll.scrollTop = scroll.scrollHeight - scroll.clientHeight;
  (scroll as unknown as { onscroll?: () => void }).onscroll?.();

  const upArrow = detail.all().find(n => n.classList.contains("chat-jump-previous-mine"))!;
  expect(upArrow.hidden).toBe(false);

  // Tap 1: lands immediately on u-recent (no 300ms glide delay!).
  const uRecent = scroll.querySelector('[data-id="u-recent"]')!;
  const uRecentTop = transcript.children.indexOf(uRecent) * 100 - 12;
  upArrow.click();
  expect(scroll.scrollTop).toBe(uRecentTop);

  // Instrument transcript child mutations to prove jumping 180 rows back widens in ONE single draw, not 5 incremental 40-row loops!
  let childMutations = 0;
  const origInsertBefore = transcript.insertBefore.bind(transcript);
  transcript.insertBefore = function (...args: Parameters<FakeElement["insertBefore"]>) {
   childMutations++;
   return origInsertBefore(...args);
  };

  // Tap 2: jumps directly across 180 unrendered rows to u-early in ONE step!
  upArrow.click();
  const uEarly = scroll.querySelector('[data-id="u-early"]')!;
  expect(uEarly).not.toBeNull();
  const uEarlyTop = Math.max(0, transcript.children.indexOf(uEarly) * 100 - 12);
  expect(scroll.scrollTop).toBe(uEarlyTop);
  expect(uEarly.classList.contains("found")).toBe(true);
  // 181 newly drawn rows inserted once (not re-drawn 5 times in 40-row chunks; day mark + u-early + 180 replies <= 190).
  expect(childMutations).toBeLessThanOrEqual(190);
 } finally {
  layout.restore();
 }
});

test("up-arrow prompt jump does not get stuck when clamped at scrollTop 0 under a floating header or on rapid taps", async () => {
 const now = Date.now();
 toolbarHeightPx = 56;
 const { detail, scroll } = await mountAgentChat("alpha", () => JSON.stringify({
  after: "a1",
  session_id: "s-header",
  entries: [
   { kind: "user", id: "u1", ts_ms: now - 30_000, text: "First prompt", author: "owner" },
   { kind: "reply", id: "r1", ts_ms: now - 25_000, text: "First reply", final: true },
   { kind: "user", id: "u2", ts_ms: now - 20_000, text: "Second prompt", author: "owner" },
   { kind: "reply", id: "r2", ts_ms: now - 15_000, text: "Second reply", final: true },
   { kind: "user", id: "u3", ts_ms: now - 10_000, text: "Third prompt", author: "owner" },
   { kind: "reply", id: "r3", ts_ms: now - 5_000, text: "Third reply", final: true },
  ],
 }));

 const toolbar = detail.all().find(n => n.classList.contains("interaction-toolbar")) as unknown as { offsetHeight: number };
 toolbar.offsetHeight = 56;
 const layout = installLinearLayout(scroll, 100, {
  u1: 10,
  r1: 25,
  u2: 40,
  r2: 120,
  u3: 900,
  r3: 1500,
 });
 try {
  scroll.scrollHeight = 2400;
  scroll.scrollTop = 1800;
  (scroll as unknown as { onscroll?: () => void }).onscroll?.();

  const upArrow = detail.all().find(n => n.classList.contains("chat-jump-previous-mine"))!;
  const u1 = scroll.querySelector('[data-id="u1"]')!;
  const u2 = scroll.querySelector('[data-id="u2"]')!;
  const u3 = scroll.querySelector('[data-id="u3"]')!;

  // Tap 1: lands immediately on u3 (900 - 12 - 56 = 832).
  upArrow.click();
  expect(scroll.scrollTop).toBe(900 - 12 - 56);
  expect(u3.classList.contains("found")).toBe(true);

  // Rapid Tap 2: lands immediately on u2 (clamped at 0 under 56px floating header).
  u2.classList.remove("found");
  upArrow.click();
  expect(scroll.scrollTop).toBe(0);
  expect(u2.classList.contains("found")).toBe(true);

  // Rapid Tap 3 (at scrollTop 0, where u2's top 40 < floating header 56): MUST advance to u1 instead of sticking on u2!
  u1.classList.remove("found");
  u2.classList.remove("found");
  upArrow.click();
  expect(scroll.scrollTop).toBe(0);
  expect(u1.classList.contains("found")).toBe(true);
  expect(u2.classList.contains("found")).toBe(false);
 } finally {
  layout.restore();
 }
});

test("P1-1: opening the latest answered prompt preserves live tail-follow while older prompts turn it off and show down arrow", async () => {
 const win = G.window as { setTimeout: typeof setTimeout; clearTimeout: typeof clearTimeout };
 const realSet = win.setTimeout, realClear = win.clearTimeout;
 const pollTimers: { id: number; run: () => void; cleared: boolean }[] = [];
 let nextTimerId = 1;
 win.setTimeout = ((cb: () => void, ms?: number) => {
  if ((ms ?? 0) >= 1_000) {
   const t = { id: nextTimerId++, run: cb, cleared: false };
   pollTimers.push(t);
   return t.id as unknown as ReturnType<typeof setTimeout>;
  }
  return realSet(cb, ms);
 }) as typeof setTimeout;
 win.clearTimeout = ((id?: ReturnType<typeof setTimeout>) => {
  const found = pollTimers.find(t => t.id === (id as unknown as number));
  if (found) found.cleared = true;
  else realClear(id);
 }) as typeof clearTimeout;

 const now = Date.now();
 const entries: Record<string, unknown>[] = [];
 for (let i = 1; i <= 10; i++) {
  entries.push({ kind: "user", id: `u${i}`, ts_ms: now - (30 - i * 2) * 1_000, text: `Prompt ${i}`, author: "owner" });
  entries.push({ kind: "reply", id: `r${i}`, ts_ms: now - (29 - i * 2) * 1_000, text: `Reply ${i}`, final: true });
 }
 let pollCount = 0;
 try {
  const { detail, scroll } = await mountAgentChat("alpha", (_token, after) => {
   pollCount++;
   if (after) {
    return JSON.stringify({
     after: `a${pollCount}`,
     session_id: "s-tail",
     entries: [
      { kind: "reply", id: `r-live-${pollCount}a`, ts_ms: now + pollCount * 1_000, text: "New live output A", final: false },
      { kind: "reply", id: `r-live-${pollCount}b`, ts_ms: now + pollCount * 1_000 + 500, text: "New live output B", final: true },
     ],
    });
   }
   return JSON.stringify({ after: "a1", session_id: "s-tail", entries });
  });

  const layout = installLinearLayout(scroll, 100);
  try {
   layout.syncHeight();
   const initialBottom = scroll.scrollHeight - scroll.clientHeight;
   scroll.scrollTop = initialBottom;
   (scroll as unknown as { onscroll?: () => void }).onscroll?.();

   const chatClock = detail.all().find(n => n.classList.contains("prompt-log-button"))!;
   const downArrow = detail.all().find(n => n.classList.contains("chat-jump-latest"))!;

   // Pick the latest answered prompt (u10): its scroll target clamps at the bottom!
   chatClock.dispatchEvent(Object.assign(new Event("click"), { detail: 1 }));
   await settle();
   const dialog1 = doc.body.all().find(n => n.tagName === "dialog" && n.open)!;
   dialog1.all().find(n => n.classList.contains("prompt-log-open") && n.dataset.promptId === "u10")!.click();
   await settle();

   expect(scroll.querySelector('[data-id="u10"]')?.classList.contains("found")).toBe(true);
   expect(scroll.scrollTop).toBe(initialBottom);
   expect(downArrow.hidden).toBe(true);

   // Live output arrives: tail-follow MUST still be active and scroll to the new bottom!
   const prevHeight = scroll.scrollHeight;
   pollTimers.filter(t => !t.cleared).at(-1)!.run();
   await settle();
   layout.syncHeight();
   expect(scroll.scrollHeight).toBeGreaterThan(prevHeight);
   expect(scroll.scrollTop).toBeGreaterThan(initialBottom);

   // Now pick an older prompt (u1): must turn off follow and immediately show the down arrow.
   chatClock.dispatchEvent(Object.assign(new Event("click"), { detail: 1 }));
   await settle();
   const dialog2 = doc.body.all().find(n => n.tagName === "dialog" && n.open)!;
   dialog2.all().find(n => n.classList.contains("prompt-log-open") && n.dataset.promptId === "u1")!.click();
   await settle();
   expect(downArrow.hidden).toBe(false);
  } finally {
   layout.restore();
  }
 } finally {
  pageMod.closeInteraction();
  win.setTimeout = realSet;
  win.clearTimeout = realClear;
 }
});

test("P1-2: explicit history selection updates lastJumpedMineId so Up lands on u15 instead of skipping to u7", async () => {
 const now = Date.now();
 const entries: Record<string, unknown>[] = [];
 for (let i = 1; i <= 20; i++) {
  entries.push({ kind: "user", id: `u${i}`, ts_ms: now - (50 - i * 2) * 1_000, text: `Prompt ${i}`, author: "owner" });
  entries.push({ kind: "reply", id: `r${i}`, ts_ms: now - (49 - i * 2) * 1_000, text: `Reply ${i}`, final: true });
 }
 const { detail, scroll } = await mountAgentChat("alpha", () => JSON.stringify({
  after: "a1",
  session_id: "s-seq",
  entries,
 }));

 const layout = installLinearLayout(scroll, 100);
 try {
  layout.syncHeight();
  scroll.scrollTop = scroll.scrollHeight - scroll.clientHeight;
  (scroll as unknown as { onscroll?: () => void }).onscroll?.();

  const chatClock = detail.all().find(n => n.classList.contains("prompt-log-button"))!;
  const upArrow = detail.all().find(n => n.classList.contains("chat-jump-previous-mine"))!;
  const pick = async (id: string) => {
   chatClock.dispatchEvent(Object.assign(new Event("click"), { detail: 1 }));
   await settle();
   const d = doc.body.all().find(n => n.tagName === "dialog" && n.open)!;
   d.all().find(n => n.classList.contains("prompt-log-open") && n.dataset.promptId === id)!.click();
   await settle();
  };

  // Exact trigger sequence: pick(u10) -> Up (u9) -> Up (u8) -> pick(u16) -> Up (must land on u15!)
  await pick("u10");
  expect(scroll.querySelector('[data-id="u10"]')?.classList.contains("found")).toBe(true);

  upArrow.click();
  await settle();
  expect(scroll.querySelector('[data-id="u9"]')?.classList.contains("found")).toBe(true);

  upArrow.click();
  await settle();
  expect(scroll.querySelector('[data-id="u8"]')?.classList.contains("found")).toBe(true);

  await pick("u16");
  expect(scroll.querySelector('[data-id="u16"]')?.classList.contains("found")).toBe(true);

  scroll.querySelector('[data-id="u15"]')?.classList.remove("found");
  scroll.querySelector('[data-id="u7"]')?.classList.remove("found");
  upArrow.click();
  await settle();

  const transcript = scroll.all().find(n => n.classList.contains("chat-transcript"))!;
  const u15 = scroll.querySelector('[data-id="u15"]')!;
  expect(u15.classList.contains("found")).toBe(true);
  expect(scroll.querySelector('[data-id="u7"]')?.classList.contains("found")).toBe(false);
  expect(scroll.scrollTop).toBe(Math.max(0, transcript.children.indexOf(u15) * 100 - 12));
 } finally {
  layout.restore();
 }
});

test("P1-3: a pending Up search does not override a later history selection or Jump to latest", async () => {
 const now = Date.now();
 const makeRange = (from: number, to: number) => {
  const list: Record<string, unknown>[] = [];
  for (let i = from; i <= to; i++) {
   list.push({ kind: "user", id: `u${i}`, ts_ms: now - (100 - i * 2) * 1_000, text: `Prompt ${i}`, author: "owner" });
   list.push({ kind: "reply", id: `r${i}`, ts_ms: now - (99 - i * 2) * 1_000, text: `Reply ${i}`, final: true });
  }
  return list;
 };

 const deferred: Record<string, { resolve: (v: string) => void }> = {};
 const { detail, scroll } = await mountAgentChat("alpha", (_token, _after, before) => {
  if (before === "b1") {
   return new Promise<string>(resolve => { deferred.b1 = { resolve }; });
  }
  if (before === "b2") {
   return new Promise<string>(resolve => { deferred.b2 = { resolve }; });
  }
  // 25 turns (50 entries > RENDER_WINDOW) so initial checkTop does not auto-fetch b1 before Up is clicked.
  return JSON.stringify({ after: "a1", before: "b1", session_id: "s-race", entries: makeRange(20, 44) });
 });

 const layout = installLinearLayout(scroll, 100);
 try {
  glideDurationCSS = "0ms";
  layout.syncHeight();
  scroll.scrollTop = scroll.scrollHeight - scroll.clientHeight;
  (scroll as unknown as { onscroll?: () => void }).onscroll?.();

  const chatClock = detail.all().find(n => n.classList.contains("prompt-log-button"))!;
  const upArrow = detail.all().find(n => n.classList.contains("chat-jump-previous-mine"))!;
  const downArrow = detail.all().find(n => n.classList.contains("chat-jump-latest"))!;
  const transcript = scroll.all().find(n => n.classList.contains("chat-transcript"))!;
  const pick = async (id: string) => {
   chatClock.dispatchEvent(Object.assign(new Event("click"), { detail: 1 }));
   await settle();
   const d = doc.body.all().find(n => n.tagName === "dialog" && n.open)!;
   d.all().find(n => n.classList.contains("prompt-log-open") && n.dataset.promptId === id)!.click();
   await settle();
  };

  // Subcase A: Jump to oldest loaded prompt (u20), press Up (starts slow b1 RPC), then pick u40 before b1 resolves.
  expect(deferred.b1).toBeUndefined();
  await pick("u20");
  expect(deferred.b1).toBeUndefined();
  upArrow.click();
  await settle();
  expect(deferred.b1).toBeDefined();

  await pick("u40");
  const u40 = scroll.querySelector('[data-id="u40"]')!;
  const u40Top = Math.max(0, transcript.children.indexOf(u40) * 100 - 12);
  expect(scroll.scrollTop).toBe(u40Top);

  // Resolve b1 with u18..u19 and another cursor b2. Must NOT override u40!
  deferred.b1!.resolve(JSON.stringify({ after: "a1", before: "b2", session_id: "s-race", entries: makeRange(18, 19) }));
  await settle();
  expect(scroll.scrollTop).toBe(u40Top);
  expect(scroll.querySelector('[data-id="u19"]')?.classList.contains("found") ?? false).toBe(false);

  // Merged older entries MUST still appear in prompt history.
  chatClock.dispatchEvent(Object.assign(new Event("click"), { detail: 1 }));
  await settle();
  const afterMergeDialog = doc.body.all().find(n => n.tagName === "dialog" && n.open)!;
  expect(afterMergeDialog.all().some(n => n.dataset.promptId === "u18")).toBe(true);
  afterMergeDialog.close();

  // Subcase B: Jump to u18, press Up (starts slow b2 RPC), then click Jump to latest before b2 resolves.
  expect(deferred.b2).toBeUndefined();
  await pick("u18");
  upArrow.click();
  await settle();
  expect(deferred.b2).toBeDefined();

  downArrow.click();
  await settle();
  layout.syncHeight();
  const tailPos = scroll.scrollTop;
  expect(tailPos).toBeGreaterThanOrEqual(scroll.scrollHeight - scroll.clientHeight - 8);

  // Resolve b2 with u16..u17. Must NOT override Jump to latest!
  deferred.b2!.resolve(JSON.stringify({ after: "a1", session_id: "s-race", entries: makeRange(16, 17) }));
  await settle();
  expect(scroll.scrollTop).toBe(tailPos);
  expect(scroll.querySelector('[data-id="u17"]')?.classList.contains("found") ?? false).toBe(false);
 } finally {
  layout.restore();
 }
});

test("P1-4: Terminal-first cold open fetches initial transcript with loading/retry states instead of false empty, and picking lands in Chat", async () => {
 const now = Date.now();
 stored.set("chat.ompOpensIn", "terminal");
 const entries: Record<string, unknown>[] = [];
 for (let i = 1; i <= 60; i++) {
  entries.push({ kind: "user", id: `u${i}`, ts_ms: now - (130 - i * 2) * 1_000, text: `Terminal-first prompt ${i}`, author: "owner" });
  entries.push({ kind: "reply", id: `r${i}`, ts_ms: now - (129 - i * 2) * 1_000, text: `Reply ${i}`, final: true });
 }

 let transcriptCalls = 0;
 let pendingTranscript: { resolve: (v: string) => void; reject: (e: Error) => void } | null = null;
 const realOpen = Terminal.prototype.open;
 Terminal.prototype.open = function (parent: HTMLElement) {
  const screen = doc.createElement("div");
  screen.className = "xterm-screen";
  (parent as unknown as FakeElement).append(screen);
  Object.defineProperty(this, "element", { value: parent, configurable: true });
 };

 try {
  const { detail, scroll } = await mountAgentChat("alpha", (_token, after) => {
   transcriptCalls++;
   if (after) {
    return JSON.stringify({ after: "a2", session_id: "s-term", entries: [] });
   }
   return new Promise<string>((resolve, reject) => { pendingTranscript = { resolve, reject }; });
  }, {
   "Desk.StartTerminal": () => undefined,
   "Desk.StopTerminal": () => undefined,
   "Desk.ResizeTerminal": () => undefined,
   "Desk.TerminalHistory": () => JSON.stringify({ lines: [], before: "" }),
  });

  const body = detail.all().find(n => n.dataset.mode !== undefined)!;
  expect(body.dataset.mode).toBe("terminal");
  // Cold open in Terminal mode has NOT read Chat transcript yet.
  expect(transcriptCalls).toBe(0);

  // Clicking Prompt history clock while cold MUST trigger initial transcript fetch and show Loading, NOT empty!
  const chatClock = detail.all().find(n => n.classList.contains("prompt-log-button"))!;
  expect(chatClock.hidden).toBe(false);
  chatClock.dispatchEvent(Object.assign(new Event("click"), { detail: 1 }));
  await settle();

  expect(transcriptCalls).toBe(1);
  const dialog = doc.body.all().find(n => n.tagName === "dialog" && n.open)!;
  expect(dialog.text()).toContain("Loading prompts…");
  expect(dialog.text()).not.toContain("No prompts in this conversation");

  // If initial load fails, popover shows Retry instead of false empty.
  pendingTranscript!.reject(new Error("timed out"));
  pendingTranscript = null;
  await settle();
  expect(dialog.text()).toContain("Retry");
  expect(dialog.text()).not.toContain("No prompts in this conversation");

  // Clicking Retry starts a new fetch and shows Loading again.
  const retryBtn = dialog.all().find(n => n.tagName === "button" && n.text().includes("Retry"))!;
  retryBtn.click();
  await settle();
  expect(transcriptCalls).toBe(2);
  expect(dialog.text()).toContain("Loading prompts…");

  // Resolve initial page: popover populates with all 60 prompts!
  pendingTranscript!.resolve(JSON.stringify({ after: "a1", session_id: "s-term", entries }));
  pendingTranscript = null;
  await settle();
  expect(dialog.text()).toContain("Terminal-first prompt 5");
  expect(dialog.text()).toContain("Terminal-first prompt 60");

  // Selecting an older prompt (u5) switches to Chat and lands cleanly on u5!
  const layout = installLinearLayout(scroll, 100);
  try {
   dialog.all().find(n => n.classList.contains("prompt-log-open") && n.dataset.promptId === "u5")!.click();
   await settle();
   expect(body.dataset.mode).toBe("chat");
   const u5 = scroll.querySelector('[data-id="u5"]')!;
   expect(u5).not.toBeNull();
   expect(u5.classList.contains("found")).toBe(true);
   const transcript = scroll.all().find(n => n.classList.contains("chat-transcript"))!;
   expect(scroll.scrollTop).toBe(Math.max(0, transcript.children.indexOf(u5) * 100 - 12));
  } finally {
   layout.restore();
  }
 } finally {
  Terminal.prototype.open = realOpen;
 }
});

test("P2: popover surfaces older-page load failure with a working Retry button", async () => {
 const now = Date.now();
 let failOlder = true;
 const newerEntries: Record<string, unknown>[] = [];
 // 25 turns (50 entries > RENDER_WINDOW) so initial checkTop does not auto-fetch b1 before opening the popover.
 for (let i = 2; i <= 26; i++) {
  newerEntries.push({ kind: "user", id: `u${i}`, ts_ms: now - (60 - i * 2) * 1_000, text: `Newer prompt ${i}`, author: "owner" });
  newerEntries.push({ kind: "reply", id: `r${i}`, ts_ms: now - (59 - i * 2) * 1_000, text: `Newer reply ${i}`, final: true });
 }
 const { detail, scroll } = await mountAgentChat("alpha", (_token, _after, before) => {
  if (before === "b1") {
   if (failOlder) return Promise.reject(new Error("request timed out"));
   return JSON.stringify({
    after: "a1",
    session_id: "s-p2",
    entries: [
     { kind: "user", id: "u1", ts_ms: now - 120_000, text: "Older recovered prompt", author: "owner" },
     { kind: "reply", id: "r1", ts_ms: now - 110_000, text: "Older reply", final: true },
    ],
   });
  }
  return JSON.stringify({
   after: "a1",
   before: "b1",
   session_id: "s-p2",
   entries: newerEntries,
  });
 });

 const layout = installLinearLayout(scroll, 100);
 try {
  layout.syncHeight();
  scroll.scrollTop = scroll.scrollHeight - scroll.clientHeight;
  (scroll as unknown as { onscroll?: () => void }).onscroll?.();

  const chatClock = detail.all().find(n => n.classList.contains("prompt-log-button"))!;
  chatClock.dispatchEvent(Object.assign(new Event("click"), { detail: 1 }));
  await settle();

  const dialog = doc.body.all().find(n => n.tagName === "dialog" && n.open)!;
  const loadBtn = dialog.all().find(n => n.classList.contains("prompt-log-older"))!;
  expect(loadBtn.text()).toBe("Load earlier prompts");

  // First attempt fails -> MUST surface error + Retry inside the open popover (not snap back to Load earlier prompts).
  loadBtn.click();
  await settle();
  const retryBtn = dialog.all().find(n => n.classList.contains("prompt-log-older"))!;
  expect(retryBtn.text()).toContain("Couldn't load earlier prompts");
  expect(retryBtn.text()).toContain("Retry");

  // Second attempt succeeds -> Retry loads the older page and shows the recovered prompt.
  failOlder = false;
  retryBtn.click();
  await settle();
  expect(dialog.text()).toContain("Older recovered prompt");
  expect(dialog.all().find(n => n.classList.contains("prompt-log-older"))).toBeUndefined();
  dialog.close();
 } finally {
  layout.restore();
 }
});

test("P1-1 (#1083): selecting a prompt from per-agent history or cross-agent Open while Find is open closes Find and jumps to the target prompt", async () => {
 const now = Date.now();
 const entries: Record<string, unknown>[] = [];
 for (let i = 1; i <= 20; i++) {
  entries.push({ kind: "user", id: `u${i}`, ts_ms: now - (60 - i * 2) * 1_000, text: `Prompt ${i}`, author: "owner" });
  entries.push({ kind: "reply", id: `r${i}`, ts_ms: now - (59 - i * 2) * 1_000, text: `Reply ${i}`, final: true });
 }
 let pollNum = 0;
 const { detail, scroll } = await mountAgentChat("alpha", (_token, after) => {
  pollNum++;
  if (after) return JSON.stringify({ after: `a${pollNum}`, session_id: "s-find", entries: [] });
  return JSON.stringify({ after: "a1", session_id: "s-find", entries });
 });

 const layout = installLinearLayout(scroll, 100);
 try {
  const transcript = scroll.all().find(n => n.classList.contains("chat-transcript"))!;
  const toolbar = detail.all().find(n => n.classList.contains("interaction-toolbar"))!;
  const findBar = detail.all().find(n => n.classList.contains("pane-find"))!;
  const chatClock = detail.all().find(n => n.classList.contains("prompt-log-button"))!;

  layout.syncHeight();
  const tailScroll = scroll.scrollHeight - scroll.clientHeight;
  scroll.scrollTop = tailScroll;
  (scroll as unknown as { onscroll?: () => void }).onscroll?.();

  // Subcase A: Per-agent prompt history selection while Find is open must close Find AND jump/highlight u3.
  expect(pageMod.openInteractionFind()).toBe(true);
  expect(findBar.hidden).toBe(false);
  expect(toolbar.dataset.findOpen).toBe("true");

  chatClock.dispatchEvent(Object.assign(new Event("click"), { detail: 1 }));
  await settle();
  const dialog = doc.body.all().find(n => n.tagName === "dialog" && n.open)!;
  dialog.all().find(n => n.classList.contains("prompt-log-open") && n.dataset.promptId === "u3")!.click();
  await settle();

  const u3 = scroll.querySelector('[data-id="u3"]')!;
  const u3ExpectedTop = Math.max(0, transcript.children.indexOf(u3) * 100 - 12);
  expect(findBar.hidden).toBe(true);
  expect(toolbar.dataset.findOpen).toBe("false");
  expect(u3.classList.contains("found")).toBe(true);
  expect(scroll.scrollTop).toBe(u3ExpectedTop);

  // Subcase B: Cross-agent Open (selectInteraction with OpenedPrompt) while Find is open must close Find AND jump/highlight u7.
  scroll.scrollTop = tailScroll;
  (scroll as unknown as { onscroll?: () => void }).onscroll?.();
  expect(pageMod.openInteractionFind()).toBe(true);
  expect(findBar.hidden).toBe(false);
  expect(toolbar.dataset.findOpen).toBe("true");

  const u7Ts = now - (60 - 7 * 2) * 1_000;
  await pageMod.selectInteraction(
   { machineID: "m1", session: "", paneID: "p-alpha" } as unknown as AgentTarget,
   undefined,
   false,
   {
    text: "Prompt 7",
    text_truncated: false,
    created_unix_ms: u7Ts - 1_000,
    via: "chat",
    author: "owner",
    state: "replied",
    replied_unix_ms: u7Ts + 5_000,
    reply: "Reply 7",
    twinned: false,
   },
  );
  await settle();

  const u7 = scroll.querySelector('[data-id="u7"]')!;
  const u7ExpectedTop = Math.max(0, transcript.children.indexOf(u7) * 100 - 12);
  expect(findBar.hidden).toBe(true);
  expect(toolbar.dataset.findOpen).toBe("false");
  expect(u7.classList.contains("found")).toBe(true);
  expect(scroll.scrollTop).toBe(u7ExpectedTop);
 } finally {
  layout.restore();
 }
});

test("P1-2 (#1083): loading the final older page in the popover and scrolling Chat to the top reveals the prepended rows", async () => {
 const now = Date.now();
 const makeRange = (from: number, to: number) => {
  const list: Record<string, unknown>[] = [];
  for (let i = from; i <= to; i++) {
   list.push({ kind: "user", id: `u${i}`, ts_ms: now - (100 - i * 2) * 1_000, text: `Prompt ${i}`, author: "owner" });
   list.push({ kind: "reply", id: `r${i}`, ts_ms: now - (99 - i * 2) * 1_000, text: `Reply ${i}`, final: true });
  }
  return list;
 };

 // Simulate a real browser viewport height on `.chat-scroll` BEFORE mount so initial checkTop
 // sees overflowing content at the tail instead of a 0px fake viewport that immediately auto-fetches b1.
 const origCreate = doc.createElement.bind(doc);
 let liveScroll: FakeElement | null = null;
 doc.createElement = (tag: string) => {
  const node = origCreate(tag);
  const origDesc = Object.getOwnPropertyDescriptor(node, "className");
  let cls = node.className;
  Object.defineProperty(node, "className", {
   configurable: true,
   get: () => cls,
   set: (v: string) => {
    cls = v;
    if (origDesc?.set) origDesc.set.call(node, v);
    if (v === "chat-scroll") {
     liveScroll = node;
     node.clientHeight = 600;
     Object.defineProperty(node, "scrollHeight", {
      configurable: true,
      get: () => {
       const tr = node.all().find(n => n.classList.contains("chat-transcript"));
       return (tr?.children.length ?? 0) * 100;
      },
      set: () => {},
     });
    }
   },
  });
  return node;
 };

 try {
  const { detail, scroll } = await mountAgentChat("alpha", (_token, _after, before) => {
   if (before === "b1") {
    // Final older page: no further `before` cursor.
    return JSON.stringify({ after: "a1", session_id: "s-reveal", entries: makeRange(1, 10) });
   }
   // Initial page fits in one render window (20 entries <= RENDER_WINDOW) so drawnIndex starts at 0.
   return JSON.stringify({ after: "a1", before: "b1", session_id: "s-reveal", entries: makeRange(11, 20) });
  }, {}, "p-reveal");

  expect(liveScroll).toBe(scroll);
  const layout = installLinearLayout(scroll, 100);
  try {
   scroll.scrollTop = scroll.scrollHeight - scroll.clientHeight;
   (scroll as unknown as { onscroll?: () => void }).onscroll?.();

   expect(scroll.querySelector('[data-id="u11"]')).not.toBeNull();
   expect(scroll.querySelector('[data-id="u1"]')).toBeNull();

   // Open popover and load the final older page (exhausting `before` cursor).
   const chatClock = detail.all().find(n => n.classList.contains("prompt-log-button"))!;
   chatClock.dispatchEvent(Object.assign(new Event("click"), { detail: 1 }));
   await settle();

   const dialog = doc.body.all().find(n => n.tagName === "dialog" && n.open)!;
   const loadBtn = dialog.all().find(n => n.classList.contains("prompt-log-older"))!;
   expect(loadBtn).toBeDefined();
   loadBtn.click();
   await settle();

   expect(dialog.text()).toContain("Prompt 1");
   expect(dialog.all().find(n => n.classList.contains("prompt-log-older"))).toBeUndefined();
   dialog.close();

   // Scrolling Chat to the top MUST reveal the prepended older rows!
   scroll.scrollTop = 0;
   (scroll as unknown as { onscroll?: () => void }).onscroll?.();
   await settle();

   expect(scroll.querySelector('[data-id="u1"]')).not.toBeNull();
   expect(scroll.querySelector('[data-id="u10"]')).not.toBeNull();
  } finally {
   layout.restore();
  }
 } finally {
  doc.createElement = origCreate;
 }
});

test("P1-3 (#1083): failed cursor recovery in Terminal prompt history shows Retry for newest page and retries automatically on reopen", async () => {
 const now = Date.now();
 stored.set("chat.ompOpensIn", "terminal");
 const makeRange = (from: number, to: number) => {
  const list: Record<string, unknown>[] = [];
  for (let i = from; i <= to; i++) {
   list.push({ kind: "user", id: `u${i}`, ts_ms: now - (120 - i * 2) * 1_000, text: `Terminal prompt ${i}`, author: "owner" });
   list.push({ kind: "reply", id: `r${i}`, ts_ms: now - (119 - i * 2) * 1_000, text: `Reply ${i}`, final: true });
  }
  return list;
 };

 const calls: { after: string; before: string }[] = [];
 let newestCallCount = 0;
 const realOpen = Terminal.prototype.open;
 Terminal.prototype.open = function (parent: HTMLElement) {
  const screen = doc.createElement("div");
  screen.className = "xterm-screen";
  (parent as unknown as FakeElement).append(screen);
  Object.defineProperty(this, "element", { value: parent, configurable: true });
 };

 try {
  const { detail } = await mountAgentChat("alpha", (_token, after, before) => {
   const a = String(after ?? ""), b = String(before ?? "");
   calls.push({ after: a, before: b });
   if (b === "b-expired") {
    return Promise.reject(Object.assign(new Error("cursor expired"), { code: "cursor_expired" }));
   }
   if (b === "b-fresh") {
    return JSON.stringify({ after: "a2", session_id: "s-term-rec", entries: makeRange(1, 20) });
   }
   newestCallCount++;
   if (newestCallCount === 1) {
    return JSON.stringify({ after: "a1", before: "b-expired", session_id: "s-term-rec", entries: makeRange(21, 30) });
   }
   if (newestCallCount === 2 || newestCallCount === 3) {
    return Promise.reject(new Error("request timed out"));
   }
   return JSON.stringify({ after: "a2", before: "b-fresh", session_id: "s-term-rec", entries: makeRange(21, 31) });
  }, {
   "Desk.StartTerminal": () => undefined,
   "Desk.StopTerminal": () => undefined,
   "Desk.ResizeTerminal": () => undefined,
   "Desk.TerminalHistory": () => JSON.stringify({ lines: [], before: "" }),
  }, "p-term-rec");

  const body = detail.all().find(n => n.dataset.mode !== undefined)!;
  expect(body.dataset.mode).toBe("terminal");

  // Open popover in Terminal mode -> initial newest page loads with cursor b-expired.
  const chatClock = detail.all().find(n => n.classList.contains("prompt-log-button"))!;
  chatClock.dispatchEvent(Object.assign(new Event("click"), { detail: 1 }));
  await settle();

  const dialog = doc.body.all().find(n => n.tagName === "dialog" && n.open)!;
  expect(dialog.text()).toContain("Terminal prompt 30");
  const loadBtn = dialog.all().find(n => n.classList.contains("prompt-log-older"))!;
  expect(loadBtn.text()).toBe("Load earlier prompts");

  // Clicking Load earlier prompts hits cursor_expired -> automatic recovery newest-page read times out!
  loadBtn.click();
  await settle();

  expect(calls).toEqual([
   { after: "", before: "" },
   { after: "", before: "b-expired" },
   { after: "", before: "" },
  ]);
  expect(dialog.text()).toContain("Terminal prompt 30");
  const retryBtn = dialog.all().find(n => n.classList.contains("prompt-log-older"))!;
  expect(retryBtn).toBeDefined();
  expect(retryBtn.disabled).toBe(false);
  expect(retryBtn.text()).toContain("Retry");

  // Clicking Retry MUST fetch the newest page (NOT the expired cursor!), and if it fails again keeps Retry visible.
  retryBtn.click();
  await settle();
  expect(calls.at(-1)).toEqual({ after: "", before: "" });
  const retryBtn2 = dialog.all().find(n => n.classList.contains("prompt-log-older"))!;
  expect(retryBtn2).toBeDefined();
  expect(retryBtn2.disabled).toBe(false);
  expect(retryBtn2.text()).toContain("Retry");

  // Closing and reopening Prompt history while recovery failed in Terminal mode MUST automatically retry the newest page!
  dialog.close();
  chatClock.dispatchEvent(Object.assign(new Event("click"), { detail: 1 }));
  await settle();

  expect(calls.at(-1)).toEqual({ after: "", before: "" });
  const reopened = doc.body.all().find(n => n.tagName === "dialog" && n.open)!;
  expect(reopened.text()).toContain("Terminal prompt 31");
  const freshLoadBtn = reopened.all().find(n => n.classList.contains("prompt-log-older"))!;
  expect(freshLoadBtn).toBeDefined();
  expect(freshLoadBtn.text()).toBe("Load earlier prompts");

  // And the refreshed cursor now loads older prompts cleanly.
  freshLoadBtn.click();
  await settle();
  expect(calls.at(-1)).toEqual({ after: "", before: "b-fresh" });
  expect(reopened.text()).toContain("Terminal prompt 1");
  reopened.close();
 } finally {
  Terminal.prototype.open = realOpen;
 }
});

test("P1 (#1085 review [0]): prepending older work entries that rekey the top Worked group keeps it anchored and drawn on the next live redraw", async () => {
 const win = G.window as { setTimeout: typeof setTimeout; clearTimeout: typeof clearTimeout };
 const realSet = win.setTimeout, realClear = win.clearTimeout;
 const pollTimers: { id: number; run: () => void; cleared: boolean }[] = [];
 let nextTimerId = 1;
 win.setTimeout = ((cb: () => void, ms?: number) => {
  if ((ms ?? 0) >= 1_000) {
   const t = { id: nextTimerId++, run: cb, cleared: false };
   pollTimers.push(t);
   return t.id as unknown as ReturnType<typeof setTimeout>;
  }
  return realSet(cb, ms);
 }) as typeof setTimeout;
 win.clearTimeout = ((id?: ReturnType<typeof setTimeout>) => {
  const found = pollTimers.find(t => t.id === (id as unknown as number));
  if (found) found.cleared = true;
  else realClear(id);
 }) as typeof clearTimeout;

 const origCreate = doc.createElement.bind(doc);
 doc.createElement = (tag: string) => {
  const node = origCreate(tag);
  const origDesc = Object.getOwnPropertyDescriptor(node, "className");
  let cls = node.className;
  Object.defineProperty(node, "className", {
   configurable: true,
   get: () => cls,
   set: (v: string) => {
    cls = v;
    if (origDesc?.set) origDesc.set.call(node, v);
    if (v === "chat-scroll") {
     node.clientHeight = 600;
     Object.defineProperty(node, "scrollHeight", {
      configurable: true,
      get: () => {
       const tr = node.all().find(n => n.classList.contains("chat-transcript"));
       return (tr?.children.length ?? 0) * 100;
      },
      set: () => {},
     });
    }
   },
  });
  return node;
 };

 const now = Date.now();
 const initialEntries: Record<string, unknown>[] = [
  { kind: "step", id: "st-2", ts_ms: now - 50_000, title: "Run tests", detail: "bun test", status: "done" },
  { kind: "thinking", id: "th-2", ts_ms: now - 49_000, text: "Checking test output" },
  { kind: "reply", id: "r-1", ts_ms: now - 48_000, text: "Initial reply after work", final: true },
 ];
 for (let i = 2; i <= 6; i++) {
  initialEntries.push({ kind: "user", id: `u-${i}`, ts_ms: now - (40 - i * 4) * 1_000, text: `Prompt ${i}`, author: "owner" });
  initialEntries.push({ kind: "reply", id: `r-${i}`, ts_ms: now - (39 - i * 4) * 1_000, text: `Reply ${i}`, final: true });
 }

 const olderEntries: Record<string, unknown>[] = [
  { kind: "user", id: "u-1", ts_ms: now - 70_000, text: "Earliest prompt before work", author: "owner" },
  { kind: "step", id: "st-1", ts_ms: now - 60_000, title: "Read source", detail: "src/interaction.ts", status: "done" },
 ];

 let livePollCount = 0;
 try {
  const { detail, scroll } = await mountAgentChat("alpha", (_token, after, before) => {
   if (before === "b-work") {
    return JSON.stringify({ after: "a1", session_id: "s-work-anchor", entries: olderEntries });
   }
   if (after) {
    livePollCount++;
    return JSON.stringify({
     after: `a${livePollCount + 1}`,
     session_id: "s-work-anchor",
     entries: [{ kind: "reply", id: `r-live-${livePollCount}`, ts_ms: now + livePollCount * 1_000, text: "Live tail update", final: true }],
    });
   }
   return JSON.stringify({ after: "a1", before: "b-work", session_id: "s-work-anchor", entries: initialEntries });
  }, {}, "p-work-anchor");

  const layout = installLinearLayout(scroll, 100);
  try {
   scroll.scrollTop = scroll.scrollHeight - scroll.clientHeight;
   (scroll as unknown as { onscroll?: () => void }).onscroll?.();

   // Initial Chat window starts at the Worked group keyed by `st-2`.
   expect(scroll.querySelector('[data-id="st-2"]')).not.toBeNull();
   expect(scroll.querySelector('[data-id="u-1"]')).toBeNull();

   // Open Prompt history and load the older page whose tail work entry (`st-1`) merges into the
   // front of that same Worked group, rekeying it from `st-2` to `st-1`.
   const chatClock = detail.all().find(n => n.classList.contains("prompt-log-button"))!;
   chatClock.dispatchEvent(Object.assign(new Event("click"), { detail: 1 }));
   await settle();
   const dialog = doc.body.all().find(n => n.tagName === "dialog" && n.open)!;
   const loadBtn = dialog.all().find(n => n.classList.contains("prompt-log-older"))!;
   loadBtn.click();
   await settle();
   expect(dialog.text()).toContain("Earliest prompt before work");
   dialog.close();

   // A subsequent live redraw MUST keep the merged Worked group (`st-1`) drawn in Chat
   // instead of dropping it and skipping to `r-1`.
   pollTimers.filter(t => !t.cleared).at(-1)!.run();
   await settle();
   expect(livePollCount).toBe(1);
   expect(scroll.querySelector('[data-id="r-live-1"]')).not.toBeNull();
   const mergedWorkRow = scroll.querySelector('[data-id="st-1"]');
   expect(mergedWorkRow).not.toBeNull();
   expect(mergedWorkRow!.text()).toContain("2 steps");
   expect(mergedWorkRow!.text()).toContain("src/interaction.ts");
   expect(mergedWorkRow!.text()).toContain("bun test");

   // And scrolling Chat to the top still reveals `u-1` above the merged Worked group.
   scroll.scrollTop = 0;
   (scroll as unknown as { onscroll?: () => void }).onscroll?.();
   await settle();
   expect(scroll.querySelector('[data-id="u-1"]')).not.toBeNull();
  } finally {
   layout.restore();
  }
 } finally {
  pageMod.closeInteraction();
  doc.createElement = origCreate;
  win.setTimeout = realSet;
  win.clearTimeout = realClear;
 }
});

test("P2 (#1085 review [1] / #1087): Terminal recovery Retry keeps keyboard focus across repeated timeout and fires another newest-page request", async () => {
 const now = Date.now();
 stored.set("chat.ompOpensIn", "terminal");
 const makeRange = (from: number, to: number) => {
  const list: Record<string, unknown>[] = [];
  for (let i = from; i <= to; i++) {
   list.push({ kind: "user", id: `u${i}`, ts_ms: now - (120 - i * 2) * 1_000, text: `Recovery prompt ${i}`, author: "owner" });
   list.push({ kind: "reply", id: `r${i}`, ts_ms: now - (119 - i * 2) * 1_000, text: `Reply ${i}`, final: true });
  }
  return list;
 };

 const calls: { after: string; before: string }[] = [];
 let newestCallCount = 0;
 let pendingRetry: { reject: (e: Error) => void } | null = null;
 const realOpen = Terminal.prototype.open;
 Terminal.prototype.open = function (parent: HTMLElement) {
  const screen = doc.createElement("div");
  screen.className = "xterm-screen";
  (parent as unknown as FakeElement).append(screen);
  Object.defineProperty(this, "element", { value: parent, configurable: true });
 };

 try {
  const { detail } = await mountAgentChat("alpha", (_token, after, before) => {
   const a = String(after ?? ""), b = String(before ?? "");
   calls.push({ after: a, before: b });
   if (b === "b-expired") {
    return Promise.reject(Object.assign(new Error("cursor expired"), { code: "cursor_expired" }));
   }
   newestCallCount++;
   if (newestCallCount === 1) {
    return JSON.stringify({ after: "a1", before: "b-expired", session_id: "s-focus-rec", entries: makeRange(11, 20) });
   }
   if (newestCallCount === 2) {
    return Promise.reject(new Error("recovery timed out 1"));
   }
   if (newestCallCount === 3) {
    return new Promise<string>((_resolve, reject) => { pendingRetry = { reject }; });
   }
   return JSON.stringify({ after: "a2", before: "b-fresh", session_id: "s-focus-rec", entries: makeRange(11, 21) });
  }, {
   "Desk.StartTerminal": () => undefined,
   "Desk.StopTerminal": () => undefined,
   "Desk.ResizeTerminal": () => undefined,
   "Desk.TerminalHistory": () => JSON.stringify({ lines: [], before: "" }),
  }, "p-focus-rec");

  const chatClock = detail.all().find(n => n.classList.contains("prompt-log-button"))!;
  chatClock.dispatchEvent(Object.assign(new Event("click"), { detail: 1 }));
  await settle();

  const dialog = doc.body.all().find(n => n.tagName === "dialog" && n.open)!;
  const loadBtn = dialog.all().find(n => n.classList.contains("prompt-log-older"))!;
  loadBtn.click();
  await settle();

  const retryBtn1 = dialog.all().find(n => n.classList.contains("prompt-log-older"))!;
  expect(retryBtn1.text()).toContain("Retry");
  retryBtn1.focus();
  expect(doc.activeElement).toBe(retryBtn1);
  expect(retryBtn1.getAttribute("data-prompt-focus-key")).toBe("older");

  // Activate the focused Retry button: while the newest-page read is in flight, focus must stay
  // on the control (`aria-disabled="true"`, not HTML `disabled`) and extra clicks must be ignored.
  (doc.activeElement as FakeElement).click();
  await Promise.resolve();
  expect(newestCallCount).toBe(3);
  const loadingBtn = dialog.all().find(n => n.classList.contains("prompt-log-older"))!;
  expect(loadingBtn.disabled).toBe(false);
  expect(loadingBtn.getAttribute("aria-disabled")).toBe("true");
  expect(loadingBtn.getAttribute("data-prompt-focus-key")).toBe("older");
  expect(doc.activeElement).toBe(loadingBtn);

  // Clicking while in flight must NOT fire a duplicate request.
  (doc.activeElement as FakeElement).click();
  await Promise.resolve();
  expect(newestCallCount).toBe(3);

  // Let the recovery read time out again: focus MUST remain on the settled Retry button!
  pendingRetry!.reject(new Error("recovery timed out 2"));
  pendingRetry = null;
  await settle();

  const retryBtn2 = dialog.all().find(n => n.classList.contains("prompt-log-older"))!;
  expect(retryBtn2.text()).toContain("Retry");
  expect(retryBtn2.disabled).toBe(false);
  expect(retryBtn2.getAttribute("aria-disabled")).toBeNull();
  expect(retryBtn2.getAttribute("data-prompt-focus-key")).toBe("older");
  expect(doc.activeElement).toBe(retryBtn2);

  // Activating the still-focused Retry button fires another newest-page request and recovers!
  (doc.activeElement as FakeElement).click();
  await settle();
  expect(newestCallCount).toBe(4);
  expect(calls.at(-1)).toEqual({ after: "", before: "" });
  expect(dialog.text()).toContain("Recovery prompt 21");
  dialog.close();
 } finally {
  Terminal.prototype.open = realOpen;
 }
});

test("P2 (herdrup#1220): cold Terminal-first initial prompt-history Retry keeps keyboard focus across repeated failure and fires a third newest-page request", async () => {
 const now = Date.now();
 stored.set("chat.ompOpensIn", "terminal");
 const calls: { after: string; before: string }[] = [];
 let attempt = 0;
 let pendingAttempt: { resolve: (v: string) => void; reject: (e: Error) => void } | null = null;
 const realOpen = Terminal.prototype.open;
 Terminal.prototype.open = function (parent: HTMLElement) {
  const screen = doc.createElement("div");
  screen.className = "xterm-screen";
  (parent as unknown as FakeElement).append(screen);
  Object.defineProperty(this, "element", { value: parent, configurable: true });
 };

 try {
  const { detail } = await mountAgentChat("alpha", (_token, after, before) => {
   const a = String(after ?? ""), b = String(before ?? "");
   calls.push({ after: a, before: b });
   attempt++;
   if (attempt <= 2) {
    return new Promise<string>((resolve, reject) => { pendingAttempt = { resolve, reject }; });
   }
   return JSON.stringify({
    after: "a-initial-ok",
    session_id: "s-initial-focus",
    entries: [
     { kind: "user", id: "u-init-1", ts_ms: now - 5_000, text: "Initial recovered prompt", author: "owner" },
     { kind: "reply", id: "r-init-1", ts_ms: now - 4_000, text: "Reply", final: true },
    ],
   });
  }, {
   "Desk.StartTerminal": () => undefined,
   "Desk.StopTerminal": () => undefined,
   "Desk.ResizeTerminal": () => undefined,
   "Desk.TerminalHistory": () => JSON.stringify({ lines: [], before: "" }),
  }, "p-initial-retry-focus");

  // Cold Terminal-first open starts with zero transcript reads and renders plain loading text before any failure.
  expect(attempt).toBe(0);
  const chatClock = detail.all().find(n => n.classList.contains("prompt-log-button"))!;
  chatClock.dispatchEvent(Object.assign(new Event("click"), { detail: 1 }));
  await settle();
  expect(attempt).toBe(1);
  const dialog = doc.body.all().find(n => n.tagName === "dialog" && n.open)!;
  expect(dialog.all().find(n => n.classList.contains("prompt-log-empty"))?.text()).toBe("Loading prompts…");

  // First load fails -> Retry button appears with focus key "retry-initial".
  pendingAttempt!.reject(new Error("initial timed out 1"));
  pendingAttempt = null;
  await settle();
  const retryBtn1 = dialog.all().find(n => n.classList.contains("prompt-log-older"))!;
  expect(retryBtn1.text()).toContain("Retry");
  retryBtn1.focus();
  expect(doc.activeElement).toBe(retryBtn1);
  expect(retryBtn1.getAttribute("data-prompt-focus-key")).toBe("retry-initial");

  // Clicking Retry keeps focus on the same keyed busy control (aria-disabled + aria-busy, never an unkeyed <p>).
  (doc.activeElement as FakeElement).click();
  await Promise.resolve();
  expect(attempt).toBe(2);
  const loadingBtn = dialog.all().find(n => n.classList.contains("prompt-log-older"))!;
  expect(loadingBtn).toBeDefined();
  expect(loadingBtn.text()).toBe("Loading prompts…");
  expect(loadingBtn.disabled).toBe(false);
  expect(loadingBtn.getAttribute("aria-disabled")).toBe("true");
  expect(loadingBtn.getAttribute("aria-busy")).toBe("true");
  expect(loadingBtn.getAttribute("data-prompt-focus-key")).toBe("retry-initial");
  expect(doc.activeElement).toBe(loadingBtn);

  // Clicking again while in flight must NOT fire a duplicate request.
  (doc.activeElement as FakeElement).click();
  await Promise.resolve();
  expect(attempt).toBe(2);

  // Second load fails -> focus MUST stay on the Retry button (same focus key), not drop to document.body!
  pendingAttempt!.reject(new Error("initial timed out 2"));
  pendingAttempt = null;
  await settle();
  const retryBtn2 = dialog.all().find(n => n.classList.contains("prompt-log-older"))!;
  expect(retryBtn2.text()).toContain("Retry");
  expect(retryBtn2.disabled).toBe(false);
  expect(retryBtn2.getAttribute("aria-disabled")).toBeNull();
  expect(retryBtn2.getAttribute("aria-busy")).toBeNull();
  expect(retryBtn2.getAttribute("data-prompt-focus-key")).toBe("retry-initial");
  expect(doc.activeElement).toBe(retryBtn2);

  // Activating the still-focused Retry button fires a third newest-page request and populates prompts!
  (doc.activeElement as FakeElement).click();
  await settle();
  expect(attempt).toBe(3);
  expect(calls.at(-1)).toEqual({ after: "", before: "" });
  expect(dialog.text()).toContain("Initial recovered prompt");
  dialog.close();
 } finally {
  Terminal.prototype.open = realOpen;
 }
});

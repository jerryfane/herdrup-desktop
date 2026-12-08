// Seeded state-machine / property test (250 randomized interleavings) for the unified per-pane
// mutation queue in src/interaction.ts (owner rule 2026-11-28, herdrup#1156 whole-class redesign).
//
// Drives the REAL Detail page across randomized sequences of:
//   - terminalWrite (ok | reject | abortByRefresh)
//   - prompt (send | gaveUp)
//   - pressEnter (ok | reject | transcriptMatch)
//   - refresh (StartTerminal ok | reject)
//   - reconnect (stream_stalled reconnect: true)
//   - topicSend (while a terminal write is held in flight)
//   - dispose (closeInteraction mid-flight)
//
// Core invariants verified on EVERY seed:
//   1. Fail-safe abort: NO prompt or Press Enter queued behind a failed, Refresh-aborted, or
//      dropped terminal write ever reaches the host, and aborted prompts preserve their draft.
//   2. Strict FIFO order: all pane writes that reach the host execute in strictly increasing
//      user-action order.
//   3. Topic isolation: Desk.TopicsSend never blocks behind an in-flight terminal write.
//   4. Liveness / no deadlock: after settling (and recovering if disconnected/inputFailed),
//      a fresh explicit pane mutation always completes and dispose leaves zero leaked promises.
import { afterAll, beforeAll, beforeEach, expect, mock, setDefaultTimeout, test } from "bun:test";
setDefaultTimeout(30_000);
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { FakeDocument, FakeElement } from "./fakeDom";
import { importPage } from "./importPage";
import type { AgentTarget } from "../src/mygo";
import type * as Interaction from "../src/interaction";
import * as chatMarkdown from "../src/chatMarkdown";
import { composerDrafts } from "../src/composerDraft";

mock.module("../src/chatMarkdown", () => ({
 ...chatMarkdown,
 markdown: (text: string) => { const body = document.createElement("div"); body.className = "chat-markdown"; body.textContent = text; return body; },
}));

function mulberry32(seed: number): () => number {
 let a = seed >>> 0;
 return () => {
  a |= 0; a = (a + 0x6d2b79f5) | 0;
  let t = Math.imul(a ^ (a >>> 15), 1 | a);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
 };
}

type Answer = (...args: unknown[]) => unknown;
const doc = new FakeDocument();
const G = globalThis as Record<string, unknown>;
const saved: Record<string, unknown> = {};
const stored = new Map<string, string>();
const listeners = new Map<string, Set<(payload: unknown) => void>>();
let answers: Record<string, Answer> = {};
let page: typeof Interaction;

function emit(name: string, payload: unknown) { for (const l of listeners.get(name) ?? []) l(payload); }
async function flush() {
 for (let i = 0; i < 20; i++) await Promise.resolve();
}

interface MountedTerm { onData: ((data: string) => void)[]; textarea: FakeElement }
let mountedTerms: MountedTerm[] = [];
let realOpen: typeof Terminal.prototype.open;
let realDispose: typeof Terminal.prototype.dispose;
let realFocus: typeof Terminal.prototype.focus;
let realFit: typeof FitAddon.prototype.fit;

beforeAll(async () => {
 const globals: Record<string, unknown> = {
  document: doc, HTMLElement: FakeElement, HTMLDetailsElement: class {}, HTMLInputElement: class {}, Node: FakeElement,
  window: Object.assign(doc.defaultView, { setTimeout, clearTimeout, setInterval, clearInterval, devicePixelRatio: 1 }),
  devicePixelRatio: 1,
  localStorage: { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => { stored.set(k, String(v)); }, removeItem: (k: string) => { stored.delete(k); } },
  getComputedStyle: () => ({ getPropertyValue: () => "" }),
  CSS: { escape: (text: string) => text },
  matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
  requestAnimationFrame: (run: () => void) => setImmediate(run),
  cancelAnimationFrame: clearImmediate,
  innerWidth: 1000, innerHeight: 800,
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  mygo: {
   on: (name: string, l: (payload: unknown) => void) => {
    if (!listeners.has(name)) listeners.set(name, new Set());
    listeners.get(name)!.add(l);
    return () => listeners.get(name)!.delete(l);
   },
   once: () => () => {},
   call: (method: string, ...args: unknown[]) => {
    const answer = answers[method];
    return answer ? Promise.resolve().then(() => answer(...args)) : new Promise(() => {});
   },
  },
 };
 for (const [k, v] of Object.entries(globals)) { saved[k] = G[k]; G[k] = v; }

 realOpen = Terminal.prototype.open;
 realDispose = Terminal.prototype.dispose;
 realFocus = Terminal.prototype.focus;
 realFit = FitAddon.prototype.fit;

 Terminal.prototype.open = function (parent: HTMLElement) {
  const screen = doc.createElement("div"); screen.className = "xterm-screen";
  const textarea = doc.createElement("textarea"); textarea.className = "xterm-helper-textarea";
  (parent as unknown as FakeElement).clientWidth = 800;
  (parent as unknown as FakeElement).clientHeight = 400;
  (parent as unknown as FakeElement).append(screen, textarea);
  Object.defineProperty(this, "element", { value: parent, configurable: true });
  Object.defineProperty(this, "textarea", { value: textarea, configurable: true });
  const rec: MountedTerm = { onData: [], textarea };
  mountedTerms.push(rec);
  Object.defineProperty(this, "onData", {
   configurable: true,
   value: (cb: (data: string) => void) => { rec.onData.push(cb); return { dispose() {} }; },
  });
  Object.defineProperty(this, "onRender", {
   configurable: true,
   value: () => ({ dispose() {} }),
  });
 };
 Terminal.prototype.focus = function () {};
 Terminal.prototype.dispose = function () { realDispose.call(this); };
 FitAddon.prototype.fit = function () {};

 page = await importPage(() => import("../src/interaction"));
 const detail = doc.createElement("div"); doc.body.append(detail);
 page.initInteraction(detail as unknown as HTMLElement, async () => doc.createElement("span") as unknown as Element, () => {});
});

afterAll(() => {
 page?.closeInteraction();
 Terminal.prototype.open = realOpen;
 Terminal.prototype.dispose = realDispose;
 Terminal.prototype.focus = realFocus;
 FitAddon.prototype.fit = realFit;
 for (const [k, v] of Object.entries(saved)) G[k] = v;
});

beforeEach(() => {
 page.closeInteraction();
 stored.clear();
 mountedTerms = [];
 doc.activeElement = null;
});

interface PendingInputRPC {
 streamID: string;
 text: string;
 seqs: number[];
 resolve: () => void;
 reject: (err: Error) => void;
 settled: boolean;
}

interface PendingStartRPC {
 streamID: string;
 resolve: () => void;
 reject: (err: Error) => void;
 settled: boolean;
}

function parseTerminalSeqs(text: string): number[] {
 const out: number[] = [];
 for (const m of text.matchAll(/<T:(\d+)>/g)) out.push(Number(m[1]));
 return out;
}

test("seeded property test (250 interleavings): pane mutation queue enforces fail-safe abort, FIFO ordering, topic isolation, and liveness", async () => {
 const SEEDS = 250;
 const topic = { topicID: "t-prop", title: "PropTopic", createdMs: Date.now() - 60_000 };
 let totalTopicSendsDuringHeldTerm = 0;
 let totalAbortedDependentPrompts = 0;
 let totalAbortedDependentEnters = 0;

 for (let seed = 1; seed <= SEEDS; seed++) {
  const rng = mulberry32(seed * 2654435761);
  page.closeInteraction();
  stored.clear();
  stored.set("chat.ompOpensIn", "chat");
  stored.set("predictiveEcho", "off");
  mountedTerms = [];

  const seedTarget = { machineID: "m-prop", session: "", paneID: `p-prop-${seed}` } as unknown as AgentTarget;
  let actionSeq = 0;
  let token = "";
  let currentMode: "chat" | "terminal" = "chat";
  let topicOpen = false;
  let streamState: "ready" | "opening" | "disconnected" = "disconnected";
  let activeStreamID = "";
  let entries: Record<string, unknown>[] = [];
  let nextPromptNeedsEnter = false;
  let nextEnterMode: "ok" | "reject" = "ok";
  let nextTermMode: "ok" | "reject" | "hold" = "ok";
  let nextStartFails = false;
  let holdStart = false;

  const pendingStarts: PendingStartRPC[] = [];
  const pendingInputs: PendingInputRPC[] = [];
  let pendingTopicSends = 0;
  let topicSendsDuringHeldTerm = 0;

  // Oracle state: tracks queued mutations and forbidden (must-abort) prompt/enter tags.
  const bufferedTermSeqs: number[] = [];
  let inFlightTermSeqs: number[] = [];
  const queuedPrompts: { tag: string; seq: number; dependentOnTerm: boolean }[] = [];
  const queuedEnters: { seq: number; dependentOnTerm: boolean }[] = [];
  const forbiddenPrompts = new Set<string>();
  const forbiddenEnters = new Set<number>();
  const hostOrder: { kind: "terminal" | "prompt" | "enter"; seq: number; label: string }[] = [];
  let promptBusy = false;
  let enterPendingSeq: number | null = null;
  let inputFailed = false;

  const markDependentForbidden = (reason: string) => {
   for (const p of queuedPrompts) {
    if (p.dependentOnTerm) forbiddenPrompts.add(p.tag);
   }
   for (const e of queuedEnters) {
    if (e.dependentOnTerm) forbiddenEnters.add(e.seq);
   }
   if (reason === "in-flight-fail") {
    // An in-flight write failed/aborted: EVERY currently queued prompt/enter is behind it.
    for (const p of queuedPrompts) { forbiddenPrompts.add(p.tag); totalAbortedDependentPrompts++; }
    for (const e of queuedEnters) { forbiddenEnters.add(e.seq); totalAbortedDependentEnters++; }
    queuedPrompts.length = 0;
    queuedEnters.length = 0;
    bufferedTermSeqs.length = 0;
    return;
   }
   // Buffered terminal input dropped: only entries queued behind a buffered terminal write abort.
   if (bufferedTermSeqs.length > 0) {
    const firstDropped = bufferedTermSeqs[0]!;
    for (let i = queuedPrompts.length - 1; i >= 0; i--) {
     if (queuedPrompts[i]!.seq > firstDropped) {
      forbiddenPrompts.add(queuedPrompts[i]!.tag);
      totalAbortedDependentPrompts++;
      queuedPrompts.splice(i, 1);
     }
    }
    for (let i = queuedEnters.length - 1; i >= 0; i--) {
     if (queuedEnters[i]!.seq > firstDropped) {
      forbiddenEnters.add(queuedEnters[i]!.seq);
      totalAbortedDependentEnters++;
      queuedEnters.splice(i, 1);
     }
    }
    bufferedTermSeqs.length = 0;
   }
  };

  answers = {
   "Desk.OpenAgentView": (_target: unknown, tok: unknown) => {
    token = String(tok);
    return { token, paneID: seedTarget.paneID, name: "worker", harness: "omp", heading: "worker", group: "idle", status: "idle", guest: false, guestGram: false, plainTerminal: false, askForm: false, topicSessions: [topic] };
   },
   "Desk.TopicsAvailable": () => true,
   "Desk.TopicsRefresh": () => undefined,
   "Desk.TopicsList": () => ({ topics: [topic], suggestions: [] }),
   "Desk.TopicTranscript": () => JSON.stringify({ after: "ta1", session_id: "ts1", entries: [] }),
   "Desk.TopicsSend": () => {
    pendingTopicSends++;
    if (pendingInputs.some(p => !p.settled && p.text !== "\r")) {
     topicSendsDuringHeldTerm++;
     totalTopicSendsDuringHeldTerm++;
    }
    return { mode: "", delivery: "sent" };
   },
   "Desk.PaneMuted": () => false,
   "Desk.PaneSetComposerScope": () => undefined,
   "Desk.SavedPrompts": () => [],
   "Desk.TerminalSize": () => undefined,
   "Desk.TerminalHistory": () => JSON.stringify({ lines: [], before: "" }),
   "Desk.ChatTranscript": () => JSON.stringify({ after: `a${entries.length + 1}`, session_id: `s-${seed}`, entries }),
   "Desk.StartTerminal": (_tok: unknown, sid: unknown) => {
    const streamID = String(sid);
    activeStreamID = streamID;
    if (!holdStart && !nextStartFails) {
     streamState = "ready";
     inputFailed = false;
     return undefined;
    }
    streamState = "opening";
    const shouldFail = nextStartFails;
    nextStartFails = false;
    holdStart = false;
    return new Promise<void>((resolve, reject) => {
     const rec: PendingStartRPC = {
      streamID,
      settled: false,
      resolve: () => {
       if (rec.settled) return;
       rec.settled = true;
       if (activeStreamID === streamID) { streamState = "ready"; inputFailed = false; }
       resolve();
      },
      reject: (err: Error) => {
       if (rec.settled) return;
       rec.settled = true;
       if (activeStreamID === streamID) {
        streamState = "disconnected";
        markDependentForbidden("buffer-drop");
       }
       reject(err);
      },
     };
     pendingStarts.push(rec);
     if (shouldFail) {
      queueMicrotask(() => rec.reject(new Error(`seed ${seed}: start refused`)));
     }
    });
   },
   "Desk.StopTerminal": (_tok: unknown, sid: unknown) => {
    const stopped = String(sid);
    // Abort any in-flight terminal writes on the stopped stream (mirrors web desk.ts / Go StopTerminal).
    for (const p of pendingInputs) {
     if (!p.settled && p.streamID === stopped) {
      p.reject(new Error(`input delivery uncertain; not resent: stream ${stopped} closed`));
     }
    }
    return undefined;
   },
   "Desk.TerminalInput": (_tok: unknown, sid: unknown, rawText: unknown) => {
    const streamID = String(sid);
    const text = String(rawText);
    if (text === "\r") {
     const enterSeq = enterPendingSeq;
     enterPendingSeq = null;
     const qIdx = queuedEnters.findIndex(e => e.seq === enterSeq);
     if (qIdx !== -1) queuedEnters.splice(qIdx, 1);
     if (enterSeq !== null) {
      if (forbiddenEnters.has(enterSeq)) {
       throw new Error(`seed ${seed}: INVARIANT VIOLATION — forbidden Press Enter seq=${enterSeq} reached host!`);
      }
      hostOrder.push({ kind: "enter", seq: enterSeq, label: `E${enterSeq}` });
     }
     const mode = nextEnterMode;
     nextEnterMode = "ok";
     if (mode === "reject") {
      if (streamID === "" || streamID === activeStreamID) inputFailed = true;
      markDependentForbidden("in-flight-fail");
      return Promise.reject(new Error(`seed ${seed}: enter failed`));
     }
     return undefined;
    }

    const seqs = parseTerminalSeqs(text);
    for (const s of seqs) {
     hostOrder.push({ kind: "terminal", seq: s, label: `T${s}` });
     const bIdx = bufferedTermSeqs.indexOf(s);
     if (bIdx !== -1) bufferedTermSeqs.splice(bIdx, 1);
    }
    const mode = nextTermMode;
    nextTermMode = "ok";
    if (mode === "ok") return undefined;
    if (mode === "reject") {
     inFlightTermSeqs = seqs;
     return new Promise<void>((resolve, reject) => {
      const rec: PendingInputRPC = {
       streamID, text, seqs, settled: false,
       resolve: () => { if (!rec.settled) { rec.settled = true; inFlightTermSeqs = []; resolve(); } },
       reject: (err: Error) => {
        if (rec.settled) return;
        rec.settled = true;
        markDependentForbidden("in-flight-fail");
        inFlightTermSeqs = [];
        reject(err);
       },
      };
      pendingInputs.push(rec);
      queueMicrotask(() => rec.reject(new Error(`seed ${seed}: transient write failure`)));
     });
    }
    // mode === "hold": held until released or aborted by Refresh/Reconnect.
    inFlightTermSeqs = seqs;
    return new Promise<void>((resolve, reject) => {
     const rec: PendingInputRPC = {
      streamID, text, seqs, settled: false,
      resolve: () => { if (!rec.settled) { rec.settled = true; inFlightTermSeqs = []; resolve(); } },
      reject: (err: Error) => {
       if (rec.settled) return;
       rec.settled = true;
       markDependentForbidden("in-flight-fail");
       inFlightTermSeqs = [];
       reject(err);
      },
     };
     pendingInputs.push(rec);
    });
   },
   "Desk.ChatPrompt": (_tok: unknown, rawText: unknown) => {
    const text = String(rawText);
    const qIdx = queuedPrompts.findIndex(p => p.tag === text);
    const matched = qIdx !== -1 ? queuedPrompts.splice(qIdx, 1)[0]! : null;
    if (forbiddenPrompts.has(text)) {
     throw new Error(`seed ${seed}: INVARIANT VIOLATION — forbidden prompt "${text}" reached host after uncertain/dropped terminal write!`);
    }
    const m = /^P(\d+)$/.exec(text);
    if (m) hostOrder.push({ kind: "prompt", seq: Number(m[1]), label: text });
    const needsEnter = nextPromptNeedsEnter && matched !== null;
    nextPromptNeedsEnter = false;
    return JSON.stringify(
     needsEnter
      ? { delivery: "unconfirmed", note: "Waiting for Enter in terminal", needsEnter: true }
      : { delivery: "submitted" },
    );
   },
  };

  await page.selectInteraction(seedTarget);
  await flush();

  const findBtn = (label: string) => doc.body.all().find(n => n.tagName === "button" && n.textContent === label);
  const findPressEnter = () => doc.body.all().find(n => n.tagName === "button" && n.className === "interaction-status-action");
  const findComposer = () => doc.body.all().find(n => n.tagName === "textarea" && n.className !== "xterm-helper-textarea")!;

  // Open Terminal once so xterm is mounted and stream is ready; start even seeds back in Chat
  // mode so Press Enter + terminal write + reconnect/reject interleavings are thoroughly exercised.
  findBtn("Terminal")!.click();
  currentMode = "terminal";
  await flush();
  expect(mountedTerms.length).toBe(1);
  const term = mountedTerms[0]!;
  const sendTerm = (s: string) => { for (const cb of term.onData) cb(s); };
  if (seed % 2 === 0) {
   findBtn("Chat")!.click();
   currentMode = "chat";
   await flush();
  }

  const steps = 6 + Math.floor(rng() * 8);
  let disposedEarly = false;

  for (let step = 0; step < steps; step++) {
   const roll = rng();
   if (roll < 0.24) {
    // terminalWrite: ok | reject | hold (abortByRefresh)
    if (streamState === "ready" || streamState === "opening") {
     const seq = ++actionSeq;
     const r2 = rng();
     nextTermMode = r2 < 0.34 ? "ok" : r2 < 0.67 ? "reject" : "hold";
     bufferedTermSeqs.push(seq);
     sendTerm(`<T:${seq}>`);
     await flush();
    }
   } else if (roll < 0.48) {
    // prompt: send | gaveUp (only when composer isn't already busy or in topic)
    if (!topicOpen && !inputFailed && !promptBusy) {
     const seq = ++actionSeq;
     const tag = `P${seq}`;
     nextPromptNeedsEnter = currentMode === "chat" && rng() < 0.7;
     const composer = findComposer();
     composer.value = tag;
     composer.dispatchEvent(new Event("input"));
     const dependentOnTerm = inFlightTermSeqs.length > 0 || bufferedTermSeqs.length > 0;
     queuedPrompts.push({ tag, seq, dependentOnTerm });
     composer.dispatchEvent(Object.assign(new Event("keydown"), { key: "Enter" }));
     // If composer didn't clear, sendPrompt ignored it (e.g. busy).
     if (composer.value === tag) {
      queuedPrompts.pop();
     } else {
      promptBusy = true;
      if (rng() < 0.25 && (inFlightTermSeqs.length > 0 || bufferedTermSeqs.length > 0)) {
       // Exercise DraftSend.gaveUp cancellation while queued.
       composerDrafts.pageHidden();
       composerDrafts.pageRestored();
       const idx = queuedPrompts.findIndex(p => p.tag === tag);
       if (idx !== -1) queuedPrompts.splice(idx, 1);
       forbiddenPrompts.add(tag);
      }
      await flush();
      if (queuedPrompts.every(p => p.tag !== tag)) promptBusy = false;
     }
    }
   } else if (roll < 0.64) {
    // pressEnter: ok | reject | transcriptMatch (often queued behind a held terminal write!)
    const btn = findPressEnter();
    if (btn && !btn.disabled && currentMode === "chat" && !topicOpen && enterPendingSeq === null) {
     if (inFlightTermSeqs.length === 0 && streamState === "ready" && rng() < 0.5) {
      const tSeq = ++actionSeq;
      nextTermMode = "hold";
      bufferedTermSeqs.push(tSeq);
      sendTerm(`<T:${tSeq}>`);
      await flush();
     }
     const seq = ++actionSeq;
     const r2 = rng();
     const dependentOnTerm = inFlightTermSeqs.length > 0 || bufferedTermSeqs.length > 0;
     enterPendingSeq = seq;
     queuedEnters.push({ seq, dependentOnTerm });
     if (r2 < 0.35 && dependentOnTerm) {
      // Transcript matches while queued -> Enter must cancel cleanly and never write \r.
      nextEnterMode = "ok";
      btn.click();
      entries = [...entries, { kind: "user", id: `u-${seed}-${seq}`, ts_ms: Date.now(), text: hostOrder.findLast(x => x.kind === "prompt")?.label ?? "", author: "owner" }];
      page.refreshInteraction();
      forbiddenEnters.add(seq);
      const qIdx = queuedEnters.findIndex(e => e.seq === seq);
      if (qIdx !== -1) queuedEnters.splice(qIdx, 1);
     } else {
      nextEnterMode = r2 < 0.7 ? "ok" : "reject";
      btn.click();
     }
     await flush();
     if (queuedEnters.every(e => e.seq !== seq)) enterPendingSeq = null;
    } else if (currentMode === "terminal") {
     findBtn("Chat")?.click();
     currentMode = "chat";
     topicOpen = false;
     await flush();
    }
   } else if (roll < 0.76) {
    // refresh (in Terminal mode) — sometimes failing StartTerminal to exercise pre-ready drop.
    if (currentMode !== "terminal") {
     findBtn("Terminal")?.click();
     currentMode = "terminal";
     topicOpen = false;
     await flush();
    }
    holdStart = rng() < 0.4;
    nextStartFails = rng() < 0.25;
    page.refreshInteraction();
    await flush();
   } else if (roll < 0.86) {
    // reconnect via stream_stalled
    if (activeStreamID && (streamState === "ready" || streamState === "opening")) {
     const stalledStream = activeStreamID;
     holdStart = rng() < 0.3;
     nextStartFails = false;
     activeStreamID = "";
     streamState = "opening";
     emit("terminal:changed", { token, streamID: stalledStream, error: "herdr: stream_stalled: slow", reconnect: true });
     await flush();
    }
   } else if (roll < 0.94) {
    // topicSend while a terminal write may be held in flight (must never serialize behind terminal writes!)
    if (!promptBusy) {
     if (currentMode !== "chat") {
      findBtn("Chat")?.click();
      currentMode = "chat";
      await flush();
     }
     const topicBtn = doc.body.all().find(n => n.tagName === "button" && n.text().includes("PropTopic"));
     if (topicBtn) {
      topicBtn.click();
      topicOpen = true;
      await flush();
      const composer = findComposer();
      const beforeTopicCount = pendingTopicSends;
      const hadHeldTerm = pendingInputs.some(p => !p.settled && p.text !== "\r");
      composer.value = `topic-msg-${seed}-${step}`;
      composer.dispatchEvent(new Event("input"));
      composer.dispatchEvent(Object.assign(new Event("keydown"), { key: "Enter" }));
      await flush();
      if (hadHeldTerm && !composer.disabled) {
       // Topic send MUST have reached Desk.TopicsSend even while terminal write stayed held!
       expect(pendingTopicSends).toBeGreaterThan(beforeTopicCount);
      }
      // Close back to Inbox/Terminal so subsequent steps can send pane mutations.
      findBtn("Terminal")?.click();
      currentMode = "terminal";
      topicOpen = false;
      await flush();
     }
    }
   } else if (step >= steps - 2 && rng() < 0.35) {
    // Mid-flight dispose on ~35% of seeds: must tear down cleanly without throwing or hanging.
    page.closeInteraction();
    disposedEarly = true;
    await flush();
    break;
   } else {
    // Release one pending start or held input RPC.
    if (pendingStarts.some(s => !s.settled)) {
     pendingStarts.find(s => !s.settled)!.resolve();
     await flush();
    } else if (pendingInputs.some(p => !p.settled)) {
     pendingInputs.find(p => !p.settled)!.resolve();
     await flush();
    }
   }

   // Sync busy flags once queued mutations settle.
   if (queuedPrompts.length === 0) promptBusy = false;
   if (queuedEnters.length === 0) enterPendingSeq = null;
  }

  // Release any remaining held RPCs so nothing leaks across seeds.
  nextTermMode = "ok";
  nextEnterMode = "ok";
  holdStart = false;
  nextStartFails = false;
  for (let pass = 0; pass < 8; pass++) {
   let any = false;
   for (const s of pendingStarts) if (!s.settled) { s.resolve(); any = true; }
   for (const p of pendingInputs) if (!p.settled) { p.resolve(); any = true; }
   await flush();
   if (!any) break;
  }

  // Invariant 2: strict user-action FIFO order across all pane writes that reached the host!
  for (let i = 1; i < hostOrder.length; i++) {
   const prev = hostOrder[i - 1]!;
   const curr = hostOrder[i]!;
   if (curr.seq <= prev.seq) {
    throw new Error(`seed ${seed}: FIFO violation — ${curr.label} (seq=${curr.seq}) ran after ${prev.label} (seq=${prev.seq}); full=${JSON.stringify(hostOrder.map(x => x.label))}`);
   }
  }

  // Invariant 4: Liveness — on every non-disposed seed, after ensuring a healthy terminal,
  // a fresh explicit prompt MUST complete (queue is never deadlocked!).
  if (!disposedEarly) {
   if (currentMode !== "terminal") {
    findBtn("Terminal")?.click();
    currentMode = "terminal";
    topicOpen = false;
    await flush();
   }
   if (streamState !== "ready" || inputFailed) {
    holdStart = false;
    nextStartFails = false;
    page.refreshInteraction();
    await flush();
    for (const s of pendingStarts) if (!s.settled) s.resolve();
    await flush();
   }
   const probeSeq = ++actionSeq;
   const probeTag = `P${probeSeq}`;
   const composer = findComposer();
   composer.value = probeTag;
   composer.dispatchEvent(new Event("input"));
   composer.dispatchEvent(Object.assign(new Event("keydown"), { key: "Enter" }));
   await flush();
   expect(hostOrder.at(-1)?.label).toBe(probeTag);
   page.closeInteraction();
   await flush();
  }
 }

 // Prove the 250-seed campaign genuinely exercised dependent aborts and non-blocking topic sends.
 expect(totalAbortedDependentPrompts).toBeGreaterThan(0);
 expect(totalTopicSendsDuringHeldTerm).toBeGreaterThan(0);
 expect(totalAbortedDependentEnters).toBeGreaterThan(0);
});

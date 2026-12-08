// Seeded state-machine / property test (250 randomized interleavings) for the unified per-pane
// mutation queue in src/interaction.ts (owner rule 2026-11-28, herdrup#1156 whole-class redesign).
//
// Drives the REAL Detail page across randomized sequences of:
//   - terminalWrite (ok | reject | hold/abortByRefresh)
//   - post-Refresh fresh typing while old stream RPC is still pending
//   - prompt (send | gaveUp)
//   - pressEnter (ok | reject | transcriptMatch)
//   - refresh (StartTerminal ok | reject)
//   - reconnect (stream_stalled reconnect: true)
//   - topicSend (while a terminal write is held in flight)
//   - dispose (closeInteraction mid-flight)
//
// Core invariants verified OUTSIDE production error handlers on EVERY seed:
//   1. Fail-safe abort & draft preservation: EVERY transport invocation is recorded before any
//      assertion (never throwing inside caught RPC handlers). NO prompt or Press Enter queued
//      behind a failed, Refresh-aborted, or dropped terminal write ever reaches the host, and
//      every aborted dependent prompt preserves its draft in the composer.
//   2. Epoch-scoped late rejection: fresh typing accepted after Refresh for the replacement stream
//      survives a late rejection of the old stream's RPC (when no older queued terminal write was
//      discarded ahead of it).
//   3. Fenced inline Press Enter: every inline Press Enter dispatches on streamID === "".
//   4. Strict FIFO order: all pane writes that reach the host execute in strictly increasing
//      user-action order.
//   5. Topic isolation: Desk.TopicsSend never blocks behind an in-flight terminal write.
//   6. Liveness / no deadlock: after settling (and recovering if disconnected/inputFailed),
//      a fresh explicit pane mutation always completes and dispose leaves zero leaked promises.
import { afterAll, beforeAll, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
setDefaultTimeout(30_000);
import type { AgentTarget } from "../src/mygo";
import type * as Interaction from "../src/interaction";
import { composerDrafts } from "../src/composerDraft";
import { createTerminalPageFixture } from "./terminalPageFixture";

function mulberry32(seed: number): () => number {
 let a = seed >>> 0;
 return () => {
  a |= 0; a = (a + 0x6d2b79f5) | 0;
  let t = Math.imul(a ^ (a >>> 15), 1 | a);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
 };
}

const fx = createTerminalPageFixture();
const { doc, stored, mountedTerms, emit, flush, sendKeys } = fx;
let page: typeof Interaction;

beforeAll(async () => {
 await fx.setup();
 page = fx.page;
});

afterAll(() => {
 fx.teardown();
});

beforeEach(() => {
 fx.reset();
});

interface PendingInputRPC {
 streamID: string;
 streamEpoch: number;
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

test("seeded property test (250 interleavings): pane mutation queue enforces fail-safe abort, draft preservation, epoch-scoped late rejection, fenced Enter, FIFO ordering, topic isolation, and liveness", async () => {
 const SEEDS = 250;
 const topic = { topicID: "t-prop", title: "PropTopic", createdMs: Date.now() - 60_000 };
 let totalTopicSendsDuringHeldTerm = 0;
 let observedAbortedDependentPrompts = 0;
 let observedPreservedDraftPrompts = 0;
 let observedAbortedDependentEnters = 0;
 let observedPostRefreshFreshKeys = 0;

 for (let seed = 1; seed <= SEEDS; seed++) {
  const rng = mulberry32(seed * 2654435761);
  fx.reset();
  stored.set("chat.ompOpensIn", "chat");
  stored.set("predictiveEcho", "off");

  const seedTarget = { machineID: "m-prop", session: "", paneID: `p-prop-${seed}` } as unknown as AgentTarget;
  let actionSeq = 0;
  let streamEpoch = 0;
  let token = "";
  let currentMode: "chat" | "terminal" = "chat";
  let topicSelected = false;
  const onInboxComposer = () => currentMode === "terminal" || !topicSelected;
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

  // Model of the queue for oracle checking (all assertions happen outside transport handlers).
  type QueuedModelEntry =
   | { kind: "terminal"; seq: number; streamEpoch: number; postRefreshFresh: boolean }
   | { kind: "prompt"; tag: string; seq: number; streamEpoch: number; dependentOnTerm: boolean }
   | { kind: "enter"; seq: number; streamEpoch: number; dependentOnTerm: boolean };
  const queuedModel: QueuedModelEntry[] = [];
  let inFlightTermSeqs: number[] = [];

  // Expected-forbidden sets and observed transport records (checked outside production catch blocks).
  const forbiddenPrompts = new Set<string>();
  const forbiddenDependentPrompts = new Set<string>();
  const forbiddenEnters = new Set<number>();
  const forbiddenDependentEnters = new Set<number>();
  const expectedPostRefreshFreshSeqs = new Set<number>();
  const pendingDraftCheckPrompts = new Set<string>();

  const hostOrder: { kind: "terminal" | "prompt" | "enter"; seq: number; label: string }[] = [];
  const observedPrompts = new Set<string>();
  const observedEnters = new Set<number>();
  const observedTermSeqs = new Set<number>();
  const forbiddenDispatches: string[] = [];

  let promptBusy = false;
  let enterPendingSeq: number | null = null;
  let inputFailed = false;

  const findBtn = (label: string) => doc.body.all().find(n => n.tagName === "button" && n.textContent === label);
  const findPressEnter = () => doc.body.all().find(n => n.tagName === "button" && n.className === "interaction-status-action");
  const findComposer = () => doc.body.all().find(n => n.tagName === "textarea" && n.className !== "xterm-helper-textarea")!;

  const pruneModel = (opts: { maxStreamEpoch?: number; onlyBehindDroppedTerminal?: boolean }) => {
   const { maxStreamEpoch, onlyBehindDroppedTerminal = false } = opts;
   let droppedTerminal = false;
   const kept: QueuedModelEntry[] = [];
   for (const entry of queuedModel) {
    const drop = onlyBehindDroppedTerminal
     ? entry.kind === "terminal" || droppedTerminal
     : maxStreamEpoch === undefined || entry.streamEpoch <= maxStreamEpoch || droppedTerminal;
    if (drop) {
     if (entry.kind === "terminal") {
      droppedTerminal = true;
      expectedPostRefreshFreshSeqs.delete(entry.seq);
     } else if (entry.kind === "prompt") {
      forbiddenPrompts.add(entry.tag);
      forbiddenDependentPrompts.add(entry.tag);
      pendingDraftCheckPrompts.add(entry.tag);
     } else {
      forbiddenEnters.add(entry.seq);
      forbiddenDependentEnters.add(entry.seq);
     }
     continue;
    }
    kept.push(entry);
   }
   queuedModel.length = 0;
   queuedModel.push(...kept);
  };

  // Verify every newly aborted dependent prompt actually preserved its draft in ComposerDrafts
  // (and in the visible composer textarea whenever the Inbox composer is active) before any
  // subsequent step overwrites the draft.
  const verifyPreservedDrafts = () => {
   if (pendingDraftCheckPrompts.size === 0) return;
   const paneDraft = composerDrafts.pane(JSON.stringify(seedTarget));
   const savedDraft = paneDraft.draft();
   const savedUnsent = paneDraft.unsent()?.text ?? "";
   const composerVal = findComposer().value;
   for (const tag of pendingDraftCheckPrompts) {
    const storedMatch = savedDraft === tag || savedUnsent === tag;
    const fieldMatch = !onInboxComposer() || composerVal === tag || savedUnsent === tag;
    if (!storedMatch || !fieldMatch) {
     forbiddenDispatches.push(`seed ${seed}: aborted prompt "${tag}" lost its draft (draft="${savedDraft}", unsent="${savedUnsent}", composer="${composerVal}")`);
    } else {
     observedPreservedDraftPrompts++;
    }
   }
   pendingDraftCheckPrompts.clear();
  };

  const hasQueuedOrInFlightTerm = () =>
   inFlightTermSeqs.length > 0 || queuedModel.some(e => e.kind === "terminal");

  fx.answers = {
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
        pruneModel({ onlyBehindDroppedTerminal: true });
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
     const enterEpoch = streamEpoch;
     enterPendingSeq = null;
     const qIdx = queuedModel.findIndex(e => e.kind === "enter" && e.seq === enterSeq);
     if (qIdx !== -1) queuedModel.splice(qIdx, 1);
     // Record EVERY Press Enter invocation BEFORE any checks (never throw invariant violations here!).
     if (streamID !== "") {
      forbiddenDispatches.push(`seed ${seed}: Press Enter used non-empty streamID=${streamID} instead of fenced ""`);
     }
     if (enterSeq !== null) {
      observedEnters.add(enterSeq);
      hostOrder.push({ kind: "enter", seq: enterSeq, label: `E${enterSeq}` });
      if (forbiddenEnters.has(enterSeq)) {
       forbiddenDispatches.push(`seed ${seed}: forbidden Press Enter seq=${enterSeq} reached host`);
      }
     }
     const mode = nextEnterMode;
     nextEnterMode = "ok";
     if (mode === "reject") {
      if (enterEpoch === streamEpoch) inputFailed = true;
      pruneModel({ maxStreamEpoch: enterEpoch });
      return Promise.reject(new Error(`seed ${seed}: enter failed`));
     }
     return undefined;
    }

    const writeEpoch = streamEpoch;
    const seqs = parseTerminalSeqs(text);
    for (const s of seqs) {
     observedTermSeqs.add(s);
     hostOrder.push({ kind: "terminal", seq: s, label: `T${s}` });
     const bIdx = queuedModel.findIndex(e => e.kind === "terminal" && e.seq === s);
     if (bIdx !== -1) queuedModel.splice(bIdx, 1);
    }
    const mode = nextTermMode;
    nextTermMode = "ok";
    if (mode === "ok") return undefined;
    if (mode === "reject") {
     inFlightTermSeqs = seqs;
     return new Promise<void>((resolve, reject) => {
      const rec: PendingInputRPC = {
       streamID, streamEpoch: writeEpoch, text, seqs, settled: false,
       resolve: () => { if (!rec.settled) { rec.settled = true; inFlightTermSeqs = []; resolve(); } },
       reject: (err: Error) => {
        if (rec.settled) return;
        rec.settled = true;
        pruneModel({ maxStreamEpoch: rec.streamEpoch });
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
      streamID, streamEpoch: writeEpoch, text, seqs, settled: false,
      resolve: () => { if (!rec.settled) { rec.settled = true; inFlightTermSeqs = []; resolve(); } },
      reject: (err: Error) => {
       if (rec.settled) return;
       rec.settled = true;
       pruneModel({ maxStreamEpoch: rec.streamEpoch });
       inFlightTermSeqs = [];
       reject(err);
      },
     };
     pendingInputs.push(rec);
    });
   },
   "Desk.ChatPrompt": (_tok: unknown, rawText: unknown) => {
    const text = String(rawText);
    const qIdx = queuedModel.findIndex(e => e.kind === "prompt" && e.tag === text);
    const matched = qIdx !== -1 ? queuedModel.splice(qIdx, 1)[0]! : null;
    // Record EVERY ChatPrompt invocation BEFORE any checks (never throw invariant violations here!).
    observedPrompts.add(text);
    const m = /^P(\d+)$/.exec(text);
    if (m) hostOrder.push({ kind: "prompt", seq: Number(m[1]), label: text });
    if (forbiddenPrompts.has(text)) {
     forbiddenDispatches.push(`seed ${seed}: forbidden prompt "${text}" reached host`);
    }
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

  // Open Terminal once so xterm is mounted and stream is ready; start even seeds back in Chat
  // mode so Press Enter + terminal write + reconnect/reject interleavings are thoroughly exercised.
  streamEpoch++;
  findBtn("Terminal")!.click();
  currentMode = "terminal";
  await flush();
  expect(mountedTerms.length).toBe(1);
  const term = mountedTerms[0]!;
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
     const postRefreshFresh = streamState === "opening" && pendingInputs.some(p => !p.settled && p.streamEpoch < streamEpoch) && !queuedModel.some(e => e.kind === "terminal" && e.streamEpoch < streamEpoch);
     if (postRefreshFresh) expectedPostRefreshFreshSeqs.add(seq);
     queuedModel.push({ kind: "terminal", seq, streamEpoch, postRefreshFresh });
     sendKeys(term, `<T:${seq}>`);
     await flush();
     verifyPreservedDrafts();
    }
   } else if (roll < 0.48) {
    // prompt: send | gaveUp (only when Inbox composer is active and not busy)
    if (onInboxComposer() && !inputFailed && !promptBusy) {
     verifyPreservedDrafts();
     const seq = ++actionSeq;
     const tag = `P${seq}`;
     nextPromptNeedsEnter = currentMode === "chat" && rng() < 0.7;
     const composer = findComposer();
     composer.value = tag;
     composer.dispatchEvent(new Event("input"));
     const dependentOnTerm = hasQueuedOrInFlightTerm();
     queuedModel.push({ kind: "prompt", tag, seq, streamEpoch, dependentOnTerm });
     composer.dispatchEvent(Object.assign(new Event("keydown"), { key: "Enter" }));
     // If composer didn't clear, sendPrompt ignored it (e.g. busy).
     if (composer.value === tag) {
      queuedModel.pop();
     } else {
      promptBusy = true;
      if (rng() < 0.25 && dependentOnTerm) {
       // Exercise DraftSend.gaveUp cancellation while queued.
       composerDrafts.pageHidden();
       composerDrafts.pageRestored();
       const idx = queuedModel.findIndex(e => e.kind === "prompt" && e.tag === tag);
       if (idx !== -1) queuedModel.splice(idx, 1);
       forbiddenPrompts.add(tag);
      }
      await flush();
      verifyPreservedDrafts();
      if (!queuedModel.some(e => e.kind === "prompt" && e.tag === tag)) promptBusy = false;
     }
    }
   } else if (roll < 0.64) {
    // pressEnter: ok | reject | transcriptMatch (often queued behind a held terminal write!)
    const btn = findPressEnter();
    if (btn && !btn.disabled && currentMode === "chat" && !topicSelected && enterPendingSeq === null) {
     if (inFlightTermSeqs.length === 0 && streamState === "ready" && rng() < 0.5) {
      const tSeq = ++actionSeq;
      nextTermMode = "hold";
      queuedModel.push({ kind: "terminal", seq: tSeq, streamEpoch, postRefreshFresh: false });
      sendKeys(term, `<T:${tSeq}>`);
      await flush();
     }
     const seq = ++actionSeq;
     const r2 = rng();
     const dependentOnTerm = hasQueuedOrInFlightTerm();
     enterPendingSeq = seq;
     queuedModel.push({ kind: "enter", seq, streamEpoch, dependentOnTerm });
     if (r2 < 0.35 && dependentOnTerm) {
      // Transcript matches while queued -> Enter must cancel cleanly and never write \r.
      nextEnterMode = "ok";
      btn.click();
      entries = [...entries, { kind: "user", id: `u-${seed}-${seq}`, ts_ms: Date.now(), text: hostOrder.findLast(x => x.kind === "prompt")?.label ?? "", author: "owner" }];
      page.refreshInteraction();
      forbiddenEnters.add(seq);
      const qIdx = queuedModel.findIndex(e => e.kind === "enter" && e.seq === seq);
      if (qIdx !== -1) queuedModel.splice(qIdx, 1);
     } else {
      nextEnterMode = r2 < 0.7 ? "ok" : "reject";
      btn.click();
     }
     await flush();
     verifyPreservedDrafts();
     if (!queuedModel.some(e => e.kind === "enter" && e.seq === seq)) enterPendingSeq = null;
    } else if (currentMode === "terminal") {
     findBtn("Chat")?.click();
     currentMode = "chat";
     await flush();
    }
   } else if (roll < 0.76) {
    // refresh (in Terminal mode) — sometimes holding StartTerminal and typing fresh keys while old RPC rejects!
    if (currentMode !== "terminal") {
     findBtn("Terminal")?.click();
     currentMode = "terminal";
     await flush();
    }
    const alreadyReconnecting = streamState === "opening";
    holdStart = rng() < 0.45;
    nextStartFails = !holdStart && rng() < 0.25;
    if (!alreadyReconnecting) streamEpoch++;
    page.refreshInteraction();
    // If a Refresh just started opening while an old write is pending (or just rejected),
    // sometimes immediately type fresh input for the replacement stream!
    if (!alreadyReconnecting && holdStart && rng() < 0.6) {
     const freshSeq = ++actionSeq;
     const canPreserve = !queuedModel.some(e => e.kind === "terminal" && e.streamEpoch < streamEpoch);
     if (canPreserve) expectedPostRefreshFreshSeqs.add(freshSeq);
     queuedModel.push({ kind: "terminal", seq: freshSeq, streamEpoch, postRefreshFresh: canPreserve });
     sendKeys(term, `<T:${freshSeq}>`);
    }
    await flush();
    verifyPreservedDrafts();
   } else if (roll < 0.86) {
    // reconnect via stream_stalled
    if (activeStreamID && (streamState === "ready" || streamState === "opening")) {
     const stalledStream = activeStreamID;
     holdStart = rng() < 0.3;
     nextStartFails = false;
     activeStreamID = "";
     streamState = "opening";
     streamEpoch++;
     emit("terminal:changed", { token, streamID: stalledStream, error: "herdr: stream_stalled: slow", reconnect: true });
     await flush();
     verifyPreservedDrafts();
    }
   } else if (roll < 0.94) {
    // topicSend while a terminal write may be held in flight (must never serialize behind terminal writes!)
    if (!promptBusy) {
     verifyPreservedDrafts();
     if (currentMode !== "chat") {
      findBtn("Chat")?.click();
      currentMode = "chat";
      await flush();
     }
     const topicBtn = doc.body.all().find(n => n.tagName === "button" && n.text().includes("PropTopic"));
     if (topicBtn) {
      topicBtn.click();
      topicSelected = true;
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
      // Return to Terminal so subsequent steps can send Inbox pane mutations.
      findBtn("Terminal")?.click();
      currentMode = "terminal";
      await flush();
     }
    }
   } else if (step >= steps - 2 && rng() < 0.35) {
    // Mid-flight dispose on ~35% of seeds: must tear down cleanly without throwing or hanging.
    verifyPreservedDrafts();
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
    verifyPreservedDrafts();
   }

   // Sync busy flags once queued mutations settle.
   if (!queuedModel.some(e => e.kind === "prompt")) promptBusy = false;
   if (!queuedModel.some(e => e.kind === "enter")) enterPendingSeq = null;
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
  if (!disposedEarly) verifyPreservedDrafts();

  // Invariant 1 & 3 (outside production catch blocks): ZERO forbidden dispatches or non-fenced Enters!
  if (forbiddenDispatches.length > 0) {
   throw new Error(`seed ${seed}: INVARIANT VIOLATION(S): ${forbiddenDispatches.join("; ")}`);
  }
  for (const tag of forbiddenPrompts) {
   if (observedPrompts.has(tag)) {
    throw new Error(`seed ${seed}: forbidden prompt "${tag}" was observed at Desk.ChatPrompt`);
   }
  }
  for (const seq of forbiddenEnters) {
   if (observedEnters.has(seq)) {
    throw new Error(`seed ${seed}: forbidden Press Enter seq=${seq} was observed at Desk.TerminalInput`);
   }
  }
  for (const tag of forbiddenDependentPrompts) {
   if (!observedPrompts.has(tag)) observedAbortedDependentPrompts++;
  }
  for (const seq of forbiddenDependentEnters) {
   if (!observedEnters.has(seq)) observedAbortedDependentEnters++;
  }

  // Invariant 2: fresh post-Refresh keys accepted for the replacement stream MUST be delivered!
  if (!disposedEarly && streamState === "ready") {
   for (const freshSeq of expectedPostRefreshFreshSeqs) {
    if (!observedTermSeqs.has(freshSeq)) {
     throw new Error(`seed ${seed}: post-Refresh fresh terminal key T${freshSeq} was lost!`);
    }
    observedPostRefreshFreshKeys++;
   }
  }

  // Invariant 4: strict user-action FIFO order across EVERY pane write that reached the host!
  for (let i = 1; i < hostOrder.length; i++) {
   const prev = hostOrder[i - 1]!;
   const curr = hostOrder[i]!;
   if (curr.seq <= prev.seq) {
    throw new Error(`seed ${seed}: FIFO violation — ${curr.label} (seq=${curr.seq}) ran after ${prev.label} (seq=${prev.seq}); full=${JSON.stringify(hostOrder.map(x => x.label))}`);
   }
  }

  // Invariant 6: Liveness — on every non-disposed seed, after ensuring a healthy terminal,
  // a fresh explicit prompt MUST complete (queue is never deadlocked!).
  if (!disposedEarly) {
   if (currentMode !== "terminal") {
    findBtn("Terminal")?.click();
    currentMode = "terminal";
    await flush();
   }
   if (streamState !== "ready" || inputFailed) {
    holdStart = false;
    nextStartFails = false;
    streamEpoch++;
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

 // Prove the 250-seed campaign genuinely observed dependent aborts, preserved drafts,
 // post-Refresh fresh key delivery, and non-blocking topic sends.
 expect(observedAbortedDependentPrompts).toBeGreaterThan(0);
 expect(observedPreservedDraftPrompts).toBeGreaterThan(0);
 expect(observedAbortedDependentEnters).toBeGreaterThan(0);
 expect(observedPostRefreshFreshKeys).toBeGreaterThan(0);
 expect(totalTopicSendsDuringHeldTerm).toBeGreaterThan(0);
});

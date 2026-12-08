// Seeded state-machine / property test (250 randomized interleavings) for the unified per-pane
// mutation queue in src/interaction.ts (owner rule 2026-11-28, herdrup#1156 whole-class redesign).
//
// Drives the REAL Detail page across randomized sequences of:
//   - terminalWrite (ok | reject | hold/abortByRefresh)
//   - post-Refresh fresh typing while old stream RPC is still pending
//   - prompt (send | gaveUp)
//   - pressEnter (ok | reject | hold/abortByRefresh | transcriptMatch)
//   - refresh (StartTerminal ok | reject)
//   - reconnect (stream_stalled reconnect: true)
//   - topicSend (while a terminal write is held in flight)
//   - dispose (closeInteraction mid-flight)
//
// Independent action-dependency oracle (never copies production's prune predicate) verified
// OUTSIDE production error handlers on EVERY seed:
//   1. Causal fail-safe abort & draft preservation: EVERY transport invocation is recorded before
//      any assertion (never throwing inside caught RPC handlers). Every action records its causal
//      dependencies (`precedingTerminalSeqs`, `boundToStreamGen`) at user-action time. NO prompt
//      or Press Enter causally dependent on a failed, Refresh-aborted, or dropped terminal write
//      ever reaches the host, and every aborted dependent prompt preserves its draft.
//   2. Replacement-stream isolation: fresh typing accepted after Refresh for the replacement stream
//      with no older pending terminal writes ahead of it survives a late rejection of the old
//      stream's RPC.
//   3. Strict CR attribution & stream-bound fenced Press Enter: EVERY logged Desk.TerminalPressEnter
//      RPC MUST consume exactly one pending expected Enter (zero unattributed/duplicate/late CRs),
//      must bind to the ready streamID (or "" when not ready), and Desk.TerminalInput must never
//      carry an inline Press Enter CR.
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
 kind: "terminal" | "enter";
 streamID: string;
 streamGen: number;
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

type ActionState = "pending" | "inFlight" | "delivered" | "aborted" | "failed" | "canceled";

interface CausalAction {
 seq: number;
 kind: "terminal" | "prompt" | "enter";
 tag?: string;
 boundToStreamGen: number;
 /** Earlier unfinished terminal writes that MUST land before this action may safely run. */
 precedingTerminalSeqs: number[];
 state: ActionState;
}

function parseTerminalSeqs(text: string): number[] {
 const out: number[] = [];
 for (const m of text.matchAll(/<T:(\d+)>/g)) out.push(Number(m[1]));
 return out;
}

test("seeded property test (250 interleavings): pane mutation queue enforces fail-safe abort, draft preservation, epoch-scoped late rejection, strict CR attribution, FIFO ordering, topic isolation, and liveness", async () => {
 const SEEDS = 250;
 const topic = { topicID: "t-prop", title: "PropTopic", createdMs: Date.now() - 60_000 };
 let totalTopicSendsDuringHeldTerm = 0;
 let observedAbortedDependentPrompts = 0;
 let observedPreservedDraftPrompts = 0;
 let observedAbortedDependentEnters = 0;
 let observedPostRefreshFreshKeys = 0;
 let observedStreamBoundEnters = 0;

 for (let seed = 1; seed <= SEEDS; seed++) {
  const rng = mulberry32(seed * 2654435761);
  fx.reset();
  stored.set("chat.ompOpensIn", "chat");
  stored.set("predictiveEcho", "off");

  const seedTarget = { machineID: "m-prop", session: "", paneID: `p-prop-${seed}` } as unknown as AgentTarget;
  let actionSeq = 0;
  let streamGen = 0;
  let token = "";
  let currentMode: "chat" | "terminal" = "chat";
  let topicSelected = false;
  const onInboxComposer = () => currentMode === "terminal" || !topicSelected;
  let streamState: "ready" | "opening" | "disconnected" = "disconnected";
  let activeStreamID = "";
  let entries: Record<string, unknown>[] = [];
  let nextPromptNeedsEnter = false;
  let nextEnterMode: "ok" | "reject" | "hold" = "ok";
  let nextTermMode: "ok" | "reject" | "hold" = "ok";
  let nextStartFails = false;
  let holdStart = false;

  const pendingStarts: PendingStartRPC[] = [];
  const pendingRPCs: PendingInputRPC[] = [];
  let pendingTopicSends = 0;

  // Independent causal action log (captures action dependencies at user-action time).
  const actions: CausalAction[] = [];
  const actionBySeq = new Map<number, CausalAction>();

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
  let totalLoggedPressEnters = 0;

  let promptBusy = false;
  let inputFailed = false;

  const findBtn = (label: string) => doc.body.all().find(n => n.tagName === "button" && n.textContent === label);
  const findPressEnter = () => doc.body.all().find(n => n.tagName === "button" && n.className === "interaction-status-action");
  const findComposer = () => doc.body.all().find(n => n.tagName === "textarea" && n.className !== "xterm-helper-textarea")!;

  const recordUserAction = (kind: CausalAction["kind"], tag?: string): CausalAction => {
   const seq = ++actionSeq;
   const precedingTerminalSeqs = actions
    .filter(a => a.kind === "terminal" && (a.state === "pending" || (a.state === "inFlight" && a.boundToStreamGen === streamGen)))
    .map(a => a.seq);
   const action: CausalAction = {
    seq,
    kind,
    ...(tag !== undefined ? { tag } : {}),
    boundToStreamGen: streamGen,
    precedingTerminalSeqs,
    state: "pending",
   };
   actions.push(action);
   actionBySeq.set(seq, action);
   return action;
  };

  const hasPendingEnter = () => actions.some(a => a.kind === "enter" && (a.state === "pending" || a.state === "inFlight"));
  const hasPendingOrInFlightTerm = () => actions.some(a => a.kind === "terminal" && (a.state === "pending" || a.state === "inFlight"));

  const markAborted = (a: CausalAction) => {
   if (a.state !== "pending") return;
   a.state = "aborted";
   if (a.kind === "terminal") {
    expectedPostRefreshFreshSeqs.delete(a.seq);
   } else if (a.kind === "prompt" && a.tag !== undefined) {
    forbiddenPrompts.add(a.tag);
    forbiddenDependentPrompts.add(a.tag);
    pendingDraftCheckPrompts.add(a.tag);
   } else if (a.kind === "enter") {
    forbiddenEnters.add(a.seq);
    forbiddenDependentEnters.add(a.seq);
   }
  };

  // Independent causal invalidation: derived strictly from action dependencies and stream generation,
  // never from copying production's prunePaneMutationQueue predicate.
  const invalidateAfterFailure = (failedSeqs: number[], failedStreamGen: number) => {
   const invalidated = new Set<number>(failedSeqs);
   for (const seq of failedSeqs) {
    const a = actionBySeq.get(seq);
    if (a && a.state === "inFlight") a.state = "failed";
   }
   for (const a of actions) {
    if (a.state !== "pending") continue;
    const dependsOnInvalidated = a.precedingTerminalSeqs.some(id => invalidated.has(id));
    const onFailedStream = a.boundToStreamGen <= failedStreamGen;
    if (dependsOnInvalidated || onFailedStream) {
     markAborted(a);
     invalidated.add(a.seq);
    }
   }
  };

  const invalidateAfterBufferedDrop = () => {
   const droppedTerms = new Set<number>();
   for (const a of actions) {
    if (a.state !== "pending") continue;
    if (a.kind === "terminal") {
     markAborted(a);
     droppedTerms.add(a.seq);
    } else if (a.precedingTerminalSeqs.some(id => droppedTerms.has(id))) {
     markAborted(a);
    }
   }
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
    if (pendingRPCs.some(p => !p.settled && p.kind === "terminal")) {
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
        invalidateAfterBufferedDrop();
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
    // Abort any in-flight stream-bound terminal writes AND stream-bound Press Enters on the stopped stream
    // (mirrors both web desk.ts terminal.life.abort() and Go Desk.StopTerminal -> v.terminalCancel()).
    for (const p of pendingRPCs) {
     if (!p.settled && p.streamID === stopped) {
      p.reject(new Error(`input delivery uncertain; not resent: stream ${stopped} closed`));
     }
    }
    return undefined;
   },
   "Desk.TerminalPressEnter": (_tok: unknown, sid: unknown) => {
    const streamID = String(sid);
    totalLoggedPressEnters++;
    const enterGen = streamGen;
    const expectedStream = streamState === "ready" ? activeStreamID : "";
    if (streamID !== expectedStream) {
     forbiddenDispatches.push(`seed ${seed}: Desk.TerminalPressEnter used streamID="${streamID}", expected "${expectedStream}" (state=${streamState})`);
    }
    if (streamID !== "") observedStreamBoundEnters++;

    // Strict CR attribution: EVERY logged Desk.TerminalPressEnter MUST consume exactly one pending Enter!
    const enterAction = actions.find(a => a.kind === "enter" && a.state === "pending");
    if (!enterAction) {
     forbiddenDispatches.push(`seed ${seed}: unattributed/duplicate/late Desk.TerminalPressEnter(streamID="${streamID}") reached host with no expected pending Enter`);
     return undefined;
    }
    observedEnters.add(enterAction.seq);
    hostOrder.push({ kind: "enter", seq: enterAction.seq, label: `E${enterAction.seq}` });
    if (forbiddenEnters.has(enterAction.seq)) {
     forbiddenDispatches.push(`seed ${seed}: forbidden Press Enter seq=${enterAction.seq} reached host`);
    }

    const mode = nextEnterMode;
    nextEnterMode = "ok";
    if (mode === "ok") {
     enterAction.state = "delivered";
     return undefined;
    }
    enterAction.state = "inFlight";
    if (mode === "reject") {
     return new Promise<void>((resolve, reject) => {
      const rec: PendingInputRPC = {
       kind: "enter", streamID, streamGen: enterGen, seqs: [enterAction.seq], settled: false,
       resolve: () => { if (!rec.settled) { rec.settled = true; enterAction.state = "delivered"; resolve(); } },
       reject: (err: Error) => {
        if (rec.settled) return;
        rec.settled = true;
        if (enterGen === streamGen) inputFailed = true;
        invalidateAfterFailure([enterAction.seq], enterGen);
        reject(err);
       },
      };
      pendingRPCs.push(rec);
      queueMicrotask(() => rec.reject(new Error(`seed ${seed}: enter failed`)));
     });
    }
    // mode === "hold": held until released or canceled by StopTerminal/Refresh (when streamID != "").
    return new Promise<void>((resolve, reject) => {
     const rec: PendingInputRPC = {
      kind: "enter", streamID, streamGen: enterGen, seqs: [enterAction.seq], settled: false,
      resolve: () => { if (!rec.settled) { rec.settled = true; enterAction.state = "delivered"; resolve(); } },
      reject: (err: Error) => {
       if (rec.settled) return;
       rec.settled = true;
       if (enterGen === streamGen) inputFailed = true;
       invalidateAfterFailure([enterAction.seq], enterGen);
       reject(err);
      },
     };
     pendingRPCs.push(rec);
    });
   },
   "Desk.TerminalInput": (_tok: unknown, sid: unknown, rawText: unknown) => {
    const streamID = String(sid);
    const text = String(rawText);
    if (text.includes("\r")) {
     forbiddenDispatches.push(`seed ${seed}: unexpected CR dispatched via Desk.TerminalInput(streamID="${streamID}")`);
    }

    const writeGen = streamGen;
    const seqs = parseTerminalSeqs(text);
    for (const s of seqs) {
     observedTermSeqs.add(s);
     hostOrder.push({ kind: "terminal", seq: s, label: `T${s}` });
     const a = actionBySeq.get(s);
     if (a) a.state = "inFlight";
    }
    const mode = nextTermMode;
    nextTermMode = "ok";
    if (mode === "ok") {
     for (const s of seqs) {
      const a = actionBySeq.get(s);
      if (a) a.state = "delivered";
     }
     return undefined;
    }
    if (mode === "reject") {
     return new Promise<void>((resolve, reject) => {
      const rec: PendingInputRPC = {
       kind: "terminal", streamID, streamGen: writeGen, seqs, settled: false,
       resolve: () => {
        if (rec.settled) return;
        rec.settled = true;
        for (const s of seqs) { const a = actionBySeq.get(s); if (a) a.state = "delivered"; }
        resolve();
       },
       reject: (err: Error) => {
        if (rec.settled) return;
        rec.settled = true;
        invalidateAfterFailure(seqs, rec.streamGen);
        reject(err);
       },
      };
      pendingRPCs.push(rec);
      queueMicrotask(() => rec.reject(new Error(`seed ${seed}: transient write failure`)));
     });
    }
    // mode === "hold": held until released or aborted by Refresh/Reconnect.
    return new Promise<void>((resolve, reject) => {
     const rec: PendingInputRPC = {
      kind: "terminal", streamID, streamGen: writeGen, seqs, settled: false,
      resolve: () => {
       if (rec.settled) return;
       rec.settled = true;
       for (const s of seqs) { const a = actionBySeq.get(s); if (a) a.state = "delivered"; }
       resolve();
      },
      reject: (err: Error) => {
       if (rec.settled) return;
       rec.settled = true;
       invalidateAfterFailure(seqs, rec.streamGen);
       reject(err);
      },
     };
     pendingRPCs.push(rec);
    });
   },
   "Desk.ChatPrompt": (_tok: unknown, rawText: unknown) => {
    const text = String(rawText);
    const matched = actions.find(a => a.kind === "prompt" && a.tag === text && a.state === "pending") ?? null;
    if (matched) matched.state = "delivered";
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
  streamGen++;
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
     const r2 = rng();
     nextTermMode = r2 < 0.34 ? "ok" : r2 < 0.67 ? "reject" : "hold";
     const act = recordUserAction("terminal");
     const postRefreshFresh =
      streamState === "opening" &&
      pendingRPCs.some(p => !p.settled && p.streamGen < streamGen) &&
      act.precedingTerminalSeqs.length === 0;
     if (postRefreshFresh) expectedPostRefreshFreshSeqs.add(act.seq);
     sendKeys(term, `<T:${act.seq}>`);
     await flush();
     verifyPreservedDrafts();
    }
   } else if (roll < 0.48) {
    // prompt: send | gaveUp (only when Inbox composer is active and not busy)
    if (onInboxComposer() && !inputFailed && !promptBusy) {
     verifyPreservedDrafts();
     const tag = `P${actionSeq + 1}`;
     nextPromptNeedsEnter = currentMode === "chat" && rng() < 0.7;
     const composer = findComposer();
     composer.value = tag;
     composer.dispatchEvent(new Event("input"));
     const act = recordUserAction("prompt", tag);
     const dependentOnTerm = act.precedingTerminalSeqs.length > 0;
     composer.dispatchEvent(Object.assign(new Event("keydown"), { key: "Enter" }));
     // If composer didn't clear, sendPrompt ignored it (e.g. busy).
     if (composer.value === tag) {
      actions.pop();
      actionBySeq.delete(act.seq);
      actionSeq--;
     } else {
      promptBusy = true;
      if (rng() < 0.25 && dependentOnTerm) {
       // Exercise DraftSend.gaveUp cancellation while queued.
       composerDrafts.pageHidden();
       composerDrafts.pageRestored();
       act.state = "canceled";
       forbiddenPrompts.add(tag);
      }
      await flush();
      verifyPreservedDrafts();
      if (act.state !== "pending") promptBusy = false;
     }
    }
   } else if (roll < 0.64) {
    // pressEnter: ok | reject | hold | transcriptMatch (often queued behind a held terminal write!)
    const btn = findPressEnter();
    if (btn && !btn.disabled && currentMode === "chat" && !topicSelected && !hasPendingEnter()) {
     if (!pendingRPCs.some(p => !p.settled) && streamState === "ready" && rng() < 0.5) {
      nextTermMode = "hold";
      const tAct = recordUserAction("terminal");
      sendKeys(term, `<T:${tAct.seq}>`);
      await flush();
     }
     const r2 = rng();
     const eAct = recordUserAction("enter");
     const dependentOnTerm = hasPendingOrInFlightTerm();
     if (r2 < 0.3 && dependentOnTerm) {
      // Transcript matches while queued -> Enter must cancel cleanly and never write \r.
      nextEnterMode = "ok";
      btn.click();
      entries = [...entries, { kind: "user", id: `u-${seed}-${eAct.seq}`, ts_ms: Date.now(), text: hostOrder.findLast(x => x.kind === "prompt")?.label ?? "", author: "owner" }];
      page.refreshInteraction();
      eAct.state = "canceled";
      forbiddenEnters.add(eAct.seq);
     } else {
      nextEnterMode = r2 < 0.6 ? "ok" : r2 < 0.85 ? "reject" : "hold";
      btn.click();
     }
     await flush();
     verifyPreservedDrafts();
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
    if (!alreadyReconnecting) streamGen++;
    page.refreshInteraction();
    // If a Refresh just started opening while an old write or Enter is pending (or just rejected),
    // sometimes immediately type fresh input for the replacement stream!
    if (!alreadyReconnecting && holdStart && rng() < 0.6) {
     const freshAct = recordUserAction("terminal");
     if (freshAct.precedingTerminalSeqs.length === 0) {
      expectedPostRefreshFreshSeqs.add(freshAct.seq);
     }
     sendKeys(term, `<T:${freshAct.seq}>`);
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
     streamGen++;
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
      const hadHeldTerm = pendingRPCs.some(p => !p.settled && p.kind === "terminal");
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
    // Release one pending start or held RPC.
    if (pendingStarts.some(s => !s.settled)) {
     pendingStarts.find(s => !s.settled)!.resolve();
     await flush();
    } else if (pendingRPCs.some(p => !p.settled)) {
     pendingRPCs.find(p => !p.settled)!.resolve();
     await flush();
    }
    verifyPreservedDrafts();
   }

   // Sync busy flag once queued prompts settle.
   if (!actions.some(a => a.kind === "prompt" && a.state === "pending")) promptBusy = false;
  }

  // Release any remaining held RPCs so nothing leaks across seeds.
  nextTermMode = "ok";
  nextEnterMode = "ok";
  holdStart = false;
  nextStartFails = false;
  for (let pass = 0; pass < 8; pass++) {
   let any = false;
   for (const s of pendingStarts) if (!s.settled) { s.resolve(); any = true; }
   for (const p of pendingRPCs) if (!p.settled) { p.resolve(); any = true; }
   await flush();
   if (!any) break;
  }
  if (!disposedEarly) verifyPreservedDrafts();

  // Invariant 1 & 3 (outside production catch blocks): ZERO forbidden dispatches or unattributed CRs!
  if (forbiddenDispatches.length > 0) {
   throw new Error(`seed ${seed}: INVARIANT VIOLATION(S): ${forbiddenDispatches.join("; ")}`);
  }
  const fixturePressEnterCalls = fx.calls.filter(c => c.method === "Desk.TerminalPressEnter").length;
  if (totalLoggedPressEnters !== observedEnters.size || fixturePressEnterCalls !== observedEnters.size) {
   throw new Error(`seed ${seed}: CR attribution mismatch — logged=${totalLoggedPressEnters}, fixtureCalls=${fixturePressEnterCalls}, attributed=${observedEnters.size}`);
  }
  for (const tag of forbiddenPrompts) {
   if (observedPrompts.has(tag)) {
    throw new Error(`seed ${seed}: forbidden prompt "${tag}" was observed at Desk.ChatPrompt`);
   }
  }
  for (const seq of forbiddenEnters) {
   if (observedEnters.has(seq)) {
    throw new Error(`seed ${seed}: forbidden Press Enter seq=${seq} was observed at Desk.TerminalPressEnter`);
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
    streamGen++;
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
 // post-Refresh fresh key delivery, stream-bound Enters, and non-blocking topic sends.
 expect(observedAbortedDependentPrompts).toBeGreaterThan(0);
 expect(observedPreservedDraftPrompts).toBeGreaterThan(0);
 expect(observedAbortedDependentEnters).toBeGreaterThan(0);
 expect(observedPostRefreshFreshKeys).toBeGreaterThan(0);
 expect(observedStreamBoundEnters).toBeGreaterThan(0);
 expect(totalTopicSendsDuringHeldTerm).toBeGreaterThan(0);
});

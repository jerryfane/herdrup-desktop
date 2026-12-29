// Regression tests for P0/P1 desktop terminal input UX:
// - Coalescing pending keystrokes while IPC is in flight + decoupling from slow ChatPrompt
// - Buffering keystrokes during initial open and stream_stalled reconnect without dropping them
// - Non-destructive stream_stalled reconnect preserving the xterm instance and focus + >1 auto-reconnect
// - Never permanently bricking terminal typing on transient write errors
// - Deduplicating unchanged ResizeObserver Desk.TerminalSize calls and avoiding idle getClientRects reflows
import { afterAll, beforeAll, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
setDefaultTimeout(15_000);
import type { AgentTarget, BoardUpdate } from "../src/mygo";
import type * as Interaction from "../src/interaction";
import { bytes } from "../src/interactionModel";
import { composerDrafts } from "../src/composerDraft";
import { createGuestDesk } from "../src/web/desk";
import { events as webEvents } from "../src/web/events";
import { MemoryGrantStore, MemoryOwnerHint } from "../src/web/storage";
import { generateIdentity, MemoryIdentityStore } from "../src/webguest/identity";
import { toB64url } from "../src/webguest/b64url";
import type { EnvelopeMachine } from "../src/webguest/approve";
import type { StatementSource } from "../src/webguest/accountStatement";
import { startRelay, type HostSession } from "./webguestResponder";
import { createTerminalPageFixture, type Answer } from "./terminalPageFixture";

const fx = createTerminalPageFixture();
const { doc, stored, calls, observers, mountedTerms, emit, settle, sendKeys } = fx;
let page: typeof Interaction;

const target = { machineID: "m-term-ux", session: "", paneID: "p-term-ux" } as unknown as AgentTarget;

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

function baseAnswers(extra: Record<string, Answer> = {}): Record<string, Answer> {
 return {
  "Desk.OpenAgentView": (_target: unknown, token: unknown) => ({ token, paneID: target.paneID, name: "worker", harness: "claude", heading: "worker", group: "idle", status: "idle", guest: false, guestGram: false, plainTerminal: false, askForm: false, topicSessions: [] }),
  "Desk.TopicsAvailable": () => false,
  "Desk.PaneMuted": () => false,
  "Desk.ChatTranscript": () => JSON.stringify({ after: "a1", session_id: "s1", entries: [] }),
  "Desk.SavedPrompts": () => [],
  "Desk.StartTerminal": () => undefined,
  "Desk.StopTerminal": () => undefined,
  "Desk.TerminalSize": () => undefined,
  "Desk.TerminalInput": () => undefined,
  "Desk.TerminalPressEnter": () => undefined,
  ...extra,
 };
}

test("terminal input coalesces buffered keystrokes while IPC is in flight, bypasses topic sends, and resumes immediately when ChatPrompt/Press Enter settles", async () => {
 stored.set("chat.defaultMode", "terminal");
 const inputResolvers: (() => void)[] = [];
 fx.answers = baseAnswers({
  "Desk.TerminalInput": () => new Promise<void>(r => { inputResolvers.push(r); }),
 });
 await page.selectInteraction(target);
 await settle();
 expect(mountedTerms).toHaveLength(1);
 const term = mountedTerms[0]!;

 // 1) While "a" is in flight, type "b", "c", "d" — they must coalesce into ONE single Desk.TerminalInput("bcd").
 sendKeys(term, "a");
 await settle();
 let inputCalls = calls.filter(c => c.method === "Desk.TerminalInput");
 expect(inputCalls).toHaveLength(1);
 expect(inputCalls[0]!.args[2]).toBe("a");

 sendKeys(term, "b");
 sendKeys(term, "c");
 sendKeys(term, "d");
 await settle();
 expect(calls.filter(c => c.method === "Desk.TerminalInput")).toHaveLength(1);

 inputResolvers.shift()!();
 await settle();
 inputCalls = calls.filter(c => c.method === "Desk.TerminalInput");
 expect(inputCalls).toHaveLength(2);
 expect(inputCalls[1]!.args[2]).toBe("bcd");
 inputResolvers.shift()!();
 await settle();

 // 2) Topic sends write no terminal and must NEVER block terminal typing while Desk.TopicsSend is in flight.
 page.closeInteraction();
 calls.length = 0;
 mountedTerms.length = 0;
 stored.clear();
 stored.set("chat.ompOpensIn", "topics");
 let resolveTopicSend!: (v: unknown) => void;
 const topic = { topicID: "t1", title: "Release", createdMs: Date.now() - 60_000 };
 fx.answers = baseAnswers({
  "Desk.OpenAgentView": (_target: unknown, token: unknown) => ({ token, paneID: target.paneID, name: "worker", harness: "omp", heading: "worker", group: "idle", status: "idle", guest: false, guestGram: false, plainTerminal: false, askForm: false, topicSessions: [topic] }),
  "Desk.TopicsAvailable": () => true,
  "Desk.TopicTranscript": () => JSON.stringify({ after: "a1", session_id: "s1", entries: [] }),
  "Desk.TopicsSend": () => new Promise(r => { resolveTopicSend = r; }),
 });
 await page.selectInteraction(target);
 await settle();
 // Open Terminal once so the terminal stream is ready, then open the topic and start a slow topic send.
 doc.body.all().find(n => n.tagName === "button" && n.textContent === "Terminal")!.click();
 await settle();
 expect(mountedTerms).toHaveLength(1);
 const topicTerm = mountedTerms[0]!;
 doc.body.all().find(n => n.tagName === "button" && n.textContent === "Chat")!.click();
 await settle();
 doc.body.all().find(n => n.tagName === "button" && n.text().includes("Release"))!.click();
 await settle();
 const topicComposer = doc.body.all().find(n => n.tagName === "textarea" && n.className !== "xterm-helper-textarea")!;
 topicComposer.value = "slow topic message";
 topicComposer.dispatchEvent(new Event("input"));
 topicComposer.dispatchEvent(Object.assign(new Event("keydown"), { key: "Enter" }));
 await settle();
 expect(calls.filter(c => c.method === "Desk.TopicsSend")).toHaveLength(1);

 sendKeys(topicTerm, "z");
 await settle();
 expect(calls.filter(c => c.method === "Desk.TerminalInput").map(c => c.args[2])).toEqual(["z"]);
 resolveTopicSend({ mode: "", delivery: "sent" });
 await settle();

 // 3) Post-response work after ChatPrompt / Press Enter settles must NEVER hold the ordering slot.
 page.closeInteraction();
 calls.length = 0;
 mountedTerms.length = 0;
 stored.clear();
 stored.set("chat.ompOpensIn", "chat");
 let resolvePrompt!: (v: string) => void;
 let resolveEnter!: () => void;
 let holdTranscript = false;
 const transcriptResolvers: ((v: string) => void)[] = [];
 fx.answers = baseAnswers({
  "Desk.OpenAgentView": (_target: unknown, token: unknown) => ({ token, paneID: target.paneID, name: "worker", harness: "omp", heading: "worker", group: "idle", status: "idle", guest: true, guestGram: false, plainTerminal: false, askForm: false, topicSessions: [] }),
  "Desk.State": () => ({ phase: "connected", guest: { access: { endpoint: { hostID: "h1" }, guestID: "" }, features: { gram: false }, ownerScope: "terminal" } }),
  "Desk.GuestChatAvailable": () => ({ available: true, ownerOrigin: true }),
  "Desk.ChatTranscript": () => holdTranscript
   ? new Promise<string>(r => { transcriptResolvers.push(r); })
   : JSON.stringify({ after: "a1", session_id: "s1", entries: [] }),
  "Desk.ChatPrompt": () => new Promise<string>(r => { resolvePrompt = r; }),
  "Desk.TerminalInput": () => undefined,
  "Desk.TerminalPressEnter": () => new Promise<void>(r => { resolveEnter = r; }),
 });
 await page.selectInteraction(target);
 await settle();
 // Open Terminal so xterm stream is ready, then switch back to Chat.
 doc.body.all().find(n => n.tagName === "button" && n.textContent === "Terminal")!.click();
 await settle();
 const chatTerm = mountedTerms[0]!;
 doc.body.all().find(n => n.tagName === "button" && n.textContent === "Chat")!.click();
 await settle();

 holdTranscript = true;
 const composer = doc.body.all().find(n => n.tagName === "textarea" && n.className !== "xterm-helper-textarea")!;
 composer.value = "needs enter";
 composer.dispatchEvent(new Event("input"));
 composer.dispatchEvent(Object.assign(new Event("keydown"), { key: "Enter" }));
 await settle();
 // Queue terminal typing behind the in-flight ChatPrompt.
 sendKeys(chatTerm, "k");
 await settle();
 expect(calls.filter(c => c.method === "Desk.TerminalInput")).toHaveLength(0);

 // Resolving ChatPrompt triggers post-response refreshChat (which is held on Desk.ChatTranscript),
 // yet queued terminal key "k" MUST dispatch immediately without waiting on refreshChat!
 resolvePrompt(JSON.stringify({ delivery: "unconfirmed", note: "Waiting for Enter in terminal", needsEnter: true }));
 await settle();
 expect(transcriptResolvers.length).toBeGreaterThanOrEqual(1);
 expect(calls.filter(c => c.method === "Desk.TerminalInput").map(c => c.args[2])).toEqual(["k"]);

 // Now click Press Enter, queue terminal key "m" behind it, and release Enter while refreshChat stays held:
 const pressBtn = doc.body.all().find(n => n.tagName === "button" && n.className === "interaction-status-action")!;
 expect(pressBtn).toBeDefined();
 pressBtn.click();
 await settle();
 sendKeys(chatTerm, "m");
 await settle();
 expect(calls.filter(c => c.method === "Desk.TerminalInput").map(c => c.args[2])).toEqual(["k"]);
 expect(calls.filter(c => c.method === "Desk.TerminalPressEnter")).toHaveLength(1);

 resolveEnter();
 await settle();
 expect(calls.filter(c => c.method === "Desk.TerminalInput").map(c => c.args[2])).toEqual(["k", "m"]);
 while (transcriptResolvers.length) transcriptResolvers.shift()!(JSON.stringify({ after: "a1", session_id: "s1", entries: [] }));
 await settle();
});

test("terminal buffers pre-ready and reconnect keys, preserves xterm focus on stream_stalled, allows >1 auto-reconnect, and never permanently bricks on transient write errors", async () => {
 stored.set("chat.defaultMode", "terminal");
 const startResolvers: (() => void)[] = [];
 const startedStreams: string[] = [];
 let failNextInput = false;
 fx.answers = baseAnswers({
  "Desk.StartTerminal": (_token: unknown, streamID: unknown) => {
   startedStreams.push(String(streamID));
   return new Promise<void>(r => { startResolvers.push(r); });
  },
  "Desk.TerminalInput": () => {
   if (failNextInput) { failNextInput = false; return Promise.reject(new Error("transient blip")); }
   return undefined;
  },
 });

 const opened = page.selectInteraction(target);
 await settle();
 expect(mountedTerms).toHaveLength(1);
 const term = mountedTerms[0]!;
 const token = String(calls.find(c => c.method === "Desk.OpenAgentView")!.args[1]);
 expect(startedStreams).toHaveLength(1);

 // Type while initial Desk.StartTerminal is still pending: keys must buffer and flush once ready!
 sendKeys(term, "pre");
 sendKeys(term, "-ready");
 await settle();
 expect(calls.filter(c => c.method === "Desk.TerminalInput")).toHaveLength(0);

 startResolvers.shift()!();
 await opened;
 await settle();
 expect(doc.activeElement).toBe(term.textarea);
 let inputCalls = calls.filter(c => c.method === "Desk.TerminalInput");
 expect(inputCalls).toHaveLength(1);
 expect(inputCalls[0]!.args.slice(1)).toEqual([startedStreams[0], "pre-ready"]);

 // Transient write error must NOT permanently disable queueTerminalInput!
 failNextInput = true;
 sendKeys(term, "x");
 await settle();
 sendKeys(term, "y");
 await settle();
 inputCalls = calls.filter(c => c.method === "Desk.TerminalInput");
 expect(inputCalls).toHaveLength(3);
 expect(inputCalls[2]!.args[2]).toBe("y");

 // Trigger stream_stalled reconnect #1: xterm instance must NOT be disposed, focus must stay on
 // the same textarea, and keys typed while reconnecting must flush to stream #2!
 emit("terminal:changed", { token, streamID: startedStreams[0], error: "herdr: stream_stalled: slow", reconnect: true });
 await settle();
 expect(startedStreams).toHaveLength(2);
 expect(mountedTerms).toHaveLength(1);
 expect(term.disposed).toBe(false);
 expect(doc.activeElement).toBe(term.textarea);

 sendKeys(term, "during-reconnect");
 await settle();
 expect(calls.filter(c => c.method === "Desk.TerminalInput")).toHaveLength(3);

 startResolvers.shift()!();
 await settle();
 inputCalls = calls.filter(c => c.method === "Desk.TerminalInput");
 expect(inputCalls).toHaveLength(4);
 expect(inputCalls[3]!.args.slice(1)).toEqual([startedStreams[1], "during-reconnect"]);

 // Trigger stream_stalled reconnect #2 within 30s (bounded backoff 500ms): must auto-reconnect
 // instead of showing a permanent disconnect error!
 emit("terminal:changed", { token, streamID: startedStreams[1], error: "herdr: stream_stalled: slow again", reconnect: true });
 await new Promise(r => setTimeout(r, 600));
 await settle();
 expect(startedStreams).toHaveLength(3);
 expect(mountedTerms).toHaveLength(1);
 expect(term.disposed).toBe(false);
 startResolvers.shift()!();
 await settle();
});

test("ResizeObserver deduplicates unchanged terminalSize calls and TerminalPrediction skips getClientRects when idle", async () => {
 stored.set("chat.defaultMode", "terminal");
 fx.answers = baseAnswers();
 await page.selectInteraction(target);
 await settle();
 expect(mountedTerms).toHaveLength(1);
 const term = mountedTerms[0]!;

 // Initial fit sent Desk.TerminalSize once.
 expect(calls.filter(c => c.method === "Desk.TerminalSize")).toHaveLength(1);

 // Firing ResizeObserver again without cols/rows changing must NOT send duplicate Desk.TerminalSize RPCs.
 for (const o of observers) o.run();
 await new Promise(r => setTimeout(r, 160));
 await settle();
 expect(calls.filter(c => c.method === "Desk.TerminalSize")).toHaveLength(1);

 // Firing term.onRender with no active prediction overlay must NOT call getClientRects()!
 fx.screenRectCalls = 0;
 for (const cb of term.onRender) cb();
 expect(fx.screenRectCalls).toBe(0);

 // Sanity check fast base64 bytes() decoding preserves binary payloads.
 expect(Array.from(bytes("aGVsbG8="))).toEqual([104, 101, 108, 108, 111]);
 expect(bytes("").length).toBe(0);
});

function statusText(): string {
 return doc.body.all().find(n => n.className === "interaction-status")?.textContent ?? "";
}

// F2 (frontend): async inputError event surfaces refusal/uncertainty immediately without replaying input.
test("F2: negative ACK inputError event surfaces in terminalStatus without replaying input", async () => {
 stored.set("chat.defaultMode", "terminal");
 const startedStreams: string[] = [];
 fx.answers = baseAnswers({
  "Desk.StartTerminal": (_token: unknown, streamID: unknown) => {
   startedStreams.push(String(streamID));
   return undefined;
  },
 });
 await page.selectInteraction(target);
 await settle();
 const token = String(calls.find(c => c.method === "Desk.OpenAgentView")!.args[1]);
 expect(startedStreams).toHaveLength(1);

 emit("terminal:changed", {
  token,
  streamID: startedStreams[0],
  inputError: "herdr: pane_not_found: pane gone",
 });
 await settle();

 expect(statusText()).toContain("pane_not_found");
 expect(calls.filter(c => c.method === "Desk.TerminalInput")).toHaveLength(0);
});

// F3 (desktop): two 150 KiB pastes queued behind an in-flight key are sent as two separate <=256 KiB IPC writes in order.
test("F3: coalesced desktop terminal writes respect the 256 KiB UTF-8 byte boundary", async () => {
 stored.set("chat.defaultMode", "terminal");
 stored.set("predictiveEcho", "off");
 const inputResolvers: (() => void)[] = [];
 fx.answers = baseAnswers({
  "Desk.TerminalInput": (_token: unknown, _streamID: unknown, text: unknown) => {
   const s = String(text);
   if (new TextEncoder().encode(s).length > 256 * 1024) {
    return Promise.reject(new Error("paste exceeds 256 KiB; paste smaller sections"));
   }
   return new Promise<void>(r => { inputResolvers.push(r); });
  },
 });
 await page.selectInteraction(target);
 await settle();
 const term = mountedTerms[0]!;

 const paste1 = "A".repeat(150 * 1024);
 const paste2 = "B".repeat(150 * 1024);
 sendKeys(term, "a");
 await settle();
 sendKeys(term, paste1);
 sendKeys(term, paste2);
 await settle();

 // Release in-flight "a", then paste1, then paste2.
 inputResolvers.shift()!();
 await settle();
 inputResolvers.shift()!();
 await settle();
 inputResolvers.shift()!();
 await settle();

 const inputCalls = calls.filter(c => c.method === "Desk.TerminalInput");
 expect(inputCalls).toHaveLength(3);
 expect(inputCalls[0]!.args[2]).toBe("a");
 expect(inputCalls[1]!.args[2]).toBe(paste1);
 expect(inputCalls[2]!.args[2]).toBe(paste2);
 for (const c of inputCalls) {
  expect(new TextEncoder().encode(String(c.args[2])).length).toBeLessThanOrEqual(256 * 1024);
 }
});

// F4: an oversized bracketed paste while opening/reconnecting is rejected whole with a clear notice, never truncated.
test("F4: oversized bracketed paste while reconnecting is rejected whole with a notice instead of truncated", async () => {
 stored.set("chat.defaultMode", "terminal");
 let resolveStart!: () => void;
 fx.answers = baseAnswers({
  "Desk.StartTerminal": () => new Promise<void>(r => { resolveStart = r; }),
 });
 const opened = page.selectInteraction(target);
 await settle();
 const term = mountedTerms[0]!;

 const bracketedPaste = "\x1b[200~" + "x".repeat(5000) + "\x1b[201~";
 sendKeys(term, bracketedPaste);
 await settle();
 expect(statusText()).toContain("Paste too large while reconnecting");

 resolveStart();
 await opened;
 await settle();
 expect(calls.filter(c => c.method === "Desk.TerminalInput")).toHaveLength(0);
 expect(statusText()).toContain("Paste too large while reconnecting");
});

// F5: a queued Enter behind a failed write is cleared at the failure boundary and NOT delivered with the next unrelated key.
test("F5: queued Enter behind a failed write is cleared and never delivered with the next unrelated key", async () => {
 stored.set("chat.defaultMode", "terminal");
 let rejectFirst!: (err: Error) => void;
 let firstCall = true;
 fx.answers = baseAnswers({
  "Desk.TerminalInput": () => {
   if (firstCall) {
    firstCall = false;
    return new Promise<void>((_r, reject) => { rejectFirst = reject; });
   }
   return undefined;
  },
 });
 await page.selectInteraction(target);
 await settle();
 const term = mountedTerms[0]!;

 sendKeys(term, "rm -rf tmp");
 await settle();
 sendKeys(term, "\r");
 await settle();

 rejectFirst(new Error("input delivery uncertain; not resent: broken pipe"));
 await settle();
 expect(statusText()).toContain("Input failed — check terminal before retyping");

 sendKeys(term, "ls");
 await settle();
 const inputCalls = calls.filter(c => c.method === "Desk.TerminalInput");
 expect(inputCalls).toHaveLength(2);
 expect(inputCalls[0]!.args[2]).toBe("rm -rf tmp");
 expect(inputCalls[1]!.args[2]).toBe("ls");
});

// F6: keys typed after a final disconnect (no reconnect scheduled) are NOT buffered and do NOT execute on manual Refresh.
test("F6: keys typed after final disconnect are not buffered and never execute on manual Refresh", async () => {
 stored.set("chat.defaultMode", "terminal");
 const startedStreams: string[] = [];
 fx.answers = baseAnswers({
  "Desk.StartTerminal": (_token: unknown, streamID: unknown) => {
   startedStreams.push(String(streamID));
   return undefined;
  },
 });
 await page.selectInteraction(target);
 await settle();
 const term = mountedTerms[0]!;
 const token = String(calls.find(c => c.method === "Desk.OpenAgentView")!.args[1]);
 expect(startedStreams).toHaveLength(1);

 // Final disconnect with no reconnect flag.
 emit("terminal:changed", { token, streamID: startedStreams[0], error: "herdr: connection lost" });
 await settle();

 // Keys typed while disconnected must NOT buffer.
 sendKeys(term, "dangerous-cmd\r");
 await settle();

 // Manual Refresh reconnects the terminal; nothing typed while disconnected may run.
 expect(page.refreshInteraction()).toBe(true);
 await settle();
 expect(startedStreams).toHaveLength(2);
 expect(calls.filter(c => c.method === "Desk.TerminalInput")).toHaveLength(0);
});

// F7: late Desk.StartTerminal resolution after early stream_stalled must NOT mark ready or drain buffered input to the ended stream ID.
test("F7: late StartTerminal resolution after early stream_stalled never drains buffered input to ended stream ID", async () => {
 stored.set("chat.defaultMode", "terminal");
 const startResolvers: (() => void)[] = [];
 const startedStreams: string[] = [];
 fx.answers = baseAnswers({
  "Desk.StartTerminal": (_token: unknown, streamID: unknown) => {
   startedStreams.push(String(streamID));
   return new Promise<void>(r => { startResolvers.push(r); });
  },
 });

 const opened = page.selectInteraction(target);
 await settle();
 const term = mountedTerms[0]!;
 const token = String(calls.find(c => c.method === "Desk.OpenAgentView")!.args[1]);
 expect(startedStreams).toHaveLength(1);
 const stream1 = startedStreams[0]!;

 // Buffer input while stream1 is opening, then receive early stream_stalled BEFORE Desk.StartTerminal(stream1) resolves.
 sendKeys(term, "hello");
 await settle();
 emit("terminal:changed", { token, streamID: stream1, error: "herdr: stream_stalled: slow", reconnect: true });
 await settle();

 // Now let the stale Desk.StartTerminal(stream1) resolve: must NOT drain "hello" to stream1!
 startResolvers.shift()!();
 await opened;
 await settle();
 expect(calls.filter(c => c.method === "Desk.TerminalInput")).toHaveLength(0);

 // Reconnect opens stream2; once stream2 resolves, "hello" drains to stream2 (not stream1).
 expect(startedStreams).toHaveLength(2);
 const stream2 = startedStreams[1]!;
 startResolvers.shift()!();
 await settle();
 const inputCalls = calls.filter(c => c.method === "Desk.TerminalInput");
 expect(inputCalls).toHaveLength(1);
 expect(inputCalls[0]!.args.slice(1)).toEqual([stream2, "hello"]);
});

// Post-merge #982 F1: second manual Refresh while a replacement stream is opening joins it instead of canceling it.
test("review982 F1: second manual Refresh while replacement stream is opening joins it and delivers buffered input", async () => {
 stored.set("chat.defaultMode", "terminal");
 const startResolvers: (() => void)[] = [];
 const startedStreams: string[] = [];
 fx.answers = baseAnswers({
  "Desk.StartTerminal": (_token: unknown, streamID: unknown) => {
   startedStreams.push(String(streamID));
   return new Promise<void>(r => { startResolvers.push(r); });
  },
 });

 const opened = page.selectInteraction(target);
 await settle();
 const term = mountedTerms[0]!;
 expect(startedStreams).toHaveLength(1);
 startResolvers.shift()!();
 await opened;
 await settle();

 // First manual Refresh starts replacement stream2 (still opening).
 expect(page.refreshInteraction()).toBe(true);
 await settle();
 expect(startedStreams).toHaveLength(2);
 const stream2 = startedStreams[1]!;

 // Buffer keystrokes while stream2 is opening, then press manual Refresh a second time.
 sendKeys(term, "hello");
 expect(page.refreshInteraction()).toBe(true);
 await settle();

 // Resolving stream2 must NOT trigger a 3rd StartTerminal or stop stream2; buffered input drains to stream2.
 startResolvers.shift()!();
 await settle();
 expect(startedStreams).toEqual([startedStreams[0], stream2]);
 const stoppedStreams = calls.filter(c => c.method === "Desk.StopTerminal").map(c => String(c.args[1]));
 expect(stoppedStreams).not.toContain(stream2);
 const inputCalls = calls.filter(c => c.method === "Desk.TerminalInput");
 expect(inputCalls).toHaveLength(1);
 expect(inputCalls[0]!.args.slice(1)).toEqual([stream2, "hello"]);
});

// Post-merge #982 F2: final EOF while replacement StartTerminal is pending stops buffering immediately.
test("review982 F2: final EOF while replacement StartTerminal is pending stops buffering so keys never run on Refresh", async () => {
 stored.set("chat.defaultMode", "terminal");
 const startResolvers: (() => void)[] = [];
 const startedStreams: string[] = [];
 fx.answers = baseAnswers({
  "Desk.StartTerminal": (_token: unknown, streamID: unknown) => {
   startedStreams.push(String(streamID));
   return new Promise<void>(r => { startResolvers.push(r); });
  },
 });

 const opened = page.selectInteraction(target);
 await settle();
 const term = mountedTerms[0]!;
 const token = String(calls.find(c => c.method === "Desk.OpenAgentView")!.args[1]);
 startResolvers.shift()!();
 await opened;
 await settle();

 // Start replacement stream2 via manual Refresh and leave StartTerminal(stream2) pending.
 expect(page.refreshInteraction()).toBe(true);
 await settle();
 expect(startedStreams).toHaveLength(2);
 const stream2 = startedStreams[1]!;

 // Final EOF (no reconnect) arrives for stream2 while StartTerminal(stream2) is still pending.
 emit("terminal:changed", { token, streamID: stream2, error: "EOF" });
 await settle();

 // Keys typed after final EOF (still before StartTerminal(stream2) settles) must NOT buffer!
 sendKeys(term, "dangerous-after-eof\r");
 await settle();

 // Let stale StartTerminal(stream2) resolve, then manually Refresh to stream3: nothing may execute.
 startResolvers.shift()!();
 await settle();
 expect(page.refreshInteraction()).toBe(true);
 await settle();
 expect(startedStreams).toHaveLength(3);
 startResolvers.shift()!();
 await settle();

 expect(calls.filter(c => c.method === "Desk.TerminalInput")).toHaveLength(0);
});

// Post-merge #982 F4: IPC write success must never erase an async inputError refusal in the footer.
test("review982 F4: async inputError survives a pending Desk.TerminalInput IPC resolution", async () => {
 stored.set("chat.defaultMode", "terminal");
 const startedStreams: string[] = [];
 let resolveInput!: () => void;
 fx.answers = baseAnswers({
  "Desk.StartTerminal": (_token: unknown, streamID: unknown) => {
   startedStreams.push(String(streamID));
   return undefined;
  },
  "Desk.TerminalInput": () => new Promise<void>(r => { resolveInput = r; }),
 });

 await page.selectInteraction(target);
 await settle();
 const term = mountedTerms[0]!;
 const token = String(calls.find(c => c.method === "Desk.OpenAgentView")!.args[1]);
 expect(startedStreams).toHaveLength(1);

 sendKeys(term, "ls\r");
 await settle();
 expect(calls.filter(c => c.method === "Desk.TerminalInput")).toHaveLength(1);

 // Async negative ACK arrives before the pending Desk.TerminalInput IPC promise settles.
 emit("terminal:changed", {
  token,
  streamID: startedStreams[0],
  inputError: "herdr: pane_not_found: pane gone",
 });
 await settle();
 expect(statusText()).toContain("pane_not_found");

 // IPC write resolves (only confirming the write left the client): must NOT erase the async refusal!
 resolveInput();
 await settle();
 expect(statusText()).toContain("pane_not_found");
});

// Post-merge #985 F1: Refresh before initial StartTerminal ACK carries initial focus obligation to
// the replacement stream, while a later Refresh after initial focus occurred never steals focus.
test("review985 F1: Refresh before initial StartTerminal ACK still focuses xterm once ready, while later Refresh never steals focus", async () => {
 stored.set("chat.defaultMode", "terminal");
 const startResolvers: (() => void)[] = [];
 const startedStreams: string[] = [];
 fx.answers = baseAnswers({
  "Desk.StartTerminal": (_token: unknown, streamID: unknown) => {
   startedStreams.push(String(streamID));
   return new Promise<void>(r => { startResolvers.push(r); });
  },
 });

 const opened = page.selectInteraction(target);
 await settle();
 expect(mountedTerms).toHaveLength(1);
 const term = mountedTerms[0]!;
 expect(startedStreams).toHaveLength(1);
 expect(doc.activeElement).not.toBe(term.textarea);

 // Manual Refresh before initial StartTerminal(stream1) ACKs starts replacement stream2.
 expect(page.refreshInteraction()).toBe(true);
 await settle();
 expect(startedStreams).toHaveLength(2);

 // Resolving stale stream1 must not focus or mark ready; resolving stream2 must focus xterm.
 startResolvers.shift()!();
 await opened;
 await settle();
 expect(doc.activeElement).not.toBe(term.textarea);

 startResolvers.shift()!();
 await settle();
 expect(doc.activeElement).toBe(term.textarea);

 // Once initial focus has occurred, moving focus away and Refreshing again must NOT steal focus.
 const composer = doc.body.all().find(n => n.tagName === "textarea" && n.className !== "xterm-helper-textarea")!;
 doc.activeElement = composer;
 expect(page.refreshInteraction()).toBe(true);
 await settle();
 expect(startedStreams).toHaveLength(3);
 startResolvers.shift()!();
 await settle();
 expect(doc.activeElement).toBe(composer);
});

// Post-merge #985 F2: retiring stream emitting inputError while Desk.StopTerminal is still pending
// must surface the refusal without discarding replacement-stream buffered input.
test("review985 F2: retiring stream inputError while StopTerminal is pending surfaces refusal without dropping replacement buffered input", async () => {
 stored.set("chat.defaultMode", "terminal");
 const startResolvers: (() => void)[] = [];
 const stopResolvers: (() => void)[] = [];
 const startedStreams: string[] = [];
 fx.answers = baseAnswers({
  "Desk.StartTerminal": (_token: unknown, streamID: unknown) => {
   startedStreams.push(String(streamID));
   return new Promise<void>(r => { startResolvers.push(r); });
  },
  "Desk.StopTerminal": () => new Promise<void>(r => { stopResolvers.push(r); }),
 });

 const opened = page.selectInteraction(target);
 await settle();
 const term = mountedTerms[0]!;
 const token = String(calls.find(c => c.method === "Desk.OpenAgentView")!.args[1]);
 expect(startedStreams).toHaveLength(1);
 const stream1 = startedStreams[0]!;
 startResolvers.shift()!();
 await opened;
 await settle();

 // Manual Refresh begins stopping stream1 while replacement stream2 is opening.
 expect(page.refreshInteraction()).toBe(true);
 await settle();
 expect(stopResolvers).toHaveLength(1);
 expect(startedStreams).toHaveLength(1);

 // Buffer replacement-stream input and emit inputError from retiring stream1 while StopTerminal is pending.
 sendKeys(term, "after-refresh");
 await settle();
 emit("terminal:changed", {
  token,
  streamID: stream1,
  inputError: "herdr: pane_not_found: pane gone",
 });
 await settle();
 expect(statusText()).toContain("pane_not_found");

 // Complete StopTerminal(stream1) and StartTerminal(stream2): buffered input drains to stream2 and refusal stays visible.
 stopResolvers.shift()!();
 await settle();
 expect(startedStreams).toHaveLength(2);
 const stream2 = startedStreams[1]!;
 startResolvers.shift()!();
 await settle();

 const inputCalls = calls.filter(c => c.method === "Desk.TerminalInput");
 expect(inputCalls).toHaveLength(1);
 expect(inputCalls[0]!.args.slice(1)).toEqual([stream2, "after-refresh"]);
 expect(statusText()).toContain("pane_not_found");
});

// Post-merge #985 F3: an older in-flight Desk.TerminalInput resolving after a reconnect paste refusal
// must never clear the newly raised paste-refused warning.
test("review985 F3: older in-flight Desk.TerminalInput resolving after reconnect paste refusal does not clear the warning", async () => {
 stored.set("chat.defaultMode", "terminal");
 const startResolvers: (() => void)[] = [];
 const inputResolvers: (() => void)[] = [];
 const startedStreams: string[] = [];
 fx.answers = baseAnswers({
  "Desk.StartTerminal": (_token: unknown, streamID: unknown) => {
   startedStreams.push(String(streamID));
   return new Promise<void>(r => { startResolvers.push(r); });
  },
  "Desk.TerminalInput": () => new Promise<void>(r => { inputResolvers.push(r); }),
 });

 const opened = page.selectInteraction(target);
 await settle();
 const term = mountedTerms[0]!;
 const token = String(calls.find(c => c.method === "Desk.OpenAgentView")!.args[1]);
 expect(startedStreams).toHaveLength(1);
 const stream1 = startedStreams[0]!;
 startResolvers.shift()!();
 await opened;
 await settle();

 // Start an in-flight keystroke on stream1.
 sendKeys(term, "a");
 await settle();
 expect(inputResolvers).toHaveLength(1);

 // Stream stalls and begins reconnecting to stream2 while stream1's write is still in flight.
 emit("terminal:changed", { token, streamID: stream1, error: "herdr: stream_stalled: slow", reconnect: true });
 await settle();
 expect(startedStreams).toHaveLength(2);

 // Oversized paste while reconnecting raises the paste-refused warning.
 sendKeys(term, "\x1b[200~" + "x".repeat(5000) + "\x1b[201~");
 await settle();
 expect(statusText()).toContain("Paste too large while reconnecting");

 // Older stream1 IPC write now resolves: must NOT clear the newer paste-refused warning!
 inputResolvers.shift()!();
 await settle();
 expect(statusText()).toContain("Paste too large while reconnecting");

 // Completing reconnect keeps the paste-refused warning intact.
 startResolvers.shift()!();
 await settle();
 expect(statusText()).toContain("Paste too large while reconnecting");
});

// Post-merge #986 F1: returning to Terminal from Chat consumes needsInitialTerminalFocus so a later
// Refresh never steals focus back into xterm (e.g. from Find).
test("review986 F1: returning from Chat consumes initial focus so later Refresh does not steal focus", async () => {
 const startResolvers: (() => void)[] = [];
 fx.answers = baseAnswers({
  "Desk.OpenAgentView": (_target: unknown, token: unknown) => ({ token, paneID: target.paneID, name: "worker", harness: "omp", heading: "worker", group: "idle", status: "idle", guest: false, guestGram: false, plainTerminal: false, askForm: false, topicSessions: [] }),
  "Desk.StartTerminal": () => new Promise<void>(r => { startResolvers.push(r); }),
 });

 await page.selectInteraction(target);
 await settle();
 const modeButtons = doc.body.all().filter(n => n.tagName === "button");
 const chatBtn = modeButtons.find(b => b.textContent === "Chat")!;
 const termBtn = modeButtons.find(b => b.textContent === "Terminal")!;

 // Open Terminal on a slow link (StartTerminal ACK pending).
 termBtn.click();
 await settle();
 const term = mountedTerms[0]!;
 expect(startResolvers).toHaveLength(1);
 expect(doc.activeElement).not.toBe(term.textarea);

 // Switch to Chat before initial ACK lands.
 chatBtn.click();
 await settle();

 // Initial ACK lands while in Chat (does not focus terminal).
 startResolvers.shift()!();
 await settle();
 expect(doc.activeElement).not.toBe(term.textarea);

 // Return to Terminal: focuses xterm and consumes initial focus obligation.
 termBtn.click();
 await settle();
 expect(doc.activeElement).toBe(term.textarea);

 // Move focus elsewhere (e.g. Find input); manual Refresh must NOT steal focus back into xterm.
 const other = doc.body.all().find(n => n.tagName === "textarea" && n.className !== "xterm-helper-textarea")!;
 doc.activeElement = other;
 expect(page.refreshInteraction()).toBe(true);
 await settle();
 expect(startResolvers).toHaveLength(1);
 startResolvers.shift()!();
 await settle();
 expect(doc.activeElement).toBe(other);
});

// Post-merge #986 F2: a buffered keystroke typed before a refused paste during reconnect must not
// erase the paste-refused warning when that buffered keystroke drains and succeeds.
test("review986 F2: draining buffered keystroke after reconnect does not clear paste-refused warning", async () => {
 stored.set("chat.defaultMode", "terminal");
 const startResolvers: (() => void)[] = [];
 const inputResolvers: (() => void)[] = [];
 const startedStreams: string[] = [];
 fx.answers = baseAnswers({
  "Desk.StartTerminal": (_token: unknown, streamID: unknown) => {
   startedStreams.push(String(streamID));
   return new Promise<void>(r => { startResolvers.push(r); });
  },
  "Desk.TerminalInput": () => new Promise<void>(r => { inputResolvers.push(r); }),
 });

 const opened = page.selectInteraction(target);
 await settle();
 const term = mountedTerms[0]!;
 const token = String(calls.find(c => c.method === "Desk.StartTerminal")!.args[0]);
 const stream1 = startedStreams[0]!;
 startResolvers.shift()!();
 await opened;
 await settle();

 // Stream stalls -> reconnect begins.
 emit("terminal:changed", { token, streamID: stream1, error: "herdr: stream_stalled: slow", reconnect: true });
 await settle();
 expect(startedStreams).toHaveLength(2);

 // Type 'a' (buffered), then paste 5000 bytes (refused with warning).
 sendKeys(term, "a");
 sendKeys(term, "\x1b[200~" + "x".repeat(5000) + "\x1b[201~");
 await settle();
 expect(statusText()).toContain("Paste too large while reconnecting");

 // Replacement connects and drains 'a'; 'a' succeeding must NOT clear the paste refusal!
 startResolvers.shift()!();
 await settle();
 expect(inputResolvers).toHaveLength(1);
 inputResolvers.shift()!();
 await settle();
 expect(statusText()).toContain("Paste too large while reconnecting");
});

// Post-merge #988 F1: opening Find while initial ACK is pending, letting ACK arrive, closing Find
// (which focuses xterm), moving focus to the composer, and triggering Refresh must NOT steal focus
// from the composer back to the terminal.
test("review988 F1: closing Find consumes initial focus and Refresh never steals composer focus", async () => {
 stored.set("chat.defaultMode", "terminal");
 const startResolvers: (() => void)[] = [];
 fx.answers = baseAnswers({
  "Desk.StartTerminal": () => new Promise<void>(r => { startResolvers.push(r); }),
 });

 const opened = page.selectInteraction(target);
 await settle();
 const term = mountedTerms[0]!;
 expect(startResolvers).toHaveLength(1);

 // Open Find before initial ACK lands.
 const findToggle = doc.body.all().find(n => n.tagName === "button" && n.getAttribute("aria-label") === "Search")!;
 findToggle.click();
 await settle();

 // Initial ACK arrives while Find is open (does not steal focus).
 startResolvers.shift()!();
 await opened;
 await settle();
 expect(doc.activeElement).not.toBe(term.textarea);

 // Close Find: focuses xterm and consumes needsInitialTerminalFocus.
 findToggle.click();
 await settle();
 expect(doc.activeElement).toBe(term.textarea);

 // User moves focus to the reply composer and triggers Refresh.
 const composer = doc.body.all().find(n => n.tagName === "textarea" && n.className !== "xterm-helper-textarea")!;
 doc.activeElement = composer;
 expect(page.refreshInteraction()).toBe(true);
 await settle();
 expect(startResolvers).toHaveLength(1);
 startResolvers.shift()!();
 await settle();
 expect(doc.activeElement).toBe(composer);
});

// Post-merge #988 F2 (#989): a deliberate paste retry sent after reconnect clears the paste-refused
// warning once it succeeds, while buffered pre-ready keys still do not.
test("review988 F2: deliberate paste retry after reconnect clears paste-refused warning on success", async () => {
 stored.set("chat.defaultMode", "terminal");
 const startResolvers: (() => void)[] = [];
 const inputResolvers: (() => void)[] = [];
 const startedStreams: string[] = [];
 fx.answers = baseAnswers({
  "Desk.StartTerminal": (_token: unknown, streamID: unknown) => {
   startedStreams.push(String(streamID));
   return new Promise<void>(r => { startResolvers.push(r); });
  },
  "Desk.TerminalInput": () => new Promise<void>(r => { inputResolvers.push(r); }),
 });

 const opened = page.selectInteraction(target);
 await settle();
 const term = mountedTerms[0]!;
 const token = String(calls.find(c => c.method === "Desk.StartTerminal")!.args[0]);
 const stream1 = startedStreams[0]!;
 startResolvers.shift()!();
 await opened;
 await settle();

 emit("terminal:changed", { token, streamID: stream1, error: "herdr: stream_stalled: slow", reconnect: true });
 await settle();
 expect(startedStreams).toHaveLength(2);

 // Oversized paste refused while reconnecting.
 sendKeys(term, "\x1b[200~" + "x".repeat(5000) + "\x1b[201~");
 await settle();
 expect(statusText()).toContain("Paste too large while reconnecting");

 // Replacement connects.
 startResolvers.shift()!();
 await settle();
 expect(statusText()).toContain("Paste too large while reconnecting");

 // Deliberate clipboard paste retry after reconnect succeeds -> clears the warning!
 term.textarea.dispatchEvent(pasteEvent("x".repeat(5000)));
 await settle();
 expect(inputResolvers).toHaveLength(1);
 inputResolvers.shift()!();
 await settle();
 expect(statusText()).not.toContain("Paste too large while reconnecting");
});

function pasteEvent(text: string): Event {
 const ev = new Event("paste", { bubbles: true, cancelable: true });
 Object.defineProperty(ev, "clipboardData", {
  value: { getData: (type: string) => (type === "text/plain" ? text : "") },
 });
 return ev;
}

// Post-merge #991 F1 + #993 F1/F2 (#994) + #995 F1: ordinary keys AND IME commits must NOT clear
// the paste-refused warning; an actual clipboard paste (including unbracketed 1-char paste) routed
// synchronously through canvas capture -> term.paste() clears it once acknowledged, without double-emitting.
test("review993 F1+F2: IME commit preserves warning; unbracketed 1-char clipboard paste clears it", async () => {
 stored.set("chat.defaultMode", "terminal");
 const startResolvers: (() => void)[] = [];
 const inputResolvers: (() => void)[] = [];
 const sentPayloads: string[] = [];
 const startedStreams: string[] = [];
 fx.answers = baseAnswers({
  "Desk.StartTerminal": (_token: unknown, streamID: unknown) => {
   startedStreams.push(String(streamID));
   return new Promise<void>(r => { startResolvers.push(r); });
  },
  "Desk.TerminalInput": (_token: unknown, _streamID: unknown, text: unknown) => {
   sentPayloads.push(String(text));
   return new Promise<void>(r => { inputResolvers.push(r); });
  },
 });

 const opened = page.selectInteraction(target);
 await settle();
 const term = mountedTerms[0]!;
 const token = String(calls.find(c => c.method === "Desk.StartTerminal")!.args[0]);
 const stream1 = startedStreams[0]!;
 startResolvers.shift()!();
 await opened;
 await settle();

 emit("terminal:changed", { token, streamID: stream1, error: "herdr: stream_stalled: slow", reconnect: true });
 await settle();
 expect(startedStreams).toHaveLength(2);

 // Oversized paste refused while reconnecting.
 term.textarea.dispatchEvent(pasteEvent("x".repeat(5000)));
 await settle();
 expect(statusText()).toContain("Paste too large while reconnecting");

 // Replacement connects.
 startResolvers.shift()!();
 await settle();

 // Left Arrow, single char, and multi-char IME composition commit must NOT erase the warning!
 sendKeys(term, "\x1b[D");
 await settle();
 expect(inputResolvers).toHaveLength(1);
 inputResolvers.shift()!();
 await settle();
 expect(statusText()).toContain("Paste too large while reconnecting");

 sendKeys(term, "a");
 await settle();
 expect(inputResolvers).toHaveLength(1);
 inputResolvers.shift()!();
 await settle();
 expect(statusText()).toContain("Paste too large while reconnecting");

 sendKeys(term, "日本語");
 await settle();
 expect(inputResolvers).toHaveLength(1);
 inputResolvers.shift()!();
 await settle();
 expect(statusText()).toContain("Paste too large while reconnecting");

 // Empty clipboard paste event must not leave paste provenance sticky for the next typed key.
 term.textarea.dispatchEvent(pasteEvent(""));
 sendKeys(term, "b");
 await settle();
 expect(inputResolvers).toHaveLength(1);
 inputResolvers.shift()!();
 await settle();
 expect(statusText()).toContain("Paste too large while reconnecting");

 // Unbracketed 1-char clipboard paste via DOM paste event emits once and clears the warning once acked.
 sentPayloads.length = 0;
 term.textarea.dispatchEvent(pasteEvent("z"));
 await settle();
 expect(sentPayloads).toEqual(["z"]);
 expect(inputResolvers).toHaveLength(1);
 inputResolvers.shift()!();
 await settle();
 expect(statusText()).not.toContain("Paste too large while reconnecting");
});

// Post-merge #995 F4: independent fast test for ESC-prefixed unbracketed clipboard paste (no backoff sleep).
test("review995 F4: ESC-prefixed unbracketed clipboard paste clears paste-refused warning", async () => {
 stored.set("chat.defaultMode", "terminal");
 const startResolvers: (() => void)[] = [];
 const inputResolvers: (() => void)[] = [];
 const sentPayloads: string[] = [];
 const startedStreams: string[] = [];
 fx.answers = baseAnswers({
  "Desk.StartTerminal": (_token: unknown, streamID: unknown) => {
   startedStreams.push(String(streamID));
   return new Promise<void>(r => { startResolvers.push(r); });
  },
  "Desk.TerminalInput": (_token: unknown, _streamID: unknown, text: unknown) => {
   sentPayloads.push(String(text));
   return new Promise<void>(r => { inputResolvers.push(r); });
  },
 });

 const opened = page.selectInteraction(target);
 await settle();
 const term = mountedTerms[0]!;
 const token = String(calls.find(c => c.method === "Desk.StartTerminal")!.args[0]);
 const stream1 = startedStreams[0]!;
 startResolvers.shift()!();
 await opened;
 await settle();

 emit("terminal:changed", { token, streamID: stream1, error: "herdr: stream_stalled: slow", reconnect: true });
 await settle();
 term.textarea.dispatchEvent(pasteEvent("y".repeat(5000)));
 await settle();
 expect(statusText()).toContain("Paste too large while reconnecting");
 startResolvers.shift()!();
 await settle();

 term.textarea.dispatchEvent(pasteEvent("\x1b[31mhi"));
 await settle();
 expect(sentPayloads).toEqual(["\x1b[31mhi"]);
 expect(inputResolvers).toHaveLength(1);
 inputResolvers.shift()!();
 await settle();
 expect(statusText()).not.toContain("Paste too large while reconnecting");
});

// Post-merge #995 F2 (#996): an older small paste buffered during reconnect must NOT dismiss a
// newer oversized-paste refusal when the replacement stream connects and drains the buffer.
test("review995 F2: pre-ready buffered paste cannot clear a later paste-refused warning", async () => {
 stored.set("chat.defaultMode", "terminal");
 const startResolvers: (() => void)[] = [];
 const inputResolvers: (() => void)[] = [];
 const sentPayloads: string[] = [];
 const startedStreams: string[] = [];
 fx.answers = baseAnswers({
  "Desk.StartTerminal": (_token: unknown, streamID: unknown) => {
   startedStreams.push(String(streamID));
   return new Promise<void>(r => { startResolvers.push(r); });
  },
  "Desk.TerminalInput": (_token: unknown, _streamID: unknown, text: unknown) => {
   sentPayloads.push(String(text));
   return new Promise<void>(r => { inputResolvers.push(r); });
  },
 });

 const opened = page.selectInteraction(target);
 await settle();
 const term = mountedTerms[0]!;
 const token = String(calls.find(c => c.method === "Desk.StartTerminal")!.args[0]);
 const stream1 = startedStreams[0]!;
 startResolvers.shift()!();
 await opened;
 await settle();

 emit("terminal:changed", { token, streamID: stream1, error: "herdr: stream_stalled: slow", reconnect: true });
 await settle();

 // Small paste buffers while reconnecting, then a larger paste is refused.
 term.textarea.dispatchEvent(pasteEvent("short"));
 term.textarea.dispatchEvent(pasteEvent("x".repeat(5000)));
 await settle();
 expect(statusText()).toContain("Paste too large while reconnecting");

 // Replacement connects and drains "short"; warning for the refused 5000-byte paste MUST stay!
 startResolvers.shift()!();
 await settle();
 expect(sentPayloads).toEqual(["short"]);
 expect(inputResolvers).toHaveLength(1);
 inputResolvers.shift()!();
 await settle();
 expect(statusText()).toContain("Paste too large while reconnecting");
});

// Post-merge #993 F3: paste provenance metadata must NOT split coalesced ready input batches.
test("review993 F3: typing and paste coalesce into one ready IPC batch while preserving paste provenance", async () => {
 stored.set("chat.defaultMode", "terminal");
 const inputResolvers: (() => void)[] = [];
 const sentPayloads: string[] = [];
 fx.answers = baseAnswers({
  "Desk.StartTerminal": () => Promise.resolve(),
  "Desk.TerminalInput": (_token: unknown, _streamID: unknown, text: unknown) => {
   sentPayloads.push(String(text));
   return new Promise<void>(r => { inputResolvers.push(r); });
  },
 });

 await page.selectInteraction(target);
 await settle();
 const term = mountedTerms[0]!;

 // Hold first write in flight so subsequent keystroke + paste queue together.
 sendKeys(term, "1");
 await settle();
 expect(sentPayloads).toEqual(["1"]);

 sendKeys(term, "a");
 term.textarea.dispatchEvent(pasteEvent("bc"));
 sendKeys(term, "d");

 inputResolvers.shift()!();
 await settle();
 expect(sentPayloads).toEqual(["1", "abcd"]);
 expect(inputResolvers).toHaveLength(1);
 inputResolvers.shift()!();
 await settle();
});

// P1 regression (herdr-app msg 634089 / herdrup#1154 review 18ef1dcb2db2de16-1):
// A composer prompt submitted while a multi-chunk 12 KiB terminal paste is in flight must wait
// until ALL paste chunks settle before writing to the same pane, and any follow-up keystroke
// typed after submitting the prompt must stay strictly behind that prompt.
test("P1: 12 KiB terminal paste completes all chunks before composer prompt and follow-up typing on loopback owner host", async () => {
 stored.set("chat.defaultMode", "terminal");
 const received: string[] = [];
 const firstChunkArrived = Promise.withResolvers<void>();
 const holdFirstChunk = Promise.withResolvers<void>();
 const allDone = Promise.withResolvers<void>();
 const agents = [{ pane_id: "p1", terminal_id: "t1", name: "herdr-app", agent: "claude" }];
 type Req = { id: string; method: string; params?: Record<string, unknown> };
 const reply = (session: HostSession, req: Req, body: object) => session.write(JSON.stringify({ id: req.id, ...body }) + "\n");

 const relay = startRelay({
  async serve(_conn, handshake) {
   const h = await handshake();
   const session = h.reply({
    ok: true, mode: "owner", grant_id: "g1", scope: "terminal",
    expires_unix: 1_800_000_000, account: { deadline_unix: Math.floor(Date.now() / 1000) + 660 },
    features: { owner: 2, multi_request: true },
   });
   for (;;) {
    const line = await session.readLine();
    if (line === null) return;
    const req = JSON.parse(line) as Req;
    void (async () => {
     if (req.method === "ping") {
      reply(session, req, { result: { type: "pong", capabilities: {} } });
     } else if (req.method === "pane.stream") {
      reply(session, req, { result: { type: "stream_started" } });
     } else if (req.method === "agent.list") {
      reply(session, req, { result: { type: "agent_list", agents } });
     } else if (req.method === "pane.set_pty_size") {
      reply(session, req, { result: { type: "pane_pty_size" } });
     } else if (req.method === "agent.transcript") {
      reply(session, req, { result: { type: "agent_transcript", after: "a1", session_id: "s1", entries: [] } });
     } else if (req.method === "pane.send_text") {
      const text = String(req.params?.text ?? "");
      const label = /^A+$/.test(text) ? `paste:${text.length}` : `input:${text}`;
      received.push(label);
      if (label === "paste:8192") {
       firstChunkArrived.resolve();
       await holdFirstChunk.promise;
      }
      reply(session, req, { result: { type: "ok" } });
      if (received.length >= 4) allDone.resolve();
     } else if (req.method === "agent.prompt") {
      received.push(`prompt:${String(req.params?.text ?? "")}`);
      reply(session, req, { result: { type: "agent_prompted", delivery: "submitted" } });
      if (received.length >= 4) allDone.resolve();
     } else {
      reply(session, req, { error: { code: "unknown_method", message: req.method } });
     }
    })();
   }
  },
 });

 const identities = new MemoryIdentityStore();
 await identities.add(await generateIdentity());
 const desk = createGuestDesk({ identities, grants: new MemoryGrantStore(), owner: new MemoryOwnerHint(), webSocket: url => new WebSocket(url) });
 const statements: StatementSource = { get: async () => ({ jws: "jws", expMs: Date.now() + 600_000 }), drop() {} };
 const machine: EnvelopeMachine = {
  hostItemID: "H1", label: "dev", relay: relay.url, hostID: relay.hostID,
  nodePub: toB64url(relay.hostPublic), grantID: "g1", scope: "terminal", expiresUnix: 1_800_000_000,
 };
 const listed = Promise.withResolvers<BoardUpdate>();
 const offBoard = webEvents.boardChanged.on(b => { if (b?.machineID === `owner:${relay.hostID}`) { offBoard(); listed.resolve(b); } });
 const session = new AbortController();
 try {
  await desk.connectOwner(machine, statements, "dev", session.signal);
  await listed.promise;

  fx.answers = baseAnswers({
   "Desk.State": () => desk.state(),
   "Desk.GuestChatAvailable": () => ({ available: true, ownerOrigin: true }),
   "Desk.OpenAgentView": (t: unknown, tok: unknown) => desk.openAgentView(t as AgentTarget, String(tok)),
   "Desk.CloseAgentView": (tok: unknown) => desk.closeAgentView(String(tok)),
   "Desk.StartTerminal": (tok: unknown, sid: unknown) => desk.startTerminal(String(tok), String(sid)),
   "Desk.StopTerminal": (tok: unknown, sid: unknown) => desk.stopTerminal(String(tok), String(sid)),
   "Desk.TerminalSize": (tok: unknown, sid: unknown, c: unknown, r: unknown) => desk.terminalSize(String(tok), String(sid), Number(c), Number(r)),
   "Desk.TerminalInput": (tok: unknown, sid: unknown, text: unknown) => desk.terminalInput(String(tok), String(sid), String(text)),
   "Desk.ChatPrompt": (tok: unknown, text: unknown) => desk.chatPrompt(String(tok), String(text)),
   "Desk.ChatTranscript": () => JSON.stringify({ after: "a1", session_id: "s1", entries: [] }),
  });

  const ownerTarget = { machineID: `owner:${relay.hostID}`, session: "", paneID: "p1" } as unknown as AgentTarget;
  await page.selectInteraction(ownerTarget);
  await settle();
  expect(mountedTerms).toHaveLength(1);
  const term = mountedTerms[0]!;

  // 1) Paste 12 KiB into the terminal -> chunk 1 (8192) arrives at owner host and its ACK is held.
  term.textarea.dispatchEvent(pasteEvent("A".repeat(12 * 1024)));
  await firstChunkArrived.promise;
  expect(received).toEqual(["paste:8192"]);

  // 2) While chunk 1's ACK is held, submit a composer prompt and then type follow-up key "x".
  const composer = doc.body.all().find(n => n.tagName === "textarea" && n.className !== "xterm-helper-textarea")!;
  composer.value = "next prompt";
  composer.dispatchEvent(new Event("input"));
  composer.dispatchEvent(Object.assign(new Event("keydown"), { key: "Enter" }));
  await settle();
  sendKeys(term, "x");
  await settle();

  // Neither the prompt nor the follow-up key may jump ahead of chunk 2!
  expect(received).toEqual(["paste:8192"]);

  // 3) Release chunk 1 ACK -> owner host must observe exact strict user-action order.
  holdFirstChunk.resolve();
  await allDone.promise;
  await settle();
  expect(received).toEqual(["paste:8192", "paste:4096", "prompt:next prompt", "input:x"]);
 } finally {
  holdFirstChunk.resolve();
  page.closeInteraction();
  session.abort();
  relay.stop();
 }
});

test("P1: canceling or failing queued pane mutations never stalls subsequent input, and pre-ready reconnect buffers preserve order without deadlocking", async () => {
 // Case A: DraftSend.gaveUp cancels a queued ChatPrompt behind an in-flight paste without blocking trailing typing.
 stored.set("chat.defaultMode", "terminal");
 const inputResolvers: (() => void)[] = [];
 const inputRejectors: ((err: Error) => void)[] = [];
 const sentInputs: string[] = [];
 const sentPrompts: string[] = [];
 fx.answers = baseAnswers({
  "Desk.TerminalInput": (_tok: unknown, _sid: unknown, text: unknown) => {
   sentInputs.push(String(text));
   return new Promise<void>((res, rej) => { inputResolvers.push(res); inputRejectors.push(rej); });
  },
  "Desk.ChatPrompt": (_tok: unknown, text: unknown) => {
   sentPrompts.push(String(text));
   return JSON.stringify({ delivery: "submitted" });
  },
 });
 await page.selectInteraction(target);
 await settle();
 const term = mountedTerms[0]!;
 const composer = doc.body.all().find(n => n.tagName === "textarea" && n.className !== "xterm-helper-textarea")!;

 sendKeys(term, "paste-1");
 await settle();
 expect(sentInputs).toEqual(["paste-1"]);

 composer.value = "canceled prompt";
 composer.dispatchEvent(new Event("input"));
 composer.dispatchEvent(Object.assign(new Event("keydown"), { key: "Enter" }));
 await settle();
 sendKeys(term, "after-cancel");
 await settle();

 // Page hides & restores from bfcache while prompt is still queued -> DraftSend.gaveUp cancels it and restores draft.
 composerDrafts.pageHidden();
 composerDrafts.pageRestored();
 await settle();
 expect(composer.value).toBe("canceled prompt");

 // Release paste-1 -> canceled prompt must NOT run, and trailing "after-cancel" drains immediately!
 inputResolvers.shift()!();
 inputRejectors.shift();
 await settle();
 expect(sentPrompts).toEqual([]);
 expect(sentInputs).toEqual(["paste-1", "after-cancel"]);
 inputResolvers.shift()!();
 inputRejectors.shift();
 await settle();

 // Case B: A failed terminal paste aborts an already-queued ChatPrompt (restoring its draft),
 // without permanently bricking subsequent typing or a fresh prompt.
 sendKeys(term, "partial-paste");
 await settle();
 composer.value = "must not run on half paste";
 composer.dispatchEvent(new Event("input"));
 composer.dispatchEvent(Object.assign(new Event("keydown"), { key: "Enter" }));
 await settle();
 expect(sentPrompts).toEqual([]);

 inputResolvers.shift();
 inputRejectors.shift()!(new Error("input delivery uncertain; not resent: broken pipe"));
 await settle();
 expect(sentPrompts).toEqual([]);
 expect(composer.value).toBe("must not run on half paste");
 expect(statusText()).toContain("An earlier key send failed");

 // Subsequent typing and a fresh prompt after checking the terminal both still work!
 sendKeys(term, "ok");
 await settle();
 expect(sentInputs).toEqual(["paste-1", "after-cancel", "partial-paste", "ok"]);
 inputResolvers.shift()!();
 inputRejectors.shift();
 await settle();
 composer.value = "fresh prompt";
 composer.dispatchEvent(new Event("input"));
 composer.dispatchEvent(Object.assign(new Event("keydown"), { key: "Enter" }));
 await settle();
 expect(sentPrompts).toEqual(["fresh prompt"]);

 // Case C: Pre-ready buffered input ahead of a queued ChatPrompt drains first on ready,
 // and if reconnect StartTerminal fails, clearing the buffer unblocks the queued ChatPrompt cleanly.
 page.closeInteraction();
 calls.length = 0;
 mountedTerms.length = 0;
 stored.clear();
 stored.set("chat.defaultMode", "terminal");
 const startActions: { resolve: () => void; reject: (e: Error) => void }[] = [];
 const order: string[] = [];
 fx.answers = baseAnswers({
  "Desk.StartTerminal": () => new Promise<void>((resolve, reject) => { startActions.push({ resolve, reject }); }),
  "Desk.TerminalInput": (_tok: unknown, _sid: unknown, text: unknown) => { order.push(`input:${String(text)}`); return undefined; },
  "Desk.ChatPrompt": (_tok: unknown, text: unknown) => { order.push(`prompt:${String(text)}`); return JSON.stringify({ delivery: "submitted" }); },
 });
 const opened = page.selectInteraction(target);
 await settle();
 const term2 = mountedTerms[0]!;
 const composer2 = doc.body.all().find(n => n.tagName === "textarea" && n.className !== "xterm-helper-textarea")!;

 // Buffer "pre" while initial StartTerminal is opening, then submit "after-pre".
 sendKeys(term2, "pre");
 composer2.value = "after-pre";
 composer2.dispatchEvent(new Event("input"));
 composer2.dispatchEvent(Object.assign(new Event("keydown"), { key: "Enter" }));
 await settle();
 expect(order).toEqual([]);

 startActions.shift()!.resolve();
 await opened;
 await settle();
 expect(order).toEqual(["input:pre", "prompt:after-pre"]);

 // Now trigger Refresh (reconnect opening), buffer "dropped", submit "aborted-by-drop", and fail StartTerminal:
 // Because buffered terminal input ahead of the prompt was dropped, the dependent prompt MUST abort
 // (never running without "dropped") and preserve its draft for explicit resend.
 expect(page.refreshInteraction()).toBe(true);
 await settle();
 sendKeys(term2, "dropped");
 composer2.value = "aborted-by-drop";
 composer2.dispatchEvent(new Event("input"));
 composer2.dispatchEvent(Object.assign(new Event("keydown"), { key: "Enter" }));
 await settle();
 expect(order).toEqual(["input:pre", "prompt:after-pre"]);

 startActions.shift()!.reject(new Error("reconnect refused"));
 await settle();
 expect(order).toEqual(["input:pre", "prompt:after-pre"]);
 expect(composer2.value).toBe("aborted-by-drop");
 expect(statusText()).toContain("did not finish cleanly");

 // With NO buffered terminal input ahead of it, an explicit resend (even while disconnected or if a
 // subsequent reconnect without buffered terminal input fails) runs normally!
 composer2.dispatchEvent(Object.assign(new Event("keydown"), { key: "Enter" }));
 await settle();
 expect(order).toEqual(["input:pre", "prompt:after-pre", "prompt:aborted-by-drop"]);
});

// Post-merge #1001 P1 #1: a later queued prompt must NOT silently drop an earlier already-accepted
// Press Enter waiting behind an in-flight terminal write, while an actual transcript match before
// Enter's turn must STILL cancel the queued Enter cleanly.
test("review1001 P1: queued Press Enter survives a later queued prompt in strict FIFO order and still cancels on transcript match", async () => {
 stored.set("chat.ompOpensIn", "chat");
 let entries: Record<string, unknown>[] = [];
 const order: string[] = [];
 let holdNextTerminalInput = false;
 let releaseTerminalInput!: () => void;
 fx.answers = baseAnswers({
  "Desk.OpenAgentView": (_target: unknown, token: unknown) => ({ token, paneID: target.paneID, name: "worker", harness: "omp", heading: "worker", group: "idle", status: "idle", guest: false, guestGram: false, plainTerminal: false, askForm: false, topicSessions: [] }),
  "Desk.ChatTranscript": () => JSON.stringify({ after: `a${entries.length + 1}`, session_id: "s-1001-p1", entries }),
  "Desk.TerminalInput": (_tok: unknown, _sid: unknown, text: unknown) => {
   const s = String(text);
   order.push(`input:${s}`);
   if (holdNextTerminalInput) {
    holdNextTerminalInput = false;
    return new Promise<void>(r => { releaseTerminalInput = r; });
   }
   return undefined;
  },
  "Desk.TerminalPressEnter": () => {
   order.push("input:\r");
   return undefined;
  },
  "Desk.ChatPrompt": (_tok: unknown, text: unknown) => {
   const s = String(text);
   order.push(`prompt:${s}`);
   if (s === "unsubmitted prompt" || s === "matched before enter") {
    return JSON.stringify({ delivery: "unconfirmed", note: "Waiting for Enter in terminal", needsEnter: true });
   }
   return JSON.stringify({ delivery: "submitted" });
  },
 });

 await page.selectInteraction(target);
 await settle();
 // Open Terminal so xterm stream is ready, then switch back to Chat.
 doc.body.all().find(n => n.tagName === "button" && n.textContent === "Terminal")!.click();
 await settle();
 const term = mountedTerms[0]!;
 doc.body.all().find(n => n.tagName === "button" && n.textContent === "Chat")!.click();
 await settle();

 const sendPrompt = (text: string) => {
  const composer = doc.body.all().find(n => n.tagName === "textarea" && n.className !== "xterm-helper-textarea")!;
  composer.value = text;
  composer.dispatchEvent(new Event("input"));
  composer.dispatchEvent(Object.assign(new Event("keydown"), { key: "Enter" }));
 };
 const pressEnterBtn = () => doc.body.all().find(n => n.tagName === "button" && n.className === "interaction-status-action");

 // Case A: terminal write in flight -> click Press Enter on unsubmitted prompt -> submit later prompt -> release terminal write.
 sendPrompt("unsubmitted prompt");
 await settle();
 const enterBtn1 = pressEnterBtn()!;
 expect(enterBtn1).toBeDefined();

 order.length = 0;
 holdNextTerminalInput = true;
 sendKeys(term, "in-flight");
 await settle();
 expect(order).toEqual(["input:in-flight"]);

 enterBtn1.click();
 sendPrompt("later prompt");
 await settle();
 expect(order).toEqual(["input:in-flight"]);

 releaseTerminalInput();
 await settle();
 expect(order).toEqual(["input:in-flight", "input:\r", "prompt:later prompt"]);

 // Case B: actual transcript match before queued Enter's turn STILL cancels the queued Enter cleanly.
 sendPrompt("matched before enter");
 await settle();
 const enterBtn2 = pressEnterBtn()!;
 expect(enterBtn2).toBeDefined();

 order.length = 0;
 holdNextTerminalInput = true;
 sendKeys(term, "hold-for-match");
 await settle();
 expect(order).toEqual(["input:hold-for-match"]);

 enterBtn2.click();
 // Transcript poll lands matching "matched before enter" before the terminal write settles.
 entries = [{ kind: "user", id: "u-matched-1", ts_ms: Date.now(), text: "matched before enter", author: "owner" }];
 expect(page.refreshInteraction()).toBe(true);
 await settle();

 releaseTerminalInput();
 await settle();
 expect(order).toEqual(["input:hold-for-match"]);
});

// Post-merge #1156 P1 (herdr-app msg 634826 / review 18ef2707279279fd-1):
// Clicking Refresh while chunk 1 (8 KiB) of a 12 KiB paste has arrived on the owner host with its
// ACK held aborts the old stream write. Any queued composer prompt waiting behind that partial
// paste MUST abort (never running on top of the incomplete 8 KiB paste!) and preserve its draft
// for explicit resend once the replacement stream is ready.
test("P1: Refresh during partial 12 KiB paste aborts queued prompt and preserves draft for explicit resend on loopback owner host", async () => {
 stored.set("chat.defaultMode", "terminal");
 const received: string[] = [];
 const firstChunkArrived = Promise.withResolvers<void>();
 const holdFirstChunk = Promise.withResolvers<void>();
 const secondStreamStarted = Promise.withResolvers<void>();
 const promptArrived = Promise.withResolvers<void>();
 const followUpArrived = Promise.withResolvers<void>();
 let streamCount = 0;
 const agents = [{ pane_id: "p1", terminal_id: "t1", name: "herdr-app", agent: "claude" }];
 type Req = { id: string; method: string; params?: Record<string, unknown> };
 const reply = (session: HostSession, req: Req, body: object) => session.write(JSON.stringify({ id: req.id, ...body }) + "\n");

 const relay = startRelay({
  async serve(_conn, handshake) {
   const h = await handshake();
   const session = h.reply({
    ok: true, mode: "owner", grant_id: "g1", scope: "terminal",
    expires_unix: 1_800_000_000, account: { deadline_unix: Math.floor(Date.now() / 1000) + 660 },
    features: { owner: 2, multi_request: true },
   });
   for (;;) {
    const line = await session.readLine();
    if (line === null) return;
    const req = JSON.parse(line) as Req;
    void (async () => {
     if (req.method === "ping") {
      reply(session, req, { result: { type: "pong", capabilities: {} } });
     } else if (req.method === "pane.stream") {
      streamCount++;
      reply(session, req, { result: { type: "stream_started" } });
      if (streamCount === 2) secondStreamStarted.resolve();
     } else if (req.method === "agent.list") {
      reply(session, req, { result: { type: "agent_list", agents } });
     } else if (req.method === "pane.set_pty_size") {
      reply(session, req, { result: { type: "pane_pty_size" } });
     } else if (req.method === "agent.transcript") {
      reply(session, req, { result: { type: "agent_transcript", after: "a1", session_id: "s1", entries: [] } });
     } else if (req.method === "pane.send_text") {
      const text = String(req.params?.text ?? "");
      const label = /^A+$/.test(text) ? `paste:${text.length}` : `input:${text}`;
      received.push(label);
      if (label === "paste:8192") {
       firstChunkArrived.resolve();
       await holdFirstChunk.promise;
      }
      reply(session, req, { result: { type: "ok" } });
      if (label === "input:ok") followUpArrived.resolve();
     } else if (req.method === "agent.prompt") {
      received.push(`prompt:${String(req.params?.text ?? "")}`);
      reply(session, req, { result: { type: "agent_prompted", delivery: "submitted" } });
      promptArrived.resolve();
     } else {
      reply(session, req, { error: { code: "unknown_method", message: req.method } });
     }
    })();
   }
  },
 });

 const identities = new MemoryIdentityStore();
 await identities.add(await generateIdentity());
 const desk = createGuestDesk({ identities, grants: new MemoryGrantStore(), owner: new MemoryOwnerHint(), webSocket: url => new WebSocket(url) });
 const statements: StatementSource = { get: async () => ({ jws: "jws", expMs: Date.now() + 600_000 }), drop() {} };
 const machine: EnvelopeMachine = {
  hostItemID: "H1", label: "dev", relay: relay.url, hostID: relay.hostID,
  nodePub: toB64url(relay.hostPublic), grantID: "g1", scope: "terminal", expiresUnix: 1_800_000_000,
 };
 const listed = Promise.withResolvers<BoardUpdate>();
 const offBoard = webEvents.boardChanged.on(b => { if (b?.machineID === `owner:${relay.hostID}`) { offBoard(); listed.resolve(b); } });
 const session = new AbortController();
 try {
  await desk.connectOwner(machine, statements, "dev", session.signal);
  await listed.promise;

  fx.answers = baseAnswers({
   "Desk.State": () => desk.state(),
   "Desk.GuestChatAvailable": () => ({ available: true, ownerOrigin: true }),
   "Desk.OpenAgentView": (t: unknown, tok: unknown) => desk.openAgentView(t as AgentTarget, String(tok)),
   "Desk.CloseAgentView": (tok: unknown) => desk.closeAgentView(String(tok)),
   "Desk.StartTerminal": (tok: unknown, sid: unknown) => desk.startTerminal(String(tok), String(sid)),
   "Desk.StopTerminal": (tok: unknown, sid: unknown) => desk.stopTerminal(String(tok), String(sid)),
   "Desk.TerminalSize": (tok: unknown, sid: unknown, c: unknown, r: unknown) => desk.terminalSize(String(tok), String(sid), Number(c), Number(r)),
   "Desk.TerminalInput": (tok: unknown, sid: unknown, text: unknown) => desk.terminalInput(String(tok), String(sid), String(text)),
   "Desk.ChatPrompt": (tok: unknown, text: unknown) => desk.chatPrompt(String(tok), String(text)),
   "Desk.ChatTranscript": () => JSON.stringify({ after: "a1", session_id: "s1", entries: [] }),
  });

  const ownerTarget = { machineID: `owner:${relay.hostID}`, session: "", paneID: "p1" } as unknown as AgentTarget;
  await page.selectInteraction(ownerTarget);
  await settle();
  expect(mountedTerms).toHaveLength(1);
  const term = mountedTerms[0]!;

  // 1) Paste 12 KiB -> host receives chunk 1 (paste:8192) and holds ACK.
  term.textarea.dispatchEvent(pasteEvent("A".repeat(12 * 1024)));
  await firstChunkArrived.promise;
  expect(received).toEqual(["paste:8192"]);

  // 2) Submit composer prompt while chunk 1 ACK is held (queues behind the paste).
  const composer = doc.body.all().find(n => n.tagName === "textarea" && n.className !== "xterm-helper-textarea")!;
  composer.value = "next prompt";
  composer.dispatchEvent(new Event("input"));
  composer.dispatchEvent(Object.assign(new Event("keydown"), { key: "Enter" }));
  await settle();
  expect(received).toEqual(["paste:8192"]);

  // 3) Click Refresh -> replaces terminal stream and aborts the in-flight paste write.
  expect(page.refreshInteraction()).toBe(true);
  await secondStreamStarted.promise;
  await settle();

  // Owner host MUST NEVER have received prompt:"next prompt" on top of the partial 8 KiB paste!
  expect(received).toEqual(["paste:8192"]);
  // Composer prompt MUST be aborted cleanly with its draft preserved for explicit resend!
  expect(composer.value).toBe("next prompt");
  expect(statusText()).toContain("did not finish cleanly");

  // 4) Once Refresh completes and the user explicitly resends "next prompt", it succeeds cleanly!
  composer.dispatchEvent(Object.assign(new Event("keydown"), { key: "Enter" }));
  await promptArrived.promise;
  await settle();
  expect(received).toEqual(["paste:8192", "prompt:next prompt"]);
  expect(composer.value).toBe("");

  // Follow-up typing on the healthy replacement stream also works normally.
  sendKeys(term, "ok");
  await followUpArrived.promise;
  await settle();
  expect(received).toEqual(["paste:8192", "prompt:next prompt", "input:ok"]);
 } finally {
  holdFirstChunk.resolve();
  page.closeInteraction();
  session.abort();
  relay.stop();
 }
});

// Whole-class fail-safe: stream replacement / Refresh during an in-flight partial paste MUST also
// abort a queued Press Enter (never sending \r onto partial paste!) and preserve the Press Enter
// button for explicit re-trigger once the replacement stream is ready.
test("P1: stream replacement during partial paste aborts queued Press Enter and keeps button re-triggerable", async () => {
 stored.set("chat.ompOpensIn", "chat");
 const sent: { streamID: string; text: string }[] = [];
 const startedStreams: string[] = [];
 let rejectPaste!: (err: Error) => void;
 let holdPaste = false;
 fx.answers = baseAnswers({
  "Desk.OpenAgentView": (_target: unknown, token: unknown) => ({ token, paneID: target.paneID, name: "worker", harness: "omp", heading: "worker", group: "idle", status: "idle", guest: false, guestGram: false, plainTerminal: false, askForm: false, topicSessions: [] }),
  "Desk.StartTerminal": (_tok: unknown, sid: unknown) => { startedStreams.push(String(sid)); return undefined; },
  "Desk.StopTerminal": () => { rejectPaste?.(new Error("input delivery uncertain; not resent: stream closed")); return undefined; },
  "Desk.TerminalInput": (_tok: unknown, sid: unknown, text: unknown) => {
   sent.push({ streamID: String(sid), text: String(text) });
   if (holdPaste) {
    holdPaste = false;
    return new Promise<void>((_res, rej) => { rejectPaste = rej; });
   }
   return undefined;
  },
  "Desk.TerminalPressEnter": (_tok: unknown, sid: unknown) => {
   sent.push({ streamID: String(sid), text: "\r" });
   return undefined;
  },
  "Desk.ChatPrompt": () => JSON.stringify({ delivery: "unconfirmed", note: "Waiting for Enter in terminal", needsEnter: true }),
 });

 await page.selectInteraction(target);
 await settle();
 // Open Terminal once so stream1 is ready, then return to Chat.
 doc.body.all().find(n => n.tagName === "button" && n.textContent === "Terminal")!.click();
 await settle();
 const term = mountedTerms[0]!;
 const token = String(calls.find(c => c.method === "Desk.OpenAgentView")!.args[1]);
 expect(startedStreams).toHaveLength(1);
 const stream1 = startedStreams[0]!;

 doc.body.all().find(n => n.tagName === "button" && n.textContent === "Chat")!.click();
 await settle();

 // Send prompt that needs Enter -> Press Enter button is mounted.
 const composer = doc.body.all().find(n => n.tagName === "textarea" && n.className !== "xterm-helper-textarea")!;
 composer.value = "run build";
 composer.dispatchEvent(new Event("input"));
 composer.dispatchEvent(Object.assign(new Event("keydown"), { key: "Enter" }));
 await settle();
 const pressBtn = () => doc.body.all().find(n => n.tagName === "button" && n.className === "interaction-status-action");
 expect(pressBtn()).toBeDefined();

 // Start partial paste on stream1, then click Press Enter (queues behind paste).
 holdPaste = true;
 sendKeys(term, "partial-12k");
 await settle();
 pressBtn()!.click();
 await settle();
 expect(sent).toEqual([{ streamID: stream1, text: "partial-12k" }]);

 // Stream stalls & reconnects (replaces stream1 -> stream2 and aborts stream1's paste).
 emit("terminal:changed", { token, streamID: stream1, error: "herdr: stream_stalled: slow", reconnect: true });
 await settle();
 expect(startedStreams).toHaveLength(2);
 const stream2 = startedStreams[1]!;

 // Queued Press Enter MUST have aborted (never writing \r onto the partial paste) and re-enabled cleanly!
 expect(sent).toEqual([{ streamID: stream1, text: "partial-12k" }]);
 const retryBtn = pressBtn()!;
 expect(retryBtn).toBeDefined();
 expect(retryBtn.disabled).toBe(false);
 expect(doc.body.all().find(n => n.className === "interaction-status")!.text()).toContain("did not finish cleanly");

 // Explicit retry after checking Terminal sends \r via the fenced stream-bound path on stream2!
 retryBtn.click();
 await settle();
 expect(sent).toEqual([
  { streamID: stream1, text: "partial-12k" },
  { streamID: stream2, text: "\r" },
 ]);
});

// #1441: why the terminal stopped stays through a send's outcome, until another stream opens.
test("a send's outcome leaves 'Pane exited.' in the footer, and shows once the terminal is back", async () => {
 stored.set("chat.defaultMode", "terminal");
 const startedStreams: string[] = [];
 let reply = Promise.withResolvers<string>();
 fx.answers = baseAnswers({
  "Desk.StartTerminal": (_token: unknown, streamID: unknown) => { startedStreams.push(String(streamID)); },
  "Desk.ChatPrompt": () => reply.promise,
 });
 await page.selectInteraction(target);
 await settle();
 const token = String(calls.find(c => c.method === "Desk.OpenAgentView")!.args[1]);
 const footer = () => doc.body.all().find(n => n.className === "interaction-status")!.text();
 const send = async (text: string) => {
  const composer = doc.body.all().find(n => n.tagName === "textarea" && n.className !== "xterm-helper-textarea")!;
  composer.value = text;
  composer.dispatchEvent(new Event("input"));
  composer.dispatchEvent(Object.assign(new Event("keydown"), { key: "Enter" }));
  await settle();
 };
 const exit = async () => {
  const streamID = startedStreams.at(-1)!;
  emit("terminal:changed", { token, streamID, frame: { frame: "reset", epoch: 1, seq: 1, data_b64: "" } });
  emit("terminal:changed", { token, streamID, frame: { frame: "exited", epoch: 1, seq: 2 } });
  await settle();
  expect(footer()).toBe("Pane exited.");
 };

 // The background check's outcome.
 await send("checked after the exit");
 reply.resolve(JSON.stringify({ delivery: "written_to_pty", verifying: true, verifyID: "pv-exit" }));
 await settle();
 await exit();
 emit("prompt-send:settled", { token, verifyID: "pv-exit", delivery: "unconfirmed", note: "Sent to terminal; agent submission not verified" });
 await settle();
 expect(footer()).toBe("Pane exited.");
 expect(page.refreshInteraction()).toBe(true);
 await settle();
 expect(startedStreams).toHaveLength(2);
 expect(footer()).toBe("Sent to terminal; agent submission not verified");

 // The send's own reply.
 reply = Promise.withResolvers<string>();
 await send("answered after the exit");
 await exit();
 reply.resolve(JSON.stringify({ delivery: "submitted" }));
 await settle();
 expect(footer()).toBe("Pane exited.");
});

// #1463, #1462: a view change shows the receipt that waited; in Chat, which sends without the
// terminal's stream, "Pane exited." gives way to it, with its Press Enter button.
test("after 'Pane exited.' a send's receipt shows on the change to Chat, and in Chat at once", async () => {
 const startedStreams: string[] = [];
 let reply = Promise.withResolvers<string>();
 fx.answers = baseAnswers({
  "Desk.OpenAgentView": (_target: unknown, token: unknown) => ({ token, paneID: target.paneID, name: "worker", harness: "omp", heading: "worker", group: "idle", status: "idle", guest: false, guestGram: false, plainTerminal: false, askForm: false, topicSessions: [] }),
  "Desk.StartTerminal": (_token: unknown, streamID: unknown) => { startedStreams.push(String(streamID)); },
  "Desk.ChatPrompt": () => reply.promise,
 });
 await page.selectInteraction(target);
 await settle();
 const token = String(calls.find(c => c.method === "Desk.OpenAgentView")!.args[1]);
 const status = () => doc.body.all().find(n => n.className === "interaction-status")!;
 const send = async (text: string) => {
  const composer = doc.body.all().find(n => n.tagName === "textarea" && n.className !== "xterm-helper-textarea")!;
  composer.value = text;
  composer.dispatchEvent(new Event("input"));
  composer.dispatchEvent(Object.assign(new Event("keydown"), { key: "Enter" }));
  await settle();
 };
 const show = async (mode: string) => { doc.body.all().find(n => n.tagName === "button" && n.textContent === mode)!.click(); await settle(); };
 await show("Terminal");
 await send("sent from Terminal");
 emit("terminal:changed", { token, streamID: startedStreams.at(-1)!, frame: { frame: "reset", epoch: 1, seq: 1, data_b64: "" } });
 emit("terminal:changed", { token, streamID: startedStreams.at(-1)!, frame: { frame: "exited", epoch: 1, seq: 2 } });
 reply.resolve(JSON.stringify({ delivery: "unconfirmed", note: "Sent to terminal; agent submission not verified" }));
 await settle();
 expect(status().text()).toBe("Pane exited.");
 await show("Chat");
 expect(status().text()).toBe("Sent to terminal; agent submission not verified");

 // Chat, while the stream ends under it.
 await show("Terminal");
 expect(page.refreshInteraction()).toBe(true);
 await settle();
 await show("Chat");
 emit("terminal:changed", { token, streamID: startedStreams.at(-1)!, frame: { frame: "reset", epoch: 1, seq: 1, data_b64: "" } });
 emit("terminal:changed", { token, streamID: startedStreams.at(-1)!, frame: { frame: "exited", epoch: 1, seq: 2 } });
 await settle();
 expect(status().text()).toBe("Pane exited.");
 reply = Promise.withResolvers<string>();
 await send("needs Enter");
 reply.resolve(JSON.stringify({ delivery: "written_to_pty", needsEnter: true }));
 await settle();
 expect(status().text()).toContain("Waiting for Enter in terminal");
 expect(status().all().some(n => n.className === "interaction-status-action")).toBe(true);
});

// Whole-class fail-safe: dropping pre-ready buffered terminal input via scope narrowing
// (applyTerminalTyping(false)) aborts a dependent queued prompt and preserves its draft,
// while a prompt with NO buffered terminal input ahead of it still dispatches normally.
test("P1: dropping pre-ready buffered terminal input on scope narrowing aborts dependent prompt but leaves independent Chat prompt intact", async () => {
 stored.set("chat.defaultMode", "terminal");
 let resolveStart!: () => void;
 const sentPrompts: string[] = [];
 fx.answers = baseAnswers({
  "Desk.OpenAgentView": (_target: unknown, token: unknown) => ({ token, paneID: target.paneID, name: "worker", harness: "claude", heading: "worker", group: "idle", status: "idle", guest: true, guestGram: false, plainTerminal: false, askForm: false, topicSessions: [] }),
  "Desk.State": () => ({ phase: "connected", guest: { access: { endpoint: { hostID: "m-term-ux" }, guestID: "" }, features: { gram: false }, ownerScope: "terminal" } }),
  "Desk.GuestChatAvailable": () => ({ available: true, ownerOrigin: true }),
  "Desk.StartTerminal": () => new Promise<void>(r => { resolveStart = r; }),
  "Desk.ChatPrompt": (_tok: unknown, text: unknown) => { sentPrompts.push(String(text)); return JSON.stringify({ delivery: "submitted" }); },
 });

 const opened = page.selectInteraction({ machineID: "owner:m-term-ux", session: "", paneID: target.paneID } as unknown as AgentTarget);
 await settle();
 const term = mountedTerms[0]!;
 const composer = doc.body.all().find(n => n.tagName === "textarea" && n.className !== "xterm-helper-textarea")!;

 // Buffer pre-ready terminal keys, then submit a dependent prompt behind them.
 sendKeys(term, "buffered-prefix");
 composer.value = "dependent prompt";
 composer.dispatchEvent(new Event("input"));
 composer.dispatchEvent(Object.assign(new Event("keydown"), { key: "Enter" }));
 await settle();
 expect(sentPrompts).toEqual([]);

 // Owner scope narrows to "chat" -> applyTerminalTyping(false) drops "buffered-prefix" and MUST abort "dependent prompt"!
 emit("state:changed", {
  phase: "connected",
  guest: { access: { endpoint: { hostID: "m-term-ux" }, guestID: "" }, features: { gram: false }, ownerScope: "chat" },
 });
 await settle();
 expect(sentPrompts).toEqual([]);
 expect(composer.value).toBe("dependent prompt");
 expect(statusText()).toContain("did not finish cleanly");

 // With no buffered terminal input ahead of it, an explicit resend in chat scope succeeds immediately!
 composer.dispatchEvent(Object.assign(new Event("keydown"), { key: "Enter" }));
 await settle();
 expect(sentPrompts).toEqual(["dependent prompt"]);
 resolveStart();
 await opened;
});

// Post-merge #1006 P1 #1 (review 18ef2b8608987186-1):
// With an old paste RPC still pending on stream 1, clicking Refresh opens stream 2 and accepts
// replacement typing while stream 2 opens. A late rejection on stream 1 MUST abort only entries
// at or before stream 1's epoch (e.g. a pre-Refresh queued prompt) and MUST preserve fresh typing
// accepted after Refresh so it delivers to stream 2.
test("P1 #1006: late rejection on old stream preserves post-Refresh typing for replacement stream while aborting pre-Refresh queued prompt", async () => {
 stored.set("chat.defaultMode", "terminal");
 const startedStreams: string[] = [];
 const sentInputs: { streamID: string; text: string }[] = [];
 const sentPrompts: string[] = [];
 let holdPaste = false;
 let rejectOldPaste!: (err: Error) => void;
 let resolveStream2!: () => void;
 fx.answers = baseAnswers({
  "Desk.StartTerminal": (_tok: unknown, sid: unknown) => {
   const id = String(sid);
   startedStreams.push(id);
   if (startedStreams.length === 2) {
    return new Promise<void>(r => { resolveStream2 = r; });
   }
   return undefined;
  },
  "Desk.StopTerminal": () => undefined,
  "Desk.TerminalInput": (_tok: unknown, sid: unknown, text: unknown) => {
   const rec = { streamID: String(sid), text: String(text) };
   sentInputs.push(rec);
   if (holdPaste) {
    holdPaste = false;
    return new Promise<void>((_res, rej) => { rejectOldPaste = rej; });
   }
   return undefined;
  },
  "Desk.ChatPrompt": (_tok: unknown, text: unknown) => {
   sentPrompts.push(String(text));
   return JSON.stringify({ delivery: "submitted" });
  },
 });

 await page.selectInteraction(target);
 await settle();
 expect(startedStreams).toHaveLength(1);
 const stream1 = startedStreams[0]!;
 const term = mountedTerms[0]!;
 const composer = doc.body.all().find(n => n.tagName === "textarea" && n.className !== "xterm-helper-textarea")!;

 // 1) Start a pending paste on stream 1 and queue a pre-Refresh prompt behind it.
 holdPaste = true;
 sendKeys(term, "old-paste-12k");
 await settle();
 expect(sentInputs).toEqual([{ streamID: stream1, text: "old-paste-12k" }]);

 composer.value = "pre-refresh prompt";
 composer.dispatchEvent(new Event("input"));
 composer.dispatchEvent(Object.assign(new Event("keydown"), { key: "Enter" }));
 await settle();
 expect(sentPrompts).toEqual([]);

 // 2) Click Refresh -> stream 2 starts opening; type fresh keys while stream 2 is opening.
 expect(page.refreshInteraction()).toBe(true);
 await settle();
 expect(startedStreams).toHaveLength(2);
 const stream2 = startedStreams[1]!;

 sendKeys(term, "fresh-after-refresh");
 await settle();

 // 3) Old stream 1's paste RPC rejects late, then stream 2 finishes opening.
 rejectOldPaste(new Error("input delivery uncertain; not resent: stream closed"));
 await settle();
 resolveStream2();
 await settle();

 // Pre-Refresh prompt aborted with its draft preserved; fresh post-Refresh keys delivered to stream 2!
 expect(sentPrompts).toEqual([]);
 expect(composer.value).toBe("pre-refresh prompt");
 expect(sentInputs).toEqual([
  { streamID: stream1, text: "old-paste-12k" },
  { streamID: stream2, text: "fresh-after-refresh" },
 ]);
});

// Post-merge #1006 P1 #3 + #1007 P1 #1:
// Inline Press Enter from ChatView while a terminal stream is ready MUST use Desk.TerminalPressEnter
// with the active streamID so desktop Go checks acknowledged delivery via withFencedPaneWrite AND
// web binds cancellation to the active terminal stream.
test("P1 #1006: inline Press Enter on a ready terminal stream uses fenced stream-bound write and fails safe after broken paste", async () => {
 stored.set("chat.ompOpensIn", "chat");
 const startedStreams: string[] = [];
 const inputRPCs: { method: string; streamID: string; text: string }[] = [];
 const hostDelivered: string[] = [];
 let brokenPasteFence = false;
 fx.answers = baseAnswers({
  "Desk.OpenAgentView": (_target: unknown, token: unknown) => ({ token, paneID: target.paneID, name: "worker", harness: "omp", heading: "worker", group: "idle", status: "idle", guest: false, guestGram: false, plainTerminal: false, askForm: false, topicSessions: [] }),
  "Desk.StartTerminal": (_tok: unknown, sid: unknown) => { startedStreams.push(String(sid)); return undefined; },
  "Desk.TerminalInput": (_tok: unknown, sid: unknown, rawText: unknown) => {
   const streamID = String(sid);
   const text = String(rawText);
   inputRPCs.push({ method: "Desk.TerminalInput", streamID, text });
   // Mirrors Go Desk.TerminalInput(streamID != "") -> PaneInput.Send (pipelined + ordinary typing fallback).
   if (text === "partial-12k") {
    brokenPasteFence = true;
    hostDelivered.push("partial-8k");
    return undefined;
   }
   hostDelivered.push(text);
   return undefined;
  },
  "Desk.TerminalPressEnter": (_tok: unknown, sid: unknown) => {
   const streamID = String(sid);
   inputRPCs.push({ method: "Desk.TerminalPressEnter", streamID, text: "\r" });
   // Mirrors Go Desk.TerminalPressEnter(streamID) -> withFencedPaneWrite -> Flush().
   if (brokenPasteFence) {
    return Promise.reject(new Error("input delivery unconfirmed: EOF"));
   }
   hostDelivered.push("\r");
   return undefined;
  },
  "Desk.ChatPrompt": () => JSON.stringify({ delivery: "unconfirmed", note: "Waiting for Enter in terminal", needsEnter: true }),
 });

 await page.selectInteraction(target);
 await settle();
 // Open Terminal once so stream1 is mounted and ready, then switch back to Chat.
 doc.body.all().find(n => n.tagName === "button" && n.textContent === "Terminal")!.click();
 await settle();
 expect(startedStreams).toHaveLength(1);
 const stream1 = startedStreams[0]!;
 const term = mountedTerms[0]!;

 doc.body.all().find(n => n.tagName === "button" && n.textContent === "Chat")!.click();
 await settle();

 // Send prompt returning needsEnter so Press Enter is mounted.
 const composer = doc.body.all().find(n => n.tagName === "textarea" && n.className !== "xterm-helper-textarea")!;
 composer.value = "run deploy";
 composer.dispatchEvent(new Event("input"));
 composer.dispatchEvent(Object.assign(new Event("keydown"), { key: "Enter" }));
 await settle();
 const pressBtn = () => doc.body.all().find(n => n.tagName === "button" && n.className === "interaction-status-action");
 expect(pressBtn()).toBeDefined();

 // Pipeline a 12 KiB paste on stream1 whose chunk 2 drops (latching brokenPasteFence before UI InputError arrives).
 sendKeys(term, "partial-12k");
 await settle();
 expect(inputRPCs).toEqual([{ method: "Desk.TerminalInput", streamID: stream1, text: "partial-12k" }]);

 // Click Press Enter BEFORE any async InputError arrives -> MUST hit fenced Desk.TerminalPressEnter(stream1) and fail safe!
 pressBtn()!.click();
 await settle();

 expect(inputRPCs).toEqual([
  { method: "Desk.TerminalInput", streamID: stream1, text: "partial-12k" },
  { method: "Desk.TerminalPressEnter", streamID: stream1, text: "\r" },
 ]);
 expect(hostDelivered).toEqual(["partial-8k"]);
 expect(pressBtn()).toBeUndefined();
 expect(statusText()).toContain("input delivery unconfirmed: EOF");
});

// Post-merge #1007 P1 #1 (review local-review-review-router-18ef2f2dfe025976-1):
// On web owner links, a pending inline Press Enter MUST bind cancellation to the active terminal
// stream so Refresh / StopTerminal immediately aborts a held Enter ACK and lets post-Refresh typing
// reach the replacement stream immediately (never blocking for 30s until the held Enter ACK settles).
test("P1 #1007: pending Press Enter cancels on web-owner Refresh so replacement typing delivers before held Enter ACK", async () => {
 stored.set("chat.ompOpensIn", "chat");
 const received: string[] = [];
 const firstStreamReady = Promise.withResolvers<void>();
 const enterArrived = Promise.withResolvers<void>();
 const holdEnterAck = Promise.withResolvers<void>();
 const secondStreamStarted = Promise.withResolvers<void>();
 const replacementKeyArrived = Promise.withResolvers<void>();
 let streamCount = 0;
 let enterAckReleased = false;
 const agents = [{ pane_id: "p1", terminal_id: "t1", name: "herdr-app", agent: "omp" }];
 type Req = { id: string; method: string; params?: Record<string, unknown> };
 const reply = (session: HostSession, req: Req, body: object) => session.write(JSON.stringify({ id: req.id, ...body }) + "\n");

 const relay = startRelay({
  async serve(_conn, handshake) {
   const h = await handshake();
   const session = h.reply({
    ok: true, mode: "owner", grant_id: "g1", scope: "terminal",
    expires_unix: 1_800_000_000, account: { deadline_unix: Math.floor(Date.now() / 1000) + 660 },
    features: { owner: 2, multi_request: true },
   });
   for (;;) {
    const line = await session.readLine();
    if (line === null) return;
    const req = JSON.parse(line) as Req;
    void (async () => {
     if (req.method === "agent.list") {
      reply(session, req, { result: { type: "agent_list", agents } });
     } else if (req.method === "pane.stream") {
      streamCount++;
      reply(session, req, { result: { type: "stream_started" } });
      if (streamCount === 2) secondStreamStarted.resolve();
     } else if (req.method === "ping") {
      reply(session, req, { result: { type: "pong", version: "0.9.5", protocol_version: 1, capabilities: { agent_transcript: true } } });
     } else if (req.method === "pane.set_pty_size") {
      reply(session, req, { result: { type: "ok" } });
     } else if (req.method === "agent.transcript") {
      reply(session, req, { result: { type: "agent_transcript", after: "a1", session_id: "s1", entries: [] } });
     } else if (req.method === "agent.prompt") {
      reply(session, req, { error: { code: "agent_prompt_unsubmitted", message: "prompt written to input buffer; press Enter" } });
     } else if (req.method === "pane.send_text") {
      const text = String(req.params?.text ?? "");
      received.push(text);
      if (text === "\r") {
       enterArrived.resolve();
       await holdEnterAck.promise;
       reply(session, req, { result: { type: "ok" } });
       return;
      }
      reply(session, req, { result: { type: "ok" } });
      if (text === "fresh-key") replacementKeyArrived.resolve();
     } else {
      reply(session, req, { error: { code: "unknown_method", message: req.method } });
     }
    })();
   }
  },
 });

 const identities = new MemoryIdentityStore();
 await identities.add(await generateIdentity());
 const desk = createGuestDesk({ identities, grants: new MemoryGrantStore(), owner: new MemoryOwnerHint(), webSocket: url => new WebSocket(url) });
 const statements: StatementSource = { get: async () => ({ jws: "jws", expMs: Date.now() + 600_000 }), drop() {} };
 const machine: EnvelopeMachine = {
  hostItemID: "H1", label: "dev", relay: relay.url, hostID: relay.hostID,
  nodePub: toB64url(relay.hostPublic), grantID: "g1", scope: "terminal", expiresUnix: 1_800_000_000,
 };
 const listed = Promise.withResolvers<BoardUpdate>();
 const offBoard = webEvents.boardChanged.on(b => { if (b?.machineID === `owner:${relay.hostID}`) { offBoard(); listed.resolve(b); } });
 const session = new AbortController();
 try {
  await desk.connectOwner(machine, statements, "dev", session.signal);
  await listed.promise;

  fx.answers = baseAnswers({
   "Desk.State": () => desk.state(),
   "Desk.GuestChatAvailable": () => ({ available: true, ownerOrigin: true }),
   "Desk.OpenAgentView": (t: unknown, tok: unknown) => desk.openAgentView(t as AgentTarget, String(tok)),
   "Desk.CloseAgentView": (tok: unknown) => desk.closeAgentView(String(tok)),
   "Desk.StartTerminal": async (tok: unknown, sid: unknown) => { await desk.startTerminal(String(tok), String(sid)); firstStreamReady.resolve(); },
   "Desk.StopTerminal": (tok: unknown, sid: unknown) => desk.stopTerminal(String(tok), String(sid)),
   "Desk.TerminalSize": (tok: unknown, sid: unknown, c: unknown, r: unknown) => desk.terminalSize(String(tok), String(sid), Number(c), Number(r)),
   "Desk.TerminalInput": (tok: unknown, sid: unknown, text: unknown) => desk.terminalInput(String(tok), String(sid), String(text)),
   "Desk.TerminalPressEnter": (tok: unknown, sid: unknown) => (desk as { terminalPressEnter?: (t: string, s: string) => Promise<void> }).terminalPressEnter?.(String(tok), String(sid)),
   "Desk.ChatPrompt": (tok: unknown, text: unknown) => desk.chatPrompt(String(tok), String(text)),
   "Desk.ChatTranscript": () => JSON.stringify({ after: "a1", session_id: "s1", entries: [] }),
  });

  const ownerTarget = { machineID: `owner:${relay.hostID}`, session: "", paneID: "p1" } as unknown as AgentTarget;
  await page.selectInteraction(ownerTarget);
  await settle();

  // 1) Mount Terminal (stream 1), then switch to Chat.
  doc.body.all().find(n => n.tagName === "button" && n.textContent === "Terminal")!.click();
  // Only an open stream's Enter is cancelled by Refresh.
  await firstStreamReady.promise;
  await settle();
  expect(mountedTerms).toHaveLength(1);
  const term = mountedTerms[0]!;
  doc.body.all().find(n => n.tagName === "button" && n.textContent === "Chat")!.click();
  await settle();

  // 2) Send prompt returning needsEnter, then click Press Enter (host holds the Enter ACK).
  const composer = doc.body.all().find(n => n.tagName === "textarea" && n.className !== "xterm-helper-textarea")!;
  composer.value = "run task";
  composer.dispatchEvent(new Event("input"));
  composer.dispatchEvent(Object.assign(new Event("keydown"), { key: "Enter" }));
  let pressBtn: FakeElement | undefined;
  const pressDeadline = Date.now() + 2000;
  while (!pressBtn && Date.now() < pressDeadline) {
   pressBtn = doc.body.all().find(n => n.tagName === "button" && n.className === "interaction-status-action");
   if (!pressBtn) await new Promise(r => setTimeout(r, 5));
  }
  expect(pressBtn).toBeDefined();
  pressBtn!.click();
  await enterArrived.promise;
  expect(received).toEqual(["\r"]);

  // 3) Switch to Terminal, click Refresh (StopTerminal cancels stream 1), and wait for stream 2.
  doc.body.all().find(n => n.tagName === "button" && n.textContent === "Terminal")!.click();
  await settle();
  expect(page.refreshInteraction()).toBe(true);
  await secondStreamStarted.promise;
  await settle();

  // 4) Type on stream 2 while the old Enter ACK is STILL HELD — MUST reach host before ACK releases!
  sendKeys(term, "fresh-key");
  const arrivedBeforeAck = await Promise.race([
   replacementKeyArrived.promise.then(() => !enterAckReleased),
   new Promise<boolean>(resolve => setTimeout(() => resolve(false), 400)),
  ]);
  expect(arrivedBeforeAck).toBe(true);
  expect(received).toEqual(["\r", "fresh-key"]);
 } finally {
  enterAckReleased = true;
  holdEnterAck.resolve();
  page.closeInteraction();
  session.abort();
  relay.stop();
 }
});

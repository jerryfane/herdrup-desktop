import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import type { AgentTarget } from "../src/mygo";
import type * as Interaction from "../src/interaction";
import { createTerminalPageFixture, type Answer } from "./terminalPageFixture";
import type { FakeElement } from "./fakeDom";

const fx = createTerminalPageFixture();
const { doc, stored, calls, mountedTerms, emit, settle } = fx;
let page: typeof Interaction;

const target = { machineID: "m-ord-hist", session: "", paneID: "p-ord-hist" } as unknown as AgentTarget;
const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");

function findByAriaLabel(root: FakeElement, label: string): FakeElement | null {
 if (root.getAttribute("aria-label") === label) return root;
 for (const child of root.children) {
  const hit = findByAriaLabel(child, label);
  if (hit) return hit;
 }
 return null;
}

function baseAnswers(extra: Record<string, Answer> = {}): Record<string, Answer> {
 return {
  "Desk.OpenAgentView": (_target: unknown, token: unknown) => ({
   token,
   paneID: target.paneID,
   name: "worker",
   harness: "omp",
   heading: "worker",
   group: "idle",
   status: "idle",
   guest: false,
   guestGram: false,
   plainTerminal: false,
   askForm: false,
   chatUnsupported: true,
   shareUnsupported: true,
   topicSessions: [],
  }),
  "Desk.TopicsAvailable": () => false,
  "Desk.PaneMuted": () => false,
  "Desk.SavedPrompts": () => [],
  "Desk.StartTerminal": () => undefined,
  "Desk.StopTerminal": () => undefined,
  "Desk.TerminalSize": () => undefined,
  "Desk.TerminalInput": () => undefined,
  "Desk.TerminalHistory": () => ({ unavailable: "unsupported" }),
  ...extra,
 };
}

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

test("ordinary herdr polled terminal loads on-demand history from data cursor and Jump to top scrolls local history", async () => {
 stored.set("chat.defaultMode", "terminal");
 const historyCalls: string[] = [];
 fx.answers = baseAnswers({
  "Desk.TerminalHistory": (_token: unknown, cursor: unknown) => {
   historyCalls.push(String(cursor));
   return {
    page: {
     pane_id: target.paneID,
     history_b64: b64(historyCalls.length === 1
      ? "OLD_1\r\nOLD_2\r\nOLD_3\r\nOLD_4\x1b[0m\r\n"
      : "OLD_4\r\nLIVE_4\r\nLIVE_5\r\nLIVE_6\x1b[0m\r\n"),
     cursor: null,
     rows: 4,
    },
   };
  },
 });

 await page.selectInteraction(target);
 await settle();
 expect(mountedTerms).toHaveLength(1);
 const term = mountedTerms[0]!.instance;
 // A history splice signals completion with an xterm write. setImmediate
 // alone does not guarantee that the asynchronous parser has drained.
 const waitForRow = (row: number, expected: string) => new Promise<void>(resolve => {
  const listener = term.onWriteParsed(() => {
   if (term.buffer.active.getLine(row)?.translateToString(true) === expected) {
    listener.dispose();
    resolve();
   }
  });
 });
 const startCall = calls.find(c => c.method === "Desk.StartTerminal")!;
 const [token, streamID] = startCall.args as [string, string];

 // Initial open with 0 scrollback (baseY == 0, no cursor).
 emit("terminal:changed", {
  token,
  streamID,
  hostGrid: true,
  frame: { stream: "pane.bytes", frame: "reset", epoch: 1, seq: 1, cols: 40, rows: 3, data_b64: b64("LIVE_1\r\nLIVE_2\r\nLIVE_3") },
 });
 await settle();
 expect(term.buffer.active.baseY).toBe(0);

 // Later poll redraw advertises ordinary:recent cursor when scrollback appears.
 emit("terminal:changed", {
  token,
  streamID,
  frame: {
   stream: "pane.bytes",
   frame: "data",
   epoch: 1,
   seq: 2,
   data_b64: b64("\x1b[?25l\x1b[H\x1b[2KLIVE_4\r\n\x1b[2KLIVE_5\r\n\x1b[2KLIVE_6\x1b[J\x1b[?25h"),
   history_cursor: "ordinary:recent",
  },
 });
 await settle();

 // Clicking toolbar Jump to top loads history on demand and scrolls to the top without sending Ctrl+Home.
 const topBtn = findByAriaLabel(doc.body, "Jump to top");
 expect(topBtn).not.toBeNull();
 const firstHistory = waitForRow(0, "OLD_1");
 topBtn!.click();
 await firstHistory;

 expect(historyCalls).toEqual(["ordinary:recent"]);
 expect(term.buffer.active.baseY).toBe(4);
 expect(term.buffer.active.viewportY).toBe(0);
 expect(term.buffer.active.getLine(0)?.translateToString(true)).toBe("OLD_1");
 expect(calls.filter(c => c.method === "Desk.TerminalInput")).toHaveLength(0);

 // Subsequent polled redraw updates the live screen in place without wiping scrollback or jumping viewportY.
 const live = waitForRow(4, "LIVE_7");
 emit("terminal:changed", {
  token,
  streamID,
  frame: {
   stream: "pane.bytes",
   frame: "data",
   epoch: 1,
   seq: 3,
   history_cursor: "ordinary:recent",
   data_b64: b64("\x1b[?25l\x1b[H\x1b[2KLIVE_7\r\n\x1b[2KLIVE_8\r\n\x1b[2KLIVE_9\x1b[J\x1b[?25h"),
  },
 });
 await live;
 expect(term.buffer.active.baseY).toBe(4);
 expect(term.buffer.active.viewportY).toBe(0);
 expect(term.buffer.active.getLine(0)?.translateToString(true)).toBe("OLD_1");
 expect(term.buffer.active.getLine(4)?.translateToString(true)).toBe("LIVE_7");
 expect(historyCalls).toHaveLength(1);
 const refreshed = waitForRow(0, "OLD_4");
 topBtn!.click();
 await refreshed;
 expect(historyCalls).toHaveLength(2);
 expect(term.buffer.active.viewportY).toBe(0);
 expect(term.buffer.active.baseY).toBe(4);
 expect(Array.from({ length: 7 }, (_, i) => term.buffer.active.getLine(i)?.translateToString(true)))
  .toEqual(["OLD_4", "LIVE_4", "LIVE_5", "LIVE_6", "LIVE_7", "LIVE_8", "LIVE_9"]);
});

test("short polled screen starts on row one and cached history never takes the editor's Home key", async () => {
 stored.set("chat.defaultMode", "terminal");
 fx.answers = baseAnswers();
 await page.selectInteraction(target);
 await settle();
 const [token, streamID] = calls.find(c => c.method === "Desk.StartTerminal")!.args as [string, string];
 const term = mountedTerms[0]!.instance;
 const drain = () => new Promise<void>(resolve => term.write("", resolve));
 emit("terminal:changed", {
  token, streamID, hostGrid: true,
  frame: { stream: "pane.bytes", frame: "reset", epoch: 1, seq: 1, cols: 40, rows: 40,
   history_b64: b64("old\r\n".repeat(998)), data_b64: b64("marker\r\n$ ") },
 });
 await drain();
 const screen = term.buffer.active;
 expect(screen.baseY).toBe(998);
 expect(screen.getLine(screen.baseY)?.translateToString(true)).toBe("marker");
 expect(screen.getLine(screen.baseY + 2)?.translateToString(true)).toBe("");
 const top = findByAriaLabel(doc.body, "Jump to top")!;
 top.click();
 expect(screen.viewportY).toBe(0);
 emit("terminal:changed", {
  token, streamID,
  frame: { stream: "pane.bytes", frame: "data", epoch: 1, seq: 2, data_b64: b64("\x1b[Hnano\x1b[J") },
 });
 await drain();
 top.click();
 await settle();
 expect(calls.filter(c => c.method === "Desk.TerminalInput").map(c => c.args[2])).toEqual(["\x1b[1;5H"]);
 expect(screen.viewportY).toBe(screen.baseY);
 expect(screen.getLine(screen.baseY)?.translateToString(true)).toBe("nano");
});

test("a late history response cannot consume the next snapshot's offer", async () => {
 stored.set("chat.defaultMode", "terminal");
 const late = Promise.withResolvers<unknown>();
 const requests: string[] = [];
 fx.answers = baseAnswers({
  "Desk.TerminalHistory": (_token, cursor) => {
   requests.push(String(cursor));
   return requests.length === 1 ? late.promise : { unavailable: "No earlier output" };
  },
 });
 await page.selectInteraction(target);
 await settle();
 const [token, streamID] = calls.find(c => c.method === "Desk.StartTerminal")!.args as [string, string];
 const offer = (seq: number) => emit("terminal:changed", {
  token, streamID, hostGrid: true,
  frame: { stream: "pane.bytes", frame: seq === 1 ? "reset" : "data", epoch: 1, seq, cols: 40, rows: 3,
   history_cursor: "ordinary:recent", data_b64: b64(`\x1b[Hlive ${seq}`) },
 });
 offer(1);
 await settle();
 const top = findByAriaLabel(doc.body, "Jump to top")!;
 top.click();
 await settle();
 offer(2);
 late.resolve({ unavailable: "old offer expired" });
 await settle();
 top.click();
 await settle();
 expect(requests).toEqual(["ordinary:recent", "ordinary:recent"]);
});

test("Jump to top preserves Ctrl+Home app key when no local scrollback exists or in alternate screen", async () => {
 stored.set("chat.defaultMode", "terminal");
 fx.answers = baseAnswers();

 await page.selectInteraction(target);
 await settle();
 const startCall = calls.find(c => c.method === "Desk.StartTerminal")!;
 const [token, streamID] = startCall.args as [string, string];

 // Ordinary herdr alternate-screen app (e.g. nano): baseY == 0 and no historyCursor -> sends Ctrl+Home.
 emit("terminal:changed", {
  token,
  streamID,
  hostGrid: true,
  frame: { stream: "pane.bytes", frame: "reset", epoch: 1, seq: 1, cols: 40, rows: 3, data_b64: b64("NANO_1\r\nNANO_2\r\nNANO_3") },
 });
 await settle();

 const topBtn = findByAriaLabel(doc.body, "Jump to top")!;
 topBtn.click();
 await settle();

 let sent = calls.filter(c => c.method === "Desk.TerminalInput").map(c => c.args[2]);
 expect(sent).toEqual(["\x1b[1;5H"]);

 // Streaming terminal in alternate screen with normal-buffer scrollback still sends Ctrl+Home.
 emit("terminal:changed", {
  token,
  streamID,
  hostGrid: false,
  frame: { stream: "pane.bytes", frame: "reset", epoch: 2, seq: 1, cols: 40, rows: 3, history_b64: b64("H1\r\nH2\r\n"), data_b64: b64("LIVE\r\n\x1b[?1049h\x1b[HALT") },
 });
 await settle();
 topBtn.click();
 await settle();
 sent = calls.filter(c => c.method === "Desk.TerminalInput").map(c => c.args[2]);
 expect(sent).toEqual(["\x1b[1;5H", "\x1b[1;5H"]);
});

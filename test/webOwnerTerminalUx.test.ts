// Regression tests for Web Owner P1 terminal UX fixes:
// - stream_stalled and stream_failed emit reconnect=true in src/web/desk.ts
// - desk.terminalInput coalesces concurrent writes and never permanently bricks terminal.failed
// - GuestTransport keeps a dedicated typing idle session so background polls cannot steal it
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { createGuestDesk } from "../src/web/desk";
import { events } from "../src/web/events";
import { generateIdentity, MemoryIdentityStore, staticKey } from "../src/webguest/identity";
import { toB64url } from "../src/webguest/b64url";
import { type Access, guestLink, GuestTransport } from "../src/webguest/transport";
import type { EnvelopeMachine } from "../src/webguest/approve";
import type { StatementSource } from "../src/webguest/accountStatement";
import { MemoryGrantStore, MemoryOwnerHint } from "../src/web/storage";
import type { BoardUpdate, TerminalEvent } from "../src/mygo";
import { CONNECTS_LIMIT_MS, guestGate, startRelay, type GateAnswer, type HostSession, type TestRelay } from "./webguestResponder";

setDefaultTimeout(CONNECTS_LIMIT_MS);

const relays: TestRelay[] = [];
const transports: GuestTransport[] = [];
afterEach(() => {
 for (const t of transports) t.close();
 for (const r of relays) r.stop();
 relays.length = 0;
 transports.length = 0;
});

const statements: StatementSource = { get: async () => ({ jws: "jws", expMs: Date.now() + 600_000 }), drop() {} };
const agents = [{ pane_id: "p1", terminal_id: "t1", name: "herdr-app", agent: "claude" }];
type Request = { id: string; method: string; params?: Record<string, unknown> };
const answer = (session: HostSession, req: Request, body: object) => session.write(JSON.stringify({ id: req.id, ...body }) + "\n");

function ownerHost(script: {
 stream?: (session: HostSession, req: Request) => void;
 other?: (session: HostSession, req: Request) => void | Promise<void>;
}): TestRelay {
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
    const req = JSON.parse(line) as Request;
    if (req.method === "pane.stream") script.stream?.(session, req);
    else if (req.method === "agent.list") answer(session, req, { result: { type: "agent_list", agents } });
    else if (script.other) await script.other(session, req);
    else answer(session, req, { error: { code: "owner_forbidden", message: "no" } });
   }
  },
 });
 relays.push(relay);
 return relay;
}

const machineOn = (relay: TestRelay): EnvelopeMachine => ({
 hostItemID: "H1", label: "dev2306", relay: relay.url, hostID: relay.hostID,
 nodePub: toB64url(relay.hostPublic), grantID: "g1", scope: "terminal", expiresUnix: 1_800_000_000,
});

async function openOwnerP1(relay: TestRelay) {
 const identities = new MemoryIdentityStore();
 await identities.add(await generateIdentity());
 const desk = createGuestDesk({ identities, grants: new MemoryGrantStore(), owner: new MemoryOwnerHint(), webSocket: url => new WebSocket(url) });
 const listed = Promise.withResolvers<BoardUpdate>();
 const off = events.boardChanged.on(b => { if (b?.machineID === `owner:${relay.hostID}`) { off(); listed.resolve(b); } });
 const session = new AbortController();
 await desk.connectOwner(machineOn(relay), statements, "dev", session.signal);
 await listed.promise;
 await desk.openAgentView({ machineID: `owner:${relay.hostID}`, session: "", paneID: "p1" }, "view-1");
 return { desk, session };
}

test("web owner sets reconnect=true on stream_stalled and stream_failed pane.stream ends", async () => {
 for (const code of ["stream_stalled", "stream_failed"] as const) {
  const relay = ownerHost({
   stream(session, req) {
    answer(session, req, { result: { type: "stream_started" } });
    session.write(JSON.stringify({ error: { code, message: "reader fell behind" } }) + "\n");
   },
  });
  const { desk, session } = await openOwnerP1(relay);
  try {
   const ended = Promise.withResolvers<TerminalEvent>();
   const off = events.terminalChanged.on(ev => {
    if (ev.streamID === `s-${code}` && ev.error) { off(); ended.resolve(ev); }
   });
   await desk.startTerminal("view-1", `s-${code}`);
   const ev = await ended.promise;
   expect(ev.error).toContain(code);
   expect(ev.reconnect).toBe(true);
  } finally {
   session.abort();
  }
 }
});

test("web owner desk.terminalInput coalesces concurrent pending writes and recovers after transient errors", async () => {
 const received: string[] = [];
 let holdFirst = Promise.withResolvers<void>();
 let firstArrived = Promise.withResolvers<void>();
 let failNext = false;

 const relay = ownerHost({
  stream(session, req) {
   answer(session, req, { result: { type: "stream_started" } });
  },
  async other(session, req) {
   if (req.method === "pane.send_text") {
    const text = String(req.params?.text ?? "");
    if (failNext) {
     failNext = false;
     answer(session, req, { error: { code: "rate_limited", message: "try again" } });
     return;
    }
    received.push(text);
    if (received.length === 1) {
     firstArrived.resolve();
     await holdFirst.promise;
    }
    answer(session, req, { result: { type: "ok" } });
    return;
   }
   answer(session, req, { error: { code: "unknown_method", message: req.method } });
  },
 });

 const { desk, session } = await openOwnerP1(relay);
 try {
  await desk.startTerminal("view-1", "s1");

  // Send "a" (starts immediately and blocks on server), then queue "b", "c", "d" while "a" is in flight.
  const p1 = desk.terminalInput("view-1", "s1", "a");
  await firstArrived.promise;
  const p2 = desk.terminalInput("view-1", "s1", "b");
  const p3 = desk.terminalInput("view-1", "s1", "c");
  const p4 = desk.terminalInput("view-1", "s1", "d");
  holdFirst.resolve();
  await Promise.all([p1, p2, p3, p4]);
  // "b", "c", "d" must have coalesced into a SINGLE pane.send_text RPC!
  expect(received).toEqual(["a", "bcd"]);

  // A transient error must NOT permanently brick terminal.failed for subsequent keystrokes!
  failNext = true;
  await expect(desk.terminalInput("view-1", "s1", "x")).rejects.toThrow("input delivery uncertain; not resent");
  await desk.terminalInput("view-1", "s1", "y");
  expect(received).toEqual(["a", "bcd", "y"]);
 } finally {
  session.abort();
 }
});

test("GuestTransport keeps a dedicated typing session so background polls cannot steal it or trigger 429 during typing", async () => {
 let refuseNewConnects = false;
 let holdList: Promise<void> | null = null;
 let listArrived: (() => void) | null = null;
 const typed: string[] = [];

 const gate = guestGate({
  multiRequest: true,
  async answer(method, params): Promise<GateAnswer> {
   if (method === "agent.list") {
    if (holdList !== null) { listArrived?.(); await holdList; }
    return { result: { type: "agent_list", agents: [{ terminal_id: "t1", name: "worker" }] } };
   }
   if (method === "pane.send_text") {
    typed.push(String(params.text ?? ""));
    return { result: { type: "ok" } };
   }
   return { error: { code: "unknown_method" } };
  },
 });
 const relay = startRelay({
  admit: () => refuseNewConnects ? new Response('{"error":"rate_limited"}', { status: 429, headers: { "X-Herdr-Guest-Error": "rate_limited" } }) : undefined,
  serve: gate.serve,
 });
 relays.push(relay);

 const access: Access = {
  guestID: "grant-1", guestName: "visitor", machineLabel: "Machine", ownerName: "Owner",
  agentName: "worker", agentTarget: "t1",
  endpoint: { relay: relay.url, hostID: relay.hostID, hostPublicKey: relay.hostPublic },
  acceptedAt: new Date(),
 };
 const transport = new GuestTransport(guestLink(access), staticKey(await generateIdentity()));
 transports.push(transport);

 // Establish both the typing session (via pane.send_text) and the poll session (via agent.list).
 await transport.call("pane.send_text", { pane_id: "p1", text: "a" });
 await transport.call("agent.list");
 const connectsAfterWarmup = relay.connects;

 // Hold a slow background agent.list poll AND turn on relay 429 for any new connects:
 // typing must still succeed immediately on its dedicated warm session with ZERO new connects!
 const held = Promise.withResolvers<void>();
 const arrived = Promise.withResolvers<void>();
 holdList = held.promise;
 listArrived = arrived.resolve;
 const bgPoll = transport.call("agent.list");
 await arrived.promise;

 refuseNewConnects = true;
 await transport.call("pane.send_text", { pane_id: "p1", text: "b" });
 await transport.call("pane.send_text", { pane_id: "p1", text: "c" });
 expect(relay.connects).toBe(connectsAfterWarmup);
 expect(typed).toEqual(["a", "b", "c"]);

 held.resolve();
 await bgPoll;
});

// F3 (web): two 150 KiB pastes queued behind an in-flight write are kept as separate <=256 KiB batches in order.
test("F3: web owner desk.terminalInput bounds coalesced batches at 256 KiB UTF-8 and preserves paste order", async () => {
 const received: string[] = [];
 const holdFirst = Promise.withResolvers<void>();
 const firstArrived = Promise.withResolvers<void>();

 const relay = ownerHost({
  stream(session, req) {
   answer(session, req, { result: { type: "stream_started" } });
  },
  async other(session, req) {
   if (req.method === "pane.send_text") {
    const text = String(req.params?.text ?? "");
    received.push(text);
    if (received.length === 1) {
     firstArrived.resolve();
     await holdFirst.promise;
    }
    answer(session, req, { result: { type: "ok" } });
    return;
   }
   answer(session, req, { error: { code: "unknown_method", message: req.method } });
  },
 });

 const { desk, session } = await openOwnerP1(relay);
 try {
  await desk.startTerminal("view-1", "s1");

  const paste1 = "A".repeat(150 * 1024);
  const paste2 = "B".repeat(150 * 1024);
  const p0 = desk.terminalInput("view-1", "s1", "a");
  await firstArrived.promise;

  let paste1ResolvedBeforeAnyB = false;
  const p1 = desk.terminalInput("view-1", "s1", paste1).then(() => {
   paste1ResolvedBeforeAnyB = !received.some(chunk => chunk.includes("B"));
  });
  const p2 = desk.terminalInput("view-1", "s1", paste2);

  holdFirst.resolve();
  await Promise.all([p0, p1, p2]);

  // No single pane.send_text piece may straddle paste1 ("A") and paste2 ("B") from a merged >256 KiB batch.
  const straddling = received.filter(chunk => chunk.includes("A") && chunk.includes("B"));
  expect(straddling).toHaveLength(0);
  expect(paste1ResolvedBeforeAnyB).toBe(true);
  expect(received.join("")).toBe("a" + paste1 + paste2);
 } finally {
  session.abort();
 }
});

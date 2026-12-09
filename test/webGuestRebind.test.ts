// Returning guest Noise handshakes carry the host's current agent target (and name) when herdr
// auto-rebinds a recreated pane: Web transport, grant store, Desk live listing, and Guest Gram hub
// must all update before agent.list matching runs, reject malformed targets safely, and never
// resurrect a forgotten share.
import { afterEach, expect, test } from "bun:test";
import { generateIdentity, staticKey } from "../src/webguest/identity";
import { guestLink, GuestTransport, type Access } from "../src/webguest/transport";
import { createGuestDesk } from "../src/web/desk";
import { events } from "../src/web/events";
import { guestGramDesk, setGuestGramSource } from "../src/web/gram";
import { setLink } from "../src/web/link";
import { MemoryGrantStore, MemoryOwnerHint } from "../src/web/storage";
import type { BoardUpdate, ConnState } from "../src/mygo";
import { CONNECTS_LIMIT_MS, startRelay, type HostSession, type TestRelay } from "./webguestResponder";

interface Request { id: string; method: string; params: Record<string, unknown> }
const answer = (session: HostSession, req: Request, body: Record<string, unknown>) =>
 session.write(JSON.stringify({ id: req.id, ...body }) + "\n");

const relays: TestRelay[] = [];
afterEach(async () => {
 setGuestGramSource(null);
 await guestGramDesk.guestGramSetVisible?.(false);
 setLink(null);
 for (const r of relays.splice(0)) r.stop();
});

test("returning guest hello updates agentTarget + agentName, persists to store, and Desk matches rebound agent", async () => {
 let target: string | undefined = "term_6622473518ae4.b";
 let name: string | undefined = "Worker v2";
 let listedPane = "pane_new";
 let listedTarget = "term_6622473518ae4.b";
 const relay = startRelay({
  async serve(_conn, handshake) {
   const agent = target === undefined ? undefined : { name: name ?? "", target };
   const session = (await handshake()).reply({
    ok: true,
    guest_id: "grant-1",
    machine_label: "Machine",
    ...(agent === undefined ? {} : { agent }),
    features: { gram: true, multi_request: false },
   });
   const line = await session.readLine();
   if (line === null) return;
   const req = JSON.parse(line) as Request;
   if (req.method === "agent.list") {
    answer(session, req, {
     result: {
      type: "agent_list",
      agents: [{ pane_id: listedPane, terminal_id: listedTarget, name: name || "Worker", agent: "claude", guest_running: true }],
     },
    });
   } else if (req.method === "gram.list") {
    answer(session, req, { result: { messages: [], has_more: false } });
   } else {
    answer(session, req, { result: { type: "ok" } });
   }
  },
 });
 relays.push(relay);

 const identities = {
  record: undefined as { privateKey: Uint8Array; publicKey: Uint8Array } | undefined,
  async get() { return this.record; },
  async put(v: { privateKey: Uint8Array; publicKey: Uint8Array }) { this.record = v; },
 };
 await identities.put(await generateIdentity());
 const grants = new MemoryGrantStore();
 await grants.put({
  guestID: "grant-1",
  guestName: "visitor",
  machineLabel: "Machine",
  ownerName: "Owner",
  agentName: "Worker",
  agentTarget: "term_660b000bf6726.9",
  endpoint: { relay: relay.url, hostID: relay.hostID, hostPublicKey: relay.hostPublic },
  acceptedAt: new Date(1000),
 });

 const desk = createGuestDesk({ identities, grants, owner: new MemoryOwnerHint(), webSocket: url => new WebSocket(url) });
 const id = `${relay.hostID}/grant-1`;
 const nextBoard = () => {
  const got = Promise.withResolvers<BoardUpdate>();
  const off = events.boardChanged.on(b => {
   if (b?.machineID === `guest:${id}`) { off(); got.resolve(b); }
  });
  return got.promise;
 };

 try {
  let listed = nextBoard();
  await desk.connectGuest(id);
  const board = await listed;

  const state: ConnState = await desk.state();
  expect(state.phase).toBe("connected");
  expect(state.guest?.availability).toBeUndefined();
  expect(state.guest?.access.agentTarget).toBe("term_6622473518ae4.b");
  expect(state.guest?.access.agentName).toBe("Worker v2");
  expect(board.board.sections.flatMap(s => s.rows).map(r => r.id)).toEqual(["pane_new"]);

  const saved = await grants.get(id);
  expect(saved?.agentTarget).toBe("term_6622473518ae4.b");
  expect(saved?.agentName).toBe("Worker v2");

  // Reconnect with empty / malformed agent target must NOT clobber the valid target or name.
  target = "   ";
  name = "Bad\x00Name";
  listed = nextBoard();
  await desk.connectGuest(id);
  await listed;
  expect((await grants.get(id))?.agentTarget).toBe("term_6622473518ae4.b");
  expect((await grants.get(id))?.agentName).toBe("Worker v2");
  expect((await desk.state()).guest?.access.agentTarget).toBe("term_6622473518ae4.b");
  expect((await desk.state()).guest?.availability).toBeUndefined();

  // Reconnect with another rebound target while keeping empty name preserves existing name.
  target = "term_third";
  name = "";
  listedPane = "pane_third";
  listedTarget = "term_third";
  listed = nextBoard();
  await desk.connectGuest(id);
  const board3 = await listed;
  expect((await grants.get(id))?.agentTarget).toBe("term_third");
  expect((await grants.get(id))?.agentName).toBe("Worker v2");
  expect((await desk.state()).guest?.access.agentTarget).toBe("term_third");
  expect(board3.board.sections.flatMap(s => s.rows).map(r => r.id)).toEqual(["pane_third"]);
 } finally {
  await desk.forgetGuestConnection(id);
 }
}, CONNECTS_LIMIT_MS);

test("guestLink rebound callback hears valid targets and ignores malformed targets or invalid names", async () => {
 const cases: ({ name: string; target: string } | undefined)[] = [
  { name: "docs", target: "term_1" },
  { name: "docs-v2", target: "term_2" },
  { name: "", target: "term_3" },
  { name: "bad\x00name", target: "term_4" },
  { name: "ignored", target: "" },
  { name: "ignored", target: "   " },
  { name: "ignored", target: " term_pad " },
  { name: "ignored", target: "term\nbad" },
  undefined,
  { name: "final", target: "term_5" },
 ];
 let idx = 0;
 const relay = startRelay({
  async serve(_conn, handshake) {
   const agent = cases[idx++];
   const session = (await handshake()).reply({
    ok: true,
    guest_id: "grant-1",
    ...(agent === undefined ? {} : { agent }),
    features: { multi_request: false },
   });
   const line = await session.readLine();
   if (line === null) return;
   answer(session, JSON.parse(line) as Request, { result: { type: "ok" } });
  },
 });
 relays.push(relay);

 const key = staticKey(await generateIdentity());
 const access: Access = {
  guestID: "grant-1",
  guestName: "visitor",
  machineLabel: "Machine",
  ownerName: "Owner",
  agentName: "docs",
  agentTarget: "term_old",
  endpoint: { relay: relay.url, hostID: relay.hostID, hostPublicKey: relay.hostPublic },
  acceptedAt: new Date(1000),
 };
 const heard: [string, string][] = [];
 const transport = new GuestTransport(guestLink(access, undefined, undefined, (t, n) => heard.push([t, n])), key);
 try {
  for (let i = 0; i < cases.length; i++) {
   await transport.call("ping");
  }
 } finally {
  transport.close();
 }
 expect(heard).toEqual([
  ["term_1", "docs"],
  ["term_2", "docs-v2"],
  ["term_3", ""],
  ["term_4", ""],
  ["term_5", "final"],
 ]);
}, CONNECTS_LIMIT_MS);

test("multi-grant Web Guest Gram hub updates active and sibling grant terminals/names on rebind and never resurrects forgotten grants", async () => {
 const startAgentRelay = (guestID: string, getAgent: () => { target: string; pane: string; name: string }) => {
  const r = startRelay({
   async serve(_conn, handshake) {
    const a = getAgent();
    const session = (await handshake()).reply({
     ok: true,
     guest_id: guestID,
     machine_label: "Studio",
     agent: { name: a.name, target: a.target },
     features: { gram: true, multi_request: false },
    });
    const line = await session.readLine();
    if (line === null) return;
    const req = JSON.parse(line) as Request;
    if (req.method === "agent.list") {
     answer(session, req, { result: { type: "agent_list", agents: [{ pane_id: a.pane, terminal_id: a.target, name: a.name, agent: "claude", guest_running: true }] } });
    } else if (req.method === "gram.list") {
     answer(session, req, { result: { messages: [], has_more: false } });
    } else {
     answer(session, req, { result: { type: "ok" } });
    }
   },
  });
  relays.push(r);
  return r;
 };

 const agentA = { target: "term_a_new", pane: "pane_a", name: "alpha-v2" };
 const agentB = { target: "term_b_new", pane: "pane_b", name: "beta-v2" };
 const relayA = startAgentRelay("g-a", () => agentA);
 const relayB = startAgentRelay("g-b", () => agentB);

 const identities = {
  record: undefined as { privateKey: Uint8Array; publicKey: Uint8Array } | undefined,
  async get() { return this.record; },
  async put(v: { privateKey: Uint8Array; publicKey: Uint8Array }) { this.record = v; },
 };
 await identities.put(await generateIdentity());
 const grants = new MemoryGrantStore();
 await grants.put({
  guestID: "g-a", guestName: "visitor", machineLabel: "Studio", ownerName: "Jerry",
  agentName: "alpha", agentTarget: "term_a_old",
  endpoint: { relay: relayA.url, hostID: relayA.hostID, hostPublicKey: relayA.hostPublic },
  acceptedAt: new Date(1000),
 });
 await grants.put({
  guestID: "g-b", guestName: "visitor", machineLabel: "Studio", ownerName: "Jerry",
  agentName: "beta", agentTarget: "term_b_old",
  endpoint: { relay: relayB.url, hostID: relayB.hostID, hostPublicKey: relayB.hostPublic },
  acceptedAt: new Date(2000),
 });

 const desk = createGuestDesk({ identities, grants, owner: new MemoryOwnerHint(), webSocket: url => new WebSocket(url) });
 setGuestGramSource(desk.guestGramSource);
 const idA = `${relayA.hostID}/g-a`;
 const idB = `${relayB.hostID}/g-b`;

 try {
  await desk.connectGuest(idA);
  const deadline = Date.now() + 5000;
  let snap = await guestGramDesk.guestGramState!();
  while (Date.now() < deadline) {
   snap = await guestGramDesk.guestGramState!();
   const gA = snap.grants.find(g => g.grant.id === idA)?.grant;
   const gB = snap.grants.find(g => g.grant.id === idB)?.grant;
   if (gA?.terminal === "term_a_new" && gA?.agent === "alpha-v2" && gB?.terminal === "term_b_new" && gB?.agent === "beta-v2") break;
   await new Promise(r => setTimeout(r, 20));
  }
  const gA = snap.grants.find(g => g.grant.id === idA)?.grant;
  const gB = snap.grants.find(g => g.grant.id === idB)?.grant;
  expect(gA?.terminal).toBe("term_a_new");
  expect(gA?.agent).toBe("alpha-v2");
  expect(gB?.terminal).toBe("term_b_new");
  expect(gB?.agent).toBe("beta-v2");
  expect((await grants.get(idA))?.agentTarget).toBe("term_a_new");
  expect((await grants.get(idB))?.agentTarget).toBe("term_b_new");
  expect((await grants.get(idB))?.agentName).toBe("beta-v2");

  // Forgetting B and receiving a late rebind never resurrects B.
  await desk.forgetGuestConnection(idB);
  await grants.rebind(relayB.hostID, "g-b", "term_b_zombie", "zombie");
  expect(await grants.get(idB)).toBeUndefined();
 } finally {
  await desk.forgetGuestConnection(idA);
  await desk.forgetGuestConnection(idB);
 }
}, CONNECTS_LIMIT_MS);

// Finding 1 (P1): An in-flight agent.list generated for term_old must NOT publish a false
// "paused" state or clear the board if a concurrent session rebinds the grant to term_new before
// the old list arrives; conversely, an agent.list whose own session rebound to term_absent and
// returned [] MUST still publish "paused".
test("in-flight agent.list overtaken by concurrent rebind does not publish paused, while own-rebind empty list does", async () => {
 let target = "term_old";
 let pane = "pane_old";
 let name = "Worker Old";
 let emptyList = false;
 let holdNextList = false;
 const listHeld = Promise.withResolvers<void>();
 const releaseList = Promise.withResolvers<void>();

 const relay = startRelay({
  async serve(_conn, handshake) {
   const snap = { target, pane, name, emptyList };
   const session = (await handshake()).reply({
    ok: true,
    guest_id: "grant-1",
    machine_label: "Studio",
    agent: { name: snap.name, target: snap.target },
    features: { gram: true, multi_request: false },
   });
   const line = await session.readLine();
   if (line === null) return;
   const req = JSON.parse(line) as Request;
   if (req.method === "agent.list") {
    if (holdNextList) {
     holdNextList = false;
     listHeld.resolve();
     await releaseList.promise;
    }
    answer(session, req, {
     result: {
      type: "agent_list",
      agents: snap.emptyList ? [] : [{ pane_id: snap.pane, terminal_id: snap.target, name: snap.name, agent: "claude", guest_running: true }],
     },
    });
   } else if (req.method === "ping") {
    answer(session, req, { result: { type: "pong", capabilities: { agent_transcript: true } } });
   } else if (req.method === "gram.list") {
    answer(session, req, { result: { messages: [], has_more: false } });
   } else {
    answer(session, req, { result: { type: "ok" } });
   }
  },
 });
 relays.push(relay);

 const identities = {
  record: undefined as { privateKey: Uint8Array; publicKey: Uint8Array } | undefined,
  async get() { return this.record; },
  async put(v: { privateKey: Uint8Array; publicKey: Uint8Array }) { this.record = v; },
 };
 await identities.put(await generateIdentity());
 const grants = new MemoryGrantStore();
 await grants.put({
  guestID: "grant-1", guestName: "visitor", machineLabel: "Studio", ownerName: "Owner",
  agentName: "Worker Old", agentTarget: "term_old",
  endpoint: { relay: relay.url, hostID: relay.hostID, hostPublicKey: relay.hostPublic },
  acceptedAt: new Date(1000),
 });

 const desk = createGuestDesk({ identities, grants, owner: new MemoryOwnerHint(), webSocket: url => new WebSocket(url) });
 const id = `${relay.hostID}/grant-1`;
 const waitBoard = (pred: (b: BoardUpdate) => boolean) => {
  const got = Promise.withResolvers<BoardUpdate>();
  const off = events.boardChanged.on(b => {
   if (b?.machineID === `guest:${id}` && pred(b)) { off(); got.resolve(b); }
  });
  return got.promise;
 };

 try {
  const first = waitBoard(b => b.board.sections.flatMap(s => s.rows).some(r => r.id === "pane_old"));
  await desk.connectGuest(id);
  await first;

  const view = await desk.openAgentView({ machineID: `guest:${id}`, paneID: "pane_old", session: "" }, "tok-1");

  let sawPaused = false;
  let sawEmptyBoard = false;
  const offState = events.stateChanged.on(s => {
   if (s.phase === "connected" && s.guest?.availability === "paused") sawPaused = true;
  });
  const offBoard = events.boardChanged.on(b => {
   if (b?.machineID === `guest:${id}` && b.board.sections.flatMap(s => s.rows).length === 0) sawEmptyBoard = true;
  });

  try {
   // Kick a new status poll via chatAnswer and hold its agent.list response (carrying term_old).
   holdNextList = true;
   await desk.chatAnswer(view.token, "ask-1", "yes");
   await listHeld.promise;

   // Rebind host to term_new while the old agent.list is in flight, and let a concurrent ping learn it.
   target = "term_new";
   pane = "pane_new";
   name = "Worker New";
   await desk.guestChatAvailable(view.token);
   expect((await desk.state()).guest?.access.agentTarget).toBe("term_new");

   // Release the stale agent.list (carrying term_old); Desk must discard it and converge to pane_new.
   const converged = waitBoard(b => b.board.sections.flatMap(s => s.rows).some(r => r.id === "pane_new"));
   releaseList.resolve();
   await converged;

   expect(sawPaused).toBe(false);
   expect(sawEmptyBoard).toBe(false);
   expect((await desk.state()).guest?.availability).toBeUndefined();
  } finally {
   offState();
   offBoard();
  }

  // Positive check: when agent.list itself opens a session that rebounds to term_absent and returns [],
  // Desk MUST publish availability: "paused" and an empty board.
  target = "term_absent";
  pane = "pane_absent";
  name = "Worker Absent";
  emptyList = true;
  const pausedBoard = waitBoard(b => b.board.sections.flatMap(s => s.rows).length === 0);
  await desk.chatAnswer(view.token, "ask-2", "yes");
  await pausedBoard;
  expect((await desk.state()).guest?.availability).toBe("paused");
  expect((await desk.state()).guest?.access.agentTarget).toBe("term_absent");
 } finally {
  await desk.forgetGuestConnection(id);
 }
}, CONNECTS_LIMIT_MS);

// Finding 2 (P1): A delayed older hello reply arriving after a newer hello rebound the grant must
// never revert saved storage or live state (tested on both standalone GuestTransport and Desk).
test("delayed older hello does not overwrite newer rebind in standalone transport, Desk live state, or store", async () => {
 let target = "term_old";
 let name = "Worker Old";
 let holdNextHello = false;
 const helloHeld = Promise.withResolvers<void>();
 const releaseHello = Promise.withResolvers<void>();

 const relay = startRelay({
  async serve(_conn, handshake) {
   const h = await handshake();
   const snap = { target, name };
   if (holdNextHello) {
    holdNextHello = false;
    helloHeld.resolve();
    await releaseHello.promise;
   }
   const session = h.reply({
    ok: true,
    guest_id: "grant-1",
    machine_label: "Studio",
    agent: { name: snap.name, target: snap.target },
    features: { gram: true, multi_request: false },
   });
   const line = await session.readLine();
   if (line === null) return;
   const req = JSON.parse(line) as Request;
   if (req.method === "agent.list") {
    answer(session, req, { result: { type: "agent_list", agents: [{ pane_id: "p1", terminal_id: snap.target, name: snap.name, agent: "claude", guest_running: true }] } });
   } else if (req.method === "ping") {
    answer(session, req, { result: { type: "pong", capabilities: { agent_transcript: true } } });
   } else {
    answer(session, req, { result: { type: "ok" } });
   }
  },
 });
 relays.push(relay);

 // Part A: Standalone GuestTransport
 const key = staticKey(await generateIdentity());
 const access: Access = {
  guestID: "grant-1", guestName: "visitor", machineLabel: "Studio", ownerName: "Owner",
  agentName: "Worker Old", agentTarget: "term_old",
  endpoint: { relay: relay.url, hostID: relay.hostID, hostPublicKey: relay.hostPublic },
  acceptedAt: new Date(1000),
 };
 const heard: [string, string][] = [];
 const transport = new GuestTransport(guestLink(access, undefined, undefined, (t, n) => heard.push([t, n])), key);
 try {
  holdNextHello = true;
  const oldCall = transport.call("ping");
  await helloHeld.promise;

  target = "term_new";
  name = "Worker New";
  await transport.call("ping");
  expect(heard).toEqual([["term_new", "Worker New"]]);

  releaseHello.resolve();
  await oldCall;
  // The delayed older hello (term_old) must NOT be delivered after term_new.
  expect(heard).toEqual([["term_new", "Worker New"]]);
 } finally {
  transport.close();
 }

 // Part B: createGuestDesk live state + GrantStore
 target = "term_old";
 name = "Worker Old";
 let holdDeskHello = false;
 const deskHelloHeld = Promise.withResolvers<void>();
 const releaseDeskHello = Promise.withResolvers<void>();
 const relay2 = startRelay({
  async serve(_conn, handshake) {
   const h = await handshake();
   const snap = { target, name };
   if (holdDeskHello) {
    holdDeskHello = false;
    deskHelloHeld.resolve();
    await releaseDeskHello.promise;
   }
   const session = h.reply({
    ok: true,
    guest_id: "grant-2",
    machine_label: "Studio",
    agent: { name: snap.name, target: snap.target },
    features: { gram: false, multi_request: false },
   });
   const line = await session.readLine();
   if (line === null) return;
   const req = JSON.parse(line) as Request;
   if (req.method === "agent.list") {
    answer(session, req, { result: { type: "agent_list", agents: [{ pane_id: "p2", terminal_id: snap.target, name: snap.name, agent: "claude", guest_running: true }] } });
   } else if (req.method === "ping") {
    answer(session, req, { result: { type: "pong", capabilities: { agent_transcript: true } } });
   } else {
    answer(session, req, { result: { type: "ok" } });
   }
  },
 });
 relays.push(relay2);

 const identities = {
  record: undefined as { privateKey: Uint8Array; publicKey: Uint8Array } | undefined,
  async get() { return this.record; },
  async put(v: { privateKey: Uint8Array; publicKey: Uint8Array }) { this.record = v; },
 };
 await identities.put(await generateIdentity());
 const grants = new MemoryGrantStore();
 await grants.put({
  guestID: "grant-2", guestName: "visitor", machineLabel: "Studio", ownerName: "Owner",
  agentName: "Worker Old", agentTarget: "term_old",
  endpoint: { relay: relay2.url, hostID: relay2.hostID, hostPublicKey: relay2.hostPublic },
  acceptedAt: new Date(1000),
 });

 const desk = createGuestDesk({ identities, grants, owner: new MemoryOwnerHint(), webSocket: url => new WebSocket(url) });
 const id2 = `${relay2.hostID}/grant-2`;
 try {
  const ready = Promise.withResolvers<void>();
  const off = events.boardChanged.on(b => { if (b?.machineID === `guest:${id2}`) { off(); ready.resolve(); } });
  await desk.connectGuest(id2);
  await ready.promise;

  const view = await desk.openAgentView({ machineID: `guest:${id2}`, paneID: "p2", session: "" }, "tok-2");

  holdDeskHello = true;
  const oldPing = desk.guestChatAvailable(view.token);
  await deskHelloHeld.promise;

  target = "term_new";
  name = "Worker New";
  await desk.guestChatAvailable(view.token);
  expect((await desk.state()).guest?.access.agentTarget).toBe("term_new");
  expect((await grants.get(id2))?.agentTarget).toBe("term_new");

  releaseDeskHello.resolve();
  await oldPing;

  expect((await desk.state()).guest?.access.agentTarget).toBe("term_new");
  expect((await desk.state()).guest?.access.agentName).toBe("Worker New");
  expect((await grants.get(id2))?.agentTarget).toBe("term_new");
  expect((await grants.get(id2))?.agentName).toBe("Worker New");
 } finally {
  await desk.forgetGuestConnection(id2);
 }
}, CONNECTS_LIMIT_MS);

// Finding 3 (P1): Between agent.list polls, an active Web guest grant that rebound via a non-list
// handshake must publish the NEW agent name alongside the NEW terminal in GuestGramState and Gram
// message projection, never mixing the old listed sharedAgents() name with the new terminal.
test("active Web Gram immediately publishes rebound agentName with new terminal between agent.list polls", async () => {
 let target = "term_old";
 let name = "alpha-old";

 const relay = startRelay({
  async serve(_conn, handshake) {
   const snap = { target, name };
   const session = (await handshake()).reply({
    ok: true,
    guest_id: "g-active",
    machine_label: "Studio",
    agent: { name: snap.name, target: snap.target },
    features: { gram: true, multi_request: false },
   });
   const line = await session.readLine();
   if (line === null) return;
   const req = JSON.parse(line) as Request;
   if (req.method === "agent.list") {
    answer(session, req, { result: { type: "agent_list", agents: [{ pane_id: "pane_1", terminal_id: snap.target, name: snap.name, agent: "claude", guest_running: true }] } });
   } else if (req.method === "ping") {
    answer(session, req, { result: { type: "pong", capabilities: { agent_transcript: true } } });
   } else if (req.method === "gram.list") {
    answer(session, req, {
     result: {
      messages: [{ id: "m1", direction: "owner_to_agent", from: "visitor", text: "hi", created_unix_ms: 1000, read: true }],
      has_more: false,
     },
    });
   } else {
    answer(session, req, { result: { type: "ok" } });
   }
  },
 });
 relays.push(relay);

 const identities = {
  record: undefined as { privateKey: Uint8Array; publicKey: Uint8Array } | undefined,
  async get() { return this.record; },
  async put(v: { privateKey: Uint8Array; publicKey: Uint8Array }) { this.record = v; },
 };
 await identities.put(await generateIdentity());
 const grants = new MemoryGrantStore();
 await grants.put({
  guestID: "g-active", guestName: "visitor", machineLabel: "Studio", ownerName: "Jerry",
  agentName: "alpha-old", agentTarget: "term_old",
  endpoint: { relay: relay.url, hostID: relay.hostID, hostPublicKey: relay.hostPublic },
  acceptedAt: new Date(1000),
 });

 const desk = createGuestDesk({ identities, grants, owner: new MemoryOwnerHint(), webSocket: url => new WebSocket(url) });
 setGuestGramSource(desk.guestGramSource);
 const id = `${relay.hostID}/g-active`;
 try {
  const ready = Promise.withResolvers<void>();
  const off = events.boardChanged.on(b => { if (b?.machineID === `guest:${id}`) { off(); ready.resolve(); } });
  await desk.connectGuest(id);
  await ready.promise;

  // Verify initial sharedAgents listing set alpha-old.
  const snapBefore = await guestGramDesk.guestGramState!();
  expect(snapBefore.grants.find(g => g.grant.id === id)?.grant.agent).toBe("alpha-old");

  // Rebind host to term_new / alpha-new, then trigger a non-list handshake (ping) BEFORE any new agent.list.
  const view = await desk.openAgentView({ machineID: `guest:${id}`, paneID: "pane_1", session: "" }, "tok-gram");
  target = "term_new";
  name = "alpha-new";
  await desk.guestChatAvailable(view.token);

  // Immediately check GuestGramState: terminal AND agent name must BOTH reflect the rebind!
  const snapAfter = await guestGramDesk.guestGramState!();
  const activeGrant = snapAfter.grants.find(g => g.grant.id === id)?.grant;
  expect(activeGrant?.terminal).toBe("term_new");
  expect(activeGrant?.agent).toBe("alpha-new");

  // Refresh Gram between agent.list polls: outgoing message recipient must be alpha-new, not alpha-old.
  await guestGramDesk.guestGramSetVisible?.(true);
  await guestGramDesk.guestGramRefresh?.([id]);
  let msg: { id: string; to?: string } | undefined;
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
   const snapLoaded = await guestGramDesk.guestGramState!();
   msg = snapLoaded.grants.find(g => g.grant.id === id)?.gram.messages.find(m => m.id.endsWith("m1"));
   if (msg) break;
   await new Promise(r => setTimeout(r, 20));
  }
  expect(msg?.to).toBe("alpha-new");
 } finally {
  await desk.forgetGuestConnection(id);
 }
}, CONNECTS_LIMIT_MS);

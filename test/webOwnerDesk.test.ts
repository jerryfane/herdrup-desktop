// The browser Desk's owner link and the machine probe (web owner access D2c) against a local relay
// whose host admits owner hellos as herdr's guest/owner.rs does and serves agent.list.
import { expect, setDefaultTimeout, test } from "bun:test";
import { isGuestPaused } from "../src/guestPaused";
import { sharedMachines } from "../src/sharedWithYou";
import { cursorExpired, readLive } from "../src/interactionModel";
import { generateIdentity, MemoryIdentityStore, staticKey, type IdentityStore } from "../src/webguest/identity";
import { toB64url } from "../src/webguest/b64url";
import type { EnvelopeMachine } from "../src/webguest/approve";
import type { StatementSource } from "../src/webguest/accountStatement";
import { createGuestDesk, avatarDataURL, AvatarBytesError } from "../src/web/desk";
import { knownPhoto, loadPhoto, trackPhotoConnections } from "../src/avatars";
import { Desk } from "../src/mygo";
import { events } from "../src/web/events";
import { probeList, probeMachine, type MachineStatus } from "../src/web/ownerProbe";
import { IndexedDBGrantStore, MemoryGrantStore, MemoryOwnerHint } from "../src/web/storage";
import { currentOwnerLink } from "../src/web/ownerLink";
import { onLinkChanged } from "../src/web/link";
import { closingLink, followSession, OwnerWork } from "../src/web/ownerSession";
import { WebAccount } from "../src/web/account";
import {
 beginAccountSignOutChatClear,
 beginChatWrite,
 commitChatWrite,
 forgetChats,
 forgetChatsOnIdle,
 observeAccountChatState,
 pruneChatMachines,
 recallChat,
 withoutIdleChatClear,
} from "../src/chatMemory";
import { forgetScreens, recallScreen, rememberScreen } from "../src/terminalMemory";
import type { Avatar, BoardUpdate, ConnState } from "../src/mygo";
import { CONNECTS_LIMIT_MS, startRelay, type HostSession, type TestRelay } from "./webguestResponder";
import { ComposerDrafts, type DraftStore } from "../src/composerDraft";
import { ErrUnsupported } from "../src/web/engine";
import { guestsDesk } from "../src/web/guestsDesk";
import { PEER_NOT_SHARED } from "../src/web/view";

const statements: StatementSource = { get: async () => ({ jws: "jws", expMs: Date.now() + 600_000 }), drop() {} };
const agents = [{ pane_id: "p1", terminal_id: "t1", name: "herdr-app", agent: "claude" }, { pane_id: "p2", terminal_id: "t2", name: "web-owner", agent: "codex" }, { pane_id: "p3", terminal_id: "t3", name: "relay", agent: "claude" }];

// Each test drives a real relay (a handshake per connect, then lists and streams), as
// webOwnerCreate's do. Past bun's 5 s on a loaded machine a timed-out test isn't stopped: its
// finally later closes the next test's owner link (the module's one link), and a relist of it
// then finds none (#540). So each has the limit of a test that connects.
setDefaultTimeout(CONNECTS_LIMIT_MS);

type Request = { id: string; method: string };
const answer = (session: HostSession, req: Request, body: object) => session.write(JSON.stringify({ id: req.id, ...body }) + "\n");
const streamStarted = (session: HostSession, req: Request) => answer(session, req, { result: { type: "stream_started" } });
/** A renewal changed the scope: herdr ends the stream with owner_scope_changed. */
const scopeChanged = (session: HostSession, req: Request) => {
 streamStarted(session, req);
 session.write(JSON.stringify({ error: { code: "owner_scope_changed", message: "the grant's scope changed" } }) + "\n");
};

/** A host that admits owner hellos under scope (or refuses with refuse), lists agents (or answers
 *  agent.list as list does), runs pane.stream as stream does, and refuses anything else with
 *  owner_forbidden. While ends returns a close code, the relay ends every connection with it, an
 *  open one at its next request: 4503 host_offline, 4429 rate_limited. */
function host(script: {
 hellos?: Record<string, unknown>[]; refuse?: string; scope?: () => string; agents?: () => unknown[];
 list?: (session: HostSession, req: Request) => void | Promise<void>; stream?: (session: HostSession, req: Request) => void;
 /** Any other method (default: refused with owner_forbidden). */
 other?: (session: HostSession, req: Request) => void;
 ends?: () => [code: number, reason: string] | null;
} = {}): TestRelay {
 return startRelay({
  async serve(conn, handshake) {
   const end = () => { const close = script.ends?.(); if (close) conn.close(...close); return close; };
   if (end()) return;
   const h = await handshake();
   script.hellos?.push(h.hello);
   if (script.refuse) { h.reply({ ok: false, error: script.refuse }); return; }
   const session = h.reply({ ok: true, mode: "owner", grant_id: "g1", scope: script.scope?.() ?? "chat", expires_unix: 1_800_000_000, account: { deadline_unix: Math.floor(Date.now() / 1000) + 660 }, features: { owner: 2, multi_request: true } });
   for (;;) {
    const line = await session.readLine();
    if (line === null || end()) return;
    const req = JSON.parse(line) as Request;
    if (req.method === "pane.stream") (script.stream ?? scopeChanged)(session, req);
    else if (req.method === "agent.list" && script.list) await script.list(session, req);
    else if (req.method === "agent.list") answer(session, req, { result: { type: "agent_list", agents: script.agents?.() ?? agents } });
    else if (script.other) script.other(session, req);
    else answer(session, req, { error: { code: "owner_forbidden", message: "no" } });
   }
  },
 });
}

const machineOn = (relay: TestRelay): EnvelopeMachine => ({ hostItemID: "H1", label: "dev2306", relay: relay.url, hostID: relay.hostID, nodePub: toB64url(relay.hostPublic), grantID: "g1", scope: "chat", expiresUnix: 1_800_000_000 });

async function deskWithKey(identities: IdentityStore = new MemoryIdentityStore(), now?: () => number) {
 await identities.add(await generateIdentity());
 return createGuestDesk({ identities, grants: new MemoryGrantStore(), owner: new MemoryOwnerHint(), webSocket: url => new WebSocket(url), ...(now ? { now } : {}) });
}
const boardOf = (relay: TestRelay) => {
 const got = Promise.withResolvers<BoardUpdate>();
 const off = events.boardChanged.on(b => { if (b?.machineID === `owner:${relay.hostID}`) { off(); got.resolve(b); } });
 return got.promise;
};
const stateWhere = (wanted: (s: ConnState) => boolean) => {
 const got = Promise.withResolvers<ConnState>();
 const off = events.stateChanged.on(s => { if (wanted(s)) { off(); got.resolve(s); } });
 return got.promise;
};
/** The states of `all` that are desk's own: events are shared by every desk in the test run, and a
 *  link an earlier file left open still tells its state. Each desk here has a browser key of its own. */
const ownStates = async (desk: { state(): Promise<ConnState> }, all: ConnState[]) => {
 const own = (await desk.state()).guest?.fingerprint;
 return all.filter(s => !s.guest || s.guest.fingerprint === own);
};
/** Opens the owner link to relay's machine, waits for its first board, and opens p1 as view-1. */
async function openP1(desk: Awaited<ReturnType<typeof deskWithKey>>, relay: TestRelay, session = new AbortController()) {
 const listed = boardOf(relay);
 await desk.connectOwner(machineOn(relay), statements, "x", session.signal);
 await listed;
 await desk.openAgentView({ machineID: `owner:${relay.hostID}`, session: "", paneID: "p1" }, "view-1");
}
/** A refused answer: its finally asks the owner link to list again now (link.guestPoll's kick). */
const listAgain = (desk: Awaited<ReturnType<typeof deskWithKey>>, token = "view-1") => desk.chatAnswer(token, "a", "1");

test("an owner link sends the owner hello and lists every agent on the machine, on its own board", async () => {
 const hellos: Record<string, unknown>[] = [];
 const relay = host({ hellos });
 const desk = await deskWithKey();
 const listed = boardOf(relay);
 try {
  await desk.connectOwner(machineOn(relay), statements, "Chrome on macOS", new AbortController().signal);
  const board = await listed;
  expect(board.board.sections.flatMap(s => s.rows.map(r => r.name)).sort()).toEqual(["herdr-app", "relay", "web-owner"]);
  expect(hellos[0]).toEqual({ v: 1, mode: "owner", account: "jws", device: "Chrome on macOS" });
  expect((await desk.state()).guest?.access.machineLabel).toBe("dev2306");
 } finally { desk.disconnectOwner(); relay.stop(); }
});

// Prompt history's Open (main.ts openAgent) asks Desk.activateAgent for the agent's connection, and
// a refusal sends the page to the machine chooser. The browser's one link: an agent on its board is
// active as it is, and the page selects it there (revealPendingAgent: its agent view, at the prompt).
test("activating an agent on the owner link's board keeps the link, and its view opens; another board's is refused", async () => {
 const relay = host();
 const desk = await deskWithKey();
 const listed = boardOf(relay);
 try {
  await expect(desk.activateAgent({ machineID: `owner:${relay.hostID}`, session: "", paneID: "p2" })).rejects.toThrow("another connection");
  await desk.connectOwner(machineOn(relay), statements, "x", new AbortController().signal);
  const board = await listed;
  const target = { machineID: board.machineID, session: "", paneID: "p2" };
  await desk.activateAgent(target);
  await desk.activateAgent({ ...target, session: "default" });
  expect((await desk.openAgentView(target, "view-1")).name).toBe("web-owner");
  expect(currentOwnerLink()?.board).toBe(board.machineID);
  for (const other of [{ ...target, machineID: "owner:another-host" }, { ...target, session: "work" }, { ...target, machineID: `guest:${relay.hostID}/g1` }]) {
   await expect(desk.activateAgent(other)).rejects.toThrow("agent belongs to another connection or session");
  }
 } finally { desk.disconnectOwner(); relay.stop(); }
});

// desk_guest_invite.go shareRoute in the browser: an invite to the link's own agent names the
// machine by the label sealed in the browser's approval. A federated peer's agent can't be shared
// from the browser (#522), and the browser sends it nothing. The host here answers as herdr's owner
// gate (owner_gate.rs serve_request) does: an id or target naming a peer (`alias/…`) or a guest.*
// call naming a saved machine is refused with owner_forbidden before anything resolves. Owner
// agent lists are local-only there; the peer rows here are a list herdr wouldn't give, so the
// browser's own refusal is what keeps them unshared. Every invite attempt is recorded, refused
// or not.
test("an invite names the link's own agent's machine by the approval's label; a federated peer's agent is not shared, and nothing is sent", async () => {
 const peer = "11111111111111111111111111111111", other = "22222222222222222222222222222222";
 const listed = [
  { pane_id: "p1", terminal_id: "t1", name: "local", agent: "claude" },
  { pane_id: `${peer}/p2`, terminal_id: "t2", name: "remote", agent: "claude", machine_id: peer, machine_label: "render-box" },
  { pane_id: `${other}/p3`, terminal_id: "t3", name: "unlabelled", agent: "claude", machine_id: other },
 ];
 const invites: Record<string, unknown>[] = [];
 const relay = host({
  scope: () => "terminal",
  agents: () => listed,
  other: (session, req) => {
   const params = (req as Request & { params: Record<string, unknown> }).params;
   if (req.method === "guest.invite.create") invites.push(params);
   if (req.method !== "guest.invite.create" || String(params.target ?? "").includes("/") || params.machine !== undefined) { answer(session, req, { error: { code: "owner_forbidden", message: "not allowed for this owner" } }); return; }
   if (!listed.some(a => a.pane_id === params.target)) { answer(session, req, { error: { code: "agent_not_found", message: `agent ${String(params.target)} not found` } }); return; }
   answer(session, req, { result: { type: "guest_invite_created", invite: { invite_id: `i${invites.length}` }, url: "https://herdrup.app/web/#x" } });
  },
 });
 const desk = await deskWithKey();
 try {
  const listedBoard = boardOf(relay);
  await desk.connectOwner(machineOn(relay), statements, "x", new AbortController().signal);
  await listedBoard;
  await desk.openAgentView({ machineID: `owner:${relay.hostID}`, session: "", paneID: "p1" }, "share");
  expect(await desk.guestShareDetails("share")).toEqual({ agentName: "local", machineLabel: "dev2306" });
  await guestsDesk.createGuestInvite("share", "ana", "Jerry", false);
  for (const pane of [`${peer}/p2`, `${other}/p3`]) {
   await desk.openAgentView({ machineID: `owner:${relay.hostID}`, session: "", paneID: pane }, "share");
   await expect(desk.guestShareDetails("share")).rejects.toThrow(PEER_NOT_SHARED);
   await expect(guestsDesk.createGuestInvite("share", "ana", "Jerry", false)).rejects.toThrow(PEER_NOT_SHARED);
  }
  expect(invites.map(p => [p.target, p.machine_label])).toEqual([["p1", "dev2306"]]);
 } finally { desk.disconnectOwner(); relay.stop(); }
});

// An approval sealed before the desktop bounded its label may carry one herdr refuses (#521): the
// share sheet and the invite name the machine by it as herdr takes it (shareLabel), else by the
// machine's herdr host id. The host refuses a label as herdr's create_invite does.
test("an approval's label herdr wouldn't take is cut to 64 code points, its control characters dropped, else the host id names the machine", async () => {
 const invites: Record<string, unknown>[] = [];
 const relay = host({
  scope: () => "terminal",
  other: (session, req) => {
   const params = (req as Request & { params: Record<string, unknown> }).params;
   if (req.method !== "guest.invite.create") { answer(session, req, { error: { code: "owner_forbidden", message: "no" } }); return; }
   invites.push(params);
   const label = String(params.machine_label ?? "");
   if (label.trim() === "" || [...label].length > 64 || /\p{Cc}/u.test(label)) { answer(session, req, { error: { code: "invalid_params", message: "machine_label must be 1 to 64 printable characters" } }); return; }
   answer(session, req, { result: { type: "guest_invite_created", invite: { invite_id: `i${invites.length}` }, url: "https://herdrup.app/web/#x" } });
  },
 });
 try {
  for (const [sealed, want] of [["\u0007" + "😀".repeat(70), "😀".repeat(64)], ["\u0007\u200b", relay.hostID]] as const) {
   const desk = await deskWithKey();
   try {
    const listed = boardOf(relay);
    await desk.connectOwner({ ...machineOn(relay), label: sealed }, statements, "x", new AbortController().signal);
    await listed;
    await desk.openAgentView({ machineID: `owner:${relay.hostID}`, session: "", paneID: "p1" }, "share");
    expect((await desk.guestShareDetails("share")).machineLabel).toBe(want);
    await guestsDesk.createGuestInvite("share", "ana", "Jerry", false);
   } finally { desk.disconnectOwner(); }
  }
  expect(invites.map(p => p.machine_label)).toEqual(["😀".repeat(64), relay.hostID]);
 } finally { relay.stop(); }
});

test("the machine probe counts the agents of a machine that admits this browser, and says when one no longer does", async () => {
 const key = staticKey(await generateIdentity());
 const online = host();
 const ended = host({ refuse: "owner_not_granted" });
 try {
  expect(await probeMachine(machineOn(online), key, statements, "x")).toEqual({ kind: "online", agents: 3 });
  expect((await probeMachine(machineOn(ended), key, statements, "x")).kind).toBe("ended");
 } finally { online.stop(); ended.stop(); }
});

test("a pane stream the host ends for a changed scope asks the page to open it again", async () => {
 const relay = host();
 const desk = await deskWithKey();
 const ended = Promise.withResolvers<{ error?: string; reconnect?: boolean }>();
 const offTerm = events.terminalChanged.on(e => { if (e.error) ended.resolve(e); });
 try {
  await openP1(desk, relay);
  await desk.startTerminal("view-1", "stream-1");
  const e = await ended.promise;
  expect(e.error).toContain("owner_scope_changed");
  expect(e.reconnect).toBe(true);
 } finally { offTerm(); desk.disconnectOwner(); relay.stop(); }
});

// ---- P2-1: owner links belong to the account session they were opened in ----

test("a new owner link is usable from the moment its watchers hear of it, by its own phase", async () => {
 const relay = host();
 const desk = await deskWithKey();
 const seen: (boolean | null)[] = [];
 const off = onLinkChanged((_link, owner) => seen.push(owner === null ? null : desk.ownerLinkUsable(owner.machine.hostID)));
 try {
  const listed = boardOf(relay);
  await desk.connectOwner(machineOn(relay), statements, "x", new AbortController().signal);
  await listed;
  expect(seen).toEqual([true]);
 } finally { off(); desk.disconnectOwner(); relay.stop(); }
});

test("switching machines, the new link's watchers find it usable and Desk.state() on that same machine", async () => {
 const alpha = host(), beta = host();
 const desk = await deskWithKey();
 const seen: [boolean, Promise<ConnState>][] = [];
 try {
  const alphaListed = boardOf(alpha);
  await desk.connectOwner({ ...machineOn(alpha), label: "alpha" }, statements, "x", new AbortController().signal);
  await alphaListed;
  expect(await desk.state()).toMatchObject({ phase: "connected", machine: "alpha" });
  const off = onLinkChanged((_link, owner) => { if (owner) seen.push([desk.ownerLinkUsable(owner.machine.hostID), desk.state()]); });
  const betaListed = boardOf(beta);
  await desk.connectOwner({ ...machineOn(beta), label: "beta" }, statements, "x", new AbortController().signal);
  off();
  expect(seen).toHaveLength(1);
  expect([seen[0]![0], await seen[0]![1]]).toMatchObject([true, { phase: "connecting", machine: "beta" }]);
  await betaListed;
  expect([desk.ownerLinkUsable(beta.hostID), await desk.state()]).toMatchObject([true, { phase: "connected", machine: "beta" }]);
  desk.disconnectOwner();
  expect([desk.ownerLinkUsable(beta.hostID), await desk.state()]).toMatchObject([false, { phase: "idle", machine: "" }]);
 } finally { desk.disconnectOwner(); alpha.stop(); beta.stop(); }
});

test("a new link tells the connecting snapshot it was made with, then a new one only when the connection changes", async () => {
 // Each list marks its agents with its own status time, a board-only change: a board from
 // another source (a folders lookup refused) never passes for a relist's.
 let mark = 1;
 const relay = host({ agents: () => agents.map(a => ({ ...a, status_since_unix_ms: mark })) });
 const listedWith = (m: number) => {
  const got = Promise.withResolvers<void>();
  const off = events.boardChanged.on(b => { if (b?.machineID === `owner:${relay.hostID}` && b.board.sections.some(s => s.rows.some(r => r.statusSinceUnixMs === m))) { off(); got.resolve(); } });
  return got.promise;
 };
 const desk = await deskWithKey();
 const heard: ConnState[] = [];
 const offState = events.stateChanged.on(s => heard.push(s));
 let seeded: Promise<ConnState> | null = null;
 const offLink = onLinkChanged((_link, owner) => { if (owner) seeded = desk.state(); });
 try {
  const first = listedWith(mark);
  await desk.connectOwner(machineOn(relay), statements, "x", new AbortController().signal);
  await first;
  // Two more lists, each awaited to its own board (published after the state): the connection
  // hasn't changed, nothing more is told.
  for (let i = 0; i < 2; i++) { const listed = listedWith(++mark); currentOwnerLink()!.relist(); await listed; }
  const told = await ownStates(desk, heard);
  expect(told.map(s => s.phase)).toEqual(["connecting", "connected"]);
  expect(told[0]).toBe(await seeded!); // the very snapshot the link's watchers read
  expect(await desk.state()).toBe(told[1]!);
 } finally { offState(); offLink(); desk.disconnectOwner(); relay.stop(); }
});

test("a range guest can still preview Gram attachments missing on the host", async () => {
 const calls: string[] = [];
 const relay = startRelay({
  async serve(_conn, handshake) {
   const session = (await handshake()).reply({ ok: true, guest_id: "g1", features: { gram: true, multi_request: true } });
   for (;;) {
    const line = await session.readLine();
    if (line === null) return;
    const req = JSON.parse(line) as Request & { params: { path: string; id: string } };
    if (req.method === "agent.list") answer(session, req, { result: { type: "agent_list", agents: [agents[0]] } });
    else if (req.method === "ping") answer(session, req, { result: { type: "pong", capabilities: { guest_tools: true, fs_read_file: true, fs_read_range: true } } });
    else if (req.method === "fs.stat_file" || req.method === "fs.read_file") {
     calls.push(req.method);
     const code = req.params.path.includes("private") ? "permission_denied" : req.params.path.includes("photo") ? "guest_forbidden" : "not_found";
     answer(session, req, { error: { code, message: "no local copy" } });
    } else if (req.method === "gram.get_file_chunk") {
     calls.push(req.method + ":" + req.params.id);
     answer(session, req, { result: { data_base64: btoa("notes"), name: "notes.txt", mime: "text/plain", offset: 0, size: 5, sha256: "" } });
    } else answer(session, req, { error: { code: "forbidden", message: "no" } });
   }
  },
 });
 const identities = new MemoryIdentityStore();
 await identities.add(await generateIdentity());
 const grants = new MemoryGrantStore();
 await grants.put({ guestID: "g1", guestName: "visitor", machineLabel: "Machine", ownerName: "Owner", agentName: "herdr-app", agentTarget: "t1",
  endpoint: { relay: relay.url, hostID: relay.hostID, hostPublicKey: relay.hostPublic }, acceptedAt: new Date() });
 const desk = createGuestDesk({ identities, grants, owner: new MemoryOwnerHint(), webSocket: url => new WebSocket(url) });
 const id = `${relay.hostID}/g1`;
 const ready = Promise.withResolvers<void>();
 const off = events.boardChanged.on(b => { if (b?.machineID === `guest:${id}`) ready.resolve(); });
 try {
  await desk.connectGuest(id);
  await ready.promise;
  await desk.openAgentView({ machineID: `guest:${id}`, session: "", paneID: "p1" }, "view-gram");
  const path = "/tmp/herdr-file-gram-review.txt";
  await expect(desk.chatFileStat("view-gram", path)).rejects.toThrow("fs_read_range_unsupported");
  expect(atob((await desk.chatFile("view-gram", path)).dataBase64)).toBe("notes");
  await expect(desk.chatFileStat("view-gram", "/tmp/herdr-photo-gram-review.png")).rejects.toThrow("fs_read_range_unsupported");
  await expect(desk.chatFileStat("view-gram", "missing.txt")).rejects.toThrow("File not found");
  await expect(desk.chatFileStat("view-gram", "/tmp/herdr-file-gram-private.txt")).rejects.toThrow("Permission denied");
  expect(calls).toEqual(["fs.stat_file", "fs.read_file", "gram.get_file_chunk:gram-review", "fs.stat_file", "fs.stat_file", "fs.stat_file"]);
 } finally { off(); await desk.forgetGuestConnection(id); relay.stop(); }
});

test("a guest's shared agent renamed on the host is the connection's name from the first list that has it; a list the same tells nothing", async () => {
 // agent.list answers in turn, the last one again; anything else is refused (an answer's finally lists again).
 const names = ["Renamed", "Renamed", "Renamed again"];
 let lists = 0;
 const relay = startRelay({
  async serve(_conn, handshake) {
   const session = (await handshake()).reply({ ok: true, guest_id: "grant-1", features: { multi_request: true } });
   for (;;) {
    const line = await session.readLine();
    if (line === null) return;
    const req = JSON.parse(line) as Request;
    if (req.method === "agent.list") answer(session, req, { result: { type: "agent_list", agents: [{ pane_id: "p1", terminal_id: "t1", name: names[Math.min(lists++, names.length - 1)], agent: "claude" }] } });
    else answer(session, req, { error: { code: "forbidden", message: "no" } });
   }
  },
 });
 const identities = new MemoryIdentityStore();
 await identities.add(await generateIdentity());
 const grants = new MemoryGrantStore();
 await grants.put({ guestID: "grant-1", guestName: "visitor", machineLabel: "Machine", ownerName: "Owner", agentName: "Worker", agentTarget: "t1",
  endpoint: { relay: relay.url, hostID: relay.hostID, hostPublicKey: relay.hostPublic }, acceptedAt: new Date() });
 const desk = createGuestDesk({ identities, grants, owner: new MemoryOwnerHint(), webSocket: url => new WebSocket(url) });
 const id = `${relay.hostID}/grant-1`;
 const nextBoard = () => { const got = Promise.withResolvers<void>(); const off = events.boardChanged.on(b => { if (b?.machineID === `guest:${id}`) { off(); got.resolve(); } }); return got.promise; };
 const heard: ConnState[] = [];
 const offState = events.stateChanged.on(s => heard.push(s));
 const told = () => ownStates(desk, heard);
 const nameNow = async () => (await desk.state()).guest?.access.agentName;
 try {
  let listed = nextBoard();
  await desk.connectGuest(id);
  await listed;
  expect(await nameNow()).toBe("Renamed");
  await desk.openAgentView({ machineID: `guest:${id}`, session: "", paneID: "p1" }, "view-1");
  const before = (await told()).length;
  listed = nextBoard(); await desk.chatAnswer("view-1", "a", "1"); await listed; // the same name again
  expect([await nameNow(), (await told()).length]).toEqual(["Renamed", before]);
  listed = nextBoard(); await desk.chatAnswer("view-1", "a", "1"); await listed;
  expect(await nameNow()).toBe("Renamed again");
  expect((await told()).map(s => s.guest?.access.agentName)).toEqual(["Worker", "Renamed", "Renamed again"]);
 } finally { offState(); await desk.forgetGuestConnection(id); relay.stop(); }
});

test("a guest's machine renamed by its owner is saved with the grant and named by the connection from the next connect; a hello naming no machine changes nothing", async () => {
 // Each call is a connect of its own (no multi_request), whose hello names the machine as `label`
 // says now (herdr #519); undefined is an older herdr's hello, which names none.
 let label: string | undefined = "Machine";
 const relay = startRelay({
  async serve(_conn, handshake) {
   const session = (await handshake()).reply({ ok: true, guest_id: "grant-1", ...(label === undefined ? {} : { machine_label: label }), features: { multi_request: false } });
   const line = await session.readLine();
   if (line === null) return;
   const req = JSON.parse(line) as Request;
   if (req.method === "agent.list") answer(session, req, { result: { type: "agent_list", agents: [{ pane_id: "p1", terminal_id: "t1", name: "Worker", agent: "claude" }] } });
   else answer(session, req, { error: { code: "forbidden", message: "no" } });
  },
 });
 const identities = new MemoryIdentityStore();
 await identities.add(await generateIdentity());
 const grants = new MemoryGrantStore();
 await grants.put({ guestID: "grant-1", guestName: "visitor", machineLabel: "Machine", ownerName: "Owner", agentName: "Worker", agentTarget: "t1",
  endpoint: { relay: relay.url, hostID: relay.hostID, hostPublicKey: relay.hostPublic }, acceptedAt: new Date() });
 const desk = createGuestDesk({ identities, grants, owner: new MemoryOwnerHint(), webSocket: url => new WebSocket(url) });
 const id = `${relay.hostID}/grant-1`;
 const nextBoard = () => { const got = Promise.withResolvers<void>(); const off = events.boardChanged.on(b => { if (b?.machineID === `guest:${id}`) { off(); got.resolve(); } }); return got.promise; };
 // Saved (SHARED WITH YOU reads the grant), and as the connection names it (the header).
 const names = async () => { const s = await desk.state(); return [(await desk.sharedConnections())[0]?.machineLabel, s.machine, s.guest?.access.machineLabel]; };
 try {
  let listed = nextBoard();
  await desk.connectGuest(id);
  await listed;
  expect(await names()).toEqual(["Machine", "Machine", "Machine"]);
  await desk.openAgentView({ machineID: `guest:${id}`, session: "", paneID: "p1" }, "view-1");
  label = "Studio Mac";
  listed = nextBoard(); await desk.chatAnswer("view-1", "a", "1").catch(() => undefined); await listed;
  expect(await names()).toEqual(["Studio Mac", "Studio Mac", "Studio Mac"]);
  label = undefined;
  listed = nextBoard(); await desk.connectGuest(id); await listed;
  expect(await names()).toEqual(["Studio Mac", "Studio Mac", "Studio Mac"]);
 } finally { await desk.forgetGuestConnection(id); relay.stop(); }
}, CONNECTS_LIMIT_MS);

// #558: a hello that comes back late, after the grant was forgotten (here by another desk on the
// same storage, as another tab), names the machine on no grant: forgotten stays forgotten.
test("a late hello naming the machine anew doesn't bring back a grant forgotten meanwhile", async () => {
 const replied = Promise.withResolvers<void>(), reply = Promise.withResolvers<void>();
 const relay = startRelay({
  async serve(_conn, handshake) {
   const hello = await handshake();
   await reply.promise;
   const session = hello.reply({ ok: true, guest_id: "grant-1", machine_label: "Studio Mac", features: { multi_request: false } });
   replied.resolve();
   const line = await session.readLine();
   if (line === null) return;
   const req = JSON.parse(line) as Request;
   answer(session, req, { result: { type: "agent_list", agents: [{ pane_id: "p1", terminal_id: "t1", name: "Worker", agent: "claude" }] } });
  },
 });
 const identities = new MemoryIdentityStore();
 await identities.add(await generateIdentity());
 const grants = new MemoryGrantStore();
 await grants.put({ guestID: "grant-1", guestName: "visitor", machineLabel: "Machine", ownerName: "Owner", agentName: "Worker", agentTarget: "t1",
  endpoint: { relay: relay.url, hostID: relay.hostID, hostPublicKey: relay.hostPublic }, acceptedAt: new Date() });
 const late = createGuestDesk({ identities, grants, owner: new MemoryOwnerHint(), webSocket: url => new WebSocket(url) });
 const other = createGuestDesk({ identities, grants, owner: new MemoryOwnerHint(), webSocket: url => new WebSocket(url) });
 const id = `${relay.hostID}/grant-1`;
 try {
  const listed = Promise.withResolvers<void>();
  const off = events.boardChanged.on(b => { if (b?.machineID === `guest:${id}`) listed.resolve(); });
  await late.connectGuest(id);
  await other.forgetGuestConnection(id);
  reply.resolve();
  await replied.promise; await listed.promise; off();
  expect([await grants.list(), (await late.state()).machine]).toEqual([[], "Studio Mac"]);
 } finally { await late.forgetGuestConnection(id); relay.stop(); }
}, CONNECTS_LIMIT_MS);

// The IndexedDB grant store's relabel (#558): one read-write transaction that reads the grants and
// writes only the machine name of the one named, and only while it is still saved; another grant
// held (a grant per share, #543), even on the same machine, and a grant removed, are left as they
// are. Bun has no IndexedDB: this fake keeps one object store whose transactions complete once
// their requests and the callbacks they started are done.
test("the IndexedDB grant store relabels only the saved grant named, in one read-write transaction", async () => {
 const data = new Map<string, unknown>();
 const modes: string[] = [];
 const db = {
  createObjectStore: () => undefined,
  transaction: (_name: string, mode: string) => {
   modes.push(mode);
   let open = 0;
   const tx = { oncomplete: null as null | (() => void), onerror: null, onabort: null, objectStore: () => store };
   const request = <T>(run: () => T) => {
    open++;
    const req = { result: undefined as T | undefined, error: null as unknown, onsuccess: null as null | (() => void), onerror: null };
    queueMicrotask(() => { req.result = run(); req.onsuccess?.(); if (--open === 0) setTimeout(() => { if (open === 0) tx.oncomplete?.(); }); });
    return req;
   };
   const store = {
    get: (key: string) => request(() => structuredClone(data.get(key))),
    put: (value: unknown, key: string) => request(() => { data.set(key, structuredClone(value)); }),
    delete: (key: string) => request(() => { data.delete(key); }),
   };
   return tx;
  },
 };
 const factory = { open: () => { const req = { result: db, onupgradeneeded: null, onsuccess: null as null | (() => void), onerror: null, onblocked: null }; queueMicrotask(() => req.onsuccess?.()); return req; } } as unknown as IDBFactory;
 const store = new IndexedDBGrantStore(factory);
 const grant = { guestID: "grant-1", guestName: "visitor", machineLabel: "Machine", ownerName: "Owner", agentName: "Worker", agentTarget: "t1",
  endpoint: { relay: "https://relay.example", hostID: "host-1", hostPublicKey: new Uint8Array(32) }, acceptedAt: new Date(1_000) };
 // Another share on the same machine, held too (a grant per share).
 const sibling = { ...grant, guestID: "grant-2", agentName: "Other worker" };
 await store.put(grant);
 await store.put(sibling);
 modes.length = 0;
 await store.relabel("host-1", "grant-1", "Studio Mac");
 const used = [...modes];
 // Numbered in the store's write: the two puts were 1 and 2, this hello 3.
 expect([used, await store.get("host-1/grant-1"), await store.get("host-1/grant-2")]).toEqual([["readwrite"], { ...grant, machineLabel: "Studio Mac", labelSeq: 3 }, { ...sibling, labelSeq: 2 }]);
 await store.relabel("host-1", "grant-3", "Other");
 await store.relabel("host-2", "grant-1", "Other");
 expect((await store.list()).map(g => [g.guestID, g.machineLabel])).toEqual([["grant-1", "Studio Mac"], ["grant-2", "Machine"]]);
 await store.remove("host-1/grant-1");
 await store.relabel("host-1", "grant-1", "Again");
 expect((await store.list()).map(g => [g.guestID, g.machineLabel])).toEqual([["grant-2", "Machine"]]);
});

// The page's grant store (MemoryGrantStore, the same record rules): the grant named, no other.
test("the memory grant store relabels the one share named; a share removed stays removed", async () => {
 const store = new MemoryGrantStore();
 const grant = { guestID: "grant-1", guestName: "visitor", machineLabel: "Machine", ownerName: "Owner", agentName: "Worker", agentTarget: "t1",
  endpoint: { relay: "https://relay.example", hostID: "host-1", hostPublicKey: new Uint8Array(32) }, acceptedAt: new Date(1_000) };
 await store.put(grant);
 await store.put({ ...grant, guestID: "grant-2" });
 await store.activate("host-1/grant-2");
 await store.relabel("host-1", "grant-2", "Studio Mac");
 expect((await store.list()).map(g => [g.guestID, g.machineLabel])).toEqual([["grant-2", "Studio Mac"], ["grant-1", "Machine"]]);
 await store.remove("host-1/grant-2");
 await store.relabel("host-1", "grant-2", "Again");
 expect((await store.list()).map(g => [g.guestID, g.machineLabel])).toEqual([["grant-1", "Machine"]]);
});

// SHARED WITH YOU names a machine as its latest hello did (each grant keeps its own label saved),
// by the order the grant store numbered the hellos in (labelSeq), not by their clock (two hellos
// may share a tick) nor by which grant was opened last.
test("the shares list names a machine as its latest hello did, whichever of its grants was opened last", async () => {
 const grants = new MemoryGrantStore();
 const grant = { guestID: "grant-1", guestName: "visitor", machineLabel: "Old Studio", ownerName: "Owner", agentName: "Worker", agentTarget: "t1",
  endpoint: { relay: "https://relay.example", hostID: "host-1", hostPublicKey: new Uint8Array(32) }, acceptedAt: new Date(1_000) };
 await grants.put(grant);
 await grants.put({ ...grant, guestID: "grant-2", agentName: "Other worker" });
 await grants.put({ ...grant, endpoint: { ...grant.endpoint, hostID: "host-2" }, machineLabel: "Laptop", acceptedAt: new Date(9_000) });
 await grants.activate("host-1/grant-1");
 // grant-2's hello names the machine as it was, then, in the same clock tick, grant-1's names it anew.
 await grants.relabel("host-1", "grant-2", "Old Studio");
 await grants.relabel("host-1", "grant-1", "New Studio");
 const desk = createGuestDesk({ identities: new MemoryIdentityStore(), grants, owner: new MemoryOwnerHint(), webSocket: url => new WebSocket(url) });
 const headings = async () => sharedMachines(await desk.sharedConnections(), []).map(m => m.machine);
 expect(await headings()).toEqual(["New Studio", "Laptop"]);
 // The sibling opened: first now, its saved label still the old one; no new hello.
 await grants.activate("host-1/grant-2");
 expect([(await grants.list())[0]!.machineLabel, await headings()]).toEqual(["Old Studio", ["New Studio", "Laptop"]]);
 // Its hello names the machine as it is now (renamed back): the latest hello's name is the machine's.
 await grants.relabel("host-1", "grant-2", "Old Studio");
 expect(await headings()).toEqual(["Old Studio", "Laptop"]);
 await grants.activate("host-1/grant-1");
 expect(await headings()).toEqual(["Old Studio", "Laptop"]);
});

// Grants saved before labels were numbered, accepted at the same time: one name, whichever is first.
test("grants with no numbered label name their machine the same whichever was opened last", async () => {
 const grants = new MemoryGrantStore();
 const grant = { guestID: "grant-1", guestName: "visitor", machineLabel: "Old Studio", ownerName: "Owner", agentName: "Worker", agentTarget: "t1",
  endpoint: { relay: "https://relay.example", hostID: "host-1", hostPublicKey: new Uint8Array(32) }, acceptedAt: new Date(1_000) };
 grants.record = { grants: [grant, { ...grant, guestID: "grant-2", machineLabel: "New Studio" }], active: null };
 const desk = createGuestDesk({ identities: new MemoryIdentityStore(), grants, owner: new MemoryOwnerHint(), webSocket: url => new WebSocket(url) });
 const heading = async () => sharedMachines(await desk.sharedConnections(), [])[0]!.machine;
 await grants.activate("host-1/grant-1");
 const first = await heading();
 await grants.activate("host-1/grant-2");
 expect([first, await heading()]).toEqual(["New Studio", "New Studio"]);
});

// A hello naming the machine as the grant already does is still numbered as the latest: the
// latest hello's name is the machine's even after a sibling's hello named it otherwise.
test("a hello naming the machine as the grant does is still numbered as its latest name", async () => {
 const relay = startRelay({
  async serve(_conn, handshake) {
   const session = (await handshake()).reply({ ok: true, guest_id: "grant-1", machine_label: "Machine", features: { multi_request: false } });
   const line = await session.readLine();
   if (line === null) return;
   answer(session, JSON.parse(line) as Request, { result: { type: "agent_list", agents: [{ pane_id: "p1", terminal_id: "t1", name: "Worker", agent: "claude" }] } });
  },
 });
 const identities = new MemoryIdentityStore();
 await identities.add(await generateIdentity());
 const grants = new MemoryGrantStore();
 await grants.put({ guestID: "grant-1", guestName: "visitor", machineLabel: "Machine", ownerName: "Owner", agentName: "Worker", agentTarget: "t1",
  endpoint: { relay: relay.url, hostID: relay.hostID, hostPublicKey: relay.hostPublic }, acceptedAt: new Date(1_000) });
 const desk = createGuestDesk({ identities, grants, owner: new MemoryOwnerHint(), webSocket: url => new WebSocket(url) });
 const id = `${relay.hostID}/grant-1`;
 try {
  const listed = Promise.withResolvers<void>();
  const off = events.boardChanged.on(b => { if (b?.machineID === `guest:${id}`) listed.resolve(); });
  await desk.connectGuest(id);
  await listed.promise; off();
  const saved = await grants.get(id);
  expect([saved?.machineLabel, saved?.labelSeq]).toEqual(["Machine", 2]);
 } finally { await desk.forgetGuestConnection(id); relay.stop(); }
}, CONNECTS_LIMIT_MS);

test("a link whose list failed once and came back is still the link a session's end closes (the owner page reopens it when restored)", async () => {
 let fail = false;
 const relay = host({ list: (session, req) => fail
  ? answer(session, req, { error: { code: "unavailable", message: "restarting" } })
  : answer(session, req, { result: { type: "agent_list", agents } }) });
 const desk = await deskWithKey();
 try {
  await openP1(desk, relay);
  const machine = currentOwnerLink()!.machine;
  expect([desk.ownerLinkUsable(machine.hostID), desk.ownerLinkUsable("other")]).toEqual([true, false]);
  fail = true;
  const failed = stateWhere(s => s.phase === "error");
  await listAgain(desk).catch(() => {});
  await failed;
  expect(closingLink(null, currentOwnerLink())).toBe(machine);
  // The link failed its last list: Open opens it again rather than going straight back.
  expect(desk.ownerLinkUsable(machine.hostID)).toBe(false);
  fail = false;
  const back = stateWhere(s => s.phase === "connected");
  await listAgain(desk).catch(() => {});
  await back;
  expect([closingLink(null, currentOwnerLink()), desk.ownerLinkUsable(machine.hostID)]).toEqual([machine, true]);
  // A link still being opened is the one the end closes, whatever was open before.
  const other = { ...machine, hostID: "other" };
  expect(closingLink(other, currentOwnerLink())).toBe(other);
  desk.disconnectOwner();
  expect(desk.ownerLinkUsable(machine.hostID)).toBe(false);
 } finally { desk.disconnectOwner(); relay.stop(); }
});

test("an owner link ends with its account session: no link, board or agent view is left", async () => {
 const relay = host();
 const desk = await deskWithKey();
 const session = new AbortController();
 try {
  await openP1(desk, relay, session);
  session.abort();
  expect((await desk.state()).phase).toBe("idle");
  expect(await desk.board()).toBeNull();
  await expect(desk.guestShareDetails("view-1")).rejects.toThrow("agent view changed");
 } finally { desk.disconnectOwner(); relay.stop(); }
});

test("an owner connect still reading the key never links once its session ends or the page leaves the machine", async () => {
 const leaves: Array<(session: AbortController, desk: Awaited<ReturnType<typeof deskWithKey>>) => void> = [session => session.abort(), (_, desk) => desk.disconnectOwner()];
 for (const leave of leaves) {
  const relay = host();
  // The key lookup waits until the test lets it go on.
  const inner = new MemoryIdentityStore();
  const lookup = Promise.withResolvers<void>();
  const identities: IdentityStore = { get: async () => { await lookup.promise; return inner.get(); }, add: record => inner.add(record) };
  const desk = await deskWithKey(identities);
  const session = new AbortController();
  const boards: BoardUpdate[] = [];
  const off = events.boardChanged.on(b => { if (b?.machineID === `owner:${relay.hostID}`) boards.push(b); });
  try {
   const connecting = desk.connectOwner(machineOn(relay), statements, "x", session.signal);
   leave(session, desk);
   lookup.resolve();
   await expect(connecting).rejects.toThrow();
   // A connect that went on would be "connecting" by now, its list on the way.
   expect((await desk.state()).phase).toBe("idle");
   expect(boards).toEqual([]);
  } finally { off(); desk.disconnectOwner(); relay.stop(); }
 }
});

// ---- P2-2: the admitted scope reaches the page ----

test("an owner link says the scope it was admitted under, and a stream opened after a renewal says the new one at once", async () => {
 let scope = "chat";
 const relay = host({ scope: () => scope, stream: streamStarted });
 const desk = await deskWithKey();
 try {
  await openP1(desk, relay);
  expect((await desk.state()).guest?.ownerScope).toBe("chat");
  scope = "terminal";
  await desk.startTerminal("view-1", "stream-1");
  expect((await desk.state()).guest?.ownerScope).toBe("terminal");
 } finally { desk.disconnectOwner(); relay.stop(); }
});

// ---- P2-3: owner_paused at both ends of a stream, and the list that ends it ----

test("an owner stream refused at its start with owner_paused pauses the open agent until a list has it running", async () => {
 const relay = host({ stream: (session, req) => answer(session, req, { error: { code: "owner_paused", message: "the agent this stream watches is no longer running" } }) });
 const desk = await deskWithKey();
 try {
  await openP1(desk, relay);
  expect((await desk.state()).guest?.availability).toBeUndefined();
  expect(isGuestPaused(String(await desk.startTerminal("view-1", "stream-1").catch(e => e)))).toBe(true);
  expect((await desk.state()).guest?.availability).toBe("paused");
  const running = stateWhere(s => s.phase === "connected" && s.guest?.availability === undefined);
  await listAgain(desk);
  await running;
 } finally { desk.disconnectOwner(); relay.stop(); }
});

test("an owner's stream refused before it opens (owner_forbidden: the agent isn't running) pauses until a list has it running, whatever scope the hello had; a remote agent's pane is an error", async () => {
 // Admitted under terminal scope: a renewal may have narrowed it to chat since, and herdr checks
 // pane.stream against the current scope.
 const relay = host({
  scope: () => "terminal",
  agents: () => [...agents, { pane_id: "p4", terminal_id: "t4", name: "far", agent: "claude", machine_id: "m2" }],
  stream: (session, req) => answer(session, req, { error: { code: "owner_forbidden", message: "not allowed for this owner" } }),
 });
 const desk = await deskWithKey();
 try {
  await openP1(desk, relay);
  expect(isGuestPaused(String(await desk.startTerminal("view-1", "stream-1").catch(e => e)))).toBe(true);
  expect((await desk.state()).guest?.availability).toBe("paused");
  const running = stateWhere(s => s.phase === "connected" && s.guest?.availability === undefined);
  await listAgain(desk);
  await running;
  await desk.openAgentView({ machineID: `owner:${relay.hostID}`, session: "", paneID: "p4" }, "view-4");
  const error = await desk.startTerminal("view-4", "stream-4").catch(e => e);
  expect(String(error)).toContain("owner_forbidden");
  expect(String(error)).not.toContain("owner_paused");
  expect((await desk.state()).guest?.availability).toBeUndefined();
 } finally { desk.disconnectOwner(); relay.stop(); }
});

test("an opening refusal is told by its code: another error that only mentions owner_forbidden stays that error", async () => {
 const relay = host({ stream: (session, req) => answer(session, req, { error: { code: "internal_error", message: "gate failed after owner_forbidden" } }) });
 const desk = await deskWithKey();
 try {
  await openP1(desk, relay);
  const error = await desk.startTerminal("view-1", "stream-1").catch(e => e);
  expect(String(error)).toContain("internal_error");
  expect(String(error)).not.toContain("owner_paused");
  expect((await desk.state()).guest?.availability).toBeUndefined();
 } finally { desk.disconnectOwner(); relay.stop(); }
});

test("an owner stream the host ends with owner_paused pauses the open agent", async () => {
 const relay = host({ stream: (session, req) => {
  streamStarted(session, req);
  session.write(JSON.stringify({ error: { code: "owner_paused", message: "the agent this stream watches is no longer running" } }) + "\n");
 } });
 const desk = await deskWithKey();
 const ended = Promise.withResolvers<string>();
 const offTerm = events.terminalChanged.on(e => { if (e.error) ended.resolve(e.error); });
 try {
  await openP1(desk, relay);
  await desk.startTerminal("view-1", "stream-1");
  // The page reads the host's own refusal as paused (isGuestPaused, by its code).
  expect(isGuestPaused(await ended.promise)).toBe(true);
  expect((await desk.state()).guest?.availability).toBe("paused");
 } finally { offTerm(); desk.disconnectOwner(); relay.stop(); }
});

test("an owner link's open agent is paused while the list has its pane archived or gone, runs when it is back, and another agent opened says its own", async () => {
 let listed: unknown[] = agents;
 const relay = host({ agents: () => listed });
 const desk = await deskWithKey();
 try {
  await openP1(desk, relay);
  const archived = stateWhere(s => s.guest?.availability === "paused");
  listed = [{ ...agents[0], archived: { at: "2026-11-20T10:00:00Z", by: "jerry" } }, ...agents.slice(1)];
  await listAgain(desk);
  await archived;
  const back = stateWhere(s => s.phase === "connected" && s.guest?.availability === undefined);
  listed = agents;
  await listAgain(desk);
  await back;
  const gone = stateWhere(s => s.guest?.availability === "paused");
  listed = agents.slice(1);
  await listAgain(desk);
  await gone;
  await desk.openAgentView({ machineID: `owner:${relay.hostID}`, session: "", paneID: "p2" }, "view-2");
  expect((await desk.state()).guest?.availability).toBeUndefined();
 } finally { desk.disconnectOwner(); relay.stop(); }
});

// ---- P2-4: the machine list counts every agent the machine lists ----

test("the machine probe counts every agent the machine lists, archived and unnamed ones too", async () => {
 const three = [
  { pane_id: "p1", terminal_id: "t1", name: "herdr-app", agent: "claude", agent_status: "working" },
  { pane_id: "p2", terminal_id: "t2", name: null, terminal_title_stripped: "release notes", agent: "codex", agent_status: "idle" },
  { pane_id: "p3", terminal_id: "t3", name: "old", agent: "claude", archived: { at: "2026-11-20T10:00:00Z", by: "jerry" } },
 ];
 const relay = host({ agents: () => three });
 try {
  expect(await probeMachine(machineOn(relay), staticKey(await generateIdentity()), statements, "x")).toEqual({ kind: "online", agents: 3 });
 } finally { relay.stop(); }
});

// ---- P3-1: a machine list's probes end with it ----

test("leaving the machine list, or its account session ending, cancels its probes and publishes nothing of them", async () => {
 const key = staticKey(await generateIdentity());
 for (const leave of ["list", "session"] as const) {
  const asked = Promise.withResolvers<void>(), closed = Promise.withResolvers<void>();
  // The host holds the list's answer: only the browser can end the probe's connection.
  const relay = host({ list: async session => { asked.resolve(); await session.readLine(); closed.resolve(); } });
  const session = new AbortController();
  const published: MachineStatus[] = [];
  const stop = probeList(async () => ({ machines: [machineOn(relay)], key }), statements, "x", (_, status) => published.push(status), { signal: session.signal });
  try {
   await asked.promise;
   const stopped = leave === "list" ? stop() : (session.abort(), null);
   await closed.promise;
   await (stopped ?? stop());
   expect(published).toEqual([]);
  } finally { void stop(); relay.stop(); }
 }
});

// ---- P3-2: the probe reads the list as the Desk does ----

test("a machine that answers agent.list with something else is a problem for the probe, not an empty machine", async () => {
 const relay = host({ list: (session, req) => answer(session, req, { result: { type: "pong", version: "0.7.0", capabilities: {} } }) });
 try {
  const status = await probeMachine(machineOn(relay), staticKey(await generateIdentity()), statements, "x");
  expect(status.kind).toBe("problem");
 } finally { relay.stop(); }
});

// ---- P3-3: refusals of an owner's scope go the way a guest's do ----

test("a key the host took in one pane doesn't hide a refusal in another: the blocked pane still says the owner answers", async () => {
 const relay = host({
  agents: () => [agents[0], { ...agents[1], agent_status: "blocked" }, agents[2]],
  other: (session, req) => {
   const pane = (req as Request & { params?: { pane_id?: string } }).params?.pane_id;
   if (req.method === "pane.send_keys" && pane === "p1") answer(session, req, { result: { type: "ok" } });
   else answer(session, req, { error: { code: "owner_forbidden", message: "no" } });
  },
 });
 const desk = await deskWithKey();
 try {
  await openP1(desk, relay);
  expect(await desk.guestMenuKey("view-1", "Enter")).toEqual({});
  await desk.openAgentView({ machineID: `owner:${relay.hostID}`, session: "", paneID: "p2" }, "view-2");
  expect(await desk.guestMenuKey("view-2", "Enter")).toEqual({ ownerAnswers: true });
 } finally { desk.disconnectOwner(); relay.stop(); }
});

test("a menu key an owner's scope refuses while the open agent asks says the owner answers", async () => {
 const relay = host({ agents: () => [{ ...agents[0], agent_status: "blocked" }, ...agents.slice(1)] });
 const desk = await deskWithKey();
 try {
  await openP1(desk, relay);
  expect(await desk.guestMenuKey("view-1", "Enter")).toEqual({ ownerAnswers: true });
 } finally { desk.disconnectOwner(); relay.stop(); }
});

// A 1x1 PNG, as herdr sends a picture: its bytes in base64 and their sha256.
const PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
async function sha256Hex(b64: string) {
 const bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
 return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), b => b.toString(16).padStart(2, "0")).join("");
}

test("an avatar is the picture asked for, as an image: its sha256 must match and its bytes must be PNG or JPEG", async () => {
 const sha = await sha256Hex(PNG_B64);
 expect(await avatarDataURL(PNG_B64, sha)).toBe(`data:image/png;base64,${PNG_B64}`);
 await expect(avatarDataURL(PNG_B64, "0".repeat(64))).rejects.toThrow("sha256");
 const text = btoa("not a picture");
 await expect(avatarDataURL(text, await sha256Hex(text))).rejects.toThrow("not an image");
 // Half a PNG signature (89 50 4E 47, then not 0D 0A 1A 0A) is not a PNG.
 const halfPng = btoa(String.fromCharCode(0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0, 1, 2, 3));
 await expect(avatarDataURL(halfPng, await sha256Hex(halfPng))).rejects.toThrow("not an image");
 // Each is the reply's fault (AvatarBytesError), malformed base64 too.
 for (const [b64, want] of [[PNG_B64, "0".repeat(64)], [text, await sha256Hex(text)], ["%%", sha]]) {
  await expect(avatarDataURL(b64!, want!)).rejects.toBeInstanceOf(AvatarBytesError);
 }
});

// #388 review: only atob's refusal of malformed base64 is the reply's fault. The page failing to
// decode or build the bytes itself is thrown as it is, and asked again.
test("a local failure decoding an avatar is not taken as bytes that are not the photo", async () => {
 const sha = await sha256Hex(PNG_B64);
 const atob0 = globalThis.atob, from0 = Uint8Array.from;
 try {
  globalThis.atob = () => { throw new RangeError("out of memory"); };
  await expect(avatarDataURL(PNG_B64, sha)).rejects.toBeInstanceOf(RangeError);
  globalThis.atob = atob0;
  Uint8Array.from = (() => { throw new RangeError("out of memory"); }) as typeof Uint8Array.from;
  await expect(avatarDataURL(PNG_B64, sha)).rejects.toBeInstanceOf(RangeError);
 } finally { globalThis.atob = atob0; Uint8Array.from = from0; }
 expect(await avatarDataURL(PNG_B64, sha)).toBe(`data:image/png;base64,${PNG_B64}`);
});

test("an owner link shows the agents' pictures and copies recent text with a source herdr's gate takes", async () => {
 const sha = await sha256Hex(PNG_B64);
 const sources: string[] = [];
 const relay = host({ other: (session, req) => {
  const params = (req as Request & { params?: { sha256?: string; source?: string; target?: string } }).params ?? {};
  // The host says it serves pictures; the picture goes only for the agent and sha256 asked for.
  if (req.method === "ping") answer(session, req, { result: { type: "pong", version: "0.9.5", capabilities: { agent_avatar: true } } });
  else if (req.method === "agent.avatar.get" && params.target === "p1" && params.sha256 === sha) answer(session, req, { result: { type: "agent_avatar_image", data_base64: PNG_B64 } });
  else if (req.method === "agent.read") {
   sources.push(params.source ?? "");
   // owner_gate.rs: recent and visible only.
   if (params.source === "recent" || params.source === "visible") answer(session, req, { result: { type: "pane_read", read: { text: "last lines" } } });
   else answer(session, req, { error: { code: "owner_forbidden", message: "no" } });
  } else answer(session, req, { error: { code: "owner_forbidden", message: "no" } });
 } });
 const desk = await deskWithKey();
 try {
  await openP1(desk, relay);
  expect(await desk.avatarImage("p1", sha)).toEqual({ url: `data:image/png;base64,${PNG_B64}` });
  expect(await desk.readAgentText("view-1", true)).toBe("last lines");
  expect(sources).toEqual(["recent"]);
 } finally { desk.disconnectOwner(); relay.stop(); }
});

test("a host that doesn't say it serves pictures isn't asked for one: its answer is that there is none", async () => {
 let asked = 0;
 const relay = host({ other: (session, req) => {
  if (req.method === "ping") answer(session, req, { result: { type: "pong", version: "0.9.0", capabilities: {} } });
  else { if (req.method === "agent.avatar.get") asked++; answer(session, req, { error: { code: "owner_forbidden", message: "no" } }); }
 } });
 const desk = await deskWithKey();
 try {
  await openP1(desk, relay);
  expect(await desk.avatarImage("p1", await sha256Hex(PNG_B64))).toEqual({ unavailable: true });
  expect(asked).toBe(0);
 } finally { desk.disconnectOwner(); relay.stop(); }
});

// herdr #521: agent.transcript takes relay_entries where ping advertises transcript_relay_entries,
// and then answers a handover as { kind: "relay", from, topic_id?, direction, text }. The Inbox's
// and a topic's pages ask for it there; a subagent's page and a herdr without the flag never do.
test("the Inbox's and a topic's transcript ask for relay entries only where the host serves them", async () => {
 for (const served of [true, false]) {
  const asked: Record<string, unknown>[] = [];
  const relay = host({ other: (session, req) => {
   const params = (req as Request & { params?: Record<string, unknown> }).params ?? {};
   if (req.method === "ping") answer(session, req, { result: { type: "pong", version: "0.9.6", capabilities: { agent_transcript: true, agent_transcript_topic: true, transcript_relay_entries: served } } });
   else if (req.method === "agent.transcript") {
    asked.push(params);
    const entries = params.relay_entries === true
     ? [{ kind: "relay", id: "r1", ts_ms: 1, from: "Board pack", topic_id: "t1", direction: "to_inbox", text: "The intro is drafted." }]
     : [{ kind: "note", id: "r1", ts_ms: 1, from: "Board pack", text: "<irc>\nThe intro is drafted." }];
    answer(session, req, { result: { type: "agent_transcript", agent: "claude", pane_id: "p1", session_id: "s", after: "1", entries, ...(params.relay_entries === true ? { relay_entries: true } : {}) } });
   } else answer(session, req, { error: { code: "owner_forbidden", message: "no" } });
  } });
  const desk = await deskWithKey();
  try {
   await openP1(desk, relay);
   const inbox = JSON.parse(await desk.chatTranscript("view-1", "", "", "", ""));
   const topic = JSON.parse(await desk.topicTranscript("view-1", "t1", "", "", ""));
   await desk.chatTranscript("view-1", "", "", "sub-1", "");
   expect(asked.map(p => p.relay_entries)).toEqual(served ? [true, true, undefined] : [undefined, undefined, undefined]);
   // The page reaches chatRelay.ts with herdr's own field names.
   expect(inbox.entries[0]).toEqual(served
    ? { kind: "relay", id: "r1", ts_ms: 1, from: "Board pack", topic_id: "t1", direction: "to_inbox", text: "The intro is drafted." }
    : { kind: "note", id: "r1", ts_ms: 1, from: "Board pack", text: "<irc>\nThe intro is drafted." });
   // herdr's relay_entries flag reaches the page too (#555): true on a page showing relays,
   // absent on one without.
   expect([inbox.relay_entries, topic.relay_entries]).toEqual(served ? [true, true] : [undefined, undefined]);
  } finally { desk.disconnectOwner(); relay.stop(); }
 }
});

// #575: the owner's up arrow on an owner link comes from the one fresh pong that opens Chat
// (guestChatAvailable): only where it says herdr records the browser's prompts as the owner's
// (owner_browser_origin); an older herdr marks them other. Never from an earlier pong.
const pong = (capabilities: Record<string, unknown>) => ({ result: { type: "pong", version: "0.9.9", capabilities: { agent_transcript: true, ...capabilities } } });

test("an owner link's Chat and its up arrow follow the same fresh pong: a host gone legacy on the same link has none", async () => {
 let capable = true;
 const relay = host({ other: (session, req) => answer(session, req, req.method === "ping" ? pong({ owner_browser_origin: capable }) : { error: { code: "owner_forbidden", message: "no" } }) });
 const desk = await deskWithKey();
 try {
  await openP1(desk, relay);
  expect(await desk.guestChatAvailable("view-1")).toEqual({ available: true, ownerOrigin: true });
  // The host's herdr rolled back; the link stays, its last pong said capable.
  capable = false;
  await desk.openAgentView({ machineID: `owner:${relay.hostID}`, session: "", paneID: "p1" }, "view-2");
  expect(await desk.guestChatAvailable("view-2")).toEqual({ available: true, ownerOrigin: false });
 } finally { desk.disconnectOwner(); relay.stop(); }
});

test("guestChatAvailable forwards transcript_agy only when ping advertises it", async () => {
 let agy = true;
 const relay = host({ other: (session, req) => answer(session, req, req.method === "ping" ? pong(agy ? { transcript_agy: true } : {}) : { error: { code: "owner_forbidden", message: "no" } }) });
 const desk = await deskWithKey();
 try {
  await openP1(desk, relay);
  expect(await desk.guestChatAvailable("view-1")).toEqual({ available: true, ownerOrigin: false, transcriptAgy: true });
  agy = false;
  expect(await desk.guestChatAvailable("view-1")).toEqual({ available: true, ownerOrigin: false });
 } finally { desk.disconnectOwner(); relay.stop(); }
});

test("guestChatAvailable forwards transcript_claude and transcript_codex only when ping advertises them", async () => {
 let caps: Record<string, boolean> = { transcript_claude: true, transcript_codex: true };
 const relay = host({ other: (session, req) => answer(session, req, req.method === "ping" ? pong(caps) : { error: { code: "owner_forbidden", message: "no" } }) });
 const desk = await deskWithKey();
 try {
  await openP1(desk, relay);
  expect(await desk.guestChatAvailable("view-1")).toEqual({ available: true, ownerOrigin: false, transcriptClaude: true, transcriptCodex: true });
  caps = { transcript_claude: true };
  expect(await desk.guestChatAvailable("view-1")).toEqual({ available: true, ownerOrigin: false, transcriptClaude: true });
  caps = { transcript_codex: true };
  expect(await desk.guestChatAvailable("view-1")).toEqual({ available: true, ownerOrigin: false, transcriptCodex: true });
  caps = {};
  expect(await desk.guestChatAvailable("view-1")).toEqual({ available: true, ownerOrigin: false });
 } finally { desk.disconnectOwner(); relay.stop(); }
});

test("an owner's page takes commands only when ping advertises agent_commands, and runs them in its own pane", async () => {
 let caps: Record<string, boolean> = { agent_commands: true };
 const asked: unknown[] = [];
 const relay = host({ other: (session, req) => {
  if (req.method === "ping") { answer(session, req, pong(caps)); return; }
  if (req.method !== "agent.commands.run") { answer(session, req, { error: { code: "owner_forbidden", message: "no" } }); return; }
  asked.push(req.params);
  answer(session, req, { result: { type: "agent_command_run", status: "done", output: "38% used", current: {} } });
 } });
 const desk = await deskWithKey();
 try {
  await openP1(desk, relay);
  expect(await desk.guestChatAvailable("view-1")).toEqual({ available: true, ownerOrigin: false, agentCommands: true });
  expect(await desk.runAgentCommand("view-1", "/usage")).toMatchObject({ status: "done", output: "38% used" });
  expect(asked).toEqual([{ target: "p1", command: "/usage" }]);
  caps = {};
  expect(await desk.guestChatAvailable("view-1")).toEqual({ available: true, ownerOrigin: false });
 } finally { desk.disconnectOwner(); relay.stop(); }
});

test("an owner's page with terminal access signs its agent in, and opens only secure sign-in pages", async () => {
 const asked: unknown[] = [];
 const signin = { id: "signin_1", provider: "anthropic", state: "waiting", url: "https://claude.ai/oauth" };
 const waiting = [{ pane_id: "p1", name: "planner", agent: "omp", agent_status: "blocked", setup_required: { reason: "sign_in" } }];
 const relay = host({ scope: () => "terminal", agents: () => waiting, other: (session, req) => {
  if (req.method === "ping") { answer(session, req, pong({ agent_signin: true })); return; }
  if (!req.method.startsWith("agent.signin.")) { answer(session, req, { error: { code: "owner_forbidden", message: "no" } }); return; }
  asked.push([req.method, req.params]);
  if (req.method === "agent.signin.options") answer(session, req, { result: { type: "agent_signin_options", providers: [{ id: "anthropic", name: "Anthropic", kind: "browser" }] } });
  else if (req.method === "agent.signin.status") answer(session, req, { result: { type: "agent_signin" } });
  else answer(session, req, { result: { type: "agent_signin", signin } });
 } });
 const opened: string[] = [];
 const identities = new MemoryIdentityStore();
 await identities.add(await generateIdentity());
 const desk = createGuestDesk({ identities, grants: new MemoryGrantStore(), owner: new MemoryOwnerHint(), webSocket: url => new WebSocket(url), openWindow: url => { opened.push(url); } });
 try {
  const listed = boardOf(relay);
  await openP1(desk, relay);
  expect((await listed).board.sections.flatMap(s => s.rows).map(r => r.setupRequired)).toEqual(["sign_in"]);
  expect(await desk.guestChatAvailable("view-1")).toMatchObject({ agentSignin: true });
  expect(await desk.agentSigninOptions("view-1")).toEqual([{ id: "anthropic", name: "Anthropic", kind: "browser" }]);
  expect(await desk.agentSigninStart("view-1", "anthropic")).toEqual(signin);
  expect(await desk.agentSigninSubmit("view-1", "signin_1", "a code")).toEqual(signin);
  expect(await desk.agentSigninStatus("view-1")).toBeNull();
  await desk.agentSigninCancel("view-1", "signin_1");
  expect(asked).toEqual([
   ["agent.signin.options", { target: "p1" }],
   ["agent.signin.start", { target: "p1", provider: "anthropic" }],
   ["agent.signin.submit", { target: "p1", signin_id: "signin_1", value: "a code" }],
   ["agent.signin.status", { target: "p1" }],
   ["agent.signin.cancel", { target: "p1", signin_id: "signin_1" }],
  ]);
  await expect(desk.openAgentSignin("view-1", "signin_1", "http://claude.ai/oauth")).rejects.toThrow("secure");
  await desk.openAgentSignin("view-1", "signin_1", signin.url);
  expect(opened).toEqual([signin.url]);
 } finally { desk.disconnectOwner(); relay.stop(); }
});

test("an owner's page with chat access only has no sign-in", async () => {
 const relay = host({ other: (session, req) => { answer(session, req, pong({ agent_signin: true })); } });
 const desk = await deskWithKey();
 try {
  await openP1(desk, relay);
  expect(await desk.guestChatAvailable("view-1")).not.toHaveProperty("agentSignin");
  await expect(desk.agentSigninStart("view-1", "anthropic")).rejects.toThrow("can't sign in");
 } finally { desk.disconnectOwner(); relay.stop(); }
});

// #584: in page order. The view's first Chat check meets a failed ping and throws (no pong said
// Chat is unsupported); the owner's Refresh asks again, and that pong opens Chat with the arrow.
test("an owner link whose first Chat check failed has Chat and the up arrow from Refresh's check", async () => {
 // Every ping fails until the host recovers; then every pong is capable.
 let recovered = false;
 const relay = host({ other: (session, req) => {
  if (req.method === "ping") answer(session, req, recovered ? pong({ owner_browser_origin: true }) : { error: { code: "internal", message: "try again" } });
  else if (req.method === "agent.transcript") answer(session, req, { result: { type: "agent_transcript", agent: "omp", pane_id: "p1", session_id: "s", after: "1", entries: [] } });
  else answer(session, req, { error: { code: "owner_forbidden", message: "no" } });
 } });
 const desk = await deskWithKey();
 try {
  await openP1(desk, relay);
  await expect(desk.guestChatAvailable("view-1")).rejects.toThrow("try again");
  recovered = true;
  expect(await desk.guestChatAvailable("view-1")).toEqual({ available: true, ownerOrigin: true });
  expect(JSON.parse(await desk.chatTranscript("view-1", "", "", "", ""))).toMatchObject({ session_id: "s", entries: [] });
 } finally { desk.disconnectOwner(); relay.stop(); }
});

test("an owner link's terminal-only agent opens without waiting on a ping", async () => {
 // A ping is held, never answered: opening the agent must not be waiting on it.
 const pinged = Promise.withResolvers<"pinged">();
 const relay = host({ other: (session, req) => { if (req.method === "ping") pinged.resolve("pinged"); else answer(session, req, { error: { code: "owner_forbidden", message: "no" } }); } });
 const desk = await deskWithKey();
 try {
  const listed = boardOf(relay);
  await desk.connectOwner(machineOn(relay), statements, "x", new AbortController().signal);
  await listed;
  const opened = desk.openAgentView({ machineID: `owner:${relay.hostID}`, session: "", paneID: "p1" }, "view-1").then(view => view.harness);
  expect(await Promise.race([opened, pinged.promise])).toBe("claude");
 } finally { desk.disconnectOwner(); relay.stop(); }
});

test("a guest's Chat never has the owner's up arrow, whatever the host's pong says", async () => {
 const relay = startRelay({
  async serve(_conn, handshake) {
   const session = (await handshake()).reply({ ok: true, guest_id: "grant-1", features: { multi_request: true } });
   for (;;) {
    const line = await session.readLine();
    if (line === null) return;
    const req = JSON.parse(line) as Request;
    if (req.method === "agent.list") answer(session, req, { result: { type: "agent_list", agents: [{ pane_id: "p1", terminal_id: "t1", name: "Worker", agent: "omp" }] } });
    else if (req.method === "ping") answer(session, req, pong({ owner_browser_origin: true }));
    else answer(session, req, { error: { code: "forbidden", message: "no" } });
   }
  },
 });
 const identities = new MemoryIdentityStore();
 await identities.add(await generateIdentity());
 const grants = new MemoryGrantStore();
 await grants.put({ guestID: "grant-1", guestName: "visitor", machineLabel: "Machine", ownerName: "Owner", agentName: "Worker", agentTarget: "t1",
  endpoint: { relay: relay.url, hostID: relay.hostID, hostPublicKey: relay.hostPublic }, acceptedAt: new Date() });
 const desk = createGuestDesk({ identities, grants, owner: new MemoryOwnerHint(), webSocket: url => new WebSocket(url) });
 const id = `${relay.hostID}/grant-1`;
 const listed = Promise.withResolvers<void>();
 const off = events.boardChanged.on(b => { if (b?.machineID === `guest:${id}`) { off(); listed.resolve(); } });
 try {
  await desk.connectGuest(id);
  await listed.promise;
  await desk.openAgentView({ machineID: `guest:${id}`, session: "", paneID: "p1" }, "view-1");
  expect(await desk.guestChatAvailable("view-1")).toEqual({ available: true, ownerOrigin: false });
 } finally { off(); await desk.forgetGuestConnection(id); relay.stop(); }
});

// herdr 31bd88e6 answers cursor_expired for a cursor read before its update. On the web the
// desk's rejection is the same "herdr: cursor_expired: …" as the desktop's, so the page's live
// read (readLive) starts the Inbox and a topic over from their newest page; an older page's
// rejection is one the page stops paging on (cursorExpired).
test("the web desk's cursor_expired starts the Inbox and a topic over from their newest page", async () => {
 const asked: Record<string, unknown>[] = [];
 const relay = host({ other: (session, req) => {
  const params = (req as Request & { params?: Record<string, unknown> }).params ?? {};
  if (req.method === "ping") answer(session, req, { result: { type: "pong", version: "0.9.6", capabilities: { agent_transcript: true, agent_transcript_topic: true } } });
  else if (req.method === "agent.transcript") {
   asked.push(params);
   if (params.after !== undefined || params.before !== undefined) answer(session, req, { error: { code: "cursor_expired", message: "the transcript changed under this cursor; reload the newest page" } });
   else answer(session, req, { result: { type: "agent_transcript", agent: "omp", pane_id: "p1", session_id: "s", after: "2", entries: [{ kind: "reply", id: "n1", ts_ms: 2, text: "The newest page" }] } });
  } else answer(session, req, { error: { code: "owner_forbidden", message: "no" } });
 } });
 const desk = await deskWithKey();
 try {
  await openP1(desk, relay);
  const held = { after: "1", session_id: "s", entries: [{ kind: "reply", id: "old", ts_ms: 1, text: "Projected before the update" }] };
  for (const read of [
   (after: string) => desk.chatTranscript("view-1", after, "", "", after ? "b0" : ""),
   (after: string) => desk.topicTranscript("view-1", "t1", after, "", after ? "b0" : ""),
  ]) {
   const live = await readLive(held, () => ({ entries: held.entries, hasOlder: true }), async after => JSON.parse(await read(after)), () => true);
   expect([live!.reset, live!.entries.map(e => e.id)]).toEqual([true, ["n1"]]);
  }
  expect(asked.map(p => [p.after ?? "", p.topic ?? ""])).toEqual([["1", ""], ["", ""], ["1", "t1"], ["", "t1"]]);
  for (const older of [desk.chatTranscript("view-1", "", "b0", "", ""), desk.topicTranscript("view-1", "t1", "", "b0", "")]) {
   expect(cursorExpired(await older.then(() => null, (error: unknown) => error))).toBe(true);
  }
 } finally { desk.disconnectOwner(); relay.stop(); }
});

// #369 review, on the web: the desk decides at agent.avatar.get, by type, and says it as its
// result. herdr's answers (an error reply, a result of another type, a data_base64 that is not
// the photo's bytes, a number among them) are { unavailable }; a socket closed under the ask is
// an error.
test("the web desk answers herdr's refusals as unavailable and throws for a failure on the way", async () => {
 const sha = await sha256Hex(PNG_B64);
 const relay = host({ other: (session, req) => {
  const target = (req as Request & { params?: { target?: string } }).params?.target;
  if (req.method === "ping") answer(session, req, { result: { type: "pong", version: "0.9.5", capabilities: { agent_avatar: true } } });
  else if (req.method !== "agent.avatar.get") answer(session, req, { error: { code: "owner_forbidden", message: "no" } });
  else if (target === "refused") answer(session, req, { error: { code: "not_found", message: "avatar not found" } });
  else if (target === "wrong-type") answer(session, req, { result: { type: "pong", version: "0.9.5" } });
  else if (target === "numeric") answer(session, req, { result: { type: "agent_avatar_image", data_base64: 12345 } });
  else if (target === "not-the-photo") answer(session, req, { result: { type: "agent_avatar_image", data_base64: btoa("not a picture") } });
  else if (target === "photo") answer(session, req, { result: { type: "agent_avatar_image", data_base64: PNG_B64 } });
  else session.conn.close(4503, "host_offline");
 } });
 const desk = await deskWithKey();
 try {
  await openP1(desk, relay);
  for (const target of ["refused", "wrong-type", "numeric", "not-the-photo"]) expect([target, await desk.avatarImage(target, sha)]).toEqual([target, { unavailable: true }]);
  await expect(desk.avatarImage("closed", sha)).rejects.toThrow();
  // #381 review: the page's own Web Crypto failing once while it checks the photo is no answer of
  // herdr's: thrown, and the next ask loads it.
  const png = Uint8Array.from(atob(PNG_B64), c => c.charCodeAt(0));
  const digest = crypto.subtle.digest.bind(crypto.subtle);
  let failOnce = true;
  crypto.subtle.digest = ((algorithm: AlgorithmIdentifier, data: BufferSource) => {
   const bytes = data instanceof Uint8Array ? data : new Uint8Array(data as ArrayBuffer);
   if (failOnce && bytes.length === png.length && bytes.every((b, i) => b === png[i])) {
    failOnce = false;
    return Promise.reject(new DOMException("The operation failed for an operation-specific reason", "OperationError"));
   }
   return digest(algorithm, data);
  }) as typeof crypto.subtle.digest;
  try {
   await expect(desk.avatarImage("photo", sha)).rejects.toThrow("operation-specific");
   expect(await desk.avatarImage("photo", sha)).toEqual({ url: `data:image/png;base64,${PNG_B64}` });
  } finally { crypto.subtle.digest = digest; }
 } finally { desk.disconnectOwner(); relay.stop(); }
}, 20_000);

// More pictures, so failed and loaded ones can be told apart.
const PNG_B64_B = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNQSDjwHwAEJAJA6qdhxgAAAABJRU5ErkJggg==";
const PNG_B64_C = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGM44KDwHwAFBAIgRs3qLwAAAABJRU5ErkJggg==";

// #335 review: a list can move a picture to another pane, and herdr answers not_found for the old
// one. After an outage or the relay's backoff the page may still draw the board from before (an
// obsolete render) while the new list's board asks for the picture where it is now: the old
// agent's ask, in flight or failed, must not stand for the new one's. A picture that failed where
// it still is gets asked again once the link is back up; one that loaded is never fetched again.
test("an owner link back up asks for a moved picture where the new list has it, whatever the board before asks; failures are asked again, loaded pictures shared", async () => {
 const pictures: Record<string, string> = { A: PNG_B64, B: PNG_B64_B, C: PNG_B64_C };
 const sha: Record<string, string> = {};
 for (const [name, b64] of Object.entries(pictures)) sha[name] = await sha256Hex(b64);
 /** Agent n (pane pn, terminal tn, which the page asks for its picture by) with picture name. */
 const agent = (n: number, picture?: string) => ({ pane_id: `p${n}`, terminal_id: `t${n}`, name: `agent-${n}`, agent: "claude", ...(picture ? { avatar: { style: "image", sha256: sha[picture] } } : {}) });
 // The host has each picture for its agent only, as "terminal picture": herdr answers not_found
 // for any other pair.
 let listed = [agent(1, "B"), agent(2, "A"), agent(3), agent(4, "C")], has = new Set(["t2 A"]);
 let ends: [number, string] | null = null, clock = Date.now();
 const fetched: Record<string, number> = {};
 const relay = host({
  agents: () => listed,
  ends: () => ends,
  other: (session, req) => {
   const params = (req as Request & { params?: { target?: string; sha256?: string } }).params ?? {};
   if (req.method === "ping") answer(session, req, { result: { type: "pong", version: "0.9.5", capabilities: { agent_avatar: true } } });
   else if (req.method !== "agent.avatar.get") answer(session, req, { error: { code: "owner_forbidden", message: "no" } });
   else {
    const picture = Object.keys(sha).find(name => sha[name] === params.sha256) ?? "?", asked = `${params.target} ${picture}`;
    fetched[asked] = (fetched[asked] ?? 0) + 1;
    if (has.has(asked)) answer(session, req, { result: { type: "agent_avatar_image", data_base64: pictures[picture] } });
    else answer(session, req, { error: { code: "not_found", message: "avatar not found" } });
   }
  },
 });
 const desk = await deskWithKey(undefined, () => clock);
 const avatarImage = Desk.avatarImage;
 Desk.avatarImage = (target, sha256) => desk.avatarImage(target, sha256);
 /** A render's ask for agent n's picture, as avatarFace makes it: what is known, else a fetch. */
 const ask = (n: number, picture: string) => {
  const a: Avatar = { kind: "image", target: `t${n}`, sha256: sha[picture] };
  const known = knownPhoto(a);
  return known === undefined ? loadPhoto(a) : Promise.resolve(known);
 };
 const untrack = trackPhotoConnections(events);
 /** The relay ends the open session and every new one with close, until a list hears it. */
 const relayEnds = async (close: [number, string], heard: (s: ConnState) => boolean) => {
  const state = stateWhere(heard);
  ends = close;
  await listAgain(desk).catch(() => {});
  return state;
 };
 /** The backoff ends and the relay lets connects through: a fresh session lists now. */
 const recover = async () => {
  const back = boardOf(relay);
  ends = null;
  clock += 15_000;
  await listAgain(desk).catch(() => {});
  await back;
 };
 const url = (picture: string) => `data:image/png;base64,${pictures[picture]}`;
 try {
  await openP1(desk, relay);
  expect(await Promise.all([ask(1, "B"), ask(2, "A"), ask(4, "C")])).toEqual([null, url("A"), null]);
  expect(fetched).toEqual({ "t1 B": 1, "t2 A": 1, "t4 C": 1 });

  // The machine goes offline, then the relay holds this network's connects back: having listed,
  // the link stays "connected" while it waits, and the failures stand.
  await relayEnds([4503, "host_offline"], s => s.phase === "error");
  expect((await relayEnds([4429, "rate_limited"], s => s.guest?.availability === "reconnecting")).phase).toBe("connected");
  expect(await Promise.all([ask(1, "B"), ask(4, "C")])).toEqual([null, null]);

  // Back, B is on agent 3. The board from before asks t1 and t4 first; the new board asks t3 for B
  // while t1's ask is still out, and gets it. C, still where the host has none, fails again.
  listed = [agent(1), agent(2, "A"), agent(3, "B"), agent(4, "C")];
  has = new Set(["t2 A", "t3 B"]);
  await recover();
  const [, stale, moved, loaded] = await Promise.all([ask(1, "B"), ask(4, "C"), ask(3, "B"), ask(2, "A")]);
  expect([stale, moved, loaded]).toEqual([null, url("B"), url("A")]);
  expect(fetched).toEqual({ "t1 B": 2, "t2 A": 1, "t4 C": 2, "t3 B": 1 });

  // The relay's backoff alone, from a link that was up, is as much an interruption. Back, C is on
  // agent 1 as well as 4, and agent 5 shows A. The board from before asks t4 first and fails; the
  // new one asks t1 for C all the same. A, loaded already, is not fetched for agent 5.
  expect((await relayEnds([4429, "rate_limited"], s => s.guest?.availability === "reconnecting")).phase).toBe("connected");
  listed = [agent(1, "C"), agent(2, "A"), agent(3, "B"), agent(4, "C"), agent(5, "A")];
  has = new Set(["t2 A", "t3 B", "t1 C", "t5 A"]);
  await recover();
  expect(await ask(4, "C")).toBeNull();
  expect(await ask(1, "C")).toBe(url("C"));
  // The next render: agent 4's C is the one agent 1's ask loaded.
  expect(await Promise.all([ask(4, "C"), ask(5, "A"), ask(3, "B")])).toEqual([url("C"), url("A"), url("B")]);
  expect(fetched).toEqual({ "t1 B": 2, "t2 A": 1, "t4 C": 3, "t3 B": 1, "t1 C": 1 });
 } finally {
  untrack();
  Desk.avatarImage = avatarImage;
  desk.disconnectOwner(); relay.stop();
 }
}, 20_000);

// One more picture, asked for nowhere else in this file.
const PNG_B64_D = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGMQWBDwHwADxAIAsKf0fQAAAABJRU5ErkJggg==";

// #335 review: the relay closing the socket under an ask (4503 host_offline) says nothing of the
// picture. The next render asks again, with no state between to mark the link down and up.
test("an ask whose socket the relay closed is asked again on the next render, the link up throughout", async () => {
 const sha = await sha256Hex(PNG_B64_D);
 let asks = 0;
 const relay = host({
  agents: () => [{ ...agents[0], avatar: { style: "image", sha256: sha } }],
  other: (session, req) => {
   if (req.method === "ping") answer(session, req, { result: { type: "pong", version: "0.9.5", capabilities: { agent_avatar: true } } });
   else if (req.method !== "agent.avatar.get") answer(session, req, { error: { code: "owner_forbidden", message: "no" } });
   else if (++asks === 1) session.conn.close(4503, "host_offline");
   else answer(session, req, { result: { type: "agent_avatar_image", data_base64: PNG_B64_D } });
  },
 });
 const desk = await deskWithKey();
 const avatarImage = Desk.avatarImage;
 Desk.avatarImage = (target, sha256) => desk.avatarImage(target, sha256);
 const a: Avatar = { kind: "image", target: "t1", sha256: sha };
 const heard: ConnState[] = [];
 try {
  await openP1(desk, relay);
  const off = events.stateChanged.on(s => { heard.push(s); });
  try {
   expect(await loadPhoto(a)).toBeNull();
   expect(knownPhoto(a)).toBeUndefined();
   expect(await loadPhoto(a)).toBe(`data:image/png;base64,${PNG_B64_D}`);
  } finally { off(); }
  expect({ asks, states: await ownStates(desk, heard) }).toEqual({ asks: 2, states: [] });
 } finally {
  Desk.avatarImage = avatarImage;
  desk.disconnectOwner(); relay.stop();
 }
}, 20_000);

// The reviewer's case: an authenticated host that has no agent.prompt (unknown_method).
test("an agent prompt the host has no method for definitely failed: the send's text comes back, not consumed", async () => {
 const relay = host({ other: (session, req) => answer(session, req, req.method === "ping"
  ? { result: { type: "pong", version: "0.9.8", protocol: 7, capabilities: {} } }
  : { error: { code: "unknown_method", message: `unknown method ${req.method}` } }) });
 const desk = await deskWithKey();
 const kept = new Map<string, string>();
 const store: DraftStore = { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => { kept.set(k, v); }, removeItem: (k) => { kept.delete(k); } };
 const draft = new ComposerDrafts(() => store, () => store, "move", () => null).pane("p1");
 try {
  await openP1(desk, relay);
  draft.attach({ showField() {}, unsentChanged() {}, olderChanged() {} });
  draft.saveDraft("make deploy");
  const send = draft.reserve("make deploy");
  const sent = send.dispatch(() => desk.chatPrompt("view-1", "make deploy"));
  expect(await sent.catch((e: unknown) => e)).toBeInstanceOf(ErrUnsupported);
  expect(draft.draft()).toBe("make deploy");
 } finally { desk.disconnectOwner(); relay.stop(); }
});

test("R2 P2 #3: loopback Web Owner Desk rejects a second agent on a pruned host until reapproved", async () => {
 const relay = host();
 const desk = await deskWithKey();
 const session = new AbortController();
 try {
  forgetChats();
  const listed = boardOf(relay);
  await desk.connectOwner(machineOn(relay), statements, "Chrome", session.signal);
  await listed;
  const hostKey = `owner:${relay.hostID}`;
  const firstTarget = { machineID: hostKey, session: "", paneID: "p1" };
  const secondTarget = { machineID: hostKey, session: "", paneID: "p2" };
  const thirdTarget = { machineID: hostKey, session: "", paneID: "p3" };

  // First agent opens before roster prune.
  const firstToken = beginChatWrite("web-owner", firstTarget);
  await desk.openAgentView(firstTarget, "v-first");

  // Roster refresh removes this host.
  pruneChatMachines("web-owner", new Set(["owner:other-approved-host"]));
  const firstCommitted = commitChatWrite(firstToken, {
   page: { after: "a1", session_id: "s1", entries: [] },
   entries: [{ kind: "reply", id: "r1", ts_ms: 1, text: "FIRST_AGENT_SECRET" }],
   oldestCursor: undefined,
  });
  expect(firstCommitted).toBe(false);

  // Opening a second agent on the SAME removed host right afterward must NOT admit cache writes.
  const secondToken = beginChatWrite("web-owner", secondTarget);
  await desk.openAgentView(secondTarget, "v-second");
  const secondCommitted = commitChatWrite(secondToken, {
   page: { after: "a2", session_id: "s2", entries: [] },
   entries: [{ kind: "reply", id: "r2", ts_ms: 2, text: "SECOND_AGENT_SECRET" }],
   oldestCursor: undefined,
  });
  expect(secondCommitted).toBe(false);
  expect(recallChat("web-owner", secondTarget)).toBeUndefined();

  // Reapproving the host in a subsequent prune allows fresh writes while keeping old tokens rejected.
  pruneChatMachines("web-owner", new Set(["owner:other-approved-host", hostKey]));
  expect(commitChatWrite(firstToken, { page: { after: "a1b", session_id: "s1", entries: [] }, entries: [], oldestCursor: undefined })).toBe(false);
  expect(commitChatWrite(secondToken, { page: { after: "a2b", session_id: "s2", entries: [] }, entries: [], oldestCursor: undefined })).toBe(false);

  const thirdToken = beginChatWrite("web-owner", thirdTarget);
  await desk.openAgentView(thirdTarget, "v-third");
  const thirdCommitted = commitChatWrite(thirdToken, {
   page: { after: "a3", session_id: "s3", entries: [] },
   entries: [{ kind: "reply", id: "r3", ts_ms: 3, text: "THIRD_REAPPROVED" }],
   oldestCursor: undefined,
  });
  expect(thirdCommitted).toBe(true);
  expect(recallChat("web-owner", thirdTarget)?.entries[0]?.text).toBe("THIRD_REAPPROVED");
 } finally {
  forgetChats();
  session.abort();
  desk.disconnectOwner();
  relay.stop();
 }
});

test("R2 P3 #4: Web owner sign-out with an open link sweeps legacy storage once while clearing terminal screens, and non-account disconnect still clears web-owner", async () => {
 let sweeps = 0;
 const savedLocal = Reflect.get(globalThis, "localStorage");
 const savedSession = Reflect.get(globalThis, "sessionStorage");
 Reflect.set(globalThis, "localStorage", undefined);
 Reflect.set(globalThis, "sessionStorage", {
  get length() { sweeps++; return 0; },
  key: () => null,
  removeItem: () => {},
 });
 const relay = host();
 const desk = await deskWithKey();
 const offIdle = events.stateChanged.on(s => {
  if (s.phase === "idle") {
   forgetChatsOnIdle();
   forgetScreens();
  }
 });
 try {
  forgetChats();
  forgetScreens();
  const fakeFetch: typeof fetch = (async (input: string | URL | Request) => {
   const url = String(input);
   if (url.endsWith("/v1/auth/refresh")) {
    return new Response(JSON.stringify({
     account_id: "acct-1",
     access_token: "a1." + "a".repeat(22) + "." + "b".repeat(43),
     access_expires_in: 3600,
    }), { status: 200, headers: { "content-type": "application/json" } });
   }
   return new Response(null, { status: 204 });
  }) as typeof fetch;
  const account = new WebAccount(fakeFetch, "https://accounts.example", Date.now, null);
  await account.check();
  observeAccountChatState(true);

  const work = new OwnerWork<EnvelopeMachine>();
  account.onSessionChange(() => { observeAccountChatState(!!account.current); });
  followSession(account, {
   end: () => {
    withoutIdleChatClear(() => {
     work.end(() => ({ approval: false, listRefresh: false, probes: false, link: null }));
    });
   },
   startOver: () => {},
   restored: () => {},
  });

  const listed = boardOf(relay);
  await desk.connectOwner(machineOn(relay), statements, "Chrome", work.signal!);
  await listed;
  const ownerTarget = { machineID: `owner:${relay.hostID}`, session: "", paneID: "p1" };
  commitChatWrite(beginChatWrite("web-owner", ownerTarget), {
   page: { after: "a1", session_id: "s1", entries: [] },
   entries: [{ kind: "reply", id: "r1", ts_ms: 1, text: "WEB_OWNER_SECRET" }],
   oldestCursor: undefined,
  });
  rememberScreen(ownerTarget, "SECRET_TERMINAL_SCREEN", 80, 24);

  // Sign out with an open Web owner link -> MUST sweep legacy storage exactly ONCE and clear BOTH chat and terminal screens!
  sweeps = 0;
  const finishSignOut = beginAccountSignOutChatClear(true);
  try {
   await account.signOut();
  } finally {
   finishSignOut(false);
  }
  const sweepsForSignOut = sweeps;
  expect(sweepsForSignOut).toBe(1);
  expect(recallChat("web-owner", ownerTarget)).toBeUndefined();
  expect(recallScreen(ownerTarget)).toBeUndefined();

  // A non-account-teardown owner disconnect / idle transition MUST still clear web-owner properly!
  const standaloneSession = new AbortController();
  const listed2 = boardOf(relay);
  await desk.connectOwner(machineOn(relay), statements, "Chrome", standaloneSession.signal);
  await listed2;
  commitChatWrite(beginChatWrite("web-owner", ownerTarget), {
   page: { after: "a2", session_id: "s2", entries: [] },
   entries: [{ kind: "reply", id: "r2", ts_ms: 2, text: "NON_ACCOUNT_SECRET" }],
   oldestCursor: undefined,
  });
  sweeps = 0;
  desk.disconnectOwner();
  expect(sweeps).toBe(1);
  expect(recallChat("web-owner", ownerTarget)).toBeUndefined();
 } finally {
  offIdle();
  forgetChats();
  forgetScreens();
  desk.disconnectOwner();
  relay.stop();
  Reflect.set(globalThis, "localStorage", savedLocal);
  Reflect.set(globalThis, "sessionStorage", savedSession);
 }
});

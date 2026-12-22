import { afterEach, expect, test } from "bun:test";
import { APP_LINK_PREFIX, decodeInviteJSON, resolveInvite, validFolderName, validLabel, validTarget, type SealedInviteFetch } from "../src/webguest/invite";
import { GuestError } from "../src/webguest/errors";
import { createGuestDesk, guestList, pageAccess, pageFeatures, syncedSharesOf } from "../src/web/desk";
import { generateIdentity, MemoryIdentityStore } from "../src/webguest/identity";
import { MemoryGrantStore, MemoryOwnerHint } from "../src/web/storage";
import { setLink } from "../src/web/link";
import { NO_MEMBER_TERMINAL } from "../src/web/view";
import { events } from "../src/web/events";
import { startRelay, type HostSession, type TestRelay } from "./webguestResponder";
import { shareBody } from "../src/web/shares";
import { AGENT_TO_OWNER, Inbox, projectGuestPage, type GramInfo } from "../src/web/gramInbox";
import { folderLiveMembers, folderRowMenu } from "../src/web/agentActionsDesk";
import { folderGramMembers, folderGramRecipient, sameFolderScope } from "../src/folderGram";
import { grantFolderDetail, sharePeople, type Guest } from "../src/settingsGuests";
import { folderShareSummary } from "../src/guestShare";
import type { Groups } from "../src/web/board";

const b64url = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");
const now = 1800000000 * 1000;
const offline: SealedInviteFetch = async () => { throw new Error("offline"); };
const kindOf = async (p: Promise<unknown>) => {
 try { await p; return "accepted"; } catch (e) { return e instanceof GuestError ? e.kind : String(e); }
};

test("folder invite decodes cleanly and enforces strict XOR against agent_name", async () => {
 const encoded = (size: number) => b64url(new Uint8Array(size).fill(7));
 const base = (): Record<string, unknown> => ({
  v: 1, relay: "https://relay.example/base", host_id: encoded(16), host_pub: encoded(32),
  invite_id: encoded(16), secret: encoded(32), machine_label: "Studio", owner_name: "Jerry",
  guest_name: "nike", expires_unix: now / 1000 + 60,
 });
 const encode = (m: Record<string, unknown>) => APP_LINK_PREFIX + b64url(new TextEncoder().encode(JSON.stringify(m)));

 // Valid folder invite with agent_name null or absent.
 for (const agentVal of [null, undefined]) {
  const m = base();
  m.folder_id = "fld_lenscale";
  m.folder_name = "lenscale";
  if (agentVal === null) m.agent_name = null;
  const inv = await resolveInvite(encode(m), { now, fetchSealed: offline });
  expect(inv.isFolder).toBe(true);
  expect(inv.folderID).toBe("fld_lenscale");
  expect(inv.folderName).toBe("lenscale");
  expect(inv.agentName).toBe("");
  expect(inv.displayTitle).toBe("lenscale");
  expect(JSON.stringify(inv)).not.toContain(encoded(32));
 }

 // folder_name is optional (session.go/invite.go agree): the title falls back to the folder id.
 const unnamed = await resolveInvite(encode({ ...base(), folder_id: "fld_1" }), { now, fetchSealed: offline });
 expect(unnamed.isFolder).toBe(true);
 expect(unnamed.displayTitle).toBe("fld_1");

 // Strict XOR and invalid folder field rejections.
 const badPayloads: Record<string, unknown>[] = [
  { ...base(), agent_name: "enyo", folder_id: "fld_1", folder_name: "lenscale" },
  { ...base(), agent_name: "enyo", folder_name: "lenscale" },
  { ...base() },
  { ...base(), folder_name: "lenscale" },
  { ...base(), folder_id: "   ", folder_name: "lenscale" },
  { ...base(), folder_id: "fld\x07", folder_name: "lenscale" },
  { ...base(), folder_id: "f".repeat(129), folder_name: "lenscale" },
  { ...base(), folder_id: "fld_1", folder_name: "   " },
  { ...base(), folder_id: "fld_1", folder_name: "x".repeat(129) },
 ];
 for (const bad of badPayloads) {
  expect(await kindOf(resolveInvite(encode(bad), { now, fetchSealed: offline }))).toBe("not_invite");
 }
});

test("folder invite decodeInviteJSON 300-case deterministic seeded fuzz enforces strict XOR", () => {
 // Mulberry32 deterministic PRNG.
 let seed = 0x870f01d >>> 0;
 const next = () => {
  seed = (seed + 0x6d2b79f5) >>> 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
 };
 const pick = <T,>(arr: readonly T[]): T => arr[Math.floor(next() * arr.length)]!;
 const encoded = (size: number) => b64url(new Uint8Array(size).fill(5));
 const secret = encoded(32);

 const agents = ["", " ", "enyo", "bad\nname", "bad\u200b", "a".repeat(128), "a".repeat(129)];
 const ids = ["", " ", "fld_1", " fld_1", "fld\x00", "fld\u200d", "f".repeat(256), "f".repeat(257)];
 const names = ["", "   ", "lenscale", "Team A", "bad\tname", "bad\u200bname", "n".repeat(128), "n".repeat(129)];

 let validFolders = 0;
 let validAgents = 0;
 for (let i = 0; i < 300; i++) {
  const m: Record<string, unknown> = {
   v: 1, relay: "https://relay.example/base", host_id: encoded(16), host_pub: encoded(32),
   invite_id: encoded(16), secret, machine_label: "Studio", owner_name: "Jerry",
   guest_name: "nike", expires_unix: now / 1000 + 60,
  };
  if (next() < 0.5) m.agent_name = pick(agents);
  else if (next() < 0.25) m.agent_name = null;
  if (next() < 0.5) m.folder_id = pick(ids);
  if (next() < 0.5) m.folder_name = pick(names);
  if (next() < 0.1) m.folder_id = 42;
  const raw = new TextEncoder().encode(JSON.stringify(m));
  try {
   const inv = decodeInviteJSON(raw);
   expect(String(inv)).not.toContain(secret);
   if (inv.isFolder) {
    validFolders++;
    expect(inv.agentName).toBe("");
    expect(validFolderName(inv.folderID)).toBe(true);
    expect(inv.folderName === "" || validFolderName(inv.folderName)).toBe(true);
   } else {
    validAgents++;
    expect(inv.folderID).toBe("");
    expect(inv.folderName).toBe("");
    expect(validLabel(inv.agentName)).toBe(true);
   }
  } catch (err) {
   expect(err).toBeInstanceOf(GuestError);
  }
 }
 expect(validFolders).toBeGreaterThan(0);
 expect(validAgents).toBeGreaterThan(0);
});

test("guestList extracts folder metadata and per-agent running flags", () => {
 const list = guestList({
  agents: [
   { pane_id: "w1:p1", name: "enyo", guest_running: true },
   { pane_id: "w1:p2", name: "jarvis", guest_running: false },
   { pane_id: "w1:p3", name: "agy" },
  ],
  folder: { id: "fld_1", name: "lenscale", deleted: false },
 });
 expect(list.agents).toHaveLength(3);
 expect(list.running).toEqual([true, false, true]);
 expect(list.folder).toEqual({ id: "fld_1", name: "lenscale", deleted: false });

 const legacy = guestList({ agents: [{ pane_id: "w1:p1", name: "enyo" }] });
 expect(legacy.folder).toBeNull();
});

test("pageAccess, pageFeatures, shareBody, and MemoryGrantStore.updateFolder preserve folder share state", async () => {
 const hostID = b64url(new Uint8Array(16).fill(1));
 const pub = new Uint8Array(32).fill(2);
 const store = new MemoryGrantStore();
 const access = {
  guestID: b64url(new Uint8Array(16).fill(3)),
  guestName: "nike",
  machineLabel: "Studio",
  ownerName: "Jerry",
  agentName: "",
  agentTarget: "",
  folderID: "fld_1",
  folderName: "lenscale",
  endpoint: { relay: "https://relay.example/", hostID, hostPublicKey: pub },
  acceptedAt: new Date(now),
  accountBound: true,
  account: "acct-nike",
 };
 expect(pageFeatures({ gram: true, push: false, multiRequest: true, folder: true })).toEqual({
  gram: true, push: false, multi_request: true, folder: true,
 });
 const pa = pageAccess(access);
 expect(pa.folderID).toBe("fld_1");
 expect(pa.folderName).toBe("lenscale");
 expect(pa.folderDeleted).toBeUndefined();

 // Account sync body keeps folderName in agent_name for older clients and includes optional folder_id/folder_name.
 const body = shareBody(access);
 expect(body.agent_name).toBe("lenscale");
 expect(body.folder_id).toBe("fld_1");
 expect(body.folder_name).toBe("lenscale");
 expect(Object.keys(body).sort()).toEqual(["agent_name", "folder_id", "folder_name", "guest_id", "host_id", "machine_label", "node_pub", "owner_name", "relay"]);

 // Single-agent share body omits folder_id and folder_name.
 const plainBody = shareBody({ ...access, agentName: "enyo", folderID: undefined, folderName: undefined });
 expect(plainBody.folder_id).toBeUndefined();
 expect(plainBody.folder_name).toBeUndefined();
 expect(Object.keys(plainBody).sort()).toEqual(["agent_name", "guest_id", "host_id", "machine_label", "node_pub", "owner_name", "relay"]);

 // syncedSharesOf preserves optional folderID/folderName for folder shares and omits them for plain shares.
 const synced = syncedSharesOf([
  { id: `${hostID}/${access.guestID}`, rev: 1, body },
  { id: `${hostID}/plain`, rev: 2, body: { ...plainBody, guest_id: "plain" } },
 ], []);
 expect(synced[0]?.folderID).toBe("fld_1");
 expect(synced[0]?.folderName).toBe("lenscale");
 expect(synced[1]?.folderID).toBeUndefined();
 expect(synced[1]?.folderName).toBeUndefined();

 await store.put(access);
 await store.updateFolder(hostID, access.guestID, { id: "fld_1", name: "lenscale-renamed", deleted: true });
 const updated = await store.get(`${hostID}/${access.guestID}`);
 expect(updated?.folderName).toBe("lenscale-renamed");
 expect(updated?.folderDeleted).toBe(true);

 // Removing and calling updateFolder never resurrects the grant.
 await store.remove(`${hostID}/${access.guestID}`);
 await store.updateFolder(hostID, access.guestID, { id: "fld_1", name: "ghost", deleted: false });
 expect(await store.get(`${hostID}/${access.guestID}`)).toBeUndefined();
});

test("projectGuestPage preserves explicit to recipient for folder guest Grams", () => {
 const ans = projectGuestPage({
  has_more: false,
  messages: [
   { id: "m1", direction: "owner_to_agent", from: "nike", to: "enyo", text: "hi enyo", created_unix_ms: 1000, read: true },
   { id: "m2", direction: "owner_to_agent", from: "nike", text: "legacy", created_unix_ms: 1001, read: true },
  ],
 }, "lenscale", false);
 expect(ans.messages[0]?.to).toBe("enyo");
 expect(ans.messages[1]?.to).toBe("lenscale");
});

test("folderRowMenu offers Share folder… only when share metadata is provided", () => {
 const groups: Groups = {
  folders: [
   { id: "fld_1", name: "lenscale", order: 0, members: ["enyo", "jarvis"] },
   { id: "fld_2", name: "other", order: 1, members: [] },
  ],
  stars: [],
  revision: 1,
 };
 expect(folderRowMenu(groups, "fld_1").some(i => i.label === "Share folder…")).toBe(false);
 const withShare = folderRowMenu(groups, "fld_1", {
  folderID: "fld_1", folderName: "lenscale", members: ["enyo", "jarvis"], machineLabel: "Studio",
 });
 expect(withShare[0]?.label).toBe("Share folder…");
 expect(withShare[0]?.shareFolder?.folderID).toBe("fld_1");
});

test("sharePeople groups folder grants alongside single-agent grants for a person", () => {
 const folderGrant: Guest = {
  guest_id: "g-folder",
  name: "Nike",
  grant: { terminal_id: "", folder_id: "fld_1", folder_name: "lenscale", folder_members: ["enyo", "jarvis"], folder_deleted: false },
  created_ms: now - 10_000,
  last_seen_ms: now - 1_000,
  fingerprint: "SHA256:phone",
  device: "iPhone",
  revoked: false,
  share_gram: true,
  person: "acct-nike",
  account_bound: true,
  devices: [],
 };
 const { people } = sharePeople([folderGrant]);
 expect(people).toHaveLength(1);
 expect(people[0]!.guests[0]!.grant?.folder_id).toBe("fld_1");
 expect(people[0]!.guests[0]!.grant?.folder_members).toEqual(["enyo", "jarvis"]);
});

test("a folder grant's detail tells unknown members apart from an empty folder", () => {
 const grant = { terminal_id: "", folder_id: "fld_1", folder_name: "lenscale" };
 expect(grantFolderDetail(grant)).toBe("Folder");
 expect(grantFolderDetail({ ...grant, folder_members: null })).toBe("Folder");
 expect(grantFolderDetail({ ...grant, folder_members: [] })).toBe("Empty folder");
 expect(grantFolderDetail({ ...grant, folder_members: ["a", "b", "c", "d", "e"] })).toBe("5 agents: a, b, c +2");
 expect(grantFolderDetail({ ...grant, folder_members: ["a"], folder_deleted: true })).toBe("Folder deleted");
 expect(grantFolderDetail({ terminal_id: "t1", agent_name: "enyo" })).toBeNull();
});

test("the folder share dialog names the folder's members", () => {
 expect(folderShareSummary([])).toBe("No live agents in this folder · agents you move into it will appear automatically.");
 expect(folderShareSummary(["enyo"])).toBe("1 agent in folder: enyo");
 expect(folderShareSummary(["a", "b", "c", "d", "e", "f"])).toBe("6 agents in folder: a, b, c, d +2");
});

test("a folder named with emoji joiners decodes and is kept; only control characters are refused", async () => {
 const encoded = (size: number) => b64url(new Uint8Array(size).fill(7));
 const zwj = "👨\u200d👩\u200d👧 Research";
 const m = {
  v: 1, relay: "https://relay.example/base", host_id: encoded(16), host_pub: encoded(32),
  invite_id: encoded(16), secret: encoded(32), machine_label: "Studio", owner_name: "Jerry",
  guest_name: "nike", expires_unix: now / 1000 + 60, folder_id: "fld_1", folder_name: zwj,
 };
 const inv = await resolveInvite(APP_LINK_PREFIX + b64url(new TextEncoder().encode(JSON.stringify(m))), { now, fetchSealed: offline });
 expect(inv.displayTitle).toBe(zwj);
 for (const name of [zwj, "🇮🇹 Lab", "len\u200bscale", "é".repeat(64)]) expect(validFolderName(name)).toBe(true);
 for (const name of ["", "  ", "a\x07b", "line\nbreak", "a".repeat(65)]) expect(validFolderName(name)).toBe(false);
 const hostID = b64url(new Uint8Array(16).fill(1)), guestID = b64url(new Uint8Array(16).fill(3));
 const store = new MemoryGrantStore();
 await store.put({
  guestID, guestName: "nike", machineLabel: "Studio", ownerName: "Jerry", agentName: "", agentTarget: "",
  folderID: "fld_1", folderName: "Research", endpoint: { relay: "https://relay.example/", hostID, hostPublicKey: new Uint8Array(32).fill(2) },
  acceptedAt: new Date(now), accountBound: false,
 });
 await store.updateFolder(hostID, guestID, { id: "fld_1", name: zwj, deleted: false });
 expect((await store.get(`${hostID}/${guestID}`))?.folderName).toBe(zwj);
});

// review-1101 P1-4: herdr exposes only local, non-archived members not mid-transfer
// (is_folder_agent_eligible); a peer's same-named agent on a federation coordinator counts for nothing.
test("the share dialog counts the folder's live agents, not its configured members", () => {
 const agents = [
  { name: "agy" }, { name: "jarvis", archived: { archived_unix_ms: 1 } }, { name: "enyo" },
  { name: "nike", session_transfer: { phase: "awaiting_target", source: "claude", target: "codex" } },
  { name: "atlas", machine_id: "peer-1" },
 ] as Parameters<typeof folderLiveMembers>[1];
 expect(folderLiveMembers(["enyo", "jarvis", "gone", "nike", "atlas"], agents)).toEqual(["enyo"]);
});

test("a folder guest's Gram goes to the member terminal it named, never a picked or same-named one", () => {
 const reply = { agents: [{ terminal_id: "term_e", name: "enyo" }, { terminal_id: "term_j", name: "jarvis" }, { name: "noterm" }, { terminal_id: "term_x", name: " " }], folder: { id: "fld_1", name: "lenscale", deleted: false } };
 const members = folderGramMembers("fld_1", reply);
 expect(members).toEqual([{ terminal: "term_e", name: "enyo" }, { terminal: "term_j", name: "jarvis" }]);
 expect(folderGramRecipient("lenscale", "term_j", members)).toEqual({ terminal: "term_j", name: "jarvis" });
 // A name is never an identity: not the member's, nor the folder's.
 for (const to of ["", "lenscale", "agy", "jarvis"]) expect(() => folderGramRecipient("lenscale", to, members)).toThrow();
 // Renamed: the same terminal is still the member; a newcomer reusing the old name is not.
 const renamed = folderGramMembers("fld_1", { ...reply, agents: [{ terminal_id: "term_j", name: "jarvis-2" }, { terminal_id: "term_n", name: "jarvis" }] });
 expect(folderGramRecipient("lenscale", "term_j", renamed).name).toBe("jarvis-2");
 // The member left: the send fails with the message that keeps the draft.
 const left = folderGramMembers("fld_1", { ...reply, agents: [{ terminal_id: "term_n", name: "jarvis" }] });
 expect(() => folderGramRecipient("lenscale", "term_j", left)).toThrow("no longer in lenscale");
 expect(sameFolderScope(members, renamed)).toBe(false);
 expect(sameFolderScope(members, [{ terminal: "term_j", name: "x" }, { terminal: "term_e", name: "y" }])).toBe(true);
 expect(folderGramMembers("fld_1", { ...reply, folder: { ...reply.folder, deleted: true } })).toEqual([]);
 expect(folderGramMembers("fld_1", { ...reply, folder: { id: "fld_2", name: "x" } })).toEqual([]);
 expect(folderGramMembers("fld_1", { agents: reply.agents })).toEqual([]);
});

test("a retired Gram list holds nothing and refuses a page asked before it", () => {
 const inbox = new Inbox();
 const row = (id: string): GramInfo => ({ id, direction: AGENT_TO_OWNER, from: "enyo", text: id, createdUnixMs: 1, readByOwner: false });
 inbox.apply({ messages: [row("m2"), row("m1")], hasMore: true });
 expect(inbox.unreadCount()).toBe(2);
 const asked = inbox.generation;
 inbox.retire();
 expect(inbox.messages).toEqual([]);
 expect(inbox.hasLoaded).toBe(false);
 expect(inbox.unreadCount()).toBe(0);
 expect(inbox.appendPage({ messages: [row("m0")], hasMore: false }, asked)).toBe("rejected");
 expect(inbox.messages).toEqual([]);
});

test("reviewing a folder invite in the browser titles it with the folder, as Go does", async () => {
 const encoded = (size: number) => b64url(new Uint8Array(size).fill(7));
 const m = {
  v: 1, relay: "https://relay.example/base", host_id: encoded(16), host_pub: encoded(32),
  invite_id: encoded(16), secret: encoded(32), machine_label: "Studio", owner_name: "Jerry",
  guest_name: "nike", expires_unix: Math.floor(Date.now() / 1000) + 3600, folder_id: "fld_1", folder_name: "Research",
 };
 const desk = createGuestDesk({ identities: new MemoryIdentityStore(), grants: new MemoryGrantStore(), owner: new MemoryOwnerHint(), fetchSealed: offline });
 const reviewed = await desk.inspectGuestInvitation(APP_LINK_PREFIX + b64url(new TextEncoder().encode(JSON.stringify(m))));
 expect(reviewed.agentName).toBe("Research");
 expect(reviewed.folderID).toBe("fld_1");
});

const relays: TestRelay[] = [];
afterEach(() => {
 setLink(null);
 for (const r of relays.splice(0)) r.stop();
});

test("in the browser, a folder hello after an agent list never takes back the listed rename", async () => {
 // Every session's hello carries the handshake's (old) name; the agent list names the rename.
 let lists = 0;
 const helloAfterList = Promise.withResolvers<void>();
 const relay = startRelay({
  admit: () => undefined,
  async serve(_conn, handshake) {
   const session: HostSession = (await handshake()).reply({
    ok: true, guest_id: "grant-folder", machine_label: "Studio",
    folder: { id: "fld_1", name: "Research" }, features: { folder: true, gram: false, multi_request: false },
   });
   const line = await session.readLine();
   if (line === null) return;
   const req = JSON.parse(line) as { id: string; method: string };
   const answer = (result: unknown) => session.write(JSON.stringify({ id: req.id, result }) + "\n");
   if (req.method === "agent.list") {
    // Later lists stay unanswered, so only the hello can change the name after the first.
    if (++lists > 1) { await session.readLine(); return; }
    answer({ type: "agent_list", agents: [{ pane_id: "pane_1", terminal_id: "term_1", name: "enyo", agent: "claude", guest_running: true }], folder: { id: "fld_1", name: "Experiments" } });
   } else if (req.method === "agent.prompt") {
    helloAfterList.resolve();
    answer({ type: "agent_prompted", delivery: "submitted" });
   } else {
    answer({ type: "ok" });
   }
  },
 });
 relays.push(relay);
 const grants = new MemoryGrantStore();
 await grants.put({
  guestID: "grant-folder", guestName: "nike", machineLabel: "Studio", ownerName: "Jerry", agentName: "Research", agentTarget: "",
  folderID: "fld_1", folderName: "Research", endpoint: { relay: relay.url, hostID: relay.hostID, hostPublicKey: relay.hostPublic },
  acceptedAt: new Date(1000), accountBound: false,
 });
 const identities = new MemoryIdentityStore();
 await identities.add(await generateIdentity());
 const desk = createGuestDesk({ identities, grants, owner: new MemoryOwnerHint(), webSocket: url => new WebSocket(url) });
 const id = `${relay.hostID}/grant-folder`;
 const listed = Promise.withResolvers<void>();
 const off = events.boardChanged.on(b => { if (b?.machineID === `guest:${id}`) listed.resolve(); });
 try {
  await desk.connectGuest(id);
  await listed.promise;
  expect((await desk.state()).guest?.access.folderName).toBe("Experiments");
  // A request after the list opens a new session whose hello names the old folder.
  await desk.openAgentView({ machineID: `guest:${id}`, session: "", paneID: "pane_1" }, "view-folder");
  await desk.chatPrompt("view-folder", "hi");
  await helloAfterList.promise;
  expect((await desk.state()).guest?.access.folderName).toBe("Experiments");
  expect((await grants.get(id))?.folderName).toBe("Experiments");
 } finally {
  off();
 }
});

// review-1101 P1-1: a folder guest's writes name the member terminal its view opened on, never the
// pane address (another member can hold it by the time herdr reads it); a member listed without a
// terminal id is never written at all.
async function folderWriteTargets(row: Record<string, unknown>, write: (desk: ReturnType<typeof createGuestDesk>) => Promise<unknown>) {
 const writes: { method: string; target: unknown }[] = [];
 // Every call naming the agent (target or pane_id), reads included.
 const calls: { method: string; target: unknown }[] = [];
 const relay = startRelay({
  admit: () => undefined,
  async serve(_conn, handshake) {
   const session: HostSession = (await handshake()).reply({
    ok: true, guest_id: "grant-folder", machine_label: "Studio",
    folder: { id: "fld_1", name: "Research" }, features: { folder: true, gram: false, multi_request: false },
   });
   for (;;) {
    const line = await session.readLine();
    if (line === null) return;
    const req = JSON.parse(line) as { id: string; method: string; params?: { target?: unknown; pane_id?: unknown } };
    const answer = (result: unknown) => session.write(JSON.stringify({ id: req.id, result }) + "\n");
    if (req.params?.target !== undefined || req.params?.pane_id !== undefined) calls.push({ method: req.method, target: req.params.target ?? req.params.pane_id });
    if (req.method === "agent.list") answer({ type: "agent_list", agents: [{ pane_id: "pane_1", name: "enyo", agent: "claude", guest_running: true, ...row }], folder: { id: "fld_1", name: "Research" } });
    else if (req.method === "ping") answer({ type: "pong", capabilities: { agent_transcript: true, agent_topics: true, pane_history: true } });
    else if (req.method === "agent.transcript") answer({ type: "agent_transcript", after: "a1", session_id: "s1", entries: [] });
    else if (req.method === "agent.read") answer({ type: "pane_read", read: { text: "screen" } });
    else if (req.method === "agent.topics.list") answer({ type: "agent_topics", topics: [] });
    else if (req.method === "pane.history") answer({ type: "pane_history", lines: [] });
    else if (req.method === "pane.stream") answer({ type: "stream_started" });
    else if (req.method === "pane.set_pty_size") answer({ type: "pane_pty_size" });
    else {
     writes.push({ method: req.method, target: req.params?.target });
     if (req.method === "agent.prompt") answer({ type: "agent_prompted", delivery: "submitted" });
     else if (req.method === "agent.answer") answer({ type: "agent_answer", status: "answered" });
     else if (req.method === "agent.dismiss_ask") answer({ type: "agent_ask_dismissed", dismissed: true });
     else answer({ type: "ok" });
    }
   }
  },
 });
 relays.push(relay);
 const grants = new MemoryGrantStore();
 await grants.put({
  guestID: "grant-folder", guestName: "nike", machineLabel: "Studio", ownerName: "Jerry", agentName: "Research", agentTarget: "",
  folderID: "fld_1", folderName: "Research", endpoint: { relay: relay.url, hostID: relay.hostID, hostPublicKey: relay.hostPublic },
  acceptedAt: new Date(1000), accountBound: false,
 });
 const identities = new MemoryIdentityStore();
 await identities.add(await generateIdentity());
 const desk = createGuestDesk({ identities, grants, owner: new MemoryOwnerHint(), webSocket: url => new WebSocket(url) });
 const id = `${relay.hostID}/grant-folder`;
 const listed = Promise.withResolvers<void>();
 const off = events.boardChanged.on(b => { if (b?.machineID === `guest:${id}`) listed.resolve(); });
 try {
  await desk.connectGuest(id);
  await listed.promise;
  await desk.openAgentView({ machineID: `guest:${id}`, session: "", paneID: "pane_1" }, "view-folder");
  const outcome = await write(desk).then(() => "ok", (e: Error) => e.message);
  return { outcome, writes: writes.filter(w => w.method !== "agent.get" && w.method !== "agent.transcript"), calls };
 } finally {
  off();
 }
}

test("in the browser, a folder guest's prompt and answers name the member's terminal id, not its pane", async () => {
 const { outcome, writes } = await folderWriteTargets({ terminal_id: "term-stable-a" }, async desk => {
  await desk.chatPrompt("view-folder", "hi");
  await desk.chatAnswer("view-folder", "ask-1", "yes");
  await desk.chatDismissAsk("view-folder", "ask-2");
 });
 expect(outcome).toBe("ok");
 expect(writes).toEqual([
  { method: "agent.prompt", target: "term-stable-a" },
  { method: "agent.answer", target: "term-stable-a" },
  { method: "agent.dismiss_ask", target: "term-stable-a" },
 ]);
});

test("in the browser, a folder member listed without a terminal id is never written by its pane", async () => {
 const { outcome, writes } = await folderWriteTargets({}, desk => desk.chatPrompt("view-folder", "hi"));
 expect(outcome).toBe(NO_MEMBER_TERMINAL);
 expect(writes).toEqual([]);
});

// review-1101 r2 P1-1 (pane swap): alpha moves off pane_1 and beta takes it before the next roster.
// A read by the pane address would show beta's transcript, screen, topics or terminal under alpha's
// heading, so every call a folder view makes, reads and writes alike, names the member terminal; one
// listed without a terminal id refuses them all and none reaches the relay.
const everyViewCall: [string, (desk: ReturnType<typeof createGuestDesk>) => Promise<unknown>][] = [
 ["agent.transcript", desk => desk.chatTranscript("view-folder", "", "", "", "")],
 ["agent.read", desk => desk.readAgentText("view-folder", false)],
 ["pane.history", desk => desk.terminalHistory("view-folder", "")],
 ["pane.stream", desk => desk.startTerminal("view-folder", "s1")],
 ["pane.set_pty_size", desk => desk.terminalSize("view-folder", "s1", 80, 24)],
 ["agent.topics.list", async desk => {
  const read = Promise.withResolvers<string>();
  const off = events.topicsChanged.on(u => { if (u.token === "view-folder" && u.loaded) read.resolve(u.problem ?? ""); });
  try {
   await desk.topicsRefresh("view-folder");
   const problem = await read.promise;
   if (problem !== "") throw new Error(problem);
  } finally { off(); }
 }],
 ["agent.prompt", desk => desk.chatPrompt("view-folder", "hi")],
 ["agent.answer", desk => desk.chatAnswer("view-folder", "ask-1", "yes")],
];

test("in the browser, a folder guest's view reads and writes only by the member terminal", async () => {
 const outcomes: string[] = [];
 const { calls } = await folderWriteTargets({ terminal_id: "term-stable-a" }, async desk => {
  for (const [, call] of everyViewCall) outcomes.push(await call(desk).then(() => "ok", (e: Error) => e.message));
 });
 expect(outcomes).toEqual(everyViewCall.map(() => "ok"));
 const named = calls.filter(c => c.method !== "agent.get");
 expect([...new Set(named.map(c => c.method))].sort()).toEqual(everyViewCall.map(([m]) => m).sort());
 expect(named.filter(c => c.target !== "term-stable-a")).toEqual([]);
});

test("in the browser, a folder view without a terminal id refuses its reads as its writes", async () => {
 const outcomes: string[] = [];
 const { calls } = await folderWriteTargets({}, async desk => {
  for (const [method, call] of everyViewCall) {
   // The resize has no surface to resize: its stream was refused first.
   if (method === "pane.set_pty_size") continue;
   outcomes.push(await call(desk).then(() => "ok", (e: Error) => e.message));
  }
 });
 expect(outcomes).toEqual(everyViewCall.filter(([m]) => m !== "pane.set_pty_size").map(() => NO_MEMBER_TERMINAL));
 expect(calls.filter(c => c.method !== "agent.get")).toEqual([]);
});

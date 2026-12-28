import { expect, setDefaultTimeout, test } from "bun:test";
import { createGuestDesk } from "../src/web/desk";
import { generateIdentity, MemoryIdentityStore } from "../src/webguest/identity";
import { toB64url } from "../src/webguest/b64url";
import type { EnvelopeMachine } from "../src/webguest/approve";
import type { StatementSource } from "../src/webguest/accountStatement";
import { events } from "../src/web/events";
import { MemoryGrantStore, MemoryOwnerHint } from "../src/web/storage";
import type { BoardUpdate } from "../src/mygo";
import { CONNECTS_LIMIT_MS, startRelay, type HostSession, type TestRelay } from "./webguestResponder";

setDefaultTimeout(CONNECTS_LIMIT_MS);

const statements: StatementSource = { get: async () => ({ jws: "jws", expMs: Date.now() + 600_000 }), drop() {} };
const agents = [{ pane_id: "p1", terminal_id: "t1", name: "herdr-app", agent: "omp" }];

type Request = { id: string; method: string; params?: Record<string, unknown> };
const answer = (session: HostSession, req: Request, body: object) => session.write(JSON.stringify({ id: req.id, ...body }) + "\n");

function ownerHost(onOther: (session: HostSession, req: Request) => void): TestRelay {
 return startRelay({
  async serve(_conn, handshake) {
   const h = await handshake();
   const session = h.reply({
    ok: true, mode: "owner", grant_id: "g1", scope: "chat",
    expires_unix: 1_800_000_000,
    account: { deadline_unix: Math.floor(Date.now() / 1000) + 660 },
    features: { owner: 2, multi_request: true },
   });
   for (;;) {
    const line = await session.readLine();
    if (line === null) break;
    const req = JSON.parse(line) as Request;
    if (req.method === "agent.list") answer(session, req, { result: { type: "agent_list", agents } });
    else onOther(session, req);
   }
  },
 });
}

async function deskAndView(relay: TestRelay) {
 const identities = new MemoryIdentityStore();
 await identities.add(await generateIdentity());
 const desk = createGuestDesk({ identities, grants: new MemoryGrantStore(), owner: new MemoryOwnerHint(), webSocket: url => new WebSocket(url) });
 const machine: EnvelopeMachine = {
  hostItemID: "H1",
  label: "test-host",
  relay: relay.url,
  hostID: relay.hostID,
  nodePub: toB64url(relay.hostPublic),
  grantID: "g1",
  scope: "chat",
  expiresUnix: 1_800_000_000,
 };
 const listed = Promise.withResolvers<BoardUpdate>();
 const off = events.boardChanged.on(b => { if (b?.machineID === `owner:${relay.hostID}`) { off(); listed.resolve(b); } });
 await desk.connectOwner(machine, statements, "x", new AbortController().signal);
 await listed.promise;
 await desk.openAgentView({ machineID: `owner:${relay.hostID}`, session: "", paneID: "p1" }, "view-1");
 return desk;
}

test("web desk reviewTranscript refuses without agent_transcript_review and never sends agent.transcript", async () => {
 let transcriptCalls = 0;
 const relay = ownerHost((session, req) => {
  if (req.method === "ping") {
   answer(session, req, { result: { type: "pong", version: "0.9.8", capabilities: { agent_transcript: true } } });
  } else if (req.method === "agent.transcript") {
   transcriptCalls++;
   answer(session, req, { result: { type: "agent_transcript", agent: "omp", pane_id: "p1", session_id: "parent-session", after: "a1", entries: [] } });
  } else {
   answer(session, req, { error: { code: "owner_forbidden", message: "no" } });
  }
 });
 const desk = await deskAndView(relay);
 try {
  await expect(desk.reviewTranscript("view-1", "run-1", "", "", "", "")).rejects.toThrow("This server can't show a review's conversation.");
  expect(transcriptCalls).toBe(0);
 } finally {
  desk.disconnectOwner();
  relay.stop();
 }
});

test("web desk reviewTranscript sends review param, rejects mismatched session_id, and maps review errors", async () => {
 const asked: Record<string, unknown>[] = [];
 let replySession = "run-1";
 let apiError: { code: string; message: string } | null = null;
 const relay = ownerHost((session, req) => {
  if (req.method === "ping") {
   answer(session, req, {
    result: {
     type: "pong", version: "0.9.9",
     capabilities: { agent_transcript: true, agent_transcript_review: true, agent_transcript_topic: true, transcript_relay_entries: true },
    },
   });
  } else if (req.method === "agent.transcript") {
   asked.push(req.params ?? {});
   if (apiError) {
    answer(session, req, { error: apiError });
    return;
   }
   answer(session, req, {
    result: {
     type: "agent_transcript", agent: "omp", pane_id: "p1",
     session_id: replySession, after: "a1", entries: [],
    },
   });
  } else {
   answer(session, req, { error: { code: "owner_forbidden", message: "no" } });
  }
 });
 const desk = await deskAndView(relay);
 try {
  const page = JSON.parse(await desk.reviewTranscript("view-1", "run-1", "", "", "", ""));
  expect(page.session_id).toBe("run-1");
  expect(asked[0]?.review).toBe("run-1");
  expect(asked[0]?.topic).toBeUndefined();
  expect(asked[0]?.relay_entries).toBeUndefined();

  // A review requested in a topic is paged within that topic.
  await desk.reviewTranscript("view-1", "run-1", "t1", "", "", "");
  expect(asked.at(-1)?.review).toBe("run-1");
  expect(asked.at(-1)?.topic).toBe("t1");

  // Downgraded server ignores review and returns parent session_id.
  replySession = "parent-session";
  await expect(desk.reviewTranscript("view-1", "run-1", "", "", "", "")).rejects.toThrow("This server can't show a review's conversation.");

  apiError = { code: "review_not_found", message: "missing" };
  await expect(desk.reviewTranscript("view-1", "run-1", "", "", "", "")).rejects.toThrow("This review's conversation can't be found.");

  apiError = { code: "review_unavailable", message: "busy" };
  await expect(desk.reviewTranscript("view-1", "run-1", "", "", "", "")).rejects.toThrow("gitmoot can't read this review's conversation right now.");
 } finally {
  desk.disconnectOwner();
  relay.stop();
 }
});

test("web desk marks a thumbnail answered with the whole file, so the viewer does not fetch it again", async () => {
 const data = "a whole animated picture";
 const sha256 = new Bun.CryptoHasher("sha256").update(data).digest("hex");
 const relay = ownerHost((session, req) => {
  if (req.method === "ping") {
   answer(session, req, { result: { type: "pong", version: "0.9.9", capabilities: { agent_transcript: true, transcript_images: true } } });
  } else if (req.method === "agent.transcript.image" && req.params?.thumbnail && req.params.path === "/tmp/anim.webp") {
   answer(session, req, { error: { code: "thumbnail_unavailable", message: "no thumbnail" } });
  } else if (req.method === "agent.transcript.image" && req.params?.thumbnail) {
   answer(session, req, { result: { type: "transcript_image_thumbnail", name: "shot.png", mime: "image/jpeg", size: 9, sha256, width: 4, height: 3, data_base64: btoa("thumbnail") } });
  } else if (req.method === "agent.transcript.image") {
   answer(session, req, { result: { type: "transcript_image_chunk", name: "anim.webp", mime: "image/webp", size: data.length, sha256, offset: 0, data_base64: btoa(data) } });
  } else {
   answer(session, req, { error: { code: "owner_forbidden", message: "no" } });
  }
 });
 const desk = await deskAndView(relay);
 try {
  const whole = await desk.chatReplyImageThumbnail("view-1", "/tmp/anim.webp", "", "", "", 640);
  expect(whole).toMatchObject({ mime: "image/webp", dataBase64: btoa(data), full: true });
  const thumbnail = await desk.chatReplyImageThumbnail("view-1", "/tmp/shot.png", "", "", "", 640);
  expect(thumbnail?.dataBase64).toBe(btoa("thumbnail"));
  expect(thumbnail?.full).toBeUndefined();
 } finally {
  desk.disconnectOwner();
  relay.stop();
 }
});

test("web desk loads a gitmoot message by the open chat when the server restarted since", async () => {
 const relay = ownerHost((session, req) => {
  if (req.method === "ping") {
   answer(session, req, { result: { type: "pong", version: "0.9.9", capabilities: { gitmoot_message_show: true } } });
  } else if (req.method === "gitmoot.message.show" && req.params?.target === "p1") {
   answer(session, req, { result: { type: "gitmoot_message", id: req.params.id, from: "jarvis", to: "herdr-app", message: "the whole message" } });
  } else {
   answer(session, req, { error: { code: "gitmoot_message_unavailable", message: "not associated with an open chat" } });
  }
 });
 const desk = await deskAndView(relay);
 try {
  expect(await desk.gitmootMessageShow("view-1", "702409")).toMatchObject({ id: "702409", message: "the whole message" });
 } finally {
  desk.disconnectOwner();
  relay.stop();
 }
});

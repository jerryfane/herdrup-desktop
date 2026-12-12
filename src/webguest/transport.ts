// The guest relay protocol over a browser WebSocket, ported from internal/guest/session.go and
// transport.go. A guest connection is a WebSocket and a Noise IK handshake:
//   wss://<relay>/v1/guest/<host id>, binary frames, no subprotocol
//   -> message 1: e, es, s, ss + hello {"v":1,"guest_id"} or redeem {"v":1,"invite_id","secret","device"},
//      each with "account":"<statement>" for a share bound to a HerdrUp account
//   <- message 2: e, ee, se + the host's admission reply
//   -> one JSON-RPC request line, "\n"-terminated, split across frames at the plaintext limit
//   <- reply lines, "\n"-delimited, frame boundaries unrelated to line boundaries.
// herdr used to answer one request per connection (src/api/server.rs:1516-1562 at f0b7ae61). A host
// whose reply says features.multi_request (jerryfane/herdr#356, guest_gate.rs serve_session) reads
// the next request line after each reply, one request at a time, until it ends the session: after
// 60 s without a request, after a guest_paused, guest_revoked or invalid_request reply, on a revoke
// or its stop, or when pane.stream takes the session over. guest_forbidden leaves it open.
//
// The relay's refusals (GuestRelay src/relay.ts:61-64, src/host.ts:86-95 at herdrup 9845ecf) are
// HTTP answers to the upgrade: 429 rate_limited, 503 host_offline or host_busy, each naming its code
// in X-Herdr-Guest-Error. Go reads both (session.go:83-103). A page cannot: the WebSocket API never
// exposes a failed upgrade's status or headers. What it sees is an `error` event and then a `close`
// event with code 1006, an empty reason and wasClean false, without `open` ever firing (Bun reports
// 1002 "Expected 101 status code"); an unreachable relay looks the same. So every connect closed
// before it opened is read as the relay's 429 (relayRefused) and starts Go's backoff: at worst a
// shared machine that is offline, or a dropped network, is retried 15 s later instead of at once.

import { accountRefusal, closed, expired, freshStatementMayAdmit, GuestError, HerdrAPIError, hostOffline, notSent, other, rateLimited, relayRefused, revoked, timedOut } from "./errors";
import { socketURL, validFolderName, validLabel, validTarget, type Endpoint, type Invite } from "./invite";
import { Initiator, MAX_NOISE_MESSAGE, MAX_NOISE_PLAINTEXT, NoiseSession, type StaticKey } from "./noise";
import { accountChanged, HELLO_MIN_LEFT_MS, REFRESH_AHEAD_MS, REFRESH_MIN_LEFT_MS, shareSignInChanged, type AccountStatement, type StatementSource } from "./accountStatement";

/** A call's whole round trip, handshake included (session.go:18). */
export const ROUND_TRIP_LIMIT_MS = 60_000;
/** A single returning handshake's dial + Noise admission limit while holding HelloOrder's gate,
 *  separate from any post-admission stream lifetime (transport.go defaultHelloTimeout). */
export const HELLO_TIMEOUT_MS = 15_000;
/** The longest reply line (internal/bridge/client.go:29). */
export const MAX_REPLY_LINE_BYTES = 64 << 20;
// transport.go:32-39: after the relay's 429 a transport waits 15 s, doubling to a minute while the
// relay keeps refusing; a connect that goes through starts over.
export const RELAY_BACKOFF_FIRST_MS = 15_000;
export const RELAY_BACKOFF_MAX_MS = 60_000;

/** The wait after the relay's next 429, given the last (transport.go:41-47). */
export function relayBackoff(lastMs: number): number {
 return lastMs === 0 ? RELAY_BACKOFF_FIRST_MS : Math.min(2 * lastMs, RELAY_BACKOFF_MAX_MS);
}

/** reuseIdleLimit (transport.go): how long a transport keeps a session idle for its next call,
 *  10 s short of herdr's 60 s SESSION_IDLE_TIMEOUT so a call never races herdr's close. */
export const REUSE_IDLE_LIMIT_MS = 50_000;
/** The most a session is reused after its handshake, the only place herdr tells the guest its
 *  features (transport.go reuseAgeLimit): an owner turning Gram sharing on or off reaches the page
 *  within this. A call in flight is never cut. */
export const REUSE_AGE_LIMIT_MS = 120_000;

/** multiRequest: the host answers further requests on a session after a reply (features.multi_request).
 *  folder: the grant is a dynamic owner folder share (`herdr#870`). */
export interface Features { gram: boolean; push: boolean; multiRequest: boolean; folder?: boolean }

/** Folder metadata returned by `herdr#870` on dynamic folder share hello and agent.list replies. */
export interface FolderInfo { id: string; name: string; deleted: boolean }

/** A grant this browser holds (session.go:34-45). No bearer secret: the invite's stays in memory. */
export interface Access {
 guestID: string;
 guestName: string;
 machineLabel: string;
 ownerName: string;
 agentName: string;
 agentTarget: string;
 /** Dynamic folder share metadata (`herdr#870`); absent on single-agent shares. */
 folderID?: string;
 folderName?: string;
 folderDeleted?: boolean;
 endpoint: Endpoint;
 acceptedAt: Date;
 /** Which observation of the machine's name machineLabel is (its owner may rename it, herdr
  *  #519): the grant store's number for the hello that named it (the accept's, the open's, or a
  *  later one), counted up in the store's own write, so a higher one is a later hello whatever the
  *  clocks say. Absent: a grant saved before they were numbered. */
 labelSeq?: number;
 /** The share is bound to the HerdrUp account it was accepted with ("Add to my account"): every
  *  hello carries that account's statement for the host, and the session keeps it fresh. Absent
  *  (older grants) or false: a plain share, this browser's key alone. */
 accountBound?: boolean;
 /** The HerdrUp account a bound share is bound to: the account of the statement herdr admitted it
  *  with. Its shares item is written to and deleted from that account only. */
 account?: string;
}

/** The part of the WebSocket API the transport uses, so tests can inject one. */
export interface RelayWebSocket {
 binaryType: BinaryType;
 /** WebSocket.OPEN (1) while frames sent go out; a closing or closed socket drops them. */
 readonly readyState: number;
 send(data: Uint8Array<ArrayBuffer>): void;
 close(): void;
 onopen: ((event: Event) => void) | null;
 onmessage: ((event: MessageEvent) => void) | null;
 onerror: ((event: Event) => void) | null;
 onclose: ((event: CloseEvent) => void) | null;
}
export type WebSocketFactory = (url: string) => RelayWebSocket;
const browserWebSocket: WebSocketFactory = (url) => new WebSocket(url);

/** One signal aborted by any parent, or after timeoutMs. dispose detaches it. */
function linkSignals(parents: (AbortSignal | undefined)[], timeoutMs?: number) {
 const controller = new AbortController();
 const cleanups: (() => void)[] = [];
 for (const parent of parents) {
  if (parent === undefined) continue;
  if (parent.aborted) { controller.abort(parent.reason); break; }
  const forward = () => controller.abort(parent.reason);
  parent.addEventListener("abort", forward, { once: true });
  cleanups.push(() => parent.removeEventListener("abort", forward));
 }
 if (timeoutMs !== undefined && !controller.signal.aborted) {
  const timer = setTimeout(() => controller.abort(timedOut()), timeoutMs);
  cleanups.push(() => clearTimeout(timer));
 }
 return { signal: controller.signal, dispose: () => { for (const cleanup of cleanups) cleanup(); } };
}

/** session.go:105-123: how a close after the upgrade reads. null is a clean end (io.EOF). */
// The relay's close codes for a guest upgrade it accepted only to refuse (herdrup GuestRelay,
// themartianapp/herdrup#610; Go session.go socketError): a page can read these, unlike the HTTP
// status of a refused upgrade, which still reaches it as relayRefused from older relays.
const CLOSE_RATE_LIMITED = 4429, CLOSE_HOST_OFFLINE = 4503, CLOSE_HOST_BUSY = 4504;

export function closeError(code: number, reason: string): GuestError | null {
 if (code === CLOSE_RATE_LIMITED) return rateLimited();
 if (code === CLOSE_HOST_OFFLINE) return hostOffline();
 if (code === CLOSE_HOST_BUSY || reason === "host_busy") return other("The shared machine is busy. Try again shortly.");
 // herdr ends an account-bound session with its code as the reason (link/session.rs: a missed
 // statement deadline, a refused in-band refresh), which the relay passes on in a 1000 close. A
 // missed deadline also ends an owner session whose grant expired (statement_expired either way):
 // its words say neither; the next hello's refusal tells them apart.
 if (reason === "statement_expired") return new GuestError(reason, "The shared machine ended the connection when its authorization expired. Try again.");
 const account = accountRefusal(reason);
 if (account !== null) return account;
 if (code === 1000 && reason === "") return null;
 if (code === 1001) return hostOffline();
 if (code === 1009) return other("The shared machine rejected an oversized message.");
 return other(`The shared connection closed (code ${code}).`);
}

type Received = Uint8Array | "text";

/** The most a socket holds unread. Go reads with a 65535-byte limit and TCP holds the rest back
 *  (session.go:16, 136); a page cannot push back, so a backlog past these ends the connection
 *  instead. Any reply this large already exceeds the line limit. */
export const MAX_QUEUED_BYTES = MAX_REPLY_LINE_BYTES + MAX_NOISE_MESSAGE;
/** Frames count apart from their bytes, so empty or text frames cannot queue without end: room
 *  for a whole 64 MiB reply in 1 KiB pieces. */
export const MAX_QUEUED_FRAMES = 65536;

/** A relay WebSocket as a pull stream of frames. Aborting its signal closes it (transport.go:435). */
class RelaySocket {
 #ws: RelayWebSocket;
 #inbox: Received[] = [];
 #queued = 0;
 #end: { error: unknown } | "eof" | null = null;
 #wake: (() => void) | null = null;
 #signal: AbortSignal;
 #onAbort = () => this.abort(this.#signal.reason);
 #onEnd: (() => void)[] = [];

 private constructor(ws: RelayWebSocket, signal: AbortSignal) {
  this.#ws = ws;
  this.#signal = signal;
 }

 /** Resolves once the upgrade succeeds. A close before then is a refused upgrade (see the top).
  *  signal binds the socket's post-open lifetime; admitSignal, when given, cancels only the dial. */
 static async connect(url: string, factory: WebSocketFactory, signal: AbortSignal, admitSignal?: AbortSignal): Promise<RelaySocket> {
  if (signal.aborted) throw signal.reason;
  if (admitSignal?.aborted) throw admitSignal.reason;
  const ws = factory(url);
  ws.binaryType = "arraybuffer";
  const socket = new RelaySocket(ws, signal);
  const opened = Promise.withResolvers<void>();
  ws.onopen = () => opened.resolve();
  ws.onmessage = (event) => {
   const frame = event.data instanceof ArrayBuffer ? new Uint8Array(event.data) : "text";
   const size = frame === "text" ? 0 : frame.length;
   // Checked on arrival, as Go's read limit is (session.go:136): an oversized frame or a backlog
   // past MAX_QUEUED_BYTES or MAX_QUEUED_FRAMES ends the connection and frees what it holds.
   if (size > MAX_NOISE_MESSAGE || socket.#queued + size > MAX_QUEUED_BYTES || socket.#inbox.length >= MAX_QUEUED_FRAMES) {
    socket.#overflow(size > MAX_NOISE_MESSAGE);
    return;
   }
   socket.#queued += size;
   socket.#inbox.push(frame);
   socket.#notify();
  };
  // A failed connection's error event is always followed by its close event.
  ws.onerror = () => {};
  ws.onclose = (event) => {
   const error = closeError(event.code, event.reason);
   socket.#finish(error === null ? "eof" : { error });
   opened.reject(relayRefused());
  };
  const abort = () => opened.reject(signal.reason);
  const admitAbort = () => opened.reject(admitSignal!.reason);
  signal.addEventListener("abort", abort, { once: true });
  admitSignal?.addEventListener("abort", admitAbort, { once: true });
  try {
   await opened.promise;
  } catch (error) {
   socket.close();
   throw error;
  } finally {
   signal.removeEventListener("abort", abort);
   admitSignal?.removeEventListener("abort", admitAbort);
  }
  // An abort between open and here found opened already settled.
  if (signal.aborted) { socket.close(); throw signal.reason; }
  if (admitSignal?.aborted) { socket.close(); throw admitSignal.reason; }
  signal.addEventListener("abort", socket.#onAbort, { once: true });
  return socket;
 }

 #notify() {
  const wake = this.#wake;
  this.#wake = null;
  wake?.();
 }

 #overflow(oversized: boolean) {
  this.#inbox = []; this.#queued = 0;
  this.#finish({ error: other(oversized ? "The shared machine sent an oversized message." : "The shared machine sent more than this page can hold.") });
  this.#ws.onmessage = null;
  // A page may close only with 1000 or 3000-4999, so no 1009 here; the relay sees a normal close.
  try { this.#ws.close(); } catch { /* already closed */ }
 }

 #finish(end: { error: unknown } | "eof") {
  this.#end ??= end;
  this.#notify();
  const onEnd = this.#onEnd;
  this.#onEnd = [];
  for (const run of onEnd) run();
 }

 /** Whether the socket is open with nothing unread: an idle session herdr has not ended or sent on. */
 get quiet(): boolean { return this.#end === null && this.#inbox.length === 0; }

 /** Calls onEnd once the socket ends, however it does; at once if it has. Returns what takes
  *  onEnd back off the socket (a parked session's cleanup, once the session is taken). */
 whenEnded(onEnd: () => void): () => void {
  if (this.#end !== null) { onEnd(); return () => {}; }
  this.#onEnd.push(onEnd);
  return () => { this.#onEnd = this.#onEnd.filter(f => f !== onEnd); };
 }

 /** Sends a frame, or throws when it cannot go out: the socket ended, or is closing, which a
  *  browser tells only by dropping the frame. handing runs just before the frame is handed to the
  *  socket: from then on herdr may have it, even if the socket throws (herdrup#612 review). */
 send(data: Uint8Array, handing?: () => void) {
  const end = this.#end;
  if (end !== null) throw end === "eof" ? closed() : end.error;
  if (this.#ws.readyState !== 1) throw closed();
  handing?.();
  // Every frame is a fresh ciphertext from @noble/ciphers, backed by an ArrayBuffer of its own;
  // its type only says ArrayBufferLike.
  const frame = data as Uint8Array<ArrayBuffer>;
  this.#ws.send(frame);
 }

 /** The next frame, or null after a clean close. Frames that arrived before a close are read first. */
 async read(): Promise<Received | null> {
  for (;;) {
   const next = this.#inbox.shift();
   if (next !== undefined) { if (next !== "text") this.#queued -= next.length; return next; }
   const end = this.#end;
   if (end === "eof") return null;
   if (end !== null) throw end.error;
   const { promise, resolve } = Promise.withResolvers<void>();
   this.#wake = resolve;
   await promise;
  }
 }

 close() { this.abort(closed()); }

 /** Closes the socket; a read waiting on it fails with reason. */
 abort(reason: unknown) {
  this.#signal.removeEventListener("abort", this.#onAbort);
  this.#finish({ error: reason });
  this.#ws.onopen = this.#ws.onmessage = this.#ws.onerror = this.#ws.onclose = null;
  try { this.#ws.close(); } catch { /* already closed */ }
 }
}

/** The admission reply, message 2's payload (session.go:47-59; an owner's: herdr guest/owner.rs
 *  admit_in, with mode "owner", the grant, and the statement's deadline). */
export interface HelloReply {
 ok: boolean;
 error: string;
 mode: string;
 /** When the host ends an account-bound session unless a newer statement arrives in-band; 0 for none. */
 deadlineUnix: number;
 /** An owner session's grant scope, "chat" or "terminal" (herdr guest/owner.rs admit_in); "" for a guest's. */
 scope: string;
 guestID: string;
 name: string;
 machineLabel: string;
 ownerName: string;
 agent: { name: string; target: string } | null;
 folder: FolderInfo | null;
 features: Features;
}

/** Decodes the reply as Go's json.Unmarshal into helloReply would: null is absent, a wrong type fails,
 *  and ok must be present. */
function parseHelloReply(plaintext: Uint8Array): HelloReply {
 const invalid = () => other("The shared machine's secure reply is invalid.");
 let value: unknown;
 try { value = JSON.parse(new TextDecoder().decode(plaintext)); } catch { throw invalid(); }
 if (typeof value !== "object" || value === null || Array.isArray(value)) throw invalid();
 const object = value as Record<string, unknown>;
 const text = (key: string): string => {
  const field = object[key];
  if (field === undefined || field === null) return "";
  if (typeof field !== "string") throw invalid();
  return field;
 };
 const flag = (from: Record<string, unknown>, key: string): boolean => {
  const field = from[key];
  if (field === undefined || field === null) return false;
  if (typeof field !== "boolean") throw invalid();
  return field;
 };
 const record = (field: unknown): Record<string, unknown> | null => {
  if (field === undefined || field === null) return null;
  if (typeof field !== "object" || Array.isArray(field)) throw invalid();
  return field as Record<string, unknown>;
 };
 const whole = (from: Record<string, unknown>, key: string): number => {
  const field = from[key];
  if (field === undefined || field === null) return 0;
  if (!Number.isSafeInteger(field) || (field as number) < 0) throw invalid();
  return field as number;
 };
 if (typeof object.ok !== "boolean") throw invalid();
 const agent = record(object.agent);
 const folder = record(object.folder);
 const features = record(object.features) ?? {};
 const reply: HelloReply = {
  ok: object.ok, error: text("error"), mode: text("mode"), deadlineUnix: whole(record(object.account) ?? {}, "deadline_unix"), scope: text("scope"), guestID: text("guest_id"), name: text("name"), machineLabel: text("machine_label"), ownerName: text("owner_name"),
  agent: null, folder: null,
  features: {
   gram: flag(features, "gram"), push: flag(features, "push"), multiRequest: flag(features, "multi_request"),
   ...(flag(features, "folder") ? { folder: true } : {}),
  },
 };
 if (agent !== null) {
  const name = agent.name ?? "", target = agent.target ?? "";
  if (typeof name !== "string" || typeof target !== "string") throw invalid();
  reply.agent = { name, target };
 }
 if (folder !== null) {
  const id = folder.id ?? "", name = folder.name ?? "";
  if (typeof id !== "string" || typeof name !== "string") throw invalid();
  reply.folder = { id, name, deleted: flag(folder, "deleted") };
 }
 return reply;
}

/** session.go:68-81: a guest hello's refusal; an account-bound share's codes are accountRefusal's.
 *  An owner link reads its own codes first (TransportLink.refusal). */
function refusal(code: string): GuestError {
 const account = accountRefusal(code);
 if (account !== null) return account;
 switch (code) {
  case "unknown": case "revoked": return revoked();
  case "invite_used": return other("This invitation was already used. Ask the owner for a new one.");
  case "invite_expired": return expired();
  case "invite_invalid": return other("The owner did not accept this invitation. Ask for a new link.");
  case "folder_deleted": return other("This shared folder was deleted by the owner.");
  default: return other("The shared machine refused this guest connection.");
 }
}

/** An authenticated relay connection (session.go:61-66). */
class Session {
 /** When the handshake that read reply's features finished (ms since the epoch), set by #connect. */
 handshook = 0;
 /** The grant's agent revision when this session's hello was accepted; 0 when admitted from a stale hello. */
 agentRev = 0;
 constructor(private readonly socket: RelaySocket, private readonly noise: NoiseSession, readonly reply: HelloReply) {}

 close() { this.socket.close(); }
 /** Closes the session; a read waiting on it fails with reason. */
 abort(reason: unknown) { this.socket.abort(reason); }
 /** Open, and herdr sent nothing on it since the last reply: fit to carry the next request. */
 get quiet(): boolean { return this.socket.quiet; }
 whenEnded(onEnd: () => void): () => void { return this.socket.whenEnded(onEnd); }

 /** session.go sendLine: the line and its "\n", split at the plaintext limit. onFrame hears each
  *  frame about to be handed to the socket: until one is, herdr cannot have the request. */
 sendLine(line: Uint8Array, onFrame?: () => void) {
  const framed = new Uint8Array(line.length + 1);
  framed.set(line);
  framed[line.length] = 0x0a;
  for (let at = 0; at < framed.length; at += MAX_NOISE_PLAINTEXT) {
   this.socket.send(this.noise.encrypt(framed.subarray(at, at + MAX_NOISE_PLAINTEXT)), onFrame);
  }
 }

 /** Keeps an account-bound session past its deadline (herdr link/session.rs refreshed): before
  *  each deadline a newer statement goes as one whole message, {"t":"account.refresh",…}, which
  *  never reaches the API and gets no reply. A statement that can't be had lets the host end the
  *  session at its deadline; the next call connects with a fresh one. Refreshing stops once the
  *  sign-in the session was admitted in ends (admitted false: signed out, or another sign-in),
  *  and a statement whose own sign-in ended is never sent. */
 keepAccount(deadlineMs: number, next: (signal: AbortSignal) => Promise<AccountStatement>, now: () => number, admitted: () => boolean) {
  const life = new AbortController();
  let timer: ReturnType<typeof setTimeout> | null = null;
  this.whenEnded(() => { life.abort(); if (timer !== null) clearTimeout(timer); });
  const arm = (until: number) => {
   if (life.signal.aborted) return;
   timer = setTimeout(async () => {
    timer = null;
    // The session stays with the sign-in it was admitted in (admitted: its hello's statement).
    if (!admitted()) return;
    let statement: AccountStatement;
    try { statement = await next(life.signal); } catch { return; }
    if (life.signal.aborted || !admitted() || !statement.live()) return;
    try { this.socket.send(this.noise.encrypt(new TextEncoder().encode(JSON.stringify({ t: "account.refresh", account: statement.jws })))); }
    catch { return; }
    arm(statement.expMs);
   }, Math.max(1_000, until - REFRESH_AHEAD_MS - now()));
  };
  arm(deadlineMs);
 }

 /** session.go:199-212: the next decrypted frame, or null after a clean close. */
 async readChunk(): Promise<Uint8Array | null> {
  const frame = await this.socket.read();
  if (frame === null) return null;
  if (frame === "text") throw other("The relay sent an unencrypted message; the connection was refused.");
  try {
   return this.noise.decrypt(frame);
  } catch {
   throw other("A shared-machine message failed authentication; the connection was refused.");
  }
 }
}

/** session.go:125-178: dial, handshake, and the host's admission. */
/** The hello's session ended before it went out. */
const helloStale = () => closed();

/** live, when given, is checked right before dialing and before sending; stale is the error when
 *  it says the hello may no longer go. admitSignal, when given, bounds only dial + Noise admission
 *  and is detached before returning the admitted session so stream lifetime stays on signal. */
async function openSession(endpoint: Endpoint, identity: StaticKey, hello: Uint8Array, signal: AbortSignal, factory: WebSocketFactory, live?: () => boolean, refuse: (code: string) => GuestError = refusal, stale: () => GuestError = helloStale, admitSignal?: AbortSignal): Promise<Session> {
 const address = socketURL(endpoint);
 if (endpoint.hostPublicKey.length !== 32) throw other("The shared machine's saved identity is damaged.");
 const handshake = new Initiator({ hostID: endpoint.hostID, hostPublicKey: endpoint.hostPublicKey, staticKey: identity });
 let message: Uint8Array;
 try {
  message = await handshake.writeHello(hello);
 } catch (error) {
  throw other(`prepare secure guest hello: ${error instanceof Error ? error.message : String(error)}`);
 }
 if (live && !live()) throw stale();
 const socket = await RelaySocket.connect(address, factory, signal, admitSignal);
 const onAdmitAbort = () => socket.abort(admitSignal!.reason);
 admitSignal?.addEventListener("abort", onAdmitAbort, { once: true });
 try {
  if (admitSignal?.aborted) throw admitSignal.reason;
  if (live && !live()) throw stale();
  socket.send(message);
  const reply = await socket.read();
  if (reply === null) throw other("The shared machine closed the connection during the secure handshake.");
  if (reply === "text") throw other("The relay did not return a secure binary handshake.");
  let established: { payload: Uint8Array; session: NoiseSession };
  try {
   established = await handshake.readReply(reply);
  } catch {
   throw other("Could not verify the shared machine's identity. The secure connection was refused.");
  }
  const admission = parseHelloReply(established.payload);
  if (!admission.ok) throw refuse(admission.error);
  return new Session(socket, established.session, admission);
 } catch (error) {
  socket.close();
  throw error;
 } finally {
  admitSignal?.removeEventListener("abort", onAdmitAbort);
 }
}

export interface AcceptOptions {
 /** Milliseconds since the epoch; default Date.now(). */
 now?: number;
 signal?: AbortSignal;
 webSocket?: WebSocketFactory;
 /** "Add to my account": the statements of the HerdrUp account to bind the share to. Used only
  *  for an invite whose host offers it (Invite.accounts); without it, or for any other invite,
  *  the share is this browser's alone ("Only this device"), as before. */
 account?: StatementSource;
}

/** Redeems an invitation for this browser's identity (session.go:214-246). Bound to an account
 *  (options.account), the hello carries its statement for the host (herdr guest/store.rs
 *  admit_in); a statement the host refused as stale or invalid is dropped and a fresh one sent
 *  once: the invite stays unused until a redemption is admitted. The redemption is pinned to the
 *  sign-in of its first statement: a retry under another (account_changed) sends nothing, since
 *  herdr would bind the invite to that account for good. */
export async function acceptInvite(invite: Invite, identity: StaticKey, device: string, options: AcceptOptions = {}): Promise<Access> {
 const now = options.now ?? Date.now();
 if (now >= invite.expires.getTime()) throw expired();
 const statements = invite.accounts ? options.account : undefined;
 const { signal, dispose } = linkSignals([options.signal], ROUND_TRIP_LIMIT_MS);
 try {
  let connected: Session;
  let first: AccountStatement | undefined;
  // The statement of the hello herdr admitted: a share it binds is bound to its account.
  let admitted: AccountStatement | undefined;
  for (let attempt = 0; ; attempt++) {
   // A retry stays in the sign-in of the first hello: herdr would bind the invite to another
   // account for good (helloStatement).
   const got = statements === undefined ? undefined : await helloStatement(statements, invite.endpoint.hostID, signal, first?.live, accountChanged);
   const pin = first;
   const statement = got === undefined || pin === undefined ? got : { ...got, live: () => pin.live() && got.live() };
   first ??= got;
   const hello = invite.helloPayload(device, statement?.jws);
   try {
    connected = await openSession(invite.endpoint, identity, hello, signal, options.webSocket ?? browserWebSocket, statement?.live, refusal, pin === undefined ? helloStale : accountChanged);
    admitted = statement;
    break;
   } catch (error) {
    // Every statement the host refused as stale or invalid is dropped; a fresh one goes once.
    if (statement !== undefined && freshStatementMayAdmit(error)) {
     statements?.drop(invite.endpoint.hostID, statement.jws);
     if (attempt === 0) continue;
    }
    throw error;
   } finally {
    hello.fill(0);
   }
  }
  connected.close();
  const reply = connected.reply;
  const isFolder = reply.folder !== null && validFolderName(reply.folder.id);
  if (reply.guestID === "") {
   throw other("The owner accepted the invitation but returned incomplete access. Ask the owner to inspect the guest grant before trying again.");
  }
  const boundFields = admitted !== undefined && reply.deadlineUnix > 0 ? { accountBound: true, account: admitted.account } : {};
  // session.go Accept: a folder invite is admitted only as that folder and an agent invite only as an
  // agent; a reply of the other kind (or another folder) is never saved as access.
  if (isFolder !== invite.isFolder || (isFolder && reply.folder!.id !== invite.folderID)) {
   throw other("The owner accepted the invitation but returned incomplete access. Ask the owner to inspect the guest grant before trying again.");
  }
  if (isFolder) {
   const folder = reply.folder!;
   // The title as Go keeps it: agentName carries it too, so every reader of a share's name has one.
   const folderName = validFolderName(folder.name) ? folder.name : invite.displayTitle;
   return {
    guestID: reply.guestID, guestName: reply.name || invite.guestName, machineLabel: reply.machineLabel || invite.machineLabel,
    ownerName: reply.ownerName || invite.ownerName, agentName: folderName, agentTarget: "",
    folderID: folder.id, folderName, ...(folder.deleted ? { folderDeleted: true } : {}),
    endpoint: invite.endpoint, acceptedAt: new Date(now),
    ...boundFields,
   };
  }
  if (reply.agent === null || !validTarget(reply.agent.target)) {
   throw other("The owner accepted the invitation but returned incomplete access. Ask the owner to inspect the guest grant before trying again.");
  }
  return {
   guestID: reply.guestID, guestName: reply.name || invite.guestName, machineLabel: reply.machineLabel || invite.machineLabel,
   ownerName: reply.ownerName || invite.ownerName, agentName: validLabel(reply.agent.name) ? reply.agent.name : invite.agentName, agentTarget: reply.agent.target,
   endpoint: invite.endpoint, acceptedAt: new Date(now),
   // Bound when herdr says so: an account-bound session has a statement deadline.
   ...boundFields,
  };
 } finally {
  dispose();
 }
}

/** The first connect on this browser of a share bound to the account, from the account's item for
 *  it (AccountService DESIGN §5.1): a returning hello with the grant's id and the account's
 *  statement, which herdr (guest/store.rs admit_returning) takes from any device of the account,
 *  adding this one to the share. A statement refused as stale or invalid is dropped and a fresh
 *  one sent once. Returns the grant as the host admitted it, bound to the account. */
export async function openShare(share: Pick<Access, "endpoint" | "guestID" | "machineLabel" | "ownerName" | "agentName">, identity: StaticKey, statements: StatementSource, options: Omit<AcceptOptions, "account"> = {}): Promise<Access> {
 const link = guestLink({ ...share, guestName: "", agentTarget: "", acceptedAt: new Date(0), accountBound: true }, statements);
 const { signal, dispose } = linkSignals([options.signal], ROUND_TRIP_LIMIT_MS);
 try {
  let connected: Session;
  let earlier: (() => boolean) | undefined;
  let account: string | undefined;
  for (let attempt = 0; ; attempt++) {
   // A retry stays in the sign-in of the attempt before it (guestLink's earlier).
   const hello = await link.hello(signal, earlier);
   try {
    connected = await openSession(share.endpoint, identity, hello.payload, signal, options.webSocket ?? browserWebSocket, hello.live, refusal, hello.stale);
    account = hello.account;
    break;
   } catch (error) {
    // Every refused statement is dropped; a fresh one goes once.
    if (freshStatementMayAdmit(error)) {
     hello.refused?.();
     if (attempt === 0) { earlier = hello.live; continue; }
    }
    throw error;
   }
  }
  connected.close();
  const reply = connected.reply;
  link.admit(reply);
  // herdr bound this browser to the share only with a statement deadline in its reply.
  if (reply.deadlineUnix === 0) throw other("The shared machine didn't take this browser into your account's shared access.");
  const isFolder = reply.features.folder === true || (reply.folder !== null && reply.folder.id !== "");
  if (isFolder) {
   if (reply.folder === null || !validFolderName(reply.folder.id)) {
    throw other("The shared machine returned incomplete access. Ask the owner to inspect the guest grant before trying again.");
   }
   const folderName = validFolderName(reply.folder.name) ? reply.folder.name : share.agentName || reply.folder.id;
   return {
    guestID: reply.guestID, guestName: reply.name, machineLabel: reply.machineLabel || share.machineLabel, ownerName: reply.ownerName || share.ownerName,
    agentName: folderName, agentTarget: "",
    folderID: reply.folder.id, folderName, ...(reply.folder.deleted ? { folderDeleted: true } : {}),
    endpoint: share.endpoint, acceptedAt: new Date(options.now ?? Date.now()), accountBound: true,
    ...(account !== undefined ? { account } : {}),
   };
  }
  if (reply.agent === null || !validTarget(reply.agent.target)) {
   throw other("The shared machine returned incomplete access. Ask the owner to inspect the guest grant before trying again.");
  }
  return {
   guestID: reply.guestID, guestName: reply.name, machineLabel: reply.machineLabel || share.machineLabel, ownerName: reply.ownerName || share.ownerName,
   agentName: validLabel(reply.agent.name) ? reply.agent.name : share.agentName, agentTarget: reply.agent.target, endpoint: share.endpoint, acceptedAt: new Date(options.now ?? Date.now()), accountBound: true,
   ...(account !== undefined ? { account } : {}),
  };
 } finally {
  dispose();
 }
}

/** A session's reply lines (transport.go lineReader); frame boundaries are unrelated to them. next
 *  resolves to null after the host's clean close. */
class LineReader {
 #session: Session;
 #pending: Uint8Array = new Uint8Array(0);

 constructor(session: Session) { this.#session = session; }

 /** Whether bytes past the last line arrived: herdr sent more than a reply. */
 get leftover(): boolean { return this.#pending.length > 0; }

 async next(): Promise<string | null> {
  const parts: Uint8Array[] = [];
  let length = 0;
  for (;;) {
   const at = this.#pending.indexOf(0x0a);
   if (at >= 0) {
    if (length + at > MAX_REPLY_LINE_BYTES) throw other("Shared-machine reply exceeds the maximum line size.");
    parts.push(this.#pending.subarray(0, at));
    this.#pending = this.#pending.subarray(at + 1);
    return new TextDecoder().decode(parts.length === 1 ? parts[0] : joinParts(parts, length + at));
   }
   if (length + this.#pending.length > MAX_REPLY_LINE_BYTES) throw other("Shared-machine reply exceeds the maximum line size.");
   if (this.#pending.length > 0) { parts.push(this.#pending); length += this.#pending.length; }
   this.#pending = new Uint8Array(0);
   const chunk = await this.#session.readChunk();
   if (chunk === null) {
    if (length > 0) throw other("The shared machine closed the connection in the middle of a reply.");
    return null;
   }
   this.#pending = chunk;
  }
 }
}

/** A request's reply lines on a session of its own (transport.go relayStream). next resolves to
 *  null after the host's clean close. */
export class GuestStream implements AsyncIterable<string> {
 #session: Session;
 #lines: LineReader;
 #dispose: () => void;
 #closed = false;

 constructor(session: Session, dispose: () => void) {
  this.#session = session;
  this.#lines = new LineReader(session);
  this.#dispose = dispose;
 }

 next(): Promise<string | null> { return this.#lines.next(); }

 close() {
  if (this.#closed) return;
  this.#closed = true;
  this.#session.close();
  this.#dispose();
 }

 async *[Symbol.asyncIterator](): AsyncIterator<string> {
  try {
   for (let line = await this.next(); line !== null; line = await this.next()) yield line;
  } finally {
   this.close();
  }
 }
}

function joinParts(parts: Uint8Array[], length: number): Uint8Array {
 const out = new Uint8Array(length);
 let at = 0;
 for (const part of parts) { out.set(part, at); at += part.length; }
 return out;
}

/** internal/bridge/client.go:265-281: a reply's result, or its API error. */
export function decodeReply(line: string): unknown {
 let reply: unknown;
 try { reply = JSON.parse(line); } catch (error) { throw other(`decode herdr reply: ${error instanceof Error ? error.message : String(error)}`); }
 if (typeof reply !== "object" || reply === null || Array.isArray(reply)) throw other("decode herdr reply: not an object");
 const error = "error" in reply ? reply.error : null;
 if (error !== undefined && error !== null) {
  if (typeof error !== "object" || Array.isArray(error)) throw other("decode herdr reply: malformed error");
  const code = "code" in error && typeof error.code === "string" ? error.code : "";
  const message = "message" in error && typeof error.message === "string" ? error.message : "";
  throw new HerdrAPIError(code, message, error);
 }
 return "result" in reply ? reply.result ?? null : null;
}

/** Serializes returning hello handshakes (admission + observation/application) across one or more
 *  transports sharing a guest grant so host evaluation order and client observation order always
 *  match, and tracks the grant's agent revision so in-flight agent.list calls and cached names
 *  detect rebinds. */
export class HelloOrder {
 #locked = false;
 #waiters: { grant: () => void; cancel: () => void }[] = [];
 #agentRev = 1;
 #agentTarget: string;
 #agentName: string;

 constructor(agentTarget = "", agentName = "") {
  this.#agentTarget = agentTarget;
  this.#agentName = agentName;
 }

 /** Acquires the grant's handshake gate, respecting signal. Returns an idempotent release callback
  *  that must be called once the handshake and its observation callbacks finish. */
 async acquire(signal: AbortSignal): Promise<() => void> {
  if (signal.aborted) throw signal.reason;
  if (this.#locked) {
   await new Promise<void>((resolve, reject) => {
    const waiter = {
     grant: () => {
      signal.removeEventListener("abort", onAbort);
      resolve();
     },
     cancel: () => {
      signal.removeEventListener("abort", onAbort);
      reject(signal.reason);
     },
    };
    const onAbort = () => {
     const idx = this.#waiters.indexOf(waiter);
     if (idx >= 0) {
      this.#waiters.splice(idx, 1);
      waiter.cancel();
     }
    };
    this.#waiters.push(waiter);
    signal.addEventListener("abort", onAbort, { once: true });
   });
  } else {
   this.#locked = true;
  }
  let released = false;
  const release = () => {
   if (released) return;
   released = true;
   const next = this.#waiters.shift();
   if (next !== undefined) next.grant();
   else this.#locked = false;
  };
  if (signal.aborted) {
   release();
   throw signal.reason;
  }
  return release;
 }

 get agentRev(): number { return this.#agentRev; }

 /** Records a validated agent observation from a serialized hello. Bumps agentRev when target or
  *  effective name changes. */
 observeAgent(target: string, name: string): boolean {
  const nextName = name || this.#agentName;
  const changed = target !== this.#agentTarget || nextName !== this.#agentName;
  if (changed) {
   this.#agentTarget = target;
   this.#agentName = nextName;
   this.#agentRev++;
  }
  return changed;
 }
}

/** What a transport connects to and how it is admitted: the hello each connect sends, and the
 *  check of the host's reply (a guest grant's id; an owner's mode). An account-bound link also
 *  gives the in-band refresh its statements, and may drop a statement the host refused. */
export interface TransportLink {
 endpoint: Endpoint;
 /** The hello for one connect; earlier is the liveness of the attempt before it within this
  *  connect (a retry after a refused statement), none for a connect's first. refused, when given,
  *  opts into one more attempt after the host refuses the hello's statement, and drops that exact
  *  statement first. live, when given, is checked just before dialing and before sending: a hello
  *  whose session ended (sign-out) is never sent; stale is then the error (default: closed). */
 hello(signal: AbortSignal, earlier?: () => boolean): Promise<LinkHello>;
 /** Throws to refuse a session the host admitted. Pure validation (no side effects). */
 admit(reply: HelloReply): void;
 /** Applies side effects (relabel, rebind) for an admitted hello accepted in causal order. */
 observe?(reply: HelloReply, order: HelloOrder): void;
 statement?(signal: AbortSignal): Promise<AccountStatement>;
 /** The link's own reading of a hello's refusal code (an owner's), or null for the guest one. */
 refusal?(code: string): GuestError | null;
}
/** One connect attempt's hello (TransportLink.hello); account: its statement's (an account-bound link's). */
export interface LinkHello { payload: Uint8Array; refused?: () => void; live?: () => boolean; stale?: () => GuestError; account?: string }

/** A guest grant's link (session.go Resume): {v:1, guest_id}; another grant's reply is a revocation.
 *  An account-bound share's hello adds its account's statement for the host, and its session is
 *  kept past each statement deadline with fresh ones (herdr guest/store.rs admit_returning); a
 *  bound share with no statements to give is account_required before anything is dialed. A
 *  retry within one connect stays in the sign-in of its first hello (a change stops it here,
 *  shareSignInChanged); each new connect takes the current sign-in's statement, and herdr checks
 *  it is the share's account (account_mismatch). labeled hears the machine's name every hello
 *  reply gives (its owner may have renamed it, herdr #519): a valid label, never an absent one
 *  (an older herdr's). rebound hears the shared agent's valid target (and valid name, or "" when
 *  absent/invalid) every hello reply gives (herdr rebinds the grant when the agent pane moves). */
export function guestLink(access: Access, statements?: StatementSource, labeled?: (label: string) => void, rebound?: (target: string, name: string) => void, folderChanged?: (folder: FolderInfo) => void): TransportLink {
 const hostID = access.endpoint.hostID;
 const admit = (reply: HelloReply) => {
  if (reply.guestID !== access.guestID) throw revoked();
 };
 const observe = (reply: HelloReply, order: HelloOrder) => {
  if (reply.machineLabel !== "" && validLabel(reply.machineLabel)) labeled?.(reply.machineLabel);
  if (reply.folder !== null && validFolderName(reply.folder.id)) {
   folderChanged?.({ id: reply.folder.id, name: validFolderName(reply.folder.name) ? reply.folder.name : "", deleted: reply.folder.deleted });
  }
  if (reply.agent !== null && validTarget(reply.agent.target)) {
   const name = validLabel(reply.agent.name) ? reply.agent.name : "";
   order.observeAgent(reply.agent.target, name);
   rebound?.(reply.agent.target, name);
  }
 };
 if (!access.accountBound) {
  const payload = new TextEncoder().encode(JSON.stringify({ v: 1, guest_id: access.guestID }));
  return {
   endpoint: access.endpoint,
   hello: async () => ({ payload }),
   admit,
   observe,
  };
 }
 const source = () => {
  if (statements === undefined) throw accountRefusal("account_required")!;
  return statements;
 };
 return {
  endpoint: access.endpoint,
  async hello(signal, earlier) {
   const { jws, live, account } = await helloStatement(source(), hostID, signal, earlier, shareSignInChanged);
   return {
    payload: new TextEncoder().encode(JSON.stringify({ v: 1, guest_id: access.guestID, account: jws })),
    refused: () => source().drop(hostID, jws),
    live: earlier ? () => earlier() && live() : live,
    account,
    ...(earlier ? { stale: shareSignInChanged } : {}),
   };
  },
  admit,
  observe,
  statement: signal => source().get(hostID, REFRESH_MIN_LEFT_MS, signal),
 };
}

/** A hello's statement from source. For a retry (earlier: the attempt before it), none is asked
 *  for once that attempt's sign-in has ended, and a lookup that fails after it ended (the cache's
 *  409 account_changed, say) is that change: changed() either way. A cancelled lookup stays
 *  cancelled, and one that fails under the same sign-in stays as it is. */
async function helloStatement(source: StatementSource, hostID: string, signal: AbortSignal, earlier: (() => boolean) | undefined, changed: () => GuestError): Promise<AccountStatement> {
 if (earlier && !earlier()) throw changed();
 try { return await source.get(hostID, HELLO_MIN_LEFT_MS, signal); }
 catch (error) {
  if (earlier && !signal.aborted && !earlier()) throw changed();
  throw error;
 }
}

export interface TransportOptions {
 /** The clock, in milliseconds; default Date.now. */
 now?: () => number;
 webSocket?: WebSocketFactory;
 /** A call's round-trip limit; ROUND_TRIP_LIMIT_MS outside tests. */
 callLimitMs?: number;
 /** A returning handshake's dial + Noise admission limit; HELLO_TIMEOUT_MS outside tests. */
 helloTimeoutMs?: number;
 /** Shared hello/rebind order coordinator for transports sharing one grant; defaults to private. */
 helloOrder?: HelloOrder;
}

/** A stream's options: signal ends it at any point. It has no sendSignal (never: a unary call's
 *  options, inline or in a variable, don't pass as a stream's). */
export interface StreamOptions { signal?: AbortSignal; sendSignal?: never }

/** A unary request's options: signal ends it at any point. sendSignal ends it only while it is
 *  unsent (waiting for a connection, the relay's admission and the handshake included): once its
 *  frame is handed to the socket herdr may act on it, so its reply is still awaited (within signal)
 *  whatever sendSignal does. onAgentRev hears the agent revision of the session that answered.
 *  freshSession drops any idle session and forces a fresh returning Noise handshake. */
export interface RequestOptions { signal?: AbortSignal; sendSignal?: AbortSignal; onAgentRev?: (rev: number) => void; freshSession?: boolean }

// tsc's check of the above (test/ isn't type-checked): a RequestOptions isn't a StreamOptions.
type Holds<T extends true> = T;
type UnaryOptionsAreNoStreamOptions = Holds<RequestOptions extends StreamOptions ? false : true>;

/** The idle session a call left for the next one, since `since`, with its expiry timer. */
interface IdleSession { session: Session; since: number; timer: ReturnType<typeof setTimeout>; unpark: () => void }

/** What a request on a session came to (transport.go roundTrip): its reply line and whether the
 *  session is still open, or its failure and whether a frame of it went out (so herdr may have it;
 *  a failure with none out is a NotSentError). */
type RoundTrip = { line: string; open: boolean } | { error: unknown; sent: boolean };

/** work before a request's first frame is handed to the socket: any failure is NotSentError. */
async function beforeSend<T>(work: () => T | Promise<T>): Promise<T> {
 try { return await work(); } catch (error) { throw notSent(error); }
}

/** guest_gate.rs serve_session (herdr #356) ends the session after these replies; owner_gate.rs
 *  (herdr #497) re-reads the grant before each request and ends it on owner_not_granted or
 *  owner_expired. */
const SESSION_ENDING_CODES = new Set(["guest_paused", "guest_revoked", "invalid_request", "owner_not_granted", "owner_expired"]);

/** Whether herdr serves further requests after a reply that decoded to error (transport.go
 *  keepsSession): not after the codes that end the session, nor after a reply that did not decode. */
function keepsSession(error: unknown): boolean {
 if (error === null) return true;
 return error instanceof HerdrAPIError && !SESSION_ENDING_CODES.has(error.code);
}

/** Opens authenticated Noise sessions for API requests (transport.go Transport). A host that answers
 *  further requests on a session (features.multi_request) keeps the one a call ends with for the
 *  next call, so polling stays under the relay's connect limit; otherwise every request has a fresh
 *  session. A call takes the idle session, so a session never carries two requests at once; calls
 *  that overlap it connect. Streams always have a session of their own. Closing the transport ends
 *  established streams, the idle session and pending handshakes. After a refused upgrade every
 *  request that needs a connect fails with a rate_limited GuestError, without connecting, until the
 *  backoff ends. */
export class GuestTransport {
 #link: TransportLink;
 #identity: StaticKey;
 #now: () => number;
 #factory: WebSocketFactory;
 #callLimitMs: number;
 #helloTimeoutMs: number;
 #order: HelloOrder;
 #life = new AbortController();
 #seq = 0;
 #features: Features = { gram: false, push: false, multiRequest: false };
 #scope = "";
 // backoffMs is the wait after the last refusal and retryAt its end; both 0 once a connect goes
 // through. refusals counts the refusals that started a backoff, so a connect that began before one
 // cannot end it.
 #backoffMs = 0;
 #retryAt = 0;
 #refusals = 0;
 #idle: IdleSession | null = null;
 // Dedicated idle slot for interactive terminal typing (pane.send_text) so background 15s polls
 // (agent.list, topics, groups) never steal the warm typing socket and force mid-typing reconnects.
 #typingIdle: IdleSession | null = null;

 constructor(link: TransportLink, identity: StaticKey, options: TransportOptions = {}) {
  this.#link = link;
  this.#identity = identity;
  this.#now = options.now ?? Date.now;
  this.#factory = options.webSocket ?? browserWebSocket;
  this.#callLimitMs = options.callLimitMs ?? ROUND_TRIP_LIMIT_MS;
  this.#helloTimeoutMs = options.helloTimeoutMs ?? HELLO_TIMEOUT_MS;
  this.#order = options.helloOrder ?? new HelloOrder();
 }

 get features(): Features { return { ...this.#features }; }
 /** The grant's current agent revision (bumps on rebind). */
 get agentRev(): number { return this.#order.agentRev; }
 /** The grant scope the newest admitted session came with (an owner link's; herdr reads the
  *  grant again per request, so a renewal's new scope shows on the next connect). "" before any. */
 get scope(): string { return this.#scope; }
 get closed(): boolean { return this.#life.signal.aborted; }
 /** Closes and discards any parked idle sessions so the next call performs a fresh handshake. */
 dropIdle() {
  const idle = this.#idle;
  this.#idle = null;
  if (idle !== null) { clearTimeout(idle.timer); idle.unpark(); idle.session.close(); }
  const typing = this.#typingIdle;
  this.#typingIdle = null;
  if (typing !== null) { clearTimeout(typing.timer); typing.unpark(); typing.session.close(); }
 }

 close() {
  if (!this.closed) this.#life.abort(closed());
  this.dropIdle();
 }

 /** When the transport connects again after a refusal; null when it is not waiting (transport.go:78-87). */
 rateLimitedUntil(): number | null {
  return this.#now() < this.#retryAt ? this.#retryAt : null;
 }

 /** transport.go:89-102: the next backoff after a refusal, unless one started while this connect
  *  was in flight, since the requests out at once all hear the same refusal. */
 #limited() {
  const now = this.#now();
  if (now < this.#retryAt) return;
  this.#backoffMs = relayBackoff(this.#backoffMs);
  this.#retryAt = now + this.#backoffMs;
  this.#refusals++;
 }

 /** transport.go:112-124: a connect the relay let through, begun after `refusals` refusals, ends the
  *  backoff only when none came while it was in flight (post-merge review of #103, F1). Only a
  *  fresh hello updates features so a delayed older hello never rolls them back. */
 #admitted(refusals: number, features: Features | null) {
  if (features !== null) this.#features = features;
  if (this.#refusals === refusals) { this.#backoffMs = 0; this.#retryAt = 0; }
 }

 /** One request and its decoded result, within ROUND_TRIP_LIMIT_MS (transport.go Call). It goes on
  *  the idle session if there is one; when that session was known to have ended before any frame of
  *  the request was handed to the socket, so herdr cannot have it, the request goes once more on a
  *  fresh session. Once a frame was handed over the request is never sent again, whatever the socket
  *  did: it could be an agent.prompt (herdrup#612 review). Every failure before a frame was handed
  *  over comes as NotSentError (errors.ts): the steps before the send run in beforeSend, and the
  *  hand-off itself is handOff's, on both sessions; any failure after it comes as itself. */
 async call(method: string, params?: unknown, options: RequestOptions = {}): Promise<unknown> {
  const { signal, dispose } = linkSignals([this.#life.signal, options.signal], this.#callLimitMs);
  // sendSignal first: a caller's pre-send signal that holds signal too (GuestClient.call's) already
  // has the reason that came first, also when both had ended before this call.
  const { signal: unsent, dispose: disposeUnsent } = linkSignals([options.sendSignal, signal]);
  const ends: Ends = { signal, unsent, detach: disposeUnsent };
  const typing = method === "pane.send_text";
  try {
   const request = await beforeSend(() => this.#request(method, params));
   // In the turn the idle session is taken and the request handed over: a call ended before then
   // sends nothing and leaves the idle session to the next call.
   if (unsent.aborted) throw notSent(unsent.reason);
   if (options.freshSession) this.dropIdle();
   const reused = options.freshSession ? null : (typing ? (this.#takeSlot("typing") ?? this.#takeSlot("default")) : this.#takeSlot("default"));
   if (reused !== null) {
    const outcome = await roundTrip(reused, request, ends);
    if ("line" in outcome) {
     options.onAgentRev?.(reused.agentRev);
     return this.#decode(reused, outcome, typing);
    }
    if (outcome.sent || unsent.aborted) throw outcome.error;
   }
   // The connection is made under sendSignal too (the relay's admission and the handshake); the
   // hand-off unlinks it, and from then on only signal ends the request.
   const session = await beforeSend(() => this.#connect(unsent));
   const outcome = await roundTrip(session, request, ends);
   if (!("line" in outcome)) throw outcome.error;
   options.onAgentRev?.(session.agentRev);
   return this.#decode(session, outcome, typing);
  } finally {
   disposeUnsent();
   dispose();
  }
 }

 /** One request whose reply lines are read until the host closes, e.g. pane.stream, on a session of
  *  its own: pane.stream takes a session over (transport.go OpenStream). The caller closes the stream. */
 async openStream(method: string, params?: unknown, options: StreamOptions = {}): Promise<GuestStream> {
  if (this.closed) throw this.#life.signal.reason;
  const { signal, dispose } = linkSignals([this.#life.signal, options.signal]);
  const { signal: waitSignal, dispose: disposeWait } = linkSignals([signal], Math.max(this.#callLimitMs, this.#helloTimeoutMs));
  let session: Session | null = null;
  try {
   session = await this.#connect(signal, waitSignal);
   disposeWait();
   session.sendLine(this.#request(method, params));
   return new GuestStream(session, dispose);
  } catch (error) {
   disposeWait();
   session?.close();
   dispose();
   throw error;
  }
 }

 #request(method: string, params: unknown): Uint8Array {
  const id = "herdrup:guest:" + ++this.#seq;
  return new TextEncoder().encode(JSON.stringify({ id, method, params: params ?? {} }));
 }

 /** A session for the access (transport.go connect), unless the relay's backoff holds connects back. */
 async #connect(lifeSignal: AbortSignal, waitSignal: AbortSignal = lifeSignal): Promise<Session> {
  if (this.#now() < this.#retryAt) throw rateLimited();
  let session: Session;
  // A retry's statement stays in the sign-in of the attempt before it (earlier); the session's
  // refreshes stay in the sign-in of the attempt admitted (admittedLive).
  let earlier: (() => boolean) | undefined, admittedLive: (() => boolean) | undefined;
  for (let attempt = 0; ; attempt++) {
   let hello: LinkHello | null = null;
   let release: (() => void) | null = null;
   try {
    hello = await this.#link.hello(waitSignal, earlier);
    release = await this.#order.acquire(waitSignal);
    const refusals = this.#refusals;
    if (this.#now() < this.#retryAt) throw rateLimited();
    const { signal: admitSignal, dispose: disposeAdmit } = linkSignals([waitSignal], this.#helloTimeoutMs);
    try {
     session = await openSession(this.#link.endpoint, this.#identity, hello.payload, lifeSignal, this.#factory, hello.live, code => this.#link.refusal?.(code) ?? refusal(code), hello.stale, admitSignal);
    } catch (error) {
     if (error instanceof GuestError && error.kind === "rate_limited") this.#limited();
     throw error;
    } finally {
     disposeAdmit();
    }
    admittedLive = hello.live;
    try { this.#link.admit(session.reply); } catch (error) { session.close(); throw error; }
    this.#link.observe?.(session.reply, this.#order);
    this.#scope = session.reply.scope;
    this.#admitted(refusals, session.reply.features);
    session.agentRev = this.#order.agentRev;
    session.handshook = this.#now();
    release();
    release = null;
    break;
   } catch (error) {
    release?.();
    // A refused statement is dropped, every time; a fresh one goes once: it may have gone stale
    // on the way.
    if (freshStatementMayAdmit(error) && hello?.refused) {
     hello.refused();
     if (attempt === 0) { earlier = hello.live; continue; }
    }
    throw error;
   }
  }
  if (session.reply.deadlineUnix > 0 && this.#link.statement) {
   const statement = this.#link.statement.bind(this.#link);
   session.keepAccount(session.reply.deadlineUnix * 1000, statement, this.#now, admittedLive ?? (() => true));
  }
  return session;
 }

 /** Decodes the reply line session carried, then leaves session idle for the next call when it is
  *  open and herdr keeps serving it, or closes it (transport.go decode). */
 #decode(session: Session, outcome: { line: string; open: boolean }, typing = false): unknown {
  let result: unknown, failure: unknown = null;
  try { result = decodeReply(outcome.line); } catch (error) { failure = error; }
  if (outcome.open && session.reply.features.multiRequest && keepsSession(failure) && session.agentRev !== 0 && session.agentRev === this.#order.agentRev) this.#park(session, typing);
  else session.close();
  if (failure !== null) throw failure;
  return result;
 }

 /** Takes the idle session from a slot, or null when there is none fit to carry a call. */
 #takeSlot(slot: "default" | "typing"): Session | null {
  const idle = slot === "typing" ? this.#typingIdle : this.#idle;
  if (slot === "typing") this.#typingIdle = null;
  else this.#idle = null;
  if (idle === null) return null;
  clearTimeout(idle.timer);
  idle.unpark();
  const now = this.#now();
  if (!idle.session.quiet || idle.session.agentRev !== this.#order.agentRev || now - idle.since >= REUSE_IDLE_LIMIT_MS || now - idle.session.handshook >= REUSE_AGE_LIMIT_MS) { idle.session.close(); return null; }
  return idle.session;
 }

 /** Leaves session idle for the next call, in place of any session idle already in that slot, until
  *  REUSE_IDLE_LIMIT_MS passes or herdr ends it (transport.go park). */
 #park(session: Session, typing = false) {
  if (this.#now() - session.handshook >= REUSE_AGE_LIMIT_MS) { session.close(); return; }
  if (this.closed) { session.close(); return; }
  const previous = typing ? this.#typingIdle : this.#idle;
  if (previous !== null) { clearTimeout(previous.timer); previous.unpark(); previous.session.close(); }
  const drop = () => {
   if (typing) {
    if (this.#typingIdle !== idle) return;
    this.#typingIdle = null;
   } else {
    if (this.#idle !== idle) return;
    this.#idle = null;
   }
   clearTimeout(idle.timer);
   session.close();
  };
  const idle: IdleSession = { session, since: this.#now(), timer: setTimeout(drop, REUSE_IDLE_LIMIT_MS), unpark: () => {} };
  if (typing) this.#typingIdle = idle;
  else this.#idle = idle;
  idle.unpark = session.whenEnded(drop);
 }
}

/** What ends a call's request (RequestOptions): signal at any point; unsent (signal and sendSignal,
 *  with the reason that ended it first) before the hand-off, which detaches sendSignal from it. */
interface Ends { signal: AbortSignal; unsent: AbortSignal; detach: () => void }

/** The one hand-off of a request to its session's socket, on a reused session and a fresh one
 *  alike. Synchronous, so nothing comes between its check and the send: a request whose pre-send
 *  signal (unsent, the one its admission waited under) has ended is never handed over, nor is one
 *  whose socket took no frame of it (both NotSentError, the first with unsent's reason); once a
 *  frame is out sendSignal is detached, and herdr may have the request. null when it went out
 *  whole, else the failure (the session is closed). */
function handOff(session: Session, request: Uint8Array, ends: Ends): { error: unknown; sent: boolean } | null {
 let sent = false;
 try {
  if (ends.unsent.aborted) throw ends.unsent.reason;
  session.sendLine(request, () => { sent = true; });
  return null;
 } catch (error) {
  session.close();
  return { error: sent ? error : notSent(error), sent };
 } finally {
  if (sent) ends.detach();
 }
}

/** Sends request on session (handOff) and reads its reply line (transport.go roundTrip). On a
 *  failure the session is closed; signal ending closes it with its reason, whether it ended before
 *  this began (handOff sends nothing then) or after. */
async function roundTrip(session: Session, request: Uint8Array, ends: Ends): Promise<RoundTrip> {
 const { signal } = ends;
 const abort = () => session.abort(signal.reason);
 // The listener is in place before handOff checks signal: no end goes unheard in between.
 signal.addEventListener("abort", abort, { once: true });
 try {
  const failed = handOff(session, request, ends);
  if (failed !== null) return failed;
  const lines = new LineReader(session);
  let line: string | null;
  try {
   line = await lines.next();
  } catch (error) {
   session.close();
   return { error, sent: true };
  }
  if (line === null) {
   session.close();
   return { error: other("The shared machine closed the connection before replying."), sent: true };
  }
  // Anything after the reply line, or an abort that closed the session meanwhile, spends it.
  return { line, open: !lines.leftover && !signal.aborted && session.quiet };
 } finally {
  signal.removeEventListener("abort", abort);
 }
}

// Multi-grant browser Guest Gram hub (src/web/gram.ts): when a browser guest holds multiple
// shared agents (e.g. fleetup + jarvis), Guest Gram discovers and polls all of them so the Gram
// sidebar lists every Gram-sharing agent and routes posts/read-marks/refreshes to the right grant.
import { afterAll, afterEach, beforeAll, expect, jest, test } from "bun:test";
import { grantKey } from "../src/grantKey";
import { guestGramView } from "../src/guestGramView";
import {
 GRAM_POLL_VISIBLE_MS,
 GUEST_FOLDER_MEMBERS_MS,
 gramDesk,
 guestGramDesk,
 setGuestGramSource,
 type GuestGrantSource,
} from "../src/web/gram";
import { events } from "../src/web/events";
import { registerFiles } from "../src/web/files";
import { setLink, type GuestAccess, type WebLink } from "../src/web/link";
import { setSharedAgents } from "../src/web/view";
import { HerdrAPIError, revoked } from "../src/webguest/errors";
import type { Access as TransportAccess } from "../src/webguest/transport";

const store = new Map<string, string>();
beforeAll(() => {
 Reflect.set(globalThis, "localStorage", {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => { store.set(k, v); },
  removeItem: (k: string) => void store.delete(k),
 });
});
afterAll(() => { Reflect.deleteProperty(globalThis, "localStorage"); });

afterEach(async () => {
 setGuestGramSource(null);
 await guestGramDesk.guestGramSetVisible!(false);
 setLink(null);
 setSharedAgents([]);
 store.clear();
});

function makeAccess(guestID: string, agentName: string, hostID = "H1"): TransportAccess {
 return {
  guestID, guestName: "test", machineLabel: "hetzner", ownerName: "jerry", agentName,
  agentTarget: "term-" + guestID,
  endpoint: { relay: "wss://relay.invalid", hostID, hostPublicKey: new Uint8Array(32) },
  acceptedAt: new Date(1000),
 };
}

function pageAccessOf(a: TransportAccess): GuestAccess {
 return {
  guestID: a.guestID, guestName: a.guestName, machineLabel: a.machineLabel, ownerName: a.ownerName,
  agentName: a.agentName, agentTarget: a.agentTarget,
  endpoint: { relay: a.endpoint.relay, hostID: a.endpoint.hostID, hostPublicKey: "" },
  acceptedAt: a.acceptedAt.toISOString(),
 } as unknown as GuestAccess;
}

function makeMockLink(
 access: TransportAccess,
 shareGram: boolean,
 handle: (method: string, params: Record<string, unknown>) => unknown,
): WebLink {
 return {
  access: pageAccessOf(access),
  features: () => ({ gram: shareGram, push: false }),
  call: async <T>(method: string, params?: unknown) => handle(method, (params ?? {}) as Record<string, unknown>) as T,
  stream: () => { throw new Error("no streams"); },
 };
}

async function settle() {
 for (let i = 0; i < 6; i++) await new Promise(r => setTimeout(r, 5));
}

test("multi-grant Guest Gram hub lists all Gram-sharing held grants and routes post/markRead/remove per grant", async () => {
 const fleetup = makeAccess("g-fleetup", "fleetup");
 const jarvis = makeAccess("g-jarvis", "jarvis");
 const fleetupID = grantKey(fleetup);
 const jarvisID = grantKey(jarvis);

 let held: TransportAccess[] = [fleetup, jarvis];
 const watchers = new Set<() => void>();
 const closed: string[] = [];
 const fleetupCalls: [string, Record<string, unknown>][] = [];
 const jarvisCalls: [string, Record<string, unknown>][] = [];

 let jarvisMessages = [
  { id: "jm1", direction: "agent_to_owner", from: "jarvis", text: "hello from jarvis", created_unix_ms: 2000, read_by_owner: false },
 ];
 const fleetupMessages = [
  { id: "fm1", direction: "agent_to_owner", from: "fleetup", text: "hello from fleetup", created_unix_ms: 1000, read_by_owner: false },
 ];

 const fleetupLink = makeMockLink(fleetup, true, (method, params) => {
  fleetupCalls.push([method, params]);
  if (method === "gram.list") return { messages: fleetupMessages, has_more: false };
  if (method === "gram.mark_read") return { type: "ok" };
  throw new Error("unexpected fleetup " + method);
 });

 const source: GuestGrantSource = {
  listGrants: async () => [...held],
  openGrant: async (grant) => {
   const id = grantKey(grant);
   const link = makeMockLink(grant, true, (method, params) => {
    jarvisCalls.push([method, params]);
    if (method === "agent.list") return { type: "agent_list", agents: [{ terminal_id: grant.agentTarget, name: grant.agentName }] };
    if (method === "gram.list") return { messages: jarvisMessages, has_more: false };
    if (method === "gram.mark_read") {
     const ids = params.ids as string[];
     jarvisMessages = jarvisMessages.map(m => ids.includes(m.id) ? { ...m, read_by_owner: true } : m);
     return { type: "ok" };
    }
    if (method === "gram.post") {
     const posted = { id: "jp1", direction: "owner_to_agent", from: "guest", to: String(params.to ?? ""), text: String(params.text ?? ""), created_unix_ms: 3000, read_by_owner: true };
     jarvisMessages = [posted, ...jarvisMessages];
     return { type: "gram_sent", message: posted };
    }
    throw new Error("unexpected jarvis " + method);
   });
   return { link, close: () => { closed.push(id); } };
  },
  onChange: (f) => { watchers.add(f); return () => { watchers.delete(f); }; },
 };

 setGuestGramSource(source);
 setLink(fleetupLink, null);
 await guestGramDesk.guestGramSetVisible!(true);
 await settle();

 const raw = await guestGramDesk.guestGramState!();
 expect(raw.active).toBe(true);
 expect(raw.grants.map(item => [item.grant.id, item.grant.agent, item.grant.gram, item.grant.ready])).toEqual([
  [fleetupID, "fleetup", true, true],
  [jarvisID, "jarvis", true, true],
 ]);

 // guestGramView merges both grants into the sidebar groups and combined feed.
 const view = guestGramView(raw, null);
 expect(view.offered).toBe(true);
 expect(view.groups.flatMap(group => group.rows.map(r => r.grant.agent))).toEqual(["jarvis", "fleetup"]);
 expect(view.snapshot.messages.map(m => m.text)).toEqual(["hello from jarvis", "hello from fleetup"]);

 // Selecting jarvis as recipient routes gramPost to jarvis's link, not fleetup's.
 await guestGramDesk.guestGramSetRecipient!(jarvisID);
 await gramDesk.gramPost!("ping jarvis", [], []);
 expect(jarvisCalls.some(([m, p]) => m === "gram.post" && p.to === "jarvis" && p.text === "ping jarvis")).toBe(true);
 expect(fleetupCalls.some(([m]) => m === "gram.post")).toBe(false);

 // Marking a jarvis message read routes to jarvis's link via the "<grant>\x1f<id>" prefix.
 await gramDesk.gramMarkRead!(jarvisID + "\u001f" + "jm1");
 expect(jarvisCalls.some(([m, p]) => m === "gram.mark_read" && Array.isArray(p.ids) && p.ids[0] === "jm1")).toBe(true);
 expect(fleetupCalls.some(([m]) => m === "gram.mark_read")).toBe(false);

 // Removing jarvis from held grants closes its background link and removes it from guestGramState.
 held = [fleetup];
 for (const f of watchers) f();
 await settle();
 expect(closed).toEqual([jarvisID]);
 expect((await guestGramDesk.guestGramState!()).grants.map(item => item.grant.id)).toEqual([fleetupID]);
});

function makeMockLinkWithFeatures(
 access: TransportAccess,
 getFeatures: () => { gram: boolean; push: boolean; multiRequest: boolean },
 handle: (method: string, params: Record<string, unknown>, signal?: AbortSignal) => unknown,
): WebLink {
 return {
  access: pageAccessOf(access),
  features: getFeatures,
  call: async <T>(method: string, params?: unknown, signal?: AbortSignal) => handle(method, (params ?? {}) as Record<string, unknown>, signal) as T,
  stream: () => { throw new Error("no streams"); },
 };
}

async function flushMicrotasks(rounds = 24) {
 for (let i = 0; i < rounds; i++) await Promise.resolve();
}

test("a malformed sibling row missing its sender surfaces on that lane without breaking healthy feeds (#691)", async () => {
 const active = makeAccess("g-healthy", "fleetup", "H1");
 const broken = makeAccess("g-broken", "jarvis", "H2");
 const activeID = grantKey(active);
 const brokenID = grantKey(broken);

 let badResponse = true;
 const activeLink = makeMockLinkWithFeatures(
  active,
  () => ({ gram: true, push: false, multiRequest: true }),
  method => {
   if (method === "gram.list") {
    return { messages: [{ id: "ok1", direction: "agent_to_owner", from: "fleetup", text: "healthy message", created_unix_ms: 1000, read: false }], has_more: false };
   }
   throw new Error("unexpected active " + method);
  },
 );

 const source: GuestGrantSource = {
  listGrants: async () => [active, broken],
  openGrant: async grant => ({
   link: makeMockLinkWithFeatures(
    grant,
    () => ({ gram: true, push: false, multiRequest: true }),
    method => {
     if (method === "agent.list") return { type: "agent_list", agents: [{ terminal_id: grant.agentTarget, name: grant.agentName }] };
     if (method === "gram.list") {
      if (badResponse) {
       // Missing `from` sender field on sibling row.
       return { messages: [{ id: "bad1", direction: "agent_to_owner", text: "corrupt row", created_unix_ms: 2000, read: false }], has_more: false };
      }
      return { messages: [{ id: "good1", direction: "agent_to_owner", from: "jarvis", text: "recovered row", created_unix_ms: 3000, read: false }], has_more: false };
     }
     throw new Error("unexpected broken " + method);
    },
   ),
   close: () => {},
  }),
  onChange: () => () => {},
 };

 setGuestGramSource(source);
 setLink(activeLink, null);
 await guestGramDesk.guestGramSetVisible!(true);
 await settle();

 const state = await guestGramDesk.guestGramState!();
 const healthyLane = state.grants.find(item => item.grant.id === activeID)!;
 const brokenLane = state.grants.find(item => item.grant.id === brokenID)!;
 expect(healthyLane.gram.phase).toBe("loaded");
 expect(healthyLane.gram.messages.map(m => m.text)).toEqual(["healthy message"]);
 expect(brokenLane.gram.phase).toBe("unavailable");
 expect(brokenLane.gram.messages).toEqual([]);
 expect(brokenLane.grant.error).toContain("sender");

 // guestGramView still renders the healthy lane without throwing.
 const view = guestGramView(state, null);
 expect(view.snapshot.messages.map(m => m.text)).toEqual(["healthy message"]);

 // When the sibling sends valid rows again, refresh clears the lane error and loads it.
 badResponse = false;
 await guestGramDesk.guestGramRefresh!([brokenID]);
 const recovered = (await guestGramDesk.guestGramState!()).grants.find(item => item.grant.id === brokenID)!;
 expect(recovered.gram.phase).toBe("loaded");
 expect(recovered.grant.error).toBeUndefined();
 expect(recovered.gram.messages.map(m => m.text)).toEqual(["recovered row"]);
});

test("guestGramLoadOlder attempts every requested lane independently when one lane fails (#690)", async () => {
 const a = makeAccess("g-a", "alpha", "H1");
 const b = makeAccess("g-b", "beta", "H2");
 const aID = grantKey(a);
 const bID = grantKey(b);

 let failAOlder = true;
 const bOlderCursors: string[] = [];

 const aLink = makeMockLinkWithFeatures(
  a,
  () => ({ gram: true, push: false, multiRequest: true }),
  (method, params) => {
   if (method === "gram.list") {
    if (params.before_id) {
     if (failAOlder) throw new Error("alpha older page failed");
     return { messages: [{ id: "a-old", direction: "agent_to_owner", from: "alpha", text: "alpha old", created_unix_ms: 100, read: true }], has_more: false };
    }
    return { messages: [{ id: "a-new", direction: "agent_to_owner", from: "alpha", text: "alpha new", created_unix_ms: 500, read: true }], has_more: true };
   }
   throw new Error("unexpected a " + method);
  },
 );

 const source: GuestGrantSource = {
  listGrants: async () => [a, b],
  openGrant: async grant => ({
   link: makeMockLinkWithFeatures(
    grant,
    () => ({ gram: true, push: false, multiRequest: true }),
    (method, params) => {
     if (method === "agent.list") return { type: "agent_list", agents: [{ terminal_id: grant.agentTarget, name: grant.agentName }] };
     if (method === "gram.list") {
      if (params.before_id) {
       bOlderCursors.push(String(params.before_id));
       return { messages: [{ id: "b-old", direction: "agent_to_owner", from: "beta", text: "beta old", created_unix_ms: 200, read: true }], has_more: false };
      }
      return { messages: [{ id: "b-new", direction: "agent_to_owner", from: "beta", text: "beta new", created_unix_ms: 600, read: true }], has_more: true };
     }
     throw new Error("unexpected b " + method);
    },
   ),
   close: () => {},
  }),
  onChange: () => () => {},
 };

 setGuestGramSource(source);
 setLink(aLink, null);
 await guestGramDesk.guestGramSetVisible!(true);
 await settle();

 // A fails on older page, yet B must still be paged independently and advance its messages.
 await expect(guestGramDesk.guestGramLoadOlder!([aID, bID])).rejects.toThrow("alpha older page failed");
 expect(bOlderCursors).toEqual(["b-new"]);

 const afterPartial = await guestGramDesk.guestGramState!();
 const laneA = afterPartial.grants.find(item => item.grant.id === aID)!;
 const laneB = afterPartial.grants.find(item => item.grant.id === bID)!;
 expect(laneB.gram.messages.map(m => m.text)).toEqual(["beta new", "beta old"]);
 expect(laneB.gram.hasMore).toBe(false);
 expect(laneB.gram.olderError).toBeUndefined();
 expect(laneA.gram.olderError).toBe("Couldn't load older messages.");
 expect(laneA.gram.hasMore).toBe(true);

 // Once A recovers, retrying advances A cleanly and clears olderError.
 failAOlder = false;
 expect(await guestGramDesk.guestGramLoadOlder!([aID, bID])).toBe(true);
 const afterRetry = (await guestGramDesk.guestGramState!()).grants.find(item => item.grant.id === aID)!;
 expect(afterRetry.gram.messages.map(m => m.text)).toEqual(["alpha new", "alpha old"]);
 expect(afterRetry.gram.olderError).toBeUndefined();
});

test("four visible single-request grants share a relay budget and stay under 30 gram.list calls per minute (#689)", async () => {
 jest.useFakeTimers();
 try {
  const grants = [
   makeAccess("g-1", "a1", "H1"),
   makeAccess("g-2", "a2", "H2"),
   makeAccess("g-3", "a3", "H3"),
   makeAccess("g-4", "a4", "H4"),
  ];
  let gramListCalls = 0;
  let totalCalls = 0;

  const makeSingleLink = (grant: TransportAccess) => makeMockLinkWithFeatures(
   grant,
   () => ({ gram: true, push: false, multiRequest: false }),
   method => {
    totalCalls++;
    if (method === "agent.list") return { type: "agent_list", agents: [{ terminal_id: grant.agentTarget, name: grant.agentName }] };
    if (method === "gram.list") {
     gramListCalls++;
     return { messages: [{ id: grant.guestID + "-1", direction: "agent_to_owner", from: grant.agentName, text: "hi", created_unix_ms: 1000, read: true }], has_more: false };
    }
    throw new Error("unexpected " + method);
   },
  );

  const source: GuestGrantSource = {
   listGrants: async () => grants,
   openGrant: async grant => ({ link: makeSingleLink(grant), close: () => {} }),
   onChange: () => () => {},
  };

  setGuestGramSource(source);
  setLink(makeSingleLink(grants[0]!), null);
  await guestGramDesk.guestGramSetVisible!(true);
  await flushMicrotasks();

  // Advance virtual clock across a full minute in 1s increments.
  for (let sec = 0; sec < 60; sec++) {
   jest.advanceTimersByTime(1_000);
   await flushMicrotasks();
  }

  // With 4 single-request grants sharing the ~12/min Gram poll budget (20s/slot),
  // both gram.list and total calls (including discovery) stay well under the 30/min relay cap.
  expect(gramListCalls).toBeGreaterThanOrEqual(4);
  expect(gramListCalls).toBeLessThanOrEqual(20);
  expect(totalCalls).toBeLessThanOrEqual(24);
 } finally {
  jest.useRealTimers();
 }
});

test("multi-page hidden badge walks on single-request grants pace requests within the shared budget (#689)", async () => {
 jest.useFakeTimers();
 try {
  const grants = [
   makeAccess("g-p1", "p1", "H1"),
   makeAccess("g-p2", "p2", "H2"),
  ];
  let gramListCalls = 0;

  const makePagedLink = (grant: TransportAccess) => makeMockLinkWithFeatures(
   grant,
   () => ({ gram: true, push: false, multiRequest: false }),
   (method, params) => {
    if (method === "agent.list") return { type: "agent_list", agents: [{ terminal_id: grant.agentTarget, name: grant.agentName }] };
    if (method === "gram.list") {
     gramListCalls++;
     const cursor = typeof params.before_id === "string" ? params.before_id : "";
     const pageNum = cursor === "" ? 1 : Number(cursor.split("-")[1] ?? "1") + 1;
     return {
      messages: [{ id: `${grant.guestID}-${pageNum}`, direction: "agent_to_owner", from: grant.agentName, text: "m", created_unix_ms: 1000 - pageNum, read: false }],
      has_more: pageNum < 6,
     };
    }
    throw new Error("unexpected " + method);
   },
  );

  const source: GuestGrantSource = {
   listGrants: async () => grants,
   openGrant: async grant => ({ link: makePagedLink(grant), close: () => {} }),
   onChange: () => () => {},
  };

  setGuestGramSource(source);
  setLink(makePagedLink(grants[0]!), null);
  await flushMicrotasks();

  // Hidden badge walk of 6 pages across 2 single-request grants (10s/slot) must not burst all 12 calls at t=0.
  expect(gramListCalls).toBeLessThanOrEqual(2);
  for (let sec = 0; sec < 60; sec++) {
   jest.advanceTimersByTime(1_000);
   await flushMicrotasks();
  }
  expect(gramListCalls).toBeLessThanOrEqual(16);
 } finally {
  jest.useRealTimers();
 }
});

test("sibling discovery recovers from transient failures, rediscovers later-enabled Gram, and unifies disabled capability (#688)", async () => {
 jest.useFakeTimers();
 try {
  const active = makeAccess("g-act", "fleetup", "H1");
  const transient = makeAccess("g-tr", "jarvis", "H2");
  const delayed = makeAccess("g-dl", "vetrina", "H3");
  const transientID = grantKey(transient);
  const delayedID = grantKey(delayed);

  let transientOnline = false;
  let transientGram = true;
  let delayedGram = false;

  const activeLink = makeMockLinkWithFeatures(
   active,
   () => ({ gram: true, push: false, multiRequest: true }),
   method => {
    if (method === "gram.list") return { messages: [], has_more: false };
    throw new Error("unexpected active " + method);
   },
  );

  const source: GuestGrantSource = {
   listGrants: async () => [active, transient, delayed],
   openGrant: async grant => {
    const id = grantKey(grant);
    if (id === transientID) {
     return {
      link: makeMockLinkWithFeatures(
       grant,
       () => ({ gram: transientGram, push: false, multiRequest: true }),
       method => {
        if (method === "agent.list") {
         if (!transientOnline) throw new Error("host offline");
         return { type: "agent_list", agents: [{ terminal_id: grant.agentTarget, name: "jarvis" }] };
        }
        if (method === "gram.list") {
         return { messages: [{ id: "j1", direction: "agent_to_owner", from: "jarvis", text: "back online", created_unix_ms: 2000, read: false }], has_more: false };
        }
        throw new Error("unexpected transient " + method);
       },
      ),
      close: () => {},
     };
    }
    return {
     link: makeMockLinkWithFeatures(
      grant,
      () => ({ gram: delayedGram, push: false, multiRequest: true }),
      method => {
       if (method === "agent.list") return { type: "agent_list", agents: [{ terminal_id: grant.agentTarget, name: "vetrina" }] };
       if (method === "gram.list") {
        return { messages: [{ id: "v1", direction: "agent_to_owner", from: "vetrina", text: "gram turned on", created_unix_ms: 3000, read: false }], has_more: false };
       }
       throw new Error("unexpected delayed " + method);
      },
     ),
     close: () => {},
    };
   },
   onChange: () => () => {},
  };

  setGuestGramSource(source);
  setLink(activeLink, null);
  await guestGramDesk.guestGramSetVisible!(true);
  await flushMicrotasks();

  // Initial state: transient failed discovery, delayed has Gram disabled.
  let snap = await guestGramDesk.guestGramState!();
  expect(snap.grants.find(item => item.grant.id === transientID)?.grant).toMatchObject({ ready: true, gram: false, error: "host offline" });
  expect(snap.grants.find(item => item.grant.id === delayedID)?.grant).toMatchObject({ ready: true, gram: false });
  expect(guestGramView(snap, null).snapshot.status).toBe("Couldn't connect to jarvis. Retrying.");

  // 1) Transient sibling comes back online -> bounded retry (30 s) rediscovers it automatically.
  transientOnline = true;
  jest.advanceTimersByTime(30_000 + 1);
  await flushMicrotasks();
  snap = await guestGramDesk.guestGramState!();
  const trRecovered = snap.grants.find(item => item.grant.id === transientID)!;
  expect(trRecovered.grant.gram).toBe(true);
  expect(trRecovered.grant.error).toBeUndefined();
  expect(trRecovered.gram.messages.map(m => m.text)).toEqual(["back online"]);
  expect(guestGramView(snap, null).snapshot.status).toBeUndefined();

  // 2) Delayed sibling enables Gram later -> bounded rediscovery (2 min) picks it up automatically.
  delayedGram = true;
  jest.advanceTimersByTime(120_000 + 1);
  await flushMicrotasks();
  snap = await guestGramDesk.guestGramState!();
  const dlRecovered = snap.grants.find(item => item.grant.id === delayedID)!;
  expect(dlRecovered.grant.gram).toBe(true);
  expect(dlRecovered.gram.messages.map(m => m.text)).toEqual(["gram turned on"]);

  // 3) Transport disables Gram on transient sibling -> published capability and recipient immediately agree with posting refusal.
  await guestGramDesk.guestGramSetRecipient!(transientID);
  expect((await guestGramDesk.guestGramState!()).recipient).toBe(transientID);
  transientGram = false;
  snap = await guestGramDesk.guestGramState!();
  expect(snap.grants.find(item => item.grant.id === transientID)?.grant.gram).toBe(false);
  expect(snap.recipient).toBe("");
  await expect(guestGramDesk.guestGramSetRecipient!(transientID)).rejects.toThrow("doesn't share Gram");
  await expect(gramDesk.gramPost!("should not send", [], [])).rejects.toThrow("Gram is not enabled");

  // 4) After watch observes withdrawal and owner re-enables Gram, bounded rediscovery restores it.
  jest.advanceTimersByTime(GRAM_POLL_VISIBLE_MS + 1);
  await flushMicrotasks();
  transientGram = true;
  jest.advanceTimersByTime(120_000 + 1);
  await flushMicrotasks();
  expect((await guestGramDesk.guestGramState!()).grants.find(item => item.grant.id === transientID)?.grant.gram).toBe(true);
 } finally {
  jest.useRealTimers();
 }
});

test("a share revoked while its Gram is watched is withdrawn at once, shown or hidden, and is not asked again (#694)", async () => {
 const active = makeAccess("g-act", "active", "H1");
 const shown = makeAccess("g-shown", "shown", "H2");
 const hidden = makeAccess("g-hidden", "hidden", "H3");
 const taken = new Set<string>();
 const asked: string[] = [];
 const link = (grant: TransportAccess) => makeMockLinkWithFeatures(
  grant,
  () => ({ gram: true, push: false, multiRequest: true }),
  method => {
   asked.push(grant.guestID);
   // A session that was open is told by herdr's own error, a new one is refused.
   if (taken.has(grant.guestID)) throw grant === shown ? new HerdrAPIError("guest_revoked", "this share was revoked", null) : revoked();
   if (method === "agent.list") return { type: "agent_list", agents: [{ terminal_id: grant.agentTarget, name: grant.agentName }] };
   if (method === "gram.list") return { messages: [{ id: "m1", direction: "agent_to_owner", from: grant.agentName, text: "hi", created_unix_ms: 1000, read: false }], has_more: false };
   throw new Error("unexpected " + method);
  },
 );
 jest.useFakeTimers();
 try {
  setGuestGramSource({
   listGrants: async () => [active, shown, hidden],
   openGrant: async grant => ({ link: link(grant), close: () => {} }),
   onChange: () => () => {},
  });
  setLink(link(active), null);
  await guestGramDesk.guestGramSetVisible!(true);
  await flushMicrotasks();
  const state = async (access: TransportAccess) => (await guestGramDesk.guestGramState!()).grants.find(item => item.grant.id === grantKey(access))!;
  const quietAfter = async (access: TransportAccess) => {
   const before = asked.filter(id => id === access.guestID).length;
   jest.advanceTimersByTime(300_000);
   await flushMicrotasks();
   expect(asked.filter(id => id === access.guestID).length).toBe(before);
  };

  // Gram shows: its head list is what learns of it.
  await guestGramDesk.guestGramSetRecipient!(grantKey(shown));
  expect((await state(shown)).gram.messages).toHaveLength(1);
  taken.add(shown.guestID);
  jest.advanceTimersByTime(GRAM_POLL_VISIBLE_MS + 1);
  await flushMicrotasks();
  expect((await state(shown)).grant).toMatchObject({ gram: false, ready: true, error: revoked().message });
  expect((await state(shown)).gram.messages).toEqual([]);
  expect(guestGramView(await guestGramDesk.guestGramState!(), null).snapshot.status).toBeUndefined();
  expect((await guestGramDesk.guestGramState!()).recipient).toBe("");
  await expect(guestGramDesk.guestGramSetRecipient!(grantKey(shown))).rejects.toThrow("doesn't share Gram");
  expect((await state(hidden)).grant.gram).toBe(true);
  await quietAfter(shown);

  // Gram hidden: its unread badge is.
  await guestGramDesk.guestGramSetVisible!(false);
  await flushMicrotasks();
  taken.add(hidden.guestID);
  jest.advanceTimersByTime(60_000);
  await flushMicrotasks();
  expect((await state(hidden)).grant).toMatchObject({ gram: false, ready: true, error: revoked().message });
  await quietAfter(hidden);

  // The connected share goes the same way.
  await guestGramDesk.guestGramSetRecipient!(grantKey(active));
  taken.add(active.guestID);
  jest.advanceTimersByTime(60_000);
  await flushMicrotasks();
  expect((await state(active)).grant.gram).toBe(false);
  expect((await guestGramDesk.guestGramState!()).recipient).toBe("");
 } finally {
  jest.useRealTimers();
 }
});

test("a held grant whose link cannot be opened, or whose list cannot be read, is listed with the error and tried again (#1389)", async () => {
 const active = makeAccess("g-act", "active", "H1");
 const late = makeAccess("g-late", "late", "H2");
 const lateID = grantKey(late);
 let listFails = true, openFails = true, unreadFails = false;
 const link = (grant: TransportAccess) => makeMockLinkWithFeatures(
  grant,
  () => ({ gram: true, push: false, multiRequest: true }),
  method => {
   if (method === "agent.list") return { type: "agent_list", agents: [{ terminal_id: grant.agentTarget, name: grant.agentName }] };
   if (method === "gram.list" && unreadFails) throw new Error("unread list failed");
   if (method === "gram.list") return { messages: [], has_more: false };
   throw new Error("unexpected " + method);
  },
 );
 jest.useFakeTimers();
 try {
  setGuestGramSource({
   listGrants: async () => { if (listFails) throw new Error("storage failed"); return [active, late]; },
   openGrant: async grant => { if (openFails) throw new Error("storage failed"); return { link: link(grant), close: () => {} }; },
   onChange: () => () => {},
  });
  setLink(link(active), null);
  await guestGramDesk.guestGramSetVisible!(true);
  await flushMicrotasks();
  const lateState = async () => (await guestGramDesk.guestGramState!()).grants.find(item => item.grant.id === lateID);
  expect(await lateState()).toBeUndefined();
  const view = async () => guestGramView(await guestGramDesk.guestGramState!(), null);
  expect((await view()).snapshot.status).toBe("Couldn't load your shared agents. Retrying.");

  // The list reads again on its own; the link still fails: listed, with why.
  listFails = false;
  jest.advanceTimersByTime(30_000 + 1);
  await flushMicrotasks();
  expect((await lateState())?.grant).toMatchObject({ agent: "late", ready: true, gram: false, error: "storage failed" });
  const failed = await guestGramDesk.guestGramState!();
  expect(guestGramView(failed, null).snapshot.status).toBe("Couldn't connect to late. Retrying.");
  expect(guestGramView(failed, null).grants.has(lateID)).toBe(false);
  expect(guestGramView(failed, grantKey(active)).snapshot.status).toBeUndefined();
  unreadFails = true;
  await guestGramDesk.guestGramMarkAllRead!([]);
  expect((await view()).snapshot.status).toContain("Some may still be unread");
  unreadFails = false;
  await guestGramDesk.guestGramMarkAllRead!([]);
  expect((await view()).snapshot.status).toBe("Couldn't connect to late. Retrying.");

  // A refresh tries it now, and the timer does later. Without a display name
  // neither the storage error nor the terminal id should take its place.
  late.agentName = "";
  await guestGramDesk.guestGramRefresh!([]);
  expect((await lateState())?.grant.error).toBe("storage failed");
  expect((await view()).snapshot.status).toBe("Couldn't connect to some shared agents. Retrying.");
  late.agentName = "late";
  openFails = false;
  jest.advanceTimersByTime(30_000 + 1);
  await flushMicrotasks();
  expect((await lateState())?.grant).toMatchObject({ ready: true, gram: true });
  expect((await lateState())?.grant.error).toBeUndefined();
  expect((await view()).snapshot.status).toBeUndefined();
 } finally {
  jest.useRealTimers();
 }
});

test("All agents keeps action and refresh failures above missing shares and successful refreshes (#1554)", async () => {
 const a = makeAccess("g-a", "Alpha"), b = makeAccess("g-b", "Bravo", "H2");
 const folder = { ...makeAccess("g-f", "Saved folder title", "H3"), folderID: "f" };
 const aID = grantKey(a), bID = grantKey(b);
 let failing = "";
 const link = (grant: TransportAccess) => makeMockLinkWithFeatures(
  grant, () => ({ gram: true, push: false, multiRequest: true }),
  method => {
   if (method === "agent.list") return { type: "agent_list", agents: [{ terminal_id: grant.agentTarget, name: grant.agentName }] };
   if (method !== "gram.list") throw new Error("unexpected " + method);
   if (grant.guestID === failing) throw new Error("offline");
   return { messages: [{ id: "m", direction: "agent_to_owner", from: grant.agentName, text: "hello", created_unix_ms: 1000, read: true }], has_more: false };
  },
 );
 const notices: (string | undefined)[] = [];
 const off = events.guestGramChanged.on(s => notices.push(guestGramView(s, null, aID).snapshot.status));
 jest.useFakeTimers();
 try {
  setGuestGramSource({
   listGrants: async () => [a, b, folder],
   openGrant: async grant => {
    if (grant.folderID) throw new Error("storage failed");
    return { link: link(grant), close: () => {} };
   },
   onChange: () => () => {},
  });
  setLink(link(a), null);
  await guestGramDesk.guestGramSetVisible!(true);
  await flushMicrotasks();
  failing = b.guestID;
  await guestGramDesk.guestGramMarkAllRead!([bID]);
  failing = "";
  await guestGramDesk.guestGramRefresh!([aID]);
  expect(notices.at(-1)).toContain("Some may still be unread");
  const combined = await guestGramDesk.guestGramState!();
  expect(guestGramView(combined, aID).snapshot.status).toBe("Up to date");
  expect(guestGramView(combined, null, aID).snapshot.status).toBe(notices.at(-1));
  failing = a.guestID;
  await guestGramDesk.guestGramRefresh!([aID]);
  expect(notices.at(-1)).toContain("Some may still be unread");
  await guestGramDesk.guestGramMarkAllRead!([bID]);
  expect(notices.at(-1)).toBe("Refresh failed. Showing the last loaded messages.");
  failing = "";
  await guestGramDesk.guestGramRefresh!([aID]);
  expect(notices.at(-1)).toBe("Couldn't connect to Saved folder title. Retrying.");
 } finally {
  off();
  jest.useRealTimers();
 }
});

test("stale explicit grant IDs and removed composer recipients are rejected instead of falling back to the active grant (#687)", async () => {
 const a = makeAccess("g-a", "alpha", "H1");
 const b = makeAccess("g-b", "beta", "H2");
 const aID = grantKey(a);
 const bID = grantKey(b);

 let held: TransportAccess[] = [a, b];
 const watchers = new Set<() => void>();
 const aCalls: [string, Record<string, unknown>][] = [];
 const bCalls: [string, Record<string, unknown>][] = [];
 const aMessages = [
  { id: "same-id", direction: "agent_to_owner", from: "alpha", text: "alpha message", created_unix_ms: 1000, read: false },
 ];
 const bMessages = [
  { id: "same-id", direction: "agent_to_owner", from: "beta", text: "beta message", created_unix_ms: 2000, read: false },
 ];

 const aLink = makeMockLinkWithFeatures(
  a,
  () => ({ gram: true, push: false, multiRequest: true }),
  (method, params) => {
   aCalls.push([method, params]);
   if (method === "gram.list") return { messages: aMessages, has_more: false };
   if (method === "gram.mark_read") return { type: "ok" };
   if (method === "gram.post") return { type: "gram_sent", message: { id: "ap1" } };
   throw new Error("unexpected a " + method);
  },
 );

 let uploadGate: PromiseWithResolvers<void> | null = null;
 const source: GuestGrantSource = {
  listGrants: async () => [...held],
  openGrant: async grant => ({
   link: makeMockLinkWithFeatures(
    grant,
    () => ({ gram: true, push: false, multiRequest: true }),
    async (method, params, signal) => {
     bCalls.push([method, params]);
     if (method === "agent.list") return { type: "agent_list", agents: [{ terminal_id: grant.agentTarget, name: grant.agentName }] };
     if (method === "gram.list") return { messages: bMessages, has_more: false };
     if (method === "gram.upload_chunk") {
      if (uploadGate) {
       const abort = Promise.withResolvers<never>();
       signal?.addEventListener("abort", () => abort.reject(signal.reason ?? new Error("aborted")), { once: true });
       await Promise.race([uploadGate.promise, abort.promise]);
      }
      return { type: "ok" };
     }
     if (method === "gram.post") return { type: "gram_sent", message: { id: "bp1" } };
     throw new Error("unexpected b " + method);
    },
   ),
   close: () => {},
  }),
  onChange: f => { watchers.add(f); return () => { watchers.delete(f); }; },
 };

 setGuestGramSource(source);
 setLink(aLink, null);
 await guestGramDesk.guestGramSetVisible!(true);
 await settle();

 // Route composer to B, then remove B before submission and before marking B's stale message read.
 await guestGramDesk.guestGramSetRecipient!(bID);
 held = [a];
 for (const f of watchers) f();
 await settle();

 // Stale prefixed key for removed grant B must reject and must NOT mark A's same raw message ID read.
 await expect(gramDesk.gramMarkRead!(bID + "\u001f" + "same-id")).rejects.toThrow("not connected");
 await expect(gramDesk.gramSetSaved!(bID + "\u001f" + "same-id", true)).rejects.toThrow("not connected");
 expect(aCalls.some(([m]) => m === "gram.mark_read")).toBe(false);
 expect((await guestGramDesk.guestGramState!()).grants.find(item => item.grant.id === aID)?.gram.messages[0]?.unread).toBe(true);

 // Composer routed to removed B must reject and must NOT fall back to posting to A.
 await expect(gramDesk.gramPost!("for beta only", [], [])).rejects.toThrow("Choose who the message goes to");
 expect(aCalls.some(([m]) => m === "gram.post")).toBe(false);

 // In-flight submission bound to B must stay bound to B and abort if B is removed mid-upload, never falling back to A.
 held = [a, b];
 for (const f of watchers) f();
 await settle();
 await guestGramDesk.guestGramSetRecipient!(bID);
 uploadGate = Promise.withResolvers<void>();
 const [filePath] = registerFiles([new File(["payload"], "note.txt", { type: "text/plain" })]);
 await gramDesk.gramAttachFiles!([filePath!]);
 const postingError = gramDesk.gramPost!("bound to beta", [], [filePath!]).then(() => null, e => e);
 held = [a];
 for (const f of watchers) f();
 await settle();
 expect(await postingError).toBeInstanceOf(Error);
 expect(aCalls.some(([m]) => m === "gram.post")).toBe(false);
});

function mulberry32(seed: number) {
 let state = seed >>> 0;
 return () => {
  state = (state + 0x6d2b79f5) >>> 0;
  let t = Math.imul(state ^ (state >>> 15), 1 | state);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
 };
}

test("property/fuzz: 200 seeded multi-grant state transitions preserve routing isolation and snapshot integrity", async () => {
 const rand = mulberry32(0x687691);
 const allGrants = [
  makeAccess("g-0", "alpha", "H0"),
  makeAccess("g-1", "beta", "H1"),
  makeAccess("g-2", "gamma", "H2"),
  makeAccess("g-3", "delta", "H3"),
 ];
 const ids = allGrants.map(grantKey);
 const gramEnabled = new Map<string, boolean>(ids.map(id => [id, true]));
 const malformed = new Map<string, boolean>(ids.map(id => [id, false]));
 const failOlder = new Map<string, boolean>(ids.map(id => [id, false]));
 const postedTo = new Map<string, string[]>(ids.map(id => [id, []]));
 const markedRead = new Map<string, string[]>(ids.map(id => [id, []]));
 let held: TransportAccess[] = [...allGrants];
 const watchers = new Set<() => void>();

 const makeSimLink = (grant: TransportAccess) => {
  const id = grantKey(grant);
  return makeMockLinkWithFeatures(
   grant,
   () => ({ gram: gramEnabled.get(id) ?? false, push: false, multiRequest: true }),
   (method, params) => {
    if (method === "agent.list") return { type: "agent_list", agents: [{ terminal_id: grant.agentTarget, name: grant.agentName }] };
    if (method === "gram.list") {
     if (params.before_id) {
      if (failOlder.get(id)) throw new Error("older failed " + id);
      return { messages: [{ id: "old-1", direction: "agent_to_owner", from: grant.agentName, text: "old", created_unix_ms: 50, read: true }], has_more: false };
     }
     if (malformed.get(id)) {
      return { messages: [{ id: "bad", direction: "agent_to_owner", text: "no sender", created_unix_ms: 100, read: false }], has_more: false };
     }
     return { messages: [{ id: "shared-1", direction: "agent_to_owner", from: grant.agentName, text: "msg " + grant.agentName, created_unix_ms: 200, read: false }], has_more: true };
    }
    if (method === "gram.mark_read") {
     markedRead.get(id)!.push(...(params.ids as string[]));
     return { type: "ok" };
    }
    if (method === "gram.post") {
     postedTo.get(id)!.push(String(params.text ?? ""));
     return { type: "gram_sent", message: { id: "post-" + postedTo.get(id)!.length } };
    }
    throw new Error("unexpected " + method);
   },
  );
 };

 const source: GuestGrantSource = {
  listGrants: async () => [...held],
  openGrant: async grant => ({ link: makeSimLink(grant), close: () => {} }),
  onChange: f => { watchers.add(f); return () => { watchers.delete(f); }; },
 };

 setGuestGramSource(source);
 setLink(makeSimLink(allGrants[0]!), null);
 await guestGramDesk.guestGramSetVisible!(true);
 await flushMicrotasks();

 for (let step = 0; step < 200; step++) {
  const op = Math.floor(rand() * 7);
  const idx = Math.floor(rand() * allGrants.length);
  const targetID = ids[idx]!;
  if (op === 0 && idx > 0) {
   // Toggle presence of sibling grant.
   if (held.some(g => grantKey(g) === targetID)) held = held.filter(g => grantKey(g) !== targetID);
   else held = [...held, allGrants[idx]!];
   for (const f of watchers) f();
   await flushMicrotasks();
  } else if (op === 1) {
   // Toggle Gram capability on a grant.
   gramEnabled.set(targetID, !(gramEnabled.get(targetID) ?? false));
  } else if (op === 2) {
   // Toggle malformed response on a grant and refresh.
   malformed.set(targetID, !(malformed.get(targetID) ?? false));
   await guestGramDesk.guestGramRefresh!([targetID]).catch(() => {});
  } else if (op === 3) {
   // Select recipient.
   await guestGramDesk.guestGramSetRecipient!(targetID).catch(() => {});
  } else if (op === 4) {
   // Post: must land ONLY on the currently advertised recipient (never another grant).
   const before = await guestGramDesk.guestGramState!();
   const tag = `step-${step}`;
   const prevCounts = new Map(ids.map(id => [id, postedTo.get(id)!.length]));
   const ok = await gramDesk.gramPost!(tag, [], []).then(() => true, () => false);
   if (ok) {
    expect(before.recipient).not.toBe("");
    for (const id of ids) {
     const delta = postedTo.get(id)!.length - prevCounts.get(id)!;
     expect(delta).toBe(id === before.recipient ? 1 : 0);
    }
   } else {
    for (const id of ids) expect(postedTo.get(id)!.length).toBe(prevCounts.get(id)!);
   }
  } else if (op === 5) {
   // Mark read on an explicit prefixed key (possibly for a removed grant): must never hit another grant.
   const prevMarks = new Map(ids.map(id => [id, markedRead.get(id)!.length]));
   await gramDesk.gramMarkRead!(targetID + "\u001f" + "shared-1").catch(() => {});
   for (const id of ids) {
    if (id !== targetID) expect(markedRead.get(id)!.length).toBe(prevMarks.get(id)!);
   }
  } else {
   // Independent paging with random failures.
   failOlder.set(targetID, rand() < 0.5);
   await guestGramDesk.guestGramLoadOlder!(ids).catch(() => {});
  }

  // Core invariants hold after every single transition.
  const snap = await guestGramDesk.guestGramState!();
  expect(snap.active).toBe(true);
  if (snap.recipient !== "") {
   const rec = snap.grants.find(item => item.grant.id === snap.recipient);
   expect(rec?.grant.gram).toBe(true);
  }
  expect(() => guestGramView(snap, null)).not.toThrow();
 }
});

// review-1101 P1-2: a saved folder share in the combined Gram has no roster poll of its own. Its
// members are read anew on Refresh and on its watch; a member that left takes its rows and its place
// as recipient though the Gram list that follows fails.
function folderSibling(onCall: (method: string) => void = () => {}) {
 const active = makeAccess("g-one", "fleetup", "H1");
 const folder: TransportAccess = { ...makeAccess("g-folder", "Work", "H2"), agentTarget: "", folderID: "fld_w", folderName: "Work" };
 const ctl = { members: ["alpha", "beta"], gramFails: false };
 const roster = () => ({
  type: "agent_list",
  agents: ctl.members.map(n => ({ terminal_id: "term-" + n, name: n, pane_id: "p-" + n })),
  folder: { id: "fld_w", name: "Work", deleted: false },
 });
 const activeLink = makeMockLink(active, true, method => {
  if (method === "gram.list") return { messages: [], has_more: false };
  throw new Error("unexpected active " + method);
 });
 const source: GuestGrantSource = {
  listGrants: async () => [active, folder],
  openGrant: async grant => {
   const link = makeMockLink(grant, true, method => {
    onCall(method);
    if (method === "agent.list") return roster();
    if (method === "gram.list") {
     if (ctl.gramFails) throw new Error("relay down");
     return { messages: [{ id: "b1", direction: "agent_to_owner", from: "beta", text: "from beta", created_unix_ms: 2000, read: false }], has_more: false };
    }
    throw new Error("unexpected folder " + method);
   });
   return { link: { ...link, access: { ...link.access, folderID: "fld_w", folderName: "Work" } }, close: () => {} };
  },
  onChange: () => () => {},
 };
 return { ctl, folderID: grantKey(folder), activeLink, source };
}

async function folderLane(folderID: string) {
 const item = (await guestGramDesk.guestGramState!()).grants.find(g => g.grant.id === folderID)!;
 return { members: (item.grant.members ?? []).map(m => m.terminal), messages: item.gram.messages.map(m => m.id.split("\u001f").pop()) };
}

test("Refresh reads a sibling folder share's members first, so a departed member's rows go though gram.list fails", async () => {
 const { ctl, folderID, activeLink, source } = folderSibling();
 setGuestGramSource(source);
 setLink(activeLink, null);
 await guestGramDesk.guestGramSetVisible!(true);
 await settle();
 expect(await folderLane(folderID)).toEqual({ members: ["term-alpha", "term-beta"], messages: ["b1"] });

 ctl.members = ["alpha"];
 ctl.gramFails = true;
 await guestGramDesk.guestGramRefresh!([folderID]).catch(() => {});
 await settle();
 expect(await folderLane(folderID)).toEqual({ members: ["term-alpha"], messages: [] });
});

test("a sibling folder share's watch reads its members every GUEST_FOLDER_MEMBERS_MS, so a departed member's rows go though gram.list fails", async () => {
 jest.useFakeTimers();
 try {
  let agentLists = 0;
  const { ctl, folderID, activeLink, source } = folderSibling(method => { if (method === "agent.list") agentLists++; });
  setGuestGramSource(source);
  setLink(activeLink, null);
  await guestGramDesk.guestGramSetVisible!(true);
  await flushMicrotasks();
  expect(await folderLane(folderID)).toEqual({ members: ["term-alpha", "term-beta"], messages: ["b1"] });
  const listsAfterDiscovery = agentLists;

  ctl.members = ["alpha"];
  ctl.gramFails = true;
  for (let sec = 0; sec < 2 * GUEST_FOLDER_MEMBERS_MS / 1_000; sec++) {
   jest.advanceTimersByTime(1_000);
   await flushMicrotasks();
  }
  expect(await folderLane(folderID)).toEqual({ members: ["term-alpha"], messages: [] });
  // One list per period, not one per Gram poll.
  expect(agentLists - listsAfterDiscovery).toBe(1);
 } finally {
  jest.useRealTimers();
 }
});

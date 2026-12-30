// The browser guest's anonymous daily usage count (src/web/usagePing.ts): app/usage_ping.go's rules
// with localStorage, and only the release build pinging, only from a relay's origin; counting only
// from a rendered shell; Settings' switch (settingsSwitch.ts) showing what the page acts on.
import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { resolveConfig } from "vite";
import { SavedSwitch } from "../src/settingsSwitch";
import { firstRender, markFirstRender } from "../src/shellRendered";
import { WebAccount, type SessionChange } from "../src/web/account";
import {
  countFrom, createUsagePing, ownerReady, releaseBuild, subscribeUsagePing, USAGE_PING_KEY, USAGE_PING_TIMEOUT_MS, usagePingURL,
  type UsagePing, type UsageStore, type UsagePingLocks, type UsagePingOptions,
} from "../src/web/usagePing";

const relay = "https://guest.herdrup.themartian.app";
const url = `${relay}/v1/ping`;

class MemoryStore {
  items = new Map<string, string>();
  getItem(key: string) { return this.items.get(key) ?? null; }
  setItem(key: string, value: string) { this.items.set(key, value); }
  state() { const raw = this.items.get(USAGE_PING_KEY); return raw === undefined ? undefined : JSON.parse(raw); }
}

type Sent = { url: string; init: RequestInit };

/** navigator.locks as this origin's tabs share it: one holder per name, the others in turn; an
 *  ifAvailable request while one is held is granted none (null). */
function tabLocks(): UsagePingLocks {
  const tails = new Map<string, Promise<void>>();
  async function request<T>(name: string, ...args: unknown[]): Promise<T> {
    const callback = args.at(-1) as (lock: unknown) => Promise<T>;
    const before = tails.get(name);
    if (before && args.length === 2) return callback(null);
    const done = Promise.withResolvers<void>();
    const tail = (before ?? Promise.resolve()).then(() => done.promise);
    tails.set(name, tail);
    await before;
    try {
      return await callback({});
    } finally {
      done.resolve();
      if (tails.get(name) === tail) tails.delete(name);
    }
  }
  return { request } as UsagePingLocks;
}

function bench(answer: (sent: Sent) => Promise<{ ok?: boolean; status: number }> = async () => ({ ok: true, status: 204 }), extra: Partial<UsagePingOptions> = {}) {
  const store = new MemoryStore(), sent: Sent[] = [];
  let clock = new Date("2026-12-02T10:00:00Z");
  const ping = createUsagePing({
    storage: () => store, url, version: "0.1.0-preview.44", now: () => clock,
    fetch: (to, init) => { const one = { url: to, init }; sent.push(one); return answer(one); },
    ...extra,
  });
  return { store, sent, ping, setClock: (iso: string) => { clock = new Date(iso); } };
}

test("one accepted ping per UTC day, the contract's body and nothing else", async () => {
  const { store, sent, ping, setClock } = bench();
  expect(await ping.ping()).toBe(true);
  expect(await ping.ping()).toBe(false);
  setClock("2026-12-02T23:59:59Z");
  expect(await ping.ping()).toBe(false);
  expect(sent).toHaveLength(1);
  const [first] = sent;
  expect(first.url).toBe(url);
  expect(first.init).toMatchObject({ method: "POST", headers: { "Content-Type": "application/json" }, credentials: "omit", referrerPolicy: "no-referrer" });
  const body = JSON.parse(first.init.body as string);
  expect(Object.keys(body)).toEqual(["v", "install", "app", "version", "build"]);
  expect(body).toEqual({ v: 1, install: expect.stringMatching(/^[A-Za-z0-9_-]{22}$/), app: "web", version: "0.1.0-preview.44", build: "0.1.0-preview.44" });
  expect(store.state()).toEqual({ install: body.install, lastPing: "2026-12-02" });

  setClock("2026-12-03T00:00:01Z");
  expect(await ping.ping()).toBe(true);
  expect(sent).toHaveLength(2);
  expect(JSON.parse(sent[1].init.body as string).install).toBe(body.install);
  expect(store.state()).toEqual({ install: body.install, lastPing: "2026-12-03" });
});

test("a page whose stored date couldn't be written still pings once that day", async () => {
  const { store, sent, ping } = bench();
  store.items.set(USAGE_PING_KEY, JSON.stringify({ install: "AAAAAAAAAAAAAAAAAAAAAA" }));
  store.setItem = () => { throw new DOMException("full", "QuotaExceededError"); };
  expect(await ping.ping()).toBe(false);
  expect(await ping.ping()).toBe(false);
  expect(sent).toHaveLength(1);
});

test("a failed ping waits for the next start or focus, then goes again", async () => {
  let outcome: "refused" | "network" | "ok" = "refused";
  const { store, sent, ping } = bench(async () => {
    if (outcome === "network") throw new TypeError("Failed to fetch");
    return outcome === "ok" ? { ok: true, status: 204 } : { ok: false, status: 503 };
  });
  expect(await ping.ping()).toBe(false);
  const install = store.state().install;
  expect(store.state()).toEqual({ install });
  outcome = "network";
  expect(await ping.ping()).toBe(false);
  expect(store.state()).toEqual({ install });
  outcome = "ok";
  expect(await ping.ping()).toBe(true);
  expect(sent.map(s => JSON.parse(s.init.body as string).install)).toEqual([install, install, install]);
  expect(store.state()).toEqual({ install, lastPing: "2026-12-02" });
});

test("a relay that doesn't answer is given up after the timeout, and tried again later", async () => {
  expect(USAGE_PING_TIMEOUT_MS).toBe(10_000);
  let hang = true;
  const { sent, ping } = bench(({ init }) => hang
    ? new Promise((_, reject) => init.signal!.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))))
    : Promise.resolve({ ok: true, status: 204 }), { timeoutMs: 20 });
  expect(await ping.ping()).toBe(false);
  expect(sent[0].init.signal!.aborted).toBe(true);
  hang = false;
  expect(await ping.ping()).toBe(true);
  expect(sent).toHaveLength(2);
});

test("off deletes the install ID and never sends; on starts with a new ID", async () => {
  const { store, sent, ping } = bench();
  expect(ping.enabled()).toBe(true);
  expect(await ping.ping()).toBe(true);
  const first = store.state().install;
  ping.setEnabled(false);
  expect(store.state()).toEqual({ off: true });
  expect(ping.enabled()).toBe(false);
  expect(await ping.ping()).toBe(false);
  expect(sent).toHaveLength(1);

  ping.setEnabled(true);
  expect(ping.enabled()).toBe(true);
  const second = store.state().install;
  expect(second).toMatch(/^[A-Za-z0-9_-]{22}$/);
  expect(second).not.toBe(first);
  expect(store.state()).toEqual({ install: second });
});

test("switching off while a ping is out ends it and keeps the setting", async () => {
  let started!: () => void;
  const out = new Promise<void>(r => { started = r; });
  const { store, sent, ping } = bench(({ init }) => {
    started();
    return new Promise((_, reject) => init.signal!.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));
  });
  const pinged = ping.ping();
  await out;
  ping.setEnabled(false);
  expect(await pinged).toBe(false);
  expect(sent[0].init.signal!.aborted).toBe(true);
  expect(store.state()).toEqual({ off: true });
});

test("an accepted ping doesn't write over an ID changed meanwhile", async () => {
  let release!: () => void;
  const { store, ping } = bench(() => new Promise(r => { release = () => r({ ok: true, status: 204 }); }));
  const pinged = ping.ping();
  await Promise.resolve();
  ping.setEnabled(false);
  ping.setEnabled(true);
  const next = store.state().install;
  release();
  expect(await pinged).toBe(false);
  expect(store.state()).toEqual({ install: next });
});

test("one ping out at a time, in this page and across tabs", async () => {
  let release!: () => void;
  const { sent, ping } = bench(() => new Promise(r => { release = () => r({ ok: true, status: 204 }); }));
  const first = ping.ping();
  expect(await ping.ping()).toBe(false);
  release();
  expect(await first).toBe(true);
  expect(sent).toHaveLength(1);

  // Another tab holds the network lock: ifAvailable grants none, so this one sends nothing.
  const locks = tabLocks();
  void locks.request("herdrup.usagePing", () => Promise.withResolvers<void>().promise);
  const other = bench(undefined, { locks });
  expect(await other.ping.ping()).toBe(false);
  expect(other.sent).toHaveLength(0);
  const alone = bench(undefined, { locks: tabLocks() });
  expect(await alone.ping.ping()).toBe(true);
});

/** Tab B (another createUsagePing on the same storage and locks) saves Off the moment tab A next
 *  reads the setting once armed: between A's read and its write, where they don't take turns. */
function twoTabs(armed: (events: string[]) => boolean) {
  const locks = tabLocks(), events: string[] = [];
  const a = bench(async () => { events.push("sent"); return { ok: true, status: 204 }; }, { locks });
  const b = createUsagePing({ storage: () => a.store, url, version: "0.1.0-preview.44", locks, fetch: async () => ({ status: 204 }) });
  const read = a.store.getItem.bind(a.store);
  let off: Promise<void> | null = null;
  a.store.getItem = key => {
    const value = read(key);
    if (armed(events) && !off) off = Promise.resolve(b.setEnabled(false)).then(() => { events.push("off"); });
    return value;
  };
  return { a, events, off: () => off };
}

test("Off saved in another tab while this one takes its first ID wins: no ID back, nothing sent after it", async () => {
  const { a, events, off } = twoTabs(() => true);
  expect(await a.ping.ping()).toBe(false);
  await off();
  expect(a.store.state()).toEqual({ off: true });
  expect(events.at(-1)).toBe("off");
  expect(await a.ping.ping()).toBe(false);
  expect(events.at(-1)).toBe("off");
});

test("Off saved in another tab while this one records its accepted ping wins", async () => {
  // Armed once the relay answered: B's Off lands on A's acceptance read.
  const { a, events, off } = twoTabs(sent => sent.includes("sent"));
  a.store.items.set(USAGE_PING_KEY, JSON.stringify({ install: "AAAAAAAAAAAAAAAAAAAAAA" }));
  await a.ping.ping();
  expect(off()).not.toBeNull();
  await off();
  expect(a.store.state()).toEqual({ off: true });
  expect(await a.ping.ping()).toBe(false);
  expect(events).toEqual(["sent", "off"]);
});

test("only the relay's 204 counts, with redirects refused: anything else is tried again later", async () => {
  let status = 200;
  const { store, sent, ping } = bench(async () => ({ ok: status < 300, status }));
  expect(await ping.ping()).toBe(false);
  expect(sent[0].init.redirect).toBe("error");
  status = 307;
  expect(await ping.ping()).toBe(false);
  expect(store.state().lastPing).toBeUndefined();
  status = 204;
  expect(await ping.ping()).toBe(true);
  expect(sent).toHaveLength(3);
  expect(store.state().lastPing).toBe("2026-12-02");
});

/** Lets everything already started run to its end (every promise job, before the next turn). */
const settle = () => new Promise<void>(done => setImmediate(done));

/** One tab of an origin: its window (storage and focus events), its usage count, the install IDs
 *  it sent. */
interface Tab { win: EventTarget; ping: UsagePing; sent: string[] }

/** One origin's tabs: one localStorage, whose writes reach every other tab's window as a storage
 *  event (as browsers send them), and one set of Web Locks. Each tab has its usage count. */
function origin() {
  const items = new Map<string, string>(), locks = tabLocks(), windows: EventTarget[] = [];
  function tab(): Tab {
    const win = new EventTarget(), sent: string[] = [];
    windows.push(win);
    const storage: UsageStore = {
      getItem: key => items.get(key) ?? null,
      setItem: (key, value) => {
        items.set(key, value);
        for (const other of windows) if (other !== win) other.dispatchEvent(Object.assign(new Event("storage"), { key }));
      },
    };
    const ping = createUsagePing({
      storage: () => storage, url, version: "0.1.0-preview.44", locks, now: () => new Date("2026-12-02T10:00:00Z"),
      fetch: async (_to, init) => { sent.push(JSON.parse(String(init.body)).install); return { status: 204 }; },
    });
    return { win, ping, sent };
  }
  return { items, tab, state: () => JSON.parse(items.get(USAGE_PING_KEY) ?? "null") };
}

/** The few element parts SavedSwitch uses, without a DOM. */
class FakeElement {
  className = ""; textContent = ""; id = ""; type = ""; hidden = false; checked = false; disabled = false;
  onchange: (() => void) | null = null;
  children: FakeElement[] = [];
  setAttribute() {}
  append(...children: FakeElement[]) { this.children.push(...children); }
}

/** Settings' usage count row in tab: SavedSwitch on its Desk calls (getShareUsageCount,
 *  setShareUsageCount), following other tabs' changes as settings.ts does (subscribeUsagePing).
 *  saved holds each save's end after the setting is written (and its lock let go). */
function settingsRow(tab: Tab, saved: () => Promise<void> = async () => {}) {
  const globals = globalThis as { document?: unknown };
  const before = globals.document;
  globals.document = { createElement: () => new FakeElement() };
  let row: SavedSwitch;
  try {
    row = new SavedSwitch(new FakeElement() as unknown as HTMLElement, {
      title: "Share anonymous usage count", subtitle: () => "", fallback: true,
      load: async () => tab.ping.enabled(),
      save: async on => { await tab.ping.setEnabled(on); await saved(); },
    });
  } finally { globals.document = before; }
  subscribeUsagePing(() => { void row.refresh(); }, tab.win);
  const input = (row.root as unknown as FakeElement).children.at(-1)!;
  const status = (row.root as unknown as FakeElement).children[1]!.children.at(-1)!;
  return { row, shows: () => input.checked, says: () => status.hidden ? "" : status.textContent, flip: (on: boolean) => { input.checked = on; input.onchange!(); } };
}

test("Settings follows only the setting's own key (or the storage cleared), until it stops", () => {
  const target = new EventTarget();
  let reads = 0;
  const stop = subscribeUsagePing(() => { reads++; }, target);
  const changed = (key: string | null) => target.dispatchEvent(Object.assign(new Event("storage"), { key }));
  changed("herdrup.other");
  expect(reads).toBe(0);
  changed(USAGE_PING_KEY);
  expect(reads).toBe(1);
  changed(null);
  expect(reads).toBe(2);
  stop();
  changed(USAGE_PING_KEY);
  expect(reads).toBe(2);
});

test("another tab's On, saved while this row was saving Off, is what the row ends showing and the page sends", async () => {
  const site = origin(), a = site.tab(), b = site.tab();
  site.items.set(USAGE_PING_KEY, JSON.stringify({ install: "AAAAAAAAAAAAAAAAAAAAAA" }));
  const held = Promise.withResolvers<void>();
  const row = settingsRow(a, () => held.promise);
  await row.row.refresh();
  expect(row.shows()).toBe(true);
  row.flip(false);
  await settle();
  // A's Off is written; its save hasn't ended yet. B, showing Off, turns it on: A hears it now.
  expect(site.state()).toEqual({ off: true });
  await b.ping.setEnabled(true);
  const install = site.state().install;
  held.resolve();
  await settle();
  expect(row.shows()).toBe(true);
  expect(await a.ping.ping()).toBe(true);
  expect(a.sent).toEqual([install]);
});

test("another tab's Off, saved while this row was saving On, is what the row ends showing: nothing is sent", async () => {
  const site = origin(), a = site.tab(), b = site.tab();
  site.items.set(USAGE_PING_KEY, JSON.stringify({ off: true }));
  const held = Promise.withResolvers<void>();
  const row = settingsRow(a, () => held.promise);
  await row.row.refresh();
  expect(row.shows()).toBe(false);
  row.flip(true);
  await settle();
  expect(site.state().install).toMatch(/^[A-Za-z0-9_-]{22}$/);
  await b.ping.setEnabled(false);
  held.resolve();
  await settle();
  expect(row.shows()).toBe(false);
  countFrom(Promise.resolve(), a.ping, a.win);
  a.win.dispatchEvent(new Event("focus"));
  await settle();
  expect(a.sent).toEqual([]);
  expect(site.state()).toEqual({ off: true });
});

test("a save that fails after Off was stored leaves the row on Off, with what failed", async () => {
  const site = origin(), a = site.tab();
  site.items.set(USAGE_PING_KEY, JSON.stringify({ install: "AAAAAAAAAAAAAAAAAAAAAA" }));
  const row = settingsRow(a, async () => { throw new Error("could not delete"); });
  await row.row.refresh();
  row.flip(false);
  await settle();
  expect([row.shows(), row.says()]).toEqual([false, "could not delete"]);
  // One that stored nothing goes back.
  a.ping.setEnabled = async () => { throw new Error("not saved"); };
  row.flip(true);
  await settle();
  expect([row.shows(), row.says()]).toEqual([false, "not saved"]);
});

test("a flip made while a save is failing is saved after it", async () => {
  const site = origin(), a = site.tab();
  site.items.set(USAGE_PING_KEY, JSON.stringify({ install: "AAAAAAAAAAAAAAAAAAAAAA" }));
  const held = Promise.withResolvers<void>();
  let saves = 0;
  const row = settingsRow(a, () => ++saves === 1 ? held.promise : Promise.resolve());
  await row.row.refresh();
  row.flip(false);
  row.flip(true);
  held.reject(new Error("could not delete"));
  await settle();
  expect([saves, row.shows(), row.says()]).toEqual([2, true, ""]);
});

test("On saved when it is on already keeps the install ID and the day's acceptance; only Off to On makes a new ID", async () => {
  const site = origin(), a = site.tab(), b = site.tab();
  site.items.set(USAGE_PING_KEY, JSON.stringify({ off: true }));
  // Both tabs showed Off; both save On, A first.
  await a.ping.setEnabled(true);
  const install = site.state().install;
  expect(await a.ping.ping()).toBe(true);
  await b.ping.setEnabled(true);
  expect(site.state()).toEqual({ install, lastPing: "2026-12-02" });
  expect(await b.ping.ping()).toBe(false);
  expect([...a.sent, ...b.sent]).toEqual([install]);
  // Off, then On: a new ID.
  await b.ping.setEnabled(false);
  await a.ping.setEnabled(true);
  expect(site.state().install).not.toBe(install);
  expect(site.state().lastPing).toBeUndefined();
});

const accessToken = `a1.${"s".repeat(22)}.${"0".repeat(43)}`;
/** The account service's refresh: a session for acct-1, or (signedOut) its 401. */
function accountService(signedOut: boolean): typeof fetch {
  return (async (input: string | URL | Request) => {
    if (!String(input).endsWith("/v1/auth/refresh")) return new Response(null, { status: 404 });
    return signedOut
      ? Response.json({ error: "no_session" }, { status: 401 })
      : Response.json({ account_id: "acct-1", access_token: accessToken, access_expires_in: 3600 });
  }) as unknown as typeof fetch;
}

test("an owner page opened on a stale handoff, which the service signs out, never counts", async () => {
  // The last load's handoff (bootChoice.ts): no lookup before the page, so it has no session yet.
  const account = new WebAccount(accountService(true), undefined, undefined, null);
  const changes: SessionChange[] = [];
  account.onSessionChange(change => { changes.push(change); });
  const { sent, ping } = bench(), win = new EventTarget(), rendered = Promise.withResolvers<void>();
  countFrom(ownerReady(rendered.promise, account), ping, win);
  rendered.resolve();
  await settle();
  expect(sent).toHaveLength(0);
  // The shell's own session check: 401, and the page starts over.
  expect(await account.check()).toBeNull();
  expect(changes).toEqual(["no-session"]);
  win.dispatchEvent(new Event("focus"));
  await settle();
  expect(sent).toHaveLength(0);
});

test("an owner page counts once its shell has rendered and the service has confirmed its session, in either order", async () => {
  // The lookup confirmed the session before the page: counting waits for the render.
  const looked = new WebAccount(accountService(false), undefined, undefined, null);
  expect(await looked.check()).toEqual({ accountID: "acct-1" });
  const first = bench(), rendered = Promise.withResolvers<void>();
  countFrom(ownerReady(rendered.promise, looked), first.ping, new EventTarget());
  await settle();
  expect(first.sent).toHaveLength(0);
  rendered.resolve();
  await settle();
  expect(first.sent).toHaveLength(1);

  // A handoff: rendered first, counting waits for the shell's session check to confirm it.
  const handedOff = new WebAccount(accountService(false), undefined, undefined, null);
  const second = bench();
  countFrom(ownerReady(Promise.resolve(), handedOff), second.ping, new EventTarget());
  await settle();
  expect(second.sent).toHaveLength(0);
  await handedOff.check();
  await settle();
  expect(second.sent).toHaveLength(1);
});

test("the guest page counts from the shell's first render (not its import), then at each focus", async () => {
  const { sent, ping, setClock } = bench(), win = new EventTarget();
  countFrom(firstRender, ping, win);
  win.dispatchEvent(new Event("focus"));
  await settle();
  expect(sent).toHaveLength(0);
  // main.ts init, once it has drawn the host screen.
  markFirstRender();
  await settle();
  expect(sent).toHaveLength(1);
  setClock("2026-12-03T09:00:00Z");
  win.dispatchEvent(new Event("focus"));
  await settle();
  expect(sent).toHaveLength(2);
});

test("no ping outside the release build or a relay's origin", async () => {
  expect(releaseBuild).toBe(false);
  expect(usagePingURL(false, relay)).toBe("");
  expect(usagePingURL(true, "http://localhost:24750")).toBe("");
  expect(usagePingURL(true, "http://127.0.0.1:8787")).toBe("");
  expect(usagePingURL(true, relay)).toBe(url);
  expect(usagePingURL(true, "https://guest.herdrup.app")).toBe("https://guest.herdrup.app/v1/ping");

  const { store, sent, ping } = bench(undefined, { url: usagePingURL(releaseBuild, relay) });
  expect(await ping.ping()).toBe(false);
  expect(sent).toHaveLength(0);
  expect(store.state()).toBeUndefined();
});

test("only `vite build` of the guest web defines the release flag", async () => {
  const configFile = resolve(import.meta.dir, "../vite.web.config.ts");
  const built = await resolveConfig({ configFile, logLevel: "silent" }, "build");
  const served = await resolveConfig({ configFile, logLevel: "silent" }, "serve");
  expect(built.define?.__HERDRUP_USAGE_PING__).toBe("true");
  expect(served.define?.__HERDRUP_USAGE_PING__).toBe("false");
});

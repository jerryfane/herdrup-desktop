// The browser guest's anonymous daily usage count (src/web/usagePing.ts): app/usage_ping.go's rules
// with localStorage, and only the release build pinging, only from a relay's origin.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { resolveConfig } from "vite";
import { refreshOnStorage } from "../src/settingsSwitch";
import { createUsagePing, releaseBuild, USAGE_PING_KEY, USAGE_PING_TIMEOUT_MS, usagePingURL, type UsagePingLocks, type UsagePingOptions } from "../src/web/usagePing";

const source = (path: string) => readFileSync(resolve(import.meta.dir, "../src", path), "utf8");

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

test("an open Settings row re-reads the setting when another tab changes it", () => {
  const target = new EventTarget();
  let reads = 0;
  refreshOnStorage(target, USAGE_PING_KEY, () => { reads++; });
  const changed = (key: string | null) => target.dispatchEvent(Object.assign(new Event("storage"), { key }));
  changed("herdrup.other");
  expect(reads).toBe(0);
  changed(USAGE_PING_KEY);
  expect(reads).toBe(1);
  changed(null);
  expect(reads).toBe(2);
  // Settings' usage count row follows that key.
  expect(source("settings.ts")).toContain(`refreshOnStorage(window, ${JSON.stringify(USAGE_PING_KEY)}, () => { void usageCount.refresh(); });`);
});

test("counting starts once the shell with Settings shows, never on the welcome screen", () => {
  // boot.ts: not as the page loads (the welcome or the account check may be all there is), only
  // once the signed-in owner's shell has loaded.
  const boot = source("web/boot.ts");
  expect(boot.match(/startUsagePing\(\)/g)).toHaveLength(1);
  const owner = boot.slice(boot.indexOf("  else {", boot.indexOf('if (page === "guest")')));
  expect(owner.indexOf("startUsagePing();")).toBeGreaterThan(owner.indexOf('await import("../main");'));
  expect(owner.indexOf("startUsagePing();")).toBeLessThan(owner.indexOf("\n  }"));
  // The guest page: in launchShell, after the shell loaded and the welcome went; nowhere else.
  const main = source("web/main.ts");
  expect(main.match(/startUsagePing\(\)/g)).toHaveLength(1);
  const start = main.indexOf("async function launchShell");
  const shell = main.slice(start, main.indexOf("} catch (error) {", start));
  expect(shell.indexOf("welcomeView.hidden = true;")).toBeGreaterThan(shell.indexOf('await import("../main");'));
  expect(shell.indexOf("startUsagePing();")).toBeGreaterThan(shell.indexOf("welcomeView.hidden = true;"));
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

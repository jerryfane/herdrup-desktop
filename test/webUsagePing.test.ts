// The browser guest's anonymous daily usage count (src/web/usagePing.ts): app/usage_ping.go's rules
// with localStorage, and only the release build pinging, only from a relay's origin.
import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { resolveConfig } from "vite";
import { createUsagePing, releaseBuild, USAGE_PING_KEY, USAGE_PING_TIMEOUT_MS, usagePingURL, type UsagePingLocks, type UsagePingOptions } from "../src/web/usagePing";

const relay = "https://guest.herdrup.themartian.app";
const url = `${relay}/v1/ping`;

class MemoryStore {
  items = new Map<string, string>();
  getItem(key: string) { return this.items.get(key) ?? null; }
  setItem(key: string, value: string) { this.items.set(key, value); }
  state() { const raw = this.items.get(USAGE_PING_KEY); return raw === undefined ? undefined : JSON.parse(raw); }
}

type Sent = { url: string; init: RequestInit };

function bench(answer: (sent: Sent) => Promise<{ ok: boolean }> = async () => ({ ok: true }), extra: Partial<UsagePingOptions> = {}) {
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
    return { ok: outcome === "ok" };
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
    : Promise.resolve({ ok: true }), { timeoutMs: 20 });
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
  const { store, ping } = bench(() => new Promise(r => { release = () => r({ ok: true }); }));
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
  const { sent, ping } = bench(() => new Promise(r => { release = () => r({ ok: true }); }));
  const first = ping.ping();
  expect(await ping.ping()).toBe(false);
  release();
  expect(await first).toBe(true);
  expect(sent).toHaveLength(1);

  // Another tab holds the lock: ifAvailable grants none, so this one sends nothing.
  const held: UsagePingLocks = { request: (_name, _options, callback) => callback(null) };
  const other = bench(undefined, { locks: held });
  expect(await other.ping.ping()).toBe(false);
  expect(other.sent).toHaveLength(0);
  const free: UsagePingLocks = { request: (_name, _options, callback) => callback({}) };
  const alone = bench(undefined, { locks: free });
  expect(await alone.ping.ping()).toBe(true);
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

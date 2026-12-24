// The browser guest's anonymous daily usage count (app "web"): app/usage_ping.go's rules with
// localStorage in place of usage-ping.json. At most one accepted ping per UTC day, tried once the
// shell has drawn its first screen, Settings in reach (shellRendered.ts firstRender; on the
// signed-in owner's page also once the account service has confirmed its session: ownerReady),
// and then when its window gains focus; never before (the welcome, the account check, a stale
// owner handoff that the service signs out). A failed one waits for the next focus. The request
// is POST /v1/ping on the page's own origin (the guest relay serving it), body
// {"v":1,"install","app":"web","version","build"}, without cookies, referrer or redirects, and
// counts as accepted on the relay's 204 only; nothing else is sent.
// Settings' "Share anonymous usage count" (Desk.getShareUsageCount and setShareUsageCount here,
// subscribeUsagePing for other tabs' changes) turns it off, which deletes the install ID. Every
// read-modify-write of the setting (the switch, the first ID, the accepted day) takes the state
// lock (withStorageLock), so Off saved in another tab is never written over, and no ping goes out
// once it is.
//
// Only the release build pings: vite.web.config.ts defines __HERDRUP_USAGE_PING__ true for
// `vite build` (`bun run build:guest-web`, the build the guest relay's vendor workflow copies)
// and false for its dev server; bun test leaves it undefined. Even that build pings only from a
// relay's origin (internal/webrelay/relays.json), so a local copy of the bundle (the relay's own
// tests, a reference run) never does.

import type { Desk as GoDesk } from "../mygo";
import type { WebAccount } from "./account";
import { withStorageLock, type Locks } from "./locks";
import { version } from "../../package.json";
import relays from "../../internal/webrelay/relays.json";
import { toB64url } from "../webguest/b64url";

import type { PlainService } from "./webBind";
type DeskFns = PlainService<typeof GoDesk>;

declare const __HERDRUP_USAGE_PING__: boolean | undefined;
/** Whether this is the release build (the define above; undefined outside Vite). */
export const releaseBuild = typeof __HERDRUP_USAGE_PING__ !== "undefined" && __HERDRUP_USAGE_PING__ === true;

/** A slow or absent relay can't hold a ping open: the next start or focus tries again. */
export const USAGE_PING_TIMEOUT_MS = 10_000;
/** usage-ping.json's place: {"off"?, "install"?, "lastPing"?}. A missing key is sharing on, no ID yet. */
export const USAGE_PING_KEY = "herdrup.usagePing";
/** The relay accepts versions and builds of at most 32 of these characters. */
const FIELD = /^[0-9A-Za-z._-]{1,32}$/;

interface UsagePingState {
  off?: boolean;
  install?: string;
  /** The UTC date (YYYY-MM-DD) of the last ping the relay accepted. */
  lastPing?: string;
}

export interface UsageStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** Web Locks: the plain request takes turns on the setting (STATE_LOCK); the ifAvailable one on
 *  the network (PING_LOCK): a tab whose ping is out keeps the other tabs' from starting. */
export interface UsagePingLocks extends Locks {
  request<T>(name: string, callback: () => Promise<T>): Promise<T>;
  request<T>(name: string, options: { ifAvailable: true }, callback: (lock: unknown) => Promise<T>): Promise<T>;
}
const PING_LOCK = "herdrup.usagePing";
const STATE_LOCK = "herdrup.usagePing.state";

export interface UsagePingOptions {
  /** localStorage, asked on each use (reading it can throw where storage is refused). */
  storage: () => UsageStore;
  fetch: (url: string, init: RequestInit) => Promise<Pick<Response, "status">>;
  /** The endpoint; "" never sends (any build but the release one, any origin but a relay's). */
  url: string;
  /** The app version, also the build: the browser build has no separate build number. */
  version: string;
  locks?: UsagePingLocks | null;
  now?: () => Date;
  timeoutMs?: number;
}

export interface UsagePing {
  /** Sends today's ping unless sharing is off, today's was accepted or one is out. Resolves whether
   *  the relay accepted one. */
  ping(): Promise<boolean>;
  enabled(): boolean;
  /** Off ends this page's ping in flight and forgets the install ID; on, from off, starts with a
   *  new ID (already on, it keeps its ID and day). Rejects when the setting couldn't be saved. */
  setEnabled(on: boolean): Promise<void>;
}

/** Where this page pings: the relay that serves it, in the release build only. */
export function usagePingURL(release: boolean, origin: string): string {
  return release && (relays as string[]).includes(origin) ? `${origin}/v1/ping` : "";
}

/** 16 random bytes, base64url without padding: 22 characters not derived from anything about the
 *  browser or its user. */
export function newInstallID(): string {
  return toB64url(crypto.getRandomValues(new Uint8Array(16)));
}

const utcDay = (date: Date) => date.toISOString().slice(0, 10);

export function createUsagePing(options: UsagePingOptions): UsagePing {
  const now = options.now ?? (() => new Date());
  const timeoutMs = options.timeoutMs ?? USAGE_PING_TIMEOUT_MS;
  const locks = options.locks ?? null;
  // The ping in flight in this page; null when none is.
  let inFlight: AbortController | null = null;
  // The last ping the relay accepted in this page, so a refused write of its lastPing cannot let
  // the same install ping again that UTC day.
  let accepted = { install: "", day: "" };

  function load(): UsagePingState {
    const raw = options.storage().getItem(USAGE_PING_KEY);
    if (raw === null) return {};
    const value: unknown = JSON.parse(raw);
    if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("The usage count setting couldn't be read.");
    const { off, install, lastPing } = value as Record<string, unknown>;
    return {
      ...(off === true ? { off } : {}),
      ...(typeof install === "string" && install ? { install } : {}),
      ...(typeof lastPing === "string" && lastPing ? { lastPing } : {}),
    };
  }
  const save = (state: UsagePingState) => options.storage().setItem(USAGE_PING_KEY, JSON.stringify(state));
  /** Runs update (read, change, write) on the setting while no other tab does: false when the
   *  lock was refused and update didn't run. */
  const withState = (update: () => void) => withStorageLock(STATE_LOCK, update, locks);

  async function send(install: string, signal: AbortSignal): Promise<boolean> {
    const body = JSON.stringify({ v: 1, install, app: "web", version: options.version, build: options.version });
    try {
      const response = await options.fetch(options.url, {
        method: "POST", headers: { "Content-Type": "application/json" }, body, signal,
        credentials: "omit", referrerPolicy: "no-referrer", cache: "no-store", redirect: "error",
      });
      // The relay's contract answer; any other (a 200 from wherever else) is not a count.
      return response.status === 204;
    } catch {
      return false;
    }
  }

  async function attempt(): Promise<boolean> {
    if (inFlight) return false;
    const abort = new AbortController();
    let install = "", sent = null as Promise<boolean> | null, timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // Decided and sent under the state lock, from the setting as it is then: Off saved in any
      // tab before this runs means nothing goes out and no ID comes back.
      await withState(() => {
        const today = utcDay(now());
        const state = load();
        if (inFlight || state.off || state.lastPing === today || (state.install === accepted.install && today === accepted.day)) return;
        install = state.install ?? newInstallID();
        if (install !== state.install) save({ ...state, install });
        inFlight = abort;
        timer = setTimeout(() => abort.abort(), timeoutMs);
        sent = send(install, abort.signal);
      });
    } catch {
      return false;
    }
    if (!sent) return false;
    const ok = await sent;
    clearTimeout(timer);
    if (inFlight === abort) inFlight = null;
    if (!ok) return false;
    // The day is the one the relay accepted it on, which is not the day it was sent if UTC
    // midnight passed while it was out.
    const day = utcDay(now());
    accepted = { install, day };
    let recorded = false;
    try {
      // Switching off (or off and on, here or in another tab) while it was out keeps its outcome
      // from writing over the new setting.
      await withState(() => {
        const state = load();
        if (state.off || state.install !== install) return;
        save({ ...state, lastPing: day });
        recorded = true;
      });
    } catch {
      return false;
    }
    return recorded;
  }

  return {
    async ping() {
      if (!options.url || !FIELD.test(options.version) || inFlight) return false;
      if (!locks) return attempt();
      try {
        return await locks.request(PING_LOCK, { ifAvailable: true }, async lock => lock ? attempt() : false);
      } catch {
        return false;
      }
    },
    enabled: () => !load().off,
    async setEnabled(on) {
      const saved = await withState(() => {
        if (on) {
          // Only off to on starts a new ID: an On from a tab that still showed Off, saved after
          // another tab's, keeps the ID and the day already accepted. An unreadable setting is
          // written anew.
          let off = true;
          try { off = load().off === true; } catch { /* written anew */ }
          if (off) save({ install: newInstallID() });
          return;
        }
        inFlight?.abort();
        save({ off: true });
      });
      if (!saved) throw new Error("The usage count setting couldn't be saved.");
    },
  };
}

let browserPing: UsagePing | null = null;
/** This page's usage count, made on first use. */
function pagePing(): UsagePing {
  return browserPing ??= createUsagePing({
    storage: () => localStorage,
    fetch: (url, init) => fetch(url, init),
    url: usagePingURL(releaseBuild, location.origin),
    version,
    locks: "locks" in navigator ? navigator.locks : null,
  });
}

/** Calls onChange whenever another tab of this origin changes the setting (a storage event for
 *  USAGE_PING_KEY; key null: that tab cleared the storage), so Settings' row shows what this
 *  page's next ping goes by. The desktop keeps no such key and never fires one. Returns what
 *  stops it. */
export function subscribeUsagePing(onChange: () => void, target: EventTarget = window): () => void {
  const changed = (event: Event) => {
    const key = (event as StorageEvent).key;
    if (key === null || key === USAGE_PING_KEY) onChange();
  };
  target.addEventListener("storage", changed);
  return () => target.removeEventListener("storage", changed);
}

/** What counting waits for on the signed-in owner's page: its account session (web/account.ts). */
export type OwnerSession = Pick<WebAccount, "current" | "onSessionChange">;

/** The owner's page is ready to count once the shell has rendered (rendered: shellRendered.ts
 *  firstRender) and then the account service has confirmed a session: at once when the page
 *  already has one (boot.ts's lookup found it), else when its first one comes in (the shell's
 *  own session check, for a page opened on the last load's handoff, bootChoice.ts). A handoff the
 *  service no longer honours (401, "no-session": the page starts over) never resolves it. */
export async function ownerReady(rendered: Promise<void>, account: OwnerSession): Promise<void> {
  await rendered;
  if (account.current !== null) return;
  const confirmed = Promise.withResolvers<void>();
  const stop = account.onSessionChange(() => {
    if (account.current === null) return;
    stop(); confirmed.resolve();
  });
  return confirmed.promise;
}

/** Pings once ready resolves, then whenever target (the window) gains focus: app/usage_ping.go's
 *  trigger. Nothing before ready, nor ever when it never resolves or rejects. */
export function countFrom(ready: Promise<unknown>, usage: Pick<UsagePing, "ping">, target: EventTarget): void {
  void ready.then(() => {
    void usage.ping();
    target.addEventListener("focus", () => { void usage.ping(); });
  }, () => {});
}

let started = false;
/** This page's counting, from ready on (countFrom): the guest page's firstRender (web/main.ts
 *  launchShell), the owner page's ownerReady (boot.ts). Later calls do nothing. */
export function startUsagePing(ready: Promise<unknown>): void {
  if (started) return;
  started = true;
  countFrom(ready, pagePing(), window);
}

/** Settings' "Share anonymous usage count": on by default. */
export const usagePingDesk = {
  getShareUsageCount: async () => pagePing().enabled(),
  setShareUsageCount: async (on: boolean) => pagePing().setEnabled(on),
} satisfies Partial<DeskFns>;

// The browser guest's anonymous daily usage count (app "web"): app/usage_ping.go's rules with
// localStorage in place of usage-ping.json. At most one accepted ping per UTC day, tried when the
// page starts and when its window gains focus (boot.ts startUsagePing); a failed one waits for the
// next of those. The request is POST /v1/ping on the page's own origin (the guest relay serving
// it), body {"v":1,"install","app":"web","version","build"}, without cookies or referrer; nothing
// else is sent. Settings' "Share anonymous usage count" (Desk.getShareUsageCount and
// setShareUsageCount here) turns it off, which deletes the install ID.
//
// Only the release build pings: vite.web.config.ts defines __HERDRUP_USAGE_PING__ true for
// `vite build` (`bun run build:guest-web`, the build the guest relay's vendor workflow copies)
// and false for its dev server; bun test leaves it undefined. Even that build pings only from a
// relay's origin (internal/webrelay/relays.json), so a local copy of the bundle (the relay's own
// tests, a reference run) never does.

import type { Desk as GoDesk } from "../mygo";
import { version } from "../../package.json";
import relays from "../../internal/webrelay/relays.json";
import { toB64url } from "../webguest/b64url";

type DeskFns = typeof GoDesk;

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

/** Web Locks' ifAvailable request: a tab whose ping is out keeps the other tabs' from starting. */
export interface UsagePingLocks {
  request<T>(name: string, options: { ifAvailable: true }, callback: (lock: unknown) => Promise<T>): Promise<T>;
}

export interface UsagePingOptions {
  /** localStorage, asked on each use (reading it can throw where storage is refused). */
  storage: () => UsageStore;
  fetch: (url: string, init: RequestInit) => Promise<Pick<Response, "ok">>;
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
  /** Off ends this page's ping in flight and forgets the install ID; on starts with a new ID. */
  setEnabled(on: boolean): void;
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

  async function send(install: string, signal: AbortSignal): Promise<boolean> {
    const body = JSON.stringify({ v: 1, install, app: "web", version: options.version, build: options.version });
    try {
      const response = await options.fetch(options.url, {
        method: "POST", headers: { "Content-Type": "application/json" }, body, signal,
        credentials: "omit", referrerPolicy: "no-referrer", cache: "no-store",
      });
      return response.ok;
    } catch {
      return false;
    }
  }

  async function attempt(): Promise<boolean> {
    if (inFlight) return false;
    const today = utcDay(now());
    let install: string;
    try {
      const state = load();
      if (state.off || state.lastPing === today || (state.install === accepted.install && today === accepted.day)) return false;
      install = state.install ?? newInstallID();
      if (install !== state.install) save({ ...state, install });
    } catch {
      return false;
    }
    const abort = new AbortController();
    inFlight = abort;
    const timer = setTimeout(() => abort.abort(), timeoutMs);
    const ok = await send(install, abort.signal);
    clearTimeout(timer);
    if (inFlight === abort) inFlight = null;
    if (!ok) return false;
    // The day is the one the relay accepted it on, which is not the day it was sent if UTC
    // midnight passed while it was out.
    const day = utcDay(now());
    accepted = { install, day };
    try {
      // Switching off (or off and on, here or in another tab) while it was out keeps its outcome
      // from writing over the new setting.
      const state = load();
      if (state.off || state.install !== install) return false;
      save({ ...state, lastPing: day });
      return true;
    } catch {
      return false;
    }
  }

  return {
    async ping() {
      if (!options.url || !FIELD.test(options.version) || inFlight) return false;
      const locks = options.locks;
      if (!locks) return attempt();
      try {
        return await locks.request("herdrup.usagePing", { ifAvailable: true }, async lock => lock ? attempt() : false);
      } catch {
        return false;
      }
    },
    enabled: () => !load().off,
    setEnabled(on) {
      if (!on) {
        inFlight?.abort();
        save({ off: true });
        return;
      }
      save({ install: newInstallID() });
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

/** Pings now and whenever the window gains focus (app/usage_ping.go's trigger). */
export function startUsagePing(): void {
  const ping = pagePing();
  void ping.ping();
  window.addEventListener("focus", () => { void ping.ping(); });
}

/** Settings' "Share anonymous usage count": on by default. */
export const usagePingDesk = {
  getShareUsageCount: async () => pagePing().enabled(),
  setShareUsageCount: async (on: boolean) => pagePing().setEnabled(on),
} satisfies Partial<DeskFns>;

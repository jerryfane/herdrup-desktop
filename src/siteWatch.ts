import { Desk, events } from "./mygo";

export interface SiteWatchTransport {
  watch(token: string): Promise<void>;
  unwatch(token: string): Promise<void>;
  onChanged(cb: (ev: { token?: string; paneId?: string }) => void): () => void;
}

const defaultTransport: SiteWatchTransport = {
  watch: token => Desk.siteWatchList(token),
  unwatch: token => Desk.siteUnwatchList(token),
  onChanged: cb => events.siteListChanged.on(cb),
};

const refCounts = new Map<string, number>();
/** The last start or stop per token. The native side runs calls side by side, so the next one waits. */
const running = new Map<string, Promise<void>>();

function inOrder(key: string, call: () => Promise<void>): void {
  // Outside the MyGo runtime a call fails; there is nothing to watch then.
  const run = async () => { try { await call(); } catch { /* see above */ } };
  const before = running.get(key);
  const now = before ? before.then(run) : run();
  running.set(key, now);
  void now.then(() => { if (running.get(key) === now) running.delete(key); });
}

/** Reference-counted subscription to live site list changes for one view token.
 *  Calls `Desk.siteWatchList(token)` on the first active subscriber (0 -> 1) and
 *  `Desk.siteUnwatchList(token)` only when the last subscriber leaves (1 -> 0). */
export function subscribeSiteList(
  token: string,
  paneId: string,
  onChange: () => void,
  transport: SiteWatchTransport = defaultTransport,
): () => void {
  let offEvent: (() => void) | null = null;
  try {
    offEvent = transport.onChanged(ev => {
      if (ev.token && token && ev.token !== token) return;
      if (ev.paneId && paneId && ev.paneId !== paneId) return;
      onChange();
    });
  } catch {
    // Outside MyGo runtime (e.g. unit tests without mocked events).
    offEvent = null;
  }

  const key = token.trim();
  if (key) {
    const prev = refCounts.get(key) ?? 0;
    refCounts.set(key, prev + 1);
    if (prev === 0) inOrder(key, () => transport.watch(key));
  }

  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    offEvent?.();
    offEvent = null;
    if (key) {
      const cur = refCounts.get(key) ?? 0;
      if (cur <= 1) {
        refCounts.delete(key);
        if (cur === 1) inOrder(key, () => transport.unwatch(key));
      } else {
        refCounts.set(key, cur - 1);
      }
    }
  };
}

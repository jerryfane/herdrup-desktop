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
    if (prev === 0) {
      try {
        void Promise.resolve(transport.watch(key)).catch(() => {});
      } catch {
        // Ignore outside MyGo runtime.
      }
    }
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
        if (cur === 1) {
          try {
            void Promise.resolve(transport.unwatch(key)).catch(() => {});
          } catch {
            // Ignore outside MyGo runtime.
          }
        }
      } else {
        refCounts.set(key, cur - 1);
      }
    }
  };
}

import { describe, expect, test } from "bun:test";
import { subscribeSiteList, type SiteWatchTransport } from "../src/siteWatch";

describe("subscribeSiteList (Finding 7)", () => {
  test("reference-counts watch/unwatch per token and filters events by token and paneId", () => {
    const watched: string[] = [];
    const unwatched: string[] = [];
    const listeners = new Set<(ev: { token?: string; paneId?: string }) => void>();

    const transport: SiteWatchTransport = {
      async watch(token) { watched.push(token); },
      async unwatch(token) { unwatched.push(token); },
      onChanged(cb) {
        listeners.add(cb);
        return () => { listeners.delete(cb); };
      },
    };

    const emit = (ev: { token?: string; paneId?: string }) => {
      for (const cb of [...listeners]) cb(ev);
    };

    let callsA = 0;
    let callsB = 0;

    // First subscriber starts watch (0 -> 1).
    const offA = subscribeSiteList("tok-1", "pane-1", () => { callsA++; }, transport);
    expect(watched).toEqual(["tok-1"]);
    expect(unwatched).toEqual([]);

    // Second subscriber on same token shares the watch (1 -> 2, no duplicate watch).
    const offB = subscribeSiteList("tok-1", "pane-1", () => { callsB++; }, transport);
    expect(watched).toEqual(["tok-1"]);
    expect(unwatched).toEqual([]);

    // Matching event notifies both; non-matching token/paneId is ignored.
    emit({ token: "tok-2", paneId: "pane-1" });
    emit({ token: "tok-1", paneId: "pane-2" });
    expect([callsA, callsB]).toEqual([0, 0]);

    emit({ token: "tok-1", paneId: "pane-1" });
    expect([callsA, callsB]).toEqual([1, 1]);

    // Closing first subscriber does NOT unwatch while second is still active (2 -> 1).
    offA();
    offA(); // idempotent
    expect(unwatched).toEqual([]);
    emit({ token: "tok-1", paneId: "pane-1" });
    expect([callsA, callsB]).toEqual([1, 2]);

    // Closing last subscriber unwatches once (1 -> 0).
    offB();
    offB(); // idempotent
    expect(unwatched).toEqual(["tok-1"]);
    emit({ token: "tok-1", paneId: "pane-1" });
    expect([callsA, callsB]).toEqual([1, 2]);

    // Re-subscribing after 0 starts watch again.
    const offC = subscribeSiteList("tok-1", "pane-1", () => {}, transport);
    expect(watched).toEqual(["tok-1", "tok-1"]);
    offC();
    expect(unwatched).toEqual(["tok-1", "tok-1"]);
  });
});

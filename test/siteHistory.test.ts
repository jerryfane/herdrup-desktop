import { describe, expect, test } from "bun:test";
import { MAX_HISTORY_ENTRIES, SiteHistory } from "../src/siteHistory";

describe("SiteHistory table tests", () => {
  test("a page that invents load numbers cannot stop later loads from being recorded", () => {
    const h = new SiteHistory();
    h.open("/");
    h.onDocLoad("/", 1);
    h.onHelperAlive(9_000_000);
    h.onSpaEvent("push", "/fake", 9_000_001);
    h.onNestedLoad(9_000_002);
    h.reload();
    expect(h.onDocLoad("/login", 2)).toBe(true);
    expect(h.currentPath()).toBe("/login");
    expect(h.isHelperAlive()).toBe(false);
  });

  test("endless pushState keeps the newest entries and Back still works", () => {
    const h = new SiteHistory();
    h.open("/");
    h.onDocLoad("/", 1);
    h.onHelperAlive(1);
    for (let i = 0; i < MAX_HISTORY_ENTRIES * 3; i++) h.onSpaEvent("push", `/p${i}`, 1);
    expect(h.entries.length).toBe(MAX_HISTORY_ENTRIES);
    expect(h.currentPath()).toBe(`/p${MAX_HISTORY_ENTRIES * 3 - 1}`);
    expect(h.back()).toEqual({ action: "helper_back", path: `/p${MAX_HISTORY_ENTRIES * 3 - 2}`, loadId: 1 });
    h.navigateTyped("/typed");
    expect(h.entries.length).toBe(MAX_HISTORY_ENTRIES);
    expect(h.pending).toEqual({ index: h.index, requestedPath: "/typed" });
  });

  test("Finding 1: document loads come only from proxy, independent of helper/load order", () => {
    // WebKit order: proxy doc report first, helper alive second, then helper-less data.json
    const h = new SiteHistory();
    expect(h.open("/")).toEqual({ action: "proxy", path: "/" });
    expect(h.onDocLoad("/", 1)).toBe(true);
    h.onHelperAlive(1);
    expect(h.currentPath()).toBe("/");
    expect(h.canGoBack()).toBe(false);

    // Click data.json (no helper): it counts once the old page leaves, however late that is
    expect(h.onDocLoad("/data.json", 2)).toBe(false);
    expect(h.currentPath()).toBe("/");
    expect(h.onLeaving(1)).toBe(true);
    expect(h.currentPath()).toBe("/data.json");
    expect(h.canGoBack()).toBe(true);
    expect(h.isHelperAlive()).toBe(false);

    // Reload stays on /data.json
    expect(h.reload()).toEqual({ action: "proxy", path: "/data.json" });
    expect(h.onDocLoad("/data.json", 3)).toBe(true);
    expect(h.currentPath()).toBe("/data.json");
    expect(h.canGoBack()).toBe(true);

    // Back returns to /
    expect(h.back()).toEqual({ action: "proxy", path: "/" });
    expect(h.onDocLoad("/", 4)).toBe(true);
    expect(h.currentPath()).toBe("/");
    expect(h.canGoBack()).toBe(false);

    // Click data.json again -> recorded again
    expect(h.onDocLoad("/data.json", 5)).toBe(true);
    expect(h.currentPath()).toBe("/data.json");
    expect(h.canGoBack()).toBe(true);
  });

  test("Finding 2: typed path that redirects replaces pending entry; Back leaves the page", () => {
    const h = new SiteHistory();
    h.open("/");
    h.onDocLoad("/", 1);
    h.onDocLoad("/two", 2);
    expect(h.entries.map((e) => e.path)).toEqual(["/", "/two"]);

    expect(h.navigateTyped("/admin")).toEqual({ action: "proxy", path: "/admin" });
    // Proxy only reports the final 200 after 301 -> 302 redirects
    expect(h.onDocLoad("/admin/login/?next=/admin/", 3)).toBe(true);
    expect(h.entries.map((e) => e.path)).toEqual(["/", "/two", "/admin/login/?next=/admin/"]);
    expect(h.index).toBe(2);

    // Back goes to /two, NOT /admin!
    expect(h.back()).toEqual({ action: "proxy", path: "/two" });
    expect(h.onDocLoad("/two", 4)).toBe(true);
    expect(h.currentPath()).toBe("/two");
    expect(h.index).toBe(1);
  });

  test("Finding 2: Back itself redirected to login replaces entry and never loops", () => {
    const h = new SiteHistory();
    h.open("/");
    h.onDocLoad("/", 1);
    h.onDocLoad("/protected", 2);
    h.onDocLoad("/about", 3);

    // Press Back -> requests /protected, which now redirects to /admin/login/?next=/protected
    expect(h.back()).toEqual({ action: "proxy", path: "/protected" });
    expect(h.onDocLoad("/admin/login/?next=/protected", 4)).toBe(true);
    expect(h.index).toBe(1);
    expect(h.entries.map((e) => e.path)).toEqual(["/", "/admin/login/?next=/protected", "/about"]);

    // Second Back goes to "/" (index 0)
    expect(h.back()).toEqual({ action: "proxy", path: "/" });
    expect(h.onDocLoad("/", 5)).toBe(true);
    expect(h.index).toBe(0);
    expect(h.canGoBack()).toBe(false);
  });

  test("Finding 2: typed path with space replaced by percent-encoded path", () => {
    const h = new SiteHistory();
    h.open("/");
    h.onDocLoad("/", 1);

    expect(h.navigateTyped("/hello world")).toEqual({ action: "proxy", path: "/hello world" });
    expect(h.onDocLoad("/hello%20world", 2)).toBe(true);
    expect(h.entries.map((e) => e.path)).toEqual(["/", "/hello%20world"]);
    expect(h.index).toBe(1);

    expect(h.back()).toEqual({ action: "proxy", path: "/" });
    expect(h.onDocLoad("/", 3)).toBe(true);
    expect(h.index).toBe(0);
    expect(h.canGoBack()).toBe(false);
  });

  test("Finding 4: pydoc #anchor -> other doc -> Back twice never uses stale history.back()", () => {
    const h = new SiteHistory();
    h.open("/json.decoder.html");
    h.onDocLoad("/json.decoder.html", 1);
    h.onHelperAlive(1);

    expect(h.onSpaEvent("hash", "/json.decoder.html#JSONDecoder", 1)).toBe(true);
    expect(h.entries[1]).toEqual({
      path: "/json.decoder.html#JSONDecoder",
      kind: "spa",
      loadId: 1,
    });

    // Click link to another document
    expect(h.onDocLoad("/json.scanner.html", 2)).toBe(false);
    expect(h.onHelperAlive(2)).toBe(true);
    expect(h.index).toBe(2);

    // 1st Back: cross-document -> loads /json.decoder.html#JSONDecoder via proxy (becomes kind: doc!)
    expect(h.back()).toEqual({ action: "proxy", path: "/json.decoder.html#JSONDecoder" });
    expect(h.entries[1]!.kind).toBe("doc");
    // Proxy reports /json.decoder.html (HTTP omits #fragment), hash preserved because base path matches
    expect(h.onDocLoad("/json.decoder.html", 3)).toBe(true);
    h.onHelperAlive(3);
    expect(h.entries[1]).toEqual({
      path: "/json.decoder.html#JSONDecoder",
      kind: "doc",
      loadId: 3,
    });

    // 2nd Back: leaving doc(loadId=3) -> target doc(loadId=1) -> MUST load via proxy, NOT helper_back!
    expect(h.back()).toEqual({ action: "proxy", path: "/json.decoder.html" });
    expect(h.onDocLoad("/json.decoder.html", 4)).toBe(true);
    expect(h.index).toBe(0);
    expect(h.canGoBack()).toBe(false);
  });

  test("SPA pushState uses helper_back within same document, ignores stale messages from old loadId", () => {
    const h = new SiteHistory();
    h.open("/spa");
    h.onDocLoad("/spa", 1);
    h.onHelperAlive(1);

    expect(h.onSpaEvent("push", "/spa/step2", 1)).toBe(true);
    expect(h.onSpaEvent("replace", "/spa/step2?v=1", 1)).toBe(true);
    expect(h.currentPath()).toBe("/spa/step2?v=1");

    // Back within same document uses helper_back
    expect(h.back()).toEqual({ action: "helper_back", path: "/spa", loadId: 1 });
    // Browser fires popstate for /spa -> no-op since already at /spa
    expect(h.onSpaEvent("pop", "/spa", 1)).toBe(false);
    expect(h.index).toBe(0);

    // Navigate to new doc (loadId=2); the old page may leave before the report arrives
    expect(h.onLeaving(1)).toBe(false);
    expect(h.onDocLoad("/other", 2)).toBe(true);
    // Late stale SPA message from loadId=1 MUST be ignored
    expect(h.onSpaEvent("push", "/spa/stale", 1)).toBe(false);
    expect(h.currentPath()).toBe("/other");
  });

  test("early helper alive / SPA events arriving before onDocLoad produce identical state", () => {
    const h = new SiteHistory();
    h.open("/spa");
    // Helper alive and push arrive BEFORE proxy onDocLoad(1)
    h.onHelperAlive(1);
    expect(h.onSpaEvent("push", "/spa/init", 1)).toBe(false);
    expect(h.onDocLoad("/spa", 1)).toBe(true);
    expect(h.entries).toEqual([
      { path: "/spa", kind: "doc", loadId: 1 },
      { path: "/spa/init", kind: "spa", loadId: 1 },
    ]);
    expect(h.index).toBe(1);
    expect(h.back()).toEqual({ action: "helper_back", path: "/spa", loadId: 1 });
  });

  test("nested iframe load is ignored whether onNestedLoad arrives before or after onDocLoad", () => {
    // Order A: onDocLoad first, then onNestedLoad
    const a = new SiteHistory();
    a.open("/");
    a.onDocLoad("/", 1);
    a.onDocLoad("/with-iframe", 2);
    a.onHelperAlive(2);
    a.onDocLoad("/nested-child", 3);
    expect(a.onNestedLoad(3)).toBe(false);
    expect(a.onLeaving(2)).toBe(false);
    expect(a.entries.map((e) => e.path)).toEqual(["/", "/with-iframe"]);
    expect(a.index).toBe(1);
    expect(a.activeLoadId).toBe(2);

    // Order B: onNestedLoad first, then onDocLoad
    const b = new SiteHistory();
    b.open("/");
    b.onDocLoad("/", 1);
    b.onDocLoad("/with-iframe", 2);
    b.onHelperAlive(2);
    expect(b.onNestedLoad(3)).toBe(false);
    expect(b.onDocLoad("/nested-child", 3)).toBe(false);
    expect(b.entries.map((e) => e.path)).toEqual(["/", "/with-iframe"]);
    expect(b.index).toBe(1);

    // Nested frame cannot remove a confirmed top-frame load
    expect(b.onNestedLoad(2)).toBe(false);
    expect(b.entries.map((e) => e.path)).toEqual(["/", "/with-iframe"]);
  });

  test("a frame without a helper inside the page never becomes the page", () => {
    const h = new SiteHistory();
    h.open("/docs");
    h.onDocLoad("/docs", 1);
    h.onHelperAlive(1, "/docs");
    // The page shows /chart.json in a frame, then the user follows a link to /notes.txt.
    h.onDocLoad("/chart.json", 2);
    h.onNestedPath("/chart.json");
    h.onDocLoad("/notes.txt", 3);
    h.onLeaving(1);
    expect(h.entries.map((e) => e.path)).toEqual(["/docs", "/notes.txt"]);
  });

  test("a link to page#section keeps its section, in either order of the two reports", () => {
    for (const helperFirst of [false, true]) {
      const h = new SiteHistory();
      h.open("/json.html");
      h.onDocLoad("/json.html", 1);
      h.onHelperAlive(1, "/json.html");
      const steps = [
        () => h.onDocLoad("/json.decoder.html", 2),
        () => h.onHelperAlive(2, "/json.decoder.html#JSONDecodeError"),
      ];
      for (const step of helperFirst ? steps.reverse() : steps) step();
      expect(h.entries.map((e) => e.path)).toEqual(["/json.html", "/json.decoder.html#JSONDecodeError"]);
      expect(h.reload()).toEqual({ action: "proxy", path: "/json.decoder.html#JSONDecodeError" });
      h.onDocLoad("/json.decoder.html", 3);
      h.onHelperAlive(3, "/json.decoder.html#JSONDecodeError");
      // A step inside the page to its top is a place of its own.
      h.onSpaEvent("push", "/json.decoder.html", 3);
      h.onHelperAlive(3);
      expect(h.currentPath()).toBe("/json.decoder.html");
      expect(h.index).toBe(2);
    }
  });

  test("a click the user takes back before the page answers changes nothing", () => {
    const h = new SiteHistory();
    h.open("/");
    h.onDocLoad("/", 1);
    h.onHelperAlive(1, "/");
    h.onDocLoad("/slow.html", 2);
    h.onDocLoad("/other.html", 3);
    h.onHelperAlive(3, "/other.html");
    expect(h.onLeaving(1)).toBe(false);
    expect(h.entries.map((e) => e.path)).toEqual(["/", "/other.html"]);
  });

  test("same path twice updates in place without duplicating Back steps", () => {
    const h = new SiteHistory();
    h.open("/");
    h.onDocLoad("/", 1);
    h.onDocLoad("/about", 2);
    h.onDocLoad("/about", 3);
    expect(h.entries.map((e) => e.path)).toEqual(["/", "/about"]);
    expect(h.entries[1]!.loadId).toBe(3);
    expect(h.index).toBe(1);
  });

  test("resetForNewProxy keeps history and forces proxy load on Back", () => {
    const h = new SiteHistory();
    h.open("/spa");
    h.onDocLoad("/spa", 1);
    h.onHelperAlive(1);
    h.onSpaEvent("push", "/spa/step2", 1);

    expect(h.resetForNewProxy()).toEqual({ action: "proxy", path: "/spa/step2" });
    h.onDocLoad("/spa/step2", 1);
    h.onHelperAlive(1);
    // Previous entry had loadId reset to null -> Back MUST use proxy, not helper_back
    expect(h.back()).toEqual({ action: "proxy", path: "/spa" });
  });

  test("fast JSON child arriving before parent helper reconciles back to parent in either order", () => {
    for (const nestedFirst of [false, true]) {
      const h = new SiteHistory();
      h.open("/");
      h.onDocLoad("/", 1);
      h.onHelperAlive(1, "/");
      // Navigate via proxy (e.g. typed or reload) so helper is not yet alive when parent arrives.
      h.navigateTyped("/with-json-iframe");
      expect(h.onDocLoad("/with-json-iframe", 2)).toBe(true);
      // Fast JSON child arrives before parent's helper message.
      h.onDocLoad("/data.json", 3);

      const reconcile = nestedFirst
        ? [() => h.onNestedPath("/data.json"), () => h.onHelperAlive(2, "/with-json-iframe")]
        : [() => h.onHelperAlive(2, "/with-json-iframe"), () => h.onNestedPath("/data.json")];
      for (const step of reconcile) step();

      expect(h.entries.map((e) => e.path)).toEqual(["/", "/with-json-iframe"]);
      expect(h.currentPath()).toBe("/with-json-iframe");
      expect(h.activeLoadId).toBe(2);
      expect(h.isHelperAlive()).toBe(true);
      expect(h.reload()).toEqual({ action: "proxy", path: "/with-json-iframe" });
    }
  });

  test("late response from old page iframe after new top load does not hide top helper confirmation", () => {
    const h = new SiteHistory();
    h.open("/old");
    h.onDocLoad("/old", 28);
    h.onHelperAlive(28, "/old");

    // New top page receives load 29, then old page's still-pending child receives load 30.
    expect(h.onDocLoad("/new-page", 29)).toBe(false);
    expect(h.onDocLoad("/old-child", 30)).toBe(false);
    // Pagehide from old page 28 proves 28 left, not that 30 replaced it.
    h.onLeaving(28);
    // Real top helper confirms load 29.
    expect(h.onHelperAlive(29, "/new-page")).toBe(true);

    expect(h.entries.map((e) => e.path)).toEqual(["/old", "/new-page"]);
    expect(h.currentPath()).toBe("/new-page");
    expect(h.activeLoadId).toBe(29);
    expect(h.isHelperAlive()).toBe(true);
    expect(h.reload()).toEqual({ action: "proxy", path: "/new-page" });
  });

  test("load-tracking bookkeeping stays bounded in a long-lived tab", () => {
    const h = new SiteHistory();
    h.open("/");
    h.onDocLoad("/", 1);
    h.onHelperAlive(1, "/");

    let id = 2;
    for (let i = 0; i < 400; i++) {
      // Ambiguous candidate that never confirms, plus a nested iframe, plus a real top navigation.
      const candId = id++;
      const nestedId = id++;
      const topId = id++;
      h.onDocLoad(`/ambig-${i}`, candId);
      h.onDocLoad(`/nested-${i}`, nestedId);
      h.onNestedLoad(nestedId);
      h.onDocLoad(`/page-${i}`, topId);
      h.onHelperAlive(topId, `/page-${i}`);
    }

    const internal = h as unknown as {
      candidates: Map<number, string>;
      ignoredLoads: Set<number>;
      confirmedTopLoads: Set<number>;
      truncatedByLoad: Map<number, unknown>;
      earlySpaEvents: Map<number, unknown>;
    };
    expect(h.entries.length).toBeLessThanOrEqual(MAX_HISTORY_ENTRIES);
    expect(internal.candidates.size).toBeLessThanOrEqual(64);
    expect(internal.ignoredLoads.size).toBeLessThanOrEqual(64);
    expect(internal.confirmedTopLoads.size).toBeLessThanOrEqual(MAX_HISTORY_ENTRIES + 64);
    expect(internal.truncatedByLoad.size).toBeLessThanOrEqual(64);
    expect(internal.earlySpaEvents.size).toBeLessThanOrEqual(64);
  });

  test("#1524 variant A: new page child before new top helper does not erase pending top navigation", () => {
    for (const nestedFirst of [false, true]) {
      const h = new SiteHistory();
      h.open("/old");
      h.onDocLoad("/old", 28);
      h.onHelperAlive(28, "/old");

      // New top page (29) and old page's late child (30) both arrive before pagehide.
      expect(h.onDocLoad("/new-page", 29)).toBe(false);
      expect(h.onDocLoad("/old-child", 30)).toBe(false);
      h.onLeaving(28);
      // New page's own child (31) reports before new page's top helper (29).
      h.onDocLoad("/new-child", 31);
      if (nestedFirst) h.onFrameLoad();

      const reconcile = nestedFirst
        ? [() => h.onNestedLoad(31), () => h.onHelperAlive(29, "/new-page")]
        : [() => h.onHelperAlive(29, "/new-page"), () => h.onNestedLoad(31)];
      for (const step of reconcile) step();

      expect(h.entries.map((e) => e.path)).toEqual(["/old", "/new-page"]);
      expect(h.currentPath()).toBe("/new-page");
      expect(h.activeLoadId).toBe(29);
      expect(h.isHelperAlive()).toBe(true);
      expect(h.reload()).toEqual({ action: "proxy", path: "/new-page" });
    }
  });

  test("#1524 variant B: single old-frame candidate at pagehide does not become a bogus Back entry", () => {
    const h = new SiteHistory();
    h.open("/old");
    h.onDocLoad("/old", 28);
    h.onHelperAlive(28, "/old");

    // Only one old-frame candidate is waiting when old page leaves.
    expect(h.onDocLoad("/old-child", 29)).toBe(false);
    h.onLeaving(28);
    // Real new top page arrives and confirms afterwards (old frame never reports nested).
    h.onDocLoad("/new-page", 30);
    expect(h.onHelperAlive(30, "/new-page")).toBe(true);

    expect(h.entries.map((e) => e.path)).toEqual(["/old", "/new-page"]);
    expect(h.index).toBe(1);
    expect(h.currentPath()).toBe("/new-page");
    expect(h.activeLoadId).toBe(30);
    expect(h.isHelperAlive()).toBe(true);
    expect(h.reload()).toEqual({ action: "proxy", path: "/new-page" });
    // Back returns directly to /old, not /old-child.
    expect(h.back()).toEqual({ action: "proxy", path: "/old" });
  });

  test("Back retains a finished helperless page despite an unresolved older iframe", () => {
    for (const helper of ["before response", "before load", "after load", "none"]) {
      const h = new SiteHistory();
      h.open("/old");
      h.onDocLoad("/old", 1);
      h.onHelperAlive(1, "/old");
      h.onDocLoad("/slow-frame", 2);
      h.onDocLoad("/plain", 3);
      h.onLeaving(1);
      h.onFrameLoad();
      if (helper === "before response") h.onHelperAlive(4, "/next");
      h.onDocLoad("/next", 4);
      if (helper === "before load") h.onHelperAlive(4, "/next");
      h.onFrameLoad();
      if (helper === "after load") h.onHelperAlive(4, "/next");
      expect(h.entries.map(e => e.path)).toEqual(["/old", "/plain", "/next"]);
      expect(h.back()).toEqual({ action: "proxy", path: "/plain" });
    }
  });

  test("Back restores the script-free parent when its child reports late", () => {
    for (const byPath of [true, false]) {
      for (const timing of ["before next", "before load", "after load", "after helper"]) {
        const h = new SiteHistory();
        h.open("/old");
        h.onDocLoad("/old", 1);
        h.onHelperAlive(1);
        h.onLeaving(1);
        h.onDocLoad("/plain", 2);
        h.onDocLoad("/plain-child.html", 3);
        h.onFrameLoad();
        const classify = () => byPath ? h.onNestedPath("/plain-child.html") : h.onNestedLoad(3);
        if (timing === "before next") classify();
        h.onDocLoad("/next", 4);
        if (timing === "before load") classify();
        h.onFrameLoad();
        if (timing === "after load") classify();
        h.onHelperAlive(4, "/next");
        if (timing === "after helper") classify();
        expect(h.entries.map(e => e.path)).toEqual(["/old", "/plain", "/next"]);
        expect(h.back()).toEqual({ action: "proxy", path: "/plain" });
      }
    }
  });

  test("a late child report makes the visit and its reload one Back stop", () => {
    for (const byPath of [true, false]) {
      const h = new SiteHistory();
      h.open("/old");
      h.onDocLoad("/old", 1);
      h.onHelperAlive(1);
      h.onLeaving(1);
      h.onDocLoad("/plain", 2);
      h.onDocLoad("/plain-child.html", 3);
      h.onFrameLoad();
      h.onDocLoad("/plain", 4);
      h.onFrameLoad();
      h.onHelperAlive(4, "/plain");
      if (byPath) h.onNestedPath("/plain-child.html"); else h.onNestedLoad(3);
      expect(h.reload()).toEqual({ action: "proxy", path: "/plain" });
      expect(h.back()).toEqual({ action: "proxy", path: "/old" });
      expect(h.canGoBack()).toBe(false);
    }
  });

  test("a corrected visit stays one stop with its neighbour after a new proxy and a replaceState", () => {
    const visits = (paths: string[], next: string, child: number) => {
      const h = new SiteHistory();
      h.open("/old");
      h.onDocLoad("/old", 1);
      h.onHelperAlive(1);
      h.onLeaving(1);
      paths.forEach((path, i) => h.onDocLoad(path, i + 2));
      h.onFrameLoad();
      h.onDocLoad(next, 4);
      h.onFrameLoad();
      h.onHelperAlive(4, next);
      h.onNestedLoad(child);
      return h;
    };
    const reset = visits(["/plain", "/child"], "/plain", 3);
    reset.resetForNewProxy();
    reset.back();
    expect(reset.currentPath()).toBe("/old");

    const replaced = visits(["/old", "/child"], "/plain", 3);
    replaced.back();
    replaced.onDocLoad("/old", 5);
    replaced.onHelperAlive(5, "/old");
    expect(replaced.canGoBack()).toBe(false);
    expect(replaced.onSpaEvent("replace", "/old", 5)).toBe(true);
    expect(replaced.canGoBack()).toBe(false);
  });

  // Loads 2, 3 and 4 answered in one visit, then /plain was opened. Any of them can be a frame's,
  // reported late, in any order or never.
  test("late child reports correct a visit the same in any order, and a silent frame leaves no extra stop", () => {
    for (const [paths, order, stops] of [
      [["/a", "/plain", "/child"], [4, 3], ["/a", "/old"]],
      [["/a", "/plain", "/child"], [3, 4], ["/a", "/old"]],
      [["/a", "/plain", "/child"], [4], ["/old"]],
      [["/a", "/plain", "/child"], [4, 2], ["/old"]],
      [["/a", "/plain", "/child"], [2, 4], ["/old"]],
    ] as const) {
      const h = new SiteHistory();
      h.open("/old");
      h.onDocLoad("/old", 1);
      h.onHelperAlive(1);
      h.onLeaving(1);
      paths.forEach((path, i) => h.onDocLoad(path, i + 2));
      h.onFrameLoad();
      h.onDocLoad("/plain", 5);
      h.onFrameLoad();
      h.onHelperAlive(5, "/plain");
      for (const load of order) h.onNestedLoad(load);
      const visited: string[] = [];
      while (h.canGoBack()) {
        h.back();
        visited.push(h.entries[h.index]!.path);
      }
      expect(visited).toEqual([...stops]);
    }
  });

  test("a frame that loads a file an earlier visit held too never becomes the page", () => {
    for (const settled of [true, false]) {
      const h = new SiteHistory();
      h.open("/old");
      h.onDocLoad("/old", 1);
      h.onHelperAlive(1);
      h.onLeaving(1);
      h.onDocLoad("/asset.html", 2);
      h.onDocLoad("/plain", 3);
      h.onFrameLoad();
      h.onDocLoad("/next", 4);
      if (settled) h.onFrameLoad();
      h.onDocLoad("/asset.html", 5);
      h.onNestedPath("/asset.html");
      expect(h.entries.map(e => e.path)).toEqual(["/old", "/plain", "/next"]);
      expect(h.reload()).toEqual({ action: "proxy", path: "/next" });
    }
  });

  test("Reload keeps the delayed parent after a helperless visit and a fast child", () => {
    for (const childFirst of [true, false]) {
      const h = new SiteHistory();
      h.open("/old");
      h.onDocLoad("/old", 1);
      h.onHelperAlive(1);
      h.onDocLoad("/slow-frame", 2);
      h.onLeaving(1);
      h.onDocLoad("/plain", 3);
      h.onFrameLoad();
      h.onDocLoad("/next-parent", 4);
      h.onDocLoad("/child.json", 5);
      h.onFrameLoad();
      if (childFirst) h.onNestedLoad(5);
      h.onHelperAlive(4, "/next-parent");
      if (!childFirst) h.onNestedLoad(5);
      expect(h.entries.map(e => e.path)).toEqual(["/old", "/plain", "/next-parent"]);
      expect(h.reload()).toEqual({ action: "proxy", path: "/next-parent" });
      expect(h.back()).toEqual({ action: "proxy", path: "/plain" });
    }
  });

  test("#1524 variant C: outer frame load between child responses does not seal top navigation", () => {
    for (const childrenFirst of [false, true]) {
      const h = new SiteHistory();
      h.open("/old");
      h.onDocLoad("/old", 28);
      h.onHelperAlive(28, "/old");

      // Navigate to /parent (29), then pagehide, first child (30), outer iframe load, second child (31).
      expect(h.onDocLoad("/parent", 29)).toBe(false);
      h.onLeaving(28);
      h.onDocLoad("/child-1", 30);
      h.onFrameLoad();
      h.onDocLoad("/child-2", 31);

      const reconcile = childrenFirst
        ? [
            () => h.onNestedLoad(30),
            () => h.onNestedLoad(31),
            () => h.onHelperAlive(29, "/parent"),
          ]
        : [
            () => h.onHelperAlive(29, "/parent"),
            () => h.onNestedLoad(30),
            () => h.onNestedLoad(31),
          ];
      for (const step of reconcile) step();
      expect(h.onSpaEvent("push", "/parent/ready", 29)).toBe(true);

      expect(h.entries.map((e) => e.path)).toEqual(["/old", "/parent", "/parent/ready"]);
      expect(h.currentPath()).toBe("/parent/ready");
      expect(h.activeLoadId).toBe(29);
      expect(h.isHelperAlive()).toBe(true);
      expect(h.reload()).toEqual({ action: "proxy", path: "/parent/ready" });
    }
  });

  test("#1524 variant D: outer frame load after first child on typed navigation does not retire parent helper", () => {
    const h = new SiteHistory();
    h.open("/old");
    h.onDocLoad("/old", 28);
    h.onHelperAlive(28, "/old");

    h.navigateTyped("/parent");
    expect(h.onDocLoad("/parent", 29)).toBe(true);
    h.onDocLoad("/child-1", 30);
    h.onFrameLoad();
    h.onDocLoad("/child-2", 31);

    expect(h.onHelperAlive(29, "/parent")).toBe(true);
    h.onNestedLoad(30);
    h.onNestedLoad(31);
    expect(h.onSpaEvent("push", "/parent/ready", 29)).toBe(true);

    expect(h.entries.map((e) => e.path)).toEqual(["/old", "/parent", "/parent/ready"]);
    expect(h.currentPath()).toBe("/parent/ready");
    expect(h.activeLoadId).toBe(29);
    expect(h.isHelperAlive()).toBe(true);
    expect(h.reload()).toEqual({ action: "proxy", path: "/parent/ready" });
  });

  test("#1525: confirmed parent initial pushState behind fast JSON child is preserved", () => {
    for (const spaFirst of [false, true]) {
      const h = new SiteHistory();
      h.open("/");
      h.onDocLoad("/", 1);
      h.onHelperAlive(1, "/");

      h.navigateTyped("/parent");
      expect(h.onDocLoad("/parent", 2)).toBe(true);
      // Fast JSON child arrives before parent's helper.
      h.onDocLoad("/data.json", 3);

      if (spaFirst) {
        expect(h.onSpaEvent("push", "/parent/ready", 2)).toBe(true);
        h.onHelperAlive(2, "/parent");
      } else {
        expect(h.onHelperAlive(2, "/parent")).toBe(true);
        expect(h.onSpaEvent("push", "/parent/ready", 2)).toBe(true);
      }
      // Removing the JSON child afterwards keeps the parent's updated SPA route.
      h.onNestedPath("/data.json");

      expect(h.entries.map((e) => e.path)).toEqual(["/", "/parent", "/parent/ready"]);
      expect(h.currentPath()).toBe("/parent/ready");
      expect(h.activeLoadId).toBe(2);
      expect(h.isHelperAlive()).toBe(true);
      expect(h.back()).toEqual({ action: "helper_back", path: "/parent", loadId: 2 });
      expect(h.onSpaEvent("pop", "/parent", 2)).toBe(false);
      // Forward again via pushState and verify Reload targets /parent/ready.
      expect(h.onSpaEvent("push", "/parent/ready", 2)).toBe(true);
      expect(h.reload()).toEqual({ action: "proxy", path: "/parent/ready" });
    }
  });
});

// Deterministic PRNG (Mulberry32) for reproducible property testing.
function makeRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("SiteHistory randomized model check (3000 seeded sequences)", () => {
  const PATHS = [
    "/",
    "/about",
    "/data.json",
    "/plain.txt",
    "/admin/login/?next=/admin/",
    "/hello%20world",
    "/pydoc.html",
    "/spa",
  ];
  const SPA_PATHS = ["/spa/a", "/spa/b", "/pydoc.html#S1", "/pydoc.html#S2"];

  test("matches reference browser history model under all event orderings", () => {
    const SEQUENCES = 3000;
    const STEPS_PER_SEQ = 25;

    for (let seed = 1; seed <= SEQUENCES; seed++) {
      const rand = makeRng(seed);
      const pick = <T>(arr: readonly T[]): T => arr[Math.floor(rand() * arr.length)]!;

      const hist = new SiteHistory();
      // Simple reference model: entries of { path, docId }, index, currentDocHasHelper.
      let modelEntries: Array<{ path: string; docId: number }> = [];
      let modelIndex = -1;
      let modelHelperAlive = false;
      let nextLoadId = 1;

      const deliverDoc = (
        reportedPath: string,
        hasHelper: boolean,
        earlySpa?: { kind: "push" | "replace" | "hash"; path: string },
      ) => {
        const loadId = nextLoadId++;
        const events: Array<() => void> = [() => hist.onDocLoad(reportedPath, loadId)];
        const old = modelEntries[modelIndex];
        if (old && modelHelperAlive) events.push(() => hist.onLeaving(old.docId));
        if (hasHelper) {
          events.push(() => hist.onHelperAlive(loadId));
          if (earlySpa) {
            events.push(() => hist.onSpaEvent(earlySpa.kind, earlySpa.path, loadId));
          }
        }
        // Randomly permute delivery order (except keep helperAlive/earlySpa valid).
        for (let i = events.length - 1; i > 0; i--) {
          const j = Math.floor(rand() * (i + 1));
          [events[i], events[j]] = [events[j]!, events[i]!];
        }
        for (const fn of events) fn();
        hist.onFrameLoad();
        return loadId;
      };

      // Initial open
      hist.open("/");
      const initHasHelper = rand() < 0.7;
      const initId = deliverDoc("/", initHasHelper);
      modelEntries = [{ path: "/", docId: initId }];
      modelIndex = 0;
      modelHelperAlive = initHasHelper;

      for (let step = 0; step < STEPS_PER_SEQ; step++) {
        const r = rand();

        if (r < 0.22) {
          // Link click to a document (may be same path, may be helper-less)
          const target = pick(PATHS);
          const hasHelper = !target.endsWith(".json") && !target.endsWith(".txt") && rand() < 0.8;
          const loadId = deliverDoc(target, hasHelper);
          if (modelEntries[modelIndex]!.path === target) {
            modelEntries[modelIndex] = { path: target, docId: loadId };
          } else {
            modelEntries = modelEntries.slice(0, modelIndex + 1);
            modelEntries.push({ path: target, docId: loadId });
            modelIndex = modelEntries.length - 1;
          }
          modelHelperAlive = hasHelper;
        } else if (r < 0.38) {
          // Typed path (may redirect or encode space -> %20)
          const typed = rand() < 0.25 ? "/hello world" : pick(PATHS);
          const redirects = rand() < 0.35;
          const finalPath = redirects
            ? pick(PATHS)
            : typed === "/hello world"
              ? "/hello%20world"
              : typed;
          const hasHelper = !finalPath.endsWith(".json") && !finalPath.endsWith(".txt") && rand() < 0.8;
          hist.navigateTyped(typed);
          if (modelEntries[modelIndex]!.path === typed) {
            // updates in place
          } else {
            modelEntries = modelEntries.slice(0, modelIndex + 1);
            modelEntries.push({ path: typed, docId: -1 });
            modelIndex = modelEntries.length - 1;
          }
          const loadId = deliverDoc(finalPath, hasHelper);
          modelEntries[modelIndex] = { path: finalPath, docId: loadId };
          modelHelperAlive = hasHelper;
        } else if (r < 0.50) {
          // Reload (may redirect)
          const cur = modelEntries[modelIndex]!.path;
          const base = cur.includes("#") ? cur.slice(0, cur.indexOf("#")) || "/" : cur;
          const redirects = rand() < 0.15;
          const reported = redirects ? pick(PATHS) : base;
          const hasHelper = !reported.endsWith(".json") && !reported.endsWith(".txt") && rand() < 0.8;
          hist.reload();
          const loadId = deliverDoc(reported, hasHelper);
          const expectedPath = cur.includes("#") && reported === base ? cur : reported;
          modelEntries[modelIndex] = { path: expectedPath, docId: loadId };
          modelHelperAlive = hasHelper;
        } else if (r < 0.68 && modelIndex > 0) {
          // Back
          const leaving = modelEntries[modelIndex]!;
          const target = modelEntries[modelIndex - 1]!;
          const sameDoc = leaving.docId === target.docId && modelHelperAlive;
          const act = hist.back();
          modelIndex -= 1;
          if (sameDoc) {
            expect(act.action).toBe("helper_back");
            // Browser fires popstate
            hist.onSpaEvent("pop", target.path, leaving.docId);
          } else {
            expect(act.action).toBe("proxy");
            const base = target.path.includes("#")
              ? target.path.slice(0, target.path.indexOf("#")) || "/"
              : target.path;
            const redirects = rand() < 0.2;
            const reported = redirects ? pick(PATHS) : base;
            const hasHelper = !reported.endsWith(".json") && !reported.endsWith(".txt") && rand() < 0.8;
            const loadId = deliverDoc(reported, hasHelper);
            const expectedPath = target.path.includes("#") && reported === base ? target.path : reported;
            modelEntries[modelIndex] = { path: expectedPath, docId: loadId };
            modelHelperAlive = hasHelper;
          }
        } else if (r < 0.82 && modelHelperAlive) {
          // SPA push / replace / hash
          const spaKind = rand() < 0.45 ? "push" : rand() < 0.75 ? "hash" : "replace";
          const target = pick(SPA_PATHS);
          const docId = modelEntries[modelIndex]!.docId;
          hist.onSpaEvent(spaKind, target, docId);
          if (spaKind === "replace") {
            modelEntries[modelIndex] = { path: target, docId };
          } else if (modelEntries[modelIndex]!.path !== target) {
            modelEntries = modelEntries.slice(0, modelIndex + 1);
            modelEntries.push({ path: target, docId });
            modelIndex = modelEntries.length - 1;
          }
        } else if (r < 0.92) {
          // Nested iframe load in either order (must leave model unchanged!)
          const nestedId = nextLoadId++;
          if (rand() < 0.5) {
            hist.onDocLoad("/nested-child", nestedId);
            hist.onNestedLoad(nestedId);
          } else {
            hist.onNestedLoad(nestedId);
            hist.onDocLoad("/nested-child", nestedId);
          }
        } else {
          // Stale late helper event from an older loadId (must be ignored!)
          const currentDocId = modelEntries[modelIndex]!.docId;
          if (currentDocId > 1) {
            const staleId = Math.max(1, Math.floor(rand() * (currentDocId - 1)) + 1);
            hist.onHelperAlive(staleId);
            hist.onSpaEvent("push", "/stale", staleId);
          }
        }

        // Assert exact equivalence with the reference model after every single step!
        expect(hist.index).toBe(modelIndex);
        expect(hist.canGoBack()).toBe(modelIndex > 0);
        expect(hist.entries.map((e) => e.path)).toEqual(modelEntries.map((e) => e.path));
        expect(hist.currentPath()).toBe(modelEntries[modelIndex]!.path);
      }

      // Final invariant: pressing Back repeatedly strictly reaches index 0 and disables Back (no loops!).
      let guard = hist.index + 2;
      while (hist.canGoBack()) {
        const prevIdx = hist.index;
        const act = hist.back();
        expect(hist.index).toBe(prevIdx - 1);
        if (act.action === "proxy") {
          const loadId = nextLoadId++;
          hist.onDocLoad("/login", loadId); // even if every Back redirects!
        }
        guard--;
        expect(guard).toBeGreaterThan(0);
      }
      expect(hist.index).toBe(0);
      expect(hist.canGoBack()).toBe(false);
    }
  });
});

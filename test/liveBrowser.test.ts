import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { FakeDocument, FakeElement } from "./fakeDom";
import { openSiteTab, parseAddressInput, type SiteBrowserBackend, type SiteInfo } from "../src/liveBrowser";

describe("liveBrowser address parsing", () => {
  test("parses localhost:PORT, relative paths, public URLs, and rejects dangerous schemes", () => {
    expect(parseAddressInput("localhost:5173")).toEqual({
      kind: "localhost_port",
      port: 5173,
      path: "/",
    });
    expect(parseAddressInput("http://127.0.0.1:8080/api/status")).toEqual({
      kind: "localhost_port",
      port: 8080,
      path: "/api/status",
    });
    expect(parseAddressInput("/products")).toEqual({
      kind: "relative",
      path: "/products",
    });
    expect(parseAddressInput("https://example.org/docs")).toEqual({
      kind: "public",
      url: "https://example.org/docs",
    });
    expect(parseAddressInput("example.org")).toEqual({
      kind: "public",
      url: "https://example.org",
    });
    expect(parseAddressInput("file:///etc/passwd").kind).toBe("invalid");
    expect(parseAddressInput("javascript:alert(1)").kind).toBe("invalid");
    expect(parseAddressInput("data:text/html,<h1>x</h1>").kind).toBe("invalid");
    expect(parseAddressInput("localhost:99999").kind).toBe("invalid");
    expect(parseAddressInput("http://localhost:0/").kind).toBe("invalid");
  });

  test("every name of the computer itself is the agent's computer, and no other host is", () => {
    const local = (address: string) => {
      const parsed = parseAddressInput(address);
      return parsed.kind === "localhost_port" ? [parsed.port, parsed.path] : parsed.kind;
    };
    expect(local("http://localhost/")).toEqual([80, "/"]);
    expect(local("https://localhost")).toEqual([443, "/"]);
    expect(local("http://0.0.0.0:5173/a?b=1#c")).toEqual([5173, "/a?b=1#c"]);
    expect(local("0.0.0.0:5173")).toEqual([5173, "/"]);
    expect(local("http://[::1]:8080")).toEqual([8080, "/"]);
    expect(local("http://[::]:8080/")).toEqual([8080, "/"]);
    expect(local("http://[::ffff:127.0.0.1]:8080/")).toEqual([8080, "/"]);
    expect(local("http://127.0.1.1:3000/")).toEqual([3000, "/"]);
    expect(local("http://LOCALHOST.:3000/")).toEqual([3000, "/"]);
    expect(local("localhost:3000?a=1")).toEqual([3000, "/?a=1"]);
    expect(local("127.0.0.1/a")).toEqual([80, "/a"]);
    // As a browser reads it: 127.0.0.1.
    expect(local("http://2130706433:3000/")).toEqual([3000, "/"]);
    for (const other of ["http://localhost.example.com/", "http://127.0.0.1.example.com/", "http://notlocalhost/", "http://10.0.0.1:80/", "https://localhost@example.com/"]) {
      expect([other, local(other)]).toEqual([other, "public"]);
    }
  });

  test("a named local site is refused with its port's main site, never opened as another site", () => {
    for (const address of ["http://shop.localhost:3000/a", "shop.localhost:3000", "http://SHOP.localhost.:3000/"]) {
      const parsed = parseAddressInput(address);
      expect([address, parsed.kind, "reason" in parsed && parsed.reason.includes("localhost:3000 opens the main site")]).toEqual([address, "invalid", true]);
    }
    expect(parseAddressInput("shop.localhost/a").kind).toBe("invalid");
    // Typed without http://, only a real website name is one.
    for (const other of ["3000", "10.0.0.1:80", "myserver:3000", "two words"]) {
      expect([other, parseAddressInput(other).kind]).toEqual([other, "invalid"]);
    }
  });

  test("hides phone-width toggle button when panel is already narrow (<= 430px) and shows it on desktop", () => {
    const doc = new FakeDocument();
    const G = globalThis as Record<string, unknown>;
    const saved = { document: G.document, window: G.window, ResizeObserver: G.ResizeObserver };
    const origCreate = doc.createElement.bind(doc);
    doc.createElement = (tag: string) => {
      const node = origCreate(tag);
      (node as unknown as { classList: Record<string, unknown> }).classList = {
        toggle: () => true,
        add: () => {},
        remove: () => {},
        contains: () => false,
      };
      return node;
    };
    (doc as unknown as { createElementNS: (ns: string, tag: string) => FakeElement }).createElementNS =
      (_ns: string, tag: string) => doc.createElement(tag);
    G.document = doc;
    G.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };

    const makeBackend = () => ({
      platform: () => "desktop" as const,
      listSites: async () => ({ sites: [] }),
      openPort: async () => {
        throw new Error("unused");
      },
      openTab: async () => {
        throw new Error("unused");
      },
      closeTab: async () => {},
      openPublicSite: async () => {},
      openExternalBrowser: () => {},
    });

    try {
      // Narrow / phone width (390px): no "width" button in controls or floating pill.
      G.window = Object.assign(doc.defaultView, { innerWidth: 390, innerHeight: 844 });
      const narrow = openSiteTab("pane-1", "host-1", undefined, { backend: makeBackend() });
      expect(narrow.controls().some((c) => c.id === "width")).toBe(false);
      const narrowEl = narrow.element as unknown as FakeElement;
      expect(
        narrowEl.all().some((n) => n.getAttribute("aria-label") === "Phone width"),
      ).toBe(false);
      narrow.dispose();

      // Desktop width (1024px): "width" button is shown.
      G.window = Object.assign(doc.defaultView, { innerWidth: 1024, innerHeight: 800 });
      const wide = openSiteTab("pane-1", "host-1", undefined, { backend: makeBackend() });
      expect(wide.controls().some((c) => c.id === "width")).toBe(true);
      const wideEl = wide.element as unknown as FakeElement;
      expect(
        wideEl.all().some((n) => n.getAttribute("aria-label") === "Phone width"),
      ).toBe(true);
      wide.dispose();
    } finally {
      G.document = saved.document;
      G.window = saved.window;
      G.ResizeObserver = saved.ResizeObserver;
    }
  });
});

describe("the browser tab in the web app", () => {
  const G = globalThis as { document?: unknown; window?: unknown; HTMLElement?: unknown };
  const saved = { document: G.document, window: G.window, HTMLElement: G.HTMLElement };
  let outside: string[] = [];
  let opened: number[] = [];

  beforeEach(() => {
    const doc = new FakeDocument();
    (doc as unknown as { createElementNS(_ns: string, tag: string): FakeElement }).createElementNS =
      (_ns: string, tag: string) => doc.createElement(tag);
    G.document = doc;
    G.window = doc.defaultView;
    G.HTMLElement = FakeElement;
    outside = [];
    opened = [];
  });

  afterEach(() => {
    G.document = saved.document;
    G.window = saved.window;
    G.HTMLElement = saved.HTMLElement;
  });

  const open = async (url: string) => {
    const viewer = openSiteTab("w1:p1", "h1", undefined, {
      backend: {
        platform: () => "web",
        listSites: async () => ({ sites: [] }),
        openPort: async (_pane: string, port: number) => { opened.push(port); throw new Error("not here"); },
        openTab: async () => { throw new Error("not here"); },
        closeTab: async () => {},
        openPublicSite: async () => {},
        openExternalBrowser: (address: string) => { outside.push(address); },
      },
      initialUrl: url,
      agentOpened: { agentName: "Shop helper", url },
    });
    await new Promise((r) => setTimeout(r, 0));
    const root = viewer.element as unknown as FakeElement;
    const button = (label: string) => root.all().find((n) => n.tagName === "button" && n.textContent === label);
    return { viewer, title: () => root.querySelector(".lb-status-title")?.textContent, button };
  };

  test("a site on the agent's computer says that it needs the app, and offers nothing that cannot work", async () => {
    const { viewer, title, button } = await open("http://localhost:5173/shop");
    expect(title()).toBe("Shop helper wants to show localhost:5173");
    expect(button("Open")).toBeUndefined();
    expect(viewer.controls()).toEqual([]);
    expect(opened).toEqual([]);
    viewer.dispose();
  });

  test("an address the server kept back is not called a site on the agent's computer", async () => {
    const { viewer, title } = await open("");
    const root = viewer.element as unknown as FakeElement;
    expect(title()).toBe("Shop helper wants to show a page");
    expect(root.querySelector(".lb-status-detail")?.textContent).not.toContain("computer");
    viewer.dispose();
  });

  test("a public page opens outside with one press", async () => {
    const { viewer, title, button } = await open("https://example.com/news");
    expect(title()).toBe("Shop helper wants to open example.com");
    expect(outside).toEqual([]);
    expect(button("Not now")).toBeUndefined();
    button("Open outside")!.onclick?.(undefined as never);
    expect(outside).toEqual(["https://example.com/news"]);
    viewer.dispose();
  });
});

describe("liveBrowser agent-requested URL consent (Finding #1)", () => {
  const G = globalThis as { document?: unknown; window?: unknown; HTMLElement?: unknown };
  const saved = { document: G.document, window: G.window, HTMLElement: G.HTMLElement };

  beforeEach(() => {
    const doc = new FakeDocument();
    (doc as unknown as { createElementNS(_ns: string, tag: string): FakeElement }).createElementNS =
      (_ns: string, tag: string) => doc.createElement(tag);
    G.document = doc;
    G.window = doc.defaultView;
    G.HTMLElement = FakeElement;
  });

  afterEach(() => {
    G.document = saved.document;
    G.window = saved.window;
    G.HTMLElement = saved.HTMLElement;
  });

  function flushMicrotasks(): Promise<void> {
    return new Promise((r) => setTimeout(r, 0));
  }

  test("unlisted localhost port from agent never auto-calls openPort; shows consent card and only opens once on click", async () => {
    const openPortCalls: number[] = [];
    const openTabCalls: string[] = [];
    let listChangedCb: (() => void) | null = null;
    const sites: SiteInfo[] = [];
    let finishOpen!: () => void;
    const opening = new Promise<void>(resolve => { finishOpen = resolve; });

    const backend: SiteBrowserBackend = {
      platform: () => "desktop",
      async listSites() {
        return { type: "sites", sites, revision: 1 };
      },
      async openPort(_paneId, port) {
        openPortCalls.push(port);
        await opening;
        const site: SiteInfo = {
          id: `site_${port}`,
          pane_id: "w1:p1",
          port,
          scheme: "http",
          host_label: `localhost:${port}`,
          pid: 123,
          process: "redis-server",
          started_unix_ms: Date.now(),
          source: "user_port",
        };
        return { type: "site_opened", site };
      },
      async openTab(_paneId, siteId) {
        openTabCalls.push(siteId);
        return {
          tabId: "t1",
          siteId,
          origin: "http://127.0.0.1:45123",
          startUrl: "http://127.0.0.1:45123/_herdrup_start?t=abc&next=/",
        };
      },
      async closeTab() {},
      async openPublicSite() {
        throw new Error("should not call openPublicSite");
      },
      openExternalBrowser() {
        throw new Error("should not call openExternalBrowser");
      },
      onSiteListChanged(_paneId, cb) {
        listChangedCb = cb;
        return () => { listChangedCb = null; };
      },
    };

    const viewer = openSiteTab("w1:p1", "h1", undefined, {
      backend,
      initialUrl: "http://localhost:6379/",
      agentOpened: { agentName: "Shop helper", url: "http://localhost:6379/" },
    });
    await flushMicrotasks();

    // Must NOT have auto-called openPort!
    expect(openPortCalls).toEqual([]);
    expect(openTabCalls).toEqual([]);

    const root = viewer.element as unknown as FakeElement;
    const title = root.querySelector(".lb-status-title")?.textContent ?? "";
    expect(title).toBe("Shop helper wants to open localhost:6379");

    const buttons = root.all().filter((n) => n.tagName === "button");
    const openBtn = buttons.find((b) => b.textContent === "Open");
    const notNowBtn = buttons.find((b) => b.textContent === "Not now");
    expect(openBtn).toBeDefined();
    expect(notNowBtn).toBeDefined();

    // Subsequent site.list_changed must NEVER auto-open or repeat the consent.
    listChangedCb?.();
    await flushMicrotasks();
    expect(openPortCalls).toEqual([]);

    // Clicking Open consents ONCE for this address.
    openBtn!.onclick?.(undefined as never);
    // Another running site appears before the approved port finishes opening.
    sites.push({
      id: "other", pane_id: "w1:p1", port: 3000, scheme: "http", host_label: "localhost:3000",
      started_unix_ms: 1000, source: "process_tree",
    });
    listChangedCb?.();
    await flushMicrotasks();
    finishOpen();
    await flushMicrotasks();
    expect(openPortCalls).toEqual([6379]);
    expect(openTabCalls).toEqual(["site_6379"]);

    // Another site.list_changed after opening must NOT call openPort again.
    listChangedCb?.();
    await flushMicrotasks();
    expect(openPortCalls).toEqual([6379]);

    viewer.dispose();
  });

  test("a site stopped for holding the app stays stopped through a site refresh, until the user asks", async () => {
    for (const how of ["Try again", "reload", "address"]) {
      let refresh = () => {};
      const asks: boolean[] = [];
      const site: SiteInfo = {
        id: "local", pane_id: "p1", port: 42751, scheme: "http", host_label: "localhost:42751",
        started_unix_ms: 1000, source: "process_tree",
      };
      const backend: SiteBrowserBackend = {
        platform: () => "desktop",
        async listSites() { return { type: "sites", sites: [site], revision: 1 }; },
        async openTab(_paneId, siteId, port, _origin, asked) {
          expect(port).toBe(42751);
          asks.push(asked);
          if (!asked) throw new Error("herdrup stopped responding while this was open, so it was stopped.");
          return {
            tabId: "tab", paneId: "p1", siteId, port: 45123, host: "127.0.0.1:45123",
            origin: "http://127.0.0.1:45123", startUrl: "http://127.0.0.1:45123/_herdrup_start?t=one&next=/",
          };
        },
        async openPublicSite() {},
        openExternalBrowser() {},
        async closeTab() {},
        async openPort() { return { type: "site_opened", site, revision: 1 }; },
        async navigateTab() { throw new Error("unexpected reload"); },
        onSiteListChanged(_, cb) { refresh = cb; return () => {}; },
      };
      const viewer = openSiteTab("p1", "h1", site.id, { backend });
      const root = viewer.element as unknown as FakeElement;
      try {
        await flushMicrotasks();
        refresh();
        await flushMicrotasks();
        expect(asks).toEqual([false, false]);
        expect(root.querySelector(".lb-iframe")).toBeNull();
        if (how === "Try again") {
          root.all().find((n) => n.tagName.toLowerCase() === "button" && n.textContent === how)!.click();
        } else if (how === "reload") {
          viewer.controls().find((c) => c.id === "reload")!.run();
        } else {
          root.querySelector(".lb-addr-input")!.value = "localhost:42751";
          root.querySelector(".lb-addr-form")!.dispatchEvent(new Event("submit"));
        }
        await flushMicrotasks();
        expect([how, asks]).toEqual([how, [false, false, true]]);
        expect(root.querySelector(".lb-iframe")).not.toBeNull();
      } finally {
        viewer.dispose();
      }
    }
  });

  test("desktop address replaces the local preview in the panel and stays there through a site refresh", async () => {
    const windows: string[] = [];
    const closed: string[] = [];
    let refresh = () => {};
    const site: SiteInfo = {
      id: "local", pane_id: "p1", port: 42751, scheme: "http", host_label: "localhost:42751",
      started_unix_ms: 1000, source: "process_tree",
    };
    const tab = (siteId: string, port: number) => ({
      tabId: `tab-${port}`, paneId: "p1", siteId, port, host: `127.0.0.1:${port}`,
      origin: `http://127.0.0.1:${port}`, startUrl: `http://127.0.0.1:${port}/_herdrup_start?t=one&next=/`,
    });
    const backend: SiteBrowserBackend = {
      platform: () => "desktop",
      async listSites() { return { type: "sites", sites: [site], revision: 1 }; },
      async openTab() { return tab(site.id, 45123); },
      async openPublicTab(_, origin) {
        if (failFirstOpen) {
          failFirstOpen = false;
          throw new Error("offline");
        }
        return tab(origin, 45124);
      },
      async openPublicSite(url) { windows.push(url); },
      openExternalBrowser(url) { windows.push(url); },
      async closeTab(id) { closed.push(id); },
      async openPort() { throw new Error("unexpected local port"); },
      async navigateTab() { throw new Error("unexpected reload"); },
      onSiteListChanged(_, cb) { refresh = cb; return () => {}; },
    };
    let failFirstOpen = true;
    const viewer = openSiteTab("p1", "h1", site.id, { backend });
    const root = viewer.element as unknown as FakeElement;
    const frame = () => root.querySelector(".lb-iframe") as unknown as { src: string; hidden: boolean };
    try {
      await flushMicrotasks();
      expect(new URL(frame().src).port).toBe("45123");
      const address = root.querySelector(".lb-addr-input")!;
      address.value = "https://example.org/docs?q=a%20b#part";
      root.querySelector(".lb-addr-form")!.dispatchEvent(new Event("submit"));
      await flushMicrotasks();
      expect(root.querySelector(".lb-status-title")?.textContent).toBe("Couldn't open site");
      viewer.controls().find(c => c.id === "reload")!.run();
      await flushMicrotasks();
      refresh();
      await flushMicrotasks();
      expect(windows).toEqual([]);
      expect(closed).toEqual(["tab-45123"]);
      expect(frame().hidden).toBe(false);
      expect(new URL(frame().src).port).toBe("45124");
      expect(new URL(frame().src).searchParams.get("next")).toBe("/docs?q=a%20b#part");
      expect(address.value).toBe("https://example.org/docs?q=a%20b#part");
      viewer.controls().find(c => c.id === "outside")!.run();
      expect(windows).toEqual([address.value]);
    } finally {
      viewer.dispose();
    }
    expect(closed).toEqual(["tab-45123", "tab-45124"]);
  });

  test("public URL from agent never auto-calls openPublicSite; shows consent card with Open and Not now", async () => {
    const publicCalls: string[] = [];
    const backend: SiteBrowserBackend = {
      platform: () => "desktop",
      async listSites() {
        return { type: "sites", sites: [], revision: 1 };
      },
      async openPort() {
        throw new Error("should not call openPort");
      },
      async openTab() {
        throw new Error("should not call openTab");
      },
      async closeTab() {},
      async openPublicTab(_, origin) {
        publicCalls.push(origin);
        throw new Error("no consent");
      },
      async openPublicSite(url) {
        publicCalls.push(url);
      },
      openExternalBrowser(url) {
        publicCalls.push("ext:" + url);
      },
    };

    const viewer = openSiteTab("w1:p1", "h1", undefined, {
      backend,
      initialUrl: "https://attacker.example/phish",
      agentOpened: { agentName: "Shop helper", url: "https://attacker.example/phish" },
    });
    await flushMicrotasks();

    expect(publicCalls).toEqual([]);
    const root = viewer.element as unknown as FakeElement;
    expect(root.querySelector(".lb-status-title")?.textContent).toBe(
      "Shop helper wants to open attacker.example",
    );
    const buttons = root.all().filter((n) => n.tagName === "button");
    const notNowBtn = buttons.find((b) => b.textContent === "Not now");
    expect(notNowBtn).toBeDefined();

    // Clicking Not now dismisses without opening, and the refused address goes.
    notNowBtn!.onclick?.(undefined as never);
    await flushMicrotasks();
    expect(publicCalls).toEqual([]);
    expect((root.querySelector(".lb-addr-input") as unknown as HTMLInputElement).value).toBe("");
    viewer.dispose();
  });

  test("an address that cannot open is answered with OK, so the page it hides comes back", async () => {
    const answers: boolean[] = [];
    const never = async () => { throw new Error("must not open"); };
    const viewer = openSiteTab("w1:p1", "h1", undefined, {
      backend: {
        platform: () => "desktop",
        listSites: async () => ({ type: "sites", sites: [], revision: 1 }),
        openPort: never,
        openTab: never,
        closeTab: async () => {},
        openPublicSite: never,
        openExternalBrowser: () => { throw new Error("must not open"); },
      },
      initialUrl: "file:///etc/passwd",
      agentOpened: { agentName: "Shop helper", url: "file:///etc/passwd" },
      onAgentAnswered: (open) => answers.push(open),
    });
    await flushMicrotasks();
    const root = viewer.element as unknown as FakeElement;
    expect(root.querySelector(".lb-status-title")?.textContent).toBe("Invalid address");
    expect(answers).toEqual([]);
    root.all().find((n) => n.tagName === "button" && n.textContent === "OK")!.onclick?.(undefined as never);
    expect(answers).toEqual([false]);
    viewer.dispose();
  });

  test("site already in the agent's own site list opens at once without calling openPort", async () => {
    const openPortCalls: number[] = [];
    const openTabCalls: string[] = [];
    const knownSite: SiteInfo = {
      id: "site_5173",
      pane_id: "w1:p1",
      port: 5173,
      scheme: "http",
      host_label: "localhost:5173",
      pid: 4242,
      process: "vite",
      started_unix_ms: Date.now(),
      source: "process_tree",
    };

    const backend: SiteBrowserBackend = {
      platform: () => "desktop",
      async listSites() {
        return { type: "sites", sites: [knownSite], revision: 1 };
      },
      async openPort(_paneId, port) {
        openPortCalls.push(port);
        throw new Error("should not call openPort for already-listed site");
      },
      async openTab(_paneId, siteId) {
        openTabCalls.push(siteId);
        return {
          tabId: "t1",
          siteId,
          origin: "http://127.0.0.1:45123",
          startUrl: "http://127.0.0.1:45123/_herdrup_start?t=abc&next=/",
        };
      },
      async closeTab() {},
      async openPublicSite() {},
      openExternalBrowser() {},
    };

    const viewer = openSiteTab("w1:p1", "h1", undefined, {
      backend,
      initialUrl: "http://localhost:5173/dashboard",
      agentOpened: { agentName: "Shop helper", url: "http://localhost:5173/dashboard" },
    });
    await flushMicrotasks();

    expect(openPortCalls).toEqual([]);
    expect(openTabCalls).toEqual(["site_5173"]);
    viewer.dispose();
  });
});

describe("liveBrowser in-site navigation, Reload, and Back (P2)", () => {
  const G = globalThis as { document?: unknown; window?: unknown; HTMLElement?: unknown };
  const saved = { document: G.document, window: G.window, HTMLElement: G.HTMLElement };

  beforeEach(() => {
    const doc = new FakeDocument();
    (doc as unknown as { createElementNS(_ns: string, tag: string): FakeElement }).createElementNS =
      (_ns: string, tag: string) => doc.createElement(tag);
    G.document = doc;
    G.window = doc.defaultView;
    G.HTMLElement = FakeElement;
  });

  afterEach(() => {
    G.document = saved.document;
    G.window = saved.window;
    G.HTMLElement = saved.HTMLElement;
  });

  function flushMicrotasks(): Promise<void> {
    return new Promise((r) => setTimeout(r, 0));
  }

  test("tracks document and SPA history, renews start URL on Reload/Back/goto without closing tab", async () => {
    const knownSite: SiteInfo = {
      id: "site_5173",
      pane_id: "w1:p1",
      port: 5173,
      scheme: "http",
      host_label: "localhost:5173",
      started_unix_ms: Date.now(),
      source: "process_tree",
    };

    const renewed: { tabId: string; path: string }[] = [];
    let closeCalls = 0;
    let openCalls = 0;
    let emitProxyNav: ((path: string, loadId: number) => void) | null = null;

    const backend: SiteBrowserBackend = {
      platform: () => "desktop",
      async listSites() {
        return { type: "sites", sites: [knownSite], revision: 1 };
      },
      async openPort() {
        throw new Error("unused");
      },
      async openTab(_paneId, siteId) {
        openCalls++;
        return {
          tabId: "t1",
          paneId: "w1:p1",
          siteId,
          host: "127.0.0.1:45123",
          port: 45123,
          origin: "http://127.0.0.1:45123",
          startUrl: "http://127.0.0.1:45123/_herdrup_start?t=abc&next=/",
        };
      },
      async navigateTab(tabId, path) {
        renewed.push({ tabId, path });
        return `http://127.0.0.1:45123/_herdrup_start?t=tok_${renewed.length}&next=${encodeURIComponent(path)}`;
      },
      async closeTab() {
        closeCalls++;
      },
      onTabNavigated(_tabId, cb) {
        emitProxyNav = cb;
        return () => {
          emitProxyNav = null;
        };
      },
      async openPublicSite() {},
      openExternalBrowser() {},
    };

    const viewer = openSiteTab("w1:p1", "h1", undefined, { backend });
    await flushMicrotasks();

    const root = viewer.element as unknown as FakeElement;
    const iframe = root.all().find((n) => n.tagName === "iframe") as unknown as FakeElement & {
      src: string;
      contentWindow: unknown;
      dispatchEvent(ev: Event): void;
    };
    expect(iframe).toBeDefined();

    // Back is disabled on the first page.
    expect(viewer.controls().find((c) => c.id === "back")!.disabled).toBe(true);

    const posted: { data: unknown; origin: string }[] = [];
    const fakeFrameWin = {
      postMessage(data: unknown, origin: string) {
        posted.push({ data, origin });
      },
      history: {
        back() {
          throw new Error("SecurityError: cross-origin history access denied");
        },
      },
    };
    iframe.contentWindow = fakeFrameWin;

    const win = G.window as { dispatchEvent(ev: Event): void };
    const fireMessage = (origin: string, source: unknown, data: unknown) => {
      win.dispatchEvent(Object.assign(new Event("message"), { origin, source, data }));
    };

    // Initial document load reported by proxy (loadId=1)
    emitProxyNav?.("/", 1);
    fireMessage("http://127.0.0.1:45123", fakeFrameWin, {
      type: "herdrup-nav-state",
      kind: "load",
      loadId: 1,
      path: "/",
      canGoBack: false,
    });

    // 1. Spoofed origin message must be ignored.
    fireMessage("https://evil.example", fakeFrameWin, {
      type: "herdrup-nav-state",
      kind: "push",
      loadId: 1,
      path: "/spoofed",
      canGoBack: true,
    });
    const addrInput = root.querySelector(".lb-addr-input") as unknown as { value: string };
    expect(addrInput.value).toBe("localhost:5173");

    // 2. Helper-less JSON page reached via link click (proxy reports nav, regardless of iframe load order).
    // The report comes with the headers; the old page stays, and stays in the bar, until the body comes.
    emitProxyNav?.("/api/items.json", 2);
    expect(addrInput.value).toBe("localhost:5173");
    fireMessage("http://127.0.0.1:45123", fakeFrameWin, { type: "herdrup-leaving", loadId: 1 });
    iframe.dispatchEvent(new Event("load"));
    expect(addrInput.value).toBe("localhost:5173/api/items.json");
    expect(viewer.controls().find((c) => c.id === "back")!.disabled).toBe(false);

    // 3. Reload on helper-less JSON page renews start URL on the SAME tab (zero closeTab, zero second openTab).
    viewer.controls().find((c) => c.id === "reload")!.run();
    await flushMicrotasks();
    emitProxyNav?.("/api/items.json", 3);
    expect(closeCalls).toBe(0);
    expect(openCalls).toBe(1);
    expect(renewed).toEqual([{ tabId: "t1", path: "/api/items.json" }]);
    expect(iframe.src).toContain("next=%2Fapi%2Fitems.json");

    // 4. Back from helper-less JSON page renews start URL for "/" and disables Back at index 0.
    viewer.controls().find((c) => c.id === "back")!.run();
    await flushMicrotasks();
    emitProxyNav?.("/", 4);
    expect(closeCalls).toBe(0);
    expect(openCalls).toBe(1);
    expect(renewed[1]).toEqual({ tabId: "t1", path: "/" });
    expect(addrInput.value).toBe("localhost:5173");
    expect(viewer.controls().find((c) => c.id === "back")!.disabled).toBe(true);

    // 5. SPA pushState uses helper history.back() on Back (same loadId=4).
    fireMessage("http://127.0.0.1:45123", fakeFrameWin, {
      type: "herdrup-nav-state",
      kind: "load",
      loadId: 4,
      path: "/",
      canGoBack: false,
    });
    fireMessage("http://127.0.0.1:45123", fakeFrameWin, {
      type: "herdrup-nav-state",
      kind: "push",
      loadId: 4,
      path: "/spa/step2",
      canGoBack: true,
    });
    expect(addrInput.value).toBe("localhost:5173/spa/step2");
    expect(viewer.controls().find((c) => c.id === "back")!.disabled).toBe(false);
    viewer.controls().find((c) => c.id === "back")!.run();
    expect(posted).toContainEqual({
      data: { type: "herdrup-nav-back" },
      origin: "http://127.0.0.1:45123",
    });
    expect(viewer.controls().find((c) => c.id === "back")!.disabled).toBe(true);
    expect(closeCalls).toBe(0);

    viewer.dispose();
    expect(closeCalls).toBe(1);
  });

  test("refreshes and opens newly started site when onSiteListChanged fires (P3)", async () => {
    let sites: SiteInfo[] = [];
    let onChanged: (() => void) | null = null;
    const opened: string[] = [];

    const backend: SiteBrowserBackend = {
      platform: () => "desktop",
      async listSites() {
        return { type: "sites", sites, revision: sites.length };
      },
      async openPort() {
        throw new Error("unused");
      },
      async openTab(_paneId, siteId) {
        opened.push(siteId);
        return {
          tabId: "t2",
          paneId: "w1:p1",
          siteId,
          host: "127.0.0.1:45124",
          port: 45124,
          origin: "http://127.0.0.1:45124",
          startUrl: "http://127.0.0.1:45124/_herdrup_start?t=xyz&next=/",
        };
      },
      async closeTab() {},
      async openPublicSite() {},
      openExternalBrowser() {},
      onSiteListChanged(_paneId, cb) {
        onChanged = cb;
        return () => {
          onChanged = null;
        };
      },
    };

    const viewer = openSiteTab("w1:p1", "h1", undefined, { backend });
    await flushMicrotasks();
    expect(opened).toEqual([]);

    // Dev server starts and herdr emits site.list_changed.
    sites = [
      {
        id: "site_3000",
        pane_id: "w1:p1",
        port: 3000,
        scheme: "http",
        host_label: "localhost:3000",
        started_unix_ms: Date.now(),
        source: "process_tree",
      },
    ];
    onChanged?.();
    await flushMicrotasks();
    expect(opened).toEqual(["site_3000"]);

    viewer.dispose();
    expect(onChanged).toBeNull();
  });

  test("when open site stops while another runs, keeps address, shows not running with Try again, never jumps", async () => {
    const django: SiteInfo = {
      id: "site_django",
      pane_id: "w1:p1",
      port: 5080,
      scheme: "http",
      host_label: "localhost:5080",
      started_unix_ms: Date.now(),
      source: "process_tree",
    };
    const flask: SiteInfo = {
      id: "site_flask",
      pane_id: "w1:p1",
      port: 5081,
      scheme: "http",
      host_label: "localhost:5081",
      started_unix_ms: Date.now(),
      source: "process_tree",
    };
    let sites: SiteInfo[] = [django, flask];
    let onChanged: (() => void) | null = null;
    const opened: string[] = [];
    const renewed: { tabId: string; path: string }[] = [];
    let closed = 0;

    const backend: SiteBrowserBackend = {
      platform: () => "desktop",
      async listSites() {
        return { type: "sites", sites, revision: 1 };
      },
      async openPort() {
        throw new Error("unused");
      },
      async openTab(_paneId, siteId) {
        opened.push(siteId);
        return {
          tabId: `tab_${opened.length}`,
          paneId: "w1:p1",
          siteId,
          host: "127.0.0.1:45125",
          port: 45125,
          origin: "http://127.0.0.1:45125",
          startUrl: "http://127.0.0.1:45125/_herdrup_start?t=t1&next=/",
        };
      },
      async navigateTab(tabId, path) {
        renewed.push({ tabId, path });
        return `http://127.0.0.1:45125/_herdrup_start?t=r${renewed.length}&next=${encodeURIComponent(path)}`;
      },
      async closeTab() {
        closed++;
      },
      async openPublicSite() {},
      openExternalBrowser() {},
      onSiteListChanged(_paneId, cb) {
        onChanged = cb;
        return () => {
          onChanged = null;
        };
      },
    };

    const viewer = openSiteTab("w1:p1", "h1", "site_flask", { backend });
    await flushMicrotasks();
    expect(opened).toEqual(["site_flask"]);

    const root = viewer.element as unknown as FakeElement;
    const addrInput = root.querySelector(".lb-addr-input") as unknown as { value: string };
    const addrForm = root.querySelector(".lb-addr-form") as unknown as FakeElement;
    const iframe = root.all().find((n) => n.tagName === "iframe") as unknown as FakeElement & { hidden: boolean };

    // Type /about on Flask (also tests Back after typed path!).
    addrInput.value = "/about";
    addrForm.dispatchEvent(new Event("submit"));
    await flushMicrotasks();
    expect(addrInput.value).toBe("localhost:5081/about");
    expect(renewed).toEqual([{ tabId: "tab_1", path: "/about" }]);

    // Flask stops while Django is still running.
    sites = [django];
    onChanged?.();
    await flushMicrotasks();

    // Must NOT jump to Django, must keep Flask's address, must hide old iframe, must show "not running" + Try again.
    expect(opened).toEqual(["site_flask"]);
    expect(closed).toBe(0);
    expect(addrInput.value).toBe("localhost:5081/about");
    expect(iframe.hidden).toBe(true);
    const statusTitle = root.querySelector(".lb-status-title")?.textContent;
    expect(statusTitle).toContain("localhost:5081 is not running");
    const tryAgainBtn = root.all().find((n) => n.tagName === "button" && n.textContent === "Try again")!;
    expect(tryAgainBtn).toBeDefined();

    // Flask starts again with the same site id: Try again reuses TabProxy (cookies kept) and restores /about.
    sites = [django, flask];
    tryAgainBtn.click();
    await flushMicrotasks();
    expect(opened).toEqual(["site_flask"]);
    expect(closed).toBe(0);
    expect(iframe.hidden).toBe(false);
    expect(renewed[renewed.length - 1]).toEqual({ tabId: "tab_1", path: "/about" });

    // Back after typed path /about returns to /!
    viewer.controls().find((c) => c.id === "back")!.run();
    await flushMicrotasks();
    expect(addrInput.value).toBe("localhost:5081");
    expect(renewed[renewed.length - 1]).toEqual({ tabId: "tab_1", path: "/" });

    viewer.dispose();
  });

  test("submitting a redirect blurs the address field and updates it, while keeping unsent edits", async () => {
    const site: SiteInfo = {
      id: "site_5173",
      pane_id: "w1:p1",
      port: 5173,
      scheme: "http",
      host_label: "localhost:5173",
      started_unix_ms: Date.now(),
      source: "process_tree",
    };
    let emitProxyNav: ((path: string, loadId: number) => void) | null = null;
    const backend: SiteBrowserBackend = {
      platform: () => "desktop",
      async listSites() {
        return { type: "sites", sites: [site], revision: 1 };
      },
      async openPort() {
        throw new Error("unused");
      },
      async openTab(_paneId, siteId) {
        return {
          tabId: "t1",
          paneId: "w1:p1",
          siteId,
          host: "127.0.0.1:45126",
          port: 45126,
          origin: "http://127.0.0.1:45126",
          startUrl: "http://127.0.0.1:45126/_herdrup_start?t=a&next=/",
        };
      },
      async navigateTab(_tabId, path) {
        return `http://127.0.0.1:45126/_herdrup_start?t=b&next=${encodeURIComponent(path)}`;
      },
      async closeTab() {},
      async openPublicSite() {},
      openExternalBrowser() {},
      onTabNavigated(_tabId, cb) {
        emitProxyNav = cb;
        return () => { emitProxyNav = null; };
      },
    };

    const viewer = openSiteTab("w1:p1", "h1", "site_5173", { backend });
    const doc = G.document as FakeDocument;
    const root = viewer.element as unknown as FakeElement;
    doc.body.append(root);
    await flushMicrotasks();
    emitProxyNav?.("/", 1);

    const addrInput = root.querySelector(".lb-addr-input") as unknown as FakeElement & { value: string };
    const addrForm = root.querySelector(".lb-addr-form") as unknown as FakeElement;

    // Focus input and submit a path that redirects to /redirect-final.
    addrInput.focus();
    expect(doc.activeElement).toBe(addrInput);
    addrInput.value = "/typed-redirect";
    addrForm.dispatchEvent(new Event("submit"));
    expect(doc.activeElement).not.toBe(addrInput);
    await flushMicrotasks();
    emitProxyNav?.("/redirect-final", 2);
    expect(addrInput.value).toBe("localhost:5173/redirect-final");

    // An ordinary unsent edit while focused must NOT be overwritten by background navigation.
    addrInput.focus();
    addrInput.value = "/unsent-draft";
    addrInput.dispatchEvent(new Event("input"));
    emitProxyNav?.("/background-nav", 3);
    expect(addrInput.value).toBe("/unsent-draft");

    viewer.dispose();
  });

  function controlledSite() {
    const site: SiteInfo = {
      id: "site_5173", pane_id: "w1:p1", port: 5173, scheme: "http",
      host_label: "localhost:5173", started_unix_ms: 1, source: "process_tree",
    };
    let refresh!: () => void;
    const opened: string[] = [];
    const closed: string[] = [];
    type SiteList = Awaited<ReturnType<SiteBrowserBackend["listSites"]>>;
    const lists: PromiseWithResolvers<SiteList>[] = [];
    const opening = Promise.withResolvers<void>();
    const backend: SiteBrowserBackend = {
      platform: () => "desktop",
      listSites() {
        const list = Promise.withResolvers<SiteList>();
        lists.push(list);
        return list.promise;
      },
      async openPort() { throw new Error("unused"); },
      async openTab(paneId, siteId) {
        const tabId = `tab_${opened.length + 1}`;
        opened.push(tabId);
        await opening.promise;
        return {
          tabId, paneId, siteId, host: "127.0.0.1:45127", port: 45127,
          origin: "http://127.0.0.1:45127",
          startUrl: "http://127.0.0.1:45127/_herdrup_start?t=a&next=/",
        };
      },
      async closeTab(tabId) { closed.push(tabId); },
      async openPublicSite() {},
      openExternalBrowser() {},
      onSiteListChanged(_paneId, cb) { refresh = cb; return () => {}; },
    };
    const viewer = openSiteTab("w1:p1", "h1", undefined, { backend });
    const root = viewer.element as unknown as FakeElement;
    const status = root.querySelector(".lb-status-card") as FakeElement;
    const respond = async (index: number, running: boolean) => {
      lists[index]!.resolve({ type: "sites", sites: running ? [site] : [], revision: index + 1 });
      await flushMicrotasks();
    };
    const finish = async () => {
      opening.resolve();
      await flushMicrotasks();
    };
    return { viewer, root, status, opened, closed, lists, respond, finish, refresh: () => refresh() };
  }

  test("out-of-order initial list response cannot undo a newer acknowledgement refresh", async () => {
    const c = controlledSite();
    c.refresh();
    await c.respond(1, true);
    await c.finish();
    expect(c.status.hidden).toBe(true);
    await c.respond(0, false);
    expect(c.status.hidden).toBe(true);
    c.refresh();
    c.refresh();
    await c.respond(3, true);
    c.lists[2]!.reject(new Error("stale timeout"));
    await flushMicrotasks();
    expect(c.status.hidden).toBe(true);
    expect(c.opened).toEqual(["tab_1"]);
    c.viewer.dispose();
    expect(c.closed).toEqual(c.opened);
  });

  test("site-list refresh during in-flight openTab shares the open and never leaks a proxy", async () => {
    const c = controlledSite();
    await c.respond(0, true);
    c.refresh();
    await c.respond(1, true);
    expect(c.opened).toEqual(["tab_1"]);
    await c.finish();
    expect(c.status.hidden).toBe(true);
    c.viewer.dispose();
    expect(c.closed).toEqual(c.opened);
  });

  test("site disappearing and reappearing while openTab is in flight does not open a duplicate proxy", async () => {
    const c = controlledSite();
    await c.respond(0, true);
    c.refresh();
    await c.respond(1, false);
    expect(c.root.querySelector(".lb-status-title")?.textContent).toContain("not running");
    c.refresh();
    await c.respond(2, true);
    expect(c.opened).toEqual(["tab_1"]);
    c.refresh();
    await c.respond(3, false);
    c.root.all().find(n => n.tagName === "button" && n.textContent === "Try again")!.click();
    await c.respond(4, true);
    await c.finish();
    expect(c.status.hidden).toBe(true);
    expect(c.opened).toEqual(["tab_1"]);
    c.viewer.dispose();
    expect(c.closed).toEqual(c.opened);
  });

  test("a late open cannot bring a stopped site back", async () => {
    const c = controlledSite();
    await c.respond(0, true);
    c.refresh();
    await c.respond(1, false);
    await c.finish();
    expect(c.status.hidden).toBe(false);
    expect(c.root.querySelector(".lb-status-title")?.textContent).toContain("not running");
    expect(c.closed).toEqual(["tab_1"]);
    c.viewer.dispose();
  });
});

describe("liveBrowser native macOS inset browser", () => {
  const G = globalThis as { document?: unknown; window?: unknown; HTMLElement?: unknown; ResizeObserver?: unknown };
  const saved = {
    document: G.document,
    window: G.window,
    HTMLElement: G.HTMLElement,
    ResizeObserver: G.ResizeObserver,
  };

  function setupDom() {
    const doc = new FakeDocument();
    const origCreate = doc.createElement.bind(doc);
    doc.createElement = (tag: string) => {
      const node = origCreate(tag);
      const classes = new Set<string>();
      (node as unknown as { classList: Record<string, unknown> }).classList = {
        toggle: (cls: string, force?: boolean) => {
          const on = force === undefined ? !classes.has(cls) : force;
          if (on) classes.add(cls);
          else classes.delete(cls);
          return on;
        },
        add: (...cls: string[]) => cls.forEach((c) => classes.add(c)),
        remove: (...cls: string[]) => cls.forEach((c) => classes.delete(c)),
        contains: (cls: string) => classes.has(cls),
      };
      (node as unknown as { getBoundingClientRect: () => { left: number; top: number; width: number; height: number; right: number; bottom: number } }).getBoundingClientRect =
        () => ({ left: 420, top: 72, width: 520, height: 620, right: 940, bottom: 692 });
      return node;
    };
    (doc as unknown as { createElementNS(_ns: string, tag: string): FakeElement }).createElementNS =
      (_ns: string, tag: string) => doc.createElement(tag);
    G.document = doc;
    G.window = Object.assign(doc.defaultView, { innerWidth: 1024, innerHeight: 800, devicePixelRatio: 2 });
    G.HTMLElement = FakeElement;
    G.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
    return doc;
  }

  afterEach(() => {
    G.document = saved.document;
    G.window = saved.window;
    G.HTMLElement = saved.HTMLElement;
    G.ResizeObserver = saved.ResizeObserver;
  });

  function flushMicrotasks(): Promise<void> {
    return new Promise((r) => setTimeout(r, 0));
  }

  test("opens public sites in native inset view, tracks cross-origin redirects, back/forward, resize, and cleans up on local switch and dispose", async () => {
    const doc = setupDom();
    const openedNative: Array<{ url: string; rect: { x: number; y: number; width: number; height: number; visible: boolean } }> = [];
    const rects: Array<{ x: number; y: number; width: number; height: number; visible: boolean }> = [];
    const openedPublicTabs: string[] = [];
    const openedExternalWindows: string[] = [];
    const closedNative: string[] = [];
    const navigations: string[] = [];
    const openedLocalTabs: string[] = [];
    let backs = 0;
    let forwards = 0;
    let reloads = 0;
    let emitState: ((st: { tabId: string; url: string; title?: string; canGoBack: boolean; canGoForward: boolean; loading: boolean; error?: string }) => void) | null = null;
    const siteChanges: Array<string | null> = [];

    const localSite: SiteInfo = {
      id: "site_5173",
      pane_id: "w1:p1",
      port: 5173,
      scheme: "http",
      host_label: "localhost:5173",
      started_unix_ms: 1,
      source: "process_tree",
    };

    const backend: SiteBrowserBackend = {
      platform: () => "desktop",
      async listSites() {
        return { type: "sites", sites: [localSite], revision: 1 };
      },
      async openPort() {
        throw new Error("unused");
      },
      async openTab(_paneId, siteId) {
        openedLocalTabs.push(siteId);
        return {
          tabId: "local_1",
          paneId: "w1:p1",
          siteId,
          origin: "http://127.0.0.1:45123",
          startUrl: "http://127.0.0.1:45123/_herdrup_start?t=abc&next=/",
          host: "127.0.0.1",
          port: 45123,
        };
      },
      async navigateTab(_tabId, path) {
        return `http://127.0.0.1:45123/_herdrup_start?t=def&next=${encodeURIComponent(path)}`;
      },
      async closeTab() {},
      async openPublicTab(_paneId, origin) {
        openedPublicTabs.push(origin);
        throw new Error("should not use loopback proxy when native inset is supported");
      },
      async nativeBrowserSupported() {
        return true;
      },
      async openNativeTab(_paneId, url, rect) {
        openedNative.push({ url, rect });
        return { tabId: "nb_1", url };
      },
      async navigateNativeTab(_id, url) { navigations.push(url); },
      async setNativeTabRect(_tabId, rect) {
        rects.push(rect);
      },
      async backNativeTab() {
        backs++;
      },
      async forwardNativeTab() {
        forwards++;
      },
      async reloadNativeTab() {
        reloads++;
      },
      async closeNativeTab(tabId) {
        closedNative.push(tabId);
      },
      onNativeTabState(_tabId, cb) {
        emitState = cb;
        return () => {
          emitState = null;
        };
      },
      async openPublicSite(url) {
        openedExternalWindows.push(url);
      },
      openExternalBrowser() {},
    };

    const viewer = openSiteTab("w1:p1", "h1", undefined, {
      backend,
      initialUrl: "https://example.test",
      onSiteChanged: (host) => siteChanges.push(host),
    });
    doc.body.append(viewer.element as unknown as FakeElement);
    await flushMicrotasks();

    // Opened native child WebView, NOT loopback public proxy and NOT a separate window.
    expect(openedNative.length).toBe(1);
    expect(openedNative[0]!.url).toBe("https://example.test/");
    expect(openedNative[0]!.rect.visible).toBe(true);
    expect(openedPublicTabs).toEqual([]);
    expect(openedExternalWindows).toEqual([]);
    const root = viewer.element as unknown as FakeElement;
    expect(root.querySelector("iframe")).toBeNull();
    expect((root as unknown as { classList: { contains(c: string): boolean } }).classList.contains("lb-native-inset")).toBe(true);
    expect(root.querySelector(".lb-loading")!.hidden).toBe(false);

    // Cross-origin redirect + SPA navigation updates real URL, host title, and Back/Forward controls.
    emitState!({
      tabId: "nb_1",
      url: "https://www.example.test/watch?v=42",
      title: "Example Video",
      canGoBack: true,
      canGoForward: true,
      loading: false,
    });
    const addr = root.querySelector(".lb-addr-input") as FakeElement;
    expect(addr.value).toBe("https://www.example.test/watch?v=42");
    expect(root.querySelector(".lb-loading")!.hidden).toBe(true);
    expect(siteChanges[siteChanges.length - 1]).toBe("www.example.test");

    const ctrls = viewer.controls();
    const backCtrl = ctrls.find((c) => c.id === "back")!;
    const fwdCtrl = ctrls.find((c) => c.id === "forward")!;
    const reloadCtrl = ctrls.find((c) => c.id === "reload")!;
    const outsideCtrl = ctrls.find((c) => c.id === "outside")!;
    expect(backCtrl.disabled).toBe(false);
    expect(fwdCtrl.disabled).toBe(false);
    expect(fwdCtrl.icon).toBe("chevron.right");

    backCtrl.run();
    fwdCtrl.run();
    reloadCtrl.run();
    outsideCtrl.run();
    expect(backs).toBe(1);
    expect(forwards).toBe(1);
    expect(reloads).toBe(1);
    expect(openedExternalWindows).toEqual(["https://www.example.test/watch?v=42"]);

    emitState!({ tabId: "nb_1", url: "https://other.test/docs/start", loading: false,
      canGoBack: true, canGoForward: false, error: "Offline" });
    reloadCtrl.run();
    await flushMicrotasks();
    expect(navigations).toEqual(["https://other.test/docs/start"]);

    // Switching back to a local site closes the native tab and opens the local loopback proxy iframe.
    const select = root.querySelector(".lb-site-select") as FakeElement;
    select.value = "site_5173";
    select.dispatchEvent(new Event("change"));
    await flushMicrotasks();
    expect(closedNative).toEqual(["nb_1"]);
    expect(openedLocalTabs).toEqual(["site_5173"]);
    expect(root.querySelector("iframe")).not.toBeNull();

    viewer.dispose();
  });

  test("falls back to loopback public tab on desktop OSes without native inset support", async () => {
    setupDom();
    const openedPublicTabs: string[] = [];
    const backend: SiteBrowserBackend = {
      platform: () => "desktop",
      async listSites() {
        return { type: "sites", sites: [], revision: 1 };
      },
      async openPort() {
        throw new Error("unused");
      },
      async openTab() {
        throw new Error("unused");
      },
      async navigateTab(_id, path) {
        return `http://127.0.0.1:45123/_herdrup_start?t=x&next=${encodeURIComponent(path)}`;
      },
      async closeTab() {},
      async nativeBrowserSupported() {
        return false;
      },
      async openPublicTab(_paneId, origin) {
        openedPublicTabs.push(origin);
        return {
          tabId: "pub_1",
          paneId: "w1:p1",
          siteId: "",
          origin: "http://127.0.0.1:45124",
          startUrl: "http://127.0.0.1:45124/_herdrup_start?t=p&next=/",
          host: "127.0.0.1",
          port: 45124,
        };
      },
      async openPublicSite() {},
      openExternalBrowser() {},
    };

    const viewer = openSiteTab("w1:p1", "h1", undefined, {
      backend,
      initialUrl: "https://example.test/docs",
    });
    await flushMicrotasks();
    expect(openedPublicTabs).toEqual(["https://example.test"]);
    viewer.dispose();
  });
});

import { describe, expect, test } from "bun:test";
import { openSiteTab, parseAddressInput } from "../src/liveBrowser";
import { FakeDocument, FakeElement } from "./fakeDom";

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
      platform: () => "web" as const,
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

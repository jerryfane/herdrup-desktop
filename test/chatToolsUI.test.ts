import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { FakeDocument, FakeElement } from "./fakeDom";
import { Desk, events } from "../src/mygo";
import { fileTabId } from "../src/chatToolsModel";
import type { ViewerControl } from "../src/chatFiles";

const G = globalThis as {
 document?: unknown;
 window?: unknown;
 HTMLElement?: unknown;
 HTMLInputElement?: unknown;
 HTMLButtonElement?: unknown;
 Node?: unknown;
 IntersectionObserver?: unknown;
 ResizeObserver?: unknown;
 getComputedStyle?: unknown;
};

const saved = {
 document: G.document,
 window: G.window,
 HTMLElement: G.HTMLElement,
 HTMLInputElement: G.HTMLInputElement,
 HTMLButtonElement: G.HTMLButtonElement,
 Node: G.Node,
 IntersectionObserver: G.IntersectionObserver,
 ResizeObserver: G.ResizeObserver,
 getComputedStyle: G.getComputedStyle,
};

function findAll(root: unknown, selector: string): FakeElement[] {
 return (root as FakeElement).all().filter(n => n !== root && n.matches(selector));
}

let doc: FakeDocument;
const origCancelPreview = Desk.cancelChatFilePreview;
const origReleaseMedia = Desk.releaseChatMedia;
const origProgressOn = events.chatFileProgress.on;
let cancelCalls: Array<[string, string]> = [];
let releaseCalls: string[][] = [];

beforeEach(() => {
 doc = new FakeDocument();
 (doc as unknown as { createDocumentFragment(): FakeElement }).createDocumentFragment = () => new FakeElement("#fragment", doc);
 G.document = doc;
 G.window = doc.defaultView;
 G.HTMLElement = FakeElement;
 G.HTMLInputElement = FakeElement;
 G.HTMLButtonElement = FakeElement;
 G.Node = FakeElement;
 G.IntersectionObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
 };
 G.ResizeObserver = class {
  observe() {}
  disconnect() {}
 };
 G.getComputedStyle = () => ({ getPropertyValue: () => "" });
 cancelCalls = [];
 releaseCalls = [];
 Desk.cancelChatFilePreview = async (token: string, key: string) => {
  cancelCalls.push([token, key]);
 };
 Desk.releaseChatMedia = async (urls: string[]) => {
  releaseCalls.push(urls);
 };
 events.chatFileProgress.on = () => () => {};
});

afterEach(() => {
 // A toast left up would time out under the next file's document.
 for (const n of doc.body.all()) if (n.getAttribute("aria-label") === "Dismiss") n.click();
 Object.assign(G, saved);
 Desk.cancelChatFilePreview = origCancelPreview;
 Desk.releaseChatMedia = origReleaseMedia;
 events.chatFileProgress.on = origProgressOn;
});

test("ChatTools uses a single top tab row with floating controls and no second row or bottom size bar", async () => {
 const { ChatTools } = await import("../src/chatTools");
 const root = document.createElement("div");
 (root.style as unknown as { removeProperty(): void }).removeProperty = () => {};
 const termEl = document.createElement("div");
 const filesByPath: Record<string, { name: string; mime: string; size: number; dataBase64: string }> = {
  "/work/app.ts": { name: "app.ts", mime: "text/plain", size: 22, dataBase64: btoa("const x = 1;\nexport { x };") },
  "/work/pic.png": { name: "pic.png", mime: "image/png", size: 68, dataBase64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=" },
 };
 const readPaths: string[] = [];
 const tools = new ChatTools({
  changed() {},
  read: async path => { readPaths.push(path); return filesByPath[path]!; },
  jump() {},
  latest() {},
  reuse() {},
  earlier: async () => false,
  terminalView: { element: termEl, selectTerminal: async () => {} } as never,
 }, { token: "t1" } as never, root);
 doc.body.append(tools.element as unknown as FakeElement);

 await tools.read("/work/app.ts");
 const previewPane = findAll(tools.element, "section[aria-label=\"Preview\"]")[0]!;
 expect(previewPane.querySelector(".tool-strip")).toBeNull();
 expect(previewPane.querySelector(".tool-doctab")).toBeNull();
 expect(previewPane.querySelector(".tool-footer")).toBeNull();

 const headerTabs = () => findAll(tools.element, ".panel-tab-btn");
 expect(headerTabs().length).toBe(1);
 expect(headerTabs()[0]?.querySelector(".panel-tab-label")?.textContent).toBe("app.ts");
 expect(headerTabs()[0]?.getAttribute("aria-selected")).toBe("true");

 // Reload lives in the floating controls capsule at the bottom.
 const floatBar = findAll(tools.element, ".panel-float-controls")[0]!;
 expect(floatBar.hidden).toBe(false);
 const reloadBtn = findAll(floatBar, "button[aria-label=\"Reload from machine\"]")[0];
 expect(reloadBtn).toBeDefined();
 reloadBtn!.click();
 await Bun.sleep(1);
 expect(readPaths).toEqual(["/work/app.ts", "/work/app.ts"]);

 await tools.read("/work/pic.png");
 const tabs = headerTabs();
 expect(tabs.length).toBe(2);
 expect(tabs[0]?.querySelector(".panel-tab-label")?.textContent).toBe("app.ts");
 expect(tabs[0]?.getAttribute("aria-selected")).toBe("false");
 expect(tabs[1]?.querySelector(".panel-tab-label")?.textContent).toBe("pic.png");
 expect(tabs[1]?.getAttribute("aria-selected")).toBe("true");

 // Clicking the first tab switches back to app.ts.
 tabs[0]!.click();
 expect(tools.currentPreviewPath).toBe("/work/app.ts");
 expect(headerTabs()[0]?.getAttribute("aria-selected")).toBe("true");

 tools.dispose();
});

test("ChatTools start page fills from loaded reply messages, opens ChatFile via seam, and updates floating controls", async () => {
 const { ChatTools } = await import("../src/chatTools");
 const root = document.createElement("div");
 (root.style as unknown as { removeProperty(): void }).removeProperty = () => {};
 const termEl = document.createElement("div");
 let page = 1;
 let notifyControls: (() => void) | null = null;
 let disposed = false;

 const tools = new ChatTools({
  changed() {},
  openViewer: file => {
   const el = document.createElement("div");
   el.textContent = `Viewer for ${file.title}`;
   return {
    element: el,
    controls: () => [
     { id: "prev", label: "Previous page", icon: "back", disabled: page <= 1, run: () => { page--; notifyControls?.(); } },
     { id: "page", label: "Page", icon: "", value: `${page} of 2`, run: () => {} },
     { id: "next", label: "Next page", icon: "next", disabled: page >= 2, run: () => { page++; notifyControls?.(); } },
    ],
    onControlsChanged: cb => { notifyControls = cb; },
    dispose: () => { disposed = true; },
   };
  },
  read: async () => { throw new Error("unused"); },
  jump() {},
  latest() {},
  reuse() {},
  earlier: async () => false,
  terminalView: { element: termEl, selectTerminal: async () => {} } as never,
 }, { token: "t1", paneID: "p1" } as never, root);
 doc.body.append(tools.element as unknown as FakeElement);

 const now = Date.now();
 tools.update([
  { kind: "user", id: "u1", ts_ms: now - 5000, text: "Check /secret/user-upload.pdf please" },
  { kind: "thinking", id: "th1", ts_ms: now - 4000, text: "Maybe look at /tmp/internal.csv" },
  { kind: "step", id: "s1", ts_ms: now - 3000, tool: "read", detail: "/var/log/tool.txt" },
  { kind: "reply", id: "r1", ts_ms: now - 1000, text: "Here is [Shop report](/shop/report.pdf) and /shop/orders.csv." },
 ], false);

 tools.toggle();
 expect(tools.element.hidden).toBe(false);
 expect(findAll(tools.element, ".panel-start-title")[0]?.textContent).toBe("Made in this chat");

 // Only reply files appear; user, thinking, and tool output are excluded.
 const cards = findAll(tools.element, ".panel-file-card");
 expect(cards.map(c => c.querySelector(".panel-file-title")?.textContent)).toEqual(["Orders", "Shop report"]);

 // "Open something else" has Files, Your messages, Terminal (Browser hidden until step 4).
 const otherLabels = findAll(tools.element, ".panel-other-label").map(r => r.textContent);
 expect(otherLabels).toEqual(["Files", "Your messages", "Terminal"]);

 // Clicking a card opens it in the single tab row via openViewer with floating controls and Share.
 cards[1]!.click();
 expect(findAll(tools.element, ".panel-tab-label").map(t => t.textContent)).toEqual(["Shop report"]);
 expect(findAll(tools.element, ".panel-float-value")[0]?.textContent).toBe("1 of 2");

 // Floating next-page control updates the readout via onControlsChanged.
 findAll(tools.element, ".panel-float-btn[data-control-id=\"next\"]")[0]!.click();
 expect(findAll(tools.element, ".panel-float-value")[0]?.textContent).toBe("2 of 2");

 // Full size stays in the top bar beside Share.
 const expandBtn = findAll(tools.element, "button[aria-label=\"Full size\"]")[0]!;
 expandBtn.click();
 expect(tools.isExpanded).toBe(true);
 expect(findAll(tools.element, "button[aria-label=\"Exit full size\"]")[0]?.getAttribute("aria-pressed")).toBe("true");

 // Closing the last tab disposes the viewer and returns to the Start page.
 findAll(tools.element, ".panel-tab-close")[0]!.click();
 expect(disposed).toBe(true);
 expect(tools.activeTabId).toBe("start");
 expect(findAll(tools.element, ".panel-start-title")[0]?.textContent).toBe("Made in this chat");

 // Android sheet mode toggles half/full detents cleanly.
 tools.setSheetMode(true, "half");
 expect(tools.element.dataset.sheet).toBe("true");
 expect(tools.element.dataset.sheetDetent).toBe("half");
 tools.setExpanded(true);
 expect(tools.element.dataset.sheetDetent).toBe("full");

 tools.dispose();
});

test("ChatTools falls back to loaded messages without agent_files capability and refreshes on event when capable", async () => {
 const { ChatTools } = await import("../src/chatTools");
 const root = doc.createElement("div");
 (root.style as unknown as { removeProperty(): void }).removeProperty = () => {};
 doc.body.append(root);
 const termEl = doc.createElement("div");
 let capable = false;
 let serverList = [
  { id: "s1", title: "Server report", path: "/shop/server.pdf", kind: "pdf" as const, mime: "application/pdf", namedAt: Date.now(), exists: true, paneId: "w1:p1", hostId: "m1" },
 ];
 const tools = new ChatTools({
  changed: () => {},
  read: async () => ({ name: "a.txt", mime: "text/plain", size: 1, dataBase64: "YQ==" }),
  listFiles: async () => (capable ? serverList : null),
  jump: () => {},
  latest: () => {},
  reuse: () => {},
  earlier: async () => false,
  terminalView: { element: termEl, setVisible: () => {}, refresh: () => {}, dispose: () => {} } as never,
 }, { token: "t1", paneID: "w1:p1" } as never, root as unknown as HTMLElement);
 root.append(tools.element as unknown as FakeElement);

 tools.update([
  { kind: "reply", id: "r1", ts_ms: Date.now() - 500, text: "Saved /shop/local.csv for you." },
 ], false);

 // Without agent_files capability, falls back to loaded messages and notes it is not complete.
 tools.toggle();
 await Promise.resolve();
 await Promise.resolve();
 expect(findAll(tools.element, ".panel-file-title").map(n => n.textContent)).toEqual(["Local"]);
 expect(findAll(tools.element, ".panel-files-note")[0]?.textContent).toContain("loaded messages");

 // When server advertises agent_files and emits agent.files_changed, refreshAgentFiles switches to server list.
 capable = true;
 tools.refreshAgentFiles();
 await Promise.resolve();
 await Promise.resolve();
 expect(findAll(tools.element, ".panel-file-title").map(n => n.textContent)).toEqual(["Server report"]);
 expect(findAll(tools.element, ".panel-files-note").length).toBe(0);

 tools.dispose();
});

test("ChatToolPrompts groups prompts by Today/Yesterday and supports jump + reuse", async () => {
 const { ChatToolPrompts } = await import("../src/chatToolPrompts");
 const jumped: string[] = [];
 const reused: string[] = [];
 const prompts = new ChatToolPrompts({
  earlier: async () => false,
  jump: id => jumped.push(id),
  reuse: text => reused.push(text),
 });
 doc.body.append(prompts.element as unknown as FakeElement);
 const now = Date.now();
 const yesterday = now - 24 * 60 * 60 * 1000;
 prompts.update([
  { kind: "user", id: "p1", text: "Check yesterday logs", ts_ms: yesterday, origin: "mine" },
  { kind: "user", id: "p2", text: "Update tools panel layout", ts_ms: now, origin: "mine" },
 ], false);
 prompts.show();

 const headings = findAll(prompts.element, "h3").map(h => h.textContent);
 expect(headings).toEqual(["Today", "Yesterday"]);
 expect(prompts.element.querySelector<HTMLInputElement>(".tool-search")?.placeholder).toBe("Search prompts…");

 const firstJump = findAll(prompts.element, ".tool-prompt-jump")[0];
 const firstReuse = findAll(prompts.element, ".tool-prompt-reuse")[0];
 firstJump?.click();
 firstReuse?.click();
 expect(jumped).toEqual(["p2"]);
 expect(reused).toEqual(["Update tools panel layout"]);
});

test("Your messages keeps searching past no-match pages and retries without losing the query", async () => {
 const { ChatToolPrompts } = await import("../src/chatToolPrompts");
 let enter!: () => void;
 G.IntersectionObserver = class {
  constructor(private callback: (entries: { isIntersecting: boolean }[]) => void) {}
  observe() { enter = () => this.callback([{ isIntersecting: true }]); }
  disconnect() {}
 };
 const entry = (text: string) => ({ kind: "user" as const, id: text, text, ts_ms: Date.now() });
 const entries = [entry("Latest")];
 let page = 0;
 const reused: string[] = [];
 const prompts = new ChatToolPrompts({
  async earlier() {
   page++;
   if (page === 2) return false;
   entries.unshift(entry(page === 1 ? "Unrelated" : "Original NeedLE"));
   prompts.update([...entries], page === 1);
   return true;
  },
  jump() {},
  reuse: text => reused.push(text),
 });
 prompts.update([...entries], true);
 prompts.show();
 const search = findAll(prompts.element, ".tool-search")[0]!;
 search.value = "needle";
 search.dispatchEvent(new Event("input"));
 enter();
 await new Promise<void>(resolve => setImmediate(resolve));
 const retry = findAll(prompts.element, ".tool-action")[0]!;
 expect(retry.textContent).toContain("Retry");
 retry.click();
 await new Promise<void>(resolve => setImmediate(resolve));
 expect(findAll(prompts.element, ".tool-prompt-jump").map(n => n.text())).toEqual(["Original NeedLE"]);
 findAll(prompts.element, ".tool-prompt-reuse")[0]!.click();
 expect(reused).toEqual(["Original NeedLE"]);
});

test("ChatToolFiles defaults to Grid view and toggles cleanly to List view", async () => {
 const { ChatToolFiles } = await import("../src/chatToolFiles");
 const files = new ChatToolFiles({ token: "t1" } as never, mock(() => {}));
 doc.body.append(files.element as unknown as FakeElement);
 const segBtns = findAll(files.element, ".cfp-seg-btn");
 const gridBtn = segBtns.find(b => b.textContent === "Grid");
 const listBtn = segBtns.find(b => b.textContent === "List");
 expect(gridBtn?.getAttribute("aria-pressed")).toBe("true");
 expect(listBtn?.getAttribute("aria-pressed")).toBe("false");

 listBtn?.click();
 expect(gridBtn?.getAttribute("aria-pressed")).toBe("false");
 expect(listBtn?.getAttribute("aria-pressed")).toBe("true");

 files.dispose();
});

test("ChatTools plays streamed mediaUrl directly and offers open/save on oversized attachment error", async () => {
 const { ChatTools } = await import("../src/chatTools");
 const root = document.createElement("div");
 (root.style as unknown as { removeProperty(): void }).removeProperty = () => {};
 const termEl = document.createElement("div");
 const tools = new ChatTools({
  changed() {},
  read: async () => ({
   name: "clip.mp4",
   mime: "video/mp4",
   size: 64 * 1024 * 1024,
   dataBase64: "",
   mediaUrl: "herdrup-media://localhost/deadbeef",
  }),
  jump() {},
  latest() {},
  reuse() {},
  earlier: async () => false,
  terminalView: { element: termEl, selectTerminal: async () => {} } as never,
 }, { token: "t1" } as never, root);
 doc.body.append(tools.element as unknown as FakeElement);

 await tools.read("/work/clip.mp4");
 const previewPane = findAll(tools.element, "section[aria-label=\"Preview\"]")[0]!;
 const video = findAll(previewPane, "video")[0] as unknown as { src?: string } | undefined;
 expect(video?.src).toBe("herdrup-media://localhost/deadbeef");

 let opened = false;
 let saved = false;
 await tools.read("huge.mp4", {
  key: "g-99",
  name: "huge.mp4",
  load: async () => { throw new Error("huge.mp4 (120.0 MB) exceeds the 100.0 MB preview limit."); },
  open: async () => { opened = true; },
  save: async () => { saved = true; },
 });
 const btns = findAll(previewPane, "button");
 const openBtn = btns.find(b => b.querySelector(".tool-label")?.textContent === "Open with system viewer");
 const saveBtn = btns.find(b => b.querySelector(".tool-label")?.textContent === "Save");
 expect(openBtn).toBeDefined();
 expect(saveBtn).toBeDefined();
 openBtn?.click();
 saveBtn?.click();
 expect(opened).toBe(true);
 expect(saved).toBe(true);

 tools.dispose();
});

test("a reopened chat's panel takes over the page that ran on, and ends the ones nobody asks for", async () => {
 const { ChatTools, discardPanel } = await import("../src/chatTools");
 const { chatFileFromPath } = await import("../src/chatFiles");
 const root = document.createElement("div");
 (root.style as unknown as { removeProperty(): void }).removeProperty = () => {};
 const log: string[] = [];
 const viewerFor = (file: { path: string }) => {
  const name = file.path.split("/").pop()!;
  const runs = name.endsWith(".html");
  log.push(`open ${name}`);
  return {
   element: document.createElement("div"), controls: () => [], onControlsChanged() {},
   ...(runs ? { suspend: () => true, resume: (next: { viewToken?: string }) => { log.push(`resume ${name} ${next.viewToken}`); } } : {}),
   dispose() { log.push(`dispose ${name}`); },
  };
 };
 const panel = (token: string, kept?: ReturnType<InstanceType<typeof ChatTools>["dispose"]>) => new ChatTools({
  changed() {}, read: async () => ({ name: "", mime: "", size: 0, dataBase64: "" }), jump() {}, latest() {}, reuse() {}, earlier: async () => false,
  openViewer: viewerFor as never, terminalView: { element: document.createElement("div"), selectTerminal: async () => {} } as never,
 }, { token } as never, root, kept ?? undefined);
 const page = (path: string) => chatFileFromPath(path, { paneId: "t1" });

 const first = panel("t1");
 first.openChatFile(page("/work/a.html"));
 first.openChatFile(page("/work/b.html"));
 first.openChatFile(page("/work/notes.txt"));
 const slotOf = (tools: typeof first, path: string) => findAll(tools.element, ".panel-file-slot").find(s => s.dataset.tabId === fileTabId(path))!;
 const slot = slotOf(first, "/work/a.html");
 log.length = 0;
 const kept = first.dispose();
 expect(log).toEqual(["dispose notes.txt"]);
 expect(kept!.files.size).toBe(2);
 expect(first.dispose()).toBe(null);

 const second = panel("t2", kept);
 expect(second.element).toBe(first.element);
 second.restoreState({ openTabs: [{ kind: "file", file: page("/work/a.html") }], activeTabId: fileTabId("/work/a.html") });
 expect(slotOf(second, "/work/a.html")).toBe(slot);
 expect(slot.hidden).toBe(false);
 expect(log.slice(1)).toEqual(["resume a.html t2", "dispose b.html"]);
 expect(findAll(second.element, ".panel-header").length).toBe(1);

 const again = second.dispose()!;
 expect([...again.files.keys()]).toEqual(["/work/a.html"]);
 log.length = 0;
 discardPanel(again);
 expect(log).toEqual(["dispose a.html"]);
 expect(second.element.parentElement).toBe(null);
});

test("ChatTools skips explicit cancelChatFilePreview on same-key re-open but cancels a different key", async () => {
 const { ChatTools } = await import("../src/chatTools");
 const root = document.createElement("div");
 (root.style as unknown as { removeProperty(): void }).removeProperty = () => {};
 const termEl = document.createElement("div");
 const resolvers: Array<() => void> = [];
 const tools = new ChatTools({
  changed() {},
  read: path => new Promise(resolve => {
   resolvers.push(() => resolve({
    name: path.split("/").pop() ?? "file",
    mime: "video/mp4",
    size: 1024,
    dataBase64: "",
    mediaUrl: `herdrup-media://localhost/${path.split("/").pop()}`,
   }));
  }),
  jump() {},
  latest() {},
  reuse() {},
  earlier: async () => false,
  terminalView: { element: termEl, selectTerminal: async () => {} } as never,
 }, { token: "t1" } as never, root);
 doc.body.append(tools.element as unknown as FakeElement);

 const first = tools.read("/work/clip.mp4");
 const second = tools.read("/work/clip.mp4");
 expect(cancelCalls).toEqual([]);

 const third = tools.read("/work/other.mp4");
 expect(cancelCalls).toEqual([["t1", "/work/clip.mp4"]]);

 for (const r of resolvers) r();
 await Promise.all([first, second, third]);
 tools.dispose();
 // Superseded loads (clip.mp4 x2) and disposed history (other.mp4) all release their media URLs.
 expect(releaseCalls.flat()).toContain("herdrup-media://localhost/clip.mp4");
 expect(releaseCalls.flat()).toContain("herdrup-media://localhost/other.mp4");
});

test("ChatTools 'Back to preview' after a failed load restores currentPreviewPath to the previous file", async () => {
 const { ChatTools } = await import("../src/chatTools");
 const root = document.createElement("div");
 (root.style as unknown as { removeProperty(): void }).removeProperty = () => {};
 const termEl = document.createElement("div");
 const previewUpdates: Array<string | undefined> = [];
 const tools = new ChatTools({
  changed() {},
  previewChanged(path) { previewUpdates.push(path); },
  read: async path => {
   if (path === "/work/b.txt") throw new Error("not found");
   return { name: "a.txt", mime: "text/plain", size: 2, dataBase64: btoa("ok") };
  },
  jump() {},
  latest() {},
  reuse() {},
  earlier: async () => false,
  terminalView: { element: termEl, selectTerminal: async () => {} } as never,
 }, { token: "t1" } as never, root);
 doc.body.append(tools.element as unknown as FakeElement);

 await tools.read("/work/a.txt");
 expect(tools.currentPreviewPath).toBe("/work/a.txt");

 await tools.read("/work/b.txt");
 const previewPane = findAll(tools.element, "section[aria-label=\"Preview\"]")[0]!;
 const findBack = () => findAll(previewPane, "button").find(b => b.querySelector(".tool-label")?.textContent === "Back to preview");
 const backBtn = findBack();
 expect(backBtn).toBeDefined();
 backBtn!.click();

 expect(tools.currentPreviewPath).toBe("/work/a.txt");
 expect(previewUpdates.at(-1)).toBe("/work/a.txt");

 // Also when a failed attachment load returns to the previous machine file.
 await tools.read("bad.png", { key: "g-1", name: "bad.png", load: async () => { throw new Error("fail"); } });
 expect(tools.currentPreviewPath).toBeUndefined();
 const backBtn2 = findBack();
 expect(backBtn2).toBeDefined();
 backBtn2!.click();
 expect(tools.currentPreviewPath).toBe("/work/a.txt");
 expect(previewUpdates.at(-1)).toBe("/work/a.txt");
 tools.dispose();
});

test("ChatTools gates Browser button and browser tool_requested on site_proxy capability", async () => {
 const { ChatTools } = await import("../src/chatTools");
 const root = doc.createElement("div") as unknown as HTMLElement;
 (root.style as unknown as Record<string, unknown>).removeProperty = () => "";
 const termEl = doc.createElement("div") as unknown as HTMLElement;
 let siteOpened = 0;

 // 1. Without site_proxy capability (e.g. guest without share_sites): no Browser button, tool_requested ignored.
 const toolsOff = new ChatTools({
  changed: () => {},
  siteSupported: async () => false,
  openSiteViewer: () => {
   siteOpened++;
   return { element: doc.createElement("div") as unknown as HTMLElement, controls: () => [], onControlsChanged: () => {}, dispose: () => {} };
  },
  read: async () => ({ name: "a.txt", mime: "text/plain", size: 1, dataBase64: "YQ==" }),
  jump: () => {},
  latest: () => {},
  reuse: () => {},
  earlier: async () => false,
  terminalView: { element: termEl, selectTerminal: async () => {} } as never,
 }, { token: "guest-tok", guest: true } as never, root);
 doc.body.append(toolsOff.element as unknown as FakeElement);
 toolsOff.openStartPage();
 await Promise.resolve();
 await Promise.resolve();
 expect(findAll(toolsOff.element, ".panel-other-label").map(n => n.textContent)).not.toContain("Browser");
 toolsOff.showRequest({ paneID: "w1:p1", tool: "browser", url: "http://localhost:5173", requestedAtMs: 1 });
 await Promise.resolve();
 await Promise.resolve();
 expect(siteOpened).toBe(0);
 // The web app: still no Browser button, but a page the agent opens gets its tab, which says where it can be seen.
 (toolsOff as unknown as { actions: { sitesNeedApp?: boolean } }).actions.sitesNeedApp = true;
 toolsOff.showRequest({ paneID: "w1:p1", tool: "browser", url: "http://localhost:5173", requestedAtMs: 1 });
 expect(siteOpened).toBe(1);
 // Without an address it is a new request too: the card of the last one must not stay.
 toolsOff.showRequest({ paneID: "w1:p1", tool: "browser", requestedAtMs: 2 });
 expect(siteOpened).toBe(2);
 siteOpened = 0;
 toolsOff.dispose();

 // 2. With site_proxy capability: Browser button appears, opens site tab with no Share in floating bar.
 const toolsOn = new ChatTools({
  changed: () => {},
  siteSupported: async () => true,
  openSiteViewer: () => {
   siteOpened++;
   return {
    element: doc.createElement("div") as unknown as HTMLElement,
    controls: () => [
     { id: "back", label: "Back", icon: "chevron-left", run: () => {} },
     { id: "reload", label: "Reload", icon: "reload", run: () => {} },
     { id: "width", label: "Phone width", icon: "phone", run: () => {} },
     { id: "comment", label: "Comment", icon: "comment", value: "off", run: () => {} },
    ],
    onControlsChanged: () => {},
    dispose: () => {},
   };
  },
  read: async () => ({ name: "a.txt", mime: "text/plain", size: 1, dataBase64: "YQ==" }),
  jump: () => {},
  latest: () => {},
  reuse: () => {},
  earlier: async () => false,
  terminalView: { element: termEl, selectTerminal: async () => {} } as never,
 }, { token: "owner-tok" } as never, root);
 doc.body.append(toolsOn.element as unknown as FakeElement);
 toolsOn.openStartPage();
 await Promise.resolve();
 await Promise.resolve();
 const labels = findAll(toolsOn.element, ".panel-other-label").map(n => n.textContent);
 expect(labels).toContain("Browser");
 const browserRow = findAll(toolsOn.element, ".panel-other-row").find(b => b.querySelector(".panel-other-label")?.textContent === "Browser");
 browserRow!.click();
 expect(siteOpened).toBe(1);
 const floatIds = findAll(toolsOn.element, ".panel-float-btn").map(b => b.dataset.controlId);
 expect(floatIds).toEqual(["back", "reload", "width", "comment"]);
 expect(floatIds).not.toContain("share");
 toolsOn.dispose();
});

test("ChatTools hides top Share button when a file viewer is broken or unsupported", async () => {
 const { ChatTools } = await import("../src/chatTools");
 const { chatFileFromPath } = await import("../src/chatFiles");
 const root = document.createElement("div");
 (root.style as unknown as { removeProperty(): void }).removeProperty = () => {};
 const termEl = document.createElement("div");
 let broken = false;
 let notify: (() => void) | null = null;

 const tools = new ChatTools({
  changed() {},
  openViewer: () => ({
   element: document.createElement("div"),
   controls: () => (broken ? [] : [{ id: "save", label: "Save", icon: "arrow.down.circle", run: () => {} }]),
   onControlsChanged: cb => { notify = cb; },
   dispose: () => {},
  }),
  read: async () => { throw new Error("unused"); },
  jump() {},
  latest() {},
  reuse() {},
  earlier: async () => false,
  terminalView: { element: termEl, selectTerminal: async () => {} } as never,
 }, { token: "t1", paneID: "p1" } as never, root);
 doc.body.append(tools.element as unknown as FakeElement);

 tools.openChatFile(chatFileFromPath("/shop/broken.pdf"));
 const header = findAll(tools.element, ".panel-header")[0]!;
 const floatBar = findAll(tools.element, ".panel-float-controls")[0]!;
 expect(findAll(header, "button[aria-label=\"Share\"]").length).toBe(1);
 expect(findAll(floatBar, "button[data-control-id=\"share\"]").length).toBe(0);
 expect(findAll(floatBar, "button[data-control-id=\"save\"]").length).toBe(1);

 broken = true;
 notify?.();
 expect(findAll(header, "button[aria-label=\"Share\"]").length).toBe(0);
 expect(floatBar.hidden).toBe(true);

 tools.dispose();
});

test("Save shows a spinner until it is done, also when its bar is drawn anew, and ignores a second press", async () => {
 const { ChatTools } = await import("../src/chatTools");
 const { chatFileFromPath } = await import("../src/chatFiles");
 const root = document.createElement("div");
 (root.style as unknown as { removeProperty(): void }).removeProperty = () => {};
 let notify: (() => void) | null = null;
 let done: (() => void) | null = null;
 let presses = 0;
 const tools = new ChatTools({
  changed() {},
  openViewer: () => ({
   element: document.createElement("div"),
   controls: () => [{ id: "save", label: "Save", icon: "arrow.down.circle", run: () => { presses++; return new Promise<void>(r => { done = r; }); } }],
   onControlsChanged: cb => { notify = cb; },
   dispose: () => {},
  }),
  read: async () => { throw new Error("unused"); },
  jump() {},
  latest() {},
  reuse() {},
  earlier: async () => false,
  terminalView: { element: document.createElement("div"), selectTerminal: async () => {} } as never,
 }, { token: "t1", paneID: "p1" } as never, root);
 doc.body.append(tools.element as unknown as FakeElement);
 tools.openChatFile(chatFileFromPath("/shop/large.pdf"));
 const save = () => findAll(tools.element, "button[data-control-id=\"save\"]")[0]!;
 const looks = () => [save().getAttribute("aria-busy"), findAll(save(), ".spinner").length];
 expect(looks()).toEqual([null, 0]);

 save().click();
 expect(looks()).toEqual(["true", 1]);
 const first = save();
 notify!();
 expect(save()).not.toBe(first);
 expect(looks()).toEqual(["true", 1]);
 save().click();
 expect(presses).toBe(1);

 done!();
 await Bun.sleep(0);
 expect(looks()).toEqual([null, 0]);
 save().click();
 expect(presses).toBe(2);

 done!();
 tools.dispose();
});

test("controls that arrive while Save is pressed wait for the press, and Save keeps the focus", async () => {
 const { ChatTools } = await import("../src/chatTools");
 const { chatFileFromPath } = await import("../src/chatFiles");
 const root = document.createElement("div");
 (root.style as unknown as { removeProperty(): void }).removeProperty = () => {};
 let notify: (() => void) | null = null;
 let loaded = false;
 let presses = 0;
 const control = (id: string, run = () => {}) => ({ id, label: id, icon: "arrow.down.circle", run });
 const tools = new ChatTools({
  changed() {},
  openViewer: () => ({
   element: document.createElement("div"),
   controls: () => [...(loaded ? [control("zoom")] : []), control("save", () => { presses++; })],
   onControlsChanged: cb => { notify = cb; },
   dispose: () => {},
  }),
  read: async () => { throw new Error("unused"); },
  jump() {},
  latest() {},
  reuse() {},
  earlier: async () => false,
  terminalView: { element: document.createElement("div"), selectTerminal: async () => {} } as never,
 }, { token: "t1", paneID: "p1" } as never, root);
 doc.body.append(tools.element as unknown as FakeElement);
 tools.openChatFile(chatFileFromPath("/shop/picture.png"));
 const ids = () => findAll(tools.element, ".panel-float-btn").map(b => b.dataset.controlId);
 const save = () => findAll(tools.element, "button[data-control-id=\"save\"]")[0]!;
 const pointer = (type: string) => save().dispatchEvent(Object.assign(new Event(type, { bubbles: true }), { pointerId: 1 }));

 const pressed = save();
 pointer("pointerdown");
 loaded = true;
 notify!();
 expect(save()).toBe(pressed);
 pointer("pointerup");
 pressed.dispatchEvent(new Event("click", { bubbles: true }));
 expect(presses).toBe(1);
 expect(ids()).toEqual(["zoom", "save"]);

 // A press that ends without a click (a scroll of the bar) lets the new controls in as well.
 pointer("pointerdown");
 loaded = false;
 notify!();
 pointer("pointercancel");
 expect(ids()).toEqual(["zoom", "save"]);
 await Bun.sleep(320);
 expect(ids()).toEqual(["save"]);

 save().focus();
 loaded = true;
 notify!();
 expect(ids()).toEqual(["zoom", "save"]);
 expect(doc.activeElement).toBe(save() as unknown as FakeElement);
 tools.dispose();
});

test("ChatTools reloads an open file tab on explicit reopen via openChatFile", async () => {
 const { ChatTools } = await import("../src/chatTools");
 const { chatFileFromPath } = await import("../src/chatFiles");
 const root = document.createElement("div");
 (root.style as unknown as { removeProperty(): void }).removeProperty = () => {};
 const termEl = document.createElement("div");
 let opens = 0;
 let disposed = 0;

 const tools = new ChatTools({
  changed() {},
  openViewer: file => {
   const n = ++opens;
   const el = document.createElement("div");
   el.textContent = `${file.path}#${n}`;
   return {
    element: el,
    controls: () => [],
    onControlsChanged() {},
    dispose: () => { disposed++; },
   };
  },
  read: async () => { throw new Error("unused"); },
  jump() {},
  latest() {},
  reuse() {},
  earlier: async () => false,
  terminalView: { element: termEl, selectTerminal: async () => {} } as never,
 }, { token: "t1", paneID: "p1" } as never, root);
 doc.body.append(tools.element as unknown as FakeElement);

 const plan = chatFileFromPath("plan.md", { paneId: "p1", hostId: "h1" });
 tools.openChatFile(plan);
 expect(opens).toBe(1);
 expect(disposed).toBe(0);

 // Re-clicking the file link reloads the viewer in the existing tab rather than showing stale content.
 tools.openChatFile(plan);
 expect(opens).toBe(2);
 expect(disposed).toBe(1);
 expect(findAll(tools.element, ".panel-tab-btn").length).toBe(1);

 tools.dispose();
});

test("ChatTools routes pane.show_tool preview requests for PDF, Office and ZIP through openChatFile", async () => {
 const { ChatTools } = await import("../src/chatTools");
 const root = document.createElement("div");
 (root.style as unknown as { removeProperty(): void }).removeProperty = () => {};
 const termEl = document.createElement("div");
 const opened: Array<{ path: string; kind: string }> = [];
 const legacyReads: string[] = [];

 const tools = new ChatTools({
  changed() {},
  openViewer: file => {
   opened.push({ path: file.path, kind: file.kind });
   return {
    element: document.createElement("div"),
    controls: () => [],
    onControlsChanged() {},
    dispose() {},
   };
  },
  read: async path => {
   legacyReads.push(path);
   return { name: path, mime: "application/octet-stream", size: 4, dataBase64: "AAAA" };
  },
  jump() {},
  latest() {},
  reuse() {},
  earlier: async () => false,
  terminalView: { element: termEl, selectTerminal: async () => {} } as never,
 }, { token: "t1", paneID: "p1" } as never, root);
 doc.body.append(tools.element as unknown as FakeElement);

 tools.showRequest({ paneID: "p1", tool: "preview", path: "/work/report.pdf", requestedAtMs: 100 });
 tools.showRequest({ paneID: "p1", tool: "preview", path: "/work/budget.xlsx", requestedAtMs: 200 });
 tools.showRequest({ paneID: "p1", tool: "preview", path: "/work/bundle.zip", requestedAtMs: 300 });

 expect(legacyReads).toEqual([]);
 expect(opened).toEqual([
  { path: "/work/report.pdf", kind: "pdf" },
  { path: "/work/budget.xlsx", kind: "sheet" },
  { path: "/work/bundle.zip", kind: "archive" },
 ]);

 tools.dispose();
});

test("ChatTools restored preview tabs do not overwrite each other and each tab loads its own file", async () => {
 const { ChatTools } = await import("../src/chatTools");
 const root = document.createElement("div");
 (root.style as unknown as { removeProperty(): void }).removeProperty = () => {};
 const termEl = document.createElement("div");
 const filesByPath: Record<string, { name: string; mime: string; size: number; dataBase64: string }> = {
  "/work/first.txt": { name: "first.txt", mime: "text/plain", size: 11, dataBase64: btoa("FIRST_FILE!") },
  "/work/second.txt": { name: "second.txt", mime: "text/plain", size: 12, dataBase64: btoa("SECOND_FILE!") },
 };
 const tools = new ChatTools({
  changed() {},
  read: async path => {
   await Bun.sleep(5);
   return filesByPath[path]!;
  },
  jump() {},
  latest() {},
  reuse() {},
  earlier: async () => false,
  terminalView: { element: termEl, selectTerminal: async () => {} } as never,
 }, { token: "t1", paneID: "p1" } as never, root);
 doc.body.append(tools.element as unknown as FakeElement);

 tools.restoreState({
  openTabs: [
   { kind: "preview", path: "/work/first.txt" },
   { kind: "preview", path: "/work/second.txt" },
  ],
  activeTabId: "preview:/work/first.txt",
 });
 await Bun.sleep(25);

 const tabs = findAll(tools.element, ".panel-tab-btn");
 expect(tabs.map(t => t.querySelector(".panel-tab-label")?.textContent)).toEqual(["first.txt", "second.txt"]);
 expect(tabs[0]?.getAttribute("aria-selected")).toBe("true");
 expect(tools.currentPreviewPath).toBe("/work/first.txt");

 const visiblePreviewText = () => {
  const pane = findAll(tools.element, "section[aria-label=\"Preview\"]")[0]!;
  const visibleSlots = pane.children.filter((c: FakeElement) => !c.hidden);
  return visibleSlots.map((s: FakeElement) => s.all().map((n: FakeElement) => n.textContent ?? "").join(" ")).join(" ");
 };

 expect(visiblePreviewText()).toContain("FIRST_FILE!");
 expect(visiblePreviewText()).not.toContain("SECOND_FILE!");

 // Switching to the second tab loads and displays second.txt without overwriting first.txt.
 tabs[1]!.click();
 await Bun.sleep(25);
 expect(tools.currentPreviewPath).toBe("/work/second.txt");
 expect(visiblePreviewText()).toContain("SECOND_FILE!");
 expect(visiblePreviewText()).not.toContain("FIRST_FILE!");

 // Switching back to the first tab still shows first.txt.
 tabs[0]!.click();
 expect(tools.currentPreviewPath).toBe("/work/first.txt");
 expect(visiblePreviewText()).toContain("FIRST_FILE!");

 tools.dispose();
});

test("secret files (.env, id_rsa, secrets.json, server.key) are hidden from start page, cards, links, remembered tabs, folder page, and never open or offer Save/Share", async () => {
 const { ChatTools } = await import("../src/chatTools");
 const { chatFileFromPath, linkChatFiles, renderChatFileCards, openViewer, saveChatFile, shareChatFile } = await import("../src/chatFiles");
 const { extractChatFilesFromEntries } = await import("../src/chatToolsModel");
 const { mergeGramFiles, filterGramFiles } = await import("../src/chatToolFiles");

 const root = document.createElement("div");
 (root.style as unknown as { removeProperty(): void }).removeProperty = () => {};
 const termEl = document.createElement("div");
 const readCalls: string[] = [];
 const viewerCalls: string[] = [];

 const envFile = chatFileFromPath("/work/.env", { paneId: "p1", hostId: "h1" });
 const rsaFile = chatFileFromPath("/work/.ssh/id_rsa", { paneId: "p1", hostId: "h1" });
 const secretsJson = chatFileFromPath("/work/secrets.json", { paneId: "p1", hostId: "h1" });
 const keyFile = chatFileFromPath("/work/server.key", { paneId: "p1", hostId: "h1" });
 const safeFile = chatFileFromPath("/work/report.md", { paneId: "p1", hostId: "h1" });

 // 1. Reply cards skip secret files.
 const cards = renderChatFileCards([envFile, rsaFile, secretsJson, keyFile, safeFile], () => {});
 expect(cards).not.toBeNull();
 const cardPaths = findAll(cards, ".cf-card").map(c => c.dataset.filePath);
 expect(cardPaths).toEqual(["/work/report.md"]);

 // 2. Fallback reply extraction skips secret files (including secrets.json, id_rsa, .env).
 const extracted = extractChatFilesFromEntries(
  [{ id: "e1", kind: "reply", ts_ms: 1000, text: "Check `/work/.env`, `/work/.ssh/id_rsa`, `/work/secrets.json`, `/work/server.key`, and `/work/report.md`." }],
  { paneId: "p1", hostId: "h1" },
 );
 expect(extracted.map(f => f.path)).toEqual(["/work/report.md"]);

 // 3. Folder page (Gram files) filters out secret filenames.
 const gramMerged = mergeGramFiles([], [
  { id: "m1", name: ".env", mime: "text/plain", typeLabel: "Text", fromAgent: true, expired: false, previewKind: "text", tsMs: 1 } as never,
  { id: "m2", name: "id_rsa", mime: "application/octet-stream", typeLabel: "File", fromAgent: true, expired: false, previewKind: "none", tsMs: 2 } as never,
  { id: "m3", name: "credentials.yaml", mime: "text/yaml", typeLabel: "Text", fromAgent: true, expired: false, previewKind: "text", tsMs: 3 } as never,
  { id: "m4", name: "report.md", mime: "text/markdown", typeLabel: "Text", fromAgent: true, expired: false, previewKind: "text", tsMs: 4 } as never,
 ]);
 expect(gramMerged.map(i => i.name)).toEqual(["report.md"]);
 expect(filterGramFiles(gramMerged, "").map(i => i.name)).toEqual(["report.md"]);

 // 5. Start page, openChatFile, read, showRequest, and remembered tabs refuse secret files.
 const tools = new ChatTools({
  changed() {},
  listFiles: async () => [envFile, rsaFile, secretsJson, keyFile, safeFile],
  openViewer: file => {
   viewerCalls.push(file.path);
   return { element: document.createElement("div"), controls: () => [{ id: "save", label: "Save", icon: "arrow.down.circle", run() {} }], onControlsChanged() {}, dispose() {} };
  },
  read: async path => {
   readCalls.push(path);
   return { name: path, mime: "text/plain", size: 5, dataBase64: btoa("hello") };
  },
  jump() {},
  latest() {},
  reuse() {},
  earlier: async () => false,
  terminalView: { element: termEl, selectTerminal: async () => {} } as never,
 }, { token: "t1" } as never, root);
 doc.body.append(tools.element as unknown as FakeElement);

 tools.setChatFiles([envFile, rsaFile, secretsJson, keyFile, safeFile]);
 tools.openStartPage();
 const startTitles = findAll(tools.element, ".panel-file-card").map(c => c.title);
 expect(startTitles).toEqual(["/work/report.md"]);

 // Direct openChatFile / read / showRequest / restoreState on secret files must not open tabs or expose Share/Save.
 tools.openChatFile(envFile);
 // The click is answered, though nothing opens.
 expect(doc.body.text()).toContain("HerdrUp can’t open, save or share sensitive files.");
 tools.openChatFile(rsaFile);
 tools.openChatFile(secretsJson);
 await tools.read("/work/.env");
 await tools.read("/work/id_rsa");
 tools.showRequest({ paneID: "p1", tool: "preview", path: "/work/.env", requestedAtMs: Date.now() });
 tools.restoreState({
  openTabs: [
   { kind: "file", file: envFile },
   { kind: "preview", path: "/work/id_rsa" },
  ],
  activeTabId: fileTabId(envFile.path),
 });
 expect(findAll(tools.element, ".panel-tab-btn").length).toBe(0);
 expect(findAll(tools.element, 'button[aria-label="Share"]').length).toBe(0);
 expect(findAll(tools.element, 'button[aria-label="Save"]').length).toBe(0);
 expect(viewerCalls).toEqual([]);
 expect(readCalls).toEqual([]);

 // 6. Direct openViewer / saveChatFile / shareChatFile on secret file refuses without Save/Share.
 const refusedViewer = openViewer(envFile);
 expect(refusedViewer.controls()).toEqual([]);
 expect(findAll(refusedViewer.element, "button").length).toBe(0);
 refusedViewer.dispose();
 await expect(saveChatFile(envFile, new Uint8Array([1, 2, 3]))).rejects.toThrow();
 await expect(shareChatFile(rsaFile, new Uint8Array([1, 2, 3]))).rejects.toThrow();

 tools.dispose();
});

test("a file with two possible places opens its tab at once, and shows it where it is", async () => {
 const { ChatTools } = await import("../src/chatTools");
 const { chatFileFromPath, setChatFileSource } = await import("../src/chatFiles");
 const asked = new Map<string, (there: boolean | string) => void>();
 setChatFileSource({
  stat: file => new Promise((resolve, reject) => asked.set(file.path, there => there === true ? resolve({ size: 1, mime: "", version: "" }) : reject(new Error(there || "File not found on the remote host.")))),
  readRange: async () => { throw new Error("not read here"); },
 });
 const answer = async (path: string, there: boolean | string) => { asked.get(path)!(there); asked.delete(path); await Bun.sleep(1); };
 const root = document.createElement("div");
 (root.style as unknown as { removeProperty(): void }).removeProperty = () => {};
 const shown: string[] = [];
 let controls: ViewerControl[] = [{ id: "save", label: "Save", icon: "arrow.down.circle", run() {} }];
 let controlsChanged = () => {};
 const tools = new ChatTools({
  changed() {},
  openViewer: file => { shown.push(file.path); return { element: document.createElement("div"), controls: () => controls, onControlsChanged(run) { controlsChanged = run; }, dispose() {} }; },
  read: async () => ({ name: "x", mime: "text/plain", size: 1, dataBase64: "QQ==" }),
  jump() {}, latest() {}, reuse() {}, earlier: async () => false,
  terminalView: { element: document.createElement("div"), selectTerminal: async () => {} } as never,
 }, { token: "t1" } as never, root);
 doc.body.append(tools.element as unknown as FakeElement);
 const file = (name: string) => chatFileFromPath(`shop/${name}`, { paneId: "p1", otherPath: name });
 const tabs = () => findAll(tools.element, ".panel-tab-btn").map(t => t.dataset.filePath ?? t.parentElement?.dataset.filePath);
 const opening = () => findAll(tools.element, ".panel-file-slot").filter(s => !s.hidden).map(s => s.text());
 try {
  tools.openChatFile(file("a.ts"));
  expect(tools.element.hidden).toBe(false);
  expect(opening()).toEqual(["Opening a.ts…"]);
  // Another file opened meanwhile stays in front, and the tabs keep their order.
  tools.openChatFile(chatFileFromPath("b.ts", { paneId: "p1" }));
  await answer("shop/a.ts", false);
  await answer("a.ts", true);
  expect(shown).toEqual(["b.ts", "a.ts"]);
  expect(tabs()).toEqual(["a.ts", "b.ts"]);
  expect(tools.activeTabId).toBe(fileTabId("b.ts"));

  // At its second place it already has a tab: no second one. The keyboard stays on the tab.
  tools.openChatFile(file("a.ts"));
  const focusedTab = () => document.activeElement?.parentElement?.dataset.filePath;
  findAll(tools.element, ".panel-tab-btn").find(t => t.getAttribute("aria-selected") === "true")!.focus();
  expect(focusedTab()).toBe("shop/a.ts");
  await answer("shop/a.ts", false);
  await answer("a.ts", true);
  expect(tabs()).toEqual(["a.ts", "b.ts"]);
  expect(tools.activeTabId).toBe(fileTabId("a.ts"));
  expect(focusedTab()).toBe("a.ts");

  // At neither, or no answer: the tab says so, and each other try asks for both places again.
  const tryAgain = () => findAll(tools.element, "button").find(b => b.textContent === "Try again")!.onclick!(undefined as never);
  tools.openChatFile(file("gone.ts"));
  findAll(tools.element, ".panel-tab-btn").find(t => t.getAttribute("aria-selected") === "true")!.focus();
  await answer("shop/gone.ts", false);
  await answer("gone.ts", false);
  expect(opening()[0]).toContain("This file is not on the agent’s machine.");
  expect(focusedTab()).toBe("shop/gone.ts");
  tryAgain();
  expect(opening()).toEqual(["Opening gone.ts…"]);
  await answer("shop/gone.ts", "Timed out reading the file from the remote host.");
  expect(opening()[0]).toContain("Timed out reading the file");
  expect(asked.has("gone.ts")).toBe(false);
  expect(tools.rememberedTabs.at(-1)).toMatchObject({ file: { path: "shop/gone.ts", otherPath: "gone.ts" } });
  tryAgain();
  await answer("shop/gone.ts", false);
  await answer("gone.ts", true);
  expect(shown.at(-1)).toBe("gone.ts");
  expect(focusedTab()).toBe("gone.ts");

  // A pressed header button keeps the keyboard, so a second press undoes the first; an arrow key moves to the next tab.
  const press = (label: string) => {
    const b = findAll(tools.element, "button").find(b => b.getAttribute("aria-label") === label)!;
    b.focus();
    b.click();
    return document.activeElement?.getAttribute("aria-label");
  };
  expect(press("Full size")).toBe("Exit full size");
  expect(press("Exit full size")).toBe("Full size");
  expect(press("Made in this chat")).toBe("Made in this chat");
  expect(press("Made in this chat")).toBe("Made in this chat");
  const tab = findAll(tools.element, ".panel-tab-btn").find(t => t.getAttribute("aria-selected") === "true")!;
  tab.focus();
  tab.onkeydown!({ key: "ArrowLeft", preventDefault() {} } as never);
  expect(focusedTab()).toBe("b.ts");
  findAll(tools.element, ".panel-tab-btn").at(-1)!.click();
  findAll(tools.element, ".panel-tab-btn").at(-1)!.focus();
  expect(focusedTab()).toBe("gone.ts");

  // Its viewer loses its buttons once the file is gone: the keyboard stays in the header.
  controls = [];
  controlsChanged();
  expect(focusedTab()).toBe("gone.ts");

  // A panel closed while the machine is asked stays closed, and holds the file when it opens again.
  tools.openChatFile(file("c.ts"));
  tools.close();
  await answer("shop/c.ts", false);
  await answer("c.ts", true);
  expect(tools.element.hidden).toBe(true);
  tools.toggle();
  expect(tools.activeTabId).toBe(fileTabId("c.ts"));

  // Left before the machine answered: the chat opened again asks again.
  tools.openChatFile(file("d.ts"));
  const count = shown.length;
  expect(tools.rememberedTabs.at(-1)).toMatchObject({ file: { path: "shop/d.ts", otherPath: "d.ts" } });
  tools.dispose();
  await answer("shop/d.ts", true);
  expect(shown.length).toBe(count);
 } finally {
  tools.dispose();
  setChatFileSource(null);
 }
});

test("a file has one tab under any id, and the active tab stays in view when the strip shrinks", async () => {
 const { ChatTools } = await import("../src/chatTools");
 const { chatFileFromPath } = await import("../src/chatFiles");
 const observers: { run: () => void; targets: unknown[] }[] = [];
 G.ResizeObserver = class {
  targets: unknown[] = [];
  constructor(readonly run: () => void) { observers.push(this); }
  observe(target: unknown) { this.targets.push(target); }
  disconnect() { this.targets.length = 0; }
 };
 const root = document.createElement("div");
 (root.style as unknown as { removeProperty(): void }).removeProperty = () => {};
 let remembered: { ids: string[]; active: string } = { ids: [], active: "" };
 const actions: ConstructorParameters<typeof ChatTools>[0] = {
  changed() {},
  tabsChanged: (tabs, active) => { remembered = { ids: tabs.map(t => t.kind === "file" ? fileTabId(t.file.path) : t.kind), active }; },
  openViewer: () => ({ element: document.createElement("div"), controls: () => [], onControlsChanged() {}, dispose() {} }),
  read: async () => ({ name: "x", mime: "text/plain", size: 1, dataBase64: "QQ==" }),
  jump() {}, latest() {}, reuse() {}, earlier: async () => false,
  terminalView: { element: document.createElement("div"), selectTerminal: async () => {} } as never,
 };
 const tools = new ChatTools(actions, { token: "t1" } as never, root);
 doc.body.append(tools.element as unknown as FakeElement);

 const card = chatFileFromPath("/work/one.pdf", { paneId: "p1", title: "One" });
 tools.openChatFile(card);
 tools.openChatFile(chatFileFromPath("/work/two.pdf", { paneId: "p1" }));
 tools.openChatFile({ ...card, id: "af_server", title: "Report One" });
 const tabs = findAll(tools.element, ".panel-tab");
 expect(tabs.length).toBe(2);
 expect(tabs[0]!.text()).toContain("Report One");
 // The saved panel finds its active tab again.
 expect(remembered.ids).toContain(remembered.active);

 // It reopens on the file that was open, at its place.
 const saved = new ChatTools(actions, { token: "t1" } as never, root);
 saved.restoreState({
  openTabs: [{ kind: "file", file: card }, { kind: "file", file: chatFileFromPath("/work/two.pdf", { paneId: "p1" }) }],
  activeTabId: fileTabId(card.path),
  scrollPositions: { [fileTabId(card.path)]: 480 },
 } as never);
 expect(saved.activeTabId).toBe(fileTabId(card.path));
 const place = findAll(saved.element, ".panel-file-slot").find(s => s.dataset.tabId === fileTabId(card.path))!;
 expect((place as unknown as { scrollTop: number }).scrollTop).toBe(480);
 saved.dispose();

 const strip = findAll(tools.element, ".panel-tablist")[0]! as unknown as { clientWidth: number; scrollLeft: number };
 const active = tabs.find(t => t.dataset.active === "true")! as unknown as { offsetLeft: number; offsetWidth: number };
 Object.assign(active, { offsetLeft: 100, offsetWidth: 80 });
 Object.assign(strip, { clientWidth: 120, scrollLeft: 0 });
 const header = findAll(tools.element, ".panel-header")[0];
 const own = observers.filter(o => o.targets.includes(header));
 expect(own.length).toBe(1);
 own[0]!.run();
 expect(strip.scrollLeft).toBe(60);
 tools.dispose();
 expect(own[0]!.targets).toEqual([]);
});

test("restored background tabs do not load until activated, and remembered site tabs reconnect by port or show honest not-running state", async () => {
 const { ChatTools } = await import("../src/chatTools");
 const { chatFileFromPath } = await import("../src/chatFiles");

 const root = document.createElement("div");
 (root.style as unknown as { removeProperty(): void }).removeProperty = () => {};
 const termEl = document.createElement("div");
 const mountedFiles: string[] = [];
 const mountedSites: string[] = [];
 let runningSites: Array<{ id: string; pane_id: string; port: number; scheme: "http"; host_label: string; started_unix_ms: number; source: "process_tree" }> = [];

 const f1 = chatFileFromPath("/work/one.pdf", { paneId: "p1", hostId: "h1" });
 const f2 = chatFileFromPath("/work/two.pdf", { paneId: "p1", hostId: "h1" });

 const tools = new ChatTools({
  changed() {},
  siteSupported: async () => true,
  listSites: async () => runningSites,
  openViewer: file => {
   mountedFiles.push(file.path);
   return { element: document.createElement("div"), controls: () => [], onControlsChanged() {}, dispose() {} };
  },
  openSiteViewer: (_pane, _host, siteId) => {
   mountedSites.push(siteId ?? "");
   return { element: document.createElement("div"), controls: () => [], onControlsChanged() {}, dispose() {} };
  },
  read: async () => ({ name: "x", mime: "text/plain", size: 1, dataBase64: "QQ==" }),
  jump() {},
  latest() {},
  reuse() {},
  earlier: async () => false,
  terminalView: { element: termEl, selectTerminal: async () => {} } as never,
 }, { token: "t1" } as never, root);
 doc.body.append(tools.element as unknown as FakeElement);

 tools.restoreState({
  openTabs: [
   { kind: "file", file: f1 },
   { kind: "file", file: f2 },
   { kind: "site", port: 5173, label: "Vite" },
  ],
  activeTabId: fileTabId(f1.path),
 });

 // Only the active tab (f1) should have loaded; f2 and the site tab must not load in the background.
 expect(mountedFiles).toEqual(["/work/one.pdf"]);
 expect(mountedSites).toEqual([]);

 // Switching to the remembered site tab while port 5173 is NOT running shows an honest "not running" message.
 const tabs = findAll(tools.element, ".panel-tab-btn");
 expect(tabs.length).toBe(3);
 tabs[2]!.click();
 await Bun.sleep(15);
 expect(mountedSites).toEqual([]);
 const viewerText = findAll(tools.element, ".panel-viewer-pane")[0]!.all().map(n => n.textContent ?? "").join(" ").toLowerCase();
 expect(viewerText).toContain("not running");
 expect(viewerText).toContain("5173");

 // Now port 5173 comes back; clicking Try again connects to the running site by port.
 runningSites = [{ id: "site-live-1", pane_id: "p1", port: 5173, scheme: "http", host_label: "Vite", started_unix_ms: 1000, source: "process_tree" }];
 const retryBtn = findAll(findAll(tools.element, ".panel-viewer-pane")[0]!, "button").find(b => b.all().map(n => n.textContent ?? "").join(" ").includes("Try again"));
 expect(retryBtn).toBeDefined();
 retryBtn!.click();
 await Bun.sleep(15);
 expect(mountedSites).toEqual(["site-live-1"]);

 // Activating background file tab f2 loads it on demand now.
 tabs[1]!.click();
 expect(mountedFiles).toEqual(["/work/one.pdf", "/work/two.pdf"]);

 tools.dispose();
});

test("start page shows running local sites above files, updates live, opens on tap, and hides section when empty or unauthorized", async () => {
 const { setChatFileSource } = await import("../src/chatFileReader");
 const { ChatTools } = await import("../src/chatTools");
 const { chatFileFromPath } = await import("../src/chatFiles");

 const root = document.createElement("div");
 (root.style as unknown as { removeProperty(): void }).removeProperty = () => {};
 const termEl = document.createElement("div");
 const origSiteChanged = events.siteListChanged.on;
 let fireSiteChanged: ((ev: { token: string; paneId: string; revision: number }) => void) | null = null;
 events.siteListChanged.on = ((cb: (ev: { token: string; paneId: string; revision: number }) => void) => {
  fireSiteChanged = cb;
  return () => { fireSiteChanged = null; };
 }) as typeof events.siteListChanged.on;

 try {
  let sites: Array<{ id: string; pane_id: string; port: number; scheme: "http"; host_label: string; process?: string; started_unix_ms: number; source: "process_tree" }> = [];
  const opened: Array<{ siteId?: string }> = [];

  const tools = new ChatTools({
   changed() {},
   siteSupported: async () => true,
   listSites: async () => sites,
   openSiteViewer: (_p, _h, siteId) => {
    opened.push({ siteId });
    return { element: document.createElement("div"), controls: () => [], onControlsChanged() {}, dispose() {} };
   },
   read: async () => ({ name: "x", mime: "text/plain", size: 1, dataBase64: "QQ==" }),
   jump() {},
   latest() {},
   reuse() {},
   earlier: async () => false,
   terminalView: { element: termEl, selectTerminal: async () => {} } as never,
  }, { token: "t1", paneID: "p1" } as never, root);
  doc.body.append(tools.element as unknown as FakeElement);
  const report = chatFileFromPath("/work/report.pdf", { paneId: "p1", hostId: "h1" });
  tools.setChatFiles([report]);

  // No sites yet -> no sites section rendered.
  tools.openStartPage();
  await Bun.sleep(15);
  expect(findAll(tools.element, ".panel-sites-section").length).toBe(0);

  const original = findAll(tools.element, ".panel-file-thumb")[0]!;
  const photo = chatFileFromPath("/work/photo.png");
  let online = false;
  const bytes = Uint8Array.fromBase64("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=");
  const stat = { size: bytes.length, version: "1", mime: "image/png" };
  setChatFileSource({
   async stat(file) {
    if (file.path !== photo.path) throw new Error("not found");
    return stat;
   },
   async readRange() { throw new Error("not available"); },
   async readAll(file) {
    if (file.path !== photo.path || !online) throw new Error("offline");
    return { ...stat, bytes };
   },
  });
  tools.setChatFiles([photo, { ...report }]);
  await Bun.sleep(0);
  expect(findAll(tools.element, ".cf-thumb-img")).toHaveLength(0);
  online = true;
  const image = findAll(tools.element, ".panel-file-thumb")[0]!;
  expect(findAll(tools.element, ".panel-file-thumb")[1]).toBe(original);

  // A site starts -> live event updates start page and renders it ABOVE the files grid.
  sites = [
   { id: "s-3000", pane_id: "p1", port: 3000, scheme: "http", host_label: "Next.js", process: "node", started_unix_ms: 1000, source: "process_tree" },
  ];
  fireSiteChanged?.({ token: "t1", paneId: "p1", revision: 2 });
  await Bun.sleep(15);

  const sections = findAll(tools.element, ".panel-start-body")[0]!.children;
  const siteIdx = sections.findIndex(el => el.classList.contains("panel-sites-section"));
  const filesIdx = sections.findIndex(el => el.classList.contains("panel-files-grid"));
  expect(siteIdx).toBeGreaterThanOrEqual(0);
  expect(filesIdx).toBeGreaterThan(siteIdx);
  expect(findAll(tools.element, ".panel-file-thumb")[0]).toBe(image);
  const decoded = findAll(tools.element, ".cf-thumb-img");
  expect(decoded).toHaveLength(1);
  // A browser decode error, unlike the offline read above, won't improve on refresh.
  (decoded[0] as unknown as HTMLImageElement).onerror!(new Event("error"));
  expect(findAll(tools.element, ".cf-thumb--icon")).toHaveLength(1);
  tools.setChatFiles([{ ...photo }, { ...report }]);
  await Bun.sleep(0);
  expect(findAll(tools.element, ".cf-thumb-img")).toHaveLength(0);
  expect(findAll(tools.element, ".cf-thumb--icon")).toHaveLength(1);
  tools.setChatFiles([{ ...photo, namedAt: photo.namedAt + 1 }]);
  const refreshed = findAll(tools.element, ".panel-file-thumb");
  expect(refreshed).toHaveLength(1);
  expect(refreshed[0]).not.toBe(image);

  const cards = findAll(tools.element, ".panel-site-card");
  expect(cards.length).toBe(1);
  const cardText = cards[0]!.all().map(n => n.textContent ?? "").join(" ");
  expect(cardText).toContain("Next.js");
  expect(cardText).toContain("3000");

  // One tap opens the site tab.
  cards[0]!.click();
  expect(opened).toEqual([{ siteId: "s-3000" }]);

  // Site stops -> section disappears when returning to start page.
  sites = [];
  fireSiteChanged?.({ token: "t1", paneId: "p1", revision: 3 });
  tools.openStartPage();
  await Bun.sleep(15);
  expect(findAll(tools.element, ".panel-sites-section").length).toBe(0);

  tools.dispose();
 } finally {
  setChatFileSource(null);
  events.siteListChanged.on = origSiteChanged;
 }
});

test("floating controls bar sets accessible label on icon+label Comment button and ships non-overlapping responsive CSS", async () => {
 const { ChatTools } = await import("../src/chatTools");
 const { chatFileFromPath } = await import("../src/chatFiles");
 const css = await Bun.file(new URL("../src/chatTools.css", import.meta.url)).text();

 expect(css).toContain("container-type: inline-size");
 expect(css).toContain("overflow-x: auto");
 expect(css).toContain("flex: 0 0 auto");
 expect(css).toContain("@container (max-width: 440px)");

 const root = document.createElement("div");
 (root.style as unknown as { removeProperty(): void }).removeProperty = () => {};
 const termEl = document.createElement("div");
 const tools = new ChatTools({
  changed() {},
  openViewer: () => ({
   element: document.createElement("div"),
   controls: () => [
    { id: "prev", label: "Previous page", icon: "chevron.left", run() {} },
    { id: "page", label: "Page 1 of 14", icon: "", value: "1 of 14", disabled: true, run() {} },
    { id: "next", label: "Next page", icon: "chevron.right", run() {} },
    { id: "zoom-out", label: "Zoom out", icon: "minus", run() {} },
    { id: "zoom-in", label: "Zoom in", icon: "plus", run() {} },
    { id: "search", label: "Search", icon: "magnifyingglass", run() {} },
    { id: "comment", label: "Comment", icon: "comment", value: "off", run() {} },
    { id: "save", label: "Save", icon: "arrow.down.circle", run() {} },
   ],
   onControlsChanged() {},
   dispose() {},
  }),
  read: async () => ({ name: "x", mime: "text/plain", size: 1, dataBase64: "QQ==" }),
  jump() {},
  latest() {},
  reuse() {},
  earlier: async () => false,
  terminalView: { element: termEl, selectTerminal: async () => {} } as never,
 }, { token: "t1" } as never, root);
 doc.body.append(tools.element as unknown as FakeElement);

 tools.openChatFile(chatFileFromPath("/work/paper.pdf", { paneId: "p1", hostId: "h1" }));
 const floatBar = findAll(tools.element, ".panel-float-controls")[0]!;
 const commentBtn = findAll(floatBar, "button").find(b => b.dataset.controlId === "comment");
 expect(commentBtn).toBeDefined();
 expect(commentBtn!.classList.contains("has-icon-label")).toBe(true);
 expect(commentBtn!.getAttribute("aria-label")).toBe("Comment");
 expect(commentBtn!.title).toBe("Comment");

 tools.dispose();
});

test("ChatFilePreview shows readable messages for empty and unsupported media and cleans up on dispose", async () => {
 const { ChatFilePreview } = await import("../src/chatFilePreview");
 const preview = new ChatFilePreview();

 // 0-byte media shows a readable message without creating a <video> element.
 preview.show("/work/empty.mp4", { name: "empty.mp4", mime: "video/mp4", size: 0, dataBase64: "", mediaUrl: "http://127.0.0.1:41234/sec/tok" });
 expect(findAll(preview.element, "video")).toHaveLength(0);
 const emptyNotice = findAll(preview.element, ".cfp-media-error")[0];
 expect(emptyNotice?.textContent).toBe("This file is empty and cannot be played.");

 // Decode failure (code 3) shows the codec/damaged message.
 preview.show("/work/broken.mp4", { name: "broken.mp4", mime: "video/mp4", size: 128, dataBase64: "", mediaUrl: "http://127.0.0.1:41234/sec/tok2" });
 const video = findAll(preview.element, "video")[0] as unknown as FakeElement & {
  error?: { code: number };
  pause?: () => void;
  load?: () => void;
  dispatchEvent: (e: Event) => boolean;
 };
 expect(video).toBeDefined();
 video.error = { code: 3 };
 video.dispatchEvent(new Event("error"));
 const errNotice = findAll(preview.element, ".cfp-media-error")[0];
 expect(errNotice?.textContent).toBe("Cannot play this media file. The format or codec may not be supported, or the file may be damaged.");

 // A file that is gone (404 -> MEDIA_ERR_SRC_NOT_SUPPORTED / code 4) looks the same as an unsupported format, so the message names both.
 preview.show("/work/gone.mp4", { name: "gone.mp4", mime: "video/mp4", size: 128, dataBase64: "", mediaUrl: "http://127.0.0.1:41234/sec/gone" });
 const gone = findAll(preview.element, "video")[0] as unknown as FakeElement & {
  error?: { code: number };
  dispatchEvent: (e: Event) => boolean;
 };
 expect(gone).toBeDefined();
 gone.error = { code: 4 };
 gone.dispatchEvent(new Event("error"));
 const goneNotice = findAll(preview.element, ".cfp-media-error")[0];
 expect(goneNotice?.textContent).toBe("Cannot play this media file. Its format may not be supported, or the file is no longer there.");

 // dispose() pauses, clears src, and calls load() on active media, ignoring late errors.
 preview.show("/work/live.mp4", { name: "live.mp4", mime: "video/mp4", size: 512, dataBase64: "", mediaUrl: "http://127.0.0.1:41234/sec/tok3" });
 const live = findAll(preview.element, "video")[0] as unknown as FakeElement & {
  src?: string;
  pause?: () => void;
  load?: () => void;
  dispatchEvent: (e: Event) => boolean;
 };
 let paused = 0;
 let loaded = 0;
 live.pause = () => { paused++; };
 live.load = () => { loaded++; };
 preview.dispose();
 expect(paused).toBe(1);
 expect(loaded).toBe(1);
 expect(live.getAttribute("src")).toBeNull();
 live.dispatchEvent(new Event("error"));
 expect(findAll(preview.element, ".cfp-media-error")).toHaveLength(0);
});

test("a running site's card shows that site again after another port was typed into its tab", async () => {
 const { ChatTools } = await import("../src/chatTools");
 const root = document.createElement("div");
 (root.style as unknown as { removeProperty(): void }).removeProperty = () => {};
 const opened: string[] = [];
 let report: ((host: string | null, port?: number, siteId?: string) => void) | undefined;
 const tools = new ChatTools({
  changed() {},
  siteSupported: async () => true,
  listSites: async () => [
   { id: "s1", pane_id: "p1", port: 3000, scheme: "http", host_label: "Shop", started_unix_ms: 1, source: "process_tree" },
  ],
  openSiteViewer: (_pane, _host, siteId, opts) => {
   opened.push(siteId ?? "");
   report = opts?.onSiteChanged;
   return { element: document.createElement("div"), controls: () => [], onControlsChanged() {}, dispose() {} };
  },
  read: async () => ({ name: "a.txt", mime: "text/plain", size: 1, dataBase64: "" }),
  jump() {},
  latest() {},
  reuse() {},
  earlier: async () => false,
  terminalView: { element: document.createElement("div"), setVisible() {}, dispose() {}, selectedTerminalID: undefined, restoreTerminal() {} } as unknown as ChatToolTerminals,
 }, { token: "t1", paneID: "p1", name: "agent", heading: "agent", guest: false, cwd: "/work" } as unknown as AgentView, root);
 const press = async () => {
  tools.openStartPage();
  await new Promise(r => setTimeout(r, 20));
  findAll(tools.element, ".panel-site-card")[0]!.click();
 };
 await press();
 report!(null, 3000);
 await press();
 expect(opened).toEqual(["s1"]);
 report!(null, 9000);
 await press();
 expect(opened).toEqual(["s1", "s1"]);
 // A tab an agent opened learns its port from its site, which gets a new id when its server restarts.
 const agentOpens = () => tools.openBrowser({ siteId: "s2" });
 agentOpens();
 report!(null, 4000, "s2");
 agentOpens();
 report!(null, 4000, "s2-restarted");
 agentOpens();
 expect(opened).toEqual(["s1", "s1", "s2"]);
 report!(null, 9000, "s3");
 agentOpens();
 expect(opened).toEqual(["s1", "s1", "s2", "s2"]);
 // One whose site was gone before it showed has another site in its place.
 const gone = () => tools.openBrowser({ siteId: "s5" });
 gone();
 report!(null, 3000, "s1");
 gone();
 expect(opened.slice(4)).toEqual(["s5", "s5"]);
 tools.dispose();
});

test("A page an agent asks for takes the open one's place only when the user agrees", async () => {
 const { ChatTools } = await import("../src/chatTools");
 const root = document.createElement("div");
 (root.style as unknown as { removeProperty(): void }).removeProperty = () => {};
 const closed: string[] = [];
 const answer: Record<string, (open: boolean) => void> = {};
 const tools = new ChatTools({
  changed() {},
  siteSupported: async () => true,
  listSites: async () => [],
  openSiteViewer: (_pane, _host, _siteId, opts) => {
   const url = opts?.initialUrl ?? "";
   answer[url] = open => opts?.onAgentAnswered?.(open);
   if (url) opts?.onSiteChanged?.(new URL(url).host);
   return { element: document.createElement("div"), controls: () => [], onControlsChanged() {}, dispose: () => { closed.push(url); } };
  },
  read: async () => ({ name: "a.txt", mime: "text/plain", size: 1, dataBase64: "" }),
  jump() {},
  latest() {},
  reuse() {},
  earlier: async () => false,
  terminalView: { element: document.createElement("div"), setVisible() {}, dispose() {}, selectedTerminalID: undefined, restoreTerminal() {} } as unknown as ChatToolTerminals,
 }, { token: "t1", paneID: "p1", name: "agent", heading: "agent", guest: false, cwd: "/work" } as unknown as AgentView, root);
 const ask = (url: string) => tools.openBrowser({ initialUrl: url, agentOpened: { agentName: "agent" }, focus: false });
 const titles = () => findAll(tools.element, ".panel-tab-label").map(n => n.textContent);
 // The web app can show no site instead: a refused request with nothing behind it closes.
 const { actions } = tools as unknown as { actions: { sitesNeedApp?: boolean } };
 actions.sitesNeedApp = true;
 ask("https://z.example/");
 expect(titles()).toEqual(["z.example"]);
 answer["https://z.example/"]!(false);
 expect(titles()).toEqual([]);
 expect(closed.splice(0)).toEqual(["https://z.example/"]);
 actions.sitesNeedApp = false;
 ask("https://a.example/");
 answer["https://a.example/"]!(true);
 // Refused: the open page is back, never closed. A second request replaces only the first one.
 ask("https://b.example/");
 ask("https://c.example/");
 expect(closed).toEqual(["https://b.example/"]);
 answer["https://c.example/"]!(false);
 expect(closed).toEqual(["https://b.example/", "https://c.example/"]);
 expect(titles()).toEqual(["a.example"]);
 // Agreed: only now does the open page close.
 ask("https://d.example/");
 expect(closed).not.toContain("https://a.example/");
 answer["https://d.example/"]!(true);
 expect(closed).toContain("https://a.example/");
 expect(titles()).toEqual(["d.example"]);
 // Closing a request closes what it hides too.
 ask("https://e.example/");
 tools.dispose();
 expect(closed.slice(-2).sort()).toEqual(["https://d.example/", "https://e.example/"]);
});

test("Running locally cards hide duplicate localhost:port second line when title already matches", async () => {
 const { ChatTools } = await import("../src/chatTools");
 const root = document.createElement("div");
 (root.style as unknown as { removeProperty(): void }).removeProperty = () => {};
 const termEl = document.createElement("div");
 const tools = new ChatTools({
  changed() {},
  siteSupported: async () => true,
  listSites: async () => [
   { id: "s1", pane_id: "p1", port: 5055, scheme: "http", host_label: "localhost:5055", started_unix_ms: 1, source: "process_tree" },
   { id: "s2", pane_id: "p1", port: 5080, scheme: "http", host_label: "Django Admin", started_unix_ms: 2, source: "process_tree" },
  ],
  read: async () => ({ name: "a.txt", mime: "text/plain", size: 1, dataBase64: "" }),
  jump() {},
  latest() {},
  reuse() {},
  earlier: async () => false,
  terminalView: { element: termEl, setVisible() {}, dispose() {}, selectedTerminalID: undefined, restoreTerminal() {} } as unknown as ChatToolTerminals,
 }, { token: "t1", paneID: "p1", name: "agent", heading: "agent", guest: false, cwd: "/work" } as unknown as AgentView, root);

 tools.openStartPage();
 await new Promise(r => setTimeout(r, 20));
 const cards = findAll(tools.element, ".panel-site-card");
 expect(cards.length).toBe(2);
 // First card: title is already localhost:5055 -> no duplicate second line.
 expect(findAll(cards[0]!, ".panel-site-name")[0]?.textContent).toBe("localhost:5055");
 expect(findAll(cards[0]!, ".panel-site-port")).toHaveLength(0);
 // Second card: title is Django Admin -> shows localhost:5080 second line.
 expect(findAll(cards[1]!, ".panel-site-name")[0]?.textContent).toBe("Django Admin");
 expect(findAll(cards[1]!, ".panel-site-port")[0]?.textContent).toBe("localhost:5080");
 tools.dispose();
});

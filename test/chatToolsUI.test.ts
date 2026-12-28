import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { FakeDocument, FakeElement } from "./fakeDom";
import { Desk, events } from "../src/mygo";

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
 Object.assign(G, saved);
 Desk.cancelChatFilePreview = origCancelPreview;
 Desk.releaseChatMedia = origReleaseMedia;
 events.chatFileProgress.on = origProgressOn;
});

test("ChatTools hides browser bar for non-HTML files and shows open-document tabs + contextual footer", async () => {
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
 expect(findAll(previewPane, ".tool-doctab").length).toBe(1);
 const footerName = () => findAll(previewPane, ".tool-footer")[0]?.querySelector(".tool-name")?.textContent ?? "";
 expect(footerName()).toContain("TS");
 expect(footerName()).toContain("2 lines");

 // Non-HTML previews keep a reload control in the footer.
 const footerEl = findAll(previewPane, ".tool-footer")[0]!;
 const reloadBtn = findAll(footerEl, "button[aria-label=\"Reload from machine\"]")[0];
 expect(reloadBtn).toBeDefined();
 reloadBtn!.click();
 await Bun.sleep(1);
 expect(readPaths).toEqual(["/work/app.ts", "/work/app.ts"]);

 await tools.read("/work/pic.png");
 expect(previewPane.querySelector(".tool-strip")).toBeNull();
 const tabs = findAll(previewPane, ".tool-doctab");
 expect(tabs.length).toBe(2);
 expect(tabs[0]?.textContent).toBe("pic.png");
 expect(tabs[0]?.getAttribute("role")).toBe("tab");
 expect(tabs[0]?.getAttribute("aria-selected")).toBe("true");
 expect(tabs[1]?.textContent).toBe("app.ts");
 expect(tabs[1]?.getAttribute("role")).toBe("tab");
 expect(tabs[1]?.getAttribute("aria-selected")).toBe("false");

 // Clicking the second open-document tab switches back to app.ts
 tabs[1]!.click();
 expect(footerName()).toContain("TS");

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

test("ChatFilePreview shows readable messages for empty and unsupported media and cleans up on dispose", async () => {
 const { ChatFilePreview } = await import("../src/chatFilePreview");
 const preview = new ChatFilePreview();

 // 0-byte media shows a readable message without creating a <video> element.
 preview.show("/work/empty.mp4", { name: "empty.mp4", mime: "video/mp4", size: 0, dataBase64: "", mediaUrl: "http://127.0.0.1:41234/sec/tok" });
 expect(findAll(preview.element, "video")).toHaveLength(0);
 const emptyNotice = findAll(preview.element, ".cfp-media-error")[0];
 expect(emptyNotice?.textContent).toBe("This file is empty and cannot be played.");

 // Unsupported codec / broken file replaces the player with a readable message.
 preview.show("/work/broken.mp4", { name: "broken.mp4", mime: "video/mp4", size: 128, dataBase64: "", mediaUrl: "http://127.0.0.1:41234/sec/tok2" });
 const video = findAll(preview.element, "video")[0] as unknown as FakeElement & {
  error?: { code: number };
  pause?: () => void;
  load?: () => void;
  dispatchEvent: (e: Event) => boolean;
 };
 expect(video).toBeDefined();
 video.error = { code: 4 };
 video.dispatchEvent(new Event("error"));
 const errNotice = findAll(preview.element, ".cfp-media-error")[0];
 expect(errNotice?.textContent).toBe("Cannot play this media file. The format or codec may not be supported, or the file may be damaged.");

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

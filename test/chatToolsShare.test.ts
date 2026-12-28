import { afterEach, beforeEach, expect, test } from "bun:test";
import { FakeDocument, FakeElement } from "./fakeDom";
import { Desk, events, type AgentView } from "../src/mygo";
import type { ChatToolTerminals } from "../src/chatToolTerminals";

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

const TINY_PNG_BYTES = new Uint8Array([
 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
 0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
 0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xde, 0x00, 0x00, 0x00,
 0x0c, 0x49, 0x44, 0x41, 0x54, 0x08, 0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0x00,
 0x00, 0x03, 0x01, 0x01, 0x00, 0x18, 0xdd, 0x8d, 0xb0, 0x00, 0x00, 0x00,
 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);
const TINY_PNG_B64 = Buffer.from(TINY_PNG_BYTES).toString("base64");

function findAll(root: unknown, selector: string): FakeElement[] {
 return (root as FakeElement).all().filter(n => n !== root && n.matches(selector));
}

let doc: FakeDocument;
const origCancelPreview = Desk.cancelChatFilePreview;
const origReleaseMedia = Desk.releaseChatMedia;
const origProgressOn = events.chatFileProgress.on;

function dismissAllToasts() {
 for (const n of doc.body.all()) {
  if (n.getAttribute("aria-label") === "Dismiss") n.click();
 }
}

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
 Desk.cancelChatFilePreview = async () => {};
 Desk.releaseChatMedia = async () => {};
 events.chatFileProgress.on = () => () => {};
});

afterEach(() => {
 dismissAllToasts();
 Object.assign(G, saved);
 Desk.cancelChatFilePreview = origCancelPreview;
 Desk.releaseChatMedia = origReleaseMedia;
 events.chatFileProgress.on = origProgressOn;
});

test("top Share on an open PNG file tab shares the real File with original filename and MIME without re-fetching", async () => {
 const { ChatTools } = await import("../src/chatTools");
 const { chatFileFromPath, setChatFileSource } = await import("../src/chatFiles");
 const origNav = globalThis.navigator;
 const origCreateObjUrl = URL.createObjectURL;
 const origRevokeObjUrl = URL.revokeObjectURL;

 const shareCalls: ShareData[] = [];
 const clipboardWrites: string[] = [];
 let readCalls = 0;

 Object.defineProperty(globalThis, "navigator", {
  configurable: true,
  value: {
   canShare: (data: ShareData) => Array.isArray(data.files) && data.files.length > 0,
   share: async (data: ShareData) => { shareCalls.push(data); },
   clipboard: { writeText: async (text: string) => { clipboardWrites.push(text); } },
  },
 });
 URL.createObjectURL = () => "blob:png-viewer";
 URL.revokeObjectURL = () => {};

 setChatFileSource({
  async stat() { return { size: TINY_PNG_BYTES.length, mime: "image/png", version: "v1" }; },
  async readRange() {
   readCalls++;
   return { bytes: TINY_PNG_BYTES, size: TINY_PNG_BYTES.length, eof: true, version: "v1" };
  },
 });

 try {
  const root = document.createElement("div");
  (root.style as unknown as { removeProperty(): void }).removeProperty = () => {};
  const termEl = document.createElement("div");
  const tools = new ChatTools({
   changed() {},
   read: async () => ({ name: "unused", mime: "text/plain", size: 0, dataBase64: "" }),
   jump() {},
   latest() {},
   reuse() {},
   earlier: async () => false,
   terminalView: { element: termEl, setVisible() {}, dispose() {}, selectedTerminalID: undefined, restoreTerminal() {} } as unknown as ChatToolTerminals,
  }, { token: "t1", paneID: "p1", name: "agent", heading: "agent", guest: false, cwd: "/work" } as unknown as AgentView, root);
  document.body.append(tools.element);

  const file = chatFileFromPath("/workspace/out/revenue_chart.png", {
   paneId: "p1",
   hostId: "h1",
   viewToken: "t1",
   size: TINY_PNG_BYTES.length,
  });
  expect(file.title).toBe("Revenue chart");
  tools.openChatFile(file);
  await new Promise(r => setTimeout(r, 25));
  expect(readCalls).toBe(1);

  const shareBtn = findAll(tools.element, 'button[aria-label="Share"]')[0];
  expect(shareBtn).toBeDefined();
  shareBtn!.click();
  await new Promise(r => setTimeout(r, 25));

  expect(shareCalls).toHaveLength(1);
  expect(shareCalls[0]!.text).toBeUndefined();
  expect(shareCalls[0]!.files).toHaveLength(1);
  const shared = shareCalls[0]!.files![0]!;
  expect(shared.name).toBe("revenue_chart.png");
  expect(shared.type).toBe("image/png");
  expect(new Uint8Array(await shared.arrayBuffer())).toEqual(TINY_PNG_BYTES);
  expect(readCalls).toBe(1);
  expect(clipboardWrites).toHaveLength(0);
  tools.dispose();
 } finally {
  setChatFileSource(null);
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: origNav });
  URL.createObjectURL = origCreateObjUrl;
  URL.revokeObjectURL = origRevokeObjUrl;
 }
});

test("top Share on machine-file and attachment preview tabs shares real File bytes from loaded data", async () => {
 const { ChatTools } = await import("../src/chatTools");
 const origNav = globalThis.navigator;
 const shareCalls: ShareData[] = [];
 const clipboardWrites: string[] = [];
 let attachmentSaveCalls = 0;

 Object.defineProperty(globalThis, "navigator", {
  configurable: true,
  value: {
   canShare: (data: ShareData) => Array.isArray(data.files) && data.files.length > 0,
   share: async (data: ShareData) => { shareCalls.push(data); },
   clipboard: { writeText: async (text: string) => { clipboardWrites.push(text); } },
  },
 });

 try {
  const root = document.createElement("div");
  (root.style as unknown as { removeProperty(): void }).removeProperty = () => {};
  const termEl = document.createElement("div");
  const tools = new ChatTools({
   changed() {},
   read: async () => ({
    name: "chart_preview.png",
    mime: "image/png",
    size: TINY_PNG_BYTES.length,
    dataBase64: TINY_PNG_B64,
   }),
   jump() {},
   latest() {},
   reuse() {},
   earlier: async () => false,
   terminalView: { element: termEl, setVisible() {}, dispose() {}, selectedTerminalID: undefined, restoreTerminal() {} } as unknown as ChatToolTerminals,
  }, { token: "t1", paneID: "p1", name: "agent", heading: "agent", guest: false, cwd: "/work" } as unknown as AgentView, root);
  document.body.append(tools.element);

  // 1. Machine-file preview tab.
  await tools.read("/workspace/out/chart_preview.png");
  findAll(tools.element, 'button[aria-label="Share"]')[0]!.click();
  await new Promise(r => setTimeout(r, 20));

  expect(shareCalls).toHaveLength(1);
  expect(shareCalls[0]!.text).toBeUndefined();
  const machineFile = shareCalls[0]!.files![0]!;
  expect(machineFile.name).toBe("chart_preview.png");
  expect(machineFile.type).toBe("image/png");
  expect(new Uint8Array(await machineFile.arrayBuffer())).toEqual(TINY_PNG_BYTES);

  // 2. Attachment preview tab (shares loaded File bytes instead of bypassing to attachment.save).
  await tools.read("receipt-photo.png", {
   key: "att-1",
   name: "receipt-photo.png",
   load: async () => ({
    name: "receipt-photo.png",
    mime: "image/png",
    size: TINY_PNG_BYTES.length,
    dataBase64: TINY_PNG_B64,
   }),
   save: async () => { attachmentSaveCalls++; },
  });
  findAll(tools.element, 'button[aria-label="Share"]')[0]!.click();
  await new Promise(r => setTimeout(r, 20));

  expect(shareCalls).toHaveLength(2);
  const attFile = shareCalls[1]!.files![0]!;
  expect(attFile.name).toBe("receipt-photo.png");
  expect(attFile.type).toBe("image/png");
  expect(new Uint8Array(await attFile.arrayBuffer())).toEqual(TINY_PNG_BYTES);
  expect(attachmentSaveCalls).toBe(0);
  expect(clipboardWrites).toHaveLength(0);
  tools.dispose();
 } finally {
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: origNav });
 }
});

test("top Share falls back to file download when Web Share is unsupported and treats AbortError cancellation cleanly", async () => {
 const { ChatTools } = await import("../src/chatTools");
 const { chatFileFromPath, setChatFileSource } = await import("../src/chatFiles");
 const origNav = globalThis.navigator;
 const origCreateObjUrl = URL.createObjectURL;
 const origRevokeObjUrl = URL.revokeObjectURL;

 const downloaded: Array<{ blob: Blob; download: string }> = [];
 const clipboardWrites: string[] = [];
 const origAppend = doc.body.append.bind(doc.body);
 let lastBlob: Blob | null = null;
 doc.body.append = (...nodes: unknown[]) => {
  for (const n of nodes) {
   const el = n as FakeElement & { download?: string };
   if (el?.tagName === "a" && lastBlob) {
    downloaded.push({ blob: lastBlob, download: el.download ?? "" });
    lastBlob = null;
   }
  }
  return origAppend(...(nodes as FakeElement[]));
 };
 URL.createObjectURL = (blob: Blob) => {
  lastBlob = blob;
  return "blob:download-fallback";
 };
 URL.revokeObjectURL = () => {};

 setChatFileSource({
  async stat() { return { size: TINY_PNG_BYTES.length, mime: "image/png", version: "v1" }; },
  async readRange() {
   return { bytes: TINY_PNG_BYTES, size: TINY_PNG_BYTES.length, eof: true, version: "v1" };
  },
 });

 try {
  const root = document.createElement("div");
  (root.style as unknown as { removeProperty(): void }).removeProperty = () => {};
  const termEl = document.createElement("div");
  const tools = new ChatTools({
   changed() {},
   read: async () => ({ name: "unused", mime: "text/plain", size: 0, dataBase64: "" }),
   jump() {},
   latest() {},
   reuse() {},
   earlier: async () => false,
   terminalView: { element: termEl, setVisible() {}, dispose() {}, selectedTerminalID: undefined, restoreTerminal() {} } as unknown as ChatToolTerminals,
  }, { token: "t1", paneID: "p1", name: "agent", heading: "agent", guest: false, cwd: "/work" } as unknown as AgentView, root);
  document.body.append(tools.element);

  const file = chatFileFromPath("/workspace/out/fallback_shot.png", {
   paneId: "p1",
   hostId: "h1",
   viewToken: "t1",
   size: TINY_PNG_BYTES.length,
  });
  tools.openChatFile(file);
  await new Promise(r => setTimeout(r, 25));

  // 1. Web Share file sharing unsupported -> downloads actual PNG blob, no clipboard path, no alert.
  Object.defineProperty(globalThis, "navigator", {
   configurable: true,
   value: {
    canShare: () => false,
    share: async () => { throw new Error("should not be called when canShare is false"); },
    clipboard: { writeText: async (text: string) => { clipboardWrites.push(text); } },
   },
  });
  findAll(tools.element, 'button[aria-label="Share"]')[0]!.click();
  await new Promise(r => setTimeout(r, 25));

  expect(downloaded).toHaveLength(1);
  expect(downloaded[0]!.download).toBe("fallback_shot.png");
  expect(downloaded[0]!.blob.type).toBe("image/png");
  expect(new Uint8Array(await downloaded[0]!.blob.arrayBuffer())).toEqual(TINY_PNG_BYTES);
  expect(clipboardWrites).toHaveLength(0);
  expect(doc.body.all().filter(n => n.getAttribute("role") === "alert" && n.shown())).toHaveLength(0);

  // 2. User cancels native share sheet (AbortError) -> no download fallback, no error alert.
  Object.defineProperty(globalThis, "navigator", {
   configurable: true,
   value: {
    canShare: () => true,
    share: async () => { throw new DOMException("Share canceled", "AbortError"); },
    clipboard: { writeText: async (text: string) => { clipboardWrites.push(text); } },
   },
  });
  findAll(tools.element, 'button[aria-label="Share"]')[0]!.click();
  await new Promise(r => setTimeout(r, 25));

  expect(downloaded).toHaveLength(1);
  expect(clipboardWrites).toHaveLength(0);
  expect(doc.body.all().filter(n => n.getAttribute("role") === "alert" && n.shown())).toHaveLength(0);
  tools.dispose();
 } finally {
  setChatFileSource(null);
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: origNav });
  URL.createObjectURL = origCreateObjUrl;
  URL.revokeObjectURL = origRevokeObjUrl;
 }
});

test("top Share surfaces read/size failures as an alert without sharing raw path or copying clipboard", async () => {
 const { ChatTools } = await import("../src/chatTools");
 const { chatFileFromPath, setChatFileSource, shareChatFile } = await import("../src/chatFiles");
 const origNav = globalThis.navigator;
 const shareCalls: ShareData[] = [];
 const clipboardWrites: string[] = [];

 Object.defineProperty(globalThis, "navigator", {
  configurable: true,
  value: {
   canShare: () => true,
   share: async (data: ShareData) => { shareCalls.push(data); },
   clipboard: { writeText: async (text: string) => { clipboardWrites.push(text); } },
  },
 });

 setChatFileSource({
  async stat() { return { size: 50 * 1024 * 1024, mime: "image/png", version: "v1" }; },
  async readRange() { throw new Error("should not read oversized file"); },
 });

 try {
  const root = document.createElement("div");
  (root.style as unknown as { removeProperty(): void }).removeProperty = () => {};
  const termEl = document.createElement("div");
  const tools = new ChatTools({
   changed() {},
   read: async () => ({ name: "unused", mime: "text/plain", size: 0, dataBase64: "" }),
   jump() {},
   latest() {},
   reuse() {},
   earlier: async () => false,
   openViewer: () => ({
    element: document.createElement("div"),
    controls: () => [{ id: "save", label: "Save", icon: "arrow.down.circle", run() {} }],
    onControlsChanged() {},
    dispose() {},
   }),
   terminalView: { element: termEl, setVisible() {}, dispose() {}, selectedTerminalID: undefined, restoreTerminal() {} } as unknown as ChatToolTerminals,
  }, { token: "t1", paneID: "p1", name: "agent", heading: "agent", guest: false, cwd: "/work" } as unknown as AgentView, root);
  document.body.append(tools.element);

  const oversized = chatFileFromPath("/workspace/out/huge.png", {
   paneId: "p1",
   hostId: "h1",
   viewToken: "t1",
   size: 50 * 1024 * 1024,
  });
  tools.openChatFile(oversized);
  findAll(tools.element, 'button[aria-label="Share"]')[0]!.click();
  await new Promise(r => setTimeout(r, 25));

  expect(shareCalls).toHaveLength(0);
  expect(clipboardWrites).toHaveLength(0);
  const alerts = doc.body.all().filter(n => n.getAttribute("role") === "alert" && n.shown()).map(n => n.text());
  expect(alerts.some(text => text.includes("larger than the 10.0 MB viewer limit"))).toBe(true);

  // Direct shareChatFile also enforces FILE_SIZE_LIMITS on pre-loaded bytes and secret titles.
  const secretTitleFile = chatFileFromPath("/workspace/out/safe.txt", { title: ".env" });
  await expect(shareChatFile(secretTitleFile, new Uint8Array([1, 2, 3]))).rejects.toThrow("Secret files cannot be shared.");
  tools.dispose();
 } finally {
  setChatFileSource(null);
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: origNav });
 }
});

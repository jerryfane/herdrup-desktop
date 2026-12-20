import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
 fileExtensionBadge,
 forgetAttachmentImages,
 renderAttachmentStrip,
 syncAttachmentStripFind,
} from "../src/chatAttachmentStrip";
import type { PromptFile } from "../src/chatAttachments";
import type { LightboxItem } from "../src/chatReplyImage";
import { FakeDocument } from "./fakeDom";

describe("7B chatAttachmentStrip", () => {
 const originalDocument = globalThis.document;
 let doc: FakeDocument;

 beforeEach(() => {
  doc = new FakeDocument();
  globalThis.document = doc as unknown as Document;
  forgetAttachmentImages();
 });
 afterEach(() => {
  forgetAttachmentImages();
  globalThis.document = originalDocument;
 });

 const flush = () => Bun.sleep(5);

 test("fileExtensionBadge extracts uppercase extension or FILE fallback", () => {
  expect(fileExtensionBadge("frame-trace.json")).toBe("JSON");
  expect(fileExtensionBadge("hud-notes.md")).toBe("MD");
  expect(fileExtensionBadge("README")).toBe("FILE");
 });

 test("caps visible slots at 3 with +N overflow tile that expands and collapses", () => {
  const files: PromptFile[] = [
   { name: "shot1.png", isImage: true, messageID: "gram-1" },
   { name: "shot2.png", isImage: true, messageID: "gram-2" },
   { name: "shot3.png", isImage: true, messageID: "gram-3" },
   { name: "trace.json", isImage: false, messageID: "gram-4" },
   { name: "notes.md", isImage: false, messageID: "gram-5" },
  ];
  const strip = renderAttachmentStrip(files, {
   cacheScope: "m1",
   loadImage: async id => `data:image/png;base64,${id}`,
   openFile: async () => {},
  });

  expect(strip.dataset.expanded).toBe("false");
  const overflow = [...strip.querySelectorAll<HTMLButtonElement>("button")].filter(b => b.className.includes("chat-att-overflow"));
  expect(overflow.length).toBe(2);
  const more = strip.querySelector<HTMLButtonElement>(".chat-att-more")!;
  expect(more).toBeTruthy();
  expect((more as unknown as { text(): string }).text()).toContain("+2");
  expect(more.getAttribute("aria-expanded")).toBe("false");

  more.click();
  expect(strip.dataset.expanded).toBe("true");
  expect(more.getAttribute("aria-expanded")).toBe("true");
  expect((more as unknown as { text(): string }).text()).toBe("Less");

  more.click();
  expect(strip.dataset.expanded).toBe("false");
  expect(more.getAttribute("aria-expanded")).toBe("false");
  expect((more as unknown as { text(): string }).text()).toContain("+2");
 });

 test("clicking an image opens 1C viewer with all ready prompt images starting at the tapped index", async () => {
  const files: PromptFile[] = [
   { name: "first.png", isImage: true, messageID: "gram-img1" },
   { name: "notes.md", isImage: false, messageID: "gram-doc1" },
   { name: "second.png", isImage: true, messageID: "gram-img2" },
   { name: "pending.png", isImage: true, messageID: "" },
  ];
  let opened: { items: readonly LightboxItem[]; startIndex: number } | null = null;
  const strip = renderAttachmentStrip(files, {
   cacheScope: "m1",
   loadImage: async id => `data:image/png;base64,${id}`,
   openFile: async () => {},
   openLightbox: (items, startIndex) => { opened = { items, startIndex }; },
  });
  await flush();

  const thumbs = [...strip.querySelectorAll<HTMLButtonElement>("button")].filter(b => b.className.includes("chat-att-thumb"));
  expect(thumbs.length).toBe(3);
  // Pending image stays disabled with Upload not complete title.
  expect(thumbs[2]!.disabled).toBe(true);
  expect(thumbs[2]!.title).toBe("Upload not complete");

  // Clicking the second ready image opens viewer at index 1 of [first.png, second.png].
  thumbs[1]!.click();
  expect(opened).not.toBeNull();
  expect(opened!.startIndex).toBe(1);
  expect(opened!.items.map(i => i.name)).toEqual(["first.png", "second.png"]);
 });

 test("failed image thumbnail degrades to a neutral file tile that opens via openFile", async () => {
  const openedFiles: string[] = [];
  const strip = renderAttachmentStrip(
   [{ name: "broken.png", isImage: true, messageID: "gram-bad" }],
   {
    cacheScope: "m1",
    loadImage: async () => { throw new Error("decode failed"); },
    openFile: async id => { openedFiles.push(id); },
   },
  );
  await flush();

  const tile = strip.querySelector<HTMLButtonElement>(".chat-att-file")!;
  expect(tile).toBeTruthy();
  expect(tile.dataset.state).toBe("fallback");
  expect(tile.querySelector(".chat-att-ext")?.textContent).toBe("PNG");
  expect(tile.querySelector(".chat-att-name")?.textContent).toBe("broken.png");

  tile.click();
  await flush();
  expect(openedFiles).toEqual(["gram-bad"]);
 });

 test("oversized image thumbnail ('too large for a thumbnail') degrades to a neutral file tile", async () => {
  const openedFiles: string[] = [];
  const strip = renderAttachmentStrip(
   [{ name: "shot.png", isImage: true, messageID: "gram-big" }],
   {
    cacheScope: "m1",
    loadImage: async () => { throw new Error("shot.png is too large for a thumbnail"); },
    openFile: async id => { openedFiles.push(id); },
   },
  );
  await flush();

  const tile = strip.querySelector<HTMLButtonElement>(".chat-att-file")!;
  expect(tile).toBeTruthy();
  expect(tile.dataset.state).toBe("fallback");
  expect(tile.querySelector(".chat-att-ext")?.textContent).toBe("PNG");
  expect(tile.querySelector(".chat-att-name")?.textContent).toBe("shot.png");

  tile.click();
  await flush();
  expect(openedFiles).toEqual(["gram-big"]);
 });

 test("syncAttachmentStripFind expands collapsed strip when overflow item matches search and collapses after", () => {
  const transcript = document.createElement("div");
  const files: PromptFile[] = [
   { name: "a.png", isImage: true, messageID: "gram-1" },
   { name: "b.png", isImage: true, messageID: "gram-2" },
   { name: "c.png", isImage: true, messageID: "gram-3" },
   { name: "secret-trace.json", isImage: false, messageID: "gram-4" },
  ];
  const strip = renderAttachmentStrip(files, {
   cacheScope: "m1",
   loadImage: async id => `data:image/png;base64,${id}`,
   openFile: async () => {},
  });
  transcript.append(strip);

  const overflowBtn = [...strip.querySelectorAll<HTMLButtonElement>("button")].find(b => b.className.includes("chat-att-overflow"))!;
  const overflowName = overflowBtn.querySelector(".chat-att-name")!;
  const mark = document.createElement("mark");
  mark.className = "pane-find-hit";
  mark.textContent = "secret";
  overflowName.replaceChildren(mark);

  syncAttachmentStripFind(transcript);
  expect(strip.dataset.expanded).toBe("true");
  expect(strip.dataset.findExpanded).toBe("true");

  overflowName.replaceChildren();
  overflowName.textContent = "secret-trace.json";
  syncAttachmentStripFind(transcript);
  expect(strip.dataset.expanded).toBe("false");
 });
});

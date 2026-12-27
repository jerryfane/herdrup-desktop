import { afterEach, beforeEach, expect, test } from "bun:test";
import { composerAttachment } from "../src/composer";
import type { GramAttachment } from "../src/mygo";
import { FakeDocument, FakeElement } from "./fakeDom";

const originalDocument = globalThis.document;
let doc: FakeDocument;

beforeEach(() => {
 doc = new FakeDocument();
 globalThis.document = doc as unknown as Document;
});

afterEach(() => {
 globalThis.document = originalDocument;
});

function sampleAttachment(overrides: Partial<GramAttachment> = {}): GramAttachment {
 return {
  path: "/tmp/shot.png",
  name: "shot.png",
  mime: "image/png",
  isImage: true,
  size: 12000,
  state: "ready",
  label: "12 KB · Ready",
  fraction: 0,
  determinate: false,
  indeterminate: false,
  failed: false,
  thumbnail: "data:image/jpeg;base64,AAAA",
  ...overrides,
 };
}

test("2A image attachment renders 56x56 thumbnail tile with corner remove badge", () => {
 let removed = 0;
 const node = composerAttachment(sampleAttachment(), false, () => { removed++; }, () => {}) as unknown as FakeElement;
 expect(node.classList.contains("gchip-image")).toBe(true);
 const img = node.querySelector("img.gchip-thumb-img");
 expect(img?.src).toBe("data:image/jpeg;base64,AAAA");
 expect(img?.alt).toBe("shot.png");

 const remove = node.querySelector("button.gchip-remove")!;
 expect(remove.getAttribute("aria-label")).toBe("Remove shot.png");
 expect(remove.disabled).toBe(false);
 remove.click();
 expect(removed).toBe(1);
});

test("an attached picture's viewer shows the full image where the thumbnail is a small copy (#1205)", async () => {
 const node = composerAttachment(sampleAttachment(), false, () => {}, () => {}, async () => "data:image/png;base64,FULL") as unknown as FakeElement;
 node.querySelector(".gchip-thumb")!.click();
 const shown = doc.body.querySelector("img.chat-reply-image-lightbox-img")!;
 await new Promise<void>(resolve => setImmediate(resolve));
 expect(shown.src).toBe("data:image/png;base64,FULL");
 expect(doc.body.querySelector("p.chat-reply-image-lightbox-status")!.hidden).toBe(true);
});

test("2A non-image attachment renders compact file chip with name, status, and corner remove badge", () => {
 let removed = 0;
 const node = composerAttachment(
  sampleAttachment({ path: "/tmp/chatTools.css", name: "chatTools.css", mime: "text/css", isImage: false, thumbnail: undefined, label: "13 KB · Ready" }),
  false,
  () => { removed++; },
  () => {},
 ) as unknown as FakeElement;
 expect(node.classList.contains("gchip-file")).toBe(true);
 expect(node.querySelector("img")).toBeNull();
 expect(node.querySelector(".gchip-name")?.textContent).toBe("chatTools.css");
 expect(node.querySelector(".gchip-status")?.textContent).toBe("13 KB · Ready");
 node.querySelector("button.gchip-remove")!.click();
 expect(removed).toBe(1);
});

test("2A attachment disables remove while sending and wires retry on uploadFailed", () => {
 let retries = 0;
 const sendingNode = composerAttachment(sampleAttachment({ state: "sending", indeterminate: true }), true, () => {}, () => {}) as unknown as FakeElement;
 expect(sendingNode.querySelector("button.gchip-remove")!.disabled).toBe(true);

 const failedNode = composerAttachment(
  sampleAttachment({ state: "uploadFailed", failed: true, label: "Upload failed · tap to retry" }),
  false,
  () => {},
  () => { retries++; },
 ) as unknown as FakeElement;
 expect(failedNode.classList.contains("failed")).toBe(true);
 const thumb = failedNode.querySelector(".gchip-thumb")!;
 expect(thumb.getAttribute("aria-label")).toBe("Retry shot.png");
 thumb.click();
 expect(retries).toBe(1);
});

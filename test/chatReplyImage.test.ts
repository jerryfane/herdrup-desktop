import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Marked } from "marked";
import { chatMathExtension } from "../src/chatMath";
import {
 cachedReplyImages,
 chatReplyImageExtension,
 clearReplyImageCache,
 hydrateReplyImages,
 normalizeLocalImagePath,
 type ReplyImageLoader,
 rewriteLocalHtmlImgTags,
} from "../src/chatReplyImage";
import type { ChatReplyImage } from "../src/mygo";
import { FakeDocument, type FakeElement } from "./fakeDom";

const marked = new Marked(chatMathExtension, chatReplyImageExtension);

describe("normalizeLocalImagePath", () => {
 test("accepts valid Unix, Windows drive, and local file:// paths", () => {
  expect(normalizeLocalImagePath("/tmp/shot.png")).toBe("/tmp/shot.png");
  expect(normalizeLocalImagePath("/tmp/./a//b.png")).toBe("/tmp/a/b.png");
  expect(normalizeLocalImagePath("file:///tmp/my%20shot.png")).toBe("/tmp/my shot.png");
  expect(normalizeLocalImagePath("file://localhost/var/tmp/chart.webp")).toBe("/var/tmp/chart.webp");
  expect(normalizeLocalImagePath("C:\\Users\\demo\\shot.png")).toBe("C:/Users/demo/shot.png");
  expect(normalizeLocalImagePath("C:/Users/demo/shot.png")).toBe("C:/Users/demo/shot.png");
 });

 test("rejects traversal, remote schemes, non-local file://, UNC, and control chars", () => {
  const bad = [
   "",
   "/",
   "relative/shot.png",
   "~/shot.png",
   "/tmp/../etc/passwd",
   "file:///tmp/%2e%2e/secret.png",
   "file://evil.example/tmp/shot.png",
   "https://example.com/pixel.png",
   "http://127.0.0.1/a.png",
   "data:image/png;base64,AAAA",
   "javascript:alert(1)",
   "\\\\server\\share\\shot.png",
   "\\\\.\\pipe\\foo",
   "//server/share/shot.png",
   "/tmp/a\0b.png",
   "/tmp/a\nb.png",
   "file:///tmp/bad%ZZ.png",
   "file:///tmp/a%00b.png",
  ];
  for (const input of bad) {
   expect(normalizeLocalImagePath(input)).toBeNull();
  }
 });
});

describe("chatReplyImageExtension", () => {
 test("converts Markdown and HTML local images into safe slots without touching code or math", () => {
  const md = [
   "Inline math $E = mc^2$ before screenshot:",
   "",
   "![Dashboard](/tmp/dash.png)",
   "",
   `<img src="/tmp/a&amp;b.webp" alt="Chart" onerror="alert(1)" />`,
   "",
   "Remote ignored: ![remote](https://example.com/x.png)",
   "",
   "Inline code ignored: `![code](/tmp/code.png)` and `<img src=\"/tmp/code2.png\">`",
   "",
   "```md",
   "![fenced](/tmp/fenced.png)",
   "<img src=\"/tmp/fenced2.png\">",
   "```",
   "",
   "<!-- <img src=\"/tmp/comment.png\"> -->",
  ].join("\n");

  const html = marked.parse(md, { async: false }) as string;

  // Math still rendered by chatMathExtension untouched.
  expect(html).toContain("chat-math");
  expect(html).toContain("E = mc^2");

  // Local Markdown + HTML images turned into slots.
  expect(html).toContain('data-reply-image-path="/tmp/dash.png"');
  expect(html).toContain('data-reply-image-alt="Dashboard"');
  expect(html).toContain('data-reply-image-path="/tmp/a&amp;b.webp"');
  expect(html).toContain('data-reply-image-alt="Chart"');

  // Event handler attribute was never copied to the slot.
  expect(html).not.toContain("onerror");

  // Remote, inline code, fenced code, and HTML comment images did NOT become slots.
  expect(html).not.toContain('data-reply-image-path="https://');
  expect(html).not.toContain('data-reply-image-path="/tmp/code.png"');
  expect(html).not.toContain('data-reply-image-path="/tmp/code2.png"');
  expect(html).not.toContain('data-reply-image-path="/tmp/fenced.png"');
  expect(html).not.toContain('data-reply-image-path="/tmp/fenced2.png"');
  expect(html).not.toContain('data-reply-image-path="/tmp/comment.png"');
 });

 test("seeded 350-case fuzz/property invariants and linear runtime", () => {
  let seed = 0x5eedc4a71a6en;
  const next = () => {
   seed ^= (seed << 13n) & 0xffffffffffffffffn;
   seed ^= seed >> 7n;
   seed ^= (seed << 17n) & 0xffffffffffffffffn;
   return Number(seed & 0xffffffffn);
  };

  const tokens = [
   "![", "]", "(", ")", "<", ">", "`", "``", "```", "~~~", "\\",
   "<img ", "src=", "alt=", "onerror=alert(1) ", '"', "'", "<!--", "-->", "\n", "\n\n",
   "/tmp/ok.png", "/tmp/../bad.png", "file:///tmp/a%20b.png", "file://evil.com/a.png",
   "https://x/a.png", "javascript:alert(1)", "&amp;", "$x^2$", " ", "![x](/tmp/v.png)",
   '<img src="/tmp/h.png" alt="h">',
  ];

  const start = performance.now();
  const slotPathRe = /data-reply-image-path="([^"]*)"/g;

  for (let c = 0; c < 350; c++) {
   const count = (next() % 40) + 1;
   let s = "";
   for (let j = 0; j < count; j++) s += tokens[next() % tokens.length];

   const html = marked.parse(s, { async: false }) as string;
   for (const match of html.matchAll(slotPathRe)) {
    const rawAttr = match[1]!;
    const decoded = rawAttr
     .replace(/&quot;/g, '"')
     .replace(/&lt;/g, "<")
     .replace(/&gt;/g, ">")
     .replace(/&amp;/g, "&");
    const norm = normalizeLocalImagePath(decoded);
    expect(norm).not.toBeNull();
    expect(norm!.includes("..")).toBe(false);
    expect(/^(https?|javascript|data):/i.test(norm!)).toBe(false);
   }
  }

  // Adversarial linear-time checks on unclosed tags/comments (with and without trailing `>`).
  expect(rewriteLocalHtmlImgTags("<img src=".repeat(20_000))).toContain("<img src=");
  expect(rewriteLocalHtmlImgTags("<img src=".repeat(20_000) + ">")).toContain("<img src=");
  expect(rewriteLocalHtmlImgTags("<!--".repeat(20_000))).toContain("<!--");

  expect(performance.now() - start).toBeLessThan(5000);
 });
});

describe("hydrateReplyImages", () => {
 const originalDocument = globalThis.document;
 const originalRevoke = URL.revokeObjectURL;
 let doc: FakeDocument;
 let revoked: Set<string>;

 beforeEach(() => {
  doc = new FakeDocument();
  globalThis.document = doc as unknown as Document;
  revoked = new Set();
  URL.revokeObjectURL = url => { revoked.add(url); originalRevoke(url); };
 });
 afterEach(() => {
  clearReplyImageCache();
  globalThis.document = originalDocument;
  URL.revokeObjectURL = originalRevoke;
 });

 const flush = () => Bun.sleep(1);
 const image = (path: string): ChatReplyImage => ({ name: path.slice(path.lastIndexOf("/") + 1), mime: "image/png", size: 3, sha256: "", width: 2, height: 2, dataBase64: "AAAA" });

 /** A loader that answers every thumbnail and fails every full image, counting the asks. */
 function loader() {
  const thumbs: string[] = [];
  const l: ReplyImageLoader = {
   cacheScope: "scope",
   supported: true,
   loadThumbnail: async path => { thumbs.push(path); return image(path); },
   loadFull: async () => { throw new Error("not_found"); },
  };
  return { l, thumbs };
 }

 /** A rendered reply holding one slot per path, in the document (inside holder when given). */
 function reply(paths: string[], holder?: FakeElement) {
  const body = doc.createElement("div");
  for (const path of paths) {
   const slot = doc.createElement("span");
   slot.className = "chat-reply-image-slot";
   slot.dataset.replyImagePath = path;
   slot.dataset.replyImageAlt = "";
   body.append(slot);
  }
  (holder ?? doc.body).append(body);
  // fakeDom's querySelectorAll matches tag names and attribute selectors only; widening it for
  // every test made other pages' tile lookups reach fonts and canvas the fake lacks.
  const tagged = body.querySelectorAll.bind(body);
  body.querySelectorAll = (selector: string) => selector === ".chat-reply-image-slot"
   ? body.all().filter(n => n !== body && n.matches(selector))
   : tagged(selector);
  return body;
 }

 const lightbox = () => doc.body.querySelector("dialog.chat-reply-image-lightbox");

 test("a slot whose path isn't a local image stays text and loads nothing", async () => {
  const { l, thumbs } = loader();
  const body = reply(["https://example.com/x.png", "/tmp/../etc/x.png"]);
  hydrateReplyImages(body as unknown as HTMLElement, l);
  await flush();
  expect(thumbs).toEqual([]);
  expect(body.querySelector("figure")).toBeNull();
  expect(body.text()).toBe("x.pngx.png");
 });

 test("one image in two slots loads once, and the cache keeps no base64 payload", async () => {
  const { l, thumbs } = loader();
  const body = reply(["/tmp/a.png", "/tmp/a.png"]);
  hydrateReplyImages(body as unknown as HTMLElement, l);
  await flush();
  expect(thumbs).toEqual(["/tmp/a.png"]);
  expect(body.querySelectorAll("img").map(img => img.src)).toEqual([cachedReplyImages()[0]!.url, cachedReplyImages()[0]!.url]);
  expect(cachedReplyImages().map(entry => "dataBase64" in entry.image)).toEqual([false]);
 });

 test("an image inside a link opens the lightbox, not the link, and closing it returns focus", async () => {
  const { l } = loader();
  const link = doc.createElement("a");
  doc.body.append(link);
  let followed = 0;
  link.addEventListener("click", () => followed++);
  reply(["/tmp/a.png"], link);
  hydrateReplyImages(link.firstChild as unknown as HTMLElement, l);
  await flush();
  const trigger = link.querySelector("button.chat-reply-image-btn")!;
  // A browser's click bubbles to the link and follows it unless cancelled.
  const followsLink = trigger.dispatchEvent(new Event("click", { bubbles: true, cancelable: true }));
  expect(followsLink).toBe(false);
  expect(followed).toBe(0);
  const dialog = lightbox()!;
  expect(dialog.open).toBe(true);
  expect(doc.activeElement?.getAttribute("aria-label")).toBe("Close");
  doc.activeElement!.click();
  expect(lightbox()).toBeNull();
  expect(doc.activeElement).toBe(trigger);
 });

 test("1C lightbox shows a bottom filmstrip for multiple images and switches on thumb click and arrow keys", async () => {
  const { l } = loader();
  const body = reply(["/tmp/one.png", "/tmp/two.png", "/tmp/three.png"]);
  hydrateReplyImages(body as unknown as HTMLElement, l);
  await flush();
  const triggers = body.all().filter(n => n.classList.contains("chat-reply-image-btn"));
  expect(triggers).toHaveLength(3);

  triggers[0]!.click();
  await flush();
  const dialog = lightbox()!;
  expect(dialog.classList.contains("has-filmstrip")).toBe(true);
  const thumbs = dialog.all().filter(n => n.classList.contains("chat-reply-image-lightbox-thumb"));
  expect(thumbs).toHaveLength(3);
  expect(thumbs[0]!.classList.contains("active")).toBe(true);
  expect(dialog.getAttribute("aria-label")).toBe("one.png");

  thumbs[2]!.click();
  await flush();
  expect(thumbs[2]!.classList.contains("active")).toBe(true);
  expect(thumbs[0]!.classList.contains("active")).toBe(false);
  expect(dialog.getAttribute("aria-label")).toBe("three.png");

  dialog.dispatchEvent(Object.assign(new Event("keydown", { cancelable: true }), { key: "ArrowLeft" }));
  await flush();
  expect(thumbs[1]!.classList.contains("active")).toBe(true);
  expect(dialog.getAttribute("aria-label")).toBe("two.png");

  const zoomBtn = dialog.all().find(n => n.getAttribute("aria-label") === "Zoom in")!;
  expect(zoomBtn.getAttribute("aria-pressed")).toBe("false");
  zoomBtn.click();
  expect(zoomBtn.getAttribute("aria-pressed")).toBe("true");
  expect(zoomBtn.getAttribute("aria-label")).toBe("Reset zoom");

  (dialog as unknown as HTMLDialogElement).close();
 });

 test("the lightbox shows a live preview of a thumbnail the cache evicted, and says the full image failed", async () => {
  const { l, thumbs } = loader();
  const first = reply(["/tmp/first.png"]);
  hydrateReplyImages(first as unknown as HTMLElement, l);
  await flush();
  const shown = first.querySelector("img")!.src;
  const later = reply(Array.from({ length: 64 }, (_, i) => `/tmp/later-${i}.png`));
  hydrateReplyImages(later as unknown as HTMLElement, l);
  await flush();
  expect(revoked.has(shown)).toBe(true);

  first.querySelector("button.chat-reply-image-btn")!.click();
  await flush();
  expect(thumbs.filter(path => path === "/tmp/first.png")).toHaveLength(2);
  const dialog = lightbox()!;
  const preview = dialog.querySelector("img.chat-reply-image-lightbox-img")!;
  expect(preview.src).not.toBe("");
  expect(revoked.has(preview.src)).toBe(false);
  expect(dialog.querySelector("a.chat-reply-image-lightbox-action")!.href).toBe(preview.src);
  expect(dialog.querySelector("p.chat-reply-image-lightbox-status")!.textContent).toBe("Showing preview (full image unavailable)");
  (dialog as unknown as HTMLDialogElement).close();
 });

 test("opening a picture the chat already holds whole does not download it again", async () => {
  const { l, thumbs } = loader();
  const fulls: string[] = [];
  // herdr has no thumbnail for a WebP: the thumbnail call answers with the whole file.
  l.loadThumbnail = async path => { thumbs.push(path); return path.endsWith(".webp") ? { ...image(path), mime: "image/webp", full: true } : image(path); };
  l.loadFull = async path => { fulls.push(path); return image(path); };
  const body = reply(["/tmp/anim.webp", "/tmp/shot.png"]);
  hydrateReplyImages(body as unknown as HTMLElement, l);
  await flush();
  const [webp, png] = body.all().filter(n => n.classList.contains("chat-reply-image-btn"));

  webp!.click();
  await flush();
  expect(fulls).toEqual([]);
  expect(thumbs).toEqual(["/tmp/anim.webp", "/tmp/shot.png"]);
  const shown = lightbox()!.querySelector("img.chat-reply-image-lightbox-img")!;
  expect(shown.src).not.toBe("");
  expect(lightbox()!.querySelector("p.chat-reply-image-lightbox-status")!.hidden).toBe(true);
  (lightbox() as unknown as HTMLDialogElement).close();

  png!.click();
  await flush();
  expect(fulls).toEqual(["/tmp/shot.png"]);
  (lightbox() as unknown as HTMLDialogElement).close();
 });

 // #1423: the filmstrip asks for every other picture's preview again, which can evict the opened one's.
 test("an opened WebP keeps its URL when the filmstrip's previews fill the cache", async () => {
  const { l } = loader();
  const others = Promise.withResolvers<void>();
  let opened = false;
  l.loadThumbnail = async path => {
   if (path.endsWith(".webp")) return { ...image(path), mime: "image/webp", full: true };
   if (opened) await others.promise;
   return image(path);
  };
  const log = doc.createElement("div");
  log.className = "chat-log";
  doc.body.append(log);
  const body = reply(["/tmp/anim.webp", ...Array.from({ length: 130 }, (_, i) => `/tmp/shot-${i}.png`)], log);
  hydrateReplyImages(body as unknown as HTMLElement, l);
  await flush();
  opened = true;
  body.querySelector("button.chat-reply-image-btn")!.click();
  await flush();
  const shown = lightbox()!.querySelector("img.chat-reply-image-lightbox-img")!.src;
  others.resolve();
  await flush();
  expect(shown).not.toBe("");
  expect(revoked.has(shown)).toBe(false);
  expect(lightbox()!.querySelector("a.chat-reply-image-lightbox-action")!.href).toBe(shown);
  (lightbox() as unknown as HTMLDialogElement).close();
 });

 test("lightbox filmstrip refreshes evicted thumbnails instead of showing revoked URLs", async () => {
  const { l } = loader();
  const first = reply(["/tmp/a.png", "/tmp/b.png"]);
  hydrateReplyImages(first as unknown as HTMLElement, l);
  await flush();
  const staleUrls = first.querySelectorAll("img").map(img => img.src);
  const later = reply(Array.from({ length: 64 }, (_, i) => `/tmp/evict-${i}.png`));
  hydrateReplyImages(later as unknown as HTMLElement, l);
  await flush();
  later.remove();
  expect(revoked.has(staleUrls[0]!)).toBe(true);
  expect(revoked.has(staleUrls[1]!)).toBe(true);

  first.all().filter(n => n.classList.contains("chat-reply-image-btn"))[0]!.click();
  await flush();
  const dialog = lightbox()!;
  const filmstripImgs = dialog.all().filter(n => n.classList.contains("chat-reply-image-lightbox-thumb")).map(btn => btn.querySelector("img")!);
  expect(filmstripImgs).toHaveLength(2);
  for (const thumbImg of filmstripImgs) {
   expect(thumbImg.src).not.toBe("");
   expect(revoked.has(thumbImg.src)).toBe(false);
  }
  (dialog as unknown as HTMLDialogElement).close();
 });
});

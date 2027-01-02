import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Marked } from "marked";
import { chatMathExtension } from "../src/chatMath";
import {
 cachedReplyImages,
 chatReplyImageExtension,
 clearReplyImageCache,
 hydrateReplyImages,
 normalizeLocalImagePath,
 normalizeWebImageURL,
 type ReplyImageLoader,
 rewriteHtmlImgTags,
 webImageFromHost,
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

test("normalizeWebImageURL takes only an https address with a host and no user, as a URL parser reads it", () => {
 expect(normalizeWebImageURL("https://img.example/a.png?x=1&y=2")).toBe("https://img.example/a.png?x=1&y=2");
 expect(normalizeWebImageURL(" HTTPS://BÜCHER.example/a b.png ")).toBe("https://xn--bcher-kva.example/a%20b.png");
 expect(normalizeWebImageURL("https://good.example\\@evil.example/a.png")).toBe("https://good.example/@evil.example/a.png");
 expect(normalizeWebImageURL("https://img.example/100%.png?q=%20%zz")).toBe("https://img.example/100%25.png?q=%20%25zz");
 const longest = `https://img.example/${"a".repeat(4096 - "https://img.example/".length)}`;
 expect(normalizeWebImageURL(longest)).toBe(longest);
 const bad = [
  "", "https://", "https:img.example/a.png", "http://img.example/a.png", "//img.example/a.png", "img.example/a.png",
  "data:image/png;base64,AAAA", "blob:https://img.example/1", "javascript:alert(1)", "file:///tmp/a.png",
  "https://user@img.example/a.png", "https://user:pw@img.example/a.png", "https://:pw@img.example/a.png",
  "https://img.example/a\nb.png", "https://img.example/a\0.png", "https://img.example/a\u0085.png", `${longest}a`,
 ];
 for (const input of bad) expect([input, normalizeWebImageURL(input)]).toEqual([input, null]);
});

describe("chatReplyImageExtension", () => {
 test("web images become slots of their own; code, comments and other schemes do not", () => {
  const html = marked.parse([
   "![A *plot*](https://img.example/a.png?x=1&amp;y=2)",
   "",
   `<p align="center"><img alt="Chart" onerror="alert(1)" src="https://img.example/b.png?x=1&amp;amp;y=2"></p>`,
   "",
   "`![code](https://img.example/code.png)` and `<img src=\"https://img.example/code.png\">`",
   "",
   "```md",
   "![fenced](https://img.example/code.png)",
   "<img src=\"https://img.example/code.png\">",
   "```",
   "",
   "<!-- <img src=\"https://img.example/code.png\"> -->",
   "",
   "![plain](http://img.example/c.png) <img src=\"http://img.example/d.png\"> ![user](https://a:b@img.example/e.png)",
  ].join("\n"), { async: false }) as string;
  const slots = [...html.matchAll(/data-reply-image-url="([^"]*)" data-reply-image-alt="([^"]*)">([^<]*)</g)].map(m => m.slice(1));
  // The last part is what a surface without web images shows: the alt text of a Markdown image, nothing for a tag.
  expect(slots).toEqual([
   ["https://img.example/a.png?x=1&amp;y=2", "A *plot*", "A *plot*"],
   ["https://img.example/b.png?x=1&amp;amp;y=2", "Chart", ""],
  ]);
  expect(html).not.toContain("onerror");
  expect(html).toContain("plain <img src=\"http://img.example/d.png\"> user");
 });

 test("a web image behind a code or comment mark that is still open waits, until the reply shows what it is", () => {
  const waits = (text: string) => (marked.parse(text, { async: false }) as string).match(/data-reply-image-(waits="1" data-reply-image-)?url/g)?.map(m => m.includes("waits"));
  const md = "![a](https://img.example/a.png)", tag = "<img src=\"https://img.example/a.png\">";
  for (const open of ["Use `", "Use ``", "Use <!-- ", "**Use `", "- Use `", "| a |\n|---|\n| `"]) {
   expect(waits(open + md)).toEqual([true]);
   expect(waits(open + tag)).toEqual([true]);
  }
  expect(waits(`Use \`${md}\` and ${md}`)).toEqual([false]);
  expect(waits(`Use \`${md}\``)).toBeUndefined();
  expect(waits(`A \\\` here ${md}`)).toEqual([false]);
  expect(waits(`Open \` here\n\n${md}`)).toEqual([false]);
 });

 test("a web image still being written is no slot, whatever part of its address is there", () => {
  for (const whole of [
   "![plot](https://img.example/a.png?x=(1) \"A title\")", "<img src=\"https://img.example/a.png\" alt=\"x > y\">", "<p><img alt=plot src=https://img.example/a.png></p>",
  ]) {
   const end = whole.startsWith("<p>") ? whole.indexOf("></p>") + 1 : whole.length;
   for (let cut = 1; cut < end; cut++) {
    const part = whole.slice(0, cut);
    expect([part, (marked.parse(part, { async: false }) as string).includes("data-reply-image-url")]).toEqual([part, false]);
   }
   expect(marked.parse(whole, { async: false }) as string).toContain("data-reply-image-url");
  }
  expect(marked.parse("![plot][1]\n\n[1]: https://img.example/a.p", { async: false }) as string).not.toContain("data-reply-image-url");
 });

 test("converts Markdown and HTML local images into safe slots without touching code or math", () => {
  const md = [
   "Inline math $E = mc^2$ before screenshot:",
   "",
   "![Dashboard](/tmp/dash.png)",
   "",
   `<img src="/tmp/a&amp;b.webp" alt="Chart" onerror="alert(1)" />`,
   "",
   "Remote, never a path: ![remote](https://example.com/x.png)",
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

  // Remote, inline code, fenced code, and HTML comment images did NOT become local slots.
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
  expect(rewriteHtmlImgTags("<img src=".repeat(20_000))).toContain("<img src=");
  expect(rewriteHtmlImgTags("<img src=".repeat(20_000) + ">")).toContain("<img src=");
  expect(rewriteHtmlImgTags("<!--".repeat(20_000))).toContain("<!--");

  expect(performance.now() - start).toBeLessThan(5000);
 });
});

describe("hydrateReplyImages", () => {
 const originalDocument = globalThis.document;
 const originalObserver = (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver;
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
  (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = originalObserver;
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

 /** A rendered reply holding one web picture's slot. */
 function webReply(url: string, alt: string, text = "") {
  const body = reply([""]), slot = body.all().find(n => n.classList.contains("chat-reply-image-slot"))!;
  delete slot.dataset.replyImagePath;
  slot.dataset.replyImageUrl = url;
  slot.dataset.replyImageAlt = alt;
  slot.textContent = text;
  return body;
 }
 const webImage = { ...image("image.png"), full: true };

 const observers = new Set<{ near: () => void; target: FakeElement }>();
 /** Every frame watched is out of view until its own entry here is told it is near. */
 function watchViews() {
  observers.clear();
  (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = class {
   entry: { near: () => void; target: FakeElement } | null = null;
   constructor(readonly report: (entries: { isIntersecting: boolean }[]) => void) {}
   observe(target: FakeElement) {
    this.entry = { target, near: () => { this.report([{ isIntersecting: true }]); } };
    observers.add(this.entry);
    this.report([{ isIntersecting: false }]);
   }
   disconnect() { observers.delete(this.entry!); }
  };
 }
 const allNear = () => { for (const o of [...observers]) o.near(); };

 test("a web picture loads without a press once it is near the view, and a reply drawn again keeps it", async () => {
  watchViews();
  const url = "https://cdn.img.example/a.png", asked: string[] = [];
  const l: ReplyImageLoader = { ...loader().l, web: { load: async u => { asked.push(u); return webImage; } } };
  const body = webReply(url, "A plot"), twin = webReply(url, "Same");
  hydrateReplyImages(body as unknown as HTMLElement, l);
  hydrateReplyImages(twin as unknown as HTMLElement, l);
  await flush();
  // Out of view: nothing is asked of the site, and the frame offers nothing to press.
  expect(asked).toEqual([]);
  expect(body.querySelector(".chat-reply-image-label")!.text()).toBe("A plot");
  expect(body.querySelector(".chat-reply-image-status")!.text()).toBe("Image from cdn.img.example");
  expect(body.querySelectorAll("button, a").every(n => !n.shown())).toBe(true);

  allNear();
  await flush();
  expect(asked).toEqual([url]);
  expect(twin.querySelector("img")).not.toBeNull();
  const picture = body.querySelector("button")!;
  expect(picture.getAttribute("aria-label")).toBe("View full image: A plot");
  expect(body.querySelector("img")!.src).toStartWith("blob:");
  picture.click();
  await flush();
  expect(lightbox()!.querySelector("img.chat-reply-image-lightbox-img")!.src).toStartWith("blob:");
  (lightbox() as unknown as HTMLDialogElement).close();

  const again = webReply(url, "A plot");
  hydrateReplyImages(again as unknown as HTMLElement, l);
  await flush();
  expect(again.querySelector("img")).not.toBeNull();
  expect(asked).toEqual([url]);
 });

 test("a refused web picture shows why and its address, and loads again only on a press", async () => {
  watchViews();
  const url = "https://img.example/late.png", fails = ["HerdrUp does not load images from this address."];
  let asked = 0;
  const l: ReplyImageLoader = { ...loader().l, web: { load: async () => { asked++; const why = fails.pop(); if (why) throw new Error(why); return webImage; } } };
  const body = webReply(url, ""), drawnAgain = webReply(url, "");
  hydrateReplyImages(body as unknown as HTMLElement, l);
  allNear();
  await flush();
  hydrateReplyImages(drawnAgain as unknown as HTMLElement, l);
  await flush();
  expect(asked).toBe(1);
  for (const reply of [body, drawnAgain]) {
   expect(reply.text()).toBe(`Image from img.exampleHerdrUp does not load images from this address.${url}Try again`);
   expect(reply.querySelectorAll("button, a").every(n => n.shown())).toBe(true);
   expect((reply.querySelector("a") as unknown as HTMLAnchorElement).href).toBe(url);
  }

  const retry = body.querySelector("button")!;
  retry.focus();
  retry.click(); retry.click();
  await flush();
  expect(asked).toBe(2);
  expect(body.querySelector("img")).not.toBeNull();
  expect(doc.activeElement).toBe(body.querySelector("button"));
 });

 test("at most three web pictures load at a time, and a failed one makes room", async () => {
  watchViews();
  const running: { url: string; done: () => void; fail: () => void }[] = [];
  const l: ReplyImageLoader = { ...loader().l, web: { load: url => new Promise((resolve, reject) => {
   running.push({ url, done: () => { resolve(webImage); }, fail: () => { reject(new Error("The image could not be loaded.")); } });
  }) } };
  for (let i = 1; i <= 5; i++) hydrateReplyImages(webReply(`https://img.example/${i}.png`, "") as unknown as HTMLElement, l);
  allNear();
  await flush();
  expect(running.length).toBe(3);
  running[0]!.fail();
  await flush();
  expect(running.length).toBe(4);
  running[1]!.done(); running[2]!.done();
  await flush();
  expect(running.map(r => r.url.at(-5))).toEqual(["1", "2", "3", "4", "5"]);
  running[3]!.done(); running[4]!.done();
  await flush();
 });

 test("a browser page asks the chat's host with the address as written, and for the whole file only when opened", async () => {
  const written = "https://IMG.example/a b.png?x=1&y=2", asked: string[] = [];
  const pictures = (cacheScope: string): ReplyImageLoader => ({ ...loader().l, cacheScope, web: {
   load: async (_url, as) => { asked.push(`thumb ${cacheScope} ${as}`); return { ...webImage, full: undefined }; },
   loadFull: async as => { asked.push(`full ${cacheScope} ${as}`); return webImage; },
   key: as => `${cacheScope} ${as}`,
  } });
  const html = marked.parse("![A plot](<https://IMG.example/a b.png?x=1&amp;y=2>)", { async: false }) as string;
  expect(html).toContain("data-reply-image-url=\"https://IMG.example/a b.png?x=1&amp;y=2\"");

  const body = webReply(written, "A plot");
  hydrateReplyImages(body as unknown as HTMLElement, pictures("one"));
  await flush();
  expect(asked).toEqual([`thumb one ${written}`]);
  body.querySelector("button.chat-reply-image-btn")!.click();
  await flush();
  expect(asked).toEqual([`thumb one ${written}`, `full one ${written}`]);
  (lightbox() as unknown as HTMLDialogElement).close();

  // Another chat's host answers for itself.
  hydrateReplyImages(webReply(written, "A plot") as unknown as HTMLElement, pictures("two"));
  await flush();
  expect(asked.at(-1)).toBe(`thumb two ${written}`);
 });

 test("a web picture whose host did not answer is asked for again when the reply is drawn again, a refused one is not", async () => {
  for (const [name, error, asks] of [
   ["dropped", new Error("the connection closed"), 2],
   ["busy", Object.assign(new Error("herdr: busy: retry"), { code: "busy" }), 2],
   ["restarting", Object.assign(new Error("herdr: server_unavailable: closing"), { code: "server_unavailable" }), 2],
   ["refused", Object.assign(new Error("herdr: image_timeout: slow"), { code: "image_timeout" }), 1],
  ] as const) {
   let asked = 0;
   const l: ReplyImageLoader = { ...loader().l, web: { load: () => webImageFromHost(asked++ ? Promise.resolve(webImage) : Promise.reject(error)) } };
   const url = `https://img.example/${name}.png`, first = webReply(url, ""), again = webReply(url, "");
   hydrateReplyImages(first as unknown as HTMLElement, l);
   await flush();
   expect(first.querySelector("button")!.text()).toBe("Try again");
   hydrateReplyImages(again as unknown as HTMLElement, l);
   await flush();
   expect(asked).toBe(asks);
   expect(again.querySelector("img") !== null).toBe(asks === 2);
  }
 });

 test("a web picture that may still turn out to be code loads only when asked", async () => {
  let asked = 0;
  const l: ReplyImageLoader = { ...loader().l, web: { load: async () => { asked++; return webImage; } } };
  const body = webReply("https://img.example/a.png", "A plot");
  body.all().find(n => n.classList.contains("chat-reply-image-slot"))!.dataset.replyImageWaits = "1";
  hydrateReplyImages(body as unknown as HTMLElement, l);
  await flush();
  expect(asked).toBe(0);
  const button = body.querySelector("button")!;
  expect(button.text()).toBe("Show image");
  button.click();
  await flush();
  expect(asked).toBe(1);
  expect(body.querySelector("button.chat-reply-image-btn")).not.toBeNull();
 });

 test("a host's refusal is worded for the reader", async () => {
  const refused = (code: string) => webImageFromHost(Promise.reject(Object.assign(new Error(`herdr: ${code}: raw`), { code })));
  await expect(refused("image_address_not_allowed")).rejects.toThrow("HerdrUp does not load images from this address.");
  await expect(refused("image_timeout")).rejects.toThrow("The site took too long to answer.");
  await expect(refused("image_not_referenced")).rejects.toThrow("The image could not be loaded.");
 });

 test("a browser page opens a web picture on its own, and other surfaces keep its text", async () => {
  const opened: string[] = [], l: ReplyImageLoader = { ...loader().l, web: { open: url => { opened.push(url); } } };
  const body = webReply("https://img.example/a.png", "A plot");
  hydrateReplyImages(body as unknown as HTMLElement, l);
  expect(body.querySelector("button")!.text()).toBe("Open image");
  expect(opened).toEqual([]);
  body.querySelector("button")!.click();
  expect(opened).toEqual(["https://img.example/a.png"]);

  const note = webReply("https://img.example/a.png", "A plot", "A plot");
  hydrateReplyImages(note as unknown as HTMLElement);
  expect(note.querySelector("figure")).toBeNull();
  expect(note.text()).toBe("A plot");
  // A slot written by the reply's own HTML is checked as well.
  const forged = webReply("http://img.example/a.png", "A plot", "x");
  hydrateReplyImages(forged as unknown as HTMLElement, l);
  expect(forged.text()).toBe("x");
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

import { expect, test } from "bun:test";
import { PreviewHistory, previewContentKind, toolPrompts } from "../src/chatToolsModel";
import { paneAttachmentPrompt } from "../src/chatAttachments";

function file(text: string) {
 return { name: "page.html", mime: "text/html", dataBase64: btoa(text), size: text.length };
}

test("back and forward preserve the selected bytes, and opening another file branches the trail", () => {
 const h = new PreviewHistory();
 h.record("page.html", file("first"));
 h.record("page.html", file("first"));
 h.record("page.html", file("second"));
 h.move(-1);
 expect(h.current?.file).toEqual(file("first"));
 expect(h.canBack).toBe(false);
 expect(h.latest("page.html")?.file).toEqual(file("second"));
 h.move(1);
 expect(h.current?.file).toEqual(file("second"));
 h.move(-1);
 h.record("another/page.html", file("other"));
 expect(h.canForward).toBe(false);
 expect(h.latest("page.html")?.file).toEqual(file("second"));
});

test("history pressure never lets Back resurrect evicted file data", () => {
 const h = new PreviewHistory();
 for (const version of ["removed", "earlier", "recent", "current"]) {
  h.record("page.html", { ...file(version), size: 10 * 1024 * 1024 });
 }
 h.move(-1); h.move(-1); h.move(-1);
 expect(h.current?.file.dataBase64).toBe(btoa("earlier"));
 expect(h.canBack).toBe(false);
 expect(h.files.some(s => s.file.dataBase64 === btoa("removed"))).toBe(false);
});

test("reuse keeps multiline text, not attachment instructions or another author's prompt or reply", () => {
 const text = `Keep the lines\n  ${"x".repeat(240)}`;
 const prompt = { kind: "user", id: "me", text: paneAttachmentPrompt(text, [{ name: "card.png", messageID: "gram-1", isImage: true }]), ts_ms: 100, origin: "mine" };
 const reply = { kind: "reply", id: "answer", text: "Here", ts_ms: 101 };
 expect(toolPrompts([prompt, reply, { ...prompt, id: "guest", author: "guest" }, { ...prompt, id: "bot", origin: "other" }]))
  .toEqual([{ id: "me", time: 100, text, reply: "answer" }]);
 expect(toolPrompts([prompt, { ...prompt, id: "typed", origin: undefined }, reply]))
  .toEqual([{ id: "typed", time: 100, text, reply: "answer" }, { id: "me", time: 100, text }]);
});

test("previewContentKind restricts html browser chrome to text/html only", () => {
 expect(previewContentKind("text/html")).toBe("html");
 expect(previewContentKind("text/markdown")).toBe("markdown");
 expect(previewContentKind("image/png")).toBe("image");
 expect(previewContentKind("image/webp")).toBe("image");
 expect(previewContentKind("audio/mpeg")).toBe("audio");
 expect(previewContentKind("video/mp4")).toBe("video");
 expect(previewContentKind("text/plain")).toBe("code");
 expect(previewContentKind("application/typescript")).toBe("code");
});

test("PreviewHistory.openDocuments returns latest snapshot per unique path in recency order", () => {
 const h = new PreviewHistory();
 h.record("/work/notes.md", { name: "notes.md", mime: "text/markdown", dataBase64: btoa("v1"), size: 2 });
 h.record("/work/app.html", file("<h1>v1</h1>"));
 h.record("/work/notes.md", { name: "notes.md", mime: "text/markdown", dataBase64: btoa("v2"), size: 2 });
 const docs = h.openDocuments();
 expect(docs.map(d => d.path)).toEqual(["/work/notes.md", "/work/app.html"]);
 expect(docs[0]?.file.dataBase64).toBe(btoa("v2"));
});

test("PreviewHistory does not evict open tabs for large streamed mediaUrl entries", () => {
 const h = new PreviewHistory();
 h.record("/work/notes.md", { name: "notes.md", mime: "text/markdown", dataBase64: btoa("keep"), size: 4 });
 h.record("/work/demo.mp4", { name: "demo.mp4", mime: "video/mp4", dataBase64: "", mediaUrl: "herdrup-media://localhost/abc", size: 90 * 1024 * 1024 });
 expect(h.openDocuments().map(d => d.path)).toEqual(["/work/demo.mp4", "/work/notes.md"]);
});

test("PreviewHistory returns expired mediaUrls when history cap evicts old snapshots", () => {
 const h = new PreviewHistory();
 const released: string[] = [];
 for (let i = 0; i < 18; i++) {
  released.push(...h.record(`/work/clip-${i}.mp4`, {
   name: `clip-${i}.mp4`,
   mime: "video/mp4",
   dataBase64: "",
   mediaUrl: `herdrup-media://localhost/tok-${i}`,
   size: 10 * 1024 * 1024,
  }));
 }
  expect(released).toEqual(["herdrup-media://localhost/tok-0", "herdrup-media://localhost/tok-1"]);
  expect(h.mediaUrls()).not.toContain("herdrup-media://localhost/tok-0");
});

test("static HTML preview shows a scripts-off notice for script-only pages and not for ordinary static pages", async () => {
 const { FakeDocument, FakeElement } = await import("./fakeDom");
 const DOMPurify = (await import("dompurify")).default;
 const G = globalThis as { document?: unknown; window?: unknown; HTMLElement?: unknown };
 const saved = { document: G.document, window: G.window, HTMLElement: G.HTMLElement };
 const savedSanitize = (DOMPurify as unknown as { sanitize: unknown }).sanitize;
 const doc = new FakeDocument();
 G.document = doc;
 G.window = doc.defaultView;
 G.HTMLElement = FakeElement;

 // Minimal DOMPurify stand-in that strips <script> and parses simple body content.
 (DOMPurify as unknown as { sanitize: (html: string) => unknown }).sanitize = (html: string) => {
  const root = doc.createElement("html");
  const head = doc.createElement("head");
  const body = doc.createElement("body");
  const bodyMatch = /<body[^>]*>([\s\S]*?)<\/body>/i.exec(html);
  const cleaned = (bodyMatch ? bodyMatch[1]! : html).replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "");
  for (const m of cleaned.matchAll(/<(style|h1|p|div)\b[^>]*>([\s\S]*?)<\/\1>/gi)) {
   const node = doc.createElement(m[1]!.toLowerCase());
   if (m[2]) node.append(doc.createTextNode(m[2]));
   body.append(node);
  }
  root.append(head, body);
  return root;
 };

 try {
  const { ChatFilePreview } = await import("../src/chatFilePreview");
  const preview = new ChatFilePreview();

  // Page drawn by script: a line says so above the page, which still shows its static part.
  const scriptOnly = "<!doctype html><html><body><style>.x{color:red}</style><div id=\"app\"></div><script>app.textContent=\"Hi\";</script></body></html>";
  preview.show("chart.html", file(scriptOnly));
  const notice = (preview.element as unknown as FakeElement).querySelector(".cfp-html-notice");
  expect(notice?.textContent).toContain("scripts, which are off here");
  expect((preview.element as unknown as FakeElement).querySelector(".cfp-html-frame")).not.toBeNull();

  // Ordinary static page: renders iframe, does not show the scripts-off notice.
  const staticOnly = "<!doctype html><html><body><h1>Order summary</h1><p>Twelve boxes shipped.</p></body></html>";
  preview.show("summary.html", file(staticOnly));
  expect((preview.element as unknown as FakeElement).querySelector(".cfp-html-notice")).toBeNull();
  expect((preview.element as unknown as FakeElement).querySelector(".cfp-html-frame")).not.toBeNull();

  // Static page that also includes a script: the line never takes the page's place.
  const staticWithScript = "<!doctype html><html><body><h1>Order summary</h1><script>console.log(1);</script></body></html>";
  preview.show("hybrid.html", file(staticWithScript));
  expect((preview.element as unknown as FakeElement).querySelector(".cfp-html-notice")).not.toBeNull();
  expect((preview.element as unknown as FakeElement).querySelector(".cfp-html-frame")).not.toBeNull();

  preview.dispose();
 } finally {
  (DOMPurify as unknown as { sanitize: unknown }).sanitize = savedSanitize;
  G.document = saved.document;
  G.window = saved.window;
  G.HTMLElement = saved.HTMLElement;
 }
});

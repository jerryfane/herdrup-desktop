import { expect, test } from "bun:test";
import { Marked } from "marked";
import { overPreviewLimit } from "../src/chatFilePolicy";
import { decodeHtmlEntities } from "../src/chatReplyImage";
import { attachReplyFileCards, chatFileFromPath, collectReplyChatFiles, FILE_LINKS, linkChatFiles, locateChatFile, setChatFileSource } from "../src/chatFiles";
import { Desk } from "../src/mygo";
import { hydrateVisualDirectives } from "../src/chatVisualBlocks";

/** Minimal standard-DOM node tree (nodeType 1 / 3) for testing browser-DOM traversal in Bun. */
class StdNode {
 parentNode: StdElement | null = null;
 readonly childNodes: StdNode[] = [];
 constructor(
  readonly nodeType: 1 | 3,
  readonly ownerDocument: StdDocument,
  private own: string = "",
 ) {}
 get textContent(): string { return this.own + this.childNodes.map(c => c.textContent).join(""); }
 set textContent(text: string) { this.childNodes.length = 0; this.own = text; }
}

class StdElement extends StdNode {
 className = "";
 type = "";
 title = "";
 readonly dataset: Record<string, string> = {};
 readonly attributes = new Map<string, string>();
 private readonly listeners = new Map<string, ((e: Event) => void)[]>();
 constructor(readonly tagName: string, doc: StdDocument) {
  super(1, doc, "");
 }
 setAttribute(name: string, value: string) { this.attributes.set(name, value); }
 getAttribute(name: string) { return this.attributes.get(name) ?? null; }
 readonly classList = { add: (name: string) => { this.className = `${this.className} ${name}`.trim(); } };
 append(...nodes: StdNode[]) { for (const node of nodes) { node.parentNode?.removeChild(node); this.appendChild(node); } }
 /** Only what a directive block and the file cards ask for: `:scope > TAG`, `section[data-directive="NAME"]`, the links. */
 querySelectorAll(selector: string): StdElement[] {
  if (selector === ".chat-file-link[data-file-path]") return this.findAll(el => el.className === "chat-file-link");
  if (selector === ":scope > .cf-card-list") return this.children.filter(el => el.className === "cf-card-list");
  const child = /^:scope > (\w+)$/.exec(selector)?.[1], name = /^section\[data-directive="(\w+)"\]$/.exec(selector)?.[1];
  if (child) return this.childNodes.filter((c): c is StdElement => c.nodeType === 1 && (c as StdElement).tagName === child.toUpperCase());
  if (name) return this.findAll(el => el.getAttribute("data-directive") === name);
  throw new Error(`unknown selector ${selector}`);
 }
 querySelector(selector: string): StdElement | null { return this.querySelectorAll(selector)[0] ?? null; }
 get children(): StdElement[] { return this.childNodes.filter((c): c is StdElement => c.nodeType === 1); }
 get firstElementChild(): StdElement | null { return this.children[0] ?? null; }
 remove() { this.parentNode?.removeChild(this); }
 replaceWith(node: StdNode) { this.parentNode?.insertBefore(node, this); this.remove(); }
 appendChild<T extends StdNode>(node: T): T {
  node.parentNode = this;
  this.childNodes.push(node);
  return node;
 }
 insertBefore<T extends StdNode>(node: T, ref: StdNode | null): T {
  node.parentNode = this;
  const idx = ref ? this.childNodes.indexOf(ref) : -1;
  if (idx < 0) this.childNodes.push(node);
  else this.childNodes.splice(idx, 0, node);
  return node;
 }
 removeChild<T extends StdNode>(node: T): T {
  const idx = this.childNodes.indexOf(node);
  if (idx >= 0) this.childNodes.splice(idx, 1);
  node.parentNode = null;
  return node;
 }
 addEventListener(type: string, fn: (e: Event) => void) {
  const list = this.listeners.get(type) ?? [];
  list.push(fn);
  this.listeners.set(type, list);
 }
 click() {
  const event = new Event("click", { bubbles: true, cancelable: true });
  let stopped = false;
  const origStop = event.stopPropagation.bind(event);
  event.stopPropagation = () => { stopped = true; origStop(); };
  let cur: StdElement | null = this;
  while (cur && !stopped) {
   for (const fn of [...(cur.listeners.get("click") ?? [])]) fn(event);
   cur = cur.parentNode;
  }
  return event;
 }
 fullText(): string {
  if (this.childNodes.length === 0) return this.textContent;
  return this.childNodes.map(c => c.nodeType === 3 ? c.textContent : (c as StdElement).fullText()).join("");
 }
 findAll(pred: (el: StdElement) => boolean): StdElement[] {
  const out: StdElement[] = [];
  for (const child of this.childNodes) {
   if (child.nodeType === 1) {
    const el = child as StdElement;
    if (pred(el)) out.push(el);
    out.push(...el.findAll(pred));
   }
  }
  return out;
 }
}

class StdDocument {
 createElement(tag: string) { return new StdElement(tag.toUpperCase(), this); }
 createTextNode(text: string) { return new StdNode(3, this, text); }
}

test("shell variable expressions in command output are not openable files", () => {
 const doc = new StdDocument();
 const box = doc.createElement("p");
 box.appendChild(doc.createTextNode("$S/apple-receipt.txt or artifacts/receipt.txt"));
 linkChatFiles(box as unknown as HTMLElement, () => {});
 expect(box.findAll(el => el.className === "chat-file-link").map(el => el.fullText())).toEqual(["artifacts/receipt.txt"]);
});

/** A `:::tree` block as the app draws it. A row is a name, or a folder's label and the rows in it;
 *  "[name](href)" is a link. */
type TreeRow = string | [string, ...TreeRow[]];

function drawTree(rows: TreeRow[]): StdElement {
 const doc = new StdDocument(), G = globalThis as unknown as { document: unknown }, before = G.document;
 const list = (items: TreeRow[]): StdElement => {
  const ul = doc.createElement("ul");
  for (const item of items) {
   const [label, ...nested] = typeof item === "string" ? [item] : item;
   const li = doc.createElement("li"), link = /^\[(.*)\]\((.*)\)(.*)$/.exec(label);
   if (link) {
    const a = doc.createElement("a");
    a.setAttribute("href", link[2]!);
    a.append(doc.createTextNode(link[1]!));
    li.append(a, doc.createTextNode(link[3]!));
   } else li.append(doc.createTextNode(label));
   if (nested.length) li.append(list(nested));
   ul.append(li);
  }
  return ul;
 };
 const reply = doc.createElement("div"), section = doc.createElement("section");
 section.setAttribute("data-directive", "tree");
 section.append(list(rows));
 reply.append(section);
 G.document = doc;
 try { hydrateVisualDirectives(reply as unknown as HTMLElement); } finally { G.document = before; }
 return reply;
}

/** What each file link in the tree opens: its path, or its two possible paths. */
function openedFrom(rows: TreeRow[], cwd?: string): (string | [string, string])[] {
 const reply = drawTree(rows), opened: (string | [string, string])[] = [];
 linkChatFiles(reply as unknown as HTMLElement, (path, other) => opened.push(other ? [path, other] : path), cwd);
 for (const link of reply.findAll(el => el.className === "chat-file-link")) link.click();
 return opened;
}

test("a file in a tree opens from the folder it stands in", () => {
 expect(openedFrom([["reports/", ["2026/ (this year)", "december.md"], "notes.md"], "README.md"]))
  .toEqual(["reports/2026/december.md", "reports/notes.md", "README.md"]);
 expect(openedFrom([["./", ["src/", "main.ts"]]])).toEqual(["src/main.ts"]);
 expect(openedFrom([[".", "main.ts"]])).toEqual(["main.ts"]);
 expect(openedFrom([["docs", "a.md"], "b.md"])).toEqual(["docs/a.md", "b.md"]);
 expect(openedFrom([["/srv/app/", "main.go:12"]], "/home/me/app")).toEqual(["/srv/app/main.go"]);
 // Written with its folder already, or from elsewhere.
 expect(openedFrom([["reports/", "reports/a.md", "/tmp/a.md"], "b.md"])).toEqual(["reports/a.md", "/tmp/a.md", "b.md"]);
 expect(openedFrom([["src/", ["src/components/", "Button.tsx"], ["src/", "deep.ts"]], "b.md"]))
  .toEqual(["src/components/Button.tsx", "src/src/deep.ts", "b.md"]);
 // A file the remark names is not in that folder.
 expect(openedFrom([["src/", "main.ts (was old/app.ts)", "from old/app.ts", "[main.ts](src/main.ts) replaces app.ts"], "b.md"]))
  .toEqual(["src/main.ts", "old/app.ts", "old/app.ts", "src/main.ts", "app.ts", "b.md"]);
 // An unclear folder adds nothing.
 expect(openedFrom([["../b/", "x.md"], ["three new files", ["sub/", "y.md"], ["/srv/", "z.md"]]])).toEqual(["x.md", "y.md", "/srv/z.md"]);
});

test("a tree's only top folder is the project folder or lies in it", () => {
 const tree: TreeRow[] = [["shop/", ["src/", "main.ts"], "package.json"]];
 expect(openedFrom(tree, "/home/me/shop")).toEqual([["src/main.ts", "shop/src/main.ts"], ["package.json", "shop/package.json"]]);
 // A worktree under another name, and a guest who is not told the folder.
 expect(openedFrom(tree, "/home/me/wt-12")).toEqual([["shop/src/main.ts", "src/main.ts"], ["shop/package.json", "package.json"]]);
 expect(openedFrom(tree)).toEqual([["shop/src/main.ts", "src/main.ts"], ["shop/package.json", "package.json"]]);
 // The app opens no path from the home folder.
 expect(openedFrom([["~/me/shop/", ["src/", "main.ts"]]], "/home/me/shop")).toEqual(["src/main.ts"]);
 expect(openedFrom([["~/other/", ["src/", "main.ts"]]], "/home/me/shop")).toEqual(["main.ts"]);
 expect(openedFrom([["~/", "main.ts"]], "/home/me/shop")).toEqual(["main.ts"]);
});

test("a file in a tree is not taken for its namesake that the file list has", () => {
 const reply = drawTree([["reports/", "notes.md"]]) as unknown as HTMLElement;
 linkChatFiles(reply, () => {}, "/home/me/shop");
 const listed = chatFileFromPath("notes.md", { title: "Release notes" });
 const cards = (...list: (typeof listed)[]) => collectReplyChatFiles(reply, { resolveFile: path => list.find(f => f.path === path) }).map(f => [f.path, f.otherPath]);
 // The list has only the other one: the agent's machine is asked for both.
 expect(cards(listed)).toEqual([["reports/notes.md", "notes.md"]]);
 expect(cards(listed, chatFileFromPath("reports/notes.md"))).toEqual([["reports/notes.md", "notes.md"]]);
});

test("a file with two possible places opens where it is", async () => {
 const file = chatFileFromPath("shop/src/main.ts", { paneId: "p1", viewToken: "t", otherPath: "src/main.ts" });
 const listed = chatFileFromPath("src/main.ts", { paneId: "p1", viewToken: "t", title: "Start here" });
 const at = async (...there: string[]) => {
  const asked: string[] = [];
  const found = await locateChatFile(file, path => path === listed.path ? listed : undefined, async f => { asked.push(f.path); return there.includes(f.path); });
  return [found?.path, found?.title, asked.length];
 };
 expect(await at("shop/src/main.ts", "src/main.ts")).toEqual(["shop/src/main.ts", "Main", 1]);
 expect(await at("src/main.ts")).toEqual(["src/main.ts", "Start here", 2]);
 expect(await at()).toEqual([undefined, undefined, 2]);
});

test("a server that cannot tell a file's size is asked for the file itself", async () => {
 const read = async (files: Record<string, string | Error>) => {
  const before = { stat: Desk.chatFileStat, range: Desk.chatFileRange, file: Desk.chatFile };
  Desk.chatFileStat = Desk.chatFileRange = (async () => { throw new Error("fs_read_range_unsupported"); }) as never;
  Desk.chatFile = (async (_token: string, path: string) => {
   const body = files[path] ?? new Error("File not found on the remote host.");
   if (body instanceof Error) throw body;
   return { name: path, mime: "text/plain", size: body.length, dataBase64: btoa(body) };
  }) as never;
  try {
   return (await locateChatFile(chatFileFromPath("shop/a.ts", { paneId: "p1", viewToken: "t", otherPath: "a.ts" })))?.path;
  } finally {
   Object.assign(Desk, { chatFileStat: before.stat, chatFileRange: before.range, chatFile: before.file });
  }
 };
 expect(await read({ "a.ts": "x" })).toBe("a.ts");
 expect(await read({ "shop/a.ts": "x", "a.ts": "x" })).toBe("shop/a.ts");
 expect(await read({ "a.ts": overPreviewLimit("a.ts", "2.0 MB", "3.0 MB") })).toBe("a.ts");
 expect(await read({})).toBeUndefined();
 // No answer about the first path: the one of the same name at the second is not taken for it.
 await expect(read({ "shop/a.ts": new Error("Timed out reading the file from the remote host."), "a.ts": "x" })).rejects.toThrow("Timed out");
});

test("a tree file's card shows the file where it is, once", async () => {
 const G = globalThis as unknown as { document: unknown }, before = G.document;
 const seen: (() => void)[] = [];
 const read: string[] = [];
 let lost = true;
 setChatFileSource({
  async stat(file) {
   if (file.path.startsWith("shop/")) throw new Error(lost ? "Timed out reading the file from the remote host." : "File not found on the remote host.");
   return { size: 1, mime: "image/png", version: "" };
  },
  async readRange() { throw new Error("read whole here"); },
  async readAll(file) { read.push(file.path); throw new Error("no picture in this test"); },
 });
 const reply = drawTree([["shop/", "logo.png", "main.ts"]]);
 G.document = reply.ownerDocument;
 try {
  const text = reply.ownerDocument.createElement("p");
  text.append(reply.ownerDocument.createTextNode("The start is main.ts."));
  reply.append(text);
  const node = reply as unknown as HTMLElement;
  linkChatFiles(node, () => {}, "/home/me/wt-12");
  const opened: (string | undefined)[][] = [];
  const cards = () => reply.findAll(el => el.className === "cf-card").map(c => c.dataset.filePath);
  const draw = () => attachReplyFileCards(node, { paneId: "p1", viewToken: "cards" }, f => opened.push([f.path, f.otherPath]), (_card, run) => seen.push(run));
  draw();
  expect(cards()).toEqual(["shop/logo.png", "shop/main.ts", "main.ts"]);
  expect(read).toEqual([]);
  // No answer: nothing is taken for the file, and the next drawing asks again.
  for (const show of seen.splice(0)) show();
  await Bun.sleep(5);
  expect(cards()).toEqual(["shop/logo.png", "shop/main.ts", "main.ts"]);
  lost = false;
  draw();
  expect(cards()).toEqual(["shop/logo.png", "shop/main.ts", "main.ts"]);
  for (const show of seen.splice(0)) show();
  await Bun.sleep(5);
  expect(cards()).toEqual(["logo.png", "main.ts"]);
  expect(read).toEqual(["logo.png"]);
  for (const card of reply.findAll(el => el.className === "cf-card")) card.click();
  expect(opened).toEqual([["logo.png", undefined], ["main.ts", undefined]]);
  // Drawn again: known at once, nobody is asked.
  draw();
  expect(cards()).toEqual(["logo.png", "main.ts"]);
  expect(seen.length).toBe(0);
 } finally {
  setChatFileSource(null);
  G.document = before;
 }
});

test("every link to a file of the agent's machine opens, also one the app cannot show", () => {
 const doc = new StdDocument();
 const markdown = new Marked(FILE_LINKS);
 const click = (target: string) => {
  // As the chat writes it. The cleaner drops an address that begins like a scheme it does not know.
  const href = decodeHtmlEntities(/href="([^"]*)"/.exec(markdown.parseInline(`[it](<${target}>)`, { async: false }))![1]!);
  const root = doc.createElement("div"), a = doc.createElement("a"), opened: string[] = [];
  let external = 0;
  root.addEventListener("click", () => { external++; });
  a.setAttribute("href", href);
  a.appendChild(doc.createTextNode("it"));
  root.appendChild(a);
  linkChatFiles(root as unknown as HTMLElement, path => opened.push(path));
  a.click();
  if (opened.length) expect(href).not.toMatch(/^[a-z][a-z0-9+.-]*:/i);
  // Only a file the app can show gets a card under the reply.
  return { opened, external, card: a.getAttribute("data-file-path") !== null };
 };
 const opens = (path: string, card = false) => ({ opened: [path], external: 0, card });
 expect(click("/work/model.bin")).toEqual(opens("/work/model.bin"));
 expect(click("file:///work/my%20model.bin#top")).toEqual(opens("/work/my model.bin"));
 expect(click("old.doc")).toEqual(opens("old.doc"));
 expect(click("build/")).toEqual(opens("build/"));
 expect(click("../other/model.bin")).toEqual(opens("../other/model.bin"));
 expect(click(".env")).toEqual(opens(".env"));
 // The line an agent names is not part of the file's name, whatever else keeps the file from a card.
 expect(click("/home/x/.cache/worktrees/app/src/foo.ts:12")).toEqual(opens("/home/x/.cache/worktrees/app/src/foo.ts"));
 expect(click("/home/x/.cache/worktrees/app/src/foo.ts#L12-L20")).toEqual(opens("/home/x/.cache/worktrees/app/src/foo.ts"));
 expect(click("main.c:10")).toEqual(opens("main.c"));
 expect(click("app.ts:42")).toEqual(opens("app.ts", true));
 expect(click("file:///work/app.ts:42")).toEqual(opens("/work/app.ts", true));
 expect(click("server.log:3:7")).toEqual(opens("server.log"));
 expect(click("Makefile:12")).toEqual(opens("Makefile", true));
 expect(click("file:///work/it&#39;s&#x20;new.md")).toEqual(opens("/work/it's new.md", true));
 // Not rewritten to a wrong name: the click says why nothing opens.
 expect(markdown.parseInline("[it](<file:///work/caf&eacute;.md>)")).toContain('href="file:///work/caf&eacute;.md"');
 expect(click("file:///work/50%25%20a%26b.ts")).toEqual(opens("/work/50% a&b.ts", true));
 expect(click("/work/report.pdf")).toEqual(opens("/work/report.pdf", true));
 for (const href of ["https://example.com/model.bin", "//example.com/model.bin", "file://other-host/model.bin", "mailto:a@example.com", "a@example.com", "javascript:x", "#top",
  "www.example.com", "example.com/docs", "example.com:8080", "example.com:8080/docs", "localhost:3000", "127.0.0.1:8080", "127.0.0.1:8080/docs", "tel:12345"]) {
  expect([href, click(href)]).toEqual([href, { opened: [], external: 1, card: false }]);
 }
});

test("a link address is left as it is or becomes a path of this machine, never another address", () => {
 let seed = 106;
 const next = (n: number) => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return Math.floor(seed / 4294967296 * n); };
 const starts = ["file:///", "FILE://localhost/", "file://", "file:", "main.c", "a.ts", "javascript:", ""];
 const parts = ["file:", "FILE:", "//", "/", "\\", "localhost", "evil.example", "javascript:", "data:", "C:", "a.ts", "main.c", ":12", ":3:7", ":1-2", ".", "..", "#L4", "?q", "%2F", "alert(1)", " ", "&#47;", "&sol;", "&#92;", "&#9;", "&amp;", "%5C", "%26%2347;"];
 let rewritten = 0;
 for (let i = 0; i < 500; i++) {
  const href = starts[next(starts.length)]! + Array.from({ length: 1 + next(4) }, () => parts[next(parts.length)]!).join("");
  const token = { href };
  FILE_LINKS.renderer!.link!.call({} as never, token as never);
  if (token.href === href) continue;
  rewritten++;
  // One slash and then a name, or ./: a browser takes "//host" and "/\host" for another computer. No "&" is left,
  // as the page would read a character reference (&#47;) as the slash it names.
  expect([href, token.href]).toEqual([href, expect.stringMatching(/^(?:\/(?![\\/])|\.\/)[^&\\]*$/)]);
 }
 expect(rewritten).toBeGreaterThan(20);
});

test("linkChatFiles decorates filenames, inline code, and local anchors while preserving text, code copy, and external links", () => {
 const doc = new StdDocument();
 const root = doc.createElement("div");
 const opened: string[] = [];
 let externalClicks = 0;
 let copyClicks = 0;

 // Simulates chatMarkdown's delegated external-link handler on the container.
 root.addEventListener("click", () => { externalClicks++; });

 // Prose paragraph with bare filenames, punctuation, and line/col suffix.
 const p = doc.createElement("p");
 p.appendChild(doc.createTextNode("Open copy.md for final copy, "));
 const inlineCode = doc.createElement("code");
 inlineCode.appendChild(doc.createTextNode("src/chatFiles.ts:42:10"));
 p.appendChild(inlineCode);
 p.appendChild(doc.createTextNode(", or (trail.webp). Ignore https://example.com/a.md and .env and alice@copy.md."));
 root.appendChild(p);

 // Local markdown anchor vs external markdown anchor.
 const pLinks = doc.createElement("p");
 const localA = doc.createElement("a");
 localA.setAttribute("href", "docs/copy.md#section");
 localA.appendChild(doc.createTextNode("final copy"));
 const extA = doc.createElement("a");
 extA.setAttribute("href", "https://example.com/copy.md");
 extA.appendChild(doc.createTextNode("copy.md"));
 pLinks.appendChild(localA);
 pLinks.appendChild(doc.createTextNode(" / "));
 pLinks.appendChild(extA);
 root.appendChild(pLinks);

 // Code block with copy button: must remain untouched.
 const codeHost = doc.createElement("div");
 codeHost.className = "chat-code";
 const gcode = doc.createElement("div");
 gcode.className = "gcode";
 const pre = doc.createElement("pre");
 pre.appendChild(doc.createTextNode("import './copy.md';\nconst f = 'src/chatFiles.ts';"));
 const copyBtn = doc.createElement("button");
 copyBtn.className = "gcode-copy";
 copyBtn.appendChild(doc.createTextNode("Copy"));
 copyBtn.addEventListener("click", (e) => { e.stopPropagation(); copyClicks++; });
 gcode.appendChild(pre);
 gcode.appendChild(copyBtn);
 codeHost.appendChild(gcode);
 root.appendChild(codeHost);

 const beforeText = root.fullText();
 linkChatFiles(root as unknown as HTMLElement, path => opened.push(path));
 // Idempotency: calling twice must not duplicate buttons or listeners.
 linkChatFiles(root as unknown as HTMLElement, path => opened.push(path));

 expect(root.fullText()).toBe(beforeText);

 const links = root.findAll(el => el.className.split(/\s+/).includes("chat-file-link"));
 expect(links.map(l => [l.tagName, l.fullText(), l.getAttribute("data-file-path")])).toEqual([
  ["A", "copy.md", "copy.md"],
  ["A", "src/chatFiles.ts:42:10", "src/chatFiles.ts"],
  ["A", "trail.webp", "trail.webp"],
  ["A", "final copy", "docs/copy.md"],
 ]);

 // Clicking each decorated link calls open() with normalized path and stops propagation.
 for (const link of links) link.click();
 expect(opened).toEqual(["copy.md", "src/chatFiles.ts", "trail.webp", "docs/copy.md"]);
 expect(externalClicks).toBe(0);

 // External link still bubbles to external handler and never calls open().
 extA.click();
 expect(externalClicks).toBe(1);
 expect(opened).toHaveLength(4);

 // Code block copy button still works and pre has no .chat-file-link inside.
 expect(codeHost.findAll(el => el.className.includes("chat-file-link"))).toHaveLength(0);
 copyBtn.click();
 expect(copyClicks).toBe(1);
});

test("seeded fuzz: 320 boundary inputs obey safety, normalization, text-preservation, and idempotency invariants", () => {
 // Deterministic xorshift32 PRNG.
 let seed = 0x5eed1234;
 const next = () => {
  seed ^= seed << 13;
  seed ^= seed >>> 17;
  seed ^= seed << 5;
  return (seed >>> 0) / 0x100000000;
 };
 const pick = <T>(arr: readonly T[]): T => arr[Math.floor(next() * arr.length)]!;

 const fragments = [
  "copy.md", "src/chatFiles.ts:42:10", "./README.md#L1-L9", "/Users/me/index.html",
  "~/docs/guide.md", "C:\\work\\app.rs:7", "assets/trail.webp", "Makefile", "Dockerfile",
  "https://example.com/copy.md", "http://localhost:8080/app.ts", "mailto:a@copy.md",
  "javascript:alert(1)", "data:text/html,index.html", "file:///Users/me/notes.md",
  "file://evil.com/share/notes.md", "alice@example.com", "bob@copy.md",
  ".env", ".env.local", ".git/config", "~/.ssh/id_rsa", "dir/.hidden.ts",
  "credentials.json", "secrets.yaml", "private.key", "cert.pem", "/etc/passwd",
  "../escape.ts", "a/../b.ts", "%2e%2e/etc/passwd", "example.com/foo.ts",
  "Node.js", "Next.js", "console.log", "foo.ts()", "v1.2.3", "light/dark",
  "`inline.ts`", "```ts\nfenced.ts\n```", "[lbl](docs/a.md#top)", "[ext](https://x.io/b.md)",
  "unbalanced `backtick", "[unclosed(paren.md", "\u0000bad.ts", "\u202erev.ts",
  "a.ts,b.md;c.json", "(wrap.ts).", "\"quoted.css\"", "emoji-\ud83d\ude80.md",
 ];
 const joins = [" ", "\n", ", ", " (", ") ", ": ", " — ", "\t", " / "];

 const secretExts = new Set(["pem", "key", "p12", "pfx", "jks", "keystore", "kdbx", "ovpn", "ppk", "htpasswd", "secret", "secrets"]);
 const assertValidPath = (p: string) => {
  expect(p.length).toBeGreaterThan(0);
  expect(p.length).toBeLessThanOrEqual(4096);
  expect(p).not.toMatch(/^(?:https?|file|mailto|javascript|data|vbscript|blob):/i);
  expect(p).not.toMatch(/:\d+(?::\d+)?(?:-\d+(?::\d+)?)?$/);
  expect(p).not.toMatch(/#L\d+/i);
  expect(p).not.toMatch(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/);
  const withoutPrefix = p.replace(/^(?:[A-Za-z]:\/|~\/|\/)/, "");
  for (const seg of withoutPrefix.split("/")) {
   expect(seg.length).toBeGreaterThan(0);
   expect(seg.startsWith(".")).toBe(false);
  }
  const base = withoutPrefix.split("/").pop()!.toLowerCase();
  const dot = base.lastIndexOf(".");
  if (dot > 0) expect(secretExts.has(base.slice(dot + 1))).toBe(false);
  expect(["id_rsa", "id_ed25519", "passwd", "shadow", "credentials.json", "secrets.yaml"]).not.toContain(base);
 };

 for (let i = 0; i < 320; i++) {
  const count = 1 + Math.floor(next() * 8);
  let text = "";
  for (let j = 0; j < count; j++) {
   if (j > 0) text += pick(joins);
   text += pick(fragments);
  }

  const doc = new StdDocument();
  const box = doc.createElement("div");
  const p = doc.createElement("p");
  p.appendChild(doc.createTextNode(text));
  box.appendChild(p);
  const opened: string[] = [];
  linkChatFiles(box as unknown as HTMLElement, path => opened.push(path));
  expect(box.fullText()).toBe(text);
  const firstCount = box.findAll(el => el.className.includes("chat-file-link")).length;
  linkChatFiles(box as unknown as HTMLElement, path => opened.push(path));
  const secondLinks = box.findAll(el => el.className.includes("chat-file-link"));
  expect(secondLinks).toHaveLength(firstCount);
  for (const link of secondLinks) {
   const fp = link.getAttribute("data-file-path")!;
   assertValidPath(fp);
  }
 }
});

test("isSecretFilename matches every shared vector in internal/filepolicy/secret_filenames.json", async () => {
 const { isSecretFilename } = await import("../src/chatFilePolicy");
 const shared = await import("../internal/filepolicy/secret_filenames.json");
 expect(shared.testCases.length).toBeGreaterThan(0);
 for (const tc of shared.testCases) {
  expect(isSecretFilename(tc.name)).toBe(tc.secret);
 }
});

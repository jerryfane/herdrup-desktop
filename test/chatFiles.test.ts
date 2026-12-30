import { expect, test } from "bun:test";
import { linkChatFiles } from "../src/chatFiles";
import { treeFolder } from "../src/chatVisualBlocks";

/** Minimal standard-DOM node tree (nodeType 1 / 3) for testing browser-DOM traversal in Bun. */
class StdNode {
 parentNode: StdElement | null = null;
 readonly childNodes: StdNode[] = [];
 constructor(
  readonly nodeType: 1 | 3,
  readonly ownerDocument: StdDocument,
  public textContent: string = "",
 ) {}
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

test("a file in a tree opens from the folder it stands in", () => {
 const open = (dir: string | null, text: string, cwd?: string, root?: string) => {
  const doc = new StdDocument();
  const label = doc.createElement("span");
  if (dir !== null) label.setAttribute("data-file-dir", dir);
  if (root) label.setAttribute("data-file-root", root);
  const code = doc.createElement("code");
  code.appendChild(doc.createTextNode(text));
  label.appendChild(code);
  const opened: string[] = [];
  linkChatFiles(label as unknown as HTMLElement, path => opened.push(path), cwd);
  for (const link of label.findAll(el => el.className === "chat-file-link")) link.click();
  expect(label.fullText()).toBe(text);
  return opened;
 };
 expect(open(null, "december.md")).toEqual(["december.md"]);
 expect(open("reports/2026/", "december.md")).toEqual(["reports/2026/december.md"]);
 expect(open("/srv/app/", "main.go:12")).toEqual(["/srv/app/main.go"]);
 // Written with its folder already, or from elsewhere.
 expect(open("reports/", "reports/a.md")).toEqual(["reports/a.md"]);
 expect(open("reports/", "/tmp/a.md")).toEqual(["/tmp/a.md"]);
 // A file the remark names is not in that folder.
 expect(open("src/", "main.ts (was old/app.ts)")).toEqual(["src/main.ts", "old/app.ts"]);
 expect(open("src/", "from old/app.ts")).toEqual(["old/app.ts"]);
 // A tree that starts at the working folder itself.
 expect(open("shop/src/", "main.ts", "/home/me/shop", "shop/")).toEqual(["src/main.ts"]);
 expect(open("shop/src/", "main.ts", "/home/me/shop")).toEqual(["shop/src/main.ts"]);
 expect(open("shop/src/", "main.ts", "/home/me/other", "shop/")).toEqual(["shop/src/main.ts"]);
});

test("a tree's folder names add up, and an unclear one adds nothing", () => {
 expect(treeFolder("", "reports/")).toBe("reports/");
 expect(treeFolder("reports/", "2026/ (this year)")).toBe("reports/2026/");
 expect(treeFolder("", "./")).toBe("");
 expect(treeFolder("", ".")).toBe("");
 expect(treeFolder("", "docs")).toBe("docs/");
 expect(treeFolder("a/", "/srv/app/")).toBe("/srv/app/");
 expect(treeFolder("a/", "../b/")).toBeNull();
 expect(treeFolder("a/", "three new files")).toBeNull();
 expect(treeFolder(null, "sub/")).toBeNull();
 expect(treeFolder(null, "/srv/")).toBe("/srv/");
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

import { observeThumbVisible, openInlinePageViewer, openViewer, thumbnail, thumbnailFailed } from "./chatFileViewers";
import { buildChatFileCard, cardPreviewWaits, createInlinePageController, renderChatFileCards, cardSubtitle, kindLabel, type InlinePageController } from "./chatFileCard";
import { isSecretFilePath, isSecretFilename } from "./chatFilePolicy";
import { joinTreePath, treeFolders, type TreeFolder } from "./chatTreeFiles";
import {
  chatFileIsThere,
  setActiveChatFileToken,
  setChatFileSource,
  saveChatFile,
  shareChatFile,
  type ChatFileByteSource,
} from "./chatFileReader";
import { decodeHtmlEntities } from "./chatReplyImage";
import type { MarkedExtension } from "marked";
import { isMyGo } from "mygo-runtime";
import { Desk } from "./mygo";

export type CommentSender = (
  message: string,
  attachments: { name: string; blob: Blob }[],
) => Promise<void> | void;

let activeCommentSender: CommentSender | null = null;

export function setActiveCommentSender(sender: CommentSender | null): void {
  activeCommentSender = sender;
}

export function getActiveCommentSender(): CommentSender | null {
  return activeCommentSender;
}

export async function captureNativeCommentCrop(rect: {
  x: number;
  y: number;
  width: number;
  height: number;
}): Promise<Blob | null> {
  if (!isMyGo()) return null;
  try {
    const b64 = await Desk.siteCaptureCrop(rect.x, rect.y, rect.width, rect.height);
    if (!b64) return null;
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type: "image/png" });
  } catch {
    return null;
  }
}

export type ChatFileKind =
  | "image"
  | "pdf"
  | "sheet"
  | "document"
  | "slides"
  | "audio"
  | "video"
  | "page"
  | "text"
  | "archive"
  | "other";

export interface ChatFile {
  id: string;
  title: string;
  path: string;
  kind: ChatFileKind;
  mime: string;
  size?: number;
  namedAt: number;
  exists: boolean;
  paneId: string;
  hostId: string;
  viewToken?: string;
  /** Where the file is when it is not at `path`: a file tree can be read two ways (see TreeFolder). */
  otherPath?: string;
}

export interface ViewerControl {
  id: string;
  label: string;
  icon: string;
  /** Returns a promise when it takes a while (Save): its button shows a spinner until then. */
  run(): void | Promise<void>;
  value?: string;
  disabled?: boolean;
}

export interface ChatFileViewer {
  element: HTMLElement;
  controls(): ViewerControl[];
  onControlsChanged(cb: () => void): void;
  getData?(): Uint8Array | Blob | undefined;
  /** For a viewer whose content runs (a page): its chat closes and may come back. True when there
   *  is something to keep; the element must then stay in the document, where it is. */
  suspend?(): boolean;
  /** The chat is open again, with `file` bound to its new view. */
  resume?(file: ChatFile): void;
  dispose(): void;
}

export { isSecretFilePath };

export {
  openViewer,
  openInlinePageViewer,
  thumbnail,
  thumbnailFailed,
  buildChatFileCard,
  createInlinePageController,
  renderChatFileCards,
  cardSubtitle,
  kindLabel,
  setActiveChatFileToken,
  setChatFileSource,
  saveChatFile,
  shareChatFile,
  isSecretFilename,
  type ChatFileByteSource,
  type InlinePageController,
};

const MAX_PATH_LEN = 4096;

/** Curated extensions allowed for bare filenames without a directory separator.
 *  Excludes web TLDs (.com, .org, .io, .dev, .app, .ai, .co, .net, .me, .gg, .tv)
 *  and common code property/method names (.log, .map, .set, .get, .run, .end, .env). */
const BARE_EXTENSIONS = new Set([
 "ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs",
 "html", "htm", "css", "scss", "sass", "less", "vue", "svelte", "astro",
 "md", "mdx", "markdown", "txt", "rst", "adoc", "tex", "csv", "tsv",
 "json", "jsonc", "jsonl", "yaml", "yml", "toml", "ini", "xml",
 "rs", "go", "py", "rb", "php", "java", "kt", "kts", "scala", "swift",
 "cc", "cpp", "cxx", "hh", "hpp", "cs", "zig", "nim",
 "ex", "exs", "erl", "hrl", "hs", "ml", "mli", "clj", "cljs", "lua", "dart",
 "sql", "graphql", "gql", "proto", "tf", "hcl", "nix", "cmake", "diff", "patch",
 "sh", "bash", "zsh", "fish", "ps1", "bat", "cmd",
 "png", "jpg", "jpeg", "gif", "webp", "svg",
 "pdf", "xlsx", "docx", "pptx",
 "mp3", "wav", "ogg", "m4a", "aac", "flac", "mp4", "webm", "mov", "m4v",
 "zip", "tar", "gz", "tgz", "7z", "bz2", "xz",
]);

const PATH_ONLY_EXTENSIONS = new Set(["c", "h", "r", "log", "cfg", "conf", "mk", "awk", "sed", "vim", "el", "org"]);
const BARE_EXTENSIONLESS = new Set([
 "Makefile", "Dockerfile", "Containerfile", "Justfile", "justfile", "Gemfile", "Rakefile", "Vagrantfile", "Procfile", "Brewfile",
]);
const PATH_EXTENSIONLESS = new Set([
 ...BARE_EXTENSIONLESS, "README", "LICENSE", "CHANGELOG", "AUTHORS", "NOTICE", "COPYING",
]);

/** Well-known framework/product names that look like bare filenames in prose. */
const PRODUCT_NAME = /^(?:(?:node|next|nuxt|vue|react|three|chart|express|d3|p5|alpine|solid|ember|backbone|reveal|highlight|prism|marked)\.js|bun\.sh)$/i;

/** Web TLDs used to reject domain-prefixed relative paths like example.com/foo.ts. */
const WEB_TLDS = new Set([
 "com", "org", "net", "io", "dev", "app", "ai", "co", "edu", "gov",
 "uk", "de", "fr", "me", "gg", "tv", "xyz", "cloud", "page", "site", "info", "biz",
]);

const SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;
const WINDOWS_DRIVE_RE = /^[a-z]:[\\/]/i;
const LINE_HASH_RE = /#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?$/i;
const LINE_COLON_RE = /:\d+(?::\d+)?(?:-\d+(?::\d+)?)?$/;
const EMAIL_RE = /^[^/\s@]+@[^/\s@]+\.[^/\s@]+$/;

const SKIP_TAGS = new Set([
 "pre", "svg", "math", "script", "style", "noscript", "textarea", "input", "select", "button",
]);

const SKIP_CLASSES = [
 "chat-comment-header", "chat-comment-item-target", "chat-comment-details",
 "gcode", "chat-code", "chat-diagram", "chat-svg", "chat-math", "katex", "chat-file-link",
];

const boundLinks = new WeakSet<object>();

interface FileSpan {
 start: number;
 end: number;
 raw: string;
 path: string;
 other?: string;
}

function hasControlOrBidi(s: string): boolean {
 for (let i = 0; i < s.length; i++) {
  const c = s.charCodeAt(i);
  if (c < 0x20 || c === 0x7f) return true;
  if ((c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069)) return true;
 }
 return false;
}

function percentDecodeUtf8(input: string): string | null {
 try { return decodeURIComponent(input); }
 catch { return null; }
}

function looksLikeDomainSegment(segment: string): boolean {
 const lower = segment.toLowerCase();
 if (lower.startsWith("www.")) return true;
 const dot = lower.lastIndexOf(".");
 if (dot <= 0) return false;
 return WEB_TLDS.has(lower.slice(dot + 1));
}

function isValidFilename(base: string, hasDir: boolean): boolean {
 if (!base || base.startsWith(".")) return false;
 if (isSecretFilename(base)) return false;
 if (hasDir ? PATH_EXTENSIONLESS.has(base) : BARE_EXTENSIONLESS.has(base)) return true;
 const dot = base.lastIndexOf(".");
 if (dot <= 0 || dot === base.length - 1) return false;
 const stem = base.slice(0, dot);
 const ext = base.slice(dot + 1).toLowerCase();
 if (!stem || !/^[A-Za-z0-9_]/.test(stem)) return false;
 if (!hasDir) {
  if (base.includes("@")) return false;
  if (PRODUCT_NAME.test(base)) return false;
  return BARE_EXTENSIONS.has(ext);
 }
 return BARE_EXTENSIONS.has(ext) || PATH_ONLY_EXTENSIONS.has(ext);
}

/** The path a raw path or link target names, without file://, query, heading and line numbers, and whether it was
 *  percent-decoded. Null for a web address, a heading, an e-mail address or a path of another computer. */
function namedPath(raw: string, fromLink: boolean): { path: string; decoded: boolean } | null {
 let s = raw.trim();
 if (fromLink && s.startsWith("<") && s.endsWith(">")) s = s.slice(1, -1).trim();
 if (!s || s.length > MAX_PATH_LEN || hasControlOrBidi(s)) return null;

 // Handle local file:// URLs; reject remote file:// hosts and all other URL schemes.
 let decoded = false;
 if (s.length >= 7 && s.slice(0, 7).toLowerCase() === "file://") {
  const rest = s.slice(7);
  const slash = rest.indexOf("/");
  if (slash < 0) return null;
  const authority = rest.slice(0, slash);
  if (authority !== "" && authority.toLowerCase() !== "localhost") return null;
  let pathPart = rest.slice(slash);
  const hash = pathPart.indexOf("#");
  if (hash >= 0) pathPart = pathPart.slice(0, hash);
  const query = pathPart.indexOf("?");
  if (query >= 0) pathPart = pathPart.slice(0, query);
  const unescaped = percentDecodeUtf8(pathPart);
  if (unescaped === null) return null;
  s = unescaped;
  decoded = true;
  if (s.length >= 3 && s[0] === "/" && WINDOWS_DRIVE_RE.test(s.slice(1))) s = s.slice(1);
 } else {
  if (s.startsWith("#")) return null;
  // A bare basename followed by a line number (app.ts:42) looks like a URI scheme.
  if (SCHEME_RE.test(s.replace(LINE_COLON_RE, "")) && !WINDOWS_DRIVE_RE.test(s)) return null;
  if (fromLink) {
   const hash = s.indexOf("#");
   if (hash >= 0) s = s.slice(0, hash);
   const query = s.indexOf("?");
   if (query >= 0) s = s.slice(0, query);
   const unescaped = percentDecodeUtf8(s);
   if (unescaped === null) return null;
   s = unescaped;
   decoded = true;
  }
 }

 if (!s || s.length > MAX_PATH_LEN || hasControlOrBidi(s)) return null;
 if (s.startsWith("//") || s.startsWith("\\\\")) return null;

 // Strip line/column suffixes (#L10-L20, :42:10).
 s = s.replace(LINE_HASH_RE, "");
 // Keep Windows drive colon intact when stripping :line:col.
 const drivePrefix = WINDOWS_DRIVE_RE.test(s) ? s.slice(0, 2) : "";
 let body = drivePrefix ? s.slice(2) : s;
 body = body.replace(LINE_COLON_RE, "");
 s = drivePrefix + body;
 return !s || EMAIL_RE.test(s) ? null : { path: s, decoded };
}

/** Normalize a raw path/link target to a clean local file path string with no URL scheme
 *  and no line/column suffix, or null when invalid, external, secret, dotfile, or traversal. */
function normalizeFilePath(raw: string, opts: { allowBare: boolean; fromLink: boolean }): string | null {
 const named = namedPath(raw, opts.fromLink);
 if (!named) return null;
 const { path: s, decoded } = named;
 if (s.endsWith("/") || s.endsWith("\\")) return null;

 // Normalize path prefix and separators.
 let prefix = "";
 let rest = s;
 if (WINDOWS_DRIVE_RE.test(s)) {
  prefix = s.slice(0, 2) + "/";
  rest = s.slice(3).replace(/\\/g, "/");
 } else {
  if (s.includes("\\")) return null;
  if (s.startsWith("/")) {
   prefix = "/";
   rest = s.slice(1);
  } else if (s.startsWith("~/")) {
   prefix = "~/";
   rest = s.slice(2);
  } else {
   while (rest.startsWith("./")) rest = rest.slice(2);
  }
 }

 // Shell-variable paths are expressions, not filenames we can open.
 if (!rest || /(?:^|\/)\$(?:[a-zA-Z_]|\{)/.test(rest)) return null;
 const rawSegments = rest.split("/");
 const segments: string[] = [];
 for (const seg of rawSegments) {
  if (seg === "") continue;
  if (seg === "." || seg === ".." || seg.startsWith(".")) return null;
  if (/[<>"|?*`]/.test(seg)) return null;
  if (!decoded && /\s/.test(seg)) return null;
  if (seg.trim() !== seg) return null;
  segments.push(seg);
 }
 if (segments.length === 0) return null;

 const hasDir = prefix !== "" || segments.length > 1;
 if (prefix === "" && segments.length > 1 && looksLikeDomainSegment(segments[0]!)) return null;

 const base = segments[segments.length - 1]!;
 if (!hasDir && !opts.allowBare) return null;
 if (!isValidFilename(base, hasDir)) return null;

 const normalized = prefix + segments.join("/");
 return normalized.length <= MAX_PATH_LEN ? normalized : null;
}

/** The path of a link normalizeFilePath does not take: of a type the app does not know, hidden, a folder. The app says
 *  why it cannot show it. Null for an address, also one without a scheme (example.com/docs, localhost:3000, tel:123). */
function otherLinkedPath(href: string): string | null {
 const path = namedPath(href, true)?.path.replace(/^(?:\.\/)+(?=.)/, "");
 if (!path) return null;
 const first = path.split(/[\\/]/, 1)[0]!.replace(/:\d+$/, "");
 if (looksLikeDomainSegment(first) || /^\d+(?:\.\d+){3}$/.test(first)) return null;
 return SCHEME_RE.test(href.trim()) && !/[.\\/]/.test(path) ? null : path;
}

/** Writes links like `main.c:10` and `file:///work/a.md` as plain paths: the message cleaner (messageSanitize.ts) drops
 *  an address that begins like a scheme it does not know. linkChatFiles opens them. */
export const FILE_LINKS: MarkedExtension = {
 renderer: {
  link(token) {
   if (!SCHEME_RE.test(token.href)) return false;
   const href = decodeHtmlEntities(token.href);
   // Any other name for a character (&eacute;) only the page itself can read.
   if (/&[a-z][a-z0-9]*;/i.test(href)) return false;
   const path = normalizeFilePath(href, { allowBare: true, fromLink: true }) ?? otherLinkedPath(href);
   if (!path || WINDOWS_DRIVE_RE.test(path)) return false;
   // Encoded, so that neither a character reference (&#47;) nor a backslash can turn the path into another address.
   token.href = (path.startsWith("/") ? "" : "./") + path.replace(/[%&#?\\]/g, encodeURIComponent);
   return false;
  },
 },
};

const DELIMITERS = new Set([
 ",", ";", "=", "(", ")", "[", "]", "{", "}", "<", ">", "\"", "'", "`", "*", "~", "—", "–", "\u201c", "\u201d", "\u2018", "\u2019",
]);

function mightContainFile(text: string): boolean {
 if (text.length < 3) return false;
 if (text.includes(".") || text.includes("/") || text.includes("\\")) return true;
 for (const name of BARE_EXTENSIONLESS) {
  if (text.includes(name)) return true;
 }
 return false;
}

function isWhitespace(ch: string): boolean {
 return ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f" || ch === "\v" || ch === "\u00a0";
}

function stripOuterWrapper(text: string, start: number, end: number): [number, number] {
 while (start < end && DELIMITERS.has(text[start]!)) start++;
 while (end > start && (DELIMITERS.has(text[end - 1]!) || text[end - 1] === "." || text[end - 1] === ":" || text[end - 1] === "!" || text[end - 1] === "?")) end--;
 return [start, end];
}

const OPAQUE_SCHEME_RE = /^(?:data|javascript|vbscript|blob|mailto):/i;

/** Scan plain text for valid local file path spans in left-to-right order. */
function scanFileSpans(text: string): FileSpan[] {
 if (!mightContainFile(text)) return [];
 const spans: FileSpan[] = [];
 const len = text.length;
 let i = 0;

 while (i < len) {
  while (i < len && isWhitespace(text[i]!)) i++;
  if (i >= len) break;
  const chunkStart = i;
  while (i < len && !isWhitespace(text[i]!)) i++;
  const chunkEnd = i;

  const [chunkUwStart, chunkUwEnd] = stripOuterWrapper(text, chunkStart, chunkEnd);
  if (OPAQUE_SCHEME_RE.test(text.slice(chunkUwStart, chunkUwEnd))) continue;

  // Split chunk on comma/semicolon first so `a.ts,https://example.com/b.ts` isolates each item.
  let segStart = chunkStart;
  while (segStart < chunkEnd) {
   let segEnd = segStart;
   while (segEnd < chunkEnd && text[segEnd] !== "," && text[segEnd] !== ";") segEnd++;

   const [uwStart, uwEnd] = stripOuterWrapper(text, segStart, segEnd);
   const unwrapped = text.slice(uwStart, uwEnd);

   // Whole-segment URL/email checks before sub-splitting.
   if (unwrapped.includes("://")) {
    if (unwrapped.slice(0, 7).toLowerCase() === "file://") {
     const path = normalizeFilePath(unwrapped, { allowBare: false, fromLink: false });
     if (path) spans.push({ start: uwStart, end: uwEnd, raw: unwrapped, path });
    }
    segStart = segEnd + 1;
    continue;
   }
   if (EMAIL_RE.test(unwrapped)) {
    segStart = segEnd + 1;
    continue;
   }

   // Sub-split on wrapper/delimiter characters (keeping `~/` intact when `~` starts a home path).
   let subStart = segStart;
   while (subStart < segEnd) {
    while (subStart < segEnd && DELIMITERS.has(text[subStart]!) && !(text[subStart] === "~" && text[subStart + 1] === "/")) {
     subStart++;
    }
    if (subStart >= segEnd) break;
    let subEnd = subStart;
    while (subEnd < segEnd) {
     const ch = text[subEnd]!;
     if (DELIMITERS.has(ch) && !(ch === "~" && subEnd === subStart && text[subEnd + 1] === "/")) break;
     subEnd++;
    }

    let candEnd = subEnd;
    while (candEnd > subStart) {
     const last = text[candEnd - 1]!;
     if (last === "." || last === ":" || last === "!" || last === "?") candEnd--;
     else break;
    }

    if (candEnd > subStart) {
     const candidate = text.slice(subStart, candEnd);
     const prevChar = subStart > 0 ? text[subStart - 1]! : "";
     const nextChar = candEnd < len ? text[candEnd]! : "";
     // Skip email tail (`alice@copy.md`) and function calls (`foo.ts()`).
     const blockedPrev = prevChar === "@" && !candidate.startsWith("/");
     const blockedNext = nextChar === "(" && !candidate.includes("/") && !candidate.includes("\\");
     if (!blockedPrev && !blockedNext) {
      const path = normalizeFilePath(candidate, { allowBare: true, fromLink: false });
      if (path) spans.push({ start: subStart, end: candEnd, raw: candidate, path });
     }
    }
    subStart = subEnd + 1;
   }
   segStart = segEnd + 1;
  }
 }

 return spans;
}

function hasAnyClass(el: Element, names: readonly string[]): boolean {
 const cls = typeof el.className === "string" ? el.className : "";
 if (!cls) return false;
 const tokens = cls.split(/\s+/);
 for (const name of names) {
  if (tokens.includes(name)) return true;
 }
 return false;
}

function shouldSkipElement(el: HTMLElement): boolean {
 const tag = el.tagName.toLowerCase();
 if (SKIP_TAGS.has(tag)) return true;
 if (hasAnyClass(el, SKIP_CLASSES)) return true;
 if (el.getAttribute?.("contenteditable") === "true") return true;
 // Multiline <code> blocks (e.g. readableMarkdown) are code blocks, not inline filenames.
 if (tag === "code" && (el.textContent ?? "").includes("\n")) return true;
 return false;
}

/** Opens a named file. `other` is its second possible path, see TreeFolder. */
type OpenNamedFile = (path: string, other?: string) => void;

function createFileLink(doc: Document, { raw, path, other }: FileSpan, open: OpenNamedFile): HTMLAnchorElement {
 const link = doc.createElement("a");
 link.className = "chat-file-link";
 link.setAttribute("role", "button");
 link.setAttribute("tabindex", "0");
 link.textContent = raw;
 link.title = path;
 link.setAttribute("data-file-path", path);
 if (link.dataset) {
  link.dataset.filePath = path;
  if (other) link.dataset.fileOther = other;
 }
 link.addEventListener("click", (e: Event) => {
  e.preventDefault();
  e.stopPropagation();
  open(path, other);
 });
 link.addEventListener("keydown", (e: Event) => {
  const key = (e as KeyboardEvent).key;
  if (key === "Enter" || key === " ") {
   e.preventDefault();
   e.stopPropagation();
   open(path, other);
  }
 });
 boundLinks.add(link);
 return link;
}

function decorateAnchor(anchor: HTMLElement, open: OpenNamedFile): void {
 if (boundLinks.has(anchor) || hasAnyClass(anchor, ["chat-file-link"])) return;
 const href = anchor.getAttribute?.("href") ?? "";
 if (!href) return;
 const known = normalizeFilePath(href, { allowBare: true, fromLink: true });
 const path = known ?? otherLinkedPath(href);
 if (!path) return;

 if (known) {
  const existing = typeof anchor.className === "string" ? anchor.className.trim() : "";
  anchor.className = existing ? `${existing} chat-file-link` : "chat-file-link";
  anchor.setAttribute("data-file-path", path);
  if (anchor.dataset) anchor.dataset.filePath = path;
 }
 if (!anchor.title) anchor.title = path;
 anchor.addEventListener("click", (e: Event) => {
  e.preventDefault();
  e.stopPropagation();
  open(path);
 });
 boundLinks.add(anchor);
}

function replaceTextNode(doc: Document, textNode: Node, spans: readonly FileSpan[], open: OpenNamedFile): void {
 const parent = textNode.parentNode;
 if (!parent) return;
 const text = textNode.textContent ?? "";
 let cursor = 0;
 for (const span of spans) {
  if (span.start > cursor) {
   parent.insertBefore(doc.createTextNode(text.slice(cursor, span.start)), textNode);
  }
  parent.insertBefore(createFileLink(doc, span, open), textNode);
  cursor = span.end;
 }
 if (cursor < text.length) {
  parent.insertBefore(doc.createTextNode(text.slice(cursor)), textNode);
 }
 parent.removeChild(textNode);
}

/** Safely decorate rendered chat row filenames with `.chat-file-link` clickable accessible
 *  controls without altering surrounding text, code blocks/copy controls, or external links. */
export function linkChatFiles(container: HTMLElement, open: OpenNamedFile, cwd = ""): void {
 if (!container) return;
 const doc = container.ownerDocument ?? (typeof document !== "undefined" ? document : null);
 if (!doc) return;

 const folders = new Map<Element, TreeFolder>();
 /** `row`: the tree row being read, until its name was. */
 const walk = (el: HTMLElement, row: { folder: TreeFolder; named: boolean } | null) => {
  if (shouldSkipElement(el)) return;
  if (hasAnyClass(el, ["chat-tree"])) for (const [label, folder] of treeFolders(el, cwd)) folders.set(label, folder);
  const folder = folders.get(el);
  if (folder) row = { folder, named: false };
  const tag = el.tagName.toLowerCase();
  if (tag === "a") {
   if (row) row.named = true;
   decorateAnchor(el, open);
   return;
  }

  for (const child of Array.from(el.childNodes)) {
   if (child.nodeType === 3) {
    const text = child.textContent ?? "";
    const spans = scanFileSpans(text);
    if (row && !row.named && text.trim()) {
     row.named = true;
     const first = spans[0];
     // Only the row's own name lies in the folder, not a file its remark mentions.
     if (first && !text.slice(0, first.start).trim()) {
      const { dir, other } = row.folder, name = first.path;
      first.path = joinTreePath(dir, name);
      const second = other === undefined ? first.path : joinTreePath(other, name);
      if (second !== first.path) first.other = second;
     }
    }
    if (spans.length > 0) replaceTextNode(doc, child, spans, open);
   } else if (child.nodeType === 1) {
    walk(child as HTMLElement, row);
   }
  }
 };

 walk(container, null);
}

const MIME_BY_EXT: Record<string, string> = {
 pdf: "application/pdf",
 png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml",
 csv: "text/csv", tsv: "text/tab-separated-values",
 xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
 docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
 pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
 mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg", m4a: "audio/mp4", aac: "audio/aac", flac: "audio/flac",
 mp4: "video/mp4", webm: "video/webm", mov: "video/quicktime", m4v: "video/mp4",
 html: "text/html", htm: "text/html",
 md: "text/markdown", markdown: "text/markdown", mdx: "text/markdown",
 json: "application/json", xml: "application/xml", yaml: "text/yaml", yml: "text/yaml", toml: "application/toml",
 zip: "application/zip", tar: "application/x-tar", gz: "application/gzip", tgz: "application/gzip",
 bz2: "application/x-bzip2", xz: "application/x-xz", "7z": "application/x-7z-compressed",
};

export function guessChatFileMime(path: string): string {
 const base = path.slice(path.lastIndexOf("/") + 1);
 const dot = base.lastIndexOf(".");
 const ext = dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
 if (ext && MIME_BY_EXT[ext]) return MIME_BY_EXT[ext]!;
 if (BARE_EXTENSIONS.has(ext) || PATH_ONLY_EXTENSIONS.has(ext) || PATH_EXTENSIONLESS.has(base)) {
  return "text/plain";
 }
 return "application/octet-stream";
}

export function classifyChatFileKind(path: string, mime?: string): ChatFileKind {
 const m = (mime ?? "").split(";")[0]!.trim().toLowerCase();
 const base = path.slice(path.lastIndexOf("/") + 1);
 const dot = base.lastIndexOf(".");
 const ext = dot > 0 ? base.slice(dot + 1).toLowerCase() : "";

 if (m === "application/pdf" || ext === "pdf") return "pdf";
 if (m.startsWith("image/") || ext === "png" || ext === "jpg" || ext === "jpeg" || ext === "gif" || ext === "webp" || ext === "svg") return "image";
 if (m === "text/csv" || m === "text/tab-separated-values" || m.includes("spreadsheetml") || ext === "csv" || ext === "tsv" || ext === "xlsx") return "sheet";
 if (m.includes("wordprocessingml") || ext === "docx") return "document";
 if (m.includes("presentationml") || ext === "pptx") return "slides";
 if (m.startsWith("audio/") || ext === "mp3" || ext === "wav" || ext === "ogg" || ext === "m4a" || ext === "aac" || ext === "flac") return "audio";
 if (m.startsWith("video/") || ext === "mp4" || ext === "webm" || ext === "mov" || ext === "m4v") return "video";
 if (m === "text/html" || ext === "html" || ext === "htm") return "page";
 if (m === "application/zip" || m.includes("compressed") || m === "application/gzip" || m === "application/x-tar" || ext === "zip" || ext === "tar" || ext === "gz" || ext === "tgz" || ext === "7z" || ext === "bz2" || ext === "xz") return "archive";
 if (m.startsWith("text/") || m === "application/json" || m === "application/xml" || BARE_EXTENSIONS.has(ext) || PATH_ONLY_EXTENSIONS.has(ext) || PATH_EXTENSIONLESS.has(base)) return "text";
 return "other";
}

function stableFileId(paneId: string, path: string): string {
 let hash = 2166136261;
 const input = `${paneId}\0${path}`;
 for (let i = 0; i < input.length; i++) {
  hash ^= input.charCodeAt(i);
  hash = Math.imul(hash, 16777619);
 }
 return `cf-${(hash >>> 0).toString(36)}`;
}

/** Format a human-readable title from a file path (shared by reply cards, tabs, and start page). */
import { formatChatFileTitle } from "./chatToolsModel";
export { formatChatFileTitle };

/** Build a ChatFile descriptor from a normalized path and optional metadata. */
export function chatFileFromPath(
 path: string,
 meta: { paneId?: string; hostId?: string; viewToken?: string; namedAt?: number; size?: number; exists?: boolean; mime?: string; title?: string; otherPath?: string } = {},
): ChatFile {
 const mime = meta.mime || guessChatFileMime(path);
 const paneId = meta.paneId ?? "";
 return {
  id: stableFileId(paneId, path),
  title: meta.title || formatChatFileTitle(path),
  path,
  kind: classifyChatFileKind(path, mime),
  mime,
  size: meta.size,
  namedAt: meta.namedAt ?? Date.now(),
  exists: meta.exists ?? true,
  paneId,
  hostId: meta.hostId ?? "",
  ...(meta.viewToken ? { viewToken: meta.viewToken } : {}),
  ...(meta.otherPath ? { otherPath: meta.otherPath } : {}),
 };
}

type FindListedFile = (path: string) => ChatFile | undefined;
interface NamedFileMeta { paneId?: string; hostId?: string; viewToken?: string; namedAt?: number; resolveFile?: FindListedFile }

/** The file a reply names: the file list's own entry where it has one. `otherPath` is kept beside it, and
 *  never looked up here: the first place may have the file too, and unlisted. */
export function namedChatFile(path: string, otherPath: string | undefined, meta: NamedFileMeta): ChatFile {
 const { resolveFile, ...rest } = meta;
 const listed = resolveFile?.(path);
 const file = !listed ? chatFileFromPath(path, rest)
  : listed.viewToken || !meta.viewToken ? listed : { ...listed, viewToken: meta.viewToken };
 return otherPath ? { ...file, otherPath } : file;
}

/** `file` at the one of its two possible paths where the agent's machine has it, undefined at neither. Throws
 *  when the machine did not say: a file of the same name at the second path is then not taken for it. */
export async function locateChatFile(
 file: ChatFile,
 resolveFile?: FindListedFile,
 isThere: (file: ChatFile) => Promise<boolean> = chatFileIsThere,
): Promise<ChatFile | undefined> {
 const { otherPath, ...first } = file;
 if (!otherPath || isSecretFilePath(otherPath)) return first;
 if (await isThere(first)) return first;
 const { paneId, hostId, viewToken, namedAt } = file;
 const second = namedChatFile(otherPath, undefined, { paneId, hostId, viewToken, namedAt, resolveFile });
 return await isThere(second) ? second : undefined;
}

/** Collect deduplicated ChatFile entries for all `.chat-file-link` elements inside a reply. */
export function collectReplyChatFiles(
 container: HTMLElement,
 meta: NamedFileMeta = {},
): ChatFile[] {
 const seen = new Set<string>();
 const files: ChatFile[] = [];
 for (const el of container.querySelectorAll<HTMLElement>(".chat-file-link[data-file-path]")) {
  const path = el.dataset.filePath || el.getAttribute("data-file-path") || "";
  if (!path || seen.has(path) || isSecretFilePath(path)) continue;
  seen.add(path);
  const file = namedChatFile(path, el.dataset.fileOther, meta);
  if (!isSecretFilePath(file.path)) files.push(file);
 }
 return files;
}

/** Where the machine had a file with two possible paths, so that a reply drawn again shows it at once.
 *  By view: another one may be in another folder. */
const foundPlaces = new Map<string, string>();
const MAX_FOUND_PLACES = 500;
const placeKey = (file: ChatFile): string => [file.viewToken, file.hostId, file.paneId, file.path, file.otherPath].join("\0");

function placeStripItems(container: HTMLElement, nodes: readonly Node[], pinned: Node) {
 const retained = new Set<Node>(nodes);
 for (let child = container.firstChild; child;) {
  const next = child.nextSibling;
  if (!retained.has(child)) child.remove();
  child = next;
 }
 const pin = pinned.parentNode === container ? pinned : null;
 let next = container.firstChild;
 for (const node of nodes) {
  if (node === next) next = next.nextSibling;
  else if (node === pin) next = pin.nextSibling;
  else container.insertBefore(node, next);
 }
}

/** Append one deduplicated neutral file card per unique file named in a rendered reply. */
export function attachReplyFileCards(
 container: HTMLElement,
 meta: NamedFileMeta,
 onOpen: (file: ChatFile) => void,
 // One observer lives as long as the page, so a test cannot put its own in place.
 whenVisible: (card: HTMLElement, run: () => void) => void = observeThumbVisible,
 inline?: InlinePageController,
): HTMLElement | null {
 const existingStrip = ([...container.children] as HTMLElement[]).find(
  c => c.className?.split(/\s+/).includes("cf-card-list"),
 ) ?? null;
 const files = collectReplyChatFiles(container, meta).map(file => {
  const place = file.otherPath && foundPlaces.get(placeKey(file));
  return place ? namedChatFile(place, undefined, meta) : file;
 });
 const unique: ChatFile[] = [];
 const seen = new Set<string>();
 for (const f of files) {
  if (seen.has(f.path) || isSecretFilePath(f.path)) continue;
  seen.add(f.path);
  unique.push(f);
 }
 const active = inline?.activeItemIn(container) ?? null;
 if (unique.length === 0) {
  if (active) inline?.hide();
  existingStrip?.remove();
  return null;
 }
 let strip: HTMLElement;
 if (active && existingStrip && existingStrip.contains(active.item) && unique.some(f => f.path === active.path)) {
  const desired = unique.map(f => (f.path === active.path ? active.item : buildChatFileCard(f, onOpen, undefined, inline, container)));
  placeStripItems(existingStrip, desired, active.item);
  strip = existingStrip;
 } else {
  if (active) inline?.hide();
  existingStrip?.remove();
  const built = renderChatFileCards(unique, onOpen, inline, container);
  if (!built) return null;
  container.append(built);
  strip = built;
 }
 const paths = new Set(unique.map(file => file.path));
 for (const card of [...strip.children] as HTMLElement[]) {
  if (active && card === active.item) continue;
  const file = unique.find(f => f.path === card.dataset.filePath);
  // Only a preview, or a second card for the same file, needs the place before a click.
  if (!file?.otherPath || !cardPreviewWaits(card) && !paths.has(file.otherPath)) continue;
  whenVisible(card, () => void placeFileCard(strip, card, file, meta.resolveFile, onOpen, inline, container));
 }
 return strip;
}

/** Gives a card whose file has two possible paths the one where it is, unless that one has a card. */
async function placeFileCard(
 strip: HTMLElement,
 card: HTMLElement,
 file: ChatFile,
 resolveFile: FindListedFile | undefined,
 onOpen: (file: ChatFile) => void,
 inline?: InlinePageController,
 replyContainer?: HTMLElement,
) {
 // No answer: the card stays as it is, and a click asks again.
 const found = await locateChatFile(file, resolveFile).catch(() => undefined);
 if (!found) return;
 if (inline && replyContainer && inline.activeItemIn(replyContainer)?.item === card) return;
 if (foundPlaces.size >= MAX_FOUND_PLACES) foundPlaces.clear();
 foundPlaces.set(placeKey(file), found.path);
 const focused = card.ownerDocument.activeElement === card;
 let shown = ([...strip.children] as HTMLElement[]).find(c => c !== card && c.dataset.filePath === found.path);
 if (shown) card.remove();
 else card.replaceWith(shown = buildChatFileCard(found, onOpen, undefined, inline, replyContainer));
 if (focused) shown.focus({ preventScroll: true });
}

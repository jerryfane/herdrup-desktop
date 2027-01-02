import type { MarkedExtension, Token, Tokens } from "marked";
import type { ChatReplyImage } from "./mygo";
import { base64ToBlob } from "./base64";
import { errorText, herdrErrorCode } from "./errors";
import { exportFile } from "./fileExport";
import { attachImageZoom } from "./imageZoom";
import { isAndroidApp } from "./platform";
import { setBusy } from "./spinner";

/** Maximum raw path or web address accepted, matching `herdr` `inline_images::MAX_PATH_LEN`. */
const MAX_PATH_LEN = 4096;

/** Maximum HTML `<img>` tag scan length, matching `herdr` `MAX_HTML_TAG_BYTES`. */
const MAX_HTML_TAG_BYTES = 8192;

/** Maximum cached inline image payloads (thumbnails + full-res) per session. */
const MAX_CACHE_ENTRIES = 64;

/** Longest side, in pixels, of the inline thumbnail a reply shows. */
export const THUMBNAIL_MAX_PX = 640;

/** How many web pictures load at a time. */
const MAX_WEB_IMAGE_LOADS = 3;

export interface ReplyImageLoader {
 loadThumbnail(path: string, maxPx: number): Promise<ChatReplyImage>;
 loadFull(path: string): Promise<ChatReplyImage>;
 /** Key prefix scoping the client cache to one connection/agent/transcript. */
 cacheScope: string;
 /** False when the connected server does not advertise `transcript_images`. */
 supported: boolean;
 /** How a picture from the web is shown: loaded into the chat, or (a browser page, which cannot read
  *  another site's bytes, and whose host does not fetch it) opened on its own. Without it, it stays
  *  the text it was. */
 web?: WebImageLoader | { open(url: string): void };
}

export interface WebImageLoader {
 /** `url` is the address as a URL parser reads it, `written` as it stands in the reply. */
 load(url: string, written: string): Promise<ChatReplyImage>;
 /** Set when the agent's host fetches the picture and load may answer only a thumbnail of it. */
 loadFull?(written: string): Promise<ChatReplyImage>;
 /** What the picture is kept under when it is this chat's alone. Without it, every chat shares the
  *  one of the address. */
 key?(written: string): string;
}

/** The host gave no reason: the connection broke off, or it is busy. Unlike a refusal this is not
 *  remembered, so the picture is asked for again when the reply is drawn again, as a local one is. */
class PictureUnanswered extends Error {}

/** Normalize a raw Markdown/HTML image destination into a canonical local
 *  absolute path (matching `herdr`'s `inline_images::normalize_local_image_path`).
 *  Returns null for remote URLs, relative paths, `..` traversals, control
 *  characters, non-local `file://` hosts, and Windows UNC/device paths. */
export function normalizeLocalImagePath(raw: string): string | null {
 const trimmed = raw.trim();
 if (!trimmed || trimmed.length > MAX_PATH_LEN) return null;
 for (let i = 0; i < trimmed.length; i++) {
  const code = trimmed.charCodeAt(i);
  if (code < 0x20 || code === 0x7f) return null;
 }

 let candidate = trimmed;
 if (trimmed.length >= 7 && trimmed.slice(0, 7).toLowerCase() === "file://") {
  const rest = trimmed.slice(7);
  const slash = rest.indexOf("/");
  if (slash < 0) return null;
  const authority = rest.slice(0, slash);
  if (authority !== "" && authority.toLowerCase() !== "localhost") return null;
  const decoded = percentDecodeUtf8(rest.slice(slash));
  if (decoded === null) return null;
  for (let i = 0; i < decoded.length; i++) {
   const code = decoded.charCodeAt(i);
   if (code < 0x20 || code === 0x7f) return null;
  }
  candidate = decoded;
 }

 if (!candidate || candidate.length > MAX_PATH_LEN) return null;

 // Reject Windows UNC (`\\server\share`) and device namespace (`\\.\...`, `\\?\...`).
 if (candidate.startsWith("\\\\") || candidate.startsWith("//")) return null;

 // Unix absolute path `/...`
 if (candidate.startsWith("/")) {
  // Handle `file:///C:/...` style paths on Windows hosts without breaking POSIX.
  if (candidate.length >= 3 && isAsciiLetter(candidate.charCodeAt(1)) && candidate[2] === ":") {
   return normalizeWindowsPath(candidate.slice(1));
  }
  const parts = candidate.split("/");
  const out: string[] = [];
  for (const part of parts) {
   if (part === "" || part === ".") continue;
   if (part === "..") return null;
   out.push(part);
  }
  if (out.length === 0) return null;
  return "/" + out.join("/");
 }

 // Windows drive absolute path `C:\...` or `C:/...`
 if (candidate.length >= 3 && isAsciiLetter(candidate.charCodeAt(0)) && candidate[1] === ":" && (candidate[2] === "\\" || candidate[2] === "/")) {
  return normalizeWindowsPath(candidate);
 }

 return null;
}

/** The address of a picture on the web as a URL parser reads it: https with a host, without a user
 *  name or password. Null for everything else. */
export function normalizeWebImageURL(raw: string): string | null {
 const trimmed = raw.trim();
 if (trimmed.length > MAX_PATH_LEN || !/^https:\/\//i.test(trimmed) || /[\x00-\x1f\x7f-\x9f]/.test(trimmed)) return null;
 let url: URL;
 try { url = new URL(trimmed); } catch { return null; }
 // A URL parser keeps a stray % in a path, which Go's refuses.
 const href = url.href.replace(/%(?![0-9a-f]{2})/gi, "%25");
 if (!url.hostname || url.username || url.password || href.length > MAX_PATH_LEN) return null;
 return href;
}

function normalizeWindowsPath(input: string): string | null {
 if (input.length < 3 || !isAsciiLetter(input.charCodeAt(0)) || input[1] !== ":") return null;
 const sep = input[2];
 if (sep !== "\\" && sep !== "/") return null;
 const drive = input.slice(0, 2);
 const rest = input.slice(3).split(/[\\/]/);
 const out: string[] = [];
 for (const part of rest) {
  if (part === "" || part === ".") continue;
  if (part === "..") return null;
  out.push(part);
 }
 if (out.length === 0) return null;
 return `${drive}/${out.join("/")}`;
}

function isAsciiLetter(code: number): boolean {
 return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

function percentDecodeUtf8(input: string): string | null {
 if (!input.includes("%")) return input;
 const bytes: number[] = [];
 const encoder = new TextEncoder();
 for (let i = 0; i < input.length; ) {
  if (input[i] === "%") {
   if (i + 2 >= input.length) return null;
   const hi = hexVal(input.charCodeAt(i + 1));
   const lo = hexVal(input.charCodeAt(i + 2));
   if (hi < 0 || lo < 0) return null;
   bytes.push((hi << 4) | lo);
   i += 3;
  } else {
   const cp = input.codePointAt(i)!;
   const ch = String.fromCodePoint(cp);
   for (const b of encoder.encode(ch)) bytes.push(b);
   i += ch.length;
  }
 }
 try {
  return new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array(bytes));
 } catch {
  return null;
 }
}

function hexVal(code: number): number {
 if (code >= 0x30 && code <= 0x39) return code - 0x30;
 if (code >= 0x61 && code <= 0x66) return code - 0x61 + 10;
 if (code >= 0x41 && code <= 0x46) return code - 0x41 + 10;
 return -1;
}

function escapeAttr(text: string): string {
 return text
  .replace(/&/g, "&amp;")
  .replace(/"/g, "&quot;")
  .replace(/</g, "&lt;")
  .replace(/>/g, "&gt;");
}

export function decodeHtmlEntities(input: string): string {
 if (!input.includes("&")) return input;
 return input.replace(/&(#x[0-9a-fA-F]{1,6}|#[0-9]{1,7}|amp|lt|gt|quot|apos);/g, (whole, body: string) => {
  switch (body) {
   case "amp": return "&";
   case "lt": return "<";
   case "gt": return ">";
   case "quot": return '"';
   case "apos": return "'";
   default: {
    const code = body[1] === "x" || body[1] === "X"
     ? Number.parseInt(body.slice(2), 16)
     : Number.parseInt(body.slice(1), 10);
    if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return whole;
    try { return String.fromCodePoint(code); } catch { return whole; }
   }
  }
 });
}

function slotHtml(path: string, alt: string): string {
 return `<span class="chat-reply-image-slot" data-reply-image-path="${escapeAttr(path)}" data-reply-image-alt="${escapeAttr(alt)}"></span>`;
}

/** A web picture's slot. `url` is the address as it stands in the reply: herdr serves no other
 *  spelling. `text` is what shows wherever web pictures do not: the slot's own text stays when a
 *  sanitizer drops the span. */
function webSlotHtml(url: string, alt: string, text: string, mayBeCode: boolean): string {
 return `<span class="chat-reply-image-slot"${mayBeCode ? ` data-reply-image-waits="1"` : ""} data-reply-image-url="${escapeAttr(url)}" data-reply-image-alt="${escapeAttr(alt)}">${escapeAttr(text)}</span>`;
}

/** Marks the images behind a backtick or <!-- that nothing closes yet: once the reply's next words
 *  are in, they can turn out to be code or a comment. Returns whether such a mark is open. */
function markMaybeCode(tokens: Token[], open = false): boolean {
 for (const token of tokens) {
  if (open && (token.type === "image" || token.type === "html")) (token as MaybeCode).mayBeCode = true;
  // The alt text of an image can hold either without hiding what follows.
  else if (token.type === "text") open ||= /`|<!--/.test(token.raw);
  else if (token.type !== "image" && "tokens" in token && token.tokens) open = markMaybeCode(token.tokens, open);
 }
 return open;
}

type MaybeCode = { mayBeCode?: boolean };

/** Replace valid local `<img src="/path">` and web `<img src="https://…">` tags
 *  inside raw HTML tokens with safe `.chat-reply-image-slot` spans, skipping HTML
 *  comments and leaving other tags untouched for DOMPurify to strip. Linear-time single pass. */
export function rewriteHtmlImgTags(html: string, mayBeCode = false): string {
 if (!/<img(?=[\s/>])/i.test(html)) return html;
 const lastGt = html.lastIndexOf(">");
 if (lastGt < 0) return html;
 let out = "";
 let i = 0;
 const len = html.length;
 let missingCommentEnd = false;

 while (i < len) {
  if (html.startsWith("<!--", i)) {
   if (!missingCommentEnd) {
    const end = html.indexOf("-->", i + 4);
    if (end >= 0) {
     out += html.slice(i, end + 3);
     i = end + 3;
     continue;
    }
    missingCommentEnd = true;
   }
   out += "<!--";
   i += 4;
   continue;
  }
  if (
   i < lastGt &&
   html[i] === "<" &&
   i + 4 < len &&
   html.slice(i + 1, i + 4).toLowerCase() === "img" &&
   /[\s/>]/.test(html[i + 4]!)
  ) {
   const parsed = parseHtmlImgAt(html, i);
   if (parsed.kind === "found") {
    const normalized = parsed.src !== null ? normalizeLocalImagePath(parsed.src) : null;
    if (normalized !== null) {
     out += slotHtml(normalized, parsed.alt);
    } else if (parsed.src !== null && normalizeWebImageURL(parsed.src) !== null) {
     out += webSlotHtml(parsed.src.trim(), parsed.alt, "", mayBeCode);
    } else {
     // Preserve original tag so DOMPurify strips any other `<img>`.
     out += html.slice(i, parsed.next);
    }
    i = parsed.next;
    continue;
   }
  }
  out += html[i];
  i++;
 }
 return out;
}

type HtmlImgParse =
 | { kind: "found"; src: string | null; alt: string; next: number }
 | { kind: "not_tag" }
 | { kind: "no_gt_in_rest" };

function parseHtmlImgAt(html: string, start: number): HtmlImgParse {
 const len = html.length;
 const limit = Math.min(len, start + MAX_HTML_TAG_BYTES);
 let i = start + 4;
 let src: string | null = null;
 let alt = "";
 let sawGt = false;

 while (i < limit) {
  while (i < limit && /[\s/]/.test(html[i]!)) i++;
  if (i >= limit) break;
  if (html[i] === ">") {
   return { kind: "found", src, alt, next: i + 1 };
  }
  if (html[i] === "<") {
   return { kind: "not_tag" };
  }
  const nameStart = i;
  while (i < limit && !/[\s=>/'"`<]/.test(html[i]!)) i++;
  const name = html.slice(nameStart, i).toLowerCase();
  if (!name) { i++; continue; }

  let j = i;
  while (j < limit && /\s/.test(html[j]!)) j++;
  if (j >= limit || html[j] !== "=") { i = j; continue; }
  i = j + 1;
  while (i < limit && /\s/.test(html[i]!)) i++;
  if (i >= limit) break;

  let rawVal = "";
  const ch = html[i]!;
  if (ch === "<") return { kind: "not_tag" };
  if (ch === '"' || ch === "'") {
   const valStart = i + 1;
   let k = valStart;
   while (k < limit && html[k] !== ch) {
    if (html[k] === ">") sawGt = true;
    if (html[k] === "\n" && html[k + 1] === "\n") return { kind: "not_tag" };
    k++;
   }
   if (k >= limit) {
    return k >= len && !sawGt ? { kind: "no_gt_in_rest" } : { kind: "not_tag" };
   }
   rawVal = html.slice(valStart, k);
   i = k + 1;
  } else {
   const valStart = i;
   while (i < limit && !/[\s><]/.test(html[i]!)) i++;
   if (i < limit && html[i] === "<") return { kind: "not_tag" };
   rawVal = html.slice(valStart, i);
  }

  if (name === "src" && src === null) src = decodeHtmlEntities(rawVal);
  else if (name === "alt" && alt === "") alt = decodeHtmlEntities(rawVal);
 }

 return i >= len && !sawGt ? { kind: "no_gt_in_rest" } : { kind: "not_tag" };
}

/** Separate Marked extension for local and web reply images (registered alongside
 *  `chatMathExtension` without touching `chatMath.ts` or `emStrongMask`).
 *  Emits inert `.chat-reply-image-slot` spans that pass `MESSAGE_SANITIZE_CONFIG`
 *  while raw `<img>` remains forbidden in DOMPurify. */
export const chatReplyImageExtension: MarkedExtension = {
 walkTokens(token) {
  if (token.type === "paragraph" || token.type === "heading" || token.type === "text") markMaybeCode(token.tokens ?? []);
  else if (token.type === "table") for (const cell of [...token.header, ...token.rows.flat()]) markMaybeCode(cell.tokens);
 },
 renderer: {
  image({ raw, href, title, text, mayBeCode }: Tokens.Image & MaybeCode): string {
   const normalized = normalizeLocalImagePath(href ?? "");
   const alt = text || title || "";
   if (!normalized) {
    // A reference (![alt][1]) keeps its text: its address, on a last line still being written, can be cut short.
    const web = raw.endsWith(")") ? decodeHtmlEntities(href ?? "").trim() : "";
    return normalizeWebImageURL(web) !== null ? webSlotHtml(web, alt, alt, !!mayBeCode) : escapeAttr(alt);
   }
   return slotHtml(normalized, alt);
  },
  html({ text, mayBeCode }: (Tokens.HTML | Tokens.Tag) & MaybeCode): string {
   return rewriteHtmlImgTags(text, mayBeCode);
  },
 },
};

// ---- Client cache & DOM hydration ----

/** A loaded image: its metadata, and its bytes in a Blob instead of the base64 payload. */
interface LoadedImage {
 image: Omit<ChatReplyImage, "dataBase64">;
 blob: Blob;
}

/** A cache's entry for an image, with an object URL of its own. The URL is revoked when the entry
 *  leaves the cache, so a view that shows the image later asks the cache again (loadCached)
 *  rather than keeping the URL. */
interface CachedImage extends LoadedImage {
 url: string;
}

const thumbCache = new Map<string, CachedImage>();
const fullCache = new Map<string, CachedImage>();
const inFlightThumbs = new Map<string, Promise<CachedImage>>();
const inFlightFull = new Map<string, Promise<CachedImage>>();
/** Why a web address could not be loaded, until the reader tries it again. */
const webImageProblems = new Map<string, string>();

function touchCache(cache: Map<string, CachedImage>, key: string, entry: CachedImage) {
 const prev = cache.get(key);
 if (prev && prev.url !== entry.url) URL.revokeObjectURL(prev.url);
 cache.delete(key);
 cache.set(key, entry);
 while (cache.size > MAX_CACHE_ENTRIES) {
  const oldestKey = cache.keys().next().value;
  if (oldestKey === undefined) break;
  const oldest = cache.get(oldestKey);
  cache.delete(oldestKey);
  if (oldest) URL.revokeObjectURL(oldest.url);
 }
}

/** The cached thumbnail and full images, oldest first (for tests). */
export function cachedReplyImages(): CachedImage[] {
 return [...thumbCache.values(), ...fullCache.values()];
}

/** Revoke cached reply image object URLs (e.g. for tests). */
export function clearReplyImageCache() {
 for (const entry of thumbCache.values()) URL.revokeObjectURL(entry.url);
 for (const entry of fullCache.values()) URL.revokeObjectURL(entry.url);
 thumbCache.clear();
 fullCache.clear();
 inFlightThumbs.clear();
 inFlightFull.clear();
 webImageProblems.clear();
}

function decoded({ dataBase64, ...image }: ChatReplyImage): LoadedImage {
 const safeMime = /^image\/(png|jpeg|gif|webp)$/.test(image.mime) ? image.mime : "image/png";
 return { image, blob: base64ToBlob(dataBase64, safeMime) };
}

function loadCached(
 cache: Map<string, CachedImage>,
 inflight: Map<string, Promise<CachedImage>>,
 key: string,
 fetchFn: () => Promise<LoadedImage>,
): Promise<CachedImage> {
 const hit = cache.get(key);
 if (hit) {
  cache.delete(key);
  cache.set(key, hit);
  return Promise.resolve(hit);
 }
 const existing = inflight.get(key);
 if (existing) return existing;
 const promise = fetchFn()
  .then(({ image, blob }) => {
   const entry: CachedImage = { image, blob, url: URL.createObjectURL(blob) };
   touchCache(cache, key, entry);
   return entry;
  })
  .finally(() => { inflight.delete(key); });
 inflight.set(key, promise);
 return promise;
}

function basenameOf(path: string): string {
 const idx = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
 return idx >= 0 ? path.slice(idx + 1) || path : path;
}

function unavailableReason(err: unknown): string {
 const msg = String(err instanceof Error ? err.message : err).toLowerCase();
 if (msg.includes("not_found") || msg.includes("not found")) return "File unavailable";
 if (msg.includes("too_large") || msg.includes("exceeds")) return "Image too large";
 if (msg.includes("unsupported") || msg.includes("doesn't support")) return "Update Herdr to view inline images";
 return "Image unavailable";
}

/** herdr's codes that say something about the picture or its address: asking again changes nothing. */
const ABOUT_THE_PICTURE = new Set([
 "image_address_not_allowed", "image_too_large", "invalid_image", "image_timeout", "image_fetch_failed",
 "image_not_referenced", "invalid_params", "transcript_web_images_unsupported",
]);

/** A web picture the agent's host fetches, with herdr's refusals in the desktop app's words
 *  (desk_web_image.go). */
export async function webImageFromHost(answer: Promise<ChatReplyImage | null>): Promise<ChatReplyImage> {
 let image: ChatReplyImage | null;
 try { image = await answer; }
 catch (error) {
  const code = herdrErrorCode(error);
  // Any other code is trouble of herdr's own that passes, such as `busy` or `server_unavailable`.
  throw new (code && ABOUT_THE_PICTURE.has(code) ? Error : PictureUnanswered)(hostProblem(code));
 }
 if (!image) throw new PictureUnanswered(hostProblem(null));
 return image;
}

function hostProblem(code: string | null): string {
 switch (code) {
  case "image_address_not_allowed": return "HerdrUp does not load images from this address.";
  case "image_too_large": return "The image is too large to show.";
  case "invalid_image": return "The file is not a PNG, JPEG, GIF or WebP image.";
  case "image_timeout": return "The site took too long to answer.";
  case "transcript_web_images_unsupported": return "Update Herdr on this agent's machine to show images from the web.";
  default: return "The image could not be loaded.";
 }
}

/** Hydrate `.chat-reply-image-slot` spans inside a rendered Markdown container.
 *  When `loader` is omitted (thoughts, notes, ask context, relays), slots are
 *  replaced with plain alt/filename text so non-reply surfaces stay quiet. */
export function hydrateReplyImages(body: HTMLElement, loader?: ReplyImageLoader) {
 const slots = [...body.querySelectorAll<HTMLElement>(".chat-reply-image-slot")];
 if (slots.length === 0) return;

 for (const slot of slots) {
  if (slot.dataset.replyImageUrl !== undefined) {
   const written = slot.dataset.replyImageUrl;
   // Checked again, as for a path below.
   const url = normalizeWebImageURL(written);
   slot.replaceWith(loader?.web && url
    ? webImageFigure(url, written, slot, loader.web)
    : document.createTextNode(slot.textContent ?? ""));
   continue;
  }
  // The renderer writes only normalized local paths, but raw HTML in a reply can write a slot of
  // its own: a path that isn't one stays text.
  const raw = slot.dataset.replyImagePath ?? "";
  const path = normalizeLocalImagePath(raw);
  const alt = slot.dataset.replyImageAlt ?? "";
  const name = basenameOf(path ?? raw);

  if (!loader || !path) {
   slot.replaceWith(document.createTextNode(alt || name));
   continue;
  }

  const figure = document.createElement("figure");
  figure.className = "chat-reply-image";
  figure.dataset.state = loader.supported ? "loading" : "unavailable";

  if (!loader.supported) {
   renderFallback(figure, alt || name, "Update Herdr to view inline images");
   slot.replaceWith(figure);
   continue;
  }

  const loadingRow = document.createElement("div");
  loadingRow.className = "chat-reply-image-fallback";
  const label = document.createElement("span");
  label.className = "chat-reply-image-label";
  label.textContent = alt || name;
  const status = document.createElement("span");
  status.className = "chat-reply-image-status";
  status.textContent = "Loading image…";
  loadingRow.append(label, status);
  figure.append(loadingRow);
  slot.replaceWith(figure);

  const loadThumbnail = () => loadCached(thumbCache, inFlightThumbs, `${loader.cacheScope}\0thumb\0${path}`, () => loader.loadThumbnail(path, THUMBNAIL_MAX_PX).then(decoded));
  void loadThumbnail()
   .then(cached => {
    if (!figure.isConnected && !body.contains(figure)) return;
    showPicture(figure, cached, {
     alt, name, loadThumbnail,
     fullKey: `${loader.cacheScope}\0full\0${path}`,
     loadFull: () => loader.loadFull(path).then(decoded),
    });
   })
   .catch(err => {
    if (!figure.isConnected && !body.contains(figure)) return;
    figure.dataset.state = "unavailable";
    renderFallback(figure, alt || name, unavailableReason(err));
   });
 }
}

/** Where a shown picture's bytes come from: the chat's own copy, and the full file when that is only
 *  a thumbnail. */
interface PictureSource {
 alt: string;
 name: string;
 loadThumbnail: () => Promise<CachedImage>;
 fullKey: string;
 loadFull: () => Promise<LoadedImage>;
}

/** Puts a loaded picture into its frame, with its caption. Returns the button that opens it. */
function showPicture(figure: HTMLElement, cached: CachedImage, { alt, name, loadThumbnail, fullKey, loadFull }: PictureSource): HTMLButtonElement {
 figure.dataset.state = "loaded";
 figure.replaceChildren();

 const trigger = document.createElement("button");
 trigger.type = "button";
 trigger.className = "chat-reply-image-btn";
 trigger.setAttribute("aria-label", alt ? `View full image: ${alt}` : `View full image: ${cached.image.name || name}`);

 const img = document.createElement("img");
 img.className = "chat-reply-image-img";
 img.src = cached.url;
 img.alt = alt || cached.image.name || name;
 img.decoding = "async";
 if (cached.image.width && cached.image.height) {
  img.width = cached.image.width;
  img.height = cached.image.height;
 }
 trigger.append(img);
 const entry: LightboxItem = {
  name: cached.image.name || name,
  alt: alt || cached.image.name || name,
  thumbSrc: cached.url,
  loadPreview: async () => {
   const latest = await loadThumbnail();
   return { url: latest.url, name: latest.image.name || name, blob: latest.blob };
  },
  loadFull: async () => {
   // A GIF or WebP has no thumbnail: the chat already holds the whole file. The viewer's entry
   // goes in fullCache all the same, as its filmstrip's previews can evict thumbCache's.
   const full = await loadCached(fullCache, inFlightFull, fullKey, cached.image.full ? loadThumbnail : loadFull);
   return { url: full.url, name: full.image.name || name, blob: full.blob };
  },
 };
 lightboxItems.set(trigger, entry);
 trigger.addEventListener("click", ev => {
  // An image inside a link ([![shot](/a.png)](https://…)) opens the lightbox, not the link.
  ev.preventDefault();
  ev.stopPropagation();
  const { items, index } = collectReplyLightboxItems(trigger, entry);
  openImageLightbox(items, index, trigger);
 });
 figure.append(trigger);

 if (alt) {
  const caption = document.createElement("figcaption");
  caption.className = "chat-reply-image-caption";
  caption.textContent = alt;
  figure.append(caption);
 }
 return trigger;
}

/** A web picture's frame: its alt text and the site it comes from until the picture is in. One that
 *  could not be loaded says why, links to it and offers another try. */
function webImageFigure(url: string, written: string, { dataset }: HTMLElement, web: NonNullable<ReplyImageLoader["web"]>): HTMLElement {
 const alt = dataset.replyImageAlt ?? "";
 const figure = document.createElement("figure");
 figure.className = "chat-reply-image chat-reply-image-web";
 const from = `Image from ${new URL(url).hostname}`;
 renderFallback(figure, alt, from);
 const status = document.createElement("span");
 status.className = "chat-reply-image-status";
 status.setAttribute("role", "status");
 const link = document.createElement("a");
 link.className = "chat-reply-image-link";
 link.href = url;
 link.textContent = url;
 link.hidden = true;
 const button = document.createElement("button");
 button.type = "button";
 button.className = "chat-reply-image-action button-secondary button-large";
 button.hidden = true;
 figure.firstElementChild!.append(status, link, button);

 const offer = (label: string, press: () => void) => {
  button.textContent = label;
  button.setAttribute("aria-label", `${label}: ${alt || from}`);
  button.hidden = false;
  button.onclick = ev => {
   // As the picture's button: inside a link, this button is not the link.
   ev.preventDefault();
   ev.stopPropagation();
   press();
  };
 };
 if ("open" in web) {
  offer("Open image", () => web.open(url));
  return figure;
 }

 const key = `\0web\0${web.key?.(written) ?? url}`;
 const load = () => webImageTurn(() => web.load(url, written)).then(decoded);
 const loadFull = () => web.loadFull ? web.loadFull(written).then(decoded) : load();
 const loadThumbnail = () => loadCached(thumbCache, inFlightThumbs, key, load);
 const show = () => {
  loadThumbnail().then(cached => {
   const focused = document.activeElement === button;
   const trigger = showPicture(figure, cached, { alt, name: from, loadThumbnail, fullKey: key, loadFull });
   if (focused) trigger.focus();
  }, err => {
   const problem = errorText(err);
   if (!(err instanceof PictureUnanswered)) webImageProblems.set(key, problem);
   showProblem(problem);
  });
 };
 const retry = () => {
  webImageProblems.delete(key);
  setBusy(button, true);
  status.textContent = "Loading image…";
  show();
 };
 const showProblem = (problem: string) => {
  setBusy(button, false);
  status.textContent = problem;
  link.hidden = false;
  offer("Try again", retry);
 };
 // An address that was refused is asked again only by the reader, also when the reply is drawn again.
 const start = () => {
  const problem = webImageProblems.get(key);
  if (problem !== undefined) showProblem(problem); else show();
 };
 if (thumbCache.has(key) || webImageProblems.has(key)) start();
 else if (dataset.replyImageWaits !== undefined) offer("Show image", retry);
 // Without asking (the owner's choice), although it shows the reader's IP address to the site.
 else whenNear(figure, start);
 return figure;
}

/** Calls `near` once the figure comes near the part of the chat in view. It may not be in the page yet. */
function whenNear(figure: HTMLElement, near: () => void) {
 if (typeof IntersectionObserver !== "function") { near(); return; }
 // The chat scrolls inside the page: scrollMargin is the margin that reaches into it.
 const margins: IntersectionObserverInit & { scrollMargin: string } = { rootMargin: "300px", scrollMargin: "300px" };
 const observer = new IntersectionObserver(entries => {
  if (!entries.some(e => e.isIntersecting)) return;
  observer.disconnect();
  near();
 }, margins);
 observer.observe(figure);
}

let webImageLoads = 0;
const webImageQueue: (() => void)[] = [];

/** Runs `load` once fewer than MAX_WEB_IMAGE_LOADS others run. */
async function webImageTurn<T>(load: () => Promise<T>): Promise<T> {
 if (webImageLoads < MAX_WEB_IMAGE_LOADS) webImageLoads++;
 else await new Promise<void>(turn => { webImageQueue.push(turn); });
 try {
  return await load();
 } finally {
  const next = webImageQueue.shift();
  if (next) next(); else webImageLoads--;
 }
}

function renderFallback(figure: HTMLElement, title: string, reason: string) {
 figure.replaceChildren();
 const row = document.createElement("div");
 row.className = "chat-reply-image-fallback";
 const label = document.createElement("span");
 label.className = "chat-reply-image-label";
 label.textContent = title;
 const status = document.createElement("span");
 status.className = "chat-reply-image-status";
 status.textContent = reason;
 if (title) row.append(label);
 row.append(status);
 figure.append(row);
}

export interface LightboxItem {
 name: string;
 alt: string;
 thumbSrc: string;
 loadPreview: () => Promise<LightboxImage>;
 loadFull?: () => Promise<LightboxImage>;
}

export interface LightboxImage {
 url: string;
 name?: string;
 /** The bytes behind an object URL, which the page may not fetch; a data: URL holds its own. */
 blob?: Blob;
}

const lightboxItems = new WeakMap<HTMLButtonElement, LightboxItem>();

function collectReplyLightboxItems(trigger: HTMLButtonElement, current: LightboxItem): { items: LightboxItem[]; index: number } {
 const root: ParentNode =
  (typeof trigger.closest === "function" && trigger.closest(".chat-log, .chat-transcript, .agent-detail")) ||
  document.body;
 const buttons = typeof root.querySelectorAll === "function"
  ? [...root.querySelectorAll<HTMLButtonElement>("button")]
  : [];
 const items: LightboxItem[] = [];
 let index = -1;
 for (const btn of buttons) {
  const item = lightboxItems.get(btn);
  if (!item) continue;
  if (btn === trigger) index = items.length;
  items.push(item);
 }
 if (index < 0) return { items: [current], index: 0 };
 return { items, index };
}

function lightboxIcon(kind: "zoomIn" | "zoomOut" | "download" | "close"): string {
 switch (kind) {
  case "zoomIn":
   return `<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><circle cx="7" cy="7" r="4.5"/><path d="M10.5 10.5L14 14M7 5v4M5 7h4"/></svg>`;
  case "zoomOut":
   return `<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><circle cx="7" cy="7" r="4.5"/><path d="M10.5 10.5L14 14M5 7h4"/></svg>`;
  case "download":
   return `<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 2.5v8M5 7.5l3 3 3-3M3 13h10"/></svg>`;
  case "close":
   return `<svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg>`;
 }
}

let activeLightbox: HTMLDialogElement | null = null;

/** 1C full-screen image viewer: full-bleed scrim, top-right floating glass actions
 *  (zoom, save, close), pinch/trackpad/double-click zoom via `attachImageZoom`, and
 *  a compact bottom 42px thumbnail filmstrip when multiple images are present. */
export function openImageLightbox(
 items: readonly LightboxItem[],
 startIndex = 0,
 returnFocus?: HTMLElement | null,
) {
 if (items.length === 0) return;
 activeLightbox?.close();

 let currentIndex = Math.max(0, Math.min(startIndex, items.length - 1));
 let loadSeq = 0;

 const dialog = document.createElement("dialog");
 dialog.className = items.length > 1 ? "chat-reply-image-lightbox has-filmstrip" : "chat-reply-image-lightbox";

 const actions = document.createElement("div");
 actions.className = "chat-reply-image-lightbox-actions";

 const zoomBtn = document.createElement("button");
 zoomBtn.type = "button";
 zoomBtn.className = "chat-reply-image-lightbox-btn glass glass-pill";
 zoomBtn.setAttribute("aria-label", "Zoom in");
 zoomBtn.setAttribute("aria-pressed", "false");
 zoomBtn.title = "Zoom";
 zoomBtn.innerHTML = lightboxIcon("zoomIn");

 const download = document.createElement("a");
 download.className = "chat-reply-image-lightbox-action chat-reply-image-lightbox-btn glass glass-pill";
 download.setAttribute("aria-label", "Save image");
 download.title = "Save";
 download.innerHTML = lightboxIcon("download");
 let shown: LightboxImage | null = null;
 let saving = false;
 // Android's web view drops the link's download.
 if (isAndroidApp()) download.addEventListener("click", ev => {
  ev.preventDefault();
  if (!shown || saving) return;
  saving = true;
  statusNote.hidden = true;
  const comma = shown.url.indexOf(",");
  const blob = shown.blob ?? base64ToBlob(shown.url.slice(comma + 1), /^data:([^;,]*)/.exec(shown.url)?.[1] ?? "");
  void exportFile(blob, download.download, false)
   .catch(err => {
    statusNote.textContent = `Save failed: ${errorText(err)}`;
    statusNote.hidden = false;
   })
   .finally(() => { saving = false; });
 });

 const closeBtn = document.createElement("button");
 closeBtn.type = "button";
 closeBtn.className = "chat-reply-image-lightbox-btn glass glass-pill";
 closeBtn.setAttribute("aria-label", "Close");
 closeBtn.title = "Close";
 closeBtn.innerHTML = lightboxIcon("close");
 closeBtn.addEventListener("click", () => dialog.close());

 actions.append(zoomBtn, download, closeBtn);

 const stage = document.createElement("div");
 stage.className = "chat-reply-image-lightbox-stage";

 const img = document.createElement("img");
 img.className = "chat-reply-image-lightbox-img";
 stage.append(img);

 const statusNote = document.createElement("p");
 statusNote.className = "chat-reply-image-lightbox-status";
 statusNote.hidden = true;
 stage.append(statusNote);

 const thumbButtons: HTMLButtonElement[] = [];
 let filmstrip: HTMLDivElement | null = null;
 if (items.length > 1) {
  filmstrip = document.createElement("div");
  filmstrip.className = "chat-reply-image-lightbox-filmstrip glass";
  filmstrip.setAttribute("role", "tablist");
  filmstrip.setAttribute("aria-label", "Images");
  filmstrip.addEventListener("click", ev => ev.stopPropagation());
  items.forEach((item, idx) => {
   const btn = document.createElement("button");
   btn.type = "button";
   btn.className = "chat-reply-image-lightbox-thumb";
   btn.setAttribute("role", "tab");
   btn.setAttribute("aria-label", item.alt || item.name || `Image ${idx + 1}`);
   const thumbImg = document.createElement("img");
   thumbImg.src = item.thumbSrc;
   thumbImg.alt = "";
   thumbImg.decoding = "async";
   btn.append(thumbImg);
   btn.addEventListener("click", () => showAt(idx));
   thumbButtons.push(btn);
   filmstrip!.append(btn);
   if (idx !== currentIndex) {
    void item.loadPreview().then(preview => {
     if (dialog.isConnected) thumbImg.src = preview.url;
    }, () => {});
   }
  });
 }

 dialog.append(actions, stage);
 if (filmstrip) dialog.append(filmstrip);

 const syncZoomButton = (isZoomed: boolean) => {
  zoomBtn.setAttribute("aria-pressed", String(isZoomed));
  zoomBtn.setAttribute("aria-label", isZoomed ? "Reset zoom" : "Zoom in");
  zoomBtn.innerHTML = lightboxIcon(isZoomed ? "zoomOut" : "zoomIn");
 };
 const zoom = attachImageZoom(stage, img, syncZoomButton);
 zoomBtn.addEventListener("click", ev => {
  ev.stopPropagation();
  zoom.toggle();
 });

 const showAt = (idx: number) => {
  currentIndex = ((idx % items.length) + items.length) % items.length;
  const item = items[currentIndex]!;
  const seq = ++loadSeq;
  zoom.reset();
  dialog.setAttribute("aria-label", item.alt || item.name);
  img.alt = item.alt || item.name;
  download.download = item.name;
  thumbButtons.forEach((btn, i) => {
   const active = i === currentIndex;
   btn.className = active ? "chat-reply-image-lightbox-thumb active" : "chat-reply-image-lightbox-thumb";
   btn.setAttribute("aria-selected", String(active));
  });

  let showsFull = false;
  shown = null;
  if (item.loadFull) {
   statusNote.textContent = "Loading full resolution…";
   statusNote.hidden = false;
  } else {
   statusNote.hidden = true;
  }

  const previewed = item.loadPreview().then(preview => {
   if (dialog.isConnected && seq === loadSeq && !showsFull) {
    img.src = preview.url;
    download.href = preview.url;
    shown = preview;
    if (preview.name) download.download = preview.name;
    const activeThumb = thumbButtons[currentIndex]?.querySelector("img");
    if (activeThumb) activeThumb.src = preview.url;
   }
   return true;
  }, () => false);

  if (item.loadFull) {
   void item.loadFull()
    .then(full => {
     if (!dialog.isConnected || seq !== loadSeq) return;
     showsFull = true;
     img.src = full.url;
     download.href = full.url;
     shown = full;
     download.download = full.name || item.name;
     statusNote.hidden = true;
    })
    .catch(async () => {
     const preview = await previewed;
     if (!dialog.isConnected || seq !== loadSeq) return;
     statusNote.textContent = preview ? "Showing preview (full image unavailable)" : "Image unavailable";
     statusNote.hidden = false;
    });
  }
 };

 dialog.addEventListener("keydown", event => {
  if (items.length <= 1) return;
  if (event.key === "ArrowLeft") {
   event.preventDefault();
   showAt(currentIndex - 1);
  } else if (event.key === "ArrowRight") {
   event.preventDefault();
   showAt(currentIndex + 1);
  }
 });

 dialog.addEventListener("click", event => {
  // While zoomed, a click (the end of a drag) on the stage must not close the viewer.
  if (event.target === dialog || (event.target === stage && !zoom.zoomed())) dialog.close();
 });
 dialog.addEventListener("close", () => {
  dialog.remove();
  if (activeLightbox === dialog) activeLightbox = null;
  if (returnFocus?.isConnected) returnFocus.focus();
 }, { once: true });

 document.body.append(dialog);
 activeLightbox = dialog;
 if (typeof dialog.showModal === "function") dialog.showModal();
 else dialog.setAttribute("open", "");
 closeBtn.focus();
 showAt(currentIndex);
}

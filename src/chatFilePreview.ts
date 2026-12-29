import { Marked } from "marked";
import DOMPurify from "dompurify";
import { Desk } from "./mygo";
import { errorText } from "./errors";
import { highlighted, selfCopyingCodeBlock } from "./codeBlock";
import { codeLanguage } from "./codeHighlighter";
import { prepareMarkdownTables } from "./markdownTable";
import { MESSAGE_SANITIZE_CONFIG } from "./messageSanitize";
import type { PreviewFile } from "./chatToolsModel";
import { previewContentKind } from "./chatToolsModel";
import { attachImageZoom } from "./imageZoom";
import iphoneFrameUrl from "./assets/iphone-15-frame.webp";
import "./chatFilePreview.css";

export function mediaErrorMessage(code: number | undefined): string {
 if (code === 3) return "Cannot play this media file. The format or codec may not be supported, or the file may be damaged.";
 // Browsers also report MEDIA_ERR_SRC_NOT_SUPPORTED for a missing file.
 if (code === 4) return "Cannot play this media file. Its format may not be supported, or the file is no longer there.";
 return "Could not load this media file.";
}

// A fresh parser: Chat's reply-image and directive extensions don't belong in a file.
const previewMarkdown = new Marked({ gfm: true });
const policy = "default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'";

export const STATIC_HTML_SCRIPTS_NOTICE =
 "This page needs scripts, which are off here. Save it to open it in your browser.";

const VISIBLE_SVG_SHAPES = new Set([
 "path", "circle", "rect", "line", "polyline", "polygon", "ellipse", "text", "image", "use",
]);
const VISIBLE_HTML_CONTROLS = new Set(["input", "textarea", "select", "button", "hr"]);

function hasVisibleHtmlContent(node: Element | null): boolean {
 if (!node) return false;
 const walk = (el: Node): boolean => {
  const tag = typeof (el as Element).tagName === "string" ? (el as Element).tagName.toLowerCase() : "";
  if (el.nodeType === 3 || tag === "#text" || (el.nodeType === undefined && !tag)) {
   return Boolean(el.textContent && el.textContent.trim().length > 0);
  }
  if (el.nodeType !== undefined && el.nodeType !== 1) return false;
  const element = el as Element;
  if (tag === "style" || tag === "title" || tag === "script" || tag === "noscript") return false;
  if (tag === "img") return Boolean(element.getAttribute("src")?.trim());
  if (VISIBLE_HTML_CONTROLS.has(tag) || VISIBLE_SVG_SHAPES.has(tag)) return true;
  const children = Array.from(element.childNodes);
  if (children.length === 0) return Boolean(element.textContent && element.textContent.trim().length > 0);
  for (const child of children) {
   if (walk(child)) return true;
  }
  return false;
 };
 return walk(node);
}

/** Never put file HTML in the application document. The inner policy also applies
 *  to stylesheets, inline CSS URLs, and embedded content. No sandbox permissions. */
export function buildStaticHtmlPreview(source: string): { element: HTMLElement; needsScripts: boolean } {
 const hasScriptTag = /<script\b/i.test(source);
 const doc = DOMPurify.sanitize(source, {
  WHOLE_DOCUMENT: true, RETURN_DOM: true, USE_PROFILES: { html: true, svg: true },
  FORBID_TAGS: ["base", "link", "meta", "form", "iframe", "object", "embed", "template", "audio", "video", "source", "track", "animate", "set"],
  FORBID_ATTR: ["target", "download", "srcset", "ping", "action", "formaction", "srcdoc", "xlink:href"],
 }) as HTMLElement; // WHOLE_DOCUMENT + RETURN_DOM returns the detached <html> root.
 for (const link of doc.querySelectorAll("[href]")) {
  if (!link.getAttribute("href")?.startsWith("#")) link.removeAttribute("href");
 }
 for (const image of doc.querySelectorAll("[src]")) {
  if (!/^data:image\//i.test(image.getAttribute("src")!)) image.removeAttribute("src");
 }
 if (hasScriptTag && !hasVisibleHtmlContent(doc.querySelector("body"))) {
  const notice = document.createElement("p");
  notice.className = "cfp-html-notice";
  notice.setAttribute("role", "status");
  notice.textContent = STATIC_HTML_SCRIPTS_NOTICE;
  return { element: notice, needsScripts: true };
 }
 const meta = document.createElement("meta");
 meta.httpEquiv = "Content-Security-Policy"; meta.content = policy;
 doc.querySelector("head")!.prepend(meta);
 const frame = document.createElement("iframe");
 frame.className = "cfp-html-frame"; frame.title = "HTML preview";
 frame.setAttribute("sandbox", ""); frame.referrerPolicy = "no-referrer";
 frame.srcdoc = `<!doctype html>${doc.outerHTML}`;
 return { element: frame, needsScripts: false };
}

function formatted(text: string, onLinkProblem?: (problem: string) => void) {
 const scroller = document.createElement("div"); scroller.className = "cfp-markdown";
 const body = document.createElement("div"); body.className = "chat-markdown";
 const html = previewMarkdown.parse(text, { async: false });
 body.innerHTML = DOMPurify.sanitize(html, MESSAGE_SANITIZE_CONFIG);
 for (const pre of body.querySelectorAll("pre")) {
  const code = pre.querySelector("code");
  const source = code?.textContent ?? pre.textContent ?? "";
  const language = /(?:^|\s)language-(\S+)/.exec(code?.className ?? "")?.[1] ?? null;
  const host = document.createElement("div"); host.className = "chat-code";
  host.append(selfCopyingCodeBlock(source.replace(/\n$/, ""), language, true));
  pre.replaceWith(host);
 }
 prepareMarkdownTables(body, { scroller: "chat-table", frame: "chat-table-frame", number: "chat-table-number", gain: "chat-table-gain" });
 body.addEventListener("click", event => {
  const link = (event.target as Element).closest("a");
  if (!link) return;
  event.preventDefault();
  const href = link.getAttribute("href")?.trim();
  if (!href || !/^https?:\/\//i.test(href)) return;
  onLinkProblem?.("");
  void Desk.openExternalURL(href).catch(error => onLinkProblem?.(errorText(error)));
 });
 scroller.append(body);
 return scroller;
}

function sourceView(text: string, extension: string) {
 const pre = document.createElement("pre"); pre.className = "cfp-source";
 const lang = text.length <= 200_000 ? codeLanguage(extension) : null;
 if (lang) pre.append(highlighted(text, lang));
 else pre.textContent = text;
 return pre;
}

const desktop = '<rect x="1.75" y="2.5" width="12.5" height="8.5" rx="1.5"/><path d="M5.5 13.5h5M8 11v2.5"/>';
const phone = '<rect x="4.5" y="1.75" width="7" height="12.5" rx="1.5"/><path d="M7.25 12h1.5"/>';
const codeIcon = '<path d="M5.5 4.2 2 8l3.5 3.8M10.5 4.2 14 8l-3.5 3.8M9 3 7 13"/>';

const PHONE_FRAME_W = 473;
const PHONE_FRAME_H = 932;

function choice(label: string, first: string, second: string, select: (second: boolean) => void, icons?: [string, string]) {
 const group = document.createElement("div"); group.className = "cfp-seg";
 group.setAttribute("role", "group"); group.setAttribute("aria-label", label);
 for (const [i, title] of [first, second].entries()) {
  const button = document.createElement("button"); button.type = "button";
  button.className = "cfp-seg-btn";
  button.setAttribute("aria-label", title); button.setAttribute("aria-pressed", String(i === 0));
  if (icons) {
   button.title = title; button.classList.add("cfp-seg-btn--icon");
   button.innerHTML = `<svg aria-hidden="true" viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-linecap="round">${icons[i]}</svg>`;
  } else button.textContent = title;
  button.onclick = () => {
   if (button.getAttribute("aria-pressed") === "true") return;
   for (const item of group.children) item.setAttribute("aria-pressed", String(item === button));
   select(i === 1);
  };
  group.append(button);
 }
 return group;
}

function microButton(label: string, click: () => void, svgInner?: string) {
 const button = document.createElement("button");
 button.type = "button";
 button.className = "tool-micro-btn";
 if (svgInner) {
  button.title = label;
  button.setAttribute("aria-label", label);
  button.innerHTML = `<svg aria-hidden="true" viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">${svgInner}</svg>`;
 } else {
  button.textContent = label;
 }
 button.onclick = click;
 return button;
}

function formatBytes(size: number): string {
 if (!Number.isFinite(size) || size < 0) return "";
 if (size < 1024) return `${size} B`;
 if (size < 1024 * 1024) return `${(size / 1024).toFixed(size >= 10 * 1024 ? 0 : 1)} KB`;
 return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

function countWords(text: string): number {
 const trimmed = text.trim();
 return trimmed ? trimmed.split(/\s+/).length : 0;
}

function countLines(text: string): number {
 if (!text) return 0;
 return text.split(/\r\n|\r|\n/).length;
}

function buildPhoneStatusBar(): HTMLElement {
 const bar = document.createElement("div");
 bar.className = "cfp-phone-statusbar";
 bar.setAttribute("aria-hidden", "true");
 const time = document.createElement("span");
 time.textContent = "9:41";
 const icons = document.createElement("span");
 icons.className = "cfp-phone-status-icons";
 icons.innerHTML =
  '<svg width="16" height="11" viewBox="0 0 16 11" fill="currentColor"><rect x="0" y="6" width="3" height="5" rx="0.8"/><rect x="4.3" y="4" width="3" height="7" rx="0.8"/><rect x="8.6" y="2" width="3" height="9" rx="0.8"/><rect x="12.9" y="0" width="3" height="11" rx="0.8"/></svg>' +
  '<svg width="22" height="11" viewBox="0 0 22 11" fill="none"><rect x="0.6" y="0.6" width="18.2" height="9.8" rx="2.4" stroke="currentColor" stroke-width="1.1"/><rect x="2.2" y="2.2" width="14" height="6.6" rx="1.2" fill="currentColor"/><rect x="19.6" y="3.5" width="1.8" height="4" rx="0.8" fill="currentColor"/></svg>';
 bar.append(time, icons);
 return bar;
}

function decodeBase64Bytes(dataBase64: string): Uint8Array<ArrayBuffer> {
 const bin = atob(dataBase64);
 const bytes = new Uint8Array(bin.length);
 for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
 return bytes;
}

export function decodeTextBytes(bytes: Uint8Array): string {
 if (bytes.length >= 2) {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) {
   return new TextDecoder("utf-16le").decode(bytes);
  }
  if (bytes[0] === 0xfe && bytes[1] === 0xff) {
   return new TextDecoder("utf-16be").decode(bytes);
  }
 }
 return new TextDecoder("utf-8").decode(bytes);
}

export interface PreviewShowHooks {
 onMetaChange?: (detail: string) => void;
 /** Why a clicked link did not open; empty when a link is clicked again. */
 onLinkProblem?: (problem: string) => void;
}

export class ChatFilePreview {
 readonly element = document.createElement("div");
 readonly controls = document.createElement("div");
 readonly footerActions = document.createElement("div");
 private mediaUrl: string | null = null;
 private activeMedia: HTMLMediaElement | null = null;
 private phoneResizeObserver: ResizeObserver | null = null;
 constructor() {
  this.element.className = "chat-file-preview";
  this.controls.className = "chat-file-preview-controls";
  this.footerActions.className = "chat-file-preview-footer-actions";
 }
 dispose() {
  if (this.phoneResizeObserver) {
   this.phoneResizeObserver.disconnect();
   this.phoneResizeObserver = null;
  }
  if (this.activeMedia) {
   const media = this.activeMedia;
   this.activeMedia = null;
   media.pause();
   media.removeAttribute("src");
   media.load();
  }
  if (this.mediaUrl) {
   URL.revokeObjectURL(this.mediaUrl);
   this.mediaUrl = null;
  }
  this.controls.replaceChildren(); this.controls.hidden = true;
  this.footerActions.replaceChildren(); this.footerActions.hidden = true;
  this.element.replaceChildren();
 }
 private mediaSrc(file: PreviewFile): string {
  if (file.mediaUrl) return file.mediaUrl;
  if (typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
   const blob = new Blob([decodeBase64Bytes(file.dataBase64)], { type: file.mime });
   this.mediaUrl = URL.createObjectURL(blob);
   return this.mediaUrl;
  }
  return `data:${file.mime};base64,${file.dataBase64}`;
 }
 private syncPhoneScale(stage: HTMLElement, fit: HTMLElement) {
  const rect = stage.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return;
  const availW = Math.max(120, rect.width - 24);
  const availH = Math.max(180, rect.height - 24);
  const scale = Math.min(availW / PHONE_FRAME_W, availH / PHONE_FRAME_H, 1);
  fit.style.setProperty("--phone-scale", scale.toFixed(4));
 }
 show(path: string, file: PreviewFile, hooks?: PreviewShowHooks): string {
  this.dispose();
  const kind = previewContentKind(file.mime);
  if (kind === "image") {
   const stage = document.createElement("div"); stage.className = "cfp-image-stage";
   const image = document.createElement("img"); image.className = "cfp-image"; image.alt = file.name;
   image.src = `data:${file.mime};base64,${file.dataBase64}`;
   const sizeStr = formatBytes(file.size);
   image.onload = () => {
    if (image.naturalWidth > 0 && image.naturalHeight > 0) {
     const dims = `${image.naturalWidth}×${image.naturalHeight}`;
     hooks?.onMetaChange?.(sizeStr ? `${dims} · ${sizeStr}` : dims);
    }
   };
   stage.append(image); this.element.append(stage);
   attachImageZoom(stage, image);
   return sizeStr;
  }
  if (kind === "audio" || kind === "video") {
   const stage = document.createElement("div"); stage.className = "cfp-media-stage";
   const showMediaMessage = (message: string) => {
    const notice = document.createElement("p");
    notice.className = "cfp-media-error";
    notice.setAttribute("role", "status");
    notice.textContent = message;
    stage.replaceChildren(notice);
   };
   if (file.size === 0) {
    showMediaMessage("This file is empty and cannot be played.");
    this.element.append(stage);
    return formatBytes(file.size);
   }
   if (kind === "video" && Boolean((globalThis as { herdrupInlineVideoUnsafe?: unknown }).herdrupInlineVideoUnsafe)) {
    showMediaMessage("This video cannot be played in this window. You can still save it.");
    this.element.append(stage);
    return formatBytes(file.size);
   }
   const media = document.createElement(kind);
   media.className = kind === "video" ? "cfp-video" : "cfp-audio";
   media.controls = true;
   media.autoplay = false;
   if (kind === "video") (media as HTMLVideoElement).playsInline = true;
   media.preload = "metadata";
   media.setAttribute("aria-label", file.name);
   this.activeMedia = media;
   media.addEventListener("error", () => {
    if (this.activeMedia !== media) return;
    this.activeMedia = null;
    showMediaMessage(mediaErrorMessage(media.error?.code));
   });
   media.src = this.mediaSrc(file);
   stage.append(media); this.element.append(stage);
   return formatBytes(file.size);
  }
  const bytes = decodeBase64Bytes(file.dataBase64);
  const text = decodeTextBytes(bytes);
  const source = () => sourceView(text, path.split(".").pop()!.toLowerCase());
  if (kind === "html") {
   const stage = document.createElement("div");
   stage.className = "cfp-html-stage";
   stage.dataset.viewport = "desktop";

   const fit = document.createElement("div");
   fit.className = "cfp-phone-fit";
   const frameWrap = document.createElement("div");
   frameWrap.className = "cfp-phone-frame";
   const screen = document.createElement("div");
   screen.className = "cfp-phone-screen";
   const pageWrap = document.createElement("div");
   pageWrap.className = "cfp-phone-page";
   pageWrap.append(buildStaticHtmlPreview(text).element);
   const homeInd = document.createElement("div");
   homeInd.className = "cfp-phone-home-ind";
   homeInd.setAttribute("aria-hidden", "true");
   screen.append(buildPhoneStatusBar(), pageWrap, homeInd);

   const bezel = document.createElement("img");
   bezel.className = "cfp-phone-bezel";
   bezel.src = iphoneFrameUrl;
   bezel.alt = "";
   bezel.setAttribute("aria-hidden", "true");

   frameWrap.append(screen, bezel);
   fit.append(frameWrap);
   stage.append(fit);
   this.element.append(stage);

   if (typeof ResizeObserver === "function") {
    this.phoneResizeObserver = new ResizeObserver(() => {
     if (stage.dataset.viewport === "phone") this.syncPhoneScale(stage, fit);
    });
    this.phoneResizeObserver.observe(stage);
   }

   let isPhone = false;
   let isRaw = false;
   const htmlMeta = () => isRaw ? "Source" : (isPhone ? "iPhone 15 (375px)" : "Desktop full width");

   const viewport = choice("Viewport", "Desktop viewport", "Phone viewport", small => {
    isPhone = small;
    stage.dataset.viewport = small ? "phone" : "desktop";
    if (small) this.syncPhoneScale(stage, fit);
    hooks?.onMetaChange?.(htmlMeta());
   }, [desktop, phone]);

   const sourceBtn = microButton("Source", () => {
    isRaw = !isRaw;
    sourceBtn.setAttribute("aria-pressed", String(isRaw));
    viewport.hidden = isRaw;
    stage.hidden = isRaw;
    if (isRaw) this.element.append(source());
    else this.element.querySelector("pre")?.remove();
    hooks?.onMetaChange?.(htmlMeta());
   }, codeIcon);
   sourceBtn.setAttribute("aria-pressed", "false");

   this.controls.append(viewport, sourceBtn);
   this.controls.hidden = false;
   return htmlMeta();
  }
  if (kind === "markdown") {
   this.element.append(formatted(text, hooks?.onLinkProblem));
   let raw = false;
   const toggle = microButton("Show Raw", () => {
    raw = !raw;
    toggle.textContent = raw ? "Show Rendered" : "Show Raw";
    toggle.setAttribute("aria-pressed", String(raw));
    this.element.replaceChildren(raw ? source() : formatted(text, hooks?.onLinkProblem));
   });
   toggle.setAttribute("aria-pressed", "false");
   this.footerActions.append(toggle);
   this.footerActions.hidden = false;
   const words = countWords(text);
   return `${words} word${words === 1 ? "" : "s"}`;
  }
  this.element.append(source());
  const copyBtn = microButton("Copy", () => {
   if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    void navigator.clipboard.writeText(text).then(() => {
     copyBtn.textContent = "Copied";
     setTimeout(() => { copyBtn.textContent = "Copy"; }, 1400);
    }).catch(() => {});
   }
  });
  this.footerActions.append(copyBtn);
  this.footerActions.hidden = false;
  const lines = countLines(text);
  return `${lines} line${lines === 1 ? "" : "s"}`;
 }
}

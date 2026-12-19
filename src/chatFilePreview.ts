import { Marked } from "marked";
import DOMPurify from "dompurify";
import { Desk } from "./mygo";
import { highlighted, selfCopyingCodeBlock } from "./codeBlock";
import { codeLanguage } from "./codeHighlighter";
import { prepareMarkdownTables } from "./markdownTable";
import { MESSAGE_SANITIZE_CONFIG } from "./messageSanitize";
import type { PreviewFile } from "./chatToolsModel";
import { attachImageZoom } from "./imageZoom";
import "./chatFilePreview.css";

// A fresh parser: Chat's reply-image and directive extensions don't belong in a file.
const previewMarkdown = new Marked({ gfm: true });
const policy = "default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'";

/** Never put file HTML in the application document. The inner policy also applies
 *  to stylesheets, inline CSS URLs, and embedded content. No sandbox permissions. */
function htmlPage(source: string) {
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
 const meta = document.createElement("meta");
 meta.httpEquiv = "Content-Security-Policy"; meta.content = policy;
 doc.querySelector("head")!.prepend(meta);
 const frame = document.createElement("iframe");
 frame.className = "cfp-html-frame"; frame.title = "HTML preview";
 frame.setAttribute("sandbox", ""); frame.referrerPolicy = "no-referrer";
 frame.srcdoc = `<!doctype html>${doc.outerHTML}`;
 return frame;
}

function formatted(text: string) {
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
  if (href && /^https?:\/\//i.test(href)) void Desk.openExternalURL(href).catch(() => {});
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

const AUDIO_MIME = /^audio\/(mpeg|mp3|wav|x-wav|ogg|mp4|x-m4a|aac|flac|webm)$/;
const VIDEO_MIME = /^video\/(mp4|webm|ogg|quicktime|x-m4v)$/;

function decodeBase64Bytes(dataBase64: string): Uint8Array<ArrayBuffer> {
 const bin = atob(dataBase64);
 const bytes = new Uint8Array(bin.length);
 for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
 return bytes;
}

export class ChatFilePreview {
 readonly element = document.createElement("div");
 readonly controls = document.createElement("div");
 private mediaUrl: string | null = null;
 constructor() {
  this.element.className = "chat-file-preview";
  this.controls.className = "chat-file-preview-controls";
 }
 dispose() {
  if (this.mediaUrl) {
   URL.revokeObjectURL(this.mediaUrl);
   this.mediaUrl = null;
  }
  this.controls.replaceChildren(); this.controls.hidden = true;
  this.element.replaceChildren();
 }
 private mediaSrc(file: PreviewFile): string {
  if (typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
   const blob = new Blob([decodeBase64Bytes(file.dataBase64)], { type: file.mime });
   this.mediaUrl = URL.createObjectURL(blob);
   return this.mediaUrl;
  }
  return `data:${file.mime};base64,${file.dataBase64}`;
 }
 show(path: string, file: PreviewFile) {
  this.dispose();
  if (/^image\/(png|jpeg|gif|webp)$/.test(file.mime)) {
   const stage = document.createElement("div"); stage.className = "cfp-image-stage";
   const image = document.createElement("img"); image.className = "cfp-image"; image.alt = file.name;
   image.src = `data:${file.mime};base64,${file.dataBase64}`;
   stage.append(image); this.element.append(stage);
   attachImageZoom(stage, image);
   return;
  }
  if (AUDIO_MIME.test(file.mime)) {
   const stage = document.createElement("div"); stage.className = "cfp-media-stage";
   const audio = document.createElement("audio");
   audio.className = "cfp-audio";
   audio.controls = true;
   audio.autoplay = false;
   audio.preload = "metadata";
   audio.setAttribute("aria-label", file.name);
   audio.src = this.mediaSrc(file);
   stage.append(audio); this.element.append(stage);
   return;
  }
  if (VIDEO_MIME.test(file.mime)) {
   const stage = document.createElement("div"); stage.className = "cfp-media-stage";
   const video = document.createElement("video");
   video.className = "cfp-video";
   video.controls = true;
   video.autoplay = false;
   video.playsInline = true;
   video.preload = "metadata";
   video.setAttribute("aria-label", file.name);
   video.src = this.mediaSrc(file);
   stage.append(video); this.element.append(stage);
   return;
  }
  const bytes = decodeBase64Bytes(file.dataBase64);
  const text = new TextDecoder().decode(bytes);
  const source = () => sourceView(text, path.split(".").pop()!.toLowerCase());
  if (file.mime === "text/html") {
   const stage = document.createElement("div"); stage.className = "cfp-html-stage";
   const viewport = choice("Viewport", "Desktop viewport", "Phone viewport", small => {
    stage.dataset.viewport = small ? "phone" : "desktop";
   }, [desktop, phone]);
   stage.append(htmlPage(text)); this.element.append(stage);
   this.controls.append(viewport, choice("HTML view", "Page", "Code", raw => {
    viewport.hidden = raw;
    stage.hidden = raw;
    if (raw) this.element.append(source()); else this.element.querySelector("pre")?.remove();
   }));
  } else if (file.mime === "text/markdown") {
   this.element.append(formatted(text));
   this.controls.append(choice("Markdown view", "Read", "Markdown", raw => this.element.replaceChildren(raw ? source() : formatted(text))));
  } else this.element.append(source());
  this.controls.hidden = !this.controls.childElementCount;
 }
}

import type { PromptFile } from "./chatAttachments";
import { openImageLightbox, type LightboxItem } from "./chatReplyImage";
import { errorText } from "./errors";

export const MAX_VISIBLE_ATTACHMENTS = 3;

export interface AttachmentStripDeps {
 /** Authenticated Gram image loader (cached per session; returns data: URL). */
 loadImage: (messageID: string) => Promise<string>;
 /** Opens a non-image (or fallback) attachment via the existing Gram file preview/open path. */
 openFile: (messageID: string) => Promise<void>;
 /** Cache scope (e.g., machineID or token) so cached images never cross connections. */
 cacheScope: string;
 /** Injectable 1C lightbox opener (defaults to `openImageLightbox`). */
 openLightbox?: (items: readonly LightboxItem[], startIndex: number, returnFocus?: HTMLElement | null) => void;
}

const imageUrlCache = new Map<string, string>();
const imageInFlight = new Map<string, Promise<string>>();

/** Clears cached sent-attachment image previews on disconnect/idle. */
export function forgetAttachmentImages() {
 imageUrlCache.clear();
 imageInFlight.clear();
}

function loadCachedImage(scope: string, messageID: string, loadImage: (id: string) => Promise<string>): Promise<string> {
 const key = `${scope}\0${messageID}`;
 const hit = imageUrlCache.get(key);
 if (hit) return Promise.resolve(hit);
 const existing = imageInFlight.get(key);
 if (existing) return existing;
 const promise = loadImage(messageID).then(
  url => {
   imageUrlCache.set(key, url);
   imageInFlight.delete(key);
   return url;
  },
  err => {
   imageInFlight.delete(key);
   throw err;
  },
 );
 imageInFlight.set(key, promise);
 return promise;
}

/** Uppercase extension badge label for a file tile (e.g. "JSON", "MD", or "FILE"). */
export function fileExtensionBadge(name: string): string {
 const dot = name.lastIndexOf(".");
 if (dot <= 0 || dot === name.length - 1) return "FILE";
 const ext = name.slice(dot + 1).replace(/[^A-Za-z0-9]/g, "").toUpperCase();
 if (!ext) return "FILE";
 return ext.slice(0, 6);
}

function makeFileTileContent(file: PromptFile): [HTMLElement, HTMLElement] {
 const ext = document.createElement("span");
 ext.className = "chat-att-ext";
 ext.textContent = fileExtensionBadge(file.name);
 const name = document.createElement("span");
 name.className = "chat-att-name";
 name.textContent = file.name;
 return [ext, name];
}

/** 7B: Right-aligned single-row attachment strip under a user prompt bubble.
 *  - Square thumbnails for images (lazy, cached, placeholder while loading, neutral file tile on failure)
 *  - Compact file tiles for non-images (extension badge + name)
 *  - At most 3 visible slots + quiet "+N files" tile; expands to wrapped grid, collapsible again
 *  - Tapping a ready image opens the 1C image viewer with all of this prompt's ready images starting at the tapped one
 *  - Tapping a ready file opens the existing file preview via `openFile`
 *  - Items without a `messageID` stay disabled ("Upload not complete")
 */
export function renderAttachmentStrip(files: readonly PromptFile[], deps: AttachmentStripDeps): HTMLElement {
 const container = document.createElement("div");
 container.className = "chat-attachments";
 container.dataset.expanded = "false";

 const strip = document.createElement("div");
 strip.className = "chat-attachments-strip";

 const status = document.createElement("p");
 status.className = "chat-attachments-status";
 status.hidden = true;
 status.setAttribute("role", "status");

 const readyImages = files.filter(f => f.isImage && f.messageID !== "");
 const openViewer = deps.openLightbox ?? openImageLightbox;
 let openingFile = false;

 const openFileAttachment = (btn: HTMLButtonElement, file: PromptFile) => {
  if (openingFile || !file.messageID) return;
  openingFile = true;
  status.hidden = true;
  btn.setAttribute("aria-busy", "true");
  void deps.openFile(file.messageID)
   .catch(err => {
    status.textContent = `Couldn't open the file: ${errorText(err)}`;
    status.hidden = false;
   })
   .finally(() => {
    openingFile = false;
    btn.removeAttribute("aria-busy");
   });
 };

 const openImageAt = (targetFile: PromptFile, trigger: HTMLButtonElement) => {
  const startIndex = readyImages.findIndex(f => f.messageID === targetFile.messageID);
  if (startIndex < 0) return;
  const items: LightboxItem[] = readyImages.map(imgFile => {
   const cacheKey = `${deps.cacheScope}\0${imgFile.messageID}`;
   return {
    name: imgFile.name,
    alt: imgFile.name,
    thumbSrc: imageUrlCache.get(cacheKey) ?? "",
    loadPreview: async () => {
     const url = await loadCachedImage(deps.cacheScope, imgFile.messageID, deps.loadImage);
     return { url, name: imgFile.name };
    },
   };
  });
  openViewer(items, startIndex, trigger);
 };

 const hasOverflow = files.length > MAX_VISIBLE_ATTACHMENTS;
 const extraCount = Math.max(0, files.length - MAX_VISIBLE_ATTACHMENTS);

 files.forEach((file, index) => {
  const ready = file.messageID !== "";
  const isOverflow = index >= MAX_VISIBLE_ATTACHMENTS;
  const btn = document.createElement("button");
  btn.type = "button";
  btn.disabled = !ready;
  btn.dataset.ready = String(ready);
  btn.dataset.messageId = file.messageID;
  const overflowCls = isOverflow ? " chat-att-overflow" : "";
  if (file.isImage) {
   btn.className = `chat-att-thumb${overflowCls}`;
   btn.title = ready ? file.name : "Upload not complete";
   btn.setAttribute("aria-label", ready ? `View ${file.name}` : `${file.name} (Upload not complete)`);
   btn.dataset.state = ready ? "loading" : "pending";

   const placeholder = document.createElement("span");
   placeholder.className = "chat-att-placeholder";
   placeholder.setAttribute("aria-hidden", "true");

   const img = document.createElement("img");
   img.className = "chat-att-img";
   img.alt = file.name;
   img.decoding = "async";
   img.loading = "lazy";
   img.hidden = true;

   // Visually hidden unless highlighted by chat Find (CSS reveals it when it contains mark.pane-find-hit).
   const findName = document.createElement("span");
   findName.className = "chat-att-img-name";
   findName.textContent = file.name;

   btn.append(placeholder, img, findName);

   const fallbackToFileTile = () => {
    btn.className = `chat-att-file${overflowCls}`;
    btn.dataset.state = "fallback";
    btn.title = ready ? `Open ${file.name}` : "Upload not complete";
    btn.replaceChildren(...makeFileTileContent(file));
    btn.onclick = () => openFileAttachment(btn, file);
   };

   if (ready) {
    btn.onclick = () => openImageAt(file, btn);
    const startLoad = () => {
     void loadCachedImage(deps.cacheScope, file.messageID, deps.loadImage).then(
      url => {
       if (btn.dataset.state === "fallback") return;
       img.src = url;
       img.hidden = false;
       placeholder.hidden = true;
       btn.dataset.state = "loaded";
      },
      () => {
       fallbackToFileTile();
      },
     );
    };

    const cached = imageUrlCache.get(`${deps.cacheScope}\0${file.messageID}`);
    if (cached) {
     img.src = cached;
     img.hidden = false;
     placeholder.hidden = true;
     btn.dataset.state = "loaded";
    } else if (typeof IntersectionObserver === "function") {
     const observer = new IntersectionObserver(entries => {
      if (entries.some(e => e.isIntersecting)) {
       observer.disconnect();
       startLoad();
      }
     }, { rootMargin: "120px" });
     observer.observe(btn);
    } else {
     startLoad();
    }
   } else {
    // Pending image without messageID stays disabled neutral placeholder.
    placeholder.textContent = fileExtensionBadge(file.name);
   }
  } else {
   btn.className = `chat-att-file${overflowCls}`;
   btn.title = ready ? `Open ${file.name}` : "Upload not complete";
   btn.setAttribute("aria-label", ready ? `Open ${file.name}` : `${file.name} (Upload not complete)`);
   btn.append(...makeFileTileContent(file));
   if (ready) btn.onclick = () => openFileAttachment(btn, file);
  }

  strip.append(btn);
 });

 if (hasOverflow) {
  const toggle = document.createElement("button");
  toggle.type = "button";
  toggle.className = "chat-att-more";
  toggle.setAttribute("aria-expanded", "false");

  const renderToggle = (expanded: boolean) => {
   toggle.setAttribute("aria-expanded", String(expanded));
   if (expanded) {
    toggle.setAttribute("aria-label", "Show fewer attachments");
    toggle.title = "Collapse attachments";
    toggle.replaceChildren(document.createTextNode("Less"));
   } else {
    const noun = extraCount === 1 ? "file" : "files";
    toggle.setAttribute("aria-label", `Show ${extraCount} more ${noun}`);
    toggle.title = `Show ${extraCount} more ${noun}`;
    const small = document.createElement("small");
    small.textContent = noun;
    toggle.replaceChildren(document.createTextNode(`+${extraCount}`), small);
   }
  };

  renderToggle(false);
  toggle.onclick = () => {
   const next = container.dataset.expanded !== "true";
   container.dataset.expanded = String(next);
   if (next) {
    container.dataset.userExpanded = "true";
    delete container.dataset.findExpanded;
   } else {
    delete container.dataset.userExpanded;
    delete container.dataset.findExpanded;
   }
   renderToggle(next);
  };
  strip.append(toggle);
 }

 container.append(strip, status);
 return container;
}

/** Expands any collapsed 7B attachment strip that contains a Find highlight inside its
 *  overflow items, and restores Find-expanded strips once the query no longer matches them. */
export function syncAttachmentStripFind(transcript: HTMLElement) {
 for (const strip of transcript.querySelectorAll<HTMLElement>(".chat-attachments[data-expanded]")) {
  const overflowButtons = [...strip.querySelectorAll<HTMLButtonElement>("button")].filter(b => b.className.split(" ").includes("chat-att-overflow"));
  const hasOverflowHit = overflowButtons.some(b => b.querySelector("mark.pane-find-hit") !== null);
  const toggle = strip.querySelector<HTMLButtonElement>(".chat-att-more");
  if (hasOverflowHit) {
   if (strip.dataset.expanded !== "true") {
    strip.dataset.expanded = "true";
    strip.dataset.findExpanded = "true";
    if (toggle) {
     toggle.setAttribute("aria-expanded", "true");
     toggle.setAttribute("aria-label", "Show fewer attachments");
     toggle.replaceChildren(document.createTextNode("Less"));
    }
   }
  } else if (strip.dataset.findExpanded === "true" && strip.dataset.userExpanded !== "true") {
   strip.dataset.expanded = "false";
   delete strip.dataset.findExpanded;
   if (toggle) {
    const extraCount = overflowButtons.length;
    const noun = extraCount === 1 ? "file" : "files";
    toggle.setAttribute("aria-expanded", "false");
    toggle.setAttribute("aria-label", `Show ${extraCount} more ${noun}`);
    const small = document.createElement("small");
    small.textContent = noun;
    toggle.replaceChildren(document.createTextNode(`+${extraCount}`), small);
   }
  }
 }
}

/** Reply file cards: one neutral card per unique file named in a reply, with a miniature
 *  thumbnail, title, type + size/detail subtitle, and an open arrow (matching v2-A.png). */

import type { ChatFile, ChatFileKind, ChatFileViewer } from "./chatFiles";
import { isSecretFilePath } from "./chatFilePolicy";
import { formatFileSize } from "./chatFileReader";
import { thumbnail, thumbnailWaits } from "./chatFileViewers";

export interface InlinePageController {
  /** Whether a file card should show the 'Show here' inline action. */
  canShow(file: ChatFile): boolean;
  /** Toggle inline display for a page card. */
  toggle(
    file: ChatFile,
    item: HTMLElement,
    host: HTMLElement,
    button: HTMLButtonElement,
    replyContainer?: HTMLElement,
  ): void;
  /** Returns the active inline card item if it lives inside `container`. */
  activeItemIn(container: HTMLElement): { item: HTMLElement; path: string } | null;
  /** Returns the reply container currently holding the active inline page, if any. */
  activeContainer(): HTMLElement | null;
  /** Stops and disposes the active inline page if its card left the document. */
  pruneDisconnected(): void;
  /** Hides and disposes any currently running inline page. */
  hide(): void;
  /** Disposes the controller and any running inline page. */
  dispose(): void;
}

export interface InlinePageControllerOptions {
  /** Additional access gate (e.g. guest permissions); always requires kind === "page" and non-secret path. */
  canShow?: (file: ChatFile) => boolean;
  /** Opens the isolated interactive page viewer for `file`. */
  openViewer: (file: ChatFile) => ChatFileViewer;
  /** Called after an inline page opens or closes so the chat can keep scroll place. */
  onChange?: () => void;
}

interface ActiveInlinePage {
  path: string;
  item: HTMLElement;
  host: HTMLElement;
  button: HTMLButtonElement;
  viewer: ChatFileViewer;
  replyContainer: HTMLElement | null;
}

/** Manages at most one running inline agent page per chat. */
export function createInlinePageController(options: InlinePageControllerOptions): InlinePageController {
  let active: ActiveInlinePage | null = null;

  function hide() {
    const current = active;
    if (!current) return;
    active = null;
    current.viewer.dispose();
    current.host.replaceChildren();
    current.host.hidden = true;
    current.item.classList?.remove?.("is-inline-open");
    current.button.textContent = "Show here";
    current.button.setAttribute("aria-expanded", "false");
    options.onChange?.();
  }

  return {
    canShow(file: ChatFile): boolean {
      if (file.kind !== "page" || isSecretFilePath(file.path)) return false;
      return options.canShow ? options.canShow(file) : true;
    },
    toggle(file, item, host, button, replyContainer) {
      if (active && active.item === item) {
        hide();
        return;
      }
      if (active) hide();
      if (file.kind !== "page" || isSecretFilePath(file.path)) return;
      if (options.canShow && !options.canShow(file)) return;
      const viewer = options.openViewer(file);
      host.replaceChildren(viewer.element);
      host.hidden = false;
      item.classList?.add?.("is-inline-open");
      button.textContent = "Hide";
      button.setAttribute("aria-expanded", "true");
      active = {
        path: file.path,
        item,
        host,
        button,
        viewer,
        replyContainer: replyContainer ?? null,
      };
      options.onChange?.();
    },
    activeItemIn(container: HTMLElement) {
      if (!active) return null;
      if (active.replyContainer === container || container.contains(active.item)) {
        return { item: active.item, path: active.path };
      }
      return null;
    },
    activeContainer() {
      return active?.replyContainer ?? null;
    },
    pruneDisconnected() {
      if (active && !active.item.isConnected) hide();
    },
    hide,
    dispose: hide,
  };
}

export function kindLabel(kind: ChatFileKind): string {
  switch (kind) {
    case "pdf": return "PDF";
    case "sheet": return "Table";
    case "document": return "Document";
    case "slides": return "Slides";
    case "image": return "Image";
    case "audio": return "Audio";
    case "video": return "Video";
    case "page": return "Web page";
    case "text": return "Text";
    case "archive": return "Archive";
    default: return "File";
  }
}

export function cardSubtitle(file: ChatFile, detail?: string): string {
  const parts = [kindLabel(file.kind)];
  if (detail) {
    parts.push(detail);
  } else {
    const size = formatFileSize(file.size);
    if (size) parts.push(size);
  }
  return parts.join(", ");
}

function fileBaseName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1) || path;
}

/** Whether the miniature of this card, as built below, waits until it is known at which of its two paths the file is. */
export function cardPreviewWaits(card: HTMLElement): boolean {
  const isCard = card.className.split(/\s+/).includes("cf-card");
  const button = isCard ? card : card.querySelector<HTMLElement>(".cf-card");
  return thumbnailWaits(button?.firstElementChild?.firstElementChild ?? null);
}

/** Build one neutral clickable file card matching the approved design (v2-A.png). */
export function buildChatFileCard(
  file: ChatFile,
  onOpen: (file: ChatFile) => void,
  detail?: string,
  inline?: InlinePageController,
  replyContainer?: HTMLElement,
): HTMLElement {
  const card = document.createElement("button");
  card.type = "button";
  card.className = "cf-card";
  card.dataset.filePath = file.path;
  card.title = fileBaseName(file.path);
  card.setAttribute("aria-label", `Open ${file.title}, ${cardSubtitle(file, detail)}`);

  const thumbWrap = document.createElement("span");
  thumbWrap.className = "cf-card-thumb";
  thumbWrap.setAttribute("aria-hidden", "true");
  thumbWrap.append(thumbnail(file));

  const body = document.createElement("span");
  body.className = "cf-card-body";
  const title = document.createElement("span");
  title.className = "cf-card-title";
  title.textContent = file.title;
  const meta = document.createElement("span");
  meta.className = "cf-card-meta";
  meta.textContent = cardSubtitle(file, detail);
  body.append(title, meta);

  const arrow = document.createElement("span");
  arrow.className = "cf-card-open";
  arrow.setAttribute("aria-hidden", "true");
  arrow.innerHTML = '<svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M4.25 9.75 9.75 4.25M5 4.25h4.75V9"/></svg>';

  card.append(thumbWrap, body, arrow);
  card.addEventListener("click", e => {
    e.preventDefault();
    e.stopPropagation();
    onOpen(file);
  });

  if (!inline || !inline.canShow(file)) return card;

  const item = document.createElement("div");
  item.className = "cf-card-item";
  item.dataset.filePath = file.path;

  const row = document.createElement("div");
  row.className = "cf-card-row";

  const toggle = document.createElement("button");
  toggle.type = "button";
  toggle.className = "cf-btn cf-inline-toggle";
  toggle.textContent = "Show here";
  toggle.setAttribute("aria-expanded", "false");

  const host = document.createElement("div");
  host.className = "cf-card-inline-host";
  host.hidden = true;

  toggle.addEventListener("click", e => {
    e.preventDefault();
    e.stopPropagation();
    inline.toggle(file, item, host, toggle, replyContainer);
  });

  row.append(card, toggle);
  item.append(row, host);
  return item;
}

/** The files that get a card: each path once, no secrets. */
export function uniqueCardFiles(files: readonly ChatFile[]): ChatFile[] {
  const seen = new Set<string>();
  const unique: ChatFile[] = [];
  for (const f of files) {
    if (seen.has(f.path)) continue;
    if (isSecretFilePath(f.path)) continue;
    seen.add(f.path);
    unique.push(f);
  }
  return unique;
}

/** The list of cards for files that uniqueCardFiles let through. */
export function buildChatFileCards(
  files: readonly ChatFile[],
  onOpen: (file: ChatFile) => void,
  inline?: InlinePageController,
  replyContainer?: HTMLElement,
): HTMLElement {
  const list = document.createElement("div");
  list.className = "cf-card-list";
  for (const f of files) {
    list.append(buildChatFileCard(f, onOpen, undefined, inline, replyContainer));
  }
  return list;
}

/** Render a deduplicated list of file cards (one card per unique path). */
export function renderChatFileCards(files: readonly ChatFile[], onOpen: (file: ChatFile) => void): HTMLElement | null {
  const unique = uniqueCardFiles(files);
  return unique.length ? buildChatFileCards(unique, onOpen) : null;
}

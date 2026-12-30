/** Reply file cards: one neutral card per unique file named in a reply, with a miniature
 *  thumbnail, title, type + size/detail subtitle, and an open arrow (matching v2-A.png). */

import type { ChatFile, ChatFileKind } from "./chatFiles";
import { isSecretFilePath } from "./chatFilePolicy";
import { formatFileSize } from "./chatFileReader";
import { thumbnail, thumbnailWaits } from "./chatFileViewers";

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
  return thumbnailWaits(card.firstElementChild?.firstElementChild ?? null);
}

/** Build one neutral clickable file card matching the approved design (v2-A.png). */
export function buildChatFileCard(
  file: ChatFile,
  onOpen: (file: ChatFile) => void,
  detail?: string,
): HTMLButtonElement {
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
  return card;
}

/** Render a deduplicated list of file cards for a reply (one card per unique path). */
export function renderChatFileCards(
  files: readonly ChatFile[],
  onOpen: (file: ChatFile) => void,
): HTMLElement | null {
  const seen = new Set<string>();
  const unique: ChatFile[] = [];
  for (const f of files) {
    if (seen.has(f.path)) continue;
    if (isSecretFilePath(f.path)) continue;
    seen.add(f.path);
    unique.push(f);
  }
  if (unique.length === 0) return null;

  const list = document.createElement("div");
  list.className = "cf-card-list";
  for (const f of unique) {
    list.append(buildChatFileCard(f, onOpen));
  }
  return list;
}

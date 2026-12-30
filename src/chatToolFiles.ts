import { Desk, type AgentView, type GramAgentFile, type GramAgentFileSample } from "./mygo";
import type { AttachmentSource } from "./chatToolsModel";
import { isSecretFilePath } from "./chatFiles";
import { errorText } from "./errors";
import "./chatToolFiles.css";

const PAGE_LIMIT = 24;
const MAX_SAMPLE_CONCURRENCY = 2;
const MAX_SAMPLE_CACHE = 64;

function part<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text?: string) {
 const node = document.createElement(tag);
 if (cls) node.className = cls;
 if (text !== undefined) node.textContent = text;
 return node;
}

/** One line about what went wrong, with a button that puts it away; an empty text hides it. */
export function noticeBanner() {
 const element = part("div", "ctf-banner"), text = part("span", "ctf-banner-text");
 element.setAttribute("role", "alert");
 element.hidden = true;
 const show = (message: string) => { text.textContent = message; element.hidden = !message; };
 const dismiss = part("button", "tool-micro-btn");
 dismiss.type = "button";
 dismiss.title = "Dismiss notice";
 dismiss.setAttribute("aria-label", "Dismiss notice");
 dismiss.append(part("span", "tool-icon ti-close"));
 dismiss.onclick = () => show("");
 element.append(text, dismiss);
 return { element, show };
}

/** Merge a newly fetched page into existing items, preserving order and deduplicating by message ID. */
export function mergeGramFiles(existing: readonly GramAgentFile[], incoming: readonly GramAgentFile[]): GramAgentFile[] {
 const safeExisting = existing.filter(item => !isSecretFilePath(item.name));
 if (!incoming.length) return safeExisting;
 const seen = new Set(safeExisting.map(item => item.id));
 const merged = [...safeExisting];
 for (const item of incoming) {
  if (!item.id || seen.has(item.id) || isSecretFilePath(item.name)) continue;
  seen.add(item.id);
  merged.push(item);
 }
 return merged;
}

/** Filter loaded Gram files by name, type label, or direction. */
export function filterGramFiles(items: readonly GramAgentFile[], rawQuery: string): GramAgentFile[] {
 const safe = items.filter(item => !isSecretFilePath(item.name));
 const query = rawQuery.trim().toLowerCase();
 if (!query) return safe;
 return safe.filter(item => {
  if (item.name.toLowerCase().includes(query)) return true;
  if (item.typeLabel.toLowerCase().includes(query)) return true;
  if (item.mime.toLowerCase().includes(query)) return true;
  const dir = item.fromAgent ? "from agent received" : "sent to agent";
  if (dir.includes(query)) return true;
  if (item.expired && "expired".includes(query)) return true;
  return false;
 });
}

export function formatFileTime(ms: number, now = new Date()): string {
 if (!ms) return "";
 const d = new Date(ms);
 return d.toLocaleString(undefined, {
  ...(d.toDateString() === now.toDateString() ? {} : { month: "short", day: "numeric" }),
  hour: "numeric",
  minute: "2-digit",
 });
}

function directionLabel(item: GramAgentFile): string {
 return item.fromAgent ? "From agent" : "Sent";
}

function sampleFallbackIcon(item: GramAgentFile): string {
 if (item.previewKind === "image" || item.previewKind === "media") return "preview";
 if (item.previewKind === "text") return "document";
 return "attachment";
}

function desktopGramFilesSupported(): boolean {
 return "gramAgentFiles" in Desk;
}

export type FilesViewMode = "grid" | "list";

function shortTypeBadge(item: GramAgentFile): string {
 const ext = item.name.includes(".") ? item.name.split(".").pop()!.toUpperCase() : "";
 if (ext && ext.length <= 4) return ext;
 return item.typeLabel.slice(0, 4).toUpperCase();
}

/**
 * Gram files pane for ChatTools (`section.tool-pane` contents).
 * Lists real Gram attachments sent by or to this exact agent on this machine,
 * with Grid/List view toggle (5C), independent pagination, bounded lazy thumbnails/snippets,
 * in-pane preview keyed by message ID, and safe Open/Save actions without mutating Gram read state.
 */
export class ChatToolFiles {
 readonly element = part("div", "ctf-pane");

 private readonly countEl = part("span", "tool-name");
 private readonly refreshBtn = part("button", "tool-micro-btn");
 private readonly searchInput = part("input", "tool-search");
 private readonly gridBtn = part("button", "cfp-seg-btn", "Grid");
 private readonly listBtn = part("button", "cfp-seg-btn", "List");
 private readonly banner = noticeBanner();
 private readonly listEl = part("div", "ctf-scroll");

 private viewMode: FilesViewMode = "grid";
 private items: GramAgentFile[] = [];
 private nextCursor = "";
 private hasMore = false;
 private loadedOnce = false;
 private loading = false;
 private loadingMore = false;
 private loadError = "";
 private moreError = "";
 private unavailable = "";
 private visible = false;
 private disposed = false;
 private generation = 0;

 private readonly sampleCache = new Map<string, GramAgentFileSample>();
 private readonly sampleSlots = new Map<string, HTMLElement>();
 private readonly sampleQueued = new Set<string>();
 private readonly sampleQueue: string[] = [];
 private sampleInFlight = 0;
 private observer: IntersectionObserver | null = null;

 constructor(
  private readonly view: AgentView,
  private readonly preview: (source: AttachmentSource) => void,
 ) {
  const toolbar = part("div", "tool-search-row ctf-toolbar");
  this.searchInput.type = "search";
  this.searchInput.placeholder = "Search files…";
  this.searchInput.setAttribute("aria-label", "Search files");
  this.searchInput.oninput = () => {
   this.listEl.scrollTop = 0;
   this.render();
  };

  const viewToggle = part("div", "cfp-seg");
  viewToggle.setAttribute("role", "group");
  viewToggle.setAttribute("aria-label", "Files view mode");
  this.gridBtn.type = "button";
  this.gridBtn.setAttribute("aria-pressed", "true");
  this.gridBtn.onclick = () => this.setViewMode("grid");
  this.listBtn.type = "button";
  this.listBtn.setAttribute("aria-pressed", "false");
  this.listBtn.onclick = () => this.setViewMode("list");
  viewToggle.append(this.gridBtn, this.listBtn);

  this.refreshBtn.type = "button";
  this.refreshBtn.title = "Refresh files";
  this.refreshBtn.setAttribute("aria-label", "Refresh files");
  this.refreshBtn.append(part("span", "tool-icon ti-reload"));
  this.refreshBtn.onclick = () => void this.reload();

  toolbar.append(this.searchInput, viewToggle, this.refreshBtn);

  this.listEl.setAttribute("role", "list");

  const footer = part("footer", "tool-footer");
  footer.append(this.countEl);

  this.element.append(toolbar, this.banner.element, this.listEl, footer);
  this.render();
 }

 setViewMode(mode: FilesViewMode): void {
  if (this.viewMode === mode) return;
  this.viewMode = mode;
  this.gridBtn.setAttribute("aria-pressed", String(mode === "grid"));
  this.listBtn.setAttribute("aria-pressed", String(mode === "list"));
  this.render();
 }

 show(): void {
  if (this.disposed) return;
  this.visible = true;
  if (!this.loadedOnce && !this.loading) {
   void this.loadInitial();
  } else {
   this.observeSamples();
  }
 }

 hide(): void {
  this.visible = false;
  this.disconnectObserver();
 }

 reset(): void {
  if (this.disposed) return;
  this.generation++;
  this.disconnectObserver();
  this.items = [];
  this.nextCursor = "";
  this.hasMore = false;
  this.loadedOnce = false;
  this.loading = false;
  this.loadingMore = false;
  this.loadError = "";
  this.moreError = "";
  this.unavailable = "";
  this.searchInput.value = "";
  this.clearBanner();
  this.sampleCache.clear();
  this.sampleSlots.clear();
  this.sampleQueued.clear();
  this.sampleQueue.length = 0;
  this.sampleInFlight = 0;
  this.render();
  if (this.visible) void this.loadInitial();
 }

 dispose(): void {
  this.disposed = true;
  this.visible = false;
  this.generation++;
  this.disconnectObserver();
  this.sampleCache.clear();
  this.sampleSlots.clear();
  this.sampleQueued.clear();
  this.sampleQueue.length = 0;
  this.sampleInFlight = 0;
  this.listEl.replaceChildren();
 }

 private showBanner(message: string) {
  this.banner.show(message);
 }

 private clearBanner() {
  this.banner.show("");
 }

 private async reload() {
  if (this.disposed || this.loading) return;
  this.clearBanner();
  await this.loadInitial();
 }

 private async loadInitial() {
  if (this.disposed) return;
  if (!desktopGramFilesSupported()) {
   this.loadedOnce = true;
   this.unavailable = "Gram files are available in the desktop app.";
   this.render();
   return;
  }
  const gen = ++this.generation;
  this.loading = true;
  this.loadingMore = false;
  this.loadError = "";
  this.moreError = "";
  this.unavailable = "";
  this.refreshBtn.disabled = true;
  this.render();
  try {
   const page = await Desk.gramAgentFiles(this.view.token, "", PAGE_LIMIT);
   if (this.disposed || gen !== this.generation) return;
   this.items = mergeGramFiles([], page.items ?? []);
   this.nextCursor = page.nextCursor ?? "";
   this.hasMore = Boolean(page.hasMore && this.nextCursor);
   this.unavailable = page.unavailable ?? "";
   this.loadedOnce = true;
  } catch (error) {
   if (this.disposed || gen !== this.generation) return;
   this.loadError = errorText(error);
  } finally {
   if (!this.disposed && gen === this.generation) {
    this.loading = false;
    this.refreshBtn.disabled = false;
    this.render();
   }
  }
 }

 private async loadMore() {
  if (this.disposed || this.loading || this.loadingMore || !this.hasMore || !this.nextCursor) return;
  const gen = this.generation;
  this.loadingMore = true;
  this.moreError = "";
  this.render();
  try {
   const page = await Desk.gramAgentFiles(this.view.token, this.nextCursor, PAGE_LIMIT);
   if (this.disposed || gen !== this.generation) return;
   this.items = mergeGramFiles(this.items, page.items ?? []);
   this.nextCursor = page.nextCursor ?? "";
   this.hasMore = Boolean(page.hasMore && this.nextCursor);
   if (page.unavailable) this.unavailable = page.unavailable;
  } catch (error) {
   if (this.disposed || gen !== this.generation) return;
   this.moreError = errorText(error);
  } finally {
   if (!this.disposed && gen === this.generation) {
    this.loadingMore = false;
    this.render();
   }
  }
 }

 private render() {
  this.disconnectObserver();
  this.sampleSlots.clear();

  const query = this.searchInput.value.trim();
  const filtered = filterGramFiles(this.items, query);
  const countText = this.loading && !this.loadedOnce
   ? "Loading…"
   : `${filtered.length} file${filtered.length === 1 ? "" : "s"}${this.hasMore ? "+" : ""}`;
  this.countEl.textContent = countText;

  const nodes: HTMLElement[] = [];

  if (this.unavailable) {
   const empty = part("div", "ctf-empty");
   empty.append(part("span", "tool-icon ti-files"), part("strong", "", "Files unavailable"), part("span", "", this.unavailable));
   nodes.push(empty);
  } else if (this.loading && !this.loadedOnce && !this.items.length) {
   const status = part("div", "ctf-empty");
   status.setAttribute("role", "status");
   status.append(part("span", "tool-icon ti-files"), part("span", "", "Loading Gram files…"));
   nodes.push(status);
  } else if (this.loadError && !this.items.length) {
   const empty = part("div", "ctf-empty");
   const retry = part("button", "ctf-btn", "Try again");
   retry.type = "button";
   retry.onclick = () => void this.loadInitial();
   empty.append(part("span", "tool-icon ti-files"), part("strong", "", "Couldn’t load files"), part("span", "", this.loadError), retry);
   nodes.push(empty);
  } else {
   if (filtered.length) {
    const container = part("div", this.viewMode === "grid" ? "ctf-grid" : "ctf-list-rows");
    for (const item of filtered) {
     container.append(this.viewMode === "grid" ? this.buildTile(item) : this.buildRow(item));
    }
    nodes.push(container);
   } else {
    const empty = part("div", "ctf-empty");
    const headline = query ? "No matching files" : "No Gram files yet";
    const detail = query
     ? (this.hasMore ? "No matches yet. Check older messages." : "Try a different filename or type.")
     : (this.hasMore ? "No files for this agent in the recent messages." : "");
    empty.append(part("span", "tool-icon ti-files"), part("strong", "", headline));
    if (detail) empty.append(part("span", "", detail));
    nodes.push(empty);
   }
   if (this.hasMore) {
    const moreWrap = part("div", "ctf-more");
    const moreBtn = part("button", "ctf-btn");
    moreBtn.type = "button";
    moreBtn.disabled = this.loadingMore;
    if (this.loadingMore) {
     moreBtn.textContent = "Loading older files…";
    } else if (this.moreError) {
     moreBtn.textContent = "Couldn’t load older files · Retry";
    } else {
     moreBtn.textContent = this.items.length ? "Load older files" : "Check older messages";
    }
    moreBtn.onclick = () => void this.loadMore();
    moreWrap.append(moreBtn);
    nodes.push(moreWrap);
   }
  }

  this.listEl.replaceChildren(...nodes);

  if (this.visible) this.observeSamples();
 }

 private buildTile(item: GramAgentFile): HTMLElement {
  const tile = part("article", item.expired ? "ctf-tile ctf-tile--expired" : "ctf-tile");
  tile.setAttribute("role", "listitem");
  tile.dataset.messageId = item.id;

  const hasSample = !item.expired && (item.previewKind === "image" || item.previewKind === "text");
  const prevBox = part("div", "ctf-tile-prev");
  this.renderSampleContent(prevBox, item, this.sampleCache.get(item.id), "grid");
  if (hasSample) {
   this.sampleSlots.set(item.id, prevBox);
  }

  const meta = part("div", "ctf-tile-meta");
  const nameEl = part("div", "ctf-name", item.name);
  nameEl.title = item.name;
  const subParts = [shortTypeBadge(item)];
  if (item.sizeLabel) subParts.push(item.sizeLabel);
  if (item.expired) subParts.push("Expired");
  const subEl = part("div", "ctf-sub", subParts.join(" · "));
  meta.append(nameEl, subEl);

  if (item.previewable && !item.expired) {
   const main = part("button", "ctf-tile-main");
   main.type = "button";
   main.setAttribute("aria-label", `Preview ${item.name}`);
   main.onclick = () => {
    this.clearBanner();
    this.preview(this.attachmentSource(item));
   };
   main.append(prevBox, meta);
   tile.append(main);
  } else {
   const main = part("div", "ctf-tile-main ctf-tile-main--static");
   main.append(prevBox, meta);
   tile.append(main);
  }

  if (!item.expired) {
   const actions = part("div", "ctf-tile-actions");
   if (item.openable) {
    actions.append(this.makeActionButton("Open", "expand", async () => {
     await Desk.gramAgentFileOpen(this.view.token, item.id);
    }, "Opening…", true));
   }
   actions.append(this.makeActionButton("Save", "save", async () => {
    await Desk.gramAgentFileSave(this.view.token, item.id, item.name);
   }, "Saving…", true));
   tile.append(actions);
  }

  return tile;
 }

 private buildRow(item: GramAgentFile): HTMLElement {
  const row = part("article", item.expired ? "ctf-row ctf-row--expired" : "ctf-row");
  row.setAttribute("role", "listitem");
  row.dataset.messageId = item.id;

  const hasSample = !item.expired && item.previewKind === "image";
  const badge = part("div", "ctf-row-badge");
  this.renderSampleContent(badge, item, this.sampleCache.get(item.id), "list");
  if (hasSample) {
   this.sampleSlots.set(item.id, badge);
  }

  const info = part("div", "ctf-row-info");
  const nameEl = part("div", "ctf-name", item.name);
  nameEl.title = item.name;
  const subParts = [directionLabel(item)];
  if (item.sizeLabel) subParts.push(item.sizeLabel);
  const ts = formatFileTime(item.createdUnixMs);
  if (ts) subParts.push(ts);
  if (item.expired) subParts.push("Expired");
  const subEl = part("div", "ctf-sub", subParts.join(" · "));
  info.append(nameEl, subEl);

  if (item.previewable && !item.expired) {
   const main = part("button", "ctf-row-main");
   main.type = "button";
   main.setAttribute("aria-label", `Preview ${item.name}`);
   main.onclick = () => {
    this.clearBanner();
    this.preview(this.attachmentSource(item));
   };
   main.append(badge, info);
   row.append(main);
  } else {
   const main = part("div", "ctf-row-main ctf-row-main--static");
   main.append(badge, info);
   row.append(main);
  }

  if (!item.expired) {
   const actions = part("div", "ctf-row-actions");
   if (item.openable) {
    actions.append(this.makeActionButton("Open", "expand", async () => {
     await Desk.gramAgentFileOpen(this.view.token, item.id);
    }, "Opening…", true));
   }
   actions.append(this.makeActionButton("Save", "save", async () => {
    await Desk.gramAgentFileSave(this.view.token, item.id, item.name);
   }, "Saving…", true));
   row.append(actions);
  }

  return row;
 }

 private attachmentSource(item: GramAgentFile): AttachmentSource {
  return {
   key: item.id,
   name: item.name,
   load: () => Desk.gramAgentFilePreview(this.view.token, item.id),
   open: item.openable ? () => Desk.gramAgentFileOpen(this.view.token, item.id) : undefined,
   save: () => Desk.gramAgentFileSave(this.view.token, item.id, item.name),
  };
 }

 private makeActionButton(label: string, icon: string, run: () => Promise<void>, busyLabel: string, compact = false): HTMLButtonElement {
  const btn = part("button", compact ? "tool-micro-btn" : "ctf-btn glass glass-control glass-pill");
  btn.type = "button";
  btn.title = label;
  btn.setAttribute("aria-label", label);
  const textNode = compact ? null : part("span", "", label);
  btn.append(part("span", `tool-icon ti-${icon}`));
  if (textNode) btn.append(textNode);
  btn.onclick = async event => {
   event.stopPropagation();
   if (btn.disabled || this.disposed) return;
   this.clearBanner();
   btn.disabled = true;
   if (textNode) textNode.textContent = busyLabel;
   else btn.title = busyLabel;
   try {
    await run();
   } catch (error) {
    if (!this.disposed) this.showBanner(errorText(error));
   } finally {
    if (!this.disposed) {
     btn.disabled = false;
     if (textNode) textNode.textContent = label;
     else btn.title = label;
    }
   }
  };
  return btn;
 }

 private renderSampleContent(box: HTMLElement, item: GramAgentFile, sample?: GramAgentFileSample, mode: FilesViewMode = this.viewMode) {
  if (mode === "list") {
   if (sample?.kind === "image" && sample.dataUrl) {
    const img = part("img", "");
    img.alt = "";
    img.loading = "lazy";
    img.decoding = "async";
    img.src = sample.dataUrl;
    box.replaceChildren(img);
    return;
   }
   box.textContent = shortTypeBadge(item);
   return;
  }
  box.classList.toggle("ctf-tile-prev--img", Boolean(sample?.kind === "image" && sample.dataUrl));
  if (sample?.kind === "image" && sample.dataUrl) {
   const img = part("img", "");
   img.alt = "";
   img.loading = "lazy";
   img.decoding = "async";
   img.src = sample.dataUrl;
   box.replaceChildren(img);
   return;
  }
  if (sample?.kind === "text" && sample.text) {
   box.replaceChildren(part("code", "", sample.text));
   return;
  }
  const fallback = part("span", "ctf-sample-fallback");
  fallback.append(part("span", `tool-icon ti-${sampleFallbackIcon(item)}`), part("span", "", item.expired ? "Expired" : item.typeLabel));
  box.replaceChildren(fallback);
 }

 private observeSamples() {
  this.disconnectObserver();
  if (this.disposed || !this.visible || !desktopGramFilesSupported()) return;
  if (typeof IntersectionObserver !== "function") return;
  const observer = new IntersectionObserver(entries => {
   for (const entry of entries) {
    if (!entry.isIntersecting) continue;
    const el = entry.target as HTMLElement;
    const id = el.dataset.sampleId;
    observer.unobserve(el);
    if (id) this.enqueueSample(id);
   }
  }, { root: this.listEl, rootMargin: "120px" });
  this.observer = observer;

  for (const [id, box] of this.sampleSlots) {
   if (this.sampleCache.has(id)) continue;
   box.dataset.sampleId = id;
   observer.observe(box);
  }
 }

 private disconnectObserver() {
  if (this.observer) {
   this.observer.disconnect();
   this.observer = null;
  }
 }

 private enqueueSample(id: string) {
  if (this.disposed || !this.visible || this.sampleCache.has(id) || this.sampleQueued.has(id)) return;
  this.sampleQueued.add(id);
  this.sampleQueue.push(id);
  this.pumpSampleQueue();
 }

 private pumpSampleQueue() {
  while (!this.disposed && this.visible && this.sampleInFlight < MAX_SAMPLE_CONCURRENCY && this.sampleQueue.length > 0) {
   const id = this.sampleQueue.shift()!;
   this.sampleQueued.delete(id);
   if (this.sampleCache.has(id)) continue;
   void this.fetchSample(id);
  }
 }

 private rememberSample(id: string, sample: GramAgentFileSample) {
  if (this.sampleCache.size >= MAX_SAMPLE_CACHE) {
   const oldest = this.sampleCache.keys().next().value;
   if (oldest !== undefined) this.sampleCache.delete(oldest);
  }
  this.sampleCache.set(id, sample);
 }

 private async fetchSample(id: string) {
  const gen = this.generation;
  this.sampleInFlight++;
  try {
   const sample = await Desk.gramAgentFileSample(this.view.token, id);
   if (this.disposed || gen !== this.generation) return;
   this.rememberSample(id, sample);
   const box = this.sampleSlots.get(id);
   const item = this.items.find(entry => entry.id === id);
   if (box && item) this.renderSampleContent(box, item, sample);
  } catch {
   // Fall back cleanly to filename/type/size metadata when sample fetch fails.
   if (!this.disposed && gen === this.generation) {
    this.rememberSample(id, { kind: "none" });
   }
  } finally {
   this.sampleInFlight = Math.max(0, this.sampleInFlight - 1);
   this.pumpSampleQueue();
  }
 }
}

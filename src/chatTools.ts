import { ChatFilePreview } from "./chatFilePreview";
import { ChatToolFiles } from "./chatToolFiles";
import { ChatToolPrompts } from "./chatToolPrompts";
import type { ChatToolTerminals } from "./chatToolTerminals";
import { mountToolsDivider } from "./chatToolsDivider";
import { PreviewHistory, previewContentKind, type AttachmentSource, type ChatToolName, type PaneToolRequest, type PreviewFile, type Snapshot } from "./chatToolsModel";
import { Desk, events, type AgentView } from "./mygo";
import type { Entry } from "./interactionModel";
import { errorText } from "./errors";
import "./chatTools.css";

const tabs = { preview: "Preview", terminal: "Terminal", prompts: "Prompts", files: "Files" };
type Tab = keyof typeof tabs;
interface Actions {
 changed(opts?: { focus?: boolean }): void;
 closedByUser?(): void;
 previewChanged?(path: string | undefined): void;
 read(path: string): Promise<PreviewFile>;
 jump(id: string): void;
 latest(): void;
 reuse(text: string): void;
 earlier(): Promise<boolean>;
 terminalView: ChatToolTerminals;
}
function part<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text?: string) {
 const node = document.createElement(tag);
 node.className = cls;
 if (text) node.textContent = text;
 return node;
}
function action(label: string, click: () => void, icon?: string, compact = false) {
 const b = part("button", "tool-action glass glass-control glass-pill");
 b.type = "button";
 if (icon) b.append(part("span", `tool-icon ti-${icon}`));
 if (compact) { b.title = label; b.setAttribute("aria-label", label); }
 else b.append(part("span", "tool-label", label));
 b.onclick = click;
 return b;
}
function time(ms: number) {
 if (!ms) return "";
 const d = new Date(ms);
 return d.toLocaleString(undefined, { ...(d.toDateString() === new Date().toDateString() ? {} : { month: "short", day: "numeric" }), hour: "numeric", minute: "2-digit" });
}
function nameOf(path: string) { return path.slice(path.lastIndexOf("/") + 1); }
function typeOf(path: string) {
 const extension = path.split(".").pop()!.toLowerCase();
 if (extension === "md" || extension === "markdown") return "Markdown";
 return extension === "htm" ? "HTML" : extension.toUpperCase();
}

/** Owned by one Detail. Keep each tool mounted: switching tabs must not reload a
 *  document, drop a search, or create a second terminal stream. */
export class ChatTools {
 readonly element = part("aside", "chat-tools");
 private readonly header = part("nav", "tool-tabs");
 private readonly preview = part("section", "tool-pane");
 private readonly panels = { preview: this.preview, terminal: part("section", "tool-pane"), prompts: part("section", "tool-pane"), files: part("section", "tool-pane") };
 private readonly viewer = new ChatFilePreview();
 private readonly files: ChatToolFiles;
 private readonly prompts: ChatToolPrompts;
 private readonly removeDivider: () => void;
 private tab: Tab = "preview";
 /** The machine file Preview is on: shown, still loading, or failed. Undefined for an attachment. */
 private previewPath: string | undefined;
 /** `previewPath` came from an earlier visit and is read when Preview first opens. */
 private previewUnread = false;
 private history = new PreviewHistory();
 private request = 0;
 private readonly viewToken: string;
 private activeLoad: { key: string; unsubscribe: () => void } | null = null;

 constructor(private readonly actions: Actions, view: AgentView, root: HTMLElement) {
  this.viewToken = view.token;
  this.element.setAttribute("aria-label", "Chat tools");
  this.element.hidden = true;
  this.element.append(this.header);
  const group = part("div", "tool-segments glass glass-pill");
  group.setAttribute("data-glass-lens", "");
  group.append(part("span", "tool-selection"));
  this.header.append(group);
  for (const tab of Object.keys(tabs) as Tab[]) {
   const b = action(tabs[tab], () => this.open(tab), tab);
   b.dataset.tool = tab;
   b.setAttribute("aria-label", tabs[tab]);
   b.className = "tool-action";
   b.title = tabs[tab];
   group.append(b);
   this.panels[tab].hidden = true;
   this.panels[tab].setAttribute("aria-label", tabs[tab]);
   this.element.append(this.panels[tab]);
  }
  this.header.append(action("Close chat tools", () => this.close(), "close", true));
  this.element.addEventListener("keydown", e => {
   if (e.key === "Escape" && !e.defaultPrevented && !this.panels.terminal.contains(e.target as Node)) {
    if (e.target instanceof HTMLInputElement && e.target.value) return;
    e.preventDefault(); this.close();
   }
  });
  this.panels.terminal.append(actions.terminalView.element);
  this.files = new ChatToolFiles(view, source => void this.read(source.name, source));
  this.prompts = new ChatToolPrompts({
   earlier: actions.earlier,
   jump: id => this.inChat(() => actions.jump(id)),
   reuse: text => this.inChat(() => actions.reuse(text)),
  });
  this.panels.files.append(this.files.element);
  this.panels.prompts.append(this.prompts.element);
  this.panels.prompts.append(this.footer());
  this.empty();
  this.removeDivider = mountToolsDivider(root, this.element);
 }
 private footer() {
  const footer = part("footer", "tool-footer");
  footer.append(part("span", "tool-name", "Select a prompt to jump"), action("Latest", () => this.inChat(this.actions.latest), "down"));
  return footer;
 }
 get activeTab(): ChatToolName { return this.tab; }
 get docked() { return !this.element.hidden && this.tab === "terminal"; }
 get wouldOverlay() { return getComputedStyle(this.element).getPropertyValue("--tools-overlay").trim() === "1"; }
 get overlays() { return !this.element.hidden && this.wouldOverlay; }
 get currentPreviewPath(): string | undefined { return this.previewPath; }
 hasPreviewPath(path: string): boolean {
  const cur = this.history.current;
  return !!cur && !cur.attachment && cur.path === path;
 }
 prime(tab: ChatToolName, previewPath?: string) {
  this.tab = tab;
  this.previewPath = previewPath;
  this.previewUnread = !!previewPath;
 }
 toggle() {
  if (!this.element.hidden) { this.close(); return; }
  this.open(this.tab);
 }
 /** Explicit user close (X, Escape, or toggle off). */
 close() {
  if (this.element.hidden) return;
  this.files.hide(); this.prompts.hide();
  this.element.inert = true;
  this.element.hidden = true;
  this.actions.closedByUser?.();
  this.actions.changed();
 }
 /** Non-user hide (mode switch, Topics sidebar, covering topic, narrow overlay jump). */
 hide() {
  if (this.element.hidden) return;
  this.files.hide(); this.prompts.hide();
  this.element.inert = true;
  this.element.hidden = true;
  this.actions.changed({ focus: false });
 }
 private open(tab: Tab, opts: { focus?: boolean } = {}) {
  if (tab === "preview" && this.previewUnread && this.previewPath) {
   void this.read(this.previewPath, undefined, opts);
   return;
  }
  this.tab = tab;
  this.element.inert = false;
  this.element.hidden = false;
  for (const choice of this.header.querySelectorAll<HTMLButtonElement>("[data-tool]")) choice.setAttribute("aria-pressed", String(choice.dataset.tool === tab));
  for (const name of Object.keys(tabs) as Tab[]) this.panels[name].hidden = tab !== name;
  if (tab === "files") this.files.show(); else this.files.hide();
  if (tab === "prompts") this.prompts.show(); else this.prompts.hide();
  this.actions.changed(opts);
  if (opts.focus !== false && this.overlays && !this.element.contains(document.activeElement)) this.header.querySelector<HTMLButtonElement>(`[data-tool=${tab}]`)?.focus();
 }
 openTool(tab: ChatToolName, opts?: { focus?: boolean }) {
  this.open(tab, opts);
 }
 showRequest(request: PaneToolRequest) {
  if (request.tool === "preview") {
   if (request.path) void this.read(request.path, undefined, { focus: false });
   return;
  }
  if (request.tool === "terminal") {
   this.open("terminal", { focus: false });
   void this.actions.terminalView.selectTerminal(request.terminalID, { focus: false });
   return;
  }
  this.open(request.tool, { focus: false });
 }
 update(entries: readonly Entry[], more: boolean) { this.prompts.update(entries, more); }
 reset() {
  this.request++;
  this.cancelActiveLoad();
  this.previewUnread = false;
  this.releaseMediaUrls(this.history.mediaUrls());
  this.history = new PreviewHistory();
  this.viewer.dispose();
  this.empty();
  this.files.reset(); this.prompts.reset();
  this.setPreviewPath(undefined);
 }
 dispose() {
  this.request++;
  this.cancelActiveLoad();
  this.releaseMediaUrls(this.history.mediaUrls());
  this.history = new PreviewHistory();
  this.viewer.dispose();
  this.files.dispose(); this.prompts.hide(); this.prompts.reset();
  this.removeDivider();
 }
 private releaseMediaUrls(urls: string[]) {
  if (urls.length === 0) return;
  void Desk.releaseChatMedia(urls).catch(() => {});
 }
 private cancelActiveLoad(replacingKey?: string) {
  const active = this.activeLoad;
  if (!active) return;
  this.activeLoad = null;
  active.unsubscribe();
  if (replacingKey !== undefined && active.key === replacingKey) return;
  void Desk.cancelChatFilePreview(this.viewToken, active.key).catch(() => {});
 }
 private setPreviewPath(path: string | undefined) {
  this.previewPath = path;
  this.actions.previewChanged?.(path);
 }
 private empty() {
  const blank = part("div", "tool-empty");
  blank.append(part("span", "tool-icon ti-preview"), part("strong", "", "Open a file from chat"), part("span", "", "Click a filename to preview it here."), action("Browse files", () => this.open("files"), "files"));
  this.preview.replaceChildren(blank);
 }
 async read(path: string, attachment?: AttachmentSource, opts?: { focus?: boolean }) {
  const loadKey = attachment ? attachment.key : path;
  this.cancelActiveLoad(loadKey);
  this.previewUnread = false;
  const request = ++this.request;
  this.setPreviewPath(attachment ? undefined : path);
  this.open("preview", opts);
  const status = part("div", "tool-empty");
  status.setAttribute("role", "status");
  const titleEl = part("span", "", `Opening ${nameOf(path)}…`);
  const progressBox = part("div", "tool-progress");
  progressBox.hidden = true;
  const track = part("div", "tool-progress-track");
  const fill = part("div", "tool-progress-fill");
  track.append(fill);
  const progressLabel = part("span", "tool-progress-label");
  progressBox.append(track, progressLabel);
  let cancelled = false;
  const cancelBtn = action("Cancel", () => {
   cancelled = true;
   this.request++;
   this.cancelActiveLoad();
   if (this.history.current) {
    this.renderPreview();
   } else {
    this.setPreviewPath(undefined);
    this.empty();
   }
  }, "close");
  status.append(titleEl, progressBox, cancelBtn);
  this.preview.replaceChildren(status);

  const unsubscribe = events.chatFileProgress.on(ev => {
   if (request !== this.request || ev.token !== this.viewToken || ev.key !== loadKey) return;
   if (ev.state === "downloading") {
    progressBox.hidden = false;
    if (ev.total > 0) {
     const pct = Math.max(0, Math.min(100, Math.round((ev.done / ev.total) * 100)));
     fill.style.width = `${pct}%`;
     progressLabel.textContent = ev.label || `${pct}%`;
    } else {
     progressLabel.textContent = "Preparing…";
    }
   }
  });
  this.activeLoad = { key: loadKey, unsubscribe };

  try {
   const file = await (attachment ? attachment.load() : this.actions.read(path));
   if (request !== this.request) {
    if (file.mediaUrl) this.releaseMediaUrls([file.mediaUrl]);
    return;
   }
   this.activeLoad?.unsubscribe();
   this.activeLoad = null;
   // An attachment and a machine file can share a name; never reopen one as the other.
   const released = this.history.record(attachment ? `\0gram:${attachment.key}` : path, file, attachment);
   this.releaseMediaUrls(released);
   this.renderPreview();
  } catch (error) {
   if (request !== this.request || cancelled) return;
   this.activeLoad?.unsubscribe();
   this.activeLoad = null;
   const errorNodes: HTMLElement[] = [part("strong", "", nameOf(path)), part("span", "", errorText(error))];
   if (attachment?.open) {
    errorNodes.push(action("Open with system viewer", () => void attachment.open!().catch(() => {}), "expand"));
   }
   if (attachment?.save) {
    errorNodes.push(action("Save", () => void attachment.save!().catch(() => {}), "save"));
   }
   errorNodes.push(action("Try again", () => void this.read(path, attachment), "reload"));
   errorNodes.push(action("Browse files", () => this.open("files"), "files"));
   if (this.history.current) errorNodes.push(action("Back to preview", () => this.renderPreview(), "back"));
   status.replaceChildren(...errorNodes);
  }
 }
 private visit(s: Snapshot) {
  this.request++;
  this.cancelActiveLoad();
  this.history.visit(s);
  this.open("preview");
  this.renderPreview();
 }
 private microAction(label: string, click: () => void, icon?: string, compact = false) {
  const b = part("button", "tool-micro-btn");
  b.type = "button";
  if (icon) b.append(part("span", `tool-icon ti-${icon}`));
  if (compact) { b.title = label; b.setAttribute("aria-label", label); }
  else b.append(part("span", "tool-label", label));
  b.onclick = click;
  return b;
 }
 private renderPreview() {
  const h = this.history, s = h.current!;
  this.setPreviewPath(s.attachment ? undefined : s.path);
  const path = s.attachment?.name ?? s.path;
  const kind = previewContentKind(s.file.mime);
  const children: HTMLElement[] = [];

  // 3C: Open-document tabs strip for all opened preview documents.
  const docs = h.openDocuments();
  const doctabs = part("div", "tool-doctabs");
  doctabs.setAttribute("role", "tablist");
  doctabs.setAttribute("aria-label", "Open documents");
  for (const doc of docs) {
   const docPath = doc.attachment?.name ?? doc.path;
   const tab = part("button", "tool-doctab", nameOf(docPath));
   tab.type = "button";
   tab.title = docPath;
   tab.setAttribute("role", "tab");
   tab.setAttribute("aria-selected", String(doc.path === s.path));
   tab.onclick = () => this.visit(doc);
   doctabs.append(tab);
  }
  children.push(doctabs);

  // 3C: Browser navigation controls (back/next/reload/URL/viewport/source) ONLY for HTML previews.
  if (kind === "html") {
   const nav = part("div", "tool-strip");
   nav.dataset.kind = "html";
   const back = this.microAction("Previous preview", () => { h.move(-1); this.setPreviewPath(h.current?.attachment ? undefined : h.current?.path); this.renderPreview(); }, "back", true);
   const forward = this.microAction("Next preview", () => { h.move(1); this.setPreviewPath(h.current?.attachment ? undefined : h.current?.path); this.renderPreview(); }, "next", true);
   back.disabled = !h.canBack; forward.disabled = !h.canForward;
   const reload = this.microAction(s.attachment ? "Reload attachment" : "Reload from machine", () => void this.read(path, s.attachment), "reload", true);
   const url = part("div", "tool-url-pill", path);
   url.title = path;
   nav.append(back, forward, reload, url, this.viewer.controls);
   children.push(nav);
  }

  const footer = part("footer", "tool-footer");
  const latest = h.latest(s.path)!;
  const previous = h.files.find(other => other.path === s.path && other !== latest);
  const footerMeta = part("span", "tool-name");
  const typeLabel = typeOf(path);
  const updateFooterText = (detail: string) => {
   const parts = [typeLabel];
   if (detail) parts.push(detail);
   if (s !== latest) parts.push(`Earlier version ${time(s.opened)}`);
   footerMeta.textContent = parts.join(" · ");
  };

  const banner = part("div", "ctf-banner"), bannerText = part("span", "ctf-banner-text");
  banner.setAttribute("role", "alert");
  banner.hidden = true;
  banner.append(bannerText);
  const initialDetail = this.viewer.show(path, s.file, {
   onMetaChange: updateFooterText,
   onLinkProblem: problem => { bannerText.textContent = problem; banner.hidden = !problem; },
  });
  updateFooterText(initialDetail);

  const footerRight = part("div", "tool-footer-right");
  if (!this.viewer.footerActions.hidden) footerRight.append(this.viewer.footerActions);
  if (s !== latest) footerRight.append(this.microAction("View latest", () => this.visit(latest)));
  else if (previous) footerRight.append(this.microAction("View earlier", () => this.visit(previous)));
  if (kind !== "html") {
   footerRight.append(this.microAction(s.attachment ? "Reload attachment" : "Reload from machine", () => void this.read(path, s.attachment), "reload", true));
  }

  footer.append(footerMeta, footerRight);
  children.push(banner, this.viewer.element, footer);
  this.preview.replaceChildren(...children);
 }
 private inChat(fn: () => void) { if (this.overlays) this.hide(); fn(); }
}

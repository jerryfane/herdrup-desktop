import { Desk, events, type GramAttachment, type SavedPrompt } from "./mygo";
import { onFileDrop } from "mygo-runtime";
import { chipGlyph, chipRing } from "./gramModel";
import { openMenu, type MenuEntry, type MenuHandle } from "./menu";
import { COMPOSER_TEXT_PITCH } from "./composerMetrics";
import { dialogShell, footerButton } from "./overlay";
import { formField } from "./formField";
import { motionMode, motionSeconds } from "./motion";
import { openImageLightbox } from "./chatReplyImage";

// AdaptiveComposer's editor stays in its card. The same textarea, selection,
// undo stack and send action remain mounted while the handle changes its height.
const editors = new Set<ComposerEditor>();
export function closeWriter() {
  for (const editor of editors) editor.collapse();
}

/** Return sends the prompt; Shift+Return writes a new line (owner, 2026-11-09), and Return
 *  that confirms an input method's composition (Japanese, Chinese…) sends nothing. */
export function composerEnterSends(e: Pick<KeyboardEvent, "key" | "shiftKey" | "isComposing">): boolean {
  return e.key === "Enter" && !e.shiftKey && !e.isComposing;
}

/** The lines text takes at width in a composer, counted at the drawn pitch on its hidden probe
 *  (a `composer-text-probe`, the field's font): at least one. The Inbox's composer and a topic's
 *  size their ComposerEditor from it. */
export function composerLines(probe: HTMLElement, text: string, width: number, pitch = COMPOSER_TEXT_PITCH): number {
  probe.style.width = `${Math.max(1, width)}px`;
  probe.textContent = text + (text.endsWith("\n") || !text ? " " : "");
  return Math.max(1, Math.round(probe.getBoundingClientRect().height / pitch));
}

// MyGo supplies real native paths without reading large files into JS memory.
export function composerFileDrop(card: HTMLElement, attach: (paths: string[]) => void): () => void {
  const dragover = (event: DragEvent) => {
    if (event.dataTransfer?.types.includes("Files")) {
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
    }
  };
  card.addEventListener("dragover", dragover);
  const unsubscribe = onFileDrop(({ paths, x, y }) => {
    const target = document.elementFromPoint(x, y);
    if (paths.length && card.isConnected && target && card.contains(target)) attach(paths);
  });
  return () => { card.removeEventListener("dragover", dragover); unsubscribe(); };
}

// WebKit can hide native image metadata. Ask the OS for file/empty-metadata
// pastes; plain text (including a typed file URI) keeps native paste and undo.
export function composerClipboardPaste(input: HTMLTextAreaElement, paste: () => Promise<boolean>, report: (error: unknown) => void): () => void {
  let disposed = false, pending = false;
  const listener = (event: ClipboardEvent) => {
    const data = event.clipboardData;
    if (!event.isTrusted || !data || input.disabled || input.readOnly || !input.getClientRects().length) return;
    if (data.types.length && !data.types.includes("Files") && !data.types.includes("text/uri-list")) return;
    event.preventDefault();
    if (pending) { report(new Error("Wait for the current paste to finish.")); return; }
    const text = data.getData("text/plain"), before = input.value, start = input.selectionStart, end = input.selectionEnd;
    pending = true;
    void paste().then(handled => {
      if (handled || disposed || !input.isConnected || !input.getClientRects().length) return;
      if (!text) throw new Error("The clipboard does not offer a supported file representation.");
      if (input.value !== before || document.activeElement !== input || input.selectionStart !== start || input.selectionEnd !== end) {
        throw new Error("The reply changed before the paste completed. Paste again at the new cursor.");
      }
      if (!document.execCommand("insertText", false, text)) throw new Error("The clipboard text could not be inserted.");
    }).catch(error => { if (!disposed) report(error); }).finally(() => { pending = false; });
  };
  input.addEventListener("paste", listener);
  return () => { disposed = true; input.removeEventListener("paste", listener); };
}

export class ComposerEditor {
  readonly handle = document.createElement("button");
  private height: number | null = null;
  private natural = 24;
  private maximum = 24;
  private available = 0;
  private drag: { y: number; height: number; open: boolean; time: number; lastY: number; velocity: number } | null = null;
  private snapTimer: ReturnType<typeof setTimeout> | undefined;
  constructor(private readonly card: HTMLElement, private readonly input: HTMLTextAreaElement, private readonly layout: () => void) {
    this.handle.type = "button";
    this.handle.className = "composer-expand-handle";
    this.handle.hidden = true;
    this.handle.setAttribute("aria-label", "Expand editor");
    card.append(this.handle);
    editors.add(this);
    this.handle.onpointerdown = e => {
      if (e.button !== 0) return;
      e.preventDefault();
      this.handle.setPointerCapture(e.pointerId);
      this.setDragging(true);
      this.drag = { y: e.clientY, height: this.height ?? this.natural, open: this.height !== null, time: e.timeStamp, lastY: e.clientY, velocity: 0 };
    };
    this.handle.onpointermove = e => {
      const drag = this.drag;
      if (!drag) return;
      const dt = e.timeStamp - drag.time;
      if (dt > 0) drag.velocity = (e.clientY - drag.lastY) / dt;
      drag.time = e.timeStamp; drag.lastY = e.clientY;
      if (Math.abs(e.clientY - drag.y) <= 3) return;
      const h = drag.height - (e.clientY - drag.y);
      this.height = h > this.maximum ? this.maximum + (h - this.maximum) * .25 : h < this.natural ? this.natural + (h - this.natural) * .25 : h;
      this.layout();
    };
    this.handle.onpointerup = e => {
      const drag = this.drag;
      if (!drag) return;
      this.drag = null;
      this.setDragging(false);
      const delta = e.clientY - drag.y;
      const open = Math.abs(delta) <= 3 ? !drag.open : drag.height - delta - drag.velocity * 150 > (this.natural + this.maximum) / 2;
      this.height = open ? this.maximum : null;
      this.startSnap();
      this.layout();
    };
    this.handle.onpointercancel = () => {
      if (!this.drag) return;
      this.height = this.drag.open ? this.maximum : null;
      this.drag = null;
      this.setDragging(false);
      this.startSnap();
      this.layout();
    };
    this.handle.onclick = e => {
      // Pointer gestures are handled above; keyboard/assistive activation has detail 0.
      if (e.detail !== 0) return;
      this.height = this.height === null ? this.maximum : null;
      this.startSnap();
      this.layout();
    };
  }
  private setDragging(dragging: boolean) {
    this.card.dataset.dragging = dragging ? "true" : "false";
    this.card.classList.toggle("editor-dragging", dragging);
    if (dragging) this.clearSnap();
  }
  private startSnap() {
    clearTimeout(this.snapTimer);
    this.snapTimer = undefined;
    const ms = motionMode() === "still" ? 0 : Math.round(motionSeconds("grow") * 1000);
    if (ms <= 0) { this.clearSnap(); return; }
    this.card.dataset.snapping = "true";
    this.card.classList.toggle("editor-snapping", true);
    this.snapTimer = setTimeout(() => this.clearSnap(), ms + 80);
  }
  private clearSnap() {
    clearTimeout(this.snapTimer);
    this.snapTimer = undefined;
    this.card.dataset.snapping = "false";
    this.card.classList.toggle("editor-snapping", false);
  }
  get open() { return this.height !== null; }
  update(lines: number, room: number, lineHeight = 24): number {
    this.natural = Math.min(lines, 5) * lineHeight;
    if (!this.input.value.trim()) {
      if (this.height !== null && !this.drag) this.startSnap();
      this.height = null;
    }
    if (!this.open && !this.drag) {
      const growth = Math.max(0, this.card.offsetHeight - 56 - (this.handle.hidden ? 0 : 9));
      this.available = Math.max(0, room - growth);
    }
    this.maximum = this.natural + Math.floor(Math.max(0, this.available - 48) / lineHeight) * lineHeight;
    if (this.height !== null && !this.drag) this.height = this.maximum;
    const visible = this.open || (lines >= 3 && this.maximum >= this.natural + lineHeight);
    this.handle.hidden = !visible;
    this.handle.setAttribute("aria-label", this.open ? "Collapse editor" : "Expand editor");
    this.handle.setAttribute("aria-expanded", String(this.open));
    this.card.classList.toggle("has-editor-handle", visible);
    this.card.classList.toggle("editor-open", this.open);
    return this.height ?? this.natural;
  }
  collapse() {
    if (this.height === null) return;
    this.height = null; this.drag = null; this.setDragging(false); this.startSnap(); this.layout();
  }
  dispose() { this.clearSnap(); editors.delete(this); this.handle.remove(); }
}

export function composerGlyph(name: string, size: number): HTMLElement {
  const glyph = document.createElement("span"); glyph.className = "gglyph";
  glyph.style.width = glyph.style.height = `${size}px`;
  glyph.style.setProperty("--glyph", `url("${import.meta.env.BASE_URL}herdrup/composer/${name}.svg")`);
  return glyph;
}

/** Where this WebView kept saved prompts before they moved into Desk (desk_prompts.go). */
const legacyPromptsKey = "dev.herdr.savedPrompts.v1";

/** Takes the WebView's old list into Desk, ids kept, then clears it. Desk takes a list in once
 *  (a second window's call, racing this one, adds nothing). */
export async function migrateSavedPrompts(storage: Pick<Storage, "getItem" | "removeItem"> = localStorage,
  desk: Pick<typeof Desk, "importSavedPrompts"> = Desk): Promise<void> {
  const raw = storage.getItem(legacyPromptsKey);
  if (raw === null) return;
  await desk.importSavedPrompts(JSON.parse(raw) as SavedPrompt[]);
  storage.removeItem(legacyPromptsKey);
}

type PromptEntry = MenuEntry & { run?: () => void };

/** The composer's Saved prompts menu (menu.ts): the prompts, then Save new prompt… and a Delete a
 *  prompt submenu of the same prompts. */
export class SavedPromptsMenu {
  readonly button = document.createElement("button");
  private menu: MenuHandle<PromptEntry> | null = null;
  private sheet: HTMLDialogElement | null = null;
  private revision = 0;
  private disposed = false;
  private get visible(): boolean {
    if (this.disposed || !this.button.isConnected) return false;
    for (let node: HTMLElement | null = this.button; node; node = node.parentElement) {
      if (node.hidden) return false;
    }
    return true;
  }
  private prompts: SavedPrompt[] = [];
  // A sync (or another composer) changed the list: an open menu shows the new one.
  private readonly offChanged = events.savedPromptsChanged.on(list => {
    this.prompts = list;
    this.menu?.update(this.entries());
  });
  /** `fallbackFocus`: where the focus goes when a closed sheet's trigger can no longer take it
   *  (the phone topics list makes the composer inert): the owner's visible Topics toggle. */
  constructor(private readonly onSelect: (text: string) => void, private readonly onError: (error: unknown) => void,
              private readonly fallbackFocus: () => HTMLElement | null = () => null) {
    this.button.type = "button"; this.button.setAttribute("aria-label", "Saved prompts");
    this.button.setAttribute("aria-haspopup", "menu"); this.button.setAttribute("aria-expanded", "false");
    this.button.className = "composer-action";
    // SavedPromptsMenu's ComposerActionIcon draws its glyph 18 pt (SavedPromptsStore.swift 93,
    // ComposerView.swift 488-489).
    this.button.append(composerGlyph("bookmark", 18));
    this.button.onclick = () => {
      if (!this.visible) return;
      const revision = ++this.revision;
      this.menu?.close();
      void migrateSavedPrompts().then(() => Desk.savedPrompts()).then(list => {
        if (revision !== this.revision || !this.visible) return;
        this.prompts = list;
        const menu = openMenu(this.entries(), { trigger: this.button });
        this.menu = menu;
        void menu.chosen.then(entry => {
          if (this.menu === menu) this.menu = null;
          if (revision !== this.revision || !this.visible) return;
          try { entry?.run?.(); } catch (error) { this.onError(error); }
        });
      }, error => { if (revision === this.revision && this.visible) this.onError(error); });
    };
    // Now rather than at the first open, so the old list syncs with the account without it.
    migrateSavedPrompts().catch(onError);
  }
  mount(parent: HTMLElement) { parent.append(this.button); }
  private entries(): PromptEntry[] {
    const label = (prompt: SavedPrompt) => prompt.nickname.trim() || prompt.text;
    const entries: PromptEntry[] = this.prompts.map(prompt => ({ label: label(prompt), run: () => this.onSelect(prompt.text) }));
    if (entries.length) entries.push({ label: "", separator: true });
    entries.push({ label: "Save new prompt…", run: () => this.edit() });
    if (this.prompts.length) {
      entries.push({ label: "Delete a prompt", sub: this.prompts.map(prompt => ({
        label: label(prompt),
        run: () => void Desk.deletePrompt(prompt.id).then(list => { this.prompts = list; }, this.onError),
      })) });
    }
    return entries;
  }
  /** The "Save prompt" dialog (overlay.ts): a Nickname and a Prompt field, the error line, Cancel
   *  and Save prompt (off until the prompt has text), and the close. */
  private edit() {
    const shell = dialogShell({ kind: "dialog", title: "Save prompt", cls: "save-prompt-dialog", form: true });
    const sheet = shell.dialog, form = shell.form!; this.sheet = sheet;
    const nickname = document.createElement("input"), text = document.createElement("textarea");
    nickname.placeholder = "e.g. daily standup"; nickname.autocomplete = "off";
    text.placeholder = "what to send the agent…"; text.rows = 3;
    nickname.id = "save-prompt-nickname"; text.id = "save-prompt-text"; text.className = "text-input--machine";
    shell.add(formField("Nickname", nickname).root, formField("Prompt", text).root);
    const error = document.createElement("p"); error.className = "form-field-error"; error.setAttribute("role", "alert"); error.hidden = true;
    shell.add(error);
    const save = document.createElement("button"); save.type = "submit"; save.className = "button-filled"; save.textContent = "Save prompt"; save.disabled = true;
    shell.footer.append(footerButton("Cancel", "ghost", () => sheet.close()), save);
    text.oninput = () => { save.disabled = !text.value.trim(); };
    form.onsubmit = event => {
      event.preventDefault(); if (!text.value.trim()) return;
      save.disabled = true;
      void migrateSavedPrompts().then(() => Desk.savePrompt({ id: "", nickname: nickname.value.trim(), text: text.value.trim() })).then(
        list => { this.prompts = list; sheet.close(); },
        reason => { save.disabled = false; error.textContent = String(reason); error.hidden = false; });
    };
    sheet.addEventListener("close", () => { sheet.remove(); this.sheet = null; }, { once: true });
    shell.show({ initial: nickname, trigger: this.button, fallback: this.fallbackFocus });
  }
  /** Something now covers the composer: the open menu, which could send from under it, closes and
   *  a pending read opens none. A Save prompt form stays: it sends nothing to the conversation. */
  closeMenu() {
    ++this.revision;
    this.menu?.close(); this.menu = null;
  }
  /** The owning composer went away: no pending read or open menu can act on its draft. */
  hide() {
    this.closeMenu();
    this.sheet?.close();
  }
  dispose() {
    this.hide();
    this.disposed = true;
    this.offChanged();
    this.button.remove();
  }
}

export function composerRing(diameter: number, progress: number | null): HTMLElement {
  const r = (diameter - 2) / 2, len = 2 * Math.PI * r, c = diameter / 2;
  const box = document.createElement("span"); box.className = "gring" + (progress === null ? " spin" : "");
  box.style.width = box.style.height = `${diameter}px`;
  const share = progress === null ? 0.23 : Math.min(1, Math.max(0, progress));
  box.innerHTML = `<svg width="${diameter}" height="${diameter}" viewBox="0 0 ${diameter} ${diameter}"><circle class="track" cx="${c}" cy="${c}" r="${r}" fill="none" stroke-width="2"/><circle class="share" cx="${c}" cy="${c}" r="${r}" fill="none" stroke-width="2" stroke-linecap="round" stroke-dasharray="${len * share} ${len}" transform="rotate(-90 ${c} ${c})"/></svg>`;
  return box;
}

const REMOVE_X_SVG = `<svg width="9" height="9" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg>`;

/** An attached file's chip. fullImage reads the picture in full for the viewer, where the thumbnail
 *  is a small copy (the desktop's); the browser's is the picture itself. */
export function composerAttachment(c: GramAttachment, sending: boolean, removeFile: () => void, retry: () => void, fullImage?: () => Promise<string>): HTMLElement {
  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "gchip-remove";
  remove.setAttribute("aria-label", `Remove ${c.name}`);
  remove.disabled = sending;
  remove.innerHTML = REMOVE_X_SVG;
  remove.onclick = event => { event.stopPropagation(); removeFile(); };

  const progress = chipRing(c);

  if (c.isImage) {
    const box = document.createElement("div");
    box.className = "gchip gchip-image" + (c.failed ? " failed" : "");
    box.title = c.label ? `${c.name} · ${c.label}` : c.name;

    const thumb = document.createElement("div");
    thumb.className = "gchip-thumb" + (c.state === "sent" ? " sent" : "");

    if (c.thumbnail) {
      const img = document.createElement("img");
      img.className = "gchip-thumb-img";
      img.src = c.thumbnail;
      img.alt = c.name;
      img.decoding = "async";
      thumb.append(img);
    } else {
      const icon = document.createElement("div");
      icon.className = "gchip-icon" + (c.state === "sent" ? " sent" : "");
      icon.append(composerGlyph(chipGlyph(c), 19));
      thumb.append(icon);
    }

    if (progress !== null || c.failed) {
      const overlay = document.createElement("div");
      overlay.className = "gchip-thumb-overlay";
      if (progress !== null) overlay.append(composerRing(30, progress === "spin" ? null : progress));
      if (c.failed) overlay.append(composerGlyph(chipGlyph(c), 16));
      thumb.append(overlay);
    }

    if (c.state === "uploadFailed" && !sending) {
      thumb.setAttribute("role", "button");
      thumb.tabIndex = 0;
      thumb.setAttribute("aria-label", `Retry ${c.name}`);
      thumb.onclick = retry;
      thumb.onkeydown = event => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); retry(); } };
    } else if (c.thumbnail) {
      const src = c.thumbnail;
      thumb.setAttribute("role", "button");
      thumb.tabIndex = 0;
      thumb.setAttribute("aria-label", `Preview ${c.name}`);
      const open = () => openImageLightbox([{
        name: c.name,
        alt: c.name,
        thumbSrc: src,
        loadPreview: async () => ({ url: src, name: c.name }),
        loadFull: fullImage && (async () => ({ url: await fullImage(), name: c.name })),
      }], 0, thumb);
      thumb.onclick = open;
      thumb.onkeydown = event => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); open(); } };
    }

    box.append(thumb, remove);
    return box;
  }

  const box = document.createElement("div");
  box.className = "gchip gchip-file" + (c.failed ? " failed" : "");
  const pic = document.createElement("div");
  pic.className = "gchip-icon" + (c.state === "sent" ? " sent" : "");
  if (progress !== null) pic.append(composerRing(30, progress === "spin" ? null : progress));
  pic.append(composerGlyph(chipGlyph(c), 18));
  const lines = document.createElement("div");
  lines.className = "gchip-lines";
  for (const [className, text] of [["gchip-name", c.name], ["gchip-status", c.label]]) {
    const line = document.createElement("span"); line.className = className!; line.textContent = text!; lines.append(line);
  }
  box.append(pic, lines, remove);
  if (c.state === "uploadFailed" && !sending) {
    pic.setAttribute("role", "button"); pic.tabIndex = 0; pic.setAttribute("aria-label", `Retry ${c.name}`);
    pic.onclick = retry;
    pic.onkeydown = event => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); retry(); } };
  }
  return box;
}

// The one modal shell (components/overlays.css): dialog, alert dialog and edge sheet, with the
// Radix Dialog keyboard model on a native <dialog> shown modally (the page behind is inert):
// labelled by its title, initial focus inside, Tab kept inside, Esc closes, a click on the scrim
// closes a dialog or a sheet (never an alert dialog: it asks for an explicit choice), and the
// focus goes back to what opened it.

export type ModalKind = "dialog" | "alertdialog" | "sheet";

export interface ModalOptions {
  kind: ModalKind;
  /** Names the modal (aria-labelledby); a modal without one keeps its aria-label. */
  title?: HTMLElement | null;
  /** Describes the modal (aria-describedby): it gets an id if it has none, and the modal its
   *  description before it's shown and anything in it is focused. */
  description?: HTMLElement | null;
  /** Takes the focus once shown; else the first control inside does. */
  initial?: HTMLElement | null;
  /** Gets the focus back once closed; by default whatever held it when the modal opened. */
  trigger?: HTMLElement | null;
  /** Gets the focus back when the trigger no longer can (gone, hidden, or inert under another
   *  layer, as the phone topics list makes the composer): what its owner shows in its place. */
  fallback?: () => HTMLElement | null;
  /** Whether a click on the scrim closes it now; by default always (never for an alert dialog). */
  dismissible?: () => boolean;
}

const FOCUSABLE = "button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), summary, [tabindex]:not([tabindex=\"-1\"])";
export const CLOSE_GLYPH = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>`;
let serial = 0;

function named(node: HTMLElement): string {
  if (!node.id) node.id = `overlay-${++serial}`;
  return node.id;
}

/** Whether a control can take the focus now: drawn, enabled, and not in an inert subtree (a
 *  browser skips it while it is still drawn, and focus() on it leaves the focus on the body). */
function takesFocus(node: HTMLElement | null | undefined): node is HTMLElement {
  if (!node?.isConnected || node.getClientRects().length === 0 || node.matches(":disabled")) return false;
  for (let n: HTMLElement | null = node; n; n = n.parentElement) if (n.inert) return false;
  return true;
}

/** The controls Tab moves between: the ones that can take the focus. */
function focusables(dialog: HTMLElement): HTMLElement[] {
  return [...dialog.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(takesFocus);
}

/** Shows dialog modally with the behaviour above, in the page if it isn't yet. */
export function openModal(dialog: HTMLDialogElement, o: ModalOptions): void {
  if (o.kind === "alertdialog") dialog.setAttribute("role", "alertdialog");
  dialog.setAttribute("aria-modal", "true");
  if (o.title) dialog.setAttribute("aria-labelledby", named(o.title));
  if (o.description) dialog.setAttribute("aria-describedby", named(o.description));
  const held = document.activeElement as HTMLElement | null;
  const back = o.trigger ?? (held && held !== document.body ? held : null);

  dialog.addEventListener("keydown", event => {
    if (event.key !== "Tab") return;
    const list = focusables(dialog);
    if (list.length === 0) { event.preventDefault(); return; }
    const first = list[0]!, last = list[list.length - 1]!, at = document.activeElement;
    if (event.shiftKey && (at === first || at === dialog)) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && at === last) { event.preventDefault(); first.focus(); }
  });
  if (o.kind !== "alertdialog") {
    // The scrim is the dialog's ::backdrop: a press on it lands on the dialog, outside its box.
    // Both ends of the click must be there, so a text selection dragged out doesn't close it.
    const outside = (event: MouseEvent) => {
      if (event.target !== dialog) return false;
      const r = dialog.getBoundingClientRect();
      return event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom;
    };
    let pressed = false;
    dialog.addEventListener("pointerdown", event => { pressed = outside(event); });
    dialog.addEventListener("click", event => { if (pressed && outside(event) && (o.dismissible?.() ?? true)) dialog.close(); pressed = false; });
  }
  dialog.addEventListener("close", () => {
    const to = takesFocus(back) ? back : o.fallback?.();
    if (takesFocus(to)) to.focus();
  }, { once: true });

  if (!dialog.isConnected) document.body.append(dialog);
  dialog.showModal();
  const initial = o.initial ?? focusables(dialog)[0];
  initial?.focus();
}

/** The close (X) button of a dialog or a sheet: icon only, named for assistive tech. */
export function closeButton(dialog: HTMLDialogElement, cls: string): HTMLButtonElement {
  const close = document.createElement("button");
  close.type = "button"; close.className = `icon-button ${cls}`;
  close.setAttribute("aria-label", "Close");
  close.innerHTML = CLOSE_GLYPH;
  close.onclick = () => dialog.close();
  return close;
}

export interface DialogShell {
  dialog: HTMLDialogElement;
  /** The dialog's box (dialogPanel): the parts and the close are in it. */
  panel: HTMLDivElement;
  /** The form holding the parts, when asked for: a submit closes the dialog (method dialog).
   *  Null once endForm has ended it. */
  form: HTMLFormElement | null;
  title: HTMLHeadingElement;
  description: HTMLParagraphElement | null;
  footer: HTMLDivElement;
  /** Puts nodes in the body, between the description and the footer. */
  add(...nodes: HTMLElement[]): void;
  /** Ends the form: its parts move to a plain body of the same class, so nothing in the dialog can
   *  submit any more (a result that replaces what the form asked for); add then puts nodes there. */
  endForm(): void;
  /** Shows it (openModal) with its title and description; `description` names another node of
   *  the body that describes it instead (a warning the body holds). */
  show(o?: Omit<ModalOptions, "kind" | "title">): void;
}

/** The visible box of an .overlay-dialog, its one child: the surface, hairline, corner and padding
 *  are the panel's, and so is the open animation. The dialog itself never carries a transform, so
 *  a fixed list in it (selectPicker's) is placed in the window's coordinates even as it comes in. */
export function dialogPanel(dialog: HTMLDialogElement): HTMLDivElement {
  const panel = document.createElement("div");
  panel.className = "overlay-dialog-panel";
  dialog.append(panel);
  return panel;
}

/** A dialog or alert dialog in the one layout: the title (bar-title role), its description, the
 *  body, then the footer's buttons at the end; a dialog also has the close (X) in its corner. */
export function dialogShell(o: { kind: "dialog" | "alertdialog"; title: string; description?: string; cls?: string; form?: boolean }): DialogShell {
  const dialog = document.createElement("dialog");
  dialog.className = `overlay-dialog${o.cls ? ` ${o.cls}` : ""}`;
  const panel = dialogPanel(dialog);
  const form = o.form ? document.createElement("form") : null;
  if (form) { form.method = "dialog"; form.className = "overlay-dialog-form"; panel.append(form); }
  let box: HTMLElement = form ?? panel;
  const title = document.createElement("h2");
  title.className = "dialog-title"; title.textContent = o.title;
  box.append(title);
  let description: HTMLParagraphElement | null = null;
  if (o.description !== undefined) {
    description = document.createElement("p");
    description.className = "dialog-desc"; description.textContent = o.description;
    box.append(description);
  }
  const footer = document.createElement("div");
  footer.className = "dialog-footer";
  box.append(footer);
  if (o.kind === "dialog") panel.append(closeButton(dialog, "dialog-close"));
  const shell: DialogShell = {
    dialog, panel, form, title, description, footer,
    add: (...nodes) => { for (const n of nodes) box.insertBefore(n, footer); },
    endForm: () => {
      if (!shell.form) return;
      const body = document.createElement("div");
      body.className = shell.form.className;
      body.append(...Array.from(shell.form.childNodes));
      panel.insertBefore(body, shell.form); shell.form.remove();
      box = body; shell.form = null;
    },
    show: (more = {}) => openModal(dialog, { kind: o.kind, title, description, ...more }),
  };
  return shell;
}

export interface SheetShell {
  dialog: HTMLDialogElement;
  title: HTMLHeadingElement;
  close: HTMLButtonElement;
  /** The scrolling body the sheet's content goes in. */
  body: HTMLDivElement;
  show(o?: Omit<ModalOptions, "kind" | "title">): void;
}

/** An edge sheet: the head (title and close) over the body; wide for long text. `readable`
 *  names a body that holds long text to scroll and select: it takes keyboard focus (tabindex 0,
 *  so Tab reaches it inside the modal's trap and PageDown, Space and the arrows scroll it). */
export function sheetShell(o: { title: string; cls?: string; wide?: boolean; readable?: string }): SheetShell {
  const dialog = document.createElement("dialog");
  dialog.className = `overlay-sheet${o.wide ? " overlay-sheet--wide" : ""}${o.cls ? ` ${o.cls}` : ""}`;
  const head = document.createElement("div");
  head.className = "sheet-head";
  const title = document.createElement("h2");
  title.className = "dialog-title"; title.textContent = o.title;
  const close = closeButton(dialog, "sheet-close");
  head.append(title, close);
  const body = document.createElement("div");
  body.className = "sheet-body";
  if (o.readable) { body.tabIndex = 0; body.setAttribute("role", "region"); body.setAttribute("aria-label", o.readable); }
  dialog.append(head, body);
  return { dialog, title, close, body, show: (more = {}) => openModal(dialog, { kind: "sheet", title, ...more }) };
}

/** A footer button: "primary" the one brand action, "secondary" the raised one, "ghost" the quiet one. */
export function footerButton(label: string, look: "primary" | "secondary" | "ghost", run?: () => void): HTMLButtonElement {
  const b = document.createElement("button");
  b.type = "button"; b.textContent = label;
  b.className = look === "primary" ? "button-filled" : look === "secondary" ? "button-secondary" : "button-plain";
  if (run) b.onclick = run;
  return b;
}

/** One answer of an alert dialog; primary marks the one brand action (a lone choice is). */
export interface AlertChoice<T> { label: string; value: T; primary?: boolean }

/** An alert dialog asking for one choice: the title states the consequence, the message says
 *  more, Cancel comes first and has the focus, then the choices, at most one of them the brand
 *  action. Esc is Cancel; the scrim does nothing. Resolves to the chosen value, or null for
 *  Cancel. An aborted signal closes it as Cancel does: the thing it asks about went away. */
export function askAlert<T>(o: { title: string; message: string; cancel?: string; choices: AlertChoice<T>[]; cls?: string; trigger?: HTMLElement | null; signal?: AbortSignal }): Promise<T | null> {
  if (o.signal?.aborted) return Promise.resolve(null);
  const shell = dialogShell({ kind: "alertdialog", title: o.title, description: o.message, cls: o.cls });
  let chosen: T | null = null;
  const cancel = footerButton(o.cancel ?? "Cancel", "secondary", () => shell.dialog.close());
  shell.footer.append(cancel);
  for (const c of o.choices) {
    const look = c.primary ?? o.choices.length === 1 ? "primary" : "secondary";
    shell.footer.append(footerButton(c.label, look, () => { chosen = c.value; shell.dialog.close(); }));
  }
  // Not Promise.withResolvers: older system webviews lack it (folders.ts askFolderName).
  return new Promise<T | null>(resolve => {
    const dismiss = () => shell.dialog.close();
    o.signal?.addEventListener("abort", dismiss, { once: true });
    shell.dialog.addEventListener("close", () => { o.signal?.removeEventListener("abort", dismiss); shell.dialog.remove(); resolve(chosen); }, { once: true });
    shell.show({ initial: cancel, trigger: o.trigger });
  });
}

/** askAlert with one action: true when it was chosen. */
export async function confirmAlert(title: string, message: string, action: string, o: { cancel?: string; trigger?: HTMLElement | null; signal?: AbortSignal } = {}): Promise<boolean> {
  return await askAlert({ title, message, cancel: o.cancel, choices: [{ label: action, value: true }], trigger: o.trigger, signal: o.signal }) === true;
}

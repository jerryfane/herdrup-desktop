import { Desk, events, type AgentTarget, type BoardUpdate, type TerminalPane } from "./mygo";
import { terminalChanged, selectInteraction } from "./interaction";
import "./terminals.css";
import { errorText } from "./errors";
import { deskOffers, ownerWrites } from "./shellModel";
import { dialogShell, footerButton } from "./overlay";
import { formField } from "./formField";
import { confirmCopy, escapeStep } from "./terminalManageModel";
import { TerminalListCache, type TerminalCacheChange, type TerminalCacheSnapshot } from "./terminalListModel";

type Scope = Pick<BoardUpdate, "machineID" | "session">;
type SymbolRenderer = (name: string, size: number, weight: string) => Promise<HTMLElement>;
const session = (value: string) => value === "default" ? "" : value;
const cache = new TerminalListCache((machineID, ses) => Desk.terminals(machineID, ses));

export function terminalsSupported(scope: Scope | null | undefined): boolean {
  return deskOffers("terminals") && cache.isSupported(scope);
}

/** Empty-roster entry point for creating a plain shell terminal when the machine has
 *  neither agents nor terminals yet. Hidden when creation or pane.list is unsupported. */
export function emptyRosterNewTerminal(scope: Scope, onCreate: () => void): HTMLElement | null {
  if (!deskOffers("openCreation", "createTerminal") || !terminalsSupported(scope)) return null;
  const wrap = el("div", "empty-line-actions");
  const btn = el("button", "empty-line-action", "New terminal");
  btn.type = "button";
  btn.dataset.testid = "empty-roster-new-terminal";
  btn.onclick = onCreate;
  wrap.append(btn);
  return wrap;
}

export function refreshTerminals(scope: Scope, opts?: { force?: boolean }): Promise<TerminalCacheSnapshot | undefined> {
  if (!deskOffers("terminals")) return Promise.resolve(undefined);
  return cache.refresh(scope, opts);
}

export function onTerminalsChanged(listener: (change: TerminalCacheChange) => void): () => void {
  return cache.onChange(listener);
}

export function resetTerminalsCache(): void {
  cache.clear();
}

let active: { scope: Scope; writes: boolean; close(): void } | null = null;
events.boardChanged.on(board => { if (active && (active.scope.machineID !== board.machineID || session(active.scope.session) !== session(board.session))) active.close(); });
// Renaming and closing write on the machine: a web owner's link may only under a terminal-scope
// grant (shellModel.ts ownerWrites). A sheet built for other writes than the connection now has
// closes, its confirmation too.
let writes = ownerWrites({}), machine = "";
events.stateChanged.on(state => {
  writes = ownerWrites(state); machine = state.machine;
  if (state.phase !== "connected") cache.clear();
  if (active && (state.phase !== "connected" || active.writes !== writes)) active.close();
});
// The machine Manage terminal names: the boot state's (main.ts reads it with Desk.state()), then each change.
void Desk.state().then(state => { machine ||= state.machine; }).catch(() => {});
function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = "") { const node = document.createElement(tag); node.className = cls; node.textContent = text; return node; }
function button(text: string, action: () => void) { const node = el("button", "", text); node.type = "button"; node.onclick = action; return node; }

/** The plain shell terminals' rows for the roster (main.ts renderRows), read from the per-scope
 *  cache so redraws never wait on a machine round trip: `redraw` draws the roster again,
 *  `focusPane` has it give the focus to a pane's row once drawn (rosterFocus.ts). */
export async function terminalRows(scope: Scope, query: string, symbol: SymbolRenderer, redraw: () => Promise<void>, focusPane: (paneID: string, trigger: HTMLElement) => void): Promise<HTMLElement | null> {
  // The browser lists terminals once its terminals group is registered (shellModel.ts).
  if (!deskOffers("terminals")) return null;
  const entry = cache.peek(scope);
  if (!entry) {
    void refreshTerminals(scope);
    return null;
  }
  if (entry.error !== null) throw entry.error;
  if (!entry.supported) return null;
  const needle = query.trim().toLocaleLowerCase();
  const entries = entry.panes.filter(item => !needle || item.label.toLocaleLowerCase().includes(needle));
  if (!entries.length) return null;
  const section = el("section", "saved-terminals"), heading = el("h2", "saved-terminals-heading", "Terminals");
  section.append(heading);
  for (const entry of entries) {
    const target = { machineID: scope.machineID, session: session(scope.session), paneID: entry.paneID };
    const row = el("div", "row saved-terminal-row"); row.dataset.id = entry.paneID; row.tabIndex = 0;
    row.setAttribute("role", "button"); row.setAttribute("aria-label", entry.label);
    const icon = el("span", "saved-terminal-icon"); icon.setAttribute("aria-hidden", "true"); icon.append(await symbol("terminal", 17, "semibold"));
    const label = el("span", "saved-terminal-label t-card-title", entry.label);
    const text = el("span", "saved-terminal-text"); text.append(label, el("span", "saved-terminal-kind t-card-subtitle", "shell"));
    const manage = () => { if (writes) manageTerminal(target, entry, row, redraw, focusPane); };
    const open = writes ? () => { void selectInteraction(target, undefined, true).then(() => { document.getElementById("select")!.hidden = true; }).catch(error => { label.textContent = `${entry.label}: ${errorText(error)}`; }); } : undefined;
    row.onclick = open ?? null;
    row.onkeydown = event => {
      if (event.target !== row) return;
      if (open && (event.key === "Enter" || event.key === " ")) { event.preventDefault(); open(); }
      if (writes && (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10"))) { event.preventDefault(); manage(); }
    };
    if (writes) {
      row.oncontextmenu = event => { event.preventDefault(); manage(); };
      const options = button("…", manage); options.setAttribute("aria-label", `${entry.label} options`);
      options.onclick = event => { event.stopPropagation(); manage(); };
      row.append(icon, text, options);
    } else {
      row.append(icon, text);
    }
    section.append(row);
  }
  return section;
}

/** Manage terminal, a dialog (overlay.ts) as Rename agent: the Name field, quiet "Close
 *  terminal…" at the footer's start, the one violet Save at its end. Close turns the same box
 *  into a confirm (Cancel, then the violet action); Esc goes back. */
function manageTerminal(target: AgentTarget, terminal: TerminalPane, row: HTMLElement, redraw: () => Promise<void>, focusPane: (paneID: string, trigger: HTMLElement) => void) {
  active?.close();
  let disposed = false, busy = false, changed = false, step: "form" | "confirm" = "form";
  const where = machine || "this machine";
  const shell = dialogShell({ kind: "dialog", title: "Manage terminal", description: `A shell on ${where}.`, form: true, cls: "terminal-manage-dialog" });
  const { dialog } = shell, form = shell.form!;
  const x = dialog.querySelector<HTMLButtonElement>(".dialog-close")!;
  const input = el("input"); input.id = "terminal-manage-name"; input.value = terminal.label;
  input.autocomplete = "off"; input.spellcheck = false; input.setAttribute("autocapitalize", "off");
  const field = formField("Name", input, "Shown in the Agents list.");
  shell.add(field.root);
  const closeAsk = footerButton("Close terminal…", "ghost", () => ask());
  closeAsk.classList.add("terminal-manage-start");
  const save = el("button", "button-filled", "Save"); save.type = "submit";
  shell.footer.append(closeAsk, save);

  // The confirm, in the same box: the alert layout (no X), Cancel first and focused.
  const confirm = el("div", "terminal-manage-confirm"); confirm.hidden = true;
  const cTitle = el("h2", "dialog-title"), cText = el("p", "dialog-desc"), cFoot = el("div", "dialog-footer");
  cTitle.id = "terminal-manage-confirm-title"; cText.id = "terminal-manage-confirm-desc";
  const status = el("p", "form-field-error"); status.hidden = true; status.setAttribute("role", "alert");
  const cancel = footerButton("Cancel", "secondary", () => back());
  const go = footerButton("", "primary");
  cFoot.append(cancel, go); confirm.append(cTitle, cText, status, cFoot); shell.panel.append(confirm);
  const labelled = (title: HTMLElement, desc: HTMLElement | null) => {
    dialog.setAttribute("aria-labelledby", title.id);
    if (desc) dialog.setAttribute("aria-describedby", desc.id); else dialog.removeAttribute("aria-describedby");
  };
  function ask() {
    const copy = confirmCopy(terminal.label, where);
    cTitle.textContent = copy.title; cText.textContent = copy.message; go.textContent = copy.go;
    go.onclick = () => { void perform(() => Desk.closeTerminal(target), null, error => { status.textContent = errorText(error); status.hidden = false; cancel.focus(); }); };
    step = "confirm"; status.hidden = true; form.hidden = true; x.hidden = true; confirm.hidden = false;
    dialog.setAttribute("role", "alertdialog"); labelled(cTitle, cText);
    cancel.focus();
  }
  function back() {
    step = "form"; confirm.hidden = true; form.hidden = false; x.hidden = false;
    dialog.removeAttribute("role"); labelled(shell.title, shell.description);
    closeAsk.focus();
  }
  const working = (on: boolean) => {
    busy = on; input.disabled = on;
    dialog.querySelectorAll("button").forEach(node => { node.disabled = on; });
  };
  // A refused change gives the controls back before it is reported, so the report can put the
  // focus in them (a disabled control can't take it): Name for a rename, Cancel for a confirm.
  async function perform(work: () => Promise<void>, nextLabel: string | null, report: (error: unknown) => void) {
    if (busy || disposed) return;
    working(true);
    try {
      await work(); if (disposed) return;
      changed = true; terminalChanged(target, nextLabel);
      await refreshTerminals(target, { force: true });
      await redraw(); if (!disposed) dialog.close();
    } catch (error) { if (!disposed) { working(false); report(error); } }
  }
  form.addEventListener("submit", event => {
    event.preventDefault();
    const name = input.value.trim();
    if (!name) { field.invalid("Enter a terminal name."); input.focus(); return; }
    field.invalid(null);
    void perform(() => Desk.renameTerminal(target, name), name, error => { field.invalid(errorText(error)); input.focus(); });
  });
  input.addEventListener("input", () => field.invalid(null));
  const owner = { scope: target, writes, close: () => dialog.close() }; active = owner;
  dialog.addEventListener("cancel", event => {
    const next = escapeStep(step, busy);
    if (next === "close") return;
    event.preventDefault(); if (next === "back") back();
  });
  dialog.addEventListener("close", () => {
    disposed = true; if (active === owner) active = null; dialog.remove();
    // A change redraws the roster, which replaces the row this opened from, maybe after the
    // dialog closed (a newer redraw won); the shell gives the focus back to the row only while
    // it is still there. Past a change, or with the row gone, the roster gives it back by pane
    // ID, its fallback included, unless the user moved it first (rosterFocus.ts).
    if (changed || !row.isConnected) focusPane(target.paneID, row);
  }, { once: true });
  // The scrim closes the form, never the confirm (an alert dialog asks for an explicit choice)
  // nor a change on its way, which finishes in the dialog.
  shell.show({ initial: input, trigger: row, dismissible: () => step === "form" && !busy });
  input.select();
}

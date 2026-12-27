import { Desk, events, type BoardUpdate } from "./mygo";
import { selectInteraction } from "./interaction";
import "./create.css";
import { harnessTile } from "./agentActionsModel";
import {
  accountLabel, childFolder, folderProblem, initialAccount, initialKind, isStartShortcut, kindAccounts, kindName, lastAccount, lastKind,
  offeredKinds, parentFolder, rememberStart, startShortcutLabel, type AccountInfo, type KindInfo,
} from "./createModel";
import { errorText } from "./errors";
import { roveKey, tokenPx } from "./menu";
import { motionMode, motionSeconds, SPEC } from "./motion";
import { showToast } from "./notices";
import { dialogShell } from "./overlay";
import { setBusy, spinner } from "./spinner";

/** The board a creation belongs to, and the connected machine's name the New agent dialog shows. */
type Scope = Pick<BoardUpdate, "machineID" | "session"> & { machine?: string };
let active: { scope: Scope; close(): void } | null = null;
const session = (value: string) => value === "default" ? "" : value;
/** The page's storage, fetched inside createModel's guards: a page denied it throws here. */
const storage = () => localStorage;
events.boardChanged.on(board => {
  if (active && (board.machineID !== active.scope.machineID || session(board.session) !== session(active.scope.session))) active.close();
});
events.stateChanged.on(state => { if (state.phase !== "connected") active?.close(); });

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = "") {
  const node = document.createElement(tag); node.className = cls; node.textContent = text; return node;
}
function button(text: string, action: () => void) {
  const node = el("button", "", text); node.type = "button"; node.onclick = action; return node;
}

// The composer's glyphs, stroked like overlay.ts CLOSE_GLYPH (create.css .new-agent-glyph).
const ICONS = {
  folder: '<path d="M3 7.5A2.5 2.5 0 0 1 5.5 5H9l2 2h7.5A2.5 2.5 0 0 1 21 9.5v7a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 16.5z"/>',
  machine: '<rect x="3" y="4" width="18" height="7" rx="2"/><rect x="3" y="13" width="18" height="7" rx="2"/><path d="M7 7.5h.01M7 16.5h.01"/>',
  right: '<path d="m9 6 6 6-6 6"/>',
  down: '<path d="m6 9 6 6 6-6"/>',
  up: '<path d="M12 19V5M5 12l7-7 7 7"/>',
  person: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',
};
function icon(name: keyof typeof ICONS): SVGSVGElement {
  const wrap = document.createElement("span");
  wrap.innerHTML = `<svg class="new-agent-glyph" viewBox="0 0 24 24" aria-hidden="true">${ICONS[name]}</svg>`;
  return wrap.firstElementChild as SVGSVGElement;
}
/** The harness's identity tile, as the agent sheet draws it (agentActions.ts harnessBadge). */
function kindTile(kind: string): HTMLSpanElement {
  const { tint, glyph } = harnessTile(kind);
  const tile = el("span", `new-agent-kind tint-${tint}`, glyph); tile.setAttribute("aria-hidden", "true");
  return tile;
}
let popSerial = 0;

/** Where a chip's list goes, in the panel's scrolled coordinates: below the chip (gap away) when
 *  it fits there or there is at least as much room below as above, else above it; its height
 *  capped to that room, in which it scrolls. view: the panel's visible span; height: the list's
 *  natural height. */
export function fitPop(o: { anchorTop: number; anchorBottom: number; viewTop: number; viewBottom: number; gap: number; height: number }): { top: number; maxHeight: number } {
  const below = Math.max(0, o.viewBottom - o.anchorBottom - 2 * o.gap), above = Math.max(0, o.anchorTop - o.viewTop - 2 * o.gap);
  if (o.height <= below || below >= above) return { top: o.anchorBottom + o.gap, maxHeight: below };
  return { top: o.anchorTop - o.gap - Math.min(o.height, above), maxHeight: above };
}

/** The host's account list: still coming, listed, or failed (Start then waits for a retry or an
 *  explicit pick of the default account, kept here). The message only shows; a failure without
 *  one is still a failure. */
type AccountList =
  | { state: "loading" }
  | { state: "ok"; accounts: AccountInfo[] }
  | { state: "failed"; message: string; defaultPicked: boolean };
/** An account to tell apart by its ID: its label collides with another option's, the harness
 *  default's included (accountLabel then names it "label (id)"), or with another's generated name. */
function idShown(own: readonly AccountInfo[], id: string): boolean {
  if (id === "") return false;
  const plain = own.find(a => a.id === id)?.label || id;
  if (accountLabel(own, id) !== plain) return true;
  return [accountLabel(own, ""), ...own.filter(a => a.id !== id).map(a => accountLabel(own, a.id))]
    .some(name => name.toLowerCase() === plain.toLowerCase());
}
/** An account's face: its label, and its ID as separate wrapping metadata when the label collides. */
function accountFace(own: readonly AccountInfo[], id: string, cls: string): { kids: HTMLElement[]; label: string } {
  if (!idShown(own, id)) {
    const label = accountLabel(own, id);
    return { kids: [el("span", cls, label)], label };
  }
  const plain = own.find(a => a.id === id)?.label || id;
  const face = el("span", "new-agent-account");
  face.append(el("span", cls, plain), el("span", "new-agent-account-id new-agent-mono", id));
  return { kids: [face], label: `${plain}, ID ${id}` };
}

/** New agent, a composer like the chat's: where it starts (machine and folder) above, the agent,
 *  its account and the task in one box, Start at its foot. The folder, agent and account are
 *  chips that open lists inside the dialog (a modal dialog's page is inert, so menu.ts's menus
 *  in the page can't serve it). */
export async function showNewAgent(scope: Scope) {
  active?.close();
  const token = crypto.randomUUID();
  const machine = scope.machine?.trim() ?? "";
  const mac = navigator.platform.startsWith("Mac");
  const life = new AbortController();
  let disposed = false, busy = false, ready = false, failed = false, attempted = false, directoryGeneration = 0;
  let offered: string[] = [], kind = "", account = "", folder = "", problem = "";
  let accountList: AccountList = { state: "loading" };
  const accounts = () => accountList.state === "ok" ? accountList.accounts : [];
  const shell = dialogShell({ kind: "dialog", title: "New agent", cls: "new-agent-dialog" });
  const modal = shell.dialog;
  const closeX = modal.querySelector<HTMLButtonElement>(".dialog-close")!;
  const chip = (cls = "") => {
    const node = el("button", `button-plain button-compact new-agent-chip ${cls}`.trim()); node.type = "button";
    node.setAttribute("aria-haspopup", "menu"); node.setAttribute("aria-expanded", "false");
    return node;
  };
  const context = el("div", "new-agent-context");
  if (machine) {
    const where = el("p", "new-agent-machine"); where.append(icon("machine"), el("span", "new-agent-mono", machine));
    context.append(where, el("span", "new-agent-sep", "/"));
  }
  const folderChip = chip(); folderChip.setAttribute("aria-haspopup", "dialog");
  context.append(folderChip);
  const agentChip = chip(), accountChip = chip();
  const chips = el("div", "new-agent-chips"); chips.append(agentChip, accountChip);
  // Optional: the agent's name and its pane's label (desk_create.go CreateAgent); empty names it after the folder.
  const nameField = el("input", "new-agent-name"); nameField.type = "text"; nameField.placeholder = "Name (optional)";
  nameField.setAttribute("aria-label", "Agent name"); nameField.autocomplete = "off"; nameField.spellcheck = false;
  const task = el("textarea"); task.rows = 5; task.placeholder = "What should the agent do?"; task.setAttribute("aria-label", "Task");
  const start = el("button", "button-filled"); start.type = "button";
  const startLabel = el("span", "", "Start agent"); start.append(startLabel);
  const foot = el("div", "new-agent-composer-foot"); foot.append(el("span", "new-agent-keys", startShortcutLabel(mac)), start);
  const composer = el("div", "new-agent-composer"); composer.append(chips, nameField, task, foot);
  const note = el("p"); note.setAttribute("role", "status");
  shell.add(context, composer, note);
  shell.footer.remove();

  /** The chips' faces: the folder (or the machine's current one), the agent, its account. */
  function renderChips() {
    folderChip.replaceChildren(icon("folder"), el("span", folder ? "new-agent-mono" : "new-agent-dim", folder || "Current folder"), icon("down"));
    folderChip.setAttribute("aria-label", `Folder: ${folder || "current folder"}`);
    if (ready && kind) agentChip.replaceChildren(kindTile(kind), el("span", "", kindName(kind)), icon("down"));
    else if (!ready && !failed) agentChip.replaceChildren(spinner(), el("span", "", "Loading…"), icon("down"));
    else agentChip.replaceChildren(el("span", "", ready ? "No agent installed" : "Agent"), icon("down"));
    agentChip.setAttribute("aria-label", `Agent: ${kind ? kindName(kind) : ready ? "none installed" : "loading"}`);
    const own = kindAccounts(accounts(), kind);
    accountChip.hidden = !ready || (own.length === 0 && accountList.state === "ok");
    if (accountList.state === "loading") {
      accountChip.replaceChildren(spinner(), el("span", "", "Loading accounts…"), icon("down"));
      accountChip.setAttribute("aria-label", "Account: loading");
    } else if (unlistedAccounts()) {
      const dot = el("span", "error-dot"); dot.setAttribute("aria-hidden", "true");
      accountChip.replaceChildren(dot, el("span", "", "Accounts unavailable"), icon("down"));
      accountChip.setAttribute("aria-label", "Account: the list failed. Retry, or choose the default account");
    } else {
      const face = accountFace(own, account, account ? "new-agent-mono" : "");
      accountChip.replaceChildren(icon("person"), ...face.kids, icon("down"));
      accountChip.setAttribute("aria-label", `Account: ${face.label}`);
    }
  }
  /** The account list failed and the default wasn't picked since: Start waits. */
  function unlistedAccounts() {
    return accountList.state === "failed" && !accountList.defaultPicked;
  }
  function renderNote() {
    const alert = problem !== "" || (!busy && ready && unlistedAccounts());
    note.className = alert ? "form-field-error" : "new-agent-note";
    // An error is announced at once; the progress and hints politely.
    note.setAttribute("role", alert ? "alert" : "status");
    if (problem) note.textContent = problem;
    else if (busy) note.replaceChildren("Starting ", kindName(kind), ...(folder ? [" in ", el("span", "new-agent-mono", folder)] : [" in the current folder"]), "…");
    else if (!ready) note.textContent = `Connecting to ${machine || "the machine"}…`;
    else if (!offered.length) note.textContent = `No agent is installed on ${machine || "this machine"}. Install one there, then open New agent again.`;
    else if (accountList.state === "loading") note.textContent = "Listing the accounts…";
    else if (accountList.state === "failed" && unlistedAccounts()) note.textContent = `Couldn't list the accounts on ${machine || "this machine"}: ${accountList.message || "no reason given"}. Retry from the account menu, or choose the default account there.`;
    else if (!task.value.trim()) note.textContent = "";
    else note.textContent = "Opens in the chat. You send it.";
    note.hidden = note.childNodes.length === 0 || (note.childNodes.length === 1 && note.textContent === "");
  }
  function update() {
    folderChip.disabled = busy || !ready;
    agentChip.disabled = busy || !ready || !offered.length;
    accountChip.disabled = busy; nameField.disabled = busy; task.disabled = busy; closeX.disabled = busy;
    composer.classList.toggle("busy", busy);
    // A busy Start keeps the focus (setBusy); it is disabled only while it can't start.
    start.disabled = !busy && (!ready || attempted || !kind || !task.value.trim() || accountList.state === "loading" || unlistedAccounts());
    startLabel.textContent = busy ? "Starting…" : "Start agent";
    setBusy(start, busy);
    renderNote();
  }

  // ---- The chips' lists: inside the dialog, under their chip ----
  let pop: { menu: HTMLElement; anchor: HTMLButtonElement } | null = null;
  let typing = { typed: "", typedAt: 0 };
  let escaped = false;
  const listItems = (menu: HTMLElement) => [...menu.querySelectorAll<HTMLButtonElement>(".ui-menu-item:not(:disabled)")];
  function closePop(refocus: boolean) {
    if (!pop) return;
    const { menu, anchor } = pop; pop = null; directoryGeneration++;
    anchor.setAttribute("aria-expanded", "false"); anchor.removeAttribute("aria-controls");
    menu.remove();
    if (refocus && !anchor.disabled) anchor.focus();
  }
  function openPop(anchor: HTMLButtonElement, menu: HTMLElement, role: "menu" | "dialog", initial: HTMLElement | null) {
    closePop(false);
    menu.classList.add("ui-menu", "new-agent-pop"); menu.setAttribute("role", role); menu.tabIndex = -1;
    menu.id = `new-agent-pop-${++popSerial}`;
    shell.panel.append(menu); pop = { menu, anchor }; typing = { typed: "", typedAt: 0 };
    anchor.setAttribute("aria-expanded", "true"); anchor.setAttribute("aria-controls", menu.id);
    placePop();
    (initial ?? menu).focus({ preventScroll: true });
  }
  /** The open list in the panel's padding box: the panel (overlay.ts dialogPanel) is its
   *  containing block and its scroller. Layout offsets, not client rects: the panel's open
   *  animation scales it, and the list with it. Below its chip, or above when there is more room
   *  there (fitPop), its height capped to the panel's visible room, its chosen item in view. Its
   *  width stays inside the panel's content edges: create.css caps it. Run on open, on resize and
   *  when the folder list's listing lands. */
  function placePop() {
    if (!pop) return;
    const { menu, anchor } = pop, panel = shell.panel;
    const gap = tokenPx("--space-stack-small", 6), inset = parseFloat(getComputedStyle(panel).paddingLeft) || gap;
    menu.style.maxHeight = "";
    const fit = fitPop({
      anchorTop: anchor.offsetTop, anchorBottom: anchor.offsetTop + anchor.offsetHeight,
      viewTop: panel.scrollTop, viewBottom: panel.scrollTop + panel.clientHeight, gap, height: menu.offsetHeight,
    });
    menu.style.top = `${fit.top}px`;
    menu.style.maxHeight = `${fit.maxHeight}px`;
    const left = Math.min(anchor.offsetLeft, panel.clientWidth - inset - menu.offsetWidth);
    menu.style.left = `${Math.max(inset, left)}px`;
    const chosen = menu.querySelector<HTMLElement>(".ui-menu-item[aria-checked=true]");
    if (chosen) menu.scrollTop = Math.max(0, chosen.offsetTop + chosen.offsetHeight - menu.clientHeight);
  }
  function menuItem(kids: (Node | string)[], label: string, checked: boolean | null, choose: (event: MouseEvent) => void, tag = "") {
    const item = el("button", "ui-menu-item"); item.type = "button"; item.tabIndex = -1; item.dataset.label = label;
    item.setAttribute("role", checked === null ? "menuitem" : "menuitemradio");
    item.append(...kids);
    if (tag) item.append(el("span", "new-agent-tag", tag));
    if (checked !== null) {
      item.setAttribute("aria-checked", String(checked));
      const check = el("span", "ui-menu-check", checked ? "✓" : ""); check.setAttribute("aria-hidden", "true");
      item.append(check);
    }
    item.onclick = choose;
    return item;
  }
  /** From the keyboard a list opens on its chosen item (or its first); from the pointer on itself. */
  const firstChoice = (menu: HTMLElement, keyboard: boolean) =>
    keyboard ? menu.querySelector<HTMLButtonElement>(".ui-menu-item[aria-checked=true]") ?? listItems(menu)[0] ?? null : null;
  /** Another kind opens on the account it last started under on this machine; reconfirming the
   *  kind keeps the account chosen. */
  function chooseKind(next: string) {
    if (next === kind) return;
    kind = next;
    if (accountList.state === "failed") accountList = { ...accountList, defaultPicked: false };
    account = initialAccount(kindAccounts(accounts(), kind), lastAccount(storage, scope.machineID, kind));
    renderChips(); update();
  }
  /** The host's accounts, or why it couldn't list them. */
  const listAccounts = (): Promise<AccountList> => Desk.creationAccounts(token)
    .then((text): AccountList => ({ state: "ok", accounts: (JSON.parse(text) as { accounts?: AccountInfo[] }).accounts ?? [] }))
    .catch((reason: unknown): AccountList => ({ state: "failed", message: errorText(reason), defaultPicked: false }));
  /** A listing replaces the accounts: the kind opens on its last account on this machine again. */
  function takeAccounts(listed: AccountList) {
    accountList = listed;
    account = initialAccount(kindAccounts(accounts(), kind), lastAccount(storage, scope.machineID, kind));
  }
  async function retryAccounts() {
    accountList = { state: "loading" }; renderChips(); update();
    const listed = await listAccounts();
    if (disposed) return;
    // The chip goes when the list comes back empty: the focus it held moves to the task.
    const held = document.activeElement === accountChip;
    takeAccounts(listed); renderChips(); update();
    if (held && accountChip.hidden) task.focus();
  }
  function agentMenu(keyboard: boolean) {
    const menu = el("div"); menu.setAttribute("aria-label", "Agent");
    for (const k of offered) {
      menu.append(menuItem([kindTile(k), el("span", "ui-menu-text", kindName(k))], kindName(k), k === kind, () => { chooseKind(k); closePop(true); }));
    }
    openPop(agentChip, menu, "menu", firstChoice(menu, keyboard));
  }
  function accountMenu(keyboard: boolean) {
    if (accountList.state === "loading") return;
    const menu = el("div"); menu.setAttribute("aria-label", "Account");
    const pick = (id: string) => () => {
      account = id;
      if (accountList.state === "failed") accountList = { ...accountList, defaultPicked: true };
      renderChips(); update(); closePop(true);
    };
    if (accountList.state === "failed") {
      const why = el("p", "new-agent-pop-note", `Couldn't list the accounts: ${accountList.message || "no reason given"}`);
      why.id = `new-agent-why-${++popSerial}`; menu.setAttribute("aria-describedby", why.id);
      menu.append(why, menuItem([el("span", "ui-menu-text", "Retry")], "Retry", null, () => { closePop(true); void retryAccounts(); }), el("hr"));
    }
    const own = kindAccounts(accounts(), kind), fallback = accountLabel(own, "");
    menu.append(menuItem([el("span", "ui-menu-text", fallback)], fallback, account === "" && !unlistedAccounts(), pick("")));
    for (const a of own) {
      const face = accountFace(own, a.id, "ui-menu-text new-agent-mono");
      const item = menuItem(face.kids, accountLabel(own, a.id), account === a.id, pick(a.id), a.active === false ? "Exhausted" : "");
      if (idShown(own, a.id)) item.setAttribute("aria-label", face.label);
      menu.append(item);
    }
    openPop(accountChip, menu, "menu", firstChoice(menu, keyboard));
  }
  /** The folder list: Up, the path (typed and Enter lists it), Use; then the subfolders. */
  function folderMenu(keyboard: boolean) {
    const menu = el("div"); menu.setAttribute("aria-label", "Folder");
    const up = el("button", "icon-button"); up.type = "button"; up.setAttribute("aria-label", "Up one folder"); up.append(icon("up"));
    const path = el("input", "new-agent-path"); path.type = "text"; path.spellcheck = false; path.autocomplete = "off";
    path.placeholder = "Absolute path"; path.setAttribute("aria-label", "Folder path");
    const use = el("button", "button-text button-compact", "Use"); use.type = "button";
    const head = el("div", "new-agent-pop-head"); head.append(up, path, use);
    const body = el("div", "new-agent-menu-scroll");
    menu.append(head, el("hr"), body);
    // edited: the path was typed since the last listing began, so its reply doesn't replace it.
    let listed = "", edited = false;
    // Use is named for the folder it commits: the path as it reads now.
    const nameUse = () => {
      const wanted = path.value.trim();
      use.setAttribute("aria-label", wanted ? `Use ${wanted}` : "Use the current folder");
    };
    const say = (cls: string, text: string) => {
      const line = el("p", cls, text); line.setAttribute("role", cls === "form-field-error" ? "alert" : "status");
      body.replaceChildren(line);
    };
    async function browse(target: string, dir: "down" | "up" | "none", focusFirst: boolean) {
      const at = ++directoryGeneration;
      listed = ""; path.value = target; edited = false; nameUse(); up.disabled = true;
      // The focused subfolder goes: the list keeps the focus.
      if (body.contains(document.activeElement)) menu.focus({ preventScroll: true });
      // Where the request leaves the focus (the list, or the control that asked): the reply moves
      // it into the new list only if it is still there.
      const holder = document.activeElement;
      say("new-agent-pop-note", "Loading folders…");
      try {
        const listing = JSON.parse(await Desk.creationDirectory(token, target)) as { path: string; entries: { name: string; is_dir: boolean }[] };
        if (disposed || at !== directoryGeneration) return;
        listed = listing.path; up.disabled = listing.path === "/";
        if (!edited) { path.value = listing.path; nameUse(); }
        body.replaceChildren(...listing.entries.filter(entry => entry.is_dir).map(entry =>
          menuItem([icon("folder"), el("span", "ui-menu-text new-agent-mono", entry.name), icon("right")], entry.name, null,
            event => { void browse(childFolder(listing.path, entry.name), "down", event.detail === 0); })));
        if (!body.childElementCount) say("new-agent-pop-note", "No subfolders.");
        placePop(); animateSlide(body, dir);
        if (focusFirst && document.activeElement === holder) (listItems(body)[0] ?? path).focus({ preventScroll: true });
      } catch (reason) {
        if (disposed || at !== directoryGeneration) return;
        up.disabled = !target.startsWith("/") || target === "/";
        say("form-field-error", errorText(reason));
      }
    }
    up.onclick = event => { void browse(parentFolder(listed || path.value.trim()), "up", event.detail === 0); };
    path.addEventListener("input", () => { edited = true; nameUse(); });
    path.addEventListener("keydown", event => {
      if (event.key !== "Enter" || event.isComposing) return;
      event.preventDefault();
      const wanted = path.value.trim(), why = folderProblem(wanted);
      if (why) say("form-field-error", why); else void browse(wanted, "none", false);
    });
    use.onclick = () => {
      const wanted = path.value.trim(), why = folderProblem(wanted);
      if (why) { say("form-field-error", why); return; }
      folder = wanted; closePop(true); renderChips(); update();
    };
    openPop(folderChip, menu, "dialog", keyboard ? path : null);
    void browse(folder, "none", false);
  }
  for (const [anchor, open] of [[folderChip, folderMenu], [agentChip, agentMenu], [accountChip, accountMenu]] as const) {
    anchor.addEventListener("click", event => { if (pop?.anchor === anchor) closePop(true); else open(event.detail === 0); });
    anchor.addEventListener("keydown", event => {
      if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
      event.preventDefault(); if (pop?.anchor !== anchor) open(true);
    });
  }
  // Registered before the shell shows, so they run before openModal's own (Tab trap, scrim).
  modal.addEventListener("keydown", event => {
    if (!pop || !(event.target instanceof HTMLElement) || !pop.menu.contains(event.target)) return;
    const { menu } = pop, target = event.target;
    if (event.key === "Escape") {
      // Closes the list only: the dialog's cancel that follows is swallowed.
      event.preventDefault(); event.stopImmediatePropagation();
      escaped = true; setTimeout(() => { escaped = false; });
      closePop(true); return;
    }
    if (event.key === "Tab") {
      event.stopImmediatePropagation();
      const stops = [...menu.querySelectorAll<HTMLElement>("button:not(:disabled), input")].filter(node => node.tabIndex >= 0);
      const at = stops.indexOf(target), next = at + (event.shiftKey ? -1 : 1);
      if (at < 0 || next < 0 || next >= stops.length) { event.preventDefault(); closePop(true); }
      return;
    }
    if (target instanceof HTMLInputElement) {
      const first = listItems(menu)[0];
      if (event.key === "ArrowDown" && first) { event.preventDefault(); first.focus(); }
      return;
    }
    const items = listItems(menu), current = items.find(item => item === target) ?? null;
    const next = roveKey(items, current, event, typing);
    if (next) { event.preventDefault(); next.focus(); next.scrollIntoView({ block: "nearest" }); }
  });
  // The highlight follows the focus, and the pointer moves the focus (menu.ts's model).
  modal.addEventListener("focusin", event => {
    if (event.target instanceof HTMLElement && event.target.classList.contains("ui-menu-item")) event.target.setAttribute("data-highlighted", "");
  });
  modal.addEventListener("focusout", event => {
    if (event.target instanceof HTMLElement && event.target.classList.contains("ui-menu-item")) event.target.removeAttribute("data-highlighted");
    const to = event.relatedTarget;
    if (pop && to instanceof Node && !pop.menu.contains(to) && to !== pop.anchor) closePop(false);
  });
  modal.addEventListener("pointermove", event => {
    const item = event.target instanceof Element ? event.target.closest<HTMLButtonElement>(".new-agent-pop .ui-menu-item:not(:disabled)") : null;
    if (item && document.activeElement !== item) item.focus({ preventScroll: true });
  });
  modal.addEventListener("pointerout", event => {
    const item = event.target instanceof Element ? event.target.closest(".new-agent-pop .ui-menu-item") : null;
    if (pop && item && !(event.relatedTarget instanceof Node && item.contains(event.relatedTarget)) && document.activeElement === item) pop.menu.focus({ preventScroll: true });
  });
  modal.addEventListener("pointerdown", event => {
    // A press on the scrim doesn't close the dialog while the agent starts.
    if (busy && event.target === modal) { event.stopImmediatePropagation(); return; }
    if (pop && event.target instanceof Node && !pop.menu.contains(event.target) && !pop.anchor.contains(event.target)) closePop(false);
  });
  modal.addEventListener("click", event => { if (busy && event.target === modal) event.stopImmediatePropagation(); });
  addEventListener("resize", placePop, { signal: life.signal });

  function animateSlide(target: HTMLElement, dir: "down" | "up" | "none") {
    if (dir === "none") return;
    const mode = motionMode();
    if (mode === "still") return;
    if (mode === "reduced") {
      target.animate?.([{ opacity: 0 }, { opacity: 1 }], { duration: SPEC.fade.duration, easing: "ease-out" });
      return;
    }
    const dx = dir === "down" ? 18 : -18;
    target.animate?.(
      [{ opacity: 0, transform: `translateX(${dx}px)` }, { opacity: 1, transform: "none" }],
      { duration: Math.round((motionSeconds("quick") || 0.18) * 1000), easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
    );
  }

  async function submit() {
    if (busy || start.disabled) return;
    closePop(false);
    busy = true; problem = "";
    start.focus(); update();
    try {
      const draft = task.value.trim();
      const result = await Desk.createAgent(token, folder, kind, account, nameField.value);
      if (disposed) return;
      if (result.phase !== "started") { attempted = result.phase === "uncertain"; problem = result.message; return; }
      attempted = true;
      rememberStart(storage, scope.machineID, kind, account);
      await selectInteraction({ machineID: scope.machineID, session: session(scope.session), paneID: result.paneID }, draft);
      if (!disposed) { document.getElementById("select")!.hidden = true; modal.close(); }
      if (result.message) showToast({ title: result.message, tone: "waiting" });
    } catch (reason) { if (!disposed) problem = errorText(reason); }
    finally { if (!disposed) { busy = false; update(); } }
  }
  start.addEventListener("click", () => { void submit(); });
  task.addEventListener("input", update);
  task.addEventListener("keydown", event => { if (isStartShortcut(event, mac)) { event.preventDefault(); void submit(); } });
  nameField.addEventListener("keydown", event => {
    if (isStartShortcut(event, mac)) { event.preventDefault(); void submit(); }
    else if (event.key === "Enter" && !event.isComposing) { event.preventDefault(); task.focus(); }
  });
  modal.addEventListener("cancel", event => { if (busy || escaped) event.preventDefault(); });
  const owner = { scope, close: () => { if (!disposed) modal.close(); } };
  active = owner;
  modal.addEventListener("close", () => {
    disposed = true; directoryGeneration++; life.abort();
    if (active === owner) active = null;
    modal.remove(); void Desk.closeCreation(token).catch(console.error);
  }, { once: true });
  renderChips(); update();
  shell.show({ initial: task });
  try {
    await Desk.openCreation(scope.machineID, scope.session, token);
    if (disposed) { await Desk.closeCreation(token); return; }
    // A host without accounts.list lists none (the bridges), which hides the account chip; a list
    // that fails shows why on the chip, with a retry.
    const [kinds, listed] = await Promise.all([
      Desk.creationKinds(token).then(text => JSON.parse(text) as KindInfo[]),
      listAccounts(),
    ]);
    if (disposed) return;
    offered = offeredKinds(kinds); ready = true;
    kind = initialKind(offered, lastKind(storage));
    takeAccounts(listed); renderChips(); update();
  } catch (reason) { if (!disposed) { failed = true; problem = errorText(reason); renderChips(); update(); } }
}

export async function showNewTerminal(scope: Scope, changed: () => Promise<void>) {
  active?.close();
  const token = crypto.randomUUID();
  let disposed = false, busy = true;
  const modal = el("dialog", "settings-sheet new-terminal-sheet");
  const header = el("header", "settings-sheet-header"), heading = el("h2", "", "New terminal");
  heading.id = "new-terminal-title"; modal.setAttribute("aria-labelledby", heading.id);
  const close = button("Close", () => { if (!busy) modal.close(); }); close.disabled = true;
  const status = el("p", "new-terminal-status", "Opening a shell on this machine…"); status.setAttribute("role", "status");
  header.append(heading, close); modal.append(header, status);
  const owner = { scope, close: () => modal.close() }; active = owner;
  modal.addEventListener("cancel", event => { if (busy) event.preventDefault(); });
  modal.addEventListener("close", () => {
    disposed = true; if (active === owner) active = null;
    modal.remove(); void Desk.closeCreation(token).catch(console.error);
  }, { once: true });
  document.body.append(modal); modal.showModal();
  try {
    await Desk.openCreation(scope.machineID, scope.session, token);
    if (disposed) { await Desk.closeCreation(token); return; }
    const result = await Desk.createTerminal(token, "");
    if (disposed) return;
    if (result.phase !== "started" || !result.terminal) { status.textContent = result.message; return; }
    await changed();
    if (disposed) return;
    await selectInteraction({ machineID: scope.machineID, session: session(scope.session), paneID: result.terminal.paneID }, undefined, true);
    if (!disposed) document.querySelector<HTMLElement>(`.saved-terminal-row[data-id="${CSS.escape(result.terminal.paneID)}"]`)?.scrollIntoView({ block: "nearest" });
    if (!disposed) { document.getElementById("select")!.hidden = true; modal.close(); }
  } catch (error) { if (!disposed) status.textContent = errorText(error); }
  finally { if (!disposed) { busy = false; close.disabled = false; } }
}

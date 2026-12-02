// The page's one menu (Radix DropdownMenu / ContextMenu behaviour, herdrup look): the in-page
// stand-in for the desktop's native popup menus (mygo.NewMenu(...).Popup, desk_groups.go popup)
// and the composer's Saved prompts menu. The choice comes back as the entry itself, as the Go menu
// item's own Click runs: two items with the same label are still two items.
//
// It opens beside what opened it: below a trigger (above when there is no room), at the pointer
// for a right-click or long press, beside the focused element from the keyboard. Focus moves in:
// from the keyboard the first item is highlighted; from the pointer the menu itself takes focus and
// the highlight follows the pointer. Arrows, Home/End and typing a label's first letters move the
// highlight over the items that can be chosen (separators and disabled items are skipped); Enter
// or Space chooses; an item with a submenu opens it to its side (ArrowRight, Enter, or the pointer)
// and ArrowLeft or Esc goes back. Esc, Tab, a press outside or leaving the window closes the menu
// and focus returns to what opened it. The styles are components/menus.css.

export interface MenuEntry {
 label: string;
 disabled?: boolean;
 separator?: boolean;
 /** A tick before the label: a menuitemcheckbox. */
 checked?: boolean;
 /** Opens as a submenu beside its item (when neither side has room, in place of the menu with a
  *  Back item, and only once chosen); choosing in it resolves to the entry chosen there. */
 sub?: readonly MenuEntry[];
}

export interface MenuOptions {
 /** The element the menu belongs to: it opens beside it, is marked open while it shows and gets focus back. */
 trigger?: HTMLElement;
}

export interface MenuHandle<T extends MenuEntry> {
 /** The chosen entry (one of the entries, or of a submenu's), or null when dismissed. */
 readonly chosen: Promise<T | null>;
 /** Whether it still shows. */
 readonly open: boolean;
 /** Redraws it with new entries, keeping it where it is (a submenu open closes). */
 update(entries: readonly T[]): void;
 close(): void;
}

// How the last menu was asked for: a press (pointer at x,y on target), a right-click or long press
// (at x,y) or a key (the focused element).
type Press = { kind: "pointer" | "context" | "key"; x: number; y: number; target: HTMLElement | null };
let press: Press | null = null;
const asElement = (target: EventTarget | null) => (target instanceof HTMLElement ? target : null);
addEventListener("pointerdown", (event) => { press = { kind: "pointer", x: event.clientX, y: event.clientY, target: asElement(event.target) }; }, true);
addEventListener("contextmenu", (event) => { press = { kind: "context", x: event.clientX, y: event.clientY, target: asElement(event.target) }; }, true);
addEventListener("keydown", () => { press = { kind: "key", x: 0, y: 0, target: null }; }, true);

/** Right-click, long press (a synthetic contextmenu), Shift+F10 and the ContextMenu key open
 *  element's menu; open runs it. The element says it has one (aria-haspopup). Unlike a dropdown's
 *  trigger it is not toggled by the menu: its aria-expanded stays as it is and a primary press on
 *  it while the menu shows only dismisses the menu, then goes on to do what the element does. */
export function bindContextMenu(element: HTMLElement, open: () => void) {
 element.setAttribute("aria-haspopup", "menu"); element.setAttribute("data-context-menu", "");
 element.addEventListener("contextmenu", (event) => { event.preventDefault(); open(); });
 element.addEventListener("keydown", (event) => {
  if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
  event.preventDefault(); open();
 });
}

/** A token's length in px (tokens.css); fallback where there is no style (tests). */
export function tokenPx(name: string, fallback: number): number {
 if (typeof getComputedStyle !== "function") return fallback;
 const value = parseFloat(getComputedStyle(document.documentElement).getPropertyValue(name));
 return Number.isFinite(value) ? value : fallback;
}

type Box = { left: number; top: number; right: number; bottom: number };

/** Floating UI's flip + shift: content (position: fixed) below anchor (above it when it doesn't
 *  fit below and does above), its start or end edge on the anchor's, then kept in the window. With
 *  side "right" it opens to the anchor's right (left when it doesn't fit), its top at top. The
 *  content's layout size, not its drawn box: it opens scaled down by its entry animation. */
export function placeFloating(content: HTMLElement, anchor: Box, side: "bottom" | "right", align: "start" | "end", gap: number, top = anchor.top) {
 const box = { width: content.offsetWidth, height: content.offsetHeight }, pad = tokenPx("--space-stack-small", 6);
 let x: number, y: number;
 let originX = align === "end" ? "right" : "left";
 let originY = "top";
 if (side === "bottom") {
  y = anchor.bottom + gap;
  if (y + box.height > innerHeight - pad && anchor.top - gap - box.height >= pad) {
   y = anchor.top - gap - box.height;
   originY = "bottom";
  }
  x = align === "end" ? anchor.right - box.width : anchor.left;
  if (align === "start" && x + box.width > innerWidth - pad) {
   x = anchor.right - box.width;
   originX = "right";
  }
 } else {
  x = anchor.right + gap;
  originX = "left";
  if (x + box.width > innerWidth - pad) {
   x = anchor.left - gap - box.width;
   originX = "right";
  }
  y = top;
 }
 content.style.left = `${Math.max(pad, Math.min(x, innerWidth - box.width - pad))}px`;
 content.style.top = `${Math.max(pad, Math.min(y, innerHeight - box.height - pad))}px`;
 content.style.transformOrigin = `${originY} ${originX}`;
}

/** The list keys every floating list shares (Radix RovingFocusGroup + typeahead): ArrowDown/Up
 *  (round), Home/End and a typed prefix move from current over items; the item to highlight, or
 *  undefined when key isn't one of them. */
export function roveKey<E extends HTMLElement>(items: readonly E[], current: E | null, event: KeyboardEvent, typing: TypeaheadState, loop = true): E | undefined {
 if (items.length === 0) return undefined;
 const at = current ? items.indexOf(current) : -1;
 switch (event.key) {
  case "ArrowDown": return at < 0 ? items[0] : items[loop ? (at + 1) % items.length : Math.min(at + 1, items.length - 1)];
  case "ArrowUp": return at < 0 ? items[items.length - 1] : items[loop ? (at + items.length - 1) % items.length : Math.max(at - 1, 0)];
  case "Home": return items[0];
  case "End": return items[items.length - 1];
 }
 if (event.key.length !== 1 || event.ctrlKey || event.metaKey || event.altKey || event.key === " ") return undefined;
 return typeahead(items, current, event.key, typing);
}

type TypeaheadState = { typed: string; typedAt: number };
/** Typing a label's first letters: within a second they add up; a repeated single letter cycles. */
export function typeahead<E extends HTMLElement>(items: readonly E[], current: E | null, key: string, state: TypeaheadState): E | undefined {
 const now = Date.now();
 state.typed = now - state.typedAt > 1000 ? key : state.typed + key; state.typedAt = now;
 const search = [...state.typed].every((c) => c === state.typed[0]) ? state.typed[0]! : state.typed;
 const at = current ? items.indexOf(current) : -1;
 const order = [...items.slice(at + 1), ...items.slice(0, at + 1)];
 const starts = (item: HTMLElement) => (item.dataset.label ?? item.textContent ?? "").trim().toLowerCase().startsWith(search.toLowerCase());
 // A longer prefix stays on the current item while it still matches.
 if (search.length > 1 && current && starts(current)) return current;
 return order.find(starts);
}

/** Walks up from element to the first that matches. */
export function upTo(element: HTMLElement | null, match: (e: HTMLElement) => boolean): HTMLElement | null {
 for (let e = element; e; e = e.parentElement) if (match(e)) return e;
 return null;
}
const focusable = (e: HTMLElement) => e.tagName.toLowerCase() === "button" || e.tagName.toLowerCase() === "a" || e.getAttribute("role") === "button" || e.tabIndex >= 0;

// One menu at a time; a new one closes the last.
let current: { close(): void } | null = null;
let menuID = 0;

interface Layer {
 element: HTMLElement;
 items: HTMLButtonElement[];
 entries: Map<HTMLButtonElement, MenuEntry>;
 highlighted: HTMLButtonElement | null;
 typing: TypeaheadState;
 /** The item whose submenu this is (null for the menu itself). */
 parent: HTMLButtonElement | null;
 /** The Back item of a submenu that replaces its menu. */
 back?: HTMLButtonElement;
}

/** Shows entries; resolves to the chosen entry (one of entries, not a copy), or null when dismissed. */
export function showMenu<T extends MenuEntry>(entries: readonly T[], options: MenuOptions = {}): Promise<T | null> {
 return openMenu(entries, options).chosen;
}

export function openMenu<T extends MenuEntry>(entries: readonly T[], options: MenuOptions = {}): MenuHandle<T> {
 current?.close();
 const { promise, resolve } = Promise.withResolvers<T | null>();
 const how = press ?? { kind: "key" as const, x: 0, y: 0, target: null };
 const active = asElement(document.activeElement);
 const focused = active && active !== document.body ? active : null;
 // What it belongs to: the trigger given, the control pressed, or the focused element.
 const anchor = options.trigger ?? (how.kind === "key" ? focused : upTo(how.target, focusable));
 const newTyping = (): TypeaheadState => ({ typed: "", typedAt: 0 });
 const keyboard = how.kind === "key";
// A context menu belongs to its row but doesn't toggle it: no aria-expanded, no swallowed click.
const contextual = how.kind === "context" || (!options.trigger && anchor?.getAttribute("data-context-menu") != null);
const owned = !contextual && !!anchor?.getAttribute("aria-haspopup");
 const restore = options.trigger ?? anchor ?? focused;
 const layers: Layer[] = [];
 let shown = true;

 const layer = (list: readonly MenuEntry[], parent: HTMLButtonElement | null): Layer => {
  const element = document.createElement("div");
  element.className = parent ? "ui-menu ui-submenu" : "ui-menu";
  element.id = `ui-menu-${++menuID}`;
  element.setAttribute("role", "menu"); element.tabIndex = -1;
  if (parent) element.setAttribute("aria-labelledby", parent.id);
  const l: Layer = { element, items: [], entries: new Map(), highlighted: null, parent, typing: newTyping() };
  fill(l, list);
  return l;
 };
 const fill = (l: Layer, list: readonly MenuEntry[]) => {
  l.element.replaceChildren(); l.items = []; l.entries.clear(); l.highlighted = null;
  for (const entry of list) {
   if (entry.separator) {
    const hr = document.createElement("hr");
    hr.setAttribute("role", "separator");
    l.element.append(hr);
    continue;
   }
   const item = document.createElement("button");
   item.type = "button"; item.tabIndex = -1; item.id = `ui-menu-${++menuID}`;
   item.className = "ui-menu-item"; item.dataset.label = entry.label;
   item.setAttribute("role", entry.checked === undefined ? "menuitem" : "menuitemcheckbox");
   if (entry.checked !== undefined) {
    item.setAttribute("aria-checked", String(entry.checked));
    const check = document.createElement("span");
    check.className = "ui-menu-check"; check.setAttribute("aria-hidden", "true"); check.textContent = entry.checked ? "✓" : "";
    item.append(check);
   }
   const text = document.createElement("span");
   text.className = "ui-menu-text"; text.textContent = entry.label;
   item.append(text);
   if (entry.sub) {
    item.setAttribute("aria-haspopup", "menu"); item.setAttribute("aria-expanded", "false");
    const chev = document.createElement("span");
    chev.className = "ui-menu-chev"; chev.setAttribute("aria-hidden", "true"); chev.textContent = "›";
    item.append(chev);
   }
   if (entry.disabled) { item.disabled = true; item.setAttribute("aria-disabled", "true"); }
   else l.items.push(item);
   l.entries.set(item, entry);
   item.addEventListener("click", () => activate(l, item, false));
   item.addEventListener("pointermove", () => {
    if (item.disabled || l.highlighted === item) return;
    highlight(l, item);
    closeAfter(l);
    if (entry.sub) openSub(l, item, false, false);
   });
   item.addEventListener("pointerleave", () => {
    if (l.highlighted !== item || layers[layers.indexOf(l) + 1]?.parent === item) return;
    item.removeAttribute("data-highlighted"); l.highlighted = null;
    l.element.focus({ preventScroll: true });
   });
   l.element.append(item);
  }
 };
 const highlight = (l: Layer, item: HTMLButtonElement, keyboard = false) => {
  l.highlighted?.removeAttribute("data-highlighted");
  l.highlighted = item;
  item.setAttribute("data-highlighted", "");
  item.focus({ preventScroll: true });
  if (keyboard) {
   const bounds = item.getBoundingClientRect(), viewport = l.element.getBoundingClientRect();
   if (bounds.top < viewport.top) l.element.scrollTop += bounds.top - viewport.top;
   else if (bounds.bottom > viewport.bottom) l.element.scrollTop += bounds.bottom - viewport.bottom;
  }
 };
 // Closes the submenus opened from l.
 const closeAfter = (l: Layer) => {
  for (const sub of layers.splice(layers.indexOf(l) + 1)) {
   sub.element.remove();
   sub.parent?.setAttribute("aria-expanded", "false");
   sub.parent?.removeAttribute("aria-controls");
  }
  l.element.style.display = "";
 };
 const resetTyping = () => { for (const l of layers) l.typing = newTyping(); };
 // explicit: chosen (click, Enter, ArrowRight) rather than hovered. Beside the menu when it fits on
// either side; otherwise only an explicit choice opens it, in place of the menu with a Back item.
const openSub = (l: Layer, item: HTMLButtonElement, fromKeyboard: boolean, explicit = true) => {
  const entry = l.entries.get(item);
  if (!entry?.sub) return;
  if (layers[layers.indexOf(l) + 1]?.parent !== item) {
   closeAfter(l);
   resetTyping();
   const sub = layer(entry.sub, item);
   document.body.append(sub.element);
   const box = item.getBoundingClientRect(), menu = l.element.getBoundingClientRect(), size = sub.element.getBoundingClientRect();
   const gap = tokenPx("--space-stack-tight", 2), pad = tokenPx("--space-stack-small", 6);
   const beside = menu.right + gap + size.width <= innerWidth - pad || menu.left - gap - size.width >= pad;
   if (!beside && !explicit) { sub.element.remove(); return; }
   layers.push(sub);
   item.setAttribute("aria-expanded", "true"); item.setAttribute("aria-controls", sub.element.id);
   if (beside) {
    const inset = tokenPx("--size-selection-inset", 6) + tokenPx("--size-hairline", 1);
    placeFloating(sub.element, menu, "right", "start", gap, box.top - inset);
   } else {
    addBack(sub, l);
    const back = sub.element.getBoundingClientRect();
    sub.element.style.left = `${Math.max(pad, Math.min(menu.left, innerWidth - back.width - pad))}px`;
    sub.element.style.top = `${Math.max(pad, Math.min(menu.top, innerHeight - back.height - pad))}px`;
    l.element.style.display = "none";
   }
  }
  const sub = layers[layers.indexOf(l) + 1]!;
  // A submenu in place of its menu hides the item holding focus, so focus moves into it however it opened.
  if ((fromKeyboard || sub.back) && sub.items[0]) highlight(sub, sub.items[0], true);
 };
 // The first item of a submenu that replaces its menu: back to the menu, on the item it came from.
 const addBack = (sub: Layer, from: Layer) => {
  const item = document.createElement("button");
  item.type = "button"; item.tabIndex = -1; item.id = `ui-menu-${++menuID}`;
  item.className = "ui-menu-item"; item.dataset.label = "Back";
  item.setAttribute("role", "menuitem");
  const mark = document.createElement("span");
  mark.className = "ui-menu-check"; mark.setAttribute("aria-hidden", "true"); mark.textContent = "‹";
  const text = document.createElement("span");
  text.className = "ui-menu-text"; text.textContent = "Back";
  item.append(mark, text);
  item.addEventListener("click", () => goBack(sub, from));
  item.addEventListener("pointermove", () => { if (sub.highlighted !== item) highlight(sub, item); });
  sub.element.prepend(item);
  sub.items.unshift(item); sub.back = item;
 };
 const goBack = (sub: Layer, from: Layer) => {
  resetTyping();
  closeAfter(from); highlight(from, sub.parent!, true);
 };
 const activate = (l: Layer, item: HTMLButtonElement, fromKeyboard: boolean) => {
  const entry = l.entries.get(item);
  if (item === l.back) { goBack(l, layers[layers.indexOf(l) - 1]!); return; }
  if (!entry || item.disabled) return;
  if (entry.sub) { highlight(l, item, fromKeyboard); openSub(l, item, fromKeyboard); return; }
  close(entry as T);
 };

 const keys = (event: KeyboardEvent) => {
  const l = layers[layers.length - 1];
  if (!l) return;
  const handled = () => { event.preventDefault(); event.stopPropagation(); };
  if (event.key === "Escape" || (event.key === "ArrowLeft" && l.parent)) {
   handled();
   if (!l.parent) { close(null); return; }
   const parent = layers[layers.length - 2]!;
   resetTyping();
   closeAfter(parent); highlight(parent, l.parent, true);
   return;
  }
  if (event.key === "Tab") { close(null); return; }
  if (event.key === "ArrowRight") {
   handled();
   if (l.highlighted && l.entries.get(l.highlighted)?.sub) openSub(l, l.highlighted, true);
   return;
  }
  if (event.key === "Enter" || event.key === " ") {
   handled();
   if (l.highlighted) activate(l, l.highlighted, true);
   return;
  }
  const next = roveKey(l.items, l.highlighted, event, l.typing);
  if (next) { handled(); highlight(l, next, true); closeAfter(l); }
  else if (event.key.startsWith("Arrow") || event.key === "Home" || event.key === "End") handled();
 };
 // A press on the trigger closes it, and the click that follows doesn't open it again.
 const swallow = (event: Event) => { if (anchor?.contains(event.target as Node)) { event.preventDefault(); event.stopImmediatePropagation(); } removeEventListener("click", swallow, true); };
 const dismiss = (event: PointerEvent) => {
  const target = event.target as Node;
  if (layers.some((l) => l.element.contains(target))) return;
  if (!contextual && anchor?.contains(target)) addEventListener("click", swallow, true);
  else removeEventListener("click", swallow, true);
  close(null);
 };
 const blur = () => close(null);

 function close(choice: T | null = null) {
  if (!shown) return;
  shown = false;
  if (current === handle) current = null;
  removeEventListener("pointerdown", dismiss, true); removeEventListener("keydown", keys, true); removeEventListener("blur", blur);
  // Focus goes back to what opened it unless it has already moved elsewhere (a press outside).
  const active = asElement(document.activeElement);
  const refocus = !active || active === document.body || layers.some((l) => l.element.contains(active));
  for (const l of layers) l.element.remove();
  layers.length = 0;
  anchor?.removeAttribute("data-menu-open");
  if (owned) anchor!.setAttribute("aria-expanded", "false");
  if (refocus) restore?.focus({ preventScroll: true });
  resolve(choice);
 }

 const root = layer(entries, null);
 layers.push(root);
 const handle: MenuHandle<T> = {
  chosen: promise,
  get open() { return shown; },
  update(next) { if (!shown) return; closeAfter(root); fill(root, next); root.element.focus({ preventScroll: true }); },
  close: () => close(null),
 };
 current = handle;
 document.body.append(root.element);
 if (how.kind === "context" || !anchor) {
  const at = how.kind === "key" ? { x: innerWidth / 2, y: innerHeight / 2 } : { x: how.x, y: how.y };
  placeFloating(root.element, { left: at.x, right: at.x, top: at.y, bottom: at.y }, "bottom", "start", 0);
 } else {
  const box = anchor.getBoundingClientRect();
  placeFloating(root.element, box, "bottom", box.left + box.width / 2 > innerWidth / 2 ? "end" : "start", tokenPx("--space-stack-small", 6));
 }
 anchor?.setAttribute("data-menu-open", "");
 if (owned) anchor!.setAttribute("aria-expanded", "true");
 addEventListener("pointerdown", dismiss, true); addEventListener("keydown", keys, true); addEventListener("blur", blur);
 if (keyboard && root.items[0]) highlight(root, root.items[0], true);
 else root.element.focus({ preventScroll: true });
 return handle;
}

// A native <select> drawn as a Radix Select (herdrup look, components/menus.css): a combobox
// button with the chosen option's text and the caret, opening a listbox of the options below it
// (above when there's no room). The select stays the model: its options, value, disabled and
// change event, so its owner reads and listens to it as before; it isn't in the page.
//
// Open (click, Enter, Space, ArrowDown/Up), the chosen option has the highlight and focus; arrows,
// Home/End and typing a label's first letters move it over the options that can be chosen;
// Enter, Space or a click chooses; Esc, Tab, a press outside or leaving the window closes it and
// focus returns to the button. Typing on the closed button chooses the option it names.

import { placeFloating, roveKey, tokenPx, typeahead, upTo } from "./menu";

let listID = 0;

/** The combobox for select, with caret after the value; it takes the select's id, aria-label and data-*. */
export function selectPicker(select: HTMLSelectElement, caret: Node, className: string): HTMLButtonElement {
 const trigger = document.createElement("button");
 trigger.type = "button"; trigger.className = `ui-select-trigger ${className}`;
 trigger.setAttribute("role", "combobox"); trigger.setAttribute("aria-haspopup", "listbox"); trigger.setAttribute("aria-expanded", "false");
 const label = select.getAttribute("aria-label");
 if (label) trigger.setAttribute("aria-label", label);
 if (select.id) { trigger.id = select.id; select.id = ""; }
 Object.assign(trigger.dataset, select.dataset);
 trigger.disabled = select.disabled;
 const value = document.createElement("span");
 value.className = "ui-select-value";
 trigger.append(value, caret);
 const sync = () => { value.textContent = select.selectedOptions[0]?.text ?? ""; };
 sync();
 const choose = (option: HTMLOptionElement) => {
  if (option.disabled || option.selected) return;
  select.value = option.value;
  select.dispatchEvent(new Event("change"));
  sync();
 };
 const enabled = () => [...select.options].filter((option) => !option.disabled);

 const id = `ui-listbox-${++listID}`;
 // frame: the pending animation frame of the list following its button (0: none).
 let list: { element: HTMLElement; items: HTMLElement[]; options: Map<HTMLElement, HTMLOptionElement>; highlighted: HTMLElement | null; modal: Element | null; frame: number } | null = null;
 const typing = { typed: "", typedAt: 0 };
 const resetTyping = () => { typing.typed = ""; typing.typedAt = 0; };
 const highlight = (item: HTMLElement) => {
  if (!list) return;
  list.highlighted?.removeAttribute("data-highlighted");
  list.highlighted = item;
  item.setAttribute("data-highlighted", "");
  item.focus({ preventScroll: false });
 };
 const open = () => {
  if (list || trigger.disabled) return;
  const element = document.createElement("div");
  element.className = "ui-listbox"; element.id = id; element.tabIndex = -1;
  element.setAttribute("role", "listbox");
  // Named as its button is: the select's aria-label, else the visible label(s) of the button.
  if (label) element.setAttribute("aria-label", label);
  else {
   const names = [...(trigger.labels ?? [])].map((caption, i) => caption.id ||= `${id}-label-${i}`);
   if (names.length) element.setAttribute("aria-labelledby", names.join(" "));
  }
  const items: HTMLElement[] = [], options = new Map<HTMLElement, HTMLOptionElement>();
  let selected: HTMLElement | null = null;
  [...select.options].forEach((option, i) => {
   const item = document.createElement("div");
   item.className = "ui-option"; item.id = `${id}-${i}`; item.tabIndex = -1; item.dataset.label = option.text;
   item.setAttribute("role", "option"); item.setAttribute("aria-selected", String(option.selected));
   const text = document.createElement("span"), check = document.createElement("span");
   text.className = "ui-menu-text"; text.textContent = option.text;
   check.className = "ui-menu-check"; check.setAttribute("aria-hidden", "true"); check.textContent = "✓";
   item.append(text, check);
   if (option.disabled) item.setAttribute("aria-disabled", "true");
   else {
    items.push(item);
    item.addEventListener("pointermove", () => { if (list?.highlighted !== item) highlight(item); });
    // Closed first, so focus is back on the button when the owner redraws on change.
    item.addEventListener("click", () => { close(); choose(option); });
   }
   if (option.selected) selected = item;
   options.set(item, option);
   element.append(item);
  });
  // In the open modal dialog holding the button, so the list is in its top layer: in the page
  // behind it the list would be inert under the dialog, out of the pointer's reach. It closes with
  // the dialog. placeFloating's viewport coordinates hold there: the dialog is fixed and never
  // transformed (its panel is what animates in, components/overlays.css).
  const modal = trigger.closest("dialog[open]");
  list = { element, items, options, highlighted: null, modal, frame: 0 };
  (modal ?? document.body).append(element);
  // Under the button. While what holds the button still moves (the panel coming in), the list
  // follows it frame by frame, so the two land together.
  const gap = tokenPx("--space-stack-small", 6);
  const place = () => {
   if (list?.element !== element) return;
   placeFloating(element, trigger.getBoundingClientRect(), "bottom", "end", gap);
   const moving = modal?.getAnimations?.({ subtree: true }).some(a => a.playState === "running" && (a.effect as KeyframeEffect | null)?.target?.contains(trigger));
   list.frame = moving ? requestAnimationFrame(place) : 0;
  };
  place();
  modal?.addEventListener("close", close);
  trigger.setAttribute("aria-expanded", "true"); trigger.setAttribute("aria-controls", id);
  addEventListener("keydown", keys, true); addEventListener("pointerdown", dismiss, true); addEventListener("blur", blur);
  const first = selected && items.includes(selected) ? selected : items[0];
  if (first) highlight(first); else element.focus();
 };
 const close = () => {
  if (!list) return;
  resetTyping();
  removeEventListener("keydown", keys, true); removeEventListener("pointerdown", dismiss, true); removeEventListener("blur", blur);
  list.modal?.removeEventListener("close", close);
  if (list.frame) cancelAnimationFrame(list.frame);
  const active = document.activeElement;
  const refocus = !active || active === document.body || list.element.contains(active);
  list.element.remove(); list = null;
  trigger.setAttribute("aria-expanded", "false"); trigger.removeAttribute("aria-controls");
  if (refocus) trigger.focus({ preventScroll: true });
 };
 const keys = (event: KeyboardEvent) => {
  if (!list) return;
  const handled = () => { event.preventDefault(); event.stopPropagation(); };
  if (event.key === "Escape") { handled(); close(); return; }
  if (event.key === "Tab") { close(); return; }
  if (event.key === "Enter" || event.key === " ") {
   handled();
   const option = list.highlighted && list.options.get(list.highlighted);
   close();
   if (option) choose(option);
   return;
  }
  const next = roveKey(list.items, list.highlighted, event, typing, false);
  if (next) { handled(); highlight(next); }
 };
 // A press on the button (or the row it labels) closes the list, and its click doesn't open it again.
 let pressed: HTMLElement = trigger;
 const swallow = (event: Event) => {
  if (pressed.contains(event.target as Node)) { event.preventDefault(); event.stopImmediatePropagation(); }
  removeEventListener("click", swallow, true);
 };
 const dismiss = (event: PointerEvent) => {
  if (!list || list.element.contains(event.target as Node)) return;
  pressed = upTo(trigger, (e) => e.tagName.toLowerCase() === "label") ?? trigger;
  if (pressed.contains(event.target as Node)) addEventListener("click", swallow, true);
  close();
 };
 const blur = () => close();

 trigger.addEventListener("click", open);
 trigger.addEventListener("blur", resetTyping);
 trigger.addEventListener("keydown", (event) => {
  if (list) return;
  if (event.key === "ArrowDown" || event.key === "ArrowUp") { event.preventDefault(); open(); return; }
  if (event.key.length !== 1 || event.key === " " || event.ctrlKey || event.metaKey || event.altKey) return;
  const next = typeahead(enabled(), select.selectedOptions[0] ?? null, event.key, typing);
  if (next) { event.preventDefault(); choose(next); }
 });
 return trigger;
}

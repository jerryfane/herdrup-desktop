// Tooltip: Radix Tooltip's behaviour in Herdrup's look (shadcn-compare/proposed/tooltip.html), drawn
// by components/controls.css. It names what an icon-only control does; the control keeps its own
// accessible name (aria-label) and the tooltip describes it (aria-describedby) while shown.
//   It opens when a mouse rests on the control for OPEN_DELAY, at once when another tooltip closed
// within SKIP_DELAY (moving along a bar), and on keyboard focus (not on a tap or a click's focus).
// It closes when the pointer leaves, on a press, on blur, on scroll and on Escape, which closes
// only the tooltip (a dialog under it stays open).

const OPEN_DELAY = 700, SKIP_DELAY = 300, TOUCH_SUPPRESS_MS = 800;

type Tip = { text: string; shortcut?: string };
const tips = new WeakMap<HTMLElement, Tip>();
let bubble: HTMLDivElement | null = null;
let owner: HTMLElement | null = null;
let opening: ReturnType<typeof setTimeout> | undefined;
let watching: ReturnType<typeof setInterval> | undefined;
let closedAt = -Infinity;
let lastTouchAt = -Infinity;
/** Whether the last input was a key (focus then shows the tooltip) rather than a pointer. */
let keyboard = false;

function isTriggerVisible(trigger: HTMLElement): boolean {
  if (!trigger.isConnected) return false;
  if (typeof trigger.getClientRects === "function" && trigger.getClientRects().length === 0) return false;
  return true;
}

function isTextInputTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as { tagName?: string; isContentEditable?: boolean };
  if (el.isContentEditable) return true;
  const tag = el.tagName?.toLowerCase();
  return tag === "input" || tag === "textarea" || tag === "select";
}

function isTouchHoverSuppressed(): boolean {
  if (performance.now() - lastTouchAt < TOUCH_SUPPRESS_MS) return true;
  return typeof globalThis.matchMedia === "function" && globalThis.matchMedia("(hover: none)").matches;
}

/** Whether a tooltip shows: it takes the next Escape before anything under it. */
export function tooltipVisible(): boolean { return owner !== null; }

/** Gives `trigger` a tooltip reading `text` (and a key `shortcut`, drawn as a key cap); called
 *  again it changes the text, live if it is showing. */
export function tooltip(trigger: HTMLElement, text: string, shortcut?: string): void {
  const wired = tips.has(trigger);
  tips.set(trigger, shortcut ? { text, shortcut } : { text });
  if (owner === trigger) { fill(trigger); place(trigger); }
  if (wired) return;
  trigger.addEventListener("pointerenter", (event) => {
    if (event.pointerType === "touch" || isTouchHoverSuppressed()) return;
    schedule(trigger);
  });
  trigger.addEventListener("pointerleave", () => hide(trigger));
  trigger.addEventListener("pointerdown", () => hide(trigger));
  trigger.addEventListener("pointercancel", () => hide(trigger));
  trigger.addEventListener("click", () => hide(trigger));
  trigger.addEventListener("focus", () => { if (keyboard && !isTouchHoverSuppressed()) show(trigger); });
  trigger.addEventListener("blur", () => hide(trigger));
}

let windowWired = false;

/** Wires the window's keys, presses, scrolls and blur to the tooltips: a key marks focus as
 *  keyboard focus, Escape hides the tooltip, a press marks it as pointer focus, and a scroll or
 *  blur hides it. main.ts calls it once at startup, before input can arrive; importing this module
 *  wires nothing, so it imports where there is no window. The tooltip and the input modality are
 *  one per module, like the app's one window, so only the first call wires; later ones do nothing. */
export function wireTooltipWindow(win: Window): void {
  if (windowWired) return;
  windowWired = true;
  win.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      if (!owner) return;
      hide(owner);
      event.preventDefault(); event.stopPropagation();
      return;
    }
    // Android soft keyboards and IMEs emit Unidentified/Process/composing keydowns
    // that must not turn on keyboard-focus tooltips after a touch tap.
    if (event.isComposing || event.key === "Unidentified" || event.key === "Process") return;
    if (event.key !== "Tab" && isTextInputTarget(event.target)) return;
    keyboard = true;
  }, true);
  win.addEventListener("pointerdown", (event) => {
    keyboard = false;
    if (event.pointerType === "touch") lastTouchAt = performance.now();
    if (owner) hide(owner);
  }, true);
  win.addEventListener("touchstart", () => {
    keyboard = false;
    lastTouchAt = performance.now();
    if (owner) hide(owner);
  }, { capture: true, passive: true });
  win.addEventListener("scroll", () => { if (owner) hide(owner); }, true);
  win.addEventListener("blur", () => { if (owner) hide(owner); });
}

function schedule(trigger: HTMLElement): void {
  clearTimeout(opening);
  if (performance.now() - closedAt < SKIP_DELAY) { show(trigger); return; }
  opening = setTimeout(() => show(trigger), OPEN_DELAY);
}

function show(trigger: HTMLElement): void {
  clearTimeout(opening);
  if (!isTriggerVisible(trigger) || !tips.has(trigger)) return;
  if (owner && owner !== trigger) hide(owner);
  bubble ??= created();
  host(trigger).append(bubble);
  fill(trigger);
  bubble.hidden = false;
  owner = trigger;
  const described = trigger.getAttribute("aria-describedby");
  if (!described?.split(" ").includes(bubble.id)) trigger.setAttribute("aria-describedby", described ? `${described} ${bubble.id}` : bubble.id);
  place(trigger);
  // A control taken out of the page or hidden via display:none takes no pointerleave or blur with it.
  clearInterval(watching);
  watching = setInterval(() => { if (owner && !isTriggerVisible(owner)) hide(owner); }, 250);
}

function hide(trigger: HTMLElement): void {
  clearTimeout(opening);
  if (owner !== trigger || !bubble) return;
  clearInterval(watching);
  owner = null;
  bubble.hidden = true;
  closedAt = performance.now();
  const rest = (trigger.getAttribute("aria-describedby") ?? "").split(" ").filter(id => id && id !== bubble!.id);
  if (rest.length) trigger.setAttribute("aria-describedby", rest.join(" "));
  else trigger.removeAttribute("aria-describedby");
}

function created(): HTMLDivElement {
  const b = document.createElement("div");
  b.className = "tooltip";
  b.id = "tooltip";
  b.setAttribute("role", "tooltip");
  b.hidden = true;
  return b;
}

function fill(trigger: HTMLElement): void {
  const tip = tips.get(trigger)!;
  bubble!.replaceChildren(tip.text);
  if (tip.shortcut) {
    const key = document.createElement("kbd");
    key.className = "tooltip-shortcut";
    key.textContent = tip.shortcut;
    bubble!.append(key);
  }
}

/** An open modal dialog is in the top layer: the tooltip of a control in it goes in it too. */
function host(trigger: HTMLElement): HTMLElement {
  for (let n = trigger.parentElement; n; n = n.parentElement)
    if (n.tagName.toLowerCase() === "dialog" && (n as HTMLDialogElement).open) return n;
  return document.body;
}

/** Above the control, centred on it; below when there is no room above; kept inside the screen
 *  inset. */
function place(trigger: HTMLElement): void {
  const styles = getComputedStyle(document.documentElement);
  const token = (name: string, fallback: number) => parseFloat(styles.getPropertyValue(name)) || fallback;
  const gap = token("--space-stack-medium", 8), inset = token("--space-screen-inset", 16);
  const at = trigger.getBoundingClientRect(), size = bubble!.getBoundingClientRect();
  const above = at.top - gap - size.height;
  const below = above < inset;
  const left = Math.min(Math.max(at.left + at.width / 2 - size.width / 2, inset), innerWidth - inset - size.width);
  bubble!.dataset.side = below ? "bottom" : "top";
  bubble!.style.left = `${Math.max(inset, left)}px`;
  bubble!.style.top = `${below ? at.bottom + gap : above}px`;
}

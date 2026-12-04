// Tooltip: Radix Tooltip's behaviour in Herdrup's look (shadcn-compare/proposed/tooltip.html), drawn
// by components/controls.css. It names what an icon-only control does; the control keeps its own
// accessible name (aria-label) and the tooltip describes it (aria-describedby) while shown.
//   It opens when a mouse rests on the control for OPEN_DELAY, at once when another tooltip closed
// within SKIP_DELAY (moving along a bar), and on keyboard focus (not on a tap or a click's focus).
// It closes when the pointer leaves, on a press, on blur, on scroll and on Escape, which closes
// only the tooltip (a dialog under it stays open).

const OPEN_DELAY = 700, SKIP_DELAY = 300;

type Tip = { text: string; shortcut?: string };
const tips = new WeakMap<HTMLElement, Tip>();
let bubble: HTMLDivElement | null = null;
let owner: HTMLElement | null = null;
let opening: ReturnType<typeof setTimeout> | undefined;
let watching: ReturnType<typeof setInterval> | undefined;
let closedAt = -Infinity;
/** Whether the last input was a key (focus then shows the tooltip) rather than a pointer. */
let keyboard = false;

/** Whether a tooltip shows: it takes the next Escape before anything under it. */
export function tooltipVisible(): boolean { return owner !== null; }

/** Gives `trigger` a tooltip reading `text` (and a key `shortcut`, drawn as a key cap); called
 *  again it changes the text, live if it is showing. */
export function tooltip(trigger: HTMLElement, text: string, shortcut?: string): void {
  const wired = tips.has(trigger);
  tips.set(trigger, shortcut ? { text, shortcut } : { text });
  if (owner === trigger) { fill(trigger); place(trigger); }
  if (wired) return;
  trigger.addEventListener("pointerenter", (event) => { if (event.pointerType !== "touch") schedule(trigger); });
  trigger.addEventListener("pointerleave", () => hide(trigger));
  trigger.addEventListener("pointerdown", () => hide(trigger));
  trigger.addEventListener("focus", () => { if (keyboard) show(trigger); });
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
    keyboard = true;
    if (event.key !== "Escape" || !owner) return;
    hide(owner);
    event.preventDefault(); event.stopPropagation();
  }, true);
  win.addEventListener("pointerdown", () => { keyboard = false; }, true);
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
  if (!trigger.isConnected || !tips.has(trigger)) return;
  if (owner && owner !== trigger) hide(owner);
  bubble ??= created();
  host(trigger).append(bubble);
  fill(trigger);
  bubble.hidden = false;
  owner = trigger;
  const described = trigger.getAttribute("aria-describedby");
  if (!described?.split(" ").includes(bubble.id)) trigger.setAttribute("aria-describedby", described ? `${described} ${bubble.id}` : bubble.id);
  place(trigger);
  // A control taken out of the page takes no pointerleave or blur with it.
  clearInterval(watching);
  watching = setInterval(() => { if (owner && !owner.isConnected) hide(owner); }, 250);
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

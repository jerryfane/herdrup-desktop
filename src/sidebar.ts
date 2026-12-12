import type { Board } from "./mygo";
import { clearShape, paintShape } from "./continuous";
import { motionMode, motionSeconds } from "./motion";
import { tooltip } from "./tooltip";
import "./sidebar.css";

type Tab = "agents" | "gram" | "settings";
type Symbol = (name: string, size: number, weight: string) => Promise<HTMLElement>;

/** `compact` is herdrup's phone layout (main.ts compactQuery): the list is the screen there, so
 *  a minimised sidebar is expanded, keeping the desktop preference. */
export async function initSidebarRail(sidebar: HTMLElement, _select: (tab: Tab) => void, changed: () => void, symbol: Symbol, compact: MediaQueryList) {
  let minimized = false, available = true;
  try { minimized = localStorage.getItem("sidebarMinimized") === "true"; } catch { /* Session-only if storage is unavailable. */ }
  const show = document.createElement("button");
  show.type = "button";
  show.className = "sidebar-show icon-button icon-button-round glass glass-control glass-pill";
  show.setAttribute("data-glass-lens", "");
  show.setAttribute("aria-label", "Show sidebar");
  tooltip(show, "Show sidebar", typeof navigator !== "undefined" && navigator.platform.startsWith("Mac") ? "⌘K" : "Ctrl+K");
  show.append(await symbol("sidebar.leading", 16, "medium"));
  (document.getElementById?.("detail") ?? document.body).append(show);
  const resizer = sidebarResizer(changed);
  let lastCompact: boolean | null = null;
  function shapeSidebar() {
    if (typeof document.createElementNS !== "function") return;
    if (compact.matches) {
      clearShape(sidebar);
      return;
    }
    const radius = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--radius-group")) || 18;
    paintShape(sidebar, {
      radius,
      fill: "var(--color-ground)",
      stroke: "var(--color-hairline)",
      strokeWidth: 1,
      clip: true,
    });
  }
  function apply() {
    const collapsed = minimized && available && !compact.matches;
    document.body.classList.toggle("sidebar-minimized", collapsed);
    sidebar.inert = collapsed;
    show.hidden = !available || compact.matches;
    show.inert = !collapsed;
    show.tabIndex = collapsed ? 0 : -1;
    if (collapsed) show.removeAttribute("aria-hidden");
    else show.setAttribute("aria-hidden", "true");
    const hideBtn = sidebar.querySelector?.<HTMLElement>(".sidebar-hide-slot");
    if (hideBtn) hideBtn.setAttribute("aria-expanded", String(!collapsed));
    resizer.hidden = collapsed || !available;
    if (lastCompact !== compact.matches) {
      lastCompact = compact.matches;
      shapeSidebar();
    }
  }
  let moving = 0;
  function setMinimized(value: boolean) {
    minimized = value;
    try { localStorage.setItem("sidebarMinimized", String(value)); } catch (error) { console.warn("Sidebar preference is session-only", error); }
    // The floating panel slides with motion.ts sidebar: smooth(0.3); only a toggle moves it,
    // not the panel hiding for the host home.
    document.body.classList.add("sidebar-moving");
    clearTimeout(moving);
    // Under Reduce Motion the slide is 0 s and the panel fades instead (sidebar.css, style.css):
    // hold the class for whichever runs longer so the fade is not cut off.
    moving = window.setTimeout(() => document.body.classList.remove("sidebar-moving"), Math.max(motionSeconds("sidebar"), motionSeconds("fade")) * 1000 + 50);
    apply(); changed();
  }
  show.onclick = () => setMinimized(false);
  window.addEventListener("keydown", event => {
    if (!available || compact.matches || !(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== "k" || document.querySelector("dialog[open]")) return;
    event.preventDefault(); event.stopPropagation(); setMinimized(!minimized);
  }, true);
  compact.addEventListener("change", apply);
  apply();
  return {
    minimize: () => setMinimized(true),
    expand: () => setMinimized(false),
    update(_tab: Tab, _board: Board | null, showSidebar: boolean) {
      available = showSidebar;
      apply();
    },
    unread(_count: number) {},
  };
}

/** Where the dragged width is remembered (HerdrApp.swift "ui.sidebarWidth"). */
export const SIDEBAR_WIDTH_KEY = "ui.sidebarWidth";
/** The floating sidebar's default width (proposal v3, 400 pt within 320…460). */
export const SIDEBAR_WIDTH_DEFAULT = 400;

/** A remembered width, clamped to the column's bounds; the default (400 pt) when none is stored
 *  or it is unreadable (HerdrApp.swift recordSidebarWidth keeps sidebarWidthRange). */
export function storedSidebarWidth(raw: string | null, min: number, max: number, fallback = SIDEBAR_WIDTH_DEFAULT): number {
  const clamp = (value: number) => Math.min(max, Math.max(min, Math.round(value)));
  const width = raw === null || raw.trim() === "" ? NaN : Number(raw);
  return Number.isFinite(width) ? clamp(width) : clamp(fallback);
}

/** The desktop's dragged width, on the root element: style.css derives the one effective
 *  --sidebar-width from it, which a phone's layout overrides with the screen's (#496). */
const PREFERENCE = "--sidebar-width-preference";

/** Drags the sidebar's trailing edge between the bounds; the width is stored once it has held
 *  still for half a second (HerdrApp.swift sidebarWidthSettle) or when a drag ends. Arrow keys
 *  move it 10 px for keyboard users; double-click or Escape resets to the default (400 px). */
function sidebarResizer(changed: () => void): HTMLElement {
  const root = document.documentElement;
  // DesignTokens.Size.sidebarMin...sidebarMax, as tokens.css carries them.
  const token = (name: string) => parseFloat(getComputedStyle(root).getPropertyValue(name));
  const min = token("--size-sidebar-min") || 320, max = token("--size-sidebar-max") || 460;
  const defaultWidth = Math.min(max, Math.max(min, SIDEBAR_WIDTH_DEFAULT));
  let width = defaultWidth;
  try { width = storedSidebarWidth(localStorage.getItem(SIDEBAR_WIDTH_KEY), min, max, defaultWidth); } catch { /* Session-only if storage is unavailable. */ }
  const handle = document.createElement("div");
  handle.className = "sidebar-resizer"; handle.tabIndex = 0;
  handle.setAttribute("role", "separator"); handle.setAttribute("aria-orientation", "vertical");
  handle.setAttribute("aria-label", "Resize sidebar");
  handle.setAttribute("aria-valuemin", String(min)); handle.setAttribute("aria-valuemax", String(max));
  let settle = 0;
  const persist = () => {
    try { localStorage.setItem(SIDEBAR_WIDTH_KEY, String(width)); } catch (error) { console.warn("Sidebar width is session-only", error); }
  };
  const set = (next: number, immediate = false) => {
   next = Math.min(max, Math.max(min, Math.round(next)));
   if (next === width && root.style.getPropertyValue(PREFERENCE)) {
    if (immediate) { clearTimeout(settle); persist(); }
    return;
   }
   width = next;
   root.style.setProperty(PREFERENCE, `${width}px`);
   handle.setAttribute("aria-valuenow", String(width));
   changed();
   clearTimeout(settle);
   if (immediate) persist();
   else settle = window.setTimeout(persist, 500);
  };
  let resetTimer = 0;
  const reset = () => {
   if (width === defaultWidth) return;
   if (motionMode() === "full") {
    document.body.classList.add("sidebar-resetting");
    clearTimeout(resetTimer);
    resetTimer = window.setTimeout(() => document.body.classList.remove("sidebar-resetting"), Math.round((motionSeconds("quick") || 0.18) * 1000) + 60);
   }
   set(defaultWidth, true);
  };
  root.style.setProperty(PREFERENCE, `${width}px`);
  handle.setAttribute("aria-valuenow", String(width));
  handle.onpointerdown = event => {
   if (event.button !== 0) return;
   event.preventDefault();
   handle.setPointerCapture(event.pointerId);
   const start = event.clientX, from = width;
   document.body.classList.add("sidebar-resizing");
   handle.onpointermove = move => set(from + move.clientX - start);
   handle.onpointerup = handle.onpointercancel = () => {
    handle.onpointermove = handle.onpointerup = handle.onpointercancel = null;
    document.body.classList.remove("sidebar-resizing");
    clearTimeout(settle);
    persist();
   };
  };
  handle.onkeydown = event => {
   const step = event.key === "ArrowRight" ? 10 : event.key === "ArrowLeft" ? -10 : 0;
   if (event.key === "Home") { event.preventDefault(); set(min, true); }
   else if (event.key === "End") { event.preventDefault(); set(max, true); }
   else if (event.key === "Escape") { event.preventDefault(); reset(); }
   else if (step) { event.preventDefault(); set(width + step); }
  };
  handle.ondblclick = reset;
  document.body.append(handle);
  return handle;
}

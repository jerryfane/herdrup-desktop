import { storedSidebarWidth } from "./sidebar";

const preference = "ui.chatToolsWidth";
const property = "--tools-width";

export interface ToolsDividerOptions {
 initialWidth?: number;
 onWidthChange?(width: number | undefined): void;
}

/** Width belongs to the right edge, independent of Agents. A narrow window
 * clamps the displayed width without overwriting the user's preference. */
export function mountToolsDivider(root: HTMLElement, panel: HTMLElement, opts?: ToolsDividerOptions) {
 const handle = document.createElement("div");
 handle.className = "tools-divider";
 handle.tabIndex = 0;
 handle.setAttribute("role", "separator");
 handle.setAttribute("aria-label", "Resize panel");
 handle.setAttribute("aria-orientation", "vertical");
 handle.title = "Drag to resize · Double-click to reset";
 if (panel.parentElement !== root) root.append(panel);
 panel.after(handle);
 const min = parseFloat(getComputedStyle(root).getPropertyValue("--size-sidebar-min")) || 320;
 handle.setAttribute("aria-valuemin", String(min));
 let saved: string | null = opts?.initialWidth !== undefined ? String(Math.round(opts.initialWidth)) : null;
 if (saved === null) {
  try { saved = localStorage.getItem(preference); } catch { /* Session only. */ }
 }
 let width = min, max = min;
 const layout = () => {
  const available = root.clientWidth;
  if (!available) return;
  max = Math.max(min, available - 432);
  width = storedSidebarWidth(saved, min, max, Math.min(720, Math.max(390, available * .46)));
  root.style.setProperty(property, `${width}px`);
  root.classList.toggle("tools-narrow-chat", available - width < 670);
  handle.setAttribute("aria-valuemax", String(max));
  handle.setAttribute("aria-valuenow", String(width));
 };
 const store = () => {
  opts?.onWidthChange?.(saved === null ? undefined : Number(saved));
  try {
   if (saved === null) localStorage.removeItem(preference);
   else localStorage.setItem(preference, saved);
  } catch { /* Session only. */ }
 };
 const set = (next: number | null) => {
  saved = next === null ? null : String(Math.round(Math.min(max, Math.max(min, next))));
  layout();
 };
 const end = () => {
  if (!handle.onpointermove) return;
  handle.onpointermove = null;
  document.body.classList.remove("sidebar-resizing");
  store();
 };
 handle.onpointerdown = event => {
  if (!event.isPrimary || event.button !== 0) return;
  event.preventDefault();
  handle.setPointerCapture(event.pointerId);
  const start = event.clientX, initial = width;
  document.body.classList.add("sidebar-resizing");
  handle.onpointermove = e => { if (e.pointerId === event.pointerId) set(initial + start - e.clientX); };
 };
 handle.onlostpointercapture = end;
 handle.ondblclick = () => { set(null); store(); };
 handle.onkeydown = event => {
  switch (event.key) {
   case "ArrowLeft": set(width + 10); break;
   case "ArrowRight": set(width - 10); break;
   case "Home": set(min); break;
   case "End": set(max); break;
   case "Escape": set(null); break;
   default: return;
  }
  event.preventDefault();
  event.stopPropagation();
  store();
 };
 const observer = new ResizeObserver(layout);
 observer.observe(root);
 layout();
 return () => {
  end();
  observer.disconnect();
  handle.remove();
  root.classList.remove("tools-narrow-chat");
  root.style.removeProperty(property);
 };
}

// A dialog opened from a button, as a popover under it when the page is wide or as a sheet: About
// topics (topicsView.ts) and prompt history (promptLog.ts). The caller fills the dialog and, for
// a popover, places it once it shows.

import { tooltipVisible } from "./tooltip";

/** Shows dialog for anchor, whose aria-expanded follows it. The sheet is modal and stays. The
 *  popover (Radix Popover) is not modal: focus moves to its first control, Esc or a press outside
 *  closes it and focus goes back to anchor; a press on anchor itself only closes it. It is placed
 *  once, so a resize closes it too (iPad drops a popover when the size changes). Closing takes the
 *  dialog out of the page, then calls closed. */
export function showAnchoredDialog(
  dialog: HTMLDialogElement,
  anchor: HTMLElement,
  popover: boolean,
  closed: () => void,
  options?: { focusFirst?: boolean },
) {
  const resized = () => dialog.close();
  const escape = (event: KeyboardEvent) => {
    // A menu opened from inside the popover (or any handler ahead of us) takes the Escape first.
    if (event.key !== "Escape" || event.defaultPrevented || document.querySelector(".ui-menu") || tooltipVisible()) return;
    event.preventDefault(); event.stopPropagation(); dialog.close();
  };
  // The click after a press on the anchor would open it again.
  const swallow = (event: Event) => {
    removeEventListener("click", swallow, true);
    if (anchor.contains(event.target as Node)) { event.preventDefault(); event.stopImmediatePropagation(); }
  };
  const outside = (event: PointerEvent) => {
    const target = event.target as Node;
    if (dialog.contains(target)) return;
    if (anchor.contains(target)) addEventListener("click", swallow, true);
    dialog.close();
  };
  dialog.addEventListener("close", () => {
    removeEventListener("resize", resized); removeEventListener("keydown", escape, true); removeEventListener("pointerdown", outside, true);
    const active = document.activeElement;
    const refocus = popover && (!active || active === document.body || dialog.contains(active));
    dialog.remove(); anchor.setAttribute("aria-expanded", "false");
    if (refocus) anchor.focus({ preventScroll: true });
    closed();
  }, { once: true });
  document.body.append(dialog);
  anchor.setAttribute("aria-expanded", "true");
  if (!popover) { dialog.showModal(); return; }
  addEventListener("resize", resized); addEventListener("keydown", escape, true); addEventListener("pointerdown", outside, true);
  dialog.show();
  const first = options?.focusFirst === false
    ? null
    : dialog.querySelector<HTMLElement>("button:not(:disabled), [href], input:not(:disabled), [tabindex]:not([tabindex='-1'])");
  if (first) first.focus({ preventScroll: true });
  else { dialog.tabIndex = -1; dialog.focus({ preventScroll: true }); }
}

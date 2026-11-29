// A dialog opened from a button, as a popover under it when the page is wide or as a sheet: About
// topics (topicsView.ts) and prompt history (promptLog.ts). The caller fills the dialog and, for
// a popover, places it once it shows.

/** Shows dialog modally for anchor, whose aria-expanded follows it. A popover is placed once, so a
 *  resize closes it (iPad drops a popover when the size changes), as does a click outside it; the
 *  sheet stays. Closing takes the dialog out of the page, then calls closed. */
export function showAnchoredDialog(dialog: HTMLDialogElement, anchor: HTMLElement, popover: boolean, closed: () => void) {
  const resized = () => dialog.close();
  dialog.addEventListener("close", () => { removeEventListener("resize", resized); dialog.remove(); anchor.setAttribute("aria-expanded", "false"); closed(); }, { once: true });
  if (popover) {
    addEventListener("resize", resized);
    // A click on the transparent backdrop lands on the dialog itself, outside its box.
    dialog.addEventListener("click", event => {
      const r = dialog.getBoundingClientRect();
      if (event.target === dialog && (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom)) dialog.close();
    });
  }
  document.body.append(dialog); dialog.showModal(); anchor.setAttribute("aria-expanded", "true");
}

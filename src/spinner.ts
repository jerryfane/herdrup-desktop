// Spinner, button loading and progress bar: shadcn/ui's Spinner and Progress behaviour in Herdrup's
// look (shadcn-compare/proposed/progress-spinner.html), drawn by components/controls.css.

/** A spinner. With a label it is a status a screen reader announces ("Loading"); without one it is
 *  decoration beside words that already say what is happening. */
export function spinner(label?: string): HTMLSpanElement {
  const s = document.createElement("span");
  s.className = "spinner";
  if (label) { s.setAttribute("role", "status"); s.setAttribute("aria-label", label); }
  else s.setAttribute("aria-hidden", "true");
  return s;
}

const swallowing = new WeakSet<HTMLButtonElement>();

/** A button's loading state: aria-busy and aria-disabled, so it keeps the focus and its label, a
 *  spinner before the label (buttons.css), and a press while it works does nothing. */
export function setBusy(button: HTMLButtonElement, busy: boolean): void {
  if (!swallowing.has(button)) {
    swallowing.add(button);
    // Capture runs before the button's own click handlers.
    button.addEventListener("click", (event) => {
      if (button.getAttribute("aria-busy") !== "true") return;
      event.preventDefault(); event.stopImmediatePropagation();
    }, true);
  }
  const shown = button.querySelector(".button-spinner");
  if (busy) {
    button.setAttribute("aria-busy", "true"); button.setAttribute("aria-disabled", "true");
    if (!shown) { const s = spinner(); s.classList.add("button-spinner"); button.prepend(s); }
  } else {
    button.removeAttribute("aria-busy"); button.removeAttribute("aria-disabled");
    shown?.remove();
  }
}

/** A progress bar named by `label`: `fraction` 0…1, or null while the total is unknown
 *  (indeterminate: no aria-valuenow, a sliding fill). */
export function progressBar(label: string, fraction: number | null): HTMLElement {
  const bar = document.createElement("div"), fill = document.createElement("span");
  bar.className = "progress"; fill.className = "progress-fill";
  bar.setAttribute("role", "progressbar"); bar.setAttribute("aria-label", label);
  bar.setAttribute("aria-valuemin", "0"); bar.setAttribute("aria-valuemax", "100");
  if (fraction === null) bar.classList.add("progress-indeterminate");
  else {
    const percent = Math.round(Math.min(1, Math.max(0, fraction)) * 100);
    bar.setAttribute("aria-valuenow", String(percent));
    fill.style.width = `${percent}%`;
  }
  bar.append(fill);
  return bar;
}

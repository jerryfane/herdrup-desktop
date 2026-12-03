// The list keyboard model (owner approval 2026-11-30, Radix roving focus): one row of a list is
// in the Tab order; ArrowUp and ArrowDown move between rows, Home and End go to the ends; Enter
// and Space stay each row's own. The rows are looked up again at every key, so a list redrawn
// in place keeps working; settle() picks the Tab stop again after a redraw.

export interface RovingList {
  /** Give the Tab stop to `preferred` when it is one of the rows, else to the selected row,
   *  else to the first. */
  settle(preferred?: Element | null): void;
  /** The row in the Tab order, if any. */
  tabStop(): HTMLElement | null;
}

export function rovingList(list: HTMLElement, selector: string): RovingList {
  const rows = () => [...list.querySelectorAll<HTMLElement>(selector)].filter(r => !r.hidden && !r.closest("[inert]"));
  const take = (row: HTMLElement | undefined) => { for (const r of rows()) r.tabIndex = r === row ? 0 : -1; };
  list.addEventListener("keydown", event => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const all = rows(), at = all.indexOf(event.target as HTMLElement);
    if (at < 0) return;
    const to = event.key === "ArrowDown" ? at + 1 : event.key === "ArrowUp" ? at - 1
      : event.key === "Home" ? 0 : event.key === "End" ? all.length - 1 : null;
    if (to === null) return;
    event.preventDefault();
    const next = all[Math.max(0, Math.min(all.length - 1, to))];
    take(next);
    next?.focus();
  });
  list.addEventListener("focusin", event => {
    const row = event.target as HTMLElement;
    if (rows().includes(row)) take(row);
  });
  return {
    settle(preferred) {
      const all = rows();
      const row = all.find(r => r === preferred)
        ?? all.find(r => r.classList.contains("selected") || r.getAttribute("aria-current") === "true")
        ?? all[0];
      take(row);
    },
    tabStop: () => rows().find(r => r.tabIndex === 0) ?? null,
  };
}

/** The focused element inside `list`, as a key `find` can look up after a redraw. */
export function focusedKey(list: HTMLElement, keyOf: (node: HTMLElement) => string | undefined): string | undefined {
  const active = document.activeElement;
  return active instanceof HTMLElement && list.contains(active) ? keyOf(active) : undefined;
}

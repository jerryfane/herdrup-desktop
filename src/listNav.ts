// The list keyboard model (owner approval 2026-11-30, Radix roving focus): one row of a list is
// in the Tab order; ArrowUp and ArrowDown move between rows, Home and End go to the ends; Enter
// and Space stay each row's own. The rows are looked up again at every key, so a list redrawn
// in place keeps working; settle() picks the Tab stop again after a redraw.

export interface RovingList {
  /** Give the Tab stop to `preferred` when it is one of the rows, else to the selected row,
   *  else to the first; then give the focus the list owes (owe). */
  settle(preferred?: Element | null): void;
  /** Owe the focus to the row `find` returns once the list is drawn: at once when it is
   *  (`drawn`), else at the settle() of the redraw that commits (a superseded redraw commits
   *  nothing, and the one that wins may have dropped that row). That row gone, the list's Tab
   *  stop takes it; no row left, the list's fallback (its search field while it shows). */
  owe(find: () => HTMLElement | null, drawn: boolean): void;
}

export function rovingList(list: HTMLElement, selector: string, fallback: () => HTMLElement | null = () => null): RovingList {
  const rows = () => [...list.querySelectorAll<HTMLElement>(selector)].filter(r => !r.hidden && !r.closest("[inert]"));
  const take = (row: HTMLElement | undefined) => { for (const r of rows()) r.tabIndex = r === row ? 0 : -1; };
  let owed: (() => HTMLElement | null) | null = null;
  const give = () => {
    const find = owed; owed = null;
    if (find) (find() ?? rows().find(r => r.tabIndex === 0) ?? fallback())?.focus({ preventScroll: true });
  };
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
      give();
    },
    owe(find, drawn) { owed = find; if (drawn) give(); },
  };
}

/** The focused element inside `list`, as a key `find` can look up after a redraw. */
export function focusedKey(list: HTMLElement, keyOf: (node: HTMLElement) => string | undefined): string | undefined {
  const active = document.activeElement;
  return active instanceof HTMLElement && list.contains(active) ? keyOf(active) : undefined;
}

// Where the roster gives the keyboard focus back once a dialog opened from a pane's row closed
// (terminals.ts Manage terminal): to that pane's row, its row gone to the roster's Tab stop (a
// row or a disclosure, listNav.ts), no row left to Search while it shows. The focus goes at
// once when the roster shows its newest redraw, else at the commit of the redraw that wins: one
// a newer redraw overtook commits nothing, and the one that wins may have dropped the row. A
// focus the user moved elsewhere in between stays where they put it, and the row or field that
// takes it is scrolled into the roster's view when it is clipped.

export interface RosterParts {
  /** The newest redraw's generation (main.ts rowsGeneration). */
  newest(): number;
  /** The row drawn now for a pane. */
  row(paneID: string): HTMLElement | null;
  /** The roster's Tab stop. */
  tabStop(): HTMLElement | null;
  /** The search field while it shows. */
  search(): HTMLElement | null;
  /** The roster's scrolling box. */
  viewport: HTMLElement;
}

export interface RosterFocus {
  /** Give the focus back to a pane's row; `trigger` is the row the dialog opened from, which
   *  the dialog gives the focus back to while it is still there. */
  request(paneID: string, trigger: Element | null): void;
  /** The newest redraw drew what it prepared (main.ts renderRows, past its last generation
   *  check): one a newer redraw overtook never calls this. */
  commit(generation: number): void;
}

export function rosterFocus(parts: RosterParts): RosterFocus {
  let committed = 0;
  let pending: { paneID: string; trigger: Element | null } | null = null;
  const give = () => {
    if (!pending) return;
    const { paneID, trigger } = pending;
    pending = null;
    // Focus on anything else than the page, the trigger or the pane's row is the user's choice.
    const at = document.activeElement;
    if (at && at !== document.body && at.isConnected && at !== trigger && at !== parts.row(paneID)) return;
    const to = parts.row(paneID) ?? parts.tabStop() ?? parts.search();
    if (!to) return;
    to.focus({ preventScroll: true });
    // The tab bar floats over the roster's end (style.css .roster scroll-padding-bottom).
    const box = to.getBoundingClientRect(), view = parts.viewport.getBoundingClientRect(), pad = getComputedStyle(parts.viewport);
    if (box.top < view.top + (parseFloat(pad.scrollPaddingTop) || 0) || box.bottom > view.bottom - (parseFloat(pad.scrollPaddingBottom) || 0)) {
      to.scrollIntoView({ block: "nearest" });
    }
  };
  return {
    request(paneID, trigger) {
      pending = { paneID, trigger };
      if (committed === parts.newest()) give();
    },
    commit(generation) {
      committed = generation;
      give();
    },
  };
}

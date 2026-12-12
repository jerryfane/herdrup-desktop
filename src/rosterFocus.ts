// Where the roster gives the keyboard focus back once a dialog opened from a pane's row closed
// (terminals.ts Manage terminal): to that pane's row, its row gone to the roster's Tab stop (a
// row or a disclosure, listNav.ts), no row left to Search while it shows. The focus goes at
// once when the roster shows its newest redraw, else at the commit of the redraw that wins: one
// a newer redraw overtook commits nothing, and the one that wins may have dropped the row. A
// focus the user moved elsewhere in between stays where they put it: the winning redraw asks
// before it replaces the roster, which may take the element they chose out of the page. The row
// or field that takes the focus is scrolled into the roster's view when its settled box is
// clipped, not the box a reorder animation (motion.ts applyFlip) is still carrying it through.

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
  /** The newest redraw is about to replace the roster (main.ts renderRows, past its last
   *  generation check): a focus the user moved since the request keeps it from being given. */
  replacing(): void;
  /** The newest redraw drew what it prepared (main.ts renderRows, past its last generation
   *  check): one a newer redraw overtook never calls this. */
  commit(generation: number): void;
}

/** The vertical offset a transform (a running reorder animation's included) moves `node` by. */
function translateY(node: Element): number {
  const m = /^matrix(3d)?\((.*)\)$/.exec(getComputedStyle(node).transform ?? "");
  if (!m) return 0;
  const v = m[2]!.split(",").map(parseFloat);
  return (m[1] ? v[13] : v[5]) || 0;
}

export function rosterFocus(parts: RosterParts): RosterFocus {
  let committed = 0;
  let pending: { paneID: string; trigger: Element | null } | null = null;
  // Focus on anything else than the page, the trigger or the pane's row is the user's choice.
  const userMoved = () => {
    if (!pending) return false;
    const at = document.activeElement;
    return !!at && at !== document.body && at.isConnected && at !== pending.trigger && at !== parts.row(pending.paneID);
  };
  const give = () => {
    if (!pending) return;
    if (userMoved()) { pending = null; return; }
    const { paneID } = pending;
    pending = null;
    const to = parts.row(paneID) ?? parts.tabStop() ?? parts.search();
    if (!to) return;
    to.focus({ preventScroll: true });
    // The box `to` settles in once a reorder animation ends. The tab bar floats over the
    // roster's end (style.css .roster scroll-padding-bottom).
    const box = to.getBoundingClientRect(), dy = translateY(to), view = parts.viewport.getBoundingClientRect(), pad = getComputedStyle(parts.viewport);
    const top = box.top - dy, bottom = box.bottom - dy;
    const first = view.top + (parseFloat(pad.scrollPaddingTop) || 0), last = view.bottom - (parseFloat(pad.scrollPaddingBottom) || 0);
    if (top < first) parts.viewport.scrollTop -= first - top;
    else if (bottom > last) parts.viewport.scrollTop += bottom - last;
  };
  return {
    request(paneID, trigger) {
      pending = { paneID, trigger };
      if (committed === parts.newest()) give();
    },
    replacing() {
      if (userMoved()) pending = null;
    },
    commit(generation) {
      committed = generation;
      give();
    },
  };
}

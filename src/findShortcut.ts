export type FindTarget = "gram" | "sidebar" | "agent" | "none";

export interface FindShortcutState {
  /** Compact/phone layout (<= 700px): single column where detail covers sidebar. */
  compact: boolean;
  /** body.dataset.detail ("page" | "bars" | "") — in compact layout, "page" or "bars" covers sidebar. */
  detail: string;
  /** Sidebar is minimised/inert on desktop. */
  sidebarMinimized: boolean;
  /** Gram screen is currently shown. */
  gramShowing: boolean;
  /** Agents sidebar roster search is available (connected owner board on Agents tab, roster shown). */
  agentSearchAvailable: boolean;
  /** An agent detail page is currently open and visible in #detail. */
  agentDetailVisible: boolean;
  /** Current focus (document.activeElement) lies inside #sidebar. */
  focusInSidebar: boolean;
}

/** Matches Cmd+F / Ctrl+F without Alt or Shift. */
export function isFindShortcut(e: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">): boolean {
  return e.key.toLowerCase() === "f" && (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey;
}

/** Routes Cmd/Ctrl+F by visible surface first, then focus ancestry when both panes are visible.
 *  A covered (compact detail="page"|"bars") or minimised sidebar never claims the shortcut and never
 *  causes agent Find to yield. */
export function resolveFindTarget(s: FindShortcutState): FindTarget {
  const sidebarVisible = !s.sidebarMinimized && !(s.compact && (s.detail === "page" || s.detail === "bars"));
  if (s.gramShowing) return sidebarVisible ? "gram" : "none";
  const detailVisible = s.agentDetailVisible && (!s.compact || s.detail === "page");
  if (!sidebarVisible) return detailVisible ? "agent" : "none";
  if (!detailVisible) return s.agentSearchAvailable ? "sidebar" : "none";
  if (s.focusInSidebar && s.agentSearchAvailable) return "sidebar";
  return "agent";
}

/** Installs the single capture-phase window listener for Cmd/Ctrl+F and dispatches to the visible
 *  search surface. Returns an unsubscribe callback. */
export function wireFindShortcut(
  target: Pick<Window, "addEventListener" | "removeEventListener">,
  state: () => FindShortcutState,
  handlers: {
    gram: () => boolean | void;
    sidebar: () => boolean | void;
    agent: () => boolean;
  },
): () => void {
  const onKeyDown = (e: KeyboardEvent) => {
    if (!isFindShortcut(e)) return;
    const dest = resolveFindTarget(state());
    if (dest === "none") return;
    let handled = false;
    if (dest === "gram") handled = handlers.gram() !== false;
    else if (dest === "sidebar") handled = handlers.sidebar() !== false;
    else if (dest === "agent") handled = handlers.agent();
    if (handled) {
      e.preventDefault();
      e.stopPropagation();
    }
  };
  target.addEventListener("keydown", onKeyDown, true);
  return () => target.removeEventListener("keydown", onKeyDown, true);
}

import { initialHibernationState, sleepingStatusLabel } from "./hibernation";
import { symbol } from "./symbol";

/** A sleeping agent's mark after its name, in the owner's rows and a guest's: herdrup's
 *  AgentSleepingIcon (App/HerdrApp.swift), a moon.zzz.fill at 13 pt semibold in textDim,
 *  labelled "Sleeping · since <time>" for its tooltip and screen readers. */
export function sleepingIcon(
  hibernatedSinceUnixMs: number | undefined,
  now: Date,
  draw: (name: string, size: number, weight: string) => Promise<HTMLElement> = symbol,
): HTMLElement {
  const label = sleepingStatusLabel(initialHibernationState(true, hibernatedSinceUnixMs), now) ?? "Sleeping";
  const mark = document.createElement("span");
  mark.className = "sleeping-icon";
  mark.dataset.testid = "agent-row-sleeping-marker";
  mark.title = label;
  mark.setAttribute("role", "img");
  mark.setAttribute("aria-label", label);
  void draw("moon.zzz.fill", 13, "semibold").then((s) => mark.replaceChildren(s));
  return mark;
}

/** Shared sleeping / failed-wake mark for both owner rows (sessions.ts) and guest rows
 *  (guestHome.ts): a failed wake renders its pill instead of the moon icon. */
export function rowSleepMark(
  row: { hibernated?: boolean; hibernatedSinceUnixMs?: number; wakeError?: string },
  now: Date,
  draw: (name: string, size: number, weight: string) => Promise<HTMLElement> = symbol,
): HTMLElement | null {
  if (!row.hibernated) return null;
  if (row.wakeError) {
    // A failed wake needs its words on the row: a short pill, the error in its tooltip.
    const m = document.createElement("span");
    m.className = "marker wake-failed t-marker-pill";
    m.dataset.testid = "agent-row-sleeping-marker";
    m.textContent = "Wake failed";
    m.title = `Wake failed: ${row.wakeError}`;
    return m;
  }
  return sleepingIcon(row.hibernatedSinceUnixMs, now, draw);
}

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

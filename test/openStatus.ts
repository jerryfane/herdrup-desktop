import type { FakeElement } from "./fakeDom";

/** Opens every shown status line (chatStatus.ts), as a reader does who wants to see the to-do,
 *  reviews, checks and helpers: they are out of reach while it is closed. */
export function openStatus(root: FakeElement) {
 for (const line of root.all()) {
  if (line.classList.contains("chat-status-line") && line.getAttribute("aria-expanded") === "false") line.click();
 }
}

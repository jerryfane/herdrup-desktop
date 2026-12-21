// Manage terminal (terminals.ts manageTerminal), the parts without a DOM: the confirm the
// destructive close action asks, and what Esc does in each step.

export type ManageStep = "form" | "confirm";

/** The confirm the same box turns into: its title, what happens, and the violet button named
 *  after the action. */
export function confirmCopy(label: string, machine: string): { title: string; message: string; go: string } {
  return { title: `Close ${label}?`, message: `Ends its shell on ${machine} and any program running in it.`, go: "Close terminal" };
}

/** Esc: nothing while a change is on its way, back to the form from the confirm, else close. */
export function escapeStep(step: ManageStep, busy: boolean): "ignore" | "back" | "close" {
  return busy ? "ignore" : step === "confirm" ? "back" : "close";
}

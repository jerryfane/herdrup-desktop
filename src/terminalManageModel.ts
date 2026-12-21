// Manage terminal (terminals.ts manageTerminal), the parts without a DOM: which actions the
// dialog offers, the confirm the destructive action asks, and what Esc does in each step.

export type TerminalAction = "close";
export type ManageStep = "form" | "confirm";

/** Renaming and closing write on the machine (shellModel.ts ownerWrites). */
export function manageOffer(writes: boolean): { rename: boolean; actions: TerminalAction[] } {
  return writes ? { rename: true, actions: ["close"] } : { rename: false, actions: [] };
}

/** The footer's quiet button that asks for action. */
export const actionAsk = (_action: TerminalAction) => "Close terminal…";

/** The confirm the same box turns into: its title, what happens, and the violet button named
 *  after the action. */
export function confirmCopy(_action: TerminalAction, label: string, machine: string): { title: string; message: string; go: string } {
  return { title: `Close ${label}?`, message: `Ends its shell on ${machine} and any program running in it.`, go: "Close terminal" };
}

/** Esc: nothing while a change is on its way, back to the form from the confirm, else close. */
export function escapeStep(step: ManageStep, busy: boolean): "ignore" | "back" | "close" {
  return busy ? "ignore" : step === "confirm" ? "back" : "close";
}

// Manage terminal (terminals.ts manageTerminal), the parts without a DOM: which actions the
// dialog offers, the confirm each destructive one asks, and what Esc does in each step.

export type TerminalAction = "close" | "forget";
export type ManageStep = "form" | "confirm";

/** Renaming and closing write on the machine (shellModel.ts ownerWrites); forgetting stays on
 *  this device, so a connection without terminal access offers Forget alone. */
export function manageOffer(writes: boolean): { rename: boolean; actions: TerminalAction[] } {
  return writes ? { rename: true, actions: ["close", "forget"] } : { rename: false, actions: ["forget"] };
}

/** The footer's quiet button that asks for action. */
export const actionAsk = (action: TerminalAction) => action === "close" ? "Close terminal…" : "Forget…";

/** The confirm the same box turns into: its title, what happens, and the violet button named
 *  after the action. */
export function confirmCopy(action: TerminalAction, label: string, machine: string): { title: string; message: string; go: string } {
  return action === "close"
    ? { title: `Close ${label}?`, message: `Ends its shell on ${machine} and any program running in it.`, go: "Close terminal" }
    : { title: `Forget ${label}?`, message: `Removes it from this device only. The shell keeps running on ${machine}.`, go: "Forget terminal" };
}

/** Esc: nothing while a change is on its way, back to the form from the confirm, else close. */
export function escapeStep(step: ManageStep, busy: boolean): "ignore" | "back" | "close" {
  return busy ? "ignore" : step === "confirm" ? "back" : "close";
}

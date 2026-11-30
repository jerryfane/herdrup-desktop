// The desktop's native warning (mygo.Dialog.Message, MessageWarning) as an in-page alert dialog
// (overlay.ts): Go shows a failed agent action (AlertAgentFailure) and a folder save that failed
// (alertGroups) this way, title and detail apart, dismissed with OK (or Esc).
import { dialogShell, footerButton } from "../overlay";

export function showWarning(title: string, detail: string): void {
 const shell = dialogShell({ kind: "alertdialog", title, description: detail });
 const ok = footerButton("OK", "primary", () => shell.dialog.close());
 shell.footer.append(ok);
 shell.dialog.addEventListener("close", () => shell.dialog.remove(), { once: true });
 shell.show({ initial: ok });
}

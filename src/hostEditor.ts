// The Add / Edit host dialog's state (hosts.ts edit): which sign-in field it shows, whether the
// "Connect after saving" switch is offered, the one primary's label, and the folded More options'
// read-back.

export type SignIn = "key" | "password";

export interface HostEditorView {
  /** The password field: only when this save connects with it (it is never saved). */
  passwordField: boolean;
  /** The "Connect after saving" switch: adding only; an edit saves without connecting. */
  connectSwitch: boolean;
  /** The one primary: "Save & Connect" when the save connects, else "Save". */
  submit: string;
  /** Whether this save connects. */
  connects: boolean;
}

export function hostEditorView(o: { editing: boolean; signIn: SignIn; connect: boolean }): HostEditorView {
  const connects = !o.editing && o.connect;
  return { passwordField: o.signIn === "password" && connects, connectSwitch: !o.editing, submit: connects ? "Save & Connect" : "Save", connects };
}

/** The sign-in a saved host uses: its key file, else a password asked at each connect. */
export function signInOf(keyPath: string | undefined, editing: boolean): SignIn {
  return editing && !keyPath?.trim() ? "password" : "key";
}

/** The folded More options' end: what differs from the defaults ("port 2222 · session work"), or "". */
export function moreSummary(port: string, session: string): string {
  const parts: string[] = [];
  const p = port.trim();
  if (p && Number(p) !== 22) parts.push(`port ${p}`);
  if (session.trim()) parts.push(`session ${session.trim()}`);
  return parts.join(" · ");
}

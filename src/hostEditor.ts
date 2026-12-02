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

/** The sign-in the editor starts on: a saved host, or a known one prefilled (an account machine
 *  to pair), without a key file uses a password asked at each connect; a blank Add starts on the
 *  key file. */
export function signInOf(host: { keyPath?: string } | undefined): SignIn {
  return host && !host.keyPath?.trim() ? "password" : "key";
}

/** The port field's one rule (the field, its read-back and the save): surrounding spaces trimmed,
 *  an empty field is 22; else a whole number from 1 to 65535 (leading zeros don't change it:
 *  "002222" is 2222), or null. */
export function parsePort(text: string): number | null {
  const p = text.trim();
  if (!p) return 22;
  if (!/^[0-9]+$/.test(p)) return null;
  const n = Number(p);
  return n >= 1 && n <= 65535 ? n : null;
}

/** The key path a save writes (and validates): trimmed, and none for a password host. */
export function keyPathOf(signIn: SignIn, text: string): string {
  return signIn === "key" ? text.trim() : "";
}

/** The folded More options' end: what differs from the defaults ("port 2222 · session work"), or
 *  "". `port` is parsePort's (null, a refused port, reads back nothing). */
export function moreSummary(port: number | null, session: string): string {
  const parts: string[] = [];
  if (port !== null && port !== 22) parts.push(`port ${port}`);
  if (session.trim()) parts.push(`session ${session.trim()}`);
  return parts.join(" · ");
}

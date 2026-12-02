// The Add / Edit host dialog's state (hosts.ts edit): which sign-in field it shows, whether the
// "Connect after saving" switch is offered, the one primary's label, the folded More options'
// read-back, and what an edit of a saved host writes (the profile saved now, with the fields
// that editor changed).
import type { Machine, SavedMachine } from "./mygo";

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

/** The fields an edit writes (Go keeps the rest of the profile, keptKeys). */
export type HostFields = Pick<Machine, "nickname" | "host" | "port" | "user" | "keyPath" | "session">;
const hostFields = ["nickname", "host", "port", "user", "keyPath", "session"] as const;

/** A profile's fields as its editor's save would write them unchanged: trimmed, port 0 as 22. */
export function hostFieldsOf(m: HostFields): HostFields {
  return { nickname: m.nickname.trim(), host: m.host.trim(), port: m.port || 22, user: m.user.trim(), keyPath: m.keyPath.trim(), session: m.session.trim() };
}

/** An edit applied to the profile saved now: each field the form changed from the profile the
 *  editor opened with (`baseline`) takes the form's value; every other field keeps `latest`'s, so
 *  a save that landed after the editor opened is kept. */
export function applyEdit(baseline: HostFields, form: HostFields, latest: HostFields): HostFields {
  const was = hostFieldsOf(baseline), out = hostFieldsOf(latest);
  for (const key of hostFields) if (form[key] !== was[key]) (out as Record<string, unknown>)[key] = form[key];
  return out;
}

/** A saved profile's identity across edits: its own id (localId), which an address change keeps;
 *  else its address id. Saves of one identity run one after another. */
export const profileKey = (m: SavedMachine) => m.localId || m.id;

export const hostGone = "This host is no longer saved, so this edit can't be saved. Close the editor to discard it.";
export const hostAmbiguous = "This host changed since this editor opened and can't be told apart from another. Close the editor and edit it again.";

/** The profile an edit of `opened` saves over now in `list` (by profileKey), or why there is none:
 *  removed (hostGone), or not one match: several share its id, or one without its own id no
 *  longer sits at its address (hostAmbiguous). */
export function latestProfile(list: readonly SavedMachine[], opened: SavedMachine): SavedMachine | string {
  const found = opened.localId ? list.filter(m => m.localId === opened.localId) : list.filter(m => m.id === opened.id);
  if (found.length === 1) return found[0]!;
  return found.length > 1 || !opened.localId ? hostAmbiguous : hostGone;
}

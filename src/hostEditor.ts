// The Add / Edit host dialog's state (hosts.ts edit): which sign-in field it shows, whether the
// "Connect after saving" switch is offered, the one primary's label, the folded More options'
// read-back, and what an edit of a saved host sends (the fields that editor changed, patchOf).
import type { MachinePatch, SavedMachine } from "./mygo";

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
 *  to pair), without a key file uses a password asked at each connect; a blank Add starts on
 *  `defaultSignIn` (key file on desktop, password on Android). */
export function signInOf(host: { keyPath?: string } | undefined, defaultSignIn: SignIn = "key"): SignIn {
  if (!host) return defaultSignIn;
  return !host.keyPath?.trim() ? "password" : "key";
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

/** The fields the Add / Edit host form saves, as its save reads them (hosts.ts formFields):
 *  trimmed, the port parsePort's (null: refused), the key path keyPathOf's. */
export interface HostFields { nickname: string; host: string; port: number | null; user: string; keyPath: string; session: string }
const hostFields = ["nickname", "host", "port", "user", "keyPath", "session"] as const;

/** An edit's patch: each field the form changed from how it read when the editor opened
 *  (`opened`, read by the same serializer), as the form has it now. Go applies it to the profile
 *  saved when the save lands (Desk.editMachine), so a change saved since to a field the editor
 *  left alone (a rename synced from another device, a session switch) is kept. */
export function patchOf(opened: HostFields, form: HostFields & { port: number }): MachinePatch {
  const patch: MachinePatch = {};
  for (const key of hostFields) if (form[key] !== opened[key]) (patch as Record<string, unknown>)[key] = form[key];
  return patch;
}

/** A saved profile's identity across edits: its own id (localId), which an address change keeps;
 *  else its address id. Saves of one identity run one after another. */
export const profileKey = (m: SavedMachine) => m.localId || m.id;

/** The profile an editor of `opened` opens on in `list` now (by profileKey), so a menu left open
 *  across a save opens what that save wrote; undefined when there isn't exactly one (removed, or
 *  not one to tell apart), whose edit Go refuses. */
export function latestProfile(list: readonly SavedMachine[], opened: SavedMachine): SavedMachine | undefined {
  const found = opened.localId ? list.filter(m => m.localId === opened.localId) : list.filter(m => m.id === opened.id);
  return found.length === 1 ? found[0] : undefined;
}

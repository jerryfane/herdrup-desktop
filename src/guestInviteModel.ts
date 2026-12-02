export function guestName(raw: string): string | null {
  const name = raw.trim();
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/.test(name) ? name : null;
}

const ownerCharacters = new Intl.Segmenter();
export function guestOwnerName(raw: string): string | null {
  const name = raw.trim();
  if (!name) return null;
  let count = 0;
  for (const _ of ownerCharacters.segment(name)) if (++count > 64) return null;
  return name;
}

// GuestInvite.pathFormWebLink: Messages can split the old fragment form.
export function shareableInviteURL(text: string): string {
  try {
    const url = new URL(text);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.href.split("#", 1)[0]!.includes("?") || !url.pathname.endsWith("/i") || url.hash.length < 2) return text;
    url.pathname += "/" + url.hash.slice(1); url.hash = "";
    return url.href;
  } catch { return text; }
}

export interface CreatedGuestInvite {
  invite: { invite_id: string; name: string; machine_label?: string; created_ms?: number; expires_ms?: number; share_gram?: boolean };
  url: string;
  web_url: string;
}
// The receipt names the machine as herdr created the invite with it; the
// label the dialog opened with is only a preview.
export function inviteMachineLabel(invite: CreatedGuestInvite["invite"], preview: string): string {
  return invite.machine_label?.trim() || preview;
}
export function inviteValidity(invite: CreatedGuestInvite["invite"]): string {
  if (invite.created_ms === undefined || invite.expires_ms === undefined || invite.expires_ms <= invite.created_ms) return "Works once";
  const hours = Math.round((invite.expires_ms - invite.created_ms) / 3600000);
  return hours >= 1 ? `Works once · expires in ${hours} h` : "Works once · expires within the hour";
}

export const GUEST_NAME_RULE = "Use up to 32 letters, digits, dots, dashes or underscores, starting with a letter or digit.";
/** The share dialog's form: `savedOwner` set means the owner name is remembered and not asked. */
export interface GuestShareForm { owner: string; name: string; savedOwner: string; loaded: boolean; creating: boolean }
/** What Create invite sends: both names valid. */
export interface GuestShareSubmission { guest: string; ownerName: string }
export interface GuestShareFormState {
  /** The name rule, once a typed name breaks it. */
  nameError: string | null;
  /** Who sees what: null while the name breaks its rule (the rule shows instead). */
  hint: { owner: string; shownAs: string } | null;
  /** The request to send, or null while one can't be: details not loaded, one in flight, a name invalid. */
  submission: GuestShareSubmission | null;
}
export function guestShareFormState(f: GuestShareForm): GuestShareFormState {
  const guest = guestName(f.name), ownerName = f.savedOwner || guestOwnerName(f.owner);
  const broken = Boolean(f.name.trim()) && !guest;
  return {
    nameError: broken ? GUEST_NAME_RULE : null,
    hint: broken ? null : { owner: ownerName ?? "you", shownAs: `${guest ?? "their-name"} (via HerdrUp)` },
    submission: f.loaded && !f.creating && guest !== null && ownerName !== null ? { guest, ownerName } : null,
  };
}

/** What a guest can do, defined once: the access summary and its expanded lines both come from it.
 *  `verb` is the phrase the summary joins ("Watch and send messages", "Can't type into the terminal"). */
export const GUEST_ACCESS = [
  { label: "Watch the live terminal", detail: "", verb: "watch", on: true },
  { label: "Send messages and files", detail: "Through the composer, always labeled", verb: "send messages", on: true },
  { label: "Type into the terminal", detail: "Off: keystrokes can't carry a name", verb: "type into the terminal", on: false },
] as const;
export function guestAccessSummary(access: readonly { verb: string; on: boolean }[] = GUEST_ACCESS): { name: string; detail: string } {
  const join = (verbs: string[], word: string) => verbs.length > 1 ? `${verbs.slice(0, -1).join(", ")} ${word} ${verbs.at(-1)}` : verbs[0] ?? "";
  const on = join(access.filter(a => a.on).map(a => a.verb), "and"), off = join(access.filter(a => !a.on).map(a => a.verb), "or");
  return { name: on ? on[0]!.toUpperCase() + on.slice(1) : "Nothing included", detail: off ? `Can't ${off}` : "" };
}
export function inviteGramState(invite: CreatedGuestInvite["invite"], requested: boolean): string {
  return invite.share_gram ? "Shared" : requested ? "Not shared · update Herdr to share Gram" : "Not shared";
}

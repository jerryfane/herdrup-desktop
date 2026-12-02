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
export interface GuestShareFormState {
  guest: string | null;
  ownerName: string | null;
  /** The name rule, once a typed name breaks it. */
  nameError: string | null;
  /** Who sees what: null while the name breaks its rule (the rule shows instead). */
  hint: { owner: string; shownAs: string } | null;
  canCreate: boolean;
}
export function guestShareFormState(f: GuestShareForm): GuestShareFormState {
  const guest = guestName(f.name), ownerName = f.savedOwner || guestOwnerName(f.owner);
  const broken = Boolean(f.name.trim()) && !guest;
  return {
    guest, ownerName,
    nameError: broken ? GUEST_NAME_RULE : null,
    hint: broken ? null : { owner: ownerName ?? "you", shownAs: `${guest ?? "their-name"} (via HerdrUp)` },
    canCreate: f.loaded && !f.creating && guest !== null && ownerName !== null,
  };
}
export function inviteGramState(invite: CreatedGuestInvite["invite"], requested: boolean): string {
  return invite.share_gram ? "Shared" : requested ? "Not shared · update Herdr to share Gram" : "Not shared";
}

// Guests of the owner link's machine: Settings → Shared access (desk_settings_guests.go) and the
// agent page's "Share with someone" invite (desk_guest_invite.go), over herdr's guest.* methods.
// herdr serves them to an owner's browser under a terminal-scope grant only (herdr#510), and only
// for its own machine: a `machine` param (a saved SSH machine) is refused, so none is ever sent.

import type { Desk as GoDesk } from "../mygo";
import { errorText } from "../errors";
import { HerdrAPIError } from "../webguest/errors";
import { shareLabel } from "../webguest/invite";
import { ErrUnsupported } from "./engine";
import { currentOwnerLink, ownerCall, settingsCall, settingsLink, settingsScope } from "./ownerLink";
import { agentView, PEER_NOT_SHARED } from "./view";

import type { PlainService } from "./webBind";
type DeskFns = PlainService<typeof GoDesk>;

/** desk_guest_invite.go errFolderMachineChanged: a folder invite whose dialog opened on another
 *  machine than the open link's. */
export const FOLDER_MACHINE_CHANGED = "this folder is on a machine that is no longer connected; open Share folder again from that machine";

/** desk_settings_guests.go's missingFeature: a host without guest.* (it predates them). */
export function guestsMissing(error: unknown): boolean {
 return error instanceof ErrUnsupported || (error instanceof HerdrAPIError &&
  (error.code === "unsupported" || (error.code === "invalid_request" && error.apiMessage.includes("unknown variant"))));
}

/** Settings' guests of another machine (Go's saved SSH machines): the browser has none to reach. */
function thisMachineOnly(machine: string) {
 if (machine !== "") throw new Error("Shared access of other machines isn't available in the browser.");
}

export const guestsDesk = {
 /** SettingsGuestMachine: the guests and invites, then the activity log; a log that can't be read
  *  is told apart from an empty one. */
 async settingsGuestMachine(token: string, machine: string): Promise<string> {
  const scope = settingsScope(token);
  thisMachineOnly(machine);
  const result: { listing?: unknown; entries: unknown[] | null; error?: string; auditError?: string; missingFeature?: boolean } = { entries: null };
  try {
   result.listing = await settingsCall(scope, "guest.list", { include_folders: true }, "guest_list");
  } catch (error) {
   result.error = errorText(error);
   if (guestsMissing(error)) result.missingFeature = true;
  }
  if (result.listing !== undefined) {
   try {
    result.entries = (await settingsCall<{ entries: unknown[] }>(scope, "guest.audit", { limit: 100 }, "guest_audit")).entries;
   } catch (error) { result.auditError = errorText(error); }
  }
  settingsLink(token);
  return JSON.stringify(result);
 },

 /** SettingsGuestList: guest.list alone, for a check before a change (a device removal's
  *  confirmation): no activity log, and a listing that can't be read throws. The reply goes on as
  *  herdr sent it, as Go's does: the page decodes it (decodeGuestList) at the confirmation. */
 async settingsGuestList(token: string, machine: string): Promise<string> {
  const scope = settingsScope(token);
  thisMachineOnly(machine);
  const listing = await settingsCall(scope, "guest.list", { include_folders: true }, "guest_list");
  settingsLink(token);
  return JSON.stringify(listing);
 },

 async setGuestGramSharing(token: string, machine: string, guestID: string, share: boolean): Promise<void> {
  const scope = settingsScope(token);
  thisMachineOnly(machine);
  await settingsCall(scope, "guest.update", { guest_id: guestID, share_gram: share }, "guest_updated");
 },

 async revokeGuestAccess(token: string, machine: string, id: string, invite: boolean): Promise<void> {
  const scope = settingsScope(token);
  thisMachineOnly(machine);
  await settingsCall(scope, "guest.revoke", invite ? { invite_id: id } : { guest_id: id }, "guest_revoked");
 },

 /** RevokeGuestPerson: every share of one person on this machine (guest.revoke {person}). */
 async revokeGuestPerson(token: string, machine: string, person: string): Promise<void> {
  const scope = settingsScope(token);
  thisMachineOnly(machine);
  if (person === "") throw new Error("no person to remove");
  await settingsCall(scope, "guest.revoke", { person }, "guest_revoked");
 },

 /** RemoveGuestDevice: one device (its fingerprint) off one account-bound share (guest.remove_device).
  *  A share herdr no longer has active (guest_not_found) is gone for that device too: done. */
 async removeGuestDevice(token: string, machine: string, guestID: string, deviceID: string): Promise<void> {
  const scope = settingsScope(token);
  thisMachineOnly(machine);
  try { await settingsCall(scope, "guest.remove_device", { guest_id: guestID, fingerprint: deviceID }, "guest_device_removed"); }
  catch (error) { if (!(error instanceof HerdrAPIError && error.code === "guest_not_found")) throw error; }
 },

 /** CreateGuestInvite: an invite to the agent the view shows, on the link's machine, whose guests
  *  see the machine by the label sealed in the browser's approval (the view's share details). A
  *  federated peer's agent is not this machine's to invite to (PEER_NOT_SHARED): nothing is sent.
  *  A lost answer is not retried: herdr may already have made the invite. */
 async createGuestInvite(token: string, name: string, ownerName: string, shareGram: boolean): Promise<string> {
  const view = agentView(token);
  if (view.shareDetails === null) throw new Error(PEER_NOT_SHARED);
  const link = currentOwnerLink();
  if (link === null) throw new Error("not connected");
  const created = await ownerCall("guest.invite.create", {
   target: view.paneID, machine_label: view.shareDetails.machineLabel, name: name.trim(), owner_name: ownerName.trim(), ...(shareGram ? { share_gram: true } : {}),
  }, "guest_invite_created", { signal: view.signal, link });
  return JSON.stringify(created);
 },

 /** CreateGuestFolderInvite: an invite to every live agent in folderID on machine, the one its
  *  dialog opened on (FolderShare.machine), and only while that machine's link is the open one: a
  *  folder id is one machine's (herdr#870). A lost answer is not retried: herdr may already have
  *  made the invite. */
 async createGuestFolderInvite(folderID: string, machine: string, name: string, ownerName: string, shareGram: boolean): Promise<string> {
  // The folder id is herdr's exact key: it is checked, never rewritten.
  if (folderID.trim() === "") throw new Error("no folder to share");
  const link = currentOwnerLink();
  if (link === null) throw new Error("not connected");
  if (machine === "" || link.machine.hostID !== machine) throw new Error(FOLDER_MACHINE_CHANGED);
  const label = shareLabel(link.machine.label) || link.machine.hostID;
  const created = await ownerCall("guest.invite.create", {
   folder_id: folderID, machine_label: label, name: name.trim(), owner_name: ownerName.trim(), ...(shareGram ? { share_gram: true } : {}),
  }, "guest_invite_created", { capability: "guest_folder_share", link });
  return JSON.stringify(created);
 },
} satisfies Partial<DeskFns>;

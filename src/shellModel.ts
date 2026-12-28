// What the desktop shell (main.ts and its screens) decides differently in the browser, where it is
// the web owner's shell over an approved machine's owner link (web/boot.ts, web/hosts.ts). Each
// takes `browser` (platform.ts webGuest, the build's mode) so the desktop's answer stays what it
// was, which the tests hold.

import { Desk, type BoardUpdate, type ConnState, type PeerSummary, type SavedMachineStatus } from "./mygo";
import { isAndroidApp, webGuest } from "./platform";
import { ACCESS_CHOICES, choiceLabel } from "./webAccessModel";
import type { BrowserAccess } from "./hostHome";

/** Whether this build's Desk has every one of methods. The desktop's has them all; the browser's
 *  only the method groups web/mygo.ts registers, so a screen gated on its group's methods shows
 *  once that group is registered (web/mygo.ts). A Desk given first is asked instead (a screen
 *  handed its Desk: herdrupAccount.ts). */
export function deskOffers(...methods: (keyof typeof Desk)[]): boolean;
export function deskOffers(desk: object, ...methods: (keyof typeof Desk)[]): boolean;
export function deskOffers(...args: (object | keyof typeof Desk)[]): boolean {
  const desk = typeof args[0] === "object" ? args.shift() as object : Desk;
  return args.every(method => (method as string) in desk);
}

/** The desktop-only parts of the shell; the browser has none of them. */
export interface ShellParts {
  /** The session pills under the search (herdr sessions listed over SSH). */
  sessionPills: boolean;
  /** Herdrup Desktop updating itself: the watch, the ask over the list, Settings' row and badge. */
  appUpdates: boolean;
  /** The ask to star the repository over the agents list. */
  starAsk: boolean;
  /** Settings' federation of saved SSH machines. */
  federation: boolean;
}

export function shellParts(browser: boolean, android = false): ShellParts {
  const desktop = !browser;
  return { sessionPills: desktop, appUpdates: desktop && !android, starAsk: desktop, federation: desktop };
}

/** This build's parts. */
export const parts = shellParts(webGuest, isAndroidApp());

/** Whether the window shows a share (the guest home) rather than the owner's machine. On the desktop
 *  a guest connection is a share. In the browser, an owner link always carries `ownerScope` ("" while
 *  connecting/offline, then "chat" or "terminal"), whereas a shared-agent connection omits
 *  `ownerScope` and uses the same guest home inside the unified shell (main.ts). */
export function shareShown(state: Pick<ConnState, "guest">, browser = webGuest): boolean {
  return !!state.guest && (!browser || state.guest.ownerScope === undefined);
}

/** Whether next is another connection than previous: another share, or another of a web owner's
 *  machines (each link publishes its own GuestConnection). The board on screen goes when it is the
 *  previous connection's (boardOf): the new one shows its loading or its failure until its first
 *  list. One that is already the new connection's stays: the desktop publishes a saved machine's
 *  cached board before it says it is connecting. */
export function connectionChanged(previous: Pick<ConnState, "guest" | "demo">, next: Pick<ConnState, "guest" | "demo">): boolean {
  return !!previous.demo !== !!next.demo || next.guest?.access.guestID !== previous.guest?.access.guestID || next.guest?.access.endpoint.hostID !== previous.guest?.access.endpoint.hostID;
}

/** Whether board is the connection's state describes, by the link id every board carries
 *  (BoardUpdate.machineID, Go's and the browser's link.id alike): a share's
 *  "guest:<hostID>/<guestID>" (guest.Access.ID), a web owner's machine "owner:<hostID>",
 *  the offline demo's "demo", or a saved SSH machine's its own id. */
export function boardOf(state: Pick<ConnState, "guest" | "demo">, board: Pick<BoardUpdate, "machineID">): boolean {
  if (state.demo) return board.machineID === "demo";
  const g = state.guest;
  if (!g) return !board.machineID.startsWith("guest:") && !board.machineID.startsWith("owner:") && board.machineID !== "demo";
  const host = g.access.endpoint.hostID;
  return board.machineID === `guest:${host}/${g.access.guestID}` || board.machineID === `owner:${host}`;
}

/** The board the shell keeps as the connection goes from previous to next: none when it is the
 *  previous connection's (connectionChanged), else the one it has. */
export function boardAfter<B extends Pick<BoardUpdate, "machineID">>(previous: Pick<ConnState, "guest" | "demo">, next: Pick<ConnState, "guest" | "demo">, board: B | null): B | null {
  return board !== null && connectionChanged(previous, next) && boardOf(previous, board) ? null : board;
}

/** Whether going from `previous` to `next` is an unrequested connection loss on the same machine
 *  or share with automatic reconnect running (not an explicit disconnect, a machine/share switch,
 *  or a final connection error). */
export function isReconnectingDrop(
  previous: Pick<ConnState, "phase" | "machine" | "guest">,
  next: Pick<ConnState, "phase" | "machine" | "guest" | "message">,
): boolean {
  if (next.phase === "connected" || next.phase === "idle") return false;
  if (previous.phase === "idle") return false;
  if (connectionChanged(previous, next)) return false;
  if (!next.guest && (next.machine === "" || next.machine !== previous.machine)) return false;
  if (next.phase === "connecting") return true;
  if (next.phase !== "error") return false;
  if (next.guest) return next.guest.availability !== "lost";
  return next.message.includes(" — retrying in ");
}

/** Whether this connection may create, rename, close or administer (herdr#510): on the desktop the
 *  owner always may (except in offline demo mode); a web owner's link only under a terminal-scope grant. */
export function ownerWrites(state: Pick<ConnState, "guest" | "demo">, browser = webGuest): boolean {
  if (state.demo) return false;
  return !browser || state.guest?.ownerScope === "terminal";
}

/** Settings → Machines' Access in a browser: the scope the live link was admitted under, not the
 *  saved approval's (a renewal may admit the same link under another scope); "Checking…" while
 *  it connects or before its scope is known; null with no link (nothing to say). */
export function admittedAccess(state: Pick<ConnState, "phase" | "guest"> | null): string | null {
  if (state?.phase !== "connected" && state?.phase !== "connecting") return null;
  const scope = state.guest?.ownerScope;
  return scope ? choiceLabel(ACCESS_CHOICES, scope) : "Checking…";
}

/** Settings → Machines' "ACCESS FROM THIS BROWSER" in a browser's owner link: the Access row, from
 *  the live link alone (admittedAccess, kept current by Settings), then the saved approval's
 *  details when the approval list still has the machine. A newer approval may leave the open
 *  machine out without ending its grant (#516): the Access row stays. null: no group (the desktop's
 *  own machines, and a share). */
export function browserAccessRows(approval: BrowserAccess | null, share: boolean, browser = webGuest): [label: string, value: string][] | null {
  if (!browser || share) return null;
  return approval === null ? [] : [["Approved by", approval.approvedBy], ["Approved until", approval.until]];
}

/** Whether the agent page offers "Share with someone" (guest.invite.create): on the desktop for the
 *  owner's agents, never in a share; in the browser (where every agent page is an owner link's,
 *  `guest` true) under a terminal-scope grant once the guests group is registered (herdr#510). */
export function sharesAgent(guest: boolean, ownerScope: string | undefined, browser = webGuest): boolean {
  return browser ? ownerScope === "terminal" && deskOffers("createGuestInvite") : !guest;
}

/** Whether this build's Desk reads prompt history: the clocks (promptLog.ts) and Settings → Include
 *  guest prompts. The desktop's does, and the browser's for an owner link (web/promptLogDesk.ts);
 *  a share's reads answer missingFeature, so its clocks stay hidden (and main.ts and settings.ts
 *  leave them out of a guest's screens). */
export function promptLogOffered(): boolean {
  return deskOffers("promptLog", "promptLogMarkRead");
}

/** The machines an owner reads per machine (Settings → Shared access, prompt history): the
 *  connected herdr as "" under localLabel, then every saved machine with a federation policy or a
 *  peer on the board, by label. */
export function federatedMachines(localLabel: string, saved: Pick<SavedMachineStatus, "profileID" | "displayLabel" | "hasFederationPolicy">[], peers: Pick<PeerSummary, "alias" | "label">[]): { alias: string; label: string }[] {
  const labels = new Map(peers.map(peer => [peer.alias, peer.label || peer.alias]));
  for (const machine of saved) if (machine.hasFederationPolicy || labels.has(machine.profileID)) labels.set(machine.profileID, machine.displayLabel.trim() || labels.get(machine.profileID) || machine.profileID);
  return [{ alias: "", label: localLabel }, ...Array.from(labels, ([alias, label]) => ({ alias, label })).sort((a, b) => a.label.localeCompare(b.label) || a.alias.localeCompare(b.alias))];
}

/** The active guest connection's grant id ("<hostID>/<guestID>"), or null when not on a guest link. */
export function guestGrantID(state: Pick<ConnState, "guest">): string | null {
  const g = state.guest;
  if (!g) return null;
  return `${g.access.endpoint.hostID}/${g.access.guestID}`;
}

export interface GuestGramPushDeps {
  getState: () => Pick<ConnState, "guest">;
  isGuestVisible: () => boolean;
  isGrantOffered: (grantID: string) => boolean;
  connectGuest: (grantID: string) => Promise<void>;
  openOwnerGram: () => void;
  activateGuestGram: (grantID: string) => void;
  ackGramOpened: () => void;
  showConnectError: (err: unknown) => void;
  prepareGuestSwitch: () => void;
  requestRender: () => void;
}

/** Coordinates mobile Gram push taps so a guest Gram tap arriving from another connection waits
 *  until that share is visible and its Gram hub offers that grant, without reconnecting an
 *  already-open share or swallowing connect errors. */
export function createGuestGramPush(deps: GuestGramPushDeps) {
  let pendingGrant: string | null = null;
  return {
    pending: () => pendingGrant,
    /** The user went elsewhere: the tap is over, so the share opened later stays where they put it. */
    clear: () => {
      if (pendingGrant === null) return;
      pendingGrant = null;
      deps.ackGramOpened();
    },
    handleTap: (target: string) => {
      if (!target.startsWith("guest:")) {
        pendingGrant = null;
        deps.openOwnerGram();
        deps.ackGramOpened();
        return;
      }
      const grantID = target.slice("guest:".length);
      pendingGrant = grantID;
      deps.prepareGuestSwitch();
      const alreadyOpen = shareShown(deps.getState()) && guestGrantID(deps.getState()) === grantID;
      if (alreadyOpen) {
        if (deps.isGuestVisible() && deps.isGrantOffered(grantID)) {
          pendingGrant = null;
          deps.activateGuestGram(grantID);
          deps.ackGramOpened();
        }
        deps.requestRender();
        return;
      }
      void deps.connectGuest(grantID).then(() => {
        deps.requestRender();
      }).catch((err) => {
        if (pendingGrant !== grantID) return;
        pendingGrant = null;
        deps.ackGramOpened();
        deps.showConnectError(err);
      });
    },
    revealIfReady: (): boolean => {
      if (!pendingGrant || !deps.isGuestVisible()) return false;
      if (guestGrantID(deps.getState()) !== pendingGrant) return false;
      if (!deps.isGrantOffered(pendingGrant)) return false;
      const grant = pendingGrant;
      pendingGrant = null;
      deps.activateGuestGram(grant);
      deps.ackGramOpened();
      return true;
    },
  };
}

/** Which host-dependent sections Settings offers for the current connection. Computed once so
 *  scope setup, row visibility, federation loading, and selected-page fallback cannot drift. */
export interface SettingsHostOffers {
  accounts: boolean;
  sharedAccess: boolean;
  serverUpdate: boolean;
  federation: boolean;
  chatPreferences: boolean;
  guestPrompts: boolean;
}

export function settingsHostOffers(
  state: Pick<ConnState, "guest" | "demo" | "ordinaryHerdr"> | null,
  served: { accounts: boolean; sharedAccess: boolean; serverUpdate: boolean },
  federationPart: boolean,
  hasShare: boolean,
  promptLog: boolean,
  browser = webGuest,
): SettingsHostOffers {
  const admin = state !== null && ownerWrites(state, browser);
  const fork = !state?.ordinaryHerdr;
  return {
    accounts: served.accounts && admin && fork,
    sharedAccess: served.sharedAccess && admin && fork,
    serverUpdate: served.serverUpdate && admin,
    federation: federationPart && fork,
    chatPreferences: fork,
    guestPrompts: !hasShare && fork && promptLog,
  };
}

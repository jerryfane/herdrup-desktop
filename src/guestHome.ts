import { Desk, events, type AgentTarget, type BoardUpdate, type ConnState, type GuestRosterShare, type GuestRosterSnapshot, type Row } from "./mygo";
import { deskOffers } from "./shellModel";
import type { ShareSettings } from "./settings";
import { node } from "./guestAccept";
import { paintShape } from "./continuous";
import { RELAY_RECONNECTING } from "./chatPoll";
import { ACCOUNT_TITLE } from "./herdrupAccount";
import { guestRowLine, rowStatus } from "./rowStatus";
import { initialHibernationState, sleepingStatusLabel } from "./hibernation";
import { rowSleepMark } from "./sleepingIcon";
import { grantKey } from "./grantKey";
import { removeChatMachine } from "./chatMemory";
import { webGuest } from "./platform";
import { errorText } from "./errors";
import { openShared, type SharedGrant, type SharedMachine, type ShareOpen } from "./sharedWithYou";
import { initial as avatarInitial, tintIndex as nameTintIndex } from "./agentPresentation";
import { dialogShell, footerButton } from "./overlay";
import { rosterSkeleton } from "./skeleton";
// The guest's Settings page reuses the owner's Settings styles (its machine card, page body);
// the browser guest loads no owner Settings, so it imports them here.
import "./settings.css";

type GuestState = NonNullable<ConnState["guest"]>;

/** Combines the currently open share with all saved/synced shares grouped by machine so every
 *  shared agent on the same machine (and other machines) appears together in the Agents sidebar
 *  in a stable order (active machine first; grants within each machine ordered deterministically
 *  by agent name and share id, independent of grant-store resume priority). */
export function combinedGuestMachines(active: GuestState["access"], shares: readonly SharedMachine[]): SharedMachine[] {
 const activeID = grantKey(active);
 const activeHost = active.endpoint.hostID;
 const activeTitle = shareDisplayTitle(active);
 const activeFolder = active.folderID ? { isFolder: true as const, folderID: active.folderID } : {};
 const byHost = new Map<string, SharedMachine>();
 for (const m of shares) {
  byHost.set(m.hostID, { ...m, agents: [...m.agents], grants: m.grants.map(g => ({ ...g })) });
 }
 const existing = byHost.get(activeHost);
 const activeLabel = active.machineLabel || activeTitle;
 if (existing === undefined) {
  byHost.set(activeHost, {
   hostID: activeHost,
   machine: activeLabel,
   owner: active.ownerName,
   agents: activeTitle ? [activeTitle] : [],
   grants: [{ agent: activeTitle, open: { kind: "grant", id: activeID }, ...activeFolder }],
  });
 } else {
  if (activeLabel) existing.machine = activeLabel;
  if (active.ownerName) existing.owner = active.ownerName;
  const match = existing.grants.find(g => g.open.id === activeID);
  if (!match) {
   existing.grants.unshift({ agent: activeTitle, open: { kind: "grant", id: activeID }, ...activeFolder });
   if (activeTitle && !existing.agents.includes(activeTitle)) existing.agents.unshift(activeTitle);
  } else {
   if (activeTitle) match.agent = activeTitle;
   if (active.folderID) { match.isFolder = true; match.folderID = active.folderID; }
  }
 }
 // Keep sibling order deterministic across switches (grant store lists the last-opened grant first).
 for (const m of byHost.values()) {
  m.grants.sort((a, b) => a.agent.localeCompare(b.agent, undefined, { sensitivity: "base" }) || a.open.id.localeCompare(b.open.id));
  m.agents = [...new Set(m.grants.map(g => g.agent).filter(Boolean))];
 }
 // Keep the active machine first so switching between two shares on the same machine never jumps,
 // while ordering all other machines stably by machine label then hostID.
 const activeMachine = byHost.get(activeHost)!;
 const others = [...byHost.values()]
  .filter(m => m.hostID !== activeHost)
  .sort((a, b) => a.machine.localeCompare(b.machine, undefined, { sensitivity: "base" }) || a.hostID.localeCompare(b.hostID));
 return [activeMachine, ...others];
}

/** Leave share's words. A share herdr bound to the HerdrUp account (Access.accountBound, #700)
 *  leaves every device signed in to it: leaving deletes the account's item (forgetGuestConnection,
 *  the desktop's and the browser's, which go by accountBound, not by Access.accountShare); a plain
 *  one, this device. */
export function shareDisplayTitle(access: Pick<GuestState["access"], "agentName" | "folderID" | "folderName">): string {
 return access.folderID ? (access.folderName || access.agentName || access.folderID) : access.agentName;
}

/** Local mute preference key for a guest share (matches the guest board's machineID "guest:<id>"). */
export function guestShareMuteKey(grantID: string): string {
 return `guest:${grantID}`;
}

/** Case-insensitive substring match used by the guest home sidebar search. */
export function matchesGuestSearch(query: string, fields: readonly (string | undefined | null)[]): boolean {
 const needle = query.trim().toLowerCase();
 if (!needle) return true;
 return fields.some(field => typeof field === "string" && field.toLowerCase().includes(needle));
}

/** Filters a folder share's rows for sidebar search: if the folder or machine matches, all rows
 *  stay visible; otherwise only matching agent rows stay visible. */
export function filterGuestFolderRows(query: string, rows: readonly Row[], containerFields: readonly (string | undefined | null)[] = []): Row[] {
 if (!query.trim() || matchesGuestSearch(query, containerFields)) return [...rows];
 return rows.filter(row => matchesGuestSearch(query, [row.name, row.id, row.agent]));
}

export function leaveWords(access: Pick<GuestState["access"], "machineLabel" | "agentName" | "folderID" | "folderName" | "ownerName" | "accountBound">): { title: string; message: string; note: string } {
 const title = access.folderID ? `folder ${shareDisplayTitle(access)}` : shareDisplayTitle(access);
 const back = `To come back, ${access.ownerName} has to send a new invite.`;
 return access.accountBound
  ? { title: `Leave ${access.machineLabel} on all your devices?`, message: `${title} disappears from every device signed in to your HerdrUp account.`, note: `You stop seeing ${title} on all your devices. ${back}` }
  : { title: `Leave ${access.machineLabel}?`, message: `${title} disappears from this device.`, note: `You stop seeing ${title}. ${back}` };
}

/** What the guest home borrows from the owner's sidebar (main.ts): its symbols, the roster row's
 * avatar with its status badge (faces.ts rowAvatar) and the initial placement. */
export interface GuestHomeDeps {
 symbol(name: string, size: number, weight: string): Promise<HTMLElement>;
 rowAvatar(row: Row): HTMLElement;
 placeInitials(root: ParentNode): Promise<void>;
}

/** herdrup's GuestHomeView (App/GuestHomeView.swift, f2df68b) in the sidebar: the owner's
 * top bar and glass tab bar (main.ts buildTopBar/buildTabBar) frame it, this draws the
 * list under the bar, and Settings (App/GuestSettingsView.swift) in the detail column. */
export function initGuestHome(sidebar: HTMLElement, detail: HTMLElement, deps: GuestHomeDeps, callbacks: {
 hosts(): void; open(target: AgentTarget): void; switchShare?: (open: ShareOpen, paneID?: string) => Promise<void>;
}, options: { settings: boolean; account?: () => HTMLElement | null; shared?: () => HTMLElement | null; invalidateChat?: boolean; muteToggle?: boolean } = { settings: true }) {
 const navigation = node("section", "guest-navigation"); navigation.hidden = true;
 const settings = node("section", "guest-settings settings-detail"); settings.hidden = true;
 // Where the owner's roster sits: between the top bar and the sidebar's foot (the tab bar).
 sidebar.insertBefore(navigation, document.getElementById("sidebar-foot")); detail.append(settings);
 let last = "", generation = 0;
 let allShares: readonly SharedMachine[] = [];
 let switchingID: string | null = null;
 let switchError = "";
 let searchQuery = "";
 const folderOpenState = new Map<string, boolean>();
 let lastArgs: Parameters<typeof update> | null = null;
 const rerender = () => { if (lastArgs) update(...lastArgs); };
 /** Switches the open share to open, then opens its agent paneID (its first without one). */
 const runSwitch = (open: ShareOpen, paneID?: string) => {
  if (switchingID !== null) return;
  switchingID = open.id;
  switchError = "";
  last = "";
  rerender();
  const switched = callbacks.switchShare ? callbacks.switchShare(open, paneID) : openShared(open);
  void switched.catch(err => {
   switchError = errorText(err);
  }).finally(() => {
   if (switchingID === open.id) switchingID = null;
   last = "";
   rerender();
  });
 };

 // herdrup's SharedMachineHomeView lists every share on a machine live, not only the open one:
 // Go lists the shares this device holds in the background while the Agents list shows
 // (desk_guest_roster.go), at most once per poll each, and stops once it is hidden. The browser
 // guest's Desk has no roster (deskOffers): its other shares stay plain rows.
 const roster = new Map<string, GuestRosterShare>();
 const rosterOffered = deskOffers("guestRosterWatch", "guestRosterState");
 let watching = "[]";
 const takeRoster = (snapshot: GuestRosterSnapshot | undefined) => {
  roster.clear();
  for (const share of snapshot?.shares ?? []) roster.set(share.id, share);
  rerender();
 };
 const watchRoster = (ids: string[]) => {
  const key = JSON.stringify(ids);
  if (!rosterOffered || key === watching) return;
  watching = key;
  void Desk.guestRosterWatch(ids).catch(() => { watching = ""; });
 };
 if (rosterOffered) {
  events.guestRosterChanged.on(takeRoster);
  void Desk.guestRosterState().then(takeRoster).catch(() => undefined);
  // A hidden window shows no list: Go stops listing until it shows again.
  document.addEventListener("visibilitychange", rerender);
 }

 /** The share removed (Leave, or Remove once access is lost): forget it and go back to
  * the machine list (GuestHomeView.swift 360-363). The confirmationDialog is an alert dialog
  * (overlay.ts), Cancel focused first; it stays open with the error if forgetting fails. */
 function confirmLeave(title: string, message: string, label: string, id: string) {
  const shell = dialogShell({ kind: "alertdialog", title, description: message }), dialog = shell.dialog;
  const error = node("p", "guest-error"); error.setAttribute("role", "alert"); error.hidden = true;
  const confirm = footerButton(label, "primary", () => {
   confirm.disabled = true;
   void Desk.forgetGuestConnection(id).then(() => { if (options.invalidateChat ?? !webGuest) removeChatMachine("guest", `guest:${id}`); dialog.close(); callbacks.hosts(); }).catch(failure => { error.textContent = String(failure); error.hidden = false; confirm.disabled = false; });
  });
  const cancel = footerButton("Cancel", "secondary", () => dialog.close());
  shell.footer.append(cancel, confirm);
  shell.add(error);
  dialog.addEventListener("close", () => dialog.remove(), { once: true });
  shell.show({ initial: cancel });
 }

 /** message(icon:title:body:extra:) (GuestHomeView.swift 284-309): a 46 pt raised disc with
  * the symbol, the title, the body, centred on a surface card with the hairline. */
 async function message(icon: string, title: string, body: string, extra?: HTMLElement) {
  const card = node("div", "guest-home-message");
  card.dataset.testid = "guest-home-message";
  const disc = node("span", "guest-home-message-icon"); disc.append(await deps.symbol(icon, 18, "semibold"));
  card.append(disc, node("strong", "", title), node("p", "", body));
  if (extra) card.append(extra);
  return card;
 }

 /** agentRow (GuestHomeView.swift 232-276): the owner's roster row (main.ts agentRow), the
  * avatar with its status badge, the name over "<kind> · <state>" (meta, 278-282). An archived
  * agent reads "<kind> · <archived note>"; with no listed agent, or one the host says isn't running
  * (availability "paused"), it reads "Agent unavailable" with the avatar dimmed and no badge
  * (235-245, 255). `archivedNote` is undefined for a live agent (rowStatus.ts guestRowLine). */
 function agentRow(name: string, row: Row | undefined, archivedNote: string | undefined, running: boolean, selected: boolean, open: (() => void) | null, member = false) {
  const item = node("div", "row guest-agent-row" + (member ? " guest-folder-member" : "") + (running && row?.badge === "waiting" ? " waiting" : "") + (row && running ? "" : " unavailable") + (selected ? " selected" : ""));
  item.dataset.testid = member ? "guest-folder-member" : "guest-agent-row";
  if (member && row) item.dataset.paneId = row.id;
  item.setAttribute("role", "button");
  item.setAttribute("aria-current", String(selected));
  item.setAttribute("aria-disabled", String(!open));
  if (open) {
   item.tabIndex = 0;
   item.onclick = open;
   item.onkeydown = event => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); open(); } };
  }
  let face: HTMLElement;
  if (row) face = deps.rowAvatar(running ? row : { ...row, badge: "" });
  else {
   // No listed agent: the default tile with the share's initial (AgentAvatarView(agent: nil)).
   face = node("div", "avatar"); const tile = node("div", `tile tint-${nameTintIndex(name)}`);
   tile.append(node("span", "initial", avatarInitial(name))); face.append(tile);
  }
  // Decorative: the name and the second line beside it say who it is and its status.
  face.setAttribute("aria-hidden", "true");
  const text = node("div", "text"), line1 = node("div", "line1"), chev = node("span", "chev");
  chev.setAttribute("aria-hidden", "true");
  void deps.symbol("chevron.right", 12, "semibold").then(s => chev.append(s));
  const line = guestRowLine(row, running, archivedNote);
  line1.append(node("span", "name t-row-name", name));
  if (line.kind === "live") {
   const sleep = rowSleepMark(line.row, new Date(), deps.symbol);
   if (sleep) line1.append(sleep);
  }
  line1.append(node("span", "spacer"), chev);
  const liveStatus = line.kind === "live"
   ? (line.row.hibernated
    ? (sleepingStatusLabel(initialHibernationState(line.row.hibernated, line.row.hibernatedSinceUnixMs, line.row.wakeError), new Date()) ?? "Sleeping")
    : rowStatus(line.row.badge))
   : "";
  const meta = line.kind === "live" ? [line.row.agent, liveStatus].filter(Boolean).join(" · ")
   : line.kind === "archived" ? line.text : "Agent unavailable";
  text.append(line1, node("div", "preview t-row-preview", meta));
  item.append(face, text);
  return item;
 }

 function inactiveShareRow(name: string, open: ShareOpen, pending: string | undefined, switching: boolean, isFolder = false) {
  const item = node("div", "row guest-agent-row" + (isFolder ? " guest-folder-row" : "") + (switching ? " unavailable" : ""));
  item.dataset.testid = isFolder ? "guest-folder-row" : "guest-agent-row";
  item.setAttribute("role", "button");
  item.setAttribute("aria-current", "false");
  item.setAttribute("aria-disabled", String(switching));
  if (!switching) {
   item.tabIndex = 0;
   item.onclick = () => runSwitch(open);
   item.onkeydown = event => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); runSwitch(open); } };
  }
  const face = node("div", "avatar");
  if (isFolder) {
   const tile = node("div", "tile guest-folder-tile");
   void deps.symbol("folder", 18, "medium").then(s => tile.append(s));
   face.append(tile);
  } else {
   const tile = node("div", `tile tint-${nameTintIndex(name)}`);
   tile.append(node("span", "initial", avatarInitial(name)));
   face.append(tile);
  }
  face.setAttribute("aria-hidden", "true");
  const text = node("div", "text"), line1 = node("div", "line1"), chev = node("span", "chev");
  chev.setAttribute("aria-hidden", "true");
  void deps.symbol("chevron.right", 12, "semibold").then(s => chev.append(s));
  line1.append(node("span", "name t-row-name", name), node("span", "spacer"), chev);
  const defaultMeta = isFolder ? "Shared folder" : (open.kind === "synced" ? "From your account" : "Shared agent");
  const meta = switching ? "Connecting…" : pending ?? defaultMeta;
  text.append(line1, node("div", "preview t-row-preview", meta));
  item.append(face, text);
  return item;
 }

 /** A share other than the open one, as Go last listed it in the background: its agent row, or
  *  its folder's disclosure row over its members, each opening that agent in its share (the
  *  share switches first). Until it is listed, while switching to it, or once it can't be
  *  listed, the plain share row, saying why. */
 async function backgroundShare(g: SharedGrant, machine: SharedMachine, switching: boolean, query: string): Promise<HTMLElement[]> {
  const live = g.open.kind === "grant" ? roster.get(g.open.id) : undefined;
  const name = g.agent || machine.machine;
  const searching = query.trim() !== "";
  if (switching || !live?.board || live.phase === "error") {
   if (searching && !matchesGuestSearch(query, [name, machine.machine, machine.owner])) return [];
   const failed = live?.phase === "error"
    ? (live.availability === "lost" ? "Access removed" : live.availability === "offline" ? "Machine offline" : "Can't connect")
    : undefined;
   return [inactiveShareRow(name, g.open, g.pending ?? failed, switching, Boolean(g.isFolder || live?.folder))];
  }
  const board = live.board;
  const rows = [...board.sections.flatMap(s => s.rows), ...board.archived];
  const archivedIDs = new Set(board.archived.map(r => r.id));
  if (!live.folder) {
   const row = rows[0];
   if (searching && !matchesGuestSearch(query, [name, row?.name, row?.agent, row?.id, machine.machine, machine.owner])) return [];
   const note = row && archivedIDs.has(row.id) ? row.archivedNote ?? "" : undefined;
   return [agentRow(name, row, note, live.availability !== "paused", false, () => runSwitch(g.open, row?.id))];
  }
  const title = live.folderName || name;
  if (live.availability === "deleted") {
   if (searching && !matchesGuestSearch(query, [title, machine.machine, machine.owner])) return [];
   return [inactiveShareRow(title, g.open, "Folder deleted", false, true)];
  }
  const visibleRows = searching ? filterGuestFolderRows(query, rows, [title, machine.machine, machine.owner]) : rows;
  if (searching && visibleRows.length === 0) return [];
  const paused = new Set(live.pausedPanes ?? []);
  const key = g.open.id, expanded = searching ? true : (folderOpenState.get(key) ?? true);
  const waiting = visibleRows.filter(r => !paused.has(r.id) && !archivedIDs.has(r.id) && r.badge === "waiting").length;
  const head = await activeFolderRow(title, expanded, visibleRows.length, waiting, () => {
   folderOpenState.set(key, !expanded);
   last = "";
   rerender();
  });
  if (!expanded) return [head];
  return [head, ...visibleRows.map(member => {
   const archived = archivedIDs.has(member.id);
   return agentRow(member.name || member.id, member, archived ? member.archivedNote ?? "" : undefined, !paused.has(member.id) && !archived, false, () => runSwitch(g.open, member.id), true);
  })];
 }

 /** An active folder share's disclosure row (GuestHomeView.swift folderShareRow): folder icon,
  *  name, live member summary, and chevron that expands or collapses its indented member rows. */
 async function activeFolderRow(title: string, expanded: boolean, memberCount: number, waitingCount: number, toggle: () => void) {
  const item = node("div", "row guest-agent-row guest-folder-row" + (waitingCount > 0 ? " waiting" : ""));
  item.dataset.testid = "guest-folder-header";
  item.setAttribute("role", "button");
  item.setAttribute("aria-expanded", String(expanded));
  item.tabIndex = 0;
  item.onclick = toggle;
  item.onkeydown = event => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); toggle(); } };
  const face = node("div", "avatar");
  const tile = node("div", "tile guest-folder-tile");
  tile.append(await deps.symbol("folder", 18, "medium"));
  face.append(tile);
  face.setAttribute("aria-hidden", "true");
  const text = node("div", "text"), line1 = node("div", "line1"), chev = node("span", "chev" + (expanded ? " open" : ""));
  chev.setAttribute("aria-hidden", "true");
  chev.append(await deps.symbol("chevron.right", 12, "semibold"));
  line1.append(node("span", "name t-row-name", title), node("span", "spacer"), chev);
  const count = `${memberCount} agent${memberCount === 1 ? "" : "s"}`;
  const summary = waitingCount > 0 ? `${count} · ${waitingCount} waiting` : count;
  text.append(line1, node("div", "preview t-row-preview", summary));
  item.append(face, text);
  return item;
 }

 function update(state: ConnState, latest: BoardUpdate | null, selected: "agents" | "settings", visible: boolean, openPane: string | null) {
  lastArgs = [state, latest, selected, visible, openPane];
  navigation.hidden = !visible || selected !== "agents"; settings.hidden = !options.settings || !visible || selected !== "settings";
  if (!visible || !state.guest) { watchRoster([]); last = ""; return; }
  const guest = state.guest, access = guest.access;
  const id = grantKey(access);
  const isFolder = Boolean(access.folderID || guest.features.folder);
  const displayTitle = shareDisplayTitle(access);
  const machines = combinedGuestMachines(access, allShares);
  watchRoster(selected === "agents" && !document.hidden
   ? machines.flatMap(m => m.grants).filter(g => g.open.kind === "grant" && g.open.id !== id).map(g => g.open.id)
   : []);
  // Only this share's board (desk_guest.go publishes it as "guest:<id>"): an owner
  // board still held from before the switch must never show here.
  const board = latest?.machineID === `guest:${id}` ? latest : null;
  const section = board?.board.sections.find(s => s.rows.length > 0);
  const row = section?.rows[0] ?? board?.board.archived[0];
  const folderRows: Row[] = isFolder && board
   ? [...board.board.sections.flatMap(s => s.rows), ...board.board.archived]
   : [];
  const pausedSet = new Set(guest.pausedPanes ?? []);
  // A live agent has no archive note; an archived one has its note ("" without one).
  const archivedNote = section ? undefined : row?.archivedNote ?? "";
  const folderExpanded = isFolder ? (folderOpenState.get(id) ?? true) : false;
  const query = searchQuery;
  const searching = query.trim() !== "";
  // The account panel's presence too: the service's answer can come after Settings was drawn.
  // Not when a share was listed, new with every poll; the day, as a sleeping agent's "since" names it.
  const signature = JSON.stringify([guest, state.phase, state.message, !!board, isFolder ? folderRows : row, folderExpanded, archivedNote, selected, openPane, !!options.account?.(), machines, switchingID, switchError, query, [...roster.values()].map(share => ({ ...share, listedAt: undefined })), [...folderOpenState], new Date().toDateString()]);
  if (signature === last) return; last = signature;
  const version = ++generation;
  void (async () => {
   let activeNodes: HTMLElement[] = [];
   const activeMatchesContainer = matchesGuestSearch(query, [displayTitle, access.agentName, access.machineLabel, access.ownerName]);
   if (state.phase === "error" && guest.availability === "offline") {
    if (!searching || activeMatchesContainer) activeNodes = [await message("wifi.slash", `${access.machineLabel} is offline`, `${displayTitle} will show here again when the machine is back.`)];
   } else if (state.phase === "error" && guest.availability === "lost") {
    // person.crop.circle.badge.xmark has no stand-in on Windows and Linux (symbols.go).
    if (!searching || activeMatchesContainer) {
     const remove = node("button", "guest-destructive button-secondary", "Remove share"); remove.type = "button";
     remove.onclick = () => confirmLeave(`Remove ${access.machineLabel}?`, `${access.ownerName} no longer shares ${displayTitle} with you.`, "Remove share", id);
     activeNodes = [await message("xmark", `${displayTitle}: access removed`, `${access.ownerName} no longer shares ${displayTitle} with you.`, remove)];
    }
   } else if (state.phase === "error") {
    if (!searching || activeMatchesContainer) activeNodes = [await message("exclamationmark.triangle", `Can't reach ${displayTitle}`, state.message)];
   } else if (guest.availability === "reconnecting" && !board) {
    // The relay refuses this network's connects for now (429): Go waits and tries again.
    if (!searching || activeMatchesContainer) activeNodes = [await message("arrow.clockwise", RELAY_RECONNECTING, state.message)];
   } else if (state.phase !== "connected" || !board) {
    // Loading: one agent row's skeleton (skeleton.ts) where the row will show.
    if (!searching || activeMatchesContainer) activeNodes = [rosterSkeleton("Connecting", 1)];
   } else if (isFolder) {
    if (guest.availability === "deleted" || access.folderDeleted) {
     if (!searching || activeMatchesContainer) {
      const remove = node("button", "guest-destructive button-secondary", "Remove share"); remove.type = "button";
      remove.onclick = () => confirmLeave(`Remove ${access.machineLabel}?`, `${access.ownerName} deleted folder ${displayTitle}.`, "Remove share", id);
      activeNodes = [await message("exclamationmark.triangle", `${displayTitle} was deleted`, `${access.ownerName} deleted this folder, so its agents are no longer shared.`, remove)];
     }
    } else {
     const archivedIDs = new Set(board.board.archived.map(r => r.id));
     const visibleRows = searching ? filterGuestFolderRows(query, folderRows, [displayTitle, access.machineLabel, access.ownerName]) : folderRows;
     if (!searching || visibleRows.length > 0) {
      const effectiveExpanded = searching ? true : folderExpanded;
      const waitingCount = visibleRows.filter(member => !pausedSet.has(member.id) && !archivedIDs.has(member.id) && member.badge === "waiting").length;
      const folderHead = await activeFolderRow(displayTitle, effectiveExpanded, visibleRows.length, waitingCount, () => {
       folderOpenState.set(id, !folderExpanded);
       last = "";
       rerender();
      });
      if (!effectiveExpanded) {
       activeNodes = [folderHead];
      } else if (visibleRows.length === 0) {
       activeNodes = [folderHead, await message("tray", `No agents in ${displayTitle} yet`, `Agents ${access.ownerName} adds to this folder will show up here automatically.`)];
      } else {
       activeNodes = [
        folderHead,
        ...visibleRows.map(member => {
         const isArchived = archivedIDs.has(member.id);
         const running = !pausedSet.has(member.id) && !isArchived;
         const open = () => callbacks.open({ machineID: board.machineID, session: board.session, paneID: member.id });
         return agentRow(member.name || member.id, member, isArchived ? (member.archivedNote ?? "") : undefined, running, openPane === member.id, open, true);
        }),
       ];
      }
     }
    }
   } else {
    const singleMatches = !searching || matchesGuestSearch(query, [access.agentName, row?.name, row?.agent, row?.id, access.machineLabel, access.ownerName]);
    if (singleMatches) {
     const open = row ? () => callbacks.open({ machineID: board.machineID, session: board.session, paneID: row.id }) : null;
     activeNodes = [agentRow(access.agentName, row, archivedNote, guest.availability !== "paused", openPane === row?.id, open)];
    }
   }
   // Listed before the relay's 429: the row stays, and says it is reconnecting below it.
   const reconnecting = guest.availability === "reconnecting" && board ? node("p", "guest-home-note", `${RELAY_RECONNECTING} ${state.message}`) : null;
   reconnecting?.setAttribute("role", "status");
   const parts: HTMLElement[] = [];
   for (const [machineIndex, m] of machines.entries()) {
    const machineNodes: HTMLElement[] = [];
    for (const g of m.grants) {
     if (g.open.id === id) {
      for (const item of activeNodes) item.dataset.shareId = id;
      machineNodes.push(...activeNodes);
      if (reconnecting && activeNodes.length > 0) machineNodes.push(reconnecting);
     } else {
      const items = await backgroundShare(g, m, switchingID === g.open.id, query);
      for (const item of items) item.dataset.shareId = g.open.id;
      machineNodes.push(...items);
     }
    }
    if (searching && machineNodes.length === 0) continue;
    const header = node("header", "guest-home-header" + (parts.length > 0 ? " guest-home-header-other" : ""));
    const title = node("h2", "", m.machine);
    if (machineIndex === 0) title.dataset.testid = "guest-home-title";
    const hasFolders = (machineIndex === 0 && isFolder) || m.grants.some(g => g.isFolder);
    const countLabel = isFolder && machineIndex === 0 && m.grants.length === 1
     ? `Folder · ${folderRows.length} agent${folderRows.length === 1 ? "" : "s"}`
     : hasFolders
      ? `${m.grants.length} share${m.grants.length === 1 ? "" : "s"}`
      : `${m.grants.length} agent${m.grants.length === 1 ? "" : "s"}`;
    header.append(title, node("p", "", m.owner ? `Shared by ${m.owner} · ${countLabel}` : countLabel));
    parts.push(header, ...machineNodes);
   }
   if (searching && parts.length === 0) {
    const empty = await message("magnifyingglass", "No matching agents", `No shared agents match "${query.trim()}".`);
    empty.dataset.testid = "guest-search-empty";
    parts.push(empty);
   }
   if (switchError) {
    const err = node("p", "guest-switch-error", switchError);
    err.setAttribute("role", "alert");
    parts.push(err);
   }
   const owners = [...new Set(machines.map(m => m.owner).filter(Boolean))];
   // GuestShellStyle.note, 18 below; neutral here (no colour-coded cards).
   const note = node("p", "guest-home-note", owners.length === 1
    ? `You can see only the agents ${owners[0]} shares with you.`
    : "You can see only the agents shared with you.");
   parts.push(note);
   if (version !== generation) return;
   // The keyboard focus stays on its agent's row (or its share's), drawn anew.
   const active = document.activeElement as HTMLElement | null;
   const held = active?.dataset.shareId && navigation.contains(active) ? active.dataset : null;
   navigation.replaceChildren(...parts);
   if (held) parts.find(item => item.dataset.shareId === held.shareId && item.dataset.paneId === held.paneId)?.focus({ preventScroll: true });
   for (const selectedRow of activeNodes) {
    if (selectedRow.classList.contains("selected")) {
     const surface = node("div", "row-selection");
     surface.setAttribute("aria-hidden", "true"); selectedRow.prepend(surface);
     paintShape(surface, { radius: parseFloat(getComputedStyle(selectedRow).getPropertyValue("--radius-selection")), fill: "var(--color-surface-raised)" });
    }
   }
   await deps.placeInitials(navigation);
  })();
  if (selected !== "settings" || !options.settings) return;
  // GuestSettingsView (App/GuestSettingsView.swift 19-89). sharedAgentCard (90-121) is the
  // owner Settings' machine card (settings.ts): the 60 pt disc, the name, who shared it and
  // the machine.
  const card = node("div", "settings-machine-card");
  const disc = node("span", "settings-machine-disc", (displayTitle.trim()[0] ?? "?").toUpperCase());
  disc.style.setProperty("--disc-size", "var(--size-machine-card-avatar)"); disc.setAttribute("aria-hidden", "true");
  const lines = node("div", "settings-machine-card-lines");
  lines.append(node("span", "settings-machine-card-name", displayTitle), node("span", "settings-machine-card-status", `Shared by ${access.ownerName}`), node("span", "settings-machine-version", access.machineLabel));
  card.append(disc, lines);
  const body = node("div", "settings-page-body");
  // The HerdrUp account (herdrupAccount.ts HerdrUpAccountPanel), in the browser guest only, once
  // the account service offers web sign-in here: the desktop's guest mode has it in its own Settings.
  const account = options.account?.() ?? null;
  const accountPart: HTMLElement[] = [];
  if (account) {
   const accountCard = node("div", "guest-card guest-settings-card guest-account"); accountCard.append(account);
   accountPart.push(node("h3", "guest-settings-section", ACCOUNT_TITLE), accountCard);
  }
  // The account's shares (sharedWithYou.ts sharedSection, the browser guest's: web/main.ts): every
  // share in reach from here, each opening in place of this one. It shows and hides itself.
  const shared = options.shared?.() ?? null;
  body.append(card, ...accountPart, ...(shared ? [shared] : []), ...shareDetails(guest));
  settings.replaceChildren(node("h1", "settings-page-title", "Settings"), body);
 }

 /** The share's own settings (GuestSettingsView.swift 30-89): who shared what, this device's
  *  key to compare, and Leave share. */
 function shareDetails(guest: GuestState): HTMLElement[] {
  const access = guest.access, id = grantKey(access);
  const keyValue = (key: string, value: string, mono = false) => {
   const item = node("div", "guest-key-value"); item.append(node("dt", "", key), node("dd", mono ? "mono" : "", value)); return item;
  };
  const shared = node("dl", "guest-card guest-settings-card");
  const targetTitle = shareDisplayTitle(access);
  shared.append(keyValue("Machine", access.machineLabel), keyValue("Shared by", access.ownerName), keyValue(access.folderID ? "Folder" : "Agent", targetTitle, !access.folderID), keyValue("You appear as", access.guestName, true));
  const notificationPart: HTMLElement[] = [];
  if (options.muteToggle ?? !webGuest) {
   const muteKey = guestShareMuteKey(id);
   const notifications = node("div", "settings-group");
   const muteRow = node("label", "settings-row settings-notification-toggle");
   const muteInput = node("input", "settings-switch");
   muteInput.type = "checkbox";
   muteInput.setAttribute("role", "switch");
   muteInput.setAttribute("aria-label", "Mute notifications");
   muteInput.dataset.testid = "guest-mute-toggle";
   muteInput.disabled = true;
   muteRow.append(node("span", "settings-row-label", "Mute notifications"), muteInput);
   notifications.append(muteRow);
   void Desk.paneMuted(muteKey).then(muted => {
    muteInput.checked = muted;
    muteInput.disabled = false;
   }, () => {
    muteInput.disabled = false;
   });
   muteInput.onchange = () => {
    const next = muteInput.checked;
    muteInput.disabled = true;
    void Desk.setPaneMuted(muteKey, next).catch(() => {
     muteInput.checked = !next;
    }).finally(() => {
     muteInput.disabled = false;
    });
   };
   notificationPart.push(
    node("h3", "guest-settings-section", "Notifications"), notifications,
    node("p", "guest-settings-note", "Silence notifications from this share on this device."),
   );
  }
  const device = node("div", "guest-card guest-settings-card guest-device-key");
  const fingerprint = node("span", "", guest.fingerprint || "Unavailable"); fingerprint.dataset.testid = "guest-settings-fingerprint";
  device.append(node("span", "", "Device key"), fingerprint);
  const leave = node("button", "guest-leave button-secondary button-large", "Leave share"); leave.type = "button"; leave.dataset.testid = "guest-leave";
  const words = leaveWords(access);
  leave.onclick = () => confirmLeave(words.title, words.message, "Leave share", id);
  return [node("h3", "guest-settings-section", "Shared with you"), shared,
   ...notificationPart,
   node("h3", "guest-settings-section", "This device"), device,
   node("p", "guest-settings-note", `${access.ownerName} sees the same key next to your name, so you can compare them.`), leave,
   node("p", "guest-settings-note guest-leave-note", words.note)];
 }

 /** The share's page for the app's own Settings (settings.ts, the desktop's guest mode). */
 function shareSettings(guest: GuestState, connectOwn?: () => void): ShareSettings {
  const access = guest.access, title = shareDisplayTitle(access);
  return {
   key: JSON.stringify([access.endpoint.hostID, access.guestID, title, access.folderID, access.ownerName, access.machineLabel, access.guestName, guest.fingerprint, !!connectOwn]),
   agentName: title, ownerName: access.ownerName, machineLabel: access.machineLabel, connectOwn,
   details: () => { const wrap = node("div", "guest-settings guest-share-details"); wrap.append(...shareDetails(guest)); return wrap; },
  };
 }
 return {
  update,
  shareSettings,
  setQuery(query: string) {
   if (searchQuery === query) return;
   searchQuery = query;
   last = "";
   rerender();
  },
  setShares(machines: readonly SharedMachine[]) {
   allShares = machines;
   last = "";
   rerender();
  },
 };
}

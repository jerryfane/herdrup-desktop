import { Desk } from "./mygo";
import type { PeerSummary, SavedMachineStatus, SharedLink } from "./mygo";
import { guestOwnerName } from "./guestInviteModel";
import { errorText } from "./errors";
import { decodeGuestList } from "./guestList";
import type { Glyph } from "./herdrupAccount";
import { deskOffers, federatedMachines } from "./shellModel";
import { dialogShell, footerButton } from "./overlay";
import { openMenu } from "./menu";
import { motionMode, motionSeconds, SPEC } from "./motion";

type Machine = { alias: string; label: string };
type Grant = {
  terminal_id?: string;
  agent_name?: string | null;
  agent_kind?: string | null;
  folder_id?: string | null;
  folder_name?: string | null;
  folder_members?: string[] | null;
  folder_deleted?: boolean | null;
};
/** guest.list's devices[] (herdr GuestDeviceInfo): a device the person added to an account-bound
 *  share after the one that accepted it, removed ones included. */
type Device = { fingerprint: string; device?: string; added_ms?: number; last_seen_ms?: number | null; removed?: boolean };
/** guest.list's guests[] (herdr GuestInfo). An older herdr sends no person, account_bound nor
 *  devices. */
export type Guest = {
  guest_id: string; name: string; grant?: Grant; revoked?: boolean; share_gram?: boolean; created_ms?: number; last_seen_ms?: number | null;
  fingerprint?: string; device?: string; account_bound?: boolean; person?: string; devices?: Device[];
};
type Invite = { invite_id: string; name: string; grant?: Grant; share_gram?: boolean; created_ms?: number; expires_ms?: number; used_by?: string };
type Entry = { event: string; guest_id?: string; name?: string; pane?: string; folder_id?: string; agent_name?: string; ts_ms: number; fingerprint?: string; text?: string; method?: string; file?: { name?: string; size?: number } };
type Listing = { guests?: Guest[]; invites?: Invite[]; link?: { state: string; last_error?: string } };
/** One step of ending shares; what names it when it fails. */
type Stop = { what: string; run: () => Promise<void> };
type Result = { machine: Machine; listing?: Listing; entries?: Entry[]; error?: string; auditError?: string; missingFeature?: boolean };

/** One device of a person on one machine: the devices their shares there admit now. */
export interface PersonDevice { fingerprint: string; name: string; addedMs: number; lastSeenMs: number | null }
/** Everyone one person shares on one machine (herdr's `person`: their HerdrUp account on that
 *  host when account-bound, else the one device's fingerprint). Never grouped across machines. */
export interface Person { id: string; name: string; accountBound: boolean; guests: Guest[]; devices: PersonDevice[]; lastSeenMs: number | null }

/** A link not opened yet: its chat part, its AI app part, or both while neither is used. */
interface UnopenedLink { chat?: { machine: Machine; invite: Invite }; app?: SharedLink; text: string; createdMs: number }
/** Everything shared under one name, on every machine: chat by person and machine, guests of an
 *  older herdr (ungrouped), connected AI apps, and links not opened yet. */
interface Sharer {
  name: string; chats: { machine: Machine; person: Person }[]; ungrouped: { machine: Machine; guest: Guest }[];
  apps: SharedLink[]; unopened: UnopenedLink[]; lastUsedMs: number | null;
}

const latest = (a: number | null, b: number | null | undefined) => b == null ? a : a === null ? b : Math.max(a, b);

/** herdr's admission rule (store.rs admits_fingerprint), resolved once per share: the fingerprints
 *  it admits, the accepting device's and the added ones', less any a removed entry names wherever
 *  that entry sits. The page's devices and a removal's targets both look devices up in it. */
function admittedFingerprints(guest: Guest): Set<string> {
  const admitted = new Set<string>(), removed = new Set<string>();
  if (guest.fingerprint) admitted.add(guest.fingerprint);
  for (const d of guest.devices ?? []) (d.removed ? removed : admitted).add(d.fingerprint);
  for (const fingerprint of removed) admitted.delete(fingerprint);
  return admitted;
}

/** The devices guest admits now (admittedFingerprints), as the page shows them: the one that
 *  accepted, then the ones added. The accepting device has no activity of its own on the wire: the
 *  share's last_seen_ms is any of its devices', so it stays the person's. */
function admitted(guest: Guest): Map<string, PersonDevice> {
  const admits = admittedFingerprints(guest), out = new Map<string, PersonDevice>();
  if (guest.fingerprint && admits.has(guest.fingerprint)) out.set(guest.fingerprint, { fingerprint: guest.fingerprint, name: guest.device || "A device", addedMs: guest.created_ms ?? 0, lastSeenMs: null });
  for (const d of guest.devices ?? []) {
    if (admits.has(d.fingerprint)) out.set(d.fingerprint, { fingerprint: d.fingerprint, name: d.device || "A device", addedMs: d.added_ms ?? 0, lastSeenMs: d.last_seen_ms ?? null });
  }
  return out;
}

/** A device removal's targets: person's live shares on one machine that admit the device, in the
 *  order listed. */
type RemovalTarget = { guestID: string; agent: string };
function removalTargets(guests: readonly Guest[], person: string, fingerprint: string): RemovalTarget[] {
  return guests.filter(guest => !guest.revoked && guest.person === person && admittedFingerprints(guest).has(fingerprint)).map(guest => ({ guestID: guest.guest_id, agent: agentName(guest) }));
}
const sameTargets = (a: readonly RemovalTarget[], b: readonly RemovalTarget[]) =>
  a.length === b.length && a.every(target => b.some(other => other.guestID === target.guestID));

/** One machine's live guests by person (o1's PEOPLE), latest active first; `ungrouped` are the
 *  guests of an older herdr, which names no person: they keep a row each. */
export function sharePeople(guests: readonly Guest[]): { people: Person[]; ungrouped: Guest[] } {
  // Per person: their row, and their devices by fingerprint (a device on several shares is one).
  const people = new Map<string, { person: Person; devices: Map<string, PersonDevice> }>(), ungrouped: Guest[] = [];
  for (const guest of guests) {
    if (guest.revoked) continue;
    if (!guest.person) { ungrouped.push(guest); continue; }
    let entry = people.get(guest.person);
    if (!entry) people.set(guest.person, entry = { person: { id: guest.person, name: guest.name, accountBound: false, guests: [], devices: [], lastSeenMs: null }, devices: new Map() });
    const { person, devices } = entry;
    person.guests.push(guest);
    person.accountBound ||= !!guest.account_bound;
    person.lastSeenMs = latest(person.lastSeenMs, guest.last_seen_ms);
    for (const device of admitted(guest).values()) {
      const same = devices.get(device.fingerprint);
      if (!same) { devices.set(device.fingerprint, device); continue; }
      same.addedMs = Math.min(same.addedMs, device.addedMs);
      same.lastSeenMs = latest(same.lastSeenMs, device.lastSeenMs);
    }
  }
  const grouped = [...people.values()].map(({ person, devices }) => {
    // Named as their latest share names them; devices in the order they were added.
    person.name = person.guests.reduce((a, b) => (b.created_ms ?? 0) > (a.created_ms ?? 0) ? b : a).name;
    person.devices = [...devices.values()].sort((a, b) => a.addedMs - b.addedMs);
    for (const device of person.devices) person.lastSeenMs = latest(person.lastSeenMs, device.lastSeenMs);
    return person;
  });
  return { people: grouped.sort((a, b) => (b.lastSeenMs ?? 0) - (a.lastSeenMs ?? 0)), ungrouped };
}

type SharedChats = { machine: Machine; people: Person[]; ungrouped: Guest[]; invites: Invite[] }[];
/** Groups all shares by the person's name. A connection no share is known for (untied) counts only
 *  under a name something else is shared with: it may be the owner's own app. complete: every
 *  machine answered, so a chat link that isn't listed was opened. */
function sharersByName(machines: SharedChats, links: readonly SharedLink[], complete: boolean): Sharer[] {
  const sharers = new Map<string, Sharer>();
  const of = (name: string) => {
    let sharer = sharers.get(name);
    if (!sharer) sharers.set(name, sharer = { name, chats: [], ungrouped: [], apps: [], unopened: [], lastUsedMs: null });
    return sharer;
  };
  for (const { machine, people, ungrouped } of machines) {
    for (const person of people) { const sharer = of(person.name); sharer.chats.push({ machine, person }); sharer.lastUsedMs = latest(sharer.lastUsedMs, person.lastSeenMs); }
    for (const guest of ungrouped) { const sharer = of(guest.name); sharer.ungrouped.push({ machine, guest }); sharer.lastUsedMs = latest(sharer.lastUsedMs, guest.last_seen_ms); }
  }
  const expires = (ms?: number) => ms ? `, expires ${day(ms)}` : "";
  // A recorded link may be unopened as well: with an unopened chat part, cancelling ends both.
  const waiting = new Map(links.filter(link => link.open).map(link => [link.id, link])), cancelled = new Set<SharedLink>();
  for (const { machine, invites } of machines) for (const invite of invites) {
    const link = links.find(link => link.guestInviteId === invite.invite_id), app = link?.open || link?.recorded ? link : undefined;
    if (app) { waiting.delete(app.id); cancelled.add(app); }
    of(invite.name).unopened.push({ chat: { machine, invite }, app, createdMs: invite.created_ms ?? 0,
      text: `Link not opened${link && !link.open ? " in the browser" : ""} yet${expires(invite.expires_ms)}${app?.recorded ? ". Sign in to the HerdrUp account you shared it with to see if an AI app uses it" : ""}` });
  }
  for (const app of waiting.values()) of(app.name).unopened.push({ app, createdMs: app.createdMs, text: `Link not opened${app.guestInviteId ? " in an AI app" : ""} yet${expires(app.expiresMs)}${app.guestInviteId && !complete ? ". Its chat part couldn't be checked" : ""}` });
  const connected = links.filter(link => !link.open && !cancelled.has(link));
  for (const link of [...connected.filter(link => link.known), ...connected.filter(link => !link.known)]) {
    if (!link.known && !sharers.has(link.name)) continue;
    const sharer = of(link.name); sharer.apps.push(link); sharer.lastUsedMs = latest(sharer.lastUsedMs, link.lastUsedMs);
  }
  return [...sharers.values()];
}
const hasAccess = (sharer: Sharer) => sharer.chats.length + sharer.ungrouped.length + sharer.apps.length > 0;
/** A connection only its name puts under a person: Stop sharing ends it only when ticked. */
const untied = (link: SharedLink) => !link.known && !link.open;
const appName = (link: SharedLink) => link.clientName ? `AI app (${link.clientName})` : "AI app";
/** How a person uses what is shared: "Chat", "AI app (Claude)". */
const ways = (sharer: Sharer) => [...new Set([...(sharer.chats.length || sharer.ungrouped.length ? ["Chat"] : []), ...sharer.apps.map(appName)])].join(" · ");

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = ""): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag); node.className = cls; node.textContent = text; return node;
}
function button(label: string, action: () => void) { const node = el("button", "settings-guest-action", label); node.type = "button"; node.onclick = action; return node; }
function group(title: string, rows: HTMLElement[]) {
  const section = el("section", "settings-section"), card = el("div", "settings-group"); card.append(...rows); section.append(el("h2", "settings-section-label", title), card); return section;
}
function note(text: string) { return el("p", "settings-guest-note", text); }
function age(seconds: number) { const n = Math.max(0, Math.floor(seconds)); return n < 60 ? "just now" : n < 3600 ? `${Math.floor(n / 60)} min ago` : n < 86400 ? `${Math.floor(n / 3600)} h ago` : `${Math.floor(n / 86400)} d ago`; }
function clock(ms: number) {
  const date = new Date(ms), today = date.toDateString() === new Date().toDateString();
  return date.toLocaleString("en-US", { ...(today ? {} : { month: "short", day: "numeric" }), hour: "2-digit", minute: "2-digit", hour12: false });
}
function day(ms: number) { return new Date(ms).toLocaleDateString("en-GB", { day: "numeric", month: "short" }); }
/** "active now" within 5 minutes, else how long ago; null: never connected. */
function seen(ms: number | null): { text: string; active: boolean } | null {
  if (ms === null) return null;
  const seconds = Math.max(0, (Date.now() - ms) / 1000);
  return seconds <= 300 ? { text: "active now", active: true } : { text: age(seconds), active: false };
}
/** A presence line: the dot (green while active) and what it says, by default when last seen. */
function presence(ms: number | null, suffix = "", text?: string) {
  const line = el("div", "settings-guest-presence"), dot = el("span", "settings-status-dot"), last = seen(ms);
  dot.dataset.state = last?.active ? "reachable" : "unreachable";
  line.append(dot, document.createTextNode(text ?? (last?.text ?? "not connected yet") + suffix)); return line;
}
function initial(name: string) { const node = el("span", "settings-account-identity", Array.from(name)[0]?.toUpperCase() || "?"); node.setAttribute("aria-hidden", "true"); return node; }
const isFolderGrant = (grant?: Grant) => Boolean(grant?.folder_id);
/** A grant's own name: the folder's (its id while herdr gave none) or the agent's. */
const grantTitle = (grant?: Grant) => grant?.folder_id ? grant.folder_name || grant.folder_id : grant?.agent_name || "An agent";
/** A grant inside a sentence or list (GuestPeopleText.grantLabel): "folder ops" or the agent's name. */
const grantLabel = (grant?: Grant) => isFolderGrant(grant) ? `folder ${grantTitle(grant)}` : grantTitle(grant);
/** What a folder grant holds now (GuestPersonPage.swift): deleted, empty, the first three members,
 *  or just "Folder" when herdr didn't say (absent folder_members is unknown, never empty). */
export const grantFolderDetail = (grant?: Grant): string | null => {
  if (!isFolderGrant(grant)) return null;
  if (grant!.folder_deleted) return "Folder deleted";
  const members = grant!.folder_members;
  if (!Array.isArray(members)) return "Folder";
  if (members.length === 0) return "Empty folder";
  const preview = members.slice(0, 3).join(", ") + (members.length > 3 ? ` +${members.length - 3}` : "");
  return `${members.length} agent${members.length === 1 ? "" : "s"}: ${preview}`;
};
const agentName = (guest: Guest) => grantLabel(guest.grant);
/** What a device removal holds busy: one person's device (another person on the same device is
 *  apart), with key's machine and scope. */
const deviceID = (person: Person, device: PersonDevice) => "device:" + JSON.stringify([person.id, device.fingerprint]);
/** A device's glyph, from the name herdr keeps for it ("iPhone", "Chrome on macOS", "MacBook"). */
function deviceGlyph(name: string) {
  return /iphone/i.test(name) ? "iphone" : /ipad/i.test(name) ? "ipad" : /browser|chrome|safari|firefox|edge/i.test(name) ? "globe"
    : /mac|laptop/i.test(name) ? "laptopcomputer" : "desktopcomputer";
}
/** The name of the share's device with this fingerprint, removed or not: one the person added
 *  (listed devices), else the one that accepted the share. */
function deviceName(guest: Guest, fingerprint: string): string | undefined {
  return guest.devices?.find(d => d.fingerprint === fingerprint)?.device || (guest.fingerprint === fingerprint ? guest.device : undefined);
}

export class GuestSettings {
  readonly root = el("section", "settings-guests");
  private content = el("div");
  private owner: HTMLElement;
  private token = "";
  private machines: Machine[] = [{ alias: "", label: "Home box" }];
  private results: Result[] = [];
  private generation = 0;
  private loaded = false;
  private modal: HTMLDialogElement | null = null;
  private pending = new Map<string, { value: boolean }>();
  private running = new Set<string>();
  private revoking = new Set<string>();
  /** The AI app parts of the shares (Desk.sharedLinks, this app only), loaded apart from the guests. */
  private links: SharedLink[] = [];
  /** The chats and the links shown are of one load, of all machines. Before that a link's state can
   *  be wrong, and ending a share would leave a part of it out. */
  private ready = false;
  private linksError = "";
  /** Why AI apps can be missing though their list loaded; "" when all are here. */
  private linksNote = "";
  /** Why machines may lack one: null while settings.ts still loads them, "" when it has all. */
  private machinesProblem: string | null = null;
  /** The agents a connected AI app has now, by link id, where every machine of it answered. */
  private linkAgents = new Map<string, string[]>();
  /** The person page open (o2), by the person's name. */
  private open: string | null = null;
  private slide: "push" | "pop" | null = null;
  /** The page settings.ts was last told (paged): a person's name, or null for the list. */
  private shown: string | null = null;
  /** Closes the device menu this view opened (and its listeners); null while none is open. */
  private closeMenu: (() => void) | null = null;
  /** Moves on whenever this view's dialogs close for another page or dialog (closeDialogs): a
   *  device removal's recheck asks again only while it hasn't. */
  private attempt = 0;
  /** The device Manage buttons shown, by busy key (deviceID): a removal that sends nothing frees
   *  its button without drawing the page anew. */
  private deviceControls = new Map<string, HTMLButtonElement>();
  /** paged names the page shown: a person's name on their page, null on the list (settings.ts
   *  titles the page with it). */
  constructor(private report: (message: unknown) => void, private summarize: (value: string, header: string) => void,
    private glyph: Glyph, private paged: (title: string | null) => void = () => {}) {
    const input = el("input", "text-input"); input.placeholder = "Your name"; input.setAttribute("aria-label", "Your name"); input.autocomplete = "name";
    const explanation = el("p", "settings-row-subtitle");
    let saved = ""; try { saved = localStorage.getItem("guest.ownerName") ?? ""; } catch { /* empty until a name can be saved */ }
    input.value = saved;
    const describe = () => {
      explanation.textContent = `Shown on new links as “Shared by ${guestOwnerName(input.value) ?? "you"}”.`;
    };
    input.oninput = () => { try { localStorage.setItem("guest.ownerName", input.value); saved = input.value; } catch (error) { input.value = saved; this.report(error); } describe(); };
    describe(); const owner = el("div", "settings-guest-owner"); owner.append(input, explanation);
    this.owner = group("YOUR NAME", [owner]);
    this.root.append(this.content, this.owner); this.render();
  }
  setScope(token: string) {
    if (token === this.token) return;
    this.closeDialogs(); this.token = token; this.generation++; this.results = []; this.loaded = false; this.open = null;
    this.links = []; this.linkAgents.clear(); this.linksError = ""; this.linksNote = ""; this.ready = false;
    this.pending.clear(); this.running.clear(); this.revoking.clear(); this.render();
    if (token) void this.refresh();
  }
  /** problem: why this list may lack a machine, null while it is still loading. */
  setMachines(localLabel: string, saved: SavedMachineStatus[], peers: PeerSummary[], problem: string | null) {
    const machines = federatedMachines(localLabel, saved, peers), same = JSON.stringify(machines) === JSON.stringify(this.machines);
    if (same && problem === this.machinesProblem) return;
    this.machinesProblem = problem;
    if (!same) { this.machines = machines; this.ready = false; }
    this.render(); if (!same && this.token) void this.refresh();
  }
  /** What is shown is whole, or says what is missing: only then can a share be ended. */
  private get usable() { return this.ready && this.machinesProblem !== null; }
  closeDialogs() { this.attempt++; this.modal?.close(); this.closeMenu?.(); }
  /** Back to the list from a person's page; false when the list shows already. */
  back(): boolean { if (!this.open) return false; this.open = null; this.slide = "pop"; this.closeDialogs(); this.render(); return true; }
  private playSlide() {
    const dir = this.slide;
    if (!dir) return;
    this.slide = null;
    const mode = motionMode();
    if (mode === "still") return;
    if (mode === "reduced") {
      this.content.animate?.([{ opacity: 0 }, { opacity: 1 }], { duration: SPEC.fade.duration, easing: "ease-out" });
      return;
    }
    const dx = dir === "push" ? 18 : -18;
    this.content.animate?.(
      [{ opacity: 0, transform: `translateX(${dx}px)` }, { opacity: 1, transform: "none" }],
      { duration: Math.round((motionSeconds("quick") || 0.18) * 1000), easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
    );
  }
  /** Tells settings.ts the page shown when it changes. */
  private title(name: string | null) { if (name !== this.shown) { this.shown = name; this.paged(name); } }
  private async refresh() {
    // A menu open now would act on rows the refresh is about to replace (render closes one opened
    // meanwhile).
    this.closeMenu?.();
    const token = this.token, at = ++this.generation, current = () => token === this.token && at === this.generation;
    const chats = Promise.all(this.machines.map(async machine => {
      try { return { ...JSON.parse(await Desk.settingsGuestMachine(token, machine.alias)), machine } as Result; }
      catch (error) { return { machine, error: errorText(error) } as Result; }
    }));
    const offered = deskOffers("sharedLinks", "stopSharedLink");
    const asked = (offered ? Desk.sharedLinks() : Promise.resolve({ links: [], signedIn: false }))
      .then(({ links, signedIn }) => ({ links, failure: "", lacks: signedIn ? "" : offered ? "Sign in to HerdrUp to see AI apps shared from another computer." : "AI apps show only in the HerdrUp app." }),
        (error: unknown) => ({ links: null, failure: errorText(error), lacks: "" }));
    if (!this.loaded) { // the people show without waiting for the gateway
      const results = await chats;
      if (!current()) return;
      this.results = results; this.loaded = true; this.render();
    }
    const [results, { links, failure, lacks }] = await Promise.all([chats, asked]);
    if (!current()) return;
    this.results = results; this.links = links ?? this.links; this.linksError = failure; this.linksNote = lacks; this.ready = true; this.render();
    void this.loadAgentNames(current);
  }
  private async loadAgentNames(current: () => boolean) {
    let changed = false;
    await Promise.all(this.sharers().flatMap(sharer => sharer.apps).map(async link => {
      try {
        const { machines: states } = await Desk.mcpConnectionEditState(link.machines);
        if (!current() || !states.length || states.some(state => state.offline || state.revoked || state.error)) return;
        const names = states.flatMap(state => state.agents.filter(agent => state.grantedTerminalIds.includes(agent.terminalId)).map(agent => agent.name || agent.title || "An agent"));
        if (names.length && names.join("\n") !== this.agentsOf(link).join("\n")) { this.linkAgents.set(link.id, names); changed = true; }
      } catch { /* the names from when it was shared stay */ }
    }));
    if (changed && current()) this.render();
  }
  private agentsOf(link: SharedLink) { return this.linkAgents.get(link.id) ?? link.agents; }
  /** "alpha, beta on hetzner", or how many agents where no name is known. */
  private linkDetail(link: SharedLink) {
    const count = link.machines.reduce((sum, machine) => sum + machine.agent_count, 0);
    const machines = link.machines.map(machine => machine.machine_label).filter(Boolean).join(", ");
    return (this.agentsOf(link).join(", ") || `${count} agent${count === 1 ? "" : "s"}`) + (machines ? ` on ${machines}` : "");
  }
  /** The machines whose shared access couldn't be read; an older one without sharing has none. */
  private failures(): Result[] {
    const failed = this.results.filter(result => result.error && (!result.machine.alias || !result.missingFeature));
    return this.machinesProblem ? [...failed, { machine: { alias: "?", label: "other machines" }, error: this.machinesProblem }] : failed;
  }
  private sharers() {
    const now = Date.now();
    return sharersByName(this.results.map(({ machine, listing }) => ({ machine, ...sharePeople(listing?.guests ?? []),
      invites: (listing?.invites ?? []).filter(invite => !invite.used_by && (invite.expires_ms === undefined || invite.expires_ms > now)) })),
    this.links.filter(link => !link.open || !link.expiresMs || link.expiresMs > now), this.usable && !this.failures().length);
  }
  /** machine null: a change of the person's name or of an AI app part, on no one machine. */
  private key(machine: Machine | null, id: string) { return JSON.stringify([this.token, machine && machine.alias, id]); }
  private render() {
    // Rendering replaces every row, the device menu's anchor among them: the menu it opened goes
    // with it (it would act on the shares it was opened for, not the ones now shown).
    this.closeMenu?.(); this.deviceControls.clear();
    const sharers = this.sharers(), people = sharers.filter(hasAccess).sort((a, b) => (b.lastUsedMs ?? 0) - (a.lastUsedMs ?? 0));
    const unopened = sharers.filter(sharer => !hasAccess(sharer)).flatMap(({ name, unopened }) => unopened.map(link => ({ name, link }))).sort((a, b) => b.link.createdMs - a.link.createdMs);
    const failures = this.failures();
    const summary: string[] = [], count = people.length, waiting = `${unopened.length} unopened link${unopened.length === 1 ? "" : "s"}`;
    const allShares = people.flatMap(sharer => [...sharer.chats.flatMap(({ machine, person }) => person.guests.map(guest => ({ machine, guest }))), ...sharer.ungrouped]);
    if (count) summary.push(`${count} ${count === 1 ? "person" : "people"}`);
    if (allShares.length) {
      const agents = new Set(allShares.filter(({ guest }) => !isFolderGrant(guest.grant))
        .map(({ machine, guest }) => JSON.stringify([machine.alias, guest.grant?.terminal_id ?? guest.grant?.agent_name ?? ""])));
      const folders = new Set(allShares.filter(({ guest }) => isFolderGrant(guest.grant))
        .map(({ machine, guest }) => JSON.stringify([machine.alias, guest.grant?.folder_id ?? ""])));
      if (folders.size) summary.push(`${folders.size} folder${folders.size === 1 ? "" : "s"}`);
      if (agents.size || !folders.size) summary.push(`${agents.size} agent${agents.size === 1 ? "" : "s"}`);
    }
    if (unopened.length) summary.push(waiting);
    // The page header keeps the full summary; the index row names people first, then
    // links (HerdrApp.swift 8171-8177, GuestAccessSettings.swift 59-74).
    const header = !this.loaded ? "" : summary.length ? summary.join(" · ")
      : failures.some(result => !result.machine.alias) ? "Unavailable" : "Nobody yet";
    this.summarize(count ? `${count} ${count === 1 ? "person" : "people"}`
      : unopened.length ? waiting : header, header);
    const open = people.find(sharer => sharer.name === this.open);
    if (open) { this.renderPerson(open); return; }
    this.open = null; this.title(null);
    this.owner.hidden = false;
    const peopleRows: HTMLElement[] = [
      // An older herdr's guest with nothing else under the name keeps the one row with Revoke.
      ...people.flatMap((sharer): HTMLElement[] => sharer.chats.length + sharer.apps.length + sharer.unopened.length ? [this.personRow(sharer)] : sharer.ungrouped.map(({ machine, guest }) => this.guestRow(machine, guest))),
      ...unopened.map(({ name, link }) => this.unopenedRow(name, link)),
    ];
    if (!peopleRows.length) peopleRows.push(note(!this.token ? "Connect to a home box to manage shared access." : !this.usable ? "Loading…" : failures.length || this.linksError ? "Shared access could not be loaded from every machine." : "Nobody has access. Share an agent from its ••• menu."));
    this.content.replaceChildren(group("PEOPLE", peopleRows));
    if (this.linksError) this.content.append(note(`Couldn't load who uses AI apps: ${this.linksError}`));
    if (this.linksNote && sharers.length) this.content.append(note(this.linksNote));
    for (const result of failures) this.content.append(note(`${result.machine.label}: ${result.error}`));
    for (const result of this.results) if (result.listing?.link?.state === "retrying") this.content.append(note(`Relay link on ${result.machine.label} is retrying${result.listing.link.last_error ? ": " + result.listing.link.last_error : ""}`));
    const logRows: HTMLElement[] = this.results.filter(result => result.auditError).map(result => note(`Couldn't load the activity log${result.machine.alias ? " from " + result.machine.label : ""}: ${result.auditError}`));
    const log = this.results.flatMap(result => (result.entries ?? []).map(entry => ({ entry, guest: result.listing?.guests?.find(guest => guest.guest_id === entry.guest_id) }))).sort((a, b) => b.entry.ts_ms - a.entry.ts_ms);
    logRows.push(...log.map(({ entry, guest }) => this.logRow(entry, guest)));
    if (!logRows.length) logRows.push(note(!this.token ? "Connect to load the activity log." : !this.loaded ? "Loading…" : failures.length ? "The activity log is unavailable for machines whose shared access could not be loaded." : "No activity yet."));
    this.content.append(group("ACTIVITY LOG", logRows));
    const refresh = button("Refresh", () => { if (this.token) void this.refresh(); }); refresh.disabled = !this.token; this.content.append(refresh);
    this.playSlide();
  }
  /** o1: one person, opening their page. */
  private personRow(sharer: Sharer) {
    const row = el("button", "settings-guest-person settings-guest-top settings-guest-open"); row.type = "button";
    const shared = [...new Set([...sharer.chats.map(({ machine, person }) => `${person.guests.map(agentName).join(", ")} on ${machine.label}`),
      ...sharer.ungrouped.map(({ machine, guest }) => `${agentName(guest)} on ${machine.label}`), ...sharer.apps.map(link => this.linkDetail(link))])].join("; ");
    row.setAttribute("aria-label", `${sharer.name}, ${shared}, ${ways(sharer)}`);
    row.onclick = () => { this.open = sharer.name; this.slide = "push"; this.closeDialogs(); this.render(); };
    const lines = el("div", "settings-row-lines");
    lines.append(el("div", "settings-row-label", sharer.name), el("div", "settings-row-subtitle", shared), el("div", "settings-row-subtitle", ways(sharer)),
      ...sharer.unopened.map(link => el("div", "settings-row-subtitle", link.text)), presence(sharer.lastUsedMs));
    const chevron = el("span", "settings-guest-chevron", "›"); chevron.setAttribute("aria-hidden", "true");
    row.append(initial(sharer.name), lines, chevron); return row;
  }
  /** o2: a person's page: what they chat with, their AI apps, unopened links, their devices, and Stop sharing. */
  private renderPerson(sharer: Sharer) {
    const { name, chats } = sharer;
    this.title(name); this.owner.hidden = true;
    const head = el("div", "settings-guest-page-head"), back = el("button", "settings-guest-back", "‹"); back.type = "button";
    back.setAttribute("aria-label", "Back to Shared"); back.onclick = () => { this.back(); };
    const identity = el("div", "settings-guest-page-identity"), mark = initial(name); mark.classList.add("settings-guest-page-initial");
    // The share's activity is any of the person's devices': which one, the wire doesn't say.
    const last = seen(sharer.lastUsedMs);
    identity.append(mark, el("h2", "settings-guest-page-name", name), presence(sharer.lastUsedMs, "", last ? (last.active ? "Active now" : `Last active ${last.text}`) : "Not connected yet"),
      el("div", "settings-row-subtitle", ways(sharer)));
    head.append(back, identity); this.content.replaceChildren(head);
    const chatRows = [...chats.flatMap(({ machine, person }) => person.guests.map(guest => this.agentRow(machine, person, guest))), ...sharer.ungrouped.map(({ machine, guest }) => this.guestRow(machine, guest))];
    if (chatRows.length) this.content.append(group("CHAT", chatRows));
    if (sharer.apps.length) this.content.append(group("AI APPS", sharer.apps.map(link => this.appRow(sharer, link))));
    if (sharer.unopened.length) this.content.append(group("LINKS", sharer.unopened.map(link => this.unopenedRow(name, link, true))));
    if (chats.length) {
      const devices: HTMLElement[] = chats.flatMap(({ machine, person }) => person.devices.map(device => this.deviceRow(machine, person, device, chats.length > 1)));
      this.content.append(group("DEVICES", devices.length ? devices : [note("No device can open these shares now.")]));
    }
    const stop = el("button", "button-secondary button-large settings-guest-remove", "Stop sharing"); stop.type = "button";
    stop.disabled = !this.usable || this.revoking.has(this.key(null, "sharer:" + name)); stop.onclick = () => this.confirmStop(sharer, false);
    this.content.append(stop, note(`Ends everything you share with ${name}.`));
    if (this.linksError) this.content.append(note(`Couldn't load who uses AI apps: ${this.linksError}`));
    if (this.linksNote) this.content.append(note(this.linksNote));
    for (const result of this.failures()) this.content.append(note(`${result.machine.label}: ${result.error}`));
    this.playSlide();
  }
  private appRow(sharer: Sharer, link: SharedLink) {
    const row = el("div", "settings-guest-top settings-guest-invite"), lines = el("div", "settings-row-lines");
    lines.append(el("div", "settings-row-label", appName(link)), el("div", "settings-row-subtitle", this.linkDetail(link)),
      link.recorded ? el("div", "settings-row-subtitle", "Sign in to the HerdrUp account you shared it with to see if it is used.")
        : presence(link.lastUsedMs || null, "", link.lastUsedMs ? undefined : "not used yet"));
    const remove = button("Remove", () => this.confirm(`Remove ${appName(link)}?`, `${sharer.name} can no longer use ${this.linkDetail(link)} from this AI app.`, "Remove", [], () => {
      void this.act(null, "link:" + link.id, () => this.stopLink(link));
    }));
    remove.disabled = this.revoking.has(this.key(null, "link:" + link.id)); remove.setAttribute("aria-label", `Remove ${appName(link)} from ${sharer.name}`);
    row.append(initial(link.clientName || "AI"), lines, remove); return row;
  }
  private unopenedDetail({ chat, app }: UnopenedLink) {
    if (!chat) return this.linkDetail(app!);
    const { machine, invite } = chat, folderNote = grantFolderDetail(invite.grant);
    return `${isFolderGrant(invite.grant) ? `Folder ${grantTitle(invite.grant)}` : grantTitle(invite.grant)} on ${machine.label}${folderNote ? ` · ${folderNote}` : ""}${invite.share_gram ? " · Gram shared" : ""}`;
  }
  /** A link not opened yet: under the person's name in the list, by what it shares on their page. */
  private unopenedRow(name: string, link: UnopenedLink, onPage = false) {
    const row = el("div", "settings-guest-top settings-guest-invite"), lines = el("div", "settings-row-lines"), detail = this.unopenedDetail(link);
    lines.append(el("div", "settings-row-label", onPage ? detail : name), ...(onPage ? [] : [el("div", "settings-row-subtitle", detail)]), el("div", "settings-row-subtitle", link.text));
    const machine = link.chat?.machine ?? null, id = link.chat?.invite.invite_id ?? "link:" + link.app!.id;
    const cancel = button("Cancel link", () => { void this.act(machine, id, token => this.tryAll(this.unopenedStops(link, token))); });
    cancel.disabled = !this.usable || this.revoking.has(this.key(machine, id)); cancel.setAttribute("aria-label", `Cancel link for ${name}`);
    row.append(...(onPage ? [] : [initial(name)]), lines, cancel); return row;
  }
  private async stopLink(link: SharedLink) {
    await Desk.stopSharedLink(link.id, link.machines);
    this.links = this.links.filter(other => other.id !== link.id);
  }
  /** Both parts of a link. One that couldn't be looked for is said to be left, not passed over. */
  private unopenedStops({ chat, app }: UnopenedLink, token: string): Stop[] {
    const unchecked = (what: string, reason: string) => ({ what, run: () => Promise.reject(new Error(reason)) });
    const missed = this.failures().map(({ machine, error }) => `${machine.label}: ${error}`).join("; ");
    return [...(app ? [{ what: "the AI app part", run: () => this.stopLink(app) }] : this.linksError ? [unchecked("its AI app part, if it has one", this.linksError)] : []),
      ...(chat ? [{ what: "the chat link", run: () => this.cancelInvite(token, chat.machine, chat.invite.invite_id) }] : app?.guestInviteId && missed ? [unchecked("its chat part, if it is still open", missed)] : [])];
  }
  /** Cancels a chat link, and ends the chat of whoever opened it since the page was read: herdr
   *  deletes a used invite without touching the guest it became, and says it is done. */
  private async cancelInvite(token: string, machine: Machine, id: string) {
    const listing = JSON.parse(await Desk.settingsGuestList(token, machine.alias)) as Listing;
    const guest = listing.invites?.find(invite => invite.invite_id === id)?.used_by;
    if (guest) await Desk.revokeGuestAccess(token, machine.alias, guest, false);
    await Desk.revokeGuestAccess(token, machine.alias, id, true);
  }
  /** Runs every step whatever the others do, then says which failed. */
  private async tryAll(stops: Stop[]) {
    const token = this.token, failed: string[] = [];
    for (const { what, run } of stops) {
      if (token !== this.token) return;
      try { await run(); } catch (error) { failed.push(`Couldn't stop ${what}: ${errorText(error)}`); }
    }
    if (failed.length) throw new Error(failed.join("\n"));
  }
  private agentRow(machine: Machine, person: Person, guest: Guest) {
    const key = this.key(machine, guest.guest_id), sharing = this.pending.get(key)?.value ?? guest.share_gram ?? false;
    const row = el("div", "settings-guest-person"), top = el("div", "settings-guest-top"), lines = el("div", "settings-row-lines");
    const folderNote = grantFolderDetail(guest.grant), title = grantTitle(guest.grant);
    lines.append(
      el("div", "settings-row-label", title),
      el("div", "settings-row-subtitle", [...(folderNote ? [folderNote] : []), `on ${machine.label}`, ...(guest.created_ms ? [`since ${day(guest.created_ms)}`] : []), ...(sharing ? ["Gram shared"] : [])].join(" · ")),
    );
    const remove = button("Remove", () => this.confirmRevoke(machine, guest, person)); remove.disabled = this.revoking.has(key); remove.setAttribute("aria-label", `Remove ${agentName(guest)} from ${person.name}`);
    top.append(isFolderGrant(guest.grant) ? this.folderBadge() : initial(title), lines, remove);
    row.append(top, this.gramToggle(machine, guest, key, sharing)); return row;
  }
  /** A folder grant's badge: the folder symbol in the identity disc, in neutral ink. */
  private folderBadge() {
    const node = el("span", "settings-account-identity settings-guest-folder"); node.setAttribute("aria-hidden", "true");
    node.append(this.glyph("folder", 20)); return node;
  }
  private deviceRow(machine: Machine, person: Person, device: PersonDevice, named: boolean) {
    const row = el("div", "settings-guest-top settings-guest-device"), lines = el("div", "settings-row-lines");
    const added = [...(device.addedMs ? [`added ${day(device.addedMs)}`] : []), ...(named ? [`on ${machine.label}`] : [])].join(" · ");
    // An added device says when it was last active; the accepting one only when it was added.
    lines.append(el("div", "settings-row-label", device.name), device.lastSeenMs === null ? el("div", "settings-guest-presence", added) : presence(device.lastSeenMs, added ? ` · ${added}` : ""));
    row.append(this.glyph(deviceGlyph(device.name), 20), lines);
    // A plain share is its one device: Remove the person instead (herdr: guest_not_account_bound).
    if (person.accountBound) {
      const manage = el("button", "settings-guest-more"); manage.type = "button"; manage.append(this.glyph("ellipsis.circle", 22));
      const busy = this.key(machine, deviceID(person, device));
      manage.setAttribute("aria-label", `Manage ${device.name}`); manage.setAttribute("aria-haspopup", "menu"); manage.disabled = this.revoking.has(busy); this.deviceControls.set(busy, manage);
      manage.onclick = event => { event.stopPropagation(); this.deviceMenu(machine, person, device, manage); };
      row.append(manage);
    }
    return row;
  }
  /** The device's ⋯ menu (menu.ts, as the account page's): Remove…, which asks first. The one menu
   *  this view opened closes on a refresh, a navigation or a new scope. */
  private deviceMenu(machine: Machine, person: Person, device: PersonDevice, anchor: HTMLElement) {
    this.closeMenu?.();
    const remove = { label: "Remove…" };
    const menu = openMenu([remove], { trigger: anchor });
    this.closeMenu = menu.close;
    void menu.chosen.then(chosen => {
      if (this.closeMenu === menu.close) this.closeMenu = null;
      // The confirmation names the shares the page shows the device on; Confirm checks them again.
      if (chosen === remove) this.confirmRemoveDevice(machine, person, device, removalTargets(person.guests, person.id, device.fingerprint), false);
    });
  }
  /** An alert dialog (overlay.ts) with one action, Cancel focused first; listed are what goes (o3). */
  private confirm(title: string, message: string, action: string, listed: HTMLElement[], run: () => void) {
    this.closeDialogs(); const token = this.token;
    const shell = dialogShell({ kind: "alertdialog", title, description: message, cls: "settings-guest-confirm" }), modal = shell.dialog; this.modal = modal;
    const cancel = footerButton("Cancel", "secondary", () => modal.close());
    shell.footer.append(cancel, footerButton(action, "primary", () => { modal.close(); if (token === this.token) run(); }));
    if (listed.length) { const list = el("div", "settings-group settings-guest-confirm-list"); list.append(...listed); shell.add(list); }
    modal.addEventListener("close", () => { if (this.modal === modal) this.modal = null; modal.remove(); }, { once: true });
    shell.show({ initial: cancel });
  }
  /** What confirmStop lists and ends, to tell whether it changed. */
  private parts({ chats, ungrouped, apps, unopened }: Sharer) {
    return JSON.stringify([chats.map(({ machine, person }) => [machine.alias, person.id, person.guests.map(guest => guest.guest_id)]),
      ungrouped.map(({ machine, guest }) => [machine.alias, guest.guest_id]), apps.map(link => [link.id, untied(link)]),
      unopened.map(({ chat, app }) => [chat?.invite.invite_id, app?.id]), !!this.linksError, this.linksNote, this.failures().map(({ machine }) => machine.alias)]);
  }
  /** Lists every entry under the name, then ends each: one that fails doesn't keep the others.
   *  Confirm ends exactly what was listed; a list that changed meanwhile is asked again (changed). */
  private confirmStop(sharer: Sharer, changed: boolean) {
    const { name, chats, ungrouped, apps, unopened } = sharer, confirmed = this.parts(sharer);
    const line = (title: string, ...details: string[]) => {
      const row = el("div", "settings-guest-top"), lines = el("div", "settings-row-lines");
      lines.append(el("div", "settings-row-label", title), ...details.filter(Boolean).map(detail => el("div", "settings-row-subtitle", detail)));
      row.append(lines); return row;
    };
    const ticked = new Set<SharedLink>(), own = apps.some(untied);
    const choice = (link: SharedLink) => {
      const row = el("label", "settings-guest-top"), box = el("input"), lines = el("div", "settings-row-lines"); box.type = "checkbox";
      box.onchange = () => { if (box.checked) ticked.add(link); else ticked.delete(link); };
      lines.append(el("div", "settings-row-label", appName(link)), el("div", "settings-row-subtitle", this.linkDetail(link)), el("div", "settings-row-subtitle", "May be your own app. Tick it to end it too."));
      row.append(box, lines); return row;
    };
    const listed = [
      ...chats.map(({ machine, person }) => line("Chat", `${person.guests.map(agentName).join(", ")} on ${machine.label}`, person.devices.map(d => d.name).join(", "))),
      ...ungrouped.map(({ machine, guest }) => line("Chat", `${agentName(guest)} on ${machine.label}`)),
      ...apps.map(link => untied(link) ? choice(link) : line(appName(link), this.linkDetail(link))),
      ...unopened.map(link => line(link.text, this.unopenedDetail(link))),
      ...(this.linksError ? [note(`Couldn't check AI apps: ${this.linksError}. Any that aren't listed here keep their access.`)] : []),
      ...(this.linksNote ? [note(`${this.linksNote} Any that aren't listed here keep their access.`)] : []),
      ...this.failures().map(({ machine, error }) => note(`Couldn't check ${machine.label}: ${error}. Anything shared there that isn't listed here stays shared.`)),
    ];
    this.confirm(`Stop sharing with ${name}?`, `${changed ? "This list just changed. " : ""}${name} loses all of this right away${own ? ", except what you leave unticked" : ""}, and open sessions close. To come back, ${name} needs a new link.`, "Stop sharing", listed, () => {
      if (!this.usable) { this.report(new Error(`What you share with ${name} is being loaded again. Nothing was stopped. Try again.`)); return; }
      const now = this.sharers().find(other => other.name === name);
      if (!now) { this.report(new Error(`${name} no longer has access. Nothing was stopped.`)); return; }
      if (this.parts(now) !== confirmed) { this.confirmStop(now, true); return; }
      void this.act(null, "sharer:" + name, token => this.tryAll([
        ...unopened.flatMap(link => this.unopenedStops(link, token)),
        ...apps.filter(link => !untied(link) || ticked.has(link)).map(link => ({ what: appName(link), run: () => this.stopLink(link) })),
        ...chats.map(({ machine, person }) => ({ what: `chat on ${machine.label}`, run: () => Desk.revokeGuestPerson(token, machine.alias, person.id) })),
        ...ungrouped.map(({ machine, guest }) => ({ what: `chat with ${agentName(guest)} on ${machine.label}`, run: () => Desk.revokeGuestAccess(token, machine.alias, guest.guest_id, false) })),
      ]));
    });
  }
  /** Removing a device asks to confirm exactly the shares named (targets); Confirm checks them
   *  (recheckRemoveDevice) before anything is sent. */
  private confirmRemoveDevice(machine: Machine, person: Person, device: PersonDevice, targets: RemovalTarget[], changed: boolean) {
    const agents = targets.map(target => target.agent).join(", ");
    this.confirm(`Remove ${device.name}?`, `${changed ? `${person.name}'s ${device.name} now has access to: ${agents}.` : `${person.name} can no longer open ${agents} on ${device.name}.`} Its open sessions close; ${person.name}'s other devices keep access.`,
      "Remove device", [], () => {
        // The device's controls wait from here through the check and the removals: one removal of
        // this person's device at a time, another person's on the same device apart.
        const key = this.key(machine, deviceID(person, device));
        if (this.revoking.has(key)) { this.report(new Error(`Already removing ${device.name}.`)); return; }
        this.revoking.add(key); this.render();
        void this.recheckRemoveDevice(machine, person, device, targets, key);
      });
  }
  /** Confirm's check, read-only, then the removals, all within one hold of key (taken at Confirm,
   *  let go in finally however it ends). The machine's shares are listed afresh (guest.list alone)
   *  on the same Settings scope; a listing that can't be read, or that decodeGuestList doesn't take
   *  as a list of shares (a field deciding targets wrongly typed included), is unreadable. Only if
   *  the device is on exactly the shares confirmed are the removals sent (each tried, failures said
   *  after, then the lists again). Otherwise nothing is sent and the device's button is freed in
   *  place; while the person's page and this confirmation are still the current ones, an
   *  unreadable listing says so, and a changed set asks again with the new shares or says
   *  the device has no access left, and lists again. Superseded (Back, another person, another
   *  confirmation), it says nothing and leaves the page as it is. */
  private async recheckRemoveDevice(machine: Machine, person: Person, device: PersonDevice, targets: RemovalTarget[], key: string) {
    const token = this.token, attempt = this.attempt;
    let sent = false;
    try {
      let fresh: Guest[] | null = null;
      try { fresh = decodeGuestList(await Desk.settingsGuestList(token, machine.alias)); }
      catch { /* not read: nothing is known of the device's access */ }
      if (token !== this.token) return;
      const now = fresh && removalTargets(fresh, person.id, device.fingerprint);
      if (now && sameTargets(now, targets)) {
        sent = true;
        const failed: string[] = [];
        for (const target of now) {
          if (token !== this.token) return;
          try { await Desk.removeGuestDevice(token, machine.alias, target.guestID, device.fingerprint); }
          catch (error) { failed.push(`Couldn't remove from ${target.agent}: ${errorText(error)}`); }
        }
        if (failed.length) throw new Error(failed.join("\n"));
        return;
      }
      if (attempt !== this.attempt || this.open !== person.name) return;
      if (!now) { this.report(new Error(`Couldn't check ${device.name}'s access. Nothing was removed. Try again.`)); return; }
      if (now.length) this.confirmRemoveDevice(machine, person, device, now, true);
      else this.report(new Error(`${person.name}'s ${device.name} no longer has access on ${machine.label}. Nothing was removed.`));
      void this.refresh();
    } catch (error) {
      if (token === this.token) this.report(error);
    } finally {
      // The device is free again: after removals the lists again; with nothing sent its button in
      // place, shown or not, without drawing the page anew.
      this.revoking.delete(key);
      if (token === this.token) {
        if (sent) await this.refresh();
        else { const control = this.deviceControls.get(key); if (control) control.disabled = false; }
      }
    }
  }
  /** A share of an older herdr (no person): today's row, Revoke and Share Gram on it. */
  private guestRow(machine: Machine, guest: Guest) {
    const row = el("div", "settings-guest-person"), top = el("div", "settings-guest-top");
    const key = this.key(machine, guest.guest_id), sharing = this.pending.get(key)?.value ?? guest.share_gram ?? false;
    const lines = el("div", "settings-row-lines"); lines.append(el("div", "settings-row-label", guest.name), el("div", "settings-row-subtitle", `${agentName(guest)} on ${machine.label}${sharing ? " · Gram shared" : ""}`));
    const seconds = guest.last_seen_ms == null ? null : Math.max(0, (Date.now() - guest.last_seen_ms) / 1000), active = seconds !== null && seconds <= 300;
    const line = el("div", "settings-guest-presence"), dot = el("span", "settings-status-dot"); dot.dataset.state = active ? "reachable" : "unreachable";
    line.append(dot, document.createTextNode(seconds === null ? "accepted · not connected yet" : active ? `active · ${age(seconds)}` : `last active ${age(seconds)}`)); lines.append(line);
    if (guest.fingerprint) lines.append(el("div", "settings-account-email", [guest.fingerprint, guest.device].filter(Boolean).join(" · ")));
    const revoke = button("Revoke", () => this.confirmRevoke(machine, guest)); revoke.disabled = this.revoking.has(key); revoke.setAttribute("aria-label", `Revoke ${guest.name}`);
    top.append(initial(guest.name), lines, revoke);
    row.append(top, this.gramToggle(machine, guest, key, sharing)); return row;
  }
  private gramToggle(machine: Machine, guest: Guest, key: string, sharing: boolean) {
    const toggle = el("label", "settings-guest-toggle"), caption = el("span", "settings-row-lines");
    const gramTarget = isFolderGrant(guest.grant) ? `agents in ${grantTitle(guest.grant)}` : guest.grant?.agent_name || "the agent";
    caption.append(el("span", "settings-row-label", "Share Gram"), el("span", "settings-row-subtitle", `${guest.name} sees what ${gramTarget} sends you, and is notified`));
    const checkbox = el("input", "settings-switch"); checkbox.type = "checkbox"; checkbox.setAttribute("role", "switch"); checkbox.checked = sharing; checkbox.setAttribute("aria-label", `Share Gram with ${guest.name}`); checkbox.disabled = this.revoking.has(key);
    checkbox.onchange = () => { this.pending.set(key, { value: checkbox.checked }); if (!this.running.has(key)) void this.sendSharing(machine, guest, key); };
    toggle.append(caption, checkbox); return toggle;
  }
  private async sendSharing(machine: Machine, guest: Guest, key: string) {
    const token = this.token; this.running.add(key);
    try {
      while (token === this.token) {
        const choice = this.pending.get(key); if (!choice) return;
        let error: unknown = null;
        try { await Desk.setGuestGramSharing(token, machine.alias, guest.guest_id, choice.value); } catch (reason) { error = reason; }
        if (token !== this.token) return;
        if (this.pending.get(key) !== choice) continue;
        await this.refresh();
        if (token !== this.token) return;
        if (this.pending.get(key) !== choice) continue;
        this.pending.delete(key); this.render();
        if (error) this.report(error); return;
      }
    } finally { this.running.delete(key); }
  }
  /** Revoke one share: from a person's page, Remove an agent (o2); on an older herdr's row, Revoke. */
  private confirmRevoke(machine: Machine, guest: Guest, person?: Person) {
    const agent = agentName(guest), run = () => { void this.act(machine, guest.guest_id, token => Desk.revokeGuestAccess(token, machine.alias, guest.guest_id, false)); };
    if (person) this.confirm(`Remove ${agent}?`, `${person.name} loses access to ${agent} on ${person.accountBound ? "every device" : "their device"} right away, and any open session closes.`, "Remove", [], run);
    else this.confirm(`Revoke ${guest.name}?`, `${guest.name} loses access to ${agent} right away, and any open session closes.`, "Revoke", [], run);
  }
  /** One change on machine (id names what it changes, so its controls wait), then the lists again.
   *  work gets the Settings scope it began in, and sends only on it. */
  private async act(machine: Machine | null, id: string, work: (token: string) => Promise<void>) {
    const token = this.token, key = this.key(machine, id); if (this.revoking.has(key)) return;
    this.revoking.add(key); this.render();
    try { await work(token); } catch (error) { if (token === this.token) this.report(error); }
    finally { this.revoking.delete(key); if (token === this.token) await this.refresh(); }
  }
  private logRow(entry: Entry, guest?: Guest) {
    const row = el("div", "settings-guest-log"), header = el("div", "settings-guest-log-header"), who = entry.name || "A guest", agent = entry.agent_name || (guest ? grantLabel(guest.grant) : undefined) || entry.pane || "the agent";
    const headlines: Record<string, string> = { prompt: `${who} → ${agent}`, upload: `${who} → ${agent}`, accepted: `${who} joined`, connected: `${who} connected`, denied: `${who} was refused`, paused: `${who} paused`, revoked: `${who} revoked`,
      device_added: `${who} added a device`, device_removed: `${who}'s device was removed` };
    header.append(el("span", "", headlines[entry.event] || `${who} ${entry.event}`), el("time", "", clock(entry.ts_ms))); row.append(header);
    const details: Record<string, string> = { accepted: "Accepted your invite", connected: `Opened ${agent}`, denied: `Blocked ${entry.method || "a request"}`, paused: `${agent} left the foreground, so the stream paused`, revoked: "Access revoked" };
    const device = entry.event === "device_added" || entry.event === "device_removed";
    // The device the entry is from, by its fingerprint, removed ones included: an account-bound
    // share has several, and herdr writes device_removed without its name.
    const named = guest && entry.fingerprint ? deviceName(guest, entry.fingerprint) : guest?.device;
    const text = entry.event === "prompt" ? entry.text || "" : entry.event === "upload" ? `${entry.file?.name || "a file"}${entry.file?.size !== undefined ? " · " + entry.file.size.toLocaleString() + " bytes" : ""}` : device ? entry.text || named || "A device" : details[entry.event];
    if (text) row.append(el("p", "settings-guest-log-body", text));
    if (entry.fingerprint) row.append(el("div", "settings-account-email", "key " + [entry.fingerprint, device ? (guest?.account_bound ? `from ${who}'s account` : "") : named].filter(Boolean).join(" · ")));
    return row;
  }
}

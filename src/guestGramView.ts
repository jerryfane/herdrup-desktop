// The guest's one Gram (themartianapp/herdrup#697, design 3B) as gram.ts draws it: the shared
// agents' snapshots (Desk.guestGramState, one per grant, their message ids "<grant>\x1f<id>")
// merged by guestGramMerge.ts into one GramSnapshot, for All agents or one agent. Pure.
import { guestGramGroups, mergeGuestGram, recipientLabels, type GuestGramGrantInfo, type GuestGramGroup, type GuestGramLane, type GuestGramMerge, type GuestGramMessage } from "./guestGramMerge";
import type { OpeningLane } from "./gramModel";
import type { GramMessage, GramSnapshot, GuestGramSnapshot, GuestGramState } from "./mygo";

export const GRANT_SEP = "\u001f";

/** A feed row with what the merge reads of it; the row names its shared agent (source), so the
 *  feed groups by agent without reading ids. */
export interface Row extends GuestGramMessage { row: GramMessage & { source: string } }

/** Only visible inboxes compete for the banner. Prefer the posting inbox on a tie. */
function feedStatus(snaps: GramSnapshot[], posting: GramSnapshot | undefined, phase: GramSnapshot["phase"], discovery?: string): string | undefined {
 let action: string | undefined, refresh: string | undefined, ack: string | undefined;
 for (const g of snaps) {
  if (g.status && g.statusKind !== "ack" && g.statusKind !== "refresh") {
   if (g === posting) return g.status;
   action ??= g.status;
  } else if (g.phase === "unavailable" || g.statusKind === "refresh") {
   // When the whole feed is unavailable, the Retry panel already explains the failure.
   if (phase === "unavailable") continue;
   const failure = g.phase === "unavailable" ? g.unavailable : g.status;
   if (failure && (!refresh || g === posting)) refresh = failure;
  } else if (g.status && (!ack || g === posting)) {
   ack = g.status;
  }
 }
 return action ?? refresh ?? discovery ?? ack;
}

export interface GuestGramView {
 /** What gram.ts draws: the merged feed, newest first, and the scope's counts and state. */
 snapshot: GramSnapshot;
 merge: GuestGramMerge<Row>;
 /** The sidebar: All agents (newest shown message, its two newest agents, the summed count). */
 all: { newest: GramMessage | null; agents: string[]; unread: number };
 groups: GuestGramGroup<Row>[];
 labelled: boolean;
 /** The shared agents with Gram, by grant id. */
 grants: Map<string, GuestGramGrantInfo>;
 /** Who the composer posts to. */
 recipient: GuestGramGrantInfo | null;
 /** Established All-agents automatic recipient (only from a loaded inbox, never a temporary pin). */
 establishedRecipient: string | null;
 /** Every shared agent's unread: the Gram tab's badge. */
 badge: number;
 /** Some shared agent shares Gram: the guest's Gram tab shows. */
 offered: boolean;
 /** In-scope opening lanes for GramOpeningTracker (one per grant in scope). */
 openingLanes: OpeningLane[];
}

const empty = (): GramSnapshot => ({
 phase: "idle", messages: [], unreadCount: 0, headSeq: 0, hasMore: false, loadingOlder: false, refreshing: false, markingAllRead: false,
 agents: [], saved: [], localMachine: "", attachments: [], sending: false, sendProgress: 0, sendProgressShown: false, draftPosted: 0, visible: false,
 gramReplySupported: false,
});

const rawID = (id: string) => id.slice(id.indexOf(GRANT_SEP) + 1);

function lane(state: GuestGramState, label: string): GuestGramLane<Row> & { info: GuestGramGrantInfo } {
 const g = state.grant;
 // The sender line reads "agent · owner" (3B), not the host's machine; a label that already
 // names the owner (same-named agents) stands alone. A folder lane carries many members: each row
 // keeps its own sender (from's name) and the folder label leads the secondary part.
 const owned = label.includes(` · ${g.owner} · `);
 const name = label, machine = owned ? "" : g.owner;
 const folderMachine = owned ? label : `${label} · ${g.owner}`;
 const messages = state.gram.messages.map(m => ({ id: rawID(m.id), createdUnixMs: m.createdUnixMs, unread: m.unread, fromAgent: m.fromAgent, row: !m.fromAgent ? { ...m, source: g.id } : g.folder ? { ...m, machine: folderMachine, source: g.id } : { ...m, name, machine, source: g.id } }));
 // Its first answer or failure is in: herdr's list came back, or Gram reported unavailable.
 const loaded = g.ready && state.gram.phase !== "loading";
 return { grant: g.id, info: { id: g.id, agent: g.agent, owner: g.owner, machine: g.machine, terminal: g.terminal, label, ...(g.folder ? { folder: true, members: g.members ?? [] } : {}) }, messages, hasMore: state.gram.hasMore, loaded };
}

/** The view of `s` for the selected grant (null: All agents), an explicit recipient pick, and
 *  the previously established All-agents recipient (kept across transient inbox refresh failures). */
export function guestGramView(
 s: GuestGramSnapshot,
 selected: string | null,
 picked: string | null = null,
 established: string | null = null,
): GuestGramView {
 // A shared agent whose first agent list hasn't come back may yet share Gram: it holds the feed
 // back (pending) until it is known; one without Gram, or failing, does not.
 const shared = s.grants.filter(g => g.grant.gram || (!g.grant.ready && !g.grant.error));
 const labels = recipientLabels(shared.map(g => ({ id: g.grant.id, agent: g.grant.agent, owner: g.grant.owner, machine: g.grant.machine, terminal: g.grant.terminal })));
 const lanes = shared.map(g => lane(g, labels.get(g.grant.id) ?? g.grant.agent));
 const gram = lanes.filter(l => s.grants.find(g => g.grant.id === l.grant)?.grant.gram);
 const grants = new Map(gram.map(l => [l.grant, l.info]));
 const scope = selected !== null && grants.has(selected) ? shared.filter(g => g.grant.id === selected) : shared;
 const scoped = lanes.filter(l => scope.some(g => g.grant.id === l.grant));
 const merge = mergeGuestGram(scoped);
 const whole = mergeGuestGram(lanes);
 // Unread counts are each shared agent's own (its unread-only walk while Gram is hidden, its
 // inbox while it shows), as the owner's badge is: the loaded messages miss a hidden Gram's new ones.
 const unread = new Map(shared.map(g => [g.grant.id, g.gram.unreadCount]));
 const sum = (ids: Iterable<string>) => [...ids].reduce((n, id) => n + (unread.get(id) ?? 0), 0);
 const listed = guestGramGroups(gram);
 const groups = listed.groups.map(group => ({ ...group, rows: group.rows.map(row => ({ ...row, unread: unread.get(row.grant.id) ?? 0 })) }));
 const labelled = listed.labelled;
 // The "to" (#697), in one ordered policy:
 // 1. Attached files hold on the grant they uploaded to (Go's routing pin).
 // 2. Explicit user pick or single-agent selection.
 // 3. Newest visible incoming message's grant (follows incoming feed).
 // 4. Already-established All-agents recipient while its grant still shares Gram and is ready
 //    (survives transient gram.list refresh timeouts without jumping to another agent).
 // 5. Otherwise require a loaded Gram-sharing inbox when first establishing an automatic recipient
 //    (current backend recipient if loaded, else first loaded Gram-sharing grant, else null).
 const readyGram = new Set(
  s.grants
   .filter(g => g.grant.gram && g.grant.ready)
   .map(g => g.grant.id),
 );
 const loadedGram = new Set(
  s.grants
   .filter(g => g.grant.gram && g.grant.ready && g.gram.phase === "loaded")
   .map(g => g.grant.id),
 );
 const attachedTo = s.grants.find(g => g.grant.id === s.recipient && g.grant.gram && g.gram.attachments.length > 0)?.grant.id ?? null;
 const retainedEstablished = selected === null && established && readyGram.has(established) ? established : null;
 const override =
  attachedTo ??
  (picked && grants.has(picked) ? picked : null) ??
  (selected !== null && grants.has(selected) ? selected : null);
 // While an attachment pin, explicit pick, or single-agent scope overrides the composer,
 // keep only an already-established automatic recipient; never secretly establish an unshown fallback.
 const automaticRecipient =
  override !== null
   ? retainedEstablished
   : (merge.newestIncomingGrant && loadedGram.has(merge.newestIncomingGrant) ? merge.newestIncomingGrant : null) ??
     retainedEstablished ??
     (s.recipient && loadedGram.has(s.recipient) ? s.recipient : null) ??
     gram.find(l => loadedGram.has(l.grant))?.grant ??
     null;
 const want = override ?? automaticRecipient;
 const recipientID = want && grants.has(want) ? want : null;
 const establishedRecipient = selected === null && automaticRecipient && grants.has(automaticRecipient) ? automaticRecipient : null;
 const recipient = recipientID ? grants.get(recipientID) ?? null : null;
 const posting = shared.find(g => g.grant.id === recipientID)?.gram;
 const snaps = scope.filter(g => g.grant.gram).map(g => g.gram);
 // A shared agent still unknown (merge.pending) holds the feed back: it shows as loading.
 const phase = merge.pending ? "loading" : snaps.length === 0 ? "idle"
  : snaps.some(g => g.phase === "loaded") ? "loaded" : snaps.every(g => g.phase === "unavailable") ? "unavailable" : "loading";
 const snapshot: GramSnapshot = {
  ...empty(),
  phase,
  unavailable: snaps.find(g => g.unavailable)?.unavailable,
  messages: merge.items.map(item => item.message.row).reverse(),
  unreadCount: sum(scope.map(g => g.grant.id)),
  hasMore: merge.hasMore,
  loadingOlder: snaps.some(g => g.loadingOlder),
  olderError: snaps.find(g => g.olderError)?.olderError,
  status: feedStatus(snaps, posting, phase, selected === null ? s.discoveryNotice : undefined),
  refreshing: snaps.some(g => g.refreshing),
  markingAllRead: snaps.some(g => g.markingAllRead),
  saved: s.saved ?? [],
  visible: snaps.some(g => g.visible),
  attachments: posting?.attachments ?? [],
  sending: posting?.sending ?? false,
  sendProgress: posting?.sendProgress ?? 0,
  sendProgressShown: posting?.sendProgressShown ?? false,
  draftPosted: posting?.draftPosted ?? 0,
 };
 const agents: string[] = [];
 for (let i = whole.items.length - 1; i >= 0 && agents.length < 2; i--) {
  const agent = grants.get(whole.items[i]!.grant)!.label;
  if (!agents.includes(agent)) agents.push(agent);
 }
 const openingLanes: OpeningLane[] = scope.map(g => ({
  id: g.grant.id,
  phase: !g.grant.ready ? "loading" : g.gram.phase,
  headSeq: g.gram.headSeq ?? 0,
  unreadIDs: g.gram.messages.filter(m => m.unread).map(m => m.id),
 }));
 return {
  snapshot, merge, all: { newest: whole.items.at(-1)?.message.row ?? null, agents, unread: sum(unread.keys()) }, groups, labelled,
  grants, recipient, establishedRecipient, badge: sum(unread.keys()), offered: gram.length > 0, openingLanes,
 };
}

/** The grant a feed row (its "<grant>\x1f<id>") belongs to. */
export const grantOf = (id: string): string | null => id.includes(GRANT_SEP) ? id.slice(0, id.indexOf(GRANT_SEP)) : null;

// The browser's guest Desk: the guest paths of the Go Desk the guest screens call (desk_guest.go,
// desk_guest_invite.go, desk_guest_answers.go, desk_interaction.go, desk_interaction_compose.go),
// on webguest's GuestTransport. A browser holds a grant per share (storage.ts) and connects one
// at a time: opening another never leaves the one it held. Method names, arguments, results and
// error texts are Go's; events go out through events.ts as Go broadcasts them.

import topicsRetrySeconds from "../../app/topics_retry.json";
import { DOCUMENT_SIZE_LIMITS, overPreviewLimit, READ_ERRORS } from "../chatFilePolicy";
import { sha256 } from "@noble/hashes/sha2.js";
import type {
 Access as PageAccess, AgentFileItem, AgentFilesResult, AgentSignin, AgentSigninProvider, AgentTarget, AgentView, AskFormValue, AvatarPhoto, BoardUpdate, ChatAnswerFormReply, ChatAnswerReply, ChatDismissReply, ChatFile, ChatFileRange, ChatFileStat, ChatReplyImage, ConnState, Desk as GoDesk, Features, GuestChat, GuestConnection, GuestInvitation, GuestMenuKeyReply, ListResult, OpenPortResult, ResponseResultAgentCommandRun, ResponseResultAgentCommands, TabHandle,
 GuestShareDetails, PaneMenuOptions, PaneStreamFrame, SyncedShare, TerminalHistoryPage, TopicSendReply, TopicsUpdate,
} from "../mygo";
import { GuestError, HerdrAPIError, NotSentError, notSent, timedOut } from "../webguest/errors";
import { existingIdentity, IndexedDBIdentityStore, loadIdentity, type IdentityStore } from "../webguest/identity";
import { resolveInvite, shareLabel, validFolderName, validTarget, type SealedInviteFetch } from "../webguest/invite";
import type { StaticKey } from "../webguest/noise";
import { acceptInvite, type Access, type Features as TransportFeatures, type FolderInfo, guestLink, GuestTransport, HelloOrder, openShare, type WebSocketFactory } from "../webguest/transport";
import { fromB64url } from "../webguest/b64url";
import { ownerLink } from "../webguest/owner";
import type { StatementSource } from "../webguest/accountStatement";
import type { EnvelopeMachine } from "../webguest/approve";
import { buildBoard, displayName, isArchived, liveGroup, pathBase, senderFace, workingDirectory, type AgentInfo } from "./board";
import { decodeAgentHibernation } from "../hibernation";
import { checkTag, ErrUnsupported, GuestClient, ResultTagError, untagged } from "./engine";
import { emit, type PanePlainAction, type PaneSheetAction } from "./events";
import { closeSettings, notifyLinkUpdated, openSettings, setLink, transportLink, type WebLink } from "./link";
import { showMenu, type MenuEntry } from "../menu";
import { IndexedDBGrantStore, localOwnerHint, machineLists, type GrantStore, type MachineLists, type OwnerHint } from "./storage";
import { OwnerGroups } from "./groups";
import { boardLink, currentOwnerLink, linkClosing, onBoard, OwnerRefusedError, SESSION_CHANGED, settingsLink, settingsPing, settingsScope, type OwnerLink } from "./ownerLink";
import { closeAgent, selectSheet } from "./agentActionsDesk";
import { findSessionTerminal } from "./terminalsDesk";
import { StartedAgents } from "./startedAgents";
import { boundShareStatements } from "./statements";
import type { AcceptedAccess, RemoteShare, SharesChange, ShareSync } from "./shares";
import { grantKey } from "../grantKey";
import { decodePaneToolRequest } from "../chatToolsModel";
import { removeChatMachine, withoutIdleChatClear } from "../chatMemory";
import { confirmGuestList, type ConfirmedGuestList } from "./guestList";
import { beginFolderMembersList, folderMembersListed, panePromptAttachments } from "./gram";
import { displaySize, fromBase64, toBase64 } from "./gramCompose";
import { type FileChunk, IMAGE_PREVIEW_MAX_BYTES, MEDIA_PREVIEW_MAX_BYTES, readChunks, TEXT_PREVIEW_MAX_BYTES } from "./gramFiles";
import { messageTooLong, ompHarness, orderedTopics, topicSendDelivery, topicsNotOffered, topicsProblem } from "../topicsModel";
import { MAX_TERMINAL_INPUT_BYTES } from "../interactionModel";
import { CHAT_POLL_FAST_MS, isDocumentHidden } from "../chatPoll";
import { agentView, NO_MEMBER_TERMINAL, PEER_NOT_SHARED, setSharedAgents, setView, viewTarget, type GuestView } from "./view";

import type { PlainService } from "./webBind";
type DeskFns = PlainService<typeof GoDesk>;

/** desk_guest.go guestStatusPoll. */
export const GUEST_STATUS_POLL_MS = 15_000;
/** desk_guest.go guestStatusFastPoll: while the agent on screen works, where a list is no relay connect of its own. */
export const GUEST_STATUS_FAST_POLL_MS = CHAT_POLL_FAST_MS;
/** What the owner sees the browser as, where Go sends os.Hostname (AcceptGuestInvitation). */
export const BROWSER_DEVICE = "Web browser";
const ERR_SENDING = "a send is running"; // gramstore.ErrSending
const GUEST_FORBIDDEN = "guest_forbidden"; // desk_guest_answers.go guestForbidden
/** herdr owner_gate.rs: a chat-scope stream's agent isn't running (opening it, or while it runs). */
const OWNER_PAUSED = "owner_paused";
/** herdr owner_gate.rs: a method the owner browser's scope doesn't take; the session stays open. */
const OWNER_FORBIDDEN = "owner_forbidden";
/** herdr's ping capability: its owner gate records an owner browser's writes as the owner's
 *  (input_source app, turn origin mine), so the chat's up arrow finds them (#575). */
const OWNER_BROWSER_ORIGIN = "owner_browser_origin";
const refusedHere = (code: string) => code === GUEST_FORBIDDEN || code === OWNER_FORBIDDEN;
// desk_guest_answers.go guestMenuKeys
const GUEST_MENU_KEYS = ["Escape", "Space", "Left", "Up", "Down", "Right", "Tab", "Enter"];
/** A guest's Topics poll while it shows (TopicsModel.pollSeconds): the gate has no event stream. */
export const TOPICS_GUEST_POLL_MS = 15_000;
/** desk_topics.go topicsRetry (iOS TopicsDiscoveryBackoff): the waits before the open Inbox asks
 *  again after a list that failed for a passing reason, the last one repeating. Both desks read
 *  app/topics_retry.json (seconds). */
export const TOPICS_RETRY_MS: readonly number[] = topicsRetrySeconds.map((s) => s * 1000);
const TOPIC_TOO_LONG = "Messages are limited to 32 KB. Send it in parts.";
// internal/engine/methods.go PromptWait
export const PROMPT_WAIT = { timeout_ms: 6000, until: ["working", "idle", "blocked", "done", "unknown"] };
const UNCONFIRMED_CODES = ["timeout", "agent_prompt_unverifiable", "agent_prompt_stalled", "agent_status_unobserved_after_submit"];
const UNSUBMITTED_CODE = "agent_prompt_unsubmitted";

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

/** The transport's features as ConnState carries them (Go guest.Features' JSON names). */
export const pageFeatures = (f: TransportFeatures): Features => ({
 gram: f.gram, push: f.push, multi_request: f.multiRequest,
 ...(f.folder ? { folder: true } : {}),
});

// ---- Pure mappings, each Go's ----

/** desk_guest.go guestAvailability. */
export function guestAvailability(error: unknown): string {
 if (!(error instanceof GuestError)) return "";
 return error.kind === "revoked" ? "lost" : error.kind === "host_offline" ? "offline" : error.kind === "rate_limited" ? "reconnecting" : "";
}

/** runGuest's note while the relay refuses: the wait rounded up to whole seconds. */
export function rateLimitedMessage(waitMs: number): string {
 return `The relay is receiving too many connections from this network. Trying again in ${Math.ceil(waitMs / 1000)} s.`;
}

/** engine.GuestAgentList's running flags (methods.go:58-80): guest_running, true when absent,
 *  and optional dynamic folder metadata (`herdr#870`). */
export interface GuestList { agents: AgentInfo[]; running: boolean[]; folder?: FolderInfo | null }
export function guestList(result: unknown): GuestList {
 const obj = typeof result === "object" && result !== null ? result as Record<string, unknown> : null;
 const agents = obj && Array.isArray(obj.agents) ? obj.agents as (AgentInfo & { guest_running?: boolean | null })[] : [];
 let folder: FolderInfo | null = null;
 if (obj && typeof obj.folder === "object" && obj.folder !== null && !Array.isArray(obj.folder)) {
  const raw = obj.folder as Record<string, unknown>;
  const id = typeof raw.id === "string" ? raw.id : "";
  const name = typeof raw.name === "string" ? raw.name : "";
  if (id !== "") folder = { id, name, deleted: raw.deleted === true };
 }
 return { agents, running: agents.map((a) => a.guest_running == null || a.guest_running), folder };
}

/** runGuest's listing: the shared agent, by terminal id or pane id, and whether it runs
 *  (availability "paused" otherwise). */
export function sharedListing(list: GuestList, target: string): { agents: AgentInfo[]; availability: string } {
 const i = list.agents.findIndex((a) => a.terminal_id === target || a.pane_id === target);
 if (i < 0) return { agents: [], availability: "paused" };
 return { agents: [list.agents[i]!], availability: list.running[i] ? "" : "paused" };
}

/** engine.GuestAgentList through the link's client: agent.list's result checked for its
 *  agent_list tag (anything else, e.g. a pong, is a protocol failure, never an empty list). The
 *  Desk's lists and the machine probe (ownerProbe.ts) both read agents this way. */
export async function listAgents(client: GuestClient, signal?: AbortSignal, onAgentRev?: (rev: number) => void, freshSession?: boolean): Promise<GuestList> {
 return guestList(await client.call("agent.list", {}, "agent_list", "", signal, undefined, onAgentRev, freshSession));
}

/** An owner link's availability for its open agent (herdr owner_gate.rs owner_paused): "paused"
 *  once a list no longer has that pane, or has it archived; "" with no agent open. */
export function ownerAvailability(agents: readonly AgentInfo[], paneID: string | null): string {
 if (paneID === null) return "";
 const agent = agents.find((a) => a.pane_id === paneID);
 return agent && !isArchived(agent) ? "" : "paused";
}

/** An owner link to an approved machine (ownerConnection): the grant as an Access, its
 *  transport, the link over it and the client the agent list goes through. */
export interface OwnerConnection { access: Access; transport: GuestTransport; link: WebLink; client: GuestClient }

/** An owner link to an approved machine, as the Desk (connectOwner) and the machine probe
 *  (ownerProbe.ts) both open it: the machine's relay endpoint and the hello with this browser's
 *  account statement (ownerLink). */
export function ownerConnection(m: EnvelopeMachine, identity: StaticKey, statements: StatementSource, device: string, options: { now?: () => number; webSocket?: WebSocketFactory } = {}): OwnerConnection {
 const hostPublicKey = fromB64url(m.nodePub, 32);
 if (hostPublicKey === null) throw new Error("The approved machine's key is damaged.");
 const endpoint = { relay: m.relay, hostID: m.hostID, hostPublicKey };
 const access: Access = { guestID: m.grantID, guestName: "", machineLabel: m.label, ownerName: "", agentName: "", agentTarget: "", endpoint, acceptedAt: new Date(0) };
 const transport = new GuestTransport(ownerLink(endpoint, device, statements), identity, options);
 const link = transportLink(pageAccess(access), transport);
 return { access, transport, link, client: new GuestClient(link) };
}

/** Whether a failed send definitely didn't deliver (desk_interaction_compose.go's kept draft):
 *  herdr refused it (not with an unconfirmed code), the host has no such method (ErrUnsupported),
 *  or the request never left this page (NotSentError). Anything else may have reached the host:
 *  "unconfirmed", never resent. Agent prompts and terminal writes alike. */
function sendFailed(error: unknown): boolean {
 return error instanceof NotSentError || error instanceof ErrUnsupported || (error instanceof HerdrAPIError && !UNCONFIRMED_CODES.includes(error.code) && error.code !== UNSUBMITTED_CODE);
}

/** submitPanePrompt's receipt (desk_interaction_compose.go:200) for a write, agent prompt or
 *  terminal text alike, whose outcome a resend could duplicate. */
const UNCONFIRMED_RECEIPT = JSON.stringify({ delivery: "unconfirmed", note: "Couldn't confirm delivery — check the terminal before sending again." });
const UNSUBMITTED_RECEIPT = JSON.stringify({ delivery: "unconfirmed", note: "Waiting for Enter in terminal", needsEnter: true });

/** submitPanePrompt's receipt (desk_interaction_compose.go:117-159) for an agent prompt: the
 *  delivery herdr reports, the error of a prompt that definitely didn't deliver (sendFailed), else
 *  unsubmitted (UNSUBMITTED_RECEIPT) or unconfirmed (UNCONFIRMED_RECEIPT). */
export function promptReceipt(result: { delivery?: string | null } | null, error: unknown): string {
 if (error !== null) {
  if (sendFailed(error)) throw error;
  if (error instanceof HerdrAPIError && error.code === UNSUBMITTED_CODE) return UNSUBMITTED_RECEIPT;
  return UNCONFIRMED_RECEIPT;
 }
 const delivery = result?.delivery ?? "submitted";
 return JSON.stringify(delivery === "written_to_pty" ? { delivery, note: "Sent to terminal; agent submission not verified" } : { delivery });
}

/** submitPanePrompt's receipt for a plain terminal (pane.send_text, no Enter): written, the error of
 *  a write that definitely didn't deliver (sendFailed), else unconfirmed as for a prompt
 *  (UNCONFIRMED_RECEIPT). */
export function terminalWriteReceipt(error: unknown): string {
 if (error === null) return JSON.stringify({ delivery: "written", note: "Written to terminal; press Enter to run it." });
 if (sendFailed(error)) throw error;
 return UNCONFIRMED_RECEIPT;
}

// The composer's reasons a plain terminal's text was written nothing (app desk_interaction_compose.go
// unwritten): each is a definite failure, so the draft is kept. TERMINAL_TEXT_REFUSED is the page's
// own, before any send (a NotSentError); the other two are herdr's refusals in the user's words.
const TERMINAL_TEXT_REFUSED = "Write plain text on one line: line breaks and control characters would act on the terminal before Enter.";
const TERMINAL_LINE_BREAK = "Write one line at a time: a line break would run the text before it.";
const TERMINAL_PASTE_REFUSED = "This program can't take a pasted block. Write one line at a time.";

/** A draft with a line break goes as one bracketed paste (herdr #517 pane.send_bracketed_text).
 *  The reason it was written nothing, when herdr's answer says so, else null (a write that may
 *  have arrived, or one that never left the page, with its own reason). A herdr without the
 *  method refuses it before any pane: as an unlisted method (invalid_request), or as an unknown
 *  one, which GuestClient maps to ErrUnsupported (unknown_method, or invalid_request naming the
 *  method as an unknown variant). A chat-scope grant may not write to a terminal
 *  (owner_forbidden), and a program with bracketed paste off takes none
 *  (bracketed_paste_unavailable). */
function bracketedRefusal(error: unknown): string | null {
 if (error instanceof ErrUnsupported) return TERMINAL_LINE_BREAK;
 if (!(error instanceof HerdrAPIError)) return null;
 switch (error.code) {
  case "invalid_request": case "owner_forbidden": return TERMINAL_LINE_BREAK;
  case "bracketed_paste_unavailable": return TERMINAL_PASTE_REFUSED;
  default: return null;
 }
}

/** Why this page won't write text to a plain terminal as it stands, or null. herdr writes a
 *  terminal's text to its PTY byte for byte (pane.send_text): a control character (C0, DEL, C1:
 *  Ctrl-O, ESC sequences) acts on the shell at once, before the Enter the page promises, and one
 *  inside a bracketed paste could end it early. Line breaks are writeToTerminal's to decide. */
function terminalTextProblem(text: string): string | null {
 return /[\u0000-\u0009\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(text) ? TERMINAL_TEXT_REFUSED : null;
}

/** Structured API error emitted on a pane.stream end line, keeping Go's formatted message
 *  while exposing the raw herdr error code before formatting. */
class PaneStreamAPIError extends HerdrAPIError {
 constructor(code: string, apiMessage: string, raw: unknown) {
  super(code, apiMessage, raw);
  this.message = `pane.stream ended: ${this.message}`;
 }
}

/** herdrapi.DecodePaneStreamLine and the frame Go re-encodes for TerminalChanged: the frame, or
 *  the error that ends the stream. */
export function paneStreamFrame(line: unknown): PaneStreamFrame {
 if (typeof line !== "object" || line === null || Array.isArray(line)) throw new Error("pane.stream: line is not an object");
 const raw = line as Record<string, unknown>;
 if ("error" in raw) {
  const e = typeof raw.error === "object" && raw.error !== null ? raw.error as Record<string, unknown> : {};
  throw new PaneStreamAPIError(typeof e.code === "string" ? e.code : "", typeof e.message === "string" ? e.message : "", raw.error);
 }
 if (raw.stream !== "pane.bytes") throw new Error(`pane.stream: pane.stream line has stream ${JSON.stringify(typeof raw.stream === "string" ? raw.stream : "")}, want "pane.bytes"`);
 const frame: PaneStreamFrame = { stream: "pane.bytes", frame: String(raw.frame ?? "") as PaneStreamFrame["frame"], seq: Number(raw.seq ?? 0), epoch: Number(raw.epoch ?? 0) };
 if (raw.cols != null) frame.cols = Number(raw.cols);
 if (raw.rows != null) frame.rows = Number(raw.rows);
 if (typeof raw.data_b64 === "string") frame.data_b64 = raw.data_b64;
 if (raw.lagged === true) frame.lagged = true;
 if (typeof raw.history_b64 === "string") frame.history_b64 = raw.history_b64;
 if (typeof raw.history_cursor === "string") frame.history_cursor = raw.history_cursor;
 return frame;
}

/** identity.go Fingerprint: SHA256: and the digest's first 8 bytes in hex, four groups. */
export function fingerprint(publicKey: Uint8Array): string {
 const hex = [...sha256(publicKey).subarray(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("");
 return "SHA256:" + [0, 4, 8, 12].map((n) => hex.slice(n, n + 4)).join("·");
}

/** A time as Go's encoding/json writes a UTC time.Time (RFC 3339, trailing zero digits dropped). */
export function goTime(date: Date): string {
 return date.toISOString().replace(/\.(\d*?)0*Z$/, (_, digits: string) => digits === "" ? "Z" : `.${digits}Z`);
}

/** The grant as src/mygo.ts's Access, i.e. guest.Access as Go's JSON has it. */
export function pageAccess(a: Access): PageAccess {
 return {
  guestID: a.guestID, guestName: a.guestName, machineLabel: a.machineLabel, ownerName: a.ownerName, agentName: a.agentName, agentTarget: a.agentTarget,
  ...(a.folderID ? { folderID: a.folderID } : {}),
  ...(a.folderName ? { folderName: a.folderName } : {}),
  ...(a.folderDeleted ? { folderDeleted: true } : {}),
  endpoint: { relay: a.endpoint.relay, hostID: a.endpoint.hostID, hostPublicKey: btoa(String.fromCharCode(...a.endpoint.hostPublicKey)) },
  acceptedAt: goTime(a.acceptedAt), accountBound: a.accountBound === true,
  // Go's `account,omitempty`: present only for a share bound to an account.
  ...(a.account ? { account: a.account } : {}),
 };
}

/** The account's shares as the Desk gives them (SyncedShare): the item's fields, "" or false for
 *  one it hasn't, and local when this browser holds a grant for that share (held). */
export function syncedSharesOf(shares: RemoteShare[], held: Access[]): SyncedShare[] {
 const ids = new Set(held.map(grantKey));
 return shares.map(s => ({
  id: s.id, relay: s.body.relay, hostID: s.body.host_id, nodePub: s.body.node_pub, guestID: s.body.guest_id,
  agentName: s.body.agent_name ?? "", ownerName: s.body.owner_name ?? "", machineLabel: s.body.machine_label ?? "", shareGram: s.body.share_gram ?? false,
  ...(typeof s.body.folder_id === "string" && s.body.folder_id !== "" ? { folderID: s.body.folder_id } : {}),
  ...(typeof s.body.folder_name === "string" && s.body.folder_name !== "" ? { folderName: s.body.folder_name } : {}),
  local: ids.has(s.id),
 }));
}

/** held as the page lists them (Desk.sharedConnections), in their order, each naming its machine
 *  as its host's latest hello did: the label on the host's grant a hello named last (the highest
 *  labelSeq), whichever of them comes first (the one opened last), as a sibling opened since may
 *  hold an older name until its own hello. Grants saved before labels were numbered come after
 *  any numbered one, then by acceptedAt, then by grant key: never by the order they are listed
 *  in. Each grant keeps its own label saved. */
export function sharedConnectionsOf(held: Access[]): PageAccess[] {
 const later = (a: Access, b: Access) => (a.labelSeq ?? 0) - (b.labelSeq ?? 0)
  || a.acceptedAt.getTime() - b.acceptedAt.getTime() || grantKey(a).localeCompare(grantKey(b));
 const latest = new Map<string, Access>();
 for (const g of held) {
  const had = latest.get(g.endpoint.hostID);
  if (had === undefined || later(g, had) > 0) latest.set(g.endpoint.hostID, g);
 }
 return held.map(g => pageAccess({ ...g, machineLabel: latest.get(g.endpoint.hostID)?.machineLabel ?? g.machineLabel }));
}

/** paneMenu (desk_agent_actions.go:267-303) in the browser: a guest's has no share, avatar, mute or
 *  close; an owner's agent (muted not null) has Share with someone when the page offers it, then
 *  Avatar… and Close agent when the link may write them (owner.avatar, owner.close), with Mute or
 *  Unmute notifications (this browser's) between them. */
export function webPaneMenu(o: PaneMenuOptions, muted: boolean | null, owner = { avatar: false, close: false }): (MenuEntry & { action?: PaneSheetAction | PanePlainAction })[] {
 const entries: (MenuEntry & { action?: PaneSheetAction | PanePlainAction })[] = [
  { label: "Copy screen", action: "copy-screen" },
  { label: "Copy recent output", action: "copy-recent" },
  { label: "Copy selection", action: "copy-selection", disabled: !o.hasSelection },
  { label: "", separator: true },
  { label: "Text size", disabled: true },
  { label: "Increase", action: "text-increase" },
  { label: "Decrease", action: "text-decrease" },
  { label: "Reset", action: "text-reset" },
 ];
 if (!o.plain && o.inChat) {
  entries.push(
   { label: "", separator: true },
   { label: o.showDetails ? "Hide details" : "Show details", action: "toggle-details" },
   { label: o.foldAgentMessages ? "Show agent messages in full" : "Fold agent messages", action: "toggle-agent-messages" },
  );
 }
 if (muted === null) return entries;
 if (o.plain) {
  return o.canNewTerminal ? [...entries, { label: "", separator: true }, { label: "New terminal", action: "new-terminal" }] : entries;
 }
 return [...entries, { label: "", separator: true },
  ...o.canPromptHistory ? [{ label: "Agent prompt history", action: "prompt-history" } as const] : [],
  ...o.canNewTerminal ? [{ label: "New terminal", action: "new-terminal" } as const] : [],
  ...o.canShare ? [{ label: "Share with someone", action: "share" } as const] : [],
  ...owner.avatar ? [{ label: "Avatar…", action: "avatar" } as const] : [],
  muted ? { label: "Unmute notifications", action: "unmute" } : { label: "Mute notifications", action: "mute" },
  ...owner.close ? [{ label: "Close agent", action: "close" } as const] : []];
}

/** The muted panes of every machine, by host id (Go's notifications.json muted). */
export const MUTED_PANES_KEY = "herdrup.web.mutedPanes";

// ---- The Desk ----

export interface DeskEnv {
 identities: IdentityStore;
 grants: GrantStore;
 owner: OwnerHint;
 webSocket?: WebSocketFactory;
 fetchSealed?: SealedInviteFetch;
 now?: () => number;
 /** Opens a link in a new browsing context; window.open outside tests. */
 openWindow?: (url: string) => void;
 /** TOPICS_RETRY_MS unless a test passes its own. */
 topicsRetryMs?: readonly number[];
 /** An owner's per-machine state on this browser; localStorage unless a test passes its own. */
 openFolders?: MachineLists;
 mutedPanes?: MachineLists;
 /** This page's account statements (statements.ts statementCache, the owner links' cache): a
  *  share bound to the account connects with them. None: a bound share is account_required. */
 statements?: StatementSource;
 /** The account's shares collection (shares.ts): a share bound to the account is written there,
  *  opened from there on another device, and deleted there when left. */
 shares?: ShareSync;
}

interface Active {
 id: string;
 /** A guest grant's, or for an owner link (D2c) one made from the approved machine. */
 access: Access;
 /** The approved machine of an owner link: every agent there is listed, none filtered. */
 owner?: EnvelopeMachine;
 transport: GuestTransport;
 link: WebLink;
 client: GuestClient;
 life: AbortController;
 /** link.guestPoll: one pending kick. */
 kick: () => void;
 agents: AgentInfo[];
 /** A folder share's: an agent list gave its folder metadata; from then on only lists change it
  *  (desk.go link.folderListed). */
 folderListed?: boolean;
 /** This link's connection as it last published it (runGuest), the one snapshot of it: made with
  *  the link ("connecting", its machine), before anyone hears of the link, so Desk.state() and
  *  ownerLinkUsable never describe different machines. */
 conn: ConnState;
 /** link.guestKeyTaken: the panes where the host took one of this link's menu keys
  *  (guestMenuKey). A guest's link has one pane; an owner's has the machine's, each its own. */
 keyTaken?: Set<string>;
 /** An owner link's folders and stars (groups.ts); a guest's link has none. */
 groups?: OwnerGroups;
 /** An owner link's agents a start acknowledged (OwnerLink.started, startedAgents.ts): a
  *  provisional one opens and runs before a list has it, never shown on the board until listed. */
 started?: StartedAgents;
 /** When the last list answered, as the board says (BoardUpdate.listedAt); "" before it. */
 listedAt: string;
 /** An owner link as its groups know it (ownerLink.ts). */
 ownerLink?: OwnerLink;
 /** shutdown's one run: the groups' cleanup, then the transport's close. */
 ended?: Promise<void>;
}

const RECONNECT_STREAM_CODES = new Set(["owner_scope_changed", "stream_stalled", "stream_failed"]);
const utf8Encoder = new TextEncoder();

/** Whether a pane.stream end error code asks the client to reconnect (herdr #410, #497). */
export function webStreamEndedForReconnect(code: string | undefined): boolean {
 return !!code && RECONNECT_STREAM_CODES.has(code);
}

interface TerminalInputWaiter { resolve: () => void; reject: (error: unknown) => void }
interface PendingTerminalBatch { text: string; bytes: number; waiters: TerminalInputWaiter[] }
interface MountedTerminal {
 id: string;
 life: AbortController;
 pendingBatches: PendingTerminalBatch[];
 draining: boolean;
}

interface MountedView extends GuestView {
 /** The agent's Topics (desk_topics.go topicsState): the last list and the next read while shown. */
 topics: {
  last: TopicsUpdate; reading: Promise<void> | null; again: boolean; shown: boolean; inbox: boolean;
  /** desk_topics.go settled: the newest read is the agent's word (a list with a known suggestions
   *  capability, or a refusal for good); until then Topics on screen or the open Inbox asks again
   *  after retryMs's wait for the retries-th read that didn't settle. */
  settled: boolean; retries: number;
  /** desk_topics.go next/nextAt: the one next list read (watchTopics) and when it fires. */
  next: ReturnType<typeof setTimeout> | null; nextAt: number;
  /** desk_topics.go asOf: when the agent last answered the list shown (a cached list's
   *  as_of_unix_ms; 0 when unsaid). */
  asOf: number;
 };
 active: Active;
 view: AgentView;
 life: AbortController;
 sending: boolean;
 terminal: MountedTerminal | null;
}

/** Whose conversation an agent.transcript page is: the Inbox's, one of its topics' or one of its
 *  subagents' (createGuestDesk transcript). */
type Conversation = { kind: "inbox" } | { kind: "topic"; topic: string } | { kind: "subagent"; subagent: string } | { kind: "review"; review: string; topic: string };

const MAX_WEB_REPLY_IMAGE_BYTES = 25 * 1024 * 1024;

/** One agent.transcript.image chunk (transcript_image_chunk): the image's identity and the bytes
 *  from offset. */
export type ReplyImageChunk = { name: string; mime: string; size: number; sha256: string; offset: number; data_base64: string };

/** call, made again after 150 ms and then 300 ms while herdr answers busy. */
async function retryBusy<T>(call: () => Promise<T>): Promise<T> {
 for (let attempt = 0; ; attempt++) {
  try {
   return await call();
  } catch (error) {
   if (!(error instanceof HerdrAPIError && error.code === "busy") || attempt === 2) throw error;
   const { promise, resolve } = Promise.withResolvers<void>();
   setTimeout(resolve, 150 << attempt);
   await promise;
  }
 }
}

function decodeBase64Bytes(b64: string): Uint8Array {
 const binary = atob(b64);
 const out = new Uint8Array(binary.length);
 for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
 return out;
}

function encodeBase64Bytes(bytes: Uint8Array): string {
 const CHUNK = 0x8000;
 let binary = "";
 for (let i = 0; i < bytes.length; i += CHUNK) {
  binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
 }
 return btoa(binary);
}

/** A whole reply image, read in chunks from offset 0 (chunk asks for the one at an offset) and
 *  checked against the sha256 the first chunk names. An image that changes or arrives short or
 *  corrupt is read once more from the start before it fails. */
export async function downloadReplyImage(chunk: (offset: number) => Promise<ReplyImageChunk>): Promise<ChatReplyImage> {
 for (let pass = 0; ; pass++) {
  const last = pass === 1;
  const parts: Uint8Array[] = [];
  let offset = 0;
  let first: ReplyImageChunk | null = null;
  let changed = false;

  while (true) {
   const next = await retryBusy(() => chunk(offset));
   if (next.size <= 0 || next.size > MAX_WEB_REPLY_IMAGE_BYTES) {
    throw new Error(`Image size ${next.size} out of bounds.`);
   }
   if (first === null) first = next;
   else if (next.sha256.toLowerCase() !== first.sha256.toLowerCase() || next.size !== first.size) {
    changed = true;
    break;
   }
   const bytes = decodeBase64Bytes(next.data_base64);
   if (offset + bytes.length > MAX_WEB_REPLY_IMAGE_BYTES) {
    throw new Error("Image exceeds 25 MiB limit.");
   }
   parts.push(bytes);
   offset += bytes.length;
   if (bytes.length === 0 || offset >= first.size) break;
  }

  if (changed) {
   if (last) throw new Error("Image changed during download.");
   continue;
  }
  if (offset !== first.size) {
   if (last) throw new Error("Truncated image download.");
   continue;
  }
  const assembled = new Uint8Array(first.size);
  let pos = 0;
  for (const part of parts) {
   assembled.set(part, pos);
   pos += part.length;
  }
  const wantSha = first.sha256.toLowerCase();
  const gotSha = [...sha256(assembled)].map(b => b.toString(16).padStart(2, "0")).join("");
  if (wantSha && gotSha !== wantSha) {
   if (last) throw new Error("Image checksum mismatch.");
   continue;
  }
  return { name: first.name, mime: first.mime, size: first.size, sha256: gotSha, dataBase64: encodeBase64Bytes(assembled) };
 }
}

export function createGuestDesk(env: DeskEnv) {
 const now = env.now ?? Date.now;
 const retryMs = env.topicsRetryMs?.length ? env.topicsRetryMs : TOPICS_RETRY_MS;
 /** Desk.state() with no link open. */
 const idle = (): ConnState => ({ phase: "idle", message: "", machine: "", herdr: "", live: false });
 const TOOL_TERMINAL_TOKEN_PREFIX = "tool-terminal:";
 let board: BoardUpdate | null = null;
 let active: Active | null = null;
 let mounted: MountedView | null = null;
 const toolTerminals = new Map<string, MountedView>();
 let accepting = Promise.resolve();
 /** connectOwner while it reads the key: cancelled by a newer one, a disconnect or its session's end. */
 let ownerPending: AbortController | null = null;
 const mutedPanes = env.mutedPanes ?? machineLists(MUTED_PANES_KEY);

 /** What a share bound to the account needs: the account's shares and its statements, as a
  *  bound share asks them (signed out is account_required; boundShareStatements). */
 function accountShares(): { shares: ShareSync; statements: StatementSource } {
  if (env.shares === undefined || env.statements === undefined) throw new Error("This browser can't add shared access to an account.");
  return { shares: env.shares, statements: boundShareStatements(env.statements) };
 }
 /** Classifies a bound grant against the shares sync in a single record read ("masked" for
  *  confirmed deletion, "unverified" for mirror-backed rows awaiting a 410 full pull, else
  *  "available"). Plain grants are always "available". */
 function grantStateOf(grant: Access): "available" | "unverified" | "masked" {
  if (shares === undefined || grant.accountBound !== true || grant.account === undefined) return "available";
  return shares.grantState(grant.account, grantKey(grant));
 }
 const grantWatchers = new Set<() => void>();
 function notifyGrantsChanged() { for (const f of [...grantWatchers]) f(); }
 interface GrantCoord { order: HelloOrder; persist: Promise<void> }
 const grantCoords = new Map<string, GrantCoord>();
 function grantCoord(grant: Access): GrantCoord {
  const id = grantKey(grant);
  let coord = grantCoords.get(id);
  if (!coord) {
   coord = { order: new HelloOrder(grant.agentTarget, grant.agentName), persist: Promise.resolve() };
   grantCoords.set(id, coord);
  }
  return coord;
 }
 function persistGrantOp(coord: GrantCoord, op: () => Promise<void>) {
  coord.persist = coord.persist.then(op, op).catch(() => undefined);
 }
 /** Opens a background WebLink for a held guest grant (used by the multi-grant guest Gram hub). */
 async function openGuestGramGrant(grant: Access): Promise<{ link: WebLink; close(): void }> {
  const identity = await requireIdentity();
  let closed = false;
  let current = grant;
  const coord = grantCoord(grant);
  const labeled = (machineLabel: string) => {
   if (closed) return;
   if (machineLabel !== current.machineLabel) current = { ...current, machineLabel };
   persistGrantOp(coord, () => env.grants.relabel(grant.endpoint.hostID, grant.guestID, machineLabel));
  };
  const rebound = (agentTarget: string, agentName: string) => {
   if (closed) return;
   const nextName = agentName || current.agentName;
   const changed = agentTarget !== current.agentTarget || nextName !== current.agentName;
   if (changed) current = { ...current, agentTarget, agentName: nextName };
   persistGrantOp(coord, () => env.grants.rebind(grant.endpoint.hostID, grant.guestID, agentTarget, agentName));
   if (changed) notifyGrantsChanged();
  };
  // A hello's folder metadata can be older than an agent list another session read (the active
  // link's, which saves it): this link never lists, so its first hello only seeds the name it
  // shows, and nothing it hears is saved.
  let folderSeeded = false;
  const folderChanged = (folder: FolderInfo) => {
   if (closed || folderSeeded || folder.id !== current.folderID) return;
   folderSeeded = true;
   const nextName = folder.name !== "" && validFolderName(folder.name) ? folder.name : (current.folderName ?? "");
   current = { ...current, folderID: folder.id, ...(nextName ? { folderName: nextName } : {}), folderDeleted: folder.deleted };
  };
  const transport = new GuestTransport(guestLink(grant, env.statements && boundShareStatements(env.statements), labeled, rebound, folderChanged), identity, { now, webSocket: env.webSocket, helloOrder: coord.order });
  return {
   link: transportLink(() => pageAccess(current), transport),
   close: () => { closed = true; transport.close(); },
  };
 }
 /** Available grants currently held by this browser. */
 async function unmaskedGrants(): Promise<Access[]> {
  return (await env.grants.list()).filter(g => grantStateOf(g) === "available");
 }
 /** syncedShares:changed with the shares now, each marked local when this browser holds its grant. */
 async function publishShares(shares: RemoteShare[]) {
  emit("syncedSharesChanged", syncedSharesOf(shares, await unmaskedGrants()));
  notifyGrantsChanged();
 }
 // A share deleted on the account it is bound to (left on any device) leaves this browser too,
 // when it holds it bound; a plain grant is never dropped by the sync. Each pass reconciles with
 // what lasts, the grants as stored and the shares record (both shared by this browser's tabs),
 // under the shares record lock so a second tab committing a newer live revision cannot race ahead
 // of a stale removal. A link open on a deleted share detaches immediately even before IndexedDB
 // removal or if storage refuses writes.
 const shares = env.shares;
 shares?.onMasked((acct, ids) => {
  for (const id of ids) removeChatMachine("guest", "guest:" + id);
  if (active?.id.startsWith("guest:") && active.access.accountBound === true && active.access.account === acct && ids.includes(active.id.slice("guest:".length))) {
   disconnect();
   withoutIdleChatClear(() => publishIdle());
  }
 });
 shares?.onChange(change => reconcile(shares, change).catch(error => console.error(error)));
 async function reconcile(shares: ShareSync, change: SharesChange) {
  const acct = change.account;
  let failed: { error: unknown } | null = null;
  if (acct !== null) {
   for (const id of shares.dropping(acct)) {
    try {
     await shares.dropLocked(acct, id, async () => {
      const latest = await env.grants.get(id);
      if (latest?.accountBound === true && latest.account === acct) {
       if (active?.id === "guest:" + id) { disconnect(); withoutIdleChatClear(() => publishIdle()); }
       grantCoords.delete(id);
       await env.grants.remove(id);
       removeChatMachine("guest", "guest:" + id);
      }
     });
    } catch (error) { failed ??= { error }; }
   }
  }
  const open = active;
  if (open?.id.startsWith("guest:")) {
   const openID = open.id.slice("guest:".length);
   const held = await env.grants.get(openID);
   if ((held === undefined || grantStateOf(held) === "masked") && active === open) {
    disconnect();
    publishIdle();
   }
  }
  await publishShares(acct !== null ? shares.list() : change.shares);
  if (failed !== null) throw (failed as { error: unknown }).error;
 }

 /** desk_interaction.go agentScopeDirs: the agent's cwd plus same-machine folder siblings' cwds. */
 function agentScopeDirs(
  agent: Pick<AgentInfo, "name" | "cwd" | "machine_id">,
  agents: readonly Pick<AgentInfo, "name" | "cwd" | "machine_id">[],
  folders?: readonly { members?: readonly string[] | null }[] | null,
 ): string[] {
  const dirs: string[] = [];
  const seen = new Set<string>();
  const addDir = (raw: string | null | undefined) => {
   const trimmed = typeof raw === "string" ? raw.trim() : "";
   if (trimmed && !seen.has(trimmed)) { seen.add(trimmed); dirs.push(trimmed); }
  };
  addDir(agent.cwd);
  const localAgent = typeof agent.machine_id !== "string" || agent.machine_id.trim() === "";
  const agentName = typeof agent.name === "string" ? agent.name.trim() : "";
  if (localAgent && agentName && Array.isArray(folders)) {
   const folder = folders.find(f => Array.isArray(f.members) && f.members.includes(agentName));
   if (folder?.members) {
    for (const member of folder.members) {
     for (const other of agents) {
      if (typeof other.machine_id === "string" && other.machine_id.trim() !== "") continue;
      if (typeof other.name === "string" && other.name.trim() === member) addDir(other.cwd);
     }
    }
   }
  }
  return dirs;
 }

 /** Recomputes the open view's folder scope directories and emits only when they changed. */
 function syncMountedScopeDirs(l: Active) {
  const v = mounted;
  if (!v || v.active !== l || !l.owner || v.view.plainTerminal) return;
  const agent = l.agents.find(a => a.pane_id === v.paneID) ?? l.started?.get(v.paneID);
  if (!agent) return;
  const next = agentScopeDirs(agent, l.agents, l.groups?.view().groups?.folders);
  const prev = v.view.scopeDirs ?? [];
  if (prev.length === next.length && prev.every((d, i) => d === next[i])) return;
  v.view.scopeDirs = next;
  emit("agentScopeDirs", { token: v.token, scopeDirs: next });
 }

 /** The board of l's last list, laid out with an owner link's folders (BuildBoard's view). */
 function publishBoard(l: Active) {
  if (active !== l || l.listedAt === "") return;
  syncMountedScopeDirs(l);
  board = { board: buildBoard(l.agents, l.groups?.view()), listedAt: l.listedAt, session: "", machineID: l.id };
  emit("boardChanged", board);
 }

 /** The connection Desk.state() says: the open link's snapshot, else idle. */
 const state = (): ConnState => active?.conn ?? idle();
 /** A link's connection, as runGuest publishes it (the guest part: its access, features, this
  *  browser's fingerprint, the availability, an owner link's admitted scope). */
 const connection = (l: Pick<Active, "access" | "owner" | "transport">, print: string, phase: string, message: string, availability: string, pausedPanes: string[] = []): ConnState => ({
  phase, message, machine: l.access.machineLabel, herdr: "", live: false,
  guest: {
   access: pageAccess(l.access), features: pageFeatures(l.transport.features), fingerprint: print,
   ...(availability !== "" ? { availability } : {}),
   ...(pausedPanes.length > 0 ? { pausedPanes } : {}),
   ...(l.owner ? { ownerScope: l.transport.scope } : {}),
  },
 });
 /** l's connection is s from now (not once l has ended), told to the page while l is the open link. */
 const setState = (l: Active, s: ConnState) => {
  if (l.life.signal.aborted) return;
  l.conn = s;
  if (active === l) emit("stateChanged", s);
 };
 /** No link open (it was just closed): the page hears idle. */
 const publishIdle = () => { emit("stateChanged", idle()); };

 /** desk_guest.go guestIdentity: the saved key once a grant exists, else one made now. */
 async function guestIdentity(): Promise<StaticKey> {
  if ((await env.grants.list()).length > 0) return requireIdentity();
  return loadIdentity(env.identities);
 }
 async function requireIdentity(): Promise<StaticKey> {
  const identity = await existingIdentity(env.identities);
  if (identity === null) throw new Error("read the existing guest identity (not replaced): the guest identity is missing from this browser");
  return identity;
 }
 async function identityFingerprint(): Promise<string> {
  const record = await env.identities.get();
  return record === undefined ? "" : fingerprint(record.publicKey);
 }

 function viewOf(token: string): MountedView {
  agentView(token);
  return mounted!;
 }

 function terminalViewOf(token: string): MountedView {
  if (mounted?.token === token) {
   agentView(token);
   return mounted;
  }
  const v = toolTerminals.get(token);
  if (!v || active !== v.active || v.life.signal.aborted) {
   throw new Error("agent view changed; request was not sent");
  }
  return v;
 }

 /** A request bound to the view's life and the caller's. */
 function within(v: MountedView, signal?: AbortSignal): AbortSignal {
  return signal ? AbortSignal.any([v.life.signal, signal]) : v.life.signal;
 }

 /** desk_agent_commands.go commandView: only the owner's view of the link's own agent takes commands. */
 function commandView(token: string) {
  const v = viewOf(token);
  if (!v.active.owner || !v.shareDetails) throw new Error("Commands aren't available for this agent.");
  return v;
 }

 /** desk_agent_signin.go signinView: as commandView, and only with terminal access. */
 function signinView(token: string) {
  const v = viewOf(token);
  if (!v.active.owner || !v.shareDetails || v.active.transport.scope !== "terminal") throw new Error("You can't sign in to this agent here.");
  return v;
 }

 /** A sign-in call; a start takes up to 20 s (desk_agent_signin.go agentSigninTimeout). */
 function signinCall<T>(v: MountedView, method: string, params: object, tag: string): Promise<T> {
  return v.active.client.call<T>(method, { target: viewTarget(v), ...params }, tag, "agent_signin", within(v, AbortSignal.timeout(30_000)));
 }

 async function signin(token: string, method: string, params: object): Promise<AgentSignin | null> {
  const v = signinView(token);
  const { signin } = await signinCall<{ signin?: AgentSignin }>(v, method, params, "agent_signin");
  // The list says when the agent is ready again; its own turn is up to 15 s away.
  if (signin?.state === "done") v.active.kick();
  return signin ?? null;
 }

 /** desk_interaction.go transcript: one agent.transcript page of the conversation (the Inbox's, a
  *  topic's, a subagent's or a gitmoot review's, the review's within the topic it was requested
  *  from) and its cursors; held_from goes with after (herdr #430). The
  *  handovers between the Inbox and its topics come as `relay` entries (herdr #521, chatRelay.ts)
  *  where the host's cached pong serves them; an older herdr keeps today's user/note shape, and a
  *  subagent's page has none. */
 async function readWebChatFile(token: string, filePath: string): Promise<ChatFile> {
  const v = viewOf(token);
  const signal = within(v);
  const pong = await v.active.client.ping(signal);
  const caps = pong.capabilities;
  const allowed = v.active.owner ? caps?.fs_read_file === true : (caps?.guest_tools === true && caps?.fs_read_file === true);
  if (!allowed) {
   throw new Error("File preview is only available in the native desktop app.");
  }
  const spec = validateWebChatFilePath(filePath);
  let res: { path: string; name: string; size: number; data_base64: string };
  try {
   res = await v.active.client.call<typeof res>(
    "fs.read_file",
    { path: spec.reqPath, target: viewTarget(v), max_bytes: spec.maxBytes },
    "file_read",
    "fs_read_file",
    signal,
   );
  } catch (error) {
   const msgID = webGramFallbackID(error, filePath, v.active.link);
   if (msgID) return await webGramDownloadPreview(v.active.link, msgID, signal);
   throw mapWebFsReadFileError(error, pathBase(spec.reqPath), spec.maxBytes);
  }
  viewOf(token);
  const bytes = fromBase64(res.data_base64);
  if (!bytes) throw new Error("Could not decode file payload from server.");
  if (bytes.length > spec.maxBytes) {
   throw overPreviewLimit(pathBase(spec.reqPath), displaySize(spec.maxBytes), displaySize(bytes.length));
  }
  validateWebChatFileBytes(bytes, spec.mime, spec.kind);
  return {
   name: res.name?.trim() || pathBase(spec.reqPath),
   mime: spec.mime,
   size: bytes.length,
   dataBase64: res.data_base64,
  };
 }

 async function transcript(token: string, conversation: Conversation, after: string, before: string, heldFrom: string): Promise<string> {
  const v = viewOf(token);
  const params: Record<string, string | boolean> = { target: viewTarget(v) };
  const topic = conversation.kind === "topic" || conversation.kind === "review" ? conversation.topic : "";
  if (topic !== "") {
   // The cached pong (engine gate), not a ping per read: each guest read is a relay connect.
   try { await v.active.client.gate("agent.transcript", "agent_transcript_topic", within(v)); }
   catch (error) { throw error instanceof ErrUnsupported ? new Error("This server can't show a topic's conversation.") : error; }
   params.topic = topic;
  }
  if (conversation.kind === "subagent") params.subagent = conversation.subagent;
  if (conversation.kind === "review") {
   if (!await v.active.client.supports("agent_transcript_review", within(v))) {
    throw new Error("This server can't show a review's conversation.");
   }
   params.review = conversation.review;
  }
  if (after !== "") { params.after = after; params.held_from = heldFrom; }
  if (before !== "") params.before = before;
  if (conversation.kind !== "subagent" && conversation.kind !== "review" && await v.active.client.supports("transcript_relay_entries", within(v))) params.relay_entries = true;
  let page: unknown;
  try { page = await v.active.client.call("agent.transcript", params, "agent_transcript", "agent_transcript", within(v)); }
  catch (error) {
   if (error instanceof HerdrAPIError) {
    if (topic !== "" && error.code === "topic_not_found") throw new Error("This topic's conversation can't be found.");
    if (conversation.kind === "review" && error.code === "review_not_found") throw new Error("This review's conversation can't be found.");
    if (conversation.kind === "review" && error.code === "review_unavailable") throw new Error("gitmoot can't read this review's conversation right now.");
   }
   throw error;
  }
  const out = untagged(page);
  if (conversation.kind === "review" && (typeof out !== "object" || out === null || (out as { session_id?: unknown }).session_id !== conversation.review)) {
   throw new Error("This server can't show a review's conversation.");
  }
  viewOf(token);
  return JSON.stringify(out);
 }

 /** One agent.transcript.image chunk call (transcript_image_chunk). */
 function imageChunk(v: MountedView, baseParams: Record<string, unknown>, offset: number, signal: AbortSignal): Promise<ReplyImageChunk> {
  return v.active.client.call<ReplyImageChunk>("agent.transcript.image", { ...baseParams, offset }, "transcript_image_chunk", "transcript_images", signal);
 }

 /** One agent.topics.* call; a refusal comes back in the app's words (topicsProblem). */
 async function topicsCall<R>(v: MountedView, method: string, params: Record<string, string>, tag: string): Promise<R> {
  try {
   return untagged(await v.active.client.call(method, params, tag, "", within(v))) as R;
  } catch (error) {
   if (error instanceof HerdrAPIError) throw new Error(topicsProblem(error.code, error.apiMessage));
   if (error instanceof ErrUnsupported) throw new Error(topicsProblem("topics_unsupported"));
   throw error;
  }
 }

 /** desk_topics.go topicsWatch and topicsScheduleLocked: one next list read, at the poll's pace
  *  while Topics shows or the Inbox is open on an agent whose suggestions are served, and, while
  *  Topics shows or the Inbox is open and the newest read didn't settle (topics_unreachable or
  *  topics_timeout, both retryable in herdr #520), after retryMs's backoff, whichever comes first.
  *  A read that lands meanwhile keeps an earlier deadline, and the list shown stays. */
 function watchTopics(v: MountedView) {
  const t = v.topics;
  const alive = !v.life.signal.aborted;
  const poll = alive && (t.shown || (t.inbox && t.last.suggestionsServed)) ? TOPICS_GUEST_POLL_MS : 0;
  const retry = alive && (t.shown || t.inbox) && !t.settled ? retryMs[Math.min(Math.max(t.retries - 1, 0), retryMs.length - 1)]! : 0;
  const wait = poll && retry ? Math.min(poll, retry) : poll || retry;
  const at = Date.now() + wait;
  if (wait !== 0 && t.next !== null && at >= t.nextAt) return;
  if (t.next !== null) { clearTimeout(t.next); t.next = null; }
  if (wait === 0) return;
  t.nextAt = at;
  t.next = setTimeout(() => { t.next = null; if (!v.life.signal.aborted) readTopics(v); }, wait);
 }

 /** desk_topics.go topicsRead: one list read at a time; when queueIfBusy is true (explicit
  *  refresh, mutation, timer), asks for one more pass after an in-flight read; when false
  *  (follow paths), joins the in-flight read without queueing a duplicate RPC. */
 function readTopics(v: MountedView, queueIfBusy = true) {
  const t = v.topics;
  if (t.reading) { if (queueIfBusy) t.again = true; return; }
  t.reading = (async () => {
   do {
    t.again = false;
    const u: TopicsUpdate = { ...t.last, token: v.token, loaded: true };
    delete u.changed;
    const requested = Date.now();
    // stale and as_of_unix_ms: a herdr serving the list from its cache (herdr #520, desk_topics.go topicsReadOnce).
    type Listed = { topics?: TopicsUpdate["topics"]; suggestions?: TopicsUpdate["suggestions"]; stale?: boolean; as_of_unix_ms?: number };
    let list: Listed | null = null;
    try {
     list = untagged(await v.active.client.call("agent.topics.list", { target: viewTarget(v) }, "agent_topics", "", within(v))) as Listed;
    } catch (error) {
     if (v.life.signal.aborted) return;
     const code = error instanceof HerdrAPIError ? error.code : error instanceof ErrUnsupported ? "unsupported" : "";
     t.settled = topicsNotOffered(code);
     if (t.settled) { u.topics = []; u.offered = false; delete u.problem; delete u.stale; u.suggestions = []; u.suggestionsServed = false; t.asOf = 0; }
     else u.problem = message(error) === NO_MEMBER_TERMINAL ? NO_MEMBER_TERMINAL : topicsProblem(code, error instanceof HerdrAPIError ? error.apiMessage : "");
    }
    const asOf = typeof list?.as_of_unix_ms === "number" ? list.as_of_unix_ms : 0;
    // An answer older than the list shown (a cache behind the refresh that brought it): the newer stays.
    if (list && asOf !== 0 && asOf < t.asOf) list = null;
    if (list) {
     u.topics = orderedTopics(list.topics ?? []); u.offered = true; delete u.problem;
     if (list.stale === true) u.stale = true; else delete u.stale;
     if (asOf !== 0) t.asOf = asOf;
     // desk_topics.go: Organise shows where the list carries suggestions on a host advertising them.
     u.suggestions = (list.suggestions ?? []).filter(x => x.suggestion_id !== ""); u.requestedMs = requested;
     // The capability is read apart from the list: a ping that fails keeps the last answer and
     // leaves the read unsettled, never a problem on a list that came back.
     t.settled = true;
     if (list.suggestions === undefined) u.suggestionsServed = false;
     else {
      try { u.suggestionsServed = (await v.active.client.ping(within(v))).capabilities?.agent_topic_suggestions === true; }
      catch { t.settled = false; }
     }
    }
    if (v.life.signal.aborted) return;
    if (t.settled) t.retries = 0; else t.retries++;
    t.last = u;
    emit("topicsChanged", u);
    watchTopics(v);
   } while (t.again);
  })().finally(() => { t.reading = null; });
 }

 function clearToolTerminals() {
  for (const tv of toolTerminals.values()) {
   tv.life.abort(new Error("agent view changed; request was not sent"));
  }
  toolTerminals.clear();
 }

 function unmount() {
  clearToolTerminals();
  const v = mounted;
  if (!v) return;
  mounted = null;
  if (v.topics.next !== null) clearTimeout(v.topics.next);
  v.life.abort(new Error("agent view changed; request was not sent"));
  setView(null);
 }

 /** The one end of l's connection, whoever asks first (disconnect, or runGuest returning): an owner
  *  link's groups clean up (linkClosing, while the connection still carries requests), then the
  *  transport closes, once. */
 function shutdown(l: Active): Promise<void> {
  return l.ended ??= (l.ownerLink ? linkClosing(l.ownerLink) : Promise.resolve()).then(() => l.transport.close());
 }

 /** Mounts view as the one open view on l (desk_interaction.go mountInteractionLocked). An owner
  *  link's availability is its open view's, at once: an agent's from the last list, a plain
  *  terminal's "". */
 function mountView(l: Active, view: AgentView, shareDetails: GuestShareDetails | null, availability: string, memberTerminal?: string) {
  unmount();
  const life = new AbortController();
  const token = view.token;
  const v: MountedView = { token, paneID: view.paneID, ...(memberTerminal !== undefined ? { memberTerminal } : {}), signal: life.signal, active: l, view, shareDetails, life, sending: false, terminal: null,
   topics: { last: { token, topics: [], offered: false, loaded: false, suggestions: [], suggestionsServed: false, requestedMs: 0 }, reading: null, again: false, shown: false, inbox: false, settled: false, retries: 0, next: null, nextAt: 0, asOf: 0 } };
  l.life.signal.addEventListener("abort", () => life.abort(), { once: true });
  mounted = v;
  setView(v);
  republish(l, { availability });
 }

 function disconnect() {
  unmount();
  if (active) {
   void shutdown(active);
   active.life.abort();
  }
  active = null;
  board = null;
  setSharedAgents([], 0);
  setLink(null);
 }

 /** An owner link's connection published again between lists: the open agent's availability as
  *  its stream says (owner_paused) or the last list does, or the scope a newer session of the
  *  link was admitted under. Not while the relay holds connects back ("reconnecting") or the
  *  link is down: those say more than the agent's state. */
 function republish(l: Active, change: Pick<GuestConnection, "availability" | "ownerScope">) {
  const guest = l.conn.guest;
  if (!l.owner || active !== l || l.conn.phase !== "connected" || !guest || guest.availability === "reconnecting") return;
  const next: GuestConnection = { ...guest, ...change };
  if (!next.availability) delete next.availability;
  if (next.availability === guest.availability && next.ownerScope === guest.ownerScope) return;
  setState(l, { ...l.conn, guest: next });
 }

 /** desk_guest.go runGuest. */
 async function runGuest(l: Active, print: string) {
  const signal = l.life.signal;
  // An owner link also says the scope its grant was admitted under (ownerScope). A snapshot is
  // made, and told, only when the connection changed: its phase, message, availability, admitted
  // scope, features, the shared agent's name (a guest's access, renamed on the host), or the
  // machine's (renamed by its owner, connectGuest's labeled).
  const samePaused = (a?: readonly string[], b?: readonly string[]) =>
   (a?.length ?? 0) === (b?.length ?? 0) && (a ?? []).every((v, i) => v === b?.[i]);
  const publish = (phase: string, msg: string, availability: string, pausedPanes: string[] = []) => {
   const now = l.conn, guest = now.guest, features = l.transport.features;
   const same = now.phase === phase && now.message === msg && (guest?.availability ?? "") === availability
    && (guest?.ownerScope ?? "") === (l.owner ? l.transport.scope : "") && guest?.access.agentName === l.access.agentName
    && guest.access.agentTarget === l.access.agentTarget
    && (guest.access.folderID ?? "") === (l.access.folderID ?? "")
    && (guest.access.folderName ?? "") === (l.access.folderName ?? "")
    && Boolean(guest.access.folderDeleted) === Boolean(l.access.folderDeleted)
    && guest.access.machineLabel === l.access.machineLabel
    && guest.features.gram === features.gram && guest.features.push === features.push && guest.features.multi_request === features.multiRequest
    && Boolean(guest.features.folder) === Boolean(features.folder)
    && samePaused(guest.pausedPanes, pausedPanes);
   if (!same) setState(l, connection(l, print, phase, msg, availability, pausedPanes));
  };
  // The snapshot made with the link ("connecting") is the first one told.
  setState(l, l.conn);
  let listed = false;
  let toolWatchStarted = false;
  let kicked = false;
  let wake: (() => void) | null = null;
  l.kick = () => { if (wake) wake(); else kicked = true; };
  while (!signal.aborted) {
   let wait = GUEST_STATUS_POLL_MS;
   let failure: unknown = null;
   let ownerList: GuestList | null = null;
   let folderList: GuestList | null = null;
   let guestConfirmed: ConfirmedGuestList<AgentInfo, GuestList> | null = null;
   const isFolderShare = !l.owner && (Boolean(l.access.folderID) || l.transport.features.folder === true);
   // Numbered before it is sent: the folder's members apply in the order asked (gram.ts observeRoster).
   let rosterSeq = 0;
   try {
    if (l.owner) {
     ownerList = await listAgents(l.client, signal);
    } else if (isFolderShare) {
     rosterSeq = beginFolderMembersList(l.link);
     folderList = await listAgents(l.client, signal);
    } else {
     guestConfirmed = await confirmGuestList({
      fetch: (onRev, freshSession) => listAgents(l.client, signal, onRev, freshSession),
      rows: list => list.agents,
      currentRev: () => l.transport.agentRev,
      target: () => l.access.agentTarget,
      alive: () => !signal.aborted && active === l,
     });
    }
   } catch (error) { failure = error; }
   if (signal.aborted || guestConfirmed?.status === "aborted") return;
   if (failure instanceof GuestError && failure.kind === "rate_limited") {
    wait = Math.max(wait, (l.transport.rateLimitedUntil() ?? 0) - now());
    publish(listed ? "connected" : "connecting", rateLimitedMessage(wait), "reconnecting");
   } else if (failure !== null) {
    publish("error", message(failure), guestAvailability(failure));
    if (failure instanceof GuestError && failure.kind === "revoked") return;
   } else if (l.owner) {
    // An owner's machine: every agent, and the open one's availability (owner_paused).
    // A plain terminal's pane isn't an agent: its availability is the link's. A provisional
    // started agent runs until the roster decides (startedAgents.ts).
    l.started?.listed(ownerList!.agents);
    const open = mounted?.active === l && !mounted.view.plainTerminal ? mounted.paneID : null;
    const agents = ownerList!.agents;
    const availability = open !== null && l.started?.get(open) ? "" : ownerAvailability(agents, open);
    listed = true;
    publish("connected", "", availability);
    if (signal.aborted || active !== l) return;
    l.agents = agents;
    setSharedAgents(agents.map((a) => ({
     pane_id: a.pane_id ?? "",
     name: a.name ?? null,
     ...(a.machine_id ? { machine_id: a.machine_id } : {}),
     ...(a.machine_label ? { machine_label: a.machine_label } : {}),
    })), 0);
    l.listedAt = goTime(new Date(now())).replace(/\.\d+Z$/, "Z");
    publishBoard(l);
    // desk_groups.go: a list reads the folder document again, at most once a minute.
    void l.groups?.refresh();
   } else if (folderList !== null) {
    if (folderList.folder && folderList.folder.id === l.access.folderID) {
     const nextName = folderList.folder.name !== "" && validFolderName(folderList.folder.name) ? folderList.folder.name : (l.access.folderName ?? "");
     const folderChanged = l.access.folderID !== folderList.folder.id || (l.access.folderName ?? "") !== nextName || Boolean(l.access.folderDeleted) !== folderList.folder.deleted;
     // The first list also saves what a hello only seeded (unsaved) on the link.
     const firstList = !l.folderListed;
     l.folderListed = true;
     if (folderChanged) l.access = { ...l.access, folderID: folderList.folder.id, ...(nextName ? { folderName: nextName } : {}), folderDeleted: folderList.folder.deleted };
     if (folderChanged || firstList) {
      const coord = grantCoord(l.access);
      const updatedFolder = folderList.folder;
      persistGrantOp(coord, () => env.grants.updateFolder(l.access.endpoint.hostID, l.access.guestID, updatedFolder));
      notifyGrantsChanged();
     }
     if (folderChanged) notifyLinkUpdated();
    }
    // desk_guest.go folderShareAgents: a deleted folder, or a reply without the shared folder's
    // metadata, shows no rows at all (never stale or single-agent ones); otherwise the listed members.
    const folder = folderList.folder?.id === l.access.folderID ? folderList.folder : null;
    const deleted = folder ? folder.deleted : Boolean(l.access.folderDeleted);
    const agents = folder && !deleted ? folderList.agents : [];
    const pausedPanes: string[] = [];
    for (let i = 0; i < agents.length; i++) {
     const paneID = agents[i]?.pane_id ?? "";
     if (paneID !== "" && !folderList.running[i]) pausedPanes.push(paneID);
    }
    const availability = deleted ? "deleted" : "";
    listed = true;
    publish("connected", "", availability, pausedPanes);
    if (signal.aborted || active !== l) return;
    l.agents = agents;
    setSharedAgents(agents.map((a) => ({ pane_id: a.pane_id ?? "", name: a.name ?? null, terminal_id: a.terminal_id ?? "" })), 0);
    // Its Gram's authorization: a changed set of member terminals retires what it read before.
    folderMembersListed(l.link, rosterSeq, folderList);
    l.listedAt = goTime(new Date(now())).replace(/\.\d+Z$/, "Z");
    publishBoard(l);
   } else if (guestConfirmed?.status === "ok") {
    const agents = guestConfirmed.matched ? [guestConfirmed.matched] : [];
    const availability = guestConfirmed.matched && guestConfirmed.list.running[guestConfirmed.matchedIndex] ? "" : "paused";
    listed = true;
    // A guest's shared agent as the host names it now: in the access before publication, so a
    // rename is a change of the connection (the roster and share Settings read it from there).
    if (agents.length > 0) l.access = { ...l.access, agentName: displayName(agents[0]!) };
    publish("connected", "", availability);
    if (signal.aborted || active !== l) return;
    l.agents = agents;
    setSharedAgents(agents.map((a) => ({ pane_id: a.pane_id ?? "", name: a.name ?? null })), guestConfirmed.rev);
    l.listedAt = goTime(new Date(now())).replace(/\.\d+Z$/, "Z");
    publishBoard(l);
    // desk_groups.go: a list reads the folder document again, at most once a minute.
    void l.groups?.refresh();
   }
   if (listed && !toolWatchStarted) {
    toolWatchStarted = true;
    void followToolRequests(l);
   }
   if (kicked) { kicked = false; continue; }
   const open = mounted?.active === l ? mounted.paneID : null;
   if (failure === null && l.transport.features.multiRequest && !isDocumentHidden()
    && l.agents.some((a) => a.pane_id === open && a.agent_status === "working")) wait = GUEST_STATUS_FAST_POLL_MS;
   await new Promise<void>((resolve) => {
    const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); wake = null; resolve(); };
    const timer = setTimeout(done, wait);
    wake = done;
    signal.addEventListener("abort", done, { once: true });
   });
  }
 }

 async function followToolRequests(l: Active) {
  const signal = l.life.signal;
  let pong;
  try { pong = await l.client.probe(signal); } catch { return; }
  if (signal.aborted || active !== l) return;
  if (pong.capabilities?.events_v2 !== true) return;
  const wantTools = pong.capabilities?.pane_show_tool === true;
  const wantFiles = pong.capabilities?.agent_files === true;
  if (!wantTools && !wantFiles) return;
  const subscriptions: Array<{ type: string }> = [];
  if (wantTools) subscriptions.push({ type: "pane.tool_requested" });
  if (wantFiles) subscriptions.push({ type: "agent.files_changed" });
  while (!signal.aborted && active === l) {
   try {
    for await (const raw of l.link.stream("events.subscribe", { subscriptions, events_v2: true }, signal)) {
     if (signal.aborted || active !== l) return;
     if (typeof raw !== "object" || raw === null) continue;
     const line = raw as Record<string, unknown>;
     if (typeof line.event !== "string") continue;
     const ev = line.event.replaceAll(".", "_");
     if (wantTools && ev === "pane_tool_requested") {
      const req = decodePaneToolRequest(line.data);
      if (!req) continue;
      if (!l.agents.some(a => a.pane_id === req.paneID)) continue;
      emit("paneToolRequested", { ...req, machineID: l.id, session: "" });
     } else if (wantFiles && ev === "agent_files_changed") {
      const data = line.data as Record<string, unknown> | null;
      const paneID = typeof data?.pane_id === "string" ? data.pane_id.trim() : "";
      const revision = typeof data?.revision === "number" ? data.revision : 0;
      if (!paneID) continue;
      if (!l.agents.some(a => a.pane_id === paneID)) continue;
      emit("agentFilesChanged", {
       machineID: l.id,
       session: "",
       paneID,
       revision,
      });
     }
    }
   } catch {
    if (signal.aborted || active !== l) return;
   }
   await new Promise<void>(resolve => {
    const t = setTimeout(resolve, 2000);
    signal.addEventListener("abort", () => { clearTimeout(t); resolve(); }, { once: true });
   });
  }
 }

 const desk = {
  // ---- Invite and session (desk_guest.go) ----

  async state(): Promise<ConnState> { return state(); },
  async board(): Promise<BoardUpdate | null> { return board; },

  async inspectGuestInvitation(text: string): Promise<GuestInvitation> {
   const invite = await resolveInvite(text, { now: now(), fetchSealed: env.fetchSealed });
   await guestIdentity();
   return {
    // desk_guest.go InspectGuestInvitation: a folder invite names no agent; its title is the folder.
    machineLabel: invite.machineLabel, ownerName: invite.ownerName, agentName: invite.displayTitle,
    ...(invite.folderID ? { folderID: invite.folderID } : {}),
    ...(invite.folderName ? { folderName: invite.folderName } : {}),
    guestName: invite.guestName, expires: goTime(invite.expires), fingerprint: await identityFingerprint(), account: invite.accounts,
   };
  },

  /** Every grant this browser holds, the one opened last first (the page resumes it), each naming
   *  its machine as its host's latest hello did (sharedConnectionsOf), excluding any bound grant
   *  masked as deleted by the account sync. */
  async sharedConnections(): Promise<PageAccess[]> {
   return sharedConnectionsOf(await unmaskedGrants());
  },

  /** keep: "account" binds the share to the signed-in HerdrUp account when the invite offers it
   *  (its statement in the hello) and, once herdr bound it, writes its item to that account
   *  (ShareSync.add), whose outcome the result carries (added); "device" (or an invite without
   *  acct) is this browser's alone, as before, and syncs nothing. The grant is saved beside those
   *  held (one of the same share is updated), before the write, either way. */
  acceptGuestInvitation(text: string, keep: string): Promise<AcceptedAccess> {
   // guestAcceptMu: one redemption at a time.
   const run = accepting.then(async () => {
    if (keep !== "account" && keep !== "device") throw new Error(`Unknown choice for the shared access: ${keep}`);
    const invite = await resolveInvite(text, { now: now(), fetchSealed: env.fetchSealed });
    const identity = await guestIdentity();
    const bound = keep === "account" && invite.accounts ? accountShares() : null;
    // The statements are issued only to a session with this browser's key as its device.
    if (bound) await bound.shares.bindDevice(identity);
    const access = await acceptInvite(invite, identity, BROWSER_DEVICE, { now: now(), webSocket: env.webSocket, ...(bound ? { account: bound.statements } : {}) });
    // A successful redemption is irrevocable: saved even if the page moved on meanwhile.
    try {
     await env.grants.put(access);
    } catch (error) {
     throw new Error(`Access was accepted but could not be saved: ${message(error)}. Keep this device's guest identity and ask the owner for a new invitation`);
    }
    env.owner.set(access.ownerName);
    notifyGrantsChanged();
    // Written to the account herdr bound it to (the admitted statement's), once it did: it then
    // shows on the account's other devices. Never to another: with a sign-in changed meanwhile it
    // is refused, and stays on this browser only.
    const added = bound && access.accountBound ? await bound.shares.add(access) : undefined;
    return added === undefined ? pageAccess(access) : { ...pageAccess(access), added };
   });
   accepting = run.then(() => undefined, () => undefined);
   return run;
  },

  /** The account's shares (every live item, held here or not); none signed out. */
  async syncedShares(): Promise<SyncedShare[]> {
   return syncedSharesOf(env.shares?.list() ?? [], await unmaskedGrants());
  },

  /** The first connect on this browser of a share another device of the account accepted: a
   *  returning hello with its grant id and the account's statement (herdr adds this browser to
   *  the share), its grant saved as bound beside those held, then connected. A share deleted
   *  from its account while it opened (a sync here pulled that) is not kept: "This share was
   *  removed." */
  async openSyncedShare(id: string): Promise<void> {
   const { shares, statements } = accountShares();
   const share = shares.list().find(s => s.id === id);
   const hostPublicKey = share === undefined ? null : fromB64url(share.body.node_pub, 32);
   if (share === undefined || hostPublicKey === null) throw new Error("This shared access is no longer on your account");
   const identity = await guestIdentity();
   await shares.bindDevice(identity);
   const access = await openShare({
    endpoint: { relay: share.body.relay, hostID: share.body.host_id, hostPublicKey }, guestID: share.body.guest_id,
    machineLabel: share.body.machine_label ?? "", ownerName: share.body.owner_name ?? "", agentName: share.body.agent_name ?? "",
   }, identity, statements, { now: now(), webSocket: env.webSocket });
   // Its session is closed already. Saved only while the share is still on the account it is
   // bound to, and checked again once saved: a round that pulls its deletion comes wholly before
   // a check (which then refuses and removes it) or after it (and its listener finds the grant and
   // drops it). A pending 410 reset (unverified) refuses the open without deleting a saved grant.
   const acct = access.account;
   const checkState = async () => acct === undefined ? "absent" as const : await shares.listedState(acct, id);
   const beforeSave = await checkState();
   if (beforeSave !== "listed") {
    throw new Error(beforeSave === "unverified" ? "Your account shares are refreshing. Try again." : "This share was removed.");
   }
   await env.grants.put(access);
   const afterSave = await checkState();
   if (afterSave !== "listed") {
    if (afterSave === "absent") { await env.grants.remove(id); removeChatMachine("guest", "guest:" + id); }
    throw new Error(afterSave === "unverified" ? "Your account shares are refreshing. Try again." : "This share was removed.");
   }
   env.owner.set(access.ownerName);
   await publishShares(shares.list());
   await desk.connectGuest(id);
  },

  /** Connects share id's grant, in place of the share connected now (which stays saved), and
   *  makes it the one the page resumes. The grant connected is the one held as it is made the
   *  one opened last (GrantStore.activate), and from there to the link being open nothing waits:
   *  a grant forgotten before (left, or its share deleted from the account, in this tab or
   *  another) connects nothing, and one forgotten after closes the link open (reconcile). */
  async connectGuest(id: string): Promise<void> {
   const missing = () => new Error("This shared connection is no longer saved");
   const existing = await env.grants.get(id);
   if (existing === undefined || grantStateOf(existing) !== "available") throw missing();
   const identity = await requireIdentity();
   const print = await identityFingerprint();
   const grant = await env.grants.activate(id);
   if (grant === undefined || grantStateOf(grant) !== "available") throw missing();
   disconnect();
   // The machine as each hello names it (its owner may have renamed it, herdr #519): on the grant
   // still saved, numbered as the latest observation (SHARED WITH YOU; one forgotten or replaced
   // meanwhile, in this tab or another, stays so), and in the access, so the next publication
   // names it (the header). Unsaved, the next connect hears it again.
   const coord = grantCoord(grant);
   const labeled = (machineLabel: string) => {
    if (l.life.signal.aborted) return;
    if (machineLabel !== l.access.machineLabel) l.access = { ...l.access, machineLabel };
    persistGrantOp(coord, () => env.grants.relabel(grant.endpoint.hostID, grant.guestID, machineLabel));
   };
   const rebound = (agentTarget: string, agentName: string) => {
    if (l.life.signal.aborted) return;
    const nextName = agentName || l.access.agentName;
    const changed = agentTarget !== l.access.agentTarget || nextName !== l.access.agentName;
    if (changed) {
     l.access = { ...l.access, agentTarget, agentName: nextName };
     if (l.conn.phase === "connected" && l.conn.guest && active === l) {
      setState(l, { ...l.conn, guest: { ...l.conn.guest, access: pageAccess(l.access) } });
     }
    }
    persistGrantOp(coord, () => env.grants.rebind(grant.endpoint.hostID, grant.guestID, agentTarget, agentName));
    if (changed) {
     notifyLinkUpdated();
     notifyGrantsChanged();
    }
   };
   // desk_guest.go guestFolderUpdated: the agent list (runGuest) is the folder metadata's
   // authority and saves it. A hello's can come from another session begun before the list was
   // read, so it only seeds the link until the first list (folderListed) and is never saved.
   const folderChanged = (folder: FolderInfo) => {
    if (l.life.signal.aborted || l.folderListed || folder.id !== l.access.folderID) return;
    const nextName = folder.name !== "" && validFolderName(folder.name) ? folder.name : (l.access.folderName ?? "");
    const changed = (l.access.folderName ?? "") !== nextName || Boolean(l.access.folderDeleted) !== folder.deleted;
    if (!changed) return;
    l.access = { ...l.access, folderID: folder.id, ...(nextName ? { folderName: nextName } : {}), folderDeleted: folder.deleted };
    if (l.conn.phase === "connected" && l.conn.guest && active === l) {
     setState(l, { ...l.conn, guest: { ...l.conn.guest, access: pageAccess(l.access) } });
    }
    notifyLinkUpdated();
   };
   const transport = new GuestTransport(guestLink(grant, env.statements && boundShareStatements(env.statements), labeled, rebound, folderChanged), identity, { now, webSocket: env.webSocket, helloOrder: coord.order });
   let l!: Active;
   const link = transportLink(() => pageAccess(l.access), transport);
   l = { id: "guest:" + id, access: grant, transport, link, client: new GuestClient(link), life: new AbortController(), kick: () => {}, agents: [], conn: connection({ access: grant, transport }, print, "connecting", "", ""), listedAt: "" };
   active = l;
   setLink(link);
   void runGuest(l, print).finally(() => shutdown(l));
  },

  /** Leaves share id: its link closes and its grant goes (the others held stay). One bound to the
   *  account is also deleted from the account it is bound to, so it leaves every device (with
   *  another sign-in now, at that account's next sync here): the shares sync owns that Leave
   *  (ShareSync.leave), keeping the delete and the grant's removal owed here before this browser's
   *  own part and sending the delete after, whether that part failed or not (a removal that failed
   *  is done by the reconcile that follows, or a later one). A plain one is this browser's alone. */
  async forgetGuestConnection(id: string): Promise<void> {
   const grant = await env.grants.get(id);
   const leaveAcct = grant?.accountBound && grant.account !== undefined
    ? grant.account
    : env.shares?.pendingLeaveAccount(id);
   const isBound = Boolean(env.shares && leaveAcct !== undefined);
   const forget = async () => {
    if (isBound) {
     // Bound share is already masked in r.drop by shares.leave before forget runs:
     // detach an open link and invalidate cached chats immediately even if IDB remove fails.
     if (active?.id === "guest:" + id) {
      disconnect();
      withoutIdleChatClear(() => publishIdle());
     }
     removeChatMachine("guest", "guest:" + id);
     if (grant === undefined) return;
     env.owner.set(grant.ownerName);
     grantCoords.delete(id);
     await env.grants.remove(id);
     notifyGrantsChanged();
     return;
    }
    // Plain grant: remove from storage first so a storage failure that leaves the grant held
    // does not disconnect or wipe its cached chats prematurely.
    if (grant !== undefined) {
     await env.grants.remove(id);
     env.owner.set(grant.ownerName);
     grantCoords.delete(id);
     notifyGrantsChanged();
    }
    if (active?.id === "guest:" + id) {
     disconnect();
     withoutIdleChatClear(() => publishIdle());
    }
    removeChatMachine("guest", "guest:" + id);
   };
   if (isBound) await env.shares!.leave(id, leaveAcct!, forget);
   else await forget();
  },

  async takeGuestInvitation(): Promise<string> { return ""; },
  async hasGuestInvitationClipboardText(): Promise<boolean> { return false; },
  async machine() { return null; },
  async machines() { return []; },
  async pendingAgent() { return null; },
  /** activation.go ActivateAgent with the one link the browser has: an agent on its board is on
   *  the open connection already, and the page selects it once listed (main.ts revealPendingAgent,
   *  with prompt history's prompt). There are no saved machines to connect another board from. */
  async activateAgent(target: AgentTarget): Promise<void> {
   if (!active || !onBoard(active.id, target.machineID, target.session)) throw new Error("agent belongs to another connection or session");
  },
  // desk_notifications.go PaneMuted / SetPaneMuted: an owner's, per machine on this browser.
  async paneMuted(paneID: string): Promise<boolean> {
   const hostID = active?.owner?.hostID;
   return hostID !== undefined && mutedPanes.get(hostID).includes(paneID);
  },
  async setPaneMuted(paneID: string, muted: boolean): Promise<void> {
   const hostID = active?.owner?.hostID;
   if (hostID === undefined || paneID === "") return;
   await mutedPanes.set(hostID, paneID, muted);
  },

  // ---- Folders (desk_groups.go), an owner link's ----

  /** The board for a sidebar search: the matching agents, every folder open, no empty folder. */
  async searchBoard(query: string) {
   const l = active;
   if (!l?.groups || l.listedAt === "") return null;
   return buildBoard(l.agents, { ...l.groups.view(), query });
  },
  async setFolderOpen(id: string, open: boolean): Promise<void> { active?.groups?.setOpen(id, open); },

  // ---- Settings scope (desk_settings.go), an owner link's ----

  async openSettings(machineID: string, session: string, token: string): Promise<void> {
   if (token === "" || token.length > 128) throw new Error("invalid Settings token");
   if (!active?.owner || active.id !== machineID || (session !== "" && session !== "default")) throw new Error("the session changed; try again");
   openSettings(token);
  },
  async closeSettings(token: string): Promise<void> {
   closeSettings(token);
  },
  /** desk_settings.go SettingsMachineVersion: "herdr <version>" from the link's ping ("" when it
   *  says none). */
  async settingsMachineVersion(token: string): Promise<string> {
   // A Settings call: never sent once Settings closes while it waits for the relay.
   const version = (await settingsPing(settingsScope(token))).version ?? "";
   settingsLink(token);
   return version === "" ? "" : `herdr ${version}`;
  },

  // ---- Agent view (desk_interaction.go) ----

  async openAgentView(target: AgentTarget, token: string): Promise<AgentView> {
   if (token === "" || token.length > 128) throw new Error("invalid view token");
   const l = active;
   if (!l || l.id !== target.machineID || (target.session !== "" && target.session !== "default")) throw new Error("agent belongs to another connection or session");
   // An agent a start acknowledged opens before a list has it (OwnerLink.started).
   const agent = l.agents.find((a) => a.pane_id === target.paneID) ?? l.started?.get(target.paneID);
   if (!agent) throw new Error("agent is no longer on this board");
   const name = displayName(agent), harness = agent.agent ?? "";
   const parts = [name];
   if (harness !== "" && harness !== name) parts.push(harness);
   const dir = workingDirectory(agent);
   if (dir !== "") {
    const folder = pathBase(dir);
    if (folder !== "" && folder !== "/" && folder !== "." && !parts.includes(folder)) parts.push(folder);
   }
   const group = liveGroup(agent);
   const hib = decodeAgentHibernation(agent);
   const agentCwd = l.owner && typeof agent.cwd === "string" ? agent.cwd.trim() : "";
   const scopeDirs = l.owner ? agentScopeDirs(agent, l.agents, l.groups?.view().groups?.folders) : [];
   const view: AgentView = {
    token, paneID: agent.pane_id ?? "", name, harness, heading: parts.join(" · "), group: group.key, status: group.label,
    ...(agent.status_since_unix_ms != null ? { statusSinceUnixMs: agent.status_since_unix_ms } : {}),
    ...(agent.setup_required ? { setupRequired: agent.setup_required.reason || "setup" } : {}),
    ...(hib.hibernated ? { hibernated: true, ...(hib.hibernatedSinceUnixMs !== undefined ? { hibernatedSinceUnixMs: hib.hibernatedSinceUnixMs } : {}) } : {}),
    guest: true, guestGram: l.transport.features.gram, ...(l.access.ownerName !== "" ? { guestOwner: l.access.ownerName } : {}),
    // desk_interaction.go AskForm: a guest's gate advertises no capabilities; form_answerable decides.
    askForm: true,
    // desk_interaction.go topicSessions: the topics its session file holds, one without an id left out.
    topicSessions: (agent.topic_sessions ?? []).filter(t => !!t.topic_id).map(t => ({ topicID: t.topic_id!, title: t.title ?? "", createdMs: t.created_unix_ms ?? 0 })),
    ...(agentCwd ? { cwd: agentCwd } : {}),
    ...(scopeDirs.length > 0 ? { scopeDirs } : {}),
    ...(l.access.guestName !== "" ? { guestSelf: l.access.guestName } : {}), plainTerminal: false,
   };
   // A folder grant's member is written by the terminal id it opened on (desk_interaction.go OpenAgentView).
   mountView(l, view, shareDetails(agent, name, linkShareLabel(l)), ownerAvailability([agent], view.paneID), l.access.folderID ? (agent.terminal_id ?? "") : undefined);
   return view;
  },

  /** desk_terminals.go OpenTerminalView: an owner's saved terminal (terminalsDesk.ts) as a plain
   *  terminal; its pane is no agent, so the link's availability is its own. */
  async openTerminalView(target: AgentTarget, token: string): Promise<AgentView> {
   if (token === "" || token.length > 128) throw new Error("invalid view token");
   const l = active;
   if (!l?.owner) throw new Error("not connected");
   if (!onBoard(l.id, target.machineID, target.session)) throw new Error(SESSION_CHANGED);
   // herdr's owner gate streams and writes a plain shell under a terminal-scope grant only.
   if (l.transport.scope !== "terminal") throw new OwnerRefusedError("pane.stream");
   const term = await findSessionTerminal(boardLink(target.machineID, target.session), target.paneID);
   if (active !== l) throw new Error(SESSION_CHANGED);
   const view: AgentView = { token, paneID: term.paneID, name: term.label, harness: "", heading: term.label, group: "terminal", status: "Terminal",
    guest: true, guestGram: false, askForm: false, topicSessions: [], plainTerminal: true };
   if (token.startsWith(TOOL_TERMINAL_TOKEN_PREFIX)) {
    const prev = toolTerminals.get(token);
    if (prev) prev.life.abort(new Error("agent view changed; request was not sent"));
    const life = new AbortController();
    const v: MountedView = { token, paneID: view.paneID, signal: life.signal, active: l, view, shareDetails: { agentName: term.label, machineLabel: linkShareLabel(l) }, life, sending: false, terminal: null,
     topics: { last: { token, topics: [], offered: false, loaded: false, suggestions: [], suggestionsServed: false, requestedMs: 0 }, reading: null, again: false, shown: false, inbox: false, settled: false, retries: 0, next: null, nextAt: 0, asOf: 0 } };
    l.life.signal.addEventListener("abort", () => { toolTerminals.delete(token); life.abort(); }, { once: true });
    toolTerminals.set(token, v);
    return view;
   }
   mountView(l, view, { agentName: term.label, machineLabel: linkShareLabel(l) }, "");
   return view;
  },

  async closeAgentView(token: string): Promise<void> {
   const tv = toolTerminals.get(token);
   if (tv) {
    toolTerminals.delete(token);
    tv.life.abort(new Error("agent view changed; request was not sent"));
    return;
   }
   if (mounted?.token === token) unmount();
  },

  async guestShareDetails(token: string): Promise<GuestShareDetails> {
   const details = viewOf(token).shareDetails;
   if (details === null) throw new Error(PEER_NOT_SHARED);
   return details;
  },

  /** Chat and the owner's up arrow from the one fresh pong the page opens Chat with: the arrow
   *  only on an owner link to a host that records the browser's prompts as the owner's; an older
   *  owner gate marks them other, and the arrow would skip them for an older prompt sent from the
   *  app (#575). A failed ping throws: no pong says Chat is unsupported, and the page's Refresh
   *  asks again (#584). */
  async guestChatAvailable(token: string): Promise<GuestChat> {
   const v = viewOf(token);
   const pong = await v.active.client.ping(within(v));
   const caps = pong.capabilities;
   agentView(token).guestTools = caps?.guest_tools === true;
   return {
    available: caps?.agent_transcript === true,
    ownerOrigin: !!v.active.owner && caps?.[OWNER_BROWSER_ORIGIN] === true,
    ...(caps?.transcript_agy === true ? { transcriptAgy: true } : {}),
    ...(caps?.transcript_claude === true ? { transcriptClaude: true } : {}),
    ...(caps?.transcript_codex === true ? { transcriptCodex: true } : {}),
    ...(caps?.agent_topics === true && caps.agent_transcript_topic !== true ? { topicTranscriptUnsupported: true } : {}),
    ...(v.active.owner && caps?.transcript_owner_origin === true ? { transcriptOwnerOrigin: true } : {}),
    ...(caps?.transcript_images === true ? { transcriptImages: true } : {}),
    ...(caps?.transcript_images === true && caps.transcript_web_images === true ? { transcriptWebImages: true } : {}),
    ...(v.active.owner && caps?.gitmoot_message_show === true ? { gitmootMessageShow: true } : {}),
    // The pong describes the link's own herdr, not a federated peer's (shareDetails null).
    ...(v.active.owner && v.shareDetails && caps?.agent_commands === true ? { agentCommands: true } : {}),
    ...(v.active.owner && v.shareDetails && v.active.transport.scope === "terminal" && caps?.agent_signin === true ? { agentSignin: true } : {}),
    ...(caps?.pane_show_tool === true ? { paneShowTool: true } : {}),
    ...(caps?.guest_tools === true ? { guestTools: true } : {}),
   };
  },

  // ---- Chat (desk_interaction.go, desk_guest_answers.go) ----

  async chatTranscript(token: string, after: string, before: string, subagent: string, heldFrom: string): Promise<string> {
   return transcript(token, subagent === "" ? { kind: "inbox" } : { kind: "subagent", subagent }, after, before, heldFrom);
  },

  async chatFile(token: string, filePath: string): Promise<ChatFile> {
   return readWebChatFile(token, filePath);
  },

  async siteSupported(_token: string): Promise<boolean> {
   // Web browsers reach herdr only via the relay and cannot host a local loopback listener.
   return false;
  },

  async siteList(_token: string): Promise<ListResult> {
   return { type: "sites", sites: [], revision: 0 };
  },

  async siteOpenPort(_token: string, _port: number): Promise<OpenPortResult> {
   throw new Error("Local port access requires the Herdrup desktop or mobile app.");
  },

  async siteOpenTab(_token: string, _siteID: string, _port: number, _appOrigin: string, _asked: boolean): Promise<TabHandle> {
   throw new Error("Live local sites require the Herdrup desktop or mobile app.");
  },

  async siteCloseTab(_tabID: string): Promise<void> {},

  async siteBrowserSupported(): Promise<boolean> {
   return false;
  },

  async siteBrowserOpen(_token: string, _rawURL: string, _rect: { x: number; y: number; width: number; height: number; visible: boolean }): Promise<{ tabId: string; url: string }> {
   throw new Error("Embedded native browser is not available on the web.");
  },

  async siteBrowserNavigate(_tabID: string, _rawURL: string): Promise<void> {},

  async siteBrowserSetRect(_tabID: string, _rect: { x: number; y: number; width: number; height: number; visible: boolean }): Promise<void> {},

  async siteBrowserBack(_tabID: string): Promise<void> {},

  async siteBrowserForward(_tabID: string): Promise<void> {},

  async siteBrowserReload(_tabID: string): Promise<void> {},

  async siteBrowserClose(_tabID: string): Promise<void> {},

  async siteBrowserCapture(_tabID: string): Promise<string> {
   return "";
  },

  async siteOpenPublicTab(_token: string, _origin: string, _appOrigin: string): Promise<TabHandle> {
   throw new Error("Public websites open in your normal browser on the web.");
  },

  async siteOpenPublic(_rawURL: string): Promise<void> {
   throw new Error("Public websites open in your normal browser on the web.");
  },

  async siteCaptureCrop(_x: number, _y: number, _w: number, _h: number): Promise<string> {
   return "";
  },

  async chatAgentFiles(token: string, before: string, limit: number): Promise<AgentFilesResult> {
   const v = viewOf(token);
   const signal = within(v);
   const pong = await v.active.client.ping(signal);
   const caps = pong.capabilities as Record<string, boolean> | undefined;
   if (caps?.agent_files !== true) {
    return { supported: false, files: [], revision: 0 };
   }
   const params: Record<string, unknown> = { target: viewTarget(v) };
   if (before.trim()) params.before = before.trim();
   if (limit > 0) params.limit = Math.min(200, Math.floor(limit));
   const res = await v.active.client.call<{
    files: Array<{
     id: string;
     title: string;
     path: string;
     kind: string;
     mime: string;
     size?: number;
     named_unix_ms: number;
     exists: boolean;
    }>;
    revision: number;
    before?: string;
   }>("agent.files", params, "agent_files", "agent_files", signal);
   viewOf(token);
   const files: AgentFileItem[] = (res.files ?? []).map(f => ({
    id: f.id,
    title: f.title,
    path: f.path,
    kind: f.kind,
    mime: f.mime,
    ...(typeof f.size === "number" ? { size: f.size } : {}),
    namedUnixMs: f.named_unix_ms ?? 0,
    exists: f.exists !== false,
   }));
   return {
    supported: true,
    files,
    revision: res.revision ?? 0,
    ...(res.before ? { before: res.before } : {}),
   };
  },

  async chatFileStat(token: string, filePath: string): Promise<ChatFileStat> {
   const v = viewOf(token);
   const signal = within(v);
   const pong = await v.active.client.ping(signal);
   const caps = pong.capabilities as Record<string, boolean> | undefined;
   const spec = validateWebChatFilePath(filePath);
   if (caps?.fs_read_range === true) {
    try {
     const res = await v.active.client.call<{
      path: string; name: string; mime: string; size: number; modified_unix_ms: number; version: string;
     }>("fs.stat_file", { path: spec.reqPath, target: viewTarget(v) }, "file_stat", "fs_read_range", signal);
     viewOf(token);
     const mime = res.mime && res.mime !== "application/octet-stream" ? res.mime : spec.mime;
     return {
      path: res.path || spec.reqPath,
      name: res.name?.trim() || pathBase(spec.reqPath),
      mime,
      size: res.size,
      modifiedUnixMs: res.modified_unix_ms ?? 0,
      version: res.version ?? "",
     };
    } catch (error) {
     // A Gram attachment may not have been downloaded to the host. The whole-file
     // reader checks the view and its grant again before fetching the attachment.
     if (caps.fs_read_file && (v.active.owner || caps.guest_tools) && webGramFallbackID(error, filePath, v.active.link)) {
      throw new Error("fs_read_range_unsupported");
     }
     throw mapWebFsReadFileError(error, pathBase(spec.reqPath), spec.maxBytes);
    }
   }
   const allowed = v.active.owner ? caps?.fs_read_file === true : (caps?.guest_tools === true && caps?.fs_read_file === true);
   if (!allowed) throw new Error("File preview is only available in the native desktop app.");
   throw new Error("fs_read_range_unsupported");
  },

  async chatFileRange(token: string, filePath: string, offset: number, length: number, version: string): Promise<ChatFileRange> {
   const v = viewOf(token);
   const signal = within(v);
   const pong = await v.active.client.ping(signal);
   const caps = pong.capabilities as Record<string, boolean> | undefined;
   const spec = validateWebChatFilePath(filePath);
   const safeOffset = Math.max(0, Math.floor(offset));
   const safeLength = Math.min(1024 * 1024, Math.max(1, Math.floor(length || 1024 * 1024)));
   if (caps?.fs_read_range === true) {
    try {
     const params: Record<string, unknown> = {
      path: spec.reqPath,
      target: viewTarget(v),
      offset: safeOffset,
      length: safeLength,
     };
     if (version) params.version = version;
     const res = await v.active.client.call<{
      offset: number; bytes_base64: string; eof: boolean; size: number; version: string;
     }>("fs.read_range", params, "file_range", "fs_read_range", signal);
     viewOf(token);
     return {
      offset: res.offset,
      size: res.size,
      dataBase64: res.bytes_base64 ?? "",
      eof: res.eof === true,
      version: res.version ?? "",
     };
    } catch (error) {
     if (error instanceof HerdrAPIError && error.code === "file_changed") {
      throw new Error("file_changed");
     }
     throw mapWebFsReadFileError(error, pathBase(spec.reqPath), spec.maxBytes);
    }
   }
   const allowed = v.active.owner ? caps?.fs_read_file === true : (caps?.guest_tools === true && caps?.fs_read_file === true);
   if (!allowed) throw new Error("File preview is only available in the native desktop app.");
   throw new Error("fs_read_range_unsupported");
  },

  async chatReplyImageThumbnail(token: string, path: string, topic: string, subagent: string, review: string, maxPx: number): Promise<ChatReplyImage | null> {
   const v = viewOf(token);
   const signal = within(v);
   if (!await v.active.client.supports("transcript_images", signal)) {
    throw new Error("This server doesn't support inline reply images.");
   }
   const clamped = Math.min(1024, Math.max(16, Math.round(maxPx || 640)));
   const baseParams: Record<string, unknown> = { target: viewTarget(v), path };
   if (topic !== "") baseParams.topic = topic;
   if (subagent !== "") baseParams.subagent = subagent;
   if (review !== "") baseParams.review = review;
   let res: { name: string; mime: string; size: number; sha256: string; width: number; height: number; data_base64: string };
   try {
    res = await retryBusy(() => v.active.client.call<typeof res>(
     "agent.transcript.image", { ...baseParams, thumbnail: { max_px: clamped } }, "transcript_image_thumbnail", "transcript_images", signal,
    ));
   } catch (error) {
    if (error instanceof HerdrAPIError && error.code === "thumbnail_unavailable") {
     return { ...await downloadReplyImage(offset => imageChunk(v, baseParams, offset, signal)), full: true };
    }
    throw error;
   }
   return {
    name: res.name,
    mime: "image/jpeg",
    size: res.size,
    sha256: res.sha256,
    width: res.width,
    height: res.height,
    dataBase64: res.data_base64,
   };
  },

  async chatReplyImageFull(token: string, path: string, topic: string, subagent: string, review: string): Promise<ChatReplyImage | null> {
   const v = viewOf(token);
   const signal = within(v);
   if (!await v.active.client.supports("transcript_images", signal)) {
    throw new Error("This server doesn't support inline reply images.");
   }
   const baseParams: Record<string, unknown> = { target: viewTarget(v), path };
   if (topic !== "") baseParams.topic = topic;
   if (subagent !== "") baseParams.subagent = subagent;
   if (review !== "") baseParams.review = review;
   return downloadReplyImage(offset => imageChunk(v, baseParams, offset, signal));
  },

  async gitmootMessageShow(token: string, id: string) {
   const v = viewOf(token);
   if (!v.active.owner) {
    throw new Error("Full Gitmoot messages aren't available in shared views.");
   }
   const trimmed = id.trim();
   if (!/^\d+$/.test(trimmed)) {
    throw new Error("invalid_params: message id must be digits");
   }
   const signal = within(v);
   if (!await v.active.client.supports("gitmoot_message_show", signal)) {
    throw new Error("This server doesn't support loading full Gitmoot messages.");
   }
   const raw = await v.active.client.call<{
    id: string | number;
    thread_id?: string | number | null;
    reply_to?: string | number | null;
    from?: string;
    to?: string;
    message?: string;
    created_at?: string;
    kind?: string;
   }>("gitmoot.message.show", { id: trimmed, target: viewTarget(v) }, "gitmoot_message", "gitmoot_message_show", signal);
   return {
    id: String(raw.id),
    ...(raw.thread_id != null && String(raw.thread_id) !== "" ? { thread_id: String(raw.thread_id) } : {}),
    ...(raw.reply_to != null && String(raw.reply_to) !== "" ? { reply_to: String(raw.reply_to) } : {}),
    from: raw.from ?? "",
    to: raw.to ?? "",
    message: raw.message ?? "",
    created_at: raw.created_at ?? "",
    kind: raw.kind ?? "message",
   };
  },

  async agentCommands(token: string) {
   const v = commandView(token);
   return v.active.client.call<ResponseResultAgentCommands>("agent.commands.list", { target: viewTarget(v) }, "agent_commands", "agent_commands", within(v));
  },

  // Not bound to the view: leaving the chat doesn't stop a command the agent already has.
  async runAgentCommand(token: string, command: string) {
   const v = commandView(token);
   return v.active.client.call<ResponseResultAgentCommandRun>("agent.commands.run", { target: viewTarget(v), command }, "agent_command_run", "agent_commands");
  },

  async agentSigninOptions(token: string): Promise<AgentSigninProvider[]> {
   return (await signinCall<{ providers?: AgentSigninProvider[] }>(signinView(token), "agent.signin.options", {}, "agent_signin_options")).providers ?? [];
  },
  agentSigninStart: (token: string, provider: string) => signin(token, "agent.signin.start", { provider }),
  agentSigninSubmit: (token: string, signinID: string, value: string) => signin(token, "agent.signin.submit", { signin_id: signinID, value }),
  agentSigninStatus: (token: string) => signin(token, "agent.signin.status", {}),
  async agentSigninCancel(token: string, signinID: string): Promise<void> { await signin(token, "agent.signin.cancel", { signin_id: signinID }); },
  // A browser can't take the page's return: the user pastes its address.
  async openAgentSignin(token: string, _signinID: string, address: string): Promise<void> {
   signinView(token);
   if (!URL.canParse(address) || new URL(address).protocol !== "https:") throw new Error("HerdrUp opens only secure sign-in pages.");
   (env.openWindow ?? ((url) => { window.open(url, "_blank", "noopener,noreferrer"); }))(address);
  },

  async reviewTranscript(token: string, review: string, topic: string, after: string, before: string, heldFrom: string): Promise<string> {
   if (review === "") throw new Error("no review");
   return transcript(token, { kind: "review", review, topic }, after, before, heldFrom);
  },

  // ---- Topics (desk_topics.go, herdr #475): a guest polls; the gate has no event stream ----

  async topicsAvailable(token: string): Promise<boolean> {
   const v = viewOf(token);
   if (!ompHarness(v.view.harness)) return false;
   const pong = await v.active.client.ping(within(v));
   return pong.capabilities?.agent_topics === true;
  },

  async topicsRefresh(token: string): Promise<void> {
   readTopics(viewOf(token));
  },

  async topicsFollow(token: string, shown: boolean): Promise<void> {
   const v = viewOf(token);
   v.topics.shown = shown;
   if (shown) readTopics(v, false);
   watchTopics(v);
  },

  async topicsFollowInbox(token: string, open: boolean): Promise<void> {
   const v = viewOf(token);
   v.topics.inbox = open;
   if (open && !v.topics.settled) readTopics(v, false);
   watchTopics(v);
  },

  async topicTranscript(token: string, topic: string, after: string, before: string, heldFrom: string): Promise<string> {
   if (topic === "") throw new Error("no topic");
   return transcript(token, { kind: "topic", topic }, after, before, heldFrom);
  },

  async topicsNew(token: string, title: string, message: string): Promise<string> {
   const v = viewOf(token);
   title = title.trim(); message = message.trim();
   if (title === "" || message === "") throw new Error("A topic needs a title and a first message.");
   if (messageTooLong(message)) throw new Error(TOPIC_TOO_LONG);
   const created = await topicsCall<{ topic_id: string }>(v, "agent.topics.new", { target: viewTarget(v), title, message }, "agent_topic_created");
   readTopics(v);
   return created.topic_id;
  },

  /** desk_topics.go TopicsSend: a message to one topic from the page's composer, its files going
   *  as the Inbox's do (panePromptAttachments: posted as Grams, named in the message); a refusal
   *  keeps them for a retry. */
  async topicsSend(token: string, topicID: string, text: string): Promise<TopicSendReply> {
   const v = viewOf(token);
   text = text.trim();
   const send = async (message: string): Promise<TopicSendReply> => {
    if (messageTooLong(message)) return { mode: "", delivery: "refused", problem: TOPIC_TOO_LONG };
    // A folder member without its terminal id is never written by its pane address (viewTarget).
    if (v.memberTerminal === "") return { mode: "", delivery: "refused", problem: NO_MEMBER_TERMINAL };
    try {
     const sent = untagged(await v.active.client.call("agent.topics.send", { target: viewTarget(v), topic_id: topicID, message }, "agent_topic_sent", "", within(v))) as { mode: string };
     return { mode: sent.mode, delivery: "sent" };
    } catch (error) {
     if (v.life.signal.aborted) throw error;
     const code = error instanceof HerdrAPIError ? error.code : error instanceof ErrUnsupported ? "unsupported" : "";
     const delivery = topicSendDelivery(code);
     // The agent's words when it answered; a broken link only says it may have arrived (iOS).
     const problem = code === "" ? "Couldn't confirm delivery. Check the topic before sending again." : topicsProblem(code, error instanceof HerdrAPIError ? error.apiMessage : "");
     return { mode: "", delivery, problem };
    } finally { readTopics(v); }
   };
   if (v.sending) throw new Error(ERR_SENDING);
   // A caption already over the cap can't go with any file: refused before one is posted (#534);
   // send checks the composed message too.
   if (messageTooLong(text)) return { mode: "", delivery: "refused", problem: TOPIC_TOO_LONG };
   v.sending = true;
   try {
    let reply: TopicSendReply | null = null;
    const withFiles = panePromptAttachments(token, text, async prompt => {
     reply = await send(prompt);
     if (reply.delivery === "refused") throw new Error(reply.problem ?? "The agent refused.");
     return "";
    }, topicID);
    if (withFiles === null) {
     if (text === "") throw new Error("prompt is empty");
     return await send(text);
    }
    try { await withFiles; } catch (error) { if ((reply as TopicSendReply | null)?.delivery !== "refused") throw error; }
    return reply!;
   } finally { v.sending = false; }
  },

  async topicsClose(token: string, topicID: string): Promise<void> {
   const v = viewOf(token);
   await topicsCall(v, "agent.topics.close", { target: viewTarget(v), topic_id: topicID }, "agent_topic_updated");
   readTopics(v);
  },

  async topicsReopen(token: string, topicID: string): Promise<void> {
   const v = viewOf(token);
   await topicsCall(v, "agent.topics.reopen", { target: viewTarget(v), topic_id: topicID }, "agent_topic_updated");
   readTopics(v);
  },

  async topicsRename(token: string, topicID: string, title: string): Promise<void> {
   const v = viewOf(token);
   title = title.trim();
   if (title === "") throw new Error("A topic needs a title.");
   await topicsCall(v, "agent.topics.rename", { target: viewTarget(v), topic_id: topicID, title }, "agent_topic_updated");
   readTopics(v);
  },

  // Suggestions and Organise (desk_topics.go, herdr #490): a guest may Start, Not now and Organise.
  async topicsAcceptSuggestion(token: string, suggestionID: string): Promise<string> {
   const v = viewOf(token);
   const accepted = await topicsCall<{ topic_id: string }>(v, "agent.topics.accept_suggestion", { target: viewTarget(v), suggestion_id: suggestionID }, "agent_topic_suggestion_accepted");
   readTopics(v);
   return accepted.topic_id;
  },

  async topicsDismissSuggestion(token: string, suggestionID: string): Promise<void> {
   const v = viewOf(token);
   await topicsCall(v, "agent.topics.dismiss_suggestion", { target: viewTarget(v), suggestion_id: suggestionID }, "agent_topic_suggestion_dismissed");
   readTopics(v);
  },

  async topicsOrganise(token: string): Promise<boolean> {
   const v = viewOf(token);
   const started = await topicsCall<{ queued: boolean }>(v, "agent.topics.organise", { target: viewTarget(v) }, "agent_topics_organise_started");
   readTopics(v);
   return started.queued;
  },

  async topicsSettleSuggestions(token: string, accept: string[], dismiss: string[]): Promise<string> {
   const v = viewOf(token);
   const target = viewTarget(v);
   let problem = "";
   const settle = async (id: string, start: boolean) => {
    try {
     await v.active.client.call(start ? "agent.topics.accept_suggestion" : "agent.topics.dismiss_suggestion", { target, suggestion_id: id },
      start ? "agent_topic_suggestion_accepted" : "agent_topic_suggestion_dismissed", "", within(v));
    } catch (error) {
     const code = error instanceof HerdrAPIError ? error.code : error instanceof ErrUnsupported ? "topics_unsupported" : "";
     if (!problem && code !== "already_accepted" && code !== "suggestion_not_found") problem = topicsProblem(code, error instanceof HerdrAPIError ? error.apiMessage : "");
    }
   };
   for (const id of accept) await settle(id, true);
   for (const id of dismiss) await settle(id, false);
   readTopics(v);
   return problem;
  },

  async chatPrompt(token: string, text: string): Promise<string> {
   const v = viewOf(token);
   if (v.sending) throw new Error(ERR_SENDING);
   v.sending = true;
   try {
    const submit = async (prompt: string) => {
     let result: { delivery?: string | null } | null = null, failure: unknown = null;
     // A plain terminal is no agent: its text is written to the pane without Enter.
     if (v.view.plainTerminal) {
      // Refused here, never sent, the composer puts it back (a definite not-sent).
      const problem = terminalTextProblem(prompt);
      if (problem !== null) throw notSent(new Error(problem));
      // As opening it (openTerminalView): a link renewed to another scope writes no shell.
      if (v.active.transport.scope !== "terminal") throw new OwnerRefusedError("pane.send_text");
      // app writeToTerminal: one line goes as it is; a draft with a line break goes as one
      // bracketed paste, so the break doesn't run the text before it. That is one call of its own
      // method, which every herdr that can't write one refuses, nothing written: no pong is relied
      // on, so a restart or a rollback between a pong and the write can't write it raw (#489).
      const params = { pane_id: viewTarget(v), text: prompt };
      const multiline = /[\r\n]/.test(prompt);
      try {
       await v.active.client.call(multiline ? "pane.send_bracketed_text" : "pane.send_text", params, "ok", "", within(v));
      } catch (error) {
       // herdr refused it, writing nothing: the user's reason, herdr's answer as its cause. The
       // composer keeps the draft on any rejection; NotSentError stays for a write that never
       // reached the socket.
       const refusal = multiline ? bracketedRefusal(error) : null;
       if (refusal !== null) throw new Error(refusal, { cause: error });
       failure = error;
      }
      return terminalWriteReceipt(failure);
     }
     // A folder member without its terminal id is never written by its pane address (viewTarget).
     if (v.memberTerminal === "") throw notSent(new Error(NO_MEMBER_TERMINAL));
     try { result = await v.active.client.call("agent.prompt", { target: viewTarget(v), text: prompt, wait: PROMPT_WAIT }, "agent_prompted", "", within(v)); } catch (error) { failure = error; }
     return promptReceipt(result, failure);
    };
    const withFiles = panePromptAttachments(token, text, submit, "");
    if (withFiles !== null) return await withFiles;
    if (text.trim() === "") throw new Error("prompt is empty");
    return await submit(text);
   } finally {
    v.sending = false;
    v.active.kick();
   }
  },

  async chatAnswer(token: string, askID: string, option: string): Promise<ChatAnswerReply> {
   const v = viewOf(token);
   try {
    // guest.Transport.AgentAnswer: straight to the relay, past the capability gate (answers.go).
    const result = await v.active.link.call<{ status?: ChatAnswerReply["status"] } | null>("agent.answer", { target: viewTarget(v), ask_id: askID, option }, within(v));
    return result?.status ? { status: result.status } : {};
   } catch (error) {
    if (error instanceof HerdrAPIError) {
     const reply: ChatAnswerReply = {};
     if (error.code !== "") reply.code = error.code;
     if (error.apiMessage !== "") reply.message = error.apiMessage;
     if (refusedHere(error.code)) reply.ownerAnswers = true;
     return reply;
    }
    throw error;
   } finally {
    v.active.kick();
   }
  },

  async chatAnswerForm(token: string, askID: string, values: Record<string, AskFormValue>): Promise<ChatAnswerFormReply> {
   const v = viewOf(token);
   try {
    // guest.Transport.AgentAnswerForm: straight to the relay, as agent.answer (answers.go).
    const result = await v.active.link.call<Pick<ChatAnswerFormReply, "status" | "answers"> | null>("agent.answer_form", { target: viewTarget(v), ask_id: askID, values }, within(v));
    return { ...(result?.status ? { status: result.status } : {}), answers: result?.answers ?? [] };
   } catch (error) {
    if (error instanceof HerdrAPIError) {
     const reply: ChatAnswerFormReply = {};
     if (error.code !== "") reply.code = error.code;
     if (error.apiMessage !== "") reply.message = error.apiMessage;
     if (refusedHere(error.code)) reply.ownerAnswers = true;
     return reply;
    }
    throw error;
   } finally {
    v.active.kick();
   }
  },

  async chatDismissAsk(token: string, askID: string): Promise<ChatDismissReply> {
   const v = viewOf(token);
   try {
    // guest.Transport.AgentDismissAsk: straight to the relay, as agent.answer_form (answers.go).
    const result = await v.active.link.call<{ dismissed?: boolean } | null>("agent.dismiss_ask", { target: viewTarget(v), ask_id: askID }, within(v));
    return result?.dismissed ? { dismissed: true } : {};
   } catch (error) {
    if (error instanceof HerdrAPIError) {
     const reply: ChatDismissReply = {};
     if (error.code !== "") reply.code = error.code;
     if (error.apiMessage !== "") reply.message = error.apiMessage;
     return reply;
    }
    throw error;
   } finally {
    v.active.kick();
   }
  },

  // desk_guest_answers.go GuestMenuKey: a refused key reads the agent again, and one still
  // blocked means a host that keeps answers for the owner (GuestPaneView.sendMenuKey), unless
  // this host has taken one of this guest's keys before.
  async guestMenuKey(token: string, key: string): Promise<GuestMenuKeyReply> {
   const v = viewOf(token);
   if (!GUEST_MENU_KEYS.includes(key)) throw new Error(`${JSON.stringify(key)} is not a menu key`);
   const target = viewTarget(v);
   try {
    await v.active.link.call("pane.send_keys", { pane_id: target, keys: [key] }, within(v));
    (v.active.keyTaken ??= new Set()).add(target);
    return {};
   } catch (error) {
    if (!(error instanceof HerdrAPIError && refusedHere(error.code))) throw error;
    if (v.active.keyTaken?.has(target)) return {};
    if (v.active.owner || Boolean(v.active.access.folderID) || v.active.transport.features.folder === true) {
     let list: GuestList;
     try { list = await listAgents(v.active.client, within(v)); } catch { return {}; }
     // The mounted agent (viewTarget): an owner link or folder share names no single agent (agentTarget is "").
     const { agents, availability } = sharedListing(list, target);
     return agents[0] && availability === "" && liveGroup(agents[0]).key === "needsYou" ? { ownerAnswers: true } : {};
    }
    let confirmed: ConfirmedGuestList<AgentInfo, GuestList>;
    try {
     confirmed = await confirmGuestList({
      fetch: (onRev, freshSession) => listAgents(v.active.client, within(v), onRev, freshSession),
      rows: list => list.agents,
      currentRev: () => v.active.transport.agentRev,
      target: () => v.active.access.agentTarget,
     });
    } catch { return {}; }
    if (confirmed.status !== "ok" || !confirmed.matched || !confirmed.list.running[confirmed.matchedIndex]) return {};
    return liveGroup(confirmed.matched).key === "needsYou" ? { ownerAnswers: true } : {};
   } finally {
    v.active.kick();
   }
  },

  async chatMenu(id: string, offersMarkdown: boolean): Promise<void> {
   const labels = ["Copy", ...(offersMarkdown ? ["Copy as Markdown"] : []), "Select Text"];
   const item = await showMenu(labels.map((label) => ({ label })));
   if (item !== null) emit("chatMenu", { id, item: item.label });
  },

  async paneMenu(o: PaneMenuOptions): Promise<boolean> {
   const l = active, view = mounted, link = currentOwnerLink();
   if (!l || o.paneID === "") return false;
   // The menu and its choice belong to the link and the agent page it was asked on: another
   // machine or page since (a slow ping, a choice made later) drops it, or its pane id would name
   // a pane there.
   const still = () => active === l && mounted === view;
   // Share, Avatar… (a host that stores avatars) and Close agent write (herdr#510): a link under
   // terminal scope. The menu offers them as the link is once its answers are in (a renewal may
   // have admitted it under chat meanwhile), and drops them if that changes before the choice.
   const writes = () => !!l.owner && l.transport.scope === "terminal";
   const pong = writes() && !o.plain ? await l.client.ping(l.life.signal).catch(() => null) : null;
   const muted = l.owner ? await desk.paneMuted(o.paneID) : null;
   if (!still()) return false;
   // A federated peer's agent is not this link's to share (PEER_NOT_SHARED): no Share, as on a
   // guest's page.
   const shares = o.canShare && writes() && view?.paneID === o.paneID && view.shareDetails !== null;
   const entries = webPaneMenu({ ...o, canShare: shares, canNewTerminal: !!o.canNewTerminal && writes() }, muted, { avatar: writes() && pong?.capabilities?.agent_avatar === true, close: writes() });
   void showMenu(entries).then(async (item) => {
    const action = item?.action;
    if (!action || !still()) return;
    if ((action === "share" || action === "avatar" || action === "close" || action === "new-terminal") && !writes()) return;
    // Go flips the stored mute before the page hears the choice.
    if (action === "mute" || action === "unmute") await desk.setPaneMuted(o.paneID, action === "mute");
    // Close agent is sent once the pane closed (choosePaneAction), on the menu's own link.
    if (action === "close" && !await closeAgent(link, o.paneID)) return;
    // The page acts on the pane id: once the page was mounted again meanwhile, this isn't its choice.
    if (!still()) return;
    // The avatar sheet it opens belongs to this link: the selection it carries (no link, no sheet).
    if (action === "avatar") { if (link) emit("paneActionChosen", { paneID: o.paneID, action, sheet: selectSheet(link, "avatar", o.paneID) }); }
    else emit("paneActionChosen", { paneID: o.paneID, action, sheet: null });
   });
   return true;
  },

  async gramMenu(id: string, items: string[]): Promise<boolean> {
   if (items.length === 0) return false;
   void showMenu(items.map((label) => ({ label }))).then((item) => { if (item !== null) emit("gramMenu", { id, item: item.label }); });
   return true;
  },

  async gramSenderAvatar(name: string) { return senderFace(name, active?.agents ?? []); },
  // desk_avatars.go AvatarImage: the agent's photo, fetched over the open link by its sha256
  // (agent.avatar.get, which herdr's owner gate allows), or unavailable when herdr's answer is
  // that there is none to draw for that agent (avatarAnswered, or bytes that are not the photo).
  // A failure on the way to herdr is an error, which avatars.ts asks again for on its next render.
  async avatarImage(target: string, sha256: string): Promise<AvatarPhoto> {
   const l = active;
   if (!l) throw new Error("not connected");
   if (!/^[0-9a-f]{64}$/.test(sha256)) return { unavailable: true };
   let image: { data_base64?: unknown };
   try {
    image = await l.client.call<{ data_base64?: unknown }>("agent.avatar.get", { target, sha256 }, "agent_avatar_image", "agent_avatar", l.life.signal);
   } catch (error) {
    if (avatarAnswered(error)) return { unavailable: true };
    throw error;
   }
   // Bytes that are not the photo are herdr's answer; anything else failed here (the page's own
   // Web Crypto, say), and is asked again.
   return avatarDataURL(typeof image.data_base64 === "string" ? image.data_base64 : "", sha256).then((url) => ({ url }), (error: unknown) => {
    if (error instanceof AvatarBytesError) return { unavailable: true };
    throw error;
   });
  },

  // ---- Terminal, read-only (desk_interaction.go) ----

  async startTerminal(token: string, streamID: string): Promise<void> {
   if (streamID === "" || streamID.length > 128) throw new Error("invalid terminal identity");
   const v = terminalViewOf(token);
   if (v.terminal) {
    if (v.terminal.id === streamID) return;
    throw new Error("another terminal surface is already open");
   }
   const target = viewTarget(v);
   const life = new AbortController();
   v.life.signal.addEventListener("abort", () => life.abort(), { once: true });
   const terminal: MountedTerminal = { id: streamID, life, pendingBatches: [], draining: false };
   life.signal.addEventListener("abort", () => {
    const batches = terminal.pendingBatches;
    terminal.pendingBatches = [];
    for (const batch of batches) {
     for (const w of batch.waiters) w.reject(new Error("terminal input is not connected"));
    }
   }, { once: true });
   v.terminal = terminal;
   let lines: AsyncIterator<unknown>;
   try {
    lines = v.active.link.stream("pane.stream", { pane_id: target, scrollback_lines: 1000, viewer_id: streamID }, life.signal)[Symbol.asyncIterator]();
    const ack = await lines.next();
    if (ack.done) throw new Error("pane.stream: ended before its acknowledgement");
    const value = ack.value;
    if (typeof value === "object" && value !== null && "error" in value && value.error != null) {
     const e = value.error as { code?: string; message?: string };
     // Structured, so the refusal below is told by its code, not by words in its message.
     throw v.active.client.mapError("pane.stream", new HerdrAPIError(e.code ?? "", e.message ?? "", value.error));
    }
    checkTag("pane.stream", typeof value === "object" && value !== null && "result" in value ? value.result : null, "stream_started");
   } catch (error) {
    if (v.terminal === terminal) v.terminal = null;
    life.abort();
    // herdr #497: a chat stream's agent isn't running (owner_paused): the open agent is paused
    // until a list has it again (republish, runGuest). An owner's pane.stream on a local agent's
    // pane is refused before it opens with owner_forbidden for the same reason, and only for it
    // (owner_gate.rs: under the grant's current scope, which a renewal may have narrowed since the
    // hello, a chat scope's pane methods need the agent running; pane.stream on a local pane is
    // otherwise allowed in both scopes), so it reads as paused too. A remote agent's pane is
    // refused for good: that stays an error.
    // A refusal can come from a session admitted under a narrowed scope: the page hears the
    // scope now, not at the next list (a mounted shell closes under chat scope).
    republish(v.active, { ownerScope: v.active.transport.scope });
    const agent = v.active.agents.find(a => a.pane_id === v.paneID);
    const code = error instanceof HerdrAPIError ? error.code : "";
    // Only pane_not_found / agent_not_found retire a started agent (startedAgents.ts); the open
    // view hears it now, not at the next list.
    if (code !== "" && v.active.started?.refused(v.paneID, code)) republish(v.active, { availability: ownerAvailability(v.active.agents, v.paneID) });
    // A plain terminal is never paused: its pane runs no agent, and a refusal stays an error.
    const pausedAtOpen = !v.view.plainTerminal && (code === OWNER_PAUSED || (!!v.active.owner && !agent?.machine_id && code === OWNER_FORBIDDEN));
    if (pausedAtOpen) {
     republish(v.active, { availability: "paused" });
     if (code !== OWNER_PAUSED) throw new Error(`pane.stream: herdr: ${OWNER_PAUSED}: the agent this stream watches is no longer running`);
    }
    throw error;
   }
   // A session admitted under another scope than the one published (a renewal changed it and
   // the page opened the stream again): the page hears the new one now, not at the next list.
   republish(v.active, { ownerScope: v.active.transport.scope });
   void (async () => {
    for (;;) {
     let event: { frame?: PaneStreamFrame; error?: string; reconnect?: boolean };
     let errorCode = "";
     try {
      const next = await lines.next();
      if (life.signal.aborted) return;
      event = next.done ? { error: "EOF" } : { frame: paneStreamFrame(next.value) };
     } catch (error) {
      if (life.signal.aborted) return;
      if (error instanceof HerdrAPIError) errorCode = error.code;
      event = { error: message(error) };
     }
     // herdr #410, #497: a slow/failed stream or grant scope change ends the stream on purpose
     // and asks the page to open a new one.
     if (webStreamEndedForReconnect(errorCode)) event = { ...event, reconnect: true };
     if (errorCode === OWNER_PAUSED) republish(v.active, { availability: "paused" });
     emit("terminalChanged", { token, streamID, ...event });
     if (event.error !== undefined) { life.abort(); void lines.return?.(); return; }
    }
   })();
  },

  async stopTerminal(token: string, streamID: string): Promise<void> {
   const v = mounted?.token === token ? mounted : toolTerminals.get(token);
   if (!v || v.terminal?.id !== streamID) return;
   v.terminal.life.abort();
   v.terminal = null;
  },

  /** TerminalInput over pane.send_text in <=8 KiB pieces: coalesces concurrent pending writes up to
   *  the 256 KiB UTF-8 byte boundary while an earlier send is in flight (0ms delay when idle) and
   *  never permanently bricks the terminal surface on a transient relay 429/backoff or network error. */
  async terminalInput(token: string, streamID: string, text: string): Promise<void> {
   const v = terminalViewOf(token);
   const textBytes = utf8Encoder.encode(text).length;
   if (textBytes > MAX_TERMINAL_INPUT_BYTES) throw new Error("paste exceeds 256 KiB; paste smaller sections");
   const target = viewTarget(v);
   if (streamID === "") {
    await v.active.link.call("pane.send_text", { pane_id: target, text }, within(v, AbortSignal.timeout(30_000)));
    return;
   }
   const terminal = v.terminal?.id === streamID ? v.terminal : null;
   if (!terminal || terminal.life.signal.aborted) throw new Error("terminal input is not connected");
   if (text === "") return;
   const { promise, resolve, reject } = Promise.withResolvers<void>();
   const last = terminal.pendingBatches.at(-1);
   if (last && last.bytes + textBytes <= MAX_TERMINAL_INPUT_BYTES) {
    last.text += text;
    last.bytes += textBytes;
    last.waiters.push({ resolve, reject });
   } else {
    terminal.pendingBatches.push({ text, bytes: textBytes, waiters: [{ resolve, reject }] });
   }
   if (!terminal.draining) {
    terminal.draining = true;
    void (async () => {
     try {
      while (!terminal.life.signal.aborted && terminal.pendingBatches.length > 0) {
       const batch = terminal.pendingBatches.shift()!;
       const timeout = AbortSignal.timeout(30_000);
       let failed: Error | null = null;
       for (let rest = batch.text; rest.length > 0;) {
        let n = Math.min(rest.length, 8 * 1024);
        if (n < rest.length && rest.charCodeAt(n) >= 0xdc00 && rest.charCodeAt(n) <= 0xdfff) n--;
        const part = rest.slice(0, n);
        rest = rest.slice(n);
        try {
         await v.active.link.call("pane.send_text", { pane_id: target, text: part }, AbortSignal.any([terminal.life.signal, timeout]));
        } catch (error) {
         failed = new Error(`input delivery uncertain; not resent: ${message(timeout.aborted ? timedOut() : error)}`);
         break;
        }
       }
       if (failed !== null) {
        for (const w of batch.waiters) w.reject(failed);
        const remaining = terminal.pendingBatches;
        terminal.pendingBatches = [];
        for (const pending of remaining) {
         for (const w of pending.waiters) w.reject(failed);
        }
       } else {
        for (const w of batch.waiters) w.resolve();
       }
      }
     } finally {
      terminal.draining = false;
      if (terminal.life.signal.aborted && terminal.pendingBatches.length > 0) {
       const aborted = new Error("input delivery uncertain; not resent: terminal input is not connected");
       const remaining = terminal.pendingBatches;
       terminal.pendingBatches = [];
       for (const pending of remaining) {
        for (const w of pending.waiters) w.reject(aborted);
       }
      }
     }
    })();
   }
   return promise;
  },

  /** Explicit fenced Press Enter for ChatView: delegates to terminalInput so ready-stream calls
   *  serialize behind terminal.pendingBatches and cancel immediately on StopTerminal/Refresh. */
  async terminalPressEnter(token: string, streamID: string): Promise<void> {
   return desk.terminalInput(token, streamID, "\r");
  },

  async terminalSize(token: string, streamID: string, cols: number, rows: number): Promise<void> {
   const v = terminalViewOf(token);
   if (cols < 2 || cols > 1000 || rows < 1 || rows > 500) throw new Error("invalid terminal size");
   const terminal = v.terminal?.id === streamID ? v.terminal : null;
   if (!terminal) throw new Error("terminal surface changed");
   await v.active.client.call("pane.set_pty_size", { pane_id: viewTarget(v), cols, rows, lock: true, viewer_id: streamID }, "pane_pty_size", "", terminal.life.signal);
  },

  async terminalHistory(token: string, cursor: string): Promise<TerminalHistoryPage> {
   const v = terminalViewOf(token);
   const target = viewTarget(v);
   try {
    const page = await v.active.client.call("pane.history", { pane_id: target, cursor }, "pane_history", "pane_history", within(v));
    return { page: untagged(page) };
   } catch (error) {
    if (error instanceof HerdrAPIError || error instanceof ErrUnsupported) return { unavailable: error.message };
    throw error;
   }
  },

  async readAgentText(token: string, recent: boolean): Promise<string> {
   const v = viewOf(token);
   // herdr's owner and guest gates both take recent or visible only (owner_gate.rs,
   // guest_gate.rs): recent text keeps the terminal's line wraps on the web.
   const source = recent ? "recent" : "visible";
   // desk_interaction.go ReadAgentText: a plain terminal's screen is the pane's (pane.read).
   const [method, target] = v.view.plainTerminal ? ["pane.read", { pane_id: viewTarget(v) }] : ["agent.read", { target: viewTarget(v) }];
   const result = await v.active.client.call<{ read?: { text?: string } }>(method, { ...target, source, format: "text" }, "pane_read", "", within(v));
   viewOf(token);
   return result.read?.text ?? "";
  },

  async wakeAgent(token: string): Promise<void> {
   const v = viewOf(token);
   await v.active.client.callRaw("pane.wake", { pane_id: viewTarget(v) }, "", within(v));
   v.active.kick();
  },

  // ---- Local only ----

  /** desk_interaction.go OpenExternalURL: http, https and mailto, in a new browsing context
   *  that cannot reach back into this page. */
  async openExternalURL(raw: string): Promise<void> {
   let scheme = "";
   try { scheme = new URL(raw).protocol; } catch { /* not a URL */ }
   if (scheme !== "https:" && scheme !== "http:" && scheme !== "mailto:") throw new Error("HerdrUp opens only web and e-mail links.");
   (env.openWindow ?? ((url) => { window.open(url, "_blank", "noopener,noreferrer"); }))(raw);
  },
 } satisfies Partial<DeskFns>;

 /** Owner access (web owner access D2c): this browser's link to one of the machines it was
  *  approved for, through ownerLink (its account statement in the hello), listing every agent
  *  there. The agent page, chat and Topics then work as for a guest's link. */
 async function connectOwner(m: EnvelopeMachine, statements: StatementSource, device: string, session: AbortSignal): Promise<void> {
  // One owner connect at a time: a newer one or a disconnect cancels this one while it reads
  // the key, and so does the end of the account session it was asked in (a sign-out or another
  // sign-in): it never links nor publishes a board.
  ownerPending?.abort();
  const pending = new AbortController();
  ownerPending = pending;
  const cancelled = AbortSignal.any([session, pending.signal]);
  try {
   const identity = await requireIdentity();
   const print = await identityFingerprint();
   cancelled.throwIfAborted();
   const { access, transport, link, client } = ownerConnection(m, identity, statements, device, { now, webSocket: env.webSocket });
   disconnect();
   const started = new StartedAgents();
   const l: Active = { id: "owner:" + m.hostID, access, owner: m, transport, link, client, life: new AbortController(), kick: () => {}, agents: [], conn: connection({ access, owner: m, transport }, print, "connecting", "", ""), listedAt: "", started };
   l.groups = new OwnerGroups(client, m.hostID, l.life.signal, () => publishBoard(l), now, env.openFolders);
   active = l;
   l.ownerLink = { machine: m, board: l.id, client, signal: l.life.signal, scope: () => transport.scope, agents: () => l.agents, relist: () => l.kick(), groups: l.groups,
    watchStart: () => { const watch = started.watch(); return { started: (agent) => { watch.started(agent); l.kick(); }, end: watch.end }; } };
   // One publication: the link with its owner context (link.ts; ownerLink.ts is its owner view),
   // so Gram and every owner group start once, on the same link.
   setLink(link, l.ownerLink);
   // The session ending ends the link too: its board and agent view go, the page goes idle.
   session.addEventListener("abort", () => { if (active === l) disconnectOwner(); }, { once: true, signal: l.life.signal });
   void runGuest(l, print).finally(() => shutdown(l));
  } finally {
   if (ownerPending === pending) ownerPending = null;
  }
 }

 /** Leaves the owner link, back to the machine list; an owner connect still reading the key ends too. */
 function disconnectOwner() {
  ownerPending?.abort();
  ownerPending = null;
  if (!active?.owner) return;
  disconnect();
  publishIdle();
 }

 /** Whether this desk's owner link to hostID is open and usable: the active link is that
  *  machine's, and its connection snapshot (made with the link, before any watcher hears of it,
  *  then as it publishes; Desk.state() says the same one) is connecting or connected, not failed.
  *  The chooser's Open goes straight back to it then. */
 function ownerLinkUsable(hostID: string): boolean {
  const phase = active?.owner?.hostID === hostID ? state().phase : "";
  return phase === "connecting" || phase === "connected";
 }

 const guestGramSource = {
  listGrants: unmaskedGrants,
  openGrant: openGuestGramGrant,
  onChange(f: () => void) { grantWatchers.add(f); return () => { grantWatchers.delete(f); }; },
 };
 return Object.assign(desk, { connectOwner, disconnectOwner, ownerLinkUsable, guestGramSource });
}

/** desk_avatars.go definitiveAvatarFailure: whether a failed agent.avatar.get is herdr's answer
 *  for that agent and photo (its error reply such as not_found, a herdr without agent_avatar, a
 *  result of another type), remembered for the connection. Anything else, a GuestError of any
 *  kind among them, failed on the way to herdr and is asked again. */
export function avatarAnswered(error: unknown): boolean {
 return error instanceof HerdrAPIError || error instanceof ErrUnsupported || error instanceof ResultTagError;
}

/** desk_avatars.go avatarBytesError: agent.avatar.get's bytes are not the photo asked for. */
export class AvatarBytesError extends Error {
 constructor(message: string) {
  super(message);
  this.name = "AvatarBytesError";
 }
}

/** desk_avatars.go loadAvatar + dataURL: agent.avatar.get's bytes as the data: URL the page
 *  draws, only when they are the photo asked for (their sha256) and an image (sniffed as PNG or
 *  JPEG, the two herdr takes): AvatarBytesError otherwise. Hashing them can fail too, as any Web
 *  Crypto call can; that error is thrown as it is. */
export async function avatarDataURL(base64: string, sha256: string): Promise<string> {
 // Only atob's refusal of malformed base64 is the reply's fault; building the bytes is not.
 let binary: string;
 try { binary = atob(base64); } catch (error) {
  if (error instanceof DOMException && error.name === "InvalidCharacterError") throw new AvatarBytesError("avatar is not base64");
  throw error;
 }
 const bytes = Uint8Array.from(binary, c => c.charCodeAt(0));
 const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
 if (Array.from(digest, b => b.toString(16).padStart(2, "0")).join("") !== sha256) throw new AvatarBytesError("avatar doesn't match its sha256");
 // The whole 8-byte PNG signature, as herdr checks it (persist/agent_avatars.rs).
 const png = bytes.length > 8 && [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((b, i) => bytes[i] === b);
 const jpeg = bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
 if (!png && !jpeg) throw new AvatarBytesError("avatar is not an image");
 return `data:${png ? "image/png" : "image/jpeg"};base64,${base64}`;
}

/** desk_guest_invite.go shareRoute's details for the link's own agents, on its machine label; null
 *  for a federated peer's agent, which an owner browser can't invite to (PEER_NOT_SHARED). */
function shareDetails(agent: AgentInfo, name: string, hostLabel: string): GuestShareDetails | null {
 const machine = agent.machine_id ?? "";
 if (machine !== "" && (agent.pane_id ?? "").startsWith(machine + "/")) return null;
 return { agentName: name, machineLabel: hostLabel };
}

/** The link's machine as its guests see it (desk_web_access.go machineLabel): the label sealed in
 *  the browser's approval as herdr takes it (shareLabel; an approval sealed before the desktop
 *  bounded it may carry more than herdr's 64 characters), else the machine's herdr host id. */
function linkShareLabel(l: Active): string {
 return shareLabel(l.access.machineLabel) || (l.owner?.hostID ?? "");
}


/** The page's Desk storage: IndexedDB for the key and the grant. */
export function browserEnv(): DeskEnv {
 return {
  identities: new IndexedDBIdentityStore(),
  grants: new IndexedDBGrantStore(),
  owner: localOwnerHint,
 };
}

type WebChatFileKind = "text" | "image" | "svg" | "media" | "document" | "archive";

const WEB_TEXT_EXT: Record<string, string> = {
 ".md": "text/markdown", ".markdown": "text/markdown", ".mdx": "text/markdown",
 ".html": "text/html", ".htm": "text/html",
 ".txt": "text/plain", ".log": "text/plain", ".diff": "text/plain", ".patch": "text/plain",
 ".csv": "text/csv", ".tsv": "text/tab-separated-values",
 ".json": "application/json", ".jsonc": "application/json", ".jsonl": "application/json",
 ".yaml": "text/yaml", ".yml": "text/yaml", ".toml": "application/toml", ".xml": "application/xml",
 ".ini": "text/plain", ".cfg": "text/plain", ".conf": "text/plain", ".sql": "text/plain",
 ".graphql": "text/plain", ".gql": "text/plain", ".proto": "text/plain",
 ".css": "text/css", ".scss": "text/css", ".sass": "text/css", ".less": "text/css",
 ".js": "text/javascript", ".mjs": "text/javascript", ".cjs": "text/javascript", ".jsx": "text/javascript",
 ".ts": "text/typescript", ".mts": "text/typescript", ".cts": "text/typescript", ".tsx": "text/typescript",
 ".go": "text/plain", ".rs": "text/plain", ".py": "text/plain", ".rb": "text/plain",
 ".java": "text/plain", ".kt": "text/plain", ".kts": "text/plain", ".swift": "text/plain",
 ".c": "text/plain", ".h": "text/plain", ".cc": "text/plain", ".cpp": "text/plain", ".hpp": "text/plain",
 ".sh": "text/plain", ".bash": "text/plain", ".zsh": "text/plain", ".fish": "text/plain",
 ".dockerfile": "text/plain", ".makefile": "text/plain",
};
const WEB_TEXT_NAMES = new Set(["Makefile", "Dockerfile", "Justfile", "Containerfile", "README", "LICENSE", "CHANGELOG", "NOTICE", "COPYING"]);
const WEB_IMAGE_EXT: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" };
const WEB_DOC_EXT: Record<string, { mime: string; maxBytes: number }> = {
 ".pdf": { mime: "application/pdf", maxBytes: DOCUMENT_SIZE_LIMITS.pdf },
 ".docx": { mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", maxBytes: DOCUMENT_SIZE_LIMITS.document },
 ".xlsx": { mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", maxBytes: DOCUMENT_SIZE_LIMITS.sheet },
 ".pptx": { mime: "application/vnd.openxmlformats-officedocument.presentationml.presentation", maxBytes: DOCUMENT_SIZE_LIMITS.slides },
};
const WEB_ARCHIVE_EXT: Record<string, string> = {
 ".zip": "application/zip", ".tar": "application/x-tar", ".gz": "application/gzip",
 ".tgz": "application/gzip", ".bz2": "application/x-bzip2", ".xz": "application/x-xz", ".7z": "application/x-7z-compressed",
};
const WEB_MEDIA_EXT: Record<string, string> = {
 ".mp3": "audio/mpeg", ".wav": "audio/wav", ".ogg": "audio/ogg", ".m4a": "audio/mp4", ".aac": "audio/aac", ".flac": "audio/flac",
 ".mp4": "video/mp4", ".webm": "video/webm", ".mov": "video/quicktime", ".m4v": "video/mp4",
};
const WEB_BLOCKED_PREFIXES = ["/etc", "/proc", "/sys", "/dev", "/boot", "/sbin", "/usr/sbin", "/run", "/var/log", "/var/run", "/var/spool", "/var/lib", "/private/etc", "/private/var/db", "/private/var/log", "/System", "/Library"];
const WEB_SECRET_NAMES = new Set(["authorized_keys", "known_hosts", "netrc", "_netrc", "pgpass", "id_rsa", "id_ed25519", "id_ecdsa", "id_dsa", "credentials", "secrets", "master.key", "credentials.json", "service-account.json"]);

function classifyWebChatFile(filePath: string): { mime: string; maxBytes: number; kind: WebChatFileKind } | null {
 const base = pathBase(filePath);
 const dot = base.lastIndexOf(".");
 const ext = dot > 0 ? base.slice(dot).toLowerCase() : "";
 if (ext === ".svg") return { mime: "image/svg+xml", maxBytes: TEXT_PREVIEW_MAX_BYTES, kind: "svg" };
 if (ext && WEB_TEXT_EXT[ext]) return { mime: WEB_TEXT_EXT[ext]!, maxBytes: TEXT_PREVIEW_MAX_BYTES, kind: "text" };
 if (ext && WEB_IMAGE_EXT[ext]) return { mime: WEB_IMAGE_EXT[ext]!, maxBytes: IMAGE_PREVIEW_MAX_BYTES, kind: "image" };
 if (ext && WEB_DOC_EXT[ext]) return { ...WEB_DOC_EXT[ext]!, kind: "document" };
 if (ext && WEB_MEDIA_EXT[ext]) return { mime: WEB_MEDIA_EXT[ext]!, maxBytes: MEDIA_PREVIEW_MAX_BYTES, kind: "media" };
 if (ext && WEB_ARCHIVE_EXT[ext]) return { mime: WEB_ARCHIVE_EXT[ext]!, maxBytes: MEDIA_PREVIEW_MAX_BYTES, kind: "archive" };
 if (WEB_TEXT_NAMES.has(base)) return { mime: "text/plain", maxBytes: TEXT_PREVIEW_MAX_BYTES, kind: "text" };
 return null;
}

function validateWebChatFilePath(rawPath: string): { reqPath: string; mime: string; maxBytes: number; kind: WebChatFileKind } {
 if (!rawPath || !rawPath.trim() || rawPath.length > 4096) throw new Error(READ_ERRORS.invalidPath);
 for (let i = 0; i < rawPath.length; i++) {
  const code = rawPath.charCodeAt(i);
  if (code < 0x20 || code === 0x7f) throw new Error(READ_ERRORS.invalidPath);
 }
 const lower = rawPath.toLowerCase();
 if (rawPath.includes("://") || lower.startsWith("data:") || lower.startsWith("mailto:") || lower.startsWith("javascript:")) {
  throw new Error("URLs cannot be opened as files.");
 }
 if (rawPath === "~" || rawPath.startsWith("~/")) throw new Error(READ_ERRORS.homeRelative);
 if (rawPath.endsWith("/")) throw new Error(READ_ERRORS.notRegular);
 const segments = rawPath.split("/");
 if (segments.includes("..")) throw new Error(READ_ERRORS.traversal);
 const reqPath = rawPath.replace(/\/+/g, "/").replace(/^\.\//, "");
 if (!reqPath || reqPath === "." || reqPath === "/") throw new Error(READ_ERRORS.invalidPath);
 const base = pathBase(reqPath);
 if (WEB_SECRET_NAMES.has(base.toLowerCase()) || base.toLowerCase().startsWith(".env") || /\.(pem|key|p12|pfx|kdbx)$/i.test(base)) {
  throw new Error(READ_ERRORS.secretFile);
 }
 if (segments.some(s => s.length > 1 && s.startsWith("."))) throw new Error(READ_ERRORS.hiddenFile);
 if (reqPath.startsWith("/") && WEB_BLOCKED_PREFIXES.some(p => reqPath === p || reqPath.startsWith(p + "/"))) {
  throw new Error(READ_ERRORS.systemFile);
 }
 const info = classifyWebChatFile(reqPath);
 if (!info) throw new Error(READ_ERRORS.unsupportedType);
 return { reqPath, ...info };
}

function validateWebChatFileBytes(bytes: Uint8Array, mime: string, kind: WebChatFileKind): void {
 if (kind === "media" || kind === "archive") {
  if (bytes.length === 0) throw new Error("Empty file cannot be previewed.");
  return;
 }
 if (kind === "text" || kind === "svg") {
  if (bytes.includes(0)) throw new Error("Binary files cannot be previewed as text.");
  return;
 }
 if (kind === "document") {
  if (mime === "application/pdf") {
   if (!(bytes.length >= 5 && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46 && bytes[4] === 0x2d)) {
    throw new Error("File content does not match PDF format.");
   }
   return;
  }
  const isZip = bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && (bytes[2] === 0x03 || bytes[2] === 0x05);
  if (!isZip) throw new Error("File content does not match Office document format.");
  return;
 }
 if (mime === "image/png" && !(bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47)) {
  throw new Error("File content does not match PNG image format.");
 }
 if (mime === "image/jpeg" && !(bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)) {
  throw new Error("File content does not match JPEG image format.");
 }
 if (mime === "image/gif" && !(bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46)) {
  throw new Error("File content does not match GIF image format.");
 }
 if (mime === "image/webp" && !(bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50)) {
  throw new Error("File content does not match WebP image format.");
 }
}

function webGramFallbackID(error: unknown, rawPath: string, link: WebLink): string | null {
 if (!(error instanceof HerdrAPIError) || (error.code !== "not_found" && error.code !== "guest_forbidden")) return null;
 if (!link.features().gram) return null;
 let stem = "";
 if (rawPath.startsWith("/tmp/herdr-photo-")) stem = rawPath.slice("/tmp/herdr-photo-".length);
 else if (rawPath.startsWith("/tmp/herdr-file-")) stem = rawPath.slice("/tmp/herdr-file-".length);
 else return null;
 const dot = stem.indexOf(".");
 const id = dot >= 0 ? stem.slice(0, dot) : stem;
 if (dot >= 0 && !/^[A-Za-z0-9]+$/.test(stem.slice(dot + 1))) return null;
 return /^gram-[A-Za-z0-9_-]+$/.test(id) ? id : null;
}

function mapWebFsReadFileError(error: unknown, name: string, limit: number): Error {
 if (error instanceof HerdrAPIError) {
  switch (error.code) {
   case "not_found": return new Error(READ_ERRORS.notFound);
   case "guest_forbidden":
   case "permission_denied": return new Error("Permission denied reading this file on the remote host.");
   case "file_too_large": return overPreviewLimit(name, displaySize(limit));
   case "not_a_file": return new Error(READ_ERRORS.notRegular);
   case "invalid_params": return new Error(READ_ERRORS.invalidPath);
   default: return new Error(error.apiMessage || error.message);
  }
 }
 return error instanceof Error ? error : new Error(String(error));
}

async function webGramDownloadPreview(link: WebLink, messageID: string, signal: AbortSignal): Promise<ChatFile> {
 const parts: Uint8Array[] = [];
 let total = 0;
 const { name, mime } = await readChunks(
  offset => link.call<FileChunk>("gram.get_file_chunk", { id: messageID, offset }, signal),
  0,
  piece => { parts.push(piece); total += piece.length; },
  () => {},
  signal,
  MEDIA_PREVIEW_MAX_BYTES,
 );
 const bytes = new Uint8Array(total);
 let offset = 0;
 for (const part of parts) { bytes.set(part, offset); offset += part.length; }
 const info = classifyWebChatFile(name) ?? (mime.startsWith("text/") ? { mime: mime.split(";")[0]!.trim(), maxBytes: TEXT_PREVIEW_MAX_BYTES, kind: "text" as const } : null);
 if (!info) throw new Error(READ_ERRORS.unsupportedType);
 if (bytes.length > info.maxBytes) {
  throw overPreviewLimit(name, displaySize(info.maxBytes), displaySize(bytes.length));
 }
 validateWebChatFileBytes(bytes, info.mime, info.kind);
 return { name: name.trim() || "attachment", mime: info.mime, size: bytes.length, dataBase64: toBase64(bytes) };
}

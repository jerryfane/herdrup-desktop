// The mounted agent view (desk_interaction.go interaction) and the shared agent as the last list
// gave it (link.agents), for the Desk methods outside desk.ts (gram.ts's composer attachments).

import type { GuestShareDetails } from "../mygo";
import type { WireFile } from "./gramInbox";

/** The fields of herdr's agent.list agent these readers use (herdrapi.AgentInfo): terminal_id is a
 *  folder share member's identity, a pane id only where it shows. */
export interface ListedAgent { pane_id: string; name?: string | null; terminal_id?: string; machine_id?: string | null; machine_label?: string | null }

export interface GuestView {
 token: string;
 paneID: string;
 /** Aborted when the view closes or the connection changes (interaction.ctx). */
 signal: AbortSignal;
 /** The agent as its guests would see it (desk_guest_invite.go shareRoute's details), on the
  *  link's machine label: the share sheet shows it, and the view's invite sends it. null for a
  *  federated peer's agent, which this browser can't share (PEER_NOT_SHARED). */
 shareDetails: GuestShareDetails | null;
 /** desk_interaction.go memberTerminal: a folder guest's member, the terminal id it opened on
  *  ("" when its listing had none); undefined for the owner and a single-agent guest. Every write
  *  and read of the agent names it (viewTarget), as herdr resolves a folder grant's target by it. */
 memberTerminal?: string;
 /** Server advertised `capabilities.guest_tools` for this guest view (set by guestChatAvailable). */
 guestTools?: boolean;
 /** The files of the non-expired Gram attachments listed for this view, by message id (interaction.gramAttachments). */
 gramAttachments?: Map<string, WireFile>;
}

/** desk_interaction.go errNoMemberTerminal. */
export const NO_MEMBER_TERMINAL = "this shared agent has no terminal id to read or write; reopen it from the folder";

/** desk_interaction.go viewTarget: the target every call of the view names, reads (transcript,
 *  agent.read, topics list, pane stream, history, size) and writes alike: the pane for the owner and
 *  a single-agent guest, the member's terminal for a folder guest, which without one is neither read
 *  nor written (its pane address may name another agent by then). No view call names v.paneID. */
export function viewTarget(v: GuestView): string {
 if (v.memberTerminal === undefined) return v.paneID;
 if (v.memberTerminal === "") throw new Error(NO_MEMBER_TERMINAL);
 return v.memberTerminal;
}

/** Why a browser offers no share of a federated peer's agent: herdr's owner gate refuses an
 *  owner browser's guest.invite.create routed to another machine (its `machine`), and runs one
 *  without it on the coordinator, where no such pane is. The desktop routes it over SSH. */
export const PEER_NOT_SHARED = "This agent runs on another machine: share it from the desktop app.";

let view: GuestView | null = null;
let agents: readonly ListedAgent[] = [];
let agentsRev = 0;
const viewWatchers = new Set<(view: GuestView | null) => void>();

export function currentView(): GuestView | null { return view; }

/** desk_interaction.go agentView: the view token names, while it is current. */
export function agentView(token: string): GuestView {
 if (view === null || view.token !== token || view.signal.aborted) throw new Error("agent view changed; request was not sent");
 return view;
}

/** The shared agent as listed last (none, or just the shared one: desk_guest.go runGuest). */
export function sharedAgents(): readonly ListedAgent[] { return agents; }

/** The grant agent revision the last sharedAgents() listing came from (0 when untagged/cleared). */
export function sharedAgentsRev(): number { return agentsRev; }

export function onViewChanged(f: (view: GuestView | null) => void): () => void {
 viewWatchers.add(f);
 return () => { viewWatchers.delete(f); };
}

/** For desk.ts only. */
export function setView(next: GuestView | null): void {
 if (next === view) return;
 view = next;
 for (const f of [...viewWatchers]) f(next);
}

/** For desk.ts only. */
export function setSharedAgents(next: readonly ListedAgent[], rev = 0): void { agents = next; agentsRev = rev; }

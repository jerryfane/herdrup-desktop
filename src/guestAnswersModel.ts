// Guest answers (herdrup f2df68b, App/ChatView.swift and App/GuestPaneView.swift; herdr #352
// d78b91c src/api/server/guest_gate.rs): a guest answers the shared agent's questions as the owner
// does — the chat's answer buttons and, while the agent waits on a menu, the owner's menu keys —
// unless a host older than guest answers keeps them for the owner.
import type { TranscriptPage } from "./interactionModel";

type PendingAsk = NonNullable<TranscriptPage["pending_ask"]>;

/** Who reads the page (ChatView.swift ChatViewer): the owner, or guest `me` of `owner`'s agent. */
export type Viewer = { guest: false } | { guest: true; me: string; owner: string };

/** Whose prompt this was, when it was not the reader's own (ChatView.swift byline): the owner
 *  reads a guest's as "nike · guest"; a guest reads the owner's as the owner's name and another
 *  guest's as theirs. herdr reports the author (`author`, `author_name`) after stripping the
 *  guest's "<name> (via HerdrUp): " prefix; anything but "guest" is the owner (AgentTranscript.swift). */
export function promptByline(viewer: Viewer, author: unknown, authorName: unknown): string | null {
 const guest = author === "guest", name = typeof authorName === "string" ? authorName : null;
 if (!viewer.guest) return guest ? `${name ?? "Guest"} · guest` : null;
 if (!guest) return viewer.owner || null;
 return name === viewer.me ? null : `${name ?? "Guest"} · guest`;
}

/** The host withheld `answerable` from a question the buttons could answer: a host that keeps
 *  answers for the owner (TranscriptPendingAsk.isWithheldFromCaller, AgentTranscript.swift:322-331).
 *  A multi-part, multi-select or free-text question is never answerable, so it says nothing; nor
 *  does an HTML form, whose `answerable` is always false (form_answerable decides instead). */
export function withheldFromCaller(ask: PendingAsk | undefined): boolean {
 if (!ask || ask.answerable || ask.form || ask.questions.length !== 1) return false;
 const only = ask.questions[0]!;
 return !only.multi && only.options.length > 0;
}

/** The owner a guest who cannot answer waits for, or null (ChatAskCard.waitingForOwner,
 *  ChatView.swift:1755-1758). */
export function waitingForOwner(viewer: Viewer, answersRefused: boolean): string | null {
 return answersRefused && viewer.guest ? viewer.owner : null;
}

/** The options are buttons, for a guest as for the owner (ChatAskCard.canAnswer, ChatView.swift:1810-1812),
 *  for the one single-select question herdr marks answerable. */
export function canAnswer(ask: PendingAsk, waiting: string | null): boolean {
 return waiting === null && ask.answerable && ask.questions.length === 1 && !ask.questions[0]!.multi;
}

/** Who an answer is credited to (ChatAskCard.chooser, ChatView.swift:1801-1808). A guest who may
 *  answer cannot tell whether they, the owner or another device chose, so the answer stands alone. */
export function chooser(viewer: Viewer, waiting: string | null): string {
 if (!viewer.guest) return "You chose ";
 return waiting === null ? "Chosen: " : `${waiting} chose `;
}

/** What a guest's page shows for the agent's question. */
export interface GuestQuestion {
 /** The line above the composer (GuestPaneView.noteRow, GuestPaneView.swift:557-584). */
 banner: string | null;
 /** Waiting while the agent asks, faint for the view-only reminder (noteRow's foregroundStyle, :579). */
 tone: "waiting" | "faint";
 /** The owner's menu keys show under the terminal (GuestPaneView.showsMenuKeys, :432). */
 menuKeys: boolean;
 /** The status label in place of the group's (GuestPaneView.statusPill, :411-413). */
 label: string | null;
}

/** A guest's question state. `group` is the agent's board group: a live agent is needsYou exactly
 *  when it is blocked or reports input_pending (herdr.GroupOf), which is herdrup's
 *  AgentInfo.isAwaitingMenuInput (Wire.swift:407) and GuestPaneView.isBlocked (:424-427). A stopped
 *  agent is not running (GuestPaneView availability .paused) and gets no line. `resizeRefused`: the
 *  host refused the guest's terminal size (onResizeRefused, :449). `typing`: the page types into
 *  the terminal (typesInTerminal), so it is not view-only. */
export function guestQuestion(agent: string, owner: string, group: string, answersRefused: boolean, terminal: boolean, resizeRefused = false, typing = false): GuestQuestion {
 if (group === "needsYou" && answersRefused) return { banner: `${agent} is asking a question only ${owner} can answer`, tone: "waiting", menuKeys: false, label: `needs ${owner}` };
 if (group === "needsYou") return { banner: terminal ? `${agent} is asking a question · answer with the keys below` : `${agent} is asking a question`, tone: "waiting", menuKeys: terminal, label: null };
 if (group === "stopped" || typing) return { banner: null, tone: "faint", menuKeys: false, label: null };
 return { banner: resizeRefused ? "View-only · this host doesn't support guest resizing" : "Terminal is view-only · send messages below", tone: "faint", menuKeys: false, label: null };
}

/** Whether the page types into the terminal: the owner's own, or a web owner's under a
 *  terminal-scope grant (herdr owner_gate.rs takes pane.send_text from it). A guest and a
 *  chat-scope owner only watch it. */
export function typesInTerminal(view: { guest: boolean }, connection: { ownerScope?: string } | undefined): boolean {
 return !view.guest || connection?.ownerScope === "terminal";
}

/** Whether the viewer opens owner-only detail sheets (review conversations and CI check details):
 *  on the owner's own page, or a web owner's under either scope (only the browser Desk sets
 *  `ownerScope`, on an owner link; herdr serves owner detail endpoints to every owner scope and
 *  omits `ci_checks` for guests). A share's rows stay read-only. */
export function opensOwnerDetails(guest: boolean, ownerScope: string | undefined): boolean {
 return !guest || ownerScope !== undefined;
}

/** Whether the viewer opens per-agent detail surfaces (per-agent prompt history, subagent / review
 *  / CI detail sheets): owners (desktop or web owner link), plus guests when the server advertises
 *  `capabilities.guest_tools`. */
export function opensAgentDetails(guest: boolean, ownerScope: string | undefined, guestTools: boolean): boolean {
 return opensOwnerDetails(guest, ownerScope) || guestTools;
}

/** A refused terminal size the page answers by keeping the host's grid (GuestPaneView
 *  onResizeRefused): a guest's (guest_forbidden), or a web owner's scope's (owner_forbidden). */
export function refusesResize(message: string): boolean {
 return message.includes("guest_forbidden") || message.includes("owner_forbidden");
}

/** A host that lacks pane.set_pty_size (ordinary herdr) stays on its own grid. */
export function unsupportedResize(message: string): boolean {
 return message.includes("does not know pane.set_pty_size") || message.includes("does not support pane.set_pty_size");
}

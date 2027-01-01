// What an agent's helpers wrote to it, as one card in the chat (owner 2026-12-30, his pick 4): each
// helper with the last it said and whether it still works; a press shows all it wrote. It used to
// be a card for every message. The iPhone app draws the same.
import { agentFold, clock, holdIn, type AgentMessageView, type AgentFold } from "./agentMessages";
import { nameFace } from "./agentPresentation";
import { fadeIn } from "./chatMotion";
import { placeRows } from "./placeRows";
import { initialTile } from "./faces";
import { runPart, type Entry, type TeamRow, type TranscriptSubagent } from "./interactionModel";

/** omp's first line of a message from another agent of the same session. */
const HEAD = /^Incoming IRC message from agent `([^`]+)`(?: \(reply to [^)]*\))?:?$/;
/** What omp tells the agent under the message: how to answer, and that its wait ended early. */
const TRAILER = /\n+(?:Sent while [^\n]*\n+)?If response expected, reply [\s\S]*$/;
export function helperMessage(entry: Entry): { from: string; text: string } | null {
 if (entry.kind !== "note" || (entry.source ?? "other") !== "other") return null;
 const from = HEAD.exec(entry.title ?? "")?.[1];
 return from ? { from, text: `\n${entry.body ?? ""}`.replace(TRAILER, "").trim() } : null;
}
/** Whether the chat says something else with `entry`: what gathers reports or messages above it
 *  begins anew below. Work, a plan and notes in between do not. */
export const movesOn = (entry: Entry): boolean =>
 entry.kind !== "note" && entry.kind !== "plan" && runPart(entry) === "row" && !(entry.kind === "turn_end" && entry.status === "done");

export interface HelperTeams {
 /** The cards by the note with their first message, whose place in the chat they take. */
 rows: Map<string, TeamRow>;
 /** The entries without the later messages a card holds. */
 entries: Entry[];
 /** The card of each message. */
 holders: Map<string, string>;
}
export function helperTeams(entries: Entry[], agents: readonly TranscriptSubagent[]): HelperTeams {
 const rows = new Map<string, TeamRow>(), holders = new Map<string, string>(), held = new Set<Entry>();
 let open: TeamRow | null = null;
 for (const entry of entries) {
  const message = helperMessage(entry);
  if (!message) { if (movesOn(entry)) open = null; continue; }
  if (open) held.add(entry); else rows.set(entry.id, open = { kind: "team", id: entry.id, helpers: [] });
  holders.set(entry.id, open.id);
  const said = { id: entry.id, ts_ms: entry.ts_ms, text: message.text };
  const helper = open.helpers.find(one => one.name === message.from);
  if (helper) { helper.messages.push(said); continue; }
  // omp names a helper's helper "Parent.Child".
  const status = (agents.findLast(agent => agent.id === message.from) ?? agents.findLast(agent => agent.id.endsWith(`.${message.from}`)))?.status;
  open.helpers.push({ name: message.from, messages: [said], ...(status ? { status } : {}) });
 }
 return { rows, entries: held.size ? entries.filter(entry => !held.has(entry)) : entries, holders };
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text?: string): HTMLElementTagNameMap[K] {
 const node = document.createElement(tag);
 if (className) node.className = className;
 if (text !== undefined) node.textContent = text;
 return node;
}
/** A message in one line, without the marks of its Markdown. */
const inLine = (text: string) => text.replace(/^\s*(?:#{1,6}|[-*>]|\d+\.)\s+/gm, "").replace(/\*\*|`/g, "").replace(/\s+/g, " ").trim().slice(0, 300);

type Helper = TeamRow["helpers"][number];
interface Line { fold: AgentFold; update(helper: Helper): void }
function helperLine(view: AgentMessageView, name: string): Line {
 const fold = agentFold(view, "chat-team-helper");
 const face = el("span", "chat-team-face"), badge = el("span", "chat-team-badge");
 const words = el("span", "chat-team-words"), who = el("span", "chat-team-who"), time = el("time"), last = el("span", "chat-team-last");
 const chevron = el("span", "chat-quiet-chevron"), state = el("span", "chat-team-state"), body = el("div", "chat-team-body");
 face.setAttribute("aria-hidden", "true"); chevron.setAttribute("aria-hidden", "true");
 // The last message stands below as well, and the word for the state is only for screen readers.
 last.dataset.findSkip = state.dataset.findSkip = "";
 face.append(initialTile(nameFace(name)), badge);
 who.append(el("b", "", name), time, state); words.append(who, last);
 fold.summary.append(face, words, chevron); fold.root.append(body);
 const drawn = new Map<string, HTMLElement>();
 const update = (helper: Helper) => {
  const latest = helper.messages.at(-1)!, status = helper.status ?? "unknown";
  if (badge.dataset.state !== status) {
   badge.dataset.state = status;
   badge.replaceChildren(...(status === "running" ? [el("span", "activity-spinner")] : []));
   state.textContent = { running: "still working", completed: "finished", failed: "failed", aborted: "stopped" }[status] ?? "";
  }
  time.textContent = clock(latest.ts_ms);
  last.textContent = inLine(latest.text);
  for (const message of helper.messages) if (!drawn.has(message.id)) {
   const text = el("div", "chat-team-message");
   text.append(view.markdown(message.text)); drawn.set(message.id, text);
  }
  // The time above is the last message's; the ones before it say their own.
  const alone = helper.messages.length === 1;
  placeRows(body, helper.messages.map(message => {
   const node = drawn.get(message.id)!; node.dataset.time = alone ? "" : clock(message.ts_ms); return node;
  }));
  holdIn(view, fold, helper.messages.map(message => `helper:${message.id}`));
 };
 return { fold, update };
}
const lines = new WeakMap<HTMLElement, { head: HTMLElement; lines: Map<string, Line> }>();
/** Draws a card into `previous` when that is one, so a message arriving takes neither the reader's
 *  focus nor what is open. `own`: whether they are helpers of the agent whose chat this is; in a
 *  helper's chat its parent writes too. */
export function renderHelperTeam(row: TeamRow, view: AgentMessageView, own: boolean, previous?: HTMLElement | null): HTMLElement {
 let known = previous ? lines.get(previous) : undefined, root = previous!;
 const fresh = !known;
 if (!known) {
  root = el("section", "chat-message chat-team");
  lines.set(root, known = { head: el("p", "chat-team-head"), lines: new Map() });
 }
 const { head, lines: drawn } = known, count = row.helpers.length, running = row.helpers.filter(helper => helper.status === "running").length;
 const noun = own ? "helper" : "agent";
 head.replaceChildren(el("b", "", `${count} ${noun}${count === 1 ? "" : "s"}`), ...(running ? [el("span", "", ` ${running} working`)] : []));
 const nodes = row.helpers.map(helper => {
  let line = drawn.get(helper.name);
  if (!line) { drawn.set(helper.name, line = helperLine(view, helper.name)); if (!fresh) fadeIn(line.fold.root); }
  line.update(helper); return line.fold.root;
 });
 placeRows(root, [head, ...nodes]);
 return root;
}

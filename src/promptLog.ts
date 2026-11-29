// Prompt history (D3 "Sections", herdrup's PromptLogView): a clock in the sidebar's bar and the
// agent toolbar, its badge the open prompts and unread replies of every machine, opening "Waiting
// on agents" as a popover when the window is wide and a sheet with Done when it is compact (as
// About topics, topicsView.ts openAbout). Each machine is read through Desk.PromptLog (Go routes
// a saved machine by its alias); the whole list is read again on prompt_log.changed, every 30 s
// while connected, and when the popover opens.
import "./promptLog.css";
import clockIcon from "../third_party/phosphor/web/clock.svg?url";
import { Desk, events, type AgentTarget, type BoardUpdate, type ConnState, type PeerSummary, type Row, type SavedMachineStatus } from "./mygo";
import { avatarFace } from "./avatars";
import { errorText } from "./errors";
import { initialTile, placeInitials } from "./faces";
import { appleSymbols } from "./platform";
import { deskOffers, federatedMachines, shareShown } from "./shellModel";
import { symbol, symbolNow } from "./symbol";
import { badgeCount, badgeText, buildBoard, canMarkRead, displayPrompt, entryAgentName, markAllTargets, markReadLocally, mergeReads, qualifiedPaneID, shortAge, subtitle, type PromptLogBatch, type PromptLogItem, type PromptLogMachine } from "./promptLogModel";
import { includeGuestPrompts, onIncludeGuestPromptsChanged } from "./promptLogPreference";

const POLL_MS = 30_000;
const compactQuery = matchMedia("(max-width: 700px)");

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function button(text: string, cls: string, run: () => void): HTMLButtonElement {
  const b = el("button", cls, text); b.type = "button"; b.onclick = run; return b;
}

let openAgent: (target: AgentTarget) => void = () => {};
let state: ConnState | null = null;
let board: BoardUpdate | null = null;
/** The owner connection the log is read for (`machineID\nsession`), "" when none is. */
let scope = "";
/** Bumped with the scope: reads and marks of an earlier one are dropped. */
let generation = 0;
/** Whether the connected herdr answered prompt_log.list: the clocks show from then on. */
let supported = false;
let saved: SavedMachineStatus[] = [];
let peers: PeerSummary[] = [];
let machines: PromptLogMachine[] = [];
let batches = new Map<string, PromptLogBatch>();
let failures: { label: string; error: string }[] = [];
let markFailure = "";
let reading: Promise<void> | null = null;
let readAgain = false;
let poll = 0;
let earlierOpen = false;
let dialog: HTMLDialogElement | null = null;
const clocks = new Set<HTMLElement>();

/** Whether this build's Desk reads prompt history (the browser's does not). */
export function promptLogOffered(): boolean {
  return deskOffers("promptLog", "promptLogMarkRead");
}

/** Wires the store to its events; open shows an agent's pane (main.ts openAgent). */
export function initPromptLog(open: (target: AgentTarget) => void) {
  openAgent = open;
  if (!promptLogOffered()) return;
  events.promptLogChanged.on(change => {
    if (scope && change.machineID === board?.machineID && change.session === board.session) void refresh();
  });
  events.machineStatusChanged.on(next => { if (scope) { saved = next; setMachines(); } });
  events.boardChanged.on(() => { if (scope) void readPeers(generation); });
  onIncludeGuestPromptsChanged(() => {
    paint();
    // Off only filters what is shown; on reads the guests' prompts the last reads left out.
    if (includeGuestPrompts()) void refresh();
  });
}

/** The connection and board main.ts shows; another owner connection starts over. */
export function updatePromptLog(next: ConnState, nextBoard: BoardUpdate | null) {
  state = next; board = nextBoard;
  const offered = promptLogOffered() && next.phase === "connected" && !shareShown(next) && !!nextBoard;
  const key = offered ? `${nextBoard!.machineID}\n${nextBoard!.session}` : "";
  if (key === scope) { if (dialog) paintDialog(); return; }
  scope = key; generation++;
  supported = false; batches = new Map(); failures = []; markFailure = ""; earlierOpen = false;
  saved = []; peers = []; machines = []; reading = null; readAgain = false;
  clearInterval(poll); poll = 0;
  dialog?.close();
  if (scope) {
    setMachines();
    const at = generation;
    void Promise.allSettled([Desk.machineStatuses(), readPeers(at)]).then(([statuses]) => {
      if (at !== generation || statuses.status !== "fulfilled") return;
      saved = statuses.value; setMachines();
    });
    poll = window.setInterval(() => void refresh(), POLL_MS);
  }
  paint();
}

async function readPeers(at: number) {
  const next = await Desk.peers().catch(() => null);
  if (at !== generation || !next || JSON.stringify(next) === JSON.stringify(peers)) return;
  peers = next; setMachines();
}

function setMachines() {
  const next = federatedMachines(state?.machine || "This machine", saved, peers);
  if (JSON.stringify(next) === JSON.stringify(machines)) return;
  machines = next; void refresh();
}

/** Reads every machine's log; a read asked for while one runs runs once after it. */
function refresh(): Promise<void> {
  if (!scope) return Promise.resolve();
  if (reading) { readAgain = true; return reading; }
  const at = generation;
  const run = (async () => {
    do {
      readAgain = false;
      const includeGuests = includeGuestPrompts();
      const reads = await Promise.all(machines.map(async machine => {
        try { return { machine, page: await Desk.promptLog(machine.alias, includeGuests) }; }
        catch (error) { return { machine, error: errorText(error) }; }
      }));
      if (at !== generation) return;
      const merged = mergeReads(batches, reads);
      batches = merged.batches; failures = merged.errors;
      if (merged.supported !== undefined) supported = merged.supported;
      paint();
    } while (readAgain && at === generation);
  })();
  reading = run;
  void run.finally(() => { if (reading === run) reading = null; });
  return run;
}

/** Marks items read (every unread reply shown, on every machine, when all), first here, then on
 *  each machine; reads the log again either way, as a saved machine's change raises no event here. */
async function markRead(items: PromptLogItem[] | "all") {
  const at = generation;
  let byMachine = new Map<string, string[] | null>();
  if (items === "all") byMachine = markAllTargets(batches, includeGuestPrompts());
  else for (const { machine, entry } of items) byMachine.set(machine.alias, [...(byMachine.get(machine.alias) ?? []), entry.id]);
  if (!byMachine.size) return;
  for (const [alias, ids] of byMachine) batches = markReadLocally(batches, alias, ids);
  markFailure = ""; paint();
  const results = await Promise.allSettled(Array.from(byMachine, ([alias, ids]) => Desk.promptLogMarkRead(alias, ids ?? [], ids === null)));
  if (at !== generation) return;
  const failed = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
  if (failed) markFailure = `Could not mark read: ${errorText(failed.reason)}`;
  void refresh();
}

// ---- The clock ----

/** The clock for the sidebar's bar ("bar": a capsule slot) or the agent toolbar ("capsule": a
 *  button), hidden until the connected herdr answers; its badge follows every read. */
export async function promptLogButton(kind: "bar" | "capsule"): Promise<HTMLElement> {
  const b = kind === "bar" ? el("div", "slot action prompt-log-button") : el("button", "prompt-log-button");
  if (b instanceof HTMLButtonElement) b.type = "button";
  else {
    b.tabIndex = 0; b.setAttribute("role", "button");
    b.onkeydown = event => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); openDialog(b); } };
  }
  b.title = "Prompt history";
  b.setAttribute("aria-haspopup", "dialog"); b.setAttribute("aria-expanded", "false");
  b.addEventListener("click", () => openDialog(b));
  if (appleSymbols()) b.append(await symbol("clock", 15, "medium"));
  else { const mask = el("span", "prompt-log-glyph"); mask.style.setProperty("--prompt-log-icon", `url("${clockIcon}")`); b.append(mask); }
  b.append(el("span", "prompt-log-badge"));
  clocks.add(b); paintClock(b, badgeCount(buildBoard(batches.values(), includeGuestPrompts())));
  return b;
}

function paintClock(b: HTMLElement, count: number) {
  b.hidden = !scope || !supported;
  const text = badgeText(count), badge = b.querySelector<HTMLElement>(".prompt-log-badge")!;
  badge.textContent = text; badge.hidden = !text;
  b.setAttribute("aria-label", count ? `Prompt history, ${count} waiting` : "Prompt history");
}

function paint() {
  const count = badgeCount(buildBoard(batches.values(), includeGuestPrompts()));
  for (const b of clocks) {
    // A bar rebuilt drops its clock.
    if (!b.isConnected) { clocks.delete(b); continue; }
    paintClock(b, count);
  }
  if (dialog) paintDialog();
}

// ---- Waiting on agents ----

function openDialog(anchor: HTMLElement) {
  dialog?.close();
  if (!scope || !supported) return;
  const popover = !compactQuery.matches;
  const d = el("dialog", popover ? "prompt-log prompt-log-popover" : "subagent-sheet prompt-log prompt-log-sheet");
  dialog = d;
  d.setAttribute("aria-label", "Prompt history");
  // showModal focuses the dialog, not its first button: a ring on Mark all read at every open.
  d.autofocus = true;
  // The popover is placed once, under the clock: a resize closes it (iPad drops a popover when
  // the size changes); the sheet stays.
  const resized = () => d.close();
  d.addEventListener("close", () => { removeEventListener("resize", resized); d.remove(); anchor.setAttribute("aria-expanded", "false"); if (dialog === d) dialog = null; }, { once: true });
  if (popover) {
    addEventListener("resize", resized);
    // A click on the transparent backdrop lands on the dialog itself, outside its box.
    d.addEventListener("click", event => {
      const r = d.getBoundingClientRect();
      if (event.target === d && (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom)) d.close();
    });
  }
  paintDialog();
  document.body.append(d); d.showModal(); anchor.setAttribute("aria-expanded", "true");
  if (popover) {
    const a = anchor.getBoundingClientRect(), width = Math.min(380, innerWidth - 16), top = a.bottom + 8;
    d.style.left = `${Math.max(8, Math.min(a.right - width, innerWidth - width - 8))}px`;
    d.style.top = `${top}px`; d.style.width = `${width}px`;
    d.style.maxHeight = `${Math.max(200, innerHeight - top - 16)}px`;
  }
  void placeInitials(d);
  void refresh();
}

/** The dialog's header and sections from the last reads, the focused control kept. */
function paintDialog() {
  const d = dialog;
  if (!d) return;
  const focused = (document.activeElement as HTMLElement | null)?.dataset.promptLogFocus;
  const shown = buildBoard(batches.values(), includeGuestPrompts());
  const header = el("header");
  header.append(el("strong", "", "Waiting on agents"));
  const actions = el("span", "prompt-log-header-actions");
  if (shown.newReplies.length) actions.append(focusable(button("Mark all read", "prompt-log-mark-all", () => void markRead("all")), "mark-all"));
  if (d.classList.contains("prompt-log-sheet")) actions.append(button("Done", "prompt-log-done", () => d.close()));
  header.append(actions);
  const body = d.querySelector<HTMLElement>(".prompt-log-body") ?? el("div", "prompt-log-body");
  const scroll = body.scrollTop;
  const rows = boardRows();
  const now = Date.now(), nodes: HTMLElement[] = [];
  for (const [title, items] of [["Needs you", shown.needsYou], ["Working", shown.working], ["New replies", shown.newReplies]] as const) {
    if (!items.length) continue;
    const section = el("section", "prompt-log-section");
    const head = el("div", "prompt-log-section-head");
    head.append(el("span", "prompt-log-section-title", title), el("span", "prompt-log-section-count", String(items.length)));
    section.append(head, ...items.map(item => itemRow(item, rows, now)));
    nodes.push(section);
  }
  if (shown.earlier.length) {
    const section = el("section", "prompt-log-section");
    const earlier = focusable(button("", "prompt-log-earlier", () => { earlierOpen = !earlierOpen; paintDialog(); }), "earlier");
    earlier.setAttribute("aria-expanded", String(earlierOpen));
    earlier.append(el("span", "prompt-log-section-title", "Earlier"), el("span", "prompt-log-spacer"), el("span", "prompt-log-section-count", String(shown.earlier.length)), symbolNow(earlierOpen ? "chevron.down" : "chevron.right", 12, "semibold", "prompt-log-chev"));
    section.append(earlier, ...(earlierOpen ? shown.earlier.map(item => itemRow(item, rows, now)) : []));
    nodes.push(section);
  }
  if (!nodes.length) nodes.push(el("p", "prompt-log-empty", reading && !batches.size ? "Loading…" : "No recent prompts"));
  for (const failure of failures) nodes.push(el("p", "prompt-log-note", `${failure.label}: ${failure.error || "could not be read"}`));
  if (markFailure) nodes.push(el("p", "prompt-log-note", markFailure));
  body.replaceChildren(...nodes);
  d.replaceChildren(header, body);
  body.scrollTop = scroll;
  if (focused) d.querySelector<HTMLElement>(`[data-prompt-log-focus="${CSS.escape(focused)}"]`)?.focus();
  if (d.isConnected) void placeInitials(d);
}

function focusable<T extends HTMLElement>(node: T, key: string): T {
  node.dataset.promptLogFocus = key; return node;
}

/** The connected board's agents by pane id, for their names and faces. */
function boardRows(): Map<string, Row> {
  const rows = new Map<string, Row>();
  if (!board) return rows;
  for (const section of board.board.sections) for (const row of section.rows) rows.set(row.id, row);
  for (const row of board.board.archived) rows.set(row.id, row);
  return rows;
}

const AGENT_TINTS: Record<string, number> = { claude: 1, codex: 2, gemini: 3 };

function itemRow(item: PromptLogItem, rows: Map<string, Row>, now: number): HTMLElement {
  const { entry, machine } = item;
  const paneID = qualifiedPaneID(machine.alias, entry.pane_id);
  const agent = rows.get(paneID);
  const name = agent?.title || entryAgentName(entry);
  const row = el("div", "prompt-log-row");
  const face = el("div", "avatar prompt-log-avatar");
  face.append(avatarFace(agent?.avatar, () => initialTile(agent ?? { initial: name.charAt(0).toUpperCase(), tint: AGENT_TINTS[entry.agent ?? ""] ?? 0 })));
  const lines = el("div", "prompt-log-lines");
  const first = el("div", "prompt-log-line");
  first.append(el("span", "prompt-log-prompt", displayPrompt(entry)), el("span", "prompt-log-age", shortAge(entry, now)));
  lines.append(first, el("div", "prompt-log-subtitle", subtitle(entry, name)));
  const actions = el("div", "prompt-log-actions");
  if (canMarkRead(entry)) actions.append(focusable(button("Mark read", "prompt-log-action", () => void markRead([item])), `read:${item.key}`));
  // A pane no longer on the board has nothing to open.
  if (agent) {
    actions.append(focusable(button("Open", "prompt-log-action", () => {
      dialog?.close();
      if (board) openAgent({ machineID: board.machineID, session: board.session === "default" ? "" : board.session, paneID });
    }), `open:${item.key}`));
  }
  row.append(face, lines);
  if (actions.childElementCount) row.append(actions);
  return row;
}

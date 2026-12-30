// Prompt history (D3 "Sections", herdrup's PromptLogView): a clock in the sidebar's bar and the
// agent toolbar, its badge the unread replies herdr counts and the prompts needing the owner,
// opening "Waiting on agents" as a popover when the window is wide and a sheet with Done when it
// is compact (as About topics, topicsView.ts openAbout). Each machine is read through
// Desk.PromptLog (Go routes a saved machine by its alias), page by page until the entries hold
// what herdr counts or the owner's Show older is met. prompt_log.changed reads the connected
// machine again; the whole list is read every 30 s while connected (without machines known to
// lack the log) and when the popover opens.
import { Desk, events, type AgentTarget, type BoardUpdate, type ConnState, type PeerSummary, type Row, type SavedMachineStatus } from "./mygo";
import { avatarFace } from "./avatars";
import { errorText } from "./errors";
import { initialTile, placeInitials } from "./faces";
import { createPromptHistoryClockButton, openPromptHistoryDialog, renderPromptHistoryFrame, setPromptHistoryFocusKey } from "./promptHistorySurface";
import { federatedMachines, promptLogOffered, shareShown } from "./shellModel";
import { symbolNow } from "./symbol";
import { badgeText, canMarkRead, clearReconnectedPeers, clearReconnectedUnsupportedPeers, displayPrompt, historicalAgent, markTargets, mergeFailures, mergeReads, olderPages, promptAgent, promptLogAgents, PromptLogAutoRead, PromptLogClocks, promptLogView, readLog, selectRefreshMachines, settleMarks, shortAge, subtitle, twinnedReading, updateUnsupportedPeers, withMarks, type PromptLogAgents, type PromptLogBatch, type PromptLogChat, type PromptLogFailure, type PromptLogItem, type PromptLogMachine, type PromptLogMark, type PromptLogRead, type PromptLogScope, type PromptLogView } from "./promptLogModel";
import { includeGuestPrompts, onIncludeGuestPromptsChanged } from "./promptLogPreference";
import type { OpenedPrompt } from "./chatJumpMine";

const POLL_MS = 30_000;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function button(text: string, cls: string, run: () => void): HTMLButtonElement {
  const b = el("button", cls, text); b.type = "button"; b.onclick = run; return b;
}

let openAgent: (target: AgentTarget, prompt: OpenedPrompt) => void = () => {};
/** The agent whose Chat the page shows (interaction.ts shownChat), null when none does. */
let shownChat: () => PromptLogChat | null = () => null;
/** Marks the replies of the chat the owner sees read (promptLogChatChanged). */
let autoRead = new PromptLogAutoRead();
let state: ConnState | null = null;
let board: BoardUpdate | null = null;
/** The owner board the log is read for, null when none is: reads and marks name it, and Go
 *  refuses them once Desk shows another. */
let scope: PromptLogScope | null = null;
/** Bumped with the scope: reads and marks of an earlier one are dropped. */
let generation = 0;
/** Whether the connected herdr answered prompt_log.list: the clocks show from then on. */
let supported = false;
let saved: SavedMachineStatus[] = [];
let peers: PeerSummary[] = [];
let machines: PromptLogMachine[] = [];
/** The last reads, as herdr answered them; marks are shown over them. */
let batches = new Map<string, PromptLogBatch>();
/** Marks shown read over the batches: while being sent (a refused one goes and its replies show
 *  unread again) and, once taken, until a read of their machine started after confirms them. */
let marks: PromptLogMark[] = [];
/** Orders reads' starts and marks' acks: a read started before a mark was taken confirms nothing. */
let sequence = 0;
/** What the clocks and the dialog show, built by paint. */
let view: PromptLogView = promptLogView(new Map(), false);
/** The pages each machine's read asks for at least, by alias (1 when absent): past those loaded
 *  once Show older asks for more. */
let leastPages = new Map<string, number>();
let failures: { label: string; error: string }[] = [];
let failuresByAlias = new Map<string, PromptLogFailure>();
let unsupportedPeers = new Map<string, number>();
let unsupportedClearedSeq = new Map<string, number>();
let markFailure = "";
let reading: Promise<void> | null = null;
let pendingRefresh: "all" | Set<string> | null = null;
let pendingIncludeUnsupported = false;
let poll = 0;
let earlierOpen = false;
let dialog: HTMLDialogElement | null = null;
const clocks = new PromptLogClocks<HTMLElement>();

/** Wires the store to its events; open shows an agent's page at a prompt (main.ts openAgent),
 *  chat answers the agent whose Chat shows (interaction.ts shownChat). */
export function initPromptLog(open: (target: AgentTarget, prompt: OpenedPrompt) => void, chat: () => PromptLogChat | null) {
  openAgent = open; shownChat = chat;
  if (!promptLogOffered()) return;
  window.addEventListener("focus", promptLogChatChanged);
  document.addEventListener("visibilitychange", promptLogChatChanged);
  events.promptLogChanged.on(change => {
    // `prompt_log.changed` is local to the connected herdr (never relayed from peers),
    // so only re-read the local machine instead of fanning out over SSH to every peer.
    if (scope && change.machineID === scope.machineID && change.session === scope.session) void refresh([""]);
  });
  events.machineStatusChanged.on(next => {
    if (!scope) return;
    const updated = clearReconnectedUnsupportedPeers(unsupportedPeers, saved, next);
    unsupportedPeers = updated.map;
    markUnsupportedCleared(updated.cleared);
    saved = next;
    if (!setMachines() && updated.cleared.length) void refresh(updated.cleared);
  });
  events.boardChanged.on(() => { if (scope) void readPeers(generation); });
  onIncludeGuestPromptsChanged(() => {
    // The entries read show filtered at once; herdr's counts are for the filter they were read
    // with, and on reads the guests' prompts the last reads left out.
    paint();
    void refresh();
  });
}

/** The connection and board main.ts shows; another owner connection starts over. */
export function updatePromptLog(next: ConnState, nextBoard: BoardUpdate | null) {
  state = next; board = nextBoard;
  const offered = promptLogOffered() && next.phase === "connected" && !shareShown(next) && !!nextBoard;
  const nextScope = offered ? { machineID: nextBoard!.machineID, session: nextBoard!.session } : null;
  if (nextScope?.machineID === scope?.machineID && nextScope?.session === scope?.session) {
    if (dialog) paintDialog();
    // The board's agents decide whose replies a chat shows.
    promptLogChatChanged();
    return;
  }
  scope = nextScope; generation++;
  supported = false; batches = new Map(); marks = []; leastPages = new Map(); failures = []; failuresByAlias = new Map(); unsupportedPeers = new Map(); unsupportedClearedSeq = new Map(); markFailure = ""; earlierOpen = false; autoRead = new PromptLogAutoRead();
  saved = []; peers = []; machines = []; reading = null; pendingRefresh = null; pendingIncludeUnsupported = false;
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

function markUnsupportedCleared(aliases: readonly string[]) {
  if (!aliases.length) return;
  const seq = ++sequence;
  for (const alias of aliases) unsupportedClearedSeq.set(alias, seq);
}

async function readPeers(at: number) {
  const next = await Desk.peers().catch(() => null);
  if (at !== generation || !next || JSON.stringify(next) === JSON.stringify(peers)) return;
  const updated = clearReconnectedPeers(unsupportedPeers, peers, next);
  unsupportedPeers = updated.map;
  markUnsupportedCleared(updated.cleared);
  peers = next;
  if (!setMachines() && updated.cleared.length) void refresh(updated.cleared);
}

function setMachines(): boolean {
  const next = federatedMachines(state?.machine || "This machine", saved, peers);
  if (JSON.stringify(next) === JSON.stringify(machines)) return false;
  machines = next; void refresh("all");
  return true;
}

/** Reads every target machine's log (or only `aliases` for local `prompt_log.changed` and
 *  targeted `markRead` confirmations); a read asked for while one runs coalesces and runs once
 *  after it. Peers known to lack `prompt_log` are skipped until re-probe, reachability change,
 *  or explicit popover open (`includeUnsupported`). */
function refresh(aliases: "all" | Iterable<string> = "all", opts?: { includeUnsupported?: boolean }): Promise<void> {
  if (!scope) return Promise.resolve();
  const includeUnsupported = !!opts?.includeUnsupported;
  if (reading) {
    if (aliases === "all" || pendingRefresh === "all") {
      pendingRefresh = "all";
    } else {
      pendingRefresh ??= new Set();
      for (const alias of aliases) pendingRefresh.add(alias);
    }
    pendingIncludeUnsupported ||= includeUnsupported;
    return reading;
  }
  const at = generation, read = scope;
  let current: "all" | Set<string> = aliases === "all" ? "all" : new Set(aliases);
  let currentIncludeUnsupported = includeUnsupported;
  const run = (async () => {
    for (;;) {
      const filter = current === "all" ? undefined : current;
      const targets = selectRefreshMachines(machines, unsupportedPeers, Date.now(), filter, currentIncludeUnsupported);
      if (targets.length) {
        const guests = includeGuestPrompts(), least = leastPages, started = ++sequence;
        const reads = await Promise.all(targets.map(async (machine): Promise<PromptLogRead> => {
          try { return { machine, guests, ...await readLog(before => Desk.promptLog(read.machineID, read.session, machine.alias, guests, before), least.get(machine.alias) ?? 1) }; }
          catch (error) { return { machine, guests, error: errorText(error) }; }
        }));
        if (at !== generation) return;
        const now = Date.now();
        unsupportedPeers = updateUnsupportedPeers(unsupportedPeers, reads, read, now, started, unsupportedClearedSeq);
        const merged = mergeReads(batches, reads, read, machines);
        failuresByAlias = mergeFailures(failuresByAlias, reads, read, machines);
        batches = merged.batches; failures = [...failuresByAlias.values()]; marks = settleMarks(marks, merged, started);
        if (merged.supported !== undefined) supported = merged.supported;
        paint();
      }
      if (!pendingRefresh || at !== generation) break;
      current = pendingRefresh;
      currentIncludeUnsupported = pendingIncludeUnsupported;
      pendingRefresh = null;
      pendingIncludeUnsupported = false;
    }
  })();
  reading = run;
  void run.finally(() => { if (reading === run) reading = null; });
  return run;
}

/** Marks items read (every unread reply shown, on every machine, when all) for the board shown,
 *  first here, then on each machine; reads the log again either way, as a saved machine's change
 *  raises no event here. A quiet mark (read once seen: promptLogChatChanged) says nothing when
 *  refused: its replies show unread again. */
async function markRead(items: PromptLogItem[] | "all", quiet = false) {
  if (!scope) return;
  const at = generation, { machineID, session } = scope;
  // Mark all read: the unread replies shown, as painted.
  const sent = items === "all" ? markTargets(view.board.newReplies, includeGuestPrompts()) : markTargets(items, false);
  if (!sent.length) return;
  marks = [...marks, ...sent]; if (!quiet) markFailure = ""; paint();
  const results = await Promise.allSettled(sent.map(mark => Desk.promptLogMarkRead(machineID, session, mark.alias, mark.all ? [] : mark.ids, mark.all)));
  if (at !== generation) return;
  // Taken, a mark stays shown until a read started after this confirms it (refresh).
  const acked = ++sequence;
  marks = marks.flatMap(mark => {
    const i = sent.indexOf(mark);
    return i < 0 ? [mark] : results[i]!.status === "fulfilled" ? [{ ...mark, acked }] : [];
  });
  const failed = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
  if (failed && !quiet) markFailure = `Could not mark read: ${errorText(failed.reason)}`;
  paint();
  await refresh(sent.map(mark => mark.alias));
}

/** Read once seen: the replies of the agent whose Chat the window shows (not hidden, minimized
 *  or in the background) are marked read; run when the chat shown, the window's visibility or
 *  focus, the board or the log may have changed. */
export function promptLogChatChanged() {
  if (!scope) return;
  const seen = document.visibilityState === "visible" ? shownChat() : null;
  const items = autoRead.next(seen, scope, withMarks(batches, marks).values(), boardAgents());
  if (items.length) void markRead(items, true);
}

// ---- The clock ----

/** The clock for the sidebar's bar or the agent toolbar: an icon button (buttons.css), hidden
 *  until the connected herdr answers; its badge follows every read. */
export async function promptLogButton(): Promise<HTMLElement> {
  const b = await createPromptHistoryClockButton({
    onOpen: (anchor, keyboard) => openDialog(anchor, keyboard),
    withBadge: true,
  });
  clocks.add(b); paintClock(b);
  return b;
}

/** Unregisters a prompt-history clock button when its toolbar unmounts. */
export function removePromptLogButton(b: HTMLElement) {
  clocks.delete(b);
}

function paintClock(b: HTMLElement) {
  b.hidden = !scope || !supported;
  const count = view.count, text = badgeText(count), badge = b.querySelector<HTMLElement>(".prompt-log-badge")!;
  badge.textContent = text; badge.hidden = !text;
  b.setAttribute("aria-label", count ? `Prompt history, ${count} waiting` : "Prompt history");
}

/** Builds what is shown from the last reads and the marks being sent, for the guest filter, and
 *  paints every clock and the dialog with it. */
function paint() {
  view = promptLogView(withMarks(batches, marks), includeGuestPrompts());
  for (const b of clocks) paintClock(b);
  if (dialog) paintDialog();
  promptLogChatChanged();
}

// ---- Waiting on agents ----

function openDialog(anchor: HTMLElement, keyboard = false) {
  dialog?.close();
  if (!scope || !supported) return;
  dialog = openPromptHistoryDialog({
    anchor,
    keyboard,
    paint: d => paintDialog(d),
    onClose: d => { if (dialog === d) dialog = null; },
  });
  void placeInitials(dialog);
  void refresh("all", { includeUnsupported: true });
}

/** Show older: each machine's read asks for one more page than it has loaded, and Earlier opens
 *  to show them. */
function showOlder() {
  leastPages = olderPages(batches, leastPages); earlierOpen = true;
  paintDialog();
  void refresh();
}

/** The dialog's header and sections from the last build, the focused control kept. */
function paintDialog(d: HTMLDialogElement | null = dialog) {
  if (!d) return;
  const shown = view.board;
  const headerActions = shown.newReplies.length ? [setPromptHistoryFocusKey(button("Mark all read", "prompt-log-mark-all", () => void markRead("all")), "mark-all")] : [];
  const agents = boardAgents();
  const now = Date.now(), nodes: HTMLElement[] = [];
  for (const [title, items] of [["Needs you", shown.needsYou], ["Working", shown.working], ["New replies", shown.newReplies]] as const) {
    if (!items.length) continue;
    const section = el("section", "prompt-log-section");
    const head = el("div", "prompt-log-section-head");
    head.append(el("span", "prompt-log-section-title", title), el("span", "prompt-log-section-count", String(items.length)));
    section.append(head, ...items.map(item => itemRow(item, agents, now)));
    nodes.push(section);
  }
  if (shown.earlier.length) {
    const section = el("section", "prompt-log-section");
    const earlier = setPromptHistoryFocusKey(button("", "prompt-log-earlier", () => { earlierOpen = !earlierOpen; paintDialog(); }), "earlier");
    earlier.setAttribute("aria-expanded", String(earlierOpen));
    earlier.append(el("span", "prompt-log-section-title", "Earlier"), el("span", "prompt-log-spacer"), el("span", "prompt-log-section-count", String(shown.earlier.length)), symbolNow(earlierOpen ? "chevron.down" : "chevron.right", 12, "semibold", "prompt-log-chev"));
    section.append(earlier, ...(earlierOpen ? shown.earlier.map(item => itemRow(item, agents, now)) : []));
    nodes.push(section);
  }
  if (!nodes.length) nodes.push(el("p", "prompt-log-empty", reading && !batches.size ? "Loading…" : "No recent prompts"));
  if (view.older) nodes.push(setPromptHistoryFocusKey(button("Show older", "prompt-log-older", showOlder), "older"));
  for (const failure of failures) nodes.push(el("p", "prompt-log-note", `${failure.label}: ${failure.error || "could not be read"}`));
  if (markFailure) nodes.push(el("p", "prompt-log-note", markFailure));
  renderPromptHistoryFrame(d, {
    title: "Waiting on agents",
    headerActions,
    nodes,
  });
  if (d.isConnected) void placeInitials(d);
}

/** The connected board's agents, to find each prompt's by its terminal or pane. */
function boardAgents(): PromptLogAgents<Row> {
  if (!board) return promptLogAgents<Row>([]);
  return promptLogAgents([...board.board.sections.flatMap(section => section.rows), ...board.board.archived]);
}

function itemRow(item: PromptLogItem, agents: PromptLogAgents<Row>, now: number): HTMLElement {
  const { entry, machine } = item;
  const agent = promptAgent(agents, machine.alias, entry);
  const row = el("div", "prompt-log-row");
  // The prompt opens its agent: a button, so Tab and Enter reach it as a click does. A prompt
  // whose agent is no longer on the board has nothing to open; one that moved to another
  // workspace opens at its pane now. Its page shows Chat at the prompt where the agent has Chat.
  const main = agent ? setPromptHistoryFocusKey(button("", "prompt-log-open", () => {
    dialog?.close();
    if (!board || !scope) return;
    const target = { machineID: board.machineID, session: board.session === "default" ? "" : board.session, paneID: agent.id };
    // Its chat shows already: Open only scrolls to the prompt, so the reply is read now.
    const shown = autoRead.open(shownChat(), scope, item, withMarks(batches, marks).values(), agents);
    const batch = batches.get(machine.alias), read = scope;
    openAgent(target, { ...entry, twinned: () => twinnedReading(batch, entry, before => Desk.promptLog(read.machineID, read.session, machine.alias, batch?.guests ?? includeGuestPrompts(), before)) });
    if (shown.length) void markRead(shown, true);
  }), `open:${item.key}`) : el("div", "prompt-log-open");
  const face = el("div", "avatar prompt-log-avatar");
  let name: string;
  if (agent) {
    name = agent.title;
    face.append(avatarFace(agent.avatar, () => initialTile(agent)));
  } else {
    // Gone from the board: named and drawn as the board would, with the label its machine's
    // agents report: its name's face, else its initial on no tint.
    const gone = historicalAgent(machine.alias, peers.find(peer => peer.alias === machine.alias)?.label ?? "", entry);
    name = gone.name;
    face.append(avatarFace(undefined, () => {
      const tile = initialTile({ initial: gone.initial, tint: gone.tint ?? 0 });
      if (gone.tint === null) tile.className = "tile prompt-log-untinted";
      return tile;
    }));
  }
  const markable = canMarkRead(entry);
  const lines = el("div", "prompt-log-lines");
  const first = el("div", "prompt-log-line");
  first.append(el("span", "prompt-log-prompt", displayPrompt(entry)));
  if (markable) {
    const ageSlot = el("span", "prompt-log-age-slot");
    const dot = el("span", "prompt-log-unread-dot");
    dot.setAttribute("aria-hidden", "true");
    ageSlot.append(dot, el("span", "prompt-log-age", shortAge(entry, now)));
    first.append(ageSlot);
  } else {
    first.append(el("span", "prompt-log-age", shortAge(entry, now)));
  }
  lines.append(first, el("div", "prompt-log-subtitle", subtitle(entry, name)));
  main.append(face, lines);
  row.append(main);
  if (markable) {
    const action = setPromptHistoryFocusKey(button("", "prompt-log-action", () => void markRead([item])), `read:${item.key}`);
    action.setAttribute("aria-label", "Mark read");
    action.title = "Mark read";
    action.append(symbolNow("checkmark", 12, "semibold", "prompt-log-check"));
    row.append(action);
  }
  return row;
}

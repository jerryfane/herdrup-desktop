// The status board, built in the browser: internal/herdr BuildBoard(agents, view) and DisplayName,
// as the desktop publishes them. A guest's link (desk_guest.go runGuest :272-275) has an empty view:
// no query, no folder, no star. An owner's link has the machine's folder document (agent.groups.get,
// groups.ts), the folders open on this browser and the sidebar search (folders.go layout).
// Pinned to Go by internal/herdr/testdata/web_board.golden.json.

import type { Avatar, AvatarFace, Board, Folder, Item, Row, Section } from "../mygo";
import { nameFace, shownName, trimLeadingSpace } from "../agentPresentation";
import { backgroundWorkTotal, normalizeBackgroundWork, sumBackgroundWork } from "../backgroundWork";
import { decodeAgentHibernation } from "../hibernation";

/** herdrapi.AgentGroupFolder: one folder of the owner's document (herdr's JSON names). */
export interface AgentGroupFolder { id: string; name: string; order: number; members?: string[] | null }
/** herdrapi.ResponseResultAgentGroups untagged: the folders-and-stars document (folders.go Groups). */
export interface Groups { folders: AgentGroupFolder[] | null; stars: string[] | null; revision: number }

/** board.go View: the folder document (none: no folder, no star), the open folders, the search. */
export interface BoardView { groups?: Groups | null; open?: Readonly<Record<string, boolean>>; query?: string }

/** The agent.list agent fields the board reads (herdrapi.AgentInfo, herdr's JSON names). A
 *  pointer field is absent or null when Go's is nil. */
export interface AgentInfo {
 pane_id?: string;
 terminal_id?: string;
 name?: string | null;
 terminal_title_stripped?: string | null;
 agent?: string | null;
 agent_status?: string;
 input_pending?: boolean | null;
 last_known_status?: string | null;
 /** An object when archived; any other value means not archived (herdrapi compat.go:5-25). */
 archived?: unknown;
 last_completed_turn?: { completed_unix_ms?: number } | null;
 cwd?: string | null;
 foreground_cwd?: string | null;
 reachability?: string | null;
 avatar?: { style?: string; mascot?: string | null; sha256?: string | null } | null;
 account_unresolved?: boolean | null;
 account?: string | null;
 status_since_unix_ms?: number | null;
 machine_id?: string | null;
 machine_label?: string | null;
 topic_sessions?: { topic_id?: string; title?: string | null; created_unix_ms?: number | null }[] | null;
 background_work?: { subagents?: number; reviews?: number; ci_checks?: number } | null;
 hibernated?: boolean | null;
 hibernated_since_unix_ms?: number | null;
 setup_required?: { reason?: string } | null;
}

interface ArchivedInfo { at?: string; by?: string; reason?: string | null }

// board.go:20-38: the order is the board's point.
const enum Group { NeedsYou, Stopped, Unrecognised, Working, Idle }
const groupLabels = ["needs you", "stopped", "unrecognised", "working", "idle"];
const groupKeys = ["needsYou", "stopped", "unrecognised", "working", "idle"];
// board.go:249
const badgeOf = ["waiting", "stopped", "unrecognised", "working", "none"];
// avatar.go:11
const mascots = ["herdy", "bot", "blip", "tri", "squib", "zag", "cub", "dome", "pip", "prism", "nib", "drop"];

const str = (s: string | null | undefined) => s ?? "";

// compat.go:20: only an object is archived provenance.
function archivedOf(a: AgentInfo): ArchivedInfo | null {
 const v = a.archived;
 return typeof v === "object" && v !== null && !Array.isArray(v) ? v as ArchivedInfo : null;
}

/** Whether a listed agent is archived (compat.go:20). */
export function isArchived(a: AgentInfo): boolean { return archivedOf(a) !== null; }

// board.go:51-71, always live on the board.
function groupOf(a: AgentInfo): Group {
 const status = a.agent_status ?? "";
 if (a.input_pending === true || status === "blocked") return Group.NeedsYou;
 switch (status) {
  case "working": return Group.Working;
  case "idle": case "done": return Group.Idle;
  case "unknown": if (a.last_known_status === "blocked") return Group.NeedsYou;
 }
 return Group.Unrecognised;
}

/** GroupOf(a, true)'s Key and Label, for an agent view's group and status (desk_interaction.go
 *  OpenAgentView). */
export function liveGroup(a: AgentInfo): { key: string; label: string } {
 const g = groupOf(a);
 return { key: groupKeys[g]!, label: groupLabels[g]! };
}

// Go's string order is UTF-8 byte order, i.e. code point order; JS < compares UTF-16 units.
function goCompare(a: string, b: string): number {
 const n = Math.min(a.length, b.length);
 for (let i = 0; i < n; i++) {
  const x = a.charCodeAt(i), y = b.charCodeAt(i);
  if (x !== y) return fold(x) - fold(y);
 }
 return a.length - b.length;
}
const fold = (u: number) => u >= 0xe000 ? u - 0x800 : u >= 0xd800 ? u + 0x2000 : u;

/** BuildBoard(agents, view) (board.go:183-247 with folders.go:281-414). */
export function buildBoard(agents: AgentInfo[], view: BoardView = {}): Board {
 const live: Array<{ info: AgentInfo; group: Group }> = [];
 const archived: Array<{ info: AgentInfo; arc: ArchivedInfo }> = [];
 for (const info of agents) {
  const arc = archivedOf(info);
  if (arc) archived.push({ info, arc });
  else live.push({ info, group: groupOf(info) });
 }
 // board.go:197-204: newest archived first.
 archived.sort((x, y) => goCompare(str(y.arc.at), str(x.arc.at)));
 const board: Board = { sections: [], archived: [], needsYou: 0, total: live.length, emptyFolders: [] };
 for (const { info, arc } of archived) {
  const row = rowOf(info, Group.Idle);
  row.archivedNote = archivedNote(arc);
  board.archived.push(row);
 }
 // board.go:205-221: by group, most recently finished turn, then pane id.
 // No completed turn sorts last (Go's math.MinInt64).
 const completed = (a: AgentInfo) => a.last_completed_turn == null ? -Infinity : a.last_completed_turn.completed_unix_ms ?? 0;
 live.sort((x, y) => {
  if (x.group !== y.group) return x.group - y.group;
  const tx = completed(x.info), ty = completed(y.info);
  if (tx !== ty) return tx > ty ? -1 : 1;
  return goCompare(str(x.info.pane_id), str(y.info.pane_id));
 });
 // board.go:222-239: the rows the query matches, by section.
 const query = view.query ?? "";
 const members: Member[] = [];
 let section: Section | undefined;
 for (const { info, group } of live) {
  if (group === Group.NeedsYou) board.needsYou++;
  const row = rowOf(info, group);
  const bg = normalizeBackgroundWork(info.background_work);
  if (bg !== null && group !== Group.Working) {
   row.backgroundWork = backgroundWorkTotal(bg);
   row.backgroundWorkBreakdown = bg;
  }
  if (!matches(row.match, query)) continue;
  if (section === undefined || section.key !== groupKeys[group]) {
   section = { key: groupKeys[group]!, label: groupLabels[group]!, collapsed: group === Group.Idle, rows: [], items: [], agentCount: 0 };
   board.sections.push(section);
  }
  section.rows.push(row);
  members.push({ row, group, completed: completed(info) });
 }
 // board.go:240-246: while searching every folder counts as open, and none is empty.
 const open = (id: string) => query !== "" || view.open?.[id] === true;
 [board.sections, board.emptyFolders] = layout(board.sections, members, view.groups ?? null, open);
 if (query !== "") board.emptyFolders = [];
 return board;
}

/** board.go Matches: the query inside one of the row's match strings, ignoring case. */
function matches(match: readonly string[], query: string): boolean {
 if (query === "") return true;
 const q = goLower(query);
 return match.some((s) => goLower(s).includes(q));
}

// Go strings.ToLower: unicode.ToLower rune by rune. JS lowers in context (a final sigma) and maps
// U+0130 to two runes; Go's simple mapping takes neither.
const goLower = (s: string) => Array.from(s, (c) => c === "\u0130" ? "i" : c === "\u03a3" ? "\u03c3" : c.toLowerCase()).join("");

// ---- folders.go: folders and stars ----

/** folders.go member: a row with its group and its last completed turn (the list's recency). */
interface Member { row: Row; group: Group; completed: number }

// folders.go:215-256
function summarise(f: AgentGroupFolder, members: readonly Member[], open: boolean): Folder {
 const s: Folder = { id: f.id, name: f.name, open, waiting: 0, stopped: 0, count: "", summary: "", picture: [] };
 const waiting: string[] = [], stopped: string[] = [];
 let working = 0;
 members.forEach((m, i) => {
  if (i < 4) s.picture.push(m.row);
  if (m.group === Group.NeedsYou) waiting.push(m.row.title);
  else if (m.group === Group.Stopped) stopped.push(m.row.title);
  else if (m.group === Group.Working) working++;
 });
 s.waiting = waiting.length; s.stopped = stopped.length;
 const bgSummary = sumBackgroundWork(members.map((m) => m.row));
 if (bgSummary.breakdown !== null) {
  s.backgroundWork = bgSummary.total;
  s.backgroundWorkBreakdown = bgSummary.breakdown;
 }
 s.count = members.length === 1 ? "1 agent" : `${members.length} agents`;
 const parts: string[] = [];
 if (waiting.length > 0) parts.push(phrase(waiting, "needs you", "need you"));
 if (stopped.length > 0) parts.push(phrase(stopped, "stopped", "stopped"));
 s.summary = members.length === 0 ? "empty" : parts.length > 0 ? parts.join(" · ") : working > 0 ? `${working} working` : "idle";
 return s;
}

// folders.go:258-266
function phrase(names: readonly string[], one: string, many: string): string {
 if (names.length === 1) return `${names[0]} ${one}`;
 if (names.length === 2) return `${names[0]} and ${names[1]} ${many}`;
 return `${names.length} ${many}`;
}

/** folders.go OrderedFolders: the folders in display order, by order, then by their place in the
 *  document (the board's layout and the folder menus). */
export function orderedFolders(g: Groups): AgentGroupFolder[] {
 return [...g.folders ?? []].sort((a, b) => a.order - b.order);
}

/** folders.go layout (281-414), herdrup's AgentFolderLayout: a starred agent first within its state;
 *  a folder's agents leave their sections, the folder row sitting in its most urgent agent's section
 *  after the starred agents and among the others by recency (on a tie the folder first), its agents
 *  following it when open; a folder with none of its agents listed goes to the empty folders. */
function layout(sections: Section[], members: readonly Member[], g: Groups | null, open: (id: string) => boolean): [Section[], Folder[]] {
 const doc: Groups = g ?? { folders: [], stars: [], revision: 0 };
 const stars = new Set(doc.stars ?? []);
 const starred = (r: Row) => r.name !== "" && stars.has(r.name);
 const ordered = orderedFolders(doc);
 const folderOf = new Map<string, string>();
 for (const f of ordered) for (const m of f.members ?? []) if (!folderOf.has(m)) folderOf.set(m, f.id);
 const folderID = (r: Row) => r.name === "" ? "" : folderOf.get(r.name) ?? "";

 // members holds every row in section order; split it back into sections.
 const bySection: Member[][] = [];
 let k = 0;
 for (const s of sections) { bySection.push(members.slice(k, k + s.rows.length)); k += s.rows.length; }

 const membersOf = new Map<string, Member[]>();
 for (const rows of bySection) {
  for (const m of [...rows.filter((m) => starred(m.row)), ...rows.filter((m) => !starred(m.row))]) {
   const id = folderID(m.row);
   if (id === "") continue;
   const ms = membersOf.get(id);
   if (ms) ms.push(m); else membersOf.set(id, [m]);
  }
 }

 // Each folder with its recency: its most recently active agent's, read once.
 type Placed = { folder: Folder; members: Member[]; recency: number };
 const summaries = new Map<Group, Placed[]>();
 const empty: Folder[] = [];
 for (const f of ordered) {
  const ms = membersOf.get(f.id) ?? [];
  const s = summarise(f, ms, open(f.id));
  if (ms.length === 0) { empty.push(s); continue; }
  const placed = { folder: s, members: ms, recency: ms.reduce((best, m) => Math.max(best, m.completed), -Infinity) };
  const group = summaries.get(ms[0]!.group);
  if (group) group.push(placed); else summaries.set(ms[0]!.group, [placed]);
 }

 // Go's omitempty: an agent outside any folder has no folderID.
 const agent = (r: Row, star: boolean, folder: string): Item => {
  const row: Row = { ...r, starred: star };
  if (folder !== "") row.folderID = folder;
  return { kind: "agent", row };
 };
 const out: Section[] = [];
 sections.forEach((s, i) => {
  const rows = bySection[i]!;
  const loose = rows.filter((m) => folderID(m.row) === "");
  const items: Item[] = loose.filter((m) => starred(m.row)).map((m) => agent(m.row, true, ""));
  const others = loose.filter((m) => !starred(m.row));
  let next = 0;
  let count = loose.length;
  let background = 0;
  const countBackground = (ms: readonly Member[]) => {
   for (const m of ms) {
    if (backgroundWorkTotal(m.row.backgroundWorkBreakdown) > 0 && m.row.badge !== "working") background++;
   }
  };
  countBackground(loose);
  // The section's folders: layout owns the array, so it sorts in place; a group without folders
  // has none to merge.
  const folders = rows.length > 0 ? summaries.get(rows[0]!.group) : undefined;
  if (folders) {
   // Both lists are newest first (the board sorts agents by recency; folders stably here), so one
   // merge interleaves them.
   folders.sort((a, b) => a.recency === b.recency ? 0 : a.recency > b.recency ? -1 : 1);
   for (const fs of folders) {
    for (; next < others.length && others[next]!.completed > fs.recency; next++) items.push(agent(others[next]!.row, false, ""));
    items.push({ kind: "folder", folder: fs.folder });
    count += fs.members.length;
    countBackground(fs.members);
    if (fs.folder.open) for (const m of fs.members) items.push(agent(m.row, starred(m.row), fs.folder.id));
   }
  }
  for (; next < others.length; next++) items.push(agent(others[next]!.row, false, ""));
  if (items.length === 0) return;
  const nextSection: Section = { ...s, items, agentCount: count };
  if (background > 0) nextSection.backgroundWorkCount = background;
  out.push(nextSection);
 });
 return [out, empty];
}

// board.go:251-281
function rowOf(a: AgentInfo, g: Group): Row {
 const title = displayName(a);
 const row: Row = {
  id: str(a.pane_id), title, agent: str(a.agent), status: a.agent_status ?? "", badge: badgeOf[g]!,
  preview: preview(a), ...nameFace(title), match: [title], name: str(a.name),
  starred: false, avatar: avatarOf(a),
 };
 for (const s of [str(a.name), str(a.terminal_title_stripped)]) if (s !== "" && s !== title) row.match.push(s);
 if (a.reachability === "unreachable") row.badge = "offline";
 // Go's omitempty: false, "" and a nil pointer are left out.
 if (str(a.terminal_id) !== "") row.terminalID = str(a.terminal_id);
 if (archivedOf(a) === null && a.reachability === "degraded") row.stale = true;
 if (a.account_unresolved === true) row.noAccount = true;
 if (str(a.account) !== "") row.account = str(a.account);
 if (a.status_since_unix_ms != null) row.statusSinceUnixMs = a.status_since_unix_ms;
 const hib = decodeAgentHibernation(a);
 if (hib.hibernated) {
  row.hibernated = true;
  if (hib.hibernatedSinceUnixMs !== undefined) row.hibernatedSinceUnixMs = hib.hibernatedSinceUnixMs;
 }
 if (a.setup_required) row.setupRequired = a.setup_required.reason || "setup";
 const act = activity(str(a.terminal_title_stripped));
 if (act !== "") row.activity = act;
 return row;
}

// board.go:284-301
function preview(a: AgentInfo): string {
 let folder = "";
 const dir = workingDirectory(a);
 if (dir !== "") {
  const f = pathBase(dir);
  if (f !== "/" && f !== ".") folder = f;
 }
 const act = activity(str(a.terminal_title_stripped));
 if (folder !== "" && act !== "") return folder + " · " + act;
 return folder || act || str(a.pane_id);
}

/** The folder the agent works in now: it moves (omp's /move) while the pane keeps its first one. */
export function workingDirectory(a: AgentInfo): string { return a.foreground_cwd || a.cwd || ""; }

/** Go path.Base. */
export function pathBase(p: string): string {
 if (p === "") return ".";
 p = p.replace(/\/+$/, "");
 return p === "" ? "/" : p.slice(p.lastIndexOf("/") + 1);
}

// board.go:326-336
function archivedNote(arc: ArchivedInfo): string {
 const by = str(arc.by) !== "" ? "archived by " + arc.by : "archived";
 const reason = str(arc.reason);
 return reason !== "" ? by + " · " + reason : by;
}

/** DisplayName (board.go:340-353): name, else terminal title, else pane id, with a federated
 *  agent's machine alias replaced by the machine's label. */
export function displayName(a: AgentInfo): string {
 return shownName(str(a.name) || str(a.terminal_title_stripped) || str(a.pane_id), str(a.machine_id), str(a.machine_label));
}

// board.go:357-369: the prompt and spinner glyphs at the start of a terminal title go.
function activity(title: string): string {
 let rest = title;
 let sawPrompt = false;
 for (;;) {
  rest = trimLeadingSpace(rest);
  const cut = rest.indexOf(" ");
  const token = cut < 0 ? rest : rest.slice(0, cut);
  const isPrompt = token === "π";
  if (token === "" || !(isPrompt || isSpinner(token) || (sawPrompt && token === ">"))) return rest;
  sawPrompt ||= isPrompt;
  rest = rest.slice(token.length);
 }
}

// board.go:372-379
function isSpinner(token: string): boolean {
 for (const ch of token) {
  const c = ch.codePointAt(0)!;
  if (!(c >= 0x2800 && c <= 0x28ff) && !"✳✶✻✽✢✱".includes(ch)) return false;
 }
 return true;
}

// avatar.go:29-45
function avatarOf(a: AgentInfo): Avatar {
 const av = a.avatar;
 if (av == null) return { kind: "initial" };
 if (av.style === "mascot") {
  const m = str(av.mascot);
  if (mascots.includes(m)) return { kind: "mascot", mascot: m };
 } else if (av.style === "image") {
  // herdrup lower-cases the sha on decode, then requires 64 hex (avatar.go:57-67).
  const sha = str(av.sha256).toLowerCase();
  if (/^[0-9a-f]{64}$/.test(sha)) {
   const target = avatarTarget(a);
   return target === "" ? { kind: "image", sha256: sha } : { kind: "image", sha256: sha, target };
  }
 }
 return { kind: "initial" };
}

// avatar.go:72-86; desk_agent_actions.go avatarTarget, where agent.avatar.set sends a picture.
export function avatarTarget(a: AgentInfo): string {
 const pane = str(a.pane_id), terminal = str(a.terminal_id);
 if (a.machine_id == null && terminal !== "") return terminal;
 return pane || terminal || str(a.name);
}

/** desk_gram.go GramSenderAvatar: the roster agent a Gram sender's routing name names
 *  (gramstore.AgentForSender, sender.go:68-94), with its roster row's initial and tint (its
 *  display name), else the initial tile of its bare name. */
export function senderFace(from: string, roster: readonly AgentInfo[]): AvatarFace {
 const bareOf = (raw: string) => { const i = raw.lastIndexOf("/"); return i < 0 || i === raw.length - 1 ? raw : raw.slice(i + 1); };
 const bare = bareOf(from);
 const slash = from.indexOf("/");
 const agent = roster.find((a) => a.name != null && a.name === from)
  ?? (slash <= 0
   ? roster.find((a) => a.machine_id == null && a.name != null && a.name === bare)
   : roster.find((a) => (str(a.machine_id) === from.slice(0, slash) || (a.machine_label != null && a.machine_label === from.slice(0, slash))) && a.name != null && bareOf(a.name) === bare));
 if (agent !== undefined) return { avatar: avatarOf(agent), ...nameFace(displayName(agent)) };
 return { avatar: { kind: "initial" }, ...nameFace(bare) };
}

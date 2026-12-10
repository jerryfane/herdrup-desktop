// Agent folders and stars in the Agents list (herdrup#552): the order the
// list draws its rows in, the folder row, the star after an agent's name,
// the right-click menus and the folder-name prompt. The layout itself is
// Go's (internal/herdr/folders.go, herdrup AgentFolderLayout).
import { Desk, events, type Board, type Folder, type FolderNaming, type Row } from "./mygo";
import { deskOffers } from "./shellModel";
import { bindContextMenu } from "./menu";
import { dialogShell, footerButton } from "./overlay";
import { formField } from "./formField";
import { backgroundWorkLabel, renderBackgroundMark } from "./backgroundWork";

/** One line of the roster as drawn. */
export type Entry =
  | { kind: "agent"; row: Row; section: string }
  | { kind: "folder"; folder: Folder }
  | { kind: "disclosure"; key: "idle" | "archived"; title: string; count: number; backgroundCount?: number }
  | { kind: "archived"; row: Row };

/** The roster in herdrup's order (App/HerdrApp.swift agentRosterRows and
 * sectionView): each section's items, Idle behind its "Idle N" disclosure
 * (N counts the agents in its folders too), the empty folders after the
 * sections, then the "Archived" disclosure. `board` is the search board
 * while searching: every item shows, with no disclosure, no empty folders
 * and no archived agents. */
export function rosterEntries(board: Board, open: { idle: boolean; archived: boolean }, searching: boolean): Entry[] {
  const out: Entry[] = [];
  const items = (s: Board["sections"][number]) => {
    for (const it of s.items) {
      if (it.kind === "folder" && it.folder) out.push({ kind: "folder", folder: it.folder });
      else if (it.row) out.push({ kind: "agent", row: it.row, section: s.key });
    }
  };
  for (const s of board.sections) {
    if (s.key === "idle" && !searching) {
      out.push({ kind: "disclosure", key: "idle", title: "Idle", count: s.agentCount, backgroundCount: s.backgroundWorkCount ?? 0 });
      if (open.idle) items(s);
    } else {
      items(s);
    }
  }
  if (searching) return out;
  for (const f of board.emptyFolders) out.push({ kind: "folder", folder: f });
  if (board.archived.length > 0) {
    out.push({ kind: "disclosure", key: "archived", title: "Archived", count: board.archived.length });
    if (open.archived) for (const r of board.archived) out.push({ kind: "archived", row: r });
  }
  return out;
}

/** What the roster does for an agent being opened (main.ts revealPendingAgent), its row not
 *  drawn: "absent" when the board does not list it (it may yet: the activation stays pending),
 *  the disclosure to open when it sits behind a closed Idle or Archived one, else "select": it
 *  opens without a row to show, as one inside a closed folder (the board's section rows carry no
 *  folder id, and a closed folder draws no members) or a folder placed behind closed Idle. */
export function revealStep(board: Board, paneID: string, open: { idle: boolean; archived: boolean }): "absent" | "idle" | "archived" | "select" {
  if (board.archived.some(row => row.id === paneID)) return open.archived ? "select" : "archived";
  const section = board.sections.find(s => s.rows.some(row => row.id === paneID));
  if (!section) return "absent";
  return section.key === "idle" && !open.idle ? "idle" : "select";
}

/** The line the roster shows instead of its rows, or null to draw
 * rosterEntries. `board` is the unsearched board and `shown` the one to
 * draw (the search board while searching). Saved folders with none of their
 * agents listed still count: they are drawn so they can be opened, renamed
 * or deleted (#34). */
export function rosterEmptyLine(board: Board, shown: Board | null, searching: boolean): string | null {
  if (board.sections.length === 0 && board.archived.length === 0 && board.emptyFolders.length === 0) return "no agents";
  if (searching && (!shown || shown.sections.length === 0)) return "no matches";
  return null;
}

/** What folders.ts borrows from main.ts to draw. */
export interface FolderDeps {
  el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K];
  symbol(name: string, size: number, weight: string): Promise<HTMLElement>;
  /** A member's picture inside the folder's (no badge). */
  picture(r: Row): HTMLElement;
  /** A click opened or closed folder `id` (main.ts draws the motion once the board shows it). */
  toggled(id: string, open: boolean): void;
}

/** The star after a starred agent's name: star.fill 12 semibold in
 * waiting (herdrup card()). */
export async function star(d: FolderDeps): Promise<HTMLElement> {
  const s = d.el("span", "star");
  s.title = "starred";
  s.append(await d.symbol("star.fill", 12, "semibold"));
  return s;
}

/** Right-click (or Shift+F10, the ContextMenu key) on an agent row: Go's native menu
 * (HerdrApp.swift 4294-4393), from Stop agent to Archive; the items that need a sheet come
 * back as events.agentActionRequested (agentActions.ts). */
export function agentMenu(row: HTMLElement, r: Row) {
  // The browser has the menu once its agent-actions group is registered (shellModel.ts).
  if (!deskOffers("agentMenu")) return;
  bindContextMenu(row, () => void Desk.agentMenu(r.id));
}

function folderPicKey(picture: readonly Row[]): string {
  return picture.map((m) => `${m.id}:${m.initial}:${m.tint}:${JSON.stringify(m.avatar)}`).join("|");
}

function populateFolderPic(pic: HTMLElement, picture: readonly Row[], d: FolderDeps) {
  const key = folderPicKey(picture);
  if (pic.dataset.picKey === key) return;
  pic.dataset.picKey = key;
  const lines: HTMLElement[] = [];
  for (let i = 0; i < picture.length; i += 2) {
    const line = d.el("div", "line");
    for (const m of picture.slice(i, i + 2)) line.append(d.picture(m));
    lines.push(line);
  }
  pic.replaceChildren(...lines);
}

function folderBackgroundMark(f: Folder, d: FolderDeps, existing?: HTMLElement | null): HTMLElement | null {
  const n = f.backgroundWork ?? 0;
  if (n <= 0) return null;
  return renderBackgroundMark(d.el, n, backgroundWorkLabel(n, f.backgroundWorkBreakdown), "t-row-age", existing);
}

/** Updates a mounted folder row in place so live updates (e.g. summed
 *  background work changing) preserve DOM identity, focus and spinner motion. */
export function patchFolderRow(row: HTMLElement, f: Folder, d: FolderDeps, chevIcon?: HTMLElement): HTMLElement {
  row.classList.toggle("waiting", f.waiting > 0);
  row.dataset.folder = f.id;
  row.id = `roster-folder-${f.id}`;
  row.setAttribute("aria-expanded", String(f.open));

  const pic = row.querySelector<HTMLElement>(":scope > .folder-pic") ?? (() => {
    const p = d.el("div", "folder-pic");
    row.prepend(p);
    return p;
  })();
  populateFolderPic(pic, f.picture, d);

  const text = row.querySelector<HTMLElement>(":scope > .text");
  const line1 = text?.querySelector<HTMLElement>(":scope > .line1");
  if (line1) {
    const name = line1.querySelector<HTMLElement>(":scope > .name") ?? d.el("span", "name t-row-name");
    if (name.textContent !== f.name) name.textContent = f.name;
    const count = line1.querySelector<HTMLElement>(":scope > .count") ?? d.el("span", "count t-row-age");
    if (count.textContent !== f.count) count.textContent = f.count;
    const prevBg = line1.querySelector<HTMLElement>(":scope > .bg-mark");
    const bg = folderBackgroundMark(f, d, prevBg);
    const spacer = line1.querySelector<HTMLElement>(":scope > .spacer") ?? d.el("span", "spacer");
    const pills: HTMLElement[] = [];
    if (f.waiting > 0) pills.push(d.el("span", "count-pill waiting t-count-pill", String(f.waiting)));
    if (f.stopped > 0) pills.push(d.el("span", "count-pill stopped t-count-pill", String(f.stopped)));
    const chev = line1.querySelector<HTMLElement>(":scope > .chev") ?? (() => {
      const c = d.el("span", "chev");
      c.setAttribute("aria-hidden", "true");
      if (chevIcon) c.append(chevIcon);
      return c;
    })();
    chev.classList.toggle("open", f.open);
    line1.replaceChildren(name, count, ...(bg ? [bg] : []), spacer, ...pills, chev);
  }
  const preview = text?.querySelector<HTMLElement>(":scope > .preview");
  if (preview && preview.textContent !== f.summary) preview.textContent = f.summary;
  return row;
}

/** Builds a new folder row synchronously once its chevron icon is ready. */
export function buildFolderRow(f: Folder, d: FolderDeps, chevIcon: HTMLElement): HTMLElement {
  const row = d.el("div", "row folder" + (f.waiting > 0 ? " waiting" : ""));
  row.dataset.folder = f.id;
  // A disclosure (Radix Collapsible): a button that says whether its members show; the roster
  // names them in aria-controls (main.ts renderRows). The members stay the folder's siblings.
  row.id = `roster-folder-${f.id}`;
  row.tabIndex = 0;
  row.setAttribute("role", "button");
  row.setAttribute("aria-expanded", String(f.open));
  const pic = d.el("div", "folder-pic");
  populateFolderPic(pic, f.picture, d);
  const text = d.el("div", "text");
  const line1 = d.el("div", "line1");
  const bg = folderBackgroundMark(f, d);
  const chev = d.el("span", "chev" + (f.open ? " open" : ""));
  chev.setAttribute("aria-hidden", "true");
  chev.append(chevIcon);
  line1.append(
    d.el("span", "name t-row-name", f.name),
    d.el("span", "count t-row-age", f.count),
    ...(bg ? [bg] : []),
    d.el("span", "spacer"),
  );
  if (f.waiting > 0) line1.append(d.el("span", "count-pill waiting t-count-pill", String(f.waiting)));
  if (f.stopped > 0) line1.append(d.el("span", "count-pill stopped t-count-pill", String(f.stopped)));
  line1.append(chev);
  text.append(line1, d.el("div", "preview t-row-preview", f.summary));
  row.append(pic, text);
  const toggle = () => {
    const nextOpen = row.getAttribute("aria-expanded") !== "true";
    d.toggled(f.id, nextOpen);
    void Desk.setFolderOpen(f.id, nextOpen);
  };
  row.addEventListener("click", toggle);
  row.addEventListener("keydown", (e) => {
    if (e.target === row && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); toggle(); }
  });
  if (deskOffers("folderMenu")) bindContextMenu(row, () => void Desk.folderMenu(f.id));
  return row;
}

/** A folder row (herdrup AgentFolderRow): its picture, the name, "N
 * agents", optional summed background-work mark, the waiting and stopped
 * counts and a chevron that turns when open, over the line that says who
 * needs you. A click opens or closes it on this device; right-click renames,
 * moves or deletes it. */
export async function folderRow(f: Folder, d: FolderDeps, existing?: HTMLElement): Promise<HTMLElement> {
  if (existing) return patchFolderRow(existing, f, d);
  return buildFolderRow(f, d, await d.symbol("chevron.right", 12, "semibold"));
}

/** herdrup's "New folder" / "Rename folder" alert as a dialog (overlay.ts): a labelled "Folder
 * name" field, Cancel and Create (or Rename), and the close. Resolves to the text, or null when
 * cancelled. */
export function askFolderName(n: FolderNaming, d: Pick<FolderDeps, "el">): Promise<string | null> {
  const rename = n.kind === "rename";
  const shell = dialogShell({ kind: "dialog", title: rename ? "Rename folder" : "New folder", form: true });
  const input = d.el("input");
  input.id = "folder-naming-name";
  input.value = n.name;
  shell.add(formField("Folder name", input).root);
  const cancel = footerButton("Cancel", "ghost", () => shell.dialog.close());
  const ok = d.el("button", "button-filled", rename ? "Rename" : "Create");
  ok.type = "submit";
  shell.footer.append(cancel, ok);
  // Not Promise.withResolvers: the project targets ES2022 (tsconfig lib),
  // and older system webviews lack it.
  let resolve: (v: string | null) => void = () => {};
  const promise = new Promise<string | null>((r) => (resolve = r));
  let answer: string | null = null;
  shell.form!.addEventListener("submit", () => {
    answer = input.value;
  });
  shell.dialog.addEventListener("close", () => {
    shell.dialog.remove();
    resolve(answer);
  });
  shell.show({ initial: input });
  input.select();
  return promise;
}

/** Answers Go's requests for a folder name. */
export function initFolders(d: Pick<FolderDeps, "el">) {
  events.folderNamingRequested.on(async (n) => {
    const text = await askFolderName(n, d);
    if (text !== null) await Desk.nameFolder(n, text);
  });
}

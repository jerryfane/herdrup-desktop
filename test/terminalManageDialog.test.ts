// Manage terminal (terminals.ts) drawn on the fake document against a fake Desk: where the focus
// goes once a change redrew the roster (the row it opened from is gone) or was refused, with the
// roster's own focus restore (rosterFocus.ts), and the scrim against the confirm, which asks for
// an explicit choice.
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { FakeDocument, type FakeElement } from "./fakeDom";
import { importPage } from "./importPage";
import { rovingList } from "../src/listNav";
import { rosterFocus } from "../src/rosterFocus";
import type * as Terminals from "../src/terminals";
import type { TerminalPane } from "../src/mygo";

type Handler = (...args: unknown[]) => unknown;
const globals = globalThis as unknown as Record<string, unknown>;
const saved = { mygo: globals.mygo, document: globals.document, CSS: globals.CSS, getComputedStyle: globals.getComputedStyle };
let handlers: Record<string, Handler> = {};
let terminalRows: typeof Terminals.terminalRows;
let emptyRosterNewTerminal: typeof Terminals.emptyRosterNewTerminal;
let refreshTerminals: typeof Terminals.refreshTerminals;
let resetTerminalsCache: typeof Terminals.resetTerminalsCache;
/** Computed transforms by element (none when absent): a reorder animation's current offset. */
const transforms = new WeakMap<object, string>();

beforeAll(async () => {
  globals.mygo = { callWith(method: string, args: unknown[]) { return this.call(method, ...args); }, call: async (method: string, ...args: unknown[]) => handlers[method]?.(...args), on: () => () => {}, once: () => () => {} };
  globals.document = new FakeDocument();
  globals.CSS = { escape: (value: string) => value };
  globals.getComputedStyle = (node: object) => ({ scrollPaddingTop: "0px", scrollPaddingBottom: "0px", transform: transforms.get(node) ?? "none" });
  ({ terminalRows, emptyRosterNewTerminal, refreshTerminals, resetTerminalsCache } = await importPage(() => import("../src/terminals")));
});
afterAll(() => {
  for (const dialog of (globals.document as FakeDocument).body.all().filter(n => n.tagName === "dialog")) dialog.close();
  globals.mygo = saved.mygo; globals.document = saved.document; globals.CSS = saved.CSS; globals.getComputedStyle = saved.getComputedStyle;
});

/** Lets the fake Desk answer and the roster draw (promise turns, no clock) until `done` holds;
 *  fails when it still doesn't after 1000 turns. */
async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 1000 && !done(); i++) await Promise.resolve();
  expect(done()).toBe(true);
}

const SCOPE = { machineID: "dev@box:22", session: "" };
const terminal = (paneID: string, label: string): TerminalPane => ({ paneID, label });

/** The roster (main.ts #roster: the search field above #rows) with a collapsed "Idle"
 *  disclosure when asked and the saved terminals' section matching `query`, drawn again on every
 *  change as renderRows does: a draw a newer one overtook commits nothing, the one that commits
 *  settles the Tab stop and commits the focus restore (rosterFocus.ts). `view` is the roster's
 *  visible box (every fake row's box is at 0). `animate` runs on every drawn roster before the
 *  commit, as main.ts applyFlip does. Manage terminal opens from the first row's options. */
async function manage(o: { rename?: Handler; close?: Handler; list?: TerminalPane[]; query?: string; idle?: boolean; view?: { top: number; bottom: number }; animate?: (rows: FakeElement) => void } = {}) {
  const doc = new FakeDocument();
  globals.document = doc;
  const roster = doc.createElement("div"); roster.id = "roster";
  const search = doc.createElement("input"); search.id = "search";
  const rows = doc.createElement("div"); rows.id = "rows";
  roster.append(search, rows);
  doc.body.append(roster);
  if (o.view) { const { top, bottom } = o.view; Object.assign(roster, { getBoundingClientRect: () => ({ left: 0, right: 300, top, bottom, width: 300, height: bottom - top }) }); }
  resetTerminalsCache();
  let list = o.list ?? [terminal("p1", "deploy-shell"), terminal("p2", "logs")];
  // Held draws: the next `holds` draws wait until released, oldest first.
  let holds = 0;
  const waiting: (() => void)[] = [];
  handlers = {
    "Desk.Terminals": async () => ({ panes: list, supported: true }),
    "Desk.RenameTerminal": o.rename ?? ((target: { paneID: string }, label: string) => { list = list.map(t => t.paneID === target.paneID ? { ...t, label } : t); }),
    "Desk.CloseTerminal": o.close ?? ((target: { paneID: string }) => { list = list.filter(t => t.paneID !== target.paneID); }),
  };
  const symbol = async () => doc.createElement("span") as unknown as HTMLElement;
  // The roster's rows (main.ts rosterNav, `[role=button]` quoted for the fake matcher): the fake
  // document's querySelectorAll reads a tag only, so the roster looks them up by selector list.
  Object.assign(rows, { querySelectorAll: (list: string) => rows.all().filter(n => n !== rows && list.split(",").some(s => n.matches(s.trim()))) });
  const nav = rovingList(rows as unknown as HTMLElement, '.row[role="button"], .disclosure');
  let generation = 0, committed = 0;
  const focus = rosterFocus({
    newest: () => generation,
    row: paneID => rows.querySelector(`.row[data-id="${paneID}"]`) as unknown as HTMLElement | null,
    tabStop: nav.tabStop,
    search: () => search.hidden ? null : search as unknown as HTMLElement,
    viewport: roster as unknown as HTMLElement,
  });
  const draw = async () => {
    const at = ++generation;
    if (holds > 0) { holds--; const held = Promise.withResolvers<void>(); waiting.push(held.resolve); await held.promise; }
    const section = await terminalRows(SCOPE, o.query ?? "", symbol, draw, focus.request) as unknown as FakeElement | null;
    if (at !== generation) return;
    focus.replacing();
    const idle = doc.createElement("button"); idle.className = "disclosure"; idle.textContent = "Idle"; idle.setAttribute("aria-expanded", "false");
    rows.replaceChildren(...(o.idle ? [idle] : []), ...(section ? [section] : []));
    o.animate?.(rows);
    committed = at;
    nav.settle();
    focus.commit(at);
  };
  await refreshTerminals(SCOPE, { force: true });
  await draw();
  const row = (paneID: string) => doc.querySelector(`.saved-terminal-row[data-id="${paneID}"]`);
  const opener = row("p1")!;
  opener.all().find(n => n.tagName === "button")!.click();
  const dialog = doc.body.all().find(n => n.tagName === "dialog")!;
  const button = (text: string) => dialog.all().find(n => n.tagName === "button" && n.textContent === text)!;
  const confirm = dialog.querySelector(".terminal-manage-confirm")!;
  const at = (type: string) => Object.assign(new Event(type), { clientX: 500, clientY: 500 });
  return {
    doc, dialog, opener, row, button, confirm, search, draw, roster,
    name: dialog.all().find(n => n.id === "terminal-manage-name")!,
    disclosure: () => rows.querySelector(".disclosure"),
    /** No draw is on its way: the roster shows the last one. */
    idle: () => committed === generation,
    /** The next `count` saved-terminal reads wait for release(). */
    hold(count: number) { holds += count; },
    waiting: () => waiting.length,
    release() { waiting.shift()!(); },
    /** The terminal closed elsewhere: the next read leaves it out. */
    drop(paneID: string) { list = list.filter(t => t.paneID !== paneID); void refreshTerminals(SCOPE, { force: true }); },
    /** A press and release on the scrim: the dialog's ::backdrop, outside its box. */
    scrim() { dialog.dispatchEvent(at("pointerdown")); dialog.dispatchEvent(at("click")); },
    /** Esc: the dialog's cancel, which closes it unless a listener prevents it. */
    escape() { if (dialog.dispatchEvent(new Event("cancel", { cancelable: true }))) dialog.close(); },
    /** A mouse press on a button: it takes the focus, then clicks. */
    press(text: string) { const b = button(text); b.focus(); b.click(); },
  };
}

test("a saved rename returns focus to the row drawn again for the terminal", async () => {
  const m = await manage();
  expect(m.doc.activeElement).toBe(m.name);
  m.name.value = "daily-build";
  m.press("Save");
  await until(() => !m.dialog.open && m.idle());
  const fresh = m.row("p1")!;
  expect(fresh).not.toBe(m.opener);
  expect(fresh.getAttribute("aria-label")).toBe("daily-build");
  expect(m.doc.activeElement).toBe(fresh);
});

test("a close that went through gives the focus to the roster tab stop", async () => {
  const m = await manage();
  m.press("Close terminal…");
  m.press("Close terminal");
  await until(() => !m.dialog.open && m.idle());
  expect(m.row("p1")).toBeNull();
  expect(m.doc.activeElement).toBe(m.row("p2"));
  // The row shows in the roster's view already: the roster stays where it is.
  expect(m.roster.scrollTop).toBe(0);
});

test("a close that leaves the tab stop out of the roster view scrolls it into view", async () => {
  const m = await manage({ view: { top: 58, bottom: 620 } });
  m.roster.scrollTop = 200;
  m.press("Close terminal…");
  m.press("Close terminal");
  await until(() => !m.dialog.open && m.idle());
  expect(m.doc.activeElement).toBe(m.row("p2"));
  // The row's box is at 0, 58 above the view: the roster scrolls up just enough.
  expect(m.roster.scrollTop).toBe(142);
});

test("a restore scrolls to where a reordered tab stop settles, not where its animation carries it", async () => {
  // The redraw moves p2 up into the Tab stop: mid-animation its box is at 100…138, inside the
  // view, while the reorder still offsets it by 1060, so it settles at -960…-922, above it.
  const m = await manage({
    view: { top: 58, bottom: 620 },
    animate: rows => {
      const moved = rows.querySelector('.saved-terminal-row[data-id="p2"]');
      if (!moved) return;
      Object.assign(moved, { getBoundingClientRect: () => ({ left: 0, right: 300, top: 100, bottom: 138, width: 300, height: 38 }) });
      transforms.set(moved, "matrix(1, 0, 0, 1, 0, 1060)");
    },
  });
  m.roster.scrollTop = 1108;
  m.press("Close terminal…");
  m.press("Close terminal");
  await until(() => !m.dialog.open && m.idle());
  expect(m.doc.activeElement).toBe(m.row("p2"));
  expect(m.roster.scrollTop).toBe(1108 - (58 - -960));
});

test("closing the only saved terminal gives the focus to the collapsed Idle disclosure", async () => {
  const m = await manage({ list: [terminal("p1", "deploy-shell")], idle: true });
  m.press("Close terminal…");
  m.press("Close terminal");
  await until(() => !m.dialog.open && m.idle());
  expect(m.row("p1")).toBeNull();
  expect(m.disclosure()!.tabIndex).toBe(0);
  expect(m.doc.activeElement).toBe(m.disclosure());
});

test("renaming the only search match away gives the focus to the search field", async () => {
  const m = await manage({ query: "deploy" });
  expect(m.row("p2")).toBeNull();
  m.name.value = "daily-build";
  m.press("Save");
  await until(() => !m.dialog.open && m.idle());
  expect(m.row("p1")).toBeNull();
  expect(m.doc.activeElement).toBe(m.search);
});

test("a newer redraw that drops the renamed terminal gives the focus to the roster tab stop", async () => {
  const m = await manage();
  m.hold(2);
  m.name.value = "daily-build";
  m.press("Save");
  // The rename's redraw is on its way when a board update (the terminal closed elsewhere) starts
  // a newer one; the rename's finds itself overtaken and the dialog closes before the newer commits.
  await until(() => m.waiting() === 1);
  m.drop("p1");
  void m.draw();
  await until(() => m.waiting() === 2);
  m.release();
  await until(() => !m.dialog.open);
  m.release();
  await until(() => m.idle());
  expect(m.row("p1")).toBeNull();
  expect(m.doc.activeElement).toBe(m.row("p2"));
});

test("a deferred restore leaves the focus where the user moved it after the dialog closed", async () => {
  const m = await manage();
  m.hold(2);
  m.name.value = "daily-build";
  m.press("Save");
  // A board update overtakes the rename's redraw; the dialog closes before the newer one commits
  // and the user goes to Search in between.
  await until(() => m.waiting() === 1);
  void m.draw();
  await until(() => m.waiting() === 2);
  m.release();
  await until(() => !m.dialog.open);
  m.search.focus();
  m.release();
  await until(() => m.idle());
  expect(m.row("p1")!.getAttribute("aria-label")).toBe("daily-build");
  expect(m.doc.activeElement).toBe(m.search);
});

test("a deferred restore leaves a roster control the user focused alone when the winning redraw replaces it", async () => {
  const m = await manage();
  m.hold(2);
  m.name.value = "daily-build";
  m.press("Save");
  // A board update overtakes the rename's redraw; after the dialog closes the user moves to
  // Terminal 2's options, a control the winning redraw draws anew (so it leaves the page).
  await until(() => m.waiting() === 1);
  void m.draw();
  await until(() => m.waiting() === 2);
  m.release();
  await until(() => !m.dialog.open);
  const options = m.row("p2")!.all().find(n => n.tagName === "button")!;
  options.focus();
  expect(m.doc.activeElement).toBe(options);
  m.release();
  await until(() => m.idle());
  expect(m.row("p1")!.getAttribute("aria-label")).toBe("daily-build");
  expect(options.isConnected).toBe(false);
  expect(m.doc.activeElement).not.toBe(m.row("p1"));
  expect(m.doc.activeElement).toBe(options);
});

test("the roster commits the focus restore only once the winning redraw is drawn", () => {
  // main.ts renderRows drives rosterFocus.ts as the fixture above does: Manage terminal asks
  // through it, and the redraw commits it past the last generation check and its DOM commit.
  const main = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
  const body = main.slice(main.indexOf("async function renderRows()"), main.indexOf("let rowsGeneration = 0;"));
  expect(body).toContain("terminalRows(scope, query, symbol, renderRows, paneFocus.request)");
  const guard = body.indexOf("if (generation !== rowsGeneration) return; // a newer render won");
  const replacing = body.indexOf("paneFocus.replacing()", guard);
  const reused = body.indexOf("existingRows.set(", guard);
  const drawn = body.indexOf("reconcileChildren(rowsEl, nodes)", guard);
  const settled = body.indexOf("rosterNav.settle(refocus)", drawn);
  expect([guard, replacing, reused, drawn, settled].every(at => at > 0)).toBe(true);
  // It asks whether the user moved the focus before it patches or replaces any roster element.
  expect(replacing).toBeLessThan(reused);
  expect(body.indexOf("paneFocus.commit(generation)")).toBeGreaterThan(settled);
  expect(body.split("paneFocus.commit(").length).toBe(2);
});

test("the scrim leaves the confirm open while Escape and Cancel go back to the form", async () => {
  const m = await manage();
  m.press("Close terminal…");
  m.scrim();
  expect(m.dialog.open).toBe(true);
  expect(m.confirm.hidden).toBe(false);
  expect(m.dialog.getAttribute("role")).toBe("alertdialog");
  m.escape();
  expect(m.dialog.open).toBe(true);
  expect(m.confirm.hidden).toBe(true);
  m.press("Close terminal…");
  m.scrim();
  expect(m.confirm.hidden).toBe(false);
  m.press("Cancel");
  expect(m.confirm.hidden).toBe(true);
  // Back in the form, the scrim closes the dialog again.
  m.scrim();
  expect(m.dialog.open).toBe(false);
});

test("a refused rename gives the controls back and puts the focus on Name", async () => {
  const m = await manage({ rename: () => { throw new Error("machine offline"); } });
  m.name.value = "daily-build";
  m.press("Save");
  expect(m.name.disabled).toBe(true);
  await until(() => !m.name.disabled);
  expect(m.dialog.open).toBe(true);
  expect(m.dialog.querySelectorAll("button").every(b => !b.disabled)).toBe(true);
  expect(m.doc.activeElement).toBe(m.name);
  expect(m.dialog.all().find(n => n.className === "form-field-error")?.textContent).toContain("machine offline");
});

test("a refused close gives the controls back and puts the focus on Cancel", async () => {
  const m = await manage({ close: () => { throw new Error("machine offline"); } });
  m.press("Close terminal…");
  m.press("Close terminal");
  expect(m.button("Cancel").disabled).toBe(true);
  await until(() => !m.button("Cancel").disabled);
  expect(m.dialog.open).toBe(true);
  expect(m.confirm.hidden).toBe(false);
  expect(m.dialog.querySelectorAll("button").every(b => !b.disabled)).toBe(true);
  expect(m.doc.activeElement).toBe(m.button("Cancel"));
  expect(m.confirm.text()).toContain("machine offline");
});

test("roster redraws reuse cached terminals without calling Desk.Terminals on every redraw", async () => {
  resetTerminalsCache();
  const doc = new FakeDocument();
  globals.document = doc;
  let calls = 0;
  handlers = {
    "Desk.Terminals": async () => {
      calls++;
      return { panes: [terminal("p1", "deploy-shell"), terminal("p2", "logs")], supported: true };
    },
  };
  const symbol = async () => doc.createElement("span") as unknown as HTMLElement;
  await refreshTerminals(SCOPE, { listedAt: "t1" });
  const all = await terminalRows(SCOPE, "", symbol, async () => {}, () => {});
  const dep = await terminalRows(SCOPE, "dep", symbol, async () => {}, () => {});
  const log = await terminalRows(SCOPE, "log", symbol, async () => {}, () => {});
  expect(all).not.toBeNull();
  expect(dep).not.toBeNull();
  expect(log).not.toBeNull();
  expect(calls).toBe(1);
});

test("emptyRosterNewTerminal offers a New terminal button only when pane.list is supported", async () => {
  resetTerminalsCache();
  const doc = new FakeDocument();
  globals.document = doc;
  let supported = false;
  handlers = {
    "Desk.Terminals": async () => ({ panes: [], supported }),
  };

  // Before pane.list confirms support (or when unsupported), no button is shown.
  await refreshTerminals(SCOPE, { force: true });
  expect(emptyRosterNewTerminal(SCOPE, () => {})).toBeNull();

  // Once pane.list confirms support on an empty roster, the button renders and triggers onCreate.
  supported = true;
  await refreshTerminals(SCOPE, { force: true });
  let clicked = 0;
  const wrap = emptyRosterNewTerminal(SCOPE, () => { clicked++; }) as unknown as FakeElement | null;
  expect(wrap).not.toBeNull();
  const btn = wrap!.all().find(n => n.dataset?.testid === "empty-roster-new-terminal");
  expect(btn?.textContent).toBe("New terminal");
  btn!.click();
  expect(clicked).toBe(1);
});

// Manage terminal (terminals.ts) drawn on the fake document against a fake Desk: where the focus
// goes once a change redrew the roster (the row it opened from is gone) or was refused, and the
// scrim against the confirm, which asks for an explicit choice.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { FakeDocument, type FakeElement } from "./fakeDom";
import { importPage } from "./importPage";
import { rovingList } from "../src/listNav";
import type * as Terminals from "../src/terminals";
import type { SavedTerminal } from "../src/mygo";

type Handler = (...args: unknown[]) => unknown;
const globals = globalThis as unknown as Record<string, unknown>;
const saved = { mygo: globals.mygo, document: globals.document, CSS: globals.CSS };
let handlers: Record<string, Handler> = {};
let terminalRows: typeof Terminals.terminalRows;

beforeAll(async () => {
  globals.mygo = { call: async (method: string, ...args: unknown[]) => handlers[method]?.(...args), on: () => () => {}, once: () => () => {} };
  globals.document = new FakeDocument();
  globals.CSS = { escape: (value: string) => value };
  ({ terminalRows } = await importPage(() => import("../src/terminals")));
});
afterAll(() => {
  for (const dialog of (globals.document as FakeDocument).body.all().filter(n => n.tagName === "dialog")) dialog.close();
  globals.mygo = saved.mygo; globals.document = saved.document; globals.CSS = saved.CSS;
});

/** Lets the fake Desk answer and the roster draw (promise turns, no clock) until `done` holds;
 *  fails when it still doesn't after 1000 turns. */
async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 1000 && !done(); i++) await Promise.resolve();
  expect(done()).toBe(true);
}

const SCOPE = { machineID: "dev@box:22", session: "" };
const terminal = (paneID: string, label: string): SavedTerminal => ({ id: paneID, paneID, label, createdUnixMs: 0 });

/** The roster (main.ts #rows, below the search field) with a collapsed "Idle" disclosure when
 *  asked and the saved terminals' section matching `query`, drawn again on every change as
 *  renderRows does: a draw a newer one overtook commits nothing, the one that commits settles the
 *  Tab stop. Manage terminal opens from the first row's options. */
async function manage(o: { rename?: Handler; close?: Handler; list?: SavedTerminal[]; query?: string; idle?: boolean } = {}) {
  const doc = new FakeDocument();
  globals.document = doc;
  const search = doc.createElement("input"); search.id = "search";
  const rows = doc.createElement("div"); rows.id = "rows";
  doc.body.append(search, rows);
  let list = o.list ?? [terminal("p1", "deploy-shell"), terminal("p2", "logs")];
  // Held lists: the next `holds` reads wait until released, oldest first.
  let holds = 0;
  const waiting: (() => void)[] = [];
  handlers = {
    "Desk.SavedTerminals": async () => {
      if (holds > 0) { holds--; const held = Promise.withResolvers<void>(); waiting.push(held.resolve); await held.promise; }
      return list;
    },
    "Desk.RenameTerminal": o.rename ?? ((target: { paneID: string }, label: string) => { list = list.map(t => t.paneID === target.paneID ? { ...t, label } : t); }),
    "Desk.CloseTerminal": o.close ?? ((target: { paneID: string }) => { list = list.filter(t => t.paneID !== target.paneID); }),
  };
  const symbol = async () => doc.createElement("span") as unknown as HTMLElement;
  // The roster's rows (main.ts rosterNav, `[role=button]` quoted for the fake matcher): the fake
  // document's querySelectorAll reads a tag only, so the roster looks them up by selector list.
  Object.assign(rows, { querySelectorAll: (list: string) => rows.all().filter(n => n !== rows && list.split(",").some(s => n.matches(s.trim()))) });
  const nav = rovingList(rows as unknown as HTMLElement, '.row[role="button"], .disclosure', () => search.hidden ? null : search as unknown as HTMLElement);
  let generation = 0, committed = 0;
  const focusPane = (paneID: string) => nav.owe(() => rows.querySelector(`.row[data-id="${paneID}"]`) as unknown as HTMLElement | null, committed === generation);
  const draw = async () => {
    const at = ++generation;
    const section = await terminalRows(SCOPE, o.query ?? "", symbol, draw, focusPane) as unknown as FakeElement | null;
    if (at !== generation) return;
    const idle = doc.createElement("button"); idle.className = "disclosure"; idle.textContent = "Idle"; idle.setAttribute("aria-expanded", "false");
    rows.replaceChildren(...(o.idle ? [idle] : []), ...(section ? [section] : []));
    committed = at;
    nav.settle();
  };
  await draw();
  const row = (paneID: string) => doc.querySelector(`.saved-terminal-row[data-id="${paneID}"]`);
  const opener = row("p1")!;
  opener.all().find(n => n.tagName === "button")!.click();
  const dialog = doc.body.all().find(n => n.tagName === "dialog")!;
  const button = (text: string) => dialog.all().find(n => n.tagName === "button" && n.textContent === text)!;
  const confirm = dialog.querySelector(".terminal-manage-confirm")!;
  const at = (type: string) => Object.assign(new Event(type), { clientX: 500, clientY: 500 });
  return {
    doc, dialog, opener, row, button, confirm, search, draw,
    name: dialog.all().find(n => n.id === "terminal-manage-name")!,
    disclosure: () => rows.querySelector(".disclosure"),
    /** No draw is on its way: the roster shows the last one. */
    idle: () => committed === generation,
    /** The next `count` saved-terminal reads wait for release(). */
    hold(count: number) { holds += count; },
    waiting: () => waiting.length,
    release() { waiting.shift()!(); },
    /** The terminal closed elsewhere: the next read leaves it out. */
    drop(paneID: string) { list = list.filter(t => t.paneID !== paneID); },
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
  m.press("Forget…");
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

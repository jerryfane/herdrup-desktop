// Manage terminal (terminals.ts) drawn on the fake document against a fake Desk: where the focus
// goes once a change redrew the roster (the row it opened from is gone) or was refused, and the
// scrim against the confirm, which asks for an explicit choice.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { FakeDocument, type FakeElement } from "./fakeDom";
import { importPage } from "./importPage";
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

async function settle(): Promise<void> { for (let i = 0; i < 30; i++) await Promise.resolve(); }

const SCOPE = { machineID: "dev@box:22", session: "" };
const terminal = (paneID: string, label: string): SavedTerminal => ({ id: paneID, paneID, label, createdUnixMs: 0 });

/** The roster (main.ts #rows) with the saved terminals' section, drawn again on every change as
 *  renderRows does, and Manage terminal opened from the first row's options. */
async function manage(o: { rename?: Handler; close?: Handler } = {}) {
  const doc = new FakeDocument();
  globals.document = doc;
  const rows = doc.createElement("div"); rows.id = "rows"; doc.body.append(rows);
  let list = [terminal("p1", "deploy-shell"), terminal("p2", "logs")];
  handlers = {
    "Desk.SavedTerminals": () => list,
    "Desk.RenameTerminal": o.rename ?? ((target: { paneID: string }, label: string) => { list = list.map(t => t.paneID === target.paneID ? { ...t, label } : t); }),
    "Desk.CloseTerminal": o.close ?? ((target: { paneID: string }) => { list = list.filter(t => t.paneID !== target.paneID); }),
  };
  const symbol = async () => doc.createElement("span") as unknown as HTMLElement;
  const draw = async () => {
    const section = await terminalRows(SCOPE, "", symbol, draw) as unknown as FakeElement | null;
    rows.replaceChildren(...(section ? [section] : []));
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
    doc, dialog, opener, row, button, confirm,
    name: dialog.all().find(n => n.id === "terminal-manage-name")!,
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
  await settle();
  expect(m.dialog.open).toBe(false);
  const fresh = m.row("p1")!;
  expect(fresh).not.toBe(m.opener);
  expect(fresh.getAttribute("aria-label")).toBe("daily-build");
  expect(m.doc.activeElement).toBe(fresh);
});

test("a close that went through gives the focus to the roster tab stop", async () => {
  const m = await manage();
  m.press("Close terminal…");
  m.press("Close terminal");
  await settle();
  expect(m.dialog.open).toBe(false);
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
  await settle();
  expect(m.dialog.open).toBe(true);
  expect(m.name.disabled).toBe(false);
  expect(m.dialog.querySelectorAll("button").every(b => !b.disabled)).toBe(true);
  expect(m.doc.activeElement).toBe(m.name);
  expect(m.dialog.all().find(n => n.className === "form-field-error")?.textContent).toContain("machine offline");
});

test("a refused close gives the controls back and puts the focus on Cancel", async () => {
  const m = await manage({ close: () => { throw new Error("machine offline"); } });
  m.press("Close terminal…");
  m.press("Close terminal");
  await settle();
  expect(m.dialog.open).toBe(true);
  expect(m.confirm.hidden).toBe(false);
  expect(m.dialog.querySelectorAll("button").every(b => !b.disabled)).toBe(true);
  expect(m.doc.activeElement).toBe(m.button("Cancel"));
  expect(m.confirm.text()).toContain("machine offline");
});

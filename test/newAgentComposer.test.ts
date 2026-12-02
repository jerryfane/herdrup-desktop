// The New agent composer (create.ts showNewAgent) drawn on the fake document, against a fake
// Desk: the folder a late listing can't overwrite, the account choices it keeps and per machine,
// a failed account list, and a page denied storage.
import { afterAll, beforeAll, expect, test } from "bun:test";
import postcss from "postcss";
import { readFileSync } from "node:fs";
import { FakeDocument, FakeElement } from "./fakeDom";
import type * as Create from "../src/create";

/** A document whose glyph markup (create.ts icon) gives the wrapper its svg child. */
class GlyphDocument extends FakeDocument {
  override createElement(tag: string) {
    const node = super.createElement(tag);
    let html = "";
    Object.defineProperty(node, "innerHTML", {
      get: () => html,
      set: (value: string) => { html = value; node.replaceChildren(); if (value.startsWith("<svg")) node.append(new FakeElement("svg", this)); },
    });
    return node;
  }
}

type Handler = (...args: unknown[]) => unknown;
const globals = globalThis as unknown as Record<string, unknown>;
const saved = {
  mygo: globals.mygo, document: globals.document, getComputedStyle: globals.getComputedStyle,
  storage: Object.getOwnPropertyDescriptor(globalThis, "localStorage"),
};
let handlers: Record<string, Handler> = {};
let created: unknown[][] = [];
let showNewAgent: typeof Create.showNewAgent;

const store = new Map<string, string>();
function useStorage(getter: () => unknown) {
  Object.defineProperty(globalThis, "localStorage", { configurable: true, get: getter });
}
const pageStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); } };

beforeAll(async () => {
  globals.mygo = {
    call: async (method: string, ...args: unknown[]) => handlers[method]?.(...args),
    on: () => () => {}, once: () => () => {},
  };
  globals.getComputedStyle = () => ({ paddingLeft: "16px", getPropertyValue: () => "" });
  globals.document = new GlyphDocument();
  // Not a static import: create.ts subscribes to the runtime's events as it loads, so mygo must be in place first.
  ({ showNewAgent } = await import("../src/create"));
});
afterAll(() => {
  // The last composer closes (create.ts keeps the open one).
  for (const dialog of (globals.document as FakeDocument | undefined)?.body.all().filter(n => n.tagName === "dialog") ?? []) dialog.close();
  globals.mygo = saved.mygo; globals.document = saved.document; globals.getComputedStyle = saved.getComputedStyle;
  if (saved.storage) Object.defineProperty(globalThis, "localStorage", saved.storage); else delete globals.localStorage;
});

async function settle(): Promise<void> { for (let i = 0; i < 30; i++) await Promise.resolve(); }

const CLAUDE = [{ kind: "claude", installed: true }, { kind: "codex", installed: true }];
/** A Desk for one composer: the host's kinds and accounts; folders and the start as the test says. */
function desk(o: { accounts?: Handler; directory?: Handler } = {}) {
  created = [];
  handlers = {
    "Desk.OpenCreation": () => undefined,
    "Desk.CloseCreation": () => undefined,
    "Desk.CreationKinds": () => JSON.stringify(CLAUDE),
    "Desk.CreationAccounts": o.accounts ?? (() => JSON.stringify({ accounts: [] })),
    "Desk.CreationDirectory": o.directory ?? ((_token: unknown, folder: unknown) => JSON.stringify({ path: folder || "/home/dev", entries: [] })),
    "Desk.CreateAgent": (...args: unknown[]) => { created.push(args); return { phase: "started", paneID: "p9", name: "claude", message: "" }; },
  };
}

/** Opens the composer on machine and waits for its kinds and accounts. */
async function compose(machineID: string) {
  const doc = new GlyphDocument();
  globals.document = doc;
  const select = doc.createElement("div"); select.id = "select"; doc.body.append(select);
  void showNewAgent({ machineID, session: "", machine: machineID });
  await settle();
  const dialog = doc.body.all().find(n => n.tagName === "dialog")!;
  const named = (prefix: string) => dialog.all().find(n => n.getAttribute("aria-label")?.startsWith(prefix))!;
  const menu = (label: string) => dialog.all().find(n => ["menu", "dialog"].includes(n.getAttribute("role") ?? "") && n.getAttribute("aria-label") === label) ?? null;
  const task = dialog.all().find(n => n.tagName === "textarea")!;
  const start = dialog.all().find(n => n.className === "button-filled")!;
  return {
    dialog, task, start, menu,
    chip: (name: "Folder" | "Agent" | "Account") => named(`${name}:`),
    note: () => dialog.all().find(n => n.tagName === "p" && ["status", "alert"].includes(n.getAttribute("role") ?? "") && n.parent?.className !== "new-agent-menu-scroll")!,
    /** The item named label in the open list named list. */
    item: (list: string, label: string) => menu(list)?.all().find(n => n.dataset.label === label) ?? null,
    write(text: string) { task.value = text; task.dispatchEvent(new Event("input")); },
  };
}

test("a folder listing that comes back after the path was typed leaves the typed path, and Use and Start take it", async () => {
  useStorage(() => pageStorage); store.clear();
  const reply = Promise.withResolvers<string>();
  desk({ directory: () => reply.promise });
  const c = await compose("dev@a:22");
  c.chip("Folder").click();
  const path = c.dialog.all().find(n => n.getAttribute("aria-label") === "Folder path")!;
  path.value = "/srv/intended"; path.dispatchEvent(new Event("input"));
  reply.resolve(JSON.stringify({ path: "/remote/default", entries: [{ name: "web", is_dir: true }] }));
  await settle();
  expect(path.value).toBe("/srv/intended");
  c.dialog.all().find(n => n.tagName === "button" && n.textContent === "Use")!.click();
  expect(c.chip("Folder").getAttribute("aria-label")).toBe("Folder: /srv/intended");
  c.write("fix the build"); c.start.click(); await settle();
  expect(created[0]?.[1]).toBe("/srv/intended");
});

test("Use is named for the folder it commits: the path as typed, not the folder last listed", async () => {
  useStorage(() => pageStorage); store.clear();
  desk({ directory: () => JSON.stringify({ path: "/home/current", entries: [] }) });
  const c = await compose("dev@a:22");
  c.chip("Folder").click(); await settle();
  const path = c.dialog.all().find(n => n.getAttribute("aria-label") === "Folder path")!;
  const use = c.dialog.all().find(n => n.tagName === "button" && n.textContent === "Use")!;
  expect(use.getAttribute("aria-label")).toBe("Use /home/current");
  path.value = "/srv/new-path"; path.dispatchEvent(new Event("input"));
  expect(use.getAttribute("aria-label")).toBe("Use /srv/new-path");
  path.value = ""; path.dispatchEvent(new Event("input"));
  expect(use.getAttribute("aria-label")).toBe("Use the current folder");
});

test("confirming the agent already chosen keeps the account chosen for it", async () => {
  useStorage(() => pageStorage); store.clear();
  desk({ accounts: () => JSON.stringify({ accounts: [{ id: "claude-work", kind: "claude", label: "Work", active: true }] }) });
  const c = await compose("dev@a:22");
  c.chip("Account").click(); c.item("Account", "Work")!.click();
  expect(c.chip("Account").getAttribute("aria-label")).toBe("Account: Work");
  c.chip("Agent").click();
  const current = c.item("Agent", "Claude Code")!;
  expect(current.getAttribute("aria-checked")).toBe("true");
  current.click();
  expect(c.chip("Account").getAttribute("aria-label")).toBe("Account: Work");
  c.write("fix the build"); c.start.click(); await settle();
  expect(created[0]?.[3]).toBe("claude-work");
});

test("the account remembered on one machine isn't picked on another whose account has the same ID", async () => {
  useStorage(() => pageStorage); store.clear();
  const work = JSON.stringify({ accounts: [{ id: "claude-work", kind: "claude", label: "work", active: true }] });
  desk({ accounts: () => work });
  const a = await compose("dev@a:22");
  a.chip("Account").click(); a.item("Account", "work")!.click();
  a.write("fix the build"); a.start.click(); await settle();
  expect(created[0]?.[3]).toBe("claude-work");

  desk({ accounts: () => work });
  const b = await compose("dev@b:22");
  expect(b.chip("Account").getAttribute("aria-label")).toBe("Account: Default account");
  b.write("fix the build"); b.start.click(); await settle();
  expect(created[0]?.[3]).toBe("");

  // Back on the first machine, its account comes back.
  desk({ accounts: () => work });
  const again = await compose("dev@a:22");
  expect(again.chip("Account").getAttribute("aria-label")).toBe("Account: work");
});

test("a failed account list shows on the account chip and holds Start until a retry lists them or the default is picked", async () => {
  useStorage(() => pageStorage); store.clear();
  let fail = true;
  desk({ accounts: () => fail ? Promise.reject(new Error("accounts.list timed out")) : JSON.stringify({ accounts: [{ id: "claude-work", kind: "claude", label: "work" }] }) });
  const c = await compose("dev@a:22");
  c.write("fix the build");
  const chip = c.chip("Account");
  expect(chip.hidden).toBe(false);
  expect(chip.text()).toContain("Accounts unavailable");
  expect(c.start.disabled).toBe(true);
  expect(c.note().getAttribute("role")).toBe("alert");
  expect(c.note().textContent).toContain("accounts.list timed out");

  // Retry: the list comes now, and Start may go with the default it opens on.
  chip.click();
  expect(c.menu("Account")!.text()).toContain("accounts.list timed out");
  fail = false;
  c.item("Account", "Retry")!.click(); await settle();
  expect(c.chip("Account").getAttribute("aria-label")).toBe("Account: Default account");
  expect(c.start.disabled).toBe(false);

  // Or, on a composer whose list failed, the default picked in the menu.
  desk({ accounts: () => Promise.reject(new Error("accounts.list timed out")) });
  const d = await compose("dev@a:22");
  d.write("fix the build");
  expect(d.start.disabled).toBe(true);
  d.chip("Account").click(); d.item("Account", "Default account")!.click();
  expect(d.chip("Account").getAttribute("aria-label")).toBe("Account: Default account");
  expect(d.start.disabled).toBe(false);
  d.start.click(); await settle();
  expect(created[0]?.[3]).toBe("");
});

test("an account labelled Default is told apart from the harness's default in the list, on the chip and in Start", async () => {
  useStorage(() => pageStorage); store.clear();
  desk({ accounts: () => JSON.stringify({ accounts: [{ id: "claude-default", kind: "claude", label: "Default", active: true }] }) });
  const c = await compose("dev@a:22");
  expect(c.chip("Account").getAttribute("aria-label")).toBe("Account: Default account");
  c.chip("Account").click();
  const names = c.menu("Account")!.all().filter(n => n.className === "ui-menu-item").map(n => n.dataset.label);
  expect(names).toEqual(["Default account", "Default"]);
  c.item("Account", "Default")!.click();
  expect(c.chip("Account").getAttribute("aria-label")).toBe("Account: Default");
  c.write("fix the build"); c.start.click(); await settle();
  expect(created[0]?.[3]).toBe("claude-default");
});

test("a page denied storage still opens on the first agent and starts it", async () => {
  useStorage(() => { throw new DOMException("The operation is insecure.", "SecurityError"); });
  desk();
  const c = await compose("dev@a:22");
  expect(c.chip("Agent").getAttribute("aria-label")).toBe("Agent: Claude Code");
  c.write("fix the build");
  expect(c.start.disabled).toBe(false);
  c.start.click(); await settle();
  expect(created).toEqual([[expect.any(String), "", "claude", ""]]);
  // Remembering the start, which the page can't, doesn't stand between it and opening the agent.
  expect(c.note().textContent).not.toContain("insecure");
});

test("the start shortcut hint reads in the dim text colour", () => {
  let color = "";
  postcss.parse(readFileSync(new URL("../src/create.css", import.meta.url), "utf8"))
    .walkRules(".new-agent-dialog .new-agent-keys", rule => rule.walkDecls("color", decl => { color = decl.value; }));
  expect(color).toBe("var(--color-text-dim)");
});

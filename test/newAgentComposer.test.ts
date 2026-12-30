// The New agent composer (create.ts showNewAgent) drawn on the fake document, against a fake
// Desk: the folder a late listing can't overwrite, the account choices it keeps and per machine,
// a failed account list, and a page denied storage.
import { afterAll, beforeAll, expect, test } from "bun:test";
import postcss from "postcss";
import { readFileSync } from "node:fs";
import { FakeDocument, FakeElement } from "./fakeDom";
import { importPage } from "./importPage";
import type * as Create from "../src/create";
import type * as Interaction from "../src/interaction";

/** A document whose glyph markup (create.ts icon) gives the wrapper its svg child, and whose
 *  elements find a list's enabled items (create.ts listItems). */
class GlyphDocument extends FakeDocument {
  override createElement(tag: string) {
    const node = super.createElement(tag);
    let html = "";
    Object.defineProperty(node, "innerHTML", {
      get: () => html,
      set: (value: string) => { html = value; node.replaceChildren(); if (value.startsWith("<svg")) node.append(new FakeElement("svg", this)); },
    });
    const byTag = node.querySelectorAll.bind(node);
    Object.defineProperty(node, "querySelectorAll", {
      value: (selector: string) => selector === ".ui-menu-item:not(:disabled)"
        ? node.all().filter(n => n !== node && n.classList.contains("ui-menu-item") && !n.disabled)
        : byTag(selector),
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
let opened: unknown[][] = [];
let showNewAgent: typeof Create.showNewAgent;
let showNewTerminal: typeof Create.showNewTerminal;
let fitPop: typeof Create.fitPop;
let initInteraction: typeof Interaction.initInteraction;

const store = new Map<string, string>();
function useStorage(getter: () => unknown) {
  Object.defineProperty(globalThis, "localStorage", { configurable: true, get: getter });
}
const pageStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); } };

beforeAll(async () => {
  globals.mygo = {
    callWith(method: string, args: unknown[]) { return this.call(method, ...args); },
    call: async (method: string, ...args: unknown[]) => handlers[method]?.(...args),
    on: () => () => {}, once: () => () => {},
  };
  globals.getComputedStyle = () => ({ paddingLeft: "16px", getPropertyValue: () => "" });
  globals.document = new GlyphDocument();
  // Not a static import: create.ts subscribes to the runtime's events as it loads, so mygo must be
  // in place first; importPage keeps those subscriptions for later files (topicsView.ts's too).
  ({ showNewAgent, showNewTerminal, fitPop } = await importPage(() => import("../src/create")));
  ({ initInteraction } = await importPage(() => import("../src/interaction")));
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
  created = []; opened = [];
  handlers = {
    "Desk.OpenCreation": () => undefined,
    "Desk.CloseCreation": () => undefined,
    "Desk.CreationKinds": () => JSON.stringify(CLAUDE),
    "Desk.CreationAccounts": o.accounts ?? (() => JSON.stringify({ accounts: [] })),
    "Desk.CreationDirectory": o.directory ?? ((_token: unknown, folder: unknown) => JSON.stringify({ path: folder || "/home/dev", entries: [] })),
    "Desk.CreateAgent": (...args: unknown[]) => { created.push(args); return { phase: "started", paneID: "p9", name: "claude", message: "" }; },
    "Desk.OpenAgentView": (...args: unknown[]) => { opened.push(args); return undefined; },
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

test("the optional name goes with the start as typed, and an untouched one goes empty", async () => {
  useStorage(() => pageStorage); store.clear();
  desk();
  const named = await compose("dev@a:22");
  const name = named.dialog.all().find(n => n.getAttribute("aria-label") === "Agent name")!;
  name.value = "Board Pack";
  named.write("draft the board pack"); named.start.click(); await settle();
  expect(created[0]?.[4]).toBe("Board Pack");
  desk();
  const unnamed = await compose("dev@a:22");
  unnamed.write("fix the build"); unnamed.start.click(); await settle();
  expect(created[0]?.[4]).toBe("");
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

/** A keyboard press on control (Enter or Space: a click whose detail is 0). */
function press(control: FakeElement) {
  const event = new Event("click"); Object.defineProperty(event, "detail", { value: 0 });
  control.dispatchEvent(event);
}

test("a subfolder's late listing leaves the focus and the typing in the path field the user went back to", async () => {
  useStorage(() => pageStorage); store.clear();
  const pending: PromiseWithResolvers<string>[] = [];
  desk({ directory: (_token: unknown, folder: unknown) => {
    if (!folder) return JSON.stringify({ path: "/srv", entries: [{ name: "project", is_dir: true }] });
    pending.push(Promise.withResolvers<string>()); return pending.at(-1)!.promise;
  } });
  const doc = () => globals.document as FakeDocument;
  const c = await compose("dev@a:22");
  c.chip("Folder").click(); await settle();
  const path = c.dialog.all().find(n => n.getAttribute("aria-label") === "Folder path")!;
  const project = c.item("Folder", "project")!;
  project.focus(); press(project);
  path.focus();
  pending[0]!.resolve(JSON.stringify({ path: "/srv/project", entries: [{ name: "logs", is_dir: true }] })); await settle();
  expect(doc().activeElement).toBe(path);
  path.value += "-prod"; path.dispatchEvent(new Event("input"));
  expect(path.value).toBe("/srv/project-prod");
  c.dialog.all().find(n => n.tagName === "button" && n.textContent === "Use")!.click();
  c.write("fix the build"); c.start.click(); await settle();
  expect(created[0]?.[1]).toBe("/srv/project-prod");

  // Left where the request put it, the focus goes into the new list.
  const d = await compose("dev@a:22");
  d.chip("Folder").click(); await settle();
  const again = d.item("Folder", "project")!;
  again.focus(); press(again);
  pending[1]!.resolve(JSON.stringify({ path: "/srv/project", entries: [{ name: "logs", is_dir: true }] })); await settle();
  expect(doc().activeElement).toBe(d.item("Folder", "logs"));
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

test("a list rejected without a message still counts as failed and holds Start", async () => {
  useStorage(() => pageStorage); store.clear();
  desk({ accounts: () => Promise.reject(new Error()) });
  const c = await compose("dev@a:22");
  c.write("fix the build");
  expect(c.chip("Account").hidden).toBe(false);
  expect(c.chip("Account").text()).toContain("Accounts unavailable");
  expect(c.start.disabled).toBe(true);
  expect(c.note().getAttribute("role")).toBe("alert");
});

test("a Retry that lists no accounts moves the focus the vanished chip held to the task, and leaves it elsewhere alone", async () => {
  useStorage(() => pageStorage); store.clear();
  const doc = () => globals.document as FakeDocument;
  for (const moved of [false, true]) {
    const reply = Promise.withResolvers<string>();
    let fail = true;
    desk({ accounts: () => fail ? Promise.reject(new Error("accounts.list timed out")) : reply.promise });
    const c = await compose("dev@a:22");
    c.chip("Account").click(); fail = false;
    c.item("Account", "Retry")!.click(); await settle();
    expect(doc().activeElement).toBe(c.chip("Account"));
    const close = c.dialog.all().find(n => n.className.includes("dialog-close"))!;
    if (moved) close.focus();
    reply.resolve(JSON.stringify({ accounts: [] })); await settle();
    expect(c.chip("Account").hidden).toBe(true);
    expect(doc().activeElement).toBe(moved ? close : c.task);
  }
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

test("accounts whose labels collide, a literal \"Work (work)\" with a generated one included, show their IDs apart from the label", async () => {
  useStorage(() => pageStorage); store.clear();
  desk({ accounts: () => JSON.stringify({ accounts: [
    { id: "work", kind: "claude", label: "Work" },
    { id: "work-2", kind: "claude", label: "Work" },
    { id: "literal", kind: "claude", label: "Work (work)" },
    { id: "home", kind: "claude", label: "Home" },
  ] }) });
  const c = await compose("dev@a:22");
  c.chip("Account").click();
  const items = c.menu("Account")!.all().filter(n => n.className === "ui-menu-item");
  const ids = items.map(n => n.all().find(k => k.className.includes("new-agent-account-id"))?.textContent ?? null);
  expect(ids).toEqual([null, "work", "work-2", "literal", null]);
  expect(items.map(n => n.getAttribute("aria-label"))).toEqual([null, "Work, ID work", "Work, ID work-2", "Work (work), ID literal", null]);
  items[3]!.click();
  expect(c.chip("Account").getAttribute("aria-label")).toBe("Account: Work (work), ID literal");
  expect(c.chip("Account").text()).toContain("literal");
});

/** Clicks Start with the agent's page (interaction.ts) able to open in the document's detail
 *  column, on the page globals it reads, and waits until done. */
async function startInPage(start: FakeElement, done: () => boolean) {
  const doc = globals.document as FakeDocument, detail = doc.createElement("div"); doc.body.append(detail);
  const page: Record<string, unknown> = {
    window: Object.assign(doc.defaultView, { setTimeout, clearTimeout, setInterval, clearInterval, devicePixelRatio: 1 }),
    HTMLElement: FakeElement, HTMLInputElement: class {}, Node: FakeElement, devicePixelRatio: 1,
    CSS: { escape: (text: string) => text }, matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
    requestAnimationFrame: (run: () => void) => setImmediate(run), cancelAnimationFrame: clearImmediate, innerWidth: 1000, innerHeight: 800,
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  };
  const before = Object.fromEntries(Object.keys(page).map(key => [key, globals[key]]));
  Object.assign(globals, page);
  try {
    initInteraction(detail as unknown as HTMLElement, async () => doc.createElement("span") as unknown as HTMLElement, () => {});
    start.click();
    for (let i = 0; i < 500 && !done(); i++) { const tick = Promise.withResolvers<void>(); setImmediate(tick.resolve); await tick.promise; }
  } finally { Object.assign(globals, before); }
}

// #1389: the agent runs, so its page opens; the label herdr didn't take is said over it.
test("a started agent whose label wasn't set opens, with a notice saying so", async () => {
  useStorage(() => pageStorage); store.clear();
  desk();
  handlers["Desk.CreateAgent"] = () => ({ phase: "started", paneID: "p9", name: "board-pack", message: "Agent started, but its label was not confirmed" });
  const c = await compose("dev@d:22");
  const body = (globals.document as FakeDocument).body;
  const notices = () => body.all().find(n => n.id === "notices")?.text() ?? "";
  c.write("draft the board pack");
  await startInPage(c.start, () => notices() !== "");
  expect(opened).toHaveLength(1);
  expect(body.contains(c.dialog)).toBe(false);
  expect(notices()).toContain("Agent started, but its label was not confirmed");
  // Its dismiss timer reads `document` 5 s later, in another test file; off the page it returns early.
  body.replaceChildren();
});

test("a page denied storage still opens on the first agent and starts it", async () => {
  useStorage(() => { throw new DOMException("The operation is insecure.", "SecurityError"); });
  desk();
  // A machine of its own: the earlier tests' starts already selected their panes.
  const c = await compose("dev@c:22");
  expect(c.chip("Agent").getAttribute("aria-label")).toBe("Agent: Claude Code");
  c.write("fix the build");
  expect(c.start.disabled).toBe(false);
  await startInPage(c.start, () => opened.length > 0);
  expect(created).toEqual([[expect.any(String), "", "claude", "", ""]]);
  // Remembering the start, which the page can't, doesn't stand between it and opening the agent.
  expect(opened.map(args => args[0])).toEqual([{ machineID: "dev@c:22", session: "", paneID: "p9" }]);
});

test("the start shortcut hint reads in the dim text colour", () => {
  let color = "";
  postcss.parse(readFileSync(new URL("../src/create.css", import.meta.url), "utf8"))
    .walkRules(".new-agent-dialog .new-agent-keys", rule => rule.walkDecls("color", decl => { color = decl.value; }));
  expect(color).toBe("var(--color-text-dim)");
});

test("a chip's list fits the panel's visible room: below when it fits or has the most room, else above, scrolling inside", () => {
  const chip = { anchorTop: 100, anchorBottom: 130, gap: 6 };
  // Fits below: its own height, no flip.
  expect(fitPop({ ...chip, viewTop: 0, viewBottom: 400, height: 200 })).toEqual({ top: 136, maxHeight: 258 });
  // Too tall for either side, more room below: below, capped.
  expect(fitPop({ ...chip, viewTop: 0, viewBottom: 400, height: 600 })).toEqual({ top: 136, maxHeight: 258 });
  // A chip low in a short panel: above, ending a gap over the chip, capped to the room there.
  expect(fitPop({ anchorTop: 300, anchorBottom: 330, gap: 6, viewTop: 0, viewBottom: 380, height: 500 })).toEqual({ top: 6, maxHeight: 288 });
  expect(fitPop({ anchorTop: 300, anchorBottom: 330, gap: 6, viewTop: 0, viewBottom: 380, height: 120 })).toEqual({ top: 174, maxHeight: 288 });
  // The panel scrolled: the room counts from what shows.
  expect(fitPop({ ...chip, viewTop: 50, viewBottom: 250, height: 300 })).toEqual({ top: 136, maxHeight: 108 });
});

test("sidebar showNewTerminal passes empty cwd to Desk.CreateTerminal", async () => {
  const createdTerms: unknown[][] = [];
  handlers = {
    "Desk.OpenCreation": () => undefined,
    "Desk.CloseCreation": () => undefined,
    "Desk.CreateTerminal": (...args: unknown[]) => {
      createdTerms.push(args);
      return { phase: "failed", message: "stop after verifying args" };
    },
  };
  const doc = new GlyphDocument();
  globals.document = doc;
  const select = doc.createElement("div"); select.id = "select"; doc.body.append(select);
  await showNewTerminal({ machineID: "m1", session: "" }, async () => {});
  expect(createdTerms).toEqual([[expect.any(String), ""]]);
});

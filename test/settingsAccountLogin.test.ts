import { readdirSync, readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, test } from "bun:test";
import postcss from "postcss";
import { AccountSettings } from "../src/settingsAccounts";
import { FakeDocument, type FakeElement } from "./fakeDom";

// Settings › Accounts' dialogs (settingsAccounts.ts add, login), driven as a person drives them:
// the account menu's Log in, a code submitted through the form, Add account's Kind picker and a
// refused add. A refused code or add is the field's red-dot error line, announced; "Use a setup
// token…" asks on top first, and the question goes with its login.

type Globals = typeof globalThis & { mygo?: unknown; window?: unknown };
const globals = globalThis as Globals;
const ACCOUNT = { id: "a1", kind: "claude", label: "work", config_dir: "/home/dev/.claude-work", active: true };
const URL_STATE = { url: "https://claude.ai/oauth", phase: "linkReady", message: "Open the link, approve, then paste the code below.", email: "" };
const REFUSED = "That code didn't work — check it and try again.";

let doc: FakeDocument, previous: { document: unknown; mygo: unknown; window: unknown };
let answers: Record<string, unknown>;
const calls: unknown[][] = [];
const listeners = new Map<string, Set<(payload: unknown) => void>>();

/** A select's options and value as a browser keeps them (the fake has none): its option
 *  children, the first one chosen until another is. */
function selectModel(select: FakeElement) {
  const options = () => select.children.filter(n => n.tagName === "option") as (FakeElement & { selected?: boolean })[];
  const chosen = () => options().find(o => o.selected) ?? options()[0];
  Object.defineProperties(select, {
    options: { get: options },
    selectedOptions: { get: () => [chosen()].filter(Boolean) },
    value: { get: () => chosen()?.value ?? "", set: (value: string) => { for (const o of options()) o.selected = o.value === value; } },
  });
}

beforeEach(() => {
  previous = { document: globals.document, mygo: globals.mygo, window: globals.window };
  doc = new FakeDocument(); calls.length = 0; listeners.clear();
  const make = doc.createElement.bind(doc);
  doc.createElement = (tag: string) => {
    const node = make(tag);
    if (tag === "select") selectModel(node);
    if (tag === "option") Object.defineProperty(node, "text", { get: () => node.textContent });
    return node;
  };
  globals.document = doc as unknown as Document;
  // No timers fire during a test: polling stops after the first answer.
  globals.window = { setTimeout: () => 0, clearTimeout: () => undefined };
  // The window the Kind list is placed in (menu.ts placeFloating).
  Object.assign(globals, { innerWidth: 1280, innerHeight: 800 });
  answers = {
    "Desk.SettingsAccounts": JSON.stringify({ accounts: [ACCOUNT] }),
    "Desk.StartAccountLogin": URL_STATE,
    "Desk.PollAccountLogin": URL_STATE,
  };
  globals.mygo = {
    callWith(method: string, args: unknown[]) { return this.call(method, ...args); },
    on: (name: string, l: (payload: unknown) => void) => {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name)!.add(l);
      return () => listeners.get(name)?.delete(l);
    },
    call: async (method: string, ...args: unknown[]) => {
      calls.push([method, ...args]);
      const answer = answers[method];
      if (answer instanceof Error) throw answer;
      return typeof answer === "function" ? answer(...args) : answer ?? null;
    },
  };
});
afterEach(() => {
  globals.document = previous.document as Document; globals.mygo = previous.mygo; globals.window = previous.window;
  Reflect.deleteProperty(globals, "innerWidth"); Reflect.deleteProperty(globals, "innerHeight");
});

/** Runs promise jobs (no clock) until check holds: the fake bridge's answers and what awaits them. */
async function until(check: () => unknown, what: string) {
  for (let turn = 0; turn < 500; turn++) { if (check()) return; await Promise.resolve(); }
  throw new Error(`never: ${what}`);
}
const called = (method: string) => calls.filter(c => c[0] === method);
const find = (root: FakeElement, test: (n: FakeElement) => boolean) => root.all().find(test);
const named = (root: FakeElement, label: string) => find(root, n => n.tagName === "button" && n.textContent === label)!;
const accountDialog = () => find(doc.body, n => n.tagName === "dialog" && n.open && n.className.includes("settings-account-dialog"));
const alertDialog = () => find(doc.body, n => n.tagName === "dialog" && n.open && n.getAttribute("role") === "alertdialog");
const errorLine = (d: FakeElement) => find(d, n => n.className === "form-field-error" && !n.hidden && !!n.textContent);
const type = (field: FakeElement, value: string) => { field.value = value; field.dispatchEvent(new Event("input")); };

async function openAccounts() {
  const settings = new AccountSettings(() => undefined, () => doc.createElement("span") as unknown as HTMLElement, () => undefined);
  settings.setScope("t");
  const root = settings.root as unknown as FakeElement;
  await until(() => find(root, n => n.getAttribute("aria-label") === `Actions for ${ACCOUNT.label}`), "the account row");
  return { settings, root };
}

/** The account menu's Log in: the row's ••• asks Go for the menu, whose choice comes back as an event. */
async function openLogin() {
  const { settings, root } = await openAccounts();
  find(root, n => n.getAttribute("aria-label") === `Actions for ${ACCOUNT.label}`)!.click();
  const [, token, id, accountID] = called("Desk.SettingsAccountMenu")[0]!;
  expect(accountID).toBe(ACCOUNT.id);
  for (const l of listeners.get("settings:account-menu") ?? []) l({ token, id, action: "login", agentCount: 0 });
  await until(() => accountDialog() && !named(accountDialog()!, "Open sign-in link").disabled, "the sign-in link");
  return { settings, d: accountDialog()! };
}

test("the account menu's Log in; a code the form submits and Go refuses is the code field's announced error line", async () => {
  const { d } = await openLogin();
  // The title and the account line it names are one header, ahead of the body.
  const head = find(d, n => n.tagName === "header")!;
  expect(head.children.map(n => n.tagName)).toEqual(["h2", "p"]);
  expect(head.children[0]!.textContent).toBe("Log in to Claude");
  expect(head.children[1]!.text()).toBe(`${ACCOUNT.label}${ACCOUNT.config_dir}`);
  expect(head.parent?.children[0]).toBe(head);
  expect(find(d, n => n.className === "dialog-note")!.hidden).toBe(true);
  expect(errorLine(d)).toBeUndefined();
  answers["Desk.PollAccountLogin"] = { ...URL_STATE, phase: "rejected", message: REFUSED };
  const code = find(d, n => n.tagName === "input")!;
  type(code, "bad-code");
  named(d, "Sign in").click();
  await until(() => errorLine(d), "the refused code's error line");
  expect(called("Desk.SubmitAccountLogin").map(c => c[3])).toEqual(["bad-code"]);
  const error = errorLine(d)!;
  expect(error.textContent).toBe(REFUSED);
  expect(error.getAttribute("role")).toBe("alert");
  expect(code.getAttribute("aria-invalid")).toBe("true");
  expect(code.getAttribute("aria-describedby")).toContain(error.id);
});

test("Use a setup token asks first: Back starts nothing, Use setup token restarts with it", async () => {
  const { d } = await openLogin();
  const starts = () => called("Desk.StartAccountLogin").map(c => c[4]);
  expect(starts()).toEqual([false]);
  named(d, "Use a setup token…").click();
  let alert = alertDialog()!;
  expect(alert.text()).toContain("Log in with a setup token?");
  named(alert, "Back").click();
  expect(alertDialog()).toBeUndefined();
  expect(d.open).toBe(true);
  named(d, "Use a setup token…").click();
  alert = alertDialog()!;
  named(alert, "Use setup token").click();
  await until(() => starts().length === 2, "the setup-token start");
  // Back started nothing: the one start after the first is Use setup token's.
  expect(starts()).toEqual([false, true]);
});

test("the setup token question closes with its login: a scope change leaves no modal behind", async () => {
  const { settings, d } = await openLogin();
  named(d, "Use a setup token…").click();
  expect(alertDialog()).toBeDefined();
  settings.setScope("other");
  expect(d.open).toBe(false);
  expect(alertDialog()).toBeUndefined();
  expect(doc.body.all().some(n => n.tagName === "dialog" && n.open)).toBe(false);
});

test("Add account: Kind's label names the picker's button, whose list opens inside the open dialog", async () => {
  const { root } = await openAccounts();
  named(root, "Add account").click();
  const d = accountDialog()!;
  const kind = find(d, n => n.getAttribute("role") === "combobox")!;
  const caption = find(d, n => n.tagName === "label" && n.textContent === "Kind")!;
  expect(caption.htmlFor).toBe(kind.id);
  expect(kind.id).not.toBe("");
  caption.click();
  const list = find(doc.body, n => n.getAttribute("role") === "listbox")!;
  // Named as its button is, by the visible label.
  expect(caption.id).not.toBe("");
  expect(list.getAttribute("aria-labelledby")).toBe(caption.id);
  // In the modal's top layer: in the page behind it, the list would sit under the dialog, out of the pointer's reach.
  expect(list.closest("dialog")).toBe(d);
  find(list, n => n.getAttribute("role") === "option" && n.dataset.label === "Codex")!.click();
  expect(list.isConnected).toBe(false);
  expect(kind.text()).toContain("Codex");
  answers["Desk.CreateSettingsAccount"] = (_token: unknown, kindValue: unknown) => JSON.stringify({ accounts: [ACCOUNT, { ...ACCOUNT, id: "a2", kind: kindValue, label: "team" }] });
  type(find(d, n => n.tagName === "input")!, "team");
  named(d, "Add account").click();
  await until(() => !d.open, "the added account");
  expect(called("Desk.CreateSettingsAccount").map(c => c.slice(2))).toEqual([["codex", "team"]]);
});

test("Add account comes in by its panel: the dialog holding the Kind list never carries an animation or transform", async () => {
  // A transform on the dialog, even for a frame of its entry, makes it the containing block of the
  // fixed list in it: the list is placed from the dialog's corner, away from its button, and clipped.
  const { root } = await openAccounts();
  named(root, "Add account").click();
  const d = accountDialog()!;
  const panel = d.children[0]!;
  expect(d.children).toEqual([panel]);
  expect(panel.className).toBe("overlay-dialog-panel");
  expect(panel.contains(find(d, n => n.tagName === "h2")!)).toBe(true);
  expect(panel.contains(find(d, n => n.getAttribute("aria-label") === "Close")!)).toBe(true);
  find(d, n => n.getAttribute("role") === "combobox")!.click();
  const list = find(d, n => n.getAttribute("role") === "listbox")!;
  // The list is the dialog's, beside the panel that animates, not in it.
  expect(list.parent).toBe(d);
  expect(panel.contains(list)).toBe(false);
  // No rule anywhere draws the dialog element itself (its backdrop aside) with motion.
  const src = new URL("../src/", import.meta.url);
  const sheets = (readdirSync(src, { recursive: true }) as string[]).filter(path => path.endsWith(".css"));
  const moving: string[] = [];
  for (const path of sheets) {
    postcss.parse(readFileSync(new URL(path, src), "utf8")).walkRules(rule => {
      for (const selector of rule.selectors) {
        let flat = selector;
        while (/\([^()]*\)/.test(flat)) flat = flat.replace(/\([^()]*\)/g, "");
        const subject = flat.split(/\s*[\s>+~]\s*/).at(-1)!;
        if (!/\.overlay-dialog(?![\w-])/.test(subject) || subject.includes("::backdrop")) continue;
        rule.walkDecls(/^(animation|transform|translate|scale|rotate)/, decl => { moving.push(`${path}: ${selector} { ${decl.prop}: ${decl.value} }`); });
      }
    });
  }
  expect(sheets).toContain("components/overlays.css");
  expect(moving).toEqual([]);
});

test("Kind opened while the panel is still coming in: the list follows its button until the panel lands", async () => {
  const { root } = await openAccounts();
  named(root, "Add account").click();
  const d = accountDialog()!;
  const panel = d.children[0]!;
  const kind = find(d, n => n.getAttribute("role") === "combobox")!;
  // Mid-entry the panel is scaled down, so its button sits lower than where it lands.
  const entry = { playState: "running", effect: { target: panel } };
  let bottom = 377;
  kind.getBoundingClientRect = () => ({ left: 700, top: bottom - 30, right: 821, bottom, width: 121, height: 30 });
  Object.assign(d, { getAnimations: () => [entry] });
  const frames: (() => void)[] = [], cancelled: number[] = [];
  Object.assign(globals, { requestAnimationFrame: (f: () => void) => frames.push(f), cancelAnimationFrame: (id: number) => { cancelled.push(id); } });
  try {
    // Picked before the panel lands: closing drops the pending frame.
    kind.click();
    let list = find(d, n => n.getAttribute("role") === "listbox")!;
    expect(list.style.top).toBe("383px");
    expect(frames.length).toBe(1);
    find(list, n => n.getAttribute("role") === "option" && n.dataset.label === "Codex")!.click();
    expect(cancelled).toEqual([1]);
    frames.length = 0;

    kind.click();
    list = find(d, n => n.getAttribute("role") === "listbox")!;
    expect(list.style.top).toBe("383px");
    bottom = 375;
    frames.shift()!();
    expect(list.style.top).toBe("381px");
    // Landed: placed once more under the button where it now is, and no frame after that.
    bottom = 372; entry.playState = "finished";
    frames.shift()!();
    expect(list.style.top).toBe("378px");
    expect(frames).toEqual([]);
    // Nothing left pending to drop when it closes.
    find(list, n => n.getAttribute("role") === "option" && n.dataset.label === "Kimi")!.click();
    expect(list.isConnected).toBe(false);
    expect(cancelled).toEqual([1]);
  } finally {
    Reflect.deleteProperty(globals, "requestAnimationFrame"); Reflect.deleteProperty(globals, "cancelAnimationFrame");
  }
});

test("a refusal the poll repeats isn't written to the alert again; a new one is", async () => {
  const pending: (() => void)[] = [];
  globals.window = { setTimeout: (run: () => void) => { pending.push(run); return pending.length; }, clearTimeout: () => undefined };
  const { d } = await openLogin();
  answers["Desk.PollAccountLogin"] = { ...URL_STATE, phase: "rejected", message: REFUSED };
  type(find(d, n => n.tagName === "input")!, "bad-code");
  named(d, "Sign in").click();
  await until(() => errorLine(d), "the refused code's error line");
  const error = errorLine(d)!;
  // Each write to the live region's text, as a browser would announce it.
  let text = error.textContent, writes = 0;
  Object.defineProperty(error, "textContent", { get: () => text, set: (value: string) => { writes++; text = value; } });
  const poll = async () => {
    const polls = called("Desk.PollAccountLogin").length;
    pending.splice(0).forEach(run => run());
    await until(() => called("Desk.PollAccountLogin").length > polls && pending.length > 0, "the next poll");
  };
  await poll();
  expect(writes).toBe(0);
  expect(errorLine(d)?.textContent).toBe(REFUSED);
  answers["Desk.PollAccountLogin"] = { ...URL_STATE, phase: "rejected", message: "That code has expired." };
  await poll();
  expect(writes).toBe(1);
  expect(errorLine(d)?.textContent).toBe("That code has expired.");
});

test("a refused Add account is Label's error line, announced and named by the field", async () => {
  const { root } = await openAccounts();
  answers["Desk.CreateSettingsAccount"] = new Error("An account named \"work\" already exists on devbox.");
  named(root, "Add account").click();
  const d = accountDialog()!;
  const label = find(d, n => n.tagName === "input")!;
  type(label, "work");
  named(d, "Add account").click();
  await until(() => errorLine(d), "the refusal");
  const error = errorLine(d)!;
  expect(error.textContent).toContain("already exists");
  expect(error.getAttribute("role")).toBe("alert");
  expect(label.getAttribute("aria-invalid")).toBe("true");
  expect(label.getAttribute("aria-describedby")).toContain(error.id);
  expect(named(d, "Add account").disabled).toBe(false);
});

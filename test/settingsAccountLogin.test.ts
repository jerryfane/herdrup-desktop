import { readFileSync } from "node:fs";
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
  expect(find(d, n => n.tagName === "h2")?.textContent).toBe("Log in to Claude");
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

test("an open dialog keeps no transform once it has come in, so the Kind list inside it is placed and drawn in the window", () => {
  // A transform left by a forwards-filled entry (even the identity) makes the dialog the containing
  // block of the fixed list inside it: the list is placed from the dialog's corner and clipped to its box.
  const css = postcss.parse(readFileSync(new URL("../src/components/overlays.css", import.meta.url), "utf8"));
  const animations: string[] = [];
  css.walkRules(rule => {
    if (rule.selectors.includes(".overlay-dialog[open]")) rule.walkDecls(/^animation/, decl => { animations.push(decl.value); });
  });
  // Reduced motion's motion-fade is opacity only; the transforming entry is the one that must not fill forwards.
  const entries = animations.filter(value => value.startsWith("overlay-dialog-in"));
  expect(entries.length).toBeGreaterThan(0);
  for (const value of entries) expect(value).not.toMatch(/\b(both|forwards)\b/);
  // Its entry only says where it comes from, so it ends on the dialog's own style: no jump when it stops.
  const steps: string[] = [];
  css.walkAtRules("keyframes", rule => { if (rule.params === "overlay-dialog-in") rule.walkRules(step => { steps.push(step.selector); }); });
  expect(steps).toEqual(["from"]);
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

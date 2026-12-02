import { afterEach, beforeEach, expect, test } from "bun:test";
import { AccountSettings } from "../src/settingsAccounts";
import { FakeDocument, type FakeElement } from "./fakeDom";

// The Log in dialog (settingsAccounts.ts login): a refused code is the code field's red-dot error
// line, progress is a dim note, and "Use a setup token…" asks on top first: Back starts nothing.

type Globals = typeof globalThis & { mygo?: unknown; window?: unknown };
const globals = globalThis as Globals;
const ACCOUNT = { id: "a1", kind: "claude", label: "work", config_dir: "/home/dev/.claude-work", active: true };
const URL_STATE = { url: "https://claude.ai/oauth", phase: "linkReady", message: "Open the link, approve, then paste the code below.", email: "" };

let doc: FakeDocument, previous: { document: unknown; mygo: unknown; window: unknown };
let poll: () => object;
const starts: boolean[] = [];

beforeEach(() => {
  previous = { document: globals.document, mygo: globals.mygo, window: globals.window };
  doc = new FakeDocument(); starts.length = 0; poll = () => URL_STATE;
  globals.document = doc as unknown as Document;
  // No timers fire during a test: polling stops after the first answer.
  globals.window = { setTimeout: () => 0, clearTimeout: () => undefined };
  globals.mygo = {
    on: () => () => undefined,
    call: async (method: string, ...args: unknown[]) => {
      if (method === "Desk.StartAccountLogin") { starts.push(args[3] === true); return URL_STATE; }
      if (method === "Desk.PollAccountLogin") return poll();
      return null;
    },
  };
});
afterEach(() => {
  globals.document = previous.document as Document; globals.mygo = previous.mygo; globals.window = previous.window;
});
/** Lets the fake Desk calls' promise chains run out (no clock involved). */
async function settle() { for (let i = 0; i < 10; i++) await Promise.resolve(); }

async function openLogin(): Promise<FakeElement> {
  const settings = new AccountSettings(() => undefined, () => doc.createElement("span") as unknown as HTMLElement, () => undefined);
  // login is private: the account menu reaches it in the app.
  const seam = settings as unknown as { token: string; login(account: typeof ACCOUNT): void };
  seam.token = "t"; seam.login(ACCOUNT);
  await settle();
  return doc.body.all().find(n => n.tagName === "dialog" && n.className.includes("settings-account-dialog"))!;
}
const errorLine = (d: FakeElement) => d.all().find(n => n.className === "form-field-error" && !n.hidden)?.textContent ?? "";
const note = (d: FakeElement) => d.all().find(n => n.className === "dialog-note")!;
const press = (d: FakeElement, label: string) => d.all().find(n => n.tagName === "button" && n.textContent === label)!.click();

test("a ready link shows no note and no error; a refused code is the field's error line", async () => {
  const d = await openLogin();
  expect(d.all().find(n => n.tagName === "h2")?.textContent).toBe("Log in to Claude");
  expect(note(d).hidden).toBe(true);
  expect(errorLine(d)).toBe("");
  poll = () => ({ ...URL_STATE, phase: "rejected", message: "That code didn't work — check it and try again." });
  press(d, "Get a new link"); await settle();
  expect(errorLine(d)).toBe("That code didn't work — check it and try again.");
  expect(note(d).hidden).toBe(true);
});

test("Use a setup token asks first: Back starts nothing, Use setup token restarts with it", async () => {
  const d = await openLogin();
  expect(starts).toEqual([false]);
  const ask = async () => {
    press(d, "Use a setup token…"); await settle();
    return doc.body.all().find(n => n.getAttribute("role") === "alertdialog" && n.open)!;
  };
  let alert = await ask();
  expect(alert.text()).toContain("Log in with a setup token?");
  press(alert, "Back"); await settle();
  expect(starts).toEqual([false]);
  expect(d.open).toBe(true);
  alert = await ask();
  press(alert, "Use setup token"); await settle();
  expect(starts).toEqual([false, true]);
});

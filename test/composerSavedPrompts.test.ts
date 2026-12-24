import { afterEach, expect, test } from "bun:test";
import { SavedPromptsMenu } from "../src/composer";
import { FakeDocument } from "./fakeDom";
import type { SavedPrompt } from "../src/mygo";

const originalDocument = globalThis.document;
const originalStorage = globalThis.localStorage;
const globals = globalThis as typeof globalThis & { mygo?: unknown };
const originalMygo = globals.mygo;
const originalWidth = globalThis.innerWidth;
const originalHeight = globalThis.innerHeight;
const originalAdd = globalThis.addEventListener;
const originalRemove = globalThis.removeEventListener;
let resolveRead!: (prompts: SavedPrompt[]) => void;
let readStarted = Promise.withResolvers<void>();

afterEach(() => {
  globalThis.document = originalDocument;
  globalThis.localStorage = originalStorage;
  globals.mygo = originalMygo;
  globalThis.innerWidth = originalWidth;
  globalThis.innerHeight = originalHeight;
  globalThis.addEventListener = originalAdd;
  globalThis.removeEventListener = originalRemove;
});

async function pendingMenu() {
  const doc = new FakeDocument();
  globalThis.document = doc as unknown as Document;
  globalThis.localStorage = { getItem: () => null } as unknown as Storage;
  globalThis.innerWidth = 1000;
  globalThis.innerHeight = 800;
  globalThis.addEventListener = () => {};
  globalThis.removeEventListener = () => {};
  globals.mygo = {
    callWith(method: string, args: unknown[]) { return this.call(method, ...args); },
    on: () => () => {},
    call(method: string) {
      if (method !== "Desk.SavedPrompts") throw new Error(`unexpected ${method}`);
      const { promise, resolve } = Promise.withResolvers<SavedPrompt[]>();
      resolveRead = resolve;
      readStarted.resolve();
      return promise;
    },
  };
  readStarted = Promise.withResolvers<void>();
  const parent = doc.createElement("div");
  doc.body.append(parent);
  const menu = new SavedPromptsMenu(() => {}, error => { throw error; });
  menu.mount(parent as unknown as HTMLElement);
  menu.button.click();
  await readStarted.promise;
  return { menu, parent, doc };
}

const saved = [{ id: "prompt-1", nickname: "Greeting", text: "hello" }];

// A read begun on Gram must not float a menu above Settings after Gram hides.
test("Saved prompts read cannot open above a hidden composer", async () => {
  const { menu, parent, doc } = await pendingMenu();
  parent.hidden = true;
  resolveRead(saved);
  // Let the promise returned by savedPrompts propagate through the load callback.
  for (let i = 0; i < 8; i++) await Promise.resolve();
  expect(doc.body.all().filter(node => node.className === "ui-menu")).toHaveLength(0);
  menu.dispose();
});

test("Saved prompts read cannot reopen after its composer is disposed", async () => {
  const { menu, doc } = await pendingMenu();
  menu.dispose();
  resolveRead(saved);
  for (let i = 0; i < 8; i++) await Promise.resolve();
  expect(doc.body.all().filter(node => node.className === "ui-menu")).toHaveLength(0);
});

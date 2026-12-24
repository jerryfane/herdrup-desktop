import { afterEach, expect, test } from "bun:test";
import { searchField } from "../src/searchField";
import { FakeDocument } from "./fakeDom";

const G = globalThis as Record<string, unknown>;
const saved = { document: G.document, mygo: G.mygo, devicePixelRatio: G.devicePixelRatio };
afterEach(() => { G.document = saved.document; G.mygo = saved.mygo; G.devicePixelRatio = saved.devicePixelRatio; });

function keyEvent(key: string): Event {
  return Object.assign(new Event("keydown", { cancelable: true, bubbles: true }), { key, isComposing: false });
}

test("searchField clears on first Escape and invokes onDismiss on Escape when already empty", async () => {
  const doc = new FakeDocument();
  const origCreate = doc.createElement.bind(doc);
  doc.createElement = (tag: string) => {
    const el = origCreate(tag);
    Object.assign(el, { cloneNode: () => origCreate(tag) });
    return el;
  };
  G.document = doc;
  G.devicePixelRatio = 1;
  G.mygo = {
    callWith(method: string, args: unknown[]) { return this.call(method, ...args); },
    call: () => Promise.resolve({ width: 15, height: 15, dataURL: "data:image/png;base64," }),
    on: () => () => {},
    once: () => () => {},
  };
  const field = doc.createElement("label");
  const input = doc.createElement("input");
  let blurred = false;
  Object.assign(input, { blur() { blurred = true; } });
  field.append(input);
  doc.body.append(field);

  let changes = 0;
  let dismisses = 0;
  searchField(
    field as unknown as HTMLElement,
    input as unknown as HTMLInputElement,
    "Search agents",
    () => { changes++; },
    () => { dismisses++; },
  );

  // Non-empty query: first Escape clears and triggers changed(), does NOT dismiss.
  input.value = "agy";
  input.dispatchEvent(keyEvent("Escape"));
  expect(input.value).toBe("");
  expect(changes).toBe(1);
  expect(dismisses).toBe(0);
  expect(blurred).toBe(false);

  // Empty query: next Escape blurs and triggers onDismiss() to collapse the floating pill.
  input.dispatchEvent(keyEvent("Escape"));
  expect(blurred).toBe(true);
  expect(dismisses).toBe(1);
  expect(changes).toBe(1);

  // Flush symbolNow microtask before afterEach restores globals.
  await Promise.resolve();
});

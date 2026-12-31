// The touch-hold menu (src/longPress.ts, herdrup #675 review): a hold drops the native long-press
// menu and the next click only when a menu took the synthetic contextmenu.
import { expect, jest, test } from "bun:test";
import { enableLongPress } from "../src/longPress";

class FakeMouseEvent extends Event {
 clientX: number; clientY: number; button: number;
 constructor(type: string, init: MouseEventInit = {}) { super(type, init); this.clientX = init.clientX ?? 0; this.clientY = init.clientY ?? 0; this.button = init.button ?? 0; }
}
(globalThis as { MouseEvent?: unknown }).MouseEvent ??= FakeMouseEvent;
(globalThis as { window?: unknown }).window ??= globalThis;

type Fake = { type: string; isTrusted?: boolean; defaultPrevented?: boolean; [k: string]: unknown };
function touchPage(handles: boolean) {
 // A document stand-in: its capture listeners, called with the events the system would send.
 const listeners = new Map<string, ((e: Fake) => void)[]>();
 const root = { addEventListener: (type: string, f: (e: Fake) => void) => listeners.set(type, [...listeners.get(type) ?? [], f]) };
 const send = (e: Fake) => {
  Object.assign(e, { preventDefault() { e.defaultPrevented = true; }, stopPropagation() { e.stopped = true; } });
  for (const f of listeners.get(e.type) ?? []) f(e);
  return e;
 };
 const target = Object.assign(new EventTarget(), { isConnected: true });
 if (handles) target.addEventListener("contextmenu", e => e.preventDefault());
 enableLongPress(root as unknown as Document);
 const pointer = (type: string, timeStamp = 0) => send({ type, pointerType: "touch", isPrimary: true, clientX: 5, clientY: 5, target, timeStamp });
 return { send, pointer, target };
}

function hold(handles: boolean) {
 const { send, pointer } = touchPage(handles);
 jest.useFakeTimers();
 try { pointer("pointerdown"); jest.advanceTimersByTime(600); } finally { jest.useRealTimers(); }
 pointer("pointerup");
 // What the system sends after the hold: its own (trusted) contextmenu, then the click.
 const native = send({ type: "contextmenu", isTrusted: true });
 const click = send({ type: "click", isTrusted: true });
 return { nativeMenuDropped: !!native.defaultPrevented, clickDropped: !!click.defaultPrevented };
}

test("a hold a menu takes drops the native menu and the click that ends it", () => {
 expect(hold(true)).toEqual({ nativeMenuDropped: true, clickDropped: true });
});

test("on a busy page the finger's own time decides: a short tap clicks, a hold opens the menu", async () => {
 for (const held of [60, 550]) {
  const { send, pointer, target } = touchPage(true);
  let menus = 0;
  target.addEventListener("contextmenu", () => { menus++; });
  pointer("pointerdown", 0);
  const end = performance.now() + 600;
  while (performance.now() < end);
  // Chrome hands over the finger's end some milliseconds after the overdue timers.
  await new Promise(done => setTimeout(done, 10));
  pointer("pointerup", held);
  await new Promise(done => setTimeout(done, 100));
  expect(menus).toBe(held < 500 ? 0 : 1);
  expect(!!send({ type: "click", isTrusted: true }).defaultPrevented).toBe(held >= 500);
 }
});

test("the system's own long press never opens the menu twice, before or after our timer", async () => {
 for (const handles of [true, false]) for (const busy of [600, 0]) {
  const { send, pointer, target } = touchPage(handles);
  let menus = 0;
  target.addEventListener("contextmenu", () => { menus++; });
  pointer("pointerdown", 0);
  const end = performance.now() + busy;
  while (performance.now() < end);
  await new Promise(done => setTimeout(done, busy ? 10 : 520));
  const native = send({ type: "contextmenu", isTrusted: true });
  await new Promise(done => setTimeout(done, 100));
  // Ours went to the target once; the system's own goes on only where nothing took ours.
  expect([menus, !!native.stopped, !!native.defaultPrevented]).toEqual([1, handles, handles]);
  pointer("pointerup", 700);
  expect(menus).toBe(1);
  // A key that asks for the menu afterwards is let through.
  send({ type: "keydown", isTrusted: true });
  expect(!!send({ type: "contextmenu", isTrusted: true }).stopped).toBe(false);
 }
});

test("a hold nothing takes (a text field) keeps the native menu and the next click", () => {
 expect(hold(false)).toEqual({ nativeMenuDropped: false, clickDropped: false });
});

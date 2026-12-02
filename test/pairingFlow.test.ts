// The pairing wizard (src/pairing.ts showPairing) and the guest invite scan (src/guestAccept.ts
// showGuestScan) end to end on test/fakeDom.ts's document, with Desk's calls stubbed and a
// stand-in scanner: dismissal, opened links, Go's errors, and Back.
import { afterEach, expect, test } from "bun:test";
import { FakeDocument, type FakeElement } from "./fakeDom";
import { Desk } from "../src/mygo";
import { showPairing } from "../src/pairing";
import { showGuestScan } from "../src/guestAccept";

const G = globalThis as { document?: unknown };
const savedDoc = G.document;
const savedDesk = { ...Desk };
afterEach(() => { G.document = savedDoc; Object.assign(Desk, savedDesk); });
const D = Desk as unknown as Record<string, unknown>;
// The wizard's awaits are Desk's stubbed promises: a few microtask turns settle them.
const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
const PREVIEW = { host: "devbox", user: "dev", fingerprint: "SHA256:9fR2kL8mN4pQ7vT1wX6yZ3bC5dF0hJ2sA" };
const MACHINE = { id: "m1", label: "devbox" };

function setup() {
  const doc = new FakeDocument(); G.document = doc;
  const cam = { starts: 0, found: (_: string) => {} };
  const scan = (_v: HTMLVideoElement, found: (text: string) => void) => { cam.starts++; cam.found = found; return () => {}; };
  const dialogs = () => doc.body.querySelectorAll("dialog") as FakeElement[];
  const dialog = () => dialogs().at(-1)!;
  const button = (text: string) => dialog().querySelectorAll("button").find(b => b.text() === text)!;
  const field = () => dialog().querySelectorAll("textarea")[0]!;
  const paste = (text: string) => { button("Paste").click(); field().value = text; field().dispatchEvent(new Event("input")); button("Continue").click(); };
  return { doc, cam, scan, dialogs, dialog, button, field, paste };
}
const pairing = (t: { scan: unknown }, offer?: { id: string; preview: typeof PREVIEW }) =>
  showPairing(async () => {}, async () => {}, () => {}, offer, t.scan as never);

test("a guest scan dismissed before its close event never opens the invitation review", () => {
  const t = setup();
  let inspected = 0;
  D.inspectGuestInvitation = async () => { inspected++; throw new Error("x"); };
  showGuestScan(async () => {}, () => {}, t.scan as never);
  const scanDialog = t.dialog();
  expect(t.cam.starts).toBe(1);
  // Close / Escape: open drops at once; the browser fires "close" in a later task.
  scanDialog.open = false;
  t.cam.found("https://herdrup.app/i/abc");
  expect(t.dialogs().filter(d => d.className.includes("guest-accept"))).toEqual([]);
  expect(inspected).toBe(0);
});

test("a scanned code from a newer herdr keeps Go's update instruction", async () => {
  const t = setup();
  const update = "This pairing code was made by another version of herdr. Update the app, then scan it again.";
  D.inspectPairingCode = async () => { throw new Error(update); };
  pairing(t);
  t.cam.found("herdrup://pair#v4");
  await flush();
  expect(t.dialog().querySelector(".pairing-note")!.text()).toBe(update);
});

test("the pasted code is locked while Go reads it, so a late answer can't undo a correction", async () => {
  const t = setup();
  const { promise, resolve } = Promise.withResolvers<typeof PREVIEW>();
  D.inspectPairingCode = () => promise;
  pairing(t);
  t.paste("herdrup://pair#first");
  expect(t.field().readOnly).toBe(true);
  resolve(PREVIEW); await flush();
});

test("Back from the check returns to Paste with the code, without the camera", async () => {
  const t = setup();
  D.inspectPairingCode = async () => PREVIEW;
  pairing(t);
  t.paste("herdrup://pair#good");
  await flush();
  expect(t.dialog().text()).toContain("Check the computer");
  const starts = t.cam.starts;
  t.button("Back").click();
  expect(t.cam.starts).toBe(starts);
  expect(t.field().value).toBe("herdrup://pair#good");
  expect(t.field().readOnly).toBe(false);
});

test("a failed Connect on an opened link isn't offered again: Go spent it", async () => {
  const t = setup();
  let calls = 0;
  D.pairOpenedLink = async () => { calls++; throw new Error("The computer refused the code."); };
  D.discardPairingLink = async () => {};
  pairing(t, { id: "offer-1", preview: PREVIEW });
  t.button("Connect").click();
  await flush();
  expect(calls).toBe(1);
  expect(t.button("Connect").disabled).toBe(true);
  expect(t.dialog().querySelector(".form-field-error")!.text()).toContain("open it again");
  t.button("Connect").click();
  await flush();
  expect(calls).toBe(1);
});

test("leaving an opened link's check for another code discards the link", async () => {
  const t = setup();
  const discarded: string[] = [];
  D.discardPairingLink = async (id: string) => { discarded.push(id); };
  D.inspectPairingCode = async () => PREVIEW;
  D.pairMachine = async () => MACHINE;
  pairing(t, { id: "offer-1", preview: PREVIEW });
  t.button("Back").click();
  expect(discarded).toEqual(["offer-1"]);
  t.paste("herdrup://pair#other");
  await flush();
  t.button("Connect").click();
  await flush();
  t.button("Done").click();
  expect(discarded).toEqual(["offer-1"]);
});

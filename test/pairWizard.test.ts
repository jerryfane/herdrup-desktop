// The pairing wizard's shared step (src/pairWizard.ts): Step N of 3, the host key in groups of
// four, and the Scan | Paste switch, whose camera failure switches to Paste with the reason. Drawn
// on test/fakeDom.ts's document with a stand-in scanner (Bun has no DOM or camera).
import { afterEach, expect, test } from "bun:test";
import { FakeDocument, type FakeElement } from "./fakeDom";
import { cameraNote, codeFinder, fingerprintGroups, pairStepper, type CodeSource } from "../src/pairWizard";

const G = globalThis as { document?: unknown };
const saved = G.document;
afterEach(() => { G.document = saved; });
const asFake = (node: unknown) => node as FakeElement;

/** A camera that reports through the callbacks the test keeps. */
function fakeCamera() {
  const cam = { starts: 0, stops: 0, found: (_: string) => {}, failed: (_: string) => {} };
  const scan = (_video: HTMLVideoElement, found: (text: string) => void, failed: (message: string) => void) => { cam.starts++; cam.found = found; cam.failed = failed; return () => { cam.stops++; }; };
  return { cam, scan };
}
function finder(kind: "pair" | "guest" = "pair") {
  const doc = new FakeDocument(); G.document = doc;
  const body = doc.createElement("div"), next = doc.createElement("button");
  doc.body.append(body, next);
  const got: [string, CodeSource][] = [], focused: FakeElement[] = [];
  const { cam, scan } = fakeCamera();
  let live = true;
  const f = codeFinder(body as unknown as HTMLElement, next as unknown as HTMLButtonElement, { kind, live: () => live, found: (text, source) => got.push([text, source]), focus: node => focused.push(asFake(node)), scan });
  return { f, body, next, got, focused, cam, close: () => { live = false; } };
}
const pressed = (body: FakeElement) => body.querySelectorAll("button").filter(b => b.getAttribute("aria-pressed") === "true").map(b => b.text());

test("the host key splits into its algorithm and groups of four", () => {
  expect(fingerprintGroups("SHA256:9fR2kL8mN4pQ7vT1wX6yZ3bC5dF0hJ2sA")).toEqual({ algo: "SHA256:", groups: ["9fR2", "kL8m", "N4pQ", "7vT1", "wX6y", "Z3bC", "5dF0", "hJ2s", "A"] });
  expect(fingerprintGroups("abcdefgh")).toEqual({ algo: "", groups: ["abcd", "efgh"] });
});

test("the stepper lights the bars up to its step and names it", () => {
  G.document = new FakeDocument();
  const p = asFake(pairStepper(2));
  expect(p.getAttribute("aria-label")).toBe("Step 2 of 3: Check the computer");
  expect(p.text()).toBe("Step 2 of 3");
  expect(p.querySelector(".pairing-stepper-bars")!.children.map(bar => "on" in bar.dataset)).toEqual([true, true, false]);
});

test("Scan starts the camera; a code it reads goes on by itself", () => {
  const t = finder();
  t.f.show("scan");
  expect(t.cam.starts).toBe(1);
  expect(pressed(t.body)).toEqual(["Scan"]);
  expect(t.body.querySelector(".pairing-camera")).not.toBeNull();
  expect(t.body.text()).toContain("Looking for a pairing code…");
  expect(t.next.disabled).toBe(true);
  t.cam.found("herdrup://pair#abc");
  expect(t.got).toEqual([["herdrup://pair#abc", "scan"]]);
});

test("a camera that can't start switches to Paste and says why", () => {
  const t = finder("guest");
  t.f.show("scan");
  t.cam.failed("No camera was found. Connect a camera and try again.");
  expect(t.f.source).toBe("paste");
  expect(pressed(t.body)).toEqual(["Paste"]);
  const note = t.body.querySelector(".form-field-error")!;
  expect(note.text()).toBe(cameraNote("No camera was found. Connect a camera and try again."));
  expect(note.getAttribute("role")).toBe("alert");
  expect(t.body.text()).toContain("Invite link");
  expect(t.focused.at(-1)!.tagName).toBe("textarea");
  // Scan tries the camera again, and the note goes.
  t.body.querySelectorAll("button").find(b => b.text() === "Scan")!.click();
  expect(t.cam.starts).toBe(2);
  expect(t.body.querySelector(".form-field-error")).toBeNull();
});

test("Paste enables Continue once there is text and hands it on trimmed", () => {
  const t = finder();
  t.f.show("scan");
  t.body.querySelectorAll("button").find(b => b.text() === "Paste")!.click();
  expect(t.cam.stops).toBe(1);
  expect(t.body.querySelector(".form-field-error")).toBeNull();
  const field = t.body.querySelectorAll("textarea")[0]!;
  expect(t.next.disabled).toBe(true);
  field.value = "  herdrup://pair#xyz \n"; field.dispatchEvent(new Event("input"));
  expect(t.next.disabled).toBe(false);
  t.next.click();
  expect(t.got).toEqual([["herdrup://pair#xyz", "paste"]]);
});

test("a refused code comes back in the field, under its reason, ready for Continue", () => {
  const t = finder();
  t.f.show("paste", "This pairing code has expired.", "herdrup://pair#old");
  expect(t.body.querySelector(".form-field-error")!.text()).toBe("This pairing code has expired.");
  expect(t.body.querySelectorAll("textarea")[0]!.value).toBe("herdrup://pair#old");
  expect(t.next.disabled).toBe(false);
});

test("after the dialog closed the camera's answers change nothing", () => {
  const t = finder();
  t.f.show("scan");
  t.close();
  t.cam.failed("The camera disconnected. Check it and try again.");
  t.cam.found("late");
  expect(t.got).toEqual([]);
  expect(t.f.source).toBe("scan");
});

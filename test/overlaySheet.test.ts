// The edge sheet's scrolling body (overlay.ts sheetShell): a readable body takes keyboard focus, so
// the modal's Tab trap (FOCUSABLE: tabindex 0) reaches it and PageDown scrolls it; others stay out.
import { afterEach, expect, test } from "bun:test";
import { sheetShell } from "../src/overlay";
import { FakeDocument, FakeElement } from "./fakeDom";

const G = globalThis as Record<string, unknown>;
const saved: Record<string, unknown> = {};
afterEach(() => { for (const [k, v] of Object.entries(saved)) G[k] = v; for (const k of Object.keys(saved)) delete saved[k]; });
const install = () => {
  for (const [k, v] of Object.entries({ document: new FakeDocument(), HTMLElement: FakeElement })) { saved[k] = G[k]; G[k] = v; }
};

test("a readable sheet's scrolling body is a named, keyboard-focusable region", () => {
  install();
  const { body } = sheetShell({ title: "Select Text", wide: true, readable: "Message text" });
  expect(body.tabIndex).toBe(0);
  expect(body.getAttribute("role")).toBe("region");
  expect(body.getAttribute("aria-label")).toBe("Message text");
});

test("a sheet's body is not a tab stop unless it is readable", () => {
  install();
  const { body } = sheetShell({ title: "Other" });
  expect(body.tabIndex).not.toBe(0);
  expect(body.getAttribute("role")).toBeNull();
});

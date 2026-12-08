// A modal gives the focus back to what opened it, or, when that can no longer take it (inert under
// another layer, as the phone topics list makes the composer), to the fallback its owner names
// (overlay.ts openModal; herdrup-desktop #969: the focus was left on the body).
import { afterEach, expect, test } from "bun:test";
import { sheetShell } from "../src/overlay";
import { FakeDocument, FakeElement } from "./fakeDom";

const G = globalThis as Record<string, unknown>;
const saved: Record<string, unknown> = {};
afterEach(() => { for (const [k, v] of Object.entries(saved)) G[k] = v; for (const k of Object.keys(saved)) delete saved[k]; });
const install = () => {
  const doc = new FakeDocument();
  for (const [k, v] of Object.entries({ document: doc, HTMLElement: FakeElement })) { saved[k] = G[k]; G[k] = v; }
  return doc;
};
const html = (node: FakeElement) => node as unknown as HTMLElement;

/** The composer holding the sheet's trigger, and the toolbar's Topics toggle beside it. */
function page(doc: FakeDocument) {
  const composer = doc.createElement("div"), trigger = doc.createElement("button"), topics = doc.createElement("button");
  composer.append(trigger);
  doc.body.append(composer, topics);
  return { composer, trigger, topics };
}

test("a closed sheet gives the focus to its fallback when its trigger went inert", () => {
  const doc = install();
  const { composer, trigger, topics } = page(doc);
  const shell = sheetShell({ title: "Save prompt" });
  shell.show({ trigger: html(trigger), fallback: () => html(topics) });
  composer.inert = true;
  shell.dialog.close();
  expect(doc.activeElement).toBe(topics);
});

test("a closed sheet gives the focus back to its trigger while it can take it", () => {
  const doc = install();
  const { trigger, topics } = page(doc);
  const shell = sheetShell({ title: "Save prompt" });
  shell.show({ trigger: html(trigger), fallback: () => html(topics) });
  shell.dialog.close();
  expect(doc.activeElement).toBe(trigger);
});

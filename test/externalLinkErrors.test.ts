// A link that cannot be opened says why where it was clicked.
import { afterEach, beforeEach, expect, test } from "bun:test";
import DOMPurify from "dompurify";
import { FakeDocument, FakeElement } from "./fakeDom";
import { Desk, events } from "../src/mygo";
import { showAccountShareNotice } from "../src/notices";
import { initStarAsk } from "../src/starAsk";

// Its own copy: other test files replace this module for the whole run.
const { renderGramMarkdown } = await import("../src/gramMarkdown?own" as string) as typeof import("../src/gramMarkdown");
const { inlineMarkdown } = await import("../src/chatMarkdown?own" as string) as typeof import("../src/chatMarkdown");

const G = globalThis as Record<string, unknown>;
const purify = DOMPurify as unknown as { sanitize: unknown };
const saved = {
  document: G.document, HTMLElement: G.HTMLElement, ResizeObserver: G.ResizeObserver, IntersectionObserver: G.IntersectionObserver, getComputedStyle: G.getComputedStyle, localStorage: G.localStorage,
  openExternalURL: Desk.openExternalURL, progressOn: events.chatFileProgress.on, sanitize: purify.sanitize,
};
const REASON = "no browser found";
let doc: FakeDocument;
let opened: string[];

beforeEach(() => {
  doc = new FakeDocument();
  opened = [];
  G.document = doc;
  G.HTMLElement = FakeElement;
  G.ResizeObserver = class { observe() {} disconnect() {} };
  G.IntersectionObserver = class { observe() {} disconnect() {} };
  G.getComputedStyle = () => ({ getPropertyValue: () => "" });
  G.localStorage = { getItem: () => null, setItem() {} };
  Desk.openExternalURL = async url => { opened.push(url); throw new Error(REASON); };
  events.chatFileProgress.on = () => () => {};
  purify.sanitize = (html: string) => html;
});

afterEach(() => {
  // A toast left up would time out under the next file's document.
  for (const n of doc.body.all()) if (n.getAttribute("aria-label") === "Dismiss") n.click();
  Object.assign(G, { document: saved.document, HTMLElement: saved.HTMLElement, ResizeObserver: saved.ResizeObserver, IntersectionObserver: saved.IntersectionObserver, getComputedStyle: saved.getComputedStyle, localStorage: saved.localStorage });
  Desk.openExternalURL = saved.openExternalURL;
  events.chatFileProgress.on = saved.progressOn;
  purify.sanitize = saved.sanitize;
});

const symbol = async () => doc.createElement("span") as unknown as HTMLElement;
const press = (root: FakeElement, label: string) => {
  const target = root.all().find(n => n.tagName === "button" && n.text() === label)!;
  target.dispatchEvent(new Event("click"));
};
const alerts = () => doc.body.all().filter(n => n.getAttribute("role") === "alert" && n.shown()).map(n => n.text());

test("the star ask and the account notice say why their page did not open", async () => {
  const sidebar = doc.createElement("aside");
  doc.body.append(sidebar);

  initStarAsk(sidebar as unknown as HTMLElement, symbol, () => {});
  press(sidebar, "Star");
  await Bun.sleep(0);
  expect(alerts()).toEqual([REASON]);

  press(showAccountShareNotice("Ada") as unknown as FakeElement, "Download HerdrUp");
  await Bun.sleep(0);
  expect(alerts()).toEqual([REASON, REASON]);
  expect(opened).toHaveLength(2);
});

test("a link in a chat reply says why it did not open", async () => {
  const body = inlineMarkdown("") as unknown as FakeElement;
  const link = doc.createElement("a");
  link.setAttribute("href", "MyApp.app");
  body.append(link);
  link.dispatchEvent(new Event("click", { bubbles: true, cancelable: true }));
  await Bun.sleep(0);
  expect(opened).toEqual(["MyApp.app"]);
  expect(alerts()).toEqual([REASON]);
});

test("a Gram message hands on why its link did not open", async () => {
  const errors: unknown[] = [];
  const body = renderGramMarkdown({ kind: "markdown", html: "", rich: true, hasTable: false, codes: [] }, error => errors.push(error)) as unknown as FakeElement;
  const link = doc.createElement("a");
  link.setAttribute("href", "https://example.com/");
  body.append(link);
  link.dispatchEvent(new Event("click", { bubbles: true, cancelable: true }));
  await Bun.sleep(0);
  expect(errors).toEqual([new Error(REASON)]);
});

test("a file preview shows why its link did not open until a link is clicked again", async () => {
  const { ChatTools } = await import("../src/chatTools");
  const root = doc.createElement("div");
  (root.style as unknown as { removeProperty(): void }).removeProperty = () => {};
  const tools = new ChatTools({
    changed() {},
    read: async () => ({ name: "notes.md", mime: "text/markdown", dataBase64: btoa("notes"), size: 5 }),
    jump() {}, latest() {}, reuse() {}, earlier: async () => false,
    terminalView: { element: doc.createElement("div") } as never,
  }, { token: "t1" } as never, root as unknown as HTMLElement);
  doc.body.append(tools.element as unknown as FakeElement);
  await tools.read("/work/notes.md");
  const link = doc.createElement("a");
  link.setAttribute("href", "https://example.com/");
  doc.body.querySelector(".chat-markdown")!.append(link);
  const click = async () => { link.dispatchEvent(new Event("click", { bubbles: true, cancelable: true })); await Bun.sleep(0); };

  await click();
  expect(alerts()).toEqual([REASON]);
  doc.body.all().find(n => n.getAttribute("aria-label") === "Dismiss notice" && n.parentElement?.shown())!.click();
  expect(alerts()).toEqual([]);

  // The first link's refusal arrives after the second link opened.
  const first = Promise.withResolvers<void>();
  Desk.openExternalURL = () => first.promise;
  await click();
  Desk.openExternalURL = async () => {};
  await click();
  first.reject(new Error(REASON));
  await Bun.sleep(0);
  expect(alerts()).toEqual([]);
  tools.dispose();
});

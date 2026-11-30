import { afterEach, expect, test } from "bun:test";
import { commitTopBar } from "../src/bars";
import { FakeDocument, FakeElement } from "./fakeDom";

const G = globalThis as { document?: unknown; ResizeObserver?: unknown };
const saved = { document: G.document, ResizeObserver: G.ResizeObserver };
afterEach(() => { G.document = saved.document; G.ResizeObserver = saved.ResizeObserver; });

function topBarDom() {
 G.ResizeObserver = class {
  observe() {}
 };
 const doc = Object.assign(new FakeDocument(), {
  createElementNS(_ns: string, tag: string) { return new FakeElement(tag, doc); },
 });
 G.document = doc;
 const row = doc.createElement("div"); row.className = "bar-row";
 const leading = doc.createElement("div"); leading.id = "bar-leading"; leading.className = "capsule";
 const title = doc.createElement("div"); title.id = "bar-title"; title.className = "bar-title";
 const actions = doc.createElement("div"); actions.id = "bar-actions"; actions.className = "capsule";
 // Needed when verifying against older code that measured rects in placeTitle():
 for (const el of [row, leading, title, actions]) {
  Object.assign(el, { getBoundingClientRect: () => ({ width: el === row ? 288 : el === actions ? 164 : 44, height: 44 }) });
 }
 // FakeElement stores parent in `parent`; expose `parentElement` for compatibility.
 Object.defineProperty(title, "parentElement", { get: () => title.parent });
 row.append(leading, title, actions);
 doc.body.append(row);
 return { doc, row, leading, title, actions };
}

test("commitTopBar wraps text title nodes in .bar-title-text without inline left positioning", () => {
 const { doc, leading, title, actions } = topBarDom();
 const back = doc.createElement("div"); back.className = "slot";
 const acts = [0, 1, 2, 3].map(() => { const s = doc.createElement("div"); s.className = "slot"; return s; });

 commitTopBar(true, back as unknown as HTMLElement, [doc.createTextNode("Agents") as unknown as Node], acts as unknown as HTMLElement[]);

 expect(leading.hidden).toBe(false);
 expect(actions.hidden).toBe(false);
 expect(title.children.length).toBe(1);
 expect(title.children[0]!.className).toBe("bar-title-text");
 expect(title.text()).toBe("Agents");
 expect(title.style.left).toBeUndefined();
});

test("commitTopBar keeps Gram's count badge beside the wrapped title text and hides leading on Settings", () => {
 const { doc, leading, title, actions } = topBarDom();
 const back = doc.createElement("div"); back.className = "slot";
 const count = doc.createElement("span"); count.className = "gcount"; count.textContent = "6";
 const act = doc.createElement("div"); act.className = "slot";

 commitTopBar(true, back as unknown as HTMLElement, [doc.createTextNode("Gram") as unknown as Node, count as unknown as Node], [act as unknown as HTMLElement]);
 expect(title.children.map(c => c.className)).toEqual(["bar-title-text", "gcount"]);
 expect(title.children[0]!.text()).toBe("Gram");
 expect(title.children[1]!.text()).toBe("6");

 commitTopBar(false, back as unknown as HTMLElement, [doc.createTextNode("Settings") as unknown as Node], [act as unknown as HTMLElement]);
 expect(leading.hidden).toBe(true);
 expect(actions.hidden).toBe(false);
 expect(title.children.length).toBe(1);
 expect(title.children[0]!.className).toBe("bar-title-text");
 expect(title.text()).toBe("Settings");
 expect(title.style.left).toBeUndefined();
});

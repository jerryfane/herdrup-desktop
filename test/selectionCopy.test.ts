import { afterAll, beforeAll, beforeEach, expect, mock, test } from "bun:test";
import { FakeElement } from "./fakeDom";
import { createTerminalPageFixture } from "./terminalPageFixture";
import { selectedTextIn } from "../src/selectionCopy";
import * as chatMarkdown from "../src/chatMarkdown";
import type { AgentTarget } from "../src/mygo";

mock.module("../src/chatMarkdown", () => ({
 ...chatMarkdown,
 markdown: (text: string) => {
  const body = document.createElement("div");
  body.className = "chat-markdown";
  body.textContent = text;
  return body;
 },
 readableMarkdown: (text: string) => {
  const body = document.createElement("div");
  body.className = "chat-readable-text";
  body.textContent = text.replace(/\*\*/g, "");
  return body;
 },
}));

// ---- Helper unit tests ----

function makeMockSelection(opts: {
 text: string;
 isCollapsed?: boolean;
 ranges?: Partial<Range>[];
}): Selection {
 const ranges = opts.ranges ?? [];
 return {
  isCollapsed: opts.isCollapsed ?? false,
  rangeCount: ranges.length,
  toString: () => opts.text,
  getRangeAt: (i: number) => ranges[i] as Range,
 } as unknown as Selection;
}

test("selectedTextIn returns null for empty, collapsed, or missing selection", () => {
 const doc = new (class {
  defaultView = { getSelection: () => null };
 })() as unknown as Document;
 const el = { ownerDocument: doc, contains: () => false, parentNode: null } as unknown as Node;

 expect(selectedTextIn(el, null)).toBeNull();
 expect(selectedTextIn(el, makeMockSelection({ text: "hello", isCollapsed: true, ranges: [{ startContainer: el, endContainer: el }] }))).toBeNull();
 expect(selectedTextIn(el, makeMockSelection({ text: "", ranges: [{ startContainer: el, endContainer: el }] }))).toBeNull();
 expect(selectedTextIn(el, makeMockSelection({ text: "hello", ranges: [] }))).toBeNull();
});

test("selectedTextIn handles inside, partial, multi-message, outside, and boundary-only ranges", () => {
 // Build a minimal node tree with a Range implementation supporting compareBoundaryPoints & clipping.
 type Pos = { node: FakeNode; offset: number };
 class FakeNode {
  children: FakeNode[] = [];
  parentNode: FakeNode | null = null;
  constructor(readonly text: string, readonly ownerDocument: FakeDoc) {}
  append(...kids: FakeNode[]) {
   for (const k of kids) {
    k.parentNode = this;
    this.children.push(k);
   }
  }
  contains(target: FakeNode | null): boolean {
   for (let cur = target; cur; cur = cur.parentNode) if (cur === this) return true;
   return false;
  }
 }

 // Flatten text leaves in document order to give exact boundary comparisons and range.toString().
 class FakeDoc {
  root = new FakeNode("", this);
  private leaves(): { node: FakeNode; start: number; end: number }[] {
   const out: { node: FakeNode; start: number; end: number }[] = [];
   let cursor = 0;
   const walk = (n: FakeNode) => {
    if (n.children.length === 0) {
     out.push({ node: n, start: cursor, end: cursor + n.text.length });
     cursor += n.text.length;
    } else {
     for (const c of n.children) walk(c);
    }
   };
   walk(this.root);
   return out;
  }
  absOffset(pos: Pos): number {
   const leaves = this.leaves();
   const leaf = leaves.find(l => l.node === pos.node);
   if (leaf) return leaf.start + Math.min(pos.offset, pos.node.text.length);
   // Container node: offset is child index.
   const targetChild = pos.node.children[pos.offset];
   if (targetChild) {
    const firstLeaf = leaves.find(l => targetChild.contains(l.node));
    if (firstLeaf) return firstLeaf.start;
   }
   const inside = leaves.filter(l => pos.node.contains(l.node));
   if (inside.length > 0) return pos.offset === 0 ? inside[0]!.start : inside[inside.length - 1]!.end;
   return 0;
  }
  slice(start: Pos, end: Pos): string {
   const a = this.absOffset(start);
   const b = this.absOffset(end);
   if (b <= a) return "";
   const full = this.leaves().map(l => l.node.text).join("");
   return full.slice(a, b);
  }
  createRange() {
   return new FakeRange(this);
  }
 }

 class FakeRange {
  startContainer: FakeNode;
  startOffset = 0;
  endContainer: FakeNode;
  endOffset = 0;
  constructor(private readonly doc: FakeDoc) {
   this.startContainer = doc.root;
   this.endContainer = doc.root;
  }
  setStart(node: FakeNode, offset: number) { this.startContainer = node; this.startOffset = offset; }
  setEnd(node: FakeNode, offset: number) { this.endContainer = node; this.endOffset = offset; }
  selectNodeContents(node: FakeNode) {
   this.startContainer = node; this.startOffset = 0;
   this.endContainer = node; this.endOffset = node.children.length;
  }
  cloneRange() {
   const copy = new FakeRange(this.doc);
   copy.setStart(this.startContainer, this.startOffset);
   copy.setEnd(this.endContainer, this.endOffset);
   return copy;
  }
  compareBoundaryPoints(how: number, other: FakeRange): number {
   const a = this.doc.absOffset(how === 0 || how === 3 ? { node: this.startContainer, offset: this.startOffset } : { node: this.endContainer, offset: this.endOffset });
   const b = this.doc.absOffset(how === 0 || how === 1 ? { node: other.startContainer, offset: other.startOffset } : { node: other.endContainer, offset: other.endOffset });
   return a < b ? -1 : a > b ? 1 : 0;
  }
  toString() {
   return this.doc.slice({ node: this.startContainer, offset: this.startOffset }, { node: this.endContainer, offset: this.endOffset });
  }
 }

 const doc = new FakeDoc();
 const msg1 = new FakeNode("", doc);
 const t1 = new FakeNode("First reply text.", doc);
 msg1.append(t1);
 const msg2 = new FakeNode("", doc);
 const t2 = new FakeNode("Second reply text.", doc);
 msg2.append(t2);
 const msg3 = new FakeNode("", doc);
 const t3 = new FakeNode("Third reply text.", doc);
 msg3.append(t3);
 doc.root.append(msg1, msg2, msg3);

 // 1. Selection wholly inside msg1.
 const rInside = doc.createRange();
 rInside.setStart(t1, 6);
 rInside.setEnd(t1, 11);
 const selInside = makeMockSelection({ text: rInside.toString(), ranges: [rInside as unknown as Partial<Range>] });
 expect(selectedTextIn(msg1 as unknown as Node, selInside)).toBe("reply");
 expect(selectedTextIn(msg2 as unknown as Node, selInside)).toBeNull();

 // 2. Selection spanning msg1 -> msg2 -> msg3.
 const rSpan = doc.createRange();
 rSpan.setStart(t1, 6);
 rSpan.setEnd(t3, 5);
 const selSpan = makeMockSelection({ text: "reply text.\nSecond reply text.\nThird", ranges: [rSpan as unknown as Partial<Range>] });
 expect(selectedTextIn(msg1 as unknown as Node, selSpan)).toBe("reply text.\nSecond reply text.\nThird");
 expect(selectedTextIn(msg2 as unknown as Node, selSpan)).toBe("reply text.\nSecond reply text.\nThird");
 expect(selectedTextIn(msg3 as unknown as Node, selSpan)).toBe("reply text.\nSecond reply text.\nThird");

 // 3. Boundary-only touch (e.g. triple-click on msg1 placing end at offset 0 of msg2).
 const rBoundary = doc.createRange();
 rBoundary.setStart(t1, 0);
 rBoundary.setEnd(t2, 0);
 const selBoundary = makeMockSelection({ text: "First reply text.", ranges: [rBoundary as unknown as Partial<Range>] });
 expect(selectedTextIn(msg1 as unknown as Node, selBoundary)).toBe("First reply text.");
 expect(selectedTextIn(msg2 as unknown as Node, selBoundary)).toBeNull();
});

// ---- Real interaction.ts chat message menu tests ----

const fx = createTerminalPageFixture();
let activeSelection: Selection | null = null;
let origGetSelection: unknown;

beforeAll(async () => {
 await fx.setup();
 origGetSelection = (fx.doc.defaultView as Record<string, unknown>).getSelection;
 (fx.doc.defaultView as Record<string, unknown>).getSelection = () => activeSelection;
 (globalThis as Record<string, unknown>).getSelection = () => activeSelection;
});

afterAll(() => {
 (fx.doc.defaultView as Record<string, unknown>).getSelection = origGetSelection;
 (globalThis as Record<string, unknown>).getSelection = origGetSelection;
 fx.teardown();
});

beforeEach(() => {
 fx.reset();
 activeSelection = null;
});

async function mountChatReplies(entries: { id: string; kind: "user" | "reply"; text: string }[]) {
 const menuOpens: { id: string; offersMarkdown: boolean }[] = [];
 const copied: string[] = [];
 fx.answers = {
  "Desk.OpenAgentView": (_target: unknown, token: unknown) => ({
   token, paneID: "p1", name: "herdr-app", harness: "omp",
   heading: "herdr-app · omp", group: "idle", status: "Idle",
   guest: true, guestGram: false, plainTerminal: false, askForm: false, topicSessions: [],
  }),
  "Desk.CloseAgentView": () => undefined,
  "Desk.ChatTranscript": () => JSON.stringify({
   after: "a1", session_id: "s1",
   entries: entries.map((e, i) => ({ ...e, ts_ms: 1_700_000_000_000 + i * 1000 })),
  }),
  "Desk.ChatMenu": (id: unknown, offersMarkdown: unknown) => {
   menuOpens.push({ id: String(id), offersMarkdown: Boolean(offersMarkdown) });
   // Simulate opening the menu clearing the browser selection.
   activeSelection = null;
  },
  "Desk.GramCopyText": (text: unknown) => {
   copied.push(String(text));
  },
  "Desk.TopicsAvailable": () => false,
  "Desk.PaneMuted": () => false,
  "Desk.SavedPrompts": () => [],
  "Voice.Settings": () => ({ listenEnabled: false, listenVoice: "", listenSpeed: 1 }),
  "Desk.ComposerAttachments": () => ({ chips: [] }),
  "Desk.GuestChatAvailable": () => ({ available: true, ownerOrigin: false }),
  "Desk.State": () => ({ phase: "connected", guest: { features: { gram: false } } }),
 };
 await fx.page.selectInteraction({ machineID: "m1", session: "", paneID: "p1" } as unknown as AgentTarget);
 await fx.settle();
 return { menuOpens, copied };
}

function findReplies(): FakeElement[] {
 return fx.doc.body.all().filter(n => n.tagName === "article" && n.className.includes("chat-message"));
}

test("chat message menu Copy copies selected text remembered on open even if menu clears selection", async () => {
 const { menuOpens, copied } = await mountChatReplies([
  { id: "r1", kind: "reply", text: "Alpha **beta** gamma" },
  { id: "r2", kind: "reply", text: "Second message body" },
 ]);
 const articles = findReplies();
 expect(articles.length).toBe(2);
 const first = articles[0]!;
 const second = articles[1]!;

 // Select a slice inside the first reply.
 activeSelection = makeMockSelection({
  text: "beta",
  ranges: [{ startContainer: first as unknown as Node, endContainer: first as unknown as Node }],
 });

 first.dispatchEvent(new Event("contextmenu", { bubbles: true, cancelable: true }));
 await fx.flush();
 expect(menuOpens.length).toBe(1);
 // Selection was cleared when Desk.ChatMenu ran.
 expect(activeSelection).toBeNull();

 fx.emit("chat:menu", { id: menuOpens[0]!.id, item: "Copy" });
 await fx.flush();
 expect(copied).toEqual(["beta"]);

 // Copy as Markdown still copies the whole markdown message even with an active selection.
 activeSelection = makeMockSelection({
  text: "beta",
  ranges: [{ startContainer: first as unknown as Node, endContainer: first as unknown as Node }],
 });
 first.dispatchEvent(new Event("contextmenu", { bubbles: true, cancelable: true }));
 await fx.flush();
 fx.emit("chat:menu", { id: menuOpens[1]!.id, item: "Copy as Markdown" });
 await fx.flush();
 expect(copied[1]).toBe("Alpha **beta** gamma");

 // Selection in another message is ignored; Copy copies the whole clicked message.
 activeSelection = makeMockSelection({
  text: "beta",
  ranges: [{ startContainer: first as unknown as Node, endContainer: first as unknown as Node }],
 });
 second.dispatchEvent(new Event("contextmenu", { bubbles: true, cancelable: true }));
 await fx.flush();
 fx.emit("chat:menu", { id: menuOpens[2]!.id, item: "Copy" });
 await fx.flush();
 expect(copied[2]).toBe("Second message body");

 // Selection spanning both messages copies the spanned selection from either message.
 activeSelection = makeMockSelection({
  text: "gamma\nSecond",
  ranges: [{ startContainer: first as unknown as Node, endContainer: second as unknown as Node }],
 });
 second.dispatchEvent(new Event("contextmenu", { bubbles: true, cancelable: true }));
 await fx.flush();
 fx.emit("chat:menu", { id: menuOpens[3]!.id, item: "Copy" });
 await fx.flush();
 expect(copied[3]).toBe("gamma\nSecond");

 // Without a selection, Copy copies the whole reply as before.
 activeSelection = null;
 first.dispatchEvent(new Event("contextmenu", { bubbles: true, cancelable: true }));
 await fx.flush();
 fx.emit("chat:menu", { id: menuOpens[4]!.id, item: "Copy" });
 await fx.flush();
 expect(copied[4]).toBe("Alpha beta gamma");

 // A selection that was there at the press is copied.
 const beta = () => makeMockSelection({
  text: "beta",
  ranges: [{ startContainer: first as unknown as Node, endContainer: first as unknown as Node }],
 });
 activeSelection = beta();
 first.dispatchEvent(new Event("pointerdown", { bubbles: true, cancelable: true }));
 first.dispatchEvent(new Event("contextmenu", { bubbles: true, cancelable: true }));
 await fx.flush();
 fx.emit("chat:menu", { id: menuOpens[5]!.id, item: "Copy" });
 await fx.flush();
 expect(copied[5]).toBe("beta");

 // macOS selects the word under the pointer after the press: that is not the user's selection.
 activeSelection = null;
 first.dispatchEvent(new Event("pointerdown", { bubbles: true, cancelable: true }));
 activeSelection = beta();
 first.dispatchEvent(new Event("contextmenu", { bubbles: true, cancelable: true }));
 await fx.flush();
 fx.emit("chat:menu", { id: menuOpens[6]!.id, item: "Copy" });
 await fx.flush();
 expect(copied[6]).toBe("Alpha beta gamma");

 // Selected with a left drag, then the menu key sent to the message without its keydown.
 activeSelection = null;
 first.dispatchEvent(Object.assign(new Event("pointerdown", { bubbles: true, cancelable: true }), { pointerType: "mouse", button: 0, ctrlKey: false }));
 activeSelection = beta();
 first.dispatchEvent(new Event("contextmenu", { bubbles: true, cancelable: true }));
 await fx.flush();
 fx.emit("chat:menu", { id: menuOpens[7]!.id, item: "Copy" });
 await fx.flush();
 expect(copied[7]).toBe("beta");

 // Selected with a pen, then the menu key, which goes to whatever has the focus.
 activeSelection = null;
 first.dispatchEvent(Object.assign(new Event("pointerdown", { bubbles: true, cancelable: true }), { pointerType: "pen", button: 0, ctrlKey: false }));
 activeSelection = beta();
 fx.doc.body.dispatchEvent(Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), { key: "ContextMenu" }));
 first.dispatchEvent(new Event("contextmenu", { bubbles: true, cancelable: true }));
 await fx.flush();
 fx.emit("chat:menu", { id: menuOpens[8]!.id, item: "Copy" });
 await fx.flush();
 expect(copied[8]).toBe("beta");
});

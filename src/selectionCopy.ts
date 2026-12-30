// Captures the browser's non-empty text selection when it overlaps a message container,
// so a custom context menu's "Copy" copies the selected text instead of the whole message.

const START_TO_START = 0;
const START_TO_END = 1;
const END_TO_END = 2;
const END_TO_START = 3;

function nodeContains(root: Node, target: Node | null): boolean {
 if (!target) return false;
 if (root === target) return true;
 if (typeof root.contains === "function") return root.contains(target);
 for (let cur: Node | null = target; cur; cur = cur.parentNode) {
  if (cur === root) return true;
 }
 return false;
}

function rangeIntersects(range: Range, container: Node): boolean {
 const doc = container.ownerDocument;
 if (
  doc &&
  typeof doc.createRange === "function" &&
  typeof range.cloneRange === "function" &&
  typeof range.compareBoundaryPoints === "function"
 ) {
  try {
   const nodeRange = doc.createRange();
   nodeRange.selectNodeContents(container);
   if (range.compareBoundaryPoints(START_TO_END, nodeRange) <= 0) return false;
   if (range.compareBoundaryPoints(END_TO_START, nodeRange) >= 0) return false;
   const clipped = range.cloneRange();
   if (clipped.compareBoundaryPoints(START_TO_START, nodeRange) < 0) {
    clipped.setStart(nodeRange.startContainer, nodeRange.startOffset);
   }
   if (clipped.compareBoundaryPoints(END_TO_END, nodeRange) > 0) {
    clipped.setEnd(nodeRange.endContainer, nodeRange.endOffset);
   }
   return clipped.toString().length > 0;
  } catch {
   return false;
  }
 }
 if (typeof range.intersectsNode === "function") {
  try {
   return range.intersectsNode(container);
  } catch {
   return false;
  }
 }
 return nodeContains(container, range.startContainer) || nodeContains(container, range.endContainer);
}

/** Returns the browser's selected text if a non-empty selection lies wholly or partly
 *  inside `container` (including a selection spanning multiple messages), or `null` when
 *  nothing in `container` is selected. Call when the menu opens so opening the menu
 *  cannot clear the selection first. */
export function selectedTextIn(container: Node, selection?: Selection | null): string | null {
 const sel =
  selection !== undefined
   ? selection
   : (container.ownerDocument?.defaultView?.getSelection?.() ??
     (typeof globalThis.getSelection === "function" ? globalThis.getSelection() : null));
 if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
 const text = sel.toString();
 if (text.length === 0) return null;
 for (let i = 0; i < sel.rangeCount; i++) {
  let range: Range;
  try {
   range = sel.getRangeAt(i);
  } catch {
   continue;
  }
  if (rangeIntersects(range, container)) return text;
 }
 return null;
}

/** Keys pressed so far, anywhere: a key may go to another element than the one whose menu opens. */
let keys = 0, counted: Window | null = null;
function countKeys(): void {
 if (counted === window) return;
 counted = window;
 window.addEventListener("keydown", () => { keys++; }, true);
}

/** Reads the selection a message menu should copy. Browsers on macOS select the word under the
 *  pointer between a right press and its `contextmenu` event, so only a selection that was
 *  already there at the press counts. A key opens the menu without a press. */
export function menuSelectionReader(element: HTMLElement): () => string | null {
 countKeys();
 let press: { text: string | null; keys: number } | null = null;
 element.addEventListener("pointerdown", event => {
  // A plain left press starts a selection, it doesn't open the menu: a key may do that next.
  const selects = event.pointerType === "mouse" && event.button === 0 && !event.ctrlKey;
  press = selects ? null : { text: selectedTextIn(element), keys };
 }, true);
 return () => {
  const before = press?.keys === keys ? press : null;
  press = null;
  const now = selectedTextIn(element);
  return before && before.text !== now ? null : now;
 };
}

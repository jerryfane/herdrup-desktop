import { expect, test } from "bun:test";
import { drawnStart, FOLLOWED_WINDOW_CAP, pendingCardShown, RENDER_WINDOW, revealedAbove, revealedFrom, slidWindow, topAction, windowStarting, type WindowRow } from "../src/chatWindow";

// herdrup #672: a chat following an agent for hours kept every row it ever merged on the page.
// Desktop now draws a window of rows (herdrup ChatView drawWindow / slideWindowToTail).
const rows = (n: number, from = 0): WindowRow[] => Array.from({ length: n }, (_, i) => ({ kind: "entry", id: `e${from + i}` }));

test("a chat that follows its tail keeps at most the cap drawn, then slides back to the newest window", () => {
 let all = rows(30);
 let from = windowStarting(all, drawnStart(all, null));
 expect(from).toBe("e0");
 // An agent writes for hours; the reader stays at the tail.
 let mostDrawn = 0;
 for (let n = 31; n <= 1000; n++) {
  all = rows(n);
  from = slidWindow(all, from, true);
  mostDrawn = Math.max(mostDrawn, all.length - drawnStart(all, from));
 }
 expect(mostDrawn).toBe(FOLLOWED_WINDOW_CAP);
 expect(all.length - drawnStart(all, from)).toBeGreaterThanOrEqual(RENDER_WINDOW);
 expect(all.length - drawnStart(all, from)).toBeLessThanOrEqual(FOLLOWED_WINDOW_CAP);
});

test("a reader who scrolled up keeps every drawn row, and the top never moves under them", () => {
 const all = rows(500);
 expect(slidWindow(all, "e100", false)).toBe("e100");
 expect(drawnStart(all, "e100")).toBe(100);
 // The pinned top is a row id, so rows arriving at the tail never push it out.
 expect(drawnStart(rows(900), "e100")).toBe(100);
});

test("a day label draws with the row under it and is never the window's top", () => {
 const all: WindowRow[] = [...rows(5), { kind: "day", id: "day:e5" }, ...rows(5, 5)];
 expect(windowStarting(all, 5)).toBe("e5");
 expect(drawnStart(all, "e5")).toBe(5);
});

// #852 review P3: Earlier messages knows the drawn window's start; only a merge looks the drawn
// rows up among the loaded ones.
test("Earlier messages reveals one window above the row on top, also after older rows merged above it", () => {
 const all = rows(200);
 expect(drawnStart(all, revealedFrom(all, 150))).toBe(150 - RENDER_WINDOW);
 expect(drawnStart(all, revealedFrom(all, 10))).toBe(0);
 // A day's mark on top draws with the row under it (e150): the window reveals above that row.
 const marked: WindowRow[] = [...rows(150), { kind: "day", id: "day:e150" }, ...rows(50, 150)];
 expect(drawnStart(marked, revealedFrom(marked, drawnStart(marked, "e150")))).toBe(151 - RENDER_WINDOW);
 // A page of 100 older rows merged above e0.
 const merged = [...rows(100, -100), ...all];
 expect(revealedAbove(merged, all)).toBe(`e${-RENDER_WINDOW}`);
 expect(revealedAbove(merged, [{ kind: "entry", id: "gone" }])).toBeNull();
});

// #835 review P1: older thoughts merged into the work group on top of the window rekey it (a group
// is keyed by its first entry), and a day's mark over it goes with the earliest prompt of its day:
// the window reveals above the first drawn row still loaded instead of falling back to the newest.
test("Earlier messages reveals above the next drawn row when the merge rekeyed the work group on top", () => {
 const drawn: WindowRow[] = [{ kind: "day", id: "day:u5" }, { kind: "work", id: "k100" }, ...rows(50, 100)];
 const merged: WindowRow[] = [...rows(100), { kind: "work", id: "k99" }, ...rows(50, 100)];
 expect(revealedAbove(merged, drawn)).toBe(`e${101 - RENDER_WINDOW}`);
});

// #876 review P3: a merge can move a drawn row above the drawn top (a suggestion now going with an
// older prompt). The window reveals above the first drawn row still loaded in the order it was
// drawn, not above the moved row the merged order meets first.
test("Earlier messages reveals above the drawn top when the merge moved a lower drawn row above it", () => {
 const drawn: WindowRow[] = [...rows(50, 100), { kind: "suggestion", id: "s1" }];
 const merged: WindowRow[] = [...rows(50), { kind: "suggestion", id: "s1" }, ...rows(50, 50), ...rows(50, 100)];
 expect(merged[101]!.id).toBe("e100");
 expect(revealedAbove(merged, drawn)).toBe(merged[101 - RENDER_WINDOW]!.id);
});

// Review of #205: an unanswered question whose row slid above the window lost its card.
test("a pending question keeps its card while its row is outside the window", () => {
 const all: WindowRow[] = [{ kind: "entry", id: "q1" }, ...rows(100)];
 const start = drawnStart(all, slidWindow(all, null, true));
 expect(start).toBeGreaterThan(0);
 expect(pendingCardShown(all, start, "q1")).toBe(true);
 expect(pendingCardShown(all, 0, "q1")).toBe(false);
 expect(pendingCardShown(all, start, "q-not-in-transcript")).toBe(true);
});

// Scrolling to the top of the chat loads earlier messages, as on iPhone (ChatView topSentinel /
// showOlder / loadOlder); before, only a tap on "Earlier messages" did.
const at = (o: Partial<Parameters<typeof topAction>[0]> = {}) => topAction({ scrollTop: 0, scrollHeight: 3000, clientHeight: 800, following: false, finding: false, drawnStart: 0, olderPage: true, load: "idle", fetches: true, ...o });

test("at the top, loaded rows above the window are revealed before any page is fetched", () => {
 expect(at({ drawnStart: 40 })).toBe("reveal");
 expect(at()).toBe("fetch");
 expect(at({ scrollTop: 40 })).toBe("fetch");
 expect(at({ scrollTop: 41 })).toBe("none");
});

test("nothing loads before the chat lands on its newest rows, or while Find holds it", () => {
 // The first draw shows the top for a moment while it still follows the tail.
 expect(at({ following: true })).toBe("none");
 // Rows that fit the view never scroll: their top is in view as the chat lands.
 expect(at({ following: true, scrollHeight: 800 })).toBe("fetch");
 expect(at({ finding: true, drawnStart: 40 })).toBe("none");
});

test("one load at a time, a failure waits for Retry, and the start of the history stops it", () => {
 expect(at({ load: "loading" })).toBe("none");
 expect(at({ load: "failed" })).toBe("none");
 expect(at({ olderPage: false })).toBe("none");
 // A page that left the top in view reveals only, and offers the next page to tap: rows that
 // don't fill the view never scroll again, and a touch has no wheel (herdrup-desktop #239).
 expect(at({ fetches: false })).toBe("offer");
 expect(at({ fetches: false, scrollHeight: 800 })).toBe("offer");
 expect(at({ fetches: false, olderPage: false })).toBe("none");
 expect(at({ fetches: false, load: "loading" })).toBe("none");
 expect(at({ fetches: false, drawnStart: 40 })).toBe("reveal");
});

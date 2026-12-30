import { describe, expect, test } from "bun:test";
import type { Terminal } from "@xterm/xterm";
import {
  applyHostGridViewport,
  computeHostGridFontSize,
  resetHostGridViewport,
  scrollHostGridCursorIntoView,
} from "../src/hostGridViewport";
import { MIN_TERMINAL_FONT_SIZE } from "../src/textLimits";

function fakeCanvas(width: number, height: number, screenW = 0, screenH = 0) {
  const classes = new Set<string>();
  const screenEl = screenW > 0 && screenH > 0 ? { offsetWidth: screenW, offsetHeight: screenH } : null;
  const el = {
    clientWidth: width,
    clientHeight: height,
    scrollTop: 0,
    scrollLeft: 0,
    classList: {
      add: (c: string) => classes.add(c),
      remove: (c: string) => classes.delete(c),
      contains: (c: string) => classes.has(c),
    },
    querySelector: (sel: string) => (sel === ".xterm-screen" ? screenEl : null),
  };
  return el as unknown as HTMLElement & { scrollTop: number; scrollLeft: number };
}

function fakeTerm(cols: number, rows: number, fontSize: number, cursorX = 0, cursorY = 0) {
  const resizes: Array<{ cols: number; rows: number }> = [];
  const term = {
    cols,
    rows,
    options: { fontSize },
    buffer: { active: { cursorX, cursorY, baseY: 0, viewportY: 0 } },
    resize(c: number, r: number) {
      this.cols = c;
      this.rows = r;
      resizes.push({ cols: c, rows: r });
    },
  };
  return { term: term as unknown as Terminal, resizes, raw: term };
}

describe("hostGridViewport", () => {
  test("scales font down to fit desktop detail area and clamps at readable minimum on phone", () => {
    // 120x40 grid at 13px (~936x650px) inside 664x560 desktop detail area scales down cleanly.
    const desktop = computeHostGridFontSize({
      grid: { cols: 120, rows: 40 },
      availWidth: 664,
      availHeight: 560,
      baseFontSize: 13,
      currentFontSize: 13,
      measuredScreenWidth: 936,
      measuredScreenHeight: 650,
    });
    expect(desktop).toBe(9);

    // Same 120x40 grid on a 374x420 phone area clamps at MIN_TERMINAL_FONT_SIZE; the container scrolls.
    const phone = computeHostGridFontSize({
      grid: { cols: 120, rows: 40 },
      availWidth: 374,
      availHeight: 420,
      baseFontSize: 13,
      currentFontSize: 13,
      measuredScreenWidth: 936,
      measuredScreenHeight: 650,
    });
    expect(phone).toBe(MIN_TERMINAL_FONT_SIZE);
  });

  test("applyHostGridViewport enables scrolling and keeps bottom cursor row in view", () => {
    const canvas = fakeCanvas(374, 300, 648, 480);
    const { term, resizes, raw } = fakeTerm(80, 24, 13, 12, 39);

    applyHostGridViewport(canvas, term, { cols: 120, rows: 40 }, 13);

    expect(resizes).toEqual([{ cols: 120, rows: 40 }]);
    expect(canvas.classList.contains("host-grid-scroll")).toBe(true);
    expect(raw.options.fontSize).toBe(MIN_TERMINAL_FONT_SIZE);
    // Row 39 at cellH = 480/40 = 12px ends at 480px; inside 300px viewport scrollTop must be >= 180.
    expect(canvas.scrollTop).toBeGreaterThanOrEqual(180);
    expect(480).toBeLessThanOrEqual(canvas.scrollTop + canvas.clientHeight);
  });

  test("wide snapshots start at column one and preserve horizontal reading position across redraws", () => {
    const canvas = fakeCanvas(872, 600, 1070, 341);
    const { term, raw } = fakeTerm(214, 31, 9);
    const grid = { cols: 214, rows: 31 };
    applyHostGridViewport(canvas, term, grid, 13, { snapshot: true, force: true });
    raw.buffer.active.cursorX = 200;
    scrollHostGridCursorIntoView(canvas, term, { snapshot: true });
    expect(canvas.scrollLeft).toBe(0);
    canvas.scrollLeft = 144;
    applyHostGridViewport(canvas, term, grid, 13, { snapshot: true });
    raw.buffer.active.cursorX = 15;
    scrollHostGridCursorIntoView(canvas, term, { snapshot: true });
    expect(canvas.scrollLeft).toBe(144);
    applyHostGridViewport(canvas, term, grid, 13, { snapshot: true, force: true });
    expect(canvas.scrollLeft).toBe(0);

    // Streams with a real cursor still follow it when the host refuses resizing.
    raw.buffer.active.cursorX = 200;
    scrollHostGridCursorIntoView(canvas, term);
    expect(canvas.scrollLeft).toBe(133);
  });

  test("scrollHostGridCursorIntoView follows cursor movement up and down", () => {
    const canvas = fakeCanvas(374, 300, 648, 480);
    const { term, raw } = fakeTerm(120, 40, 9, 0, 39);
    canvas.classList.add("host-grid-scroll");

    scrollHostGridCursorIntoView(canvas, term);
    expect(canvas.scrollTop).toBe(180);

    raw.buffer.active.cursorY = 2;
    scrollHostGridCursorIntoView(canvas, term);
    expect(canvas.scrollTop).toBeLessThanOrEqual(24);
  });

  test("resetHostGridViewport restores base font size and removes scroll class on new stream", () => {
    const canvas = fakeCanvas(374, 300, 648, 480);
    const { term, raw } = fakeTerm(120, 40, 9, 0, 39);
    canvas.classList.add("host-grid-scroll");
    canvas.scrollTop = 180;
    canvas.scrollLeft = 40;

    resetHostGridViewport(canvas, term, 13);

    expect(canvas.classList.contains("host-grid-scroll")).toBe(false);
    expect(canvas.scrollTop).toBe(0);
    expect(canvas.scrollLeft).toBe(0);
    expect(raw.options.fontSize).toBe(13);
  });

  test("does not pull back when user scrolled up or sideways, and resumes when cursor is visible, on force (typing), or on new stream", () => {
    // Simulate a browser that clamps scrollTop to maxScrollTop = 160 and scrollLeft to maxScrollLeft = 274.
    let topVal = 0;
    let leftVal = 0;
    const base = fakeCanvas(374, 300, 648, 480);
    Object.defineProperty(base, "scrollTop", {
      get: () => topVal,
      set: (v: number) => { topVal = Math.max(0, Math.min(160, v)); },
    });
    Object.defineProperty(base, "scrollLeft", {
      get: () => leftVal,
      set: (v: number) => { leftVal = Math.max(0, Math.min(274, v)); },
    });
    const { term, raw } = fakeTerm(120, 40, 9, 2, 39);
    base.classList.add("host-grid-scroll");

    // 1. Initial follow stores the clamped read-back value (160, not unclamped 180).
    scrollHostGridCursorIntoView(base, term);
    expect(base.scrollTop).toBe(160);
    expect(base.scrollLeft).toBe(0);

    // 2. User scrolls up to read top lines -> new output must NOT yank them back down.
    base.scrollTop = 20;
    scrollHostGridCursorIntoView(base, term);
    expect(base.scrollTop).toBe(20);

    // 3. User scrolls sideways to read right columns -> new output must NOT yank them back left.
    base.scrollLeft = 200;
    scrollHostGridCursorIntoView(base, term);
    expect(base.scrollLeft).toBe(200);
    expect(base.scrollTop).toBe(20);

    // 4. User scrolls back down so cursor row 39 is visible again -> vertical follow resumes.
    base.scrollTop = 160;
    raw.buffer.active.cursorY = 38;
    scrollHostGridCursorIntoView(base, term);
    expect(base.scrollTop).toBe(160);
    // Horizontal is still scrolled away -> stays at 200.
    expect(base.scrollLeft).toBe(200);

    // 5. User types (force: true) -> snaps both axes back so cursor (2, 38) is visible.
    base.scrollTop = 10;
    scrollHostGridCursorIntoView(base, term, { force: true });
    expect(base.scrollTop).toBe(160);
    expect(base.scrollLeft).toBeLessThanOrEqual(10);

    // 6. User scrolls away again, then a new stream starts (resetHostGridViewport) -> follows again.
    base.scrollTop = 0;
    scrollHostGridCursorIntoView(base, term);
    expect(base.scrollTop).toBe(0);

    resetHostGridViewport(base, term, 13);
    base.classList.add("host-grid-scroll");
    scrollHostGridCursorIntoView(base, term);
    expect(base.scrollTop).toBe(160);
  });
});

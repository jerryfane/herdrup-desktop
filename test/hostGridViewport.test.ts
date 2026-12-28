import { describe, expect, test } from "bun:test";
import type { Terminal } from "@xterm/xterm";
import {
  MIN_HOST_GRID_FONT_SIZE,
  applyHostGridViewport,
  computeHostGridFontSize,
  resetHostGridViewport,
  scrollHostGridCursorIntoView,
} from "../src/hostGridViewport";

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
    expect(desktop.fontSize).toBe(9);
    expect(desktop.overflows).toBe(false);

    // Same 120x40 grid on a 374x420 phone area clamps at MIN_HOST_GRID_FONT_SIZE and overflows.
    const phone = computeHostGridFontSize({
      grid: { cols: 120, rows: 40 },
      availWidth: 374,
      availHeight: 420,
      baseFontSize: 13,
      currentFontSize: 13,
      measuredScreenWidth: 936,
      measuredScreenHeight: 650,
    });
    expect(phone.fontSize).toBe(MIN_HOST_GRID_FONT_SIZE);
    expect(phone.overflows).toBe(true);
  });

  test("applyHostGridViewport enables scrolling and keeps bottom cursor row in view", () => {
    const canvas = fakeCanvas(374, 300, 648, 480);
    const { term, resizes, raw } = fakeTerm(80, 24, 13, 12, 39);

    applyHostGridViewport(canvas, term, { cols: 120, rows: 40 }, 13);

    expect(resizes).toEqual([{ cols: 120, rows: 40 }]);
    expect(canvas.classList.contains("host-grid-scroll")).toBe(true);
    expect(raw.options.fontSize).toBe(MIN_HOST_GRID_FONT_SIZE);
    // Row 39 at cellH = 480/40 = 12px ends at 480px; inside 300px viewport scrollTop must be >= 180.
    expect(canvas.scrollTop).toBeGreaterThanOrEqual(180);
    expect(480).toBeLessThanOrEqual(canvas.scrollTop + canvas.clientHeight);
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
});

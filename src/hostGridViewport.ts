import type { Terminal } from "@xterm/xterm";

export const MIN_HOST_GRID_FONT_SIZE = 9;
const FONT_STEP_EPSILON = 0.5;
const SCROLL_EPSILON = 2;
const FALLBACK_CELL_WIDTH_RATIO = 0.6;
const FALLBACK_CELL_HEIGHT_RATIO = 1.25;

const lastAutoScroll = new WeakMap<HTMLElement, { top: number; left: number }>();

export interface ScrollCursorOptions {
  /** Force scrolling the cursor into view even when the user scrolled away
   *  (e.g. when the user types or a new stream resets). */
  force?: boolean;
}

export interface HostGridSize {
  cols: number;
  rows: number;
}

export interface HostGridLayoutInput {
  grid: HostGridSize;
  availWidth: number;
  availHeight: number;
  baseFontSize: number;
  currentFontSize: number;
  measuredScreenWidth?: number;
  measuredScreenHeight?: number;
  minFontSize?: number;
}

export interface HostGridLayoutResult {
  fontSize: number;
  overflows: boolean;
}

/** Pure computation of the font size for a host-owned grid inside a visible
 *  container. Scales the font down to `minFontSize` (default 9px) to fit the
 *  remote grid, and reports whether the grid still overflows and needs
 *  container scrolling. */
export function computeHostGridFontSize(input: HostGridLayoutInput): HostGridLayoutResult {
  const minFont = input.minFontSize ?? MIN_HOST_GRID_FONT_SIZE;
  const baseFont = Math.max(minFont, input.baseFontSize);
  const curFont = Math.max(minFont, input.currentFontSize || baseFont);
  const availW = Math.max(0, input.availWidth);
  const availH = Math.max(0, input.availHeight);
  if (availW <= 0 || availH <= 0 || input.grid.cols <= 0 || input.grid.rows <= 0) {
    return { fontSize: baseFont, overflows: false };
  }

  const screenW = input.measuredScreenWidth && input.measuredScreenWidth > 0
    ? input.measuredScreenWidth
    : input.grid.cols * curFont * FALLBACK_CELL_WIDTH_RATIO;
  const screenH = input.measuredScreenHeight && input.measuredScreenHeight > 0
    ? input.measuredScreenHeight
    : input.grid.rows * curFont * FALLBACK_CELL_HEIGHT_RATIO;

  const scale = Math.min(availW / screenW, availH / screenH);
  const rawTarget = curFont * scale;
  const quantized = Math.floor(rawTarget * 2) / 2;
  const clamped = Math.max(minFont, Math.min(baseFont, quantized));
  const fontSize = Math.abs(clamped - curFont) < FONT_STEP_EPSILON ? curFont : clamped;

  const projectedW = screenW * (fontSize / curFont);
  const projectedH = screenH * (fontSize / curFont);
  const overflows = projectedW > availW + 1 || projectedH > availH + 1;
  return { fontSize, overflows };
}

function numericPadding(el: HTMLElement | null): { top: number; right: number; bottom: number; left: number } {
  if (!el || typeof getComputedStyle !== "function") return { top: 0, right: 0, bottom: 0, left: 0 };
  const cs = getComputedStyle(el);
  const n = (v: string | undefined) => { const p = parseFloat(v ?? ""); return Number.isFinite(p) ? p : 0; };
  return {
    top: n(cs.paddingTop),
    right: n(cs.paddingRight),
    bottom: n(cs.paddingBottom),
    left: n(cs.paddingLeft),
  };
}

/** Keeps the host-owned grid on `term`, scales its font down to the readable
 *  limit to fit `canvas`, enables container scrolling when needed, and keeps
 *  the active cursor row (and column) scrolled into view. */
export function applyHostGridViewport(
  canvas: HTMLElement | null,
  term: Terminal | null,
  grid: HostGridSize | null,
  baseFontSize: number,
  opts?: ScrollCursorOptions,
): void {
  if (!canvas || !term || !grid || grid.cols <= 0 || grid.rows <= 0) return;
  if (term.cols !== grid.cols || term.rows !== grid.rows) {
    term.resize(grid.cols, grid.rows);
  }
  const xtermEl = typeof canvas.querySelector === "function" ? canvas.querySelector(".xterm") as HTMLElement | null : null;
  const screenEl = typeof canvas.querySelector === "function" ? canvas.querySelector(".xterm-screen") as HTMLElement | null : null;
  const canvasPad = numericPadding(canvas);
  const xtermPad = numericPadding(xtermEl);
  const padH = canvasPad.left + canvasPad.right + xtermPad.left + xtermPad.right;
  const padV = canvasPad.top + canvasPad.bottom + xtermPad.top + xtermPad.bottom;
  const availW = Math.max(0, canvas.clientWidth - padH);
  const availH = Math.max(0, canvas.clientHeight - padV);
  const curFont = typeof term.options.fontSize === "number" ? term.options.fontSize : baseFontSize;

  const { fontSize } = computeHostGridFontSize({
    grid,
    availWidth: availW,
    availHeight: availH,
    baseFontSize,
    currentFontSize: curFont,
    measuredScreenWidth: screenEl?.offsetWidth,
    measuredScreenHeight: screenEl?.offsetHeight,
  });

  const fontChanged = fontSize !== curFont;
  if (fontChanged) {
    term.options.fontSize = fontSize;
  }
  canvas.classList.add("host-grid-scroll");
  scrollHostGridCursorIntoView(canvas, term, opts);
  if (fontChanged && typeof requestAnimationFrame === "function") {
    requestAnimationFrame(() => scrollHostGridCursorIntoView(canvas, term, opts));
  }
}

/** Scrolls `canvas` so the terminal's active cursor row (and column) are inside
 *  the visible viewport when the host-owned grid overflows the container.
 *  Respects user scroll-away: if the user scrolled away from the last position
 *  we set by more than 2px, leaves their scroll alone until the cursor is
 *  visible again, the user types (`force: true`), or a new stream starts. */
export function scrollHostGridCursorIntoView(
  canvas: HTMLElement | null,
  term: Terminal | null,
  opts?: ScrollCursorOptions,
): void {
  if (!canvas || !term || !canvas.classList.contains("host-grid-scroll")) return;
  const buf = term.buffer?.active;
  if (!buf || term.rows <= 0 || term.cols <= 0) return;

  const xtermEl = typeof canvas.querySelector === "function" ? canvas.querySelector(".xterm") as HTMLElement | null : null;
  const screenEl = typeof canvas.querySelector === "function" ? canvas.querySelector(".xterm-screen") as HTMLElement | null : null;
  const canvasPad = numericPadding(canvas);
  const xtermPad = numericPadding(xtermEl);
  const padTop = canvasPad.top + xtermPad.top;
  const padBottom = canvasPad.bottom + xtermPad.bottom;
  const padLeft = canvasPad.left + xtermPad.left;
  const padRight = canvasPad.right + xtermPad.right;

  const fontSize = typeof term.options.fontSize === "number" ? term.options.fontSize : MIN_HOST_GRID_FONT_SIZE;
  const cellH = screenEl && screenEl.offsetHeight > 0
    ? screenEl.offsetHeight / term.rows
    : fontSize * FALLBACK_CELL_HEIGHT_RATIO;
  const cellW = screenEl && screenEl.offsetWidth > 0
    ? screenEl.offsetWidth / term.cols
    : fontSize * FALLBACK_CELL_WIDTH_RATIO;

  const cursorTop = padTop + buf.cursorY * cellH;
  const cursorBottom = cursorTop + cellH;
  const cursorLeft = padLeft + buf.cursorX * cellW;
  const cursorRight = cursorLeft + cellW;
  const viewH = canvas.clientHeight;
  const viewW = canvas.clientWidth;

  const rowVisible = viewH <= 0 || (cursorTop >= canvas.scrollTop - SCROLL_EPSILON && cursorBottom <= canvas.scrollTop + viewH + SCROLL_EPSILON);
  const colVisible = viewW <= 0 || (cursorLeft >= canvas.scrollLeft - SCROLL_EPSILON && cursorRight <= canvas.scrollLeft + viewW + SCROLL_EPSILON);

  const force = !!opts?.force;
  const last = lastAutoScroll.get(canvas);
  const userMovedY = !force && last !== undefined && Math.abs(canvas.scrollTop - last.top) > SCROLL_EPSILON;
  const userMovedX = !force && last !== undefined && Math.abs(canvas.scrollLeft - last.left) > SCROLL_EPSILON;

  const followY = !userMovedY || rowVisible;
  const followX = !userMovedX || colVisible;

  if (followY && viewH > 0) {
    if (cursorBottom > canvas.scrollTop + viewH) {
      canvas.scrollTop = Math.max(0, Math.ceil(cursorBottom - viewH + padBottom));
    } else if (cursorTop < canvas.scrollTop) {
      canvas.scrollTop = Math.max(0, Math.floor(cursorTop - padTop));
    }
  }

  if (followX && viewW > 0) {
    if (cursorRight > canvas.scrollLeft + viewW) {
      canvas.scrollLeft = Math.max(0, Math.ceil(cursorRight - viewW + padRight));
    } else if (cursorLeft < canvas.scrollLeft) {
      canvas.scrollLeft = Math.max(0, Math.floor(cursorLeft - padLeft));
    }
  }

  // Store the read-back values (browser clamps scrollTop/scrollLeft) only for
  // axes we are following, so a scrolled-away axis stays unlocked until the
  // user returns to the cursor or forces follow.
  lastAutoScroll.set(canvas, {
    top: followY ? canvas.scrollTop : last!.top,
    left: followX ? canvas.scrollLeft : last!.left,
  });
}

/** Restores normal local-fit styling and base font size when leaving host-grid
 *  mode (e.g. when a new stream starts on a host that supports resizing). */
export function resetHostGridViewport(canvas: HTMLElement | null, term: Terminal | null, baseFontSize: number): void {
  if (canvas) {
    lastAutoScroll.delete(canvas);
    canvas.classList.remove("host-grid-scroll");
    canvas.scrollTop = 0;
    canvas.scrollLeft = 0;
  }
  if (term && term.options.fontSize !== baseFontSize) {
    term.options.fontSize = baseFontSize;
  }
}

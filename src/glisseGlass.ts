/**
 * Pure-TypeScript Glisse Liquid Glass controller for Herdrup Desktop and Guest Web.
 *
 * Ported from `0kzh/glisse` (`src/internal/refraction.ts` and `src/internal/press.ts`),
 * MIT License — Copyright (c) 0kzh / Glisse contributors.
 *
 * Features:
 *   1. Directional iOS 26.1 SDF specular rim + 0.5px edge hairline rendered once onto an
 *      offscreen canvas per unique `(w, h, r, shine, rimWidth, dpr)` and shared via a strict
 *      LRU cache (`--glass-rim-image` + `[data-glisse-rim]`). Uses PNG data URLs to comply
 *      with Desktop's `img-src 'self' data:` CSP and falls back seamlessly to CSS conic rims.
 *   2. Lightweight pointer-following radial specular glow (`--glass-press-x`, `--glass-press-y`,
 *      `--glass-press-alpha`, `[data-glass-pressed]`) and spring-damped press/drag flex
 *      (`scale` / `translate`) that settles to identity with 0 idle RAF loops.
 *   3. Zero React, zero CPU-bound SVG `feDisplacementMap` on scrolling backdrops (60 fps safe
 *      in macOS WKWebView), and full teardown when elements leave the DOM.
 */

import {
  createRimCache,
  DEFAULT_RIM_CACHE_CAP,
  DEFAULT_RIM_WIDTH,
  makeRimCacheKey,
  parseCssColour,
  rimMap,
  type Colour,
  type RimCache,
} from "./glisseRim";
import { createSpring, prefersReducedMotion, type Spring } from "./glisseSpring";

export interface PressFeel {
  /** How many px the longer side grows while pressed. */
  readonly grow: number;
  /** Maximum scale factor clamp for very small controls. */
  readonly maxScale: number;
  readonly press: readonly [stiffness: number, damping: number];
  readonly release: readonly [stiffness: number, damping: number];
}

// Mouse press stays crisp and restrained; touch press gets the livelier iOS 26 bounce.
export const POINTER_FEEL: PressFeel = {
  grow: 6,
  maxScale: 1.14,
  press: [417.6, 29.2],
  release: [230, 23.7],
};

export const TOUCH_FEEL: PressFeel = {
  grow: 15,
  maxScale: 1.24,
  press: [515, 27.3],
  release: [250, 11.8],
};

export interface GlisseGlassOptions {
  /** Maximum cached rim bitmaps in the LRU cache (default 128). */
  maxCacheEntries?: number;
  /** Maximum device pixel ratio for rim bitmaps (default 3). */
  maxDpr?: number;
  /** Override reduced-motion check (useful for testing). */
  isReducedMotion?: () => boolean;
}

export interface GlisseGlassHandle {
  /** Scans the root for new or removed `.glass` / `.glass-control` elements. */
  scan(): void;
  /** Forces rim recomputation for all tracked glass elements (e.g. after theme change). */
  repaintAll(): void;
  readonly cache: RimCache<string>;
  readonly trackedCount: number;
  readonly interactiveCount: number;
  /** Disconnects all observers, listeners, and springs, and restores element attributes/styles. */
  destroy(): void;
}

const GLASS_SELECTOR = ".glass, .glass-control";
const MAX_RIM_PIXELS = 1_000_000;
const MIN_ELEMENT_PX = 4;

/**
 * Pure math helper from `0kzh/glisse` (`src/internal/press.ts`) computing target
 * `[scaleX, scaleY, translateX, translateY]` for a press or drag displacement.
 */
export function computePressTarget(
  box: { width: number; height: number },
  startX: number,
  startY: number,
  clientX: number,
  clientY: number,
  feel: PressFeel,
  allowStretch = true,
): readonly [scaleX: number, scaleY: number, tx: number, ty: number] {
  const width = Math.max(1, box.width);
  const height = Math.max(1, box.height);
  const base = Math.min(feel.maxScale, 1 + feel.grow / Math.max(width, height, 32));
  const aspect = width / height;
  const dx = (clientX - startX) / aspect;
  const dy = clientY - startY;
  const length = Math.hypot(dx, dy);

  if (!length || !allowStretch) {
    return [base, base, 0, 0];
  }

  const nx = dx / length;
  const ny = dy / length;
  const rubber = 1 - 1 / (1 + length / height / (5 * aspect));
  const stretch = 1 + (6 / Math.max(height, 24)) * rubber * Math.abs(Math.abs(nx) - Math.abs(ny));
  const horizontal = Math.abs(nx) > Math.abs(ny);

  return [
    base * (horizontal ? stretch : 1 / stretch),
    base * (horizontal ? 1 / stretch : stretch),
    nx * 8 * rubber,
    ny * 8 * rubber,
  ];
}

function setStyleProp(el: HTMLElement, name: string, value: string): void {
  if (typeof el.style?.setProperty === "function") {
    el.style.setProperty(name, value);
  } else if (el.style) {
    (el.style as unknown as Record<string, string>)[name] = value;
  }
}

function removeStyleProp(el: HTMLElement, name: string): void {
  if (typeof el.style?.removeProperty === "function") {
    el.style.removeProperty(name);
  } else if (el.style) {
    delete (el.style as unknown as Record<string, string>)[name];
  }
}

function isGlassElement(el: HTMLElement): boolean {
  return el.classList.contains("glass") || el.classList.contains("glass-control");
}

function isInteractiveGlassElement(el: HTMLElement): boolean {
  if (!isGlassElement(el)) return false;
  const interactiveAttr = typeof el.getAttribute === "function" ? el.getAttribute("data-glass-interactive") : null;
  if (interactiveAttr === "false") return false;
  if (interactiveAttr !== null) return true;
  const tag = el.tagName.toLowerCase();
  if (tag === "button" || tag === "a") return true;
  if (
    el.classList.contains("glass-control") ||
    el.classList.contains("glass-interactive") ||
    el.classList.contains("tabbar") ||
    el.classList.contains("chat-terminal-switch") ||
    el.classList.contains("nav-capsule") ||
    el.classList.contains("mode-switcher")
  ) {
    return true;
  }
  return false;
}

function isFormInputTarget(target: EventTarget | null): boolean {
  if (!target || typeof (target as Element).closest !== "function") return false;
  return Boolean((target as Element).closest('input, textarea, select, [contenteditable="true"]'));
}

function isDisabledTarget(el: HTMLElement, target: EventTarget | null): boolean {
  const check = (node: Element | null): boolean => {
    if (!node) return false;
    if ((node as HTMLButtonElement).disabled === true) return true;
    if (node.getAttribute("aria-disabled") === "true") return true;
    return false;
  };
  if (check(el)) return true;
  if (target && typeof (target as Element).closest === "function") {
    const control = (target as Element).closest('button, a, [role="button"]');
    if (control && el.contains(control) && check(control)) return true;
  }
  return false;
}

function parseCornerRadius(raw: string, width: number, height: number): number {
  const trimmed = raw.trim();
  if (!trimmed) return 0;
  const first = trimmed.split(/\s+/)[0] ?? "";
  const val = parseFloat(first);
  if (!Number.isFinite(val) || val <= 0) return 0;
  if (first.endsWith("%")) {
    return Math.min(width / 2, height / 2, (Math.min(width, height) * val) / 100);
  }
  return Math.min(width / 2, height / 2, val);
}

function readElementGeometry(el: HTMLElement): { width: number; height: number } {
  // Prefer offsetWidth/offsetHeight so active press CSS `scale` transforms never cause rim redraws.
  let width = typeof el.offsetWidth === "number" ? el.offsetWidth : 0;
  let height = typeof el.offsetHeight === "number" ? el.offsetHeight : 0;
  if ((!width || !height) && typeof el.getBoundingClientRect === "function") {
    const rect = el.getBoundingClientRect();
    width ||= rect.width;
    height ||= rect.height;
  }
  return { width, height };
}

function renderBitmapToDataURL(
  doc: Document,
  columns: number,
  rows: number,
  data: Uint8ClampedArray,
): string | null {
  if (typeof doc.createElement !== "function") return null;
  const canvas = doc.createElement("canvas");
  if (!canvas || typeof canvas.getContext !== "function" || typeof canvas.toDataURL !== "function") {
    return null;
  }
  canvas.width = columns;
  canvas.height = rows;
  const ctx = canvas.getContext("2d");
  if (!ctx || typeof ctx.createImageData !== "function" || typeof ctx.putImageData !== "function") {
    return null;
  }
  const image = ctx.createImageData(columns, rows);
  image.data.set(data);
  ctx.putImageData(image, 0, 0);
  const url = canvas.toDataURL("image/png");
  return typeof url === "string" && url.length > 0 ? url : null;
}

interface InteractiveBinding {
  cleanup: () => void;
}

function attachInteractivePress(
  el: HTMLElement,
  win: Window | null,
  checkReducedMotion: () => boolean,
): InteractiveBinding {
  const values = [1, 1, 0, 0];
  let activePointer: {
    id: number;
    startX: number;
    startY: number;
    box: { left: number; top: number; width: number; height: number };
    feel: PressFeel;
    stretches: boolean;
    pointerType: string;
  } | null = null;

  const paintTransform = () => {
    if (checkReducedMotion()) {
      removeStyleProp(el, "scale");
      removeStyleProp(el, "translate");
      return;
    }
    const atRest =
      !activePointer &&
      Math.abs(values[0]! - 1) < 1e-4 &&
      Math.abs(values[1]! - 1) < 1e-4 &&
      Math.abs(values[2]!) < 1e-3 &&
      Math.abs(values[3]!) < 1e-3;
    if (atRest) {
      removeStyleProp(el, "scale");
      removeStyleProp(el, "translate");
      return;
    }
    setStyleProp(el, "scale", `${values[0]!.toFixed(4)} ${values[1]!.toFixed(4)}`);
    setStyleProp(el, "translate", `${values[2]!.toFixed(2)}px ${values[3]!.toFixed(2)}px`);
  };

  const springs: Spring[] = values.map((initial, i) =>
    createSpring(
      initial,
      POINTER_FEEL.release[0],
      POINTER_FEEL.release[1],
      (next) => {
        values[i] = next;
        paintTransform();
      },
      { isReducedMotion: checkReducedMotion },
    ),
  );

  const driveSprings = (
    next: readonly [number, number, number, number],
    [stiffness, damping]: readonly [number, number],
    instant = false,
  ) => {
    if (checkReducedMotion()) {
      values[0] = 1;
      values[1] = 1;
      values[2] = 0;
      values[3] = 0;
      for (const s of springs) s.stop();
      removeStyleProp(el, "scale");
      removeStyleProp(el, "translate");
      return;
    }
    for (let i = 0; i < 4; i++) {
      springs[i]!.tune(stiffness, damping);
      springs[i]!.set(next[i]!, instant);
    }
  };

  const updatePointerGlow = (clientX: number, clientY: number, box: { left: number; top: number; width: number; height: number }) => {
    const w = Math.max(1, box.width);
    const h = Math.max(1, box.height);
    const pctX = ((clientX - box.left) / w) * 100;
    const pctY = ((clientY - box.top) / h) * 100;
    setStyleProp(el, "--glass-press-x", `${pctX.toFixed(2)}%`);
    setStyleProp(el, "--glass-press-y", `${pctY.toFixed(2)}%`);
    setStyleProp(el, "--glass-press-alpha", "1");
  };

  const onWindowMove = (event: PointerEvent) => {
    if (!activePointer || event.pointerId !== activePointer.id) return;
    updatePointerGlow(event.clientX, event.clientY, activePointer.box);
    const target = computePressTarget(
      activePointer.box,
      activePointer.startX,
      activePointer.startY,
      event.clientX,
      event.clientY,
      activePointer.feel,
      activePointer.stretches,
    );
    driveSprings(target, activePointer.feel.press);
  };

  const endPress = (instant = false) => {
    if (!activePointer) return;
    const feel = activePointer.feel;
    activePointer = null;
    delete el.dataset.glassPressed;
    setStyleProp(el, "--glass-press-alpha", "0");
    win?.removeEventListener("pointermove", onWindowMove);
    win?.removeEventListener("pointerup", onWindowUp);
    win?.removeEventListener("pointercancel", onWindowUp);
    win?.removeEventListener("blur", onWindowBlur);
    driveSprings([1, 1, 0, 0], feel.release, instant);
  };

  const onWindowUp = (event: PointerEvent) => {
    if (!activePointer || event.pointerId !== activePointer.id) return;
    endPress(false);
  };

  const onWindowBlur = () => {
    endPress(false);
  };

  const onPointerDown = (event: PointerEvent) => {
    if (event.isPrimary === false || (typeof event.button === "number" && event.button !== 0)) return;
    if (activePointer) return;
    if (isFormInputTarget(event.target) || isDisabledTarget(el, event.target)) return;

    const rawBox =
      typeof el.getBoundingClientRect === "function"
        ? el.getBoundingClientRect()
        : { left: 0, top: 0, width: el.offsetWidth || 44, height: el.offsetHeight || 44 };
    const box = {
      left: rawBox.left ?? 0,
      top: rawBox.top ?? 0,
      width: rawBox.width || el.offsetWidth || 44,
      height: rawBox.height || el.offsetHeight || 44,
    };

    const cs = typeof getComputedStyle === "function" ? getComputedStyle(el) : null;
    const stretchProp = cs?.getPropertyValue("--glass-press-stretch")?.trim();
    const feel = event.pointerType === "touch" || event.pointerType === "pen" ? TOUCH_FEEL : POINTER_FEEL;

    activePointer = {
      id: event.pointerId ?? 1,
      startX: event.clientX,
      startY: event.clientY,
      box,
      feel,
      stretches: stretchProp !== "none",
      pointerType: event.pointerType ?? "mouse",
    };

    el.dataset.glassPressed = "";
    updatePointerGlow(event.clientX, event.clientY, box);
    const target = computePressTarget(box, event.clientX, event.clientY, event.clientX, event.clientY, feel, activePointer.stretches);
    driveSprings(target, feel.press);

    win?.addEventListener("pointermove", onWindowMove, { passive: true });
    win?.addEventListener("pointerup", onWindowUp, { passive: true });
    win?.addEventListener("pointercancel", onWindowUp, { passive: true });
    win?.addEventListener("blur", onWindowBlur);
  };

  const onPointerLeave = (event: PointerEvent) => {
    // If a mouse button was released outside the window without delivering pointerup, settle cleanly.
    if (activePointer && activePointer.pointerType === "mouse" && event.buttons === 0) {
      endPress(false);
    }
  };

  const onElementPointerMove = (event: PointerEvent) => {
    // Also handle pointermove directly when running without a window event target (e.g. headless tests).
    if (!win && activePointer && event.pointerId === activePointer.id) {
      onWindowMove(event);
    }
  };

  const onElementPointerEnd = (event: PointerEvent) => {
    if (!win && activePointer && event.pointerId === activePointer.id) {
      endPress(false);
    }
  };

  el.setAttribute("data-glisse-interactive", "");
  el.addEventListener("pointerdown", onPointerDown, { passive: true });
  el.addEventListener("pointerleave", onPointerLeave, { passive: true });
  el.addEventListener("pointermove", onElementPointerMove, { passive: true });
  el.addEventListener("pointerup", onElementPointerEnd, { passive: true });
  el.addEventListener("pointercancel", onElementPointerEnd, { passive: true });

  return {
    cleanup() {
      endPress(true);
      for (const s of springs) s.stop();
      el.removeEventListener("pointerdown", onPointerDown);
      el.removeEventListener("pointerleave", onPointerLeave);
      el.removeEventListener("pointermove", onElementPointerMove);
      el.removeEventListener("pointerup", onElementPointerEnd);
      el.removeEventListener("pointercancel", onElementPointerEnd);
      el.removeAttribute("data-glisse-interactive");
      delete el.dataset.glassPressed;
      removeStyleProp(el, "--glass-press-x");
      removeStyleProp(el, "--glass-press-y");
      removeStyleProp(el, "--glass-press-alpha");
      removeStyleProp(el, "scale");
      removeStyleProp(el, "translate");
    },
  };
}

/**
 * Initializes the Glisse Liquid Glass rim & interactive press engine on `root`.
 * Safe to call in Node/SSR/headless test environments without browser globals.
 */
export function initGlisseGlass(
  root: Document | HTMLElement | null = typeof document !== "undefined" ? document : null,
  options: GlisseGlassOptions = {},
): GlisseGlassHandle {
  const maxCacheEntries = options.maxCacheEntries ?? DEFAULT_RIM_CACHE_CAP;
  const maxDpr = options.maxDpr ?? 3;
  const checkReducedMotion = options.isReducedMotion ?? prefersReducedMotion;
  const cache = createRimCache<string>(maxCacheEntries);

  const noopHandle: GlisseGlassHandle = {
    scan() {},
    repaintAll() {},
    cache,
    get trackedCount() {
      return 0;
    },
    get interactiveCount() {
      return 0;
    },
    destroy() {
      cache.clear();
    },
  };

  if (!root || typeof root.querySelectorAll !== "function") {
    return noopHandle;
  }

  const doc: Document | null =
    "createElement" in root && typeof root.createElement === "function"
      ? (root as Document)
      : (root as HTMLElement).ownerDocument ?? (typeof document !== "undefined" ? document : null);
  if (!doc) return noopHandle;

  const win: Window | null =
    doc.defaultView ?? (typeof window !== "undefined" ? window : null);

  let paletteCtx: CanvasRenderingContext2D | null | undefined;
  const getPalette = (): CanvasRenderingContext2D | null => {
    if (paletteCtx !== undefined) return paletteCtx;
    try {
      const c = doc.createElement("canvas");
      paletteCtx = c && typeof c.getContext === "function" ? c.getContext("2d") : null;
    } catch {
      paletteCtx = null;
    }
    return paletteCtx;
  };

  const tracked = new Set<HTMLElement>();
  const appliedKeys = new WeakMap<HTMLElement, string>();
  const interactive = new Map<HTMLElement, InteractiveBinding>();

  const clearRim = (el: HTMLElement) => {
    appliedKeys.delete(el);
    el.removeAttribute("data-glisse-rim");
    removeStyleProp(el, "--glass-rim-image");
  };

  const paintRim = (el: HTMLElement, force = false) => {
    const { width, height } = readElementGeometry(el);
    if (width < MIN_ELEMENT_PX || height < MIN_ELEMENT_PX) return;

    const cs = typeof getComputedStyle === "function" ? getComputedStyle(el) : null;
    const rawShine = cs ? parseFloat(cs.getPropertyValue("--glass-rim-strength")) : NaN;
    const defaultShine = el.classList.contains("glass-control") ? 0.34 : 0.16;
    const shine = Number.isFinite(rawShine) ? Math.min(1, Math.max(0, rawShine)) : defaultShine;

    const rawRimWidth = cs ? parseFloat(cs.getPropertyValue("--glass-rim-width")) : NaN;
    const defaultRimWidth = el.classList.contains("glass-control") ? 1.4 : DEFAULT_RIM_WIDTH;
    const rimWidth = Number.isFinite(rawRimWidth) ? Math.min(16, Math.max(0, rawRimWidth)) : defaultRimWidth;

    const rawRadius = cs?.borderTopLeftRadius ?? (el.classList.contains("glass-pill") ? "9999px" : "0px");
    const radius = parseCornerRadius(rawRadius, width, height);

    const rawEdge = cs?.getPropertyValue("--glass-inner-hairline")?.trim() ?? "";
    const edge: Colour = rawEdge ? parseCssColour(rawEdge, getPalette()) : [0, 0, 0, 0];

    const rawDpr = win && typeof win.devicePixelRatio === "number" && win.devicePixelRatio > 0 ? win.devicePixelRatio : 1;
    let dpr = Math.min(maxDpr, Math.max(1, rawDpr));
    // Keep canvas memory strictly bounded on very large surfaces.
    const rawPixels = width * height * dpr * dpr;
    if (rawPixels > MAX_RIM_PIXELS) {
      dpr = Math.max(0.5, Math.sqrt(MAX_RIM_PIXELS / (width * height)));
    }

    const key = makeRimCacheKey({ width, height, radius, shine, rimWidth, dpr, edge });
    if (!force && appliedKeys.get(el) === key) return;

    let url = cache.get(key);
    if (!url) {
      const bitmap = rimMap({ width, height, radius }, shine, dpr, edge, rimWidth);
      const rendered = renderBitmapToDataURL(doc, bitmap.columns, bitmap.rows, bitmap.data);
      if (!rendered) return;
      url = rendered;
      cache.set(key, url);
    }

    appliedKeys.set(el, key);
    setStyleProp(el, "--glass-rim-image", `url("${url}")`);
    el.setAttribute("data-glisse-rim", "");
  };

  const ro =
    typeof ResizeObserver !== "undefined"
      ? new ResizeObserver((entries) => {
          for (const entry of entries) {
            const target = entry.target as HTMLElement;
            if (tracked.has(target)) paintRim(target);
          }
        })
      : null;

  const detachElement = (el: HTMLElement) => {
    ro?.unobserve(el);
    tracked.delete(el);
    clearRim(el);
    const binding = interactive.get(el);
    if (binding) {
      binding.cleanup();
      interactive.delete(el);
    }
  };

  const syncElement = (el: HTMLElement) => {
    if (!tracked.has(el)) {
      tracked.add(el);
      ro?.observe(el);
    }
    paintRim(el);

    const shouldBeInteractive = isInteractiveGlassElement(el);
    const existing = interactive.get(el);
    if (shouldBeInteractive && !existing) {
      interactive.set(el, attachInteractivePress(el, win, checkReducedMotion));
    } else if (!shouldBeInteractive && existing) {
      existing.cleanup();
      interactive.delete(el);
    }
  };

  const collectGlassNodes = (): HTMLElement[] => {
    const out: HTMLElement[] = [];
    const seen = new Set<HTMLElement>();
    const add = (node: unknown) => {
      if (!node || typeof node !== "object") return;
      const el = node as HTMLElement;
      if (seen.has(el)) return;
      seen.add(el);
      out.push(el);
    };

    if ("classList" in root && isGlassElement(root as HTMLElement)) {
      add(root);
    }

    // Query both classes separately as well as combined so synthetic FakeDOMs that only support
    // single-class selectors still discover every glass surface.
    try {
      for (const el of Array.from(root.querySelectorAll(GLASS_SELECTOR))) add(el);
    } catch {
      // Fallback for minimal test DOMs.
      for (const el of Array.from(root.querySelectorAll(".glass"))) add(el);
      for (const el of Array.from(root.querySelectorAll(".glass-control"))) add(el);
    }
    if (out.length === 0) {
      for (const el of Array.from(root.querySelectorAll(".glass"))) add(el);
      for (const el of Array.from(root.querySelectorAll(".glass-control"))) add(el);
    }
    return out;
  };

  const scan = () => {
    const currentNodes = new Set<HTMLElement>(collectGlassNodes());
    for (const el of [...tracked]) {
      const connected = el.isConnected !== false;
      if (!connected || !currentNodes.has(el)) {
        detachElement(el);
      }
    }
    for (const el of currentNodes) {
      syncElement(el);
    }
  };

  const repaintAll = () => {
    for (const el of [...tracked]) {
      if (el.isConnected === false) {
        detachElement(el);
      } else {
        paintRim(el, true);
      }
    }
  };

  let scanQueued = false;
  let scanFrame = 0;
  const scheduleScan = (repaint = false) => {
    if (repaint) {
      repaintAll();
      return;
    }
    if (scanQueued) return;
    scanQueued = true;
    const flush = () => {
      scanQueued = false;
      scanFrame = 0;
      scan();
    };
    if (typeof requestAnimationFrame === "function") {
      scanFrame = requestAnimationFrame(flush);
    } else {
      queueMicrotask(flush);
    }
  };

  let mo: MutationObserver | null = null;
  if (typeof MutationObserver !== "undefined") {
    const observeTarget = root === doc ? doc.documentElement ?? doc.body : root;
    if (observeTarget) {
      mo = new MutationObserver((records) => {
        let needsScan = false;
        let themeChanged = false;
        for (const rec of records) {
          if (rec.type === "attributes") {
            if (
              rec.attributeName === "data-theme" ||
              rec.attributeName === "data-glass-mode" ||
              rec.attributeName === "data-reduced-transparency"
            ) {
              themeChanged = true;
            } else {
              needsScan = true;
            }
          } else if (rec.addedNodes.length > 0 || rec.removedNodes.length > 0) {
            needsScan = true;
          }
        }
        if (needsScan) scheduleScan(false);
        if (themeChanged) scheduleScan(true);
      });
      mo.observe(observeTarget, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: [
          "class",
          "data-glass-interactive",
          "data-theme",
          "data-glass-mode",
          "data-reduced-transparency",
        ],
      });
    }
  }

  let colorSchemeMedia: MediaQueryList | null = null;
  const onColorSchemeChange = () => repaintAll();
  if (win && typeof win.matchMedia === "function") {
    try {
      colorSchemeMedia = win.matchMedia("(prefers-color-scheme: dark)");
      colorSchemeMedia.addEventListener?.("change", onColorSchemeChange);
    } catch {
      colorSchemeMedia = null;
    }
  }

  scan();

  return {
    scan,
    repaintAll,
    cache,
    get trackedCount() {
      return tracked.size;
    },
    get interactiveCount() {
      return interactive.size;
    },
    destroy() {
      if (scanFrame && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(scanFrame);
        scanFrame = 0;
      }
      scanQueued = false;
      mo?.disconnect();
      mo = null;
      colorSchemeMedia?.removeEventListener?.("change", onColorSchemeChange);
      colorSchemeMedia = null;
      for (const el of [...tracked]) {
        detachElement(el);
      }
      ro?.disconnect();
      cache.clear();
    },
  };
}

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { FakeDocument, FakeElement } from "./fakeDom";
import {
  createRimCache,
  edgeOf,
  makeRimCacheKey,
  parseCssColour,
  rimMap,
  type Edge,
} from "../src/glisseRim";
import {
  activeSpringCount,
  createSpring,
  stepSpring,
  type SpringState,
} from "../src/glisseSpring";
import {
  computePressTarget,
  initGlisseGlass,
  POINTER_FEEL,
  TOUCH_FEEL,
} from "../src/glisseGlass";

const rootDir = resolve(import.meta.dir, "..");

/** Deterministic xorshift32 PRNG for reproducible property tests. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function alphaAt(bitmap: { columns: number; rows: number; data: Uint8ClampedArray }, col: number, row: number): number {
  const c = Math.max(0, Math.min(bitmap.columns - 1, col));
  const r = Math.max(0, Math.min(bitmap.rows - 1, row));
  return bitmap.data[(r * bitmap.columns + c) * 4 + 3] ?? 0;
}

function maxAlphaInRegion(
  bitmap: { columns: number; rows: number; data: Uint8ClampedArray },
  c0: number,
  r0: number,
  c1: number,
  r1: number,
): number {
  let peak = 0;
  for (let r = Math.max(0, r0); r <= Math.min(bitmap.rows - 1, r1); r++) {
    for (let c = Math.max(0, c0); c <= Math.min(bitmap.columns - 1, c1); c++) {
      const a = alphaAt(bitmap, c, r);
      if (a > peak) peak = a;
    }
  }
  return peak;
}

function makeCanvasEnabledFakeDoc() {
  const doc = new FakeDocument();
  const origCreate = doc.createElement.bind(doc);
  let drawCount = 0;

  doc.createElement = (tag: string) => {
    const el = origCreate(tag);
    if (tag === "canvas") {
      const canvasEl = Object.assign(el, {
        width: 0,
        height: 0,
        getContext: () => ({
          fillStyle: "",
          createImageData: (w: number, h: number) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
          putImageData: () => { drawCount++; },
        }),
        toDataURL: () => `data:image/png;base64,iVBORw0KGgoRIM_${canvasEl.width}x${canvasEl.height}_${drawCount}`,
      });
    }
    return el;
  };

  Object.assign(doc, {
    querySelectorAll: (selector: string) => {
      const parts = selector.split(",").map((s) => s.trim()).filter(Boolean);
      return doc.body.all().filter((n) => n !== doc.body && parts.some((p) => n.matches(p)));
    },
  });

  return { doc, getDrawCount: () => drawCount };
}

describe("glisseRim SDF math & LRU cache", () => {
  test("lights top-left and bottom-right corners while skipping interior center pixels", () => {
    const w = 120;
    const h = 44;
    const r = 22;
    const density = 2;
    const bm = rimMap({ width: w, height: h, radius: r }, 0.34, density, [0, 0, 0, 0], 1.4);

    expect(bm.columns).toBe(w * density);
    expect(bm.rows).toBe(h * density);

    // Top-left & bottom-right curved corners along the 45° diagonal (distance ~0.293*r from bbox corner).
    const insetPx = Math.round(r * (1 - Math.SQRT1_2) * density);
    const topLeftPeak = maxAlphaInRegion(bm, insetPx - 2, insetPx - 2, insetPx + 3, insetPx + 3);
    const bottomRightPeak = maxAlphaInRegion(
      bm,
      bm.columns - 1 - insetPx - 3,
      bm.rows - 1 - insetPx - 3,
      bm.columns - 1 - insetPx + 2,
      bm.rows - 1 - insetPx + 2,
    );
    // Opposite corners (top-right & bottom-left) have outward normal orthogonal to light (nx + ny ≈ 0).
    const topRightCorner = alphaAt(bm, bm.columns - 1 - insetPx, insetPx);
    const bottomLeftCorner = alphaAt(bm, insetPx, bm.rows - 1 - insetPx);

    expect(topLeftPeak).toBeGreaterThan(40);
    expect(bottomRightPeak).toBeGreaterThan(40);
    expect(Math.abs(topLeftPeak - bottomRightPeak)).toBeLessThanOrEqual(2);
    expect(topRightCorner).toBeLessThan(topLeftPeak / 4);
    expect(bottomLeftCorner).toBeLessThan(bottomRightPeak / 4);

    // Interior center pixel is strictly transparent (skipped by the interior fast-path).
    const midCol = Math.floor(bm.columns / 2);
    const midRow = Math.floor(bm.rows / 2);
    const centerIdx = (midRow * bm.columns + midCol) * 4;
    expect(bm.data[centerIdx]).toBe(0);
    expect(bm.data[centerIdx + 1]).toBe(0);
    expect(bm.data[centerIdx + 2]).toBe(0);
    expect(bm.data[centerIdx + 3]).toBe(0);
  });

  test("yields a fully transparent rim when shine is 0 and respects rimWidth scaling", () => {
    const empty = rimMap({ width: 80, height: 36, radius: 18 }, 0, 2);
    let maxAlpha = 0;
    for (let i = 3; i < empty.data.length; i += 4) {
      if (empty.data[i]! > maxAlpha) maxAlpha = empty.data[i]!;
    }
    expect(maxAlpha).toBe(0);

    // Preset 1 (1.0px) vs Preset 2 (1.4px): wider rimWidth illuminates deeper inward pixels.
    const narrow = rimMap({ width: 100, height: 44, radius: 22 }, 0.34, 2, [0, 0, 0, 0], 1.0);
    const wide = rimMap({ width: 100, height: 44, radius: 22 }, 0.34, 2, [0, 0, 0, 0], 1.4);
    // Row 2 at 2x density is 1.25 CSS px inward from top edge (beyond 1.0px rim, inside 1.4px rim).
    const midCol = Math.floor(narrow.columns / 2);
    expect(alphaAt(narrow, midCol, 2)).toBe(0);
    expect(alphaAt(wide, midCol, 2)).toBeGreaterThan(0);
  });

  test("handles degenerate tiny, zero, circle, pill, and squircle shapes without NaN or crash", () => {
    const edge: Edge = { distance: 0, x: 0, y: 0 };
    edgeOf(0, 0, 0, 0, 0, 2, edge);
    expect(Number.isFinite(edge.distance)).toBe(true);

    const cases = [
      { width: 0, height: 0, radius: 0 },
      { width: -10, height: 20, radius: 5 },
      { width: Number.NaN, height: 40, radius: 10 },
      { width: 1, height: 1, radius: 10 },
      { width: 44, height: 44, radius: 9999 },
      { width: 200, height: 32, radius: 9999, exponent: 4 },
      { width: 64, height: 64, radius: 16, exponent: Number.NaN },
    ];
    for (const shape of cases) {
      const bm = rimMap(shape, 0.3, 2);
      expect(bm.columns).toBeGreaterThanOrEqual(1);
      expect(bm.rows).toBeGreaterThanOrEqual(1);
      expect(bm.data.length).toBe(bm.columns * bm.rows * 4);
      for (let i = 0; i < bm.data.length; i++) {
        expect(Number.isFinite(bm.data[i]!)).toBe(true);
      }
    }
  });

  test("seeded property pass across 250 randomized dimensions, radii, shines, and exponents", () => {
    const rand = mulberry32(0x2610c0de);
    const start = performance.now();

    for (let trial = 0; trial < 250; trial++) {
      const width = 4 + rand() * 140;
      const height = 4 + rand() * 80;
      const radius = rand() < 0.25 ? 9999 : rand() * Math.max(width, height);
      const exponent = rand() < 0.3 ? 4 : 2;
      const shine = rand() < 0.1 ? 0 : rand();
      const rimWidth = 0.5 + rand() * 2.5;
      const density = rand() < 0.5 ? 1 : 2;

      const bm = rimMap({ width, height, radius, exponent }, shine, density, [0, 0, 0, 0], rimWidth);
      expect(bm.data.length).toBe(bm.columns * bm.rows * 4);

      // Center pixel must remain 0 whenever the element is strictly thicker than the rim band.
      const minDim = Math.min(width, height);
      if (minDim > 2 * (2 * rimWidth + 2 / density) + 4) {
        const midCol = Math.floor(bm.columns / 2);
        const midRow = Math.floor(bm.rows / 2);
        expect(alphaAt(bm, midCol, midRow)).toBe(0);
      }
    }

    const elapsedMs = performance.now() - start;
    expect(elapsedMs).toBeLessThan(2000);
  });

  test("LRU rim cache enforces strict cap, promotes accessed keys, and quantizes identical dimensions", () => {
    const k1 = makeRimCacheKey({ width: 44.1, height: 43.9, radius: 9999, shine: 0.34, rimWidth: 1.4, dpr: 2 });
    const k2 = makeRimCacheKey({ width: 44.4, height: 44.2, radius: 22, shine: 0.34, rimWidth: 1.4, dpr: 2 });
    expect(k1).toBe(k2);

    const evicted: string[] = [];
    const cache = createRimCache<string>(3, (_v, k) => evicted.push(k));
    cache.set("a", "url-a");
    cache.set("b", "url-b");
    cache.set("c", "url-c");
    // Access "a" so "b" becomes least-recently-used.
    expect(cache.get("a")).toBe("url-a");
    cache.set("d", "url-d");

    expect(cache.size).toBe(3);
    expect(cache.has("b")).toBe(false);
    expect(cache.has("a")).toBe(true);
    expect(cache.has("c")).toBe(true);
    expect(cache.has("d")).toBe(true);
    expect(evicted).toEqual(["b"]);

    expect(parseCssColour("transparent")).toEqual([0, 0, 0, 0]);
    expect(parseCssColour("#ffffff")).toEqual([255, 255, 255, 1]);
    expect(parseCssColour("rgba(255, 255, 255, 0.25)")).toEqual([255, 255, 255, 0.25]);
  });

  test("parses Chromium color(srgb 1 1 1 / 0.03) edge colour and paints inner hairline pixels", () => {
    const parsed = parseCssColour("color(srgb 1 1 1 / 0.03)");
    expect(parsed).not.toBeNull();
    expect(parsed![0]).toBeCloseTo(255, 5);
    expect(parsed![1]).toBeCloseTo(255, 5);
    expect(parsed![2]).toBeCloseTo(255, 5);
    expect(parsed![3]).toBeCloseTo(0.03, 5);

    const pct = parseCssColour("color(srgb 100% 50% 0% / 25%)");
    expect(pct).not.toBeNull();
    expect(pct![0]).toBeCloseTo(255, 5);
    expect(pct![1]).toBeCloseTo(127.5, 5);
    expect(pct![2]).toBeCloseTo(0, 5);
    expect(pct![3]).toBeCloseTo(0.25, 5);

    const modernRgb = parseCssColour("rgb(255 255 255 / 3%)");
    expect(modernRgb).toEqual([255, 255, 255, 0.03]);

    // Unparseable non-transparent CSS value returns null instead of silently pretending transparent.
    expect(parseCssColour("oklch(0.9 0.02 250 / 0.03)")).toBeNull();

    // Unlit top-right corner (where directional light nx + ny ≈ 0) must still paint the 0.5px edge hairline.
    const w = 120;
    const h = 44;
    const r = 22;
    const density = 2;
    const withEdge = rimMap({ width: w, height: h, radius: r }, 0.16, density, parsed!, 1.0);
    const noEdge = rimMap({ width: w, height: h, radius: r }, 0.16, density, [0, 0, 0, 0], 1.0);

    const insetPx = Math.round(r * (1 - Math.SQRT1_2) * density);
    const topRightNoEdge = alphaAt(noEdge, noEdge.columns - 1 - insetPx, insetPx);
    const topRightWithEdge = alphaAt(withEdge, withEdge.columns - 1 - insetPx, insetPx);
    expect(topRightWithEdge).toBeGreaterThan(topRightNoEdge);
    expect(topRightWithEdge).toBeGreaterThan(0);

    // initGlisseGlass sets [data-glisse-rim-edge] only when the bitmap can represent the parsed edge hairline.
    const { doc } = makeCanvasEnabledFakeDoc();
    const barParsed = doc.createElement("nav");
    barParsed.className = "tabbar glass glass-pill";
    barParsed.offsetWidth = 300;
    barParsed.offsetHeight = 62;
    const barUnknown = doc.createElement("div");
    barUnknown.className = "glass glass-pill";
    barUnknown.offsetWidth = 200;
    barUnknown.offsetHeight = 44;
    doc.body.append(barParsed, barUnknown);

    const origGcs = globalThis.getComputedStyle;
    globalThis.getComputedStyle = ((target: Element) =>
      ({
        borderTopLeftRadius: "9999px",
        getPropertyValue: (prop: string) => {
          if (prop === "--glass-rim-strength") return "0.16";
          if (prop === "--glass-rim-width") return "1px";
          if (prop === "--glass-inner-hairline") {
            return target === (barParsed as unknown as Element)
              ? "color(srgb 1 1 1 / 0.03)"
              : "oklch(0.95 0.01 250 / 0.03)";
          }
          return "";
        },
      }) as CSSStyleDeclaration) as typeof getComputedStyle;

    try {
      const handle = initGlisseGlass(doc as unknown as Document, { isReducedMotion: () => true });
      expect(barParsed.getAttribute("data-glisse-rim")).toBe("");
      expect(barParsed.getAttribute("data-glisse-rim-edge")).toBe("");
      expect(barUnknown.getAttribute("data-glisse-rim")).toBe("");
      expect(barUnknown.getAttribute("data-glisse-rim-edge")).toBeNull();
      handle.destroy();
    } finally {
      globalThis.getComputedStyle = origGcs;
    }
  });
});

describe("glisseSpring analytical integrator & zero-idle scheduler", () => {
  test("converges to target with zero velocity across underdamped, critically damped, and overdamped regimes", () => {
    const regimes: [string, number, number][] = [
      ["underdamped (touch release)", TOUCH_FEEL.release[0], TOUCH_FEEL.release[1]],
      ["underdamped (pointer press)", POINTER_FEEL.press[0], POINTER_FEEL.press[1]],
      ["critically damped", 400, 40],
      ["overdamped", 200, 45],
    ];

    for (const [_label, stiffness, damping] of regimes) {
      const s: SpringState = { value: 1, target: 1.12, velocity: 0, stiffness, damping };
      let settled = false;
      let steps = 0;
      for (; steps < 300; steps++) {
        if (stepSpring(s, 1 / 60)) {
          settled = true;
          break;
        }
      }
      expect(settled).toBe(true);
      expect(s.value).toBe(1.12);
      expect(s.velocity).toBe(0);
    }

    // Invalid parameters snap safely without NaN.
    const bad: SpringState = { value: 0, target: 1, velocity: Number.NaN, stiffness: -5, damping: 10 };
    expect(stepSpring(bad, 1 / 60)).toBe(true);
    expect(bad.value).toBe(1);
    expect(bad.velocity).toBe(0);
  });

  test("drives RAF until rest and stops idle loop; snaps immediately under reduced motion", () => {
    const origRaf = globalThis.requestAnimationFrame;
    const origCancel = globalThis.cancelAnimationFrame;
    let nextId = 1;
    const queue = new Map<number, FrameRequestCallback>();
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      const id = nextId++;
      queue.set(id, cb);
      return id;
    }) as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = ((id: number) => {
      queue.delete(id);
    }) as typeof cancelAnimationFrame;

    try {
      // Reduced motion: snaps immediately, 0 RAF scheduled.
      let reducedOut = 0;
      const reducedSpring = createSpring(1, 400, 28, (v) => {
        reducedOut = v;
      }, { isReducedMotion: () => true });
      reducedSpring.set(1.1);
      expect(reducedOut).toBe(1.1);
      expect(queue.size).toBe(0);
      expect(activeSpringCount()).toBe(0);

      // Normal motion: steps via RAF and reaches rest cleanly with 0 pending frames.
      let latest = 1;
      const spring = createSpring(1, POINTER_FEEL.release[0], POINTER_FEEL.release[1], (v) => {
        latest = v;
      }, { isReducedMotion: () => false });
      spring.set(1.1);
      expect(activeSpringCount()).toBe(1);
      expect(queue.size).toBe(1);

      let now = performance.now();
      for (let i = 0; i < 240 && queue.size > 0; i++) {
        now += 16.67;
        const batch = [...queue.entries()];
        queue.clear();
        for (const [, cb] of batch) cb(now);
      }

      expect(latest).toBe(1.1);
      expect(spring.velocity).toBe(0);
      expect(spring.moving).toBe(false);
      expect(activeSpringCount()).toBe(0);
      expect(queue.size).toBe(0);
    } finally {
      globalThis.requestAnimationFrame = origRaf;
      globalThis.cancelAnimationFrame = origCancel;
    }
  });
});

describe("initGlisseGlass lifecycle, rim caching, and interactive press", () => {
  test("renders and caches rim bitmaps, enforces cache cap, and cleans up on DOM removal and destroy", () => {
    const { doc, getDrawCount } = makeCanvasEnabledFakeDoc();

    // Two identically sized .glass-control pills share ONE cached bitmap.
    const pillA = doc.createElement("button");
    pillA.className = "glass glass-control glass-pill";
    pillA.offsetWidth = 44;
    pillA.offsetHeight = 44;

    const pillB = doc.createElement("button");
    pillB.className = "glass glass-control glass-pill";
    pillB.offsetWidth = 44;
    pillB.offsetHeight = 44;

    const staticPill = doc.createElement("span");
    staticPill.className = "gpill glass glass-pill";
    staticPill.offsetWidth = 120;
    staticPill.offsetHeight = 32;

    doc.body.append(pillA, pillB, staticPill);

    const handle = initGlisseGlass(doc as unknown as Document, {
      maxCacheEntries: 2,
      isReducedMotion: () => true,
    });

    expect(handle.trackedCount).toBe(3);
    // Only pillA and pillB are interactive; staticPill (.gpill.glass) is display-only.
    expect(handle.interactiveCount).toBe(2);
    expect(pillA.getAttribute("data-glisse-rim")).toBe("");
    expect(pillB.getAttribute("data-glisse-rim")).toBe("");
    expect(pillA.style["--glass-rim-image"]).toBe(pillB.style["--glass-rim-image"]);
    // 2 unique sizes rendered (44x44 once + 120x32 once).
    expect(getDrawCount()).toBe(2);
    expect(handle.cache.size).toBe(2);

    // Adding a 3rd distinct size evicts the oldest entry and keeps cache size <= maxCacheEntries (2).
    const pillC = doc.createElement("div");
    pillC.className = "tabbar glass glass-pill";
    pillC.offsetWidth = 300;
    pillC.offsetHeight = 62;
    doc.body.append(pillC);
    handle.scan();

    expect(handle.trackedCount).toBe(4);
    expect(handle.interactiveCount).toBe(3);
    expect(handle.cache.size).toBe(2);

    // Removing pillA from DOM cleans up its listeners, attributes, and tracked count.
    expect(pillA.total()).toBeGreaterThan(0);
    pillA.remove();
    handle.scan();
    expect(handle.trackedCount).toBe(3);
    expect(handle.interactiveCount).toBe(2);
    expect(pillA.total()).toBe(0);
    expect(pillA.getAttribute("data-glisse-rim")).toBeNull();
    expect(pillA.getAttribute("data-glisse-interactive")).toBeNull();

    // Full destroy cleans up every remaining tracked element and clears the cache.
    handle.destroy();
    expect(handle.trackedCount).toBe(0);
    expect(handle.interactiveCount).toBe(0);
    expect(handle.cache.size).toBe(0);
    expect(pillB.total()).toBe(0);
    expect(pillC.total()).toBe(0);
    expect(doc.defaultView.total()).toBe(0);
  });

  test("drives interactive press glow without stealing events and respects prefers-reduced-motion", () => {
    const { doc } = makeCanvasEnabledFakeDoc();
    const btn = doc.createElement("button");
    btn.className = "pane-back glass glass-control glass-pill";
    btn.offsetWidth = 44;
    btn.offsetHeight = 44;
    (btn as unknown as { getBoundingClientRect: () => DOMRect }).getBoundingClientRect = () =>
      ({ left: 10, top: 20, width: 44, height: 44, right: 54, bottom: 64, x: 10, y: 20, toJSON() {} }) as DOMRect;
    doc.body.append(btn);

    let reduced = true;
    const handle = initGlisseGlass(doc as unknown as Document, {
      isReducedMotion: () => reduced,
    });

    // Under reduced motion: press glow updates, preventDefault is NOT called, and NO spring scale/translate runs.
    const downReduced = new Event("pointerdown", { cancelable: true }) as PointerEvent;
    Object.assign(downReduced, { isPrimary: true, button: 0, pointerId: 1, pointerType: "mouse", clientX: 32, clientY: 42 });
    btn.dispatchEvent(downReduced);

    expect(downReduced.defaultPrevented).toBe(false);
    expect(btn.dataset.glassPressed).toBe("");
    expect(btn.style["--glass-press-x"]).toBe("50.00%");
    expect(btn.style["--glass-press-y"]).toBe("50.00%");
    expect(btn.style["--glass-press-alpha"]).toBe("1");
    expect(btn.style["scale"]).toBeUndefined();
    expect(activeSpringCount()).toBe(0);

    const upReduced = new Event("pointerup") as PointerEvent;
    Object.assign(upReduced, { pointerId: 1 });
    doc.defaultView.dispatchEvent(upReduced);
    expect(btn.dataset.glassPressed).toBeUndefined();
    expect(btn.style["--glass-press-alpha"]).toBe("0");

    // Verify press/drag flex math produces bounded stretch & pull toward drag direction.
    const [sx, sy, tx, ty] = computePressTarget({ width: 120, height: 44 }, 50, 22, 90, 22, POINTER_FEEL, true);
    expect(sx).toBeGreaterThan(1);
    expect(sx).toBeGreaterThan(sy);
    expect(tx).toBeGreaterThan(0);
    expect(ty).toBe(0);

    // Non-reduced motion with no RAF (Node) still cleans up cleanly on destroy.
    reduced = false;
    handle.destroy();
    expect(activeSpringCount()).toBe(0);
  });

  test("never applies spring scale or translate transforms to multi-control containers while preserving leaf button spring", () => {
    const origRaf = globalThis.requestAnimationFrame;
    const origCancel = globalThis.cancelAnimationFrame;
    let nextId = 1;
    const queue = new Map<number, FrameRequestCallback>();
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      const id = nextId++;
      queue.set(id, cb);
      return id;
    }) as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = ((id: number) => {
      queue.delete(id);
    }) as typeof cancelAnimationFrame;

    const { doc } = makeCanvasEnabledFakeDoc();
    const tabbar = doc.createElement("nav");
    tabbar.className = "tabbar glass glass-pill";
    tabbar.offsetWidth = 358;
    tabbar.offsetHeight = 62;
    const tabSettings = doc.createElement("button");
    tabSettings.textContent = "Settings";
    tabbar.append(tabSettings);

    const capsule = doc.createElement("div");
    capsule.className = "capsule glass glass-control glass-pill";
    capsule.offsetWidth = 150;
    capsule.offsetHeight = 44;
    const capBtn = doc.createElement("button");
    capsule.append(capBtn);

    const leafBtn = doc.createElement("button");
    leafBtn.className = "pane-back glass glass-control glass-pill";
    leafBtn.offsetWidth = 44;
    leafBtn.offsetHeight = 44;

    doc.body.append(tabbar, capsule, leafBtn);

    try {
      const handle = initGlisseGlass(doc as unknown as Document, {
        isReducedMotion: () => false,
      });

      // Press on tabbar Settings child: visual glow activates, ZERO scale/translate or springs on container.
      const downTab = new Event("pointerdown", { cancelable: true, bubbles: true }) as PointerEvent;
      Object.assign(downTab, { isPrimary: true, button: 0, pointerId: 1, pointerType: "mouse", clientX: 247, clientY: 737 });
      tabSettings.dispatchEvent(downTab);

      expect(tabbar.dataset.glassPressed).toBe("");
      expect(tabbar.style["--glass-press-alpha"]).toBe("1");
      expect(tabbar.style["scale"]).toBeUndefined();
      expect(tabbar.style["translate"]).toBeUndefined();
      expect(activeSpringCount()).toBe(0);
      expect(queue.size).toBe(0);

      const upTab = new Event("pointerup") as PointerEvent;
      Object.assign(upTab, { pointerId: 1 });
      doc.defaultView.dispatchEvent(upTab);
      expect(tabbar.dataset.glassPressed).toBeUndefined();

      // Press on .capsule.glass.glass-control container: ZERO scale/translate or springs on container.
      const downCap = new Event("pointerdown", { cancelable: true, bubbles: true }) as PointerEvent;
      Object.assign(downCap, { isPrimary: true, button: 0, pointerId: 2, pointerType: "mouse", clientX: 20, clientY: 20 });
      capBtn.dispatchEvent(downCap);
      expect(capsule.dataset.glassPressed).toBe("");
      expect(capsule.style["scale"]).toBeUndefined();
      expect(capsule.style["translate"]).toBeUndefined();
      expect(activeSpringCount()).toBe(0);
      const upCap = new Event("pointerup") as PointerEvent;
      Object.assign(upCap, { pointerId: 2 });
      doc.defaultView.dispatchEvent(upCap);

      // Press on leaf <button class="glass glass-control">: centered spring scale >= 1 DOES run.
      const downLeaf = new Event("pointerdown", { cancelable: true }) as PointerEvent;
      Object.assign(downLeaf, { isPrimary: true, button: 0, pointerId: 3, pointerType: "mouse", clientX: 22, clientY: 22 });
      leafBtn.dispatchEvent(downLeaf);
      expect(leafBtn.dataset.glassPressed).toBe("");
      expect(activeSpringCount()).toBeGreaterThan(0);

      // Step one frame and confirm centered scale >= 1 with 0 translation.
      const firstBatch = [...queue.entries()];
      queue.clear();
      const t = performance.now() + 32;
      for (const [, cb] of firstBatch) cb(t);
      expect(leafBtn.style["scale"]).toBeDefined();
      const [sxStr, syStr] = leafBtn.style["scale"]!.split(" ");
      expect(Number(sxStr)).toBeGreaterThan(1);
      expect(Number(syStr)).toBeGreaterThan(1);
      expect(leafBtn.style["translate"]).toBe("0.00px 0.00px");

      handle.destroy();
      expect(activeSpringCount()).toBe(0);
    } finally {
      globalThis.requestAnimationFrame = origRaf;
      globalThis.cancelAnimationFrame = origCancel;
    }
  });

  test("recovers cleanly from throwing toDataURL and data:, sentinel without aborting startup or stripping CSS fallback", () => {
    // Case 1: throwing toDataURL() must not abort initGlisseGlass or attach [data-glisse-rim].
    {
      const doc = new FakeDocument();
      const origCreate = doc.createElement.bind(doc);
      doc.createElement = (tag: string) => {
        const el = origCreate(tag);
        if (tag === "canvas") {
          Object.assign(el, {
            width: 0,
            height: 0,
            getContext: () => ({
              fillStyle: "",
              createImageData: (w: number, h: number) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
              putImageData: () => {},
            }),
            toDataURL: () => {
              throw new Error("SecurityError: canvas tainted");
            },
          });
        }
        return el;
      };
      Object.assign(doc, {
        querySelectorAll: (selector: string) => {
          const parts = selector.split(",").map((s) => s.trim()).filter(Boolean);
          return doc.body.all().filter((n) => n !== doc.body && parts.some((p) => n.matches(p)));
        },
      });

      const bar = doc.createElement("nav");
      bar.className = "tabbar glass glass-pill";
      bar.offsetWidth = 300;
      bar.offsetHeight = 62;
      doc.body.append(bar);

      let handle!: ReturnType<typeof initGlisseGlass>;
      expect(() => {
        handle = initGlisseGlass(doc as unknown as Document, { isReducedMotion: () => true });
      }).not.toThrow();
      expect(handle.trackedCount).toBe(1);
      expect(bar.getAttribute("data-glisse-rim")).toBeNull();
      expect(bar.style["--glass-rim-image"]).toBeUndefined();
      handle.destroy();
    }

    // Case 2: "data:," sentinel must leave [data-glisse-rim] unset, and clear any prior stale rim on repaint failure.
    {
      const doc = new FakeDocument();
      const origCreate = doc.createElement.bind(doc);
      let encoderMode: "empty" | "ok" = "empty";
      doc.createElement = (tag: string) => {
        const el = origCreate(tag);
        if (tag === "canvas") {
          Object.assign(el, {
            width: 0,
            height: 0,
            getContext: () => ({
              fillStyle: "",
              createImageData: (w: number, h: number) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
              putImageData: () => {},
            }),
            toDataURL: () =>
              encoderMode === "empty"
                ? "data:,"
                : "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk",
          });
        }
        return el;
      };
      Object.assign(doc, {
        querySelectorAll: (selector: string) => {
          const parts = selector.split(",").map((s) => s.trim()).filter(Boolean);
          return doc.body.all().filter((n) => n !== doc.body && parts.some((p) => n.matches(p)));
        },
      });

      const bar = doc.createElement("nav");
      bar.className = "tabbar glass glass-pill";
      bar.offsetWidth = 300;
      bar.offsetHeight = 62;
      doc.body.append(bar);

      const handle = initGlisseGlass(doc as unknown as Document, { isReducedMotion: () => true });
      expect(bar.getAttribute("data-glisse-rim")).toBeNull();
      expect(bar.style["--glass-rim-image"]).toBeUndefined();

      // Succeeds when encoder returns valid PNG, then clears cleanly if a later size fails encoding.
      encoderMode = "ok";
      handle.repaintAll();
      expect(bar.getAttribute("data-glisse-rim")).toBe("");
      expect(bar.style["--glass-rim-image"]).toContain("data:image/png;base64,");

      encoderMode = "empty";
      bar.offsetWidth = 340;
      handle.repaintAll();
      expect(bar.getAttribute("data-glisse-rim")).toBeNull();
      expect(bar.style["--glass-rim-image"]).toBeUndefined();
      handle.destroy();
    }
  });

  test("ignores unrelated non-glass DOM mutations without rescanning the document", async () => {
    const origMO = globalThis.MutationObserver;
    let observerCallback: MutationCallback | null = null;
    class FakeMutationObserver {
      constructor(cb: MutationCallback) {
        observerCallback = cb;
      }
      observe() {}
      disconnect() {}
      takeRecords() { return []; }
    }
    globalThis.MutationObserver = FakeMutationObserver as unknown as typeof MutationObserver;

    const { doc } = makeCanvasEnabledFakeDoc();
    let queryCount = 0;
    const baseQsa = (doc as unknown as { querySelectorAll: (s: string) => FakeElement[] }).querySelectorAll;
    Object.assign(doc, {
      querySelectorAll: (selector: string) => {
        queryCount++;
        return baseQsa(selector);
      },
    });

    const bar = doc.createElement("nav");
    bar.className = "tabbar glass glass-pill";
    bar.offsetWidth = 300;
    bar.offsetHeight = 62;
    doc.body.append(bar);

    try {
      const handle = initGlisseGlass(doc as unknown as Document, { isReducedMotion: () => true });
      const afterInitQueries = queryCount;
      expect(observerCallback).not.toBeNull();

      // Unrelated DOM insertion and unrelated class toggle must NOT trigger document-wide querySelectorAll.
      const chatRow = doc.createElement("div");
      chatRow.className = "chat-message";
      doc.body.append(chatRow);
      observerCallback!(
        [
          { type: "childList", target: doc.body, addedNodes: [chatRow], removedNodes: [] } as unknown as MutationRecord,
          { type: "attributes", target: chatRow, attributeName: "class", addedNodes: [], removedNodes: [] } as unknown as MutationRecord,
        ],
        {} as MutationObserver,
      );
      await Promise.resolve();
      expect(queryCount).toBe(afterInitQueries);

      // Adding a new glass element incrementally attaches it without a full document rescan.
      const newBtn = doc.createElement("button");
      newBtn.className = "gnew glass glass-control glass-pill";
      newBtn.offsetWidth = 44;
      newBtn.offsetHeight = 44;
      doc.body.append(newBtn);
      observerCallback!(
        [{ type: "childList", target: doc.body, addedNodes: [newBtn], removedNodes: [] } as unknown as MutationRecord],
        {} as MutationObserver,
      );
      await Promise.resolve();
      expect(queryCount).toBe(afterInitQueries);
      expect(handle.trackedCount).toBe(2);
      expect(newBtn.getAttribute("data-glisse-rim")).toBe("");

      handle.destroy();
    } finally {
      globalThis.MutationObserver = origMO;
    }
  });

  test("includes verbatim 0kzh/glisse MIT license notice in third_party/glisse/LICENSE and preserved source banner", () => {
    const licenseFile = readFileSync(resolve(rootDir, "third_party/glisse/LICENSE"), "utf8");
    const rimSrc = readFileSync(resolve(rootDir, "src/glisseRim.ts"), "utf8");

    expect(licenseFile).toContain("Copyright (c) 2026 Kelvin Zhang");
    expect(licenseFile).toContain("Permission is hereby granted, free of charge, to any person obtaining a copy");
    expect(licenseFile).toContain('THE SOFTWARE IS PROVIDED "AS IS"');

    // Legal banner uses /*! @license ... */ so production bundlers preserve it in dist/ and dist-web/.
    expect(rimSrc).toMatch(/^\/\*![\s\S]*Copyright \(c\) 2026 Kelvin Zhang[\s\S]*Permission is hereby granted, free of charge[\s\S]*\*\//);
  });
});

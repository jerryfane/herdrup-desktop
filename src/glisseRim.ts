/*!
 * @license 0kzh/glisse — MIT License
 *
 * Copyright (c) 2026 Kelvin Zhang
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

/**
 * Directional Liquid Glass rim lighting (iOS 26.1 `.glassEffect()` SDF math)
 * and strict LRU rim-bitmap cache.
 *
 * Ported from `0kzh/glisse` (`src/internal/lens.ts` and `src/internal/refraction.ts`).
 * Full license copy in `third_party/glisse/LICENSE`.
 * Pure TypeScript, zero React, zero DOM required for the SDF/bitmap math.
 */

/** Default iOS 26.1 directional rim thickness in CSS px. */
export const DEFAULT_RIM_WIDTH = 1.22;

/** Default subtle inner edge hairline thickness under the rim light in CSS px. */
export const DEFAULT_EDGE_WIDTH = 0.5;

/** Default maximum number of cached rim bitmaps in the LRU cache. */
export const DEFAULT_RIM_CACHE_CAP = 128;

/** Geometry of a rounded-rectangle / superellipse glass surface, in CSS px. */
export interface RimShape {
  width: number;
  height: number;
  radius: number;
  /** Superellipse corner exponent (`2` = circular arc, `4` = squircle). Defaults to `2`. */
  exponent?: number;
}

/** Signed distance and positive-quadrant outward normal against a shape's edge. */
export interface Edge {
  /** Signed distance outside the edge; negative inside. */
  distance: number;
  /** Outward normal X component in the positive quadrant, `[0, 1]`. */
  x: number;
  /** Outward normal Y component in the positive quadrant, `[0, 1]`. */
  y: number;
}

/** An sRGB colour (channels 0–255) with alpha in `[0, 1]`. */
export type Colour = readonly [number, number, number, number];

/** RGBA pixel buffer produced by `rimMap`. */
export interface RimBitmap {
  columns: number;
  rows: number;
  data: Uint8ClampedArray;
}

/** Inputs used to derive a quantized LRU cache key for a rim bitmap. */
export interface RimCacheKeyParams {
  width: number;
  height: number;
  radius: number;
  exponent?: number;
  shine: number;
  rimWidth: number;
  dpr: number;
  edge?: Colour;
}

/** Strict least-recently-used cache with bounded capacity. */
export interface RimCache<V = string> {
  readonly maxEntries: number;
  readonly size: number;
  get(key: string): V | undefined;
  set(key: string, value: V): void;
  has(key: string): boolean;
  delete(key: string): boolean;
  clear(): void;
  keys(): IterableIterator<string>;
}

const TRANSPARENT: Colour = [0, 0, 0, 0];

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function sanitizeExponent(exponent: number): number {
  if (!Number.isFinite(exponent) || exponent <= 0) return 2;
  return clamp(exponent, 0.5, 16);
}

/**
 * Superellipse corner signed distance & outward normal for `(x, y)` measured from the
 * corner's centre with `x > 0`, `y > 0`, and `radius > 0`.
 * Ported from `0kzh/glisse` (`src/internal/lens.ts`).
 */
function squarer(x: number, y: number, radius: number, exponent: number, edge: Edge): void {
  const most = Math.max(x, y);
  const across = x / most;
  const down = y / most;
  const level = most * (across ** exponent + down ** exponent) ** (1 / exponent);
  const nx = across ** (exponent - 1);
  const ny = down ** (exponent - 1);
  const length = Math.hypot(nx, ny) || 1;
  const slope = length / ((level / most) ** (exponent - 1) || 1);
  const depth = radius - level;
  const eased = depth > 0 ? slope + ((1 - slope) * depth) / radius : slope;
  edge.distance = -Math.min(radius, depth / (eased || 1));
  edge.x = nx / length;
  edge.y = ny / length;
}

/**
 * Computes signed distance and positive-quadrant outward normal for `(x, y)` relative to
 * a rounded rectangle centred at the origin.
 * Ported from `0kzh/glisse` (`src/internal/lens.ts`).
 */
export function edgeOf(
  x: number,
  y: number,
  halfWidth: number,
  halfHeight: number,
  radius: number,
  exponent: number,
  edge: Edge,
): void {
  const hw = Number.isFinite(halfWidth) && halfWidth > 0 ? halfWidth : 0;
  const hh = Number.isFinite(halfHeight) && halfHeight > 0 ? halfHeight : 0;
  const r = clamp(Number.isFinite(radius) ? radius : 0, 0, Math.min(hw, hh));
  const qx = Math.abs(x) - hw + r;
  const qy = Math.abs(y) - hh + r;

  if (qx > 0 && qy > 0) {
    const exp = sanitizeExponent(exponent);
    if (exp === 2 || r <= 0) {
      const length = Math.hypot(qx, qy);
      edge.distance = length - r;
      edge.x = length > 0 ? qx / length : 0;
      edge.y = length > 0 ? qy / length : 0;
    } else {
      squarer(qx, qy, r, exp, edge);
    }
  } else if (qx > qy) {
    edge.distance = qx - r;
    edge.x = 1;
    edge.y = 0;
  } else {
    edge.distance = qy - r;
    edge.x = 0;
    edge.y = 1;
  }
}

/**
 * Generates an iOS 26.1 directional specular rim + subtle inner edge bitmap for a rounded
 * rectangle / superellipse glass surface.
 *
 * Light arrives from top-left and reflects at bottom-right (peaking at √2 width on those
 * two corners and fading cleanly across top-right and bottom-left). Interior pixels further
 * in than the rim band are skipped via a row fast-path so large capsules render in < 1 ms.
 *
 * Ported from `0kzh/glisse` (`src/internal/refraction.ts`), extended with configurable
 * `rimWidth` so `--glass-rim-width` presets map 1:1.
 */
export function rimMap(
  shape: RimShape,
  shine: number,
  density = 1,
  edge: Colour = TRANSPARENT,
  rimWidth = DEFAULT_RIM_WIDTH,
  edgeWidth = DEFAULT_EDGE_WIDTH,
): RimBitmap {
  const width = Number.isFinite(shape.width) && shape.width > 0 ? shape.width : 0;
  const height = Number.isFinite(shape.height) && shape.height > 0 ? shape.height : 0;
  const safeDensity = clamp(Number.isFinite(density) ? density : 1, 0.5, 3);

  if (width <= 0 || height <= 0) {
    return { columns: 1, rows: 1, data: new Uint8ClampedArray(4) };
  }

  const columns = Math.max(1, Math.round(width * safeDensity));
  const rows = Math.max(1, Math.round(height * safeDensity));
  const data = new Uint8ClampedArray(columns * rows * 4);

  const safeShine = clamp(Number.isFinite(shine) ? shine : 0, 0, 1);
  const safeRimWidth = clamp(Number.isFinite(rimWidth) ? rimWidth : DEFAULT_RIM_WIDTH, 0, 16);
  const safeEdgeWidth = clamp(Number.isFinite(edgeWidth) ? edgeWidth : DEFAULT_EDGE_WIDTH, 0, 4);
  const edgeR = clamp(Number.isFinite(edge[0]) ? edge[0] : 0, 0, 255);
  const edgeG = clamp(Number.isFinite(edge[1]) ? edge[1] : 0, 0, 255);
  const edgeB = clamp(Number.isFinite(edge[2]) ? edge[2] : 0, 0, 255);
  const edgeA = clamp(Number.isFinite(edge[3]) ? edge[3] : 0, 0, 1);

  if ((safeShine <= 0 || safeRimWidth <= 0) && (edgeA <= 0 || safeEdgeWidth <= 0)) {
    return { columns, rows, data };
  }

  const halfWidth = width / 2;
  const halfHeight = height / 2;
  const corner = clamp(Number.isFinite(shape.radius) ? shape.radius : 0, 0, Math.min(halfWidth, halfHeight));
  const exponent = sanitizeExponent(shape.exponent ?? 2);
  const half = 0.5 / safeDensity;
  const at: Edge = { distance: 0, x: 0, y: 0 };

  const reach = Math.max(2 * safeRimWidth, safeEdgeWidth);
  const band = reach + 2 / safeDensity;

  for (let row = 0; row < rows; row++) {
    const y = ((row + 0.5) / rows) * height - halfHeight;
    const down = halfHeight - Math.abs(y);
    // Fast-path: skip interior pixels further in than the rim band on rows clear of top/bottom edges.
    const inner = down > band ? halfWidth - Math.max(band, down < corner ? corner : 0) : 0;
    const from = inner > 0 ? Math.ceil(((halfWidth - inner) / width) * columns) : columns;
    const to = columns - from;

    for (let column = 0; column < columns; column++) {
      if (column === from && to > from) column = to;
      const x = ((column + 0.5) / columns) * width - halfWidth;
      edgeOf(x, y, halfWidth, halfHeight, corner, exponent, at);
      const depth = -at.distance;
      if (depth < -half || depth > reach) continue;

      // Nearest edge's outward normal.
      const nx = Math.sign(x) * at.x;
      const ny = Math.sign(y) * at.y;
      // 1 along lit sides, √2 at top-left & bottom-right corners, 0 at top-right & bottom-left.
      const facing = Math.abs(nx + ny);
      const effRim = safeRimWidth * Math.sqrt(Math.max(1, facing));
      const along = effRim > 0 ? Math.max(0, depth) / effRim : 1;

      // Anti-aliased pixel coverage of the shape and the subtle inner edge line.
      const cover = clamp((depth + half) * safeDensity, 0, 1);
      const lined =
        safeEdgeWidth > 0
          ? clamp((Math.min(safeEdgeWidth, depth + half) - Math.max(0, depth - half)) * safeDensity, 0, 1)
          : 0;
      const light =
        along < 1 && safeShine > 0
          ? safeShine * Math.min(1, facing) ** 1.5 * (1 - along ** 1.5) * cover
          : 0;
      const line = edgeA * lined * (1 - light);
      const alpha = light + line;
      if (alpha <= 0) continue;

      const i = (row * columns + column) * 4;
      data[i] = Math.round((255 * light + edgeR * line) / alpha);
      data[i + 1] = Math.round((255 * light + edgeG * line) / alpha);
      data[i + 2] = Math.round((255 * light + edgeB * line) / alpha);
      data[i + 3] = Math.round(255 * alpha);
    }
  }

  return { columns, rows, data };
}

/** Quantizes rim parameters into a deterministic cache key so identically sized controls share one bitmap. */
export function makeRimCacheKey(params: RimCacheKeyParams): string {
  const w = Math.max(1, Math.round(Number.isFinite(params.width) ? params.width : 0));
  const h = Math.max(1, Math.round(Number.isFinite(params.height) ? params.height : 0));
  const r = Math.round(clamp(Number.isFinite(params.radius) ? params.radius : 0, 0, Math.min(w, h) / 2) * 2) / 2;
  const exp = Math.round(sanitizeExponent(params.exponent ?? 2) * 10) / 10;
  const shine = Math.round(clamp(Number.isFinite(params.shine) ? params.shine : 0, 0, 1) * 1000) / 1000;
  const rw = Math.round(clamp(Number.isFinite(params.rimWidth) ? params.rimWidth : DEFAULT_RIM_WIDTH, 0, 16) * 100) / 100;
  const dpr = Math.round(clamp(Number.isFinite(params.dpr) ? params.dpr : 1, 0.5, 3) * 100) / 100;
  const e = params.edge ?? TRANSPARENT;
  const edgeKey =
    e[3] > 0
      ? `${Math.round(e[0])},${Math.round(e[1])},${Math.round(e[2])},${Math.round(clamp(e[3], 0, 1) * 1000) / 1000}`
      : "0";
  return `${w}x${h}|r${r}|e${exp}|s${shine}|rw${rw}|d${dpr}|c${edgeKey}`;
}

/** Creates a strict LRU cache bounded to `maxEntries` (default 128). */
export function createRimCache<V = string>(
  maxEntries = DEFAULT_RIM_CACHE_CAP,
  onEvict?: (value: V, key: string) => void,
): RimCache<V> {
  const cap = Math.max(1, Math.floor(Number.isFinite(maxEntries) ? maxEntries : DEFAULT_RIM_CACHE_CAP));
  const map = new Map<string, V>();

  return {
    get maxEntries() {
      return cap;
    },
    get size() {
      return map.size;
    },
    get(key: string): V | undefined {
      if (!map.has(key)) return undefined;
      const value = map.get(key)!;
      map.delete(key);
      map.set(key, value);
      return value;
    },
    set(key: string, value: V): void {
      if (map.has(key)) {
        map.delete(key);
      }
      map.set(key, value);
      while (map.size > cap) {
        const oldestKey = map.keys().next().value;
        if (oldestKey === undefined) break;
        const oldestVal = map.get(oldestKey)!;
        map.delete(oldestKey);
        onEvict?.(oldestVal, oldestKey);
      }
    },
    has(key: string): boolean {
      return map.has(key);
    },
    delete(key: string): boolean {
      return map.delete(key);
    },
    clear(): void {
      if (onEvict) {
        for (const [k, v] of map) onEvict(v, k);
      }
      map.clear();
    },
    keys(): IterableIterator<string> {
      return map.keys();
    },
  };
}

function parseUnitValue(token: string): number {
  const lower = token.trim().toLowerCase();
  if (!lower) return Number.NaN;
  if (lower === "none") return 0;
  if (lower.endsWith("%")) {
    const n = Number(lower.slice(0, -1));
    return Number.isFinite(n) ? n / 100 : Number.NaN;
  }
  const n = Number(lower);
  return Number.isFinite(n) ? n : Number.NaN;
}

function parseRgbChannel(token: string): number {
  const lower = token.trim().toLowerCase();
  if (!lower) return Number.NaN;
  if (lower === "none") return 0;
  if (lower.endsWith("%")) {
    const n = Number(lower.slice(0, -1));
    return Number.isFinite(n) ? (n / 100) * 255 : Number.NaN;
  }
  const n = Number(lower);
  return Number.isFinite(n) ? n : Number.NaN;
}

function parseDirectCssColour(value: string): Colour | null {
  const trimmed = value.trim();
  const lower = trimmed.toLowerCase();
  if (!trimmed || lower === "transparent" || lower === "none") return TRANSPARENT;

  if (trimmed.startsWith("#")) {
    const hex = trimmed.slice(1);
    if (hex.length === 3 || hex.length === 4) {
      if (!/^[0-9a-f]+$/i.test(hex)) return null;
      const r = parseInt(hex[0]! + hex[0]!, 16);
      const g = parseInt(hex[1]! + hex[1]!, 16);
      const b = parseInt(hex[2]! + hex[2]!, 16);
      const a = hex.length === 4 ? parseInt(hex[3]! + hex[3]!, 16) / 255 : 1;
      if ([r, g, b, a].every(Number.isFinite)) return [r, g, b, a];
    } else if (hex.length === 6 || hex.length === 8) {
      if (!/^[0-9a-f]+$/i.test(hex)) return null;
      const r = parseInt(hex.slice(0, 2), 16);
      const g = parseInt(hex.slice(2, 4), 16);
      const b = parseInt(hex.slice(4, 6), 16);
      const a = hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1;
      if ([r, g, b, a].every(Number.isFinite)) return [r, g, b, a];
    }
    return null;
  }

  // CSS Color Level 4 `color(srgb r g b)` / `color(srgb r g b / a)` (Chromium & WebKit Canvas2D
  // serialization for `color-mix(in srgb, ...)`).
  const srgbMatch = /^color\(\s*srgb\s+([^/]+?)(?:\s*\/\s*([^)]+?))?\s*\)$/i.exec(trimmed);
  if (srgbMatch) {
    const chTokens = srgbMatch[1]!.trim().split(/\s+/).filter(Boolean);
    if (chTokens.length === 3) {
      const r = parseUnitValue(chTokens[0]!);
      const g = parseUnitValue(chTokens[1]!);
      const b = parseUnitValue(chTokens[2]!);
      const a = srgbMatch[2] !== undefined ? parseUnitValue(srgbMatch[2]!) : 1;
      if ([r, g, b, a].every(Number.isFinite)) {
        return [
          clamp(r * 255, 0, 255),
          clamp(g * 255, 0, 255),
          clamp(b * 255, 0, 255),
          clamp(a, 0, 1),
        ];
      }
    }
    return null;
  }

  const rgbMatch = /^rgba?\(\s*(.+?)\s*\)$/i.exec(trimmed);
  if (rgbMatch) {
    const body = rgbMatch[1]!;
    let chTokens: string[];
    let alphaToken: string | undefined;
    if (body.includes(",")) {
      const parts = body.split(",").map((s) => s.trim());
      if (parts.length !== 3 && parts.length !== 4) return null;
      chTokens = parts.slice(0, 3);
      alphaToken = parts[3];
    } else {
      const slashParts = body.split("/");
      if (slashParts.length > 2) return null;
      chTokens = slashParts[0]!.trim().split(/\s+/).filter(Boolean);
      if (chTokens.length !== 3) return null;
      alphaToken = slashParts[1]?.trim();
    }
    const r = parseRgbChannel(chTokens[0]!);
    const g = parseRgbChannel(chTokens[1]!);
    const b = parseRgbChannel(chTokens[2]!);
    const a = alphaToken !== undefined ? parseUnitValue(alphaToken) : 1;
    if ([r, g, b, a].every(Number.isFinite)) {
      return [clamp(r, 0, 255), clamp(g, 0, 255), clamp(b, 0, 255), clamp(a, 0, 1)];
    }
    return null;
  }

  return null;
}

/**
 * Parses a CSS colour string to `[r, g, b, a]`, or returns `null` when a non-empty,
 * non-transparent value cannot be resolved (so callers can preserve CSS fallbacks).
 * Supports `#hex`, `rgb()` / `rgba()` (comma and space/slash syntax), CSS Color Level 4
 * `color(srgb r g b / a)`, and falls back to Canvas2D's native CSS colour parser
 * (supporting `color-mix(...)`, `oklch(...)`, etc.) when `context` is available.
 */
export function parseCssColour(cssValue: string, context?: CanvasRenderingContext2D | null): Colour | null {
  const trimmed = cssValue.trim();
  const direct = parseDirectCssColour(trimmed);
  if (direct !== null) return direct;

  if (context) {
    try {
      const sentinel = "#010203";
      context.fillStyle = sentinel;
      context.fillStyle = trimmed;
      const resolved = String(context.fillStyle);
      if (resolved && resolved !== sentinel) {
        return parseDirectCssColour(resolved);
      }
    } catch {
      return null;
    }
  }

  return null;
}

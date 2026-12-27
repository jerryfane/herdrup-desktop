import type { ChartModel } from "./chatChartParse";

// Pure layout engine (no DOM) for all 9 chart types in SPEC-charts.md.
// Outputs SVG primitives + HitTargets + accessibility summary. No side effects, deterministic.

export const CHART_COLORS = {
  brand: "var(--color-brand, #7a6ff0)",
  palette: [
    "var(--color-brand, #7a6ff0)",
    "#a79ff5",
    "#5a6194",
    "#383e66",
  ],
  quietBar: "#454b75",
  grid: "var(--color-hairline-quiet, #232742)",
  axis: "var(--color-hairline, #2e3358)",
  text: "var(--color-text, #eef0f7)",
  textDim: "var(--color-text-dim, #99a0bc)",
  textFaint: "var(--color-text-faint, #666d91)",
  surfaceRaised: "var(--color-surface-raised, #262a45)",
  ground: "var(--color-ground-machine, #0b0d1c)",
  onAccent: "var(--color-on-accent, #ffffff)",
} as const;

export function seriesColor(index: number): { color: string; opacity: number } {
  const palette = CHART_COLORS.palette;
  return {
    color: palette[index % palette.length]!,
    opacity: index >= palette.length ? 0.55 : 1,
  };
}

export type SvgPrimitive =
  | {
      kind: "path";
      d: string;
      fill?: string;
      stroke?: string;
      strokeWidth?: number;
      strokeDasharray?: string;
      strokeLinecap?: "round" | "butt" | "square";
      opacity?: number;
    }
  | {
      kind: "rect";
      x: number;
      y: number;
      width: number;
      height: number;
      rx?: number;
      fill?: string;
      stroke?: string;
      strokeWidth?: number;
      opacity?: number;
    }
  | {
      kind: "circle";
      cx: number;
      cy: number;
      r: number;
      fill?: string;
      stroke?: string;
      strokeWidth?: number;
      opacity?: number;
    }
  | {
      kind: "text";
      x: number;
      y: number;
      text: string;
      fill: string;
      anchor?: "start" | "middle" | "end";
      size?: number;
      weight?: number;
      halo?: boolean;
      opacity?: number;
    };

export interface ChartHitTarget {
  x: number;
  y: number;
  rect?: { x: number; y: number; width: number; height: number };
  guideX?: number;
  label: string;
  items: Array<{ name: string; value: string; color: string }>;
}

export interface ChartLegendItem {
  name: string;
  color: string;
  opacity?: number;
}

export interface ChartLayout {
  width: number;
  height: number;
  primitives: SvgPrimitive[];
  hits: ChartHitTarget[];
  legend: ChartLegendItem[];
  summary: string;
}

/** Width of `text` in px in Geist at `size` px, from the font's advances (tabular digits, letters
 *  rounded up by class). `weight` 600 is a little wider. */
export function estimateTextWidth(text: string, size = 13, weight = 400): number {
  const bold = weight >= 600;
  let units = 0;
  for (const ch of text) {
    if (ch >= "0" && ch <= "9") units += bold ? 0.625 : 0.6;
    else if (".,'|!".includes(ch)) units += 0.24;
    else if ("ijlI:; ()".includes(ch)) units += 0.3;
    else if ("frt-".includes(ch)) units += 0.43;
    else if ("w%".includes(ch)) units += 0.84;
    else if ("mMW@".includes(ch)) units += 0.94;
    else if (ch >= "A" && ch <= "Z") units += 0.71;
    else units += bold ? 0.63 : 0.6;
  }
  return units * size;
}

export function truncateText(text: string, maxPx: number, size = 13, weight = 400): string {
  if (maxPx <= 0) return "";
  if (estimateTextWidth(text, size, weight) <= maxPx) return text;
  const ell = "…";
  const ellW = estimateTextWidth(ell, size, weight);
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (estimateTextWidth(text.slice(0, mid), size, weight) + ellW <= maxPx) lo = mid;
    else hi = mid - 1;
  }
  return lo > 0 ? text.slice(0, lo).trimEnd() + ell : ell;
}

interface ValueLabel {
  value: number;
  fmt: ValueFormat;
  maxPx: number;
  weight: number;
  size: number;
}

/** Texts for values drawn above bars. A number is never cut or rounded to a whole one, since it
 *  would read as another value: all in full, if needed in smaller digits; else all with k or M (one decimal);
 *  else only those that fit. The readout still has every exact value. */
function fitValueLabels(labels: ValueLabel[]): Array<{ text: string; size: number } | null> {
  const smallest = 12;
  const full = labels.map((l) => formatNum(l.value, l.fmt));
  const short = labels.map((l) => formatNum(l.value, l.fmt, true));
  const fits = (l: ValueLabel, text: string, size: number) => estimateTextWidth(text, size, l.weight) <= l.maxPx;
  for (const texts of [full, short]) {
    for (const max of [Infinity, 13, smallest]) {
      if (labels.every((l, i) => fits(l, texts[i]!, Math.min(max, l.size)))) {
        return labels.map((l, i) => ({ text: texts[i]!, size: Math.min(max, l.size) }));
      }
    }
  }
  return labels.map((l, i) => (fits(l, short[i]!, smallest) ? { text: short[i]!, size: smallest } : null));
}

interface ValueFormat {
  prefix: string;
  suffix: string;
  /** Maximum fraction digits written in the column (never used as padding unless uniform). */
  maxDecimals: number | null;
  /** Uniform fraction digits written by every non-gap cell in the column, else null. */
  uniformDecimals: number | null;
}

interface ChartFormats {
  cols: ValueFormat[];
  shared: ValueFormat;
}

const MAX_FORMAT_DECIMALS = 10;

/** Counts fractional digits in a raw numeric cell using the same separator rules as
 *  `parseChartNumber` (so `12,480` has 0 decimals while `$0.003` and `1.234` have 3). */
function countDecimalDigits(raw: string): number {
  let s = raw.trim();
  s = s.replace(/^[+\-−]\s*/, "");
  s = s.replace(/^[€$£¥]\s*/, "");
  s = s.replace(/^[+\-−]\s*/, "");
  s = s.replace(/\s*(?:%|[€$£¥])$/, "");
  s = s.replace(/[\s\u00a0\u202f]+/g, "");
  if (!s || !/^\d[\d.,]*$/.test(s)) return 0;

  const commas = (s.match(/,/g) ?? []).length;
  const dots = (s.match(/\./g) ?? []).length;
  if (commas > 0 && dots > 0) {
    const lastSep = Math.max(s.lastIndexOf(","), s.lastIndexOf("."));
    return Math.min(MAX_FORMAT_DECIMALS, s.length - lastSep - 1);
  }
  if (commas > 1 || dots > 1) return 0;
  if (commas === 1) {
    const [head, tail] = s.split(",") as [string, string];
    if (/^\d{1,3}$/.test(head) && /^\d{3}$/.test(tail)) return 0;
    return Math.min(MAX_FORMAT_DECIMALS, tail.length);
  }
  if (dots === 1) {
    const [, tail] = s.split(".") as [string, string];
    return Math.min(MAX_FORMAT_DECIMALS, tail.length);
  }
  return 0;
}

function decimalPlacesOfNumber(abs: number): number {
  if (!Number.isFinite(abs) || Number.isInteger(abs)) return 0;
  const s = Number(abs.toPrecision(12)).toString();
  if (s.includes("e-")) {
    const [mant, exp] = s.split("e-") as [string, string];
    const fracLen = mant.includes(".") ? mant.split(".")[1]!.length : 0;
    return Math.min(MAX_FORMAT_DECIMALS, Number(exp) + fracLen);
  }
  const dot = s.indexOf(".");
  return dot < 0 ? 0 : Math.min(MAX_FORMAT_DECIMALS, s.length - dot - 1);
}

function tickDecimals(step: number): number {
  if (!Number.isFinite(step) || step <= 0 || step >= 1) return 0;
  return decimalPlacesOfNumber(step);
}

function isGapCell(cell: string): boolean {
  const s = cell.trim();
  return !s || s === "-" || s === "−" || /^n\/a$/i.test(s);
}

function detectColumnFormat(col: string[]): ValueFormat {
  let prefix = "";
  let suffix = "";
  let seen = 0;
  let prefixCount = 0;
  let suffixCount = 0;
  let maxDec = 0;
  let minDec = Infinity;
  for (const cell of col) {
    if (isGapCell(cell)) continue;
    const s = cell.trim();
    seen++;
    const pre = /^[+\-−]?\s*([€$£¥])/.exec(s);
    if (pre) {
      if (!prefix) prefix = pre[1]!;
      if (prefix === pre[1]) prefixCount++;
    }
    const suf = /(%|[€$£¥])$/.exec(s);
    if (suf) {
      if (!suffix) suffix = suf[1]!;
      if (suffix === suf[1]) suffixCount++;
    }
    const decLen = countDecimalDigits(s);
    maxDec = Math.max(maxDec, decLen);
    minDec = Math.min(minDec, decLen);
  }
  const decimals = maxDec > 0 ? maxDec : null;
  return {
    prefix: seen > 0 && prefixCount === seen ? prefix : "",
    suffix: seen > 0 && suffixCount === seen ? suffix : "",
    maxDecimals: decimals,
    uniformDecimals: minDec === maxDec ? decimals : null,
  };
}

function detectChartFormats(chart: ChartModel): ChartFormats {
  const cols = chart.rawCells.map(detectColumnFormat);
  // A column with only gaps has no format, so it has no say in the shared one.
  const filled = cols.filter((_, i) => !chart.rawCells[i]!.every(isGapCell));
  const first = filled[0] ?? cols[0]!;
  const sharedPrefix = filled.every((c) => c.prefix === first.prefix) ? first.prefix : "";
  const sharedSuffix = filled.every((c) => c.suffix === first.suffix) ? first.suffix : "";
  const maxVals = filled.map((c) => c.maxDecimals).filter((d): d is number => d !== null);
  const sharedMax = maxVals.length > 0 ? Math.max(...maxVals) : null;
  const sharedUniform = filled.every((c) => c.uniformDecimals === first.uniformDecimals) ? first.uniformDecimals : null;
  return {
    cols,
    shared: {
      prefix: sharedPrefix,
      suffix: sharedSuffix,
      maxDecimals: sharedMax,
      uniformDecimals: sharedUniform,
    },
  };
}

export function formatNum(v: number, fmt: ValueFormat, compact = false, stripTrailingZeros = false): string {
  const abs = Math.abs(v);
  const sign = v < 0 ? "−" : "";
  if (compact && abs >= 1_000_000) {
    return `${sign}${fmt.prefix}${(abs / 1_000_000).toFixed(1).replace(/\.0$/, "")}M${fmt.suffix}`;
  }
  if (compact && abs >= 10_000) {
    return `${sign}${fmt.prefix}${(abs / 1_000).toFixed(1).replace(/\.0$/, "")}k${fmt.suffix}`;
  }
  const maxFrac = fmt.maxDecimals !== null ? fmt.maxDecimals : decimalPlacesOfNumber(abs);
  const minFrac = !stripTrailingZeros && fmt.uniformDecimals !== null && abs < 1000 ? fmt.uniformDecimals : 0;
  const body = abs.toLocaleString("en-US", {
    minimumFractionDigits: Math.min(minFrac, maxFrac),
    maximumFractionDigits: maxFrac,
  });
  return `${sign}${fmt.prefix}${body}${fmt.suffix}`;
}

function formatTick(v: number, fmt: ValueFormat, step: number): string {
  const tickFmt: ValueFormat = {
    prefix: fmt.prefix,
    suffix: fmt.suffix,
    maxDecimals: Math.max(tickDecimals(step), decimalPlacesOfNumber(Math.abs(v))),
    uniformDecimals: null,
  };
  return formatNum(v, tickFmt, true, true);
}

function niceStep(range: number, targetTicks: number): number {
  if (range <= 0 || !Number.isFinite(range)) return 1;
  const rough = range / Math.max(1, targetTicks);
  const pow = Math.pow(10, Math.floor(Math.log10(rough)));
  const frac = rough / pow;
  const nice = frac <= 1 ? 1 : frac <= 2 ? 2 : frac <= 5 ? 5 : 10;
  return nice * pow;
}

const MAX_AXIS_TICKS = 20;

function niceTicks(
  minVal: number,
  maxVal: number,
  target = 4,
): { min: number; max: number; step: number; ticks: number[] } {
  if (!Number.isFinite(minVal) || !Number.isFinite(maxVal)) {
    return { min: 0, max: 1, step: 1, ticks: [0, 1] };
  }
  if (minVal > maxVal) [minVal, maxVal] = [maxVal, minVal];
  if (minVal === maxVal) {
    if (minVal === 0) return { min: 0, max: 1, step: 1, ticks: [0, 1] };
    const pad = Math.abs(minVal) * 0.2 || 1;
    minVal = minVal > 0 ? 0 : minVal - pad;
    maxVal = maxVal < 0 ? 0 : maxVal + pad;
  }
  const range = maxVal - minVal;
  if (!Number.isFinite(range) || range <= 0) {
    return { min: minVal, max: maxVal, step: 1, ticks: [minVal] };
  }
  const step = niceStep(range, target);
  if (!Number.isFinite(step) || step <= 0) {
    return { min: minVal, max: maxVal, step: 1, ticks: [minVal, maxVal] };
  }
  const lo = Math.floor(minVal / step) * step;
  const hi = Math.ceil(maxVal / step) * step;
  const rawCount = Math.round((hi - lo) / step);
  const count = Math.max(1, Math.min(MAX_AXIS_TICKS, Number.isFinite(rawCount) ? rawCount : 1));
  const ticks: number[] = [];
  for (let i = 0; i <= count; i++) {
    const v = i === count ? hi : lo + i * step;
    const rounded = Math.abs(v) < step * 1e-9 ? 0 : Number(v.toPrecision(12));
    if (ticks.length === 0 || ticks[ticks.length - 1] !== rounded) {
      ticks.push(rounded);
    }
  }
  return { min: lo, max: hi, step, ticks };
}

/** Fritsch-Carlson monotone cubic spline SVG path (matches v2.src.html `curve(p)`). */
function monotonePath(points: Array<[number, number]>): string {
  const n = points.length;
  if (n === 0) return "";
  if (n === 1) return `M${points[0]![0].toFixed(1)} ${points[0]![1].toFixed(1)}`;
  const d: number[] = [];
  for (let i = 0; i < n - 1; i++) {
    const dx = points[i + 1]![0] - points[i]![0];
    d[i] = dx === 0 ? 0 : (points[i + 1]![1] - points[i]![1]) / dx;
  }
  const m: number[] = new Array(n);
  m[0] = d[0]!;
  m[n - 1] = d[n - 2]!;
  for (let i = 1; i < n - 1; i++) {
    m[i] = d[i - 1]! * d[i]! <= 0 ? 0 : (2 * d[i - 1]! * d[i]!) / (d[i - 1]! + d[i]!);
  }
  let s = `M${points[0]![0].toFixed(1)} ${points[0]![1].toFixed(1)}`;
  for (let i = 0; i < n - 1; i++) {
    const [x0, y0] = points[i]!;
    const [x1, y1] = points[i + 1]!;
    const h = (x1 - x0) / 3;
    s += `C${(x0 + h).toFixed(1)} ${(y0 + m[i]! * h).toFixed(1)} ${(x1 - h).toFixed(1)} ${(y1 - m[i + 1]! * h).toFixed(1)} ${x1.toFixed(1)} ${y1.toFixed(1)}`;
  }
  return s;
}

function roundedTopBarPath(x: number, y: number, w: number, h: number, r: number): string {
  if (h <= 0 || w <= 0) return "";
  const rad = Math.min(r, w / 2, h);
  return `M${x.toFixed(1)} ${(y + h).toFixed(1)}V${(y + rad).toFixed(1)}a${rad.toFixed(1)} ${rad.toFixed(1)} 0 0 1 ${rad.toFixed(1)} ${(-rad).toFixed(1)}h${(w - 2 * rad).toFixed(1)}a${rad.toFixed(1)} ${rad.toFixed(1)} 0 0 1 ${rad.toFixed(1)} ${rad.toFixed(1)}V${(y + h).toFixed(1)}Z`;
}

function roundedBottomBarPath(x: number, y: number, w: number, h: number, r: number): string {
  if (h <= 0 || w <= 0) return "";
  const rad = Math.min(r, w / 2, h);
  return `M${x.toFixed(1)} ${y.toFixed(1)}V${(y + h - rad).toFixed(1)}a${rad.toFixed(1)} ${rad.toFixed(1)} 0 0 0 ${rad.toFixed(1)} ${rad.toFixed(1)}h${(w - 2 * rad).toFixed(1)}a${rad.toFixed(1)} ${rad.toFixed(1)} 0 0 0 ${rad.toFixed(1)} ${(-rad).toFixed(1)}V${y.toFixed(1)}Z`;
}

function findHighlightLabelIndex(chart: ChartModel): number {
  if (!chart.highlight) return -1;
  const target = chart.highlight.trim().toLowerCase();
  return chart.labels.findIndex((l) => l.trim().toLowerCase() === target);
}

function findHighlightSeriesIndex(chart: ChartModel): number {
  if (!chart.highlight) return -1;
  const target = chart.highlight.trim().toLowerCase();
  return chart.series.findIndex((s) => s.name.trim().toLowerCase() === target);
}

/** Selects which X-axis indices to show so adjacent labels never overlap. */
function thinXLabels(
  labels: string[],
  xs: number[],
  minX: number,
  maxX: number,
  fontSize: number,
  priorityIdx: number,
): Array<{ index: number; text: string; x: number; anchor: "start" | "middle" | "end" }> {
  const n = labels.length;
  if (n === 0) return [];
  // Show fewer labels before cutting one: two dates cut to "2027-01…" read the same.
  const maxLabelW = Math.max(44, Math.min(110, (maxX - minX) / Math.min(n, 2) - 5));
  const prepared = labels.map((l) => truncateText(l, maxLabelW, fontSize));
  const widths = prepared.map((l) => estimateTextWidth(l, fontSize));
  const pad = 10;

  const bounds = (i: number): { left: number; right: number; anchor: "start" | "middle" | "end" } => {
    const x = xs[i]!;
    const w = widths[i]!;
    if (n === 1) return { left: x - w / 2, right: x + w / 2, anchor: "middle" };
    if (x - w / 2 < minX) return { left: x, right: x + w, anchor: "start" };
    if (x + w / 2 > maxX) return { left: x - w, right: x, anchor: "end" };
    return { left: x - w / 2, right: x + w / 2, anchor: "middle" };
  };

  // Try step sizes 1, 2, 3, ... until non-overlapping.
  let chosen: number[] = [];
  for (let step = 1; step <= n; step++) {
    const cand: number[] = [];
    for (let i = 0; i < n; i += step) cand.push(i);
    if (priorityIdx >= 0 && priorityIdx < n && !cand.includes(priorityIdx)) {
      cand.push(priorityIdx);
      cand.sort((a, b) => a - b);
    }
    let ok = true;
    for (let k = 1; k < cand.length; k++) {
      const prev = bounds(cand[k - 1]!);
      const curr = bounds(cand[k]!);
      if (prev.right + pad > curr.left) {
        ok = false;
        break;
      }
    }
    if (ok) {
      chosen = cand;
      break;
    }
  }
  if (chosen.length === 0) chosen = [priorityIdx >= 0 && priorityIdx < n ? priorityIdx : 0];

  return chosen.map((index) => {
    const b = bounds(index);
    return { index, text: prepared[index]!, x: xs[index]!, anchor: b.anchor };
  });
}

/** Wraps `label` into at most 2 lines that each fit within `maxPx`, or returns null if it cannot
 *  be shown in full in <= 2 lines at `fontSize`. */
function wrapLabelTwoLines(label: string, maxPx: number, fontSize: number): string[] | null {
  const trimmed = label.trim();
  if (!trimmed) return [""];
  if (estimateTextWidth(trimmed, fontSize) <= maxPx) return [trimmed];
  const words = trimmed.split(/\s+/);
  if (words.length < 2) return null;
  let line1 = "";
  let splitIdx = -1;
  for (let i = 0; i < words.length; i++) {
    const next = line1 ? `${line1} ${words[i]}` : words[i]!;
    if (estimateTextWidth(next, fontSize) <= maxPx) {
      line1 = next;
      splitIdx = i + 1;
    } else {
      break;
    }
  }
  if (splitIdx <= 0 || splitIdx >= words.length) return null;
  const line2 = words.slice(splitIdx).join(" ");
  if (estimateTextWidth(line2, fontSize) <= maxPx) return [line1, line2];
  return null;
}

function layoutLine(chart: ChartModel, w: number, formats: ChartFormats): ChartLayout {
  const fmt = formats.shared;
  const colFmt = (sIdx: number) => formats.cols[sIdx]!;
  const n = chart.labels.length;
  const sCount = chart.series.length;
  const hlSeries = findHighlightSeriesIndex(chart);
  const primarySeries = hlSeries >= 0 ? hlSeries : 0;
  const hlLabel = findHighlightLabelIndex(chart);

  const vals: number[] = [];
  for (const s of chart.series) {
    for (const v of s.values) if (typeof v === "number") vals.push(v);
  }
  const allZero = vals.length > 0 && vals.every((v) => v === 0);
  const minVal = vals.length ? Math.min(...vals) : 0;
  const maxVal = vals.length ? Math.max(...vals) : 1;

  if (allZero) {
    const L = 4;
    const R = 48;
    const h = 64;
    const plotW = Math.max(80, w - L - R);
    const lineY = 26;
    const xAt = (i: number) => (n <= 1 ? L + plotW / 2 : L + (plotW * i) / (n - 1));
    const xs = chart.labels.map((_, i) => xAt(i));
    const primitives: SvgPrimitive[] = [
      { kind: "path", d: `M0 ${lineY}H${(L + plotW + 10).toFixed(1)}`, stroke: CHART_COLORS.axis, strokeWidth: 1 },
      { kind: "path", d: `M${xAt(0).toFixed(1)} ${lineY}H${xAt(Math.max(0, n - 1)).toFixed(1)}`, stroke: CHART_COLORS.brand, strokeWidth: 2.5, strokeLinecap: "round" },
      { kind: "circle", cx: xAt(Math.max(0, n - 1)), cy: lineY, r: 4, fill: CHART_COLORS.text },
      { kind: "text", x: xAt(Math.max(0, n - 1)) + 12, y: lineY + 4, text: formatNum(0, fmt, false, true), fill: CHART_COLORS.text, anchor: "start", size: 14, weight: 600 },
    ];
    for (const xl of thinXLabels(chart.labels, xs, L, L + plotW, 13, n - 1)) {
      primitives.push({
        kind: "text",
        x: xl.x,
        y: h - 4,
        text: xl.text,
        fill: xl.index === n - 1 ? CHART_COLORS.text : CHART_COLORS.textFaint,
        anchor: xl.anchor,
        size: 13,
        weight: xl.index === n - 1 ? 600 : 400,
      });
    }
    const hits: ChartHitTarget[] = chart.labels.map((label, i) => ({
      x: xs[i]!,
      y: lineY,
      guideX: xs[i]!,
      label,
      items: chart.series.map((s, sIdx) => ({ name: s.name, value: formatNum(0, colFmt(sIdx), false, true), color: seriesColor(sIdx).color })),
    }));
    return { width: w, height: h, primitives, hits, legend: [], summary: `Line chart of ${sCount} series across ${n} points; all values are zero.` };
  }

  // SPEC: Line may start above 0 only when its range is under 25% of its maximum.
  let domainMin: number;
  let domainMax: number;
  if (minVal >= 0 && maxVal > 0 && minVal > 0 && maxVal - minVal < 0.25 * maxVal) {
    const pad = Math.max((maxVal - minVal) * 0.2, maxVal * 0.02);
    domainMin = Math.max(0, minVal - pad);
    domainMax = maxVal + pad;
  } else {
    domainMin = Math.min(0, minVal);
    domainMax = Math.max(0, maxVal);
  }
  const yScale = niceTicks(domainMin, domainMax, 3);
  const ySpan = yScale.max - yScale.min || 1;

  // Reserve right margin for direct end labels.
  const endTexts = chart.series.map((s, sIdx) => {
    const last = [...s.values].reverse().find((v) => typeof v === "number") as number | undefined;
    const valStr = last !== undefined ? formatNum(last, colFmt(sIdx), w < 420) : "";
    return { valStr, name: sCount > 1 ? truncateText(s.name, 68, 12) : "" };
  });
  const maxEndW = Math.max(
    44,
    ...endTexts.map((e) => Math.max(estimateTextWidth(e.valStr, 15, 600), estimateTextWidth(e.name, 12))),
  );
  const R = Math.min(Math.round(w * 0.28), Math.max(58, Math.ceil(maxEndW + 20)));
  const L = 4;
  const TOP = 24;
  const B = 28;
  const h = Math.min(250, Math.max(185, Math.round(w * 0.44)));
  const plotW = Math.max(80, w - L - R);
  const plotH = Math.max(60, h - TOP - B);

  const xAt = (i: number) => (n <= 1 ? L + plotW / 2 : L + (plotW * i) / (n - 1));
  const yAt = (v: number) => TOP + plotH * (1 - (v - yScale.min) / ySpan);

  const primitives: SvgPrimitive[] = [];
  const zeroY = yAt(Math.max(yScale.min, Math.min(yScale.max, 0)));

  // Horizontal gridlines & tick labels.
  for (const tick of yScale.ticks) {
    const y = yAt(tick);
    const isZero = tick === 0;
    primitives.push({
      kind: "path",
      d: `M0 ${y.toFixed(1)}H${(L + plotW + 10).toFixed(1)}`,
      stroke: isZero ? CHART_COLORS.axis : CHART_COLORS.grid,
      strokeWidth: 1,
    });
    if (tick !== yScale.min) {
      primitives.push({
        kind: "text",
        x: 0,
        y: y - 5,
        text: formatTick(tick, fmt, yScale.step),
        fill: CHART_COLORS.textFaint,
        anchor: "start",
        size: 12,
        weight: 400,
      });
    }
  }

  // Draw secondary series first, then primary series on top.
  const drawOrder = chart.series.map((_, i) => i).filter((i) => i !== primarySeries);
  drawOrder.push(primarySeries);

  interface EndLabel {
    seriesIdx: number;
    x: number;
    y: number;
    valText: string;
    nameText: string;
    color: string;
    isPrimary: boolean;
  }
  const endLabels: EndLabel[] = [];

  for (const sIdx of drawOrder) {
    const s = chart.series[sIdx]!;
    const isPrimary = sIdx === primarySeries;
    const sc = isPrimary
      ? { color: CHART_COLORS.brand, opacity: 1 }
      : sCount === 2
        ? { color: CHART_COLORS.textFaint, opacity: 1 }
        : seriesColor(sIdx === 0 ? 1 : sIdx);

    // Split into contiguous segments across null gaps.
    const segments: Array<Array<[number, number]>> = [];
    let current: Array<[number, number]> = [];
    let lastPoint: { idx: number; x: number; y: number; v: number } | null = null;
    for (let i = 0; i < n; i++) {
      const v = s.values[i];
      if (typeof v === "number") {
        const pt: [number, number] = [xAt(i), yAt(v)];
        current.push(pt);
        lastPoint = { idx: i, x: pt[0], y: pt[1], v };
      } else if (current.length) {
        segments.push(current);
        current = [];
      }
    }
    if (current.length) segments.push(current);

    for (const seg of segments) {
      if (seg.length >= 2) {
        const curveD = monotonePath(seg);
        if (isPrimary) {
          const firstX = seg[0]![0];
          const lastX = seg[seg.length - 1]![0];
          primitives.push({
            kind: "path",
            d: `${curveD}V${zeroY.toFixed(1)}H${firstX.toFixed(1)}Z`,
            fill: CHART_COLORS.brand,
            opacity: 0.13,
          });
        }
        primitives.push({
          kind: "path",
          d: curveD,
          fill: "none",
          stroke: sc.color,
          strokeWidth: isPrimary ? 3 : 2,
          strokeDasharray: !isPrimary && sCount === 2 ? "1 6" : undefined,
          strokeLinecap: "round",
          opacity: sc.opacity,
        });
      } else if (seg.length === 1) {
        primitives.push({
          kind: "circle",
          cx: seg[0]![0],
          cy: seg[0]![1],
          r: isPrimary ? 4.5 : 3.5,
          fill: sc.color,
          opacity: sc.opacity,
        });
      }
    }

    if (lastPoint) {
      const hlIdx = hlLabel >= 0 && typeof s.values[hlLabel] === "number" ? hlLabel : lastPoint.idx;
      const hlVal = s.values[hlIdx] as number;
      const hlX = xAt(hlIdx);
      const hlY = yAt(hlVal);
      if (isPrimary) {
        primitives.push({ kind: "circle", cx: hlX, cy: hlY, r: 9.5, fill: CHART_COLORS.brand, opacity: 0.25 });
        primitives.push({ kind: "circle", cx: hlX, cy: hlY, r: 4.5, fill: CHART_COLORS.text });
      } else {
        primitives.push({ kind: "circle", cx: lastPoint.x, cy: lastPoint.y, r: 3.5, fill: sc.color, opacity: sc.opacity });
      }
      endLabels.push({
        seriesIdx: sIdx,
        x: lastPoint.x + 12,
        y: lastPoint.y,
        valText: endTexts[sIdx]!.valStr,
        nameText: endTexts[sIdx]!.name,
        color: isPrimary ? CHART_COLORS.text : CHART_COLORS.textDim,
        isPrimary,
      });
    }
  }

  // Relax end labels vertically so multi-series labels never collide.
  endLabels.sort((a, b) => a.y - b.y);
  const minGap = sCount > 1 ? 36 : 18;
  for (let pass = 0; pass < 6; pass++) {
    for (let i = 1; i < endLabels.length; i++) {
      const prev = endLabels[i - 1]!;
      const curr = endLabels[i]!;
      const overlap = prev.y + minGap - curr.y;
      if (overlap > 0) {
        prev.y -= overlap / 2;
        curr.y += overlap / 2;
      }
    }
    const minY = TOP;
    const maxY = h - B - (sCount > 1 ? 14 : 4);
    for (const lbl of endLabels) {
      lbl.y = Math.max(minY, Math.min(maxY, lbl.y));
    }
  }

  for (const lbl of endLabels) {
    const availW = Math.max(24, w - lbl.x - 4);
    const valSize = lbl.isPrimary ? 15 : 13;
    primitives.push({
      kind: "text",
      x: lbl.x,
      y: lbl.y + 1,
      text: truncateText(lbl.valText, availW, valSize, 600),
      fill: lbl.color,
      anchor: "start",
      size: valSize,
      weight: 600,
    });
    if (lbl.nameText) {
      primitives.push({
        kind: "text",
        x: lbl.x,
        y: lbl.y + 16,
        text: truncateText(lbl.nameText, availW, 12),
        fill: lbl.isPrimary ? CHART_COLORS.textDim : CHART_COLORS.textFaint,
        anchor: "start",
        size: 12,
        weight: 400,
      });
    }
  }

  // X-axis labels (thinned to avoid overlap).
  const xs = chart.labels.map((_, i) => xAt(i));
  const hlXIdx = hlLabel >= 0 ? hlLabel : n - 1;
  const xLabels = thinXLabels(chart.labels, xs, L, L + plotW, 13, hlXIdx);
  for (const xl of xLabels) {
    const isHl = xl.index === hlXIdx;
    primitives.push({
      kind: "text",
      x: xl.x,
      y: h - 4,
      text: xl.text,
      fill: isHl ? CHART_COLORS.text : CHART_COLORS.textFaint,
      anchor: xl.anchor,
      size: 13,
      weight: isHl ? 600 : 400,
    });
  }

  // Hit targets (one per X index).
  const hits: ChartHitTarget[] = [];
  for (let i = 0; i < n; i++) {
    const items = chart.series.map((s, sIdx) => {
      const v = s.values[i];
      const sc = sIdx === primarySeries ? CHART_COLORS.brand : sCount === 2 ? CHART_COLORS.textFaint : seriesColor(sIdx).color;
      return {
        name: s.name,
        value: typeof v === "number" ? formatNum(v, colFmt(sIdx)) : "—",
        color: sc,
      };
    });
    const pv = chart.series[primarySeries]!.values[i];
    const py = typeof pv === "number" ? yAt(pv) : TOP + plotH / 2;
    hits.push({ x: xs[i]!, y: py, guideX: xs[i]!, label: chart.labels[i]!, items });
  }

  const pSeries = chart.series[primarySeries]!;
  const lastIdx = [...pSeries.values].map((v, i) => (typeof v === "number" ? i : -1)).filter((i) => i >= 0).pop() ?? 0;
  const lastVal = pSeries.values[lastIdx];
  const summary = `Line chart of ${sCount} ${sCount === 1 ? "series" : "series"} across ${n} points; ${chart.labels[lastIdx] ?? "latest"} ${pSeries.name} is ${typeof lastVal === "number" ? formatNum(lastVal, colFmt(primarySeries)) : "missing"}.`;

  return { width: w, height: h, primitives, hits, legend: [], summary };
}

function layoutBars(chart: ChartModel, w: number, formats: ChartFormats): ChartLayout {
  const fmt = formats.shared;
  const colFmt = (sIdx: number) => formats.cols[sIdx]!;
  const n = chart.labels.length;
  const sCount = chart.series.length;
  const hlLabel = findHighlightLabelIndex(chart);
  const hlSeries = findHighlightSeriesIndex(chart);

  const vals: number[] = [];
  for (const s of chart.series) {
    for (const v of s.values) if (typeof v === "number") vals.push(v);
  }
  const hasNegative = vals.some((v) => v < 0);
  const allZero = vals.length > 0 && vals.every((v) => v === 0);

  // SPEC: `bars` with one series, no negative values and at most 12 rows whose labels cannot ALL
  // be shown in full at the current width (up to two lines each) is drawn with the `ranking`
  // layout at that width. A layout decision; the parsed type stays `bars`.
  let wrappedLabels: string[][] | null = null;
  if (sCount === 1 && !hasNegative && n <= 12) {
    const slotW = w / Math.max(1, n);
    const maxLabelPx = Math.max(20, slotW - 10);
    const lines: string[][] = [];
    let allFit = true;
    for (const label of chart.labels) {
      const wLines = wrapLabelTwoLines(label, maxLabelPx, 13);
      if (!wLines) {
        allFit = false;
        break;
      }
      lines.push(wLines);
    }
    if (!allFit) {
      return layoutRanking(chart, w, formats);
    }
    wrappedLabels = lines;
  }

  const minVal = vals.length ? Math.min(0, ...vals) : 0;
  const maxVal = vals.length ? Math.max(0, ...vals) : 1;
  const yScale = niceTicks(minVal, maxVal === minVal ? minVal + 1 : maxVal, 3);
  const ySpan = yScale.max - yScale.min || 1;

  // Highlight default for single-series bars: maximum value.
  let maxRowIdx = 0;
  let maxRowVal = -Infinity;
  if (sCount === 1) {
    chart.series[0]!.values.forEach((v, i) => {
      if (typeof v === "number" && v > maxRowVal) {
        maxRowVal = v;
        maxRowIdx = i;
      }
    });
  }
  const activeRow = hlLabel >= 0 ? hlLabel : maxRowIdx;

  const hasTwoLine = wrappedLabels?.some((lines) => lines.length > 1) ?? false;
  const TOP = allZero ? 22 : 28;
  const B = hasTwoLine ? 44 : minVal < 0 ? 36 : 28;
  const normalH = Math.min(240, Math.max(185, Math.round(w * 0.44)));
  const h = allZero ? Math.min(Math.floor(normalH / 3), TOP + B + 8) : normalH;
  const plotH = Math.max(4, h - TOP - B);
  const yAt = (v: number) => (allZero ? h - B : TOP + plotH * (1 - (v - yScale.min) / ySpan));
  const zeroY = yAt(0);

  const primitives: SvgPrimitive[] = [];
  // Baseline at 0.
  primitives.push({ kind: "path", d: `M0 ${zeroY.toFixed(1)}H${w}`, stroke: CHART_COLORS.axis, strokeWidth: 1 });

  const slotW = w / Math.max(1, n);
  const groupPad = Math.min(16, Math.max(2, slotW * 0.22));
  const maxGroupW = sCount === 1 ? 72 : Math.min(160, sCount * 56);
  const groupW = Math.min(maxGroupW, Math.max(2, slotW - groupPad));
  const innerGap = sCount > 1 ? Math.min(4, Math.max(1, groupW * 0.08)) : 0;
  const barW = Math.max(2, (groupW - innerGap * (sCount - 1)) / sCount);
  const radius = Math.min(8, barW / 2);
  const showValues = sCount === 1 ? slotW >= 32 : barW >= 26;
  const valueRoom = (sCount === 1 ? slotW : barW + innerGap) - 2;
  const valueLabels = new Map<string, { text: string; size: number; weight: number }>();
  if (showValues) {
    const keys: string[] = [];
    const wanted: ValueLabel[] = [];
    chart.series.forEach((s, sIdx) => s.values.forEach((v, i) => {
      if (typeof v !== "number") return;
      const isHl = sCount === 1 && i === activeRow;
      keys.push(`${sIdx}:${i}`);
      wanted.push({ value: v, fmt: formats.cols[sIdx]!, maxPx: valueRoom, size: isHl ? 15 : 13, weight: isHl ? 600 : 400 });
    }));
    fitValueLabels(wanted).forEach((label, k) => {
      if (label) valueLabels.set(keys[k]!, { ...label, weight: wanted[k]!.weight });
    });
  }

  const xs: number[] = [];
  const hits: ChartHitTarget[] = [];

  for (let i = 0; i < n; i++) {
    const groupX = i * slotW + (slotW - groupW) / 2;
    xs.push(groupX + groupW / 2);
    const items: ChartHitTarget["items"] = [];
    let topY = zeroY;

    for (let sIdx = 0; sIdx < sCount; sIdx++) {
      const s = chart.series[sIdx]!;
      const v = s.values[i];
      let fill: string;
      let opacity = 1;
      if (sCount === 1) {
        fill = i === activeRow ? CHART_COLORS.brand : CHART_COLORS.quietBar;
      } else if (hlSeries >= 0) {
        fill = sIdx === hlSeries ? CHART_COLORS.brand : seriesColor(sIdx + 1).color;
      } else {
        const sc = seriesColor(sIdx);
        fill = sc.color;
        opacity = sc.opacity;
      }
      const sFmt = colFmt(sIdx);
      items.push({ name: s.name, value: typeof v === "number" ? formatNum(v, sFmt) : "—", color: fill });
      if (typeof v !== "number") continue;

      const bx = groupX + sIdx * (barW + innerGap);
      const vy = yAt(v);
      const bh = allZero ? 2 : Math.abs(vy - zeroY);
      const by = allZero ? zeroY - 2 : v >= 0 ? vy : zeroY;
      if (v >= 0) topY = Math.min(topY, by);

      const d = v >= 0
        ? roundedTopBarPath(bx, by, barW, Math.max(1, bh), allZero ? 1 : radius)
        : roundedBottomBarPath(bx, by, barW, Math.max(1, bh), radius);
      primitives.push({ kind: "path", d, fill, opacity });

      const label = valueLabels.get(`${sIdx}:${i}`);
      if (label) {
        const halfW = estimateTextWidth(label.text, label.size, label.weight) / 2;
        const cx = Math.max(halfW, Math.min(w - halfW, bx + barW / 2));
        primitives.push({
          kind: "text",
          x: cx,
          y: v >= 0 ? by - 7 : by + bh + 14,
          text: label.text,
          fill: label.weight === 600 ? CHART_COLORS.text : CHART_COLORS.textDim,
          anchor: "middle",
          size: label.size,
          weight: label.weight,
        });
      }
    }

    hits.push({
      x: groupX + groupW / 2,
      y: topY,
      rect: { x: i * slotW, y: TOP, width: slotW, height: Math.max(24, plotH) },
      label: chart.labels[i]!,
      items,
    });
  }

  // X-axis labels: full (up to 2 lines) for <=12 single-series non-negative bars, else thinned.
  if (wrappedLabels) {
    for (let i = 0; i < n; i++) {
      const lines = wrappedLabels[i]!;
      const isHl = i === activeRow;
      const baseY = zeroY + 18;
      lines.forEach((line, li) => {
        primitives.push({
          kind: "text",
          x: xs[i]!,
          y: baseY + li * 16,
          text: line,
          fill: isHl ? CHART_COLORS.text : CHART_COLORS.textFaint,
          anchor: "middle",
          size: 13,
          weight: isHl ? 600 : 400,
        });
      });
    }
  } else {
    const xLabels = thinXLabels(chart.labels, xs, 0, w, 13, sCount === 1 ? activeRow : -1);
    for (const xl of xLabels) {
      const isHl = sCount === 1 && xl.index === activeRow;
      primitives.push({
        kind: "text",
        x: xl.x,
        y: h - 4,
        text: xl.text,
        fill: isHl ? CHART_COLORS.text : CHART_COLORS.textFaint,
        anchor: xl.anchor,
        size: 13,
        weight: isHl ? 600 : 400,
      });
    }
  }

  const legend: ChartLegendItem[] =
    sCount > 1
      ? chart.series.map((s, sIdx) => {
          const sc = hlSeries >= 0
            ? { color: sIdx === hlSeries ? CHART_COLORS.brand : seriesColor(sIdx + 1).color, opacity: 1 }
            : seriesColor(sIdx);
          return { name: s.name, color: sc.color, opacity: sc.opacity };
        })
      : [];

  const summary = sCount === 1
    ? `Bar chart across ${n} items; highest is ${chart.labels[maxRowIdx] ?? ""} at ${Number.isFinite(maxRowVal) ? formatNum(maxRowVal, colFmt(0)) : "0"}.`
    : `Grouped bar chart of ${sCount} series across ${n} categories.`;

  return { width: w, height: h, primitives, hits, legend, summary };
}

function layoutStacked(chart: ChartModel, w: number, formats: ChartFormats): ChartLayout {
  const fmt = formats.shared;
  const colFmt = (sIdx: number) => formats.cols[sIdx]!;
  const n = chart.labels.length;
  const sCount = chart.series.length;

  const totals = chart.labels.map((_, i) =>
    chart.series.reduce((acc, s) => acc + (typeof s.values[i] === "number" ? Math.max(0, s.values[i] as number) : 0), 0),
  );
  const allZero = totals.every((t) => t === 0);
  const maxTotal = Math.max(1, ...totals);
  const yScale = niceTicks(0, maxTotal, 3);
  const ySpan = yScale.max || 1;

  const TOP = allZero ? 20 : 26;
  const B = 28;
  const normalH = Math.min(240, Math.max(185, Math.round(w * 0.44)));
  const h = allZero ? Math.min(Math.floor(normalH / 3), TOP + B + 8) : normalH;
  const plotH = Math.max(4, h - TOP - B);
  const yAt = (v: number) => (allZero ? h - B : TOP + plotH * (1 - v / ySpan));
  const zeroY = yAt(0);

  const primitives: SvgPrimitive[] = [];
  primitives.push({ kind: "path", d: `M0 ${zeroY.toFixed(1)}H${w}`, stroke: CHART_COLORS.axis, strokeWidth: 1 });

  const slotW = w / Math.max(1, n);
  const barW = Math.max(2, Math.min(56, slotW * 0.68));
  const radius = Math.min(8, barW / 2);
  const totalLabels = slotW >= 36
    ? fitValueLabels(totals.map((value) => ({ value, fmt, maxPx: slotW - 2, size: 13, weight: 500 })))
    : totals.map(() => null);
  const xs: number[] = [];
  const hits: ChartHitTarget[] = [];

  for (let i = 0; i < n; i++) {
    const bx = i * slotW + (slotW - barW) / 2;
    xs.push(bx + barW / 2);
    let acc = 0;
    const items: ChartHitTarget["items"] = [];
    const activeSegments: Array<{ sIdx: number; v: number }> = [];
    for (let sIdx = 0; sIdx < sCount; sIdx++) {
      const v = chart.series[sIdx]!.values[i];
      const sc = seriesColor(sIdx);
      items.push({ name: chart.series[sIdx]!.name, value: typeof v === "number" ? formatNum(v, colFmt(sIdx)) : "—", color: sc.color });
      if (typeof v === "number" && v > 0) activeSegments.push({ sIdx, v });
    }
    for (let k = 0; k < activeSegments.length; k++) {
      const { sIdx, v } = activeSegments[k]!;
      const yBottom = yAt(acc);
      acc += v;
      const yTop = yAt(acc);
      const segH = Math.max(1, yBottom - yTop);
      const sc = seriesColor(sIdx);
      const isTop = k === activeSegments.length - 1;
      if (isTop) {
        primitives.push({ kind: "path", d: roundedTopBarPath(bx, yTop, barW, segH, radius), fill: sc.color, opacity: sc.opacity });
      } else {
        primitives.push({ kind: "rect", x: bx, y: yTop, width: barW, height: segH, fill: sc.color, opacity: sc.opacity });
      }
    }
    const topY = yAt(acc);
    const total = totalLabels[i];
    if (total && acc > 0) {
      const halfW = estimateTextWidth(total.text, total.size) / 2;
      const cx = Math.max(halfW, Math.min(w - halfW, bx + barW / 2));
      primitives.push({
        kind: "text",
        x: cx,
        y: topY - 7,
        text: total.text,
        fill: CHART_COLORS.textDim,
        anchor: "middle",
        size: total.size,
        weight: 500,
      });
    }
    hits.push({
      x: bx + barW / 2,
      y: topY,
      rect: { x: i * slotW, y: TOP, width: slotW, height: plotH },
      label: chart.labels[i]!,
      items,
    });
  }

  const xLabels = thinXLabels(chart.labels, xs, 0, w, 13, -1);
  for (const xl of xLabels) {
    primitives.push({
      kind: "text",
      x: xl.x,
      y: h - 4,
      text: xl.text,
      fill: CHART_COLORS.textFaint,
      anchor: xl.anchor,
      size: 13,
      weight: 400,
    });
  }

  const legend = chart.series.map((s, sIdx) => {
    const sc = seriesColor(sIdx);
    return { name: s.name, color: sc.color, opacity: sc.opacity };
  });

  const maxIdx = totals.indexOf(Math.max(...totals));
  const summary = `Stacked bar chart of ${sCount} series across ${n} categories; highest total is ${chart.labels[maxIdx] ?? ""} at ${formatNum(totals[maxIdx] ?? 0, fmt)}.`;
  return { width: w, height: h, primitives, hits, legend, summary };
}

function layoutRanking(chart: ChartModel, w: number, formats: ChartFormats): ChartLayout {
  const fmt = formats.cols[0]!;
  const n = chart.labels.length;
  const s = chart.series[0]!;
  const hlLabel = findHighlightLabelIndex(chart);
  const nums = s.values.filter((v): v is number => typeof v === "number");
  const maxVal = nums.length ? Math.max(...nums.map((v) => Math.abs(v))) : 1;
  const denom = maxVal > 0 ? maxVal : 1;

  let maxIdx = 0;
  let maxNum = -Infinity;
  s.values.forEach((v, i) => {
    if (typeof v === "number" && v > maxNum) {
      maxNum = v;
      maxIdx = i;
    }
  });
  const activeIdx = hlLabel >= 0 ? hlLabel : maxIdx;

  const rowH = n > 12 ? 44 : 56;
  const h = Math.max(rowH, n * rowH);
  const primitives: SvgPrimitive[] = [];
  const hits: ChartHitTarget[] = [];

  for (let i = 0; i < n; i++) {
    const y = i * rowH + 16;
    const v = s.values[i];
    const isHl = i === activeIdx;
    const rawValText = typeof v === "number" ? formatNum(v, fmt) : "—";
    const valText = truncateText(rawValText, Math.max(48, Math.round(w * 0.48)), 14);
    const valW = estimateTextWidth(valText, 14);
    const labelText = truncateText(chart.labels[i]!, Math.max(40, w - valW - 18), 14);

    primitives.push({
      kind: "text",
      x: 0,
      y,
      text: labelText,
      fill: CHART_COLORS.text,
      anchor: "start",
      size: 14,
      weight: isHl ? 600 : 400,
    });
    primitives.push({
      kind: "text",
      x: w,
      y,
      text: valText,
      fill: isHl ? CHART_COLORS.text : CHART_COLORS.textDim,
      anchor: "end",
      size: 14,
      weight: 600,
    });

    const barY = y + 11;
    const barH = 10;
    primitives.push({ kind: "rect", x: 0, y: barY, width: w, height: barH, rx: 5, fill: CHART_COLORS.grid });
    if (typeof v === "number" && Math.abs(v) > 0) {
      const fillW = Math.max(6, (w * Math.abs(v)) / denom);
      primitives.push({
        kind: "rect",
        x: 0,
        y: barY,
        width: fillW,
        height: barH,
        rx: 5,
        fill: isHl ? CHART_COLORS.brand : CHART_COLORS.quietBar,
      });
    }

    hits.push({
      x: w / 2,
      y: barY + barH / 2,
      rect: { x: 0, y: i * rowH, width: w, height: rowH },
      label: chart.labels[i]!,
      items: [{ name: s.name, value: rawValText, color: isHl ? CHART_COLORS.brand : CHART_COLORS.quietBar }],
    });
  }

  const summary = `Ranking chart of ${n} items; top is ${chart.labels[maxIdx] ?? ""} at ${Number.isFinite(maxNum) ? formatNum(maxNum, fmt) : "0"}.`;
  return { width: w, height: h, primitives, hits, legend: [], summary };
}

function layoutParts(chart: ChartModel, w: number, formats: ChartFormats): ChartLayout {
  const fmt = formats.cols[0]!;
  const n = chart.labels.length;
  const s = chart.series[0]!;
  const hlLabel = findHighlightLabelIndex(chart);
  const values = s.values.map((v) => (typeof v === "number" && v > 0 ? v : 0));
  const total = values.reduce((a, b) => a + b, 0) || 1;

  let maxIdx = 0;
  values.forEach((v, i) => {
    if (v > values[maxIdx]!) maxIdx = i;
  });
  const activeIdx = hlLabel >= 0 ? hlLabel : maxIdx;

  // Color assignment: highlighted gets brand, others get remaining palette in order.
  const colorFor = (i: number): { color: string; opacity: number } => {
    if (i === activeIdx) return { color: CHART_COLORS.brand, opacity: 1 };
    const rank = i < activeIdx ? i + 1 : i;
    return seriesColor(rank);
  };

  const gap = n > 12 ? 2 : 4;
  const barY = 4;
  const barH = 50;
  const rowH = 40;
  const listTop = barY + barH + 34;
  const h = listTop + n * rowH - 8;
  const primitives: SvgPrimitive[] = [];
  const hits: ChartHitTarget[] = [];

  const nonZeroCount = values.filter((v) => v > 0).length;
  const usableW = Math.max(20, w - Math.max(0, nonZeroCount - 1) * gap);
  let cx = 0;

  for (let i = 0; i < n; i++) {
    const v = values[i]!;
    const pct = Math.round((v / total) * 100);
    const sc = colorFor(i);
    if (v > 0) {
      const segW = Math.max(3, (usableW * v) / total);
      const rx = Math.min(8, segW / 2);
      primitives.push({ kind: "rect", x: cx, y: barY, width: segW, height: barH, rx, fill: sc.color, opacity: sc.opacity });
      // Only the main part: white is unreadable on the lighter colours, and the list has every share.
      if (segW >= 54 && i === activeIdx) {
        primitives.push({
          kind: "text",
          x: cx + 14,
          y: barY + 32,
          text: `${pct}%`,
          fill: CHART_COLORS.onAccent,
          anchor: "start",
          size: 18,
          weight: 600,
        });
      }
      cx += segW + gap;
    }

    const rowY = listTop + i * rowH;
    const rawValStr = formatNum(v, fmt);
    const valStr = truncateText(rawValStr, Math.max(48, Math.round(w * 0.38)), 14);
    const pctStr = `${pct}%`;
    const pctW = 46;
    const valW = estimateTextWidth(valStr, 14) + 12;
    const maxLabelW = Math.max(40, w - 24 - pctW - valW - 10);

    primitives.push({ kind: "circle", cx: 6, cy: rowY - 5, r: 5.5, fill: sc.color, opacity: sc.opacity });
    primitives.push({
      kind: "text",
      x: 22,
      y: rowY,
      text: truncateText(chart.labels[i]!, maxLabelW, 14),
      fill: CHART_COLORS.text,
      anchor: "start",
      size: 14,
      weight: i === activeIdx ? 600 : 400,
    });
    primitives.push({
      kind: "text",
      x: w - pctW - 8,
      y: rowY,
      text: valStr,
      fill: CHART_COLORS.textDim,
      anchor: "end",
      size: 14,
      weight: 400,
    });
    primitives.push({
      kind: "text",
      x: w,
      y: rowY,
      text: pctStr,
      fill: CHART_COLORS.text,
      anchor: "end",
      size: 14,
      weight: 600,
    });
    if (i < n - 1) {
      primitives.push({ kind: "path", d: `M0 ${(rowY + 15).toFixed(1)}H${w}`, stroke: CHART_COLORS.grid, strokeWidth: 1 });
    }

    hits.push({
      x: w / 2,
      y: rowY - 5,
      rect: { x: 0, y: rowY - 22, width: w, height: rowH },
      label: chart.labels[i]!,
      items: [{ name: s.name, value: `${rawValStr} (${pctStr})`, color: sc.color }],
    });
  }

  const topPct = Math.round((values[maxIdx]! / total) * 100);
  const summary = `Breakdown of ${n} parts; largest is ${chart.labels[maxIdx] ?? ""} at ${topPct}%.`;
  return { width: w, height: h, primitives, hits, legend: [], summary };
}

function layoutChange(chart: ChartModel, w: number, formats: ChartFormats): ChartLayout {
  const beforeFmt = formats.cols[0]!;
  const afterFmt = formats.cols[1]!;
  const n = chart.labels.length;
  const before = chart.series[0]!;
  const after = chart.series[1]!;

  const nums: number[] = [];
  const valWidths: number[] = [];
  for (const v of before.values) {
    if (typeof v === "number") {
      nums.push(v);
      valWidths.push(estimateTextWidth(formatNum(v, beforeFmt), 13));
    }
  }
  for (const v of after.values) {
    if (typeof v === "number") {
      nums.push(v);
      valWidths.push(estimateTextWidth(formatNum(v, afterFmt), 14));
    }
  }
  const minVal = nums.length ? Math.min(0, ...nums) : 0;
  const maxVal = nums.length ? Math.max(0, ...nums) : 1;
  const span = maxVal - minVal || 1;

  const maxLabelW = Math.min(Math.round(w * 0.30), Math.max(62, ...chart.labels.map((l) => estimateTextWidth(l, 14) + 12)));
  const maxValW = valWidths.length ? Math.max(...valWidths) : 24;
  const valPad = Math.min(Math.round(w * 0.24), Math.max(42, Math.ceil(maxValW + 18)));
  const trackLeft = maxLabelW + valPad;
  const trackRight = w - valPad;
  const trackW = Math.max(40, trackRight - trackLeft);
  const xAt = (v: number) => trackLeft + (trackW * (v - minVal)) / span;

  const rowH = n > 10 ? 44 : 54;
  const h = Math.max(rowH + 16, n * rowH + 12);
  const primitives: SvgPrimitive[] = [];
  const hits: ChartHitTarget[] = [];

  for (let i = 0; i < n; i++) {
    const y = 26 + i * rowH;
    const bVal = before.values[i];
    const aVal = after.values[i];
    primitives.push({
      kind: "text",
      x: 0,
      y: y + 5,
      text: truncateText(chart.labels[i]!, maxLabelW - 10, 14),
      fill: CHART_COLORS.text,
      anchor: "start",
      size: 14,
      weight: 400,
    });

    const bStr = typeof bVal === "number" ? formatNum(bVal, beforeFmt) : "—";
    const aStr = typeof aVal === "number" ? formatNum(aVal, afterFmt) : "—";

    if (typeof bVal === "number" && typeof aVal === "number") {
      const bx = xAt(bVal);
      const ax = xAt(aVal);
      primitives.push({
        kind: "path",
        d: `M${bx.toFixed(1)} ${y.toFixed(1)}H${ax.toFixed(1)}`,
        stroke: CHART_COLORS.axis,
        strokeWidth: 6,
        strokeLinecap: "round",
      });
      primitives.push({ kind: "circle", cx: bx, cy: y, r: 6.5, fill: CHART_COLORS.textFaint });
      primitives.push({ kind: "circle", cx: ax, cy: y, r: 8.5, fill: CHART_COLORS.brand });

      const close = Math.abs(ax - bx) < 28;
      if (close) {
        const aTxt = truncateText(aStr, Math.max(36, w - maxLabelW), 13);
        const bTxt = truncateText(bStr, Math.max(36, w - maxLabelW), 12);
        const aHalf = estimateTextWidth(aTxt, 13) / 2;
        const bHalf = estimateTextWidth(bTxt, 12) / 2;
        const axClamped = Math.max(maxLabelW + aHalf, Math.min(w - aHalf, ax));
        const bxClamped = Math.max(maxLabelW + bHalf, Math.min(w - bHalf, bx));
        primitives.push({ kind: "text", x: axClamped, y: y - 13, text: aTxt, fill: CHART_COLORS.text, anchor: "middle", size: 13, weight: 600 });
        primitives.push({ kind: "text", x: bxClamped, y: y + 21, text: bTxt, fill: CHART_COLORS.textDim, anchor: "middle", size: 12, weight: 400 });
      } else {
        const aIsLeft = ax < bx;
        const aAvail = aIsLeft ? Math.max(24, ax - 14 - maxLabelW) : Math.max(24, w - (ax + 14));
        const bAvail = aIsLeft ? Math.max(24, w - (bx + 13)) : Math.max(24, bx - 13 - maxLabelW);
        primitives.push({
          kind: "text",
          x: aIsLeft ? ax - 14 : ax + 14,
          y: y + 5,
          text: truncateText(aStr, aAvail, 14),
          fill: CHART_COLORS.text,
          anchor: aIsLeft ? "end" : "start",
          size: 14,
          weight: 600,
        });
        primitives.push({
          kind: "text",
          x: aIsLeft ? bx + 13 : bx - 13,
          y: y + 5,
          text: truncateText(bStr, bAvail, 13),
          fill: CHART_COLORS.textDim,
          anchor: aIsLeft ? "start" : "end",
          size: 13,
          weight: 400,
        });
      }
      hits.push({
        x: (ax + bx) / 2,
        y,
        rect: { x: 0, y: y - rowH / 2, width: w, height: rowH },
        label: chart.labels[i]!,
        items: [
          { name: before.name, value: bStr, color: CHART_COLORS.textFaint },
          { name: after.name, value: aStr, color: CHART_COLORS.brand },
        ],
      });
    } else {
      const only = typeof aVal === "number" ? { x: xAt(aVal), color: CHART_COLORS.brand, str: aStr } : typeof bVal === "number" ? { x: xAt(bVal), color: CHART_COLORS.textFaint, str: bStr } : null;
      if (only) {
        primitives.push({ kind: "circle", cx: only.x, cy: y, r: 7.5, fill: only.color });
        const rightSpace = w - (only.x + 13);
        const leftSpace = only.x - 13 - maxLabelW;
        const placeLeft = rightSpace < estimateTextWidth(only.str, 13) && leftSpace > rightSpace;
        primitives.push({
          kind: "text",
          x: placeLeft ? only.x - 13 : only.x + 13,
          y: y + 5,
          text: truncateText(only.str, Math.max(24, placeLeft ? leftSpace : rightSpace), 13),
          fill: CHART_COLORS.text,
          anchor: placeLeft ? "end" : "start",
          size: 13,
          weight: 600,
        });
      }
      hits.push({
        x: only?.x ?? trackLeft,
        y,
        rect: { x: 0, y: y - rowH / 2, width: w, height: rowH },
        label: chart.labels[i]!,
        items: [
          { name: before.name, value: bStr, color: CHART_COLORS.textFaint },
          { name: after.name, value: aStr, color: CHART_COLORS.brand },
        ],
      });
    }
  }

  const legend: ChartLegendItem[] = [
    { name: after.name, color: CHART_COLORS.brand },
    { name: before.name, color: CHART_COLORS.textFaint },
  ];
  const summary = `Change chart comparing ${before.name} and ${after.name} across ${n} items.`;
  return { width: w, height: h, primitives, hits, legend, summary };
}

function isoToDay(iso: string): number {
  const [y, m, d] = iso.split("-").map(Number) as [number, number, number];
  return Math.floor(Date.UTC(y, m - 1, d) / 86_400_000);
}

const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function dayToLabel(day: number, showMonth: boolean): string {
  const dt = new Date(day * 86_400_000);
  const d = dt.getUTCDate();
  const m = SHORT_MONTHS[dt.getUTCMonth()]!;
  return showMonth ? `${d} ${m}` : String(d);
}

function layoutTimeline(chart: ChartModel, w: number): ChartLayout {
  const n = chart.labels.length;
  const starts = chart.series[0]!.values as Array<string | null>;
  const ends = (chart.series[1]?.values ?? starts.map(() => null)) as Array<string | null>;
  const hlLabel = findHighlightLabelIndex(chart);

  const days: number[] = [];
  for (let i = 0; i < n; i++) {
    if (starts[i]) days.push(isoToDay(starts[i]!));
    if (ends[i]) days.push(isoToDay(ends[i]!));
  }
  const minDay = days.length ? Math.min(...days) : 0;
  const maxDayRaw = days.length ? Math.max(...days) : minDay + 7;
  const spanDays = Math.max(7, maxDayRaw - minDay);
  const padDays = Math.max(2, Math.ceil(spanDays * 0.08));
  const domainStart = minDay;
  const domainEnd = maxDayRaw + padDays;
  const totalDays = Math.max(1, domainEnd - domainStart);

  const xAt = (day: number) => 4 + ((w - 18) * (day - domainStart)) / totalDays;

  const rowH = 44;
  const headerH = 28;
  const h = headerH + n * rowH + 6;
  const primitives: SvgPrimitive[] = [];
  const hits: ChartHitTarget[] = [];

  // Choose tick interval so week/date labels never overlap and stay bounded for wide spans.
  const minTickPx = 54;
  const candidates = [7, 14, 28, 60, 90, 180, 365];
  let stepDays = Math.max(7, Math.ceil((minTickPx * totalDays) / Math.max(1, w - 18)));
  for (const cand of candidates) {
    if (((w - 18) * cand) / totalDays >= minTickPx) {
      stepDays = cand;
      break;
    }
  }
  const tickCount = Math.min(40, Math.floor(totalDays / stepDays));

  let prevMonth = -1;
  for (let ti = 0; ti <= tickCount; ti++) {
    const day = domainStart + ti * stepDays;
    if (day > domainEnd) break;
    const x = xAt(day);
    const dt = new Date(day * 86_400_000);
    const month = dt.getUTCMonth();
    const label = dayToLabel(day, prevMonth !== month);
    prevMonth = month;
    primitives.push({ kind: "path", d: `M${(x + 0.5).toFixed(1)} 22V${h}`, stroke: CHART_COLORS.grid, strokeWidth: 1 });
    if (x + estimateTextWidth(label, 12) <= w) {
      primitives.push({
        kind: "text",
        x,
        y: 13,
        text: label,
        fill: CHART_COLORS.textFaint,
        anchor: "start",
        size: 12,
        weight: 400,
      });
    }
  }

  for (let i = 0; i < n; i++) {
    const sIso = starts[i];
    const eIso = ends[i];
    const y = headerH + i * rowH + 6;
    const isHl = i === hlLabel;
    const effectiveStart = sIso ?? eIso;
    if (!effectiveStart) continue;
    const sDay = isoToDay(effectiveStart);
    const eDay = sIso && eIso ? Math.max(sDay, isoToDay(eIso)) : sDay;
    const isMilestone = !sIso || !eIso || eDay === sDay;
    const label = chart.labels[i]!;

    if (isMilestone) {
      const cx = xAt(sDay);
      const cy = y + 15;
      primitives.push({ kind: "circle", cx, cy, r: 8.5, fill: isHl ? CHART_COLORS.brand : CHART_COLORS.text });
      const spaceLeft = cx - 18;
      const spaceRight = w - cx - 18;
      const placeLeft = spaceLeft >= Math.min(estimateTextWidth(label, 13), spaceRight);
      primitives.push({
        kind: "text",
        x: placeLeft ? cx - 15 : cx + 15,
        y: cy + 5,
        text: truncateText(label, Math.max(40, placeLeft ? spaceLeft : spaceRight), 13),
        fill: CHART_COLORS.text,
        anchor: placeLeft ? "end" : "start",
        size: 13,
        weight: 600,
        halo: true,
      });
      hits.push({
        x: cx,
        y: cy,
        rect: { x: 0, y, width: w, height: rowH - 6 },
        label,
        items: [{ name: sIso ? chart.series[0]!.name : (chart.series[1]?.name ?? "End"), value: effectiveStart, color: isHl ? CHART_COLORS.brand : CHART_COLORS.text }],
      });
    } else {
      const bx = xAt(sDay);
      const bw = Math.max(10, xAt(eDay) - bx);
      const barH = 30;
      const fill = isHl ? CHART_COLORS.brand : i === 0 ? CHART_COLORS.quietBar : CHART_COLORS.surfaceRaised;
      const stroke = isHl || i === 0 ? undefined : CHART_COLORS.axis;
      primitives.push({ kind: "rect", x: bx, y, width: bw, height: barH, rx: 8, fill, stroke, strokeWidth: stroke ? 1 : undefined });

      const labelW = estimateTextWidth(label, 13);
      if (bw >= labelW + 20) {
        primitives.push({
          kind: "text",
          x: bx + 11,
          y: y + 20,
          text: label,
          fill: CHART_COLORS.text,
          anchor: "start",
          size: 13,
          weight: 500,
        });
      } else {
        const spaceLeft = bx - 10;
        const spaceRight = w - (bx + bw) - 10;
        const placeLeft = spaceLeft >= Math.min(labelW, spaceRight) && spaceLeft >= 48;
        primitives.push({
          kind: "text",
          x: placeLeft ? bx - 9 : bx + bw + 9,
          y: y + 20,
          text: truncateText(label, Math.max(40, placeLeft ? spaceLeft : spaceRight), 13),
          fill: CHART_COLORS.text,
          anchor: placeLeft ? "end" : "start",
          size: 13,
          weight: 500,
          halo: true,
        });
      }
      hits.push({
        x: bx + bw / 2,
        y: y + barH / 2,
        rect: { x: 0, y, width: w, height: barH },
        label,
        items: [
          { name: chart.series[0]!.name, value: sIso, color: CHART_COLORS.brand },
          { name: chart.series[1]?.name ?? "End", value: eIso!, color: CHART_COLORS.textDim },
        ],
      });
    }
  }

  const summary = `Timeline chart with ${n} items from ${new Date(minDay * 86_400_000).toISOString().slice(0, 10)} to ${new Date(maxDayRaw * 86_400_000).toISOString().slice(0, 10)}.`;
  return { width: w, height: h, primitives, hits, legend: [], summary };
}

function layoutHeatmap(chart: ChartModel, w: number, formats: ChartFormats): ChartLayout {
  const fmt = formats.shared;
  const colFmt = (cIdx: number) => formats.cols[cIdx]!;
  const rows = chart.labels.length;
  const cols = chart.series.length;

  let maxVal = 0;
  let peakR = -1;
  let peakC = -1;
  for (let c = 0; c < cols; c++) {
    for (let r = 0; r < rows; r++) {
      const v = chart.series[c]!.values[r];
      if (typeof v === "number" && v > maxVal) {
        maxVal = v;
        peakR = r;
        peakC = c;
      }
    }
  }

  const labelColW = Math.min(Math.round(w * 0.28), Math.max(40, ...chart.labels.map((l) => estimateTextWidth(l, 13) + 12)));
  const gap = cols > 10 || rows > 14 ? 2 : 4;
  const cellW = Math.max(8, (w - labelColW - gap * Math.max(0, cols - 1)) / Math.max(1, cols));
  const cellH = Math.min(34, Math.max(18, Math.round(cellW * 0.56)));
  const rx = Math.min(7, cellW / 3, cellH / 3);
  const bottomH = 26;
  const h = rows * cellH + Math.max(0, rows - 1) * gap + bottomH;

  const primitives: SvgPrimitive[] = [];
  const hits: ChartHitTarget[] = [];

  for (let r = 0; r < rows; r++) {
    const y = r * (cellH + gap);
    const isPeakRow = r === peakR;
    primitives.push({
      kind: "text",
      x: 0,
      y: y + cellH / 2 + 5,
      text: truncateText(chart.labels[r]!, labelColW - 8, 13),
      fill: isPeakRow ? CHART_COLORS.text : CHART_COLORS.textDim,
      anchor: "start",
      size: 13,
      weight: isPeakRow ? 600 : 400,
    });

    for (let c = 0; c < cols; c++) {
      const x = labelColW + c * (cellW + gap);
      const v = chart.series[c]!.values[r];
      primitives.push({ kind: "rect", x, y, width: cellW, height: cellH, rx, fill: CHART_COLORS.grid });
      if (typeof v === "number" && maxVal > 0 && v > 0) {
        const op = Number(Math.pow(Math.min(1, v / maxVal), 1.25).toFixed(2));
        primitives.push({ kind: "rect", x, y, width: cellW, height: cellH, rx, fill: CHART_COLORS.brand, opacity: op });
      }
      hits.push({
        x: x + cellW / 2,
        y: y + cellH / 2,
        rect: { x, y, width: cellW, height: cellH },
        label: `${chart.labels[r]} · ${chart.series[c]!.name}`,
        items: [{ name: chart.series[c]!.name, value: typeof v === "number" ? formatNum(v, colFmt(c)) : "—", color: CHART_COLORS.brand }],
      });
    }
  }

  // Column labels along bottom, thinned so they never overlap.
  const colXs = chart.series.map((_, c) => labelColW + c * (cellW + gap) + cellW / 2);
  const colNames = chart.series.map((s) => s.name);
  const xLabels = thinXLabels(colNames, colXs, labelColW, w, 12, peakC);
  for (const xl of xLabels) {
    const isPeak = xl.index === peakC;
    primitives.push({
      kind: "text",
      x: xl.x,
      y: h - 4,
      text: xl.text,
      fill: isPeak ? CHART_COLORS.text : CHART_COLORS.textFaint,
      anchor: xl.anchor,
      size: 12,
      weight: isPeak ? 600 : 400,
    });
  }

  const peakText = peakR >= 0 && peakC >= 0 ? `peak is ${chart.labels[peakR]} at ${chart.series[peakC]!.name} (${formatNum(maxVal, colFmt(peakC))})` : "all values are zero";
  const summary = `Heat map of ${rows} rows by ${cols} columns; ${peakText}.`;
  return { width: w, height: h, primitives, hits, legend: [], summary };
}

function layoutScatter(chart: ChartModel, w: number, formats: ChartFormats): ChartLayout {
  const xFmt = formats.cols[0]!;
  const yFmt = formats.cols[1]!;
  const n = chart.labels.length;
  const xsRaw = chart.series[0]!.values;
  const ysRaw = chart.series[1]!.values;
  const hlLabel = findHighlightLabelIndex(chart);

  const pts: Array<{ i: number; x: number; y: number; label: string }> = [];
  for (let i = 0; i < n; i++) {
    const xv = xsRaw[i];
    const yv = ysRaw[i];
    if (typeof xv === "number" && typeof yv === "number") {
      pts.push({ i, x: xv, y: yv, label: chart.labels[i]! });
    }
  }

  const xMin = pts.length ? Math.min(...pts.map((p) => p.x)) : 0;
  const xMax = pts.length ? Math.max(...pts.map((p) => p.x)) : 1;
  const yMin = pts.length ? Math.min(...pts.map((p) => p.y)) : 0;
  const yMax = pts.length ? Math.max(...pts.map((p) => p.y)) : 1;

  const xPad = Math.max(1, Math.abs(xMin) * 0.05);
  const yPad = Math.max(1, Math.abs(yMin) * 0.05);
  const xScale = niceTicks(xMin === xMax ? xMin - xPad : xMin, xMin === xMax ? xMax + xPad : xMax, 4);
  const yScale = niceTicks(yMin === yMax ? yMin - yPad : yMin, yMin === yMax ? yMax + yPad : yMax, 3);
  const xSpan = xScale.max - xScale.min || 1;
  const ySpan = yScale.max - yScale.min || 1;

  const yTickLabels = yScale.ticks.map((t) => formatTick(t, yFmt, yScale.step));
  const maxYTickW = Math.max(28, ...yTickLabels.map((t) => estimateTextWidth(t, 12)));
  const L = Math.min(Math.round(w * 0.30), Math.max(42, Math.ceil(maxYTickW + 12)));
  const R = 18;
  const TOP = 24;
  const B = 38;
  const h = Math.min(260, Math.max(200, Math.round(w * 0.46)));
  const plotW = Math.max(80, w - L - R);
  const plotH = Math.max(80, h - TOP - B);

  const xAt = (v: number) => L + (plotW * (v - xScale.min)) / xSpan;
  const yAt = (v: number) => TOP + plotH * (1 - (v - yScale.min) / ySpan);

  const primitives: SvgPrimitive[] = [];
  const hits: ChartHitTarget[] = [];

  // Y gridlines & ticks.
  for (let ti = 0; ti < yScale.ticks.length; ti++) {
    const t = yScale.ticks[ti]!;
    const y = yAt(t);
    primitives.push({ kind: "path", d: `M${L} ${y.toFixed(1)}H${w - R}`, stroke: t === 0 ? CHART_COLORS.axis : CHART_COLORS.grid, strokeWidth: 1 });
    primitives.push({ kind: "text", x: L - 8, y: y + 4, text: truncateText(yTickLabels[ti]!, Math.max(20, L - 8), 12), fill: CHART_COLORS.textFaint, anchor: "end", size: 12, weight: 400 });
  }
  // X ticks (thinned).
  const xTickLabels = xScale.ticks.map((t) => formatTick(t, xFmt, xScale.step));
  const xTickPx = xScale.ticks.map((t) => xAt(t));
  for (const xl of thinXLabels(xTickLabels, xTickPx, L, w - R, 12, -1)) {
    primitives.push({ kind: "text", x: xl.x, y: h - 18, text: xl.text, fill: CHART_COLORS.textFaint, anchor: xl.anchor, size: 12, weight: 400 });
  }

  // Axis names.
  primitives.push({ kind: "text", x: L, y: 12, text: truncateText(chart.series[1]!.name, 140, 12), fill: CHART_COLORS.textDim, anchor: "start", size: 12, weight: 500 });
  primitives.push({ kind: "text", x: w - R, y: h - 3, text: truncateText(chart.series[0]!.name, 160, 12), fill: CHART_COLORS.textDim, anchor: "end", size: 12, weight: 500 });

  // Draw dots and place non-overlapping labels (highlighted point first).
  const placedBoxes: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];
  const ordered = [...pts].sort((a, b) => (a.i === hlLabel ? -1 : b.i === hlLabel ? 1 : 0));

  for (const p of pts) {
    const cx = xAt(p.x);
    const cy = yAt(p.y);
    const isHl = p.i === hlLabel;
    if (isHl) {
      primitives.push({ kind: "circle", cx, cy, r: 10, fill: CHART_COLORS.brand, opacity: 0.25 });
    }
    primitives.push({ kind: "circle", cx, cy, r: isHl ? 6 : 5, fill: isHl ? CHART_COLORS.brand : "#a79ff5" });
    placedBoxes.push({ x1: cx - 7, y1: cy - 7, x2: cx + 7, y2: cy + 7 });

    hits.push({
      x: cx,
      y: cy,
      label: p.label,
      items: [
        { name: chart.series[0]!.name, value: formatNum(p.x, xFmt), color: isHl ? CHART_COLORS.brand : "#a79ff5" },
        { name: chart.series[1]!.name, value: formatNum(p.y, yFmt), color: isHl ? CHART_COLORS.brand : "#a79ff5" },
      ],
    });
  }

  const overlaps = (box: { x1: number; y1: number; x2: number; y2: number }) =>
    placedBoxes.some((b) => box.x1 < b.x2 + 2 && box.x2 + 2 > b.x1 && box.y1 < b.y2 + 2 && box.y2 + 2 > b.y1);

  for (const p of ordered) {
    const cx = xAt(p.x);
    const cy = yAt(p.y);
    const isHl = p.i === hlLabel;
    const text = truncateText(p.label, 96, 12);
    const tw = estimateTextWidth(text, 12);
    const th = 14;
    const candidates: Array<{ x: number; y: number; anchor: "start" | "middle" | "end"; box: { x1: number; y1: number; x2: number; y2: number } }> = [
      { x: cx + 10, y: cy + 4, anchor: "start", box: { x1: cx + 9, y1: cy - 8, x2: cx + 10 + tw, y2: cy + 6 } },
      { x: cx, y: cy - 11, anchor: "middle", box: { x1: cx - tw / 2, y1: cy - 11 - th, x2: cx + tw / 2, y2: cy - 9 } },
      { x: cx - 10, y: cy + 4, anchor: "end", box: { x1: cx - 10 - tw, y1: cy - 8, x2: cx - 9, y2: cy + 6 } },
      { x: cx, y: cy + 19, anchor: "middle", box: { x1: cx - tw / 2, y1: cy + 7, x2: cx + tw / 2, y2: cy + 21 } },
    ];
    for (const c of candidates) {
      if (c.box.x1 < L || c.box.x2 > w - 2 || c.box.y1 < TOP - 6 || c.box.y2 > h - B + 4) continue;
      if (overlaps(c.box)) continue;
      placedBoxes.push(c.box);
      primitives.push({
        kind: "text",
        x: c.x,
        y: c.y,
        text,
        fill: isHl ? CHART_COLORS.text : CHART_COLORS.textDim,
        anchor: c.anchor,
        size: 12,
        weight: isHl ? 600 : 400,
      });
      break;
    }
  }

  const summary = `Scatter plot of ${pts.length} points comparing ${chart.series[0]!.name} and ${chart.series[1]!.name}.`;
  return { width: w, height: h, primitives, hits, legend: [], summary };
}

/** Computes the pure SVG layout for any parsed ChartModel at the given pixel width. */
export function layoutChart(chart: ChartModel, rawWidth: number): ChartLayout {
  const w = Math.max(260, Math.min(1000, Math.round(rawWidth || 560)));
  const formats = detectChartFormats(chart);
  switch (chart.type) {
    case "line":
      return layoutLine(chart, w, formats);
    case "bars":
      return layoutBars(chart, w, formats);
    case "stacked":
      return layoutStacked(chart, w, formats);
    case "ranking":
      return layoutRanking(chart, w, formats);
    case "parts":
      return layoutParts(chart, w, formats);
    case "change":
      return layoutChange(chart, w, formats);
    case "timeline":
      return layoutTimeline(chart, w);
    case "heatmap":
      return layoutHeatmap(chart, w, formats);
    case "scatter":
      return layoutScatter(chart, w, formats);
  }
}

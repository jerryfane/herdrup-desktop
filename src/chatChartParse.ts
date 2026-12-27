import type { Token, Tokens } from "marked";
import type { DirectiveToken } from "./chatDirectives";

// Pure parser (no DOM) from a `:::chart` DirectiveToken to a typed ChartModel, following
// SPEC-charts.md. Any invalid shape, unknown type, non-numeric series, >400 rows, >8 series,
// or unclosed streaming block returns `{ kind: "table" }` so the caller renders the plain table.

export type ChartType =
  | "line"
  | "bars"
  | "stacked"
  | "ranking"
  | "parts"
  | "change"
  | "timeline"
  | "heatmap"
  | "scatter";

export interface ChartSeries {
  name: string;
  values: Array<number | string | null>;
}

export interface ChartModel {
  type: ChartType;
  title: string | null;
  unit: string | null;
  highlight: string | null;
  note: string | null;
  labels: string[];
  series: ChartSeries[];
  /** Preserved raw cell text per series, for formatting cues (e.g. currency/percent). */
  rawCells: string[][];
  /** Reconstructed GFM table text for Copy. */
  tableMarkdown: string;
}

export type ChartParseResult =
  | {
      kind: "chart";
      chart: ChartModel;
      tableTokenIndex: number;
      /** Index of the paragraph token directly before the table that held options, if consumed. */
      optionsTokenIndex: number | null;
      /** When the options line was the last line of a multi-line paragraph, the remaining prefix text. */
      optionsParagraphPrefix: string | null;
    }
  | { kind: "table" };

export const MAX_CHART_ROWS = 400;
export const MAX_CHART_SERIES = 8;

const TYPE_ALIASES = new Map<string, ChartType>([
  ["line", "line"],
  ["area", "line"],
  ["bars", "bars"],
  ["bar", "bars"],
  ["column", "bars"],
  ["stacked", "stacked"],
  ["ranking", "ranking"],
  ["hbar", "ranking"],
  ["parts", "parts"],
  ["pie", "parts"],
  ["donut", "parts"],
  ["change", "change"],
  ["beforeafter", "change"],
  ["dumbbell", "change"],
  ["timeline", "timeline"],
  ["gantt", "timeline"],
  ["plan", "timeline"],
  ["heatmap", "heatmap"],
  ["scatter", "scatter"],
]);

const KNOWN_OPTION_KEYS = new Set(["type", "unit", "highlight", "note"]);

export interface ParsedChartOptions {
  type?: string;
  unit?: string;
  highlight?: string;
  note?: string;
}

/** Parses a single options line (`key: value; key: value`). Consumed only when its first pair has
 *  a known key (`type`, `unit`, `highlight`, `note`, case-insensitive); unknown keys are ignored. */
export function parseChartOptions(line: string): ParsedChartOptions | null {
  const trimmed = line.trim();
  if (!trimmed || trimmed.includes("\n")) return null;
  const parts = trimmed.split(";");
  const firstColon = parts[0]!.indexOf(":");
  if (firstColon <= 0) return null;
  const firstKey = parts[0]!.slice(0, firstColon).trim().toLowerCase();
  if (!KNOWN_OPTION_KEYS.has(firstKey)) return null;

  const opts: ParsedChartOptions = {};
  for (const part of parts) {
    const seg = part.trim();
    if (!seg) continue;
    const colon = seg.indexOf(":");
    if (colon <= 0) continue;
    const key = seg.slice(0, colon).trim().toLowerCase();
    const val = seg.slice(colon + 1).trim();
    if (!val) continue;
    if (key === "type") opts.type = val;
    else if (key === "unit") opts.unit = val;
    else if (key === "highlight") opts.highlight = val;
    else if (key === "note") opts.note = val;
  }
  return opts;
}

/** Whether a cell represents an explicit gap: empty, `-` alone, or `n/a` (case-insensitive). */
export function isGapCell(raw: string): boolean {
  const s = raw.trim();
  return s === "" || s === "-" || s === "−" || /^n\/a$/i.test(s);
}

/** Parses a numeric cell according to SPEC-charts.md:
 *  optional currency sign, percent sign, spaces and thousands separators, minus as `-` or `−`.
 *  `12,480` -> 12480, `12,5` -> 12.5, `1.234,5` -> 1234.5, `1,234.5` -> 1234.5;
 *  a lone separator followed by exactly three digits is a thousands separator only for a comma.
 *  Returns `null` for a gap, `number` for valid number, or `undefined` if not a valid number. */
export function parseChartNumber(raw: string): number | null | undefined {
  if (isGapCell(raw)) return null;
  let s = raw.trim();

  // Strip leading/trailing currency symbols and percent signs.
  // Support minus before or after currency sign (e.g. -€10 or €-10 or −€10).
  let negative = false;
  s = s.replace(/^([+\-−])\s*/, (_, sign: string) => {
    if (sign === "-" || sign === "−") negative = true;
    return "";
  });
  s = s.replace(/^[€$£¥]\s*/, "");
  s = s.replace(/^([+\-−])\s*/, (_, sign: string) => {
    if (sign === "-" || sign === "−") negative = true;
    return "";
  });
  s = s.replace(/\s*(?:%|[€$£¥])$/, "");

  // Remove space/NBSP/thin-space thousands separators between digits.
  s = s.replace(/[\s\u00a0\u202f]+/g, "");
  if (!s || !/^\d[\d.,]*$/.test(s)) return undefined;

  const commas = (s.match(/,/g) ?? []).length;
  const dots = (s.match(/\./g) ?? []).length;

  let normalized: string;
  if (commas > 0 && dots > 0) {
    // Whichever appears last is the decimal separator.
    const lastComma = s.lastIndexOf(",");
    const lastDot = s.lastIndexOf(".");
    if (lastComma > lastDot) {
      // e.g. 1.234,5 or 1.234.567,89
      if (commas > 1) return undefined;
      normalized = s.replace(/\./g, "").replace(",", ".");
    } else {
      // e.g. 1,234.5 or 1,234,567.89
      if (dots > 1) return undefined;
      normalized = s.replace(/,/g, "");
    }
  } else if (commas > 1) {
    // Multiple commas: must be thousands separators (e.g. 1,234,567).
    if (!/^\d{1,3}(?:,\d{3})+$/.test(s)) return undefined;
    normalized = s.replace(/,/g, "");
  } else if (dots > 1) {
    // Multiple dots: must be thousands separators (e.g. 1.234.567).
    if (!/^\d{1,3}(?:\.\d{3})+$/.test(s)) return undefined;
    normalized = s.replace(/\./g, "");
  } else if (commas === 1) {
    // Lone comma: thousands separator if followed by exactly 3 digits (and 1-3 digits before), else decimal.
    const [head, tail] = s.split(",") as [string, string];
    if (/^\d{1,3}$/.test(head) && /^\d{3}$/.test(tail)) {
      normalized = head + tail;
    } else if (/^\d+$/.test(head) && /^\d+$/.test(tail)) {
      normalized = `${head}.${tail}`;
    } else {
      return undefined;
    }
  } else if (dots === 1) {
    // Lone dot: always decimal (even when followed by 3 digits, per spec).
    const [head, tail] = s.split(".") as [string, string];
    if (!/^\d+$/.test(head) || !/^\d+$/.test(tail)) return undefined;
    normalized = s;
  } else {
    normalized = s;
  }

  const num = Number(normalized);
  if (!Number.isFinite(num)) return undefined;
  return negative ? (num === 0 ? 0 : -num) : num;
}

const MONTHS = new Map<string, number>([
  ["jan", 1], ["january", 1],
  ["feb", 2], ["february", 2],
  ["mar", 3], ["march", 3],
  ["apr", 4], ["april", 4],
  ["may", 5],
  ["jun", 6], ["june", 6],
  ["jul", 7], ["july", 7],
  ["aug", 8], ["august", 8],
  ["sep", 9], ["sept", 9], ["september", 9],
  ["oct", 10], ["october", 10],
  ["nov", 11], ["november", 11],
  ["dec", 12], ["december", 12],
]);

function validYMD(year: number, month: number, day: number): string | null {
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const d = new Date(Date.UTC(year, month - 1, day));
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) return null;
  const mm = String(month).padStart(2, "0");
  const dd = String(day).padStart(2, "0");
  return `${String(year).padStart(4, "0")}-${mm}-${dd}`;
}

/** Parses a timeline date cell: ISO (`YYYY-MM-DD`) or `4 Jan 2027` (day month year).
 *  Returns `null` for a gap, ISO `"YYYY-MM-DD"` string for valid date, or `undefined` if invalid. */
export function parseChartDate(raw: string): string | null | undefined {
  if (isGapCell(raw)) return null;
  const s = raw.trim();
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (iso) {
    const out = validYMD(Number(iso[1]), Number(iso[2]), Number(iso[3]));
    return out ?? undefined;
  }
  const dmy = /^(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})$/.exec(s);
  if (dmy) {
    const month = MONTHS.get(dmy[2]!.toLowerCase());
    if (!month) return undefined;
    const out = validYMD(Number(dmy[3]), month, Number(dmy[1]));
    return out ?? undefined;
  }
  return undefined;
}

/** Whether a first-column label looks like a date or month (for inferring `line` when >= 5 rows). */
export function isDateOrMonthLabel(raw: string): boolean {
  const s = raw.trim();
  if (!s) return false;
  // ISO date or YYYY-MM
  if (/^\d{4}-\d{2}(?:-\d{2})?$/.test(s)) return true;
  // Month name alone or with year (e.g. "Jan", "January", "Jan 2026", "Dec '26")
  const monthOnly = /^([A-Za-z]+)(?:\s+(?:'?\d{2}|\d{4}))?$/.exec(s);
  if (monthOnly && MONTHS.has(monthOnly[1]!.toLowerCase())) return true;
  // Day + Month (+ optional year), e.g. "4 Jan", "4 Jan 2027"
  const dayMonth = /^(\d{1,2})\s+([A-Za-z]+)(?:\s+\d{4})?$/.exec(s);
  if (dayMonth && MONTHS.has(dayMonth[2]!.toLowerCase())) return true;
  // Month + Day (+ optional year), e.g. "Jan 4", "Jan 4, 2027"
  const monthDay = /^([A-Za-z]+)\s+(\d{1,2})(?:,?\s+\d{4})?$/.exec(s);
  if (monthDay && MONTHS.has(monthDay[1]!.toLowerCase())) return true;
  return false;
}

function buildTableMarkdown(table: Tokens.Table): string {
  const esc = (s: string) => s.replace(/\|/g, "\\|").replace(/\n/g, " ");
  const header = `| ${table.header.map((c) => esc(c.text.trim())).join(" | ")} |`;
  const sep = `| ${table.align.map((a) => (a === "right" ? "---:" : a === "center" ? ":---:" : "---")).join(" | ")} |`;
  const rows = table.rows.map((r) => `| ${r.map((c) => esc(c.text.trim())).join(" | ")} |`);
  return [header, sep, ...rows].join("\n");
}

/** Infers chart type when `type` option is omitted (SPEC-charts.md):
 *  - dates or months in the first column with at least 5 rows = line
 *  - one series with more than 7 rows or labels longer than 12 characters = ranking
 *  - else bars */
function inferChartType(labels: string[], seriesCount: number): ChartType {
  if (labels.length >= 5 && labels.every(isDateOrMonthLabel)) return "line";
  if (seriesCount === 1 && (labels.length > 7 || labels.some((l) => l.length > 12))) return "ranking";
  return "bars";
}

/** Parses a `:::chart` DirectiveToken into a ChartModel or `{ kind: "table" }` fallback. */
export function parseChartDirective(token: DirectiveToken): ChartParseResult {
  if (token.name !== "chart" || !token.closed) return { kind: "table" };

  // Find all table tokens directly inside the directive. Must be exactly one.
  const tableIndices: number[] = [];
  for (let i = 0; i < token.tokens.length; i++) {
    if (token.tokens[i]!.type === "table") tableIndices.push(i);
  }
  if (tableIndices.length !== 1) return { kind: "table" };
  const tableTokenIndex = tableIndices[0]!;
  const table = token.tokens[tableTokenIndex] as Tokens.Table;

  // Inspect the token directly before the table (skipping space tokens) for an options line.
  let optionsTokenIndex: number | null = null;
  let optionsParagraphPrefix: string | null = null;
  let opts: ParsedChartOptions | null = null;
  let prevIdx = tableTokenIndex - 1;
  while (prevIdx >= 0 && token.tokens[prevIdx]!.type === "space") prevIdx--;
  if (prevIdx >= 0 && token.tokens[prevIdx]!.type === "paragraph") {
    const para = token.tokens[prevIdx] as Tokens.Paragraph;
    const text = para.text.trim();
    if (!text.includes("\n")) {
      const parsed = parseChartOptions(text);
      if (parsed) {
        opts = parsed;
        optionsTokenIndex = prevIdx;
      }
    } else {
      const lines = para.text.split("\n");
      const lastLine = lines[lines.length - 1] ?? "";
      const parsed = parseChartOptions(lastLine);
      if (parsed) {
        opts = parsed;
        optionsTokenIndex = prevIdx;
        optionsParagraphPrefix = lines.slice(0, -1).join("\n");
      }
    }
  }

  // Validate table dimensions.
  const colCount = table.header.length;
  const seriesCount = colCount - 1;
  const rowCount = table.rows.length;
  if (seriesCount < 1 || seriesCount > MAX_CHART_SERIES) return { kind: "table" };
  if (rowCount < 1 || rowCount > MAX_CHART_ROWS) return { kind: "table" };

  const labels = table.rows.map((row) => (row[0]?.text ?? "").trim());
  const seriesNames = table.header.slice(1).map((cell) => cell.text.trim());
  const rawCells: string[][] = seriesNames.map((_, sIdx) =>
    table.rows.map((row) => (row[sIdx + 1]?.text ?? "").trim()),
  );

  // Resolve chart type (explicit or inferred).
  let chartType: ChartType;
  if (opts?.type !== undefined) {
    const resolved = TYPE_ALIASES.get(opts.type.trim().toLowerCase());
    if (!resolved) return { kind: "table" };
    chartType = resolved;
  } else {
    chartType = inferChartType(labels, seriesCount);
  }

  // Validate shape and parse cell values per chart type.
  const series: ChartSeries[] = [];
  if (chartType === "timeline") {
    if (seriesCount < 1 || seriesCount > 2) return { kind: "table" };
    let anyDate = false;
    for (let s = 0; s < seriesCount; s++) {
      const values: Array<string | null> = [];
      for (let r = 0; r < rowCount; r++) {
        const parsed = parseChartDate(rawCells[s]![r]!);
        if (parsed === undefined) return { kind: "table" };
        if (parsed !== null) anyDate = true;
        values.push(parsed);
      }
      series.push({ name: seriesNames[s]!, values });
    }
    // Every timeline row must have at least a start date.
    if (!anyDate || series[0]!.values.some((v) => v === null)) return { kind: "table" };
  } else {
    if (chartType === "stacked" && seriesCount < 2) return { kind: "table" };
    if (chartType === "ranking" && seriesCount !== 1) return { kind: "table" };
    if (chartType === "parts" && seriesCount !== 1) return { kind: "table" };
    if (chartType === "change" && seriesCount !== 2) return { kind: "table" };
    if (chartType === "heatmap" && seriesCount < 2) return { kind: "table" };
    if (chartType === "scatter" && seriesCount !== 2) return { kind: "table" };

    let anyNumber = false;
    let partsSum = 0;
    for (let s = 0; s < seriesCount; s++) {
      const values: Array<number | null> = [];
      for (let r = 0; r < rowCount; r++) {
        const parsed = parseChartNumber(rawCells[s]![r]!);
        if (parsed === undefined) return { kind: "table" };
        if (parsed !== null) {
          anyNumber = true;
          if ((chartType === "parts" || chartType === "heatmap" || chartType === "stacked") && parsed < 0) {
            return { kind: "table" };
          }
          if (chartType === "parts") partsSum += parsed;
        }
        values.push(parsed);
      }
      series.push({ name: seriesNames[s]!, values });
    }
    if (!anyNumber) return { kind: "table" };
    if (chartType === "parts" && partsSum <= 0) return { kind: "table" };
  }

  return {
    kind: "chart",
    tableTokenIndex,
    optionsTokenIndex,
    optionsParagraphPrefix,
    chart: {
      type: chartType,
      title: token.title.trim() ? token.title.trim() : null,
      unit: opts?.unit ?? null,
      highlight: opts?.highlight ?? null,
      note: opts?.note ?? null,
      labels,
      series,
      rawCells,
      tableMarkdown: buildTableMarkdown(table),
    },
  };
}

/** Walks a marked token tree in document order and returns the first `:::chart` DirectiveToken. */
export function findFirstChartDirective(tokens: Token[]): DirectiveToken | null {
  for (const token of tokens) {
    if (token.type === "chatDirective") {
      const dir = token as unknown as DirectiveToken;
      if (dir.name === "chart") return dir;
      const nested = findFirstChartDirective(dir.tokens);
      if (nested) return nested;
    } else if ("tokens" in token && Array.isArray(token.tokens)) {
      const nested = findFirstChartDirective(token.tokens as Token[]);
      if (nested) return nested;
    } else if (token.type === "list") {
      for (const item of (token as Tokens.List).items) {
        const nested = findFirstChartDirective(item.tokens);
        if (nested) return nested;
      }
    }
  }
  return null;
}

/** RFC 4180 CSV/TSV parser with strict bounds for untrusted files. */

export const MAX_SHEET_ROWS = 100_000;
export const MAX_SHEET_COLS = 200;
export const MAX_SHEET_CELLS = 500_000;

export interface ParsedSheet {
  name: string;
  rows: string[][];
  truncated: boolean;
}

export function detectDelimiter(text: string, hintMime?: string): string {
  if (hintMime === "text/tab-separated-values") return "\t";
  const sample = text.slice(0, 4096);
  const lines = sample.split(/\r\n|\n|\r/).filter(l => l.trim().length > 0).slice(0, 5);
  if (lines.length === 0) return ",";
  const candidates = [",", "\t", ";"];
  let best = ",";
  let bestScore = -1;
  for (const delim of candidates) {
    const counts = lines.map(l => countOutsideQuotes(l, delim));
    const min = Math.min(...counts);
    const max = Math.max(...counts);
    if (max === 0) continue;
    // Prefer consistent non-zero counts across sample lines.
    const score = min * 10 + (min === max ? 5 : 0) + max;
    if (score > bestScore) {
      bestScore = score;
      best = delim;
    }
  }
  return best;
}

function countOutsideQuotes(line: string, delim: string): number {
  let inQuotes = false;
  let count = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === "\"") {
      if (inQuotes && line[i + 1] === "\"") { i++; continue; }
      inQuotes = !inQuotes;
    } else if (!inQuotes && ch === delim) {
      count++;
    }
  }
  return count;
}

export const MAX_SHEET_CELL_CHARS = 8192;

export function parseCsv(text: string, name = "Sheet 1", hintMime?: string): ParsedSheet {
  const clean = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const delim = detectDelimiter(clean, hintMime);
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let totalCells = 0;
  let truncated = false;
  let limitReached = false;

  const pushCell = () => {
    if (row.length < MAX_SHEET_COLS) {
      row.push(field);
      totalCells++;
    }
    field = "";
  };

  const pushRow = () => {
    pushCell();
    if (rows.length < MAX_SHEET_ROWS) {
      rows.push(row);
    } else {
      truncated = true;
      limitReached = true;
    }
    row = [];
  };

  const len = clean.length;
  for (let i = 0; i < len; i++) {
    if (rows.length >= MAX_SHEET_ROWS || totalCells >= MAX_SHEET_CELLS) {
      truncated = true;
      limitReached = true;
      break;
    }
    const ch = clean[i]!;
    if (inQuotes) {
      if (ch === "\"") {
        if (clean[i + 1] === "\"") {
          if (field.length < MAX_SHEET_CELL_CHARS) field += "\"";
          else truncated = true;
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        if (field.length < MAX_SHEET_CELL_CHARS) field += ch;
        else truncated = true;
      }
      continue;
    }
    if (ch === "\"" && field.length === 0) {
      inQuotes = true;
    } else if (ch === delim) {
      pushCell();
    } else if (ch === "\r") {
      if (clean[i + 1] === "\n") i++;
      pushRow();
    } else if (ch === "\n") {
      pushRow();
    } else {
      if (field.length < MAX_SHEET_CELL_CHARS) field += ch;
      else truncated = true;
    }
  }

  if (!limitReached && (field.length > 0 || row.length > 0)) {
    pushRow();
  }
  // Drop trailing empty line from final newline.
  while (rows.length > 1) {
    const last = rows[rows.length - 1]!;
    if (last.length === 1 && last[0] === "") rows.pop();
    else break;
  }

  return { name, rows, truncated };
}

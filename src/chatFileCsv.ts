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

export interface ParseCsvOptions {
  /** Discard a trailing record that reaches EOF without an unquoted line break (for truncated prefix reads). */
  dropPartialFinalRecord?: boolean;
}

export function parseCsv(
  text: string,
  name = "Sheet 1",
  hintMime?: string,
  options?: ParseCsvOptions,
): ParsedSheet {
  const dropPartialFinalRecord = options?.dropPartialFinalRecord === true;
  const clean = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const delim = detectDelimiter(clean, hintMime);
  const delimCode = delim.charCodeAt(0);
  const rowCap = MAX_SHEET_ROWS;

  const rows: string[][] = [];
  let totalCells = 0;
  let truncated = false;
  const len = clean.length;
  let i = 0;

  while (i < len) {
    if (rows.length >= rowCap || totalCells >= MAX_SHEET_CELLS) {
      truncated = true;
      break;
    }

    const row: string[] = [];
    let recordTerminated = false;
    while (i <= len) {
      if (totalCells >= MAX_SHEET_CELLS) {
        truncated = true;
        break;
      }

      let val: string;
      if (i < len && clean.charCodeAt(i) === 34 /* " */) {
        i++; // skip opening quote
        let segStart = i;
        let parts: string[] | null = null;
        let outLen = 0;
        let closed = false;
        while (i < len) {
          const code = clean.charCodeAt(i);
          if (code === 34 /* " */) {
            if (i + 1 < len && clean.charCodeAt(i + 1) === 34) {
              const seg = clean.slice(segStart, i + 1);
              if (outLen < MAX_SHEET_CELL_CHARS) {
                const take = seg.slice(0, MAX_SHEET_CELL_CHARS - outLen);
                if (!parts) parts = [take];
                else parts.push(take);
                outLen += take.length;
                if (take.length < seg.length) truncated = true;
              } else {
                truncated = true;
              }
              i += 2;
              segStart = i;
              continue;
            }
            const seg = clean.slice(segStart, i);
            if (!parts) {
              if (seg.length > MAX_SHEET_CELL_CHARS) {
                val = seg.slice(0, MAX_SHEET_CELL_CHARS);
                truncated = true;
              } else {
                val = seg;
              }
            } else {
              if (outLen < MAX_SHEET_CELL_CHARS) {
                const take = seg.slice(0, MAX_SHEET_CELL_CHARS - outLen);
                parts.push(take);
                if (take.length < seg.length) truncated = true;
              } else if (seg.length > 0) {
                truncated = true;
              }
              val = parts.join("");
            }
            closed = true;
            i++; // skip closing quote
            // Text behind the closing quote belongs to the cell as it is.
            const tailStart = i;
            while (i < len) {
              const c = clean.charCodeAt(i);
              if (c === delimCode || c === 10 || c === 13) break;
              i++;
            }
            if (i > tailStart) {
              const room = MAX_SHEET_CELL_CHARS - val.length;
              if (i - tailStart > room) truncated = true;
              val += clean.slice(tailStart, Math.min(i, tailStart + room));
            }
            break;
          }
          i++;
        }
        // Unterminated quote at EOF
        if (!closed && parts === null) {
          const seg = clean.slice(segStart, i);
          if (seg.length > MAX_SHEET_CELL_CHARS) {
            val = seg.slice(0, MAX_SHEET_CELL_CHARS);
            truncated = true;
          } else {
            val = seg;
          }
        } else if (!closed && parts !== null) {
          const seg = clean.slice(segStart, i);
          if (outLen < MAX_SHEET_CELL_CHARS) parts.push(seg.slice(0, MAX_SHEET_CELL_CHARS - outLen));
          val = parts.join("");
        }
      } else {
        const fieldStart = i;
        while (i < len) {
          const code = clean.charCodeAt(i);
          if (code === delimCode || code === 10 || code === 13) break;
          i++;
        }
        const fieldLen = i - fieldStart;
        if (fieldLen > MAX_SHEET_CELL_CHARS) {
          val = clean.slice(fieldStart, fieldStart + MAX_SHEET_CELL_CHARS);
          truncated = true;
        } else {
          val = clean.slice(fieldStart, i);
        }
      }

      if (row.length < MAX_SHEET_COLS) {
        row.push(val!);
        totalCells++;
      }

      if (i >= len) {
        break;
      }
      const sep = clean.charCodeAt(i);
      if (sep === delimCode) {
        i++;
        if (i === len) {
          // Trailing delimiter produces an empty final field on this row.
          if (row.length < MAX_SHEET_COLS) {
            row.push("");
            totalCells++;
          }
          break;
        }
        continue;
      }
      if (sep === 13 /* \r */) {
        i++;
        if (i < len && clean.charCodeAt(i) === 10 /* \n */) i++;
        recordTerminated = true;
        break;
      }
      if (sep === 10 /* \n */) {
        i++;
        recordTerminated = true;
        break;
      }
      break;
    }

    if (dropPartialFinalRecord && !recordTerminated) {
      truncated = true;
      break;
    }

    rows.push(row);
  }

  // Drop trailing empty line from final newline.
  while (rows.length > 1) {
    const last = rows[rows.length - 1]!;
    if (last.length === 1 && last[0] === "") rows.pop();
    else break;
  }

  return { name, rows, truncated };
}

/** Small, bounded Office Open XML readers (XLSX, DOCX, PPTX) over ZipArchive + DOMParser.
 *  Never executes scripts, never loads external references, and enforces strict limits
 *  on sheets, rows, cells, blocks, and slides. */

import { MAX_ZIP_ENTRY_BYTES, openZip } from "./chatFileZip";
import { MAX_SHEET_CELL_CHARS, MAX_SHEET_CELLS, MAX_SHEET_COLS, MAX_SHEET_ROWS, type ParsedSheet } from "./chatFileCsv";

const MAX_XLSX_SHEETS = 50;
const MAX_CACHED_SHEETS = 4; // parsed sheets kept for going back and forth; up to MAX_SHEET_CELLS each
const MAX_DOCX_BLOCKS = 5000;
const MAX_PPTX_SLIDES = 300;

function parseXml(xml: string): Document {
  if (typeof DOMParser === "undefined") {
    throw new Error("XML parsing is unavailable in this environment.");
  }
  // Strip DOCTYPE/ENTITY declarations defensively before XML parsing.
  const safeXml = xml.replace(/<!DOCTYPE[\s\S]*?>/gi, "");
  const doc = new DOMParser().parseFromString(safeXml, "application/xml");
  if (doc.querySelector("parsererror")) {
    throw new Error("This file contains damaged XML and cannot be opened.");
  }
  return doc;
}

function elementsByLocalName(root: Document | Element, localName: string): Element[] {
  const out: Element[] = [];
  const all = root.getElementsByTagName("*");
  for (let i = 0; i < all.length; i++) {
    const el = all[i]!;
    if (el.localName === localName) out.push(el);
  }
  return out;
}

function directChildrenByLocalName(parent: Element, localName: string): Element[] {
  const out: Element[] = [];
  for (let child = parent.firstElementChild; child; child = child.nextElementSibling) {
    if (child.localName === localName) out.push(child);
  }
  return out;
}

function firstChildByLocalName(parent: Element, localName: string): Element | null {
  for (let child = parent.firstElementChild; child; child = child.nextElementSibling) {
    if (child.localName === localName) return child;
  }
  return null;
}

function attrAny(el: Element, localName: string): string {
  for (let i = 0; i < el.attributes.length; i++) {
    const a = el.attributes[i]!;
    if (a.localName === localName) return a.value;
  }
  return "";
}

function resolveRelTarget(baseDir: string, target: string): string {
  const cleanTarget = target.replace(/^\/+/, "");
  if (target.startsWith("/")) return cleanTarget;
  const parts = (baseDir ? `${baseDir}/${cleanTarget}` : cleanTarget).split("/");
  const stack: string[] = [];
  for (const p of parts) {
    if (!p || p === ".") continue;
    if (p === "..") stack.pop();
    else stack.push(p);
  }
  return stack.join("/");
}

function parseRels(xml: string | null, baseDir: string): Map<string, string> {
  const map = new Map<string, string>();
  if (!xml) return map;
  const doc = parseXml(xml);
  for (const rel of elementsByLocalName(doc, "Relationship")) {
    const id = attrAny(rel, "Id");
    const target = attrAny(rel, "Target");
    const mode = attrAny(rel, "TargetMode");
    if (id && target && mode.toLowerCase() !== "external") {
      map.set(id, resolveRelTarget(baseDir, target));
    }
  }
  return map;
}

// ---- XLSX ----

function colRefToIndex(ref: string): number {
  let col = 0;
  for (let i = 0; i < ref.length; i++) {
    const code = ref.charCodeAt(i);
    if (code >= 65 && code <= 90) col = col * 26 + (code - 64);
    else if (code >= 97 && code <= 122) col = col * 26 + (code - 96);
    else break;
  }
  return Math.max(0, col - 1);
}

const BUILTIN_DATE_FMT_IDS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 45, 46, 47]);

function isDateFormatCode(code: string): boolean {
  // Strip quoted literals, escaped chars, and bracketed locale/color tokens.
  const stripped = code
    .replace(/"[^"]*"/g, "")
    .replace(/\\./g, "")
    .replace(/\[[^\]]*\]/g, "");
  return /[ymdhs]/i.test(stripped) && !/[#?0]\.[#?0]/.test(stripped);
}

function parseXlsxDateStyles(stylesXml: string | null): Set<number> {
  const dateStyleIndices = new Set<number>();
  if (!stylesXml) return dateStyleIndices;
  try {
    const doc = parseXml(stylesXml);
    const customFormats = new Map<number, string>();
    for (const nf of elementsByLocalName(doc, "numFmt")) {
      const id = Number(attrAny(nf, "numFmtId"));
      const code = attrAny(nf, "formatCode");
      if (Number.isInteger(id) && code) customFormats.set(id, code);
    }
    const cellXfs = elementsByLocalName(doc, "cellXfs")[0];
    if (!cellXfs) return dateStyleIndices;
    const xfs = directChildrenByLocalName(cellXfs, "xf");
    for (let i = 0; i < xfs.length; i++) {
      const numFmtId = Number(attrAny(xfs[i]!, "numFmtId"));
      if (BUILTIN_DATE_FMT_IDS.has(numFmtId)) {
        dateStyleIndices.add(i);
      } else {
        const code = customFormats.get(numFmtId);
        if (code && isDateFormatCode(code)) dateStyleIndices.add(i);
      }
    }
  } catch {
    // Ignore malformed styles.xml; fall back to raw cell values.
  }
  return dateStyleIndices;
}

function formatExcelSerialDate(serial: number, date1904: boolean): string {
  if (!Number.isFinite(serial) || serial < 0 || serial > 2958465) return String(serial);
  // Excel 1900 system has the Lotus 1-2-3 leap-year bug (serial 60 = 1900-02-29),
  // so days >= 60 map to epoch 1899-12-30 UTC.
  const baseMs = date1904
    ? Date.UTC(1904, 0, 1)
    : Date.UTC(1899, 11, serial >= 60 ? 30 : 31);
  const wholeDays = Math.floor(serial);
  const fracDay = serial - wholeDays;
  const ms = baseMs + wholeDays * 86_400_000 + Math.round(fracDay * 86_400_000);
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return String(serial);
  const yyyy = String(d.getUTCFullYear()).padStart(4, "0");
  const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(d.getUTCDate()).padStart(2, "0");
  if (fracDay > 1e-6) {
    const hh = String(d.getUTCHours()).padStart(2, "0");
    const mi = String(d.getUTCMinutes()).padStart(2, "0");
    return `${yyyy}-${mm}-${dd} ${hh}:${mi}`;
  }
  return `${yyyy}-${mm}-${dd}`;
}

function unescapeXmlEntities(s: string): string {
  if (!s.includes("&")) return s;
  return s.replace(/&(?:#x([0-9a-fA-F]+)|#(\d+)|(amp|lt|gt|quot|apos));/g, (m, hex, dec, named) => {
    if (named === "amp") return "&";
    if (named === "lt") return "<";
    if (named === "gt") return ">";
    if (named === "quot") return "\"";
    if (named === "apos") return "'";
    const code = hex ? parseInt(hex, 16) : parseInt(dec, 10);
    if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return m;
    try { return String.fromCodePoint(code); } catch { return m; }
  });
}

/** Matches one XML element (`name` with its namespace prefix, `row` or `x:row`). Group 1 is
 *  its attributes, group 2 its content, undefined when it closes itself. */
function elementRe(name: string, flags = ""): RegExp {
  const n = name.replace(/\./g, "\\.");
  return new RegExp(`<${n}(?=[\\s/>])((?:"[^"]*"|'[^']*'|[^>"'/]|/(?!>))*)(?:/>|>([\\s\\S]*?)</${n}\\s*>)`, flags);
}

/** `s` up to its last closing tag of `name`: behind it no open tag can match, and each try
 *  would read to the end again (a damaged file with many open tags would hang the panel). */
function upToLastClose(s: string, name: string): string {
  const end = s.lastIndexOf(`</${name}`);
  return end < 0 ? "" : s.slice(0, s.indexOf(">", end) + 1 || s.length);
}

/** Text of an element: CDATA sections are taken as they are, entities are decoded elsewhere. */
function xmlText(s: string): string {
  if (!s.includes("<![CDATA[")) return unescapeXmlEntities(s);
  return s.split(/(<!\[CDATA\[[\s\S]*?\]\]>)/)
    .map(p => p.startsWith("<![CDATA[") ? p.slice(9, -3) : unescapeXmlEntities(p)).join("");
}

/** Fast zero-DOM scanner for xl/sharedStrings.xml: avoids building millions of DOM nodes on large workbooks. */
function scanSharedStringsXml(xml: string): string[] {
  const out: string[] = [];
  const prefix = /<((?:[\w.-]+:)?)sst[\s>]/.exec(xml)?.[1] ?? "";
  const siRe = elementRe(`${prefix}si`, "g");
  const tRe = elementRe(`${prefix}t`, "g");
  const items = upToLastClose(xml, `${prefix}si`);
  let siMatch: RegExpExecArray | null;
  while ((siMatch = siRe.exec(items)) !== null) {
    const body = siMatch[2];
    if (!body) {
      out.push("");
      continue;
    }
    tRe.lastIndex = 0;
    let first: string | null = null;
    let parts: string[] | null = null;
    let tMatch: RegExpExecArray | null;
    while ((tMatch = tRe.exec(body)) !== null) {
      const piece = xmlText(tMatch[2] ?? "");
      if (first === null) first = piece;
      else {
        if (!parts) parts = [first, piece];
        else parts.push(piece);
      }
    }
    out.push(parts ? parts.join("") : (first ?? ""));
  }
  return out;
}

function readXmlAttr(attrs: string, name: string): string {
  const re = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`);
  const m = re.exec(attrs);
  return m ? (m[1] ?? m[2])! : "";
}

/** Fast zero-DOM scanner for xl/worksheets/sheetN.xml. */
function scanXlsxSheetXml(
  xml: string,
  name: string,
  sharedStrings: readonly string[],
  sharedStringsTruncated: boolean,
  dateStyleIndices: ReadonlySet<number>,
  date1904: boolean,
  maxRows: number,
  maxCols: number,
  remainingCells: number,
): { sheet: ParsedSheet; cellsRead: number } {
  const open = /<((?:[\w.-]+:)?)sheetData(?:\s[^>]*)?>/.exec(xml);
  if (!open || open[0].endsWith("/>")) {
    return { sheet: { name, rows: [], truncated: false }, cellsRead: 0 };
  }
  const bodyStart = open.index + open[0].length;
  const prefix = open[1]!;
  const dataEnd = xml.indexOf(`</${prefix}sheetData`, bodyStart);
  const body = upToLastClose(dataEnd >= 0 ? xml.slice(bodyStart, dataEnd) : xml.slice(bodyStart), `${prefix}row`);

  const rows: string[][] = [];
  let truncated = false;
  let cellsRead = 0;

  const rowRe = elementRe(`${prefix}row`, "g");
  const cellRe = elementRe(`${prefix}c`, "g");
  const vRe = elementRe(`${prefix}v`);
  const fRe = elementRe(`${prefix}f`);
  const tRe = elementRe(`${prefix}t`, "g");

  let rowMatch: RegExpExecArray | null;
  while ((rowMatch = rowRe.exec(body)) !== null) {
    if (rows.length >= maxRows || cellsRead >= remainingCells) {
      truncated = true;
      break;
    }
    const rowBody = upToLastClose(rowMatch[2] ?? "", `${prefix}c`);
    const outRow: string[] = [];
    let nextCol = 0;
    let missingSharedString = false;
    cellRe.lastIndex = 0;
    let cMatch: RegExpExecArray | null;
    while ((cMatch = cellRe.exec(rowBody)) !== null) {
      const attrs = cMatch[1]!;
      const cBody = cMatch[2];
      const ref = readXmlAttr(attrs, "r");
      const colIdx = ref ? colRefToIndex(ref) : nextCol;
      nextCol = colIdx + 1;
      if (colIdx >= maxCols) continue;
      if (cBody === undefined) continue;

      const type = readXmlAttr(attrs, "t");
      const styleStr = readXmlAttr(attrs, "s");
      const styleIdx = styleStr ? Number(styleStr) : NaN;
      let val = "";
      if (type === "s") {
        const vm = vRe.exec(cBody);
        const sIdx = vm?.[2] ? Number(vm[2]) : -1;
        if (Number.isInteger(sIdx) && sIdx >= 0 && sIdx < sharedStrings.length) {
          val = sharedStrings[sIdx]!;
        } else if (sharedStringsTruncated && Number.isInteger(sIdx) && sIdx >= sharedStrings.length) {
          // Stop before emitting a row with a missing shared string so it never becomes a wrong value.
          missingSharedString = true;
          truncated = true;
          break;
        } else {
          val = "";
        }
      } else if (type === "inlineStr") {
        tRe.lastIndex = 0;
        const parts: string[] = [];
        let tm: RegExpExecArray | null;
        while ((tm = tRe.exec(cBody)) !== null) parts.push(xmlText(tm[2] ?? ""));
        val = parts.join("");
      } else if (type === "b") {
        const vm = vRe.exec(cBody);
        val = vm?.[2] === "1" ? "TRUE" : "FALSE";
      } else {
        const vm = vRe.exec(cBody);
        const vText = vm ? xmlText(vm[2] ?? "") : "";
        if (vText !== "") {
          if ((!type || type === "n") && Number.isInteger(styleIdx) && dateStyleIndices.has(styleIdx)) {
            const num = Number(vText);
            val = Number.isFinite(num) ? formatExcelSerialDate(num, date1904) : vText;
          } else {
            val = vText;
          }
        } else {
          const fm = fRe.exec(cBody);
          const fText = fm ? xmlText(fm[2] ?? "").trim() : "";
          if (fText) val = fText.startsWith("=") ? fText : `=${fText}`;
        }
      }

      if (val.length > MAX_SHEET_CELL_CHARS) {
        val = val.slice(0, MAX_SHEET_CELL_CHARS);
        truncated = true;
      }
      while (outRow.length < colIdx) outRow.push("");
      outRow[colIdx] = val;
      cellsRead++;
      if (cellsRead >= remainingCells) {
        truncated = true;
        break;
      }
    }
    if (missingSharedString) {
      break;
    }
    rows.push(outRow);
  }
  return { sheet: { name, rows, truncated }, cellsRead };
}

export interface LazyXlsxWorkbook {
  readonly sheetNames: readonly string[];
  loadSheet(index: number): Promise<ParsedSheet>;
}

/** Open an XLSX workbook and parse only shared metadata (workbook, rels, styles, sharedStrings).
 *  Individual sheets are inflated and scanned on demand up to maxEntryBytes so large sheets
 *  show their beginning cleanly without hitting unpacked-size errors. */
export async function openXlsxWorkbook(
  bytes: Uint8Array,
  opts: { maxSheets?: number; maxRows?: number; maxCols?: number; maxEntryBytes?: number } = {},
): Promise<LazyXlsxWorkbook> {
  const maxSheets = Math.min(opts.maxSheets ?? MAX_XLSX_SHEETS, MAX_XLSX_SHEETS);
  const maxRows = Math.min(opts.maxRows ?? MAX_SHEET_ROWS, MAX_SHEET_ROWS);
  const maxCols = Math.min(opts.maxCols ?? MAX_SHEET_COLS, MAX_SHEET_COLS);
  const maxEntryBytes = Math.min(opts.maxEntryBytes ?? MAX_ZIP_ENTRY_BYTES, MAX_ZIP_ENTRY_BYTES);
  const zip = openZip(bytes, { allowLargeDeclared: true });
  const wbXml = await zip.readText("xl/workbook.xml");
  if (!wbXml) throw new Error("This spreadsheet is missing its workbook data.");
  const wbDoc = parseXml(wbXml);
  const rels = parseRels(await zip.readText("xl/_rels/workbook.xml.rels"), "xl");
  const dateStyleIndices = parseXlsxDateStyles(await zip.readText("xl/styles.xml"));
  const wbPr = elementsByLocalName(wbDoc, "workbookPr")[0];
  const date1904 = wbPr ? attrAny(wbPr, "date1904") === "1" || attrAny(wbPr, "date1904") === "true" : false;

  const ssRes = await zip.readTextPrefix("xl/sharedStrings.xml", maxEntryBytes);
  const sharedStrings = ssRes ? scanSharedStringsXml(ssRes.text) : [];
  const sharedStringsTruncated = Boolean(ssRes?.truncated);

  const sheetEls = elementsByLocalName(wbDoc, "sheet").slice(0, maxSheets);
  const sheetDefs = sheetEls.map((sEl, idx) => {
    const name = attrAny(sEl, "name") || `Sheet ${idx + 1}`;
    const rId = attrAny(sEl, "id");
    const target = rels.get(rId) ?? `xl/worksheets/sheet${idx + 1}.xml`;
    return { name, target };
  });

  if (sheetDefs.length === 0) {
    throw new Error("No readable sheets were found in this file.");
  }

  const cache = new Map<number, ParsedSheet>();

  return {
    sheetNames: sheetDefs.map(d => d.name),
    async loadSheet(index: number): Promise<ParsedSheet> {
      const def = sheetDefs[index];
      if (!def) throw new Error("Sheet index out of range.");
      const known = cache.get(index);
      if (known) return known;
      const sheetRes = await zip.readTextPrefix(def.target, maxEntryBytes);
      if (!sheetRes) {
        const empty: ParsedSheet = { name: def.name, rows: [], truncated: false };
        cache.set(index, empty);
        return empty;
      }
      const { sheet } = scanXlsxSheetXml(
        sheetRes.text,
        def.name,
        sharedStrings,
        sharedStringsTruncated,
        dateStyleIndices,
        date1904,
        maxRows,
        maxCols,
        MAX_SHEET_CELLS,
      );
      if (sheetRes.truncated) sheet.truncated = true;
      if (cache.size >= MAX_CACHED_SHEETS) cache.delete(cache.keys().next().value!);
      cache.set(index, sheet);
      return sheet;
    },
  };
}

export async function parseXlsx(
  bytes: Uint8Array,
  opts: { maxSheets?: number; maxRows?: number; maxCols?: number } = {},
): Promise<ParsedSheet[]> {
  const wb = await openXlsxWorkbook(bytes, opts);
  const sheets: ParsedSheet[] = [];
  for (let i = 0; i < wb.sheetNames.length; i++) {
    sheets.push(await wb.loadSheet(i));
  }
  if (sheets.length === 0) {
    throw new Error("No readable sheets were found in this file.");
  }
  return sheets;
}

// ---- DOCX ----

export interface DocRun {
  text: string;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
}

export type DocBlock =
  | { kind: "heading"; level: 1 | 2 | 3; runs: DocRun[] }
  | { kind: "paragraph"; runs: DocRun[]; listItem?: boolean }
  | { kind: "table"; rows: string[][] }
  | { kind: "image"; mime: string; bytes: Uint8Array; alt: string };

const MAX_DOCX_IMAGES = 24;
const MAX_DOCX_IMAGE_BYTES = 4 * 1024 * 1024;
const DOCX_IMAGE_MIMES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

function docxImageMime(target: string): string | null {
  const dot = target.lastIndexOf(".");
  if (dot < 0) return null;
  return DOCX_IMAGE_MIMES[target.slice(dot).toLowerCase()] ?? null;
}

function collectParagraphImageRelIds(pEl: Element): Array<{ rId: string; alt: string }> {
  const found: Array<{ rId: string; alt: string }> = [];
  for (const blip of elementsByLocalName(pEl, "blip")) {
    const rId = attrAny(blip, "embed") || attrAny(blip, "link");
    if (!rId) continue;
    let alt = "";
    const drawing = blip.closest?.("drawing") ?? blip.parentElement?.parentElement?.parentElement;
    if (drawing) {
      const docPr = elementsByLocalName(drawing, "docPr")[0];
      if (docPr) alt = attrAny(docPr, "descr") || attrAny(docPr, "name") || "";
    }
    found.push({ rId, alt });
  }
  for (const imgData of elementsByLocalName(pEl, "imagedata")) {
    const rId = attrAny(imgData, "id");
    if (rId) found.push({ rId, alt: attrAny(imgData, "title") || "" });
  }
  return found;
}

function extractWordRuns(pEl: Element): DocRun[] {
  const runs: DocRun[] = [];
  for (const child of Array.from(pEl.children)) {
    if (child.localName === "r") {
      const rPr = firstChildByLocalName(child, "rPr");
      const bold = Boolean(rPr && firstChildByLocalName(rPr, "b"));
      const italic = Boolean(rPr && firstChildByLocalName(rPr, "i"));
      const underline = Boolean(rPr && firstChildByLocalName(rPr, "u"));
      let text = "";
      for (const part of Array.from(child.children)) {
        if (part.localName === "t") text += part.textContent ?? "";
        else if (part.localName === "tab") text += "\t";
        else if (part.localName === "br") text += "\n";
      }
      if (text) runs.push({ text, bold, italic, underline });
    } else if (child.localName === "hyperlink") {
      runs.push(...extractWordRuns(child));
    }
  }
  return runs;
}

export async function parseDocx(
  bytes: Uint8Array,
  opts: { maxBlocks?: number; includeImages?: boolean } = {},
): Promise<{ blocks: DocBlock[]; truncated: boolean }> {
  const maxBlocks = Math.min(opts.maxBlocks ?? MAX_DOCX_BLOCKS, MAX_DOCX_BLOCKS);
  const includeImages = opts.includeImages ?? true;
  const zip = openZip(bytes);
  const xml = await zip.readText("word/document.xml");
  if (!xml) throw new Error("This Word document is missing its body.");
  const doc = parseXml(xml);
  const body = elementsByLocalName(doc, "body")[0];
  if (!body) throw new Error("This Word document has no readable content.");
  const rels = includeImages ? parseRels(await zip.readText("word/_rels/document.xml.rels"), "word") : new Map<string, string>();

  const blocks: DocBlock[] = [];
  let truncated = false;
  let imageCount = 0;

  for (const child of Array.from(body.children)) {
    if (blocks.length >= maxBlocks) {
      truncated = true;
      break;
    }
    if (child.localName === "p") {
      const runs = extractWordRuns(child);
      const plain = runs.map(r => r.text).join("").trim();
      if (plain) {
        const pPr = firstChildByLocalName(child, "pPr");
        const pStyle = pPr ? firstChildByLocalName(pPr, "pStyle") : null;
        const styleVal = (pStyle ? attrAny(pStyle, "val") : "").toLowerCase();
        const numPr = pPr ? firstChildByLocalName(pPr, "numPr") : null;

        if (styleVal === "title" || styleVal === "heading1" || styleVal === "1") {
          blocks.push({ kind: "heading", level: 1, runs });
        } else if (styleVal === "subtitle" || styleVal === "heading2" || styleVal === "2") {
          blocks.push({ kind: "heading", level: 2, runs });
        } else if (styleVal.startsWith("heading") || styleVal === "3") {
          blocks.push({ kind: "heading", level: 3, runs });
        } else {
          blocks.push({ kind: "paragraph", runs, listItem: Boolean(numPr) });
        }
      }
      if (includeImages && imageCount < MAX_DOCX_IMAGES) {
        for (const ref of collectParagraphImageRelIds(child)) {
          if (imageCount >= MAX_DOCX_IMAGES || blocks.length >= maxBlocks) break;
          const target = rels.get(ref.rId);
          if (!target) continue;
          const mime = docxImageMime(target);
          if (!mime) continue;
          try {
            const imgBytes = await zip.readBytes(target, MAX_DOCX_IMAGE_BYTES);
            if (imgBytes && imgBytes.length > 0) {
              blocks.push({ kind: "image", mime, bytes: imgBytes, alt: ref.alt });
              imageCount++;
            }
          } catch {
            // Skip oversized or unreadable embedded image without failing the document.
          }
        }
      }
    } else if (child.localName === "tbl") {
      const rows: string[][] = [];
      for (const tr of directChildrenByLocalName(child, "tr")) {
        const row: string[] = [];
        for (const tc of directChildrenByLocalName(tr, "tc")) {
          const text = directChildrenByLocalName(tc, "p")
            .map(p => extractWordRuns(p).map(r => r.text).join(""))
            .filter(Boolean)
            .join("\n");
          row.push(text);
        }
        if (row.length > 0) rows.push(row);
      }
      if (rows.length > 0) blocks.push({ kind: "table", rows });
    }
  }

  return { blocks, truncated };
}

// ---- PPTX ----

export interface SlideData {
  index: number;
  title: string;
  paragraphs: string[];
  tables: string[][][];
  notes: string;
}

export async function parsePptx(
  bytes: Uint8Array,
  opts: { maxSlides?: number } = {},
): Promise<{ slides: SlideData[]; truncated: boolean }> {
  const maxSlides = Math.min(opts.maxSlides ?? MAX_PPTX_SLIDES, MAX_PPTX_SLIDES);
  const zip = openZip(bytes);
  const presXml = await zip.readText("ppt/presentation.xml");
  if (!presXml) throw new Error("This presentation is missing its slide list.");
  const presDoc = parseXml(presXml);
  const rels = parseRels(await zip.readText("ppt/_rels/presentation.xml.rels"), "ppt");

  const slideTargets: string[] = [];
  for (const sldId of elementsByLocalName(presDoc, "sldId")) {
    const rId = attrAny(sldId, "id");
    const target = rels.get(rId);
    if (target) slideTargets.push(target);
  }
  if (slideTargets.length === 0) {
    // Fallback: sorted ppt/slides/slide*.xml entries.
    const found = zip.entries
      .map(e => e.name)
      .filter(n => /^ppt\/slides\/slide\d+\.xml$/i.test(n))
      .sort((a, b) => Number(a.replace(/\D+/g, "")) - Number(b.replace(/\D+/g, "")));
    slideTargets.push(...found);
  }

  const truncated = slideTargets.length > maxSlides;
  const limited = slideTargets.slice(0, maxSlides);
  const slides: SlideData[] = [];

  for (let i = 0; i < limited.length; i++) {
    const target = limited[i]!;
    const slideXml = await zip.readText(target);
    if (!slideXml) continue;
    const slideDoc = parseXml(slideXml);

    let title = "";
    const paragraphs: string[] = [];
    const tables: string[][][] = [];

    for (const sp of elementsByLocalName(slideDoc, "sp")) {
      const ph = elementsByLocalName(sp, "ph")[0];
      const phType = ph ? attrAny(ph, "type").toLowerCase() : "";
      const isTitle = phType === "title" || phType === "ctrtitle";
      const spTexts: string[] = [];
      for (const p of elementsByLocalName(sp, "p")) {
        const line = elementsByLocalName(p, "t").map(t => t.textContent ?? "").join("").trim();
        if (line) spTexts.push(line);
      }
      if (spTexts.length === 0) continue;
      if (isTitle && !title) {
        title = spTexts.join(" ");
      } else {
        paragraphs.push(...spTexts);
      }
    }

    for (const tbl of elementsByLocalName(slideDoc, "tbl")) {
      const rows: string[][] = [];
      for (const tr of directChildrenByLocalName(tbl, "tr")) {
        const row: string[] = [];
        for (const tc of directChildrenByLocalName(tr, "tc")) {
          const text = elementsByLocalName(tc, "t").map(t => t.textContent ?? "").join("").trim();
          row.push(text);
        }
        if (row.length > 0) rows.push(row);
      }
      if (rows.length > 0) tables.push(rows);
    }

    if (!title && paragraphs.length > 0) {
      title = paragraphs.shift()!;
    }

    // Optional speaker notes via slide rels.
    let notes = "";
    const slideDir = target.includes("/") ? target.slice(0, target.lastIndexOf("/")) : "";
    const slideFile = target.slice(target.lastIndexOf("/") + 1);
    const slideRels = parseRels(await zip.readText(`${slideDir}/_rels/${slideFile}.rels`), slideDir);
    for (const relTarget of slideRels.values()) {
      if (relTarget.includes("notesSlide")) {
        const notesXml = await zip.readText(relTarget);
        if (notesXml) {
          const notesDoc = parseXml(notesXml);
          const noteLines = elementsByLocalName(notesDoc, "p")
            .map(p => elementsByLocalName(p, "t").map(t => t.textContent ?? "").join("").trim())
            .filter(Boolean);
          notes = noteLines.join("\n");
        }
        break;
      }
    }

    slides.push({ index: i + 1, title: title || `Slide ${i + 1}`, paragraphs, tables, notes });
  }

  if (slides.length === 0) {
    throw new Error("No readable slides were found in this presentation.");
  }
  return { slides, truncated };
}

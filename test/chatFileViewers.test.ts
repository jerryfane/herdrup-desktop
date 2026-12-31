import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type * as PdfJs from "pdfjs-dist";
import { FakeDocument, FakeElement } from "./fakeDom";
import {
  attachReplyFileCards,
  chatFileFromPath,
  classifyChatFileKind,
  linkChatFiles,
  openViewer,
  renderChatFileCards,
  setChatFileSource,
  thumbnail,
  type ChatFile,
  type ChatFileByteSource,
} from "../src/chatFiles";
import { clearThumbPreviewCache, loadThumbPreview } from "../src/chatFileViewers";
import { readFullViaRanges } from "../src/chatFileReader";
import { openZip } from "../src/chatFileZip";
import { parseCsv } from "../src/chatFileCsv";
import { openXlsxWorkbook, parseDocx, parsePptx, parseXlsx } from "../src/chatFileOffice";
import { sanitizeSVG } from "../src/svgDiagram";

/** Lightweight XML DOMParser for Bun unit tests (browsers use native DOMParser). */
class TestXmlElement {
  readonly localName: string;
  readonly children: TestXmlElement[] = [];
  readonly attributes: { name: string; localName: string; value: string }[] = [];
  private _text = "";
  constructor(readonly tagName: string) {
    const colon = tagName.indexOf(":");
    this.localName = colon >= 0 ? tagName.slice(colon + 1) : tagName;
  }
  get firstElementChild(): TestXmlElement | null { return this.children[0] ?? null; }
  nextElementSibling: TestXmlElement | null = null;
  get textContent(): string {
    return this.children.length === 0 ? this._text : this._text + this.children.map(c => c.textContent).join("");
  }
  set textContent(v: string) { this._text = v; }
  getAttribute(name: string): string | null {
    return this.attributes.find(a => a.name === name)?.value ?? null;
  }
  getElementsByTagName(name: string): TestXmlElement[] {
    const out: TestXmlElement[] = [];
    const walk = (n: TestXmlElement) => {
      for (const c of n.children) {
        if (name === "*" || c.tagName === name) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
  querySelector(): null { return null; }
}

class TestDOMParser {
  parseFromString(xml: string): any {
    const root = new TestXmlElement("#root");
    const stack: TestXmlElement[] = [root];
    const tokenRe = /<\?[\s\S]*?\?>|<!--[\s\S]*?-->|<\/([^\s>]+)\s*>|<([^\s/>]+)([^>]*?)(\/?)>|([^<]+)/g;
    let m: RegExpExecArray | null;
    while ((m = tokenRe.exec(xml))) {
      if (m[1]) {
        if (stack.length > 1) stack.pop();
      } else if (m[2]) {
        const el = new TestXmlElement(m[2]);
        const attrStr = m[3] ?? "";
        const attrRe = /([^\s=]+)\s*=\s*"([^"]*)"/g;
        let am: RegExpExecArray | null;
        while ((am = attrRe.exec(attrStr))) {
          const name = am[1]!;
          const colon = name.indexOf(":");
          el.attributes.push({ name, localName: colon >= 0 ? name.slice(colon + 1) : name, value: am[2]! });
        }
        const parent = stack[stack.length - 1]!;
        if (parent.children.length > 0) parent.children[parent.children.length - 1]!.nextElementSibling = el;
        parent.children.push(el);
        if (!m[4]) stack.push(el);
      } else if (m[5]) {
        const parent = stack[stack.length - 1]!;
        parent.textContent += m[5]
          .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
      }
    }
    return root;
  }
}

/** Build a valid uncompressed (STORED) ZIP archive from name->bytes entries for fixtures. */
function makeStoredZip(files: Record<string, string | Uint8Array>): Uint8Array {
  const enc = new TextEncoder();
  const entries: { name: Uint8Array; data: Uint8Array; offset: number; crc: number }[] = [];
  const parts: Uint8Array[] = [];
  let offset = 0;

  const crc32 = (buf: Uint8Array): number => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
      c ^= buf[i]!;
      for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
    return (c ^ 0xffffffff) >>> 0;
  };

  for (const [name, content] of Object.entries(files)) {
    const nameBytes = enc.encode(name);
    const data = typeof content === "string" ? enc.encode(content) : content;
    const crc = crc32(data);
    const local = new Uint8Array(30 + nameBytes.length);
    const v = new DataView(local.buffer);
    v.setUint32(0, 0x04034b50, true);
    v.setUint16(4, 20, true);
    v.setUint16(8, 0, true); // STORED
    v.setUint32(14, crc, true);
    v.setUint32(18, data.length, true);
    v.setUint32(22, data.length, true);
    v.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);
    entries.push({ name: nameBytes, data, offset, crc });
    parts.push(local, data);
    offset += local.length + data.length;
  }

  const cdOffset = offset;
  let cdSize = 0;
  for (const e of entries) {
    const cd = new Uint8Array(46 + e.name.length);
    const v = new DataView(cd.buffer);
    v.setUint32(0, 0x02014b50, true);
    v.setUint16(4, 20, true);
    v.setUint16(6, 20, true);
    v.setUint16(10, 0, true);
    v.setUint32(16, e.crc, true);
    v.setUint32(20, e.data.length, true);
    v.setUint32(24, e.data.length, true);
    v.setUint16(28, e.name.length, true);
    v.setUint32(42, e.offset, true);
    cd.set(e.name, 46);
    parts.push(cd);
    cdSize += cd.length;
  }

  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, cdOffset, true);
  parts.push(eocd);

  const total = parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const p of parts) { out.set(p, pos); pos += p.length; }
  return out;
}

const origDocument = globalThis.document;
const origDOMParser = globalThis.DOMParser;

beforeAll(() => {
  const doc = new FakeDocument();
  const origCreate = doc.createElement.bind(doc);
  doc.createElement = ((tag: string) => {
    const el = origCreate(tag) as any;
    el.removeChild = (n: any) => { n.remove(); return n; };
    Object.defineProperty(el, "parentNode", { get: () => el.parent, configurable: true });
    return el;
  }) as any;
  const origText = doc.createTextNode.bind(doc);
  doc.createTextNode = ((text: string) => {
    const n = origText(text) as any;
    Object.defineProperty(n, "parentNode", { get: () => n.parent, configurable: true });
    return n;
  }) as any;
  (globalThis as any).document = doc;
  (globalThis as any).DOMParser = TestDOMParser;
});

function textOf(node: any): string {
  if (!node) return "";
  if (!node.childNodes || node.childNodes.length === 0) return node.textContent ?? "";
  return node.childNodes.map((c: any) => textOf(c)).join(" ");
}

afterAll(() => {
  (globalThis as any).document = origDocument;
  (globalThis as any).DOMParser = origDOMParser;
  setChatFileSource(null);
});

describe("chatFileViewers seam, cards, links and parsers", () => {
  test("classifies every ChatFileKind accurately", () => {
    expect(classifyChatFileKind("report.pdf")).toBe("pdf");
    expect(classifyChatFileKind("photo.png")).toBe("image");
    expect(classifyChatFileKind("diagram.svg")).toBe("image");
    expect(classifyChatFileKind("orders.xlsx")).toBe("sheet");
    expect(classifyChatFileKind("data.csv")).toBe("sheet");
    expect(classifyChatFileKind("memo.docx")).toBe("document");
    expect(classifyChatFileKind("deck.pptx")).toBe("slides");
    expect(classifyChatFileKind("clip.mp3")).toBe("audio");
    expect(classifyChatFileKind("demo.mp4")).toBe("video");
    expect(classifyChatFileKind("index.html")).toBe("page");
    expect(classifyChatFileKind("bundle.zip")).toBe("archive");
    expect(classifyChatFileKind("notes.md")).toBe("text");
    expect(classifyChatFileKind("mystery.bin")).toBe("other");
  });

  test("linkChatFiles recognizes local PDF/Office/SVG/media links and deduplicates reply cards", () => {
    const doc = globalThis.document as unknown as FakeDocument;
    const reply = doc.createElement("div") as unknown as FakeElement;
    const p = doc.createElement("p") as unknown as FakeElement;
    p.append(doc.createTextNode("Created reports/shop.pdf and also check reports/shop.pdf plus orders.csv and chart.svg."));
    reply.append(p);

    const clicked: string[] = [];
    linkChatFiles(reply as unknown as HTMLElement, path => clicked.push(path));
    const links = reply.all().filter((n: any) => n.className?.includes("chat-file-link"));
    expect(links.length).toBe(4); // 4 inline mentions
    expect(links[0]!.getAttribute("data-file-path")).toBe("reports/shop.pdf");

    const openedCards: ChatFile[] = [];
    const strip = attachReplyFileCards(reply as unknown as HTMLElement, { paneId: "p1", hostId: "h1" }, f => openedCards.push(f));
    expect(strip).toBeTruthy();
    const cards = (strip as unknown as FakeElement).all().filter((n: any) => n.className?.includes("cf-card") && n.tagName === "button");
    expect(cards.length).toBe(3); // deduplicated: shop.pdf, orders.csv, chart.svg
    expect(cards[0]!.dataset.filePath).toBe("reports/shop.pdf");
    expect(cards[1]!.dataset.filePath).toBe("orders.csv");
    expect(cards[2]!.dataset.filePath).toBe("chart.svg");
    cards[0]!.click();
    expect(openedCards.length).toBe(1);
    expect(openedCards[0]!.kind).toBe("pdf");
  });

  test("readFullViaRanges reads chunks and retries once on file_changed", async () => {
    const payload = new TextEncoder().encode("Hello range world!");
    let calls = 0;
    const source: ChatFileByteSource = {
      async stat() {
        return { size: payload.length, mime: "text/plain", version: calls === 0 ? "v1" : "v2" };
      },
      async readRange(_file, offset, length, version) {
        calls++;
        if (calls === 1 && version === "v1") {
          throw new Error("file_changed");
        }
        const slice = payload.subarray(offset, Math.min(payload.length, offset + length));
        return { bytes: slice, size: payload.length, eof: offset + slice.length >= payload.length, version: "v2" };
      },
    };
    const file = chatFileFromPath("hello.txt");
    const res = await readFullViaRanges(source, file, 1024);
    expect(new TextDecoder().decode(res.bytes)).toBe("Hello range world!");
    expect(calls).toBe(2);
  });

  test("CSV parser handles quotes, commas inside quotes, and TSV", () => {
    const csv = parseCsv('Name,Notes,Amount\n"Gift box, large","He said ""great""",4320\nCandle set,Plain,1600\n');
    expect(csv.rows.length).toBe(3);
    expect(csv.rows[1]).toEqual(["Gift box, large", 'He said "great"', "4320"]);

    const tsv = parseCsv("Date\tItem\tPrice\n1 Dec\tMug\t18\n", "Orders", "text/tab-separated-values");
    expect(tsv.rows[1]).toEqual(["1 Dec", "Mug", "18"]);
  });

  test("CSV keeps the last quoted cell without a final line break, and text behind a quote", () => {
    expect(parseCsv('a,b\n1,"two"').rows[1]).toEqual(["1", "two"]);
    expect(parseCsv('a,b\n1,""').rows[1]).toEqual(["1", ""]);
    expect(parseCsv('a,b\n"5" cm,2\n').rows[1]).toEqual(["5 cm", "2"]);
    expect(parseCsv('a,b\n1,"open').rows[1]).toEqual(["1", "open"]);
  });

  test("ZIP reader opens stored archives, filters traversal, and rejects broken bytes", async () => {
    const zipBytes = makeStoredZip({
      "hello.txt": "hi there",
      "../evil.txt": "blocked",
    });
    const zip = openZip(zipBytes);
    expect(zip.entries.map(e => e.name)).toEqual(["hello.txt"]);
    expect(await zip.readText("hello.txt")).toBe("hi there");
    expect(() => openZip(new Uint8Array([1, 2, 3]))).toThrow();
  });

  const workbook = (sharedStrings: string, sheet: string) => makeStoredZip({
    "xl/workbook.xml": `<?xml version="1.0"?><workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": `<?xml version="1.0"?><Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>`,
    "xl/sharedStrings.xml": sharedStrings,
    "xl/worksheets/sheet1.xml": sheet,
  });

  test("XLSX with namespace prefixes and single-quoted attributes keeps its cells", async () => {
    const sheets = await parseXlsx(workbook(
      `<x:sst><x:si><x:t>Mug</x:t></x:si><x:si/><x:si><x:t xml:space='preserve'>A &amp; B</x:t></x:si></x:sst>`,
      `<x:worksheet><x:sheetData><x:row r='1'><x:c r='A1' t='s'><x:v>0</x:v></x:c><x:c r='C1' t='s'><x:v>2</x:v></x:c></x:row></x:sheetData></x:worksheet>`,
    ));
    expect(Array.from(sheets[0]!.rows[0]!, v => v ?? "")).toEqual(["Mug", "", "A & B"]);
  });

  test("XLSX empty rows and cells that close themselves do not swallow the next ones", async () => {
    const sheets = await parseXlsx(workbook(
      `<sst><si><t/></si><si><t>Mug</t></si></sst>`,
      `<worksheet><sheetData><row r="1"/><row r="2"><c r="A2" s="1"/><c r="B2" t="s"><v>1</v></c><c r="C2"><v><![CDATA[7]]></v></c></row></sheetData></worksheet>`,
    ));
    const rows = sheets[0]!.rows.map(r => Array.from(r, v => v ?? ""));
    expect(rows).toEqual([[], ["", "Mug", "7"]]);
  });

  test("XLSX with very many unclosed tags ends quickly", async () => {
    const start = performance.now();
    await parseXlsx(workbook(
      `<sst>${"<si>".repeat(200_000)}</sst>`,
      `<worksheet><sheetData>${"<row>".repeat(200_000)}<row>${"<c>".repeat(200_000)}</row></sheetData></worksheet>`,
    )).catch(() => undefined);
    expect(performance.now() - start).toBeLessThan(3000);
  });

  test("XLSX, DOCX and PPTX parsers read invented Office XML packages", async () => {
    const xlsxBytes = makeStoredZip({
      "xl/workbook.xml": `<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sales" sheetId="1" r:id="rId1"/></sheets></workbook>`,
      "xl/_rels/workbook.xml.rels": `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>`,
      "xl/sharedStrings.xml": `<?xml version="1.0"?><sst><si><t>Product</t></si><si><t>Sold</t></si><si><t>Gift box</t></si></sst>`,
      "xl/worksheets/sheet1.xml": `<?xml version="1.0"?><worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row><row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>96</v></c></row></sheetData></worksheet>`,
    });
    const sheets = await parseXlsx(xlsxBytes);
    expect(sheets.length).toBe(1);
    expect(sheets[0]!.name).toBe("Sales");
    expect(sheets[0]!.rows).toEqual([["Product", "Sold"], ["Gift box", "96"]]);

    const docxBytes = makeStoredZip({
      "word/document.xml": `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Shop Report</w:t></w:r></w:p><w:p><w:r><w:rPr><w:b/></w:rPr><w:t>December</w:t></w:r><w:r><w:t> was strong.</w:t></w:r></w:p></w:body></w:document>`,
    });
    const docx = await parseDocx(docxBytes);
    expect(docx.blocks.length).toBe(2);
    expect(docx.blocks[0]!.kind).toBe("heading");

    const pptxBytes = makeStoredZip({
      "ppt/presentation.xml": `<?xml version="1.0"?><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>`,
      "ppt/_rels/presentation.xml.rels": `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="slides/slide1.xml"/></Relationships>`,
      "ppt/slides/slide1.xml": `<?xml version="1.0"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>Q4 Overview</a:t></a:r></a:p></p:txBody></p:sp><p:sp><p:txBody><a:p><a:r><a:t>Revenue up 39%</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
    });
    const pptx = await parsePptx(pptxBytes);
    expect(pptx.slides.length).toBe(1);
    expect(pptx.slides[0]!.title).toBe("Q4 Overview");
    expect(pptx.slides[0]!.paragraphs).toEqual(["Revenue up 39%"]);
  });

  test("protected JSON explains the folder restriction without offering failed exports, while offline files can retry", async () => {
    const denied = async (file: ChatFile): Promise<never> => {
      if (file.path === "/etc/policy.json") throw new Error("System files outside the workspace cannot be previewed.");
      throw new Error("offline");
    };
    setChatFileSource({ stat: denied, readRange: denied });
    const blocked = openViewer(chatFileFromPath("/etc/policy.json"));
    const offline = openViewer(chatFileFromPath("/shop/policy.json"));
    try {
      await Bun.sleep(0);
      expect(textOf(blocked.element)).toContain("protected system folder");
      expect(textOf(blocked.element)).not.toContain("You can still save");
      expect(blocked.element.querySelector("button")).toBeNull();
      expect(blocked.controls()).toEqual([]);
      expect(textOf(offline.element)).toContain("Try again");
    } finally {
      blocked.dispose();
      offline.dispose();
      setChatFileSource(null);
    }
  });

  test("a file that can only be saved offers Save only where saving works", async () => {
    const open = async (name: string, stat: () => { size: number }) => {
      setChatFileSource({
        async stat() { return { ...stat(), mime: "", version: "v1" }; },
        async readRange() { throw new Error("not read"); },
      });
      const viewer = openViewer(chatFileFromPath(name));
      await Bun.sleep(10);
      const text = textOf(viewer.element);
      const buttons = (viewer.element as unknown as FakeElement).all().filter(n => n.tagName === "button").map(n => n.textContent);
      // Its buttons live in the page, not in the floating bar as well.
      expect(viewer.controls()).toEqual([]);
      viewer.dispose();
      return { text, buttons };
    };
    const refuse = (message: string) => () => { throw new Error(message); };
    try {
      for (const [name, says] of [["model.bin", "This file (4.1 KB) can't be viewed here"], ["backup.tar.gz", "Save it to open it on your device"]] as const) {
        const there = await open(name, () => ({ size: 4200 }));
        expect(there.text).toContain(says);
        expect(there.buttons).toEqual(["Save", "Share"]);
        const huge = await open(name, () => ({ size: 101 * 1024 * 1024 }));
        expect(huge.text).toContain("The limit for saving is 100.0 MB");
        expect(huge.buttons).toEqual([]);
        const offline = await open(name, refuse("The computer is not connected."));
        expect(offline.buttons).toEqual(["Try again", "Save", "Share"]);
      }
      for (const [why, says] of [
        ["This file type is not supported for preview.", "can’t open, save or share this type of file"],
        ["Only regular files can be previewed.", "This is a folder or a special file"],
        ["Path traversal is not allowed.", "a path with “..” in it"],
        ["Home-relative paths are not supported; use a workspace or absolute path.", "a path that starts with “~”"],
        ["Invalid file path.", "can’t open this path"],
      ] as const) {
        const refused = await open("model.bin", refuse(why));
        expect(refused.text).toContain(says);
        expect(refused.buttons).toEqual([]);
      }
    } finally {
      setChatFileSource(null);
    }
  });

  test("Save writes the file as it is now, also after the agent wrote it anew", async () => {
    const { createObjectURL, revokeObjectURL } = URL;
    const saved: Blob[] = [];
    URL.createObjectURL = ((blob: Blob) => { saved.push(blob); return "blob:saved"; }) as typeof URL.createObjectURL;
    URL.revokeObjectURL = () => {};
    try {
      for (const name of ["dist.tar.gz", "dump.7z", "model.bin"]) {
        let bytes = new TextEncoder().encode("old build"), version = "v1";
        setChatFileSource({
          async stat() { return { size: bytes.length, mime: "", version }; },
          async readRange(_file, offset, length) {
            return { bytes: bytes.slice(offset, offset + length), size: bytes.length, eof: offset + length >= bytes.length, version };
          },
        });
        saved.length = 0;
        const file = chatFileFromPath(name, { paneId: "p1", hostId: "h1" });
        const save = async (viewer: ReturnType<typeof openViewer>) => {
          await Bun.sleep(10);
          pressIn(viewer.element as unknown as FakeElement, "Save");
          await Bun.sleep(20);
        };
        const viewer = openViewer(file);
        await save(viewer);
        bytes = new TextEncoder().encode("a new, longer build");
        version = "v2";
        await save(viewer);
        viewer.dispose();
        const again = openViewer(file);
        await save(again);
        again.dispose();
        expect([name, ...await Promise.all(saved.map(b => b.text()))]).toEqual([name, "old build", "a new, longer build", "a new, longer build"]);
      }
    } finally {
      URL.createObjectURL = createObjectURL;
      URL.revokeObjectURL = revokeObjectURL;
      setChatFileSource(null);
    }
  });

  test("missing and deduplicated cards work cleanly", () => {
    const other = chatFileFromPath("model.bin", { size: 4200 });
    const thumb = thumbnail(chatFileFromPath("report.pdf", { exists: false }));
    expect(thumb.className).toContain("cf-thumb");
    const strip = renderChatFileCards([other, other], () => {});
    expect(strip!.childNodes.length).toBe(1);
    expect(typeof sanitizeSVG).toBe("function");
  });

  test("a file the server once missed opens as soon as it is there", async () => {
    // One of every kind.
    const names = ["shot.png", "plan.pdf", "table.xlsx", "letter.docx", "talk.pptx", "song.mp3", "clip.mp4", "page.html",
      "notes.md", "files.zip", "backup.tar.gz", "dump.7z", "model.bin"];
    for (const name of names) {
      let there = false;
      setChatFileSource({
        async stat() {
          if (!there) throw new Error("File not found on the remote host.");
          return { size: 3, mime: "", version: "v1" };
        },
        async readRange() { return { bytes: new Uint8Array([97, 98, 99]), size: 3, eof: true, version: "v1" }; },
      });
      const viewer = openViewer(chatFileFromPath(name, { exists: false }));
      const root = viewer.element as unknown as FakeElement;
      const missing = "not on the agent’s machine";
      try {
        await Bun.sleep(10);
        expect(`${name}: ${textOf(viewer.element)}`).toContain(missing);
        expect(root.all().filter(n => n.tagName === "button" && !n.hidden).map(n => n.textContent)).toEqual([name === "page.html" ? "Reload" : "Try again"]);
        there = true;
        const again = root.all().find(n => n.tagName === "button" && !n.hidden) as unknown as { onclick(): void };
        again.onclick();
        await Bun.sleep(20);
        expect(textOf(viewer.element)).not.toContain(missing);
        viewer.dispose();
        const later = openViewer(chatFileFromPath(name, { exists: false }));
        await Bun.sleep(20);
        expect(`${name}: ${textOf(later.element)}`).not.toContain(missing);
        later.dispose();
      } finally {
        setChatFileSource(null);
      }
    }
  });

  test("page kind routes to the sandboxed interactive page viewer", () => {
    const page = chatFileFromPath("/shop/calculator.html", { title: "Price calculator" });
    expect(page.kind).toBe("page");
    const viewer = openViewer(page);
    expect(viewer.element.className).toContain("ipv-root");
    expect(viewer.controls().map(c => c.id)).toEqual(["width", "reload", "stop", "comment"]);
    viewer.dispose();
  });

  test("hosted guest-web build picks the interactive viewer and loads entry plus sibling assets without range support", () => {
    const script = `
      import { FakeDocument } from "./test/fakeDom";
      import { webGuest } from "./src/platform";
      import { Desk } from "./src/mygo";
      import { chatFileFromPath, openViewer } from "./src/chatFiles";

      const doc = new FakeDocument();
      globalThis.document = doc;
      globalThis.window = doc.defaultView;

      const files = {
        "/shop/widget.html": '<!doctype html><html><body><div id="out"></div><script src="app.js"></script></body></html>',
        "/shop/app.js": 'document.getElementById("out").textContent = "ready";',
      };
      const readPaths = [];
      Desk.chatFileStat = async () => { throw new Error("fs_read_range_unsupported"); };
      Desk.chatFileRange = async () => { throw new Error("fs_read_range_unsupported"); };
      Desk.chatFile = async (_token, path) => {
        readPaths.push(path);
        const body = files[path];
        if (!body) throw new Error("not found");
        return { name: path.split("/").pop(), mime: path.endsWith(".js") ? "text/javascript" : "text/html", size: body.length, dataBase64: btoa(body) };
      };

      const page = chatFileFromPath("/shop/widget.html", { title: "Widget", paneId: "p1", hostId: "h1", viewToken: "vt1" });
      const viewer = openViewer(page);
      await Bun.sleep(20);
      const result = {
        webGuest,
        className: viewer.element.className,
        controls: viewer.controls().map(c => c.id),
        iframeSrc: viewer.element.querySelector("iframe")?.src ?? "",
        readPaths,
      };
      viewer.dispose();
      console.log(JSON.stringify(result));
    `;
    const proc = Bun.spawnSync([process.execPath, "-e", script], {
      cwd: new URL("..", import.meta.url).pathname,
      env: { ...process.env, MODE: "guest-web", BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(proc.exitCode).toBe(0);
    const out = JSON.parse(new TextDecoder().decode(proc.stdout).trim());
    expect(out.webGuest).toBe(true);
    expect(out.className).toContain("ipv-root");
    expect(out.controls).toEqual(["width", "reload", "stop", "comment"]);
    expect(out.iframeSrc).toBe("https://sandbox.herdrup.app/");
    expect(out.readPaths).toEqual(["/shop/widget.html", "/shop/app.js"]);
  });

  test("an interrupted Office preview can recover at the same file version", async () => {
    const file = chatFileFromPath("/shop/interrupted.docx");
    const bytes = makeStoredZip({ "word/document.xml": '<w:document xmlns:w="urn:word"><w:body><w:p><w:r><w:t>Recovered</w:t></w:r></w:p></w:body></w:document>' });
    const stat = { size: bytes.length, version: "v1", mime: file.mime };
    let attempt = 0;
    setChatFileSource({
      async stat(request) {
        if (request.path !== file.path) throw new Error("not found");
        attempt++;
        return stat;
      },
      async readRange(_file, offset) {
        if (attempt === 1) return { ...stat, bytes: bytes.subarray(offset, 10), eof: false };
        if (attempt === 2) return { ...stat, bytes: bytes.subarray(0, 10), eof: true };
        return { ...stat, bytes, eof: true };
      },
    });
    try {
      await expect(loadThumbPreview(file)).rejects.toThrow(/incomplete/i);
      await expect(loadThumbPreview(file)).rejects.toThrow(/incomplete/i);
      expect(await loadThumbPreview(file)).toMatchObject({ kind: "doc", heading: "Recovered" });
    } finally {
      setChatFileSource(null);
    }
  });

  test("bounded tile previews read header/rows for CSV, page/slide 1 for Office, cache by version, and skip huge Office files", async () => {
    clearThumbPreviewCache();
    const enc = new TextEncoder();
    let offline = true;
    const csvText = "Order ID,Product,Units\nORD-1,Gift box,2\nORD-2,Candle set,3\n";
    const csvBytes = enc.encode(csvText);
    const docxBytes = makeStoredZip({
      "word/document.xml": `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Shop Summary</w:t></w:r></w:p><w:p><w:r><w:t>Sales rose 39% in December.</w:t></w:r></w:p></w:body></w:document>`,
    });
    const pptxBytes = makeStoredZip({
      "ppt/presentation.xml": `<?xml version="1.0"?><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>`,
      "ppt/_rels/presentation.xml.rels": `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="slides/slide1.xml"/></Relationships>`,
      "ppt/slides/slide1.xml": `<?xml version="1.0"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>December Review</a:t></a:r></a:p></p:txBody></p:sp><p:sp><p:txBody><a:p><a:r><a:t>312 orders completed.</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
    });

    let csvRangeCalls = 0;
    let invalidReads = 0;
    let csvVersion = "v1";
    const source: ChatFileByteSource = {
      async stat(file) {
        if (file.path === "/shop/locked.xlsx") return { size: csvBytes.length, mime: file.mime, version: "v1" };
        if (file.path === "/shop/orders.csv") return { size: 20 * 1024 * 1024, mime: "text/csv", version: csvVersion };
        if (file.path === "/shop/summary.docx") return { size: docxBytes.length, mime: file.mime, version: "v1" };
        if (file.path === "/shop/deck.pptx") return { size: pptxBytes.length, mime: file.mime, version: "v1" };
        if (file.path === "/shop/huge.pptx") return { size: 15 * 1024 * 1024, mime: file.mime, version: "v1" };
        throw new Error("not found");
      },
      async readRange(file, offset, length) {
        if (file.path === "/shop/locked.xlsx") {
          invalidReads++;
          return { bytes: csvBytes, size: csvBytes.length, eof: true, version: "v1" };
        }
        if (file.path === "/shop/orders.csv") {
          if (offline) throw new Error("offline");
          csvRangeCalls++;
          expect(length).toBeLessThanOrEqual(8192);
          const slice = csvBytes.subarray(offset, Math.min(csvBytes.length, offset + length));
          return { bytes: slice, size: csvBytes.length, eof: true, version: csvVersion };
        }
        const buf = file.path === "/shop/summary.docx" ? docxBytes : pptxBytes;
        const slice = buf.subarray(offset, Math.min(buf.length, offset + length));
        return { bytes: slice, size: buf.length, eof: offset + slice.length >= buf.length, version: "v1" };
      },
    };
    setChatFileSource(source);

    const locked = chatFileFromPath("/shop/locked.xlsx");
    expect(await loadThumbPreview(locked)).toBeNull();
    expect(await loadThumbPreview(locked)).toBeNull();
    expect(invalidReads).toBe(1);

    const csvFile = chatFileFromPath("/shop/orders.csv");
    await expect(loadThumbPreview(csvFile)).rejects.toThrow("offline");
    offline = false;
    const csvPreview = await loadThumbPreview(csvFile);
    expect(csvPreview).toEqual({
      kind: "sheet",
      headers: ["Order ID", "Product", "Units"],
      rows: [["ORD-1", "Gift box", "2"], ["ORD-2", "Candle set", "3"]],
    });
    // Cached for same version: no extra range read.
    await loadThumbPreview(csvFile);
    expect(csvRangeCalls).toBe(1);
    // Version change invalidates cache.
    csvVersion = "v2";
    await loadThumbPreview(csvFile);
    expect(csvRangeCalls).toBe(2);

    const docPreview = await loadThumbPreview(chatFileFromPath("/shop/summary.docx"));
    expect(docPreview).toEqual({ kind: "doc", heading: "Shop Summary", lines: ["Sales rose 39% in December."] });

    const slidePreview = await loadThumbPreview(chatFileFromPath("/shop/deck.pptx"));
    expect(slidePreview).toEqual({ kind: "doc", heading: "December Review", lines: ["312 orders completed."] });

    // Oversized Office file stays on grey placeholder (returns null without reading ranges).
    expect(await loadThumbPreview(chatFileFromPath("/shop/huge.pptx"))).toBeNull();
    setChatFileSource(null);
  });

  test("web page, audio, archive, and unknown thumbnails use calm app icons without text badges", () => {
    const cases: Array<[string, string]> = [
      ["/shop/calculator.html", "ti-page"],
      ["/shop/voice.wav", "ti-media"],
      ["/shop/export.zip", "ti-archive"],
      ["/shop/mystery.bin", "ti-document"],
    ];
    for (const [path, expectedIcon] of cases) {
      const thumb = thumbnail(chatFileFromPath(path)) as unknown as FakeElement;
      expect(thumb.classList.contains("cf-thumb--icon")).toBe(true);
      const icon = thumb.all().find((n: any) => n.className?.includes("cf-thumb-icon"));
      expect(icon).toBeDefined();
      expect(icon!.className).toContain(expectedIcon);
      expect(thumb.all().find((n: any) => n.className?.includes("cf-thumb-badge"))).toBeUndefined();
    }
  });

  test("floating controls omit duplicated share, play, and mute buttons", () => {
    const audioViewer = openViewer(chatFileFromPath("/shop/voice.wav"));
    expect(audioViewer.controls().map(c => c.id)).toEqual(["save"]);
    audioViewer.dispose();

    const videoViewer = openViewer(chatFileFromPath("/shop/clip.mp4"));
    expect(videoViewer.controls().map(c => c.id)).toEqual(["save"]);
    videoViewer.dispose();

    const sheetViewer = openViewer(chatFileFromPath("/shop/orders.csv"));
    expect(sheetViewer.controls().map(c => c.id)).toEqual(["save"]);
    sheetViewer.dispose();
  });

  test("reply cards use the same humanized title everywhere with kind/size subtitle and filename tooltip", () => {
    const doc = globalThis.document as unknown as FakeDocument;
    const reply = doc.createElement("div") as unknown as FakeElement;
    const p = doc.createElement("p") as unknown as FakeElement;
    p.append(doc.createTextNode("Saved /shop/shop-report.pdf and /shop/calculator.html."));
    reply.append(p);

    linkChatFiles(reply as unknown as HTMLElement, () => {});
    const known = new Map<string, ChatFile>([
      ["/shop/calculator.html", chatFileFromPath("/shop/calculator.html", { title: "Price calculator", size: 2048 })],
    ]);
    const strip = attachReplyFileCards(
      reply as unknown as HTMLElement,
      { paneId: "p1", hostId: "h1", resolveFile: path => known.get(path) },
      () => {},
    ) as unknown as FakeElement;
    const cards = strip.all().filter((n: any) => n.className?.includes("cf-card") && n.tagName === "button");
    expect(cards.length).toBe(2);
    expect(cards[0]!.querySelector(".cf-card-title")?.textContent).toBe("Shop report");
    expect(cards[0]!.querySelector(".cf-card-meta")?.textContent).toBe("PDF");
    expect(cards[0]!.title).toBe("shop-report.pdf");

    expect(cards[1]!.querySelector(".cf-card-title")?.textContent).toBe("Price calculator");
    expect(cards[1]!.querySelector(".cf-card-meta")?.textContent).toBe("Web page, 2.0 KB");
    expect(cards[1]!.title).toBe("calculator.html");
  });

  test("index.html CSP includes default-src 'none' and script-src 'self' without unsafe-eval (Finding #5)", async () => {
    const html = await Bun.file(new URL("../index.html", import.meta.url)).text();
    const cspMatch = html.match(/http-equiv="Content-Security-Policy"\s+content="([^"]+)"/i);
    expect(cspMatch).not.toBeNull();
    const csp = cspMatch![1]!;
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).not.toContain("unsafe-eval");
  });

  test("parseCsv caps single-cell length to prevent multi-megabyte text node DoS (Finding #10)", async () => {
    const huge = "a".repeat(20_000);
    const parsed = parseCsv(huge);
    expect(parsed.truncated).toBe(true);
    expect(parsed.rows[0]![0]!.length).toBeLessThanOrEqual(8192);

    const { computePdfCanvasMetrics, MAX_PDF_CANVAS_SIDE, MAX_PDF_CANVAS_PIXELS } = await import("../src/chatFilePdf");
    const m = computePdfCanvasMetrics(10, 1_000_000, 600, 1.5, 2);
    expect(m.canvasWidth).toBeLessThanOrEqual(MAX_PDF_CANVAS_SIDE);
    expect(m.canvasHeight).toBeLessThanOrEqual(MAX_PDF_CANVAS_SIDE);
    expect(m.canvasWidth * m.canvasHeight).toBeLessThanOrEqual(MAX_PDF_CANVAS_PIXELS);
  });

  test("loadFileBytes falls back to a single Desk.chatFile read when fs_read_range is unsupported", async () => {
    const { Desk } = await import("../src/mygo");
    const { loadFileBytes } = await import("../src/chatFileReader");
    const origStat = Desk.chatFileStat;
    const origRange = Desk.chatFileRange;
    const origFile = Desk.chatFile;
    setChatFileSource(null);
    let chatFileCalls = 0;
    let rangeCalls = 0;
    const payload = new Uint8Array(1200 * 1024);
    payload.fill(65);
    let bin = "";
    for (let i = 0; i < payload.length; i += 0x8000) {
      bin += String.fromCharCode(...payload.subarray(i, i + 0x8000));
    }
    const b64 = btoa(bin);
    (Desk as any).chatFileStat = async () => {
      throw new Error("fs_read_range_unsupported");
    };
    (Desk as any).chatFileRange = async () => {
      rangeCalls++;
      throw new Error("fs_read_range_unsupported");
    };
    (Desk as any).chatFile = async () => {
      chatFileCalls++;
      return { name: "big.txt", mime: "text/plain", size: payload.length, dataBase64: b64 };
    };
    try {
      const file = chatFileFromPath("big.txt", { paneId: "p1", hostId: "h1" });
      const loaded = await loadFileBytes(file);
      expect(loaded.bytes.length).toBe(payload.length);
      expect(chatFileCalls).toBe(1);
      expect(rangeCalls).toBe(0);
    } finally {
      (Desk as any).chatFileStat = origStat;
      (Desk as any).chatFileRange = origRange;
      (Desk as any).chatFile = origFile;
    }
  });

  test("thumbnails and file reads use file.viewToken instead of paneId or a stale global token", async () => {
    const { Desk } = await import("../src/mygo");
    const { setActiveChatFileToken } = await import("../src/chatFileReader");
    const origStat = Desk.chatFileStat;
    const origRange = Desk.chatFileRange;
    const origFile = Desk.chatFile;
    setChatFileSource(null);
    clearThumbPreviewCache();
    // Simulate switching from another agent whose token was left in the global.
    setActiveChatFileToken("stale-other-agent-token");

    const seenTokens: string[] = [];
    const csv = "item,price\napple,2\n";
    (Desk as any).chatFileStat = async (token: string) => {
      seenTokens.push(`stat:${token}`);
      return { path: "orders.csv", name: "orders.csv", mime: "text/csv", size: csv.length, modifiedUnixMs: 1, version: "v1" };
    };
    (Desk as any).chatFileRange = async (token: string) => {
      seenTokens.push(`range:${token}`);
      return { offset: 0, size: csv.length, dataBase64: btoa(csv), eof: true, version: "v1" };
    };
    (Desk as any).chatFile = async (token: string) => {
      seenTokens.push(`file:${token}`);
      return { name: "orders.csv", mime: "text/csv", size: csv.length, dataBase64: btoa(csv) };
    };

    try {
      const file = chatFileFromPath("orders.csv", { paneId: "w1:p1", hostId: "h1", viewToken: "live-view-tok-2" });
      const preview = await loadThumbPreview(file);
      expect(preview).not.toBeNull();
      expect(seenTokens).toEqual(["stat:live-view-tok-2", "range:live-view-tok-2"]);
    } finally {
      setActiveChatFileToken("");
      (Desk as any).chatFileStat = origStat;
      (Desk as any).chatFileRange = origRange;
      (Desk as any).chatFile = origFile;
    }
  });

  test("loadFileBytes checks stat().version before returning cached bytes and reloads after rewrite", async () => {
    const { loadFileBytes } = await import("../src/chatFileReader");
    let version = "v1";
    let body = "old plan";
    let rangeReads = 0;
    const enc = new TextEncoder();
    setChatFileSource({
      async stat() {
        const bytes = enc.encode(body);
        return { size: bytes.length, mime: "text/markdown", version };
      },
      async readRange(_file, offset, length) {
        rangeReads++;
        const bytes = enc.encode(body);
        const slice = bytes.subarray(offset, Math.min(bytes.length, offset + length));
        return { bytes: slice, size: bytes.length, eof: offset + slice.length >= bytes.length, version };
      },
    });

    try {
      const file = chatFileFromPath("plan.md", { paneId: "p1", hostId: "h1" });
      const first = await loadFileBytes(file);
      expect(new TextDecoder().decode(first.bytes)).toBe("old plan");
      expect(rangeReads).toBe(1);

      // Same version hits cache without re-reading ranges.
      const second = await loadFileBytes(file);
      expect(new TextDecoder().decode(second.bytes)).toBe("old plan");
      expect(rangeReads).toBe(1);

      // Agent rewrites plan.md -> stat().version changes -> cache is refreshed.
      version = "v2";
      body = "updated plan";
      const third = await loadFileBytes(file);
      expect(new TextDecoder().decode(third.bytes)).toBe("updated plan");
      expect(rangeReads).toBe(2);
    } finally {
      setChatFileSource(null);
    }
  });

  test("PDF range transport joins >1 MiB reads into one onDataRange delivery per request and reports errors", async () => {
    const pdfMod = await import("../src/chatFilePdf");
    const pdfjs = await import("pdfjs-dist");
    expect(typeof pdfMod.attachPdfRangeTransport).toBe("function");

    const MiB = 1024 * 1024;
    const totalSize = Math.floor(2.5 * MiB);
    const full = new Uint8Array(totalSize);
    for (let i = 0; i < totalSize; i++) full[i] = i & 0xff;

    const requested: Array<[number, number]> = [];
    const source: ChatFileByteSource = {
      async stat() { return { size: totalSize, mime: "application/pdf", version: "v1" }; },
      async readRange(_file, offset, length) {
        // Simulate Go silently clamping every read to 1 MiB.
        const clamped = Math.min(length, MiB);
        requested.push([offset, clamped]);
        const end = Math.min(totalSize, offset + clamped);
        return { bytes: full.subarray(offset, end), size: totalSize, eof: end >= totalSize, version: "v1" };
      },
    };

    // Simulate pdf.js PDFDataTransportStream's exact contract: exactly ONE onDataRange call
    // per requestDataRange(begin, end); a second call throws like #onReceiveData.
    let deliveries = 0;
    let deliveredBegin = -1;
    let deliveredChunk: Uint8Array | null = null;
    const strictTransport: any = {
      onDataRange(begin: number, chunk: Uint8Array) {
        deliveries++;
        if (deliveries > 1) {
          throw new Error("#onReceiveData - no `PDFDataTransportStreamRangeReader` instance found.");
        }
        deliveredBegin = begin;
        deliveredChunk = chunk;
      },
      abort() {},
    };

    const errors: unknown[] = [];
    const ctrl = new AbortController();
    const file = chatFileFromPath("scan.pdf", { paneId: "p1", hostId: "h1" });
    pdfMod.attachPdfRangeTransport(strictTransport, source, file, totalSize, "v1", ctrl.signal, (err: unknown) => errors.push(err));

    await strictTransport.requestDataRange(0, totalSize);
    expect(errors).toEqual([]);
    expect(requested.length).toBe(3);
    expect(deliveries).toBe(1);
    expect(deliveredBegin).toBe(0);
    expect(deliveredChunk!.length).toBe(totalSize);
    expect(deliveredChunk![totalSize - 1]).toBe(full[totalSize - 1]);

    // Verify local pdf.js asset URLs use no-wasm JS fallbacks (zero CSP changes) and CMaps/fonts.
    const assets = pdfMod.pdfjsAssetUrls();
    expect(assets.useWasm).toBe(false);
    expect(assets.isEvalSupported).toBe(false);
    expect(assets.cMapPacked).toBe(true);
    expect(assets.wasmUrl.endsWith("/pdfjs/wasm/")).toBe(true);
    expect(assets.cMapUrl.endsWith("/pdfjs/cmaps/")).toBe(true);
    expect(assets.standardFontDataUrl.endsWith("/pdfjs/standard_fonts/")).toBe(true);

    // A failing range read must report the error rather than hanging silently.
    let aborted = false;
    const failingSource: ChatFileByteSource = {
      async stat() { return { size: totalSize, mime: "application/pdf", version: "v1" }; },
      async readRange() { throw new Error("network_lost"); },
    };
    const failTransport: any = {
      onDataRange() {},
      abort() { aborted = true; },
    };
    pdfMod.attachPdfRangeTransport(failTransport, failingSource, file, totalSize, "v1", ctrl.signal, (err: unknown) => errors.push(err));
    await failTransport.requestDataRange(0, MiB);
    expect(aborted).toBe(true);
    expect(errors.length).toBe(1);
    expect((errors[0] as Error).message).toBe("network_lost");
  });

  test("short PDF range read and short parallel full-file read fail instead of shifting bytes", async () => {
    const pdfMod = await import("../src/chatFilePdf");
    const { RANGE_CHUNK_BYTES } = await import("../src/chatFileReader");
    const MiB = 1024 * 1024;
    const totalSize = 2 * MiB;
    const file = chatFileFromPath("short.pdf", { paneId: "p1", hostId: "h1" });

    // 1. Multi-piece PDF range read where first piece is short by 1 byte must report an error, not deliver shifted bytes.
    let delivered = 0;
    const errors: unknown[] = [];
    const transport: any = {
      onDataRange() { delivered++; },
      abort() {},
    };
    const shortPdfSource: ChatFileByteSource = {
      async stat() { return { size: totalSize, mime: "application/pdf", version: "v1" }; },
      async readRange(_f, offset, length) {
        const take = offset === 0 ? length - 1 : length;
        return { bytes: new Uint8Array(take), size: totalSize, eof: false, version: "v1" };
      },
    };
    pdfMod.attachPdfRangeTransport(transport, shortPdfSource, file, totalSize, "v1", new AbortController().signal, err => errors.push(err));
    await transport.requestDataRange(0, MiB + 1);
    expect(delivered).toBe(0);
    expect(errors.length).toBe(1);

    // 2. Parallel readFullViaRanges (> RANGE_CHUNK_BYTES) where a chunk is short must reject, not shift later chunks.
    const fullTotal = RANGE_CHUNK_BYTES * 2;
    const shortFullSource: ChatFileByteSource = {
      async stat() { return { size: fullTotal, mime: "application/octet-stream", version: "v1" }; },
      async readRange(_f, offset, length) {
        const take = offset === 0 ? length - 1 : length;
        return { bytes: new Uint8Array(take), size: fullTotal, eof: offset + take >= fullTotal, version: "v1" };
      },
    };
    await expect(readFullViaRanges(shortFullSource, file, fullTotal + 1024)).rejects.toThrow(/short/i);
  });

  test("PDF with known size >1 MiB falls back to full read when range reads are unsupported", async () => {
    const pdfMod = await import("../src/chatFilePdf");
    const fullBytes = new TextEncoder().encode("%PDF-1.4\n%%EOF");
    let rangeCalls = 0;
    let readAllCalls = 0;
    let gotDataLen = 0;

    setChatFileSource({
      async stat() { throw new Error("fs_read_range_unsupported"); },
      async readRange() { rangeCalls++; throw new Error("fs_read_range_unsupported"); },
      async readAll() {
        readAllCalls++;
        return { bytes: fullBytes, mime: "application/pdf", size: fullBytes.length, version: "v1" };
      },
    });

    const fakePdfjs: any = {
      PDFWorker: class { destroy() {} },
      PDFDataRangeTransport: class { constructor(public length: number, public initialData: Uint8Array | null) {} },
      getDocument(opts: any) {
        if (opts.data) gotDataLen = opts.data.length;
        return {
          promise: opts.data
            ? Promise.resolve({ numPages: 1 })
            : Promise.reject(new Error("should not use range transport")),
          destroy: async () => {},
        };
      },
    };

    try {
      const file = chatFileFromPath("big-known.pdf", { paneId: "p1", hostId: "h1", size: 2 * 1024 * 1024 });
      const opened = await pdfMod.openPdfDocument(fakePdfjs, file, new AbortController().signal);
      expect(opened.doc.numPages).toBe(1);
      expect(readAllCalls).toBe(1);
      expect(rangeCalls).toBe(0);
      expect(gotDataLen).toBe(fullBytes.length);

      // Actual readRange errors (not fs_read_range_unsupported) must be preserved, not swallowed.
      setChatFileSource({
        async stat() { return { size: 2 * 1024 * 1024, mime: "application/pdf", version: "v1" }; },
        async readRange() { throw new Error("permission_denied"); },
        async readAll() { throw new Error("should not call readAll"); },
      });
      await expect(pdfMod.openPdfDocument(fakePdfjs, file, new AbortController().signal)).rejects.toThrow("permission_denied");
    } finally {
      setChatFileSource(null);
    }
  });

  test("ranged PDF path enforces FILE_SIZE_LIMITS.pdf before creating transport or reading ranges", async () => {
    const pdfMod = await import("../src/chatFilePdf");
    const { FILE_SIZE_LIMITS } = await import("../src/chatFileReader");
    const overLimit = FILE_SIZE_LIMITS.pdf + 1024;
    let rangeCalls = 0;
    let getDocCalls = 0;

    setChatFileSource({
      async stat() { return { size: overLimit, mime: "application/pdf", version: "v1" }; },
      async readRange() { rangeCalls++; return { bytes: new Uint8Array(16), size: overLimit, eof: false, version: "v1" }; },
    });

    const fakePdfjs: any = {
      PDFWorker: class { destroy() {} },
      PDFDataRangeTransport: class { constructor(public length: number, public initialData: Uint8Array | null) {} },
      getDocument() {
        getDocCalls++;
        return { promise: Promise.resolve({ numPages: 1 }), destroy: async () => {} };
      },
    };

    try {
      const file = chatFileFromPath("huge.pdf", { paneId: "p1", hostId: "h1", size: overLimit });
      await expect(pdfMod.openPdfDocument(fakePdfjs, file, new AbortController().signal)).rejects.toThrow(/viewer limit/i);
      expect(rangeCalls).toBe(0);
      expect(getDocCalls).toBe(0);
    } finally {
      setChatFileSource(null);
    }
  });

  test("closing a PDF during its first range requests releases the PDF worker", async () => {
    const pdfMod = await import("../src/chatFilePdf");
    const totalSize = 2 * 1024 * 1024;
    let taskCreated!: () => void;
    const taskCreatedPromise = new Promise<void>(r => { taskCreated = r; });
    const released = Promise.withResolvers<void>();
    let destroyed = 0;

    setChatFileSource({
      async stat() { return { size: totalSize, mime: "application/pdf", version: "v1" }; },
      async readRange(_f, _off, len) {
        return { bytes: new Uint8Array(len), size: totalSize, eof: false, version: "v1" };
      },
    });

    const fakePdfjs: any = {
      PDFWorker: class { destroy() { destroyed++; released.resolve(); } },
      PDFDataRangeTransport: class {
        onDataRange() {}
        abort() {}
        constructor(public length: number, public initialData: Uint8Array | null) {}
      },
      getDocument() {
        taskCreated();
        return {
          // Never resolves (simulates waiting on initial range requests).
          promise: new Promise(() => {}),
          destroy: async () => { destroyed++; },
        };
      },
    };

    try {
      const file = chatFileFromPath("pending.pdf", { paneId: "p1", hostId: "h1", size: totalSize });
      const viewer = pdfMod.createPdfViewer(
        file,
        () => {},
        () => ({ onSave() {}, onShare() {} }),
        async () => fakePdfjs,
      );
      await taskCreatedPromise;
      viewer.dispose();
      await released.promise;
      expect(destroyed).toBe(1);

      // Failed open must also release the worker.
      let failedDestroyed = 0;
      const failingPdfjs: any = {
        PDFWorker: class { destroy() { failedDestroyed++; } },
        PDFDataRangeTransport: fakePdfjs.PDFDataRangeTransport,
        getDocument() {
          return {
            promise: Promise.reject(new Error("corrupt_pdf")),
            destroy: async () => { failedDestroyed++; },
          };
        },
      };
      await expect(pdfMod.openPdfDocument(failingPdfjs, file, new AbortController().signal)).rejects.toThrow("corrupt_pdf");
      expect(failedDestroyed).toBe(1);
    } finally {
      setChatFileSource(null);
    }
  });

  /** Build a minimal valid synthetic PDF padded to roughly `padBytes` so it crosses the 1 MiB range threshold when desired. */
  function makeSyntheticPdf(padBytes = 0): Uint8Array {
    let out = "%PDF-1.4\n";
    if (padBytes > 0) out += "%" + "A".repeat(padBytes) + "\n";
    const offsets: number[] = [];
    const addObj = (body: string) => {
      offsets.push(out.length);
      out += `${offsets.length} 0 obj\n${body}\nendobj\n`;
    };
    addObj("<< /Type /Catalog /Pages 2 0 R >>");
    addObj("<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
    addObj("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>");
    const xrefPos = out.length;
    out += `xref\n0 ${offsets.length + 1}\n0000000000 65535 f \n`;
    for (const off of offsets) out += `${String(off).padStart(10, "0")} 00000 n \n`;
    out += `trailer\n<< /Size ${offsets.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
    return new TextEncoder().encode(out);
  }

  /** Ensure pdfjs-dist's fake worker resolves in Bun even if an earlier test invoked loadPdfJs() outside Vite. */
  async function withRealPdfJs<T>(fn: (pdfjs: typeof PdfJs) => Promise<T>): Promise<T> {
    const pdfjs = await import("pdfjs-dist");
    const prevWorkerSrc = pdfjs.GlobalWorkerOptions.workerSrc;
    pdfjs.GlobalWorkerOptions.workerSrc = "./pdf.worker.mjs";
    try {
      return await fn(pdfjs);
    } finally {
      pdfjs.GlobalWorkerOptions.workerSrc = prevWorkerSrc;
    }
  }

  test("PDF thumbnails retry an offline read but not invalid PDF bytes", async () => {
    const { renderPdfThumbnail } = await import("../src/chatFilePdf");
    const file = chatFileFromPath("/shop/truncated.pdf");
    const canvas = document.createElement("canvas");
    const bytes = new TextEncoder().encode("%PDF-1.7\nbroken");
    const meta = { size: bytes.length, version: "v1", mime: file.mime };
    let offline = true;
    let reads = 0;
    setChatFileSource({
      async stat(request) {
        if (request.path !== file.path) throw new Error("not found");
        return meta;
      },
      async readRange() {
        reads++;
        if (offline) throw new Error("offline");
        return { ...meta, bytes, eof: true };
      },
    });
    try {
      await expect(renderPdfThumbnail(file, canvas)).rejects.toThrow("offline");
      offline = false;
      await withRealPdfJs(async () => {
        expect(await renderPdfThumbnail(file, canvas)).toBe(false);
      });
      expect(reads).toBe(2);
    } finally {
      setChatFileSource(null);
    }
  });

  test("aborting a pending PDF open settles promptly with AbortError without unhandled worker errors", async () => {
    const pdfMod = await import("../src/chatFilePdf");
    const pdfBytes = makeSyntheticPdf(1.2 * 1024 * 1024);
    let followUpRequested!: () => void;
    const followUpPromise = new Promise<void>(r => { followUpRequested = r; });
    let reads = 0;

    setChatFileSource({
      async stat() { return { size: pdfBytes.length, mime: "application/pdf", version: "v1" }; },
      async readRange(_f, offset, length) {
        reads++;
        if (reads === 1) {
          return { bytes: pdfBytes.subarray(offset, Math.min(pdfBytes.length, offset + length)), size: pdfBytes.length, eof: false, version: "v1" };
        }
        followUpRequested();
        return new Promise(() => {});
      },
    });

    try {
      await withRealPdfJs(async pdfjs => {
        const ac = new AbortController();
        const file = chatFileFromPath("abort-pending.pdf", { paneId: "p1", hostId: "h1", size: pdfBytes.length });
        const openPromise = pdfMod.openPdfDocument(pdfjs, file, ac.signal);
        await followUpPromise;
        ac.abort();

        const outcome = await Promise.race([
          openPromise.then(
            () => "resolved",
            (err: unknown) => (err instanceof Error ? err.name : String(err)),
          ),
          Bun.sleep(1000).then(() => "timed_out"),
        ]);
        expect(outcome).toBe("AbortError");
      });
    } finally {
      setChatFileSource(null);
    }
  });

  test("a short follow-up PDF range fails the open without a second viewer error", async () => {
    const pdfMod = await import("../src/chatFilePdf");
    const pdfBytes = makeSyntheticPdf(1.2 * 1024 * 1024);
    let reads = 0;

    setChatFileSource({
      async stat() { return { size: pdfBytes.length, mime: "application/pdf", version: "v1" }; },
      async readRange(_f, offset, length) {
        reads++;
        const end = Math.min(pdfBytes.length, offset + length);
        if (reads === 1) {
          return { bytes: pdfBytes.subarray(offset, end), size: pdfBytes.length, eof: false, version: "v1" };
        }
        return { bytes: pdfBytes.subarray(offset, Math.max(offset, end - 1)), size: pdfBytes.length, eof: false, version: "v1" };
      },
    });

    try {
      const file = chatFileFromPath("short-followup.pdf", { paneId: "p1", hostId: "h1", size: pdfBytes.length });
      await withRealPdfJs(async pdfjs => {
        const rangeErrors: unknown[] = [];
        await expect(
          pdfMod.openPdfDocument(pdfjs, file, new AbortController().signal, err => rangeErrors.push(err)),
        ).rejects.toThrow(/short/i);
        expect(rangeErrors).toEqual([]);
      });

    } finally {
      setChatFileSource(null);
    }
  });

  test("stale large card size hint does not block a smaller replacement PDF on whole-file-only hosts", async () => {
    const pdfMod = await import("../src/chatFilePdf");
    const { FILE_SIZE_LIMITS } = await import("../src/chatFileReader");
    const smallPdf = makeSyntheticPdf(0);
    const staleLargeHint = FILE_SIZE_LIMITS.pdf + 1024;

    setChatFileSource({
      async stat() { throw new Error("fs_read_range_unsupported"); },
      async readRange() { throw new Error("fs_read_range_unsupported"); },
      async readAll() {
        return { bytes: smallPdf, mime: "application/pdf", size: smallPdf.length, version: "v2" };
      },
    });

    try {
      const file = chatFileFromPath("replaced.pdf", { paneId: "p1", hostId: "h1", size: staleLargeHint });
      await withRealPdfJs(async pdfjs => {
        const opened = await pdfMod.openPdfDocument(pdfjs, file, new AbortController().signal);
        expect(opened.doc.numPages).toBe(1);
        await opened.destroy();

        // Genuinely oversized files on a whole-file-only host must still be rejected.
        setChatFileSource({
          async stat() { throw new Error("fs_read_range_unsupported"); },
          async readRange() { throw new Error("fs_read_range_unsupported"); },
          async readAll() {
            return { bytes: smallPdf, mime: "application/pdf", size: FILE_SIZE_LIMITS.pdf + 1, version: "v3" };
          },
        });
        await expect(
          pdfMod.openPdfDocument(pdfjs, file, new AbortController().signal),
        ).rejects.toThrow(/viewer limit/i);
      });
    } finally {
      setChatFileSource(null);
    }
  });

  test("a superseded PDF search does not put matches back after the user clears it", async () => {
    const pdfMod = await import("../src/chatFilePdf");
    let resolvePage1Text!: (v: { items: Array<{ str: string }> }) => void;
    const page1TextPending = new Promise<{ items: Array<{ str: string }> }>(r => { resolvePage1Text = r; });
    let page1Started!: () => void;
    const page1StartedPromise = new Promise<void>(r => { page1Started = r; });

    setChatFileSource({
      async stat() { return { size: 128, mime: "application/pdf", version: "v1" }; },
      async readRange() { return { bytes: new Uint8Array(128), size: 128, eof: true, version: "v1" }; },
    });

    const fakePdfjs: any = {
      PDFWorker: class { destroy() {} },
      getDocument() {
        return {
          promise: Promise.resolve({
            numPages: 2,
            async getPage(p: number) {
              return {
                getViewport: () => ({ width: 200, height: 300 }),
                render: () => ({ promise: Promise.resolve() }),
                getTextContent() {
                  if (p === 1) {
                    page1Started();
                    return page1TextPending;
                  }
                  return Promise.resolve({ items: [{ str: "second page text" }] });
                },
              };
            },
          }),
          destroy: async () => {},
        };
      },
    };

    try {
      const file = chatFileFromPath("search.pdf", { paneId: "p1", hostId: "h1", size: 128 });
      const viewer = pdfMod.createPdfViewer(
        file,
        () => {},
        () => ({ onSave() {}, onShare() {} }),
        async () => fakePdfjs,
      );
      // Wait for search bar to mount (document opened).
      for (let i = 0; i < 20; i++) {
        if (viewer.element.querySelector(".cf-pdf-search-input")) break;
        await Promise.resolve();
      }
      const input = viewer.element.querySelector(".cf-pdf-search-input") as unknown as FakeElement;
      expect(input).toBeTruthy();

      // Start search for "needle", wait until page 1 text scan is awaiting.
      input.value = "needle";
      input.dispatchEvent(new Event("input"));
      await page1StartedPromise;

      // Clear search while page 1 scan is still in flight, and let the debounced clear run before page 1 resolves.
      input.value = "";
      input.dispatchEvent(new Event("input"));
      await Bun.sleep(200);

      // Now let the superseded page 1 text promise resolve and flush microtasks.
      resolvePage1Text({ items: [{ str: "first page without match" }] });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();

      const badges = (viewer.element as unknown as FakeElement).all().filter(n => n.className.includes("cf-pdf-match-badge"));
      const countText = viewer.element.querySelector(".cf-pdf-search-count")?.textContent ?? "";
      expect(badges.length).toBe(0);
      expect(countText).toBe("");
      viewer.dispose();
    } finally {
      setChatFileSource(null);
    }
  });

  test("a large CSV that gets another row while it loads opens in its new version", async () => {
    const enc = new TextEncoder();
    const rows = (n: number) => enc.encode("id,name\n" + Array.from({ length: n }, (_, i) => `${i},${"x".repeat(200)}\n`).join(""));
    let bytes = rows(8000);
    let version = "v1";
    let reads = 0;
    setChatFileSource({
      async stat() { return { size: bytes.length, mime: "text/csv", version }; },
      async readRange(_file, offset, length, wanted) {
        if (++reads === 2) { bytes = rows(8001); version = "v2"; }
        if (wanted && wanted !== version) throw new Error("file_changed");
        const slice = bytes.subarray(offset, offset + length);
        return { bytes: slice, size: bytes.length, eof: offset + slice.length >= bytes.length, version };
      },
    });
    const docAny = document as unknown as { createDocumentFragment?: () => FakeElement };
    const origFrag = docAny.createDocumentFragment;
    docAny.createDocumentFragment = () => new FakeElement("#fragment", document as unknown as FakeDocument);
    const viewer = openViewer(chatFileFromPath("log.csv", { paneId: "p1", hostId: "h1" }));
    try {
      await new Promise(r => setTimeout(r, 200));
      expect(viewer.element.querySelector(".cf-state-msg")?.textContent ?? "").toBe("");
      expect(viewer.element.querySelector(".cf-sheet-status")?.textContent).toContain(`${(8001).toLocaleString()} rows`);
    } finally {
      docAny.createDocumentFragment = origFrag;
      viewer.dispose();
      setChatFileSource(null);
    }
  });

  test("a large CSV appended between stat and the first range retries once and opens in its new version", async () => {
    const enc = new TextEncoder();
    const rows = (n: number) => enc.encode("id,name\n" + Array.from({ length: n }, (_, i) => `${i},${"x".repeat(200)}\n`).join(""));
    let bytes = rows(2000);
    let version = "v1";
    let reads = 0;
    let stats = 0;
    setChatFileSource({
      async stat() {
        stats++;
        return { size: bytes.length, mime: "text/csv", version };
      },
      async readRange(_file, offset, length, wanted) {
        if (++reads === 1) { bytes = rows(2001); version = "v2"; }
        if (wanted && wanted !== version) throw new Error("file_changed");
        const slice = bytes.subarray(offset, offset + length);
        return { bytes: slice, size: bytes.length, eof: offset + slice.length >= bytes.length, version };
      },
    });
    const docAny = document as unknown as { createDocumentFragment?: () => FakeElement };
    const origFrag = docAny.createDocumentFragment;
    docAny.createDocumentFragment = () => new FakeElement("#fragment", document as unknown as FakeDocument);
    const viewer = openViewer(chatFileFromPath("first-range-append.csv", { paneId: "p1", hostId: "h1" }));
    try {
      for (let i = 0; i < 40; i++) {
        const status = viewer.element.querySelector(".cf-sheet-status")?.textContent ?? "";
        const err = viewer.element.querySelector(".cf-state-msg")?.textContent ?? "";
        if (status.includes("2,001") || err.includes("file_changed")) break;
        await Bun.sleep(10);
      }
      expect(viewer.element.querySelector(".cf-state-msg")?.textContent ?? "").toBe("");
      expect(viewer.element.querySelector(".cf-sheet-status")?.textContent).toContain(`${(2001).toLocaleString()} rows`);
      expect(stats).toBe(2);
    } finally {
      docAny.createDocumentFragment = origFrag;
      viewer.dispose();
      setChatFileSource(null);
    }
  });

  test("bounded CSV preview discards an unfinished multiline quoted field spanning the 8 MiB boundary", async () => {
    // Direct parser checks: prefix mode drops unfinished quoted/unquoted records; complete mode keeps them.
    const prefixQuoted = parseCsv('id,note\n1,"ok"\n2,"line1\nline2', "S", undefined, { dropPartialFinalRecord: true });
    expect(prefixQuoted.rows).toEqual([["id", "note"], ["1", "ok"]]);
    expect(prefixQuoted.truncated).toBe(true);

    const prefixUnquoted = parseCsv("id,note\n1,ok\n2,part", "S", undefined, { dropPartialFinalRecord: true });
    expect(prefixUnquoted.rows).toEqual([["id", "note"], ["1", "ok"]]);
    expect(prefixUnquoted.truncated).toBe(true);

    const prefixComplete = parseCsv('id,note\n1,"ok"\n', "S", undefined, { dropPartialFinalRecord: true });
    expect(prefixComplete.rows).toEqual([["id", "note"], ["1", "ok"]]);
    expect(prefixComplete.truncated).toBe(false);

    // Complete file without trailing newline still keeps its final record.
    const completeNoNl = parseCsv('id,note\n1,"ok"\n2,"line1\nline2"', "S");
    expect(completeNoNl.rows).toEqual([["id", "note"], ["1", "ok"], ["2", "line1\nline2"]]);
    expect(completeNoNl.truncated).toBe(false);

    // End-to-end viewer check across the 8 MiB prefix boundary.
    const docAny = document as unknown as { createDocumentFragment?: () => FakeElement };
    const origFrag = docAny.createDocumentFragment;
    docAny.createDocumentFragment = () => new FakeElement("#fragment", document as unknown as FakeDocument);
    const enc = new TextEncoder();
    const headBytes = enc.encode('id,note\n1,"complete"\n2,"');
    const lineBytes = enc.encode("multiline quoted content\n");
    const totalFakeSize = 9 * 1024 * 1024;
    setChatFileSource({
      async stat() { return { size: totalFakeSize, mime: "text/csv", version: "vq1" }; },
      async readRange(_file, offset, length) {
        const len = Math.min(length, Math.max(0, totalFakeSize - offset));
        const out = new Uint8Array(len);
        let pos = 0;
        if (offset < headBytes.length) {
          const take = Math.min(len, headBytes.length - offset);
          out.set(headBytes.subarray(offset, offset + take), 0);
          pos += take;
        }
        while (pos < len) {
          const absPos = offset + pos - headBytes.length;
          const lineOff = absPos % lineBytes.length;
          const take = Math.min(len - pos, lineBytes.length - lineOff);
          out.set(lineBytes.subarray(lineOff, lineOff + take), pos);
          pos += take;
        }
        return { bytes: out, size: totalFakeSize, eof: offset + len >= totalFakeSize, version: "vq1" };
      },
    });
    const viewer = openViewer(chatFileFromPath("quoted-span.csv", { paneId: "p1", hostId: "h1", mime: "text/csv", size: totalFakeSize }));
    try {
      for (let i = 0; i < 60; i++) {
        const status = viewer.element.querySelector(".cf-sheet-status")?.textContent ?? "";
        if (status.toLowerCase().includes("showing first") && !status.toLowerCase().includes("loading")) break;
        await Bun.sleep(15);
      }
      const status = viewer.element.querySelector(".cf-sheet-status")?.textContent ?? "";
      expect(status).toContain("1 row");
      expect(status).not.toContain("2 rows");
    } finally {
      docAny.createDocumentFragment = origFrag;
      viewer.dispose();
      setChatFileSource(null);
    }
  });

  test("page assets larger than the HTML limit still load within the remaining page budget", async () => {
    const savedWindow = globalThis.window;
    const doc = document as unknown as FakeDocument;
    (globalThis as any).window = doc.defaultView;
    const html = new TextEncoder().encode('<img src="photo.png"><img src="oversized.png">');
    const photoSize = 3 * 1024 * 1024;
    const ranged = new Set<string>();
    setChatFileSource({
      async stat(file) {
        const size = file.path.endsWith(".html") ? html.length
          : file.path.endsWith("/photo.png") ? photoSize : 5 * 1024 * 1024;
        return { size, mime: file.mime, version: "v1" };
      },
      async readRange(file, offset, length) {
        ranged.add(file.path);
        const size = file.path.endsWith(".html") ? html.length : photoSize;
        const bytes = size === html.length ? html : new Uint8Array(Math.min(length, size - offset));
        return { bytes, size, version: "v1", eof: offset + bytes.length === size };
      },
    });
    const viewer = openViewer(chatFileFromPath("/report/index.html"));
    try {
      await new Promise(resolve => setTimeout(resolve, 0));
      expect([...ranged]).toEqual(["/report/index.html", "/report/photo.png"]);
      expect(viewer.element.querySelector(".ipv-frame")).toBeTruthy();
    } finally {
      viewer.dispose();
      setChatFileSource(null);
      (globalThis as any).window = savedWindow;
    }
  });

  test("viewer errors show the real failure reason and recover via Try again (Finding 12)", async () => {
    let attempt = 0;
    setChatFileSource({
      async stat() {
        attempt++;
        if (attempt === 1) throw new Error("Permission denied on host");
        return { size: 5, mime: "text/plain", version: "v1" };
      },
      async readRange() {
        return { bytes: new TextEncoder().encode("hello"), size: 5, eof: true, version: "v1" };
      },
    });
    try {
      const file = chatFileFromPath("notes.txt", { paneId: "p1", hostId: "h1" });
      const viewer = openViewer(file);
      await new Promise(r => setTimeout(r, 20));
      const msg = viewer.element.querySelector(".cf-state-msg")?.textContent ?? "";
      expect(msg).toContain("Permission denied on host");
      const retryBtn = Array.from(viewer.element.querySelectorAll("button")).find(b => b.textContent === "Try again") as HTMLButtonElement | undefined;
      expect(retryBtn).toBeTruthy();
      retryBtn!.onclick?.(new Event("click") as MouseEvent);
      await new Promise(r => setTimeout(r, 30));
      expect(viewer.element.querySelector(".cfp-source")?.textContent).toContain("hello");
      viewer.dispose();
    } finally {
      setChatFileSource(null);
    }
  });

  test("a file that is not there offers another try, and nothing to save", async () => {
    let there = false;
    const missing = async () => { if (!there) throw new Error("File not found on the remote host."); };
    setChatFileSource({
      async stat() { await missing(); return { size: 5, mime: "text/plain", version: "v1" }; },
      async readRange() { return { bytes: new TextEncoder().encode("hello"), size: 5, eof: true, version: "v1" }; },
    });
    try {
      for (const path of ["notes.txt", "report.pdf", "sales.csv", "photo.png", "tone.mp3", "bundle.zip"]) {
        const viewer = openViewer(chatFileFromPath(path, { paneId: "p1", hostId: "h1" }));
        await new Promise(r => setTimeout(r, 20));
        const buttons = Array.from(viewer.element.querySelectorAll("button")).map(b => b.textContent);
        expect([path, viewer.element.querySelector(".cf-state-msg")?.textContent, buttons])
          .toEqual([path, "This file is not on the agent’s machine. It may have been moved or deleted.", ["Try again"]]);
        viewer.dispose();
      }
      const viewer = openViewer(chatFileFromPath("notes.txt", { paneId: "p1", hostId: "h1" }));
      await new Promise(r => setTimeout(r, 20));
      there = true;
      (Array.from(viewer.element.querySelectorAll("button"))[0] as HTMLButtonElement).onclick?.(new Event("click") as MouseEvent);
      await new Promise(r => setTimeout(r, 30));
      expect(viewer.element.querySelector(".cfp-source")?.textContent).toContain("hello");
      viewer.dispose();
    } finally {
      setChatFileSource(null);
    }
  });

  test("Office, ZIP, UTF-16 and unsupported legacy extensions work cleanly", async () => {
    const { decodeTextBytes } = await import("../src/chatFilePreview");
    // UTF-16LE BOM decoding
    const utf16le = new Uint8Array([0xff, 0xfe, 0x48, 0x00, 0x69, 0x00]);
    expect(decodeTextBytes(utf16le)).toBe("Hi");
    // UTF-16BE BOM decoding
    const utf16be = new Uint8Array([0xfe, 0xff, 0x00, 0x4f, 0x00, 0x4b]);
    expect(decodeTextBytes(utf16be)).toBe("OK");

    // XLSX dates (t="n" with date style) + formula fallback
    const xlsxZip = makeStoredZip({
      "xl/workbook.xml": '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Dates" sheetId="1" r:id="rId1"/></sheets></workbook>',
      "xl/_rels/workbook.xml.rels": '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
      "xl/styles.xml": '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts count="1"><numFmt numFmtId="164" formatCode="yyyy-mm-dd"/></numFmts><cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="164"/></cellXfs></styleSheet>',
      "xl/worksheets/sheet1.xml": '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" s="1" t="n"><v>46357</v></c><c r="B1"><f>SUM(C1:C2)</f><v/></c></row></sheetData></worksheet>',
    });
    const sheets = await parseXlsx(xlsxZip);
    expect(sheets[0]!.rows[0]).toEqual(["2026-12-01", "=SUM(C1:C2)"]);

    // DOCX embedded raster image
    const docxZip = makeStoredZip({
      "word/document.xml": '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:body><w:p><w:r><w:t>Chart:</w:t></w:r><w:r><w:drawing><a:blip r:embed="rIdImg1"/></w:drawing></w:r></w:p></w:body></w:document>',
      "word/_rels/document.xml.rels": '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdImg1" Target="media/chart.png"/></Relationships>',
      "word/media/chart.png": "PNGDATA!",
    });
    const parsedDoc = await parseDocx(docxZip);
    expect(parsedDoc.blocks.some(b => b.kind === "image" && b.mime === "image/png" && b.bytes.length === 8)).toBe(true);

    // Large ZIP listing truncates cleanly without failing
    const manyEntries: Record<string, string> = {};
    for (let i = 0; i < 1200; i++) manyEntries[`f${i}.txt`] = "x";
    const bigZip = makeStoredZip(manyEntries);
    const listed = openZip(bigZip, { maxEntries: 500, truncateEntries: true });
    expect(listed.entries.length).toBe(500);
    expect(listed.totalEntries).toBe(1200);
    expect(listed.truncated).toBe(true);

    // Unsupported legacy Office extensions (.doc, .xls, .ppt, .odt) are not linked (Finding 11)
    const p = document.createElement("p") as unknown as FakeElement;
    p.append(document.createTextNode("See old.doc, sheet.xls, deck.ppt, notes.odt, and report.docx") as unknown as FakeText);
    linkChatFiles(p as unknown as HTMLElement, () => {});
    const linked = p.all()
      .filter((n: any) => typeof n.className === "string" && n.className.includes("chat-file-link"))
      .map((a: any) => a.getAttribute("data-file-path"));
    expect(linked).toEqual(["report.docx"]);
  });

  test("media viewer uses seeking media URL without MediaSource and does not cache big videos in byteCache", async () => {
    const { getCachedFileBytes } = await import("../src/chatFileReader");
    const origMediaSource = (globalThis as any).MediaSource;
    let mediaSourceConstructed = 0;
    (globalThis as any).MediaSource = class {
      static isTypeSupported() { return true; }
      constructor() { mediaSourceConstructed++; }
    };

    const bigSize = 2 * 1024 * 1024;
    let rangeCalls = 0;
    setChatFileSource({
      async stat() { return { size: bigSize, mime: "video/webm", version: "v1" }; },
      async readRange() { rangeCalls++; return { bytes: new Uint8Array(0), size: bigSize, eof: true, version: "v1" }; },
      async readAll() {
        return { bytes: new Uint8Array(0), mime: "video/webm", size: bigSize, mediaUrl: "herdrup-media://localhost/tok-webm" };
      },
    });

    try {
      const file = chatFileFromPath("recording.webm", { paneId: "p1", hostId: "h1", mime: "video/webm", size: bigSize });
      const viewer = openViewer(file);
      await Bun.sleep(10);
      const video = (viewer.element as unknown as FakeElement).all().find((n: FakeElement) => n.tagName === "video");
      expect(video).toBeDefined();
      expect((video as any).src).toBe("herdrup-media://localhost/tok-webm");
      expect(mediaSourceConstructed).toBe(0);
      expect(rangeCalls).toBe(0);
      expect(getCachedFileBytes(file)).toBeNull();
      viewer.dispose();
    } finally {
      (globalThis as any).MediaSource = origMediaSource;
      setChatFileSource(null);
    }
  });

  describe("a file too large to show", () => {
    const MB = 1024 * 1024;
    const chunk = new Uint8Array(512 * 1024);
    const sourceOf = (size: number, ranges = true): ChatFileByteSource => ({
      async stat() {
        if (!ranges) throw new Error("fs_read_range_unsupported");
        return { size, mime: "", version: "v1" };
      },
      async readRange(_file, offset, length) {
        if (!ranges) throw new Error("fs_read_range_unsupported");
        const bytes = chunk.subarray(0, Math.min(length, size - offset));
        return { bytes, size, eof: offset + bytes.length >= size, version: "v1" };
      },
      ...(ranges ? {} : { async readAll(file: ChatFile): Promise<never> { throw new Error(`${file.path} exceeds the 25.0 MB preview limit.`); } }),
    });
    const open = async (path: string, source: ChatFileByteSource) => {
      setChatFileSource(source);
      const viewer = openViewer(chatFileFromPath(path, { paneId: "p1", hostId: "h1" }));
      const root = viewer.element as unknown as FakeElement;
      for (let i = 0; i < 100 && !root.all().some(n => n.className === "cf-state-msg" && !n.textContent.startsWith("Loading") && !n.textContent.startsWith("Opening")); i++) await Bun.sleep(5);
      const buttons = () => root.all().filter(n => n.tagName === "button").map(n => n.textContent);
      return { viewer, root, buttons, message: () => root.all().find(n => n.className === "cf-state-msg")?.textContent ?? "" };
    };

    for (const [path, size, limit] of [
      ["big.pdf", 51 * MB, "50.0 MB"],
      ["big.docx", 26 * MB, "25.0 MB"],
      ["big.pptx", 26 * MB, "25.0 MB"],
      ["big.png", 11 * MB, "10.0 MB"],
      ["big.md", 3 * MB, "2.0 MB"],
    ] as const) {
      test(`${path} is still saved whole`, async () => {
        const { viewer, root, buttons, message } = await open(path, sourceOf(size));
        const { createObjectURL, revokeObjectURL } = URL;
        const saved: Blob[] = [];
        URL.createObjectURL = ((blob: Blob) => { saved.push(blob); return "blob:saved"; }) as typeof URL.createObjectURL;
        URL.revokeObjectURL = () => {};
        try {
          expect(message()).toBe(`This file (${size / MB}.0 MB) is too large to show here. The limit is ${limit}. You can still save it.`);
          expect(buttons()).toEqual(["Save", "Share"]);
          (root.all().find(n => n.textContent === "Save" && n.tagName === "button") as unknown as { onclick(): void }).onclick();
          for (let i = 0; i < 200 && !saved.length; i++) await Bun.sleep(5);
          expect(saved.map(b => b.size)).toEqual([size]);
          // What was read to be saved must not open past the limit for showing.
          const again = openViewer(chatFileFromPath(path, { paneId: "p1", hostId: "h1" }));
          await Bun.sleep(20);
          expect(textOf(again.element)).toContain("too large to show here");
          again.dispose();
        } finally {
          URL.createObjectURL = createObjectURL;
          URL.revokeObjectURL = revokeObjectURL;
          viewer.dispose();
          setChatFileSource(null);
        }
      });
    }

    test("nothing promises or offers saving where it cannot work", async () => {
      const g = globalThis as { herdrupInlineVideoUnsafe?: boolean };
      const prev = g.herdrupInlineVideoUnsafe;
      try {
        for (const [path, source, unsafeVideo] of [
          ["huge.pdf", sourceOf(101 * MB), false],
          ["huge.png", sourceOf(101 * MB), false],
          ["huge.mp4", sourceOf(101 * MB), false],
          ["huge.mp4", sourceOf(101 * MB), true],
          ["big.docx", sourceOf(26 * MB, false), false],
        ] as const) {
          g.herdrupInlineVideoUnsafe = unsafeVideo;
          const { viewer, buttons, message } = await open(path, source);
          expect(message()).toBe(path === "big.docx"
            ? "big.docx exceeds the 25.0 MB preview limit. It can’t be saved from here either."
            : "This file (101.0 MB) is too large to show or save here. The limit for saving is 100.0 MB.");
          expect(message()).not.toContain("You can still save");
          expect(buttons()).toEqual([]);
          viewer.dispose();
        }
      } finally {
        g.herdrupInlineVideoUnsafe = prev;
        setChatFileSource(null);
      }
    });
  });

  const pressIn = (root: FakeElement, label: string) =>
    (root.all().find(n => n.tagName === "button" && n.textContent === label) as unknown as { onclick(): void }).onclick();

  test("Try again opens the file while a Save still runs: no progress line stays under it", async () => {
    const zip = makeStoredZip({ "notes.txt": "invented" });
    const slow = Promise.withResolvers<void>();
    let stats = 0, reads = 0;
    setChatFileSource({
      async stat() {
        if (++stats === 1) throw new Error("offline");
        return { size: zip.length, mime: "application/zip", version: "v1" };
      },
      async readRange() {
        if (++reads === 1) await slow.promise;
        return { bytes: zip, size: zip.length, eof: true, version: "v1" };
      },
    });
    const { createObjectURL, revokeObjectURL } = URL;
    const saved: Blob[] = [];
    URL.createObjectURL = ((blob: Blob) => { saved.push(blob); return "blob:saved"; }) as typeof URL.createObjectURL;
    URL.revokeObjectURL = () => {};
    const viewer = openViewer(chatFileFromPath("bundle.zip", { paneId: "p1", hostId: "h1" }));
    const root = viewer.element as unknown as FakeElement;
    try {
      await Bun.sleep(20);
      pressIn(root, "Save");
      await Bun.sleep(5);
      pressIn(root, "Try again");
      await Bun.sleep(30);
      expect(textOf(viewer.element)).toContain("notes.txt");
      slow.resolve();
      await Bun.sleep(30);
      expect(saved.map(b => b.size)).toEqual([zip.length]);
      expect(textOf(viewer.element)).not.toContain("Getting the file");
    } finally {
      URL.createObjectURL = createObjectURL;
      URL.revokeObjectURL = revokeObjectURL;
      viewer.dispose();
      setChatFileSource(null);
    }
  });

  test("a video that is not there yet can be tried again where videos cannot play", async () => {
    const g = globalThis as { herdrupInlineVideoUnsafe?: boolean };
    const prev = g.herdrupInlineVideoUnsafe;
    let there = false;
    setChatFileSource({
      async stat() {
        if (!there) throw new Error("File not found on the remote host.");
        return { size: 72_000, mime: "video/mp4", version: "v1" };
      },
      async readRange() { throw new Error("not needed"); },
    });
    g.herdrupInlineVideoUnsafe = true;
    const viewer = openViewer(chatFileFromPath("clip.mp4", { paneId: "p1", hostId: "h1" }));
    const root = viewer.element as unknown as FakeElement;
    const buttons = () => root.all().filter(n => n.tagName === "button").map(n => n.textContent);
    try {
      await Bun.sleep(10);
      expect(buttons()).toEqual(["Try again"]);
      there = true;
      pressIn(root, "Try again");
      await Bun.sleep(10);
      expect(buttons()).toEqual(["Save", "Share"]);
    } finally {
      g.herdrupInlineVideoUnsafe = prev;
      viewer.dispose();
      setChatFileSource(null);
    }
  });

  test("video viewer shows plain save fallback instead of mounting <video> when inline video is unsafe", async () => {
    const g = globalThis as { herdrupInlineVideoUnsafe?: boolean };
    const prev = g.herdrupInlineVideoUnsafe;
    let readAllCalls = 0;
    setChatFileSource({
      async stat() { return { size: 72_000, mime: "video/mp4", version: "v1" }; },
      async readRange() { return { bytes: new Uint8Array(0), size: 72_000, eof: true, version: "v1" }; },
      async readAll() {
        readAllCalls++;
        return { bytes: new Uint8Array(0), mime: "video/mp4", size: 72_000, mediaUrl: "http://127.0.0.1:9999/secret/tok" };
      },
    });
    g.herdrupInlineVideoUnsafe = true;
    try {
      const videoFile = chatFileFromPath("clip.mp4", { paneId: "p1", hostId: "h1", mime: "video/mp4", size: 72_000 });
      const viewer = openViewer(videoFile);
      await Bun.sleep(10);
      const root = viewer.element as unknown as FakeElement;
      expect(root.all().find((n: FakeElement) => n.tagName === "video")).toBeUndefined();
      expect(readAllCalls).toBe(0);
      const texts = root.all().map((n: FakeElement) => n.textContent).join(" ");
      expect(texts).toContain("This video cannot be played in this window. You can still save it.");
      const saveBtn = root.all().find((n: FakeElement) => n.tagName === "button" && n.textContent === "Save");
      expect(saveBtn).toBeDefined();
      expect(typeof (saveBtn as unknown as { onclick?: unknown }).onclick).toBe("function");
      viewer.dispose();

      // Audio files remain playable when only inline video is guarded.
      const audioFile = chatFileFromPath("tone.mp3", { paneId: "p1", hostId: "h1", mime: "audio/mpeg", size: 80_000 });
      const audioViewer = openViewer(audioFile);
      await Bun.sleep(10);
      const audio = (audioViewer.element as unknown as FakeElement).all().find((n: FakeElement) => n.tagName === "audio");
      expect(audio).toBeDefined();
      audioViewer.dispose();
    } finally {
      if (prev === undefined) delete g.herdrupInlineVideoUnsafe;
      else g.herdrupInlineVideoUnsafe = prev;
      setChatFileSource(null);
    }
  });

  test("large CSV renders first rows before full download completes and shows visible progress", async () => {
    const docAny = document as unknown as { createDocumentFragment?: () => FakeElement };
    const origFrag = docAny.createDocumentFragment;
    docAny.createDocumentFragment = () => new FakeElement("#fragment", document as unknown as FakeDocument);
    const enc = new TextEncoder();
    const header = "id,name,amount\n";
    const row = "1001,widget_alpha,42.50\n";
    const body = header + row.repeat(20_000); // ~480 KiB (> 256 KiB preview threshold)
    const fullBytes = enc.encode(body);

    let releaseSecondRead!: () => void;
    const secondReadGate = new Promise<void>(resolve => { releaseSecondRead = resolve; });
    const reads: Array<[number, number]> = [];
    let readCallCount = 0;

    setChatFileSource({
      async stat() { return { size: fullBytes.length, mime: "text/csv", version: "v1" }; },
      async readRange(_file, offset, length) {
        readCallCount++;
        reads.push([offset, length]);
        if (readCallCount > 1) await secondReadGate;
        const slice = fullBytes.subarray(offset, Math.min(fullBytes.length, offset + length));
        return { bytes: slice, size: fullBytes.length, eof: offset + slice.length >= fullBytes.length, version: "v1" };
      },
    });

    try {
      const file = chatFileFromPath("big.csv", { paneId: "p1", hostId: "h1", mime: "text/csv", size: fullBytes.length });
      const viewer = openViewer(file);
      await Bun.sleep(25);

      // First rows MUST already be rendered as a real table BEFORE the second chunk resolves!
      const allNodes = (viewer.element as unknown as FakeElement).all();
      const table = allNodes.find(n => n.tagName === "table");
      expect(table).toBeDefined();
      const statusText = allNodes.find(n => n.className.includes("cf-sheet-status"))?.textContent ?? "";
      expect(statusText.toLowerCase()).toContain("loading");
      expect(reads.length).toBeGreaterThanOrEqual(1);
      expect(reads[0]![0]).toBe(0);
      expect(reads[0]![1]).toBeLessThan(fullBytes.length);

      // Now let the rest finish; full row count replaces the loading status.
      releaseSecondRead();
      await Bun.sleep(40);
      const finalStatus = (viewer.element as unknown as FakeElement).all().find(n => n.className.includes("cf-sheet-status"))?.textContent ?? "";
      expect(finalStatus).toContain("20,000");
      expect(finalStatus.toLowerCase()).not.toContain("loading");

      viewer.dispose();
    } finally {
      releaseSecondRead?.();
      docAny.createDocumentFragment = origFrag;
      setChatFileSource(null);
    }
  });

  test("opens a CSV over 25 MB by reading only a bounded range prefix and cutting at the last full line", async () => {
    const docAny = document as unknown as { createDocumentFragment?: () => FakeElement };
    const origFrag = docAny.createDocumentFragment;
    docAny.createDocumentFragment = () => new FakeElement("#fragment", document as unknown as FakeDocument);

    const enc = new TextEncoder();
    const header = "id,region,value\n";
    const row = "ROW-0001,eu-central,123.45\n";
    const totalFakeSize = 32 * 1024 * 1024; // 32 MiB (> 25 MiB limit)
    let bytesRequested = 0;

    setChatFileSource({
      async stat() { return { size: totalFakeSize, mime: "text/csv", version: "v32m" }; },
      async readRange(_file, offset, length) {
        bytesRequested += length;
        // Synthesize valid CSV bytes starting at offset.
        const out = new Uint8Array(Math.min(length, Math.max(0, totalFakeSize - offset)));
        let pos = 0;
        if (offset === 0) {
          const hb = enc.encode(header);
          out.set(hb.subarray(0, Math.min(hb.length, out.length)), 0);
          pos = Math.min(hb.length, out.length);
        }
        const rb = enc.encode(row);
        while (pos < out.length) {
          const rem = out.length - pos;
          out.set(rb.subarray(0, Math.min(rb.length, rem)), pos);
          pos += Math.min(rb.length, rem);
        }
        return { bytes: out, size: totalFakeSize, eof: offset + out.length >= totalFakeSize, version: "v32m" };
      },
      async readAll() {
        throw new Error("This file (32.0 MB) is larger than the 25.0 MB viewer limit.");
      },
    });

    try {
      const file = chatFileFromPath("huge.csv", { paneId: "p1", hostId: "h1", mime: "text/csv", size: totalFakeSize });
      const viewer = openViewer(file);
      await Bun.sleep(60);

      const allNodes = (viewer.element as unknown as FakeElement).all();
      const table = allNodes.find(n => n.tagName === "table");
      expect(table).toBeDefined();
      const statusText = allNodes.find(n => n.className.includes("cf-sheet-status"))?.textContent ?? "";
      expect(statusText.toLowerCase()).toContain("showing first");
      // Must NOT have tried to read all 32 MiB.
      expect(bytesRequested).toBeLessThan(16 * 1024 * 1024);
      viewer.dispose();
    } finally {
      docAny.createDocumentFragment = origFrag;
      setChatFileSource(null);
    }
  });

  test("a sheet after several very large ones still shows its rows, also after going back and forth", async () => {
    const names = ["One", "Two", "Three", "Four", "Five", "Six"];
    const filler = `<!--${"x".repeat(17 * 1024 * 1024)}-->`;
    const parts: Record<string, string> = {
      "xl/workbook.xml": `<workbook xmlns:r="r"><sheets>${names.map((n, i) => `<sheet name="${n}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("")}</sheets></workbook>`,
      "xl/_rels/workbook.xml.rels": `<Relationships>${names.map((_, i) => `<Relationship Id="rId${i + 1}" Target="worksheets/sheet${i + 1}.xml"/>`).join("")}</Relationships>`,
    };
    names.forEach((_, i) => {
      parts[`xl/worksheets/sheet${i + 1}.xml`] = `<worksheet><sheetData><row r="1"><c r="A1"><v>${i + 1}</v></c></row></sheetData>${i < 3 ? filler : ""}</worksheet>`;
    });
    const workbook = await openXlsxWorkbook(makeStoredZip(parts));
    for (const index of [0, 1, 2, 3, 4, 5, 0, 5]) {
      expect((await workbook.loadSheet(index)).rows).toEqual([[String(index + 1)]]);
    }
  });

  test("XLSX streams oversized sheets up to a bound, handles truncated sharedStrings safely, and shows plain errors for broken later sheets", async () => {
    // 1. Sheet exceeding maxSheetBytes stops at last full row instead of throwing technical entry error.
    const rowXml = `<row r="2"><c r="A2" t="s"><v>0</v></c><c r="B2"><v>42</v></c></row>`;
    const bigSheetXml = `<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1"><v>1</v></c></row>${rowXml.repeat(40)}</sheetData></worksheet>`;
    const xlsxBytes = makeStoredZip({
      "xl/workbook.xml": `<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Big" sheetId="1" r:id="rId1"/><sheet name="Broken" sheetId="2" r:id="rId2"/></sheets></workbook>`,
      "xl/_rels/workbook.xml.rels": `<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="worksheets/sheet2.xml"/></Relationships>`,
      "xl/sharedStrings.xml": `<sst><si><t>Alpha</t></si><si><t>Beta</t></si></sst>`,
      "xl/worksheets/sheet1.xml": bigSheetXml,
      // Sheet 2 has unsupported compression method or invalid XML; here we test bounded read first.
      "xl/worksheets/sheet2.xml": `<worksheet><sheetData><row r="1"><c r="A1"><v>ok</v></c></row></sheetData></worksheet>`,
    });

    const wb = await openXlsxWorkbook(xlsxBytes, { maxEntryBytes: 512 });
    const s1 = await wb.loadSheet(0);
    expect(s1.rows.length).toBeGreaterThanOrEqual(2);
    expect(s1.rows.length).toBeLessThan(41);
    expect(s1.truncated).toBe(true);
    expect(s1.rows[0]![0]).toBe("Alpha");

    // 2. Truncated sharedStrings must NOT turn missing string indices into empty/wrong values.
    const ssBig = `<sst>${"<si><t>Item</t></si>".repeat(50)}</sst>`;
    const xlsxTruncSs = makeStoredZip({
      "xl/workbook.xml": `<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>`,
      "xl/_rels/workbook.xml.rels": `<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>`,
      "xl/sharedStrings.xml": ssBig,
      "xl/worksheets/sheet1.xml": `<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c></row><row r="2"><c r="A2" t="s"><v>45</v></c></row></sheetData></worksheet>`,
    });
    const wbSs = await openXlsxWorkbook(xlsxTruncSs, { maxEntryBytes: 200 });
    const sSs = await wbSs.loadSheet(0);
    expect(sSs.truncated).toBe(true);
    // Row 2 references shared string #45 which was beyond the truncated prefix: must NOT be emitted as "".
    expect(sSs.rows.length).toBe(1);
    expect(sSs.rows[0]).toEqual(["Item"]);

    // 3. Viewer error never exposes technical text like Archive entry "..." to the user.
    setChatFileSource({
      async stat() { throw new Error('Archive entry "xl/worksheets/sheet1.xml" exceeds the unpacked size limit.'); },
      async readRange() { throw new Error('Archive entry "xl/worksheets/sheet1.xml" exceeds the unpacked size limit.'); },
    });
    try {
      const brokenFile = chatFileFromPath("broken.xlsx", { paneId: "p1", hostId: "h1", mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
      const viewer = openViewer(brokenFile);
      await Bun.sleep(30);
      const text = (viewer.element as unknown as FakeElement).text();
      expect(text).toContain("This table could not be opened");
      expect(text).not.toContain("xl/worksheets/sheet1.xml");
      expect(text).not.toContain("Archive entry");
      viewer.dispose();
    } finally {
      setChatFileSource(null);
    }

    // 4. Finding 6: clicking a later sheet that fails to load does NOT stay on "Opening sheet…" forever.
    const docAny = document as unknown as { createDocumentFragment?: () => FakeElement };
    const origFrag = docAny.createDocumentFragment;
    docAny.createDocumentFragment = () => new FakeElement("#fragment", document as unknown as FakeDocument);
    // Build a 2-sheet XLSX where sheet2 has a corrupted compression method (99) so loadSheet(1) rejects.
    const twoSheet = makeStoredZip({
      "xl/workbook.xml": `<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="First" sheetId="1" r:id="rId1"/><sheet name="Second" sheetId="2" r:id="rId2"/></sheets></workbook>`,
      "xl/_rels/workbook.xml.rels": `<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="worksheets/sheet2.xml"/></Relationships>`,
      "xl/worksheets/sheet1.xml": `<worksheet><sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData></worksheet>`,
      "xl/worksheets/sheet2.xml": `<worksheet><sheetData><row r="1"><c r="A1"><v>2</v></c></row></sheetData></worksheet>`,
    });
    // Patch sheet2's compression method in the central directory from 0 to 99 (unsupported).
    const cdSig = [0x50, 0x4b, 0x01, 0x02];
    const nameBytes = new TextEncoder().encode("xl/worksheets/sheet2.xml");
    for (let i = 0; i < twoSheet.length - 46 - nameBytes.length; i++) {
      if (twoSheet[i] === cdSig[0] && twoSheet[i + 1] === cdSig[1] && twoSheet[i + 2] === cdSig[2] && twoSheet[i + 3] === cdSig[3]) {
        const match = nameBytes.every((b, k) => twoSheet[i + 46 + k] === b);
        if (match) {
          twoSheet[i + 10] = 99;
          twoSheet[i + 11] = 0;
          break;
        }
      }
    }
    setChatFileSource({
      async stat() { return { size: twoSheet.length, mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", version: "v2s" }; },
      async readRange(_f, off, len) {
        const s = twoSheet.subarray(off, Math.min(twoSheet.length, off + len));
        return { bytes: s, size: twoSheet.length, eof: off + s.length >= twoSheet.length, version: "v2s" };
      },
    });
    try {
      const f2 = chatFileFromPath("two.xlsx", { paneId: "p1", hostId: "h1", mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", size: twoSheet.length });
      const v2 = openViewer(f2);
      await Bun.sleep(40);
      const tabs = (v2.element as unknown as FakeElement).all().filter(n => n.className === "cf-sheet-tab");
      expect(tabs.length).toBe(2);
      tabs[1]!.click();
      await Bun.sleep(40);
      const bodyText = (v2.element as unknown as FakeElement).text();
      expect(bodyText).not.toContain("Opening sheet");
      expect(bodyText).toContain("could not be opened");
      v2.dispose();
    } finally {
      docAny.createDocumentFragment = origFrag;
      setChatFileSource(null);
    }
  });

  test("Finding 10: percent-encoded secret filenames like secrets%2Ejson are refused everywhere (policy, cards, save, share, memory)", async () => {
    const { isSecretFilePath } = await import("../src/chatFilePolicy");
    const { saveChatFile, shareChatFile } = await import("../src/chatFileReader");
    const { ChatToolsMemory } = await import("../src/chatToolsMemory");

    expect(isSecretFilePath("/work/secrets%2Ejson")).toBe(true);
    expect(isSecretFilePath("/work/secrets%2Ejson?raw=1#top")).toBe(true);
    expect(isSecretFilePath("/work/normal.json")).toBe(false);

    const encodedSecret = chatFileFromPath("/work/secrets%2Ejson", { paneId: "p1", hostId: "h1" });
    expect(renderChatFileCards([encodedSecret], () => {})).toBeNull();
    await expect(saveChatFile(encodedSecret, new Uint8Array([1]))).rejects.toThrow("Secret files cannot be saved.");
    await expect(shareChatFile(encodedSecret, new Uint8Array([1]))).rejects.toThrow("Secret files cannot be shared.");

    const mem = new ChatToolsMemory(8, { storage: null });
    mem.rememberOpen("m1\0\0p1", "preview", {
      previewPath: "/work/secrets%2Ejson",
      openTabs: [{ kind: "file", file: encodedSecret }, { kind: "preview", path: "/work/secrets%2Ejson" }],
    });
    expect(mem.get("m1\0\0p1")?.previewPath).toBeUndefined();
    expect(mem.get("m1\0\0p1")?.openTabs).toEqual([]);
  });
});

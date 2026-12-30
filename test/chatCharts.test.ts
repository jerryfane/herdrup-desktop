import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, test } from "bun:test";
import { Marked, type Token, type Tokens } from "marked";
import { chatDirectiveExtension, withChartCollector, type DirectiveToken } from "../src/chatDirectives";
import { chatMathExtension } from "../src/chatMath";
import { chatReplyImageExtension } from "../src/chatReplyImage";
import {
  isDateOrMonthLabel,
  parseChartDate,
  parseChartDirective,
  parseChartNumber,
} from "../src/chatChartParse";
import { layoutChart } from "../src/chatChartLayout";
import { hydrateVisualDirectives, parseStatItem, parseStepPrefix } from "../src/chatVisualBlocks";
import corpus from "./fixtures/chat-visuals-cases.json";

const marked = new Marked(chatMathExtension, chatReplyImageExtension, chatDirectiveExtension);

/** The first `:::chart` directive in document order. */
function findFirstChartDirective(tokens: Token[]): DirectiveToken | null {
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

describe("chat chart conformance corpus", () => {
  for (const item of corpus.cases) {
    test(item.name, () => {
      const tokens = marked.lexer(item.markdown);
      const directive = findFirstChartDirective(tokens);
      expect(directive).not.toBeNull();
      const parsed = parseChartDirective(directive!);
      if (item.expect.kind === "table") {
        expect(parsed.kind).toBe("table");
      } else {
        expect(parsed.kind).toBe("chart");
        if (parsed.kind !== "chart") return;
        expect({
          kind: "chart",
          type: parsed.chart.type,
          title: parsed.chart.title,
          unit: parsed.chart.unit,
          highlight: parsed.chart.highlight,
          note: parsed.chart.note,
          labels: parsed.chart.labels,
          series: parsed.chart.series,
        }).toEqual(item.expect);
      }
    });
  }

  test("more than 400 rows falls back to table", () => {
    const rows = Array.from({ length: 401 }, (_, i) => `| R${i + 1} | ${i + 1} |`).join("\n");
    const md = `:::chart Too many rows\ntype: line\n| Row | Value |\n|---|---:|\n${rows}\n:::`;
    const directive = findFirstChartDirective(marked.lexer(md));
    expect(directive).not.toBeNull();
    expect(parseChartDirective(directive!).kind).toBe("table");
  });

  test("exactly 400 rows succeeds", () => {
    const rows = Array.from({ length: 400 }, (_, i) => `| R${i + 1} | ${i + 1} |`).join("\n");
    const md = `:::chart Max rows\ntype: line\n| Row | Value |\n|---|---:|\n${rows}\n:::`;
    const directive = findFirstChartDirective(marked.lexer(md));
    expect(directive).not.toBeNull();
    expect(parseChartDirective(directive!).kind).toBe("chart");
  });

  test("number parsing edge cases", () => {
    expect(parseChartNumber("12,480")).toBe(12480);
    expect(parseChartNumber("12,5")).toBe(12.5);
    expect(parseChartNumber("1.234,5")).toBe(1234.5);
    expect(parseChartNumber("1,234.5")).toBe(1234.5);
    expect(parseChartNumber("1.234")).toBe(1.234);
    expect(parseChartNumber("1.234.567")).toBe(1234567);
    expect(parseChartNumber("1,234,567")).toBe(1234567);
    expect(parseChartNumber("−0")).toBe(0);
    expect(parseChartNumber("n/a")).toBeNull();
    expect(parseChartNumber("-")).toBeNull();
    expect(parseChartNumber("")).toBeNull();
    expect(parseChartNumber("12abc")).toBeUndefined();
  });
});

describe("chat chart layout invariants", () => {
  test("all valid corpus charts produce finite geometry at 300, 360, 700, 1000px", () => {
    for (const item of corpus.cases) {
      if (item.expect.kind !== "chart") continue;
      const directive = findFirstChartDirective(marked.lexer(item.markdown));
      const parsed = parseChartDirective(directive!);
      expect(parsed.kind).toBe("chart");
      if (parsed.kind !== "chart") continue;
      for (const width of [300, 360, 700, 1000]) {
        const layout = layoutChart(parsed.chart, width);
        expect(layout.width).toBe(width);
        expect(layout.height).toBeGreaterThan(0);
        expect(layout.primitives.length).toBeGreaterThan(0);
        expect(layout.hits.length).toBeGreaterThan(0);
        expect(layout.summary.length).toBeGreaterThan(10);
        for (const p of layout.primitives) {
          if (p.kind === "rect") {
            expect(Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.width) && Number.isFinite(p.height)).toBe(true);
            expect(p.width).toBeGreaterThanOrEqual(0);
            expect(p.height).toBeGreaterThanOrEqual(0);
          } else if (p.kind === "circle") {
            expect(Number.isFinite(p.cx) && Number.isFinite(p.cy) && Number.isFinite(p.r)).toBe(true);
          } else if (p.kind === "text") {
            expect(Number.isFinite(p.x) && Number.isFinite(p.y)).toBe(true);
          } else if (p.kind === "path") {
            expect(p.d).not.toContain("NaN");
            expect(p.d).not.toContain("Infinity");
          }
        }
      }
    }
  });

  test("60-row bars at 360px keeps rightmost X label inside viewport", () => {
    const rows = Array.from({ length: 60 }, (_, i) => `| Day ${i + 1} | ${i === 57 ? 99 : 20} |`).join("\n");
    const md = `:::chart Sixty rows\ntype: bars\n| Day | Value |\n|---|---:|\n${rows}\n:::`;
    const parsed = parseChartDirective(findFirstChartDirective(marked.lexer(md))!);
    expect(parsed.kind).toBe("chart");
    if (parsed.kind !== "chart") return;
    const layout = layoutChart(parsed.chart, 360);
    const xTexts = layout.primitives.filter((p) => p.kind === "text" && p.y === layout.height - 4);
    const day58 = xTexts.find((p) => p.kind === "text" && p.text === "Day 58");
    expect(day58).toBeDefined();
    if (day58 && day58.kind === "text") {
      expect(day58.anchor).toBe("end");
    }
  });

  test("bars with <=12 non-negative rows whose labels cannot fit in full draws as ranking at that width", () => {
    const md = [
      ":::chart Long labels",
      "type: bars",
      "| Category | Count |",
      "|---|---:|",
      "| Handmade ceramic espresso cup with saucer | 42 |",
      "| Scented soy wax candle gift bundle | 67 |",
      "| Seasonal limited edition studio box | 91 |",
      "| Recycled kraft wrapping paper roll | 24 |",
      ":::",
    ].join("\n");
    const parsed = parseChartDirective(findFirstChartDirective(marked.lexer(md))!);
    expect(parsed.kind).toBe("chart");
    if (parsed.kind !== "chart") return;
    expect(parsed.chart.type).toBe("bars");
    const layout = layoutChart(parsed.chart, 360);
    // Ranking layout draws horizontal rect tracks (one per row) and includes every row's value and label.
    expect(layout.summary.startsWith("Ranking chart")).toBe(true);
    const texts = layout.primitives.filter((p) => p.kind === "text").map((p) => p.text);
    expect(texts).toContain("42");
    expect(texts).toContain("67");
    expect(texts).toContain("91");
    expect(texts).toContain("24");
    expect(texts.filter((t) => !/^\d+$/.test(t)).length).toBe(4);
  });

  test("all-zero bars, line, and stacked charts are flat (at most a third of normal height)", () => {
    const barMd = ":::chart Zero bars\ntype: bars\n| Day | Errors |\n|---|---:|\n| Mon | 0 |\n| Tue | 0 |\n| Wed | 0 |\n:::";
    const lineMd = ":::chart Zero line\ntype: line\n| Day | Errors |\n|---|---:|\n| Mon | 0 |\n| Tue | 0 |\n| Wed | 0 |\n:::";
    const stackMd = ":::chart Zero stack\ntype: stacked\n| Day | A | B |\n|---|---:|---:|\n| Mon | 0 | 0 |\n| Tue | 0 | 0 |\n:::";
    for (const md of [barMd, lineMd, stackMd]) {
      const parsed = parseChartDirective(findFirstChartDirective(marked.lexer(md))!);
      expect(parsed.kind).toBe("chart");
      if (parsed.kind !== "chart") continue;
      for (const w of [360, 700, 1000]) {
        const layout = layoutChart(parsed.chart, w);
        expect(layout.height).toBeLessThanOrEqual(70);
      }
    }
  });

  test("withChartCollector strips consumed options line and keeps prose before/after table", () => {
    const md = [
      ":::chart Weekly trend",
      "Intro prose.",
      "",
      "type: line; unit: visits",
      "| Week | Visits |",
      "|---|---:|",
      "| W1 | 100 |",
      "| W2 | 120 |",
      "",
      "Outro prose.",
      ":::",
    ].join("\n");
    const { result, charts } = withChartCollector(() => marked.parse(md, { async: false }) as string);
    expect(charts.length).toBe(1);
    expect(result).toContain("<p>Intro prose.</p>");
    expect(result).toContain("<p>Outro prose.</p>");
    expect(result).not.toContain("type: line; unit: visits");
    expect(result).toContain('class="chat-chart-slot"');
  });
});

describe("stats and steps parsers", () => {
  test("parses single stat and before->after delta stat", () => {
    expect(parseStatItem("€12,480 · Sales in December")).toEqual({ kind: "single", value: "€12,480", label: "Sales in December" });
    expect(parseStatItem("4.2s → 1.1s · Home load")).toEqual({ kind: "delta", before: "4.2s", after: "1.1s", label: "Home load" });
    expect(parseStatItem("10 -> 20 · Orders")).toEqual({ kind: "delta", before: "10", after: "20", label: "Orders" });
    expect(parseStatItem("plain item without separator")).toBeNull();
  });

  test("parses step prefixes", () => {
    expect(parseStepPrefix("✓ Done step")).toEqual({ status: "done", rest: "Done step" });
    expect(parseStepPrefix("✗ Failed step")).toEqual({ status: "failed", rest: "Failed step" });
    expect(parseStepPrefix("○ Pending step")).toEqual({ status: "pending", rest: "Pending step" });
    expect(parseStepPrefix("1. Numbered step")).toBeNull();
  });
});

describe("review findings regressions (#1425-#1432)", () => {
  test("#1425 hover readout is positioned out of flow so it never shifts the chart", () => {
    const css = readFileSync(resolve(import.meta.dir, "../src/interaction.css"), "utf8");
    const match = /\.chat-markdown\s+\.chat-chart-readout\s*\{([^}]+)\}/.exec(css);
    expect(match).not.toBeNull();
    const decls = match![1]!;
    expect(decls).toContain("position: absolute");
    expect(decls).toContain("pointer-events: none");
    expect(decls).not.toContain("margin-bottom:");
  });

  test("#1426 values and ticks with 3+ decimals keep source and step precision", () => {
    const barMd = [
      ":::chart Small costs",
      "type: bars",
      "| Item | Cost |",
      "|---|---:|",
      "| A | $0.003 |",
      "| B | $0.015 |",
      "| C | $0.001 |",
      ":::",
    ].join("\n");
    const parsedBar = parseChartDirective(findFirstChartDirective(marked.lexer(barMd))!);
    expect(parsedBar.kind).toBe("chart");
    if (parsedBar.kind !== "chart") return;
    const barLayout = layoutChart(parsedBar.chart, 560);
    const barTexts = barLayout.primitives.filter((p) => p.kind === "text").map((p) => p.text);
    expect(barTexts).toContain("$0.003");
    expect(barTexts).toContain("$0.015");
    expect(barTexts).toContain("$0.001");
    expect(barLayout.hits.map((h) => h.items[0]!.value)).toEqual(["$0.003", "$0.015", "$0.001"]);
    expect(barLayout.summary).toContain("$0.015");

    const lineMd = [
      ":::chart Tiny line",
      "type: line",
      "| Step | Val |",
      "|---|---:|",
      "| S1 | 0.001 |",
      "| S2 | 0.002 |",
      "| S3 | 0.004 |",
      ":::",
    ].join("\n");
    const parsedLine = parseChartDirective(findFirstChartDirective(marked.lexer(lineMd))!);
    expect(parsedLine.kind).toBe("chart");
    if (parsedLine.kind !== "chart") return;
    const lineLayout = layoutChart(parsedLine.chart, 560);
    const lineTexts = lineLayout.primitives.filter((p) => p.kind === "text").map((p) => p.text);
    expect(lineTexts).toContain("0.004");
    expect(lineTexts.some((t) => t === "0.002" || t === "0.001")).toBe(true);
    expect(lineLayout.hits.map((h) => h.items[0]!.value)).toEqual(["0.001", "0.002", "0.004"]);
  });

  test("#1427 prototype keys in type, date month, and directive layout do not throw or leak", () => {
    for (const badType of ["constructor", "__proto__", "toString", "valueOf"]) {
      const md = `:::chart Proto\ntype: ${badType}\n| X | Y |\n|---|---:|\n| A | 1 |\n:::`;
      const directive = findFirstChartDirective(marked.lexer(md));
      expect(directive).not.toBeNull();
      expect(parseChartDirective(directive!).kind).toBe("table");
    }
    expect(isDateOrMonthLabel("constructor")).toBe(false);
    expect(isDateOrMonthLabel("toString")).toBe(false);
    expect(parseChartDate("4 constructor 2027")).toBeUndefined();
    const dirHtml = marked.parse(":::constructor\nBody.\n:::", { async: false }) as string;
    expect(dirHtml).toContain('class="chat-directive"');
    expect(dirHtml).not.toContain("function Object");
  });

  test("#1428 timeline row without a start date falls back to table instead of disappearing", () => {
    const md = [
      ":::chart Launch plan",
      "type: timeline",
      "| Task | Start | End |",
      "|---|---|---|",
      "| Design | 2027-01-04 | 2027-01-16 |",
      "| Launch | - | 2027-02-01 |",
      ":::",
    ].join("\n");
    const directive = findFirstChartDirective(marked.lexer(md));
    expect(directive).not.toBeNull();
    expect(parseChartDirective(directive!).kind).toBe("table");
  });

  test("#1429 stacked chart with negative values falls back to table instead of dropping negatives", () => {
    const md = [
      ":::chart Net sales",
      "type: stacked",
      "| Quarter | Sales | Refunds |",
      "|---|---:|---:|",
      "| Q1 | 100 | -30 |",
      "| Q2 | 120 | -10 |",
      ":::",
    ].join("\n");
    const directive = findFirstChartDirective(marked.lexer(md));
    expect(directive).not.toBeNull();
    expect(parseChartDirective(directive!).kind).toBe("table");
  });

  test("#1430 huge scatter values and wide timeline spans terminate with bounded ticks", () => {
    const scatterMd = [
      ":::chart Huge scatter",
      "type: scatter",
      "| Point | X | Y |",
      "|---|---:|---:|",
      "| Peak | 9007199254740992 | 10 |",
      ":::",
    ].join("\n");
    const parsedScatter = parseChartDirective(findFirstChartDirective(marked.lexer(scatterMd))!);
    expect(parsedScatter.kind).toBe("chart");
    if (parsedScatter.kind !== "chart") return;
    const scatterLayout = layoutChart(parsedScatter.chart, 560);
    expect(scatterLayout.hits.length).toBe(1);
    expect(scatterLayout.primitives.length).toBeLessThan(80);

    // Adjacent values near float precision limit (ULP = 2 at 2^53).
    const twoHugeLayout = layoutChart(
      {
        ...parsedScatter.chart,
        labels: ["A", "B"],
        series: [
          { name: "X", values: [9007199254740992, 9007199254740994] },
          { name: "Y", values: [1, 2] },
        ],
        rawCells: [["9007199254740992", "9007199254740994"], ["1", "2"]],
      },
      560,
    );
    expect(twoHugeLayout.primitives.length).toBeLessThan(100);

    // Wide timeline span (0001..9999) stays bounded instead of emitting 10,000 ticks.
    const wideTimelineMd = [
      ":::chart Millennia",
      "type: timeline",
      "| Era | Start | End |",
      "|---|---|---|",
      "| Ancient | 1000-01-01 | 2000-01-01 |",
      "| Far | 9000-01-01 | 9999-12-31 |",
      ":::",
    ].join("\n");
    const parsedTimeline = parseChartDirective(findFirstChartDirective(marked.lexer(wideTimelineMd))!);
    expect(parsedTimeline.kind).toBe("chart");
    if (parsedTimeline.kind !== "chart") return;
    const timelineLayout = layoutChart(parsedTimeline.chart, 560);
    expect(timelineLayout.primitives.length).toBeLessThan(120);
  });

  test("#1431 hydrateStats preserves inline links and code nodes in stat labels", () => {
    class MiniNode {
      nodeType: number;
      tagName: string;
      nodeValue: string | null = null;
      childNodes: MiniNode[] = [];
      parentNode: MiniNode | null = null;
      className = "";
      attrs = new Map<string, string>();
      style = { setProperty: (_k: string, _v: string) => {} };
      constructor(tagOrText: string, isText = false) {
        this.nodeType = isText ? 3 : 1;
        this.tagName = isText ? "#text" : tagOrText.toUpperCase();
        if (isText) this.nodeValue = tagOrText;
      }
      get textContent(): string {
        if (this.nodeType === 3) return this.nodeValue ?? "";
        return this.childNodes.map((c) => c.textContent).join("");
      }
      set textContent(v: string) {
        if (this.nodeType === 3) {
          this.nodeValue = v;
        } else {
          this.childNodes = v ? [new MiniNode(v, true)] : [];
        }
      }
      get firstChild(): MiniNode | null {
        return this.childNodes[0] ?? null;
      }
      append(...nodes: Array<MiniNode | string>) {
        for (const n of nodes) {
          const child = typeof n === "string" ? new MiniNode(n, true) : n;
          if (child.parentNode) {
            const idx = child.parentNode.childNodes.indexOf(child);
            if (idx >= 0) child.parentNode.childNodes.splice(idx, 1);
          }
          child.parentNode = this;
          this.childNodes.push(child);
        }
      }
      cloneNode(deep = false): MiniNode {
        const copy = new MiniNode(this.nodeType === 3 ? (this.nodeValue ?? "") : this.tagName.toLowerCase(), this.nodeType === 3);
        copy.className = this.className;
        for (const [k, v] of this.attrs) copy.attrs.set(k, v);
        if (deep) {
          for (const c of this.childNodes) copy.append(c.cloneNode(true));
        }
        return copy;
      }
      setAttribute(k: string, v: string) {
        this.attrs.set(k, v);
      }
      getAttribute(k: string) {
        return this.attrs.get(k) ?? null;
      }
      replaceWith(other: MiniNode) {
        if (!this.parentNode) return;
        const idx = this.parentNode.childNodes.indexOf(this);
        if (idx >= 0) {
          other.parentNode = this.parentNode;
          this.parentNode.childNodes.splice(idx, 1, other);
          this.parentNode = null;
        }
      }
      matchesSimple(sel: string): boolean {
        if (sel === 'section[data-directive="stats"]') return this.tagName === "SECTION" && this.attrs.get("data-directive") === "stats";
        if (sel === 'section[data-directive="steps"]') return this.tagName === "SECTION" && this.attrs.get("data-directive") === "steps";
        if (sel === 'section[data-directive="tree"]') return this.tagName === "SECTION" && this.attrs.get("data-directive") === "tree";
        if (sel === "a") return this.tagName === "A";
        if (sel === "code") return this.tagName === "CODE";
        if (sel === ".chat-stat-label") return this.className.split(/\s+/).includes("chat-stat-label");
        return this.tagName === sel.toUpperCase();
      }
      querySelectorAll(sel: string): MiniNode[] {
        if (sel.startsWith(":scope > ")) {
          const tag = sel.slice(":scope > ".length).toUpperCase();
          return this.childNodes.filter((c) => c.nodeType === 1 && c.tagName === tag);
        }
        const out: MiniNode[] = [];
        const walk = (n: MiniNode) => {
          for (const c of n.childNodes) {
            if (c.nodeType === 1) {
              if (c.matchesSimple(sel)) out.push(c);
              walk(c);
            }
          }
        };
        walk(this);
        return out;
      }
      querySelector(sel: string): MiniNode | null {
        return this.querySelectorAll(sel)[0] ?? null;
      }
    }

    const prevDoc = globalThis.document;
    const prevNode = globalThis.Node;
    (globalThis as unknown as { document: unknown }).document = {
      createElement: (tag: string) => new MiniNode(tag),
      createTextNode: (t: string) => new MiniNode(t, true),
    };
    (globalThis as unknown as { Node: unknown }).Node = { TEXT_NODE: 3, ELEMENT_NODE: 1 };
    try {
      const root = new MiniNode("div");
      const sec = new MiniNode("section");
      sec.setAttribute("data-directive", "stats");
      const ul = new MiniNode("ul");
      const li = new MiniNode("li");
      const link = new MiniNode("a");
      link.setAttribute("href", "https://a.b");
      link.textContent = "Docs";
      const code = new MiniNode("code");
      code.textContent = "c";
      li.append("12 · ", link, " ", code);
      ul.append(li);
      sec.append(ul);
      root.append(sec);

      hydrateVisualDirectives(root as unknown as HTMLElement);

      const labelEl = root.querySelector(".chat-stat-label");
      expect(labelEl).not.toBeNull();
      const keptLink = labelEl!.querySelector("a");
      expect(keptLink).not.toBeNull();
      expect(keptLink!.getAttribute("href")).toBe("https://a.b");
      expect(keptLink!.textContent).toBe("Docs");
      const keptCode = labelEl!.querySelector("code");
      expect(keptCode).not.toBeNull();
      expect(keptCode!.textContent).toBe("c");
    } finally {
      (globalThis as unknown as { document: unknown }).document = prevDoc;
      (globalThis as unknown as { Node: unknown }).Node = prevNode;
    }
  });

  test("#1432 text directly above the options line keeps inline Markdown formatting", () => {
    const md = [
      ":::chart Quarterly revenue",
      "See **bold** and [link](https://a.b)",
      "type: line; unit: euros",
      "| Month | Revenue |",
      "|---|---:|",
      "| Jan | 10 |",
      "| Feb | 15 |",
      ":::",
    ].join("\n");
    const { result, charts } = withChartCollector(() => marked.parse(md, { async: false }) as string);
    expect(charts.length).toBe(1);
    expect(result).toContain("<strong>bold</strong>");
    expect(result).toContain('<a href="https://a.b">link</a>');
    expect(result).not.toContain("**bold**");
    expect(result).not.toContain("type: line");
  });

  test("#1447 stats block keeps earlier items' labels intact when a later item has a link before separator", () => {
    class MiniNode {
      nodeType: number;
      tagName: string;
      nodeValue: string | null = null;
      childNodes: MiniNode[] = [];
      parentNode: MiniNode | null = null;
      className = "";
      attrs = new Map<string, string>();
      style = { setProperty: (_k: string, _v: string) => {} };
      constructor(tagOrText: string, isText = false) {
        this.nodeType = isText ? 3 : 1;
        this.tagName = isText ? "#text" : tagOrText.toUpperCase();
        if (isText) this.nodeValue = tagOrText;
      }
      get textContent(): string {
        if (this.nodeType === 3) return this.nodeValue ?? "";
        return this.childNodes.map((c) => c.textContent).join("");
      }
      set textContent(v: string) {
        if (this.nodeType === 3) this.nodeValue = v;
        else this.childNodes = v ? [new MiniNode(v, true)] : [];
      }
      get firstChild(): MiniNode | null {
        return this.childNodes[0] ?? null;
      }
      append(...nodes: Array<MiniNode | string>) {
        for (const n of nodes) {
          const child = typeof n === "string" ? new MiniNode(n, true) : n;
          if (child.parentNode) {
            const idx = child.parentNode.childNodes.indexOf(child);
            if (idx >= 0) child.parentNode.childNodes.splice(idx, 1);
          }
          child.parentNode = this;
          this.childNodes.push(child);
        }
      }
      cloneNode(deep = false): MiniNode {
        const copy = new MiniNode(this.nodeType === 3 ? (this.nodeValue ?? "") : this.tagName.toLowerCase(), this.nodeType === 3);
        copy.className = this.className;
        for (const [k, v] of this.attrs) copy.attrs.set(k, v);
        if (deep) for (const c of this.childNodes) copy.append(c.cloneNode(true));
        return copy;
      }
      setAttribute(k: string, v: string) { this.attrs.set(k, v); }
      getAttribute(k: string) { return this.attrs.get(k) ?? null; }
      replaceWith(other: MiniNode) {
        if (!this.parentNode) return;
        const idx = this.parentNode.childNodes.indexOf(this);
        if (idx >= 0) {
          other.parentNode = this.parentNode;
          this.parentNode.childNodes.splice(idx, 1, other);
          this.parentNode = null;
        }
      }
      matchesSimple(sel: string): boolean {
        if (sel === 'section[data-directive="stats"]') return this.tagName === "SECTION" && this.attrs.get("data-directive") === "stats";
        if (sel === 'section[data-directive="steps"]') return this.tagName === "SECTION" && this.attrs.get("data-directive") === "steps";
        if (sel === 'section[data-directive="tree"]') return this.tagName === "SECTION" && this.attrs.get("data-directive") === "tree";
        if (sel === ".chat-stats") return this.className.split(/\s+/).includes("chat-stats");
        return this.tagName === sel.toUpperCase();
      }
      querySelectorAll(sel: string): MiniNode[] {
        if (sel.startsWith(":scope > ")) {
          const tag = sel.slice(":scope > ".length).toUpperCase();
          return this.childNodes.filter((c) => c.nodeType === 1 && c.tagName === tag);
        }
        const out: MiniNode[] = [];
        const walk = (n: MiniNode) => {
          for (const c of n.childNodes) {
            if (c.nodeType === 1) {
              if (c.matchesSimple(sel)) out.push(c);
              walk(c);
            }
          }
        };
        walk(this);
        return out;
      }
      querySelector(sel: string): MiniNode | null {
        return this.querySelectorAll(sel)[0] ?? null;
      }
    }

    const prevDoc = globalThis.document;
    const prevNode = globalThis.Node;
    (globalThis as unknown as { document: unknown }).document = {
      createElement: (tag: string) => new MiniNode(tag),
      createTextNode: (t: string) => new MiniNode(t, true),
    };
    (globalThis as unknown as { Node: unknown }).Node = { TEXT_NODE: 3, ELEMENT_NODE: 1 };
    try {
      const root = new MiniNode("div");
      const sec = new MiniNode("section");
      sec.setAttribute("data-directive", "stats");
      const ul = new MiniNode("ul");

      const li1 = new MiniNode("li");
      const a1 = new MiniNode("a");
      a1.setAttribute("href", "https://a.b");
      a1.textContent = "Open PRs";
      li1.append("12 · ", a1);

      const li2 = new MiniNode("li");
      const a2 = new MiniNode("a");
      a2.setAttribute("href", "https://c.d");
      a2.textContent = "Docs read";
      li2.append("7 · ", a2);

      const li3 = new MiniNode("li");
      const a3 = new MiniNode("a");
      a3.setAttribute("href", "https://e.f");
      a3.textContent = "#9";
      li3.append(a3, " · merged");

      ul.append(li1, li2, li3);
      sec.append(ul);
      root.append(sec);

      hydrateVisualDirectives(root as unknown as HTMLElement);

      // Plain list must remain intact with every item's full text and links preserved.
      expect(root.querySelector(".chat-stats")).toBeNull();
      expect(li1.textContent).toBe("12 · Open PRs");
      expect(li2.textContent).toBe("7 · Docs read");
      expect(li3.textContent).toBe("#9 · merged");
      expect(li1.querySelector("a")?.textContent).toBe("Open PRs");
      expect(li2.querySelector("a")?.textContent).toBe("Docs read");
    } finally {
      (globalThis as unknown as { document: unknown }).document = prevDoc;
      (globalThis as unknown as { Node: unknown }).Node = prevNode;
    }
  });

  test("#1448 written decimals are a per-column maximum, never false padding on mixed values", () => {
    // Mixed-column scatter: cost ($0.0035 / $0.0120) vs integer tokens (150 / 300).
    const scatterMd = [
      ":::chart Cost vs tokens",
      "type: scatter",
      "| Run | Cost | Tokens |",
      "|---|---:|---:|",
      "| A | $0.0035 | 150 |",
      "| B | $0.0120 | 300 |",
      ":::",
    ].join("\n");
    const parsedScatter = parseChartDirective(findFirstChartDirective(marked.lexer(scatterMd))!);
    expect(parsedScatter.kind).toBe("chart");
    if (parsedScatter.kind !== "chart") return;
    const scatterLayout = layoutChart(parsedScatter.chart, 560);
    expect(scatterLayout.hits[0]!.items[0]!.value).toBe("$0.0035");
    expect(scatterLayout.hits[0]!.items[1]!.value).toBe("150");
    expect(scatterLayout.hits[1]!.items[0]!.value).toBe("$0.0120");
    expect(scatterLayout.hits[1]!.items[1]!.value).toBe("300");

    // Mixed precision within one ranking column: 0.8333333333 and 500.
    const rankingMd = [
      ":::chart Mixed precision",
      "type: ranking",
      "| Item | Score |",
      "|---|---:|",
      "| Ratio | 0.8333333333 |",
      "| Count | 500 |",
      ":::",
    ].join("\n");
    const parsedRanking = parseChartDirective(findFirstChartDirective(marked.lexer(rankingMd))!);
    expect(parsedRanking.kind).toBe("chart");
    if (parsedRanking.kind !== "chart") return;
    const rankingLayout = layoutChart(parsedRanking.chart, 560);
    const rankingVals = rankingLayout.hits.map((h) => h.items[0]!.value);
    expect(rankingVals).toEqual(["0.8333333333", "500"]);

    // Uniform precision within one column keeps even look (e.g. 9.0 stays 9.0).
    const uniformMd = [
      ":::chart Uniform precision",
      "type: line",
      "| Month | Sales |",
      "|---|---:|",
      "| Nov | 10.6 |",
      "| Dec | 9.0 |",
      ":::",
    ].join("\n");
    const parsedUniform = parseChartDirective(findFirstChartDirective(marked.lexer(uniformMd))!);
    expect(parsedUniform.kind).toBe("chart");
    if (parsedUniform.kind !== "chart") return;
    const uniformLayout = layoutChart(parsedUniform.chart, 560);
    expect(uniformLayout.hits.map((h) => h.items[0]!.value)).toEqual(["10.6", "9.0"]);

    // Change chart with mixed precision does not pad integer 340 to 340.0000.
    const changeMd = [
      ":::chart Latency",
      "type: change",
      "| Route | Before | After |",
      "|---|---:|---:|",
      "| Fast | 0.0025 | 0.0012 |",
      "| Slow | 340 | 120 |",
      ":::",
    ].join("\n");
    const parsedChange = parseChartDirective(findFirstChartDirective(marked.lexer(changeMd))!);
    expect(parsedChange.kind).toBe("chart");
    if (parsedChange.kind !== "chart") return;
    const changeLayout = layoutChart(parsedChange.chart, 560);
    expect(changeLayout.hits[1]!.items[0]!.value).toBe("340");
    expect(changeLayout.hits[1]!.items[1]!.value).toBe("120");
  });

  const chartTexts = (rows: string[], width: number, head = "type: bars") => {
    const tokens = marked.lexer(`:::chart Fit\n${head}\n${rows.join("\n")}\n:::`);
    const parsed = parseChartDirective(findFirstChartDirective(tokens)!);
    if (parsed.kind !== "chart") throw new Error("expected a chart");
    return layoutChart(parsed.chart, width).primitives.flatMap((p) => (p.kind === "text" ? [p.text] : []));
  };
  const widths = Array.from({ length: 41 }, (_, i) => 300 + i * 10);

  test("dates under a chart are left out before they are cut", () => {
    const rows = ["| Date | Signups |", "|---|---:|", ...[12, 15, 19, 14, 22].map((v, i) => `| 2027-01-0${i + 1} | ${v} |`)];
    for (const width of widths) {
      const dates = chartTexts(rows, width, "type: line").filter((text) => text.startsWith("2027"));
      expect(dates.length).toBeGreaterThanOrEqual(2);
      for (const date of dates) expect(date).toMatch(/^2027-01-0\d$/);
    }
  });

  test("#1464 a value above a bar is never cut, and stays in full where it fits", () => {
    const months = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");
    const single = ["| Month | Sales |", "|---|---:|", ...months.map((m, i) => `| ${m} | ${i === 7 ? "12,480" : `${3 + i},210`} |`)];
    const grouped = ["| Team | Before | After |", "|---|---:|---:|", ...months.slice(0, 8).map((m, i) => `| ${m} | 8${i}.4% | 9${i}.2% |`)];
    const stacked = ["| Month | Web | App |", "|---|---:|---:|", ...months.slice(0, 6).map((m) => `| ${m} | 62,400 | 62,400 |`)];
    expect(chartTexts(single, 688)).toContain("12,480");
    expect(chartTexts(grouped, 688)).toContain("90.2%");
    expect(chartTexts(stacked, 500, "type: stacked")).toContain("124,800");
    for (const width of widths) {
      for (const [rows, head] of [[single, "type: bars"], [grouped, "type: bars"], [stacked, "type: stacked"]] as const) {
        expect(chartTexts(rows, width, head).filter((text) => /\d.*…/.test(text))).toEqual([]);
      }
    }
  });

  test("#1465 a column with only gaps keeps the currency and decimals of the others", () => {
    const rows = ["| Month | A | B |", "|---|---:|---:|", "| Jan | $10.50 | - |", "| Feb | $20.00 | - |"];
    const texts = chartTexts(rows, 500, "type: stacked");
    expect(texts).toContain("$10.50");
    expect(texts).toContain("$20.00");
  });

  test("#1478 a value above a bar is never rounded to another one", () => {
    const uptime = Array.from({ length: 12 }, (_, i) => `${(99.88 + i / 100).toFixed(2)}%`);
    const rows = ["| Week | Uptime |", "|---|---:|", ...uptime.map((v, i) => `| W${i + 1} | ${v} |`)];
    expect(chartTexts(rows, 688)).toEqual(expect.arrayContaining(uptime));
    for (const width of widths) {
      const shown = chartTexts(rows, width).filter((text) => text.endsWith("%"));
      for (const text of shown) expect(uptime).toContain(text);
    }
  });

  test("#1479 the highlighted date stays when only one fits", () => {
    const rows = ["| Date | Signups |", "|---|---:|", ...[12, 15, 19, 14, 22].map((v, i) => `| 2027-01-0${i + 1} | ${v} |`)];
    for (let width = 250; width <= 700; width += 6) {
      expect(chartTexts(rows, width, "type: line; highlight: 2027-01-03")).toContain("2027-01-03");
    }
  });
});

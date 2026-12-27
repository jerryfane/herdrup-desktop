import { describe, expect, test } from "bun:test";
import { Marked } from "marked";
import { chatDirectiveExtension, withChartCollector } from "../src/chatDirectives";
import { chatMathExtension } from "../src/chatMath";
import { chatReplyImageExtension } from "../src/chatReplyImage";
import { findFirstChartDirective, parseChartDirective, parseChartNumber } from "../src/chatChartParse";
import { layoutChart } from "../src/chatChartLayout";
import { parseStatItem, parseStepPrefix } from "../src/chatVisualBlocks";
import corpus from "./fixtures/chat-visuals-cases.json";

const marked = new Marked(chatMathExtension, chatReplyImageExtension, chatDirectiveExtension);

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

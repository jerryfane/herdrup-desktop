import { expect, test } from "bun:test";
import katex from "katex";
import { betweenBlocks, findPattern, findText, foldedStart, openToMatch, shownInShort } from "../src/chatFind";

// Bun has no DOM: a row is parsed from HTML into the few node fields findText reads (nodeType,
// tagName, data, childNodes, matches, an attribute). KaTeX's markup has no void elements but
// self-closed SVG ones, and its text needs no entity decoding here.
type Parsed = { nodeType: 1 | 3; tagName: string; data: string; start: number; childNodes: Parsed[]; matches(selector: string): boolean; getAttribute(name: string): string | null };
function parse(html: string): Parsed {
 const node = (nodeType: 1 | 3, attributes = "", data = "", tagName = "div"): Parsed => {
  const getAttribute = (name: string) => new RegExp(`${name}="([^"]*)"`).exec(attributes)?.[1] ?? null, names = (getAttribute("class") ?? "").split(" ");
  return { nodeType, tagName, data, start: Number(getAttribute("start") ?? 1), childNodes: [], getAttribute,
   matches: selector => selector.split(", ").some(s => s.startsWith(".") ? names.includes(s.slice(1)) : s.startsWith("[") ? getAttribute(s.slice(1, -1)) !== null : s === tagName) };
 };
 const root = node(1), open = [root];
 for (const [, close, tag, attributes, text] of html.matchAll(/<(\/?)([a-z]+\d?)([^>]*)>|([^<]+)/g)) {
  const parent = open.at(-1)!;
  if (text !== undefined) parent.childNodes.push(node(3, "", text));
  else if (close) open.pop();
  else {
   const element = node(1, attributes, "", tag);
   parent.childNodes.push(element);
   if (!attributes!.endsWith("/")) open.push(element);
  }
 }
 return root;
}

test("going to a match the short text shows leaves the message folded; a hidden one opens it (#1643)", () => {
 let opened = 0;
 const whole = { dispatchEvent: () => { opened++; } };
 const mark = (hiddenIn: unknown) => ({ parentElement: null, closest: () => hiddenIn }) as unknown as HTMLElement;
 const hidden = mark(whole), visible = mark(null), chat = {} as HTMLElement;
 expect([openToMatch([hidden, visible], chat) === visible, opened]).toEqual([true, 0]);
 expect([openToMatch([hidden], chat) === hidden, opened]).toEqual([true, 1]);
});

const words = "word ".repeat(40);

test("a folded message reads as one paragraph of what is drawn, cut between words", () => {
 const start = (html: string) => foldedStart(parse(html) as unknown as Node);
 expect(start(`<p>One <strong>bold</strong>\nword.</p><ul>\n<li>two</li>\n<li><p>three</p></li></ul><ol><li>four</li><li>five<br/>six</li></ol><pre><button>Copy</button><code>x  = 1</code></pre>`).text)
  .toBe("One bold word. - two - three 1. four 2. five six x = 1");
 expect(start(`<ol start="0"><li>a</li><li>b</li></ol>`).text).toBe("0. a 1. b");
 expect(start(`<p>Run:</p><div class="gcode"><div class="gcode-head"><span class="gcode-lang">bash</span></div><pre>cd app\nbun test</pre></div>`).text).toBe("Run: cd app bun test");
 // A formula reads the same before and after it is typeset.
 for (const tex of [String.raw`\frac{a}{b}`, String.raw`\sqrt{x}`, String.raw`\sqrt{x}+y`]) {
  const formula = (inside: string) => start(`<p>Speedup is <span class="chat-math" data-source="${tex}">${inside}</span>, now.</p>`).text;
  expect([formula(`$${tex}$`), formula(katex.renderToString(tex, { output: "htmlAndMathml" }))]).toEqual([`Speedup is ${tex}, now.`, `Speedup is ${tex}, now.`]);
 }
 // One without any text, such as a lone rule, keeps its list mark (#1656).
 expect(start(`<ul><li>a</li><li><span class="chat-math" data-source="\\rule{1em}{1em}"><span class="katex-html"><span></span></span></span></li></ul>`).text).toBe(String.raw`- a - \rule{1em}{1em}`);
 // A diagram says its source once it is drawn too, not the style sheet in it, and folds alike.
 const flow = `graph TD\nA[Start] -- ${"word ".repeat(40)}-- B[End]`;
 const code = start(`<p>Plan</p><div class="chat-code"><div class="gcode-head">mermaid</div><pre>${flow}</pre></div><p>Done</p>`);
 const drawn = start(`<p>Plan</p><div class="chat-diagram" data-source="${flow}"><svg><style>#d1 { fill: red }</style><g><text><tspan>Start</tspan></text></g></svg></div><p>Done</p>`);
 expect([drawn.text, drawn.folded]).toEqual([code.text, true]);
 expect(drawn.text.startsWith("Plan graph TD A[Start] -- word")).toBe(true);
 const long = start(`<p>${words}</p>`);
 expect([long.folded, long.text.endsWith("word…"), long.text.length < 125]).toEqual([true, true, true]);
 expect(start(`<p>${"x".repeat(150)}</p>`).folded).toBe(false);
});

test("the short text shows a match only where it is the same one (#1645)", () => {
 /** What the short text marks for each match of `query` in the message, with the word before it; null where it marks none.
  *  `above` is what the row says before the message. */
 const shown = (query: string, html: string, above = "") => {
  const whole = parse(html) as unknown as Node, text = above + findText(whole).text, start = foldedStart(whole);
  const hits = [...text.matchAll(findPattern(query))].map(hit => ({ start: hit.index!, end: hit.index! + hit[0].length, marks: [] as HTMLElement[] }));
  const found = shownInShort(text, start.text, start, above.length, hits);
  return hits.map(hit => { const same = found.find(one => one.marks === hit.marks); return same ? `${start.text.slice(0, same.start)}[${start.text.slice(same.start, same.end)}]`.split(" ").slice(-2).join(" ") : null; });
 };
 const link = `<p>Merged <a>#1646</a> into main. ${words}When done, approve 1646 here.</p>`;
 expect([shown("1646", link), shown("into main", link)]).toEqual([["Merged #[1646]", null], ["[into main]"]]);
 // A line break in the message shows as a space, and is found as one.
 expect(shown("release build", `<p>the release\nbuild is green ${words}</p><p>The release build of yesterday failed.</p>`)).toEqual(["[release build]", null]);
 expect(shown("two", `<ul><li>one</li><li>two</li></ul><p>${words}two</p>`)).toEqual(["- [two]", null]);
 // Cut in the middle of the match.
 expect(shown("word now", `<p>${"word ".repeat(24)}now ${words}</p>`)).toEqual([null]);
 // A match that starts above the message, right where a character of the short text without a place would sit.
 expect([shown("em", `<p>Merged the pull request. ${words}</p>`, "Show more"), shown("m", `<p>now ${words}</p>`, "5:04 PM")]).toEqual([[null], [null]]);
 // Drawn anew since the short text was made.
 expect(shownInShort("a b", "old text", foldedStart(parse("<p>a b</p>") as unknown as Node), 0, [{ start: 0, end: 1, marks: [] }])).toEqual([]);
});

test("Find reads a folded message's whole text once, not its short one too (#1684, #1639)", () => {
 const row = parse(`<div><div class="chat-agent-text"><span class="chat-agent-preview" data-find-skip="">the build…</span><div class="chat-markdown"><p>the build is green now</p></div></div></div>`);
 expect(findText(row as unknown as Node).text).toBe("the build is green now");
 // A helper's line on its card: the last message again, and its state in a word nobody sees.
 const helper = parse(`<details><summary><b>Scout</b><span class="chat-team-state" data-find-skip="">finished</span><span class="chat-team-last" data-find-skip="">All green</span></summary><div class="chat-team-body"><p>All green</p></div></details>`);
 expect(findText(helper as unknown as Node).text.match(/All green|finished/g)).toEqual(["All green"]);
});

test("Find searches a formula's visible glyphs, not KaTeX's hidden MathML copy or a running step list", () => {
 const formula = katex.renderToString("x^2 + \\frac{a}{b}", { output: "htmlAndMathml", throwOnError: true });
 expect(formula).toContain("katex-mathml");
 const row = parse(`<div><p>Area <span class="chat-math chat-math-typeset">${formula}</span> today</p><div class="chat-running-steps" data-find-skip=""><code>x frac</code></div></div>`);
 const { text, nodes } = findText(row as unknown as Node);
 expect(text).not.toContain("frac");
 expect(text.match(/x/g)).toHaveLength(1);
 expect(text.match(/b/g)).toHaveLength(1);
 expect(text.startsWith("Area ") && text.endsWith(" today")).toBe(true);
 // Each node's range is where its text sits in the searched text.
 for (const { node, start, end } of nodes) expect(text.slice(start, end)).toBe(node ? (node as unknown as Parsed).data : "");
 // A drawing's words: a mark in one takes the word out of the drawing.
 expect(findText(parse(`<div class="chat-diagram"><svg><style>#d1 { fill: red }</style><text>Start</text></svg></div>`) as unknown as Node).text).toBe("");
});

test("the space between two cells or list items gets no mark of its own (#1695)", () => {
 const beside = (tagName: string) => ({ nodeType: 1, tagName });
 const space = (data: string, previousSibling: unknown, nextSibling: unknown) => betweenBlocks({ data, previousSibling, nextSibling } as unknown as Text);
 expect([space("\n", beside("TD"), beside("TD")), space("\n", null, beside("LI")), space("\n", beside("P"), null)]).toEqual([true, true, true]);
 // Between two bold words the space is part of the line, and a cell's text is text.
 expect([space(" ", beside("B"), beside("I")), space("green", beside("TD"), null)]).toEqual([false, false]);
});

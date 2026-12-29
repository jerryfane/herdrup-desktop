import { expect, test } from "bun:test";
import katex from "katex";
import { findText, openToMatch } from "../src/chatFind";

// Bun has no DOM: a row is parsed from HTML into the few node fields findText reads (nodeType,
// data, childNodes, matches with class selectors). KaTeX's markup has no void elements but
// self-closed SVG ones, and its text needs no entity decoding here.
type Parsed = { nodeType: 1 | 3; data: string; className: string; childNodes: Parsed[]; matches(selector: string): boolean };
function parse(html: string): Parsed {
 const node = (nodeType: 1 | 3, className = "", data = ""): Parsed => ({
  nodeType, data, className, childNodes: [],
  matches: selector => selector.split(",").some(s => className.split(" ").includes(s.trim().slice(1))),
 });
 const root = node(1), open = [root];
 for (const [, close, attributes, text] of html.matchAll(/<(\/?)[a-z]+([^>]*)>|([^<]+)/g)) {
  const parent = open.at(-1)!;
  if (text !== undefined) parent.childNodes.push(node(3, "", text));
  else if (close) open.pop();
  else {
   const element = node(1, /class="([^"]*)"/.exec(attributes!)?.[1] ?? "");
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

test("Find reads a folded message's whole text once, not its short one too (#1684, #1639)", () => {
 const row = parse(`<div><div class="chat-agent-text"><span class="chat-agent-preview">the build…</span><div class="chat-markdown"><p>the build is green now</p></div></div></div>`);
 expect(findText(row as unknown as Node).text).toBe("the build is green now");
});

test("Find searches a formula's visible glyphs, not KaTeX's hidden MathML copy or a running step list", () => {
 const formula = katex.renderToString("x^2 + \\frac{a}{b}", { output: "htmlAndMathml", throwOnError: true });
 expect(formula).toContain("katex-mathml");
 const row = parse(`<div><p>Area <span class="chat-math chat-math-typeset">${formula}</span> today</p><div class="chat-running-steps"><code>x frac</code></div></div>`);
 const { text, nodes } = findText(row as unknown as Node);
 expect(text).not.toContain("frac");
 expect(text.match(/x/g)).toHaveLength(1);
 expect(text.match(/b/g)).toHaveLength(1);
 expect(text.startsWith("Area ") && text.endsWith(" today")).toBe(true);
 // Each node's range is where its text sits in the searched text.
 for (const { node, start, end } of nodes) expect(text.slice(start, end)).toBe((node as unknown as Parsed).data);
});

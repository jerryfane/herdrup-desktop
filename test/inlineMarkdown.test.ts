import { afterAll, beforeAll, expect, test } from "bun:test";
import DOMPurify from "dompurify";
import { FakeDocument, FakeElement } from "./fakeDom";
import { lookbehindLiteral } from "../scripts/noLookbehind";

// Its own copy: other test files replace this module for the whole run.
const { inlineMarked, readableMarkdown } = await import("../src/chatMarkdown?own" as string) as typeof import("../src/chatMarkdown");

const line = (text: string) => inlineMarked.parseInline(text, { async: false });

class HtmlFakeElement extends FakeElement {
 constructor(tagName: string, ownerDocument: FakeDocument) {
  super(tagName, ownerDocument);
  let value = "";
  Object.defineProperty(this, "innerHTML", {
   configurable: true,
   get: () => value,
   set: (html: string) => {
    value = html;
    this.textContent = html
     .replace(/<br\s*\/?>/gi, "\n")
     .replace(/<[^>]+>/g, "")
     .replace(/&lt;/g, "<")
     .replace(/&gt;/g, ">")
     .replace(/&amp;/g, "&")
     .replace(/&quot;/g, "\"");
   },
  });
 }
}

class HtmlFakeDocument extends FakeDocument {
 override createElement(tag: string) { return new HtmlFakeElement(tag, this); }
}

const G = globalThis as Record<string, unknown>;
const savedDoc = G.document;
const savedSanitize = (DOMPurify as unknown as { sanitize: unknown }).sanitize;

beforeAll(() => {
 G.document = new HtmlFakeDocument();
 (DOMPurify as unknown as { sanitize: (html: string) => string }).sanitize = (html: string) => html;
});

afterAll(() => {
 G.document = savedDoc;
 (DOMPurify as unknown as { sanitize: unknown }).sanitize = savedSanitize;
});

test("a line keeps words in angle brackets as text", () => {
 expect(line("Return Promise<string> from load()")).toBe("Return Promise&lt;string&gt; from load()");
 expect(line("**Checking the <summary> element**")).toBe("<strong>Checking the &lt;summary&gt; element</strong>");
});

test("a line shows an active tag as text and keeps line breaks and Markdown", () => {
 expect(line("<img src=x onerror=alert(1)> done")).toBe("&lt;img src=x onerror=alert(1)&gt; done");
 expect(line("one<br>*two*")).toBe("one<br><em>two</em>");
});

test("readableMarkdown drops formatting tags and HTML comments while keeping Promise<string> (#1470)", () => {
 const reply = [
  "Water is H<sub>2</sub>O and x<sup>2</sup>.",
  "<!-- hidden note -->",
  "<details><summary>More</summary>",
  "Body with <!-- inline comment --> **bold**.",
  "</details>",
  "Return Promise<string> from load().",
 ].join("\n\n");
 const text = (readableMarkdown(reply) as unknown as FakeElement).text();
 expect(text).not.toContain("<sub>");
 expect(text).not.toContain("<sup>");
 expect(text).not.toContain("<details>");
 expect(text).not.toContain("<summary>");
 expect(text).not.toContain("<!--");
 expect(text).not.toContain("hidden note");
 expect(text).not.toContain("inline comment");
 expect(text).toContain("Water is H2O and x2.");
 expect(text).toContain("More");
 expect(text).toContain("Body with");
 expect(text).toContain("Return Promise<string> from load().");
});

test("copied text keeps type arguments that share a name with an HTML tag (#1482)", () => {
 const copy = (text: string) => (readableMarkdown(text) as unknown as FakeElement).text();
 for (const text of ["Returns Promise<object> and Array<Object>.", "List<Button> or Vec<Option> or Signal<Data>", "React.FC<P> takes props."]) expect(copy(text)).toBe(text);
 expect(copy("**Promise<object>** and H<sub>2</sub>O")).toBe("Promise<object> and H2O");
 expect(copy("Items:<ul><li>one<li>two</ul>")).toBe("Items:onetwo");
 expect(copy("- Returns Promise<object>.\n  - Nested List<Button>")).toContain("Promise<object>");
 expect(copy("- Returns Promise<object>.\n  - Nested List<Button>")).toContain("List<Button>");
 const table = copy("| Promise<object> | b |\n| --- | --- |\n| List<Button> | x |");
 expect(table).toContain("Promise<object>");
 expect(table).toContain("List<Button>");
 expect(copy("long<wbr>word")).toBe("longword");
});

test("the build finds a lookbehind in a regular expression, not one a library keeps in a string (#1740)", () => {
 const literal = (pattern: string) => ({ type: "Program", body: [{ type: "ExpressionStatement", expression: { type: "Literal", value: null, regex: { pattern, flags: "g" } } }] });
 expect(lookbehindLiteral(literal("a(?<!b)c"))).toBe("a(?<!b)c");
 expect(lookbehindLiteral(literal("(?<=b)c"))).toBe("(?<=b)c");
 expect(lookbehindLiteral(literal("(?<name>b)"))).toBeNull();
 expect(lookbehindLiteral({ type: "Literal", value: "(?<=1)(?<!1)" })).toBeNull();
});

test("copied text drops a drawing's tags and optional closing tags, and keeps them as type arguments (#1475, #1505)", () => {
 const copy = (text: string) => (readableMarkdown(text) as unknown as FakeElement).text();
 for (const text of ["List<LI> and Vec<li>", "Row<TR> holds Cell<TD>", "Open <path> or <text> first"]) expect(copy(text)).toBe(text);
 expect(copy("A <font color=\"red\">red</font> and <center>middle</center> word")).toBe("A red and middle word");
 expect(copy("Terms:<dl><dt>one<dd>two</dl>")).toBe("Terms:onetwo");
 expect(copy("Cells:<table><tr><td>a<td>b</table>")).toBe("Cells:ab");
 expect(copy("Icon <svg viewBox=\"0 0 1 1\"><path d=\"M0 0\"/><text>hi</text></svg> done, see <path>")).toBe("Icon hi done, see <path>");
 // A tag only named in a sentence opens nothing.
 expect(copy("Put <svg> in Foo<Bar> and open <file>")).toBe("Put  in Foo<Bar> and open <file>");
 expect(copy("Put <ul> around List<LI>")).toBe("Put  around List<LI>");
 // A blank line inside a drawing ends its Markdown block, not the drawing. Compared without
 // spaces: the fake DOM puts the blank lines between blocks first.
 const words = (text: string) => copy(text).replace(/\s+/g, "");
 const svg = "<svg viewBox=\"0 0 1 1\">\n<path d=\"M0 0\"/>";
 expect(words(`Icon:\n\n${svg}\n\n</svg>\n\nDone.`)).toBe("Icon:Done.");
 expect(words(`Icon:\n\n${svg}\n\n    <path d="M1 1"/>\n\n</svg>\n\nSee <path>`)).toBe("Icon:See<path>");
 expect(words("- a <svg><path d=\"M0\"/>\n\n  <path d=\"M1\"/></svg> b <path>")).toBe("•ab<path>");
 // The drawing's own blank lines go with it, and its labels stay apart.
 expect(copy(`See icon ${svg}\n\n<path/>\n\n  <path/>\n\n</svg> done`)).toBe("See icon  done");
 const labels = (inside: string) => copy(`${svg}\n\n${inside}\n\n</svg>`).trim().replace(/ +/g, " ");
 expect(labels("<text>\n  Low\n</text>\n\n<text>High</text>")).toBe("Low High");
 expect(labels("<g><text>Low</text></g>\n\n<g><text>High</text></g>")).toBe("Low High");
 expect(labels("<text>Total <tspan>5</tspan> items</text>")).toBe("Total 5 items");
 expect(labels("<text><tspan>See</tspan> <tspan>docs</tspan> now</text>")).toBe("See docs now");
 expect(labels("<title>Sales</title>\n\n<desc>By month</desc>\n<text>Low</text>")).toBe("Sales By month Low");
 expect(labels("<foreignObject><p><b>big</b> <i>world</i></p></foreignObject>\n\n<text>Low</text>")).toBe("big world Low");
 // Text between two drawings is the reply's own.
 expect(copy(`${svg}\n\n</svg> Home\n\n${svg}\n\n</svg> Search`).trim()).toMatch(/^Home\s+Search$/);
 // A drawing inside a drawing ends where the outer one does.
 expect(copy("<svg viewBox=\"0 0 9 9\">\n<svg x=\"1\">\n<text>one</text>\n</svg>\n\n<text>two</text>\n<text>three</text>\n</svg>").trim()).toBe("one two three");
 // Named, not drawn: prose between, never closed, around a code block, or in code itself.
 expect(words("It starts with <svg>.\n\nThe loader returns Promise<object> and takes Foo<Bar>.\n\nClose it with </svg>."))
  .toBe("Itstartswith.TheloaderreturnsPromise<object>andtakesFoo<Bar>.Closeitwith.");
 expect(words("Write <svg>:\n\n    load<Foo>(x*y*z)\n\nthen </svg>")).toBe("Write:load<Foo>(x*y*z)then");
 expect(words("Put <svg> in Foo<Bar>\n\nand open <file>")).toBe("PutinFoo<Bar>andopen<file>");
 expect(words("Start with <svg>\n\n```\n<path/>\n```\n\nand end with </svg>")).toBe("Startwith<path/>andendwith");
 expect(words("Write `<svg>`, then <path>\n\nand `</svg>`")).toBe("Write<svg>,then<path>and</svg>");
});

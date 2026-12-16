import { describe, expect, test } from "bun:test";
import { Marked } from "marked";
import { chatMathExtension } from "../src/chatMath";
import { chatReplyImageExtension } from "../src/chatReplyImage";
import { chatDirectiveExtension } from "../src/chatDirectives";

// The same extensions, in the same order, as chatMarkdown.ts's instance.
const marked = new Marked(chatMathExtension, chatReplyImageExtension, chatDirectiveExtension);
const html = (text: string) => marked.parse(text, { async: false }) as string;

describe("chatDirectiveExtension", () => {
 test("a titled warning right under a line of text is a callout, not paragraph text", () => {
  const out = html([
   "Here is the catch:",
   ":::warning Only some agents can *sleep* at first",
   "An agent only reports idle after it restarts.",
   ":::",
   "After.",
  ].join("\n"));
  expect(out).toContain('<p>Here is the catch:</p>');
  expect(out).toContain('<aside class="chat-callout" data-callout="warning"><div class="chat-callout-head">'
   + '<span class="chat-callout-icon" data-callout-icon="warning" aria-hidden="true"></span>'
   + '<span class="chat-callout-title">Only some agents can <em>sleep</em> at first</span></div>'
   + '<div class="chat-callout-body"><p>An agent only reports idle after it restarts.</p>\n</div></aside>');
  expect(out).toContain("<p>After.</p>");
  expect(out).not.toContain(":::");
 });

 test("a callout without a title takes its capitalized name", () => {
  for (const name of ["note", "tip", "important", "warning", "caution", "insight"]) {
   const out = html(`:::${name}\nBody.\n:::`);
   expect(out).toContain(`data-callout-icon="${name}"`);
   expect(out).toContain(`<span class="chat-callout-title">${name[0]!.toUpperCase()}${name.slice(1)}</span>`);
  }
 });

 test("tabs with more colons hold their tabs as titled sections, in order", () => {
  const out = html([
   "::::tabs",
   ":::tab macOS",
   "Use `brew`.",
   ":::",
   ":::tab Linux",
   "Use the script.",
   ":::",
   "::::",
   "Done.",
  ].join("\n"));
  expect(out).toBe('<section class="chat-directive-group" data-directive="tabs">'
   + '<section class="chat-directive-section" data-directive="tab"><div class="chat-directive-title">macOS</div><p>Use <code>brew</code>.</p>\n</section>\n'
   + '<section class="chat-directive-section" data-directive="tab"><div class="chat-directive-title">Linux</div><p>Use the script.</p>\n</section>\n'
   + "</section>\n<p>Done.</p>\n");
 });

 test("a directive nested with as many colons as its outer block needs its own closer", () => {
  const out = html(":::note\n:::details More\nInner.\n:::\nOuter.\n:::\nAfter.");
  expect(out).toContain('<div class="chat-callout-body"><details class="chat-details">');
  expect(out).toContain("<p>Inner.</p>\n</div></details>\n<p>Outer.</p>\n</div></aside>");
  expect(out).toContain("<p>After.</p>");
 });

 test("colons inside a fenced code block stay code, in and out of a directive", () => {
  const top = html("```md\n:::warning Not a callout\n:::\n```");
  expect(top).toContain("<code class=\"language-md\">:::warning Not a callout\n:::\n</code>");
  expect(top).not.toContain("chat-callout");
  const inside = html(":::tip\n~~~\n:::\n~~~\nStill tip.\n:::\nAfter.");
  expect(inside).toContain("<code>:::\n</code>");
  expect(inside).toContain("<p>Still tip.</p>\n</div></aside>");
  expect(inside).toContain("<p>After.</p>");
 });

 test("an opener with no closer yet (a reply still streaming) runs to the end, with no colons shown", () => {
  const out = html("Intro.\n\n:::warning Careful\nFirst line\n\n- one\n- two");
  expect(out).toContain('<span class="chat-callout-title">Careful</span>');
  expect(out).toContain("<li>one</li>");
  expect(out.indexOf("chat-callout-body")).toBeLessThan(out.indexOf("<li>one</li>"));
  expect(out).not.toContain(":::");
  expect(html(":::note")).toContain('<span class="chat-callout-title">Note</span></div></aside>');
 });

 test("a stray line of colons is dropped", () => {
  expect(html("Text.\n:::\nMore.")).toBe("<p>Text.</p>\n<p>More.</p>\n");
  expect(html(":::::")).toBe("");
 });

 test("details is collapsed and summarized by its title, else Details", () => {
  const out = html(":::details Full log\nLine.\n:::");
  expect(out).toContain('<details class="chat-details"><summary class="chat-details-summary">');
  expect(out).toContain('<span class="chat-details-title">Full log</span></summary>');
  expect(out).not.toContain("open");
  expect(html(":::details\nLine.\n:::")).toContain('<span class="chat-details-title">Details</span>');
 });

 test("other names render their body plainly, under a bold title only when given", () => {
  expect(html(":::steps\n1. a\n2. b\n:::")).toBe('<section class="chat-directive" data-directive="steps"><ol>\n<li>a</li>\n<li>b</li>\n</ol>\n</section>\n');
  expect(html(":::mystery Odd one\nText.\n:::")).toBe('<section class="chat-directive" data-directive="mystery"><div class="chat-directive-title">Odd one</div><p>Text.</p>\n</section>\n');
 });

 test("a body holds lists, tables, code and math", () => {
  const out = html([
   ":::important",
   "- item",
   "",
   "| a | b |",
   "|---|---|",
   "| 1 | 2 |",
   "",
   "```ts",
   "const x = 1;",
   "```",
   "",
   "$$x^2$$",
   ":::",
  ].join("\n"));
  const body = out.slice(out.indexOf("chat-callout-body"));
  expect(body).toContain("<li>item</li>");
  expect(body).toContain("<table>");
  expect(body).toContain('<code class="language-ts">const x = 1;\n</code>');
  expect(body).toContain("chat-math");
  expect(body.endsWith("</div></aside>\n")).toBe(true);
 });

 test("a title is escaped inline Markdown", () => {
  expect(html(":::note <b>bold</b> & `code`\n:::")).toContain('<span class="chat-callout-title"><b>bold</b> &amp; <code>code</code></span>');
 });

 test("uppercase or spaced names and four-space indents are not directives", () => {
  expect(html(":::Warning\nx\n:::")).not.toContain("chat-callout");
  expect(html("::: warning\nx")).not.toContain("chat-callout");
  expect(html("    :::warning\n    x")).toContain("<pre><code>:::warning");
 });
});

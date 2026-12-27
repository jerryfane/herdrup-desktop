import { expect, test } from "bun:test";
import { inlineMarked } from "../src/chatMarkdown";

const line = (text: string) => inlineMarked.parseInline(text, { async: false });

test("a line keeps words in angle brackets as text", () => {
 expect(line("Return Promise<string> from load()")).toBe("Return Promise&lt;string&gt; from load()");
 expect(line("**Checking the <summary> element**")).toBe("<strong>Checking the &lt;summary&gt; element</strong>");
});

test("a line shows an active tag as text and keeps line breaks and Markdown", () => {
 expect(line("<img src=x onerror=alert(1)> done")).toBe("&lt;img src=x onerror=alert(1)&gt; done");
 expect(line("one<br>*two*")).toBe("one<br><em>two</em>");
});

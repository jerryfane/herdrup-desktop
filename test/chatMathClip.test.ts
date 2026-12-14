import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import postcss from "postcss";

// Inline math clips each KaTeX piece. clip-path only clips paint: a clipped \rlap or deep
// \raisebox still widened and deepened the transcript's scroll area (#1127). Overflow clip moves
// the baseline in WebKit, so the clip is paint containment, whose overhang margin is padding
// taken back by an equal negative margin so the piece keeps its place in the line.
const root = postcss.parse(readFileSync(resolve(import.meta.dir, "../src/interaction.css"), "utf8"));

function inlineMathPiece(): Map<string, string> {
 const decls = new Map<string, string>();
 root.walkRules(rule => {
  if (rule.parent?.type === "atrule") return;
  if (!rule.selectors.some(s => s.includes(".chat-math-typeset:not(.chat-math-display)") && s.includes(".katex-base"))) return;
  rule.walkDecls(decl => { decls.set(decl.prop, decl.value.trim()); });
 });
 return decls;
}

test("an inline math piece clips its layout overflow, not only its paint", () => {
 const decls = inlineMathPiece();
 expect(decls.get("contain")?.split(/\s+/)).toContain("paint");
 expect(decls.has("clip-path")).toBe(false);
 expect(decls.get("max-height")).toBe("8em");
});

test("the overhang margin of an inline math piece takes no room in the line", () => {
 const decls = inlineMathPiece();
 const padding = decls.get("padding");
 expect(padding).toBeDefined();
 expect(decls.get("margin")).toBe(`-${padding}`);
});

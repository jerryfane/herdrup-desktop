import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import postcss from "postcss";

// A pressed control shrinks (`transform: scale()` on :active). Under Reduce Motion it must not:
// the rule applies only without that preference, or the same selector (so the same specificity)
// takes the scale back later in the sheet. A reset with a weaker selector loses to the rule.

const src = resolve(import.meta.dir, "../src");

/** The selectors of `file` that still shrink a pressed control under Reduce Motion. */
function pressedScales(file: string): string[] {
  const scaled = new Map<string, boolean>();
  postcss.parse(readFileSync(resolve(src, file), "utf8")).walkRules(rule => {
    const parent = rule.parent;
    const media = parent?.type === "atrule" ? (parent as postcss.AtRule).params : "";
    if (/prefers-reduced-motion:\s*no-preference/.test(media)) return;
    rule.walkDecls("transform", decl => {
      for (const selector of rule.selectors) if (selector.includes(":active")) scaled.set(selector, decl.value.includes("scale("));
    });
  });
  return [...scaled].filter(([, on]) => on).map(([selector]) => selector);
}

test("under Reduce Motion no pressed control shrinks", () => {
  const sheets = [...new Bun.Glob("**/*.css").scanSync(src)].sort();
  expect(sheets).toContain("buttons.css");
  expect(Object.fromEntries(sheets.map(file => [file, pressedScales(file)] as const).filter(([, found]) => found.length))).toEqual({});
});

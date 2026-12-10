import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import postcss from "postcss";

const root = postcss.parse(readFileSync(resolve(import.meta.dir, "../src/interaction.css"), "utf8"));

describe("chat review working dot pulse", () => {
  test("running review dot pulses with the same keyframe as running CI checks", () => {
    let pulses = false;
    root.walkRules(rule => {
      if (rule.parent?.type === "atrule") return;
      if (rule.selector.includes('.chat-review-dot[data-dot="working"]')) {
        rule.walkDecls("animation", decl => {
          if (/\bchat-ci-pulse\b/.test(decl.value)) pulses = true;
        });
      }
    });
    expect(pulses).toBe(true);
  });

  test("reduced motion and holds-still disable the running review dot pulse", () => {
    let reducedMotionOff = false;
    let holdsStillOff = false;
    root.walkAtRules("media", at => {
      if (!at.params.includes("prefers-reduced-motion")) return;
      at.walkRules(rule => {
        if (!rule.selector.includes('.chat-review-dot[data-dot="working"]')) return;
        rule.walkDecls("animation", decl => {
          if (decl.value.trim() === "none") reducedMotionOff = true;
        });
      });
    });
    root.walkRules(rule => {
      if (!rule.selector.includes('.holds-still .chat-review-dot[data-dot="working"]')) return;
      rule.walkDecls("animation", decl => {
        if (decl.value.trim() === "none") holdsStillOff = true;
      });
    });
    expect(reducedMotionOff).toBe(true);
    expect(holdsStillOff).toBe(true);
  });
});

import { expect, test } from "bun:test";
import { backgroundWorkLabel, backgroundWorkTotal, normalizeBackgroundWork, sumBackgroundWork } from "../src/backgroundWork";

test("normalizeBackgroundWork and backgroundWorkTotal handle null, zero, and malformed counts", () => {
  expect(normalizeBackgroundWork(null)).toBeNull();
  expect(normalizeBackgroundWork(undefined)).toBeNull();
  expect(normalizeBackgroundWork({ subagents: 0, reviews: 0, ci_checks: 0 })).toBeNull();
  expect(normalizeBackgroundWork({ subagents: -2, reviews: Number.NaN, ci_checks: 0 })).toBeNull();
  expect(normalizeBackgroundWork({ subagents: 2, reviews: 1, ci_checks: 2 })).toEqual({ subagents: 2, reviews: 1, ci_checks: 2 });
  expect(backgroundWorkTotal({ subagents: 2, reviews: 1, ci_checks: 2 })).toBe(5);
  expect(backgroundWorkTotal(null)).toBe(0);
});

test("sumBackgroundWork sums non-working member breakdowns and excludes working/null/zero rows", () => {
  expect(sumBackgroundWork([])).toEqual({ total: 0, breakdown: null });
  expect(sumBackgroundWork([null, undefined, { badge: "none", backgroundWorkBreakdown: { subagents: 0, reviews: 0, ci_checks: 0 } }])).toEqual({ total: 0, breakdown: null });

  const sum = sumBackgroundWork([
    { badge: "none", backgroundWorkBreakdown: { subagents: 2, reviews: 1, ci_checks: 0 } },
    { badge: "waiting", backgroundWorkBreakdown: { subagents: 0, reviews: 0, ci_checks: 2 } },
    { badge: "working", backgroundWorkBreakdown: { subagents: 4, reviews: 0, ci_checks: 0 } },
    { badge: "none" },
  ]);
  expect(sum).toEqual({
    total: 5,
    breakdown: { subagents: 2, reviews: 1, ci_checks: 2 },
  });
});

test("sumBackgroundWork derives total solely from normalized component breakdowns", () => {
  const sum = sumBackgroundWork([
    { badge: "none", backgroundWorkBreakdown: { subagents: 2.9, reviews: -1, ci_checks: 1 } },
    { badge: "none", backgroundWorkBreakdown: null },
    { badge: "none" },
  ]);
  expect(sum).toEqual({
    total: 3,
    breakdown: { subagents: 2, reviews: 0, ci_checks: 1 },
  });
});

test("backgroundWorkLabel formats singular/plural breakdowns and falls back cleanly", () => {
  expect(backgroundWorkLabel(5, { subagents: 2, reviews: 1, ci_checks: 2 }))
    .toBe("5 running: 2 subagents, 1 review, 2 CI checks");
  expect(backgroundWorkLabel(1, { subagents: 1, reviews: 0, ci_checks: 0 }))
    .toBe("1 running: 1 subagent");
  expect(backgroundWorkLabel(1, { subagents: 0, reviews: 0, ci_checks: 1 }))
    .toBe("1 running: 1 CI check");
  expect(backgroundWorkLabel(3, { subagents: 0, reviews: 3, ci_checks: 0 }))
    .toBe("3 running: 3 reviews");
  expect(backgroundWorkLabel(3, null)).toBe("3 running in background");
  expect(backgroundWorkLabel(3, undefined)).toBe("3 running in background");
  // Mismatched breakdown falls back instead of claiming a wrong breakdown.
  expect(backgroundWorkLabel(5, { subagents: 2, reviews: 0, ci_checks: 0 }))
    .toBe("5 running in background");
});

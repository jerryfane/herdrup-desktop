import { afterEach, expect, test } from "bun:test";
import { motionHoldMs, SPEC } from "../src/motion";

// #1109: under Reduce Motion the host-home push/pop (main.ts) and the sidebar slide
// (sidebar.ts) are 0 s and a cross-fade runs in their place (style.css); the class that runs
// it must be held for the fade, not removed after the 0 s motion.

const saved = { getComputedStyle: globalThis.getComputedStyle, matchMedia: globalThis.matchMedia, document: globalThis.document };
afterEach(() => { Object.assign(globalThis, saved); });

/** Motions drawn with every `--motion-<name>-duration` at `duration`, Reduce Motion as given. */
function stub(duration: string, reduce: boolean) {
  Object.assign(globalThis, {
    document: { documentElement: { classList: { contains: () => false } } },
    getComputedStyle: () => ({ getPropertyValue: (name: string) => name.startsWith("--motion-") ? duration : "" }),
    matchMedia: (query: string) => ({ matches: reduce && query.includes("reduce"), addEventListener() {}, removeEventListener() {} }),
  });
}

test("under Reduce Motion a 0 s motion's class is held through the cross-fade", () => {
  stub("0s", true);
  for (const name of ["home", "sidebar"]) expect(motionHoldMs(name)).toBeGreaterThan(SPEC.fade.duration);
});

test("with full motion the class is held for the motion itself", () => {
  stub("350ms", false);
  expect(motionHoldMs("home")).toBe(400);
  stub("0.05s", false);
  expect(motionHoldMs("home")).toBe(100);
});

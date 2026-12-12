import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import postcss from "postcss";
import { applyMotions, SPEC } from "../src/motion";

// PR #949: collapsing the floating sidebar slides the panel out, and Reduce Motion fades it
// instead. Under Reduce Motion every --motion-<name>-duration is 0 s, so the fade must run on
// the duration Reduce Motion keeps and must not move the panel or the Show sidebar button.

/** The value `prop` ends with on rules whose selector list contains `selector` exactly, in one
 *  stylesheet under Reduce Motion: top-level rules and `prefers-reduced-motion: reduce` blocks,
 *  in source order (same selector, so the later declaration wins). */
function reducedValue(file: string, selector: string, prop: string): string | undefined {
  const root = postcss.parse(readFileSync(resolve(import.meta.dir, "../src", file), "utf8"));
  let value: string | undefined;
  root.walkRules(rule => {
    const parent = rule.parent;
    const applies = parent?.type === "root"
      || (parent?.type === "atrule" && (parent as postcss.AtRule).name === "media" && /prefers-reduced-motion:\s*reduce/.test((parent as postcss.AtRule).params));
    if (!applies || !rule.selectors.map(s => s.trim()).includes(selector)) return;
    rule.walkDecls(prop, decl => { value = decl.value; });
  });
  return value;
}

test("Reduce Motion keeps a non-zero cross-fade duration while zeroing every slide", () => {
  const style: Record<string, string> = {};
  const root = { style: { setProperty: (name: string, v: string) => { style[name] = v; } } } as unknown as HTMLElement;
  applyMotions(root, true);
  expect(style["--motion-sidebar-duration"]).toBe("0s");
  expect(style["--motion-fade-duration"]).toBe(`${SPEC.fade.duration}ms`);
  expect(SPEC.fade.duration).toBeGreaterThan(0);
});

test("under Reduce Motion the collapsing sidebar fades in place instead of snapping", () => {
  // The minimised panel stays where it is and goes transparent…
  expect(reducedValue("sidebar.css", ".sidebar-minimized .sidebar", "transform")).toBe("none");
  expect(reducedValue("sidebar.css", ".sidebar-minimized .sidebar", "opacity")).toBe("0");
  // …through an opacity transition on the kept fade duration, both ways, hiding only after it.
  for (const selector of [".sidebar-moving .sidebar", ".sidebar-moving.sidebar-minimized .sidebar"]) {
    const transition = reducedValue("style.css", selector, "transition") ?? "";
    expect(transition).toContain("opacity var(--motion-fade-duration)");
    expect(transition).not.toContain("transform");
  }
  expect(reducedValue("style.css", ".sidebar-moving.sidebar-minimized .sidebar", "transition")).toContain("visibility 0s linear var(--motion-fade-duration)");
});

test("under Reduce Motion Show sidebar fades in without moving", () => {
  expect(reducedValue("sidebar.css", "button.sidebar-show.icon-button", "transform")).toBe("none");
  const transition = reducedValue("sidebar.css", ".sidebar-moving button.sidebar-show.icon-button", "transition") ?? "";
  expect(transition).toContain("opacity var(--motion-fade-duration)");
  expect(transition).not.toContain("transform");
});

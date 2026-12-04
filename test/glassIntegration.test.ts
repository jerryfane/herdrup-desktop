import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { initGlass, roundedRectSDF, snellMeniscusProfile } from "@themartianapp/glass";

const root = resolve(import.meta.dir, "..");

describe("@themartianapp/glass integration", () => {
  test("imports @themartianapp/glass cleanly and safely bootstraps without browser globals", () => {
    expect(roundedRectSDF(50, 22, 100, 44, 22)).toBeCloseTo(-22, 6);
    expect(snellMeniscusProfile(1)).toBe(0);
    expect(snellMeniscusProfile(0.2)).toBeGreaterThan(0);
    const handle = initGlass(undefined, { bevelPx: 24, refractScale: 0, dispersion: 0 });
    expect(handle.lens.opts.bevelPx).toBe(24);
    expect(handle.lens.opts.refractScale).toBe(0);
    expect(handle.lens.opts.dispersion).toBe(0);
    handle.lens.scan();
    handle.destroy();
  });

  test("wires @themartianapp/glass stylesheet, bootstrap, and floating glass capsules", () => {
    const styleCss = readFileSync(resolve(root, "src/style.css"), "utf8");
    const gramCss = readFileSync(resolve(root, "src/gram.css"), "utf8");
    const mainTs = readFileSync(resolve(root, "src/main.ts"), "utf8");
    const indexHtml = readFileSync(resolve(root, "index.html"), "utf8");
    const webIndexHtml = readFileSync(resolve(root, "web/index.html"), "utf8");
    const interactionTs = readFileSync(resolve(root, "src/interaction.ts"), "utf8");
    const gramTs = readFileSync(resolve(root, "src/gram.ts"), "utf8");
    const topicsTs = readFileSync(resolve(root, "src/topicsView.ts"), "utf8");

    expect(styleCss).toContain('@import "@themartianapp/glass/glass.css";');
    expect(styleCss).toContain("--glass-base: color-mix(in srgb, var(--color-on-accent) 6%, var(--color-surface-raised));");
    expect(gramCss).not.toMatch(/^\.glass\s*\{/m);

    expect(mainTs).toContain('import { initGlass } from "@themartianapp/glass";');
    expect(mainTs).toContain("initGlass(document, { bevelPx: 24, refractScale: 0, dispersion: 0 })");

    expect(indexHtml).toContain('class="tabbar glass glass-pill" id="tabbar" data-glass-lens');
    expect(webIndexHtml).toContain('class="tabbar glass glass-pill" id="tabbar" data-glass-lens');
    expect(indexHtml).toContain('class="capsule glass glass-pill" id="bar-leading" data-glass-lens');
    expect(indexHtml).toContain('class="capsule glass glass-pill" id="bar-actions" data-glass-lens');
    expect(indexHtml).toContain('class="search glass glass-pill" id="search-field" data-glass-lens hidden');
    expect(webIndexHtml).toContain('class="capsule glass glass-pill" id="bar-leading" data-glass-lens hidden');
    expect(webIndexHtml).toContain('class="capsule glass glass-pill" id="bar-actions" data-glass-lens hidden');
    expect(webIndexHtml).toContain('class="search glass glass-pill" id="search-field" data-glass-lens hidden');
    // Bare titles: neither the sidebar title nor the agent title block is wrapped in a glass pill.
    expect(indexHtml).toContain('<div class="bar-title" id="bar-title">');
    expect(styleCss).not.toContain("--glass-rim-strength:");

    expect(interactionTs).toContain("pane-back icon-button-round glass glass-pill");
    expect(interactionTs).toContain("pane-find glass glass-pill");
    expect(interactionTs).toContain("chat-terminal-switch glass glass-pill");
    expect(interactionTs).toContain("pane-header-capsule glass glass-pill");
    expect(interactionTs).toContain("${className} glass glass-pill");
    expect(interactionTs).toContain('el("div", "pane-title-block")');
    expect(gramTs).toContain("gpill glass glass-pill");
    expect(gramTs).toContain("gtrailing glass glass-pill");
    expect(gramTs).toContain("gnew glass glass-pill");
    expect(topicsTs).toContain("chat-jump-latest topic-jump-latest glass glass-pill");
  });

  test("floats sidebar topbar and agent toolbar over viewports with inline wide mode switcher", () => {
    const styleCss = readFileSync(resolve(root, "src/style.css"), "utf8");
    const interactionCss = readFileSync(resolve(root, "src/interaction.css"), "utf8");
    const topicsCss = readFileSync(resolve(root, "src/topics.css"), "utf8");
    const mainTs = readFileSync(resolve(root, "src/main.ts"), "utf8");

    expect(styleCss).toContain("--topbar-inset:");
    expect(styleCss).toMatch(/\.topbar\s*\{[^}]*position:\s*absolute;/s);
    expect(styleCss).toContain("padding-top: var(--topbar-inset);");
    expect(styleCss).toContain(".sidebar.search-open .needs-you-pill { display: none; }");
    expect(mainTs).toContain('barSlot("magnifyingglass", "Search agents", () => toggleAgentSearch())');

    expect(interactionCss).toContain("container-name: agent-detail;");
    expect(interactionCss).toMatch(/\.interaction-toolbar\s*\{[^}]*position:\s*absolute;/s);
    expect(interactionCss).toContain("@container agent-detail (max-width: 680px)");
    expect(interactionCss).toMatch(/\.terminal-surface\s*\{[^}]*top:\s*var\(--pane-header-inset,\s*56px\);/s);
    expect(interactionCss).not.toMatch(/\.terminal-surface\s*\{[^}]*padding-top:\s*var\(--pane-header-inset/s);
    expect(topicsCss).toContain("padding-top: var(--pane-header-inset, 56px);");
  });
});

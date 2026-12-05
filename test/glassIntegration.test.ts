import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import postcss from "postcss";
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
    expect(indexHtml).toContain('class="capsule glass glass-control glass-pill" id="bar-leading" data-glass-lens');
    expect(indexHtml).toContain('class="capsule glass glass-control glass-pill" id="bar-actions" data-glass-lens');
    expect(indexHtml).toContain('class="search glass glass-pill" id="search-field" data-glass-lens hidden inert');
    expect(webIndexHtml).toContain('class="capsule glass glass-control glass-pill" id="bar-leading" data-glass-lens hidden');
    expect(webIndexHtml).toContain('class="capsule glass glass-control glass-pill" id="bar-actions" data-glass-lens hidden');
    expect(webIndexHtml).toContain('class="search glass glass-pill" id="search-field" data-glass-lens hidden inert');
    // Bare titles: neither the sidebar title nor the agent title block is wrapped in a glass pill.
    expect(indexHtml).toContain('<div class="bar-title" id="bar-title">');
    // Owner-tuned dual glass presets: Preset 1 (Menu Bar .glass) vs Preset 2 (Small Controls .glass-control).
    expect(styleCss).toContain("--glass-blur: 1.8px;");
    expect(styleCss).toContain("--glass-alpha: 43%;");
    expect(styleCss).toContain("--glass-rim-strength: 0.16;");
    expect(styleCss).toContain(':root:not([data-theme="light"]) .glass-control');
    expect(styleCss).toContain("--glass-alpha: 22%;");
    expect(styleCss).toContain("--glass-brightness: 0.67;");
    expect(styleCss).toContain("--glass-rim-strength: 0.34;");
    expect(styleCss).toContain("--glass-rim-width: 1.4px;");

    expect(interactionTs).toContain("pane-back icon-button-round glass glass-control glass-pill");
    expect(interactionTs).toContain("pane-find glass glass-pill");
    expect(interactionTs).toContain("chat-terminal-switch glass glass-pill");
    expect(interactionTs).toContain("pane-header-capsule glass glass-control glass-pill");
    expect(interactionTs).toContain("${className} glass glass-control glass-pill");
    expect(interactionTs).toContain('el("div", "pane-title-block")');
    expect(gramTs).toContain("gpill glass glass-pill");
    expect(gramTs).toContain("gtrailing glass glass-control glass-pill");
    expect(gramTs).toContain("gnew glass glass-control glass-pill");
    expect(topicsTs).toContain("chat-jump-latest topic-jump-latest glass glass-control glass-pill");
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
    // Keep terminal-surface at top: 0 with padding-top so terminalSurface.clientHeight retains full
    // composer expansion room while terminal-history-load and terminal-last-screen clear the toolbar.
    const parsedInteraction = postcss.parse(interactionCss);
    const declsOf = (selector: string) => {
      const map = new Map<string, string>();
      parsedInteraction.walkRules(rule => {
        if (rule.selector === selector) rule.walkDecls(d => { map.set(d.prop, d.value); });
      });
      return map;
    };
    const termSurface = declsOf(".terminal-surface");
    const termCanvas = declsOf(".terminal-canvas");
    const histLoad = declsOf(".agent-detail .terminal-history-load");
    expect(termSurface.get("padding-top")).toBe("var(--pane-header-inset, 56px)");
    expect(termSurface.has("top")).toBe(false);
    expect(termCanvas.get("position")).toBe("relative");
    expect(histLoad.get("top")).toBe("calc(var(--pane-header-inset, 56px) + 12px)");
    expect(topicsCss).toContain("padding-top: var(--pane-header-inset, 56px);");
  });

  test("preserves translucent glass fill on floating glass buttons and animates Search close symmetrically", () => {
    const buttonsCss = readFileSync(resolve(root, "src/buttons.css"), "utf8");
    const formsCss = readFileSync(resolve(root, "src/components/forms.css"), "utf8");
    const styleCss = readFileSync(resolve(root, "src/style.css"), "utf8");

    const parsedButtons = postcss.parse(buttonsCss);
    let glassButtonRuleFill = "";
    let glassButtonBorder = "";
    parsedButtons.walkRules(rule => {
      if (rule.parent?.type === "root" && !rule.selector.includes("data-glass-mode") && rule.selector.includes(".agent-detail button.glass") && rule.selector.includes(".gram button.glass")) {
        rule.walkDecls("--button-fill", d => { glassButtonRuleFill = d.value; });
        rule.walkDecls("border", d => { glassButtonBorder = d.value; });
      }
    });
    expect(glassButtonRuleFill).toContain("color-mix(in srgb, var(--glass-base) var(--glass-alpha), transparent)");
    expect(glassButtonBorder).toBe("none");

    const parsedForms = postcss.parse(formsCss);
    let searchTransition = "";
    let hiddenOpacity = "";
    let hasStartingStyle = false;
    let hasSupportsDiscrete = false;
    let hasFallbackKeyframe = false;
    parsedForms.walkAtRules("supports", at => {
      if (at.params.includes("transition-behavior: allow-discrete")) {
        hasSupportsDiscrete = true;
        at.walkRules(rule => {
          if (rule.selector === ".topbar > .search.glass") {
            rule.walkDecls("transition", d => { searchTransition = d.value; });
          }
          if (rule.selector === ".topbar > .search.glass[hidden]") {
            rule.walkDecls("opacity", d => { hiddenOpacity = d.value; });
          }
        });
        at.walkAtRules("starting-style", st => {
          if (st.toString().includes(".topbar > .search.glass:not([hidden])")) hasStartingStyle = true;
        });
      }
    });
    parsedForms.walkAtRules("keyframes", kf => {
      if (kf.params === "topbar-search-in") hasFallbackKeyframe = true;
    });
    expect(hasSupportsDiscrete).toBe(true);
    expect(hasFallbackKeyframe).toBe(true);
    expect(searchTransition).toContain("allow-discrete");
    expect(hiddenOpacity).toBe("0");
    expect(hasStartingStyle).toBe(true);
    expect(styleCss).toContain("transition: padding-top var(--motion-pill-duration) var(--motion-pill-ease);");
  });

  test("wires Glisse directional SDF rim CSS outside negated reduced-transparency media queries with positive opt-out", () => {
    const styleCss = readFileSync(resolve(root, "src/style.css"), "utf8");
    const buttonsCss = readFileSync(resolve(root, "src/buttons.css"), "utf8");
    const interactionCss = readFileSync(resolve(root, "src/interaction.css"), "utf8");
    const mainTs = readFileSync(resolve(root, "src/main.ts"), "utf8");

    expect(mainTs).toContain('import { initGlisseGlass } from "./glisseGlass";');
    expect(mainTs).toContain("initGlisseGlass(document);");
    expect(mainTs).toContain("refractScale: 0, dispersion: 0");

    const parsedStyle = postcss.parse(styleCss);
    let hasNegatedReducedTransparency = false;
    let hasPositiveReducedTransparencyOptOut = false;
    let rimRuleOutsideMedia = false;
    let pressGlowRuleOutsideMedia = false;
    let tabbarPressRuleOutsideMedia = false;
    let hairlineToggleUsesVar = false;

    const insideMedia = (node: postcss.Node | undefined): postcss.AtRule | null => {
      let cur = node?.parent;
      while (cur) {
        if (cur.type === "atrule" && (cur as postcss.AtRule).name === "media") return cur as postcss.AtRule;
        cur = cur.parent;
      }
      return null;
    };

    parsedStyle.walkAtRules("media", at => {
      if (/not\s*\(\s*prefers-reduced-transparency/i.test(at.params)) {
        hasNegatedReducedTransparency = true;
      }
      if (/^\(\s*prefers-reduced-transparency:\s*reduce\s*\)$/i.test(at.params.trim())) {
        let hidesGlisse = false;
        let setsFallbackBg = false;
        at.walkRules(rule => {
          if (rule.selector.includes(".glass[data-glisse-rim]::after") && rule.selector.includes(".glass[data-glisse-interactive]")) {
            rule.walkDecls("display", d => { if (d.value === "none") hidesGlisse = true; });
          }
          if (rule.selector.includes(".glass")) {
            rule.walkDecls("background", d => { if (d.value === "var(--glass-fallback-bg)") setsFallbackBg = true; });
          }
        });
        if (hidesGlisse && setsFallbackBg) hasPositiveReducedTransparencyOptOut = true;
      }
    });

    parsedStyle.walkRules(rule => {
      const media = insideMedia(rule);
      if (!media) {
        if (rule.selector.includes(".glass[data-glisse-rim]::after")) rimRuleOutsideMedia = true;
        if (rule.selector.includes(".glass[data-glisse-interactive]:not(.tabbar)::before")) pressGlowRuleOutsideMedia = true;
        if (rule.selector.includes(".tabbar.glass[data-glisse-rim][data-glass-pressed]::after")) tabbarPressRuleOutsideMedia = true;
        if (rule.selector.includes(".glass[data-glisse-rim][data-glisse-rim-edge]")) {
          rule.walkDecls("--glass-inner-hairline-active", d => { if (d.value === "transparent") hairlineToggleUsesVar = true; });
        }
      }
    });

    // WebKit/Safari do not support prefers-reduced-transparency and evaluate `not (...)` to false.
    expect(hasNegatedReducedTransparency).toBe(false);
    expect(rimRuleOutsideMedia).toBe(true);
    expect(pressGlowRuleOutsideMedia).toBe(true);
    expect(tabbarPressRuleOutsideMedia).toBe(true);
    expect(hasPositiveReducedTransparencyOptOut).toBe(true);
    expect(hairlineToggleUsesVar).toBe(true);

    expect(buttonsCss).toContain("button.icon-button.glass[data-glisse-interactive]:active");
    expect(interactionCss).toContain(".glass[data-glisse-interactive][data-shown=\"true\"]:active");
  });
});

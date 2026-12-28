import { layoutChart, type ChartHitTarget, type ChartLayout, type SvgPrimitive } from "./chatChartLayout";
import type { ChartModel } from "./chatChartParse";
import { Desk } from "./mygo";

const SVG_NS = "http://www.w3.org/2000/svg";

// One shared ResizeObserver across all mounted charts in the chat (no per-chart observer leak).
const resizeHandlers = new WeakMap<Element, (width: number) => void>();
let sharedObserver: ResizeObserver | null = null;

function observeChartStage(el: Element, onWidth: (width: number) => void): void {
  resizeHandlers.set(el, onWidth);
  if (typeof ResizeObserver === "undefined") return;
  if (!sharedObserver) {
    sharedObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const target = entry.target;
        // Skip detached targets without unobserving: a chart detached and re-attached
        // (chat switch, virtualized list reuse) must continue receiving width updates.
        // ResizeObserver holds targets weakly and handlers live in a WeakMap.
        if (!target.isConnected) continue;
        const width = Math.round(entry.contentRect.width);
        if (width <= 0) continue;
        resizeHandlers.get(target)?.(width);
      }
    });
  }
  sharedObserver.observe(el);
}

function svgEl<K extends keyof SVGElementTagNameMap>(tag: K): SVGElementTagNameMap[K] {
  return document.createElementNS(SVG_NS, tag);
}

function appendPrimitive(parent: SVGElement, prim: SvgPrimitive): void {
  if (prim.kind === "path") {
    const el = svgEl("path");
    el.setAttribute("d", prim.d);
    if (prim.fill !== undefined) el.setAttribute("fill", prim.fill);
    if (prim.stroke !== undefined) el.setAttribute("stroke", prim.stroke);
    if (prim.strokeWidth !== undefined) el.setAttribute("stroke-width", String(prim.strokeWidth));
    if (prim.strokeDasharray !== undefined) el.setAttribute("stroke-dasharray", prim.strokeDasharray);
    if (prim.strokeLinecap !== undefined) el.setAttribute("stroke-linecap", prim.strokeLinecap);
    if (prim.opacity !== undefined && prim.opacity !== 1) el.setAttribute("opacity", String(prim.opacity));
    parent.append(el);
  } else if (prim.kind === "rect") {
    const el = svgEl("rect");
    el.setAttribute("x", prim.x.toFixed(1));
    el.setAttribute("y", prim.y.toFixed(1));
    el.setAttribute("width", prim.width.toFixed(1));
    el.setAttribute("height", prim.height.toFixed(1));
    if (prim.rx !== undefined) el.setAttribute("rx", prim.rx.toFixed(1));
    if (prim.fill !== undefined) el.setAttribute("fill", prim.fill);
    if (prim.stroke !== undefined) el.setAttribute("stroke", prim.stroke);
    if (prim.strokeWidth !== undefined) el.setAttribute("stroke-width", String(prim.strokeWidth));
    if (prim.opacity !== undefined && prim.opacity !== 1) el.setAttribute("opacity", String(prim.opacity));
    parent.append(el);
  } else if (prim.kind === "circle") {
    const el = svgEl("circle");
    el.setAttribute("cx", prim.cx.toFixed(1));
    el.setAttribute("cy", prim.cy.toFixed(1));
    el.setAttribute("r", prim.r.toFixed(1));
    if (prim.fill !== undefined) el.setAttribute("fill", prim.fill);
    if (prim.stroke !== undefined) el.setAttribute("stroke", prim.stroke);
    if (prim.strokeWidth !== undefined) el.setAttribute("stroke-width", String(prim.strokeWidth));
    if (prim.opacity !== undefined && prim.opacity !== 1) el.setAttribute("opacity", String(prim.opacity));
    parent.append(el);
  } else if (prim.kind === "text") {
    const el = svgEl("text");
    el.setAttribute("x", prim.x.toFixed(1));
    el.setAttribute("y", prim.y.toFixed(1));
    el.setAttribute("fill", prim.fill);
    if (prim.anchor) el.setAttribute("text-anchor", prim.anchor);
    if (prim.size) el.setAttribute("font-size", String(prim.size));
    if (prim.weight) el.setAttribute("font-weight", String(prim.weight));
    if (prim.halo) el.setAttribute("class", "chat-chart-halo");
    if (prim.opacity !== undefined && prim.opacity !== 1) el.setAttribute("opacity", String(prim.opacity));
    el.textContent = prim.text;
    parent.append(el);
  }
}

function findNearestHit(layout: ChartLayout, x: number, y: number, isLine: boolean): number {
  const hits = layout.hits;
  if (hits.length === 0) return -1;
  // First check explicit hit rectangles (bars, heatmap cells, ranking/parts/change/timeline rows).
  for (let i = 0; i < hits.length; i++) {
    const r = hits[i]!.rect;
    if (r && x >= r.x && x <= r.x + r.width && y >= r.y && y <= r.y + r.height) return i;
  }
  let bestIdx = 0;
  let bestDist = Infinity;
  for (let i = 0; i < hits.length; i++) {
    const h = hits[i]!;
    const d = isLine ? Math.abs(h.x - x) : Math.hypot(h.x - x, h.y - y);
    if (d < bestDist) {
      bestDist = d;
      bestIdx = i;
    }
  }
  return bestIdx;
}

function renderReadout(box: HTMLElement, hit: ChartHitTarget | null): void {
  if (!hit) {
    box.hidden = true;
    delete box.dataset.placement;
    box.replaceChildren();
    return;
  }
  box.hidden = false;
  const nearTop = hit.rect ? hit.rect.y < 36 : hit.y < 44;
  if (nearTop) box.dataset.placement = "bottom";
  else delete box.dataset.placement;
  const frag = document.createDocumentFragment();
  const lbl = document.createElement("span");
  lbl.className = "chat-chart-readout-label";
  lbl.textContent = hit.label;
  frag.append(lbl);
  for (const item of hit.items) {
    const entry = document.createElement("span");
    entry.className = "chat-chart-readout-item";
    const dot = document.createElement("span");
    dot.className = "chat-chart-dot";
    dot.style.background = item.color;
    const text = document.createElement("span");
    text.textContent = hit.items.length > 1 ? `${item.name} ${item.value}` : item.value;
    entry.append(dot, text);
    frag.append(entry);
  }
  box.replaceChildren(frag);
}

function updateIndicator(layer: SVGGElement, layout: ChartLayout, hit: ChartHitTarget | null): void {
  layer.replaceChildren();
  if (!hit) return;
  if (hit.guideX !== undefined) {
    const line = svgEl("path");
    line.setAttribute("d", `M${hit.guideX.toFixed(1)} 16V${(layout.height - 26).toFixed(1)}`);
    line.setAttribute("stroke", "var(--color-hairline, #2e3358)");
    line.setAttribute("stroke-width", "1");
    line.setAttribute("stroke-dasharray", "3 3");
    layer.append(line);
  }
  if (hit.rect) {
    const box = svgEl("rect");
    box.setAttribute("x", hit.rect.x.toFixed(1));
    box.setAttribute("y", hit.rect.y.toFixed(1));
    box.setAttribute("width", hit.rect.width.toFixed(1));
    box.setAttribute("height", hit.rect.height.toFixed(1));
    box.setAttribute("rx", "6");
    box.setAttribute("fill", "var(--color-text, #eef0f7)");
    box.setAttribute("opacity", "0.06");
    layer.append(box);
  } else {
    const ring = svgEl("circle");
    ring.setAttribute("cx", hit.x.toFixed(1));
    ring.setAttribute("cy", hit.y.toFixed(1));
    ring.setAttribute("r", "9");
    ring.setAttribute("fill", "none");
    ring.setAttribute("stroke", "var(--color-text, #eef0f7)");
    ring.setAttribute("stroke-width", "1.5");
    ring.setAttribute("opacity", "0.75");
    layer.append(ring);
  }
}

/** Builds an interactive, responsive, accessible chart figure element from a parsed ChartModel.
 *  `tableEl` (the already-prepared `.chat-table`) is kept inside and toggled by "Show as table". */
export function buildChartElement(chart: ChartModel, tableEl: HTMLElement | null): HTMLElement {
  const root = document.createElement("figure");
  root.className = "chat-chart";
  root.dataset.chartType = chart.type;

  // Header: title on left, unit on right (matches v2-A.png `.ct`).
  if (chart.title || chart.unit) {
    const head = document.createElement("div");
    head.className = "chat-chart-head";
    if (chart.title) {
      const title = document.createElement("div");
      title.className = "chat-chart-title";
      title.textContent = chart.title;
      head.append(title);
    }
    if (chart.unit) {
      const unit = document.createElement("div");
      unit.className = "chat-chart-unit";
      unit.textContent = chart.unit;
      head.append(unit);
    }
    root.append(head);
  }

  // Stage holding SVG + live readout + optional legend.
  const stage = document.createElement("div");
  stage.className = "chat-chart-stage";
  stage.setAttribute("role", "img");
  stage.tabIndex = 0;

  const readout = document.createElement("div");
  readout.className = "chat-chart-readout";
  readout.setAttribute("aria-live", "polite");
  readout.hidden = true;

  const svgHost = document.createElement("div");
  svgHost.className = "chat-chart-svg";

  const legendEl = document.createElement("div");
  legendEl.className = "chat-chart-legend";
  legendEl.hidden = true;

  stage.append(readout, svgHost, legendEl);
  root.append(stage);

  // Table alternative container (hidden by default; shown when "Show as table" is toggled).
  const tableWrap = document.createElement("div");
  tableWrap.className = "chat-chart-table";
  tableWrap.hidden = true;
  if (tableEl) tableWrap.append(tableEl);
  root.append(tableWrap);

  // Footer: optional note on left, quiet actions ("Show as table", "Copy") on right.
  const foot = document.createElement("div");
  foot.className = "chat-chart-foot";
  if (chart.note) {
    const note = document.createElement("div");
    note.className = "chat-chart-note";
    note.textContent = chart.note;
    foot.append(note);
  }
  const actions = document.createElement("div");
  actions.className = "chat-chart-actions";

  let showingTable = false;
  if (tableEl) {
    const toggleBtn = document.createElement("button");
    toggleBtn.type = "button";
    toggleBtn.className = "chat-chart-action";
    toggleBtn.textContent = "Show as table";
    toggleBtn.setAttribute("aria-pressed", "false");
    toggleBtn.addEventListener("click", () => {
      showingTable = !showingTable;
      stage.hidden = showingTable;
      tableWrap.hidden = !showingTable;
      toggleBtn.textContent = showingTable ? "Show chart" : "Show as table";
      toggleBtn.setAttribute("aria-pressed", String(showingTable));
    });
    actions.append(toggleBtn);
  }

  const copyBtn = document.createElement("button");
  copyBtn.type = "button";
  copyBtn.className = "chat-chart-action";
  copyBtn.textContent = "Copy";
  let copyTimer: ReturnType<typeof setTimeout> | undefined;
  copyBtn.addEventListener("click", () => {
    const text = chart.tableMarkdown;
    if (Desk && typeof Desk.gramCopyText === "function") {
      void Promise.resolve(Desk.gramCopyText(text)).catch(() => {});
    } else if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(text).catch(() => {});
    }
    copyBtn.textContent = "Copied";
    clearTimeout(copyTimer);
    copyTimer = setTimeout(() => {
      copyBtn.textContent = "Copy";
    }, 1600);
  });
  actions.append(copyBtn);
  foot.append(actions);
  root.append(foot);

  // Render state for responsive redraw + interactive readout.
  let currentLayout: ChartLayout | null = null;
  let indicatorLayer: SVGGElement | null = null;
  let activeHitIdx = -1;
  let lastWidth = 0;

  const setActiveHit = (idx: number) => {
    if (!currentLayout || !indicatorLayer) return;
    if (idx < 0 || idx >= currentLayout.hits.length) {
      activeHitIdx = -1;
      renderReadout(readout, null);
      updateIndicator(indicatorLayer, currentLayout, null);
      return;
    }
    activeHitIdx = idx;
    const hit = currentLayout.hits[idx]!;
    renderReadout(readout, hit);
    updateIndicator(indicatorLayer, currentLayout, hit);
  };

  const drawAt = (width: number) => {
    const clamped = Math.max(260, Math.min(1000, Math.round(width)));
    if (Math.abs(clamped - lastWidth) < 2 && currentLayout) return;
    lastWidth = clamped;

    const layout = layoutChart(chart, clamped);
    currentLayout = layout;
    stage.setAttribute("aria-label", chart.title ? `${chart.title}. ${layout.summary}` : layout.summary);

    const svg = svgEl("svg");
    svg.setAttribute("viewBox", `0 0 ${layout.width} ${layout.height}`);
    svg.setAttribute("width", String(layout.width));
    svg.setAttribute("height", String(layout.height));
    svg.setAttribute("aria-hidden", "true");
    svg.classList.add("chat-chart-svg-el");

    for (const prim of layout.primitives) appendPrimitive(svg, prim);
    indicatorLayer = svgEl("g");
    indicatorLayer.setAttribute("class", "chat-chart-indicator");
    svg.append(indicatorLayer);

    svgHost.replaceChildren(svg);

    if (layout.legend.length > 0) {
      legendEl.hidden = false;
      const frag = document.createDocumentFragment();
      for (const item of layout.legend) {
        const span = document.createElement("span");
        span.className = "chat-chart-legend-item";
        const dot = document.createElement("span");
        dot.className = "chat-chart-dot";
        dot.style.background = item.color;
        if (item.opacity !== undefined && item.opacity !== 1) dot.style.opacity = String(item.opacity);
        const label = document.createElement("span");
        label.textContent = item.name;
        span.append(dot, label);
        frag.append(span);
      }
      legendEl.replaceChildren(frag);
    } else {
      legendEl.hidden = true;
      legendEl.replaceChildren();
    }

    if (activeHitIdx >= 0 && activeHitIdx < layout.hits.length) {
      setActiveHit(activeHitIdx);
    } else {
      setActiveHit(-1);
    }
  };

  // Pointer readout (hover / touch scrub without stealing vertical scroll).
  const handlePointer = (e: PointerEvent) => {
    if (!currentLayout || showingTable) return;
    const svg = svgHost.firstElementChild as SVGSVGElement | null;
    if (!svg) return;
    const rect = svg.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const x = ((e.clientX - rect.left) / rect.width) * currentLayout.width;
    const y = ((e.clientY - rect.top) / rect.height) * currentLayout.height;
    const idx = findNearestHit(currentLayout, x, y, chart.type === "line");
    if (idx !== activeHitIdx) setActiveHit(idx);
  };
  svgHost.addEventListener("pointermove", handlePointer);
  svgHost.addEventListener("pointerdown", handlePointer);
  svgHost.addEventListener("pointerleave", () => setActiveHit(-1));

  // Keyboard navigation on focused chart stage.
  stage.addEventListener("keydown", (e: KeyboardEvent) => {
    if (!currentLayout || showingTable || currentLayout.hits.length === 0) return;
    const count = currentLayout.hits.length;
    if (e.key === "ArrowRight" || e.key === "ArrowDown") {
      e.preventDefault();
      setActiveHit(activeHitIdx < 0 ? 0 : (activeHitIdx + 1) % count);
    } else if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
      e.preventDefault();
      setActiveHit(activeHitIdx <= 0 ? count - 1 : activeHitIdx - 1);
    } else if (e.key === "Home") {
      e.preventDefault();
      setActiveHit(0);
    } else if (e.key === "End") {
      e.preventDefault();
      setActiveHit(count - 1);
    } else if (e.key === "Escape") {
      setActiveHit(-1);
    }
  });
  stage.addEventListener("blur", () => setActiveHit(-1));

  // Initial synchronous draw + shared ResizeObserver for live width updates.
  const initialW = stage.clientWidth || 560;
  drawAt(initialW);
  observeChartStage(stage, (w) => {
    if (!showingTable) drawAt(w);
  });

  return root;
}

// Pure parsers and DOM hydrators for `:::stats`, `:::steps`, and `:::tree` directives (SPEC-charts.md).
// Agent text stays in built DOM nodes, never innerHTML.

export type StatItem =
  | { kind: "single"; value: string; label: string }
  | { kind: "delta"; before: string; after: string; label: string };

/** Parses a `:::stats` list item: `value · label` or `before → after · label`. */
export function parseStatItem(raw: string): StatItem | null {
  const s = raw.trim();
  const sepIdx = s.indexOf("·");
  if (sepIdx <= 0) return null;
  const left = s.slice(0, sepIdx).trim();
  const label = s.slice(sepIdx + 1).trim();
  if (!left || !label) return null;
  const arrowMatch = /^(.+?)\s*(?:→|->)\s*(.+)$/.exec(left);
  if (arrowMatch) {
    const before = arrowMatch[1]!.trim();
    const after = arrowMatch[2]!.trim();
    if (before && after) return { kind: "delta", before, after, label };
  }
  return { kind: "single", value: left, label };
}

export type StepStatus = "done" | "failed" | "pending";

/** Parses a `:::steps` list item starting with `✓`, `✗`, or `○`. */
export function parseStepPrefix(raw: string): { status: StepStatus; rest: string } | null {
  const trimmed = raw.trimStart();
  if (trimmed.startsWith("✓")) return { status: "done", rest: trimmed.slice(1).trimStart() };
  if (trimmed.startsWith("✗")) return { status: "failed", rest: trimmed.slice(1).trimStart() };
  if (trimmed.startsWith("○")) return { status: "pending", rest: trimmed.slice(1).trimStart() };
  return null;
}

/** Moves the DOM nodes after the first `·` separator into `target`, preserving links and inline
 *  Markdown nodes. Returns false if an `<a>` link appeared before the separator. */
function moveStatLabelNodes(li: HTMLLIElement, target: HTMLElement): boolean {
  const onlyChild = li.childNodes.length === 1 ? li.firstChild : null;
  const source: Node =
    onlyChild && onlyChild.nodeType === Node.ELEMENT_NODE && (onlyChild as Element).tagName === "P"
      ? onlyChild
      : li;

  let foundSep = false;
  let linkBeforeSep = false;

  const walk = (parent: Node, dest: HTMLElement): void => {
    for (const child of [...parent.childNodes]) {
      if (foundSep) {
        dest.append(child);
        continue;
      }
      if (child.nodeType === Node.TEXT_NODE) {
        const text = child.nodeValue ?? "";
        const idx = text.indexOf("·");
        if (idx >= 0) {
          foundSep = true;
          const after = text.slice(idx + 1).replace(/^[ \t]+/, "");
          if (after) dest.append(document.createTextNode(after));
        }
        continue;
      }
      if (child.nodeType === Node.ELEMENT_NODE) {
        const el = child as HTMLElement;
        const text = el.textContent ?? "";
        if (!text.includes("·")) {
          if (el.tagName === "A" || el.querySelector("a")) linkBeforeSep = true;
          continue;
        }
        if (el.tagName === "A") {
          linkBeforeSep = true;
          foundSep = true;
          continue;
        }
        const clone = el.cloneNode(false) as HTMLElement;
        walk(el, clone);
        if (clone.childNodes.length > 0) dest.append(clone);
      }
    }
  };

  walk(source, target);
  // Trim any leading whitespace from the first text node in target.
  let first: Node | null = target.firstChild;
  while (first && first.nodeType === Node.ELEMENT_NODE && first.firstChild) {
    first = first.firstChild;
  }
  if (first && first.nodeType === Node.TEXT_NODE && first.nodeValue) {
    first.nodeValue = first.nodeValue.replace(/^[ \t]+/, "");
  }
  return foundSep && !linkBeforeSep;
}

function hydrateStats(section: HTMLElement): void {
  const list = section.querySelector<HTMLUListElement>(":scope > ul");
  if (!list) return;
  const lis = [...list.querySelectorAll<HTMLLIElement>(":scope > li")];
  if (lis.length === 0) return;
  const items: StatItem[] = [];
  for (const li of lis) {
    const parsed = parseStatItem(li.textContent ?? "");
    if (!parsed) return; // Keep plain list if not valid stats syntax.
    items.push(parsed);
  }
  const grid = document.createElement("div");
  grid.className = "chat-stats";
  const cols = Math.min(items.length, 4);
  grid.style.setProperty("--stats-cols", String(cols));

  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    const li = lis[i]!;
    const cell = document.createElement("div");
    cell.className = "chat-stat";
    const valueEl = document.createElement("div");
    valueEl.className = "chat-stat-value";
    if (item.kind === "delta") {
      const beforeEl = document.createElement("span");
      beforeEl.className = "chat-stat-before";
      beforeEl.textContent = item.before;
      const arrowEl = document.createElement("span");
      arrowEl.className = "chat-stat-arrow";
      arrowEl.setAttribute("aria-hidden", "true");
      arrowEl.textContent = " → ";
      const afterEl = document.createElement("span");
      afterEl.className = "chat-stat-after";
      afterEl.textContent = item.after;
      valueEl.append(beforeEl, arrowEl, afterEl);
    } else {
      valueEl.textContent = item.value;
    }
    const labelEl = document.createElement("div");
    labelEl.className = "chat-stat-label";
    if (!moveStatLabelNodes(li, labelEl)) return;
    cell.append(valueEl, labelEl);
    grid.append(cell);
  }
  list.replaceWith(grid);
}

const STEP_GLYPHS: Record<StepStatus, { glyph: string; label: string }> = {
  done: { glyph: "✓", label: "Done" },
  failed: { glyph: "✗", label: "Failed" },
  pending: { glyph: "○", label: "Pending" },
};

function stripLeadingMarkerFromNode(li: HTMLLIElement, status: StepStatus): void {
  const marker = STEP_GLYPHS[status].glyph;
  const walker = document.createTreeWalker(li, NodeFilter.SHOW_TEXT);
  let textNode = walker.nextNode() as Text | null;
  while (textNode && !(textNode.nodeValue ?? "").trim()) {
    textNode = walker.nextNode() as Text | null;
  }
  if (!textNode || !textNode.nodeValue) return;
  const idx = textNode.nodeValue.indexOf(marker);
  if (idx >= 0) {
    textNode.nodeValue = textNode.nodeValue.slice(0, idx) + textNode.nodeValue.slice(idx + marker.length).replace(/^[ \t]+/, "");
  }
}

function hydrateSteps(section: HTMLElement): void {
  const list = section.querySelector<HTMLUListElement>(":scope > ul");
  if (!list) return;
  const lis = [...list.querySelectorAll<HTMLLIElement>(":scope > li")];
  if (lis.length === 0) return;
  const parsed = lis.map((li) => parseStepPrefix(li.textContent ?? ""));
  if (!parsed.some((p) => p !== null)) return;

  list.classList.add("chat-checklist");
  lis.forEach((li, i) => {
    const info = parsed[i];
    if (!info) return;
    stripLeadingMarkerFromNode(li, info.status);
    li.classList.add("chat-checklist-item");
    li.dataset.stepStatus = info.status;

    const icon = document.createElement("span");
    icon.className = "chat-checklist-icon";
    icon.textContent = STEP_GLYPHS[info.status].glyph;
    icon.setAttribute("aria-label", STEP_GLYPHS[info.status].label);

    const body = document.createElement("span");
    body.className = "chat-checklist-text";
    while (li.firstChild) body.append(li.firstChild);
    li.append(icon, body);
  });
}

function decorateTreeList(ul: HTMLUListElement, depth: number): void {
  ul.classList.add(depth === 0 ? "chat-tree" : "chat-tree-branch");
  for (const li of ul.querySelectorAll<HTMLLIElement>(":scope > li")) {
    li.classList.add("chat-tree-item");
    const nested = li.querySelector<HTMLUListElement>(":scope > ul");
    // Collect direct label nodes before any nested <ul>.
    const labelSpan = document.createElement("span");
    labelSpan.className = "chat-tree-label";
    let labelText = "";
    const toMove: Node[] = [];
    for (const child of [...li.childNodes]) {
      if (child === nested) break;
      toMove.push(child);
      labelText += child.textContent ?? "";
    }
    const isDir = labelText.trim().endsWith("/") || nested !== null;
    labelSpan.classList.add(isDir ? "chat-tree-dir" : "chat-tree-file");
    for (const node of toMove) labelSpan.append(node);

    const row = document.createElement("div");
    row.className = "chat-tree-row";
    const marker = document.createElement("span");
    marker.className = "chat-tree-marker";
    marker.setAttribute("aria-hidden", "true");
    marker.textContent = isDir ? "▸" : "·";
    row.append(marker, labelSpan);
    li.insertBefore(row, nested);

    if (nested) decorateTreeList(nested, depth + 1);
  }
}

function hydrateTree(section: HTMLElement): void {
  const list = section.querySelector<HTMLUListElement>(":scope > ul");
  if (!list) return;
  decorateTreeList(list, 0);
}

/** Hydrates `:::stats`, `:::steps`, and `:::tree` directive sections inside `root`. */
export function hydrateVisualDirectives(root: HTMLElement): void {
  for (const sec of root.querySelectorAll<HTMLElement>('section[data-directive="stats"]')) {
    hydrateStats(sec);
  }
  for (const sec of root.querySelectorAll<HTMLElement>('section[data-directive="steps"]')) {
    hydrateSteps(sec);
  }
  for (const sec of root.querySelectorAll<HTMLElement>('section[data-directive="tree"]')) {
    hydrateTree(sec);
  }
}

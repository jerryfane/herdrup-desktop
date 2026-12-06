// The sidebar's top bar (SectionTopBar) and glass tab bar as both builds draw them: the owner's
// window (main.ts) and the browser guest (web/main.ts) fill the same #bar-leading, #bar-title,
// #bar-actions and #tabbar.

import { symbol, symbolNow } from "./symbol";
import { tooltip } from "./tooltip";

const $ = (id: string) => document.getElementById(id) as HTMLElement;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

/** A capsule's icon button (buttons.css), named by its label, which its tooltip shows; the glyph
 *  comes after (barSlot, or the caller's own symbol). Pressing it runs `action`. */
export function barButton(label: string, action: () => void): HTMLButtonElement {
  const b = el("button", "icon-button");
  b.type = "button";
  b.setAttribute("aria-label", label);
  tooltip(b, label);
  b.addEventListener("click", action);
  return b;
}

/** A capsule's button with the symbol at 15 pt medium. */
export async function barSlot(name: string, label: string, action: () => void): Promise<HTMLButtonElement> {
  const b = barButton(label, action);
  b.replaceChildren(await symbol(name, 15, "medium"));
  return b;
}

/** The glass capsule that groups a bar's icon buttons: the sidebar's own header (#bar-actions in
 *  index.html) and the topics sidebar's are this one element and the same CSS (style.css .capsule). */
export function barCapsule(buttons: readonly HTMLElement[]): HTMLElement {
  const capsule = el("div", "capsule glass glass-control glass-pill");
  capsule.setAttribute("data-glass-lens", "");
  capsule.append(...buttons);
  return capsule;
}

/** Puts one complete bar in place. SectionTopBar(title: "Settings") passes no leading slot
 *  (HerdrApp.swift 2388): leadingShown is false there. Text nodes are wrapped in a
 *  shrinkable span so `.bar-title` centres them in the free space between the capsules
 *  and truncates with an ellipsis when narrow. */
export function commitTopBar(leadingShown: boolean, back: HTMLElement | null, titleNodes: Node[], actionNodes: HTMLElement[]) {
  const leading = $("bar-leading"), actions = $("bar-actions");
  leading.hidden = !leadingShown;
  leading.replaceChildren(...(back ? [back] : []));
  $("bar-title").replaceChildren(...titleNodes.map((node) => {
    if (node.nodeType === 3 || (node as { tagName?: string }).tagName === "#text") {
      const span = el("span", "bar-title-text");
      span.append(node);
      return span;
    }
    return node;
  }));
  actions.replaceChildren(...actionNodes);
  // The guest home's bar has no actions (GuestHomeView.swift 166-171): no empty capsule.
  actions.hidden = actionNodes.length === 0;
}

export type TabKey = "agents" | "gram" | "settings";
/** Each tab's SF Symbol (HerdrApp.swift TabView, 21 pt medium), drawn over its label. */
const TAB_ICONS: Record<TabKey, string> = { agents: "square.grid.2x2.fill", gram: "bubble.left.and.bubble.right.fill", settings: "gearshape.fill" };

/** One tab: its icon over its label in the glass capsule. Keyboard users reach and switch tabs
 *  (issue #94): Tab focuses it, Enter or Space activates it, and the selected tab reads as the
 *  current page. A div with a button's role, not a <button>, which WebKit letters differently
 *  (parity 41516232593). The icon is decoration: the label names the tab. */
export function tabNode(key: TabKey, label: string, selected: boolean, badge: boolean, activate: () => void): HTMLElement {
  const t = el("div", "tab" + (selected ? " selected" : ""));
  t.dataset.tab = key;
  t.tabIndex = 0;
  t.setAttribute("role", "button");
  if (selected) t.setAttribute("aria-current", "page");
  t.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    t.click();
  });
  const icon = el("div", "icon");
  icon.setAttribute("aria-hidden", "true");
  icon.append(symbolNow(TAB_ICONS[key], 21, "medium"));
  if (badge) {
    const b = el("span", "tab-badge");
    b.setAttribute("aria-hidden", "true"); b.dataset.tab = key; b.hidden = true;
    icon.append(b);
  }
  t.append(icon, el("span", "t-tab-label", label));
  t.addEventListener("click", activate);
  return t;
}

/** Replaces every tab, keeping the keyboard on the same one (issue #96); the selected pill
 *  slides between tabs (HerdrApp.swift 2837). */
export function commitTabBar(nodes: HTMLElement[], selectedIndex: number) {
  const focused = (document.activeElement as HTMLElement | null)?.closest<HTMLElement>("#tabbar .tab")?.dataset.tab;
  $("tabbar").replaceChildren(...nodes);
  if (focused) nodes.find((n) => n.dataset.tab === focused)?.focus();
  $("tabbar").style.setProperty("--tab-count", String(nodes.length));
  $("tabbar").style.setProperty("--tab-index", String(selectedIndex));
}

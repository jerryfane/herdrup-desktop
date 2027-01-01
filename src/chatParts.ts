// The small pieces the cards over the message box are made of (slashCommands.ts, signIn.ts).
const SVG_NS = "http://www.w3.org/2000/svg";
export const TICK = ["m4.5 10.5 3.6 3.6 7.4-8"];

/** A drawn icon of 20 by 20 units; its class says size and colour. */
export function svgIcon(cls: string, paths: readonly string[]): SVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 20 20"); svg.setAttribute("class", cls); svg.setAttribute("aria-hidden", "true");
  for (const d of paths) { const path = document.createElementNS(SVG_NS, "path"); path.setAttribute("d", d); svg.append(path); }
  return svg;
}
export function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, ...content: (string | Node)[]): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag); node.className = cls; node.append(...content); return node;
}
export function button(cls: string, action: () => void, ...content: (string | Node)[]): HTMLButtonElement {
  const node = el("button", cls, ...content); node.type = "button"; node.onclick = action; return node;
}

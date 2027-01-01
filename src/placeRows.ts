/** Makes container hold exactly nodes, in order, without detaching the ones it already holds:
 *  detaching a row loses its keyboard focus and restarts its animation, and a press on it its
 *  click. `pinned`, one of nodes, isn't moved at all where container holds it already (a moved
 *  field loses its IME composition): the others are placed around it. */
export function placeRows(container: HTMLElement, nodes: readonly Node[], pinned: Node | null = null) {
 const retained = new Set<Node>(nodes);
 for (let child = container.firstChild; child;) {
  const next = child.nextSibling;
  if (!retained.has(child)) child.remove();
  child = next;
 }
 const pin = pinned?.parentNode === container ? pinned : null;
 let next = container.firstChild;
 for (const node of nodes) {
  if (node === next) next = next.nextSibling;
  // What stands between here and the pin comes later in nodes: it moves after the pin then.
  else if (node === pin) next = pin.nextSibling;
  else container.insertBefore(node, next);
 }
}

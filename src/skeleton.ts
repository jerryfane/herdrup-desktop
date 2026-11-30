// Skeleton (owner approval 2026-11-30, shadcn-compare/proposed/skeleton.html): placeholders in
// the shape of what is loading, so nothing jumps when it lands. The region is aria-busy and says
// once, to a screen reader, what is loading; the shapes themselves are hidden from it. The
// pulse holds still under reduced motion. Styles: components/lists.css.

function part(cls: string, tag: "div" | "span" = "div"): HTMLElement {
  const node = document.createElement(tag);
  node.className = cls;
  return node;
}

function region(cls: string, label: string): { root: HTMLElement; shapes: HTMLElement } {
  const root = part(`sk-region ${cls}`);
  root.setAttribute("aria-busy", "true");
  const status = part("sr-only", "span");
  status.setAttribute("role", "status");
  status.textContent = label;
  const shapes = part("sk-shapes");
  shapes.setAttribute("aria-hidden", "true");
  root.append(status, shapes);
  return { root, shapes };
}

/** Agent-row placeholders: an avatar disc, a name line and a preview line per row. */
export function rosterSkeleton(label = "Loading agents", rows = 3): HTMLElement {
  const { root, shapes } = region("sk-roster", label);
  for (let i = 0; i < rows; i++) {
    const row = part("sk-row"), lines = part("sk-lines");
    lines.append(part("sk sk--name"), part("sk sk--preview"));
    row.append(part("sk sk--avatar"), lines);
    shapes.append(row);
  }
  return root;
}

/** Gram's feed while a page loads: incoming bubbles beside the sender's avatar disc, then one
 *  sent bubble on the right. */
export function gramSkeleton(): HTMLElement {
  const { root, shapes } = region("sk-gram", "Loading messages");
  for (const mine of [false, false, true]) {
    const message = part(mine ? "sk-message mine" : "sk-message");
    if (!mine) message.append(part("sk sk--face"));
    message.append(part("sk sk--message-bubble"));
    shapes.append(message);
  }
  return root;
}

/** A chat's first page: one sent bubble on the right, a reply's lines on the left. */
export function chatSkeleton(): HTMLElement {
  const { root, shapes } = region("sk-chat", "Loading the conversation");
  const reply = part("sk-reply");
  reply.append(part("sk sk--line"), part("sk sk--line"), part("sk sk--line"));
  shapes.append(part("sk sk--bubble"), reply);
  return root;
}

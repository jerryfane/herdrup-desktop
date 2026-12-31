// Guest and other-person prompt bubbles (owner design option 1, 2026-12-31):
// Left-aligned with a 30px round face, header (name + how + time), surface hairline bubble
// (18px radius with 5px bottom-left corner), and the same fold / Show more / Show less rule and
// Find-in-chat integration as agent messages.
import { clock, type ChatHold } from "./agentMessages";
import { foldedStart } from "./chatFind";
import { chatMoves, fadeIn, resizeBubble } from "./chatMotion";
import { McpAppNameStore, type PromptSender } from "./guestMessageModel";
import type { Entry } from "./interactionModel";
import { Desk } from "./mygo";
import { deskOffers } from "./shellModel";

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** Shared lazy store for owner-side MCP label -> client name resolution. */
export const mcpAppNames = new McpAppNameStore({
  canFetch: () => deskOffers("mcpConnectionsList"),
  fetch: async () => (await Desk.mcpConnectionsList()).map(c => ({ label: c.label, clientName: c.client_name })),
});

export interface GuestBubbleOptions {
  readonly entry: Entry;
  readonly sender: PromptSender;
  readonly caption: string;
  readonly commentBubble?: HTMLElement | null;
  readonly attachments?: HTMLElement | null;
  readonly unfolded: Set<string>;
  readonly hold?: (opening: boolean) => ChatHold;
}

/** Populates `article` (`.chat-message.user`) as a left-aligned guest/other-person message row. */
export function renderGuestMessage(article: HTMLElement, options: GuestBubbleOptions): void {
  const { entry, sender, caption, commentBubble, attachments, unfolded, hold } = options;
  article.classList.add("chat-guest-row");

  const face = el("span", "chat-guest-face", sender.initial);
  face.setAttribute("aria-hidden", "true");

  const stack = el("div", "chat-guest-stack");
  const meta = el("div", "chat-guest-meta");
  const srComma = () => {
    const comma = el("span", "sr-only", ", ");
    comma.dataset.findSkip = "";
    return comma;
  };
  // Names come from other people: always set as textContent, never markup.
  meta.append(el("b", "", sender.name));
  if (sender.via) meta.append(srComma(), el("span", "", sender.via));
  const time = clock(entry.ts_ms);
  if (time) meta.append(srComma(), el("time", "", time));
  stack.append(meta);

  if (commentBubble) {
    commentBubble.classList.remove("chat-user-text");
    commentBubble.classList.add("chat-guest-bubble");
    stack.append(commentBubble);
  } else if (!attachments || caption) {
    const box = el("div", "chat-guest-bubble");
    const body = el("div", "chat-guest-text");
    // Same preview/whole structure as agentMessages.ts so chatFind.ts marks matches in both and
    // dispatches `beforematch` to unfold when jumping to a hidden match.
    const preview = el("span", "chat-agent-preview");
    preview.dataset.findSkip = "";
    const whole = el("span", "chat-guest-whole");
    if (caption) whole.append(document.createTextNode(caption));
    body.append(preview, whole);

    const toggle = el("button", "chat-agent-more");
    toggle.type = "button";

    const key = `guest:${entry.id}`;
    const short = foldedStart(whole);
    const cut = short.folded;
    let stopResize: (() => void) | undefined;

    const showWhole = (on: boolean) => {
      whole.hidden = !on;
      preview.hidden = on;
    };

    const draw = () => {
      stopResize?.();
      stopResize = undefined;
      const open = unfolded.has(key);
      const start = cut ? short.text : "";
      if (preview.textContent !== start) preview.textContent = start;
      showWhole(!cut || open);
      toggle.hidden = !cut;
      box.dataset.folded = String(cut && !open);
      toggle.textContent = open ? "Show less" : "Show more";
      toggle.setAttribute("aria-expanded", String(open));
    };

    const resize = () => {
      if (!box.isConnected) { draw(); return; }
      const opening = unfolded.has(key);
      const chatHold = hold?.(opening);
      if (!chatMoves()) { draw(); fadeIn(body); chatHold?.over(body); return; }
      const from = box.getBoundingClientRect(), wasFolded = box.dataset.folded;
      draw();
      const to = box.getBoundingClientRect();
      if (to.height >= from.height) {
        stopResize = resizeBubble(box, from, to, () => chatHold?.over(body));
        fadeIn(toggle);
        return;
      }
      const folded = box.dataset.folded;
      showWhole(true);
      box.dataset.folded = wasFolded;
      chatHold?.measured();
      stopResize = resizeBubble(box, from, to, () => {
        showWhole(false);
        box.dataset.folded = folded;
        fadeIn(toggle);
        chatHold?.over(body);
      });
    };

    toggle.onclick = () => {
      if (unfolded.has(key)) unfolded.delete(key);
      else unfolded.add(key);
      resize();
    };

    box.addEventListener("beforematch", () => {
      if (!unfolded.has(key)) {
        unfolded.add(key);
        draw();
      }
    });

    box.append(body, toggle);
    draw();
    stack.append(box);
  }

  if (attachments) stack.append(attachments);
  article.append(face, stack);
}

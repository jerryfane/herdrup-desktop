// Shared responsive clock button and popover/phone-sheet frame used by both the Agents-list
// cross-agent prompt history (promptLog.ts) and the per-agent prompt history (interaction.ts).
import "./promptLog.css";
import clockIcon from "../third_party/phosphor/web/clock.svg?url";
import { showAnchoredDialog } from "./anchoredDialog";
import { placeFloating, tokenPx } from "./menu";
import { appleSymbols } from "./platform";
import { symbol } from "./symbol";
import { tooltip } from "./tooltip";

/** Viewport breakpoint below which prompt history opens as a modal sheet with a Done action. */
export const PROMPT_HISTORY_SHEET_QUERY = "(max-width: 700px)";

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

export interface PromptHistoryClockOptions {
  onOpen: (anchor: HTMLButtonElement, keyboard: boolean) => void;
  className?: string;
  hidden?: boolean;
  withBadge?: boolean;
  ariaLabel?: string;
}

/** Builds a prompt-history clock icon button using Apple SF Symbols on macOS/WebKit or the
 *  masked Phosphor clock SVG elsewhere, with optional unread badge slot. */
export async function createPromptHistoryClockButton(options: PromptHistoryClockOptions): Promise<HTMLButtonElement> {
  const b = el("button", `icon-button prompt-log-button ${options.className ?? ""}`.trim());
  b.type = "button";
  if (options.hidden) b.hidden = true;
  tooltip(b, "Prompt history");
  if (options.ariaLabel) b.setAttribute("aria-label", options.ariaLabel);
  b.setAttribute("aria-haspopup", "dialog");
  b.setAttribute("aria-expanded", "false");
  b.addEventListener("click", (event) => options.onOpen(b, event.detail === 0));
  if (appleSymbols()) {
    b.append(await symbol("clock", 15, "medium"));
  } else {
    const mask = el("span", "prompt-log-glyph");
    mask.style.setProperty("--prompt-log-icon", `url("${clockIcon}")`);
    b.append(mask);
  }
  if (options.withBadge) b.append(el("span", "prompt-log-badge"));
  return b;
}

/** Shared data attribute used by both prompt-history dialogs to preserve focus across repaints. */
export const PROMPT_HISTORY_FOCUS_ATTR = "data-prompt-focus-key";

/** Marks a control inside a prompt-history dialog so focus stays on it across in-place repaints. */
export function setPromptHistoryFocusKey<T extends HTMLElement>(node: T, key: string): T {
  node.setAttribute(PROMPT_HISTORY_FOCUS_ATTR, key);
  return node;
}

export interface OpenPromptHistoryDialogOptions {
  anchor: HTMLElement;
  keyboard?: boolean;
  extraClass?: string;
  ariaLabel?: string;
  scope?: string;
  paint: (dialog: HTMLDialogElement) => void;
  onClose: (dialog: HTMLDialogElement) => void;
}

/** Opens a prompt-history dialog as an anchored popover on wide viewports or as a modal sheet
 *  on compact viewports (`PROMPT_HISTORY_SHEET_QUERY`), with tokenized spacing and max-height. */
export function openPromptHistoryDialog(options: OpenPromptHistoryDialogOptions): HTMLDialogElement {
  const popover = !matchMedia(PROMPT_HISTORY_SHEET_QUERY).matches;
  const baseClass = popover ? "prompt-log prompt-log-popover" : "subagent-sheet prompt-log prompt-log-sheet";
  const d = el("dialog", options.extraClass ? `${baseClass} ${options.extraClass}` : baseClass);
  d.setAttribute("aria-label", options.ariaLabel ?? "Prompt history");
  if (options.scope) d.dataset.scope = options.scope;
  // The sheet's showModal focuses the dialog, not its first button (no phantom ring on open).
  // Pointer-opened popovers also focus the container; keyboard open focuses the first control.
  d.autofocus = !popover;
  options.paint(d);
  showAnchoredDialog(d, options.anchor, popover, () => options.onClose(d), { focusFirst: !!options.keyboard });
  if (popover) {
    const rect = options.anchor.getBoundingClientRect();
    const gap = tokenPx("--space-stack-medium", 8);
    d.style.maxHeight = `${Math.max(200, innerHeight - rect.bottom - 3 * gap)}px`;
    placeFloating(d, rect, "bottom", "end", gap);
  }
  return d;
}

export interface PromptHistoryFrameOptions {
  title: string;
  headerActions?: HTMLElement[];
  nodes: HTMLElement[];
}

/** Paints the shared prompt-history dialog header (with automatic Done button in sheet mode)
 *  and scrollable body in place while preserving scroll position and keyboard focus. */
export function renderPromptHistoryFrame(dialog: HTMLDialogElement, options: PromptHistoryFrameOptions) {
  const focused = (document.activeElement as HTMLElement | null)?.getAttribute(PROMPT_HISTORY_FOCUS_ATTR);
  const header = el("header");
  header.append(el("strong", "", options.title));
  const actions = el("span", "prompt-log-header-actions");
  if (options.headerActions) {
    for (const action of options.headerActions) actions.append(action);
  }
  if (dialog.classList.contains("prompt-log-sheet")) {
    const done = el("button", "prompt-log-done", "Done");
    done.type = "button";
    done.onclick = () => dialog.close();
    actions.append(done);
  }
  header.append(actions);
  const body = dialog.querySelector<HTMLElement>(".prompt-log-body") ?? el("div", "prompt-log-body");
  const scroll = body.scrollTop;
  body.replaceChildren(...options.nodes);
  dialog.replaceChildren(header, body);
  body.scrollTop = scroll;
  if (focused) {
    dialog.querySelector<HTMLElement>(`[${PROMPT_HISTORY_FOCUS_ATTR}="${CSS.escape(focused)}"]`)?.focus();
  }
}

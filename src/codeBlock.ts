// GramCodeBlock (herdrup GramCards.swift 472-580), which Chat uses too
// (ChatMarkdownView.swift 51): one line with a trailing doc.on.doc glyph, or a
// header with the language and "Copy", over the scrolling code.
import { paintShape } from "./continuous";
import { Desk } from "./mygo";
import { symbolNow } from "./symbol";
import { codeLanguage, codeSpans, type CodeLanguage } from "./codeHighlighter";
import { motionMode, motionSeconds, SPEC } from "./motion";

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text?: string) {
  const e = document.createElement(tag);
  e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function setCopyButtonState(c: HTMLButtonElement, oneLine: boolean, copied: boolean, animate = false) {
  const baseCls = oneLine ? "gcode-copy-glyph" : "gcode-copy button-plain button-compact";
  c.className = baseCls + (copied ? " copied" : "");
  c.setAttribute("aria-label", copied ? "Copied" : "Copy code");
  if (oneLine) {
    c.replaceChildren(symbolNow(copied ? "checkmark" : "doc.on.doc", 14, "semibold"));
  } else {
    c.replaceChildren(symbolNow(copied ? "checkmark" : "doc.on.doc", 11, "semibold"), el("span", "", copied ? "Copied" : "Copy"));
  }
  if (!animate) return;
  const mode = motionMode();
  if (mode === "still") return;
  const dur = Math.round((motionSeconds(copied ? "copied" : "settle") || (copied ? 0.15 : 0.2)) * 1000);
  if (mode === "full") {
    const glyph = c.firstElementChild as HTMLElement | null;
    glyph?.animate?.(
      [{ transform: "scale(0.7)", opacity: 0.35 }, { transform: "scale(1.12)", opacity: 1, offset: 0.65 }, { transform: "scale(1)", opacity: 1 }],
      { duration: dur, easing: "ease-out" },
    );
    const label = !oneLine ? (c.children[1] as HTMLElement | undefined) : undefined;
    label?.animate?.(
      [{ opacity: 0.4, transform: "translateY(1px)" }, { opacity: 1, transform: "none" }],
      { duration: dur, easing: "ease-out" },
    );
  } else {
    c.animate?.([{ opacity: 0.5 }, { opacity: 1 }], { duration: SPEC.fade.duration, easing: "ease-out" });
  }
}

/** `copied`: this code is CopiedCommandReceipt's text; `onCopy` records it
 * after the clipboard write. */
export function codeBlock(code: string, language: string | null, copied: boolean, onCopy: () => void, syntax = false): HTMLElement {
  const b = el("div", syntax ? "gcode syntax" : "gcode");
  // Chat's blocks take the chat palette's code colours; Gram's stay plain (GramCodeBlock syntax:
  // .current in ChatMarkdownView, nil in Gram).
  paintShape(b, syntax
    ? { radius: 11, fill: "var(--chat-code-background)", stroke: "var(--chat-code-border)", strokeWidth: 1 }
    : { radius: 11, fill: "var(--color-ground-machine)", stroke: "var(--color-hairline)", strokeWidth: 1 });
  const copy = (e: Event) => {
    e.stopPropagation();
    void Desk.gramCopyText(code);
    onCopy();
  };
  const pre = el("pre", "gcode-text");
  const known = syntax ? codeLanguage(language) : null;
  if (known) pre.append(highlighted(code, known)); else pre.textContent = code;
  const scroll = el("div", "gcode-scroll");
  scroll.append(pre);
  const oneLine = !code.includes("\n");
  const c = el("button", "");
  c.type = "button";
  c.addEventListener("click", copy);
  setCopyButtonState(c, oneLine, copied, false);
  if (oneLine) {
    b.className += " one-line";
    b.append(scroll, c);
  } else {
    const head = el("div", "gcode-head");
    if (language) head.append(el("span", "gcode-lang", language));
    head.append(el("span", "gcode-spacer"));
    head.append(c);
    b.append(head, scroll);
  }
  return b;
}

/** CopiedCommandReceipt for a block that morphs its Copy button in place: "Copied" for 1.6 s,
 * then back, preserving the `.gcode` container, `.gcode-scroll.scrollLeft`, and keyboard focus. */
export function selfCopyingCodeBlock(code: string, language: string | null, syntax = false): HTMLElement {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const oneLine = !code.includes("\n");
  let block!: HTMLElement;
  block = codeBlock(code, language, false, () => {
    const btn = block.querySelector<HTMLButtonElement>("button");
    if (btn) setCopyButtonState(btn, oneLine, true, true);
    clearTimeout(timer);
    timer = setTimeout(() => {
      const currentBtn = block.querySelector<HTMLButtonElement>("button");
      if (currentBtn) setCopyButtonState(currentBtn, oneLine, false, true);
    }, 1600);
  }, syntax);
  return block;
}

/** The code as text runs, each token in its kind's chat colour and plain text uncoloured, so the
 *  block's code-text colour shows (ChatPalette.swift ChatCodeHighlights.styled). One fragment, filled
 *  a node at a time: a long block has more tokens than a call may take arguments (#122). */
export function highlighted(code: string, language: CodeLanguage): DocumentFragment {
  const out = document.createDocumentFragment();
  for (const span of codeSpans(code, language)) {
    if (!span.kind) { out.appendChild(document.createTextNode(span.text)); continue; }
    const run = document.createElement("span");
    run.className = `code-${span.kind}`; run.textContent = span.text;
    out.appendChild(run);
  }
  return out;
}

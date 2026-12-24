// The chat's card for omp's HTML-form `ask` (owner, 2026-11-10: proposal B, the stepper, as on
// iPhone): one field per step with "1 OF N" and progress dashes, the agent's recommendation
// preselected and marked, an Other row that opens a text field, Back / Next, and a review step
// whose Submit sends agent.answer_form. Answered, the card lists the answers one per line; a
// reader who can't answer sees the first field read-only.
import { chooseOption, chooseOther, dropEmptyOther, fieldAnswer, fieldChanged, fieldProblem, fieldQuestion, firstProblem, fieldMap, formDraft, formValues, optionsOf, type AskForm, type AskFormAnswer, type AskFormField, type AskFormStatus, type FieldValue, type FormDraft } from "./askFormModel";
import { markdown } from "./chatMarkdown";
import { animateHeight, motionMode, motionSeconds, SPEC } from "./motion";
import { spinner } from "./spinner";
import { symbolNow } from "./symbol";

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text?: string): HTMLElementTagNameMap[K] {
 const node = document.createElement(tag);
 if (cls) node.className = cls;
 if (text !== undefined) node.textContent = text;
 return node;
}
function button(cls: string, run: () => void, text?: string): HTMLButtonElement {
 const node = el("button", cls, text);
 node.type = "button";
 node.onclick = event => { event.stopPropagation(); run(); };
 return node;
}

/** Where the owner is in one form; kept per ask while the page lives, so a refresh keeps it. */
export interface AskFormState {
 /** 0…fields-1 a field, fields the review step. */
 step: number;
 draft: FormDraft;
 /** A field opened from the review step returns there. */
 fromReview: boolean;
 /** The field whose problem shows, after Next or Submit found one. */
 shownProblem: string | null;
 /** Bumped on every change that redraws the card; typing doesn't, so it keeps the focus. */
 version: number;
 /** Other was just opened on this card: its field takes the focus once that card is drawn. */
 focusOther: "chat" | "sheet" | null;
 /** An option was just picked or toggled on this card: it keeps the focus once the card is
  *  drawn again (its value; "" names Other…). */
 focusOption: { surface: "chat" | "sheet"; value: string } | null;
 /** Direction of the most recent step transition (+1 forward, -1 back, 0 none). */
 stepDir?: 1 | -1 | 0;
 /** Option whose check/radio mark was just toggled on this card, for a subtle pop. */
 pickedMark?: { surface: "chat" | "sheet"; value: string } | null;
}

export function askFormState(form: AskForm): AskFormState {
 return { step: 0, draft: formDraft(form), fromReview: false, shownProblem: null, version: 0, focusOther: null, focusOption: null, stepDir: 0, pickedMark: null };
}

export const ASK_FOCUS_ATTR = "data-ask-focus";

/** Shared `data-ask-focus` keys used across HTML-form and legacy ask cards in Chat and Question sheet. */
export const ASK_FOCUS = {
 submit: "submit",
 retry: "retry",
 terminal: "terminal",
 dismiss: "dismiss",
 back: "back",
 next: "next",
 open: "open",
 contextSummary: "context-summary",
 formInput: "form-input",
 formOtherToggle: "form-other-toggle",
 formOtherRemove: "form-other-remove",
 review: (index: number) => `review:${index}`,
 formOption: (index: number) => `form-option:${index}`,
 legacyOption: (index: number) => `legacy-option:${index}`,
} as const;

export type AskSurface = "chat" | "sheet";
export type AskRecoveryKind = "submit" | "dismiss";

/** Focus captured from an ask card's container BEFORE its DOM is replaced. */
export type AskCardFocus =
 | { kind: "control"; key: string }
 | { kind: "other-inside" }
 | { kind: "lost" }
 | { kind: "outside" };

export interface AskRecoveryEntry {
 readonly askID: string;
 readonly surface: AskSurface;
 readonly kind: AskRecoveryKind;
 readonly trigger: string;
}

function askFocusKeyOf(node: HTMLElement | null, stopAt: HTMLElement | null = document.body): string | null {
 for (let cur: HTMLElement | null = node; cur && cur !== stopAt; cur = cur.parentElement) {
  const key = cur.getAttribute(ASK_FOCUS_ATTR);
  if (key) return key;
 }
 return null;
}

function findFocusableAskControl(container: HTMLElement, key: string): HTMLElement | null {
 const target = container.querySelector<HTMLElement>(`[${ASK_FOCUS_ATTR}="${key}"]`);
 if (!target || !target.isConnected) return null;
 if ("disabled" in target && (target as HTMLButtonElement).disabled) return null;
 return target;
}

/** Resolves the single refusal focus target for an ask card container (`submit`/`retry` when
 *  retryable, else `terminal` on terminal-only refusals; `dismiss` for dismiss refusals). */
function resolveRefusalFocusTarget(container: HTMLElement, kind: AskRecoveryKind): HTMLElement | null {
 const keys = kind === "dismiss"
  ? [ASK_FOCUS.dismiss]
  : [ASK_FOCUS.submit, ASK_FOCUS.retry, ASK_FOCUS.terminal];
 for (const key of keys) {
  const target = findFocusableAskControl(container, key);
  if (target) return target;
 }
 return null;
}

/** Fail-safe focus recovery tracker for in-flight ask submit/dismiss actions across both Chat and
 *  the Question sheet. Arms ONLY when `document.activeElement` is the triggering control at submit
 *  start, and immediately clears itself and detaches its window capture listeners on ANY subsequent
 *  pointerdown, keydown, or non-programmatic focusin while the request is in flight. */
export class AskRecoveryFocus {
 private entry: AskRecoveryEntry | null = null;
 private entryToken: number | null = null;
 private nextToken = 1;
 private triggerEl: HTMLElement | null = null;
 private attachedTarget: EventTarget | null = null;
 private restoring = false;

 private readonly onActivity = () => { this.clear(); };
 private readonly onFocusIn = (event: Event) => {
  if (this.restoring) return;
  if (event.target === this.triggerEl) return;
  this.clear();
 };

 get current(): Readonly<AskRecoveryEntry> | null { return this.entry; }

 /** Arms recovery ONLY if `document.activeElement` is the triggering control on `surface`.
  *  Returns a token that `clear(token)` can use to tear down only this armed entry. */
 arm(options: {
  askID: string;
  surface: AskSurface;
  kind: AskRecoveryKind;
  trigger: string;
  container?: HTMLElement | null;
 }): number | null {
  this.clear();
  const active = document.activeElement as HTMLElement | null;
  if (!active || !active.isConnected) return null;
  if (options.container && !options.container.contains(active)) return null;
  const inDialog = !!active.closest?.("dialog");
  if ((options.surface === "sheet") !== inDialog) return null;
  if (askFocusKeyOf(active, options.container ?? document.body) !== options.trigger) return null;
  const token = this.nextToken++;
  this.entry = {
   askID: options.askID,
   surface: options.surface,
   kind: options.kind,
   trigger: options.trigger,
  };
  this.entryToken = token;
  this.triggerEl = active;
  const ownerDoc = options.container?.ownerDocument ?? active.ownerDocument ?? document;
  const target: EventTarget = ownerDoc.defaultView ?? (typeof window !== "undefined" ? window : ownerDoc);
  this.attach(target);
  return token;
 }

 /** Clears recovery state and detaches all capture listeners. When `token` is provided, clears
  *  only if that token still matches the live entry. */
 clear(token?: number | null) {
  if (token !== undefined && (token === null || this.entryToken !== token)) return;
  this.entry = null;
  this.entryToken = null;
  this.triggerEl = null;
  this.detach();
 }

 clearAsk(askID: string) {
  if (this.entry?.askID === askID) this.clear();
 }

 retainAsk(askID: string | null) {
  if (this.entry && this.entry.askID !== askID) this.clear();
 }

 clearSurface(surface: AskSurface) {
  if (this.entry?.surface === surface) this.clear();
 }

 activeFor(askID: string, surface: AskSurface): Readonly<AskRecoveryEntry> | null {
  return this.entry !== null && this.entry.askID === askID && this.entry.surface === surface
   ? this.entry
   : null;
 }

 runProgrammaticFocus(fn: () => void) {
  this.restoring = true;
  try { fn(); } finally { this.restoring = false; }
 }

 private attach(target: EventTarget | null) {
  if (this.attachedTarget || !target) return;
  this.attachedTarget = target;
  target.addEventListener("pointerdown", this.onActivity, { capture: true });
  target.addEventListener("keydown", this.onActivity, { capture: true });
  target.addEventListener("focusin", this.onFocusIn, { capture: true });
 }

 private detach() {
  const target = this.attachedTarget;
  if (!target) return;
  this.attachedTarget = null;
  target.removeEventListener("pointerdown", this.onActivity, { capture: true });
  target.removeEventListener("keydown", this.onActivity, { capture: true });
  target.removeEventListener("focusin", this.onFocusIn, { capture: true });
 }
}

/** Captures keyboard focus inside an ask card's container BEFORE DOM replacement detaches it. */
export function captureAskCardFocus(container: HTMLElement | null): AskCardFocus {
 const active = document.activeElement as HTMLElement | null;
 const sheet = container?.closest?.("dialog") ?? null;
 if (!active || active === document.body || !active.isConnected || (sheet && active === sheet)) {
  return { kind: "lost" };
 }
 if (container && container.contains(active)) {
  const key = askFocusKeyOf(active, container);
  if (key) return { kind: "control", key };
  return { kind: "other-inside" };
 }
 return { kind: "outside" };
}

/** Restores focus on a freshly mounted ask card container using the pre-redraw focus snapshot and
 *  fail-safe `AskRecoveryFocus` tracker. Moves focus to Retry / Answer in Terminal / Dismiss ONLY
 *  when `recovery` is still strictly armed (zero intervening user pointer/key/focus activity). */
export function restoreAskCardFocus(
 container: HTMLElement,
 captured: AskCardFocus,
 options: {
  askID: string;
  surface: AskSurface;
  sending: boolean;
  hasProblem: boolean;
  recovery: AskRecoveryFocus;
  skipControlRestore?: boolean;
 },
): void {
 const { askID, surface, sending, hasProblem, recovery, skipControlRestore } = options;
 const entry = recovery.activeFor(askID, surface);

 if (captured.kind === "outside" || captured.kind === "other-inside") {
  if (entry) recovery.clear();
  return;
 }

 if (captured.kind === "control") {
  const isArmedTrigger = entry !== null && captured.key === entry.trigger;
  if (!isArmedTrigger) {
   if (entry) recovery.clear();
   if (!skipControlRestore) {
    const target = findFocusableAskControl(container, captured.key);
    if (target && document.activeElement !== target) {
     recovery.runProgrammaticFocus(() => target.focus());
    }
   }
   return;
  }
  if (sending) return;
  const kind = entry.kind;
  recovery.clear();
  if (hasProblem) {
   resolveRefusalFocusTarget(container, kind)?.focus();
  } else if (!skipControlRestore) {
   const target = findFocusableAskControl(container, captured.key);
   if (target && document.activeElement !== target) target.focus();
  }
  return;
 }

 // captured.kind === "lost" (activeElement is null, BODY, DIALOG, or detached).
 // Fail safe: if cleared (e.g., user clicked title/empty space or pressed a key), leave focus alone.
 if (!entry || sending) return;
 const kind = entry.kind;
 recovery.clear();
 if (hasProblem) {
  resolveRefusalFocusTarget(container, kind)?.focus();
 }
}

/** Animates an AskForm card after a step transition: height smoothly adjusts via `animateHeight`,
 *  and step body elements glide directionally (or opacity-fade under Reduce Motion). */
export function animateAskFormStep(card: HTMLElement, prevHeight: number | null, dir: 1 | -1 | 0 | undefined) {
 if (!dir) return;
 const mode = motionMode();
 if (mode === "still") return;
 if (prevHeight !== null && prevHeight > 0) animateHeight(card, prevHeight, "quick");
 const bodyNodes = [...card.children].filter((child): child is HTMLElement => !child.classList.contains("ask-form-head"));
 const ms = mode === "reduced" ? SPEC.fade.duration : Math.round((motionSeconds("quick") || 0.15) * 1000);
 for (const node of bodyNodes) {
  if (mode === "full") {
   node.animate?.(
    [{ opacity: 0, transform: `translateX(${dir * 14}px)` }, { opacity: 1, transform: "none" }],
    { duration: ms, easing: "ease-out" },
   );
  } else {
   node.animate?.([{ opacity: 0 }, { opacity: 1 }], { duration: ms, easing: "ease-out" });
  }
 }
}

export interface AskFormProblem {
 message: string;
 offersTerminal: boolean;
 /** When true, submitting can be retried directly from chat (alongside Answer in Terminal when
  *  `offersTerminal` is also true). When false with `offersTerminal`, only Answer in Terminal is
  *  offered (e.g., ask_unsupported, ask_form_moved, terminal hand-off). */
 retryable?: boolean;
}

export interface AskFormCardInput {
 form: AskForm;
 state: AskFormState;
 /** The owner (or a guest the host lets answer) may answer from the chat. */
 answerable: boolean;
 /** A guest's host keeps answers for this owner. */
 waiting: string | null;
 sending: boolean;
 problem: AskFormProblem | null;
 /** Which card this is: the transcript's or the question sheet's. Both draw the same state, so
  *  a focus request belongs to the one whose Other was clicked. */
 surface: "chat" | "sheet";
 /** Redraw after a change to `state`. */
 changed(): void;
 submit(values: Record<string, FieldValue>): void;
 terminal(): void;
 /** Dismiss (agent.dismiss_ask): null unless herdr marks the ask dismissable for this viewer. */
 dismiss: (() => void) | null;
}

/** AskFormStepper.dismissLink (herdrup #781): "Dismiss" right after Back, 14 apart, a
 *  secondary link (never a destructive colour), greyed while a send or dismiss is out. */
function dismissLink(input: AskFormCardInput): HTMLButtonElement[] {
 if (!input.dismiss) return [];
 const link = button("ask-form-link ask-form-dismiss button-plain", input.dismiss, "Dismiss");
 link.disabled = input.sending;
 link.setAttribute(ASK_FOCUS_ATTR, ASK_FOCUS.dismiss);
 return [link];
}

function problemNode(message: string): HTMLElement {
 const node = el("p", "chat-question-problem", message);
 node.setAttribute("role", "status");
 return node;
}

function optionLetter(index: number): string {
 return index >= 0 && index < 26 ? String.fromCharCode(65 + index) : String(index + 1);
}

function header(title: string | null | undefined, stepLabel: string, description: HTMLElement | null = null): HTMLElement {
 const head = el("div", "ask-form-head");
 const copy = el("div", "ask-form-head-copy");
 if (title) copy.append(el("p", "ask-form-title", title));
 if (description) copy.append(description);
 head.append(copy, el("span", "ask-form-step", stepLabel));
 return head;
}

function kbdHint(lastLetter: string | null): HTMLElement {
 const hint = el("span", "ask-form-kbd-hint");
 hint.setAttribute("aria-hidden", "true");
 if (lastLetter) {
  hint.append(el("kbd", "", lastLetter === "A" ? "A" : `A–${lastLetter}`), document.createTextNode(" "));
 }
 hint.append(el("kbd", "", "↵"));
 return hint;
}

/** The open form: a field step, the review step, or the first field read-only. */
export function askFormCard(input: AskFormCardInput): HTMLElement[] {
 const { form, state } = input;
 const count = form.fields.length;
 const initial = formDraft(form);
 const draftOf = (field: AskFormField) => state.draft[field.name] ?? initial[field.name]!;
 const go = (step: number, fromReview = state.fromReview) => {
  state.stepDir = step > state.step ? 1 : step < state.step ? -1 : 0;
  state.step = step; state.fromReview = fromReview && step < count; state.shownProblem = null; state.version++;
  input.changed();
 };
 const nodes: HTMLElement[] = [];
 const readOnly = !input.answerable;
 // Read-only steps through the fields too (no review: nothing is sent from here). herdr makes
 // every form with a textarea read-only (herdr #392 r5), so this is often the owner's own form.
 const step = Math.max(0, Math.min(state.step, readOnly ? count - 1 : count));
 // A form of hidden inputs only lists no fields: nothing to show but the way to answer it.
 if (readOnly && count === 0) {
  const intro = formContext(form.intro_markdown, form.intro, "ask-form-intro");
  if (intro) nodes.push(intro);
  if (input.dismiss) { const foot = el("div", "ask-form-foot"); foot.append(...dismissLink(input)); nodes.push(foot); }
  nodes.push(...readOnlyFooter(input));
  return nodes;
 }

 if (step === count) {
  nodes.push(header("Check your answers", "Review"));
  const list = el("div", "ask-form-review");
  form.fields.forEach((field, index) => {
   const draft = draftOf(field);
   const row = button("ask-form-review-row", () => go(index, true));
   row.setAttribute(ASK_FOCUS_ATTR, ASK_FOCUS.review(index));
   const text = el("span", "ask-form-review-text");
   const answer = fieldAnswer(field, draft);
   text.append(el("span", "ask-form-review-question", fieldQuestion(field)), el("span", answer ? "ask-form-review-answer" : "ask-form-review-answer none", answer || "No answer"));
   const meta = el("span", "ask-form-review-meta");
   if (fieldChanged(field, draft, initial[field.name]!)) meta.append(el("span", "", "Changed"));
   meta.append(symbolNow("chevron.right", 10, "bold"));
   row.append(text, meta);
   row.setAttribute("aria-label", `${fieldQuestion(field)}: ${answer || "No answer"}. Change`);
   list.append(row);
  });
  nodes.push(list);
  if (input.problem) nodes.push(problemNode(input.problem.message));
  const terminalOnly = !!input.problem?.offersTerminal && !input.problem.retryable;
  const offerTerminal = !!input.problem?.offersTerminal;
  if (terminalOnly) {
   const terminal = button("chat-question-terminal", input.terminal, "Answer in Terminal");
   terminal.setAttribute(ASK_FOCUS_ATTR, ASK_FOCUS.terminal);
   nodes.push(terminal);
  } else {
   const label = input.sending ? "Sending…" : input.problem?.retryable ? "Retry" : "Submit";
   const submit = button("ask-form-submit", () => {
    const bad = firstProblem(form, state.draft);
    if (bad >= 0) { go(bad, true); state.shownProblem = form.fields[bad]!.name; input.changed(); return; }
    input.submit(formValues(form, state.draft));
   }, label);
   submit.setAttribute(ASK_FOCUS_ATTR, ASK_FOCUS.submit);
   submit.disabled = input.sending;
   if (input.sending) {
    submit.setAttribute("aria-busy", "true");
    submit.prepend(spinner());
   }
   if (offerTerminal) {
    const actions = el("div", "chat-question-actions");
    const terminal = button("chat-question-terminal", input.terminal, "Answer in Terminal");
    terminal.setAttribute(ASK_FOCUS_ATTR, ASK_FOCUS.terminal);
    actions.append(submit, terminal);
    nodes.push(actions);
   } else {
    nodes.push(submit);
   }
  }
  const foot = el("div", "ask-form-foot");
  const back = button("ask-form-link button-plain", () => go(count - 1, false));
  back.setAttribute(ASK_FOCUS_ATTR, ASK_FOCUS.back);
  back.append(symbolNow("chevron.left", 10, "bold"), el("span", "", "Back"));
  back.disabled = input.sending;
  foot.append(back, ...dismissLink(input), el("span", "ask-form-hint", "Click an answer to change it"));
  nodes.push(foot);
  return nodes;
 }

 const field = form.fields[step]!;
 const draft = draftOf(field);
 const set = (next: typeof draft) => { state.draft = fieldMap({ ...state.draft, [field.name]: next }); };
 const intro = step === 0 ? formContext(form.intro_markdown, form.intro, "ask-form-intro") : null;
 if (intro) nodes.push(intro);
 const description = formContext(field.description_markdown, field.description, "ask-form-description");
 nodes.push(header(field.title, `${step + 1} of ${count}`, description));

 // Next: the next field, or back to the review.
 const next = () => {
  const problem = fieldProblem(field, draftOf(field), initial[field.name]!);
  if (problem) { state.shownProblem = field.name; state.version++; input.changed(); return; }
  set(dropEmptyOther(field, draftOf(field)));
  go(state.fromReview ? count : step + 1);
 };

 const options = el("div", "ask-form-options");
 let lastOptionLetter: string | null = null;
 if (field.kind === "choice") {
  // A single choice is a radio group, a list a group of checkboxes (Radix RadioGroup, Checkbox):
  // one tab stop, arrows or letter keys move/pick through the items; nothing moves on by itself,
  // Continue or Enter does.
  const role = field.multi ? "checkbox" : "radio";
  if (!readOnly) {
   options.setAttribute("role", field.multi ? "group" : "radiogroup");
   options.setAttribute("aria-label", fieldQuestion(field));
  }
  const items: { row: HTMLButtonElement; value: string; letter: string }[] = [];
  const item = (row: HTMLButtonElement, value: string, letter: string, checked: boolean, pick: () => void) => {
   row.setAttribute("role", role);
   row.setAttribute("aria-checked", String(checked));
   const letterEl = el("span", "ask-form-letter", letter);
   letterEl.setAttribute("aria-hidden", "true");
   const mark = el("span", `ask-form-mark ${role}`);
   mark.setAttribute("aria-hidden", "true");
   mark.append(symbolNow("checkmark", field.multi ? 11 : 13, field.multi ? "bold" : "semibold"));
   row.prepend(letterEl);
   row.append(mark);
   if (checked && state.pickedMark?.surface === input.surface && state.pickedMark.value === value) {
    state.pickedMark = null;
    if (motionMode() === "full") {
     mark.animate?.(
      [{ transform: "scale(0.82)" }, { transform: "scale(1.12)", offset: 0.6 }, { transform: "scale(1)" }],
      { duration: Math.round((motionSeconds("quick") || 0.15) * 1000), easing: "ease-out" },
     );
    }
   }
   const index = items.push({ row, value, letter }) - 1;
   row.onkeydown = event => {
    if (event.key === "Enter" && !event.isComposing) {
     event.preventDefault();
     if (!field.multi) {
      if (!checked) {
       if (value === "") { pick(); return; }
       set(chooseOption(field, draftOf(field), value));
      }
      next();
     }
     return;
    }
    if (!event.ctrlKey && !event.metaKey && !event.altKey && event.key.length === 1 && /^[a-z]$/i.test(event.key)) {
     const match = items.find(entry => entry.letter === event.key.toUpperCase() && !entry.row.disabled);
     if (match) {
      event.preventDefault();
      match.row.click();
      return;
     }
    }
    const step = event.key === "ArrowDown" || event.key === "ArrowRight" ? 1 : event.key === "ArrowUp" || event.key === "ArrowLeft" ? -1 : 0;
    if (!step) return;
    event.preventDefault();
    for (let at = (index + step + items.length) % items.length; at !== index; at = (at + step + items.length) % items.length) {
     const target = items[at]!;
     if (target.row.disabled) continue;
     if (field.multi) { target.row.focus(); for (const other of items) other.row.setAttribute("tabindex", other === target ? "0" : "-1"); } else target.row.click();
     return;
    }
   };
   row.onclick = event => { event.stopPropagation(); state.focusOption = { surface: input.surface, value }; pick(); };
  };
  const pickOption = (value: string) => { set(chooseOption(field, draftOf(field), value)); state.pickedMark = { surface: input.surface, value }; state.stepDir = 0; state.shownProblem = null; state.version++; input.changed(); };
  const fieldOptions = optionsOf(field);
  fieldOptions.forEach((option, optionIndex) => {
   const letter = optionLetter(optionIndex);
   lastOptionLetter = letter;
   const chosen = !readOnly && draft.options.includes(option.value);
   const text = el("span", "ask-form-option-text");
   text.append(el("span", "ask-form-option-label", option.label));
   if (option.checked) text.append(el("span", "ask-form-recommended", "Recommended"));
   if (readOnly) {
    const row = el("div", "ask-form-option readonly");
    const letterEl = el("span", "ask-form-letter", letter);
    letterEl.setAttribute("aria-hidden", "true");
    row.append(letterEl, text);
    options.append(row);
    return;
   }
   const row = button("ask-form-option", () => {});
   row.setAttribute(ASK_FOCUS_ATTR, ASK_FOCUS.formOption(optionIndex));
   row.disabled = option.disabled === true || input.sending;
   row.append(text);
   item(row, option.value, letter, chosen, () => pickOption(option.value));
   options.append(row);
  });
  if (field.other) {
   const otherLetter = optionLetter(fieldOptions.length);
   lastOptionLetter = otherLetter;
   if (readOnly) {
    const row = el("div", "ask-form-option readonly ghost");
    const letterEl = el("span", "ask-form-letter", otherLetter);
    letterEl.setAttribute("aria-hidden", "true");
    row.append(letterEl, el("span", "ask-form-option-text", "Something else"));
    options.append(row);
   } else if (draft.other === null) {
    const row = button("ask-form-option ghost", () => {});
    row.setAttribute(ASK_FOCUS_ATTR, ASK_FOCUS.formOtherToggle);
    row.disabled = input.sending;
    const text = el("span", "ask-form-option-text");
    text.append(el("span", "ask-form-option-label", "Something else"));
    row.append(text);
    item(row, "", otherLetter, false, () => { set(chooseOther(field, draftOf(field))); state.focusOption = null; state.focusOther = input.surface; state.version++; input.changed(); });
    options.append(row);
   } else {
    // 6B-2: underline-only field aligned strictly to the option-title column (0px delta).
    const other = el("div", "ask-form-option ask-form-other sel");
    const letterEl = el("span", "ask-form-letter", otherLetter);
    letterEl.setAttribute("aria-hidden", "true");
    const fieldWrap = el("div", "ask-form-other-field");
    // One line: herdr types it into omp's Other field, which takes no new lines.
    const box = el("input", "ask-form-input ask-form-other-input");
    box.setAttribute(ASK_FOCUS_ATTR, ASK_FOCUS.formInput);
    box.setAttribute("aria-label", "Something else");
    box.type = "text";
    box.value = draft.other;
    box.placeholder = "Something else…";
    box.disabled = input.sending;
    box.oninput = () => set({ ...draftOf(field), other: box.value });
    box.onkeydown = event => { if (event.key === "Enter" && !event.isComposing) { event.preventDefault(); next(); } };
    fieldWrap.append(box);
    other.onclick = event => {
     if (event.target !== box) box.focus();
    };
    if (field.multi) {
     const toggle = button("ask-form-mark checkbox ask-form-other-remove", () => {
      set(chooseOther(field, draftOf(field)));
      state.version++;
      input.changed();
     });
     toggle.setAttribute("aria-label", "Remove Something else");
     toggle.setAttribute(ASK_FOCUS_ATTR, ASK_FOCUS.formOtherRemove);
     toggle.disabled = input.sending;
     toggle.append(symbolNow("checkmark", 11, "bold"));
     other.append(letterEl, fieldWrap, toggle);
    } else {
     const mark = el("span", "ask-form-mark radio");
     mark.setAttribute("aria-hidden", "true");
     mark.append(symbolNow("checkmark", 13, "semibold"));
     other.append(letterEl, fieldWrap, mark);
    }
    options.append(other);
    if (state.focusOther === input.surface) {
     state.focusOther = null;
     requestAnimationFrame(() => { if (box.isConnected) box.focus(); });
    }
   }
  }
  // One tab stop: the checked item, else the first that can be picked.
  const stop = items.find(({ row }) => row.getAttribute("aria-checked") === "true" && !row.disabled) ?? items.find(({ row }) => !row.disabled);
  for (const entry of items) entry.row.setAttribute("tabindex", entry === stop ? "0" : "-1");
  const picked = state.focusOption;
  if (picked?.surface === input.surface) {
   state.focusOption = null;
   const target = items.find(entry => entry.value === picked.value)?.row;
   if (target) requestAnimationFrame(() => { if (target.isConnected) target.focus(); });
  }
 } else {
  const multiline = field.input_type === "textarea";
  const box = multiline ? el("textarea", "ask-form-input text-input") : el("input", "ask-form-input text-input");
  box.setAttribute(ASK_FOCUS_ATTR, ASK_FOCUS.formInput);
  if (box instanceof HTMLInputElement) {
   // A range is a number box: omp reads it as a number with only the bounds it declares, and a
   // native slider would add the browser's 0–100 and clamp the recommendation (issue #182).
   const type = field.input_type === "range" ? "number" : field.input_type ?? "";
   box.type = ["number", "email", "url", "date", "time", "datetime-local", "month", "week", "tel", "color", "password"].includes(type) ? type : "text";
   if (field.min != null) box.min = String(field.min);
   if (field.max != null) box.max = String(field.max);
  } else box.rows = 3;
  box.value = readOnly ? field.value ?? "" : draft.text;
  box.placeholder = field.placeholder ?? "";
  box.disabled = readOnly || input.sending;
  box.oninput = () => set({ ...draftOf(field), text: box.value });
  if (!multiline) box.onkeydown = event => { if (event.key === "Enter" && !event.isComposing) { event.preventDefault(); next(); } };
  options.append(box);
 }
 nodes.push(options);
 if (readOnly) {
  if (count > 1) {
   const foot = el("div", "ask-form-foot");
   const acts = el("div", "ask-form-foot-actions");
   const back = button("ask-form-link button-plain", () => go(step - 1, false));
   back.setAttribute(ASK_FOCUS_ATTR, ASK_FOCUS.back);
   back.append(symbolNow("chevron.left", 10, "bold"), el("span", "", "Back"));
   back.disabled = step === 0;
   const forward = button("ask-form-link button-plain", () => go(step + 1, false));
   forward.setAttribute(ASK_FOCUS_ATTR, ASK_FOCUS.next);
   forward.append(el("span", "", "Continue"), symbolNow("chevron.right", 10, "bold"));
   forward.disabled = step === count - 1;
   acts.append(back, ...dismissLink(input), forward);
   foot.append(acts);
   nodes.push(foot);
  } else if (input.dismiss) {
   const foot = el("div", "ask-form-foot");
   const acts = el("div", "ask-form-foot-actions");
   acts.append(...dismissLink(input));
   foot.append(acts);
   nodes.push(foot);
  }
  nodes.push(...readOnlyFooter(input));
  return nodes;
 }
 if (state.shownProblem === field.name) {
  const problem = fieldProblem(field, draftOf(field), initial[field.name]!);
  if (problem) nodes.push(el("p", "ask-form-problem", problem));
 }
 // A refused Dismiss (or a send's refusal, seen again on a step) shows where the card is now.
 if (input.problem) nodes.push(problemNode(input.problem.message));
 const foot = el("div", "ask-form-foot");
 const acts = el("div", "ask-form-foot-actions");
 // Nothing moves on when picked: every field confirms with Continue (Done when returning to review).
 const forward = button("ask-form-next", next, state.fromReview ? "Done" : "Continue");
 forward.setAttribute(ASK_FOCUS_ATTR, ASK_FOCUS.next);
 forward.disabled = input.sending;
 acts.append(forward);
 if (step > 0) {
  const back = button("ask-form-link button-plain", () => go(step - 1, false), "Back");
  back.setAttribute(ASK_FOCUS_ATTR, ASK_FOCUS.back);
  back.disabled = input.sending;
  acts.append(back);
 }
 acts.append(...dismissLink(input));
 foot.append(acts, kbdHint(lastOptionLetter));
 nodes.push(foot);
 return nodes;
}

/** Who answered, as the card's check line says it. */
export type AnswerCredit = "you" | "anyone" | { owner: string };

/** The answers the owner's draft gives, worded as omp reports them: shown after a submit herdr
 *  sent but couldn't confirm (sent_unconfirmed), until the transcript's form_answer arrives. */
export function draftAnswers(form: AskForm, draft: FormDraft): AskFormAnswer[] {
 const initial = formDraft(form);
 return form.fields.map(field => ({ name: field.name, question: fieldQuestion(field), answer: fieldAnswer(field, draft[field.name] ?? initial[field.name]!) }));
}

/** The form's context (ChatAskFormCard.context): herdr's Markdown when it sends it, so a table
 *  stays a table and a bold label stays bold, drawn in the form's dim context tone; else the plain
 *  text older servers send. */
function formContext(md: string | null | undefined, plain: string | null | undefined, cls: string): HTMLElement | null {
 if (md) {
  const node = markdown(md);
  node.classList.add(cls, "ask-form-context");
  return node;
 }
 return plain ? el("p", cls, plain) : null;
}
/** The answered form: the intro, "You answered 6 of 6", and each answered question with its full
 *  answer (iPhone B-done). `sent`: herdr typed the answers but hasn't seen omp's result yet. */
export function askFormAnswered(form: AskForm | null, answers: AskFormAnswer[], status: AskFormStatus | null, credit: AnswerCredit, sent = false): HTMLElement[] {
 const nodes: HTMLElement[] = [];
 const rawIntro = form?.intro ?? "";
 const intro = rawIntro.trim();
 if (intro) nodes.push(el("p", "ask-form-answered-intro", rawIntro));
 const introKey = intro.replace(/\s+/g, " ");
 const total = form?.fields.length || answers.length;
 const given = answers.filter(answer => answer.answer.trim() !== "");
 const head = el("p", "ask-form-answered-head");
 if (sent) head.append(symbolNow("checkmark", 12, "semibold"), el("span", "", "Sent"));
 else if (status === "timed_out" && !given.length) head.append(el("span", "", "Timed out without an answer"));
 else if (status === "cancelled" && !given.length) head.append(el("span", "", "Cancelled"));
 else {
  const who = credit === "you" ? "You answered" : credit === "anyone" ? "Answered" : `${credit.owner} answered`;
  head.append(symbolNow("checkmark", 12, "semibold"), el("span", "", `${who} ${given.length} of ${total}`));
 }
 nodes.push(head);
 answers.forEach((answer, index) => {
  if (!answer.answer.trim()) return;
  const question = (answer.question ?? "").trim();
  const row = el("p", "ask-form-answered-row");
  row.title = question ? `${question}: ${answer.answer}` : answer.answer;
  const body = el("span", "ask-form-answered-body");
  if (question && (total > 1 || question.replace(/\s+/g, " ") !== introKey)) {
   body.append(el("span", "ask-form-answered-question", question));
  }
  body.append(el("span", "ask-form-answered-text", answer.answer));
  row.append(el("span", "ask-form-answered-number", String(index + 1)), body);
  nodes.push(row);
 });
 return nodes;
}

/** Under a form this viewer can't fill here: whom a waiting guest waits for, or the way to answer
 *  in the Terminal; and a refused Dismiss or send either way, since Dismiss still shows while
 *  waiting (herdrup#782, #787). */
function readOnlyFooter(input: AskFormCardInput): HTMLElement[] {
 const problem = input.problem ? [problemNode(input.problem.message)] : [];
 if (input.waiting === null) {
  const terminal = button("chat-question-terminal", input.terminal, "Answer in Terminal");
  terminal.setAttribute(ASK_FOCUS_ATTR, ASK_FOCUS.terminal);
  return [...problem, terminal];
 }
 const line = el("p", "chat-question-waiting");
 line.append(el("span", "chat-question-waiting-dot"), el("span", "", `WAITING FOR ${input.waiting.toUpperCase()} TO ANSWER`));
 return [line, ...problem];
}

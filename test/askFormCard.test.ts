import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, test } from "bun:test";
import postcss from "postcss";
import { askFormAnswered, askFormCard, askFormState } from "../src/askFormCard";
import type { AskForm, AskFormAnswer } from "../src/askFormModel";
import { FakeDocument, FakeElement } from "./fakeDom";

const interactionCSS = postcss.parse(readFileSync(new URL("../src/interaction.css", import.meta.url), "utf8"));

function normalizeSelector(selector: string): string {
 return selector.trim().replace(/\s+/g, " ");
}

function declsFor(selector: string): Map<string, string> {
 const want = normalizeSelector(selector);
 const decls = new Map<string, string>();
 interactionCSS.walkRules(rule => {
  const parts = rule.selector.split(",").map(normalizeSelector);
  if (!parts.includes(want)) return;
  rule.walkDecls(decl => {
   decls.set(decl.prop.toLowerCase(), decl.value.trim());
  });
 });
 return decls;
}

function expectUnclampedWrapping(selector: string) {
 const decls = declsFor(selector);
 expect(decls.size).toBeGreaterThan(0);
 expect(decls.get("-webkit-line-clamp")).toBeUndefined();
 expect(decls.get("line-clamp")).toBeUndefined();
 expect(decls.get("text-overflow")).not.toBe("ellipsis");
 expect(decls.get("overflow")).not.toBe("hidden");
 expect(decls.get("display")).not.toBe("-webkit-box");
 expect(decls.get("white-space")).toBe("pre-wrap");
 expect(decls.get("overflow-wrap")).toBe("anywhere");
 return decls;
}

const G = globalThis as Record<string, unknown>;
const saved: Record<string, unknown> = {};

function renderAnswered(form: AskForm | null, answers: AskFormAnswer[]) {
 const host = document.createElement("section") as unknown as FakeElement;
 host.append(...(askFormAnswered(form, answers, "answered", "you") as unknown as FakeElement[]));
 return host;
}

function byClass(root: FakeElement, cls: string): FakeElement[] {
 return root.all().filter(node => node.classList.contains(cls));
}

beforeEach(() => {
 const doc = new FakeDocument();
 const globals: Record<string, unknown> = {
  document: doc,
  HTMLButtonElement: class {},
  HTMLInputElement: class {},
  devicePixelRatio: 1,
  requestAnimationFrame: (fn: () => void) => { fn(); return 0; },
  mygo: { callWith(method: string, args: unknown[]) { return this.call(method, ...args); }, call: () => new Promise(() => {}) },
 };
 for (const [k, v] of Object.entries(globals)) {
  saved[k] = G[k];
  G[k] = v;
 }
});

afterEach(() => {
 for (const [k, v] of Object.entries(saved)) G[k] = v;
});

test("askFormAnswered with no intro renders the question and full answer visibly", () => {
 const form: AskForm = {
  intro: null,
  fields: [{ name: "target", kind: "choice", title: "Where should we deploy?" }],
 };
 const answers: AskFormAnswer[] = [
  { name: "target", question: "Where should we deploy?", answer: "Production\nwith canary rollout" },
 ];
 const card = renderAnswered(form, answers);
 expect(byClass(card, "ask-form-answered-intro")).toHaveLength(0);
 expect(byClass(card, "ask-form-answered-head")[0]?.text()).toBe("You answered 1 of 1");
 const rows = byClass(card, "ask-form-answered-row");
 expect(rows).toHaveLength(1);
 expect(rows[0]!.title).toBe("Where should we deploy?: Production\nwith canary rollout");
 expect(byClass(rows[0]!, "ask-form-answered-number").map(n => n.text())).toEqual(["1"]);
 expect(byClass(rows[0]!, "ask-form-answered-question").map(n => n.text())).toEqual(["Where should we deploy?"]);
 expect(byClass(rows[0]!, "ask-form-answered-text").map(n => n.text())).toEqual(["Production\nwith canary rollout"]);

 // Transcripts that carry form_answer without form still display the question visibly.
 const withoutForm = renderAnswered(null, answers);
 expect(byClass(withoutForm, "ask-form-answered-question").map(n => n.text())).toEqual(["Where should we deploy?"]);
 expect(byClass(withoutForm, "ask-form-answered-text").map(n => n.text())).toEqual(["Production\nwith canary rollout"]);
});

test("multi-question askFormAnswered renders every answered question and answer visibly", () => {
 const form: AskForm = {
  intro: "Release checklist",
  fields: [
   { name: "env", kind: "choice", title: "Target environment?" },
   { name: "notes", kind: "text", title: "Optional notes" },
   { name: "rollback", kind: "text", title: "Rollback plan?" },
  ],
 };
 const answers: AskFormAnswer[] = [
  { name: "env", question: "Target environment?", answer: "Production" },
  { name: "notes", question: "Optional notes", answer: "   " },
  { name: "rollback", question: "Rollback plan?", answer: "Revert tag and notify ops" },
 ];
 const card = renderAnswered(form, answers);
 expect(byClass(card, "ask-form-answered-intro").map(n => n.text())).toEqual(["Release checklist"]);
 expect(byClass(card, "ask-form-answered-head")[0]?.text()).toBe("You answered 2 of 3");
 const rows = byClass(card, "ask-form-answered-row");
 expect(rows).toHaveLength(2);
 expect(byClass(card, "ask-form-answered-number").map(n => n.text())).toEqual(["1", "3"]);
 expect(byClass(card, "ask-form-answered-question").map(n => n.text())).toEqual(["Target environment?", "Rollback plan?"]);
 expect(byClass(card, "ask-form-answered-text").map(n => n.text())).toEqual(["Production", "Revert tag and notify ops"]);
 expect(rows.map(r => r.title)).toEqual([
  "Target environment?: Production",
  "Rollback plan?: Revert tag and notify ops",
 ]);
});

test("askFormAnswered avoids duplicating form.intro while showing distinct row questions", () => {
 const exact = renderAnswered(
  { intro: "Which database?", fields: [{ name: "db", kind: "choice", title: "Which database?" }] },
  [{ name: "db", question: "Which database?", answer: "Postgres" }],
 );
 expect(byClass(exact, "ask-form-answered-intro").map(n => n.text())).toEqual(["Which database?"]);
 expect(byClass(exact, "ask-form-answered-question")).toHaveLength(0);
 expect(byClass(exact, "ask-form-answered-text").map(n => n.text())).toEqual(["Postgres"]);
 expect(byClass(exact, "ask-form-answered-row")[0]!.title).toBe("Which database?: Postgres");

 const wrapped = renderAnswered(
  { intro: "Pick target\nenv", fields: [{ name: "env", kind: "choice", title: "Pick target env" }, { name: "mode", kind: "choice", title: "Rollout mode?" }] },
  [
   { name: "env", question: "Pick target env", answer: "Staging" },
   { name: "mode", question: "Rollout mode?", answer: "Canary" },
   { name: "extra", question: "   ", answer: "No question label" },
  ],
 );
 const rows = byClass(wrapped, "ask-form-answered-row");
 expect(rows).toHaveLength(3);
 expect(byClass(rows[0]!, "ask-form-answered-question").map(n => n.text())).toEqual(["Pick target env"]);
 expect(byClass(rows[1]!, "ask-form-answered-question").map(n => n.text())).toEqual(["Rollout mode?"]);
 expect(byClass(rows[2]!, "ask-form-answered-question")).toHaveLength(0);
 expect(rows[2]!.title).toBe("No question label");
});

test("plain chat question options and text wrap fully without line clamping", () => {
 const option = declsFor(".chat-question-option");
 expect(option.get("box-sizing")).toBe("border-box");
 expect(option.get("padding")).toBe("10px 16px");
 expect(option.get("border-radius")).toBe("12px");
 expect(option.get("overflow")).not.toBe("hidden");

 const optionText = expectUnclampedWrapping(".chat-question-option > span");
 expect(optionText.get("min-width")).toBe("0");

 expectUnclampedWrapping(".chat-question-title");
 expectUnclampedWrapping(".chat-question-answer");
});

test("askFormCard choice options render full labels and wrap unwrapped tokens", () => {
 const longOption = "Option A — deploy with full verification across staging and production clusters before switching traffic";
 const tokenOption = "https://example.invalid/releases/very_long_unbroken_deployment_identifier_without_any_spaces_20261130";
 const form: AskForm = {
  intro: null,
  fields: [{
   name: "rollout",
   kind: "choice",
   title: "Which rollout strategy should we use for this release?",
   description: "Compare the full candidate options carefully.",
   options: [
    { value: "a", label: longOption, checked: true },
    { value: "b", label: tokenOption },
   ],
  }],
 };
 const host = document.createElement("section") as unknown as FakeElement;
 host.append(...(askFormCard({
  form,
  state: askFormState(form),
  answerable: true,
  waiting: null,
  sending: false,
  problem: null,
  surface: "chat",
  changed() {},
  submit() {},
  terminal() {},
  dismiss: null,
 }) as unknown as FakeElement[]));

 expect(byClass(host, "ask-form-option-label").map(n => n.text())).toEqual([longOption, tokenOption]);

 const option = expectUnclampedWrapping(".chat-question .ask-form-option");
 expect(option.get("box-sizing")).toBe("border-box");
 const label = expectUnclampedWrapping(".ask-form-option-label");
 expect(label.get("min-width")).toBe("0");
 expectUnclampedWrapping(".ask-form-title");
 expectUnclampedWrapping(".ask-form-description");
});

test("askFormCard review step renders full questions and answers without clipping", () => {
 const longQuestion = "Should we keep the existing database pool limits or raise them for the peak batch import window?";
 const longAnswer = "Raise pool limits to 64 connections during the peak window\nand revert automatically once the import finishes https://example.invalid/runbooks/pool_limits_20261130";
 const form: AskForm = {
  intro: null,
  fields: [{
   name: "pool",
   kind: "text",
   title: longQuestion,
   value: longAnswer,
  }],
 };
 const state = askFormState(form);
 state.step = form.fields.length;
 const host = document.createElement("section") as unknown as FakeElement;
 host.append(...(askFormCard({
  form,
  state,
  answerable: true,
  waiting: null,
  sending: false,
  problem: null,
  surface: "chat",
  changed() {},
  submit() {},
  terminal() {},
  dismiss: null,
 }) as unknown as FakeElement[]));

 expect(byClass(host, "ask-form-review-question").map(n => n.text())).toEqual([longQuestion]);
 expect(byClass(host, "ask-form-review-answer").map(n => n.text())).toEqual([longAnswer]);

 expectUnclampedWrapping(".ask-form-review-question");
 expectUnclampedWrapping(".ask-form-review-answer");
});

test("askFormCard retryable terminal problem keeps Retry alongside Answer in Terminal and preserves draft", () => {
 const form: AskForm = {
  intro: null,
  fields: [{
   name: "target",
   kind: "choice",
   title: "Where should we deploy?",
   options: [
    { value: "staging", label: "Staging", checked: true },
    { value: "prod", label: "Production" },
   ],
  }],
 };
 const state = askFormState(form);
 state.draft = { target: { options: ["prod"], other: null, text: "" } };
 state.step = form.fields.length;
 const submitted: unknown[] = [];
 let terminalClicks = 0;
 const problem = { message: "The question isn't visible in the Terminal right now. Retry or answer in the Terminal.", offersTerminal: true, retryable: true };

 const render = (sending: boolean) => {
  const host = document.createElement("section") as unknown as FakeElement;
  host.className = "chat-question ask-form";
  host.append(...(askFormCard({
   form,
   state,
   answerable: true,
   waiting: null,
   sending,
   problem,
   surface: "chat",
   changed() {},
   submit(values) { submitted.push(values); },
   terminal() { terminalClicks++; },
   dismiss: null,
  }) as unknown as FakeElement[]));
  return host;
 };

 const card = render(false);
 const note = byClass(card, "chat-question-problem")[0];
 expect(note?.text()).toBe(problem.message);
 expect(note?.getAttribute("role")).toBe("status");
 const actions = byClass(card, "chat-question-actions")[0];
 expect(actions).toBeDefined();
 const retry = byClass(actions!, "ask-form-submit")[0]!;
 const terminal = byClass(actions!, "chat-question-terminal")[0]!;
 expect(retry.text()).toBe("Retry");
 expect(retry.disabled).toBe(false);
 expect(terminal.text()).toBe("Answer in Terminal");

 retry.click();
 expect(submitted).toEqual([{ target: { options: ["prod"] } }]);
 terminal.click();
 expect(terminalClicks).toBe(1);

 const sendingCard = render(true);
 const busy = byClass(sendingCard, "ask-form-submit")[0]!;
 expect(busy.disabled).toBe(true);
 expect(busy.getAttribute("aria-busy")).toBe("true");
 expect(busy.querySelector(".spinner")).not.toBeNull();
 expect(busy.text()).toContain("Sending…");
 expect(byClass(sendingCard, "chat-question-terminal")).toHaveLength(1);

 const actionDecls = declsFor(".chat-question-actions");
 expect(actionDecls.get("display")).toBe("flex");
 expect(actionDecls.get("flex-wrap")).toBe("wrap");
});

test("askFormCard distinguishes retryable submit errors from non-retryable terminal-only errors", () => {
 const form: AskForm = {
  intro: null,
  fields: [{ name: "name", kind: "text", title: "Project name", value: "Default" }],
 };
 const state = askFormState(form);
 state.step = form.fields.length;

 const renderWith = (answerable: boolean, problem: { message: string; offersTerminal: boolean; retryable?: boolean } | null) => {
  const host = document.createElement("section") as unknown as FakeElement;
  host.append(...(askFormCard({
   form,
   state,
   answerable,
   waiting: null,
   sending: false,
   problem,
   surface: "sheet",
   changed() {},
   submit() {},
   terminal() {},
   dismiss: null,
  }) as unknown as FakeElement[]));
  return host;
 };

 // Non-retryable terminal-only problem (e.g., ask_unsupported): no Retry button.
 const unsupported = renderWith(true, { message: "This form can't be answered from the chat.", offersTerminal: true, retryable: false });
 expect(byClass(unsupported, "chat-question-problem")[0]?.getAttribute("role")).toBe("status");
 expect(byClass(unsupported, "ask-form-submit")).toHaveLength(0);
 expect(byClass(unsupported, "chat-question-terminal").map(n => n.text())).toEqual(["Answer in Terminal"]);

 // Read-only form (e.g., unsupported controls or browse mode): no Retry button.
 const readOnly = renderWith(false, { message: "This form can't be answered from the chat.", offersTerminal: true, retryable: false });
 expect(byClass(readOnly, "ask-form-submit")).toHaveLength(0);
 expect(byClass(readOnly, "chat-question-terminal").map(n => n.text())).toEqual(["Answer in Terminal"]);

 // Retryable chat-only problem (e.g., network error): Retry button without Answer in Terminal.
 const network = renderWith(true, { message: "Couldn't reach the agent. Try again.", offersTerminal: false, retryable: true });
 expect(byClass(network, "ask-form-submit").map(n => n.text())).toEqual(["Retry"]);
 expect(byClass(network, "chat-question-terminal")).toHaveLength(0);

 // Dismiss refusal: keeps Submit label (submit has not failed).
 const dismissRefused = renderWith(true, { message: "Couldn't dismiss: busy", offersTerminal: false, retryable: false });
 expect(byClass(dismissRefused, "ask-form-submit").map(n => n.text())).toEqual(["Submit"]);
 expect(byClass(dismissRefused, "chat-question-terminal")).toHaveLength(0);
});

test("paired ask-form-submit inside chat-question-actions resolves to width: auto over standalone width: 100%", () => {
 type Spec = [number, number, number];
 const specificity = (selector: string): Spec => {
  const ids = (selector.match(/#[\w-]+/g) ?? []).length;
  const classes = (selector.match(/\.[\w-]+|\[[^\]]+\]|:(?!not\(|is\(|where\()[\w-]+/g) ?? []).length;
  const cleaned = selector.replace(/#[\w-]+|\.[-\w]+|\[[^\]]+\]|:[-\w]+(?:\([^)]*\))?/g, " ");
  const tags = (cleaned.match(/\b[a-z][a-z0-9-]*\b/gi) ?? []).length;
  return [ids, classes, tags];
 };
 const compareSpec = (a: Spec, b: Spec) => (a[0] - b[0]) || (a[1] - b[1]) || (a[2] - b[2]);

 // Matches simple ancestor/child class-chain selectors against a concrete element chain.
 const matchesChain = (selector: string, chain: string[][]): boolean => {
  const tokens = selector.trim().replace(/\s*>\s*/g, " > ").split(/\s+/);
  const parts: { cls: string[]; direct: boolean }[] = [];
  let direct = false;
  for (const token of tokens) {
   if (token === ">") { direct = true; continue; }
   if (!/^(?:\.[\w-]+)+$/.test(token)) return false;
   parts.push({ cls: token.slice(1).split("."), direct });
   direct = false;
  }
  if (!parts.length) return false;
  const hasAll = (have: string[], want: string[]) => want.every(c => have.includes(c));
  const matchAt = (pIdx: number, cIdx: number): boolean => {
   const part = parts[pIdx]!;
   if (!hasAll(chain[cIdx]!, part.cls)) return false;
   if (pIdx === 0) return true;
   if (part.direct) return cIdx > 0 && matchAt(pIdx - 1, cIdx - 1);
   for (let next = cIdx - 1; next >= 0; next--) if (matchAt(pIdx - 1, next)) return true;
   return false;
  };
  return matchAt(parts.length - 1, chain.length - 1);
 };

 const resolvedProp = (chain: string[][], prop: string): string | undefined => {
  let best: { spec: Spec; order: number; value: string } | null = null;
  let order = 0;
  interactionCSS.walkRules(rule => {
   const selectors = rule.selector.split(",").map(normalizeSelector);
   const matched = selectors.filter(s => matchesChain(s, chain));
   if (!matched.length) return;
   const topSpec = matched.map(specificity).reduce((a, b) => compareSpec(a, b) >= 0 ? a : b);
   rule.walkDecls(decl => {
    if (decl.prop.toLowerCase() !== prop) return;
    order++;
    if (!best || compareSpec(topSpec, best.spec) >= 0) {
     best = { spec: topSpec, order, value: decl.value.trim() };
    }
   });
  });
  return (best as { value: string } | null)?.value;
 };

 const standaloneSubmit = [["agent-detail"], ["chat-question", "ask-form"], ["ask-form-submit"]];
 const pairedSubmit = [["agent-detail"], ["chat-question", "ask-form"], ["chat-question-actions"], ["ask-form-submit"]];
 const pairedLegacyRetry = [["agent-detail"], ["chat-question"], ["chat-question-actions"], ["chat-question-retry"]];

 expect(resolvedProp(standaloneSubmit, "width")).toBe("100%");
 expect(resolvedProp(pairedSubmit, "width")).toBe("auto");
 expect(resolvedProp(pairedSubmit, "flex")).toBe("1 1 auto");
 expect(resolvedProp(pairedLegacyRetry, "width")).toBe("auto");
 expect(resolvedProp(pairedLegacyRetry, "flex")).toBe("1 1 auto");
});

test("6B-2 askFormCard renders lettered rows, underline-only Something else input that submits text, and keyboard hints", () => {
 const form: AskForm = {
  intro: null,
  fields: [{
   name: "direction",
   kind: "choice",
   title: "What should I make next?",
   options: [
    { value: "game", label: "A small game" },
    { value: "chart", label: "A chart or dashboard" },
   ],
   other: true,
  }],
 };
 const state = askFormState(form);
 const submitted: unknown[] = [];

 const render = () => {
  const host = document.createElement("section") as unknown as FakeElement;
  host.className = "chat-question ask-form";
  host.append(...(askFormCard({
   form,
   state,
   answerable: true,
   waiting: null,
   sending: false,
   problem: null,
   surface: "chat",
   changed() {},
   submit(values) { submitted.push(values); },
   terminal() {},
   dismiss: () => {},
  }) as unknown as FakeElement[]));
  return host;
 };

 const step1 = render();
 expect(byClass(step1, "ask-form-step")[0]?.text()).toBe("1 of 1");
 expect(byClass(step1, "ask-form-letter").map(n => n.text())).toEqual(["A", "B", "C"]);
 expect(byClass(step1, "ask-form-next")[0]?.text()).toBe("Continue");
 expect(byClass(step1, "ask-form-dismiss")[0]?.text()).toBe("Dismiss");
 expect(byClass(step1, "ask-form-kbd-hint")[0]?.text()).toContain("A–C");

 // Pick "Something else" (row C) and re-render.
 const otherToggle = byClass(step1, "ask-form-option").find(n => n.getAttribute("data-ask-focus") === "form-other-toggle")!;
 otherToggle.click();
 const withOther = render();
 const otherInput = byClass(withOther, "ask-form-other-input")[0]!;
 expect(otherInput.classList.contains("text-input")).toBe(false);
 expect(otherInput.classList.contains("ask-form-input")).toBe(true);
 expect(byClass(withOther, "ask-form-other-field")).toHaveLength(1);

 // Type custom text and advance via Continue -> Review -> Submit.
 otherInput.value = "A keyboard-first pomodoro timer";
 otherInput.dispatchEvent(new Event("input"));
 byClass(withOther, "ask-form-next")[0]!.click();
 expect(state.step).toBe(1);

 const review = render();
 expect(byClass(review, "ask-form-review-answer")[0]?.text()).toBe("Other: A keyboard-first pomodoro timer");
 byClass(review, "ask-form-submit")[0]!.click();
 expect(submitted).toEqual([{ direction: { options: [], other: "A keyboard-first pomodoro timer" } }]);
});

test("Enter on an unpicked single-choice option picks it before continuing, and on Something else opens the input", () => {
 const form: AskForm = {
  intro: null,
  fields: [{
   name: "mode",
   kind: "choice",
   title: "Pick a mode",
   required: true,
   other: true,
   options: [
    { value: "fast", label: "Fast" },
    { value: "safe", label: "Safe" },
   ],
  }],
 };
 const state = askFormState(form);
 const render = () => {
  const host = document.createElement("section") as unknown as FakeElement;
  host.append(...(askFormCard({
   form,
   state,
   answerable: true,
   waiting: null,
   sending: false,
   problem: null,
   surface: "chat",
   changed() {},
   submit() {},
   terminal() {},
   dismiss: null,
  }) as unknown as FakeElement[]));
  return host;
 };

 const step1 = render();
 const rows = byClass(step1, "ask-form-option");
 const otherRow = rows.find(n => n.getAttribute("data-ask-focus") === "form-other-toggle")!;
 otherRow.onkeydown?.({ key: "Enter", isComposing: false, preventDefault() {} } as KeyboardEvent);
 expect(state.step).toBe(0);
 expect(state.draft.mode?.other).toBe("");

 // Reset to unpicked and press Enter on the first regular option.
 state.draft = {};
 const fresh = render();
 const firstOption = byClass(fresh, "ask-form-option")[0]!;
 firstOption.onkeydown?.({ key: "Enter", isComposing: false, preventDefault() {} } as KeyboardEvent);
 expect(state.draft.mode?.options).toEqual(["fast"]);
 expect(state.step).toBe(1);

 // An option may have an empty value: it is an answer like any other.
 form.fields[0]!.options![0]!.value = "";
 state.draft = {}; state.step = 0;
 byClass(render(), "ask-form-option")[0]!.onkeydown?.({ key: "Enter", isComposing: false, preventDefault() {} } as KeyboardEvent);
 expect(state.draft.mode?.options).toEqual([""]);
 expect(state.step).toBe(1);
});

test("askFormAnswered keeps row question titles on multi-field forms even when one matches intro", () => {
 const form: AskForm = {
  intro: "Who approves this release?",
  fields: [
   { name: "env", kind: "text", title: "Target environment" },
   { name: "approver", kind: "text", title: "Who approves this release?" },
  ],
 };
 const nodes = askFormAnswered(form, [
  { name: "env", question: "Target environment", answer: "Production" },
  { name: "approver", question: "Who approves this release?", answer: "Release lead" },
 ], "answered", "you");
 const host = document.createElement("div") as unknown as FakeElement;
 host.append(...(nodes as unknown as FakeElement[]));
 expect(byClass(host, "ask-form-answered-question").map(n => n.text())).toEqual([
  "Target environment",
  "Who approves this release?",
 ]);
});

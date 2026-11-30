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
  mygo: { call: () => new Promise(() => {}) },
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
 expect(byClass(rows[0]!, "ask-form-answered-question")).toHaveLength(0);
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

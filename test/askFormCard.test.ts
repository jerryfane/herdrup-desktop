import { afterEach, beforeEach, expect, test } from "bun:test";
import { askFormAnswered } from "../src/askFormCard";
import type { AskForm, AskFormAnswer } from "../src/askFormModel";
import { FakeDocument, FakeElement } from "./fakeDom";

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

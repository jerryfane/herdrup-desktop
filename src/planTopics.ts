// The to-do by topic (owner 2026-12-30, his pick 2): each topic with how much of it is left, only
// the one the agent works on open. What is finished stays behind a line. The iPhone app draws the
// same.
import { planDone, type PlanItem } from "./interactionModel";
import { animateHeight, motionMode } from "./motion";

export interface PlanTopic {
 /** Empty for tasks without a topic. */
 name: string;
 left: PlanItem[];
 done: PlanItem[];
 /** The agent works on it: a task in it is in progress, else its first task is the next one. */
 current: boolean;
}
/** The topics in the order of their first task. */
export function planTopics(items: readonly PlanItem[]): PlanTopic[] {
 const topics = new Map<string, PlanTopic>();
 for (const item of items) {
  const name = item.phase?.trim() ?? "";
  let topic = topics.get(name);
  if (!topic) topics.set(name, topic = { name, left: [], done: [], current: false });
  (planDone(item) ? topic.done : topic.left).push(item);
 }
 const all = [...topics.values()];
 const current = all.find(topic => topic.left.some(item => item.status === "in_progress")) ?? all.find(topic => topic.left.length);
 if (current) current.current = true;
 return all;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text?: string): HTMLElementTagNameMap[K] {
 const node = document.createElement(tag);
 if (className) node.className = className;
 if (text !== undefined) node.textContent = text;
 return node;
}
/** What the reader opened or closed himself, by topic; anything else is as the agent works. */
const choices = new WeakMap<HTMLElement, Map<string, boolean>>();
const progress = new WeakMap<HTMLElement, Map<string, number>>();
const STATES: Record<string, string> = { completed: "Done", in_progress: "In progress", blocked: "Blocked" };

/** Draws into `previous` when it is the same session's: what the reader opened stays, and so does the
 *  line the keyboard stands on. */
export function renderPlanTopics(items: readonly PlanItem[], session: string, previous: HTMLElement | null): HTMLElement {
 const signature = JSON.stringify([session, items]);
 if (previous?.dataset.signature === signature) return previous;
 const same = previous?.dataset.session === session ? previous : null, card = same ?? el("section", "chat-plan chat-message");
 card.dataset.signature = signature; card.dataset.session = session;
 const chosen = (same && choices.get(same)) ?? new Map<string, boolean>(), shares = (same && progress.get(same)) ?? new Map<string, number>();
 choices.set(card, chosen); progress.set(card, shares);
 const topics = planTopics(items);
 const going = topics.filter(topic => topic.left.length), finished = topics.filter(topic => !topic.left.length);
 // A finished topic draws no bar, but it can get another task: that bar shrinks from full.
 for (const topic of finished) shares.set(topic.name, 100);
 const isOpen = (key: string, usual = false) => chosen.get(key) ?? usual;
 const toggle = (key: string, className: string, open: boolean, label: string): HTMLButtonElement => {
  const press = el("button", className);
  press.type = "button"; press.dataset.key = key;
  press.setAttribute("aria-expanded", String(open)); press.setAttribute("aria-label", label);
  press.onclick = () => {
   const from = card.getBoundingClientRect().height;
   chosen.set(key, !open); draw(); animateHeight(card, from, "quick");
  };
  return press;
 };
 const chevron = () => { const mark = el("span", "chat-quiet-chevron"); mark.setAttribute("aria-hidden", "true"); return mark; };
 const task = (item: PlanItem): HTMLElement => {
  const state = planDone(item) ? "completed" : item.status ?? "unknown", row = el("div", "chat-plan-row"), mark = el("span", "chat-plan-mark");
  row.dataset.state = state; row.setAttribute("role", "group"); row.setAttribute("aria-label", `${item.text}: ${STATES[state] ?? "Pending"}`);
  mark.setAttribute("aria-hidden", "true");
  row.append(mark, el("span", "chat-plan-text", item.text)); return row;
 };
 const fold = (key: string, text: string, rows: () => HTMLElement[]): HTMLElement[] => {
  const open = isOpen(key), line = toggle(key, "chat-plan-more", open, text);
  line.append(el("span", "", text), chevron());
  return open ? [line, ...rows()] : [line];
 };
 const tasks = (topic: PlanTopic): HTMLElement[] =>
  [...topic.left.map(task), ...topic.done.length ? fold(`done/${topic.name}`, `${topic.done.length} done`, () => topic.done.map(task)) : []];
 const section = (topic: PlanTopic, only: boolean): HTMLElement => {
  const box = el("div", "chat-plan-topic"), left = topic.left.length, all = left + topic.done.length;
  // Tasks without a topic need no line of their own unless topics stand beside them.
  if (only && !topic.name) { box.append(...tasks(topic)); return box; }
  const name = topic.name || "Other", open = isOpen(`topic/${topic.name}`, topic.current);
  const head = toggle(`topic/${topic.name}`, "chat-plan-heading", open, `${name}, ${left} of ${all} left`);
  const bar = el("span", "chat-plan-progress"), fill = el("span", "chat-plan-progress-fill");
  const share = Math.round(topic.done.length / all * 100), was = shares.get(topic.name);
  shares.set(topic.name, share);
  fill.style.width = `${share}%`;
  if (was !== undefined && was !== share && motionMode() !== "still") {
   fill.style.width = `${was}%`;
   requestAnimationFrame(() => { fill.style.width = `${share}%`; });
  }
  bar.append(fill);
  head.append(chevron(), el("b", "", name), bar, el("span", "chat-plan-left", `${left} left`));
  box.append(head);
  if (open) box.append(...tasks(topic));
  return box;
 };
 const draw = () => {
  const parts = going.map(topic => section(topic, topics.length === 1));
  if (!going.length) parts.push(el("p", "chat-plan-all", items.length === 1 ? "The task is done" : `All ${items.length} tasks done`));
  if (finished.length) {
   const box = el("div", "chat-plan-topic");
   const rows = () => finished.flatMap(topic => [...topic.name ? [el("p", "chat-plan-phase", topic.name)] : [], ...topic.done.map(task)]);
   box.append(...fold("finished", going.length ? `${finished.length} finished ${finished.length === 1 ? "topic" : "topics"}` : "Show them", rows));
   parts.push(box);
  }
  // Every button is drawn anew; focus moves to its replacement (#132), or from a line that is gone
  // to its topic, and from a topic that is now finished to the line that holds it.
  const buttons = () => [...card.querySelectorAll<HTMLElement>("button")];
  const held = buttons().find(button => button === document.activeElement)?.dataset.key;
  card.replaceChildren(...parts);
  if (held === undefined) return;
  const drawn = buttons();
  const next = [held, held.replace(/^done\//, "topic/"), "finished"].map(key => drawn.find(button => button.dataset.key === key)).find(Boolean) ?? drawn[0];
  next?.focus({ preventScroll: true });
 };
 draw(); return card;
}

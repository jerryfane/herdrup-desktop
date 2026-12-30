// The line above the text box (owner 2026-12-29, design S1): what the agent is doing in one line;
// a tap opens its to-do, reviews, checks and helpers above it. It replaces those cards in the chat.
import { ciCheckIsFinished, ciCheckStatus, planDone, reviewIsFinished, type PlanItem, type TranscriptCiCheck, type TranscriptReview, type TranscriptSubagent } from "./interactionModel";
import { chatMoves } from "./chatMotion";
import { placeRows } from "./chatTail";
import { motionMode, SPEC } from "./motion";

export interface ChatStatusFacts {
 working: boolean;
 /** A question waits for the reader. */
 asking: boolean;
 plan: PlanItem[];
 agents: readonly TranscriptSubagent[];
 reviews: readonly TranscriptReview[];
 checks: readonly TranscriptCiCheck[];
}
export interface ChatStatusLine { dot: "working" | "waiting" | "done" | "idle"; text: string; count: string }

const counted = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
const listed = (parts: string[]) => parts.length < 2 ? parts.join("") : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;

/** The line's words, null when there is nothing to open: the current to-do first, else what still
 *  runs, else what there is. A failed check is always named, since its card is out of sight. */
export function chatStatusLine(facts: ChatStatusFacts): ChatStatusLine | null {
 const { plan, agents, reviews, checks } = facts;
 if (!plan.length && !agents.length && !reviews.length && !checks.length) return null;
 const done = plan.filter(planDone).length;
 const next = plan.find(item => item.status === "in_progress") ?? plan.find(item => !planDone(item));
 // A check still running names its failed jobs at once, as its own card does.
 const failed = checks.filter(check => ciCheckStatus(check.status) === "failed" || (check.failed ?? 0) > 0).length;
 const count = [plan.length ? `${done} of ${plan.length}` : "", failed ? `${counted(failed, "check")} failed` : ""].filter(Boolean).join(" · ");
 if (facts.asking) return { dot: "waiting", text: "Waiting for your answer", count };
 if (next) return { dot: facts.working ? "working" : "idle", text: next.text, count };
 const parts = (a: number, r: number, c: number) => [a ? counted(a, "helper") : "", r ? counted(r, "review") : "", c ? counted(c, "check") : ""].filter(Boolean);
 const running = parts(agents.filter(agent => agent.status === "running").length,
  reviews.filter(review => !reviewIsFinished(review)).length,
  // An unknown check is not known to run; its own row says so.
  checks.filter(check => !ciCheckIsFinished(check) && ciCheckStatus(check.status) !== "unknown").length);
 if (running.length) return { dot: "working", text: `${listed(running)} running`, count };
 if (plan.length) return { dot: "done", text: "All done", count };
 return { dot: "idle", text: listed(parts(agents.length, reviews.length, checks.length)), count };
}

/** The line and its board. The chat's own card renderers fill `board` (they find their earlier
 *  card in it), so a card keeps its focus, folds and ticking times whether the board is open. */
export class ChatStatus {
 readonly line = document.createElement("button");
 readonly board = document.createElement("div");
 private readonly dot = document.createElement("span");
 private readonly text = document.createElement("span");
 private readonly count = document.createElement("span");
 private open = false;
 private closing: Animation | null = null;
 constructor(private readonly shown: (visible: boolean) => void = () => undefined) {
  this.line.type = "button"; this.line.className = "chat-status-line"; this.line.hidden = true;
  this.board.className = "chat-status-board"; this.board.hidden = true;
  this.board.setAttribute("role", "region"); this.board.setAttribute("aria-label", "What the agent is doing");
  this.dot.className = "chat-status-dot"; this.dot.setAttribute("aria-hidden", "true");
  this.text.className = "chat-status-text"; this.count.className = "chat-status-count";
  const chevron = document.createElement("span"); chevron.className = "chat-status-chevron"; chevron.setAttribute("aria-hidden", "true");
  this.line.append(this.dot, this.text, this.count, chevron);
  this.line.onclick = () => this.setOpen(!this.open);
  const escape = (event: KeyboardEvent) => {
   if (event.key !== "Escape" || !this.open) return;
   event.preventDefault(); event.stopPropagation(); this.setOpen(false); this.line.focus();
  };
  this.line.addEventListener("keydown", escape); this.board.addEventListener("keydown", escape);
  this.setOpen(false);
 }
 private setOpen(open: boolean, moves = true) {
  const was = this.open;
  this.open = open;
  this.closing?.cancel(); this.closing = null;
  this.board.inert = !open;
  if (open) { this.board.hidden = false; if (!was) this.grow(); }
  else if (was && moves && chatMoves()) this.shrink();
  else this.board.hidden = true;
  this.line.setAttribute("aria-expanded", String(open));
  this.line.title = open ? "Hides the to-do, reviews, checks and helpers" : "Shows the to-do, reviews, checks and helpers";
 }
 /** The board grows up out of its line, its sections come in from the bottom one after another
  *  and the to-do's bar fills. */
 private grow() {
  if (!chatMoves()) {
   if (motionMode() === "reduced") this.board.animate?.([{ opacity: 0 }, { opacity: 1 }], { duration: SPEC.fade.duration });
   return;
  }
  const { duration, ease, stagger } = SPEC.boardOpen;
  this.board.animate([
   { opacity: 0, transform: "translateY(16px) scale(0.97)", clipPath: "inset(70% 0 0 0 round var(--radius-card))" },
   { opacity: 1, offset: 0.4 },
   { opacity: 1, transform: "none", clipPath: "inset(0 0 0 0 round var(--radius-card))" },
  ], { duration, easing: ease });
  [...this.board.children].reverse().forEach((section, i) => section.animate(
   [{ opacity: 0, transform: "translateY(12px)" }, { opacity: 1, transform: "none" }],
   { duration, easing: ease, delay: i * stagger, fill: "backwards" }));
  for (const bar of this.board.querySelectorAll(".chat-plan-progress-fill")) bar.animate([{ width: "0" }, {}], { duration: 2 * duration, easing: ease, delay: 100, fill: "backwards" });
 }
 private shrink() {
  const { duration, ease } = SPEC.boardClose;
  const closing = this.closing = this.board.animate([
   { opacity: 1, transform: "none", clipPath: "inset(0 0 0 0 round var(--radius-card))" },
   { opacity: 0, transform: "translateY(10px) scale(0.98)", clipPath: "inset(45% 0 0 0 round var(--radius-card))" },
  ], { duration, easing: ease, fill: "forwards" });
  closing.onfinish = () => { if (this.closing !== closing) return; this.closing = null; this.board.hidden = true; closing.cancel(); };
 }
 draw(facts: ChatStatusFacts, cards: readonly HTMLElement[]) {
  placeRows(this.board, cards);
  const words = chatStatusLine(facts);
  if (this.line.hidden !== !words) { this.line.hidden = !words; this.shown(!!words); }
  if (!words) { if (this.open || this.closing) this.setOpen(false, false); return; }
  this.dot.dataset.dot = words.dot;
  if (this.text.textContent !== words.text) {
   if (this.text.textContent && motionMode() !== "still") this.text.animate?.([{ opacity: 0.35 }, { opacity: 1 }], { duration: SPEC.receipt.duration, easing: "ease-out" });
   this.text.textContent = words.text;
  }
  if (this.count.textContent !== words.count) this.count.textContent = words.count;
 }
}

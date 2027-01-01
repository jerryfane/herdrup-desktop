import { placeRows } from "./placeRows";
import { toolPrompts, type ToolPrompt } from "./chatToolsModel";
import type { Entry } from "./interactionModel";

interface PromptActions {
 earlier(): Promise<boolean>;
 jump(id: string): void;
 reuse(text: string): void;
}

const clock = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const calendar = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric" });

function dayGroupLabel(date: Date, now: Date): string {
 const current = date.toDateString();
 if (current === now.toDateString()) return "Today";
 const yesterday = new Date(now);
 yesterday.setDate(now.getDate() - 1);
 if (current === yesterday.toDateString()) return "Yesterday";
 return calendar.format(date);
}

/** Page through the conversation's existing cursor, not a second copy of the
 * transcript. Browsing fetches as the end comes into view. Search keeps going
 * past pages without matches until it fills the view or reaches the start. */
export class ChatToolPrompts {
 readonly element = document.createElement("div");
 private readonly field = document.createElement("input");
 private readonly list = document.createElement("div");
 private readonly status = document.createElement("div");
 private readonly sentinel: IntersectionObserver;
 private entries: readonly Entry[] = [];
 private prompts?: ToolPrompt[];
 private rows = new Map<string, { prompt: ToolPrompt; start: number; row: HTMLElement }>();
 private active = false;
 private more = false;
 private loading = false;
 private failed = false;
 private generation = 0;

 constructor(private readonly actions: PromptActions) {
  this.element.className = "tool-history";
  const searchRow = document.createElement("div");
  searchRow.className = "tool-search-row";
  this.field.type = "search";
  this.field.className = "tool-search";
  this.field.placeholder = "Search prompts…";
  this.field.setAttribute("aria-label", "Search prompts");
  this.field.oninput = () => { this.list.scrollTop = 0; this.render(); };
  searchRow.append(this.field);
  this.list.className = "tool-results";
  this.status.className = "tool-history-status";
  this.status.setAttribute("role", "status");
  this.element.append(searchRow, this.list);
  this.sentinel = new IntersectionObserver(records => {
   if (records.some(r => r.isIntersecting) && !this.failed) void this.next();
  }, { root: this.list, rootMargin: "0px 0px 180px" });
 }
 update(entries: readonly Entry[], more: boolean) {
  if (entries === this.entries && this.more === more) return;
  if (entries !== this.entries) {
   // Older pages normally prepend without changing the existing turns. A
   // re-send or origin correction can also replace a turn, so check identity.
   const added = entries.length - this.entries.length;
   if (this.active && this.prompts && added > 0 && this.entries.every((e, i) => entries[i + added] === e)) {
    for (const prompt of toolPrompts(entries.slice(0, added))) this.prompts.push(prompt);
   } else {
    this.prompts = undefined;
   }
   this.entries = entries;
  }
  this.more = more;
  // A read updates us before its promise resolves. Paint the result once.
  if (this.active && !this.loading) this.render();
 }
 show() { this.active = true; this.render(); }
 hide() { this.active = false; this.sentinel.disconnect(); }
 reset() {
  this.generation++;
  this.sentinel.disconnect();
  this.entries = [];
  this.prompts = undefined;
  this.rows.clear();
  this.loading = this.more = this.failed = false;
  this.field.value = "";
  this.list.replaceChildren();
 }
 private async next() {
  if (!this.active || !this.more || this.loading) return;
  const generation = this.generation;
  this.loading = true;
  this.failed = false;
  this.sentinel.disconnect();
  this.status.textContent = this.field.value.trim() ? "Searching history…" : "Loading prompts…";
  for (;;) {
   const advanced = await this.actions.earlier();
   if (generation !== this.generation) return;
   this.loading = false;
   this.failed = !advanced && this.more;
   if (!this.active) return;
   // No match yet: the sentinel is still the only row. Don't wait for two
   // layout/observer turns between every pair of network requests.
   const query = this.field.value.trim().toLowerCase();
   if (this.more && advanced && !this.rows.size && query &&
       !(this.prompts ??= toolPrompts(this.entries)).some(p => p.text.toLowerCase().includes(query))) {
    this.loading = true;
    continue;
   }
   this.render();
   return;
  }
 }
 private render() {
  this.sentinel.disconnect();
  const query = this.field.value.trim().toLowerCase();
  const nodes: HTMLElement[] = [];
  const rows: typeof this.rows = new Map();
  const now = new Date();
  let day = "";
  for (const prompt of this.prompts ??= toolPrompts(this.entries)) {
   const start = query ? prompt.text.toLowerCase().indexOf(query) : 0;
   if (start < 0) continue;
   const date = new Date(prompt.time);
   const current = date.toDateString();
   if (current !== day) {
    day = current;
    const heading = document.createElement("h3");
    heading.textContent = dayGroupLabel(date, now);
    nodes.push(heading);
   }
   const previous = this.rows.get(prompt.id);
   if (previous && previous.prompt.text === prompt.text && previous.prompt.time === prompt.time && previous.start === start) {
    rows.set(prompt.id, previous);
    nodes.push(previous.row);
    continue;
   }
   const row = document.createElement("div");
   row.className = "tool-prompt";
   const jump = document.createElement("button");
   jump.type = "button";
   jump.className = "tool-prompt-jump";
   jump.title = "Jump to prompt";
   jump.onclick = () => this.actions.jump(prompt.id);
   const text = document.createElement("span");
   text.textContent = start > 60 ? "…" + prompt.text.slice(start - 36) : prompt.text;
   jump.append(text);

   const right = document.createElement("div");
   right.className = "tool-prompt-right";
   const time = document.createElement("time");
   time.textContent = clock.format(date);
   const reuse = document.createElement("button");
   reuse.type = "button";
   reuse.className = "tool-micro-btn tool-prompt-reuse";
   reuse.title = "Add to draft";
   reuse.setAttribute("aria-label", reuse.title);
   const icon = document.createElement("span");
   icon.className = "tool-icon ti-reuse";
   reuse.append(icon);
   reuse.onclick = () => this.actions.reuse(prompt.text);
   right.append(time, reuse);

   row.append(jump, right);
   rows.set(prompt.id, { prompt, start, row });
   nodes.push(row);
  }
  this.rows = rows;
  const empty = !rows.size;
  if (this.more || empty) {
   if (this.more && this.failed) {
    const retry = document.createElement("button");
    retry.className = "tool-action glass glass-control glass-pill";
    retry.textContent = "Couldn’t load older prompts · Retry";
    retry.onclick = () => void this.next();
    this.status.replaceChildren(retry);
   } else {
    this.status.textContent = this.more ? (query ? "Searching history…" : "Loading prompts…")
     : query ? "No matching prompts" : "No prompts in this conversation yet";
   }
   nodes.push(this.status);
  }
  placeRows(this.list, nodes);
  if (this.more && !this.failed && !this.loading) this.sentinel.observe(this.status);
 }
}

// "/" in the chat of an omp agent (herdr#1321): the button that types it, the list over the message
// box (commands, models, thinking levels, options, the question before a command that stops the
// answer), and the quiet cards with what a command answered. Cards live in this page only: a
// command is not a message, and the transcript doesn't hold it. What the list holds is
// slashModel.ts.
import "./slashCommands.css";
import { errorText, herdrErrorCode } from "./errors";
import type { DraftSend } from "./composerDraft";
import { Desk, type AgentCommand } from "./mygo";
import { canRun, chooseCommand, commandText, currentValue, knownCommand, levelName, modelName, parseSlash, slashStep, type CommandList } from "./slashModel";

/** The chat page "/" works in. */
export interface SlashPage {
  token: string;
  /** Names the agent, whose last known list shows at once when its page opens again. */
  agent: string;
  input: HTMLTextAreaElement;
  /** Whether a command can be written now: the chat's own box shows, usable and without files. */
  offered(): boolean;
  working(): boolean;
  openTerminal(): void;
  /** Sends the box's text, as its button does. */
  send(): void;
  /** Takes a command out of the agent's draft until its run ends, as a send does: one that fails
   *  puts it back. Null: the draft couldn't be stored, the text stays. */
  reserve(line: string): DraftSend | null;
  /** The composer's layout, after the list changed height. */
  relayout(): void;
  /** Id of the chat's last row, which a new card follows. */
  lastRow(): string;
  /** Draws the chat with a new or changed card in view. */
  showCard(): void;
}

interface Card { node: HTMLElement; after: string }
/** One choice of the list, in keyboard order. `complete`: the text Tab puts in the box. */
interface Item { node: HTMLElement; choose: () => void; complete?: string }

const SVG_NS = "http://www.w3.org/2000/svg";
const ICONS = {
  slash: ["M12.5 4 7.5 16"],
  back: ["m12.5 4.5-5.5 5.5 5.5 5.5"],
  tick: ["m4.5 10.5 3.6 3.6 7.4-8"],
  terminal: ["M4.7 4h10.6a2.2 2.2 0 0 1 2.2 2.2v7.6a2.2 2.2 0 0 1-2.2 2.2H4.7a2.2 2.2 0 0 1-2.2-2.2V6.2A2.2 2.2 0 0 1 4.7 4Z", "m5.5 8 2.5 2-2.5 2M10 12.5h4"],
};
function icon(name: keyof typeof ICONS): SVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 20 20"); svg.setAttribute("class", `slash-icon ${name}`); svg.setAttribute("aria-hidden", "true");
  for (const d of ICONS[name]) { const path = document.createElementNS(SVG_NS, "path"); path.setAttribute("d", d); svg.append(path); }
  return svg;
}
function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, ...content: (string | Node)[]): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag); node.className = cls; node.append(...content); return node;
}
function button(cls: string, action: () => void, ...content: (string | Node)[]): HTMLButtonElement {
  const node = el("button", cls, ...content); node.type = "button"; node.onclick = action; return node;
}

/** A second press this soon is a double press: it was meant for what the first one chose, not for
 *  what took its place under the finger. */
const DOUBLE_PRESS_MS = 300;

/** The last list of each agent opened since the app started. */
const known = new Map<string, CommandList>();

export class SlashCommands {
  /** The round "/" at the start of the box, while it is empty. */
  readonly button = button("composer-action composer-slash", () => this.open(), icon("slash"));
  /** The list, right above the box. */
  readonly drawer = el("div", "slash-drawer");
  private list: CommandList | null;
  private loading = false;
  /** Why the last read of the list failed, or "". */
  private failed = "";
  /** Closed by Escape or a tap outside, for the text as it goes on until the box is emptied. A kept
   *  draft doesn't open the list with the page. */
  private dismissed = true;
  /** The command waiting for "This stops the answer", with the box's text it was asked for. */
  private asking: { line: string; text: string } | null = null;
  /** What the list was last drawn from; null while it is closed. */
  private drawn: readonly unknown[] | null = null;
  private pickedAt = -DOUBLE_PRESS_MS;
  private runs = 0;
  /** The last run whose answer told what the agent runs on. */
  private answered = 0;
  private items: Item[] = [];
  private active = 0;
  private cards: Card[] = [];
  private readonly life = new AbortController();

  constructor(private readonly page: SlashPage) {
    this.list = known.get(page.agent) ?? null;
    this.button.setAttribute("aria-label", "Commands"); this.button.title = "Commands";
    this.drawer.id = "slash-drawer"; this.drawer.hidden = true;
    // The box keeps the cursor, and a phone its keyboard, while the list is used.
    for (const node of [this.button, this.drawer]) node.addEventListener("mousedown", event => event.preventDefault());
    const signal = this.life.signal;
    document.addEventListener("pointerdown", event => {
      const at = event.target as Node;
      if (!this.drawer.hidden && !this.drawer.contains(at) && !this.button.contains(at) && !page.input.contains(at)) this.dismiss();
    }, { capture: true, signal });
    page.input.addEventListener("click", () => { if (this.dismissed) { this.dismissed = false; page.relayout(); } }, { signal });
    // Ahead of the box's own Enter, which sends.
    page.input.addEventListener("keydown", event => this.key(event), { capture: true, signal });
  }

  dispose() {
    this.life.abort(); this.button.remove(); this.drawer.remove();
    this.page.input.removeAttribute("aria-controls"); this.page.input.removeAttribute("aria-activedescendant");
  }

  /** Follows the box: the button while it is empty, the list for what it says. Run by the
   *  composer's layout, so it draws only what changed. */
  sync() {
    const text = this.page.input.value, offered = this.page.offered();
    this.button.hidden = !offered || text !== "";
    if (!parseSlash(text)) this.dismissed = false;
    if (this.asking && (this.asking.text !== text || !this.page.working())) this.asking = null;
    const wanted = offered && !this.dismissed && parseSlash(text) !== null;
    if (wanted && !this.drawn) void this.load();
    const state = wanted ? [text, this.asking, this.list, !this.list && this.failed] : null;
    if (state === this.drawn || (state && this.drawn && state.every((part, i) => part === this.drawn![i]))) return;
    this.drawn = state;
    this.items = [];
    this.drawer.replaceChildren(...(wanted ? this.draw(text) : []));
    this.drawer.hidden = !this.drawer.childElementCount;
    this.page.input.setAttribute("aria-controls", this.drawer.id);
    this.items.forEach(({ node }, i) => {
      node.id = `slash-item-${i}`; if (!(node instanceof HTMLButtonElement)) node.setAttribute("role", "option");
      node.onclick = () => this.pick(i);
      node.onmousemove = () => this.point(i, false);
    });
    this.point(this.active, true);
  }

  /** Room the list takes over the composer. */
  get height(): number { return this.drawer.hidden ? 0 : this.drawer.offsetHeight + 8; }

  /** Send, pressed: takes the choice shown or the command in the box. False: a normal message. */
  submit(): boolean {
    const text = this.page.input.value;
    if (!this.page.offered() || !parseSlash(text.trim())) return false;
    if (this.items.length) { this.pick(this.active); return true; }
    if (!this.list) {
      // Whether it is a command isn't known yet; without a list it is a message.
      if (this.failed) return false;
      void this.load().then(() => {
        if (!this.life.signal.aborted && this.page.input.value === text && (!this.items.length || (this.list && knownCommand(text, this.list)))) this.page.send();
      });
      return true;
    }
    const command = knownCommand(text, this.list);
    if (!command) return false;
    if (!canRun(text, command, this.list)) { this.dismissed = false; this.page.relayout(); return true; }
    this.request(text.trim(), command);
    return true;
  }

  /** The chat's rows with each card after the row that was last when it was run. A card whose row
   *  is loaded but not drawn stays away with it; one whose row is gone keeps to the end. */
  place(nodes: HTMLElement[], loaded: readonly { id: string }[]) {
    for (const card of this.cards) {
      let at = card.after === "" ? 0 : nodes.findIndex(node => node.dataset.id === card.after) + 1;
      if (at === 0 && card.after !== "") {
        if (loaded.some(row => row.id === card.after)) continue;
        card.after = loaded.at(-1)?.id ?? "";
        at = nodes.length;
      }
      while (nodes[at]?.classList.contains("slash-card")) at++;
      nodes.splice(at, 0, card.node);
    }
  }

  private open() {
    this.write("/");
    this.page.input.focus();
  }

  /** The model the agent answers with, as people know it; "" when that isn't known. */
  async model(): Promise<string> {
    await this.load();
    const model = !this.failed && this.list?.current.model;
    return model ? modelName(model, this.list!) : "";
  }

  /** Opens the list of models. False: the box holds a text, which it would replace. */
  openModels(): boolean {
    if (this.page.input.value) return false;
    this.write("/model ");
    this.page.input.focus();
    return true;
  }

  private pick(index: number) {
    const now = performance.now();
    if (now - this.pickedAt < DOUBLE_PRESS_MS) return;
    this.pickedAt = now;
    this.items[index]!.choose();
  }

  private dismiss() { this.dismissed = true; this.asking = null; this.page.relayout(); }

  /** Writes the box as typing does: its draft is kept and its layout follows. */
  private write(text: string) {
    const input = this.page.input;
    this.active = 0; input.value = text; input.setSelectionRange(text.length, text.length);
    input.dispatchEvent(new Event("input"));
  }

  private load(): Promise<void> {
    if (!this.loading) {
      this.loading = true; this.failed = "";
      const answered = this.answered;
      this.reading = Desk.agentCommands(this.page.token).then(list => {
        if (!list) return;
        // A command answered meanwhile: what it says is on is newer than what the list says.
        const fresh = this.list && answered !== this.answered ? { ...list, current: this.list.current } : list;
        // The same list stays as drawn, where the reader has scrolled it.
        if (JSON.stringify(fresh) !== JSON.stringify(this.list)) this.list = fresh;
        known.set(this.page.agent, fresh);
      }, error => { this.failed = herdrErrorCode(error) === "agent_commands_unavailable" ? "omp didn't give its list." : errorText(error); }).then(() => {
        this.loading = false;
        if (!this.life.signal.aborted) this.page.relayout();
      });
    }
    return this.reading;
  }
  private reading: Promise<void> = Promise.resolve();

  private key(event: KeyboardEvent) {
    if (this.drawer.hidden || event.isComposing || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return;
    const levels = this.drawer.dataset.step === "levels";
    const step = event.key === "ArrowDown" || (levels && event.key === "ArrowRight") ? 1 : event.key === "ArrowUp" || (levels && event.key === "ArrowLeft") ? -1 : 0;
    if (event.key === "Escape") this.dismiss();
    else if (!this.items.length) return;
    else if (step) this.point((this.active + step + this.items.length) % this.items.length, true);
    else if (event.key === "Tab") { const text = this.items[this.active]!.complete; if (text) this.write(text); }
    // A held Enter must not answer the question it just opened.
    else if (event.key === "Enter") { if (!event.repeat) this.pick(this.active); }
    else return;
    event.preventDefault(); event.stopImmediatePropagation();
  }

  private point(index: number, reveal: boolean) {
    this.active = Math.min(index, Math.max(0, this.items.length - 1));
    this.items.forEach(({ node }, i) => node.setAttribute("aria-selected", String(i === this.active)));
    const node = this.items[this.active]?.node;
    if (node) this.page.input.setAttribute("aria-activedescendant", node.id); else this.page.input.removeAttribute("aria-activedescendant");
    if (reveal) node?.scrollIntoView?.({ block: "nearest" });
  }

  /** What the list shows; nothing when it is closed. */
  private draw(text: string): HTMLElement[] {
    const list = this.list;
    this.drawer.dataset.step = "";
    if (this.asking) return this.drawQuestion(this.asking.line);
    if (!list) return [el("p", "slash-line", this.failed ? `The commands aren't available: ${this.failed}` : "Loading the commands…")];
    const step = slashStep(text, list);
    if (!step) return [];
    this.drawer.dataset.step = step.kind;
    const box = el("div", "slash-list"); box.setAttribute("role", "listbox");
    const add = (node: HTMLElement, choose: () => void, complete?: string) => { this.items.push({ node, choose, ...(complete ? { complete } : {}) }); box.append(node); };
    // A new text points at its first match; the value that is on, when nothing narrows the step.
    const start = (current: number) => { const at = `${step.kind} ${text}`; if (at !== this.pointed) { this.pointed = at; this.active = Math.max(0, current); } };
    const whole = text.endsWith(" ");
    switch (step.kind) {
      case "commands":
        box.setAttribute("aria-label", "Commands");
        for (const command of step.commands) {
          const choice = chooseCommand(command), value = currentValue(command, list);
          const row = el("div", "slash-row", el("strong", "", `/${command.name}`), el("span", "slash-about", commandText(command)));
          if (value) row.append(el("span", "slash-value", value));
          add(row, () => "fill" in choice ? this.write(choice.fill) : this.request(choice.run, command), `/${command.name} `);
        }
        start(0);
        return [box];
      case "models":
        box.setAttribute("aria-label", "Models");
        for (const model of step.models) {
          const row = el("div", "slash-row slash-model", el("span", "slash-model-name", el("strong", "", model.name), el("span", "", model.provider_name)));
          if (model.id === list.current.model) row.append(icon("tick"));
          add(row, () => this.request(`/${step.command.name} ${model.id}`, step.command));
        }
        start(whole ? step.models.findIndex(model => model.id === list.current.model) : 0);
        return [
          this.crumb("Model", "Type to search", ", Enter to switch"),
          step.models.length ? box : el("p", "slash-line", list.signed_in ? "No model matches." : "Sign in to an AI in the terminal."),
        ];
      case "levels":
        box.setAttribute("aria-label", commandText(step.command)); box.classList.add("slash-levels");
        for (const level of step.levels) {
          const pill = el("div", "slash-level", levelName(level));
          if (level === list.current.thinking) pill.dataset.current = "true";
          add(pill, () => this.request(`/${step.command.name} ${level}`, step.command), `/${step.command.name} ${level}`);
        }
        start(whole ? step.levels.indexOf(list.current.thinking ?? "") : 0);
        return [this.crumb(`/${step.command.name}`, commandText(step.command)), box];
      case "options":
        box.setAttribute("aria-label", commandText(step.command));
        for (const option of step.options) {
          const line = `/${step.command.name}${option.name && ` ${option.name}`}`;
          const row = el("div", "slash-row", el("strong", "", option.name || line), el("span", "slash-about", option.description ?? ""));
          add(row, () => this.request(line, step.command), option.name && `${line} `);
        }
        start(0);
        return [this.crumb(`/${step.command.name}`, commandText(step.command)), box];
    }
  }
  /** The step and text the active choice was last set for; a refreshed list keeps the reader's. */
  private pointed = "";

  /** The line over a step: back to the commands, what it asks, how. */
  private crumb(title: string, hint: string, onComputer = ""): HTMLElement {
    const back = button("slash-back", () => this.write("/"), icon("back")); back.setAttribute("aria-label", "All commands");
    return el("div", "slash-crumb", back, el("strong", "", title), el("span", "", hint, el("span", "slash-computer", onComputer)));
  }

  private drawQuestion(line: string): HTMLElement[] {
    const run = button("slash-button", () => { this.asking = null; this.run(line); }, "Run it anyway");
    const keep = button("slash-button", () => this.dismiss(), "Not now");
    // Not a listbox: the two stay buttons, and the keys still move between them.
    this.pointed = ""; this.active = 0;
    this.items = [run, keep].map(node => ({ node, choose: node.onclick as () => void }));
    return [this.crumb(line, ""), el("p", "slash-line", "This stops the answer omp is writing."), el("div", "slash-answers", run, keep)];
  }

  /** Runs a command, or asks first when it stops the answer being written. */
  private request(line: string, command: AgentCommand) {
    if (!command.interrupts || !this.page.working()) { this.run(line); return; }
    this.dismissed = false;
    this.asking = { line, text: line };
    this.write(line);
  }

  private run(line: string) {
    const send = this.page.reserve(line);
    if (!send) return;
    const list = this.list!, working = this.page.working(), turn = ++this.runs;
    const node = el("div", "slash-card"); node.dataset.id = `slash:${turn}`; node.setAttribute("role", "status");
    this.cards.push({ node, after: this.page.lastRow() });
    const show = (...content: (string | Node)[]) => { node.replaceChildren(...content); if (!this.life.signal.aborted) this.page.showCard(); };
    const answer = (text: string, terminal = false) => show(el("div", "slash-result",
      el("div", "slash-output", text), el("small", "", line),
      ...(terminal ? [button("slash-button", () => this.page.openTerminal(), icon("terminal"), "Open in Terminal")] : [])));
    /** It didn't run: its text is back, and its list stays closed over the reason. */
    const failed = (text: string, terminal = false) => {
      if (this.page.input.value === line && !this.life.signal.aborted) this.dismiss();
      answer(text, terminal);
    };
    answer("Running…");
    void send.dispatch(text => Desk.runAgentCommand(this.page.token, text)).then(outcome => {
      if (!outcome.sent) { failed("That didn't run: the draft couldn't be saved."); return; }
      const run = outcome.value!;
      if (turn > this.answered) {
        this.answered = turn;
        this.list = { ...this.list!, current: { ...this.list!.current, ...run.current } };
        known.set(this.page.agent, this.list);
      }
      // A model or a level that is on now says so in a line of its own.
      const kind = list.commands.find(command => line.startsWith(`/${command.name} `))?.kind, value = line.slice(line.indexOf(" ") + 1);
      const on = run.status === "done" && (kind === "models" && run.current.model === value ? modelName(value, list)
        : kind === "thinking" && run.current.thinking === value ? levelName(value) : "");
      if (on) show(el("div", "slash-note", icon("tick"), el("span", "", el("b", "", on), kind === "models" ? (working ? " takes over from the next step" : " answers from now on") : (working ? " thinking from the next step" : " thinking from now on"))));
      else if (run.status === "window") answer(run.output || "This one only works in the terminal.", true);
      else answer(run.output || (run.status === "done" ? "Done." : "omp has it, but hasn't answered yet."));
    }, error => {
      const code = herdrErrorCode(error);
      if (code === "agent_not_ready") failed("Nothing was run: something is open in the terminal, or has text typed in it.", true);
      else failed(code && code !== "timeout" ? `That didn't run: ${errorText(error)}` : `No answer came back; it may have run. ${errorText(error)}`);
    });
  }
}

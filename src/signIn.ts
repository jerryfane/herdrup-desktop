// The sign-in of an omp agent in its chat (herdr#1320): one card over the message box while omp has
// no AI that answers, the message that waits for it, and the quiet line once it is done. What the
// card says is signInModel.ts. A pasted key or code is never stored, logged or kept: it leaves its
// field as it is handed over.
import "./signIn.css";
import { isDocumentHidden, type Outgoing } from "./chatPoll";
import type { DraftSend } from "./composerDraft";
import { herdrErrorCode } from "./errors";
import { Desk, type AgentSignin, type AgentSigninProvider } from "./mygo";
import { isAndroidApp, webGuest } from "./platform";
import { answersItself, callFailure, providerName, signInCard, signInInstead, signInList, signInStep, signInTiles, type SignInCard, type SignInField, type SignInTile } from "./signInModel";
import type { SlashCommands } from "./slashCommands";

/** The chat page the card works in. */
export interface SignInPage {
  token: string;
  /** Names the agent, whose waiting message is there again when its page opens again. */
  agent: string;
  /** Whether the host runs sign-ins for the app. */
  served: boolean;
  /** Whether this person may type in the agent's terminal. */
  allowed(): boolean;
  /** Whether the chat and its message box are on screen. */
  shown(): boolean;
  /** Whether a message could go out now; its files are asked for apart. */
  free(): boolean;
  files(): boolean;
  text(): string;
  /** Sends what the box holds, as its button does. */
  send(): void;
  /** Sends the message that waited. */
  sendWaited(text: string, send: DraftSend): void;
  /** A line under the message box, "" for none. */
  note(text: string): void;
  openTerminal(): void;
  /** "/" of this chat, which holds the models; null when the host doesn't serve it. */
  slash(): SlashCommands | null;
  /** The composer's layout, after the card changed height. */
  relayout(): void;
  /** Id of the chat's last row. */
  lastRow(): string;
  /** Draws the chat again. */
  changed(): void;
}

interface Waiting { id: string; text: string; send: DraftSend }
/** The message of each agent that waits for its sign-in: one, which later ones join. It stays while
 *  the app runs; a page that goes away brings the text back as unsent (composerDraft.ts). */
const waitingOf = new Map<string, Waiting>();
let waitingCount = 0;

const POLL_MS = 2000;
/** omp takes a finished sign-in within a few seconds; after this long it won't by itself. */
const READY_MS = 30_000;

const SVG_NS = "http://www.w3.org/2000/svg";
const ICONS = {
  out: ["M8 5H5.5A1.5 1.5 0 0 0 4 6.5v8A1.5 1.5 0 0 0 5.5 16h8a1.5 1.5 0 0 0 1.5-1.5V12M11 4h5v5M16 4l-7 7"],
  key: ["M10.2 12.5a3.2 3.2 0 1 1-6.4 0 3.2 3.2 0 0 1 6.4 0Z", "m9.3 10.2 6.2-6.2M13 6.5l2 2"],
  tick: ["m4.5 10.5 3.6 3.6 7.4-8"],
};
function icon(name: keyof typeof ICONS): SVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 20 20"); svg.setAttribute("class", `signin-icon ${name}`); svg.setAttribute("aria-hidden", "true");
  for (const d of ICONS[name]) { const path = document.createElementNS(SVG_NS, "path"); path.setAttribute("d", d); svg.append(path); }
  return svg;
}
function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, ...content: (string | Node)[]): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag); node.className = cls; node.append(...content); return node;
}
function button(cls: string, action: () => void, ...content: (string | Node)[]): HTMLButtonElement {
  const node = el("button", cls, ...content); node.type = "button"; node.onclick = action; return node;
}

export class SignIn {
  /** The card, right above the message box. */
  readonly card = el("section", "signin-card");
  /** herdr's `setup_required` reason, "" when omp needs nothing. */
  private reason = "";
  private kind: SignInCard = "none";
  /** Which part of the sign-in card shows; closed: put away by Cancel until the person comes back. */
  private phase: "loading" | "choose" | "list" | "step" | "closed" = "loading";
  private options: AgentSigninProvider[] | null = null;
  /** The AI being signed in to, "" while none is, and its sign-in once herdr answered. */
  private provider = "";
  private signin: AgentSignin | null = null;
  /** The sign-in whose usual answer was given (answersItself). */
  private answered = "";
  private doneAt = 0;
  /** Why the last press came to nothing, and why the last poll did. */
  private problem = "";
  private offline = "";
  private search = "";
  /** A press is on its way. */
  private asking = false;
  private polling = false;
  private timer: number | undefined;
  /** Counts presses: an answer to what was asked before the last one is dropped. */
  private turn = 0;
  /** The field being typed in, kept as it is while the card around it changes. */
  private field: { key: string; input: HTMLInputElement } | null = null;
  /** The text of a message with files, which waits in the message box itself. */
  private held: string | null = null;
  /** The "Signed in" line, the row it follows, and whether the message that waited comes first. */
  private said: { node: HTMLElement; after: string; waited: boolean } | null = null;
  private readonly life = new AbortController();

  constructor(private readonly page: SignInPage) {
    this.card.hidden = true;
    document.addEventListener("visibilitychange", () => { if (this.watches() && !this.polling) { clearTimeout(this.timer); this.timer = undefined; void this.poll(); } }, { signal: this.life.signal });
  }

  dispose() { this.life.abort(); this.halt(); this.field = null; this.card.remove(); }

  /** Follows the agent's `setup_required`. */
  require(reason: string) {
    if (reason === this.reason) return;
    const signin = this.signin, name = this.name, waited = !!this.waiting;
    this.reason = reason;
    if (!reason) {
      this.forget();
      if (signin?.state === "done") this.sayDone(name, waited);
      // Done since the last look: the last answer says so.
      else if (signin && signin.state !== "failed") void Desk.agentSigninStatus(this.page.token).then(now => {
        if (now?.id === signin.id && now.state === "done" && !this.life.signal.aborted) this.sayDone(name, waited);
      }, () => undefined);
    }
    this.page.relayout();
    if (this.waiting) this.page.changed();
  }

  /** Whether a message sent now has to wait. */
  waits(): boolean { return signInCard(this.reason, this.page.allowed(), this.page.served) !== "none"; }

  /** Follows the page. Run by the composer's layout, so it draws only what changed. */
  sync() {
    const kind = signInCard(this.reason, this.page.allowed(), this.page.served), hidden = kind === "none" || !this.page.shown();
    if (kind !== this.kind || hidden !== this.card.hidden) {
      if (kind !== "signin") this.forget();
      this.kind = kind; this.card.hidden = hidden;
      if (kind === "signin" && !hidden && this.phase === "loading" && !this.asking) void this.load();
      else this.draw();
    }
    this.schedule();
    this.release();
  }

  /** Room the card takes over the composer. */
  get height(): number { return this.card.hidden ? 0 : this.card.offsetHeight + 10; }

  // The waiting message.

  get waiting(): Waiting | undefined { return waitingOf.get(this.page.agent); }

  /** The message waits no longer: its text is the person's again, as an unsent one's is. */
  takeBack(waiting: Waiting) {
    if (this.waiting === waiting) waitingOf.delete(this.page.agent);
    waiting.send.cancel();
    if (!this.life.signal.aborted) this.page.changed();
  }

  hold(text: string, send: DraftSend) {
    const waiting = { id: `waiting:${++waitingCount}`, text, send };
    waitingOf.set(this.page.agent, waiting);
    void send.gaveUp.then(() => this.takeBack(waiting));
    this.page.changed();
  }

  /** A message with files waits where it is, as the files do. */
  holdInBox(text: string) { this.held = text; this.page.note(this.waitsFor()); }

  private waitsFor(): string {
    return this.reason && this.reason !== "sign_in" ? "Waits until omp is set up" : "Waits for the sign-in";
  }

  /** Sends what waited, once: it is no longer waiting before it goes. */
  private release() {
    if (this.held !== null && this.page.text() !== this.held) { this.held = null; this.page.note(""); }
    if (this.reason || !this.page.free()) return;
    if (this.held !== null) { this.held = null; queueMicrotask(() => this.page.send()); return; }
    const waiting = this.waiting;
    if (!waiting || this.page.files()) return;
    waitingOf.delete(this.page.agent);
    queueMicrotask(() => this.page.sendWaited(waiting.text, waiting.send));
  }

  /** Adds the waiting message and the "Signed in" line to the chat's rows. */
  place(nodes: HTMLElement[], rows: readonly { id: string }[], bubble: (message: Outgoing, receipt: string) => HTMLElement) {
    const waiting = this.waiting;
    if (waiting) {
      const node = bubble({ id: waiting.id, text: waiting.text, files: [], guest: "", state: "sending", until: 0 }, this.reason || !this.page.files() ? this.waitsFor() : "Waits for your files");
      if (!node.querySelector(".signin-back")) node.append(button("signin-back", () => this.takeBack(waiting), "Take back"));
      node.classList.add("signin-waiting");
      nodes.push(node);
    }
    const said = this.said;
    if (!said) return;
    // Signed in before the chat's first row: above all of them.
    let at = said.after ? nodes.findIndex(node => node.dataset.id === said.after) + 1 : Math.min(1, nodes.length);
    if (at === 0) {
      if (rows.some(row => row.id === said.after)) return;
      said.after = rows.at(-1)?.id ?? "";
      at = nodes.findIndex(node => node.dataset.id === said.after) + 1 || Math.min(1, nodes.length);
    }
    if (said.waited) {
      const next = nodes.findIndex((node, i) => i >= at && node.classList.contains("chat-message"));
      if (next >= 0 && nodes[next]!.classList.contains("user")) at = next + 1;
    }
    nodes.splice(at, 0, said.node);
  }

  private sayDone(name: string, waited: boolean) {
    const slash = this.page.slash(), text = el("span", "", `Signed in to ${name}`);
    const node = el("div", "signin-note", icon("tick"), text);
    if (slash) node.append(button("signin-change", () => { if (!slash.openModels()) this.page.note("Send or clear your message first."); }, "Change"));
    node.dataset.id = "signin:done"; node.setAttribute("role", "status");
    this.said = { node, after: this.page.lastRow(), waited };
    this.page.changed();
    void slash?.model().then(model => { if (model) text.textContent = `Signed in to ${name}, using ${model}`; });
  }

  // The sign-in.

  private get name(): string { return providerName(this.provider, this.options); }

  /** Stops asking how it stands, and drops every answer still on its way. */
  private halt() { clearTimeout(this.timer); this.timer = undefined; this.turn++; }

  private forget() {
    this.halt();
    this.phase = "loading"; this.options = null; this.search = "";
    this.leave();
  }

  /** No sign-in any more, on this page. */
  private leave() {
    this.provider = ""; this.signin = null; this.field = null; this.doneAt = 0;
    this.problem = this.offline = ""; this.asking = this.polling = false;
  }

  private redraw() { this.draw(); this.page.relayout(); this.schedule(); }

  /** What can be chosen, and the sign-in still running from before. */
  private async load() {
    this.halt();
    const turn = this.turn;
    this.phase = "loading"; this.problem = ""; this.asking = true; this.draw();
    try {
      const [options, now] = await Promise.all([Desk.agentSigninOptions(this.page.token), Desk.agentSigninStatus(this.page.token)]);
      if (turn !== this.turn) return;
      this.options = options ?? [];
      this.phase = signInTiles(this.options).tiles.length ? "choose" : "list";
      if (now?.state === "waiting" || now?.state === "working") this.take(now);
    } catch (error) {
      if (turn !== this.turn) return;
      this.problem = callFailure(error, "");
    }
    this.asking = false;
    this.redraw();
  }

  private start(provider: string) {
    this.leave();
    this.provider = provider; this.phase = "step";
    void this.ask(() => Desk.agentSigninStart(this.page.token, provider));
  }

  private submit(value: string) {
    const id = this.signin!.id;
    if (this.field) this.field.input.value = "";
    this.field = null;
    void this.ask(() => Desk.agentSigninSubmit(this.page.token, id, value));
  }

  private async ask(call: () => Promise<AgentSignin | null>) {
    this.halt();
    const turn = this.turn;
    this.asking = true; this.polling = false; this.problem = this.offline = "";
    this.redraw();
    let now: AgentSignin | null = null, failure: unknown;
    try { now = await call(); } catch (error) { failure = error; }
    if (turn !== this.turn) {
      // Cancelled before herdr told its id: nothing may wait on the server for it.
      if (now && !this.provider && this.kind === "signin") this.end(now);
      return;
    }
    this.asking = false;
    if (failure === undefined) this.take(now);
    else {
      const code = herdrErrorCode(failure);
      if (code === "signin_not_found") this.signin = null;
      // It went on meanwhile: the next look shows where it stands.
      if (code !== "signin_input_not_expected") this.problem = callFailure(failure, this.name);
    }
    this.redraw();
  }

  /** Takes the sign-in as herdr says it stands. */
  private take(now: AgentSignin | null) {
    if (!now) {
      // A finished one may be gone before omp is ready.
      if (this.signin?.state === "done") return;
      this.signin = null; this.problem = "This sign-in is over.";
      return;
    }
    if (JSON.stringify(now) !== JSON.stringify(this.signin)) this.problem = "";
    this.signin = now; this.provider = now.provider; this.phase = "step";
    if (now.state === "done") this.doneAt ||= Date.now();
    if (answersItself(now) && this.answered !== now.id) { this.answered = now.id; queueMicrotask(() => { if (this.signin === now) this.submit(""); }); }
  }

  /** Whether a sign-in goes on in view. */
  private watches(): boolean {
    return this.kind === "signin" && !this.card.hidden && !isDocumentHidden() && !this.asking && !!this.signin && this.signin.state !== "failed";
  }

  private schedule() {
    if (!this.watches()) { clearTimeout(this.timer); this.timer = undefined; }
    else if (!this.polling && this.timer === undefined) this.timer = window.setTimeout(() => { this.timer = undefined; void this.poll(); }, POLL_MS);
  }

  private async poll() {
    const turn = this.turn, before = JSON.stringify([this.signin, this.offline, this.late()]);
    this.polling = true;
    let now: AgentSignin | null = null, failure: unknown;
    try { now = await Desk.agentSigninStatus(this.page.token); } catch (error) { failure = error; }
    if (turn !== this.turn) return;
    this.polling = false;
    this.offline = failure === undefined ? "" : callFailure(failure, this.name);
    if (failure === undefined) this.take(now);
    if (JSON.stringify([this.signin, this.offline, this.late()]) !== before) this.redraw();
    else this.schedule();
  }

  /** Signed in for a while, and omp still asks. */
  private late(): boolean { return !!this.doneAt && Date.now() - this.doneAt > READY_MS; }

  private end(signin: AgentSignin) { void Desk.agentSigninCancel(this.page.token, signin.id).catch(() => undefined); }

  /** Ends the sign-in; the card goes on with `phase`. */
  private stop(phase: "choose" | "closed") {
    const signin = this.signin;
    this.halt();
    this.leave();
    if (signin && (signin.state === "waiting" || signin.state === "working")) this.end(signin);
    this.phase = phase;
    if (phase === "choose") this.choose(); else this.redraw();
  }

  private choose() {
    if (!this.options) { void this.load(); return; }
    this.search = "";
    this.phase = signInTiles(this.options).tiles.length ? "choose" : "list";
    this.redraw();
  }

  // Drawing.

  private draw() {
    if (this.card.hidden) { this.card.replaceChildren(); return; }
    const typing = !!this.field && document.activeElement === this.field.input;
    const [title, ...content] = this.kind === "terminal" ? this.drawTerminal() : this.drawSignIn();
    this.card.setAttribute("aria-label", title as string);
    this.card.replaceChildren(el("h2", "signin-title", title as string), ...content);
    if (typing && this.field && this.card.contains(this.field.input)) this.field.input.focus();
  }

  private drawTerminal(): [string, ...HTMLElement[]] {
    const signIn = this.reason === "sign_in";
    return [signIn ? "omp needs a sign-in" : "omp is not set up yet",
      el("p", "signin-about", signIn ? "You sign in in the terminal: type /login there." : "Finish it in the terminal. You do this once."),
      button("signin-main button-filled", () => this.page.openTerminal(), "Open the terminal")];
  }

  private drawSignIn(): [string, ...HTMLElement[]] {
    switch (this.phase) {
      case "step": return this.drawStep();
      case "list": return this.drawList();
      case "closed": return ["Which AI should answer?", el("p", "signin-about", "omp needs one before it can answer."), this.foot(button("signin-pill", () => this.choose(), "Choose"))];
      case "choose": return this.drawChoice();
      case "loading": return this.problem
        ? ["Which AI should answer?", problemLine(this.problem), this.foot(button("signin-pill", () => void this.load(), "Try again"), this.terminalButton())]
        : ["Which AI should answer?", busyLine("One moment…")];
    }
  }

  private drawChoice(): [string, ...HTMLElement[]] {
    const { tiles, others } = signInTiles(this.options!);
    const grid = el("div", "signin-tiles", ...tiles.map(tile => {
      const mark = el("span", "signin-mark", tile.name.slice(0, 1)); mark.dataset.look = tile.look; mark.setAttribute("aria-hidden", "true");
      return button("signin-tile", () => this.start(tile.id), mark, el("strong", "", tile.name), el("span", "", tile.about));
    }));
    if (others) grid.append(button("signin-tile", () => { this.phase = "list"; this.redraw(); }, el("span", "signin-mark", icon("key")), el("strong", "", "A key"), el("span", "", others)));
    return ["Which AI should answer?", el("p", "signin-about", "omp works with the plan you already have."), grid, this.foot(this.cancelButton("Not now"))];
  }

  private drawList(): [string, ...HTMLElement[]] {
    const options = this.options!;
    if (!options.length) return ["Which AI should answer?", el("p", "signin-about", "omp offers none here. The terminal may say more."), this.foot(this.terminalButton())];
    const list = el("div", "signin-list");
    const row = (tile: SignInTile) => button("signin-row", () => this.start(tile.id), el("strong", "", tile.name), el("span", "", tile.about));
    const fill = () => {
      const found = signInList(options, this.search);
      list.replaceChildren(...(found.length ? found.map(row) : [el("p", "signin-about", "None has that name.")]));
    };
    const search = el("input", "signin-search"); search.type = "search"; search.placeholder = `Search ${options.length}`; search.value = this.search;
    search.setAttribute("aria-label", "Search the AIs"); search.autocomplete = "off"; search.spellcheck = false;
    search.oninput = () => { this.search = search.value; fill(); this.page.relayout(); };
    fill();
    return ["Which AI should answer?", search, list, this.foot(
      ...(signInTiles(options).tiles.length ? [button("signin-plain", () => this.choose(), "Back")] : []), this.cancelButton("Not now"))];
  }

  private drawStep(): [string, ...HTMLElement[]] {
    const signin = this.signin, name = this.name;
    const other = button("signin-plain", () => this.stop("choose"), "Choose another AI"), cancel = this.cancelButton("Cancel");
    if (this.asking) return [signin ? this.step(signin).title : `Sign in to ${name}`, busyLine("One moment…"), this.foot(other, cancel)];
    const step = signin && this.step(signin);
    if (!step || step.problem) {
      const instead = signInInstead(this.provider, this.options), content = [button("signin-pill", () => this.start(this.provider), "Try again")];
      if (instead) content.push(button("signin-pill", () => this.start(instead), "Use the browser instead"));
      return [step?.title ?? `Sign in to ${name}`, problemLine(this.problem || step?.problem || ""), this.foot(...content, other, cancel)];
    }
    if (signin.state === "done") return this.late()
      ? [step.title, problemLine("You are signed in, but omp still asks for a sign-in."), this.foot(button("signin-pill", () => this.stop("choose"), "Try again"), this.terminalButton())]
      : [step.title, busyLine(step.busy)];
    const content: HTMLElement[] = [el("p", "signin-about", this.waiting || this.held !== null ? "You do this once. Your message is sent right after." : "You do this once.")];
    if (step.address) content.push(button("signin-main button-filled", () => this.open(signin, step.address), icon("out"), step.open));
    if (step.code) content.push(el("p", "signin-label", "Enter this code on the page that opens"), this.drawCode(step.code));
    if (step.refused) content.push(problemLine(step.refused));
    if (this.problem || this.offline) content.push(problemLine(this.problem || this.offline));
    if (step.field) content.push(...this.drawField(signin, step.field));
    if (step.busy) content.push(busyLine(step.busy));
    return [step.title, ...content, this.foot(other, cancel)];
  }

  private step(signin: AgentSignin) { return signInStep(signin, this.name, catchesReturn(), this.answered === signin.id); }

  private drawCode(code: string): HTMLElement {
    const copy = button("signin-pill", () => void Desk.gramCopyText(code).then(() => { copy.textContent = "Copied"; }, () => { copy.textContent = "Couldn't copy"; }), "Copy");
    return el("div", "signin-code", el("span", "", code), copy);
  }

  private drawField(signin: AgentSignin, field: SignInField): HTMLElement[] {
    const key = JSON.stringify([signin.id, signin.input]);
    if (this.field?.key !== key) {
      const input = el("input", ""); input.type = field.secret ? "password" : "text";
      input.autocomplete = "off"; input.spellcheck = false; input.setAttribute("autocapitalize", "off");
      this.field = { key, input };
    }
    const input = this.field.input, empty = field.kind === "text";
    input.placeholder = field.placeholder; input.setAttribute("aria-label", field.label || field.placeholder);
    const go = () => { const value = input.value.trim(); if (value || empty) this.submit(value); };
    const act = button("signin-pill", () => {
      if (input.value.trim() || empty) { go(); return; }
      // Without the right to read it, the person pastes in the field.
      void Promise.resolve().then(() => navigator.clipboard.readText()).then(text => { input.value = text.trim(); say(); }, () => undefined).then(() => input.focus());
    });
    const say = () => { act.textContent = input.value.trim() || empty ? "Continue" : "Paste"; };
    say();
    input.oninput = say;
    input.onkeydown = event => { if (event.key === "Enter" && !event.isComposing) { event.preventDefault(); go(); } };
    const row = el("div", "signin-field", input, act);
    return [...(field.label ? [el("p", field.spare ? "signin-label spare" : "signin-label", field.label)] : []), row];
  }

  private open(signin: AgentSignin, address: string) {
    void Desk.openAgentSignin(this.page.token, signin.id, address, catchesReturn() ? signin.callback ?? null : null)
      .catch(() => { if (this.signin?.id === signin.id) { this.problem = "The page did not open. Try again."; this.redraw(); } });
  }

  private terminalButton() { return button("signin-plain", () => this.page.openTerminal(), "Open the terminal"); }
  private cancelButton(text: string) { return button("signin-plain", () => this.stop("closed"), text); }
  private foot(...buttons: HTMLElement[]) { return el("div", "signin-foot", ...buttons); }
}

/** The desktop app listens where a sign-in page ends; a browser and the phone can't. */
function catchesReturn(): boolean { return !webGuest && !isAndroidApp(); }
function busyLine(text: string): HTMLElement { const line = el("p", "signin-busy", text); line.setAttribute("role", "status"); return line; }
function problemLine(text: string): HTMLElement { const line = el("p", "signin-problem", text); line.setAttribute("role", "alert"); return line; }

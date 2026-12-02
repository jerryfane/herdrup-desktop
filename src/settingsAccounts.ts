import { Desk, events } from "./mygo";
import type { AccountLoginState } from "./mygo";
import { agentGuideFooter, type Glyph } from "./copyForAgent";
import { accountsAgentPrompt } from "./agentPrompts";
import { errorText } from "./errors";
import { formField } from "./formField";
import { confirmAlert, dialogShell, footerButton } from "./overlay";
import { selectPicker } from "./selectPicker";

type Account = {
  id: string; kind: string; label: string; config_dir: string; email?: string; active: boolean;
  readiness?: { ready: boolean; detail?: string };
  usage?: { plan?: string; tier?: string; source?: string; primary_used_percent?: number; secondary_used_percent?: number; resets_at?: string; windows?: { label: string; used_percent?: number; resets_at?: string }[] };
};
function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = ""): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag); node.className = cls; node.textContent = text; return node;
}
function button(label: string, action: () => void) {
  const node = el("button", "", label); node.type = "button"; node.onclick = action; return node;
}
function accountsFrom(json: string): Account[] { return (JSON.parse(json) as { accounts: Account[] }).accounts ?? []; }
const KINDS: Record<string, string> = { claude: "Claude", codex: "Codex", kimi: "Kimi" };
const SETUP_WARNING = "A setup token stays valid for a long time. It is kept only in this account's config home; never export CLAUDE_CODE_OAUTH_TOKEN globally.";

/** The index row value, the page header line (amber when anything is exhausted) and the
 * exhausted accounts' labels for the Settings suggestion (HerdrApp.swift 8087-8110, 8161, 8428-8440). */
export interface AccountSummary { value: string; header: string; warn: boolean; exhausted: string[] }

export class AccountSettings {
  readonly root = el("section", "settings-section");
  private token = "";
  private accounts: Account[] = [];
  private modal: HTMLDialogElement | null = null;
  private busy = false;
  private loading = false;
  private error = "";
  private menu: { id: string; token: string; account: Account } | null = null;
  constructor(private report: (message: unknown) => void, private glyph: Glyph, private summarize: (summary: AccountSummary) => void) {
    events.settingsAccountMenu.on(choice => {
      const menu = this.menu;
      if (!menu || menu.id !== choice.id || menu.token !== choice.token || this.token !== choice.token) return;
      this.menu = null; this.performAction(menu.account, choice.action, choice.agentCount);
    });
    this.render();
  }
  setScope(token: string) {
    if (token === this.token) return;
    this.closeDialogs(); this.token = token; this.accounts = []; this.error = ""; this.busy = false;
    this.loading = !!token; this.render();
    if (token) void this.refresh();
  }
  closeDialogs() { this.menu = null; this.modal?.close(); }
  /** Puts modal in the page as the one open dialog, closing the one before: closeDialogs and a
   *  scope change close it, and it leaves the page once closed. */
  private track(modal: HTMLDialogElement) {
    this.closeDialogs(); document.body.append(modal); this.modal = modal;
    modal.addEventListener("close", () => { if (this.modal === modal) this.modal = null; modal.remove(); }, { once: true });
  }
  private dialog(title: string) {
    const modal = el("dialog", "settings-sheet");
    const header = el("header", "settings-sheet-header"); header.append(el("h2", "", title), button("Close", () => modal.close()));
    modal.append(header); this.track(modal);
    return modal;
  }
  /** A dialog in the one overlay shell (overlay.ts): title, X, body, footer, in a form whose submit
   *  the caller handles. */
  private shell(title: string) {
    const shell = dialogShell({ kind: "dialog", title, form: true, cls: "settings-account-dialog" });
    this.track(shell.dialog);
    return shell;
  }
  private async refresh() {
    const token = this.token;
    try { const accounts = accountsFrom(await Desk.settingsAccounts(token)); if (this.token === token) { this.accounts = accounts; this.error = ""; } }
    catch (error) { if (this.token === token) this.error = errorText(error); }
    finally { if (this.token === token) { this.loading = false; this.render(); } }
  }
  private render() {
    const exhausted = this.accounts.filter(account => !account.active).map(account => account.label);
    const n = this.accounts.length, settled = !!this.token && !this.loading;
    this.summarize({
      value: !settled ? "" : n ? String(n) : this.error ? "Unavailable" : "None",
      header: !settled ? "" : n ? `${n} subscription${n === 1 ? "" : "s"}${exhausted.length ? ` · ${exhausted.length} exhausted` : ""}` : this.error ? "Unavailable" : "None configured yet",
      warn: settled && exhausted.length > 0,
      exhausted: settled ? exhausted : [],
    });
    const card = el("div", "settings-group");
    for (const account of this.accounts) card.append(this.accountRow(account));
    if (!this.accounts.length) {
      const empty = el("div", "settings-account-empty");
      empty.append(el("p", "", this.loading ? "Loading accounts…" : this.token ? "No accounts configured." : "Connect to a home box to see its accounts."));
      if (!this.loading && this.token) empty.append(el("p", "settings-row-subtitle", "Subscriptions set up on your home box appear here."));
      card.append(empty);
    }
    const add = button("Add account", () => this.add()); add.className = "settings-plain-row"; add.disabled = !this.token || this.busy;
    const guide = button("How accounts work", () => this.guide()); guide.className = "settings-plain-row";
    card.append(add, guide);
    this.root.replaceChildren(el("h2", "settings-section-label", "ACCOUNTS"), card);
    if (this.error) this.root.append(el("p", "settings-inline-error", this.error));
  }
  private accountRow(account: Account) {
    const node = el("div", "settings-account-row"); node.tabIndex = 0;
    const identity = el("span", "settings-account-identity", account.kind.slice(0, 1).toUpperCase()); identity.setAttribute("aria-hidden", "true");
    const lines = el("div", "settings-row-lines");
    lines.append(el("div", "settings-row-label", account.label), el("div", "settings-row-subtitle", [account.kind, account.usage?.plan || account.usage?.tier].filter(Boolean).join(" · ")));
    if (account.email) lines.append(el("div", "settings-account-email", account.email));
    if (account.readiness && !account.readiness.ready) lines.append(el("div", "settings-row-subtitle", account.readiness.detail || "Not ready to resume agents"));
    const trailing = el("div", "settings-account-trailing");
    const windows = account.usage?.windows?.length ? account.usage.windows : [
      { label: "5h", used_percent: account.usage?.primary_used_percent, resets_at: account.usage?.resets_at },
      { label: "Weekly", used_percent: account.usage?.secondary_used_percent },
    ];
    for (const window of windows) {
      if (window.used_percent === undefined) continue;
      const meter = el("div", "settings-usage"), percent = Math.max(0, Math.min(100, window.used_percent));
      const progress = el("progress"); progress.max = 100; progress.value = percent; progress.setAttribute("aria-hidden", "true");
      meter.append(progress, el("span", "settings-usage-essential", `${Math.round(percent)}% · ${window.label}`));
      let description = `${Math.round(percent)}% · ${window.label}`;
      if (window.resets_at) {
        const reset = new Date(window.resets_at);
        if (!Number.isNaN(reset.getTime())) {
          const hint = reset.toDateString() === new Date().toDateString() ? reset.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : reset.toLocaleDateString([], { weekday: "short" });
          meter.append(el("span", "settings-usage-reset", `· ${hint}`)); description += ` · resets ${hint}`; meter.title = `Resets ${reset.toLocaleString()}`;
        }
      }
      if (account.usage?.source === "live") description += " · live";
      meter.setAttribute("aria-label", description); meter.setAttribute("role", "img");
      trailing.append(meter);
    }
    const status = el("span", "settings-account-status"); const dot = el("span", "settings-status-dot"); dot.dataset.state = account.active ? "reachable" : "unreachable";
    status.append(dot); status.setAttribute("aria-label", account.active ? "active" : "exhausted");
    if (!account.active) { status.append(document.createTextNode("exhausted")); status.classList.add("settings-account-exhausted"); }
    trailing.append(status);
    const actions = button("•••", () => this.actions(account)); actions.setAttribute("aria-label", `Actions for ${account.label}`); actions.setAttribute("aria-haspopup", "menu"); actions.setAttribute("aria-expanded", "false"); actions.disabled = this.busy;
    node.append(identity, lines, trailing, actions);
    node.addEventListener("contextmenu", event => { event.preventDefault(); if (!this.busy) this.actions(account); });
    node.addEventListener("keydown", event => { if (event.key === "F10" && event.shiftKey || event.key === "ContextMenu") { event.preventDefault(); if (!this.busy) this.actions(account); } });
    return node;
  }
  private actions(account: Account) {
    const id = crypto.randomUUID(), token = this.token; this.menu = { id, token, account };
    void Desk.settingsAccountMenu(token, id, account.id).catch(error => { if (this.menu?.id === id && token === this.token) this.report(error); });
  }
  private performAction(account: Account, action: string, count: number) {
    if (action === "login") { this.login(account); return; }
    if (action === "swap") {
      this.confirm(`Use ${account.label} for all ${account.kind} agents?`, `This restarts ${count} agent${count === 1 ? "" : "s"} on this subscription.`, `Move ${count} agents`, async token => {
        const result = await Desk.swapSettingsAccount(token, account.id); if (token === this.token) { this.report(result); await this.refresh(); }
      });
    } else if (action === "logout") {
      this.confirm(`Log out ${account.label}?`, "This clears this account's Claude sign-in, not its registration or other accounts.", "Log out", async token => {
        const accounts = accountsFrom(await Desk.logoutSettingsAccount(token, account.id));
        if (token === this.token) { this.accounts = accounts; this.report("Logout command sent. The refreshed account identity is shown below."); }
      });
    } else if (action === "remove") {
      this.confirm(`Remove ${account.label}?`, "Remove its registration from the home box. Its config directory and credentials stay in place and can be registered again.", "Remove account", async token => {
        const accounts = accountsFrom(await Desk.removeSettingsAccount(token, account.id)); if (token === this.token) this.accounts = accounts;
      });
    }
  }
  private confirm(title: string, description: string, label: string, action: (token: string) => Promise<void>) {
    const token = this.token, modal = this.dialog(title); modal.append(el("p", "", description));
    modal.append(button("Cancel", () => modal.close()), button(label, () => {
      modal.close(); if (token !== this.token || this.busy) return;
      this.busy = true; this.render();
      void action(token).catch(error => { if (token === this.token) this.report(error); }).finally(() => { if (token === this.token) { this.busy = false; this.render(); } });
    })); modal.showModal();
  }
  private add() {
    const token = this.token, shell = this.shell("Add account"), modal = shell.dialog, form = shell.form!;
    const kind = el("select");
    for (const [value, name] of Object.entries(KINDS)) { const option = el("option", "", name); option.value = value; kind.append(option); }
    // The select is only the value model; the field labels the picker's button drawn for it.
    const kindField = formField("Kind", selectPicker(kind, this.glyph("chevron.up.chevron.down", 13, "medium"), "settings-account-kind"));
    const label = el("input"); label.placeholder = "Claude · work"; label.required = true;
    const labelField = formField("Label", label, "You can log in to it next, or later from Accounts.");
    label.oninput = () => labelField.invalid(null);
    const submit = footerButton("Add account", "primary"); submit.type = "submit";
    shell.add(kindField.root, labelField.root);
    shell.footer.append(footerButton("Cancel", "ghost", () => modal.close()), submit);
    form.onsubmit = event => {
      event.preventDefault(); if (token !== this.token || submit.disabled) return;
      submit.disabled = true; labelField.invalid(null); const selectedKind = kind.value, selectedLabel = label.value.trim();
      void Desk.createSettingsAccount(token, selectedKind, selectedLabel).then(json => {
        if (token !== this.token) return;
        this.accounts = accountsFrom(json); this.render();
        const created = this.accounts.findLast(account => account.kind === selectedKind && account.label === selectedLabel);
        const stillOpen = modal.open; modal.close();
        if (stillOpen && created?.kind === "claude" && created.config_dir) this.login(created);
      }).catch(reason => { if (token === this.token && modal.open) { labelField.invalid(errorText(reason)); submit.disabled = false; } });
    };
    shell.show({ initial: label });
  }
  private login(account: Account) {
    const token = this.token, loginID = crypto.randomUUID(), shell = this.shell(`Log in to ${KINDS[account.kind] ?? account.kind}`), modal = shell.dialog, form = shell.form!;
    // Which account, and the config home its credentials go to, in mono under the title: the two
    // are the dialog's header, spaced by their own gap rather than the body's.
    const who = el("p", "settings-account-who");
    who.append(el("span", "settings-account-who-label", account.label), el("span", "settings-account-who-dir", account.config_dir));
    const head = el("header", "settings-account-head");
    form.insertBefore(head, shell.title); head.append(shell.title, who);
    const link = button("Open sign-in link", () => { if (current?.url) void Desk.openExternalURL(current.url).catch(error => { say(errorText(error), true); }); });
    link.className = "button-secondary settings-account-link"; link.append(this.glyph("arrow.up.right", 13, "semibold")); link.disabled = true;
    const again = footerButton("Get a new link", "ghost", () => { void start(false); });
    const links = el("div", "settings-account-links"); links.append(link, again);
    const code = el("input", "text-input--machine settings-account-code"); code.type = "password"; code.autocomplete = "off"; code.spellcheck = false; code.placeholder = "Paste the code from your browser";
    const codeField = formField("Authorization code", code);
    // Progress (getting a link, signing in, signed in) as a dim note; a refused code or a failed call as the field's red-dot error line.
    const note = el("p", "dialog-note"); note.setAttribute("aria-live", "polite");
    // A text already shown isn't written again: each poll repeats it, and a live region would say it again.
    const say = (message: string, problem = false) => {
      codeField.invalid(problem ? message : null);
      const text = problem ? "" : message;
      if (note.textContent !== text) note.textContent = text;
      note.hidden = problem || !message;
    };
    // The setup-token question goes with this login: whatever closes the login (a scope change, signing in) closes it too.
    const asking = new AbortController();
    const setup = footerButton("Use a setup token…", "ghost", () => {
      void confirmAlert("Log in with a setup token?", SETUP_WARNING, "Use setup token", { cancel: "Back", trigger: setup, signal: asking.signal }).then(chosen => { if (chosen) void start(true); });
    });
    setup.classList.add("settings-account-footer-start");
    const submit = footerButton("Sign in", "primary"); submit.type = "submit"; submit.disabled = true;
    shell.add(el("p", "dialog-desc", "Open the sign-in link, approve access in your browser, then paste the code it shows."), links, codeField.root, note);
    shell.footer.append(setup, submit);
    let current: AccountLoginState | null = null, timer = 0, serial = 0, closed = false, sending = false, starting = false;
    const valid = () => !closed && token === this.token && modal.open;
    const update = (state: AccountLoginState) => {
      current = state; link.disabled = !state.url;
      // The link-ready message repeats the description above; every other phase says something new.
      say(state.phase === "linkReady" ? "" : state.message, state.phase === "rejected");
      submit.disabled = sending || !state.url || state.phase === "submitting" || state.phase === "signedIn";
      code.disabled = state.phase === "signedIn";
    };
    const poll = async (at: number) => {
      if (!valid() || at !== serial) return;
      try {
        const state = await Desk.pollAccountLogin(token, loginID); if (!valid() || at !== serial) return; update(state);
        if (state.phase === "signedIn") { code.value = ""; timer = window.setTimeout(() => { if (valid()) { modal.close(); void this.refresh(); } }, 1600); return; }
      } catch (error) { if (valid() && at === serial) say(errorText(error), true); }
      if (valid() && at === serial) timer = window.setTimeout(() => { void poll(at); }, 4000);
    };
    const start = async (setupToken: boolean) => {
      if (starting || sending || !valid()) return;
      starting = true;
      const at = ++serial; window.clearTimeout(timer); submit.disabled = true; link.disabled = true; code.value = ""; say("Getting a sign-in link…");
      try { const state = await Desk.startAccountLogin(token, loginID, account.id, setupToken); if (valid() && at === serial) { update(state); void poll(at); } }
      catch (error) { if (valid() && at === serial) say(errorText(error), true); }
      finally { starting = false; }
    };
    form.onsubmit = event => {
      event.preventDefault(); if (submit.disabled || !code.value.trim()) return;
      sending = true; submit.disabled = true; const at = ++serial; window.clearTimeout(timer);
      void Desk.submitAccountLogin(token, loginID, code.value).then(() => { if (valid() && at === serial && current) update({ ...current, phase: "submitting", message: "Signing you in…" }); })
        .catch(error => { if (valid() && at === serial) say(errorText(error), true); })
        .finally(() => { sending = false; if (valid() && at === serial && current) { submit.disabled = current.phase === "submitting" || current.phase === "signedIn"; void poll(at); } });
    };
    modal.addEventListener("close", () => { closed = true; asking.abort(); serial++; window.clearTimeout(timer); code.value = ""; void Desk.closeAccountLogin(token, loginID).catch(() => undefined); }, { once: true });
    shell.show({ initial: code }); void start(false);
  }
  private guide() {
    const modal = this.dialog("How accounts work");
    modal.append(el("p", "", "Accounts are subscriptions registered on your home box. Their credentials stay in separate config directories on that box, never in this app."), el("p", "", "Add an account, then sign in. Claude supports in-app sign-in; for Codex or Kimi, sign in on the box using that account's config directory."), el("p", "", "Use an account's menu to move all agents of the same kind, log out, or remove its registration. Moving agents restarts their current turns. Readiness and usage are checked by the home box."));
    modal.append(agentGuideFooter(accountsAgentPrompt, this.glyph, this.report, () => modal.close())); modal.showModal();
  }
}

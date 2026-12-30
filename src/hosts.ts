import { AccountWelcome } from "./herdrupAccount";
import { Desk, events } from "./mygo";
import type { Machine, PairingOffer, PairOpenTarget, PairRequestView, SavedMachine, SyncedMachine, SyncedShare } from "./mygo";
import { element, hostGlyph, hostHomeHeader, hostRowChevron, hostRowIcon, hostRowLines, hostSection, type BrowserAccess, type SymbolRenderer } from "./hostHome";
import { isOpenTarget, machineWrites, notAddedLine, pairFailuresAfter, pairLayout, pairNextStep, pairProblemNote, pairRequestCard, pairResultSection, pairResultTarget, showPairing, showPairChoice, thisDevice, type MachineAt } from "./pairing";
import { showGuestAccept, showGuestScan } from "./guestAccept";
import { spinner } from "./spinner";
import desktopIcon from "../third_party/phosphor/web/desktop.svg?url";
import { sharedMachines, sharedSection, syncedSharesNow } from "./sharedWithYou";
import { grantKey } from "./grantKey";
import { pruneChatMachines } from "./chatMemory";
import networkIcon from "../third_party/phosphor/web/network.svg?url";
import lockOpenIcon from "../third_party/phosphor/web/lock-open.svg?url";
import { dialogShell, footerButton } from "./overlay";
import { formField } from "./formField";
import { hostEditorView, keyPathOf, latestProfile, moreSummary, parsePort, patchOf, profileKey, signInOf, type HostFields, type SignIn } from "./hostEditor";

// HerdrSetup (HerdrApp.swift 746-760). Only "this iPhone" becomes "this device" (Android)
// or "this computer" (desktop); the rest of the copy is the native text.
const setup = {
 install: "curl -fsSL https://herdrup.app/install.sh | sh",
 pair: PAIR_COMMAND,
 start: "herdr",
 ssh: "SSH is enabled on the computer. On Mac, turn on Remote Login.",
};
import { PAIR_COMMAND } from "./pairWizard";
import qrIcon from "../third_party/phosphor/web/qr-code.svg?url";
import clipboardIcon from "../third_party/phosphor/web/clipboard.svg?url";
import { errorText } from "./errors";
import { appleSymbols, isAndroidApp, thisDeviceNoun } from "./platform";
import { deskOffers } from "./shellModel";

function action(text: string, run: () => void) {
 const button = element("button", "", text); button.type = "button"; button.onclick = run; return button;
}

// `holdChanged` re-renders the window when the connecting hold starts or ends.
export function initHosts(container: HTMLElement, form: HTMLFormElement, showAgents: () => void, symbol: SymbolRenderer, holdChanged: () => void, openAccount: () => void) {
 const home = element("div", "host-home");
 // The account avatar (accountAvatar.ts) at the end of the logo row; it opens Settings, HerdrUp
 // account, which is also where signing in happens.
 const header = hostHomeHeader(symbol, openAccount);
 // "Welcome back" while the account has machines to pair here (1B-dk), else the plain title; a
 // sign-out puts the plain one back.
 let hasShares = false;
 const drawIdentity = (welcomeBack: boolean) => header.title(welcomeBack ? "Welcome back" : "herdrup",
  welcomeBack ? (accountHint ? `Signed in · ${accountHint}` : "Signed in") : hasShares ? "your shared agents" : "connect to your machine");
 const { root: section, rows } = hostSection("SAVED");
 const message = element("p", "host-home-message"); message.setAttribute("role", "status"); message.hidden = true;
 const report = (error: unknown) => { message.textContent = errorText(error); message.hidden = false; };
 // The Add / Edit host dialog (modal review 3B, edit below): Nickname, User and Host, the "Sign
 // in with" choice over the one field it needs, port and session folded under More options, and
 // "Connect after saving" picking the one primary's label. main.ts fills the index.html inputs by
 // name too, so they stay in this form; each edit puts it in a fresh overlay.ts dialog.
 let sheet: HTMLDialogElement | null = null;
 const named = (name: string) => form.elements.namedItem(name) as HTMLInputElement;
 const hostInput = named("host"), portInput = named("port"), userInput = named("user");
 const keyInput = named("keyPath"), passwordInput = named("password"), sessionInput = named("session");
 const nickname = element("input", ""); nickname.name = "nickname"; nickname.placeholder = "My Mac"; nickname.autocomplete = "off";
 const userHost = element("div", "host-editor-pair host-editor-pair--wide");
 userHost.append(formField("User", userInput).root, formField("Host", hostInput).root);
 const defaultSignIn: SignIn = isAndroidApp() ? "password" : "key";
 let signIn: SignIn = defaultSignIn;
 const signInCaption = element("span", "form-field-label", "Sign in with"); signInCaption.id = "host-editor-sign-in";
 const signInChoice = element("div", "host-editor-segmented"); signInChoice.setAttribute("role", "radiogroup"); signInChoice.setAttribute("aria-labelledby", signInCaption.id);
 const choose = (value: SignIn) => { signIn = value; draw(); signInChoice.querySelector<HTMLElement>('[aria-checked="true"]')?.focus(); };
 const signInButtons = (["key", "password"] as const).map(value => {
  const button = action(value === "key" ? "Key file" : "Password", () => choose(value));
  button.className = "button-plain"; button.setAttribute("role", "radio"); button.dataset.value = value; return button;
 });
 signInChoice.append(...signInButtons);
 // A radio group moves with the arrows: either one picks the other choice.
 signInChoice.addEventListener("keydown", event => {
  if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) return;
  event.preventDefault(); choose(signIn === "key" ? "password" : "key");
 });
 keyInput.setAttribute("aria-label", "Private key file"); passwordInput.setAttribute("aria-label", "Password");
 const passwordHint = element("p", "form-field-hint", "Asked each time you connect. Never saved."); passwordHint.id = "host-editor-password-hint";
 passwordInput.setAttribute("aria-describedby", passwordHint.id);
 const auth = element("div", "host-editor-auth"); auth.append(signInCaption, signInChoice, keyInput, passwordInput, passwordHint);
 const more = element("details", "host-editor-more");
 const moreSummaryRow = element("summary", "");
 const moreEnd = element("span", "host-editor-more-end");
 moreSummaryRow.innerHTML = `<svg class="host-editor-chev" viewBox="0 0 24 24" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>`;
 moreSummaryRow.append(element("span", "", "More options"), moreEnd);
 const moreFields = element("div", "host-editor-pair");
 const portField = formField("Port", portInput);
 moreFields.append(formField("herdr session", sessionInput).root, portField.root);
 more.append(moreSummaryRow, moreFields);
 // The port has no browser rule (no pattern, no maxlength): parsePort is its one rule, so the
 // field, the fold's read-back and the save agree on it.
 // A port out of range shows the field's error line until it reads as one (parsePort).
 portInput.addEventListener("input", () => { if (parsePort(portInput.value) !== null) portField.invalid(null); draw(); });
 sessionInput.addEventListener("input", () => draw());
 keyInput.addEventListener("input", () => keyInput.setCustomValidity(""));
 const connectRow = element("label", "host-editor-switch-row");
 const connectSwitch = element("input", "settings-switch"); connectSwitch.type = "checkbox"; connectSwitch.setAttribute("role", "switch");
 connectSwitch.onchange = () => draw();
 connectRow.append(element("span", "", "Connect after saving"), connectSwitch);
 const fields = element("div", "host-editor-fields");
 fields.append(formField("Nickname", nickname).root, userHost, auth, more, connectRow);
 const error = element("p", "form-field-error"); error.setAttribute("role", "alert"); error.hidden = true;
 form.className = "host-editor-form"; form.replaceChildren(fields, error);
 const cancel = footerButton("Cancel", "ghost", () => sheet?.close());
 const submit = footerButton("Save & Connect", "primary"); submit.type = "submit"; submit.setAttribute("form", form.id);
 /** Shows what the sign-in choice and the switch ask for (hostEditorView). */
 function draw() {
  const view = hostEditorView({ editing: editing !== null, signIn, connect: connectSwitch.checked });
  for (const button of signInButtons) { const on = button.dataset.value === signIn; button.setAttribute("aria-checked", String(on)); button.tabIndex = on ? 0 : -1; }
  // The inactive sign-in field is disabled, so its value or error never blocks the other's submit.
  keyInput.hidden = signIn !== "key"; keyInput.required = signIn === "key"; keyInput.disabled = signIn !== "key";
  passwordInput.hidden = !view.passwordField; passwordInput.required = view.passwordField; passwordInput.disabled = !view.passwordField;
  passwordHint.hidden = signIn !== "password";
  connectRow.hidden = !view.connectSwitch;
  submit.textContent = view.submit;
  moreEnd.textContent = moreSummary(parsePort(portInput.value), sessionInput.value);
 }
 const add = action("Add host", () => edit()); add.className = "host-add button-secondary button-large";
 // The first-run smoke (app/smoke.go) finds the host actions and the welcome by these hooks.
 add.dataset.smoke = "host-action";
 void symbol("plus", 15, "semibold").then(icon => { icon.setAttribute("aria-hidden", "true"); add.prepend(icon); });
 /** Counts that the user opened a way to connect a computer: a code, another device's approval, the form. */
 const noteConnectTried = () => { if (deskOffers("noteConnectTried")) void Desk.noteConnectTried().catch(() => {}); };
 const startPairing = (offer?: PairingOffer) => {
  noteConnectTried();
  return showPairing(refresh, async machine => { await Desk.selectMachine(machine.id, ""); showAgents(); }, () => edit(), offer);
 };
 const pair = action("Scan pairing code", () => startPairing()); pair.className = "host-pair button-filled button-large";
 pair.dataset.smoke = "host-action";
 // 1B-dk "Welcome back": the account's machines this device hasn't saved, each to pair here.
 // Rows are the saved rows' neutral style (no colour per machine).
 const { root: synced, rows: syncedRows } = hostSection("FROM YOUR ACCOUNT", "host-home-synced"); synced.hidden = true;
 let syncedMachines: SyncedMachine[] = [];
 let accountHint: string | null = null; // null: signed out
 // The latest Pair this device press: only its availability reply goes on (an earlier one is stale).
 let pairTurn = 0;
 const pairSynced = async (m: SyncedMachine) => {
  const turn = ++pairTurn;
  // pair-v1 (option B): with the service offering it, the choice between another device's
  // approval and herdr pair (n2); without it (or signed out), the way it always was: a key
  // machine pairs with `herdr pair` (its key is made here); a password one is added with its
  // fields filled, and the password typed here.
  const offered = accountHint !== null && await Desk.pairRequestOffered().catch(() => false);
  if (turn !== pairTurn) return;
  if (offered) {
   showPairChoice({ password: syncedMachines.some(s => !s.key), approve: () => void startRequest(), qr: () => startPairing() }, qrGlyph(16));
   return;
  }
  if (m.key) startPairing();
  else edit(undefined, { nickname: m.nickname ?? "", host: m.host, port: m.port, user: m.user, keyPath: "", session: "" });
 };
 const drawSynced = () => {
  synced.hidden = accountHint === null || syncedMachines.length === 0;
  syncedRows.replaceChildren(...syncedMachines.map(m => {
   const row = element("div", "host-home-row host-home-synced-row");
   // A machine the other device couldn't add the key to says why, and keeps its button.
   const failed = pairView?.phase === "done" ? pairView.machines.find(r => r.result === "failed" && r.syncedId === m.id) : undefined;
   const lines = hostRowLines(m.nickname?.trim() || m.host, failed ? notAddedLine(pairView!, failed)
    : `${m.user}@${m.host}${m.port !== 22 ? `:${m.port}` : ""} · synced from your account`);
   const pairButton = action("Pair this device", () => void pairSynced(m)); pairButton.className = "host-home-pair-synced";
   row.append(lines, pairButton);
   return row;
  }));
  drawIdentity(accountHint !== null && syncedMachines.length > 0);
  // The results leave out a failed machine the account lists (its row here says why).
  drawPair();
 };
 // ---- Pair from another device (pair-v1), this computer asking ----
 // The request lives in Go (Desk.pairRequest*); the page reads it on a timer while it shows
 // (pairReadDelay), so the reads stop with the page. The card (n3/n5) sits under the header; the
 // machines it saved (n4) list under "PAIRED BY …" in place of their SAVED rows.
 const here = thisDevice(navigator.platform);
 const pairBox = element("div", "host-home-pair-request");
 let pairView: PairRequestView | null = null;
 // The machines saved here, as the last refresh read them (null before it): a result whose
 // machine is gone says so, and the rest have the saved host's menu.
 let savedList: SavedMachine[] | null = null;
 let pairStarted = 0, pairExpiresAt = 0, pairFailures = 0, pairTimer: ReturnType<typeof setTimeout> | undefined;
 const rowGlyphs: { icon: Node | null; chevron: Node | null } = { icon: null, chevron: null };
 void hostGlyph(symbol, "desktopcomputer", desktopIcon).then(icon => { rowGlyphs.icon = icon; drawPair(); });
 void symbol("chevron.right", 13, "semibold").then(chevron => { rowGlyphs.chevron = chevron; drawPair(); });
 const glyphs = {
  machine: () => (rowGlyphs.icon?.cloneNode(true) as HTMLElement | undefined) ?? element("span", ""),
  chevron: () => (rowGlyphs.chevron?.cloneNode(true) as HTMLElement | undefined) ?? element("span", ""),
 };
 function qrGlyph(size: number): HTMLElement {
  if (appleSymbols()) { const slot = element("span", "pairing-choice-glyph"); void symbol("qrcode.viewfinder", size, "semibold").then(icon => slot.append(icon)); return slot; }
  const icon = element("span", "host-action-glyph"); icon.style.width = icon.style.height = `${size}px`; icon.style.setProperty("--host-icon", `url("${qrIcon}")`); return icon;
 }
 /** The saved machines the results list shows as rows to open (joined by profile, pairResultTarget):
  *  their SAVED rows step aside. A profile saved since at a result's address keeps its row. */
 const pairShown = () => new Set(pairView && pairLayout(pairView).results ? pairView.machines.flatMap(m => { const id = pairResultTarget(m, savedList); return id ? [id] : []; }) : []);
 function drawPair() {
  const view = pairView, layout = view ? pairLayout(view) : null;
  home.classList.toggle("host-home-pairing", !!layout?.card && layout.card !== "ended");
  if (!view || !layout) { pairBox.replaceChildren(); return; }
  const parts: HTMLElement[] = [];
  if (layout.card) parts.push(...pairRequestCard(view, here, accountHint ?? "", pairExpiresAt, {
   cancel: () => void cancelRequest(), again: () => void startRequest(), qr: () => startPairing(),
  }));
  if (layout.results) parts.push(...pairResultSection(view, here, syncedMachines, savedList, glyphs, {
   open: target => void openPaired(target), qr: () => startPairing(),
   // The row's profile as it drew it: one changed since gets the redrawn list, not a menu.
   menu: (target, x, y) => { const machine = savedList?.find(m => isOpenTarget(m, target)); if (machine) openMachineMenu(machine, x, y, target); else void refresh(); },
  }));
  const problem = pairProblemNote(view); if (problem) parts.push(problem);
  pairBox.replaceChildren(...parts);
 }
 function showRequest(view: PairRequestView | null) {
  const before = pairView;
  pairView = view;
  if (view && view.id !== before?.id) { pairStarted = Date.now(); pairFailures = 0; }
  if (view && (view.phase === "waiting" || view.phase === "claimed")) pairExpiresAt = Date.now() + view.expiresIn * 1000;
  drawSynced();
  // A list saved machines, one is gone, or the results took their rows: SAVED and the account's list redraw.
  const shown = (v: PairRequestView | null) => `${v?.machines.filter(m => m.profileId && m.reach !== "removed").length ?? 0}:${!!v && pairLayout(v).results}`;
  if (shown(view) !== shown(before)) void refresh();
  schedulePair();
 }
 function schedulePair() {
  clearTimeout(pairTimer);
  const view = pairView; if (!view) return;
  const next = pairNextStep(view, Date.now() - pairStarted, pairFailures); if (!next) return;
  pairTimer = setTimeout(() => void (next.connect ? connectPaired(view.id) : readRequest(view.id)), next.wait);
 }
 async function readRequest(id: string) {
  try { const view = await Desk.pairRequestRead(id); if (pairView?.id === id) { pairFailures = pairFailuresAfter(view, pairFailures); message.hidden = true; showRequest(view); } }
  catch (failure) {
   if (pairView?.id !== id) return;
   // Gone here (another window asked again): show what Go has now; else say why and read again
   // later, the request as it was meanwhile.
   const now = await Desk.pairRequestCurrent().catch(() => undefined);
   if (pairView?.id !== id) return;
   if (now !== undefined && now?.id !== id) { showRequest(now); return; }
   report(failure); pairFailures++; schedulePair();
  }
 }
 async function connectPaired(id: string) {
  try { const view = await Desk.pairRequestConnect(id); if (pairView?.id === id) { pairFailures = 0; showRequest(view); } }
  catch (failure) { if (pairView?.id === id) { pairFailures++; report(failure); schedulePair(); } }
 }
 async function startRequest() {
  message.hidden = true;
  noteConnectTried();
  try { showRequest(await Desk.pairRequestStart()); } catch (failure) { report(failure); }
 }
 async function cancelRequest() {
  const view = pairView; if (!view) return;
  clearTimeout(pairTimer); pairView = null; drawSynced();
  try { await Desk.pairRequestCancel(view.id); } catch (failure) { report(failure); }
 }
 /** Opens a result row's profile only while it is the one the row drew (Go checks again as it
  *  selects it); one changed or replaced since redraws the list instead. */
 async function openPaired(target: PairOpenTarget) {
  message.hidden = true;
  try {
   const machine = (await Desk.machines()).find(m => isOpenTarget(m, target)); if (!machine) { void refresh(); return; }
   const secret = machine.keyPath ? "" : await password(machine); if (secret === null) return;
   beginAttempt(); if (!await Desk.selectPairedMachine(target, secret)) void refresh();
  } catch (failure) { report(failure); }
 }
 void Desk.pairRequestCurrent().then(view => { if (view) showRequest(view); }, () => undefined);
 // accountVersion: an older refresh still waiting on the service never draws over a newer one.
 let accountVersion = 0;
 const refreshAccount = async () => {
  const at = ++accountVersion;
  const state = await Desk.accountState().catch(() => null);
  // null: the service couldn't be reached, which is not "no sign-in" (accountAvatar.ts).
  const providers = state?.signedIn ? [] : await Desk.accountProviders().catch(() => null);
  if (at !== accountVersion) return;
  accountHint = state?.signedIn ? state.displayHint ?? "" : null;
  header.showAccount(state, providers === null || providers.length > 0);
  syncedMachines = accountHint === null ? [] : await Desk.syncedMachines().catch(() => []);
  drawSynced();
  syncedShareList = await syncedSharesNow(accountHint !== null);
  if (at === accountVersion) void refresh();
 };
 events.syncedMachinesChanged.on(list => {
  syncedMachines = list;
  drawSynced();
  void Desk.machines().then(ms => pruneChatMachines("owner", new Set(ms.map(m => m.id))), () => undefined);
 });
 events.syncedSharesChanged.on(list => { syncedShareList = accountHint === null ? [] : list; void refresh(); });
 events.accountChanged.on(() => { void refreshAccount(); });
 void refreshAccount();
 // SHARED WITH YOU (sharedWithYou.ts): the grants held here and the account's synced shares.
 let syncedShareList: SyncedShare[] = [];
 const sharedList = sharedSection(symbol, showAgents, report, () => connecting);
 const shared = sharedList.root;
 const invite = action("Scan invite", () => showGuestScan(refresh, showAgents)); invite.className = "host-invite button-secondary button-large";
 let pasting = false;
 const paste = action("Paste", () => {
  pasting = true; paste.disabled = true;
  void Desk.readGuestInvitationClipboard().then(text => showGuestAccept(refresh, showAgents, text)).catch(report).finally(() => { pasting = false; void refreshPaste(); });
 }); paste.className = "host-invite-paste button-plain"; paste.setAttribute("aria-label", "Paste invite link"); paste.disabled = true;
 async function refreshPaste() {
  try { const hasText = await Desk.hasGuestInvitationClipboardText(); paste.disabled = pasting || !hasText; }
  catch (error) { paste.disabled = true; report(error); }
 }
 window.addEventListener("focus", () => { void refreshPaste(); });
 for (const [button, name, size, fallback] of [[pair, "qrcode.viewfinder", 16, qrIcon], [invite, "qrcode.viewfinder", 15, qrIcon], [paste, "doc.on.clipboard", 16, clipboardIcon]] as const) {
  if (appleSymbols()) {
   void symbol(name, size, "semibold").then(icon => { icon.setAttribute("aria-hidden", "true"); button.prepend(icon); });
  } else {
   const icon = element("span", "host-action-glyph"); icon.setAttribute("aria-hidden", "true");
   icon.style.width = icon.style.height = `${size}px`; icon.style.setProperty("--host-icon", `url("${fallback}")`); button.prepend(icon);
  }
 }
 const inviteActions = element("div", "host-invite-actions"); inviteActions.append(invite, paste);
 const startDemo = () => {
  message.hidden = true;
  void Desk.connectDemo().then(() => showAgents(), report);
 };
 const demo = action("Try offline demo", startDemo);
 demo.className = "host-demo button-plain";
 demo.setAttribute("aria-label", "Try offline demo with sample data");
 demo.hidden = !deskOffers("connectDemo");
 // ConnectView.emptyState (HerdrApp.swift 1018-1069): what the app is, the two
 // prerequisites and the commands that start everything, each copyable.
 const empty = element("div", "host-empty"); empty.hidden = true; // refresh decides
 {
  const glyphFor = (sf: string, url: string) => {
   const slot = element("span", "host-empty-glyph"); slot.setAttribute("aria-hidden", "true");
   if (appleSymbols()) void symbol(sf, 12, "medium").then(node => slot.append(node));
   else { const glyph = element("span", "host-computer-glyph"); glyph.style.setProperty("--host-computer", `url("${url}")`); slot.append(glyph); }
   return slot;
  };
  const prerequisite = (text: string, sf: string, url: string, id: string) => {
   const row = element("div", "host-empty-prerequisite"); row.id = id;
   row.append(glyphFor(sf, url), element("span", "", text)); return row;
  };
  let copiedTimer: ReturnType<typeof setTimeout> | undefined;
  const commands: HTMLButtonElement[] = [];
  const command = (text: string) => {
   const node = element("button", "host-empty-command"); node.type = "button";
   node.setAttribute("aria-label", `Copy command: ${text}`);
   const mark = element("span", "host-empty-copy"); mark.setAttribute("aria-hidden", "true");
   const paint = async (copied: boolean) => { mark.replaceChildren(await symbol(copied ? "checkmark" : "doc.on.doc", 12, "semibold")); mark.classList.toggle("copied", copied); node.setAttribute("aria-label", copied ? "Copied" : `Copy command: ${text}`); };
   void paint(false);
   // CopiedCommandReceipt: one receipt at a time, reverting after 1.6 s.
   node.onclick = () => void Desk.gramCopyText(text).then(() => {
    clearTimeout(copiedTimer);
    for (const other of commands) if (other !== node) other.dispatchEvent(new Event("uncopy"));
    void paint(true); copiedTimer = setTimeout(() => void paint(false), 1600);
   }).catch(report);
   node.addEventListener("uncopy", () => void paint(false));
   node.append(element("code", "", text), mark); commands.push(node); return node;
  };
  const before = element("div", "host-empty-before");
  before.append(element("h3", "", "BEFORE PAIRING"),
   prerequisite(`Tailscale is connected on ${thisDeviceNoun()} and your computer.`, "network", networkIcon, "pairing-prerequisite-tailscale"),
   prerequisite(setup.ssh, "lock.open", lockOpenIcon, "pairing-prerequisite-ssh"));
  const steps = element("div", "host-empty-steps");
  steps.append(command(setup.install), element("span", "host-empty-step", "then"), command(setup.pair),
   element("span", "host-empty-step", "scan the code it prints, then start herdr"), command(setup.start));
  empty.append(before,
   element("p", "host-empty-note", "Then, on your computer, run:"), steps,
   element("p", "host-empty-note", "herdr stays running after you close the terminal."));
 }
 // ConnectView: with shared machines, your own setup folds into a collapsed
 // "Connect your own machine" disclosure; without, it stays on the page.
 const ownerSetup = element("details", "host-owner-setup");
 const ownerSummary = element("summary", "", "Connect your own machine");
 const ownerChevron = element("span", "host-owner-setup-chevron"); ownerChevron.setAttribute("aria-hidden", "true");
 ownerSummary.append(ownerChevron);
 void symbol("chevron.right", 13, "semibold").then(glyph => ownerChevron.append(glyph));
 const ownerBody = element("div", "host-owner-setup-body");
 ownerSetup.append(ownerSummary, ownerBody);
 const placeOwnerSetup = (hasShared: boolean) => {
  hasShares = hasShared; drawIdentity(accountHint !== null && syncedMachines.length > 0);
  if (hasShared && pair.parentElement !== ownerBody) { ownerBody.append(empty, pair, add); shared.after(ownerSetup); }
  else if (!hasShared && pair.parentElement !== home) { ownerSetup.remove(); shared.after(empty, pair, add); ownerSetup.open = false; }
 };
 home.append(header.root, pairBox, section, synced, shared, empty, pair, add, inviteActions, demo, message);
 // The first-launch sign-in (1B) stands in front of the host home until it is answered. (The
 // browser has its own host home, web/hosts.ts.)
 const welcome = new AccountWelcome(() => { home.hidden = false; }, null, deskOffers("connectDemo") ? startDemo : null);
 container.replaceChildren(welcome.root, home);
 // "settled" once the first refresh has decided whether the first-launch welcome shows (its
 // provider lookup can take a while); the home stays visible meanwhile, so a launch without a
 // network still shows it. The first-run smoke waits for it.
 container.dataset.welcome = "pending";
 async function openPendingInvitation() {
  const text = await Desk.takeGuestInvitation();
  if (text) showGuestAccept(refresh, showAgents, text);
 }
 events.guestInvitationOpened.on(() => { void openPendingInvitation().catch(report); });
 void openPendingInvitation().catch(report);
 // A herdrup://pair# link the system opened: its confirmation, Connect to pair (its token
 // stays in Go).
 async function openPendingPairing() {
  const offer = await Desk.takePairingLink();
  if (offer) startPairing(offer);
 }
 events.pairingLinkOpened.on(() => { void openPendingPairing().catch(report); });
 void openPendingPairing().catch(report);
 /** The open editor's edit of a saved profile: the profile it began from, the form as it read
  *  then (`opened`, formFields, as its save reads the form) and whether it began from a result
  *  row's menu (its write is then the guarded one, Desk.editPairedMachine). Its save sends the
  *  fields the form changed from `opened` (patchOf). null for a new host. */
 let editing: { profile: SavedMachine; opened: HostFields; fromResult: boolean } | null = null;
 let editor: HTMLDialogElement | null = null; // the Add / Edit host dialog while it's open
 /** Edit's and Delete's writes; one refused for a result row whose profile changed since draws the
  *  list again, so that row is no longer offered. */
 const writes = machineWrites(() => void refresh());
 /** The editor whose save is pending: its own submit stays disabled, its scrim doesn't close it,
  *  and only it shows that save's error or closes on its success. */
 let savingIn: HTMLDialogElement | null = null;
 /** The last save per saved profile (profileKey), settled once its write answered. Go applies
  *  each edit to the profile saved when it lands, and calls into Go may run in any order, so a
  *  save of that profile waits for the one before it: the edits land in the order they were made. */
 const saves = new Map<string, Promise<void>>();
 let connecting = false;
 // ConnectView #377: after a connect starts, the machine list stays up with that row
 // held and "Connecting…" until the first agent list arrives or fails, or 10 s pass.
 let holding = false, revealed = false, target = "";
 let holdTimer: ReturnType<typeof setTimeout> | undefined;
 const beginAttempt = () => { revealed = false; };
 const release = (show: boolean) => {
  holding = false; revealed = true; clearTimeout(holdTimer);
  if (show) showAgents();
  holdChanged(); void refresh();
 };
 // The ConnState label: user@host, or user@JoinHostPort(host, port) off port 22.
 const labelOf = (m: SavedMachine) => `${m.user}@${!m.port || m.port === 22 ? m.host : (m.host.includes(":") ? `[${m.host}]` : m.host) + ":" + m.port}`;
 // The list redraw is asynchronous; show the held row on the existing node at once.
 const markBusy = () => {
  for (const row of rows.querySelectorAll<HTMLButtonElement>(".host-home-row")) {
   row.disabled = true;
   if (row.dataset.label !== target) continue;
   row.classList.add("connecting"); row.setAttribute("aria-busy", "true");
   const address = row.querySelector(".host-home-address"); if (address) address.textContent = "Connecting…";
   const chevron = row.querySelector(".host-home-chevron"); if (chevron) { chevron.classList.add("host-home-spinner"); chevron.replaceChildren(spinner()); }
  }
 };
 let menu: HTMLElement | null = null;
 const closeMenu = () => { menu?.remove(); menu = null; };
 /** A saved host's menu (Edit, Delete) at x, y: its SAVED row's (`at` its address id), and its
  *  pairing result's (`at` the row's target: Go edits the row's profile only while it is saved,
  *  and deletes it only while it is still the row's). */
 const openMachineMenu = (machine: SavedMachine, x: number, y: number, at: MachineAt = machine.id) => {
  closeMenu(); menu = element("div", "host-context-menu"); menu.setAttribute("role", "menu");
  const editButton = action("Edit", () => edit(machine, undefined, typeof at !== "string")); editButton.setAttribute("role", "menuitem");
  const deleteButton = action("Delete", () => remove(machine, at)); deleteButton.setAttribute("role", "menuitem");
  menu.append(editButton, deleteButton); document.body.append(menu);
  menu.style.left = `${Math.max(8, Math.min(x, innerWidth - menu.offsetWidth - 8))}px`;
  menu.style.top = `${Math.max(8, Math.min(y, innerHeight - menu.offsetHeight - 8))}px`; editButton.focus();
 };
 document.addEventListener("click", closeMenu);
 document.addEventListener("keydown", event => { if (event.key === "Escape") closeMenu(); });
 /** `prefill`: a new host's fields, as an account machine to pair (1B) brings them. One editor at
  *  a time: with it open, it's focused, its draft kept (the form and footer are its own). */
 /** Puts a saved profile, or a new host's prefill, in the form. */
 function fill(from: Partial<Machine> | undefined) {
  for (const key of ["nickname", "host", "port", "user", "keyPath", "session", "password"]) {
   const input = form.elements.namedItem(key);
   if (input instanceof HTMLInputElement) input.value = key === "port" ? String(from?.port ?? 22) : String(from?.[key as keyof Machine] ?? "");
  }
  signIn = signInOf(from, defaultSignIn);
 }
 /** The form's fields as a save reads them, and as an edit's baseline is read when its editor
  *  opens, so a control left as it opened is never an edit: trimmed, the port parsePort's (null:
  *  refused), and no key file for a password host (keyPathOf). */
 function formFields(): HostFields {
  const get = (key: string) => named(key).value.trim();
  return { nickname: get("nickname"), host: get("host"), port: parsePort(portInput.value), user: get("user"), keyPath: keyPathOf(signIn, keyInput.value), session: get("session") };
 }
 /** `fromResult`: begun from a result row's menu. An edit opens at once on the profile as the
  *  list holds it now (a menu left open across a save opens what that save wrote). */
 function edit(machine?: SavedMachine, prefill?: Partial<Machine>, fromResult = false) {
  if (editor?.open) { editor.focus(); return; }
  if (!machine) noteConnectTried();
  const profile = machine && ((savedList && latestProfile(savedList, machine)) || machine);
  error.hidden = true;
  fill(profile ?? prefill);
  editing = profile ? { profile, opened: formFields(), fromResult } : null;
  connectSwitch.checked = true; more.open = false; portField.invalid(null); keyInput.setCustomValidity("");
  const shell = dialogShell({ kind: "dialog", title: machine ? "Edit host" : "Add host", cls: "host-editor" });
  shell.add(form); shell.footer.append(cancel, submit);
  shell.dialog.addEventListener("close", () => { passwordInput.value = ""; shell.dialog.remove(); if (sheet === shell.dialog) sheet = null; if (editor === shell.dialog) editor = null; }, { once: true });
  sheet = editor = shell.dialog; submit.disabled = false; draw();
  // While its save is pending the scrim keeps the editor open (Esc and Close still close it).
  shell.show({ initial: nickname, dismissible: () => savingIn !== shell.dialog });
 }
 async function save() {
  const mine = editor;
  if (!mine || savingIn === mine) return;
  // The key path and port are validated as the save writes them: trimmed, and 1–65535 (an empty
  // port is 22).
  keyInput.setCustomValidity(signIn === "key" && !keyPathOf(signIn, keyInput.value) ? "Enter the private key file." : "");
  if (!form.reportValidity()) return;
  const fields = formFields(), { port } = fields;
  if (port === null) { more.open = true; portField.invalid("Use 1 to 65535."); portInput.focus(); return; }
  const { connects } = hostEditorView({ editing: editing !== null, signIn, connect: connectSwitch.checked });
  const edited = editing;
  savingIn = mine; submit.disabled = true; error.hidden = true;
  const key = edited && profileKey(edited.profile), before = key ? saves.get(key) : undefined;
  const settled = Promise.withResolvers<void>();
  if (key) saves.set(key, settled.promise);
  // A password host keeps no key file; its password is asked at each connect, never saved.
  const machine: Machine = { ...fields, port };
  // The host key fields (paired, its key type and pin) are the saved profile's, kept by Go (keptKeys).
  try {
   if (connects) { beginAttempt(); await Desk.connect(machine, signIn === "password" ? passwordInput.value : ""); }
   // An edit sends the fields it changed once that profile's earlier save answered; a profile
   // removed or no longer told apart is refused, the draft kept.
   else if (edited) { await before; await writes.edit(edited.profile, patchOf(edited.opened, machine), edited.fromResult); }
   else await Desk.saveMachine(machine, "");
   // A success closes only the editor that saved, if still open; the list updates either way.
   if (editor === mine) mine.close();
   void refresh();
  } catch (failure) { if (editor === mine) { error.textContent = errorText(failure); error.hidden = false; } }
  finally {
   if (key && saves.get(key) === settled.promise) saves.delete(key);
   settled.resolve();
   if (savingIn === mine) savingIn = null; if (editor === mine) submit.disabled = false;
  }
 }
 form.addEventListener("submit", event => { event.preventDefault(); void save(); });
 /** The password a password host connects with: its address at the end of the label row. */
 function password(machine: SavedMachine, signal?: AbortSignal): Promise<string | null> {
  if (signal?.aborted) return Promise.resolve(null);
  const { promise, resolve } = Promise.withResolvers<string | null>();
  const shell = dialogShell({ kind: "dialog", title: `Connect to ${machine.nickname || machine.host}`, cls: "host-password", form: true });
  const input = element("input", ""); input.type = "password"; input.autocomplete = "current-password";
  const field = formField("Password", input, "Never saved.", [], element("span", "host-password-address", labelOf(machine))).root;
  shell.add(field);
  const connect = footerButton("Connect", "primary"); connect.type = "submit"; connect.value = "connect";
  shell.footer.append(footerButton("Cancel", "ghost", () => shell.dialog.close()), connect);
  const onAbort = () => shell.dialog.close();
  signal?.addEventListener("abort", onAbort, { once: true });
  shell.dialog.addEventListener("close", () => {
   signal?.removeEventListener("abort", onAbort);
   resolve(shell.dialog.returnValue === "connect" ? input.value : null);
   input.value = "";
   shell.dialog.remove();
  }, { once: true });
  shell.show({ initial: input }); return promise;
 }
 /** Connects a saved host, asking for its password first when it has no key file. Reports cancel
  *  separately from a connect/store failure so a failed attempt keeps any pending push target. */
 async function connectSavedMachine(machine: SavedMachine, signal?: AbortSignal): Promise<"connected" | "cancelled" | "error"> {
  message.hidden = true;
  try {
   const secret = machine.keyPath ? "" : await password(machine, signal);
   if (secret === null) return "cancelled";
   beginAttempt();
   await Desk.selectMachine(machine.id, secret);
   return "connected";
  } catch (failure) {
   report(failure);
   return "error";
  }
 }
 /** The remove confirm: the host as a list row ("Connected" when active), Cancel focused. */
 function remove(machine: SavedMachine, at: MachineAt = machine.id) {
  const name = machine.nickname || machine.host;
  const shell = dialogShell({ kind: "alertdialog", title: `Remove ${name}?`, cls: "host-remove" });
  const listed = element("div", "host-remove-host");
  const lines = element("span", "host-remove-lines");
  lines.append(element("span", "host-remove-name", name), element("span", "host-remove-address", labelOf(machine)));
  listed.append(lines);
  if (machine.active) listed.append(element("span", "host-remove-state", "Connected"));
  void hostGlyph(symbol, "desktopcomputer", desktopIcon).then(glyph => { const icon = element("span", "host-remove-icon"); icon.append(glyph); listed.prepend(icon); });
  const note = element("p", "dialog-note", machine.active ? "Removing it disconnects you. Remote data on it is not deleted." : "Remote data on it is not deleted.");
  shell.add(listed, note);
  let confirmed = false;
  const keep = footerButton("Cancel", "ghost", () => shell.dialog.close());
  shell.footer.append(keep, footerButton("Remove host", "primary", () => { confirmed = true; shell.dialog.close(); }));
  shell.dialog.addEventListener("close", () => { if (confirmed) void writes.remove(at).then(refresh).catch(report); shell.dialog.remove(); }, { once: true });
  shell.show({ initial: keep, description: note });
 }
 let version = 0;
 async function refresh() {
  const generation = ++version;
  void refreshPaste();
  try {
   const [machines, shares] = await Promise.all([Desk.machines(), Desk.sharedConnections()]); if (generation !== version) return;
   pruneChatMachines("owner", new Set(machines.map(m => m.id)));
   pruneChatMachines("guest", new Set(shares.map(g => `guest:${grantKey(g)}`)));
   savedList = machines; drawPair();
   if (accountHint !== null) void Desk.syncedMachines().then(list => { syncedMachines = list; drawSynced(); }, () => undefined);
   const welcomed = await welcome.decide(machines.length === 0 && shares.length === 0);
   // Only the newest refresh decides: an older lookup answering late changes nothing. The
   // welcome, the home and "settled" change together.
   if (generation !== version) return;
   if (welcomed !== null) { welcome.commit(welcomed); home.hidden = welcomed.show; }
   container.dataset.welcome = "settled";
   const sharedNow = sharedMachines(shares, syncedShareList);
   placeOwnerSetup(sharedNow.length > 0);
   // Without shares the instructions show only while nothing is saved; inside the
   // owner-setup disclosure they always do.
   empty.hidden = sharedNow.length === 0 && machines.length > 0;
   // One row per machine. Several grants on one machine would open Swift's combined machine
   // home, which needs simultaneous guest connections; until then its row opens the first.
   if (!await sharedList.draw(sharedNow) || generation !== version) return;
   const paired = pairShown();
   const listed = machines.filter(machine => !paired.has(machine.id));
   section.hidden = listed.length === 0;
   const next: HTMLElement[] = [];
   for (const machine of listed) {
    const row = action("", () => { void (async () => {
     row.disabled = true;
     try { await connectSavedMachine(machine); }
     finally { row.disabled = connecting; }
    })(); });
    const busy = holding && labelOf(machine) === target;
    row.className = "host-home-row" + (busy ? " connecting" : ""); row.dataset.label = labelOf(machine);
    row.disabled = connecting;
    if (busy) row.setAttribute("aria-busy", "true");
    // SF Symbols are licensed only for Apple platforms; elsewhere the same pinned open icon
    // family as the portable symbol renderer (hostGlyph).
    const icon = hostRowIcon(await hostGlyph(symbol, "desktopcomputer", desktopIcon));
    // SavedHost.label and ConnectView.secondaryLine: the nickname over user@host, or the
    // host over the user name alone.
    const nickname = machine.nickname?.trim() ?? "";
    const lines = hostRowLines(nickname || machine.host, busy ? "Connecting…" : nickname ? `${machine.user}@${machine.host}` : machine.user);
    const chevron = busy ? hostRowChevron(null, true) : hostRowChevron(await symbol("chevron.right", 13, "semibold"));
    row.append(icon, lines, chevron);
    const openMenu = (x: number, y: number) => openMachineMenu(machine, x, y);
    row.oncontextmenu = event => { event.preventDefault(); openMenu(event.clientX, event.clientY); };
    row.onkeydown = event => { if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) { event.preventDefault(); const rect = row.getBoundingClientRect(); openMenu(rect.left + 20, rect.bottom); } };
    next.push(row);
   }
   if (generation === version) rows.replaceChildren(...next);
  } catch (failure) { report(failure); }
 }
 events.stateChanged.on(state => {
  connecting = state.phase === "connecting";
  if (state.phase === "connected") revealed = true;
  if (connecting && !revealed && !state.guest) {
   target = state.machine;
   if (!holding) { holding = true; holdTimer = setTimeout(() => release(true), 10_000); markBusy(); holdChanged(); }
  } else if (holding) { release(state.phase === "connected"); }
  if (state.phase === "error") report(`${state.machine}: ${state.message}`);
  else message.hidden = true;
  void refresh();
 });
 void Desk.state().then(s => { if (s?.phase === "connected") revealed = true; }, () => undefined);
 void refresh();
 return {
  refresh,
  holdsHome: () => holding,
  /** Whether this computer is waiting on its initial pair request (pair-v1), sharing the
   *  account's approval budget with initWebAccess. Once pairing reaches phase "done" (even with
   *  the optional 10-minute resend window open), approval discovery resumes. */
  pairingActive: () => pairView !== null && pairView.phase !== "done" && pairNextStep(pairView, 0, 0) !== null,
  promptPassword(machine: SavedMachine, signal?: AbortSignal): Promise<"connected" | "cancelled" | "error"> {
   return connectSavedMachine(machine, signal);
  },
  async reconnect() {
   const machine = (await Desk.machines()).find(machine => machine.active);
   if (!machine) throw new Error("Choose a saved host before reconnecting.");
   const secret = machine.keyPath ? "" : await password(machine);
   if (secret !== null) await Desk.selectMachine(machine.id, secret);
  },
  /** The browser's access to the machine it opened (web/hosts.ts); a desktop's machines are its own. */
  access: (): BrowserAccess | null => null,
 };
}

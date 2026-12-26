import { Desk, type MachinePatch, type PairedMachine, type PairingOffer, type PairingPreview, type PairOpenTarget, type PairRequestMachine, type PairRequestView, type SavedMachine, type SyncedMachine } from "./mygo";
import { hostRowChevron, hostRowIcon, hostRowLines, hostRowValue, hostSection } from "./hostHome";
import { dialogShell, footerButton } from "./overlay";
import { codeFinder, fingerprintView, inlineCommand, pairingFacts, pairStepper, type CodeFinder, type CodeSource, type Scanner } from "./pairWizard";
import "./pairing.css";
import { errorText } from "./errors";
import { isAndroidApp, thisDeviceNoun } from "./platform";
import { removeChatMachine } from "./chatMemory";
import { setBusy, spinner } from "./spinner";

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = "") { const node = document.createElement(tag); node.className = cls; node.textContent = text; return node; }
function button(text: string, run: () => void) { const node = el("button", "", text); node.type = "button"; node.onclick = run; return node; }
let active: HTMLDialogElement | null = null;
const COPY_GLYPH = `<svg class="pairing-glyph" viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h9"/></svg>`;

/** The pairing dialog, a three-step wizard. 1 Find the code: scan herdr pair's QR code, or paste
 *  the code or its herdrup://pair# link (a camera that can't start switches to Paste and says
 *  why). 2 Check the computer: what the code names, the host key in groups of four, Back or
 *  Connect. 3 Connected: Done or Open <host>. `offer` opens it on step 2 for a link the system
 *  opened (Desk.takePairingLink), whose token stays in Go: a code pairs only on Connect. */
export function showPairing(saved: () => Promise<void>, open: (machine: PairedMachine) => Promise<void>, manual: () => void, offer?: PairingOffer, scan?: Scanner) {
  active?.close();
  let disposed = false, shown = false, phase: "find" | "check" | "confirm" | "pair" | "result" = "find";
  // The opened link Go still holds: forgotten when its confirmation is left (Back, close) and spent
  // by Connect, which Go allows once (PairOpenedLink clears it before redeeming).
  let pending = offer;
  const discardOffer = () => { if (pending) void Desk.discardPairingLink(pending.id).catch(() => {}); pending = undefined; };
  const shell = dialogShell({ kind: "dialog", title: "", description: "", cls: "pairing-dialog" }), dialog = shell.dialog, desc = shell.description!;
  const body = el("div", "pairing-body"); body.setAttribute("aria-live", "polite"); shell.add(body);
  let stepper = pairStepper(1); shell.title.parentElement!.insertBefore(stepper, shell.title);
  // Before the dialog shows, the focus is named for openModal; after, it moves at once.
  let initial: HTMLElement | null = null;
  const focus = (node: HTMLElement) => { if (shown) node.focus(); else initial = node; };
  function step(at: 1 | 2 | 3, title: string, ...words: (string | Node)[]) {
    const next = pairStepper(at); stepper.replaceWith(next); stepper = next;
    shell.title.textContent = title; desc.replaceChildren(...words);
  }
  let finder: CodeFinder | null = null;
  function find(source: CodeSource = "scan", note?: string, kept?: string) {
    if (disposed) return;
    phase = "find";
    step(1, "Find the pairing code", "Run ", inlineCommand("herdr pair"), " on your computer. It prints a QR code and a pairing code; scan one or paste the other.");
    const add = footerButton("Add host manually", "ghost", () => { dialog.close(); manual(); }); add.classList.add("pairing-start");
    const next = footerButton("Continue", "primary");
    shell.footer.replaceChildren(add, next);
    finder = codeFinder(body, next, { kind: "pair", scan, live: () => !disposed && (!shown || dialog.open) && phase === "find", focus, found: (text, from) => { void check(text, from, next); } });
    finder.show(source, note, kept);
  }
  /** What a scanned or pasted code names (Go reads it, nothing is sent); a code Go refuses goes
   *  back to Paste with Go's reason (an invalid code, or one from a newer herdr that needs an
   *  update). The pasted code is locked meanwhile, so the answer is about the text shown. */
  async function check(text: string, source: CodeSource, next: HTMLButtonElement) {
    phase = "check"; finder?.stop(); finder?.hold(true); setBusy(next, true);
    const kept = source === "paste" ? text : undefined;
    let preview: PairingPreview;
    try { preview = await Desk.inspectPairingCode(text); }
    catch (error) {
      if (disposed) return;
      find("paste", errorText(error), kept); return;
    }
    confirm(preview, () => Desk.pairMachine(text), () => find(source, undefined, kept));
  }
  /** Step 2. `back` returns to where the code came from; `once` is an opened link, which Go
   *  redeems at most once: after a failed Connect it can't be retried. */
  function confirm(preview: PairingPreview, redeem: () => Promise<PairedMachine>, back: () => void, once = false) {
    if (disposed) return;
    phase = "confirm";
    step(2, "Check the computer", "Herdrup adds a key of its own to this computer's SSH login. Compare the host key, group by group, with the one ", inlineCommand("herdr pair"), " printed.");
    const facts = pairingFacts([["Computer", inlineCommand(`${preview.user}@${preview.host}`)], ["Host key", fingerprintView(preview.fingerprint)]]);
    const status = el("p", "form-field-error"); status.setAttribute("role", "alert"); status.hidden = true;
    body.replaceChildren(facts, status);
    const backButton = footerButton("Back", "ghost", back);
    const connect = footerButton("Connect", "primary", () => { void pair(redeem, connect, backButton, status, once); });
    connect.classList.add("pairing-connect");
    shell.footer.replaceChildren(backButton, connect);
    focus(facts);
  }
  async function pair(redeem: () => Promise<PairedMachine>, connect: HTMLButtonElement, back: HTMLButtonElement, status: HTMLElement, once: boolean) {
    phase = "pair"; setBusy(connect, true); back.disabled = true; status.hidden = true;
    if (once) pending = undefined;
    let machine: PairedMachine;
    try { machine = await redeem(); await saved(); }
    catch (error) {
      if (disposed) return;
      phase = "confirm"; setBusy(connect, false); back.disabled = false;
      status.textContent = `Pairing didn't work: ${errorText(error)}`;
      if (once) { connect.disabled = true; status.textContent += " This link works only once: open it again, or go Back and use a new code from herdr pair."; }
      status.hidden = false;
      return;
    }
    if (!disposed) connected(machine);
  }
  function connected(machine: PairedMachine) {
    phase = "result";
    step(3, `${machine.label} is paired`, "It's saved on this device. If herdr isn't running on that computer yet, start it there:");
    const status = el("p", "form-field-error"); status.setAttribute("role", "alert"); status.hidden = true;
    const report = (message: string) => { status.textContent = message; status.hidden = false; };
    const command = el("div", "pairing-command");
    const copy = footerButton("", "ghost", () => { void Desk.gramCopyText("herdr").catch(error => { if (!disposed) report(errorText(error)); }); });
    copy.innerHTML = `${COPY_GLYPH}<span>Copy</span>`; copy.setAttribute("aria-label", "Copy herdr");
    command.append(inlineCommand("herdr"), copy);
    body.replaceChildren(command, status);
    const openButton = footerButton(`Open ${machine.label}`, "primary", () => {
      setBusy(openButton, true); status.hidden = true;
      void open(machine).then(() => { if (!disposed) dialog.close(); }).catch(error => {
        if (disposed) return;
        setBusy(openButton, false);
        report(`The host is saved, but couldn't connect: ${errorText(error)}`);
      });
    });
    shell.footer.replaceChildren(footerButton("Done", "ghost", () => dialog.close()), openButton);
    focus(desc);
  }
  desc.tabIndex = -1;
  // An opened link not paired here is forgotten in Go when the dialog goes.
  dialog.addEventListener("close", () => { disposed = true; finder?.stop(); discardOffer(); if (active === dialog) active = null; dialog.remove(); }, { once: true });
  if (offer) confirm(offer.preview, () => Desk.pairOpenedLink(offer.id), () => { discardOffer(); find(); }, true); else find();
  active = dialog; document.body.append(dialog);
  shell.show({ initial }); shown = true;
}

// ---- Pair from another device (pair-v1), this computer as the new device ----
// n2: the choice between another device's approval and herdr pair; n3: the request waiting for that
// device, with the code once it opened it; n4: what was saved and reached; n5: how it ended. The
// card and the result section are host-home parts (hostHome.ts), drawn as the browser's approval
// (web/ownerScreen.ts approvalParts) is: neutral card, status as muted text, capsule buttons.

/** How this device names itself in the sheet's words: "this Mac", "this PC", "this device" (Android), "this computer". */
export function thisDevice(platform: string, android = isAndroidApp()): string {
  if (android) return "this device";
  if (platform.startsWith("Mac")) return "this Mac";
  if (platform.startsWith("Win")) return "this PC";
  return thisDeviceNoun(android);
}
const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** Names in a sentence: "a", "a and b", "a, b and c". */
export function nameList(names: readonly string[]): string {
  return names.length <= 1 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/** m:ss left of seconds. */
export function minutesLeft(seconds: number): string {
  const s = Math.max(0, Math.ceil(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** The wait before the next read of a request: every 2 s for its first minute, then every 5 s
 *  (the approver's cadence, account approvalPoll); 2 s while an approved list is being saved; 5 s
 *  while a retry's list may still come; longer after failed reads, to 30 s. null: nothing more to
 *  read. */
export function pairReadDelay(view: PairRequestView, sinceStartMs: number, failures: number): number | null {
  let wait: number;
  switch (view.phase) {
    case "waiting": case "claimed": wait = sinceStartMs < 60_000 ? 2000 : 5000; break;
    case "approved": wait = 2000; break;
    case "done": if (!view.retryOpen) return null; wait = 5000; break;
    default: return null;
  }
  return Math.min(wait * 2 ** Math.min(failures, 4), 30_000);
}

/** Saved machines not tried yet: the connection tries run (Desk.pairRequestConnect). */
export function untried(view: PairRequestView): boolean {
  return view.machines.some(m => m.result === "saved" && !m.reach);
}

/** The page's next step for a request: try the saved machines (connect) or read it again, after
 *  wait ms (never 0: a step that settles nothing can't spin; longer after failures, to 30 s);
 *  null: nothing more to do. */
export function pairNextStep(view: PairRequestView, sinceStartMs: number, failures: number): { connect: boolean; wait: number } | null {
  if (untried(view)) return { connect: true, wait: Math.min(1000 * 2 ** Math.min(failures, 5), 30_000) };
  const wait = pairReadDelay(view, sinceStartMs, failures);
  return wait === null ? null : { connect: false, wait };
}

/** The page's failure count after a read that answered: a list that couldn't be saved yet
 *  (saveFailed) counts as a failed read, so the next one backs off; anything else resets it. */
export function pairFailuresAfter(view: PairRequestView, failures: number): number {
  return view.saveFailed ? failures + 1 : 0;
}

/** What the host home draws for a request: the card (n3 waiting/claimed, n3b approved while its
 *  machines are saved and tried, n5 ended), the result section (n4), or both. */
export function pairLayout(view: PairRequestView): { card: "waiting" | "claimed" | "approved" | "ended" | null; results: boolean } {
  switch (view.phase) {
    case "waiting": return { card: view.code ? "claimed" : "waiting", results: false };
    case "claimed": return { card: "claimed", results: false };
    case "approved": return { card: "approved", results: false };
    case "done": return untried(view) ? { card: "approved", results: false } : { card: null, results: view.machines.length > 0 };
    default: return { card: "ended", results: false };
  }
}

export interface PairChoice {
  /** How many machines the account has that this computer has no key for. */
  count: number;
  /** Whether one of them signs in with a password (it switches to a key here). */
  password: boolean;
  here: string;
  approve(): void;
  qr(): void;
}

/** n2's words and two actions: Approve from another device (filled), Use herdr pair (QR). */
export function pairChoiceParts(choice: PairChoice, qrIcon: HTMLElement | null, close: () => void): HTMLElement[] {
  const machines = choice.count === 1 ? "1 machine" : `${choice.count} machines`;
  const approve = button("Approve from another device", () => { close(); choice.approve(); }); approve.className = "button-filled button-large pairing-choice";
  const qr = button("Use herdr pair (QR)", () => { close(); choice.qr(); }); qr.className = "button-secondary button-large pairing-choice";
  if (qrIcon) { qrIcon.setAttribute("aria-hidden", "true"); qr.prepend(qrIcon); }
  const parts = [
    el("p", "pairing-choice-lead", `${capital(choice.here)} has ${machines} from your account, but no key for them yet. Choose how to add one.`),
    approve, el("p", "pairing-choice-note", `Your iPhone, iPad or Mac adds ${choice.here}'s key to the machines you tick. Nothing to type on the machines.`),
    qr, el("p", "pairing-choice-note", "On each machine run herdr pair, then scan the code it prints."),
  ];
  if (choice.password) parts.push(el("p", "pairing-choice-note pairing-choice-footnote", `Machines that log in with a password switch to a key on ${choice.here}.`));
  return parts;
}

/** n2: the sheet "Pair this device". */
export function showPairChoice(choice: PairChoice, qrIcon: HTMLElement | null) {
  active?.close();
  const sheet = el("dialog", "settings-sheet pairing-sheet pairing-choice-sheet"), header = el("header", "settings-sheet-header"), heading = el("h2", "", "Pair this device");
  heading.id = "pairing-choice-title"; sheet.setAttribute("aria-labelledby", heading.id);
  const cancel = button("Cancel", () => sheet.close()); cancel.className = "button-secondary";
  header.append(heading, cancel);
  const content = el("div", "pairing-content");
  content.append(...pairChoiceParts(choice, qrIcon, () => sheet.close()));
  sheet.append(header, content);
  sheet.addEventListener("close", () => { if (active === sheet) active = null; sheet.remove(); }, { once: true });
  active = sheet; document.body.append(sheet); sheet.showModal();
  return sheet;
}

export interface PairCardActions {
  cancel(): void;
  again(): void;
  qr(): void;
}

/** The card's status line: the spinner and what it waits for, as muted text (the words are the status). */
function pairStatus(text: string) {
  const line = el("div", "host-home-approval-status"); line.setAttribute("role", "status");
  line.append(spinner(), text);
  return line;
}

/** The code's four boxes; four faint dots until the approver opened the request. */
function pairDigits(code: string | undefined) {
  const box = el("div", code ? "host-home-code" : "host-home-code host-home-code-none");
  if (code) box.setAttribute("aria-label", `Code ${code.split("").join(" ")}`); else box.setAttribute("aria-hidden", "true");
  for (const d of code || "····") box.append(el("span", "", d));
  return box;
}

/** What went wrong while the request goes on (a list that couldn't be saved yet): muted, read out. */
function pairProblem(text: string) {
  const line = el("p", "host-home-approval-lead host-home-approval-problem", text); line.setAttribute("role", "alert");
  return line;
}

/** n3 and n5: the request as one host-home section, "PAIR THIS MAC". `expiresAt` is when it
 *  expires (ms), `account` the signed-in account's hint. */
export function pairRequestCard(view: PairRequestView, here: string, account: string, expiresAt: number, actions: PairCardActions): HTMLElement[] {
  const card = pairLayout(view).card;
  const { root, rows } = hostSection(`PAIR ${here.toUpperCase()}`, "host-home-approval");
  const head = el("div", "host-home-approval-head"); rows.append(head);
  const title = (text: string) => el("h3", "host-home-approval-title", text);
  const lead = (text: string) => el("p", "host-home-approval-lead", text);
  const approver = view.approver || "your other device";
  if (card === "ended") {
    const again = button("Ask again", actions.again); again.className = "button-filled button-large";
    const qr = button("Use herdr pair (QR)", actions.qr); qr.className = "button-secondary button-large";
    const row = el("div", "host-home-approval-actions"); row.append(again, qr);
    switch (view.phase) {
      case "denied": head.append(title("Not approved"), lead(`${view.approver || "Your other device"} didn't approve ${here}.`)); break;
      case "expired": head.append(title("The request expired"), lead(`No device approved ${here} in 10 minutes.`)); break;
      default: head.append(title(`Couldn't pair ${here}`), pairProblem(view.problem || "Something went wrong."));
    }
    head.append(lead("Ask again for a new code, or pair with herdr pair instead."), row);
    return [root];
  }
  if (card === "approved") {
    const names = view.machines.filter(m => m.result === "saved").map(m => m.label);
    head.append(pairStatus(names.length ? `Connecting to ${nameList(names)}…` : `${approver} is adding the key…`), title(`Approved on ${approver}`),
      lead(names.length ? `${capital(here)}'s key is on ${nameList(names)}. ${capital(here)} connects to each one now.`
        : `Adding ${here}'s key to the machines you ticked. ${capital(here)} connects to each one as soon as its key is there.`),
      pairDigits(view.code));
    if (view.problem) head.append(pairProblem(view.problem));
    return [root];
  }
  const claimed = card === "claimed";
  head.append(pairStatus(claimed ? `Opened on ${approver}` : "Waiting for your other device"), title("Approve on your iPhone, iPad or Mac"),
    lead(claimed ? `HerdrUp there asks to pair ${view.device}. Type these 4 digits there.` : `Open HerdrUp there. It asks to pair ${view.device}, and the code to type shows here.`),
    pairDigits(view.code));
  if (view.problem) head.append(pairProblem(view.problem));
  const cancel = button("Cancel", actions.cancel); cancel.className = "button-secondary button-large";
  const left = el("b", "", minutesLeft((expiresAt - Date.now()) / 1000));
  const tick = setInterval(() => { if (!left.isConnected) clearInterval(tick); else left.textContent = minutesLeft((expiresAt - Date.now()) / 1000); }, 1000);
  const expiry = el("span", "host-home-approval-expiry", "Expires in"); expiry.append(left);
  const row = el("div", "host-home-approval-actions"); row.append(cancel, expiry); head.append(row);
  const steps: [string, string][] = [
    ["Open HerdrUp", account ? `On your iPhone, iPad or Mac, signed in as ${account}.` : "On your iPhone, iPad or Mac, signed in to your account."],
    [`Pair ${view.device}?`, `Opens by itself and names ${here}.`],
    [view.code ? `Type ${view.code}` : "Type the code", "Then tick the machines and Approve."],
  ];
  for (const [i, [name, rest]] of steps.entries()) {
    const step = el("div", "host-home-row host-home-step");
    step.append(hostRowIcon(String(i + 1)), hostRowLines(name, rest));
    rows.append(step);
  }
  return [root, el("p", "host-home-note", `${capital(here)} made its own key. Your machines accept it only after you approve it.`)];
}

export interface PairResultActions {
  open(target: PairOpenTarget): void;
  qr(): void;
  /** The saved host's menu (Edit, Delete), at x, y. */
  menu(target: PairOpenTarget, x: number, y: number): void;
}

/** A machine the approver couldn't add, as the account's row under FROM YOUR ACCOUNT says it. */
export function notAddedLine(view: PairRequestView, m: PairRequestMachine): string {
  return `${view.approver || "Your other device"} couldn't add the key${m.reason ? `: ${m.reason}` : ""}`;
}

/** The saved profile a result row opens (its id now), joined by the profile id the save gave it
 *  and the address it saved it at (the result's), so a profile saved since at the same address,
 *  or the same profile edited to another one, is not the result's; null when the result saved
 *  none or its profile is gone or changed. Before the saved list is known (null), the result's
 *  own id. */
export function pairResultTarget(m: PairRequestMachine, saved: readonly SavedMachine[] | null): string | null {
  if ((m.result !== "saved" && m.result !== "kept") || m.reach === "removed" || m.reach === "changed" || !m.profileId) return null;
  if (saved === null) return m.id ?? null;
  return saved.find(s => s.localId === m.profileId && s.user === m.user && s.host === m.host && s.port === m.port)?.id ?? null;
}

/** What a result row opens, as Go checks it again before selecting it (Desk.selectPairedMachine):
 *  the saved profile's id now (pairResultTarget), with the profile id and address the row joined
 *  it by; null when the row opens nothing. */
export function pairOpenTarget(m: PairRequestMachine, saved: readonly SavedMachine[] | null): PairOpenTarget | null {
  const id = pairResultTarget(m, saved);
  return id && m.profileId ? { id, profileId: m.profileId, user: m.user, host: m.host, port: m.port } : null;
}

/** Whether a saved machine is still the one target names: same id, profile id and address. */
export function isOpenTarget(s: SavedMachine, target: PairOpenTarget): boolean {
  return s.id === target.id && s.localId === target.profileId && s.user === target.user && s.host === target.host && s.port === target.port;
}

/** What Edit and Delete say when the profile a result row drew changed or was replaced since. */
export const pairRowChanged = "This machine changed since it was shown here. Open it again from the list.";

/** The saved profile Delete removes: a SAVED row's address id, or a result row's target, which Go
 *  removes only while the profile is still the row's, as Open opens it. */
export type MachineAt = string | PairOpenTarget;

/** The writes Edit and Delete make. Edit sends the fields an editor changed (patchOf) for Go to
 *  apply to the profile saved when it lands: Desk.editMachine names the profile by its local id
 *  (else its address id) and refuses one removed or no longer told apart; from a result row's menu,
 *  Desk.editPairedMachine patches the profile the row saved (its profile id, the profile's local
 *  id) only while it is saved. Delete removes an address id (removeMachine), or a result row's
 *  target only while its profile is still the row's (removePairedMachine). A result row's write
 *  refused because its profile was removed or replaced since runs `changed` (the page draws its
 *  list again), then throws pairRowChanged. Any other failure is thrown as it came, without
 *  `changed`. */
export function machineWrites(changed: () => void, desk: Pick<typeof Desk, "editMachine" | "editPairedMachine" | "removeMachine" | "removePairedMachine"> = Desk) {
  const refused = () => { changed(); return new Error(pairRowChanged); };
  return {
    edit: async (profile: SavedMachine, patch: MachinePatch, fromResult: boolean) => {
      if (!fromResult) await desk.editMachine(profile.localId ?? "", profile.id, patch);
      else if (!await desk.editPairedMachine(profile.localId ?? "", patch)) throw refused();
      if (patch.host !== undefined || patch.user !== undefined || patch.port !== undefined) {
        removeChatMachine("owner", profile.id);
      }
    },
    remove: async (at: MachineAt) => {
      if (typeof at === "string") {
        await desk.removeMachine(at);
        removeChatMachine("owner", at);
        return;
      }
      if (!await desk.removePairedMachine(at)) throw refused();
      removeChatMachine("owner", at.id);
    },
  };
}

/** n4: "PAIRED BY ‹APPROVER›", one row per machine of the list: saved ones open, with the saved
 *  host's menu (Edit, Delete); one this computer can't reach is dimmed with "Join its network to
 *  connect" and Use herdr pair; one it kept, couldn't save or no longer has says why. A machine
 *  the approver couldn't add shows here only when the account doesn't list it (`synced`): the
 *  account's row says it then. `saved`: the machines saved here now; null before they are known. */
export function pairResultSection(view: PairRequestView, here: string, synced: readonly SyncedMachine[], saved: readonly SavedMachine[] | null, glyphs: { machine(): HTMLElement; chevron(): HTMLElement }, actions: PairResultActions): HTMLElement[] {
  const { root, rows } = hostSection(`PAIRED BY ${(view.approver || "your other device").toUpperCase()}`, "host-home-paired");
  const away: string[] = [];
  for (const m of view.machines) {
    if (m.result === "failed" && synced.some(s => s.id === m.syncedId)) continue;
    // A machine saved here opens from its row (a dimmed one too, once its network is joined) and
    // has the saved host's menu; the rest only say why. Use herdr pair sits beside the row's
    // button, not in it.
    const target = pairOpenTarget(m, saved), id = target?.id ?? null;
    const gone = (m.result === "saved" || m.result === "kept") && id === null;
    const changed = gone && (m.reach === "changed" || (saved?.some(s => s.localId === m.profileId) ?? false));
    let second: string, value: HTMLElement | null = null, off = false, pair = false;
    switch (gone ? "gone" : m.result) {
      case "gone": second = changed ? `Changed on ${here} since it was saved` : `No longer saved on ${here}`; off = true; break;
      case "saved":
        if (m.reach === "online") { second = `${m.user}@${m.host}`; value = hostRowValue("Online"); }
        else if (m.reach === "unreachable") { second = "Join its network to connect"; off = pair = true; away.push(m.label); }
        else if (m.reach === "refused") { second = m.problem || "It refused this connection."; off = true; }
        else { second = `${m.user}@${m.host}`; value = hostRowValue("Connecting…"); }
        break;
      case "kept": second = `Already saved on ${here}, kept as it was`; break;
      case "pin_differs": second = `Not saved: ${here} knows another host key for it`; off = true; break;
      default: second = notAddedLine(view, m); off = true;
    }
    const row = el("div", "host-home-row host-home-paired-row");
    const body = target ? button("", () => actions.open(target)) : el("span", "");
    if (target) {
      body.oncontextmenu = event => { event.preventDefault(); actions.menu(target, event.clientX, event.clientY); };
      body.onkeydown = event => {
        if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
        event.preventDefault(); const rect = body.getBoundingClientRect(); actions.menu(target, rect.left + 20, rect.bottom);
      };
    }
    body.className = off ? "host-home-paired-body host-home-row-off" : "host-home-paired-body";
    body.append(hostRowIcon(glyphs.machine()), hostRowLines(m.label, second));
    if (value) body.append(value);
    if (id && !pair) body.append(m.reach ? hostRowChevron(glyphs.chevron()) : hostRowChevron(null, true));
    row.append(body);
    if (pair) { const qr = button("Use herdr pair", actions.qr); qr.className = "host-home-pair-synced"; row.append(qr); }
    rows.append(row);
  }
  const out = rows.childElementCount ? [root] : [];
  if (away.length) out.push(el("p", "host-home-note", `${nameList(away)} ${away.length === 1 ? "is" : "are"} on another network. Join it from ${here} (same Wi-Fi or Tailscale), then open ${away.length === 1 ? away[0] : "them"}. Nothing to approve again.`));
  return out;
}

/** The request's own problem once it has no card to say it (pairLayout's card null): drawn
 *  under the results, or alone when no result has a row (a first list that was empty, say). */
export function pairProblemNote(view: PairRequestView): HTMLElement | null {
  if (pairLayout(view).card !== null || !view.problem) return null;
  const problem = el("p", "host-home-note"); problem.textContent = view.problem; problem.setAttribute("role", "status");
  return problem;
}

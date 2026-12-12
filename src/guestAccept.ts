import { Desk, events } from "./mygo";
import type { GuestInvitation } from "./mygo";
import { errorText } from "./errors";
import { grantKey } from "./grantKey";
import { providerButtons } from "./herdrupAccount";
import { accountShareWords, showAccountShareNotice } from "./notices";
import "./guest.css";
import { dialogShell, footerButton } from "./overlay";
import { codeFinder, type Scanner } from "./pairWizard";

export function node<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = "") { const el = document.createElement(tag); el.className = cls; el.textContent = text; return el; }
export function action(text: string, run: () => void) { const el = node("button", "", text); el.type = "button"; el.onclick = run; return el; }
export function details(entries: [string, string][]) {
 const card = node("dl", "guest-card");
 for (const [key, value] of entries) { const row = node("div", "guest-key-value"); row.append(node("dt", "", key), node("dd", "", value)); card.append(row); }
 return card;
}
let active: HTMLDialogElement | null = null;

/** Where an accepted share is kept (acceptGuestInvitation's keep): the HerdrUp account, so every
 *  device signed in to it has it, or this device only. */
export type Keep = "account" | "device";

/** The choices under a reviewed invitation (#700, owner pick A, frames opt-a-g1d/g2d). A plain
 *  invite: Accept, as before. One that offers the account, signed in: "Signed in as …", then "Only
 *  this device" or "Add to my account". Signed out: "Keep it on all your devices" with the
 *  service's sign-in (Apple, Google), which accepts into the account once signed in, or "Only this
 *  device". With no sign-in offered, the plain Accept. redeem accepts, given the pressed button;
 *  report shows a failure; dispose stops waiting for a sign-in. hooks: the browser's sign-in
 *  leaves the page, so it keeps the invite first (before: false keeps the page, as a failure the
 *  caller reports) and lets it go again if the sign-in fails to start (failed). */
export async function acceptChoices(invite: Pick<GuestInvitation, "account">, redeem: (keep: Keep, pressed: HTMLButtonElement) => void, report: (failure: unknown) => void,
 hooks: { before?(): boolean; failed?(): void } = {}) {
 const root = node("div", "guest-choices");
 const buttons: HTMLButtonElement[] = [];
 let stop = () => {};
 // Any choice made ends the wait for an earlier sign-in (stop), so a session that comes later
 // accepts nothing more.
 const choice = (text: string, cls: string, keep: Keep) => { const button = action(text, () => { stop(); redeem(keep, button); }); button.className = cls; buttons.push(button); return button; };
 const done = { root, buttons, dispose: () => stop() };
 const plain = () => { root.append(choice("Accept", "", "device")); return done; };
 if (!invite.account) return plain();
 const state = await Desk.accountState().catch(() => null);
 if (state?.signedIn) {
  const pair = node("div", "guest-choice-pair");
  pair.append(choice("Only this device", "button-secondary button-large", "device"), choice("Add to my account", "button-filled button-large", "account"));
  if (state.displayHint) root.append(node("p", "guest-note guest-choice-account", `Signed in as ${state.displayHint}`));
  root.append(pair);
  return done;
 }
 const providers = await Desk.accountProviders().catch(() => [] as string[]);
 if (providers.length === 0) return plain();
 const waiting = node("p", "guest-note"); waiting.setAttribute("role", "status"); waiting.hidden = true;
 const pair = node("div", "guest-choice-pair");
 const signIn = providerButtons(providers, (provider, pressed) => {
  if (hooks.before && !hooks.before()) return;
  for (const button of buttons) button.disabled = true;
  waiting.textContent = "Finish signing in in your browser."; waiting.hidden = false;
  stop();
  // This attempt, and its continuation (the account listener), until it ends: by a session (it
  // accepts into the account), a return without one (expired, refused or cancelled), a failure to
  // start, another choice or the sheet closing. Ended, nothing of it acts again; only a new choice
  // starts another attempt.
  let off = () => {};
  const end = () => { off(); if (stop === end) stop = () => {}; waiting.hidden = true; };
  off = events.accountChanged.on(next => {
   end();
   if (next.signedIn) redeem("account", pressed);
   else signInEnded(next.problem ?? "");
  });
  stop = end;
  Desk.accountSignIn(provider).catch((failure: unknown) => {
   if (stop !== end) return;
   end();
   for (const button of buttons) button.disabled = false;
   hooks.failed?.();
   report(failure);
  });
 });
 /** The attempt came back without a session (the app's account link: expired, refused, or
  *  cancelled, problem "" then): the choices come back, with why. */
 function signInEnded(problem: string) {
  for (const button of buttons) button.disabled = false;
  if (problem !== "") report(new Error(problem));
 }
 buttons.push(...signIn);
 pair.append(...signIn);
 root.append(node("p", "guest-choice-label", "Keep it on all your devices"), pair, choice("Only this device", "button-secondary button-large guest-choice-wide", "device"), waiting);
 return done;
}

/** Scan invite: the pairing dialog's Scan | Paste step (pairWizard.ts) for an invitation code or
 *  its link; a camera that can't start switches to Paste and says why. The code goes on to the
 *  invitation's review (showGuestAccept). */
export function showGuestScan(saved: () => Promise<void>, opened: () => void, scan?: Scanner) {
 active?.close();
 let disposed = false, shown = false, initial: HTMLElement | null = null;
 const shell = dialogShell({ kind: "dialog", title: "Scan invite", description: "Scan the invitation code the owner shared, or paste its link.", cls: "pairing-dialog" }), dialog = shell.dialog;
 const body = node("div", "pairing-body"); body.setAttribute("aria-live", "polite"); shell.add(body);
 const next = footerButton("Continue", "primary"); shell.footer.append(next);
 // Dismissed (Close, Escape) means dialog.open is false at once; the close event comes later, so
 // a frame decoded in between must not open the review.
 const finder = codeFinder(body, next, {
  kind: "guest", scan, live: () => !disposed && (!shown || dialog.open), focus: target => { if (shown) target.focus(); else initial = target; },
  found: text => { dialog.close(); showGuestAccept(saved, opened, text); },
 });
 dialog.addEventListener("close", () => { disposed = true; finder.stop(); if (active === dialog) active = null; dialog.remove(); }, { once: true });
 finder.show("scan");
 active = dialog; document.body.append(dialog);
 shell.show({ initial }); shown = true;
}

/** A reviewed invitation's words (the sheet's, and the browser's bind choice, web/bindChoice.ts):
 *  who shared which agent or folder, what the guest gets, and how they appear. */
export function inviteReview(invite: Omit<GuestInvitation, "account" | "expires">): HTMLElement[] {
 const isFolder = Boolean(invite.folderID);
 const title = isFolder ? (invite.folderName || invite.agentName || invite.folderID || "a folder") : invite.agentName;
 const summary = details([
  ["Machine", invite.machineLabel],
  [isFolder ? "Folder" : "Agent", title],
  ["You appear as", invite.guestName],
 ]);
 return [
  node("h3", "guest-hero", isFolder ? `${invite.ownerName} shared folder ${title} with you` : `${invite.ownerName} shared ${title} with you`),
  node("p", "", isFolder
   ? "You can use every agent in this folder as it changes, not the owner's other folders or machines."
   : "You can use this agent, not the owner's other agents or machines."),
  summary,
  node("p", "guest-note", isFolder
   ? `Every message you send reaches agents in ${title} starting with “${invite.guestName} (via HerdrUp):”. ${invite.ownerName} can see what you send and can remove access at any time.`
   : `Every message you send reaches ${title} starting with “${invite.guestName} (via HerdrUp):”. ${invite.ownerName} can see what you send and can remove access at any time.`),
  node("p", "guest-note", `This device's key: ${invite.fingerprint}`),
 ];
}
export function showGuestAccept(saved: () => Promise<void>, opened: () => void, initialText = "") {
 active?.close();
 const sheet = node("dialog", "settings-sheet guest-accept"); active = sheet;
 const header = node("header", "settings-sheet-header"); const title = node("h2", "", "Shared invitation"); title.id = "guest-accept-title"; sheet.setAttribute("aria-labelledby", title.id);
 const cancel = action("Not now", () => sheet.close()); header.append(title, cancel);
 const content = node("div", "guest-content"); const error = node("p", "guest-error"); error.setAttribute("role", "alert");
 const input = node("textarea"); input.placeholder = "Paste the invitation link sent by the owner"; input.setAttribute("aria-label", "Invitation link"); input.value = initialText; input.autocomplete = "off"; input.spellcheck = false;
 let busy = false, disposed = false;
 const report = (failure: unknown) => { if (!disposed) error.textContent = errorText(failure); };
 let stopChoices = () => {};
 const inspect = async () => {
  if (busy || disposed) return; busy = true; error.textContent = ""; review.disabled = true;
  try {
   // Accept redeems exactly the reviewed text; an edit while it was being read makes this review stale.
   const reviewed = input.value;
   const invite = await Desk.inspectGuestInvitation(reviewed);
   if (disposed || input.value !== reviewed) return;
   const choices = await acceptChoices(invite, (keep, pressed) => { void redeem(keep, pressed); }, report);
   if (disposed || input.value !== reviewed) { choices.dispose(); return; }
   stopChoices(); stopChoices = choices.dispose;
   content.replaceChildren(...inviteReview(invite), choices.root);
   async function redeem(keep: Keep, pressed: HTMLButtonElement) {
    if (busy || disposed) return; busy = true; cancel.disabled = true; error.textContent = "";
    const label = [...pressed.childNodes];
    for (const button of choices.buttons) button.disabled = true;
    pressed.textContent = "Accepting…";
    try {
     const access = await Desk.acceptGuestInvitation(reviewed, keep);
     input.value = ""; await saved();
     if (disposed) return;
     if (access.accountShare === "removed") {
      content.replaceChildren(
       node("h3", "guest-hero", "Share no longer available"),
       node("p", "", `${access.agentName} was removed before it could be kept on this device.`),
      );
      return;
     }
     // How the account took it (accountShare): accountBound says only that herdr bound it.
     const account = accountShareWords(access);
     const sharedTitle = access.folderID ? (access.folderName || access.agentName || access.folderID) : access.agentName;
     content.replaceChildren(node("h3", "guest-hero", "Access accepted"), node("p", "", `${sharedTitle} is saved on this device.`),
      ...(account === null ? [] : [node("p", "", account)]), action(access.folderID ? "Open shared folder" : "Open shared agent", () => {
       void Desk.connectGuest(grantKey(access)).then(() => { sheet.close(); opened(); }).catch(report);
      }));
     if (access.accountShare === "confirmed") showAccountShareNotice(sharedTitle);
    } catch (failure) {
     report(failure); pressed.replaceChildren(...label);
     for (const button of choices.buttons) button.disabled = false;
    }
    finally { busy = false; cancel.disabled = false; }
   }
  } catch (failure) { report(failure); }
  finally { busy = false; review.disabled = false; }
 };
 const review = action("Review invitation", () => { void inspect(); });
 content.append(input, review); sheet.append(header, content, error);
 sheet.addEventListener("cancel", event => { if (busy) event.preventDefault(); });
 sheet.addEventListener("close", () => { disposed = true; stopChoices(); input.value = ""; if (active === sheet) active = null; sheet.remove(); }, { once: true });
 document.body.append(sheet); sheet.showModal(); input.focus();
 if (initialText) void inspect();
}

import qrcode from "qrcode-generator";
import { Desk, type FolderShare } from "./mygo";
import { GUEST_ACCESS, guestAccessSummary, guestOwnerName, guestShareFormState, inviteGramState, inviteMachineLabel, inviteValidity, shareableInviteURL, type CreatedGuestInvite } from "./guestInviteModel";
import "./guestShare.css";
import { errorText } from "./errors";
import { formField } from "./formField";
import { dialogShell, footerButton } from "./overlay";
import { setBusy } from "./spinner";
import { deskOffers } from "./shellModel";
import { symbol } from "./symbol";

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = ""): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag); if (cls) node.className = cls; if (text) node.textContent = text; return node;
}
const ICON = {
  check: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>`,
  off: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 12h12"/></svg>`,
  chevron: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg>`,
};
function icon(name: keyof typeof ICON, cls = "guest-share-icon"): HTMLSpanElement {
  const node = el("span", cls); node.innerHTML = ICON[name]; return node;
}
/** The registered "folder" symbol (app/symbols.go), the one folder glyph the guest home and Settings
 *  draw too, in the row's icon box. */
function folderIcon(): HTMLSpanElement {
  const node = el("span", "guest-share-icon");
  void symbol("folder", 16, "medium").then(s => node.replaceChildren(s));
  return node;
}
function rowText(name: string, detail: string): HTMLSpanElement {
  const text = el("span", "guest-share-row-text");
  text.append(el("span", "guest-share-row-name", name));
  if (detail) text.append(el("span", "guest-share-row-detail", detail));
  return text;
}
type AccessLine = { label: string; detail: string; verb: string; on: boolean };
/** What one share dialog shares: its words, its access lines, how it creates the invite. */
interface ShareTarget {
  title: string;
  description: string;
  /** A card above the names (a folder's members), or none. */
  summary?: HTMLElement;
  access: readonly AccessLine[];
  gramDetail: string;
  /** The hint's subject before "them as …": "nike sees", "Agents in ops see". */
  seenBy: () => string;
  loaded: boolean;
  create: (guest: string, ownerName: string, shareGram: boolean) => Promise<string>;
  /** The receipt's first fact (Agent or Folder) and the machine the invite names. */
  fact: () => readonly [label: string, value: string, mono: boolean];
  machineLabel: () => string;
}

/** The share dialog both targets use: their name (and yours, the first time), the fixed access folded
 *  into one row, Share Gram, Create link; then the invite: QR beside the receipt, the link, Copy
 *  link. Returns the shell and a setter for targets whose details arrive after it opens. */
function shareDialog(target: ShareTarget) {
  const shell = dialogShell({ kind: "dialog", title: target.title, description: target.description, form: true, cls: "guest-share" });
  const { dialog } = shell, form = shell.form!, description = shell.description!;
  dialog.addEventListener("close", () => dialog.remove(), { once: true });
  const failure = el("p", "form-field-error"); failure.setAttribute("role", "alert"); failure.hidden = true;
  const report = (error: unknown) => { if (dialog.isConnected) { failure.textContent = errorText(error); failure.hidden = false; } };

  let savedOwner = "";
  try { savedOwner = guestOwnerName(localStorage.getItem("guest.ownerName") ?? "") ?? ""; } catch { /* First share asks for a name. */ }
  const askOwner = !savedOwner;
  const owner = el("input"); owner.id = "guest-invite-owner"; owner.placeholder = "Jerry"; owner.autocomplete = "given-name";
  const name = el("input"); name.id = "guest-invite-name"; name.placeholder = "e.g. alex"; name.autocomplete = "off"; name.autocapitalize = "none"; name.spellcheck = false;
  const ownerField = formField("Your name", owner), nameField = formField("Their name", name);
  const names = el("div", `guest-share-names${askOwner ? "" : " is-single"}`);
  names.append(...(askOwner ? [ownerField.root] : []), nameField.root);
  // One full-width line under both names: who sees what, or the name rule once the name breaks it.
  const hint = el("p", "form-field-hint guest-share-hint"); hint.id = "guest-invite-hint";
  owner.setAttribute("aria-describedby", hint.id); name.setAttribute("aria-describedby", hint.id);

  // Access: the fixed capabilities as one summary row that opens to the three lines, then Share Gram.
  const toggle = el("button", "guest-share-row guest-share-disclosure"); toggle.type = "button"; toggle.setAttribute("aria-expanded", "false");
  const summary = guestAccessSummary(target.access);
  toggle.append(rowText(summary.name, summary.detail), icon("chevron", "guest-share-icon guest-share-chevron"));
  const lines = el("ul", "guest-share-lines"); lines.id = "guest-share-access-lines"; lines.hidden = true; toggle.setAttribute("aria-controls", lines.id);
  for (const { label, detail, on } of target.access) {
    const line = el("li", `guest-share-row${on ? "" : " is-off"}`);
    line.setAttribute("aria-label", `${label}. ${detail}${detail ? ". " : ""}${on ? "Included" : "Not available"}`);
    line.append(icon(on ? "check" : "off"), rowText(label, detail));
    lines.append(line);
  }
  toggle.onclick = () => { const open = toggle.getAttribute("aria-expanded") !== "true"; toggle.setAttribute("aria-expanded", String(open)); lines.hidden = !open; };
  const gramRow = el("label", "guest-share-row guest-share-switch-row");
  const shareGram = el("input", "settings-switch"); shareGram.type = "checkbox"; shareGram.id = "guest-share-gram"; shareGram.setAttribute("role", "switch");
  gramRow.append(rowText("Share Gram", target.gramDetail), shareGram);
  const accessGroup = el("div", "guest-share-group"); accessGroup.append(toggle, lines, gramRow);
  const access = el("div", "guest-share-section"); access.append(el("p", "form-field-label", "Access"), accessGroup);

  const create = el("button", "button-filled guest-create"); create.type = "submit";
  const createLabel = el("span", "", "Create link"); create.append(createLabel);
  shell.add(...(target.summary ? [target.summary] : []), names, hint, access, failure);
  shell.footer.append(footerButton("Cancel", "ghost", () => dialog.close()), create);

  let loaded = target.loaded, creating = false, ready = false;
  const state = () => guestShareFormState({ owner: owner.value, name: name.value, savedOwner, loaded, creating });
  const validate = () => {
    const s = state();
    if (s.hint) hint.replaceChildren(`They see “Shared by ${s.hint.owner}”. ${target.seenBy()} them as `, el("span", "guest-share-mono", s.hint.shownAs), ".");
    else hint.textContent = s.nameError;
    hint.className = `${s.nameError ? "form-field-error" : "form-field-hint"} guest-share-hint`;
    if (s.nameError) name.setAttribute("aria-invalid", "true"); else name.removeAttribute("aria-invalid");
    create.disabled = !s.submission && !creating;
    setBusy(create, creating);
  };
  name.oninput = owner.oninput = validate;
  validate();
  shell.show({ initial: askOwner ? owner : name });

  form.addEventListener("submit", event => {
    event.preventDefault();
    const submission = ready || creating ? null : state().submission;
    if (!submission) return;
    const requestedGram = shareGram.checked;
    creating = true; failure.hidden = true; createLabel.textContent = "Creating…"; validate();
    void (async () => {
      if (askOwner) localStorage.setItem("guest.ownerName", submission.ownerName);
      const created: CreatedGuestInvite = JSON.parse(await target.create(submission.guest, submission.ownerName, requestedGram));
      if (!dialog.isConnected) return;
      showReady(created, requestedGram);
    })().catch(report).finally(() => { creating = false; createLabel.textContent = "Create link"; if (create.isConnected) validate(); });
  });

  const showReady = (created: CreatedGuestInvite, requestedGram: boolean) => {
    const invite = created.invite;
    shell.title.textContent = `Invite for ${invite.name}`;
    description.textContent = inviteValidity(invite);
    // The receipt replaces the form: end it, so Enter on the link can't create another invite.
    ready = true; target.summary?.remove(); names.remove(); hint.remove(); access.remove(); shell.endForm();
    const receipt = el("div", "guest-share-receipt"), facts = el("dl", "guest-share-facts");
    for (const [label, value, mono] of [target.fact(), ["Machine", inviteMachineLabel(invite, target.machineLabel()), true], ["Shown as", `${invite.name} (via HerdrUp)`, true], ["Gram", inviteGramState(invite, requestedGram), false]] as const) {
      const fact = el("div"); fact.append(el("dt", "", label), el("dd", mono ? "guest-share-mono" : "", value)); facts.append(fact);
    }
    const qr = el("canvas", "guest-invite-qr"); qr.setAttribute("role", "img"); qr.setAttribute("aria-label", `One-use invitation for ${invite.name}`);
    receipt.append(qr, facts);
    const linkText = created.share_url || shareableInviteURL(created.web_url);
    const link = el("input", "text-input text-input--machine guest-share-link"); link.readOnly = true; link.value = linkText;
    link.setAttribute("aria-label", "Invite link"); link.onfocus = () => link.select();
    shell.add(receipt, link, ...(created.share_reason ? [el("p", "form-field-hint", `Chat only. ${created.share_reason}`)] : []), failure);
    const copy = footerButton("Copy link", "primary", () => { void Desk.gramCopyText(linkText).then(() => { if (dialog.isConnected) copy.textContent = "Copied"; }).catch(report); });
    copy.id = "guest-copy-invite";
    shell.footer.replaceChildren(footerButton("Done", "ghost", () => dialog.close()), copy);
    copy.focus();
    const code = qrcode(0, "M"); code.addData(created.share_url || created.url); code.make();
    const size = code.getModuleCount(); qr.width = qr.height = size + 8;
    const ctx = qr.getContext("2d"); if (!ctx) throw new Error("QR code drawing is unavailable. The invite link is ready to copy.");
    ctx.fillStyle = "white"; ctx.fillRect(0, 0, qr.width, qr.height); ctx.fillStyle = "black";
    for (let row = 0; row < size; row++) for (let col = 0; col < size; col++) if (code.isDark(row, col)) ctx.fillRect(col + 4, row + 4, 1, 1);
  };
  return { shell, dialog, report, loaded: () => { loaded = true; validate(); } };
}

function shareWays(aiApps: boolean): string {
  return aiApps ? "They can chat in the browser or use it in any AI app that takes an MCP address, like Orca, Claude or ChatGPT." : "They can chat in the browser.";
}

/** Share one agent with someone. */
export function openGuestShare(token: string, agentName: string): HTMLDialogElement {
  let machineLabel = "";
  const aiApps = deskOffers("createAgentShareLink");
  const share = shareDialog({
    title: `Share ${agentName}`, description: shareWays(aiApps), access: GUEST_ACCESS,
    gramDetail: "They also see what it sends you from now on, files included.", seenBy: () => `${agentName} sees`, loaded: false,
    create: (guest, ownerName, gram) => aiApps ? Desk.createAgentShareLink(token, guest, ownerName, gram) : Desk.createGuestInvite(token, guest, ownerName, gram),
    fact: () => ["Agent", agentName, true], machineLabel: () => machineLabel,
  });
  void Desk.guestShareDetails(token).then(details => {
    if (!share.dialog.isConnected) return;
    machineLabel = details.machineLabel;
    agentName = details.agentName;
    share.shell.title.textContent = `Share ${agentName}`;
    share.loaded();
  }).catch(share.report);
  return share.dialog;
}

/** The members line of a folder share (GuestShareSheet.swift folderSummaryLine): the live members a
 *  guest would see now (folderLiveMembers), the first four by name, or what none means. */
export function folderShareSummary(members: readonly string[]): string {
  if (members.length === 0) return "Empty folder. Added agents appear automatically.";
  const extra = members.length > 4 ? ` +${members.length - 4}` : "";
  return `${members.length} agent${members.length === 1 ? "" : "s"} in folder: ${members.slice(0, 4).join(", ")}${extra}`;
}

/** Share one owner folder with someone (`herdr#870`): they see the folder's live agents, and access
 *  follows the folder's membership on herdr. */
export function openGuestFolderShare(folder: FolderShare): HTMLDialogElement {
  const folderName = folder.folderName || folder.folderID;
  const aiApps = deskOffers("createFolderShareLink");
  const summary = el("div", "guest-share-group");
  const line = el("div", "guest-share-row"); line.append(folderIcon(), rowText(folderShareSummary(folder.members ?? []), aiApps ? "Agents added later show up in the chat, not in AI apps." : ""));
  summary.append(line);
  const access = GUEST_ACCESS.map(a => a.verb === "watch" ? { ...a, label: "Watch live terminals in this folder", detail: "" } : a);
  return shareDialog({
    title: `Share ${folderName}`,
    description: shareWays(aiApps),
    summary, access, loaded: true,
    gramDetail: `They also see what agents in ${folderName} send you from now on, files included.`,
    seenBy: () => `Agents in ${folderName} see`,
    // On the machine the menu was opened on (folder.machine), or refused: never one connected since.
    create: (guest, ownerName, gram) => (aiApps ? Desk.createFolderShareLink : Desk.createGuestFolderInvite)(folder.folderID, folder.machine, guest, ownerName, gram),
    fact: () => ["Folder", folderName, false], machineLabel: () => folder.machineLabel,
  }).dialog;
}

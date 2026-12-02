import qrcode from "qrcode-generator";
import { Desk } from "./mygo";
import { guestOwnerName, guestShareFormState, inviteGramState, inviteMachineLabel, inviteValidity, shareableInviteURL, type CreatedGuestInvite } from "./guestInviteModel";
import "./guestShare.css";
import { errorText } from "./errors";
import { formField } from "./formField";
import { dialogShell, footerButton } from "./overlay";
import { setBusy } from "./spinner";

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
function rowText(name: string, detail: string): HTMLSpanElement {
  const text = el("span", "guest-share-row-text");
  text.append(el("span", "guest-share-row-name", name));
  if (detail) text.append(el("span", "guest-share-row-detail", detail));
  return text;
}
const ACCESS = [
  ["Watch the live terminal", "", true],
  ["Send messages and files", "Through the composer, always labeled", true],
  ["Type into the terminal", "Off: keystrokes can't carry a name", false],
] as const;
const gramDetail = "They also see what it sends you from now on, files included.";

/** Share one agent with someone: their name (and yours, the first time), the fixed access folded into
 *  one row, Share Gram, Create invite; then the invite: QR beside the receipt, the link, Copy link. */
export function openGuestShare(token: string, agentName: string): HTMLDialogElement {
  const shell = dialogShell({ kind: "dialog", title: `Share ${agentName}`, description: "Only this agent. No SSH, no other agents.", form: true, cls: "guest-share" });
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
  toggle.append(rowText("Watch and send messages", "Can't type into the terminal"), icon("chevron", "guest-share-icon guest-share-chevron"));
  const lines = el("ul", "guest-share-lines"); lines.id = "guest-share-access-lines"; lines.hidden = true; toggle.setAttribute("aria-controls", lines.id);
  for (const [text, detail, on] of ACCESS) {
    const line = el("li", `guest-share-row${on ? "" : " is-off"}`);
    line.setAttribute("aria-label", `${text}. ${detail}${detail ? ". " : ""}${on ? "Included" : "Not available"}`);
    line.append(icon(on ? "check" : "off"), rowText(text, detail));
    lines.append(line);
  }
  toggle.onclick = () => { const open = toggle.getAttribute("aria-expanded") !== "true"; toggle.setAttribute("aria-expanded", String(open)); lines.hidden = !open; };
  const gramRow = el("label", "guest-share-row guest-share-switch-row");
  const shareGram = el("input", "settings-switch"); shareGram.type = "checkbox"; shareGram.id = "guest-share-gram"; shareGram.setAttribute("role", "switch");
  gramRow.append(rowText("Share Gram", gramDetail), shareGram);
  const accessGroup = el("div", "guest-share-group"); accessGroup.append(toggle, lines, gramRow);
  const access = el("div", "guest-share-section"); access.append(el("p", "form-field-label", "Access"), accessGroup);

  const create = el("button", "button-filled guest-create"); create.type = "submit";
  const createLabel = el("span", "", "Create invite"); create.append(createLabel);
  shell.add(names, hint, access, failure);
  shell.footer.append(footerButton("Cancel", "ghost", () => dialog.close()), create);

  let loaded = false, creating = false, machineLabel = "";
  const state = () => guestShareFormState({ owner: owner.value, name: name.value, savedOwner, loaded, creating });
  const validate = () => {
    const s = state();
    if (s.hint) hint.replaceChildren(`They see “Shared by ${s.hint.owner}”. ${agentName} sees them as `, el("span", "guest-share-mono", s.hint.shownAs), ".");
    else hint.textContent = s.nameError;
    hint.className = `${s.nameError ? "form-field-error" : "form-field-hint"} guest-share-hint`;
    if (s.nameError) name.setAttribute("aria-invalid", "true"); else name.removeAttribute("aria-invalid");
    create.disabled = !s.canCreate && !creating;
    setBusy(create, creating);
  };
  name.oninput = owner.oninput = validate;
  validate();
  shell.show({ initial: askOwner ? owner : name });
  void Desk.guestShareDetails(token).then(details => {
    if (!dialog.isConnected) return;
    machineLabel = details.machineLabel;
    agentName = details.agentName;
    shell.title.textContent = `Share ${agentName}`;
    description.textContent = `Only this agent, on ${details.machineLabel || "this machine"}. No SSH, no other agents.`;
    loaded = true; validate();
  }).catch(report);

  form.addEventListener("submit", event => {
    event.preventDefault();
    const s = state();
    if (!s.canCreate || !s.guest || !s.ownerName) return;
    const requestedGram = shareGram.checked, ownerName = s.ownerName;
    creating = true; failure.hidden = true; createLabel.textContent = "Creating…"; validate();
    void (async () => {
      if (askOwner) localStorage.setItem("guest.ownerName", ownerName);
      const created: CreatedGuestInvite = JSON.parse(await Desk.createGuestInvite(token, s.guest!, ownerName, requestedGram));
      if (!dialog.isConnected) return;
      showReady(created, requestedGram);
    })().catch(report).finally(() => { creating = false; createLabel.textContent = "Create invite"; if (create.isConnected) validate(); });
  });

  const showReady = (created: CreatedGuestInvite, requestedGram: boolean) => {
    const invite = created.invite;
    shell.title.textContent = `Invite for ${invite.name}`;
    description.textContent = inviteValidity(invite);
    names.remove(); hint.remove(); access.remove();
    const receipt = el("div", "guest-share-receipt"), facts = el("dl", "guest-share-facts");
    for (const [label, value, mono] of [["Agent", agentName, true], ["Machine", inviteMachineLabel(invite, machineLabel), true], ["Shown as", `${invite.name} (via HerdrUp)`, true], ["Gram", inviteGramState(invite, requestedGram), false]] as const) {
      const fact = el("div"); fact.append(el("dt", "", label), el("dd", mono ? "guest-share-mono" : "", value)); facts.append(fact);
    }
    const qr = el("canvas", "guest-invite-qr"); qr.setAttribute("role", "img"); qr.setAttribute("aria-label", `One-use invitation for ${invite.name}`);
    receipt.append(qr, facts);
    const linkText = shareableInviteURL(created.web_url);
    const link = el("input", "text-input text-input--machine guest-share-link"); link.readOnly = true; link.value = linkText;
    link.setAttribute("aria-label", "Invite link"); link.onfocus = () => link.select();
    form.insertBefore(receipt, failure); form.insertBefore(link, failure);
    const copy = footerButton("Copy link", "primary", () => { void Desk.gramCopyText(linkText).then(() => { if (dialog.isConnected) copy.textContent = "Copied"; }).catch(report); });
    copy.id = "guest-copy-invite";
    shell.footer.replaceChildren(footerButton("Done", "ghost", () => dialog.close()), copy);
    copy.focus();
    const code = qrcode(0, "M"); code.addData(created.url); code.make();
    const size = code.getModuleCount(); qr.width = qr.height = size + 8;
    const ctx = qr.getContext("2d"); if (!ctx) throw new Error("QR code drawing is unavailable. The invite link is ready to copy.");
    ctx.fillStyle = "white"; ctx.fillRect(0, 0, qr.width, qr.height); ctx.fillStyle = "black";
    for (let row = 0; row < size; row++) for (let col = 0; col < size; col++) if (code.isDark(row, col)) ctx.fillRect(col + 4, row + 4, 1, 1);
  };
  return dialog;
}

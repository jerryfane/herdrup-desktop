// The pieces of the code-reading step that pairing (pairing.ts showPairing, a three-step wizard)
// and the guest invite scan (guestAccept.ts showGuestScan) share: the "Step N of 3" bars, the
// Scan | Paste switch over the camera or the pasted-code field, and the host key in groups of
// four. Drawn by pairing.css on the overlay.ts dialog shell.
import { formField } from "./formField";
import "./pairing.css";
import { scanQR } from "./qrScanner";
import { spinner } from "./spinner";

export type CodeKind = "pair" | "guest";
export type CodeSource = "scan" | "paste";
export type Scanner = typeof scanQR;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = "") { const node = document.createElement(tag); if (cls) node.className = cls; if (text) node.textContent = text; return node; }
/** Prints a pairing code on any computer with SSH; ordinary herdr has no pair command. */
export const PAIR_COMMAND = "curl -fsSL https://herdrup.app/pair | sh";
/** A command in running text: rich(p, "Run ", inlineCommand("herdr"), " on…"). */
export const inlineCommand = (text: string) => el("code", "pairing-cmd", text);

const words = {
  pair: { noun: "Pairing code", placeholder: "herdrup://pair#… or the code", hint: "A herdrup://pair# link, or the code the pairing command prints.", camera: "Pairing code camera", looking: "Looking for a pairing code…" },
  guest: { noun: "Invite link", placeholder: "https://herdrup.app/i/…", hint: "The link the owner shared with you.", camera: "Invitation code camera", looking: "Looking for an invitation code…" },
} as const;

export const PAIR_STEPS = ["Find the code", "Check the computer", "Connected"] as const;

/** The wizard's place: three bars, the first `at` lit, and "Step N of 3". */
export function pairStepper(at: 1 | 2 | 3): HTMLParagraphElement {
  const p = el("p", "pairing-stepper"); p.setAttribute("aria-label", `Step ${at} of 3: ${PAIR_STEPS[at - 1]}`);
  const bars = el("span", "pairing-stepper-bars"); bars.setAttribute("aria-hidden", "true");
  for (let i = 1; i <= 3; i++) { const bar = el("span"); if (i <= at) bar.dataset.on = ""; bars.append(bar); }
  p.append(bars, el("span", "", `Step ${at} of 3`));
  return p;
}

/** A host key split for reading side by side with the terminal: its algorithm ("SHA256:") and
 *  the hash in groups of four. */
export function fingerprintGroups(fingerprint: string): { algo: string; groups: string[] } {
  const cut = fingerprint.indexOf(":");
  const algo = cut < 0 ? "" : fingerprint.slice(0, cut + 1), hash = fingerprint.slice(cut + 1);
  const groups: string[] = [];
  for (let i = 0; i < hash.length; i += 4) groups.push(hash.slice(i, i + 4));
  return { algo, groups };
}

/** The host key, its groups in a grid; read whole by a screen reader. */
export function fingerprintView(fingerprint: string): HTMLElement {
  const { algo, groups } = fingerprintGroups(fingerprint);
  const wrap = el("span", "pairing-fp"); wrap.setAttribute("aria-label", fingerprint);
  if (algo) wrap.append(el("span", "pairing-fp-algo", algo));
  const grid = el("span", "pairing-fp-grid"); grid.setAttribute("aria-hidden", "true");
  for (const group of groups) grid.append(el("span", "", group));
  wrap.append(grid);
  return wrap;
}

/** What a code names, as one neutral group: label over the machine value. */
export function pairingFacts(rows: [string, string | HTMLElement][]): HTMLDListElement {
  const dl = el("dl", "pairing-facts"); dl.tabIndex = -1;
  for (const [label, value] of rows) {
    const row = el("div", "pairing-fact"), dd = el("dd");
    dd.append(value);
    row.append(el("dt", "", label), dd); dl.append(row);
  }
  return dl;
}

/** The note the Paste side shows after the camera failed: why, as a red-dot status line. */
export const cameraNote = (message: string) => `Can't use the camera. ${message}`;

export interface CodeFinder {
  /** Shows a side; `note` is a red-dot line over the field (the camera's failure, a code Go
   *  refused), `text` what the field holds again (the refused code, to fix). */
  show(source: CodeSource, note?: string, text?: string): void;
  readonly source: CodeSource;
  /** Stops the camera (the step was left or the dialog closed). */
  stop(): void;
  /** Locks the pasted code while Go reads it, so what comes back is about the text shown. */
  hold(on: boolean): void;
}

/** The code-reading step in `body`: the Scan | Paste switch over the camera (live, its square
 *  guide, "Looking for…") or the code field. A camera that can't start switches to Paste with the
 *  reason. `next` is the step's Continue: enabled once something is pasted, it hands the text on;
 *  a scanned code goes on by itself. `focus` places the focus (the dialog's own, once shown). */
export function codeFinder(body: HTMLElement, next: HTMLButtonElement, o: {
  kind: CodeKind; live: () => boolean; found: (text: string, source: CodeSource) => void; focus: (node: HTMLElement) => void; scan?: Scanner;
}): CodeFinder {
  const w = words[o.kind], scan = o.scan ?? scanQR;
  let stopCamera: (() => void) | null = null, source: CodeSource = "scan", draft: HTMLTextAreaElement | null = null;
  const stop = () => { stopCamera?.(); stopCamera = null; };
  function toggle(): HTMLElement {
    const group = el("div", "pairing-switch"); group.setAttribute("role", "group"); group.setAttribute("aria-label", "How to read the code");
    for (const [value, label] of [["scan", "Scan"], ["paste", "Paste"]] as const) {
      const b = el("button", "", label); b.type = "button"; b.setAttribute("aria-pressed", String(value === source)); b.onclick = () => { if (value !== source) show(value); };
      group.append(b);
    }
    return group;
  }
  function show(to: CodeSource, note?: string, kept = "") {
    if (!o.live()) return;
    stop(); source = to; draft = null;
    if (to === "scan") {
      const camera = el("div", "pairing-camera"), video = el("video");
      camera.tabIndex = -1;
      video.muted = true; video.playsInline = true; video.autoplay = true; video.setAttribute("aria-label", w.camera);
      const guide = el("div", "pairing-guide"); guide.setAttribute("aria-hidden", "true");
      camera.append(video, guide);
      const looking = el("p", "pairing-status"); looking.setAttribute("role", "status"); looking.append(spinner(), w.looking);
      body.replaceChildren(toggle(), camera, looking);
      next.disabled = true; next.onclick = null;
      o.focus(camera);
      stopCamera = scan(video, text => { if (!o.live()) return; stopCamera = null; o.found(text, "scan"); }, message => { if (!o.live()) return; stopCamera = null; show("paste", cameraNote(message)); });
      return;
    }
    const input = el("textarea", "text-input--machine pairing-paste");
    input.rows = 3; input.spellcheck = false; input.setAttribute("autocomplete", "off"); input.setAttribute("autocapitalize", "off");
    input.placeholder = w.placeholder;
    const field = formField(w.noun, input, w.hint);
    const parts: HTMLElement[] = [toggle()];
    if (note) { const line = el("p", "form-field-error pairing-note", note); line.setAttribute("role", "alert"); parts.push(line); }
    parts.push(field.root);
    body.replaceChildren(...parts);
    input.value = kept; draft = input;
    const text = () => input.value.trim();
    next.disabled = text() === ""; input.oninput = () => { next.disabled = text() === ""; };
    next.onclick = () => { if (text()) o.found(text(), "paste"); };
    o.focus(input);
  }
  return { show, stop, hold: on => { if (draft) draft.readOnly = on; }, get source() { return source; } };
}

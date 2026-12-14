// The voice key's island (iOS VoiceIslandHUD, expanded): what the main window's capture
// (voiceKey.ts) is doing, drawn in a panel at the top of the screen. It draws the view Go relays
// (app/voice_key.go), the capture's words and level straight from its dictation, and reports its
// buttons (owner pick "C · One send button", 2026-12-14: a round close in the header, one round
// send beside the waveform); Esc is Cancel and Enter is Done.
import "./tokens.css";
import "./buttons.css";
import "./focus.css";
import "./voiceIsland.css";
import { VoiceKey, events, type VoiceIslandView } from "./mygo";
import closeIcon from "../third_party/phosphor/bold/x-bold.svg?url";
import sendIcon from "../third_party/phosphor/bold/arrow-up-bold.svg?url";
import chevronIcon from "../third_party/phosphor/bold/caret-right-bold.svg?url";

const island = document.createElement("div");
island.className = "voice-island";
island.setAttribute("role", "dialog");
island.setAttribute("aria-label", "Voice command");
document.body.append(island);

let view: VoiceIslandView = { phase: "" };
let transcript = "";
let clock: number | undefined;
const levels: number[] = [];
let canvas: HTMLCanvasElement | null = null;
let timer: HTMLElement | null = null;
let words: HTMLElement | null = null;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function act(action: "done" | "cancel" | "choose", index = 0) {
  void VoiceKey.islandAct({ action, index }).catch(() => undefined);
}

function button(label: string, className: string, onclick: () => void): HTMLButtonElement {
  const node = el("button", className, label);
  node.type = "button";
  node.onclick = onclick;
  return node;
}

/** A round icon-only button named by its label: the header's close or the waveform's send. */
function roundButton(label: string, className: string, icon: string, onclick: () => void): HTMLButtonElement {
  const node = button("", `icon-button icon-button-round ${className}`, onclick);
  node.setAttribute("aria-label", label);
  node.append(glyph(icon));
  return node;
}

/** A phosphor icon drawn in the text colour (its SVG as a mask). */
function glyph(icon: string, className = ""): HTMLElement {
  const node = el("span", `voice-island-glyph ${className}`.trim());
  node.setAttribute("aria-hidden", "true");
  node.style.setProperty("--voice-island-icon", `url("${icon}")`);
  return node;
}

/** The micro label, then (listening or transcribing) the timer, and the close button: it cancels
 *  a capture and dismisses the picker. */
function header(label: string, status: "dot" | "spinner" | null): { row: HTMLElement; close: HTMLButtonElement } {
  const row = el("div", "voice-island-header");
  if (status) row.append(el("span", status === "spinner" ? "voice-island-spinner" : "voice-island-dot"));
  row.append(el("span", "voice-island-label", label));
  if (status) { timer = el("span", "voice-island-timer"); row.append(timer); }
  const close = roundButton("Cancel", "voice-island-close", closeIcon, () => act("cancel"));
  row.append(close);
  return { row, close };
}

function render() {
  clearInterval(clock); clock = undefined;
  canvas = timer = words = null;
  island.dataset.phase = view.phase;
  const listening = view.phase === "listening", transcribing = view.phase === "transcribing";
  if (listening || transcribing) {
    if (view.transcript?.trim()) transcript = view.transcript;
    words = el("p", "voice-island-transcript");
    canvas = el("canvas", "voice-island-wave");
    canvas.setAttribute("aria-hidden", "true");
    // Transcribing, the waveform lies flat and only the header's close remains.
    const wave = el("div", "voice-island-wave-row");
    wave.append(canvas);
    let done: HTMLButtonElement | null = null;
    if (listening) { done = roundButton("Done", "voice-island-send", sendIcon, () => act("done")); wave.append(done); }
    const top = header(listening ? "Listening" : "Transcribing", transcribing ? "spinner" : "dot");
    island.replaceChildren(top.row, words, wave);
    (done ?? top.close).focus();
    if (listening) clock = window.setInterval(tick, 250);
    tick(); drawWords(); drawLevels();
  } else if (view.phase === "picker") {
    const list = el("div", "voice-island-choices");
    list.setAttribute("role", "list");
    (view.choices ?? []).forEach((choice, index) => {
      const row = button("", "voice-island-choice", () => act("choose", index));
      row.setAttribute("role", "listitem");
      const text = el("span", "voice-island-choice-text");
      text.append(el("span", "voice-island-choice-name", choice.name));
      if (choice.machine) text.append(el("span", "voice-island-choice-machine", choice.machine));
      row.append(text, glyph(chevronIcon, "voice-island-chevron"));
      list.append(row);
    });
    const top = header("Which agent?", null);
    island.replaceChildren(top.row, el("p", "voice-island-title", `Which agent is \u201C${view.heard ?? ""}\u201D?`), list);
    (list.querySelector("button") ?? top.close).focus();
  } else if (view.phase === "notice") {
    const message = el("p", "voice-island-notice", view.message ?? "");
    message.setAttribute("role", "status");
    island.replaceChildren(message);
    island.tabIndex = -1; island.focus();
  } else island.replaceChildren();
}

function tick() {
  if (!timer || !view.startedAt) return;
  const seconds = Math.max(0, Math.floor(((view.stoppedAt || Date.now()) - view.startedAt) / 1000));
  timer.textContent = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

function drawWords() {
  if (!words) return;
  words.classList.toggle("voice-island-placeholder", !transcript.trim());
  words.textContent = transcript.trim() ? transcript : "Listening for a command\u2026";
  // The newest words stay in view: the field shows its last lines.
  words.scrollTop = words.scrollHeight;
}

/** The level meter: the composer's bars (dictation.ts), newest on the right, flat once stopped. */
function drawLevels() {
  if (!canvas) return;
  const width = canvas.clientWidth, height = canvas.clientHeight, scale = window.devicePixelRatio || 1;
  if (canvas.width !== Math.round(width * scale) || canvas.height !== Math.round(height * scale)) {
    canvas.width = Math.round(width * scale); canvas.height = Math.round(height * scale);
  }
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.setTransform(scale, 0, 0, scale, 0, 0); ctx.clearRect(0, 0, width, height);
  const styles = getComputedStyle(island), count = Math.floor(width / 5);
  const live = view.phase === "listening";
  for (let i = 0; i < count; i++) {
    const level = live ? levels[levels.length - 1 - i] ?? 0 : 0;
    const bar = Math.max(2, level * height);
    ctx.globalAlpha = i < 2 ? 1 : Math.max(.3, 1 - i / count);
    ctx.fillStyle = styles.getPropertyValue(i < 2 ? "--color-text" : "--color-text-dim");
    ctx.beginPath(); ctx.roundRect(width - (i + 1) * 5 + 2, (height - bar) / 2, 3, bar, 1.5); ctx.fill();
  }
}

function show(next: VoiceIslandView) {
  if (next.token !== view.token) { transcript = ""; levels.length = 0; }
  view = next;
  render();
}

events.voiceIslandChanged.on(show);
events.dictationChanged.on(event => {
  if (!view.token || event.token !== view.token || view.phase !== "listening") return;
  if (event.text?.trim()) { transcript = event.text; drawWords(); }
  if (event.level !== undefined) {
    levels.push(Math.max(0, Math.min(1, event.level)));
    if (levels.length > 256) levels.shift();
    drawLevels();
  }
});
document.addEventListener("keydown", event => {
  if (event.key === "Escape") { event.preventDefault(); act("cancel"); }
  else if (event.key === "Enter" && view.phase === "listening") { event.preventDefault(); act("done"); }
});
void VoiceKey.islandView().then(current => { if (!view.phase) show(current); }).catch(() => undefined);

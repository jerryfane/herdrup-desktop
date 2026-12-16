// Settings' voice key row (app/voice_key.go): the shortcut that starts voice listening in any app.
// Its button records new keys (Esc stops recording and keeps the old ones); Clear turns it off.
import { VoiceKey, type VoiceShortcutSettings } from "./mygo";
import { errorText } from "./errors";
import { displayShortcut, recordShortcut } from "./voiceShortcut";

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = ""): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag); node.className = cls; node.textContent = text; return node;
}

const mac = navigator.platform.startsWith("Mac");

export class VoiceKeySetting {
  readonly root = el("div", "settings-row settings-voice-key");
  private settings: VoiceShortcutSettings | null = null;
  private recording = false;
  private saving = false;
  /** Why the last change failed; the saved shortcut's own error shows otherwise. */
  private failure = "";
  private record = el("button", "button-secondary button-compact settings-voice-key-record");
  private clear = el("button", "button-plain button-compact", "Clear");
  private error = el("p", "settings-row-subtitle settings-voice-key-error");
  /** Keys reach the recorder from the whole window while it records: WebKit on macOS does not
   *  focus a button it clicks, so a listener on the button alone never heard them (owner,
   *  2026-12-16: "doesn't update any key"). */
  private onKey = (event: KeyboardEvent) => this.recorded(event);

  constructor(icon: HTMLElement) {
    const lines = el("span", "settings-row-lines");
    lines.append(el("span", "settings-row-label", "Voice key"),
      el("span", "settings-row-subtitle", "Press it in any app to give a voice command, and again when you're done."), this.error);
    this.error.setAttribute("role", "alert");
    this.record.type = "button"; this.clear.type = "button";
    this.record.onclick = () => { if (!this.recording) void this.startRecording(); };
    this.record.onblur = () => { if (this.recording) void this.stopRecording(); };
    this.clear.onclick = () => { void this.save(""); };
    const actions = el("span", "settings-voice-key-actions");
    actions.append(this.record, this.clear);
    this.root.append(icon, lines, actions);
    this.render();
  }

  async refresh() {
    try { this.settings = await VoiceKey.shortcutSettings(); }
    catch (error) { this.failure = errorText(error); }
    this.render();
  }

  private render() {
    const shortcut = this.settings?.shortcut ?? "";
    this.record.textContent = this.recording ? "Press keys\u2026" : this.settings ? displayShortcut(shortcut, mac) : "\u2026";
    this.record.setAttribute("aria-label", this.recording ? "Recording the voice key: press the new keys, or Esc to stop" : `Voice key: ${displayShortcut(shortcut, mac)}. Change`);
    this.record.setAttribute("aria-pressed", String(this.recording));
    this.record.disabled = !this.settings || this.saving;
    this.clear.hidden = !shortcut || this.recording;
    this.clear.disabled = this.saving;
    const error = this.failure || this.settings?.error || "";
    this.error.textContent = error;
    this.error.hidden = !error;
  }

  private listen(on: boolean) {
    if (on) window.addEventListener("keydown", this.onKey, true);
    else window.removeEventListener("keydown", this.onKey, true);
  }

  private async startRecording() {
    this.recording = true; this.failure = ""; this.render();
    this.listen(true);
    // Focused, so that clicking elsewhere or leaving the window (blur) stops recording.
    this.record.focus();
    // The current keys record instead of starting to listen.
    try { this.settings = await VoiceKey.recordShortcut(true); }
    catch (error) { this.failure = errorText(error); }
    this.render();
  }

  private async stopRecording() {
    this.recording = false; this.listen(false); this.render();
    try { this.settings = await VoiceKey.recordShortcut(false); }
    catch (error) { this.failure = errorText(error); }
    this.render();
  }

  private recorded(event: KeyboardEvent) {
    if (!this.recording) return;
    event.preventDefault(); event.stopPropagation();
    const result = recordShortcut(event, mac);
    switch (result.kind) {
      case "wait": return;
      case "cancel": void this.stopRecording(); return;
      case "needsModifier":
        this.failure = `Add a modifier such as ${mac ? "\u2318, \u2325 or \u2303" : "Ctrl, Alt or Super"}, so the key still types in other apps.`;
        this.render();
        return;
      case "shortcut":
        this.recording = false; this.listen(false);
        void this.save(result.accelerator);
    }
  }

  private async save(accelerator: string) {
    this.saving = true; this.failure = ""; this.render();
    try { this.settings = await VoiceKey.setShortcut(accelerator); }
    catch (error) { this.failure = errorText(error); }
    // Ends a recording either way: refused keys bring the previous shortcut back.
    try { this.settings = await VoiceKey.recordShortcut(false); }
    catch (error) { this.failure ||= errorText(error); }
    this.saving = false; this.render();
    this.record.focus();
  }
}

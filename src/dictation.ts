import { Dictation, events } from "./mygo";
import { composerGlyph } from "./composer";
import "./dictation.css";
import { errorText } from "./errors";
import { motionMode } from "./motion";
import { webGuest } from "./platform";

/** Smooths incoming 10fps dictation bar levels at 60fps via exponential decay; snaps directly
 *  under reduced motion or `.holds-still`. */
export function lerpWaveformLevel(current: number, target: number, dtMs: number, smooth: boolean): number {
  if (!smooth || dtMs <= 0) return target;
  const alpha = 1 - Math.exp(-(dtMs / 1000) * 14);
  const next = current + (target - current) * alpha;
  return Math.abs(target - next) < 0.002 ? target : next;
}

// Serialize ownership changes across composers. A new capture cannot start until
// the previous helper has exited and released its microphone.
let transition: Promise<void> = Promise.resolve();
let owner: ComposerDictation | null = null;
/** Stops the voice key's capture (voiceKey.ts) when a composer takes the microphone. */
let external: (() => void) | null = null;
/** Every composer dictation alive, to find the focused one. */
const live = new Set<ComposerDictation>();
export function enqueue(action: () => Promise<void>) {
  transition = transition.then(action, action);
}

/** Takes the microphone from any composer for the voice key's capture; stop ends the capture
 *  when a composer takes it back. The returned function gives up the claim. */
export function claimDictation(stop: () => void): () => void {
  owner?.stop(); external = stop;
  return () => { if (external === stop) external = null; };
}

/** A composer is dictating (its microphone, or the voice key's). */
export function composerDictating(): boolean { return owner !== null; }

/** The composer whose field has the keyboard in this focused window and can dictate, or null. */
export function focusedComposer(): ComposerDictation | null {
  if (!document.hasFocus()) return null;
  for (const composer of live) if (composer.focused) return composer;
  return null;
}

/** What a voice key dictation into a composer heard: the field before it, the words, and whether
 *  they are the helper's final transcript (DictationResult.final). */
export interface ComposerHeard { base: string; transcript: string; final: boolean }

export class ComposerDictation {
  readonly button = document.createElement("button");
  readonly strip = document.createElement("div");
  private canvas = document.createElement("canvas");
  private timer = document.createElement("span");
  private token: string | null = null;
  private base = "";
  private recording = false;
  private started = 0;
  private clock: number | undefined;
  private raf: number | undefined;
  private lastFrame = 0;
  private levels = new Float32Array(256);
  private displayLevels = new Float32Array(256);
  private cursor = 0;
  private count = 0;
  private disposed = false;
  /** The last words heard, for the voice key's decision. */
  private heard = "";
  /** Set while the voice key dictates here: called with what was heard on Done, null otherwise. */
  private command: ((heard: ComposerHeard | null) => void) | null = null;
  /** Done was pressed: the field stays busy until the helper's final transcript. */
  private finishing = false;
  private off: () => void;
  private hidden = () => { if (document.hidden) this.stop(); };
  /** send sends the composer's prompt, for "press enter" at the end of a voice key dictation. */
  constructor(private readonly input: HTMLTextAreaElement, private readonly changed: () => void, private readonly onStart: () => void, readonly send?: () => void) {
    live.add(this);
    this.button.type = "button";
    this.button.className = "composer-action composer-microphone";
    this.button.onclick = () => { if (this.busy) this.stop(); else this.start(); };
    // Dictation is the app's bundled recognizer: the browser guest has none.
    this.button.hidden = webGuest;
    this.strip.className = "composer-recording";
    this.strip.setAttribute("aria-label", "Recording");
    this.strip.setAttribute("role", "status");
    const dot = document.createElement("span"); dot.className = "composer-recording-dot";
    this.strip.append(dot, this.canvas, this.timer);
    this.off = events.dictationChanged.on(event => {
      if (this.disposed || !this.token || event.token !== this.token) return;
      if (event.error) { this.stop(); this.showError(event.error); return; }
      // A finishing helper stops once it has sent its final; finishCommand ends the dictation then.
      if (event.state === "stopped") { if (!this.finishing) this.stop(); return; }
      if (event.state === "recording" && !this.recording) {
        this.recording = true; this.started = Date.now();
        this.clock = window.setInterval(() => this.draw(0), 100);
        this.startLoop();
        this.render();
      }
      if (event.text?.trim()) {
        this.heard = event.text;
        this.input.value = this.base ? this.base + " " + event.text : event.text;
        this.input.dispatchEvent(new Event("input")); this.render();
      }
      if (event.level !== undefined) {
        this.levels[this.cursor] = Math.max(0, Math.min(1, event.level));
        this.displayLevels[this.cursor] = motionMode() === "full" ? 0 : this.levels[this.cursor]!;
        this.cursor = (this.cursor + 1) % this.levels.length;
        this.count = Math.min(this.count + 1, this.levels.length);
        this.draw(0);
      }
    });
    document.addEventListener("visibilitychange", this.hidden);
    this.render(false);
  }
  get busy() { return this.token !== null; }
  /** The field has the keyboard and its microphone can start. */
  get focused() {
    return !this.disposed && !this.button.hidden && !this.button.disabled && this.input.isConnected && document.activeElement === this.input;
  }
  /** Starts a voice key dictation here: done gets what was heard when finishCommand ends it,
   *  or null when anything else stops it. */
  startForCommand(done: (heard: ComposerHeard | null) => void) {
    this.start();
    if (this.busy) this.command = done;
  }
  /** Ends the voice key dictation as Done: waits for the helper's final transcript (its tail
   *  after the last partial), then hands what was heard to its callback. Stopped meanwhile by
   *  anything else, the callback gets null as from stop. */
  finishCommand() {
    const token = this.token;
    if (!token || !this.command || this.finishing) return;
    this.finishing = true;
    enqueue(async () => {
      const result = await Dictation.finish(token).catch(() => null);
      if (this.token !== token) return;
      const done = this.command;
      const heard = { base: this.base, transcript: result?.final ? result.text : result?.text || this.heard, final: result?.final ?? false };
      this.command = null;
      this.stop();
      done?.(heard);
    });
  }
  /** Writes the field as the voice key decided, as typing would. */
  write(value: string) {
    this.input.value = value;
    this.input.dispatchEvent(new Event("input"));
  }
  start() {
    if (this.disposed || this.busy || this.button.disabled) return;
    owner?.stop(); owner = this;
    external?.(); external = null;
    const token = crypto.randomUUID(); this.token = token;
    this.base = this.input.value; this.heard = ""; this.count = 0; this.cursor = 0;
    this.levels.fill(0); this.displayLevels.fill(0);
    this.onStart(); this.render();
    enqueue(async () => {
      if (this.token !== token || this.disposed) return;
      try { await Dictation.start(token, navigator.language || "en"); }
      catch (error) {
        if (this.token === token && !this.disposed) { this.stop(); this.showError(errorText(error)); }
      }
    });
  }
  stop() {
    const token = this.token;
    if (!token) return;
    this.token = null; this.recording = false; this.finishing = false;
    if (owner === this) owner = null;
    clearInterval(this.clock); this.clock = undefined;
    if (this.raf !== undefined) { cancelAnimationFrame(this.raf); this.raf = undefined; }
    this.lastFrame = 0;
    this.render();
    enqueue(async () => {
      try { await Dictation.stop(token); }
      catch (error) { if (!this.disposed) this.showError(errorText(error)); }
    });
    const command = this.command;
    this.command = null;
    command?.(null);
  }
  private render(notify = true) {
    this.button.setAttribute("aria-label", this.busy ? "Stop dictation" : "Dictate");
    this.button.setAttribute("aria-pressed", String(this.busy));
    if (this.recording) {
      const stop = document.createElement("span"); stop.className = "composer-recording-stop";
      this.button.replaceChildren(stop);
    } else if (this.busy) {
      const spinner = document.createElement("span"); spinner.className = "composer-mic-spinner";
      this.button.replaceChildren(spinner);
    } else this.button.replaceChildren(composerGlyph("mic", 20));
    // The field takes no typing while dictation writes it (busy): its composer renders that, with
    // its own reasons, from `changed`.
    this.input.hidden = this.recording && !this.input.value;
    this.strip.hidden = !this.recording;
    if (notify) this.changed();
  }
  private startLoop() {
    if (this.raf !== undefined || typeof requestAnimationFrame !== "function") return;
    this.lastFrame = performance.now();
    const tick = (now: number) => {
      this.raf = undefined;
      if (!this.recording || this.disposed) return;
      const dt = Math.min(100, Math.max(0, now - this.lastFrame));
      this.lastFrame = now;
      this.draw(dt);
      if (motionMode() === "full") this.raf = requestAnimationFrame(tick);
    };
    if (motionMode() === "full") this.raf = requestAnimationFrame(tick);
  }
  private draw(dtMs = 16) {
    if (!this.recording || !this.canvas.isConnected) return;
    const width = this.canvas.clientWidth, height = 22, scale = window.devicePixelRatio || 1;
    if (this.canvas.width !== Math.round(width * scale) || this.canvas.height !== Math.round(height * scale)) {
      this.canvas.width = Math.round(width * scale); this.canvas.height = Math.round(height * scale);
    }
    const ctx = this.canvas.getContext("2d");
    const smooth = motionMode() === "full";
    if (ctx) {
      ctx.setTransform(scale, 0, 0, scale, 0, 0); ctx.clearRect(0, 0, width, height);
      const styles = getComputedStyle(this.strip), count = Math.floor(width / 5);
      for (let i = 0; i < Math.min(count, this.count); i++) {
        const idx = (this.cursor - 1 - i + this.levels.length) % this.levels.length;
        const target = this.levels[idx]!;
        const value = lerpWaveformLevel(this.displayLevels[idx]!, target, dtMs, smooth);
        this.displayLevels[idx] = value;
        const bar = Math.max(2, value * height);
        ctx.globalAlpha = i < 2 ? 1 : Math.max(.3, 1 - i / count);
        ctx.fillStyle = styles.getPropertyValue(i < 2 ? "--color-text" : "--color-text-dim");
        ctx.beginPath(); ctx.roundRect(width - (i + 1) * 5 + 2, (height - bar) / 2, 3, bar, 1.5); ctx.fill();
      }
    }
    const seconds = Math.floor((Date.now() - this.started) / 1000);
    this.timer.textContent = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
  }
  private showError(message: string) {
    const dialog = document.createElement("dialog"); dialog.className = "dictation-error";
    const title = document.createElement("h2"); title.textContent = "Dictation";
    const text = document.createElement("p"); text.textContent = message;
    const ok = document.createElement("button"); ok.textContent = "OK"; ok.onclick = () => dialog.close();
    dialog.append(title, text, ok); dialog.addEventListener("close", () => dialog.remove(), { once: true });
    document.body.append(dialog); dialog.showModal();
  }
  dispose() {
    this.stop(); this.disposed = true; this.off(); live.delete(this);
    document.removeEventListener("visibilitychange", this.hidden);
  }
}

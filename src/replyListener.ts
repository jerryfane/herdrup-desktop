// Plays agent replies aloud on demand (never autoplays), ported from iOS App/ReplyListener.swift.
//
// With an OpenRouter API key in the OS keychain: Go rewrites the reply into a spoken script
// (google/gemini-3.1-flash-lite) and synthesizes MP3 audio (hexgrad/kokoro-82m), normalizing
// glued Kokoro Xing/Info headers. The MP3 bytes stay in memory only (LRU 8, Blob URL revoked
// on stop) and play via HTMLAudioElement with live playbackRate control.
// Without a key on desktop: plays nothing and shows a short setup notice with "Open Voice settings"
// and "Use device voice" (which reads cleaned plain text via window.speechSynthesis for free).
// In the browser/web-guest build (no OpenRouter settings), Listen keeps using the browser's voice directly.

import { Voice, events, type ListenAudio, type ListenRequest, type VoiceSettings } from "./mygo";
import { browserListenSupported } from "./browserSpeech";
import { errorText } from "./errors";
import { webGuest } from "./platform";
import { spokenPlainTextFromMarkdown } from "./replyPlainText";

export interface ListenVoiceOption {
  id: string;
  label: string;
}

export const DEFAULT_LISTEN_VOICE = "af_heart";

/** Curated Kokoro voices (exact parity with iOS ReplySpeechVoice.all). */
export const LISTEN_VOICES: readonly ListenVoiceOption[] = [
  { id: "af_heart", label: "Heart (US, female)" },
  { id: "af_bella", label: "Bella (US, female)" },
  { id: "af_nicole", label: "Nicole (US, female)" },
  { id: "af_sarah", label: "Sarah (US, female)" },
  { id: "af_nova", label: "Nova (US, female)" },
  { id: "af_sky", label: "Sky (US, female)" },
  { id: "am_michael", label: "Michael (US, male)" },
  { id: "am_adam", label: "Adam (US, male)" },
  { id: "am_onyx", label: "Onyx (US, male)" },
  { id: "am_echo", label: "Echo (US, male)" },
  { id: "am_eric", label: "Eric (US, male)" },
  { id: "am_liam", label: "Liam (US, male)" },
  { id: "bf_emma", label: "Emma (UK, female)" },
  { id: "bf_isabella", label: "Isabella (UK, female)" },
  { id: "bf_alice", label: "Alice (UK, female)" },
  { id: "bf_lily", label: "Lily (UK, female)" },
  { id: "bm_daniel", label: "Daniel (UK, male)" },
];

export const DEFAULT_LISTEN_SPEED = 1.0;
export const LISTEN_SPEEDS = [1.0, 1.25, 1.5] as const;

export function resolveListenVoice(raw: string | null | undefined): string {
  const trimmed = (raw ?? "").trim();
  return LISTEN_VOICES.some(v => v.id === trimmed) ? trimmed : DEFAULT_LISTEN_VOICE;
}

export function resolveListenSpeed(raw: number | null | undefined): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return DEFAULT_LISTEN_SPEED;
  const match = LISTEN_SPEEDS.find(c => Math.abs(c - raw) < 0.01);
  return match ?? DEFAULT_LISTEN_SPEED;
}

export function nextListenSpeed(current: number): number {
  const normalized = resolveListenSpeed(current);
  const idx = LISTEN_SPEEDS.findIndex(c => Math.abs(c - normalized) < 0.01);
  return LISTEN_SPEEDS[(idx + 1) % LISTEN_SPEEDS.length] ?? DEFAULT_LISTEN_SPEED;
}

export function formatListenSpeed(rate: number): string {
  const normalized = resolveListenSpeed(rate);
  if (Math.abs(normalized - 1.0) < 0.01) return "1\u00d7";
  if (Math.abs(normalized - 1.25) < 0.01) return "1.25\u00d7";
  if (Math.abs(normalized - 1.5) < 0.01) return "1.5\u00d7";
  return `${normalized}\u00d7`;
}

export function formatListenTime(seconds: number): string {
  const total = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

/** Deterministic bar heights per reply id (exact FNV-1a + LCG port of iOS ListenProgressBars). */
export function listenProgressBarLevels(seed: string, count: number): number[] {
  const n = Math.max(1, count);
  const bytes = new TextEncoder().encode(seed);
  const mask = 0xffff_ffff_ffff_ffffn;
  let state = 0xcbf2_9ce4_8422_2325n;
  for (const byte of bytes) {
    state = ((state ^ BigInt(byte)) * 0x100_0000_01b3n) & mask;
  }
  const levels: number[] = [];
  for (let i = 0; i < n; i++) {
    state = (state * 6364136223846793005n + 1442695040888963407n) & mask;
    const bucket = Number((state >> 33n) % 1000n);
    levels.push(0.3 + 0.7 * (bucket / 1000));
  }
  return levels;
}

export type ListenPhase = "idle" | "preparing" | "playing" | "paused" | "failed";

export const OPENROUTER_SETUP_NOTICE = "To listen to replies, set up OpenRouter in Settings \u203a Voice.";

export interface ReplyListenerSnapshot {
  phase: ListenPhase;
  active: boolean;
  error: string;
  needsOpenRouterSetup: boolean;
  activeMessageId: string | null;
  progress: number;
  elapsedSeconds: number;
  durationSeconds: number;
  usingDeviceVoice: boolean;
  enabled: boolean;
  voice: string;
  speed: number;
}

export interface ListenBackend {
  prepareListen(req: ListenRequest): Promise<ListenAudio>;
  cancelListen(token: string): Promise<void>;
  setListenSpeed(speed: number): Promise<VoiceSettings>;
}

/** Minimal audio playback handle (implemented by HTMLAudioElement in the browser, or a fake in tests). */
export interface ListenAudioElement {
  playbackRate: number;
  readonly currentTime: number;
  readonly duration: number;
  load(bytes: Uint8Array, mimeType: string): void;
  play(): Promise<void> | void;
  pause(): void;
  dispose(): void;
  onTimeUpdate: (() => void) | null;
  onEnded: (() => void) | null;
  onError: (() => void) | null;
}

export type ListenAudioFactory = () => ListenAudioElement;

export interface ListenSpeechBackend {
  speak(text: string, rate: number, callbacks: {
    onProgress: (spokenChars: number) => void;
    onEnd: () => void;
    onError: (message: string) => void;
  }): void;
  pause(): void;
  resume(): void;
  cancel(): void;
}

interface CacheEntry {
  bytes: Uint8Array;
  mimeType: string;
  durationSeconds: number;
}

const CACHE_CAPACITY = 8;

function decodeBase64(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/**
 * Minimal 46-byte PCM WAV (8 kHz mono 16-bit, 1 silent sample) used to unlock
 * HTMLAudioElement playback synchronously inside the user's click gesture so
 * macOS WKWebView, Windows WebView2 and Linux WebKitGTK allow the later play()
 * after async synthesis finishes.
 */
const SILENT_WAV_BYTES = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x26, 0x00, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45,
  0x66, 0x6d, 0x74, 0x20, 0x10, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00,
  0x40, 0x1f, 0x00, 0x00, 0x80, 0x3e, 0x00, 0x00, 0x02, 0x00, 0x10, 0x00,
  0x64, 0x61, 0x74, 0x61, 0x02, 0x00, 0x00, 0x00, 0x00, 0x00,
]);

function audioPlayErrorName(err: unknown): string {
  if (err && typeof err === "object" && "name" in err && typeof (err as { name: unknown }).name === "string") {
    return (err as { name: string }).name.trim();
  }
  return "";
}

function formatAudioPlayError(action: "start" | "resume", err: unknown): string {
  const name = audioPlayErrorName(err);
  if (name) console.warn(`[listen] audio.play() rejected during ${action}: ${name}`);
  else if (err) console.warn(`[listen] audio.play() rejected during ${action}:`, err);
  const reason =
    name === "NotAllowedError" ? "blocked by the system" :
    name === "NotSupportedError" ? "format not supported" :
    name === "AbortError" ? "playback interrupted" :
    name === "NotReadableError" ? "audio unreadable" :
    name && name !== "Error" ? name :
    "";
  const base = action === "resume" ? "Couldn't resume audio playback" : "Couldn't start audio playback";
  return reason ? `${base} (${reason}).` : `${base}.`;
}

function defaultAudioFactory(): ListenAudioElement {
  const audio = new Audio();
  audio.preload = "auto";
  let currentUrl: string | null = null;

  const revokeUrl = () => {
    if (!currentUrl) return;
    URL.revokeObjectURL(currentUrl);
    currentUrl = null;
  };

  const handle: ListenAudioElement = {
    get playbackRate() { return audio.playbackRate; },
    set playbackRate(v: number) { audio.playbackRate = v; },
    get currentTime() { return audio.currentTime; },
    get duration() { return audio.duration; },
    load(bytes: Uint8Array, mimeType: string) {
      revokeUrl();
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      const blob = new Blob([copy], { type: mimeType || "audio/mpeg" });
      currentUrl = URL.createObjectURL(blob);
      audio.src = currentUrl;
    },
    play: () => audio.play(),
    pause: () => audio.pause(),
    dispose: () => {
      audio.onloadedmetadata = null;
      audio.ontimeupdate = null;
      audio.onended = null;
      audio.onerror = null;
      try { audio.pause(); } catch {}
      audio.removeAttribute("src");
      try { audio.load(); } catch {}
      revokeUrl();
    },
    onTimeUpdate: null,
    onEnded: null,
    onError: null,
  };
  audio.onloadedmetadata = () => handle.onTimeUpdate?.();
  audio.ontimeupdate = () => handle.onTimeUpdate?.();
  audio.onended = () => handle.onEnded?.();
  audio.onerror = () => handle.onError?.();
  return handle;
}

function defaultSpeechBackend(): ListenSpeechBackend | null {
  if (typeof window === "undefined" || !("speechSynthesis" in window) || typeof SpeechSynthesisUtterance === "undefined") {
    return null;
  }
  const synth = window.speechSynthesis;
  let active: SpeechSynthesisUtterance | null = null;
  return {
    speak(text, rate, callbacks) {
      synth.cancel();
      const utterance = new SpeechSynthesisUtterance(text);
      utterance.rate = rate;
      active = utterance;
      utterance.onboundary = event => {
        if (active !== utterance) return;
        const spoken = (event.charIndex ?? 0) + (event.charLength ?? 0);
        callbacks.onProgress(spoken);
      };
      utterance.onend = () => {
        if (active !== utterance) return;
        active = null;
        callbacks.onEnd();
      };
      utterance.onerror = event => {
        if (active !== utterance) return;
        active = null;
        if (event.error === "canceled" || event.error === "interrupted") return;
        callbacks.onError("Device voice playback failed.");
      };
      synth.speak(utterance);
    },
    pause() { try { synth.pause(); } catch {} },
    resume() { try { synth.resume(); } catch {} },
    cancel() {
      active = null;
      try { synth.cancel(); } catch {}
    },
  };
}

export class ReplyListener {
  private phase: ListenPhase = "idle";
  private error = "";
  private needsOpenRouterSetup = false;
  private keySaved: boolean | null = null;
  private activeMessageId: string | null = null;
  private progress = 0;
  private elapsedSeconds = 0;
  private durationSeconds = 0;
  private scannedDuration = 0;
  private usingDeviceVoice = false;
  private enabled = false;
  private voice = DEFAULT_LISTEN_VOICE;
  private speed = DEFAULT_LISTEN_SPEED;

  private cache = new Map<string, CacheEntry>();
  private currentRequest: { id: string; text: string } | null = null;
  private activeToken: string | null = null;
  private generation = 0;
  private audio: ListenAudioElement | null = null;
  private priming = false;
  private speechLength = 0;
  private listeners = new Set<(snap: ReplyListenerSnapshot) => void>();

  private speechBackend: ListenSpeechBackend | null | undefined;
  private readonly deviceVoiceOnly: boolean;

  constructor(
    private readonly backend: ListenBackend,
    private readonly audioFactory: ListenAudioFactory = defaultAudioFactory,
    speech?: ListenSpeechBackend | null,
    options?: { deviceVoiceOnly?: boolean },
  ) {
    this.speechBackend = speech;
    this.deviceVoiceOnly = options?.deviceVoiceOnly ?? false;
  }

  private resolveSpeech(): ListenSpeechBackend | null {
    if (this.speechBackend !== undefined) return this.speechBackend;
    this.speechBackend = defaultSpeechBackend();
    return this.speechBackend;
  }

  snapshot(): ReplyListenerSnapshot {
    return {
      phase: this.phase,
      active: this.phase !== "idle",
      error: this.error,
      needsOpenRouterSetup: this.needsOpenRouterSetup,
      activeMessageId: this.activeMessageId,
      progress: this.progress,
      elapsedSeconds: this.elapsedSeconds,
      durationSeconds: this.durationSeconds,
      usingDeviceVoice: this.usingDeviceVoice,
      enabled: this.enabled,
      voice: this.voice,
      speed: this.speed,
    };
  }

  subscribe(fn: (snap: ReplyListenerSnapshot) => void): () => void {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }

  private emit() {
    const snap = this.snapshot();
    for (const fn of this.listeners) fn(snap);
  }

  applySettings(settings: Pick<VoiceSettings, "listenEnabled" | "listenVoice" | "listenSpeed"> & Partial<Pick<VoiceSettings, "keySaved">>) {
    const prevEnabled = this.enabled;
    const prevVoice = this.voice;
    const prevSpeed = this.speed;
    this.enabled = !!settings.listenEnabled;
    this.voice = resolveListenVoice(settings.listenVoice);
    this.speed = resolveListenSpeed(settings.listenSpeed);
    if (typeof settings.keySaved === "boolean") {
      this.keySaved = settings.keySaved;
    }
    if (this.audio) this.audio.playbackRate = this.speed;
    if ((!this.enabled && this.phase !== "idle") || (this.keySaved === true && this.phase === "failed" && this.needsOpenRouterSetup)) {
      this.stop();
      return;
    }
    if (prevEnabled !== this.enabled || prevVoice !== this.voice || prevSpeed !== this.speed) {
      this.emit();
    }
  }

  /** Starts listening to a reply on explicit user action (never autoplays). */
  listen(id: string, text: string) {
    const trimmed = text.trim();
    if (!trimmed) return;

    this.cancelPrepare();
    this.stopPlaybackOnly();

    const attempt = ++this.generation;
    this.currentRequest = { id, text: trimmed };
    this.activeMessageId = id;
    this.error = "";
    this.needsOpenRouterSetup = false;
    this.progress = 0;
    this.elapsedSeconds = 0;
    this.durationSeconds = 0;
    this.scannedDuration = 0;
    this.usingDeviceVoice = false;

    if (this.deviceVoiceOnly) {
      // Browser build has no Go/OpenRouter synthesis backend: start speechSynthesis
      // synchronously inside the user's click gesture so Safari/Chrome allow playback.
      this.startDeviceVoice(trimmed, attempt);
      return;
    }

    if (this.keySaved === false) {
      this.failMissingKey(attempt);
      return;
    }

    const voice = this.voice;
    const cacheKey = `${id}\0${trimmed}\0${voice}`;
    const cached = this.cacheGet(cacheKey);
    if (cached) {
      this.playBytes(cached.bytes, cached.mimeType, cached.durationSeconds, attempt);
      return;
    }

    // Prime one HTMLAudioElement synchronously inside the click gesture so macOS
    // WKWebView / WebView2 / WebKitGTK allow play() after async synthesis returns.
    this.primeAudio();

    const token = `listen-${attempt}-${Date.now()}`;
    this.activeToken = token;
    this.phase = "preparing";
    this.emit();

    void this.backend.prepareListen({ token, text: trimmed, voice }).then(
      res => {
        if (this.generation !== attempt) return;
        this.activeToken = null;
        if (res.deviceVoice) {
          this.stopPlaybackOnly();
          this.failMissingKey(attempt);
          return;
        }
        let bytes: Uint8Array;
        try {
          bytes = decodeBase64(res.audioBase64);
        } catch {
          this.stopPlaybackOnly();
          this.fail("Couldn't decode audio. Try again or use device voice.", attempt);
          return;
        }
        const entry: CacheEntry = {
          bytes,
          mimeType: res.mimeType || "audio/mpeg",
          durationSeconds: Number.isFinite(res.durationSeconds) && res.durationSeconds > 0 ? res.durationSeconds : 0,
        };
        this.cacheSet(cacheKey, entry);
        this.playBytes(entry.bytes, entry.mimeType, entry.durationSeconds, attempt);
      },
      err => {
        if (this.generation !== attempt) return;
        this.activeToken = null;
        this.stopPlaybackOnly();
        const msg = errorText(err) || "Couldn't prepare audio. Try again or use device voice.";
        if (msg === "Audio cancelled.") return;
        this.fail(msg, attempt);
      },
    );
  }

  pause() {
    if (this.phase !== "playing") return;
    if (this.audio) {
      this.audio.pause();
      this.syncAudioProgress();
    } else if (this.usingDeviceVoice) {
      this.resolveSpeech()?.pause();
    }
    this.phase = "paused";
    this.emit();
  }

  resume() {
    if (this.phase !== "paused") return;
    if (this.audio) {
      const audio = this.audio;
      audio.playbackRate = this.speed;
      const attempt = this.generation;
      const result = audio.play();
      if (result && typeof (result as Promise<void>).catch === "function") {
        void (result as Promise<void>).catch(err => {
          if (this.generation !== attempt || this.audio !== audio) return;
          this.stopPlaybackOnly();
          this.fail(formatAudioPlayError("resume", err), attempt);
        });
      }
      this.phase = "playing";
      this.emit();
    } else if (this.usingDeviceVoice) {
      const speech = this.resolveSpeech();
      if (speech) {
        speech.resume();
        this.phase = "playing";
        this.emit();
      }
    }
  }

  togglePlayPause() {
    if (this.phase === "playing") this.pause();
    else if (this.phase === "paused") this.resume();
  }

  cycleSpeed() {
    const next = nextListenSpeed(this.speed);
    this.speed = next;
    if (this.audio) this.audio.playbackRate = next;
    this.emit();
    void this.backend.setListenSpeed(next).catch(() => {});
  }

  stop() {
    this.generation++;
    this.cancelPrepare();
    this.stopPlaybackOnly();
    this.currentRequest = null;
    this.activeMessageId = null;
    this.error = "";
    this.needsOpenRouterSetup = false;
    this.progress = 0;
    this.elapsedSeconds = 0;
    this.durationSeconds = 0;
    this.scannedDuration = 0;
    this.usingDeviceVoice = false;
    this.phase = "idle";
    this.emit();
  }

  stopForDictation() {
    if (this.phase !== "idle") this.stop();
  }

  /** Explicit user Retry after a failure — never called automatically. */
  retry() {
    const req = this.currentRequest;
    if (!req) return;
    this.listen(req.id, req.text);
  }

  useDeviceVoice() {
    const req = this.currentRequest;
    if (!req) return;
    this.cancelPrepare();
    this.stopPlaybackOnly();
    const attempt = ++this.generation;
    this.error = "";
    this.needsOpenRouterSetup = false;
    this.startDeviceVoice(req.text, attempt);
  }

  private primeAudio() {
    let audio: ListenAudioElement;
    try {
      audio = this.audioFactory();
    } catch {
      return;
    }
    this.audio = audio;
    this.priming = true;
    audio.onTimeUpdate = null;
    audio.onEnded = null;
    audio.onError = null;
    try {
      audio.load(SILENT_WAV_BYTES, "audio/wav");
      const started = audio.play();
      if (started && typeof (started as Promise<void>).then === "function") {
        void (started as Promise<void>).then(
          () => {
            if (this.priming && this.audio === audio) audio.pause();
          },
          () => {},
        );
      } else if (this.priming && this.audio === audio) {
        audio.pause();
      }
    } catch {}
  }

  private playBytes(bytes: Uint8Array, mimeType: string, scannedDuration: number, attempt: number) {
    if (this.usingDeviceVoice) {
      this.resolveSpeech()?.cancel();
    }
    this.speechLength = 0;

    // Reuse the gesture-primed element when present so play() stays unlocked
    // after async synthesis; otherwise create one now (e.g. cache hit in click).
    let audio = this.audio;
    this.priming = false;
    try {
      if (!audio) {
        audio = this.audioFactory();
        this.audio = audio;
      }
      audio.onTimeUpdate = null;
      audio.onEnded = null;
      audio.onError = null;
      audio.load(bytes, mimeType);
    } catch (err) {
      this.stopPlaybackOnly();
      this.fail(formatAudioPlayError("start", err), attempt);
      return;
    }
    this.usingDeviceVoice = false;
    this.scannedDuration = scannedDuration > 0 ? scannedDuration : 0;
    this.durationSeconds = this.scannedDuration;
    this.elapsedSeconds = 0;
    this.progress = 0;
    audio.playbackRate = this.speed;

    audio.onTimeUpdate = () => {
      if (this.generation !== attempt || this.audio !== audio) return;
      this.syncAudioProgress();
      this.emit();
    };
    audio.onEnded = () => {
      if (this.generation !== attempt || this.audio !== audio) return;
      this.stop();
    };
    audio.onError = () => {
      if (this.generation !== attempt || this.audio !== audio) return;
      this.stopPlaybackOnly();
      this.fail("Audio playback interrupted. Try again or use device voice.", attempt);
    };

    this.phase = "playing";
    this.emit();

    const started = audio.play();
    if (started && typeof (started as Promise<void>).catch === "function") {
      void (started as Promise<void>).catch(err => {
        if (this.generation !== attempt || this.audio !== audio) return;
        this.stopPlaybackOnly();
        this.fail(formatAudioPlayError("start", err), attempt);
      });
    }
  }

  private syncAudioProgress() {
    const audio = this.audio;
    if (!audio) return;
    const rawDuration = audio.duration;
    // Prefer Go's frame-scanned duration for glued MP3s when available; fall back to
    // HTMLAudioElement.duration for non-MP3 or when it is finite and larger.
    if (this.scannedDuration > 0) {
      this.durationSeconds = Number.isFinite(rawDuration) && rawDuration > this.scannedDuration
        ? rawDuration
        : this.scannedDuration;
    } else if (Number.isFinite(rawDuration) && rawDuration > 0) {
      this.durationSeconds = rawDuration;
    }
    const elapsed = Number.isFinite(audio.currentTime) && audio.currentTime > 0 ? audio.currentTime : 0;
    this.elapsedSeconds = this.durationSeconds > 0 ? Math.min(elapsed, this.durationSeconds) : elapsed;
    this.progress = this.durationSeconds > 0 ? Math.min(1, Math.max(0, this.elapsedSeconds / this.durationSeconds)) : 0;
  }

  private startDeviceVoice(markdown: string, attempt: number) {
    const spoken = spokenPlainTextFromMarkdown(markdown);
    if (!spoken) {
      this.fail("There is nothing to read in this reply.", attempt);
      return;
    }
    const speech = this.resolveSpeech();
    if (!speech) {
      this.fail("Device voice isn't available on this computer.", attempt);
      return;
    }
    this.stopPlaybackOnly();
    this.usingDeviceVoice = true;
    this.speechLength = Math.max(1, spoken.length);
    this.durationSeconds = 0;
    this.elapsedSeconds = 0;
    this.progress = 0;
    this.phase = "playing";
    this.emit();

    speech.speak(spoken, this.speed, {
      onProgress: spokenChars => {
        if (this.generation !== attempt || this.phase !== "playing" || !this.usingDeviceVoice) return;
        this.progress = Math.min(1, Math.max(0, spokenChars / this.speechLength));
        this.emit();
      },
      onEnd: () => {
        if (this.generation !== attempt) return;
        this.stop();
      },
      onError: msg => {
        if (this.generation !== attempt) return;
        this.fail(msg, attempt);
      },
    });
  }

  private fail(message: string, attempt: number) {
    if (this.generation !== attempt) return;
    this.needsOpenRouterSetup = false;
    this.error = message;
    this.phase = "failed";
    this.emit();
  }

  private failMissingKey(attempt: number) {
    if (this.generation !== attempt) return;
    this.needsOpenRouterSetup = true;
    this.error = OPENROUTER_SETUP_NOTICE;
    this.phase = "failed";
    this.emit();
  }

  private cancelPrepare() {
    const token = this.activeToken;
    this.activeToken = null;
    if (token) void this.backend.cancelListen(token).catch(() => {});
  }

  private stopPlaybackOnly() {
    this.priming = false;
    if (this.audio) {
      this.audio.dispose();
      this.audio = null;
    }
    if (this.usingDeviceVoice) {
      this.resolveSpeech()?.cancel();
    }
    this.speechLength = 0;
  }

  private cacheGet(key: string): CacheEntry | undefined {
    const found = this.cache.get(key);
    if (!found) return undefined;
    this.cache.delete(key);
    this.cache.set(key, found);
    return found;
  }

  private cacheSet(key: string, entry: CacheEntry) {
    this.cache.delete(key);
    this.cache.set(key, entry);
    while (this.cache.size > CACHE_CAPACITY) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
  }
}

export const replyListener = new ReplyListener({
  prepareListen: req => Voice.prepareListen(req),
  cancelListen: token => Voice.cancelListen(token),
  setListenSpeed: speed => Voice.setListenSpeed(speed),
}, defaultAudioFactory, undefined, { deviceVoiceOnly: webGuest });

let settingsWired = false;

/** Loads initial Listen settings from Go (or browser speechSynthesis in web builds) and subscribes to voiceSettingsChanged. Safe to call repeatedly. */
export function initReplyListenerSettings() {
  if (settingsWired) return;
  settingsWired = true;
  if (webGuest) {
    replyListener.applySettings({
      listenEnabled: browserListenSupported(),
      listenVoice: DEFAULT_LISTEN_VOICE,
      listenSpeed: DEFAULT_LISTEN_SPEED,
    });
  }
  events.voiceSettingsChanged.on(next => replyListener.applySettings(next));
  void Voice.settings().then(
    settings => replyListener.applySettings(settings),
    () => {},
  );
}

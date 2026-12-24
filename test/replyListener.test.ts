import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, test } from "bun:test";
import { FakeDocument } from "./fakeDom";
import {
  DEFAULT_LISTEN_SPEED,
  DEFAULT_LISTEN_VOICE,
  formatListenSpeed,
  formatListenTime,
  listenProgressBarLevels,
  nextListenSpeed,
  ReplyListener,
  type ListenAudioElement,
  type ListenBackend,
  type ListenSpeechBackend,
} from "../src/replyListener";
import { CODE_BLOCK_PLACEHOLDER, spokenPlainTextFromMarkdown } from "../src/replyPlainText";
import { ChatListenPlayer } from "../src/chatListenPlayer";
import type { ListenAudio, ListenRequest, VoiceSettings } from "../src/mygo";

function makeFakeSettings(overrides: Partial<VoiceSettings> = {}): VoiceSettings {
  return {
    engine: "on_device",
    model: "google/gemini-3.5-flash-lite",
    dictionary: "",
    keySaved: true,
    keyLabel: "",
    keyStore: "keychain",
    listenEnabled: true,
    listenVoice: DEFAULT_LISTEN_VOICE,
    listenSpeed: DEFAULT_LISTEN_SPEED,
    error: "",
    ...overrides,
  };
}

class FakeAudio implements ListenAudioElement {
  playbackRate = 1;
  currentTime = 0;
  duration = 0;
  playing = false;
  disposed = false;
  events: string[] = [];
  nextPlayError: unknown = null;
  onTimeUpdate: (() => void) | null = null;
  onEnded: (() => void) | null = null;
  onError: (() => void) | null = null;

  load(_bytes: Uint8Array, mimeType: string) {
    this.events.push(`load:${mimeType}`);
  }
  play(): Promise<void> | void {
    this.events.push("play");
    if (this.nextPlayError) {
      const err = this.nextPlayError;
      this.nextPlayError = null;
      return Promise.reject(err);
    }
    this.playing = true;
  }
  pause() {
    this.events.push("pause");
    this.playing = false;
  }
  dispose() {
    this.events.push("dispose");
    this.playing = false;
    this.disposed = true;
  }
}

function makeFakeSpeech() {
  const calls: { text: string; rate: number }[] = [];
  let callbacks: { onProgress: (n: number) => void; onEnd: () => void; onError: (m: string) => void } | null = null;
  let paused = false;
  let cancelled = false;
  const backend: ListenSpeechBackend = {
    speak(text, rate, cb) {
      calls.push({ text, rate });
      callbacks = cb;
      paused = false;
      cancelled = false;
    },
    pause() { paused = true; },
    resume() { paused = false; },
    cancel() { cancelled = true; callbacks = null; },
  };
  return {
    backend,
    calls,
    isPaused: () => paused,
    isCancelled: () => cancelled,
    progress: (n: number) => callbacks?.onProgress(n),
    end: () => callbacks?.onEnd(),
  };
}

const SAMPLE_AUDIO_B64 = btoa("fake-mp3-bytes");

describe("ReplyListener state machine", () => {
  test("never autoplays; prepares, plays, pauses, resumes, cycles speed, and stops", async () => {
    const prepareCalls: ListenRequest[] = [];
    const speedSaves: number[] = [];
    let resolvePrepare!: (v: ListenAudio) => void;
    const backend: ListenBackend = {
      prepareListen: req => {
        prepareCalls.push(req);
        return new Promise<ListenAudio>(res => { resolvePrepare = res; });
      },
      cancelListen: async () => {},
      setListenSpeed: async speed => {
        speedSaves.push(speed);
        return makeFakeSettings({ listenSpeed: speed });
      },
    };
    const audios: FakeAudio[] = [];
    const listener = new ReplyListener(backend, () => {
      const a = new FakeAudio();
      a.duration = 2.5; // Simulate wrong first-segment browser duration
      audios.push(a);
      return a;
    }, null);

    expect(listener.snapshot().phase).toBe("idle");
    expect(listener.snapshot().enabled).toBe(false);
    expect(prepareCalls.length).toBe(0);

    listener.applySettings(makeFakeSettings({ listenEnabled: true }));
    listener.listen("msg-1", "Hello from the agent.");
    expect(listener.snapshot().phase).toBe("preparing");
    expect(prepareCalls.length).toBe(1);

    // Go returns normalized MP3 with frame-scanned duration 34.0 s.
    resolvePrepare({
      audioBase64: SAMPLE_AUDIO_B64,
      mimeType: "audio/mpeg",
      durationSeconds: 34.0,
      deviceVoice: false,
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(listener.snapshot().phase).toBe("playing");
    expect(listener.snapshot().durationSeconds).toBe(34.0);
    expect(audios.length).toBe(1);
    expect(audios[0]!.playing).toBe(true);

    // Simulate timeupdate: browser still reports 2.5s, but scanned 34s wins!
    audios[0]!.currentTime = 17.0;
    audios[0]!.onTimeUpdate?.();
    expect(listener.snapshot().durationSeconds).toBe(34.0);
    expect(listener.snapshot().elapsedSeconds).toBe(17.0);
    expect(listener.snapshot().progress).toBeCloseTo(0.5, 5);

    listener.togglePlayPause();
    expect(listener.snapshot().phase).toBe("paused");
    expect(audios[0]!.playing).toBe(false);

    listener.cycleSpeed();
    expect(listener.snapshot().speed).toBe(1.25);
    expect(audios[0]!.playbackRate).toBe(1.25);
    expect(speedSaves).toEqual([1.25]);

    listener.togglePlayPause();
    expect(listener.snapshot().phase).toBe("playing");
    expect(audios[0]!.playing).toBe(true);

    listener.stop();
    expect(listener.snapshot().phase).toBe("idle");
    expect(audios[0]!.disposed).toBe(true);
  });

  test("failed paid call never retries automatically; explicit Retry re-runs", async () => {
    let calls = 0;
    const backend: ListenBackend = {
      prepareListen: async () => {
        calls++;
        if (calls === 1) throw new Error("OpenRouter error (503): busy");
        return { audioBase64: SAMPLE_AUDIO_B64, mimeType: "audio/mpeg", durationSeconds: 10, deviceVoice: false };
      },
      cancelListen: async () => {},
      setListenSpeed: async speed => makeFakeSettings({ listenSpeed: speed }),
    };
    const listener = new ReplyListener(backend, () => new FakeAudio(), null);
    listener.listen("msg-err", "Try this.");
    await Promise.resolve();
    await Promise.resolve();

    expect(calls).toBe(1);
    expect(listener.snapshot().phase).toBe("failed");
    expect(listener.snapshot().error).toContain("503");

    // Explicit Retry triggers second attempt.
    listener.retry();
    await Promise.resolve();
    await Promise.resolve();
    expect(calls).toBe(2);
    expect(listener.snapshot().phase).toBe("playing");
  });

  test("in-memory LRU cache reuses audio across replays and evicts past 8 entries", async () => {
    let calls = 0;
    const backend: ListenBackend = {
      prepareListen: async () => {
        calls++;
        return { audioBase64: SAMPLE_AUDIO_B64, mimeType: "audio/mpeg", durationSeconds: 5, deviceVoice: false };
      },
      cancelListen: async () => {},
      setListenSpeed: async speed => makeFakeSettings({ listenSpeed: speed }),
    };
    const listener = new ReplyListener(backend, () => new FakeAudio(), null);

    // Fill 8 entries
    for (let i = 1; i <= 8; i++) {
      listener.listen(`id-${i}`, `Reply ${i}`);
      await Promise.resolve();
      await Promise.resolve();
    }
    expect(calls).toBe(8);

    // Replay id-8 -> cache hit, no new call
    listener.listen("id-8", "Reply 8");
    expect(calls).toBe(8);
    expect(listener.snapshot().phase).toBe("playing");

    // Add id-9 -> evicts id-1
    listener.listen("id-9", "Reply 9");
    await Promise.resolve();
    await Promise.resolve();
    expect(calls).toBe(9);

    // Replaying evicted id-1 calls backend again
    listener.listen("id-1", "Reply 1");
    await Promise.resolve();
    await Promise.resolve();
    expect(calls).toBe(10);
  });

  test("without an OpenRouter key plays nothing and shows setup notice; dismiss, re-tap, Use device voice, and saving a key all work", async () => {
    const speech = makeFakeSpeech();
    let prepareCalls = 0;
    let hasKey = false;
    const backend: ListenBackend = {
      prepareListen: async () => {
        prepareCalls++;
        return hasKey
          ? { audioBase64: SAMPLE_AUDIO_B64, mimeType: "audio/mpeg", durationSeconds: 15, deviceVoice: false }
          : { audioBase64: "", mimeType: "", durationSeconds: 0, deviceVoice: true };
      },
      cancelListen: async () => {},
      setListenSpeed: async speed => makeFakeSettings({ listenSpeed: speed }),
    };
    const audios: FakeAudio[] = [];
    const listener = new ReplyListener(backend, () => {
      const a = new FakeAudio();
      audios.push(a);
      return a;
    }, speech.backend);

    // Settings loaded with no OpenRouter key saved.
    listener.applySettings(makeFakeSettings({ listenEnabled: true, keySaved: false }));
    listener.listen("msg-dev", "# Heading\n\nSee [docs](https://example.com) and:\n```ts\nconst x = 1;\n```");
    await Promise.resolve();
    await Promise.resolve();

    // Plays nothing (no audio, no speechSynthesis) and shows notice.
    expect(audios.every(a => a.disposed)).toBe(true);
    expect(speech.calls.length).toBe(0);
    expect(listener.snapshot().phase).toBe("failed");
    expect(listener.snapshot().error).toBe("To listen to replies, set up OpenRouter in Settings \u203a Voice.");

    // Dismissing returns to idle; tapping Listen again without a key shows the notice again.
    listener.stop();
    expect(listener.snapshot().phase).toBe("idle");
    listener.listen("msg-dev", "# Heading\n\nSee [docs](https://example.com) and:\n```ts\nconst x = 1;\n```");
    await Promise.resolve();
    await Promise.resolve();
    expect(listener.snapshot().phase).toBe("failed");
    expect(listener.snapshot().error).toBe("To listen to replies, set up OpenRouter in Settings \u203a Voice.");
    expect(speech.calls.length).toBe(0);

    // Explicit "Use device voice" reads the cleaned markdown with the free on-device voice.
    listener.useDeviceVoice();
    expect(listener.snapshot().phase).toBe("playing");
    expect(listener.snapshot().usingDeviceVoice).toBe(true);
    expect(speech.calls.length).toBe(1);
    expect(speech.calls[0]!.text).toContain("Heading");
    expect(speech.calls[0]!.text).toContain("See docs and:");
    expect(speech.calls[0]!.text).toContain(CODE_BLOCK_PLACEHOLDER);

    speech.progress(10);
    expect(listener.snapshot().progress).toBeGreaterThan(0);

    speech.end();
    expect(listener.snapshot().phase).toBe("idle");

    // Showing the notice again, then saving a key clears it and Listen works normally with no restart.
    listener.listen("msg-after-key", "Hello after saving key.");
    await Promise.resolve();
    await Promise.resolve();
    expect(listener.snapshot().phase).toBe("failed");
    hasKey = true;
    listener.applySettings(makeFakeSettings({ listenEnabled: true, keySaved: true }));
    expect(listener.snapshot().phase).toBe("idle");

    listener.listen("msg-after-key", "Hello after saving key.");
    await Promise.resolve();
    await Promise.resolve();
    expect(prepareCalls).toBe(4);
    expect(listener.snapshot().phase).toBe("playing");
    expect(listener.snapshot().usingDeviceVoice).toBe(false);
  });

  test("a stale keySaved=false does not block Listen once the key can be read", async () => {
    const speech = makeFakeSpeech();
    const backend: ListenBackend = {
      prepareListen: async () => ({ audioBase64: SAMPLE_AUDIO_B64, mimeType: "audio/mpeg", durationSeconds: 15, deviceVoice: false }),
      cancelListen: async () => {},
      setListenSpeed: async speed => makeFakeSettings({ listenSpeed: speed }),
    };
    const listener = new ReplyListener(backend, () => new FakeAudio(), speech.backend);
    listener.applySettings(makeFakeSettings({ listenEnabled: true, keySaved: false }));
    listener.listen("msg-stale", "Read this reply.");
    await Promise.resolve();
    await Promise.resolve();
    expect(listener.snapshot().phase).toBe("playing");
    expect(listener.snapshot().usingDeviceVoice).toBe(false);
  });

  test("when backend reports deviceVoice (key missing before settings loaded or removed externally), plays nothing and shows setup notice", async () => {
    const speech = makeFakeSpeech();
    const backend: ListenBackend = {
      prepareListen: async () => ({ audioBase64: "", mimeType: "", durationSeconds: 0, deviceVoice: true }),
      cancelListen: async () => {},
      setListenSpeed: async speed => makeFakeSettings({ listenSpeed: speed }),
    };
    const audios: FakeAudio[] = [];
    const listener = new ReplyListener(backend, () => {
      const a = new FakeAudio();
      audios.push(a);
      return a;
    }, speech.backend);

    // No applySettings called yet (keySaved unknown), so backend.prepareListen runs and returns deviceVoice: true.
    listener.listen("msg-unknown-key", "Read this reply.");
    await Promise.resolve();
    await Promise.resolve();

    expect(speech.calls.length).toBe(0);
    expect(audios.every(a => a.disposed)).toBe(true);
    expect(listener.snapshot().phase).toBe("failed");
    expect(listener.snapshot().error).toBe("To listen to replies, set up OpenRouter in Settings \u203a Voice.");
  });

  test("disabling listenEnabled stops active playback", async () => {
    const backend: ListenBackend = {
      prepareListen: async () => ({ audioBase64: SAMPLE_AUDIO_B64, mimeType: "audio/mpeg", durationSeconds: 12, deviceVoice: false }),
      cancelListen: async () => {},
      setListenSpeed: async speed => makeFakeSettings({ listenSpeed: speed }),
    };
    const listener = new ReplyListener(backend, () => new FakeAudio(), null);
    listener.applySettings(makeFakeSettings({ listenEnabled: true }));
    listener.listen("msg-off", "Active reply.");
    await Promise.resolve();
    await Promise.resolve();
    expect(listener.snapshot().phase).toBe("playing");

    listener.applySettings(makeFakeSettings({ listenEnabled: false }));
    expect(listener.snapshot().phase).toBe("idle");
    expect(listener.snapshot().enabled).toBe(false);
  });

  test("primes one audio element synchronously within the listen gesture and reuses it after prepare", async () => {
    let resolvePrepare!: (v: ListenAudio) => void;
    const backend: ListenBackend = {
      prepareListen: () => new Promise<ListenAudio>(res => { resolvePrepare = res; }),
      cancelListen: async () => {},
      setListenSpeed: async speed => makeFakeSettings({ listenSpeed: speed }),
    };
    const audios: FakeAudio[] = [];
    const listener = new ReplyListener(backend, () => {
      const a = new FakeAudio();
      audios.push(a);
      return a;
    }, null);

    listener.listen("msg-prime", "Read this aloud.");
    // Synchronously inside the click gesture, before prepareListen resolves:
    expect(audios.length).toBe(1);
    expect(audios[0]!.events).toEqual(["load:audio/wav", "play", "pause"]);

    resolvePrepare({
      audioBase64: SAMPLE_AUDIO_B64,
      mimeType: "audio/mpeg",
      durationSeconds: 18,
      deviceVoice: false,
    });
    await Promise.resolve();
    await Promise.resolve();

    // Reuses the same unlocked element without creating a second one.
    expect(audios.length).toBe(1);
    expect(audios[0]!.events).toEqual(["load:audio/wav", "play", "pause", "load:audio/mpeg", "play"]);
    expect(listener.snapshot().phase).toBe("playing");
  });

  test("surfaces play() rejection reason and never retries automatically", async () => {
    let prepareCalls = 0;
    const backend: ListenBackend = {
      prepareListen: async () => {
        prepareCalls++;
        return { audioBase64: SAMPLE_AUDIO_B64, mimeType: "audio/mpeg", durationSeconds: 10, deviceVoice: false };
      },
      cancelListen: async () => {},
      setListenSpeed: async speed => makeFakeSettings({ listenSpeed: speed }),
    };
    const origWarn = console.warn;
    const warned: unknown[][] = [];
    console.warn = (...args: unknown[]) => { warned.push(args); };
    try {
      let nextErr: Error | null = null;
      const listener = new ReplyListener(backend, () => {
        const a = new FakeAudio();
        const origLoad = a.load.bind(a);
        a.load = (bytes, mime) => {
          origLoad(bytes, mime);
          if (mime === "audio/mpeg" && nextErr) {
            a.nextPlayError = nextErr;
            nextErr = null;
          }
        };
        return a;
      }, null);

      const notAllowed = new Error("user gesture required");
      notAllowed.name = "NotAllowedError";
      nextErr = notAllowed;
      listener.listen("msg-blocked", "First try.");
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();

      expect(prepareCalls).toBe(1);
      expect(listener.snapshot().phase).toBe("failed");
      expect(listener.snapshot().error).toBe("Couldn't start audio playback (blocked by the system).");
      expect(warned.some(args => String(args[0]).includes("NotAllowedError"))).toBe(true);

      const notSupported = new Error("no supported source");
      notSupported.name = "NotSupportedError";
      nextErr = notSupported;
      listener.listen("msg-unsupported", "Second try.");
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();

      expect(prepareCalls).toBe(2);
      expect(listener.snapshot().phase).toBe("failed");
      expect(listener.snapshot().error).toBe("Couldn't start audio playback (format not supported).");
    } finally {
      console.warn = origWarn;
    }
  });

  test("index.html CSP allows blob: media for in-memory reply audio", () => {
    const html = readFileSync(resolve(import.meta.dir, "../index.html"), "utf8");
    expect(html).toMatch(/media-src[^;"]*blob:/);
  });
});

describe("ChatListenPlayer composer swap (layout D)", () => {
  test("swaps composer into player while keeping draft intact, restores on stop", async () => {
    const globals = globalThis as { document?: Document };
    const previousDocument = globals.document;
    const doc = new FakeDocument();
    globals.document = doc as unknown as Document;
    try {
      const composer = doc.createElement("div");
      composer.className = "chat-composer";
      const input = doc.createElement("textarea") as unknown as HTMLTextAreaElement;
      input.value = "unsent draft message";
      composer.append(input as unknown as Parameters<typeof composer.append>[0]);

      let layoutCalls = 0;
      const backend: ListenBackend = {
        prepareListen: async () => ({
          audioBase64: SAMPLE_AUDIO_B64,
          mimeType: "audio/mpeg",
          durationSeconds: 42,
          deviceVoice: false,
        }),
        cancelListen: async () => {},
        setListenSpeed: async speed => makeFakeSettings({ listenSpeed: speed }),
      };
      const listener = new ReplyListener(backend, () => new FakeAudio(), null);
      const player = new ChatListenPlayer(
        composer as unknown as HTMLElement,
        listener,
        () => input.value.trim().length > 0,
        () => { layoutCalls++; },
      );

      expect(composer.dataset.listening).toBe("false");
      expect(player.root.hidden).toBe(true);

      listener.listen("reply-42", "Here is the summary.");
      expect(composer.dataset.listening).toBe("true");
      expect(player.root.hidden).toBe(false);
      expect(input.value).toBe("unsent draft message");
      expect(layoutCalls).toBe(1);

      const draftNotice = player.root.querySelector<HTMLElement>('[data-testid="listen-draft-kept"]');
      expect(draftNotice?.hidden).toBe(false);

      await Promise.resolve();
      await Promise.resolve();
      const status = player.root.querySelector<HTMLElement>('[data-testid="listen-status"]');
      expect(status?.textContent).toBe("Playing");
      const time = player.root.querySelector<HTMLElement>('[data-testid="listen-time"]');
      expect(time?.textContent).toBe("0:00 / 0:42");

      // Player buttons use the buttons.css variants so .agent-detail button doesn't restyle them as secondary pills.
      const playPause = player.root.querySelector<HTMLButtonElement>('[data-testid="listen-play-pause"]');
      const speed = player.root.querySelector<HTMLButtonElement>('[data-testid="listen-speed"]');
      const retry = player.root.querySelector<HTMLButtonElement>('[data-testid="listen-retry"]');
      const deviceVoice = player.root.querySelector<HTMLButtonElement>('[data-testid="listen-device-voice"]');
      expect(playPause?.classList.contains("icon-button")).toBe(true);
      expect(speed?.classList.contains("button-plain")).toBe(true);
      expect(speed?.classList.contains("button-compact")).toBe(true);
      expect(retry?.classList.contains("button-text")).toBe(true);
      expect(retry?.classList.contains("button-compact")).toBe(true);
      expect(deviceVoice?.classList.contains("button-plain")).toBe(true);
      expect(deviceVoice?.classList.contains("button-compact")).toBe(true);

      // Stop via × button restores composer and preserves draft
      const stopBtns = player.root.querySelectorAll<HTMLButtonElement>('[data-testid="listen-stop"]');
      for (const stopBtn of stopBtns) expect(stopBtn.classList.contains("icon-button")).toBe(true);
      const visibleStop = [...stopBtns].find(b => !b.parentElement?.hidden);
      visibleStop?.click();

      expect(composer.dataset.listening).toBe("false");
      expect(player.root.hidden).toBe(true);
      expect(input.value).toBe("unsent draft message");

      player.dispose();
    } finally {
      globals.document = previousDocument;
    }
  });

  test("shows OpenRouter setup notice with Open Voice settings and Use device voice actions, and normal Retry on other failures", async () => {
    const globals = globalThis as { document?: Document };
    const previousDocument = globals.document;
    const doc = new FakeDocument();
    globals.document = doc as unknown as Document;
    try {
      const composer = doc.createElement("div");
      composer.className = "chat-composer";
      const speech = makeFakeSpeech();
      let openVoiceSettingsCalls = 0;
      let hasKey = false;
      const backend: ListenBackend = {
        prepareListen: async () => {
          if (!hasKey) return { audioBase64: "", mimeType: "", durationSeconds: 0, deviceVoice: true };
          throw new Error("OpenRouter error (503): busy");
        },
        cancelListen: async () => {},
        setListenSpeed: async speed => makeFakeSettings({ listenSpeed: speed }),
      };
      const listener = new ReplyListener(backend, () => new FakeAudio(), speech.backend);
      const player = new ChatListenPlayer(
        composer as unknown as HTMLElement,
        listener,
        () => false,
        () => {},
        () => { openVoiceSettingsCalls++; },
      );

      // Missing key -> shows setup notice, Open Voice settings (primary), Use device voice (secondary), hides Retry.
      listener.applySettings(makeFakeSettings({ listenEnabled: true, keySaved: false }));
      listener.listen("reply-nokey", "Hello without key.");
      await Promise.resolve();
      await Promise.resolve();

      const status = player.root.querySelector<HTMLElement>('[data-testid="listen-status"]');
      const openVoiceBtn = player.root.querySelector<HTMLButtonElement>('[data-testid="listen-open-voice-settings"]');
      const retryBtn = player.root.querySelector<HTMLButtonElement>('[data-testid="listen-retry"]');
      const deviceVoiceBtn = player.root.querySelector<HTMLButtonElement>('[data-testid="listen-device-voice"]');

      expect(status?.textContent).toBe("To listen to replies, set up OpenRouter in Settings \u203a Voice.");
      expect(openVoiceBtn).not.toBeNull();
      expect(openVoiceBtn?.hidden).toBe(false);
      expect(openVoiceBtn?.textContent).toBe("Open Voice settings");
      expect(openVoiceBtn?.classList.contains("button-text")).toBe(true);
      expect(openVoiceBtn?.classList.contains("chat-listen-action-primary")).toBe(true);
      expect(retryBtn?.hidden).toBe(true);
      expect(deviceVoiceBtn?.hidden).toBe(false);
      expect(deviceVoiceBtn?.textContent).toBe("Use device voice");

      // Clicking "Open Voice settings" invokes callback.
      openVoiceBtn?.click();
      expect(openVoiceSettingsCalls).toBe(1);

      // Clicking "Use device voice" starts on-device speech.
      deviceVoiceBtn?.click();
      expect(speech.calls.length).toBe(1);
      expect(listener.snapshot().phase).toBe("playing");
      expect(listener.snapshot().usingDeviceVoice).toBe(true);
      listener.stop();

      // With key saved, a normal backend error shows Retry and hides Open Voice settings.
      hasKey = true;
      listener.applySettings(makeFakeSettings({ listenEnabled: true, keySaved: true }));
      listener.listen("reply-503", "Hello with key.");
      await Promise.resolve();
      await Promise.resolve();

      expect(player.root.querySelector<HTMLElement>('[data-testid="listen-status"]')?.textContent).toContain("503");
      expect(openVoiceBtn?.hidden).toBe(true);
      expect(retryBtn?.hidden).toBe(false);
      expect(deviceVoiceBtn?.hidden).toBe(false);

      player.dispose();
    } finally {
      globals.document = previousDocument;
    }
  });
});

describe("Listen helpers", () => {
  test("speed cycling, formatting, time formatting, and deterministic bar heights", () => {
    expect(nextListenSpeed(1.0)).toBe(1.25);
    expect(nextListenSpeed(1.25)).toBe(1.5);
    expect(nextListenSpeed(1.5)).toBe(1.0);
    expect(formatListenSpeed(1.0)).toBe("1\u00d7");
    expect(formatListenSpeed(1.25)).toBe("1.25\u00d7");
    expect(formatListenSpeed(1.5)).toBe("1.5\u00d7");
    expect(formatListenTime(0)).toBe("0:00");
    expect(formatListenTime(65.9)).toBe("1:05");

    const barsA = listenProgressBarLevels("reply-123", 20);
    const barsB = listenProgressBarLevels("reply-123", 20);
    const barsC = listenProgressBarLevels("reply-456", 20);
    expect(barsA).toEqual(barsB);
    expect(barsA).not.toEqual(barsC);
    for (const h of barsA) {
      expect(h).toBeGreaterThanOrEqual(0.3);
      expect(h).toBeLessThanOrEqual(1.0);
    }
  });

  test("spokenPlainTextFromMarkdown cleans markdown tables, lists, links, and code blocks", () => {
    const md = [
      "## Summary",
      "- **Passed** `go test`",
      "| File | Status |",
      "| --- | --- |",
      "| app/reply_listen.go | Ready |",
      "```go",
      "fmt.Println(1)",
      "```",
    ].join("\n");
    const out = spokenPlainTextFromMarkdown(md);
    expect(out).toBe(`Summary Passed go test File, Status. app/reply_listen.go, Ready. ${CODE_BLOCK_PLACEHOLDER}`);
  });
});

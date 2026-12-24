import { describe, expect, test } from "bun:test";
import { FakeDocument } from "./fakeDom";
import {
  browserDictationSupported,
  browserListenSupported,
  canDictateInEnvironment,
  canListenInEnvironment,
  type BrowserSpeechRecognition,
  type BrowserSpeechRecognitionErrorEvent,
  type BrowserSpeechRecognitionEvent,
} from "../src/browserSpeech";
import { ReplyListener, type ListenBackend, type ListenSpeechBackend } from "../src/replyListener";
import { createBrowserDictation, formatBrowserDictationError } from "../src/web/dictation";
import { dictationButtonTitle, WEB_DICTATION_DISCLOSURE } from "../src/dictation";
import {
  filterGuestFolderRows,
  guestShareMuteKey,
  initGuestHome,
  matchesGuestSearch,
} from "../src/guestHome";
import { grantKey } from "../src/grantKey";
import { createGuestDesk, webPaneMenu } from "../src/web/desk";
import { MemoryIdentityStore } from "../src/webguest/identity";
import { MemoryGrantStore, MemoryOwnerHint, machineLists } from "../src/web/storage";
import type { BoardUpdate, ConnState, DictationEvent, Row, VoiceSettings } from "../src/mygo";

function makeFakeVoiceSettings(overrides: Partial<VoiceSettings> = {}): VoiceSettings {
  return {
    engine: "on_device",
    model: "",
    dictionary: "",
    keySaved: false,
    keyLabel: "",
    keyStore: "",
    listenEnabled: true,
    listenVoice: "af_heart",
    listenSpeed: 1.0,
    error: "",
    ...overrides,
  };
}

class FakeSpeechRecognition implements BrowserSpeechRecognition {
  static instances: FakeSpeechRecognition[] = [];
  lang = "";
  continuous = false;
  interimResults = false;
  onstart: (() => void) | null = null;
  onresult: ((event: BrowserSpeechRecognitionEvent) => void) | null = null;
  onerror: ((event: BrowserSpeechRecognitionErrorEvent) => void) | null = null;
  onend: (() => void) | null = null;
  started = false;
  stopped = false;
  aborted = false;

  constructor() {
    FakeSpeechRecognition.instances.push(this);
  }
  start() {
    this.started = true;
    this.onstart?.();
  }
  stop() {
    this.stopped = true;
    this.onend?.();
  }
  abort() {
    this.aborted = true;
  }
}

describe("A. Browser Listen gate and speechSynthesis playback", () => {
  test("canListenInEnvironment shows Listen for web guest only when speechSynthesis is supported", () => {
    const supportedWin = {
      speechSynthesis: { speak: () => {}, cancel: () => {}, pause: () => {}, resume: () => {} },
      SpeechSynthesisUtterance: class {},
    };
    const unsupportedWin = {};

    expect(browserListenSupported(supportedWin)).toBe(true);
    expect(browserListenSupported(unsupportedWin)).toBe(false);

    expect(canListenInEnvironment(true, supportedWin)).toBe(true);
    expect(canListenInEnvironment(true, unsupportedWin)).toBe(false);
    expect(canListenInEnvironment(false, unsupportedWin)).toBe(true);
  });

  test("ReplyListener in deviceVoiceOnly mode speaks synchronously without Go prepareListen and handles playing/paused/stop/failed", () => {
    let prepareCalls = 0;
    const savedSpeeds: number[] = [];
    const backend: ListenBackend = {
      prepareListen: async () => {
        prepareCalls++;
        return { audioBase64: "", mimeType: "", durationSeconds: 0, deviceVoice: true };
      },
      cancelListen: async () => {},
      setListenSpeed: async speed => {
        savedSpeeds.push(speed);
        return makeFakeVoiceSettings({ listenSpeed: speed });
      },
    };

    const spoken: { text: string; rate: number }[] = [];
    let callbacks: { onProgress: (n: number) => void; onEnd: () => void; onError: (m: string) => void } | null = null;
    let paused = false;
    let cancelled = false;
    const speech: ListenSpeechBackend = {
      speak(text, rate, cb) {
        spoken.push({ text, rate });
        callbacks = cb;
        paused = false;
        cancelled = false;
      },
      pause() { paused = true; },
      resume() { paused = false; },
      cancel() { cancelled = true; callbacks = null; },
    };

    const listener = new ReplyListener(backend, undefined, speech, { deviceVoiceOnly: true });
    listener.applySettings(makeFakeVoiceSettings({ listenEnabled: true, keySaved: false }));
    listener.listen("m1", "Hello **guest** world");

    // Synchronous transition into playing via device voice (no Go prepareListen)
    expect(prepareCalls).toBe(0);
    expect(spoken).toEqual([{ text: "Hello guest world", rate: 1.0 }]);
    expect(listener.snapshot().phase).toBe("playing");
    expect(listener.snapshot().usingDeviceVoice).toBe(true);

    listener.pause();
    expect(paused).toBe(true);
    expect(listener.snapshot().phase).toBe("paused");

    listener.resume();
    expect(paused).toBe(false);
    expect(listener.snapshot().phase).toBe("playing");

    listener.cycleSpeed();
    expect(listener.snapshot().speed).toBe(1.25);
    expect(savedSpeeds).toEqual([1.25]);

    callbacks!.onError("Device voice playback failed.");
    expect(listener.snapshot().phase).toBe("failed");
    expect(listener.snapshot().error).toBe("Device voice playback failed.");

    listener.stop();
    expect(cancelled).toBe(true);
    expect(listener.snapshot().phase).toBe("idle");
  });
});

describe("B. Browser Dictation gate and SpeechRecognition implementation", () => {
  test("canDictateInEnvironment shows Dictation for web guest when SpeechRecognition or webkitSpeechRecognition exists, hides otherwise", () => {
    const standardWin = { SpeechRecognition: FakeSpeechRecognition };
    const webkitWin = { webkitSpeechRecognition: FakeSpeechRecognition };
    const firefoxWin = {};

    expect(browserDictationSupported(standardWin)).toBe(true);
    expect(browserDictationSupported(webkitWin)).toBe(true);
    expect(browserDictationSupported(firefoxWin)).toBe(false);

    expect(canDictateInEnvironment(true, standardWin)).toBe(true);
    expect(canDictateInEnvironment(true, webkitWin)).toBe(true);
    expect(canDictateInEnvironment(true, firefoxWin)).toBe(false);
    expect(canDictateInEnvironment(false, firefoxWin)).toBe(true);
  });

  test("createBrowserDictation streams recording/final/stopped events, supports stop and finish, and rejects when unsupported", async () => {
    FakeSpeechRecognition.instances = [];
    const emitted: DictationEvent[] = [];
    const dictation = createBrowserDictation(e => emitted.push(e), { SpeechRecognition: FakeSpeechRecognition });

    const engine = await dictation.start("tok-1", "en-US", { activeAgent: "docs", topic: "", terms: [] });
    expect(engine).toBe("browser");
    const rec = FakeSpeechRecognition.instances[0]!;
    expect(rec.lang).toBe("en-US");
    expect(rec.continuous).toBe(true);
    expect(rec.interimResults).toBe(true);
    expect(emitted).toEqual([{ token: "tok-1", state: "recording" }]);

    rec.onresult?.({
      results: {
        length: 1,
        0: { isFinal: false, length: 1, 0: { transcript: "check the" } },
      },
    });
    expect(emitted.at(-1)).toEqual({ token: "tok-1", state: "recording", text: "check the" });

    rec.onresult?.({
      results: {
        length: 1,
        0: { isFinal: true, length: 1, 0: { transcript: "check the logs" } },
      },
    });
    const finished = await dictation.finish("tok-1");
    expect(finished).toEqual({ text: "check the logs", final: true });
    expect(emitted.slice(-2)).toEqual([
      { token: "tok-1", state: "final", text: "check the logs" },
      { token: "tok-1", state: "stopped" },
    ]);

    // stop() aborts immediately
    await dictation.start("tok-2", "en-US", { activeAgent: "", topic: "", terms: [] });
    const rec2 = FakeSpeechRecognition.instances[1]!;
    await dictation.stop("tok-2");
    expect(rec2.aborted).toBe(true);

    // error formatting
    expect(formatBrowserDictationError("not-allowed")).toContain("Microphone access was denied");

    // unsupported browser rejects
    const unsupported = createBrowserDictation(() => {}, {});
    await expect(unsupported.start("tok-3", "en", { activeAgent: "", topic: "", terms: [] })).rejects.toThrow(/isn't supported/);

    // web build disclosure tooltip on mic button; empty on desktop
    expect(dictationButtonTitle(true)).toBe(WEB_DICTATION_DISCLOSURE);
    expect(dictationButtonTitle(false)).toBe("");
  });
});

describe("C. Guest home search and per-share mute", () => {
  const row = (id: string, name: string, agent = "claude"): Row => ({
    id, name, agent, badge: "", line: "", preview: "", age: "", group: "idle",
  });

  test("matchesGuestSearch and filterGuestFolderRows filter folder members and preserve container matches", () => {
    const rows = [row("p1", "docs-writer", "codex"), row("p2", "build-runner", "claude"), row("p3", "qa-bot", "omp")];

    expect(matchesGuestSearch("", ["docs-writer"])).toBe(true);
    expect(matchesGuestSearch("DOCS", ["docs-writer"])).toBe(true);
    expect(matchesGuestSearch("missing", ["docs-writer"])).toBe(false);

    // Member name match
    expect(filterGuestFolderRows("build", rows, ["team-folder", "work-mac"]).map(r => r.id)).toEqual(["p2"]);
    // Harness match
    expect(filterGuestFolderRows("omp", rows, ["team-folder", "work-mac"]).map(r => r.id)).toEqual(["p3"]);
    // Container (folder) match returns all members
    expect(filterGuestFolderRows("team-folder", rows, ["team-folder", "work-mac"]).map(r => r.id)).toEqual(["p1", "p2", "p3"]);
    // No match
    expect(filterGuestFolderRows("zzz", rows, ["team-folder", "work-mac"])).toEqual([]);
  });

  test("guestHome.setQuery filters multi-agent folder shares and shows empty state when nothing matches", async () => {
    const doc = new FakeDocument();
    const G = globalThis as Record<string, unknown>;
    const saved: Record<string, unknown> = {};
    const globals: Record<string, unknown> = {
      document: doc,
      window: doc.defaultView,
      getComputedStyle: () => ({ getPropertyValue: () => "0" }),
      mygo: {
        callWith(method: string, args: unknown[]) { return this.call(method, ...args); },
        call: async () => false,
        on: () => () => {},
        once: () => () => {},
      },
    };
    for (const [k, v] of Object.entries(globals)) { saved[k] = G[k]; G[k] = v; }
    try {
      const sidebar = doc.createElement("aside");
      const foot = doc.createElement("div");
      foot.id = "sidebar-foot";
      sidebar.append(foot);
      const detail = doc.createElement("main");
      doc.body.append(sidebar, detail);

      const home = initGuestHome(
        sidebar as unknown as HTMLElement,
        detail as unknown as HTMLElement,
        {
          symbol: async () => doc.createElement("span") as unknown as HTMLElement,
          rowAvatar: () => doc.createElement("div") as unknown as HTMLElement,
          placeInitials: async () => {},
        },
        { hosts: () => {}, open: () => {} },
        { settings: true, invalidateChat: false },
      );

      const access = {
        guestID: "g1", guestName: "alex", machineLabel: "Work Mac", ownerName: "Jerry",
        agentName: "Team", agentTarget: "folder:f1", folderID: "f1", folderName: "Team",
        endpoint: { relay: "https://r.example", hostID: "h1", hostPublicKey: "pk" },
        acceptedAt: "2026-12-21T00:00:00Z", accountBound: false,
      };
      const state: ConnState = {
        phase: "connected", machine: "Work Mac", message: "",
        guest: {
          access,
          features: { gram: false, folder: true, guestTools: true },
          fingerprint: "SHA256:abcd",
          availability: "",
        },
      };
      const shareID = grantKey(access);
      const board: BoardUpdate = {
        machineID: `guest:${shareID}`,
        session: "default",
        board: {
          sections: [{
            key: "active", label: "Active",
            rows: [row("p1", "docs-writer", "codex"), row("p2", "build-runner", "claude")],
          }],
          archived: [],
          total: 2,
          needingYou: 0,
        },
      };

      home.update(state, board, "agents", true, null);
      await new Promise(r => setTimeout(r, 10));
      expect(sidebar.all().filter(n => n.dataset.testid === "guest-folder-member").length).toBe(2);

      home.setQuery("build");
      await new Promise(r => setTimeout(r, 10));
      const matched = sidebar.all().filter(n => n.dataset.testid === "guest-folder-member");
      expect(matched.length).toBe(1);
      expect(matched[0]!.all().some(n => n.textContent === "build-runner")).toBe(true);

      home.setQuery("nonexistent");
      await new Promise(r => setTimeout(r, 10));
      expect(sidebar.all().filter(n => n.dataset.testid === "guest-folder-member").length).toBe(0);
      expect(sidebar.all().some(n => n.dataset.testid === "guest-search-empty")).toBe(true);

      home.setQuery("");
      await new Promise(r => setTimeout(r, 10));
      expect(sidebar.all().filter(n => n.dataset.testid === "guest-folder-member").length).toBe(2);

      // Guest settings per-share Mute notifications toggle
      const muteCalls: Array<{ method: string; args: unknown[] }> = [];
      let storedMuted = true;
      (G.mygo as { call: (m: string, ...a: unknown[]) => Promise<unknown> }).call = async (method, ...args) => {
        muteCalls.push({ method, args });
        if (method === "Desk.PaneMuted") return storedMuted;
        if (method === "Desk.SetPaneMuted") {
          storedMuted = Boolean(args[1]);
          return undefined;
        }
        return false;
      };
      home.update(state, board, "settings", true, null);
      await new Promise(r => setTimeout(r, 10));
      const toggle = detail.all().find(n => n.dataset.testid === "guest-mute-toggle") as unknown as {
        checked: boolean;
        disabled: boolean;
        onchange: (() => void) | null;
      };
      expect(toggle).toBeDefined();
      expect(toggle.checked).toBe(true);
      expect(toggle.disabled).toBe(false);
      expect(muteCalls.some(c => c.method === "Desk.PaneMuted" && c.args[0] === guestShareMuteKey(shareID))).toBe(true);

      toggle.checked = false;
      toggle.onchange?.();
      await new Promise(r => setTimeout(r, 10));
      expect(storedMuted).toBe(false);
      expect(muteCalls.some(c => c.method === "Desk.SetPaneMuted" && c.args[0] === guestShareMuteKey(shareID) && c.args[1] === false)).toBe(true);

      // Web build hides the per-share Mute notifications toggle (nothing reads it in the browser)
      const webDetail = doc.createElement("main");
      doc.body.append(webDetail);
      const webHome = initGuestHome(
        sidebar as unknown as HTMLElement,
        webDetail as unknown as HTMLElement,
        {
          symbol: async () => doc.createElement("span") as unknown as HTMLElement,
          rowAvatar: () => doc.createElement("div") as unknown as HTMLElement,
          placeInitials: async () => {},
        },
        { hosts: () => {}, open: () => {} },
        { settings: true, invalidateChat: false, muteToggle: false },
      );
      webHome.update(state, board, "settings", true, null);
      await new Promise(r => setTimeout(r, 10));
      expect(webDetail.all().find(n => n.dataset.testid === "guest-mute-toggle")).toBeUndefined();
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete G[k];
        else G[k] = v;
      }
    }
  });

  test("web Desk hides guest mute in paneMenu and does not persist guest mute keys", async () => {
    const store = new Map<string, string>();
    const fakeStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
    };
    const mutedPanes = machineLists("test.muted", () => fakeStorage);
    const desk = createGuestDesk({
      identities: new MemoryIdentityStore(),
      grants: new MemoryGrantStore(),
      owner: new MemoryOwnerHint(),
      mutedPanes,
    });

    const shareA = guestShareMuteKey("h1\0g1");
    expect(await desk.paneMuted(shareA)).toBe(false);
    await desk.setPaneMuted(shareA, true);
    expect(await desk.paneMuted(shareA)).toBe(false);

    // Web guest pane menu (muted === null): hides Mute/Unmute and owner-only actions
    const guestMenu = webPaneMenu({ paneID: "p1", plain: false, hasSelection: false, canShare: false }, null, { avatar: false, close: false });
    const labels = guestMenu.map(e => e.label);
    expect(labels).not.toContain("Mute notifications");
    expect(labels).not.toContain("Unmute notifications");
    expect(labels).not.toContain("Share with someone");
    expect(labels).not.toContain("Avatar…");
    expect(labels).not.toContain("Close agent");
  });
});

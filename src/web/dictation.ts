// Browser dictation via the Web Speech API (SpeechRecognition / webkitSpeechRecognition).
// Matches Go's Dictation RPC shape and emits dictationChanged events so ComposerDictation
// keeps the exact same controls and states as desktop. Browser implementations may send
// captured audio to the browser maker's speech service (e.g. Google in Chrome, Apple in Safari).

import type { Dictation as GoDictation, DictationEvent, DictationResult, DictationVocabulary } from "../mygo";
import { cancellableService } from "./webBind";
import {
  getSpeechRecognitionConstructor,
  type BrowserSpeechRecognition,
  type BrowserSpeechRecognitionEvent,
} from "../browserSpeech";

export type DictationEmit = (event: DictationEvent) => void;

export function formatBrowserDictationError(code: string, message?: string): string {
  switch (code) {
    case "not-allowed":
    case "service-not-allowed":
      return "Microphone access was denied. Allow microphone permission in your browser to dictate.";
    case "audio-capture":
      return "No microphone was found on this device.";
    case "no-speech":
      return "No speech was detected.";
    case "network":
      return "Speech recognition failed due to a network error.";
    case "language-not-supported":
      return "Speech recognition isn't available for this language in your browser.";
    default:
      return message?.trim() || "Dictation failed.";
  }
}

function collectTranscript(event: BrowserSpeechRecognitionEvent): string {
  const parts: string[] = [];
  for (let i = 0; i < event.results.length; i++) {
    const chunk = event.results[i]?.[0]?.transcript?.trim();
    if (chunk) parts.push(chunk);
  }
  return parts.join(" ");
}

interface ActiveSession {
  token: string;
  rec: BrowserSpeechRecognition;
  lastText: string;
  stopped: boolean;
  ended: boolean;
  finishWaiters: Array<(result: DictationResult) => void>;
}

const FINISH_TIMEOUT_MS = 1500;

export function createBrowserDictation(emit: DictationEmit, win?: unknown): typeof GoDictation {
  let active: ActiveSession | null = null;

  const settleFinish = (session: ActiveSession, final: boolean) => {
    const waiters = session.finishWaiters.splice(0, session.finishWaiters.length);
    for (const resolve of waiters) {
      resolve({ text: session.lastText, final });
    }
  };

  const abortSession = (session: ActiveSession) => {
    session.stopped = true;
    session.ended = true;
    if (active === session) active = null;
    session.rec.onstart = null;
    session.rec.onresult = null;
    session.rec.onerror = null;
    session.rec.onend = null;
    try { session.rec.abort(); } catch {}
    settleFinish(session, false);
  };

  return cancellableService<typeof GoDictation>({
    async start(token: string, locale: string, _vocabulary: DictationVocabulary): Promise<string> {
      const Ctor = getSpeechRecognitionConstructor(win);
      if (!Ctor) {
        throw new Error("Dictation isn't supported in this browser.");
      }
      if (active) abortSession(active);

      const rec = new Ctor();
      rec.lang = locale || "en";
      rec.continuous = true;
      rec.interimResults = true;

      const session: ActiveSession = {
        token,
        rec,
        lastText: "",
        stopped: false,
        ended: false,
        finishWaiters: [],
      };
      active = session;

      rec.onstart = () => {
        if (active !== session || session.stopped) return;
        emit({ token, state: "recording" });
      };

      rec.onresult = event => {
        if (active !== session || session.stopped) return;
        const text = collectTranscript(event);
        if (text) session.lastText = text;
        emit({ token, state: "recording", text: session.lastText });
      };

      rec.onerror = event => {
        if (active !== session || session.stopped) return;
        if (event.error === "aborted") return;
        session.stopped = true;
        session.ended = true;
        if (active === session) active = null;
        emit({ token, state: "error", error: formatBrowserDictationError(event.error, event.message) });
        settleFinish(session, false);
      };

      rec.onend = () => {
        if (session.ended) return;
        session.ended = true;
        const wasActive = active === session;
        if (wasActive) active = null;
        if (!session.stopped && wasActive) {
          if (session.lastText) {
            emit({ token, state: "final", text: session.lastText });
          }
          emit({ token, state: "stopped" });
        }
        settleFinish(session, !session.stopped);
      };

      try {
        rec.start();
      } catch (error) {
        if (active === session) active = null;
        session.stopped = true;
        session.ended = true;
        throw error;
      }
      return "browser";
    },

    async finish(token: string): Promise<DictationResult> {
      const session = active;
      if (!session || session.token !== token) {
        return { text: "", final: false };
      }
      if (session.ended) {
        return { text: session.lastText, final: true };
      }
      return new Promise<DictationResult>(resolve => {
        const timer = setTimeout(() => {
          const idx = session.finishWaiters.indexOf(done);
          if (idx >= 0) session.finishWaiters.splice(idx, 1);
          resolve({ text: session.lastText, final: false });
        }, FINISH_TIMEOUT_MS);
        const done = (result: DictationResult) => {
          clearTimeout(timer);
          resolve(result);
        };
        session.finishWaiters.push(done);
        try { session.rec.stop(); } catch { done({ text: session.lastText, final: false }); }
      });
    },

    async stop(token: string): Promise<void> {
      if (active && active.token === token) {
        abortSession(active);
      }
    },
  });
}

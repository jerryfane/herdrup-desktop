import { webGuest } from "./platform";

export interface BrowserSpeechRecognitionAlternative {
  readonly transcript: string;
}

export interface BrowserSpeechRecognitionResult {
  readonly isFinal: boolean;
  readonly length: number;
  [index: number]: BrowserSpeechRecognitionAlternative | undefined;
}

export interface BrowserSpeechRecognitionResultList {
  readonly length: number;
  [index: number]: BrowserSpeechRecognitionResult | undefined;
}

export interface BrowserSpeechRecognitionEvent {
  readonly resultIndex?: number;
  readonly results: BrowserSpeechRecognitionResultList;
}

export interface BrowserSpeechRecognitionErrorEvent {
  readonly error: string;
  readonly message?: string;
}

export interface BrowserSpeechRecognition {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onstart: (() => void) | null;
  onresult: ((event: BrowserSpeechRecognitionEvent) => void) | null;
  onerror: ((event: BrowserSpeechRecognitionErrorEvent) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

export type BrowserSpeechRecognitionConstructor = new () => BrowserSpeechRecognition;

type SpeechWindow = {
  speechSynthesis?: {
    speak?: unknown;
    cancel?: unknown;
    pause?: unknown;
    resume?: unknown;
  };
  SpeechSynthesisUtterance?: unknown;
  SpeechRecognition?: unknown;
  webkitSpeechRecognition?: unknown;
};

function resolveWindow(win?: unknown): SpeechWindow | null {
  if (win !== undefined) {
    return win && typeof win === "object" ? (win as SpeechWindow) : null;
  }
  return typeof window !== "undefined" ? (window as unknown as SpeechWindow) : null;
}

/** Whether the browser exposes the Web Speech API speechSynthesis engine. */
export function browserListenSupported(win?: unknown): boolean {
  const target = resolveWindow(win);
  if (!target || !target.speechSynthesis || typeof target.speechSynthesis.speak !== "function") {
    return false;
  }
  const utteranceCtor =
    target.SpeechSynthesisUtterance ??
    (win === undefined && typeof SpeechSynthesisUtterance !== "undefined" ? SpeechSynthesisUtterance : undefined);
  return typeof utteranceCtor === "function";
}

/** Returns the browser's SpeechRecognition constructor (standard or webkit-prefixed), or null. */
export function getSpeechRecognitionConstructor(win?: unknown): BrowserSpeechRecognitionConstructor | null {
  const target = resolveWindow(win);
  if (!target) return null;
  const ctor = target.SpeechRecognition ?? target.webkitSpeechRecognition;
  return typeof ctor === "function" ? (ctor as BrowserSpeechRecognitionConstructor) : null;
}

/** Whether the browser exposes Web Speech API SpeechRecognition for dictation. */
export function browserDictationSupported(win?: unknown): boolean {
  return getSpeechRecognitionConstructor(win) !== null;
}

/** Whether Listen-to-replies should be shown in this runtime (always on desktop; in browser when speechSynthesis exists). */
export function canListenInEnvironment(isWebGuest = webGuest, win?: unknown): boolean {
  return !isWebGuest || browserListenSupported(win);
}

/** Whether Dictation should be shown in this runtime (always on desktop; in browser when SpeechRecognition exists). */
export function canDictateInEnvironment(isWebGuest = webGuest, win?: unknown): boolean {
  return !isWebGuest || browserDictationSupported(win);
}

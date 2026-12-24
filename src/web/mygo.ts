// src/mygo.ts for the browser build (vite.web.config.ts aliases ./mygo and ../mygo here): the same
// exports, the types re-exported from the generated client so they never drift. Desk is the method
// groups registered in `implemented` below: the guest's and the owner link's core (desk.ts), Gram
// (gram.ts), the account (accountDesk.ts), saved prompts (prompts.ts), prompt history
// (promptLogDesk.ts) and the usage count switch (usagePing.ts). Any other method rejects, as there
// is no Go behind the page, and `name in Desk` is false for it (shellModel.ts deskOffers), so the
// shell hides what needs it.
// A new group: a module whose object `satisfies Partial<DeskFns>`,
// calling herdr through ownerLink.ts, spread into `implemented`.

import type { Desk as GoDesk, Dictation as GoDictation, Voice as GoVoice, VoiceKey as GoVoiceKey, VoiceSettings } from "../mygo";
import { browserListenSupported } from "../browserSpeech";
import { DEFAULT_LISTEN_VOICE } from "../replyListener";
import { createBrowserDictation } from "./dictation";
import { emit } from "./events";
import { browserEnv, createGuestDesk } from "./desk";
import { gramDesk, guestGramDesk, setGuestGramSource } from "./gram";
import { browserAccountHere, browserAccountPage, createAccountDesk } from "./accountDesk";
import { agentActionsDesk } from "./agentActionsDesk";
import { createSettingsAccountsDesk, startAccountLabels } from "./settingsAccountsDesk";
import { guestsDesk } from "./guestsDesk";
import { createServerUpdateDesk } from "./serverUpdateDesk";
import { terminalsDesk } from "./terminalsDesk";
import { promptLogDesk } from "./promptLogDesk";
import { createDesk } from "./createDesk";
import { statementCache } from "./statements";
import { createShareSync } from "./shares";
import { usagePingDesk } from "./usagePing";
import { cancellable, cancellableService } from "./webBind";

export type * from "../mygo";
export { events } from "./events";
export { Symbols } from "./symbols";

type DeskFns = typeof GoDesk;

const notAvailable = cancellable(() => Promise.reject(new Error("Not available in the browser")));
const env = browserEnv();
const here = browserAccountHere(env.identities);
const account = createAccountDesk(browserAccountPage(), here);
// This page's one statement cache: the owner's links and an account-bound share's both draw on it.
const statements = statementCache(account.account);
// The account's shares (a share bound to the account, on every device of it).
const shares = createShareSync(account.account, { storage: here.storage, locks: here.locks, name: here.name, background: true });
const guest = createGuestDesk({ ...env, statements, shares });
setGuestGramSource(guest.guestGramSource);
const implemented: Partial<Record<keyof DeskFns, unknown>> = { ...gramDesk, ...guestGramDesk, ...guest, ...account.desk, ...account.sync.prompts, ...agentActionsDesk, ...createSettingsAccountsDesk(), ...guestsDesk, ...createServerUpdateDesk(), ...terminalsDesk, ...createDesk, ...promptLogDesk, ...usagePingDesk };
// The agent rows' account labels (the `accounts` method, accountsChanged) follow the open owner link.
startAccountLabels();
/** This load ended a sign-in (accountDesk.ts): main.ts opens the guest's Settings, where it shows. */
export const signInReturned = account.signInReturned;
/** How this load's sign-in ended, for the page that shows it itself (accountDesk.ts): the invite
 *  that waited for it (start.ts takePendingBind). */
export const signInEnded = account.signInEnded;
/** What owner access (ownerApproval.ts) works with: this page's account session, its statements and
 *  the browser's key. */
export const ownerAccess = { account: account.account, statements, identities: env.identities };
/** This document's one way out (ownerSession.ts PageExit): the owner page, the guest page and the
 *  account's sign-in all leave through it. */
export const pageExit = account.exit;
/** The owner's link to one approved machine at a time (desk.ts connectOwner). */
export const ownerDesk = { connectOwner: guest.connectOwner, disconnectOwner: guest.disconnectOwner, ownerLinkUsable: guest.ownerLinkUsable };

/** Every Desk method: the guest's, else one that rejects. Its shape is the generated client's. */
const wrappedDesk = new Map<string, unknown>();
export const Desk = new Proxy(implemented, {
 get: (target, key) => {
  if (typeof key !== "string" || !(key in target)) return notAvailable;
  if (!wrappedDesk.has(key)) {
   const value = target[key as keyof DeskFns];
   wrappedDesk.set(key, typeof value === "function" ? cancellable(value as (...args: unknown[]) => Promise<unknown>) : value);
  }
  return wrappedDesk.get(key);
 },
}) as DeskFns;

/** Browser dictation via Web Speech API SpeechRecognition (dictation.ts hides the microphone when unsupported). */
export const Dictation: typeof GoDictation = createBrowserDictation(event => emit("dictationChanged", event));

/** No global voice key in the browser (settings.ts shows no row for it; its press never comes). */
const noVoiceKey = () => Promise.reject(new Error("The voice key isn't available in the browser."));
export const VoiceKey: typeof GoVoiceKey = cancellableService<typeof GoVoiceKey>({
 hideIsland: noVoiceKey, islandAct: noVoiceKey, islandView: noVoiceKey, recordShortcut: noVoiceKey,
 setShortcut: noVoiceKey, shortcutSettings: noVoiceKey, showIsland: noVoiceKey, showMain: noVoiceKey,
});

/** Browser Listen-to-replies uses the browser's speechSynthesis with a locally persisted speed.
 *  Other voice settings (OpenRouter API key, Kokoro voices) remain desktop-only. */
const WEB_LISTEN_SPEED_KEY = "herdrup.web.listenSpeed";
function readWebListenSpeed(): number {
 try {
  const raw = typeof localStorage !== "undefined" ? localStorage.getItem(WEB_LISTEN_SPEED_KEY) : null;
  const parsed = raw ? Number(raw) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 1.0;
 } catch {
  return 1.0;
 }
}
function writeWebListenSpeed(speed: number): number {
 const value = Number.isFinite(speed) && speed > 0 ? speed : 1.0;
 try { if (typeof localStorage !== "undefined") localStorage.setItem(WEB_LISTEN_SPEED_KEY, String(value)); } catch {}
 return value;
}
function webVoiceSettings(speed = readWebListenSpeed()): VoiceSettings {
 return {
  engine: "on_device",
  model: "",
  dictionary: "",
  keySaved: false,
  keyLabel: "",
  keyStore: "",
  listenEnabled: browserListenSupported(),
  listenVoice: DEFAULT_LISTEN_VOICE,
  listenSpeed: speed,
  error: "",
 };
}
const noVoice = () => Promise.reject(new Error("Voice settings aren't available in the browser."));
export const Voice: typeof GoVoice = cancellableService<typeof GoVoice>({
 settings: async () => webVoiceSettings(),
 setEngine: noVoice, setModel: noVoice, setDictionary: noVoice,
 setListenEnabled: noVoice, setListenVoice: noVoice,
 setListenSpeed: async (speed: number) => webVoiceSettings(writeWebListenSpeed(speed)),
 prepareListen: noVoice, cancelListen: noVoice,
 saveKey: noVoice, clearKey: noVoice,
});

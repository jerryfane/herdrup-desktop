// The global voice key (app/voice_key.go): press it in any app to listen, again for Done, as the
// iOS app's Island (VoiceIslandHUD). A composer with the keyboard in herdrup's window dictates, as
// its microphone does; otherwise the island listens for a command: "open X", "tell X …".
// This page runs the capture, as it has the roster and the agents' pages; the island page
// (voiceIsland.ts) only draws the view this sends and reports its buttons.
import { Dictation, VoiceKey, events, type AgentTarget, type DictationResult, type VoiceIslandAction, type VoiceIslandView } from "./mygo";
import { claimDictation, composerDictating, dictationVocabulary, enqueue, focusedComposer, setDictationTerms, type ComposerDictation, type ComposerHeard } from "./dictation";
import { errorText } from "./errors";
import {
  AgentNameMatcher, NO_AGENTS_NOTICE, VoiceAgentAliases, VoiceCommandDecider, composeDictation, decideVoiceKey, noticeText,
  type VoiceCapture, type VoiceCommandAction, type VoiceCommandPicker, type VoiceCommandPolicy, type VoiceCommandScope,
  type VoiceCommandSurface, type VoiceKeyActivity, type VoiceRosterAgent,
} from "./voiceCommand";

/** The roster a voice command may name: the connected machine's agents. */
export interface VoiceRoster {
  machineID: string;
  /** The herdr session, "" for the default. */
  session: string;
  agents: VoiceRosterAgent[];
}

/** What the voice key needs from the main page. */
export interface VoiceKeyHost {
  /** The owner's connected roster, or null with none (not connected, or a share shown). */
  roster(): VoiceRoster | null;
  /** A share is shown: speech is only ever its composer's own text. */
  guest(): boolean;
  /** Opens target's page in the main window, with draft in its composer (sent when `send`). */
  open(target: AgentTarget, draft?: { text: string; send: boolean }): void;
}

/** How long a notice stays, and an unanswered picker (VoiceIslandHUD). */
const NOTICE_MS = 2_500;
const PICKER_MS = 10_000;

type Running =
  | { kind: "none" }
  | { kind: "capture"; capture: VoiceCapture; token: string; startedAt: number; transcript: string; release: () => void; finishing: boolean }
  | { kind: "composer"; composer: ComposerDictation; capture: VoiceCapture };

let host: VoiceKeyHost;
let running: Running = { kind: "none" };
/** The picker the island shows, with the roster it was decided on. */
let picker: { picker: VoiceCommandPicker; matcher: AgentNameMatcher } | null = null;
let feedbackTimer: number | undefined;

export function initVoiceKey(page: VoiceKeyHost) {
  host = page;
  // OpenRouter may hear the owner's agents by name, as the iPhone's vocabulary.
  setDictationTerms(() => {
    const roster = host.guest() ? null : host.roster();
    return roster ? VoiceAgentAliases.vocabulary(VoiceAgentAliases.load(localStorage, roster.machineID).voiceAgents(roster.agents)) : [];
  });
  events.voiceKeyPressed.on(pressed);
  events.voiceIslandActed.on(acted);
  events.dictationChanged.on(event => {
    if (running.kind !== "capture" || event.token !== running.token) return;
    if (event.text?.trim()) running.transcript = event.text;
    if (event.error) { endCapture(); notice(event.error); return; }
    // Stopped by anything but Done (herdrup losing the keyboard, a composer's microphone):
    // nothing was asked for, so nothing happens.
    if (event.state === "stopped" && !running.finishing) { endCapture(); hide(); }
  });
}

function activity(): VoiceKeyActivity {
  switch (running.kind) {
    case "capture": return running.finishing ? "busy" : "commandCaptureListening";
    case "composer": return "composerListening";
    case "none": return composerDictating() ? "busy" : "none";
  }
}

function scope(roster: VoiceRoster | null): VoiceCommandScope | null {
  return roster ? { host: roster.machineID, session: roster.session } : null;
}

function policy(): VoiceCommandPolicy { return host.guest() ? "guest" : "owner"; }

function matcher(roster: VoiceRoster | null): AgentNameMatcher {
  if (!roster || host.guest()) return new AgentNameMatcher([]);
  return new AgentNameMatcher(VoiceAgentAliases.load(localStorage, roster.machineID).voiceAgents(roster.agents));
}

function pressed() {
  const composer = focusedComposer();
  const roster = host.guest() ? null : host.roster();
  const decision = decideVoiceKey(activity(), composer !== null, (roster?.agents.length ?? 0) > 0);
  switch (decision.kind) {
    case "finish": finish(); return;
    case "drop":
      if (decision.reason === "noAgents") notice(NO_AGENTS_NOTICE);
      return;
    case "start":
      clearFeedback();
      if (decision.route === "composer" && composer) startComposer(composer, roster);
      else startCapture(roster);
  }
}

function startComposer(composer: ComposerDictation, roster: VoiceRoster | null) {
  hide();
  const capture: VoiceCapture = { id: crypto.randomUUID(), scope: scope(roster) };
  composer.startForCommand(heard => {
    if (running.kind !== "composer" || running.capture !== capture) return;
    running = { kind: "none" };
    if (heard) decided(decide(capture, heard.transcript, heard.final, "composer"), composer, heard);
  });
  if (composer.busy) running = { kind: "composer", composer, capture };
}

function startCapture(roster: VoiceRoster | null) {
  const token = crypto.randomUUID(), startedAt = Date.now();
  const release = claimDictation(() => { if (running.kind === "capture" && running.token === token) cancel(); });
  running = { kind: "capture", capture: { id: token, scope: scope(roster) }, token, startedAt, transcript: "", release, finishing: false };
  show({ phase: "listening", token, startedAt });
  enqueue(async () => {
    if (running.kind !== "capture" || running.token !== token) return;
    try { await Dictation.start(token, navigator.language || "en", dictationVocabulary()); }
    catch (error) {
      if (running.kind === "capture" && running.token === token) { endCapture(); notice(errorText(error)); }
    }
  });
}

/** Done: the capture stops, the helper transcribes the speech captured before the stop (bounded,
 *  Dictation.finish), and its result decides: settled only when the helper finished it. */
function finish() {
  if (running.kind === "composer") { running.composer.finishCommand(); return; }
  if (running.kind !== "capture" || running.finishing) return;
  const capture = running;
  capture.finishing = true;
  show({ phase: "transcribing", token: capture.token, startedAt: capture.startedAt, stoppedAt: Date.now(), transcript: capture.transcript });
  enqueue(async () => {
    let heard: DictationResult;
    try { heard = await Dictation.finish(capture.token); }
    catch (error) { if (running === capture) { endCapture(); notice(errorText(error)); } return; }
    if (running !== capture) return;
    endCapture();
    decided(decide(capture.capture, heard.final ? heard.text : heard.text || capture.transcript, heard.final, "commandCapture"));
  });
}

function cancel() {
  if (running.kind === "composer") { running.composer.cancel(); return; }
  if (running.kind === "capture") {
    const token = running.token;
    endCapture();
    enqueue(async () => { await Dictation.stop(token).catch(() => undefined); });
  }
  hide();
}

function endCapture() {
  if (running.kind === "capture") running.release();
  running = { kind: "none" };
}

function decide(capture: VoiceCapture, transcript: string, transcriptIsFinal: boolean, surface: VoiceCommandSurface): VoiceCommandAction {
  const roster = host.guest() ? null : host.roster();
  return VoiceCommandDecider.decide({
    capture, transcript, transcriptIsFinal, matcher: matcher(roster), currentScope: scope(roster), surface, policy: policy(),
  });
}

/** Does what a finished capture decided. `composer` and `heard`: the composer that dictated it,
 *  whose field holds the words heard after its text from before (`heard.base`). */
function decided(action: VoiceCommandAction, composer?: ComposerDictation, heard?: ComposerHeard) {
  switch (action.kind) {
    case "draft": hide(); return;
    case "submitToActive":
      hide();
      if (!composer || !heard) return;
      composer.write(composeDictation(heard.base, action.text));
      if (action.text) composer.send?.();
      return;
    case "unsent":
      if (composer && heard) composer.write(composeDictation(heard.base, action.text));
      notice(noticeText({ kind: "unsettled" }));
      return;
    case "notice":
      // A cancelled composer dictation leaves the field as it was; any other keeps the words.
      if (action.notice.kind === "cancelled" && composer && heard) composer.write(heard.base);
      if (action.notice.kind === "cancelled" && !composer) { hide(); return; }
      notice(noticeText(action.notice));
      return;
    case "open":
    case "tell":
    case "picker":
      if (composer && heard) composer.write(heard.base);
      act(action);
  }
}

function act(action: Extract<VoiceCommandAction, { kind: "open" | "tell" | "picker" }>) {
  if (action.kind === "picker") { showPicker(action.picker); return; }
  const roster = host.roster();
  hide();
  if (!roster) return;
  const target: AgentTarget = { machineID: roster.machineID, session: roster.session, paneID: action.agent.id };
  void VoiceKey.showMain().catch(() => undefined);
  host.open(target, action.kind === "tell" ? { text: action.message, send: action.send } : undefined);
}

function showPicker(shown: VoiceCommandPicker) {
  const roster = host.guest() ? null : host.roster();
  picker = { picker: shown, matcher: matcher(roster) };
  show({
    phase: "picker",
    heard: shown.heard,
    choices: shown.choices.map(choice => ({ name: choice.match.agent.name, machine: roster?.machineID })),
  });
  feedbackTimer = window.setTimeout(hide, PICKER_MS);
}

function acted(action: VoiceIslandAction) {
  switch (action.action) {
    case "done": finish(); return;
    case "cancel": cancel(); return;
    case "choose": {
      const shown = picker, choice = shown?.picker.choices[action.index];
      if (!shown || !choice) return;
      const roster = host.guest() ? null : host.roster();
      const next = VoiceCommandDecider.choose(choice, shown.picker, matcher(roster), scope(roster));
      if (next.kind === "notice") notice(noticeText(next.notice));
      else if (next.kind === "open" || next.kind === "tell") act(next);
    }
  }
}

function notice(message: string) {
  show({ phase: "notice", message });
  feedbackTimer = window.setTimeout(hide, NOTICE_MS);
}

function show(view: VoiceIslandView) {
  clearFeedback();
  void VoiceKey.showIsland(view).catch(() => undefined);
}

function hide() {
  clearFeedback();
  void VoiceKey.hideIsland().catch(() => undefined);
}

function clearFeedback() {
  clearTimeout(feedbackTimer); feedbackTimer = undefined;
  picker = null;
}

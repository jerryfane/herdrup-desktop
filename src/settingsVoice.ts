// Settings › Voice (the iPhone's VoiceSettingsView): the dictation engine, the OpenRouter key and
// model, the personal dictionary and the voice key. Go keeps all of it (app/voice_settings.go): the
// key in the OS credential store, never handed back to the page; the rest in voice.json, which
// account sync shares with the iPhone. Every change Go makes, a sync's included, arrives as
// events.voiceSettingsChanged.
import { Voice, events, type VoiceSettings } from "./mygo";
import { errorText } from "./errors";
import { thisDeviceNoun } from "./platform";
import { formField, type FormField } from "./formField";
import {
  DEFAULT_LISTEN_SPEED,
  DEFAULT_LISTEN_VOICE,
  formatListenSpeed,
  LISTEN_SPEEDS,
  LISTEN_VOICES,
  resolveListenSpeed,
  resolveListenVoice,
} from "./replyListener";

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = ""): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag); node.className = cls; node.textContent = text; return node;
}

export const DEFAULT_MODEL = "google/gemini-3.5-flash-lite";
/** VoiceOpenRouterPreset.presets (iPhone VoiceTranscription.swift). */
export const MODEL_PRESETS: readonly { id: string; name: string; detail: string }[] = [
  { id: DEFAULT_MODEL, name: "Gemini 3.5 Flash Lite", detail: "Fastest & cheapest · ~$0.30/M audio" },
  { id: "google/gemini-3.8-flash", name: "Gemini 3.8 Flash", detail: "Higher accuracy · ~$0.83/M audio" },
  { id: "openai/gpt-audio-mini", name: "GPT Audio Mini", detail: "OpenAI audio · ~$0.60/M audio" },
  { id: "mistralai/voxtral-small-24b-2507", name: "Voxtral Small", detail: "Mistral speech model" },
];
const CUSTOM = "__custom__";
const preset = (model: string) => MODEL_PRESETS.find(item => item.id === model);

/** VoiceConfiguration.summaryLabel: the Voice row's value; "" until the settings are read. */
export function voiceSummary(settings: VoiceSettings | null): string {
  if (!settings) return "";
  if (settings.engine !== "openrouter") return "On-device";
  return settings.keySaved ? "OpenRouter" : "Needs key";
}

function keyStoreText(store: string): string {
  const dev = thisDeviceNoun();
  switch (store) {
    case "keychain": return `Saved in ${dev}'s keychain.`;
    case "icloud": return "Saved in iCloud Keychain, shared with your iPhone.";
    case "memory": return `Kept until herdrup quits: ${dev} has no keychain.`;
    default: return "";
  }
}
function voiceEngines() {
  return [
    { engine: "on_device", title: "On-device", subtitle: `Free and offline. Runs on ${thisDeviceNoun()}.` },
    { engine: "openrouter", title: "OpenRouter (BYOK)", subtitle: "Sends voice audio to OpenRouter with your API key and cleans up speech." },
  ] as const;
}
/** The personal dictionary saves this long after the last keystroke, or when it loses focus. */
const DICTIONARY_DELAY = 800;
/** A custom model ID saves this long after the last keystroke, or when it is committed. */
const MODEL_DELAY = 600;

type KeyStatus = { verified: boolean; text: string } | null;
type Glyph = (name: string, size: number, weight?: string) => HTMLElement;

export class VoiceSettingsPage {
  readonly root = el("div", "settings-voice");
  private settings: VoiceSettings | null = null;
  /** The engine chosen here while Go saves it. */
  private engine: string | null = null;
  private engineSeq = 0;
  private modelSeq = 0;
  /** The model this page last asked for: a later different one is another device's. */
  private modelWrite: string | null = null;
  private customMode = false;
  private modelTimer: number | undefined;
  private dictionarySeq = 0;
  private dictionaryDirty = false;
  private dictionaryTimer: number | undefined;
  /** Bumped by every key operation: an older check's answer is dropped. */
  private keyGen = 0;
  private testing = false;
  private keyStatus: KeyStatus = null;

  private error = el("p", "settings-inline-error");
  private engineRows = new Map<string, HTMLButtonElement>();
  private openRouter = el("section", "settings-section");
  private keyInput = el("input");
  private keyField: FormField;
  private reveal = el("button", "button-plain button-compact", "Show");
  private saveKeyButton = el("button", "button-secondary button-compact", "Save & test");
  private clearKeyButton = el("button", "button-plain button-compact", "Clear");
  private keyStatusLine = el("p", "settings-voice-key-status");
  private keyStore = el("p", "settings-row-subtitle settings-voice-key-store");
  private modelRow = el("div", "settings-row settings-voice-model");
  private modelKey = "";
  private customRow = el("div", "settings-voice-field");
  private customInput = el("input");
  private listenToggle = el("input", "settings-switch");
  private listenEnabledPending: boolean | null = null;
  private listenEnabledSeq = 0;
  private listenVoiceRow = el("div", "settings-row settings-voice-listen-choice");
  private listenVoiceKey = "";
  private listenVoiceSeq = 0;
  private listenSpeedRow = el("div", "settings-row settings-voice-listen-choice");
  private listenSpeedKey = "";
  private listenSpeedSeq = 0;
  private dictionary = el("textarea");

  constructor(private report: (error: unknown) => void, private summarize: (value: string, warn: boolean) => void,
    private picker: (select: HTMLSelectElement) => HTMLElement, private glyph: Glyph, voiceKey: HTMLElement | null) {
    this.error.setAttribute("role", "alert");

    const engines = el("div", "settings-group"); engines.setAttribute("role", "radiogroup"); engines.setAttribute("aria-label", "Engine");
    for (const { engine, title, subtitle } of voiceEngines()) {
      const row = el("button", "settings-row settings-voice-engine"); row.type = "button"; row.id = `voice-engine-${engine}`;
      row.setAttribute("role", "radio");
      const lines = el("span", "settings-row-lines");
      lines.append(el("span", "settings-row-label", title), el("span", "settings-row-subtitle", subtitle));
      const check = glyph("checkmark", 15, "semibold"); check.classList.add("settings-voice-check");
      row.append(lines, check);
      row.onclick = () => { void this.chooseEngine(engine); };
      this.engineRows.set(engine, row); engines.append(row);
    }

    // The key: typed, checked with OpenRouter, saved only once accepted; never read back.
    this.keyInput.type = "password"; this.keyInput.id = "voice-openrouter-key";
    this.keyInput.autocomplete = "off"; this.keyInput.spellcheck = false;
    this.keyInput.setAttribute("autocapitalize", "off"); this.keyInput.setAttribute("autocorrect", "off");
    this.keyInput.oninput = () => { this.keyStatus = null; this.keyField.invalid(null); this.render(); };
    this.keyInput.onkeydown = event => { if (event.key === "Enter") { event.preventDefault(); void this.saveKey(); } };
    this.reveal.type = "button"; this.reveal.id = "voice-key-reveal";
    this.reveal.onclick = () => { this.keyInput.type = this.keyInput.type === "password" ? "text" : "password"; this.render(); };
    this.saveKeyButton.type = "button"; this.saveKeyButton.id = "voice-key-test";
    this.saveKeyButton.onclick = () => { void this.saveKey(); };
    this.clearKeyButton.type = "button"; this.clearKeyButton.id = "voice-key-clear";
    this.clearKeyButton.onclick = () => { void this.clearKey(); };
    this.keyStatusLine.id = "voice-key-status"; this.keyStatusLine.setAttribute("role", "status");
    const actions = el("div", "settings-voice-key-buttons"); actions.append(this.saveKeyButton, this.clearKeyButton);
    this.keyField = formField("API key", this.keyInput, undefined, [actions, this.keyStatusLine, this.keyStore], this.reveal);
    const keyRow = el("div", "settings-voice-field"); keyRow.append(this.keyField.root);

    this.customInput.id = "voice-custom-model-field"; this.customInput.placeholder = DEFAULT_MODEL;
    this.customInput.autocomplete = "off"; this.customInput.spellcheck = false;
    this.customInput.setAttribute("autocapitalize", "off"); this.customInput.setAttribute("autocorrect", "off");
    this.customInput.oninput = () => { clearTimeout(this.modelTimer); this.modelTimer = window.setTimeout(() => { void this.commitCustomModel(); }, MODEL_DELAY); };
    this.customInput.onchange = () => { void this.commitCustomModel(); };
    this.customRow.append(formField("Custom model ID", this.customInput).root);

    const openRouterCard = el("div", "settings-group"); openRouterCard.append(keyRow, this.modelRow, this.customRow);
    this.openRouter.append(el("h2", "settings-section-label", "OPENROUTER"), openRouterCard,
      el("p", "settings-voice-footer", "Your key is never sent to HerdrUp servers. HerdrUp does not save your audio; OpenRouter and its model providers process the upload under their data policies."));

    // Listen to replies (off by default): toggle, Kokoro voice, playback speed.
    const listenToggleRow = el("label", "settings-row settings-voice-listen-toggle");
    const listenToggleLines = el("span", "settings-row-lines");
    listenToggleLines.append(
      el("span", "settings-row-label", "Listen to replies"),
      el("span", "settings-row-subtitle", "Show a Listen button under agent replies in Chat."),
    );
    this.listenToggle.type = "checkbox";
    this.listenToggle.id = "voice-listen-enabled";
    this.listenToggle.setAttribute("role", "switch");
    this.listenToggle.setAttribute("aria-label", "Listen to replies");
    this.listenToggle.onchange = () => { void this.toggleListen(this.listenToggle.checked); };
    listenToggleRow.append(listenToggleLines, this.listenToggle);
    const listenCard = el("div", "settings-group");
    listenCard.append(listenToggleRow, this.listenVoiceRow, this.listenSpeedRow);
    const listenSection = section(
      "LISTEN TO REPLIES",
      listenCard,
      "Uses your OpenRouter key: about $0.002 per reply with Kokoro. Without a key, you can choose the free device voice for a reply.",
    );

    this.dictionary.id = "voice-dictionary"; this.dictionary.rows = 4; this.dictionary.spellcheck = false;
    this.dictionary.placeholder = "herdr-app, gitmoot, TestFlight\u2026";
    this.dictionary.oninput = () => {
      this.dictionaryDirty = true; clearTimeout(this.dictionaryTimer);
      this.dictionaryTimer = window.setTimeout(() => { void this.saveDictionary(); }, DICTIONARY_DELAY);
    };
    this.dictionary.onblur = () => { if (this.dictionaryDirty) void this.saveDictionary(); };
    const dictionaryCard = el("div", "settings-group"), dictionaryRow = el("div", "settings-voice-field");
    dictionaryRow.append(formField("Personal dictionary", this.dictionary).root); dictionaryCard.append(dictionaryRow);
    const voiceKeyCard = el("div", "settings-group");
    if (voiceKey) voiceKeyCard.append(voiceKey);

    this.root.append(this.error, section("ENGINE", engines), this.openRouter, listenSection,
      section("VOCABULARY", dictionaryCard, "Comma or newline separated. Agent names and their aliases are added automatically."),
      ...(voiceKey ? [section("VOICE KEY", voiceKeyCard)] : []));
    events.voiceSettingsChanged.on(next => this.apply(next));
    this.render();
  }

  async refresh() {
    try { this.apply(await Voice.settings()); }
    catch (error) { this.report(error); }
  }

  /** Go's settings, from a call or an event: what is being typed or saved here stays. */
  private apply(next: VoiceSettings) {
    // Another device's model (account sync), or one this page did not ask for, leaves Custom… only
    // for a preset; one no preset has always shows as custom.
    if (!preset(next.model)) this.customMode = true;
    else if (next.model !== this.modelWrite && next.model !== this.settings?.model) this.customMode = false;
    this.settings = next;
    if (document.activeElement !== this.customInput && !this.modelTimer && resolveModel(this.customInput.value) !== next.model) this.customInput.value = next.model;
    if (document.activeElement !== this.dictionary && !this.dictionaryDirty) this.dictionary.value = next.dictionary;
    this.render();
  }

  private render() {
    const settings = this.settings, engine = this.engine ?? settings?.engine ?? "on_device";
    const summary = voiceSummary(settings && { ...settings, engine });
    this.summarize(summary, summary === "Needs key");
    this.error.textContent = settings?.error ?? ""; this.error.hidden = !settings?.error;
    for (const [value, row] of this.engineRows) {
      row.setAttribute("aria-checked", String(value === engine));
      row.disabled = !settings;
    }
    this.openRouter.hidden = engine !== "openrouter";

    const saved = !!settings?.keySaved, draft = this.keyInput.value;
    this.keyInput.placeholder = saved ? "Saved key \u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022" : "sk-or-v1-\u2026";
    this.reveal.textContent = this.keyInput.type === "password" ? "Show" : "Hide";
    this.reveal.setAttribute("aria-label", this.keyInput.type === "password" ? "Show API key" : "Hide API key");
    this.saveKeyButton.textContent = this.testing ? "Checking\u2026" : "Save & test";
    this.saveKeyButton.disabled = this.testing || !draft.trim() || !settings;
    this.clearKeyButton.hidden = !saved && !draft;
    const label = settings?.keyLabel ? ` (${settings.keyLabel})` : "";
    const status: KeyStatus = this.testing ? null : this.keyStatus ?? (saved && !draft ? { verified: true, text: `Saved key${label}` } : null);
    this.keyStatusLine.replaceChildren();
    if (status) {
      const dot = el("span", "settings-status-dot"); dot.dataset.state = "reachable"; dot.setAttribute("aria-hidden", "true");
      this.keyStatusLine.append(dot, status.text);
    }
    this.keyStatusLine.hidden = !status;
    this.keyStore.textContent = keyStoreText(settings?.keyStore ?? ""); this.keyStore.hidden = !this.keyStore.textContent;

    const model = settings?.model || DEFAULT_MODEL;
    const modelKey = `${model}\0${this.customMode}`;
    if (modelKey !== this.modelKey) { this.modelKey = modelKey; this.renderModel(model); }
    this.customRow.hidden = !this.customMode;

    const listenEnabled = this.listenEnabledPending ?? settings?.listenEnabled ?? false;
    this.listenToggle.checked = listenEnabled;
    this.listenToggle.disabled = !settings;
    this.listenVoiceRow.hidden = !listenEnabled;
    this.listenSpeedRow.hidden = !listenEnabled;
    const listenVoice = resolveListenVoice(settings?.listenVoice ?? DEFAULT_LISTEN_VOICE);
    const listenVoiceKey = `${listenVoice}\0${!!settings}`;
    if (listenVoiceKey !== this.listenVoiceKey) { this.listenVoiceKey = listenVoiceKey; this.renderListenVoice(listenVoice, !settings); }
    const listenSpeed = resolveListenSpeed(settings?.listenSpeed ?? DEFAULT_LISTEN_SPEED);
    const listenSpeedKey = `${listenSpeed}\0${!!settings}`;
    if (listenSpeedKey !== this.listenSpeedKey) { this.listenSpeedKey = listenSpeedKey; this.renderListenSpeed(listenSpeed, !settings); }
  }

  private renderListenVoice(voice: string, disabled: boolean) {
    const choice = el("select", "settings-choice");
    choice.setAttribute("aria-label", "Voice");
    choice.id = "voice-listen-voice";
    choice.disabled = disabled;
    for (const item of LISTEN_VOICES) {
      const option = el("option", "", item.label);
      option.value = item.id;
      choice.append(option);
    }
    choice.value = voice;
    choice.onchange = () => { void this.saveListenVoice(choice.value); };
    const lines = el("span", "settings-row-lines");
    lines.append(el("span", "settings-row-label", "Voice"));
    this.listenVoiceRow.replaceChildren(lines, this.picker(choice));
  }

  private renderListenSpeed(speed: number, disabled: boolean) {
    const choice = el("select", "settings-choice");
    choice.setAttribute("aria-label", "Speed");
    choice.id = "voice-listen-speed";
    choice.disabled = disabled;
    for (const rate of LISTEN_SPEEDS) {
      const option = el("option", "", formatListenSpeed(rate));
      option.value = String(rate);
      choice.append(option);
    }
    choice.value = String(speed);
    choice.onchange = () => { void this.saveListenSpeed(Number(choice.value)); };
    const lines = el("span", "settings-row-lines");
    lines.append(el("span", "settings-row-label", "Speed"));
    this.listenSpeedRow.replaceChildren(lines, this.picker(choice));
  }

  private async toggleListen(enabled: boolean) {
    const seq = ++this.listenEnabledSeq;
    this.listenEnabledPending = enabled;
    this.render();
    try {
      const next = await Voice.setListenEnabled(enabled);
      if (seq === this.listenEnabledSeq) { this.listenEnabledPending = null; this.apply(next); }
    } catch (error) {
      if (seq === this.listenEnabledSeq) { this.listenEnabledPending = null; this.render(); this.report(error); }
    }
  }

  private async saveListenVoice(voice: string) {
    const seq = ++this.listenVoiceSeq;
    try {
      const next = await Voice.setListenVoice(voice);
      if (seq === this.listenVoiceSeq) this.apply(next);
    } catch (error) {
      if (seq === this.listenVoiceSeq) this.report(error);
    }
  }

  private async saveListenSpeed(speed: number) {
    const seq = ++this.listenSpeedSeq;
    try {
      const next = await Voice.setListenSpeed(speed);
      if (seq === this.listenSpeedSeq) this.apply(next);
    } catch (error) {
      if (seq === this.listenSpeedSeq) this.report(error);
    }
  }

  /** The Model row, built again when its choice changes: the picker shows the choice it was made with. */
  private renderModel(model: string) {
    const choice = el("select", "settings-choice"); choice.setAttribute("aria-label", "Model"); choice.id = "voice-openrouter-model";
    for (const { id, name } of MODEL_PRESETS) { const option = el("option", "", name); option.value = id; choice.append(option); }
    const custom = el("option", "", "Custom\u2026"); custom.value = CUSTOM; choice.append(custom);
    const chosen = this.customMode ? undefined : preset(model);
    choice.value = chosen?.id ?? CUSTOM;
    choice.onchange = () => { this.chooseModel(choice.value); };
    const lines = el("span", "settings-row-lines");
    lines.append(el("span", "settings-row-label", "Model"),
      el("span", "settings-row-subtitle", this.customMode ? `Blank restores ${DEFAULT_MODEL}.` : chosen?.detail ?? model));
    this.modelRow.replaceChildren(lines, this.picker(choice));
  }

  private chooseModel(value: string) {
    if (value === CUSTOM) {
      this.customMode = true;
      this.customInput.value = this.settings?.model ?? DEFAULT_MODEL;
      this.render();
      this.customInput.focus();
      return;
    }
    this.customMode = false;
    clearTimeout(this.modelTimer); this.modelTimer = undefined;
    void this.saveModel(value);
  }

  private async commitCustomModel() {
    clearTimeout(this.modelTimer); this.modelTimer = undefined;
    const value = this.customInput.value.trim();
    // Blank restores the default model (Go's SetModel resolves it).
    if (resolveModel(value) === this.settings?.model) return;
    await this.saveModel(value);
  }

  private async saveModel(value: string) {
    const seq = ++this.modelSeq;
    this.modelWrite = resolveModel(value);
    this.render();
    try {
      const next = await Voice.setModel(value);
      if (seq === this.modelSeq) this.apply(next);
    } catch (error) {
      if (seq === this.modelSeq) this.report(error);
    }
  }

  private async chooseEngine(engine: string) {
    if (engine === (this.engine ?? this.settings?.engine)) return;
    const seq = ++this.engineSeq;
    this.engine = engine; this.render();
    try {
      const next = await Voice.setEngine(engine);
      if (seq === this.engineSeq) { this.engine = null; this.apply(next); }
    } catch (error) {
      if (seq === this.engineSeq) { this.engine = null; this.render(); this.report(error); }
    }
  }

  private async saveDictionary() {
    clearTimeout(this.dictionaryTimer); this.dictionaryTimer = undefined;
    const seq = ++this.dictionarySeq, text = this.dictionary.value;
    try {
      const next = await Voice.setDictionary(text);
      if (seq !== this.dictionarySeq) return;
      if (this.dictionary.value === text) this.dictionaryDirty = false;
      this.apply(next);
    } catch (error) {
      if (seq === this.dictionarySeq) { this.dictionaryDirty = false; this.report(error); }
    }
  }

  /** Save & test (VoiceSettingsView.verifyAndSaveKey): Go checks the key with OpenRouter and saves
   *  it only once accepted. A key edited during the check is not the one the answer is about. */
  private async saveKey() {
    const candidate = this.keyInput.value.trim();
    if (!candidate || this.testing || !this.settings) return;
    const gen = ++this.keyGen;
    this.testing = true; this.keyStatus = null; this.keyField.invalid(null); this.render();
    try {
      const next = await Voice.saveKey(candidate);
      if (gen !== this.keyGen) return;
      const label = next.keyLabel ? ` (${next.keyLabel})` : "";
      if (this.keyInput.value.trim() === candidate) {
        this.keyInput.value = "";
        this.keyStatus = { verified: true, text: `Key verified & saved${label}` };
      } else {
        this.keyStatus = { verified: true, text: `Previous key saved${label}. Press Save & test to verify this edited key.` };
      }
      this.testing = false; this.apply(next);
    } catch (error) {
      if (gen !== this.keyGen) return;
      const message = errorText(error);
      this.testing = false;
      this.keyField.invalid(this.keyInput.value.trim() === candidate ? message : `Previous key check failed: ${message}`);
      this.render();
    }
  }

  private async clearKey() {
    const gen = ++this.keyGen;
    // A check in flight saves its key once OpenRouter accepts it: only ClearKey cancels it.
    const checking = this.testing;
    this.testing = false; this.keyStatus = null; this.keyField.invalid(null);
    this.keyInput.value = ""; this.render();
    if (!this.settings?.keySaved && !checking) return;
    try {
      const next = await Voice.clearKey();
      if (gen === this.keyGen) this.apply(next);
    } catch (error) {
      if (gen === this.keyGen) this.keyField.invalid(`Couldn't clear key: ${errorText(error)}`);
    }
  }
}

/** VoiceOpenRouterPreset.resolvedModelID: blank is the default model. */
function resolveModel(value: string) { return value.trim() || DEFAULT_MODEL; }

/** A labelled group of Settings: its label, its card, and the footnote under the card. */
function section(label: string, card: HTMLElement, footer = "") {
  const node = el("section", "settings-section");
  node.append(el("h2", "settings-section-label", label), card);
  if (footer) node.append(el("p", "settings-voice-footer", footer));
  return node;
}

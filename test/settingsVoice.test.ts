// Settings › Voice (src/settingsVoice.ts) against a fake desktop runtime: the engine rows, the
// OpenRouter key's Save & test and Clear, a blank custom model, and the Voice row's summary. A
// minimal fake document stands in for the DOM; Go's Voice methods answer through mygo.call.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { importPage } from "./importPage";
import type { VoiceSettings } from "../src/mygo";
import type { VoiceSettingsPage as Page } from "../src/settingsVoice";

class FakeElement {
  id = ""; className = ""; type = ""; value = ""; placeholder = ""; autocomplete = ""; htmlFor = "";
  hidden = false; disabled = false; spellcheck = true; rows = 0;
  readonly dataset: Record<string, string> = {};
  readonly style = { setProperty() {} };
  onclick: (() => void) | null = null; oninput: (() => void) | null = null; onchange: (() => void) | null = null;
  onblur: (() => void) | null = null; onkeydown: ((event: { key: string; preventDefault(): void }) => void) | null = null;
  children: FakeElement[] = [];
  parent: FakeElement | null = null;
  readonly attributes = new Map<string, string>();
  #text = "";
  readonly classList = {
    add: (c: string) => { this.className += ` ${c}`; },
    contains: (c: string) => this.className.split(" ").includes(c),
    toggle: (c: string, on: boolean) => { this.className = [...this.className.split(" ").filter(x => x !== c), ...(on ? [c] : [])].join(" "); },
  };
  constructor(readonly tagName: string) {}
  get textContent(): string { return this.#text + this.children.map(c => c.textContent).join(""); }
  set textContent(text: string) { this.#text = text; this.children = []; }
  setAttribute(k: string, v: string) { this.attributes.set(k, v); }
  getAttribute(k: string) { return this.attributes.get(k) ?? null; }
  removeAttribute(k: string) { this.attributes.delete(k); }
  append(...nodes: (FakeElement | string)[]) {
    for (const n of nodes) { const node = typeof n === "string" ? text(n) : n; node.remove(); node.parent = this; this.children.push(node); }
  }
  replaceChildren(...nodes: FakeElement[]) { for (const c of this.children) c.parent = null; this.children = []; this.append(...nodes); }
  remove() { if (this.parent) { this.parent.children = this.parent.children.filter(c => c !== this); this.parent = null; } }
  focus() { Reflect.set(fakeDocument, "activeElement", this); }
  /** Every element under this one, depth first. */
  all(): FakeElement[] { return this.children.flatMap(c => [c, ...c.all()]); }
  byID(id: string): FakeElement {
    const found = this.all().find(e => e.id === id);
    if (!found) throw new Error(`no #${id}`);
    return found;
  }
  /** Hidden itself or under a hidden element, inside root. */
  shown(root: FakeElement): boolean {
    for (let node: FakeElement | null = this; node && node !== root; node = node.parent) if (node.hidden) return false;
    return true;
  }
}
function text(value: string) { const node = new FakeElement("#text"); node.textContent = value; return node; }
const fakeDocument = { activeElement: null as FakeElement | null, createElement: (tag: string) => new FakeElement(tag) };

type Listener = (payload: unknown) => void;
const listeners = new Map<string, Set<Listener>>();
type Call = { method: string; args: unknown[] };
let calls: Call[] = [];
/** How Go answers each method; the default is what `answer` builds. */
let answers: Record<string, (...args: unknown[]) => Promise<VoiceSettings>> = {};
let current: VoiceSettings;
const settings = (over: Partial<VoiceSettings> = {}): VoiceSettings =>
  ({ engine: "on_device", model: "google/gemini-3.5-flash-lite", dictionary: "", keySaved: false, keyLabel: "", keyStore: "keychain", error: "", ...over });

const G = globalThis as Record<string, unknown>;
const saved: Record<string, unknown> = {};
let VoiceSettingsPage: typeof Page;
let voiceSummary: (s: VoiceSettings | null) => string;

beforeAll(async () => {
  const globals: Record<string, unknown> = {
    window: globalThis,
    document: fakeDocument,
    navigator: { platform: "Linux", language: "en" },
    mygo: {
      callWith(method: string, args: unknown[]) { return this.call(method, ...args); },
      on: (name: string, listener: Listener) => {
        if (!listeners.has(name)) listeners.set(name, new Set());
        listeners.get(name)!.add(listener);
        return () => listeners.get(name)!.delete(listener);
      },
      once: () => () => {},
      call: (method: string, ...args: unknown[]) => {
        calls.push({ method, args });
        const answer = answers[method];
        return answer ? answer(...args) : Promise.resolve(current);
      },
    },
  };
  for (const [key, value] of Object.entries(globals)) { saved[key] = G[key]; G[key] = value; }
  ({ VoiceSettingsPage, voiceSummary } = await importPage(() => import("../src/settingsVoice")));
});

afterAll(() => {
  for (const [key, value] of Object.entries(saved)) G[key] = value;
});

beforeEach(() => { calls = []; answers = {}; current = settings(); fakeDocument.activeElement = null; listeners.get("voice-settings:changed")?.clear(); });

const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

/** A page read from Go's `start`, with what it summarised and reported. */
async function open(start: VoiceSettings) {
  current = start;
  const summary: string[] = [], reported: unknown[] = [];
  const page = new VoiceSettingsPage(error => reported.push(error), value => summary.push(value),
    select => select, () => document.createElement("span"), null);
  await page.refresh(); await settle();
  const root = page.root as unknown as FakeElement;
  const openRouter = () => root.byID("voice-openrouter-key").shown(root);
  return { page, root, summary, reported, openRouter, last: () => summary.at(-1) };
}
function type(input: FakeElement, value: string) { input.value = value; input.oninput?.(); }
const methods = () => calls.map(call => call.method);

test("choosing OpenRouter saves the engine and shows the OpenRouter section; On-device hides it", async () => {
  const { root, openRouter, last } = await open(settings());
  expect(openRouter()).toBe(false);
  expect(root.byID("voice-engine-on_device").getAttribute("aria-checked")).toBe("true");

  answers["Voice.SetEngine"] = async engine => (current = settings({ engine: engine as string }));
  root.byID("voice-engine-openrouter").onclick!();
  await settle();
  expect(calls).toContainEqual({ method: "Voice.SetEngine", args: ["openrouter"] });
  expect(openRouter()).toBe(true);
  expect(root.byID("voice-engine-openrouter").getAttribute("aria-checked")).toBe("true");
  expect(last()).toBe("Needs key");

  root.byID("voice-engine-on_device").onclick!();
  await settle();
  expect(calls).toContainEqual({ method: "Voice.SetEngine", args: ["on_device"] });
  expect(openRouter()).toBe(false);
  expect(last()).toBe("On-device");
});

test("an engine Go refuses goes back to the saved one and the error is reported", async () => {
  const { root, openRouter, reported } = await open(settings());
  answers["Voice.SetEngine"] = () => Promise.reject(new Error("voice.json is read-only"));
  root.byID("voice-engine-openrouter").onclick!();
  await settle();
  expect(openRouter()).toBe(false);
  expect(reported.map(String)).toEqual(["Error: voice.json is read-only"]);
});

test("Save & test reads Checking… while OpenRouter checks, then Key verified & saved with the key's label", async () => {
  const { root, last } = await open(settings({ engine: "openrouter" }));
  const input = root.byID("voice-openrouter-key"), save = root.byID("voice-key-test"), status = root.byID("voice-key-status");
  expect(last()).toBe("Needs key");
  type(input, "  sk-or-v1-abc  ");
  const check = Promise.withResolvers<VoiceSettings>();
  answers["Voice.SaveKey"] = () => check.promise;
  save.onclick!();
  await settle();
  expect(calls).toContainEqual({ method: "Voice.SaveKey", args: ["sk-or-v1-abc"] });
  expect(save.textContent).toBe("Checking\u2026");
  expect(save.disabled).toBe(true);

  check.resolve(settings({ engine: "openrouter", keySaved: true, keyLabel: "laptop" }));
  await settle();
  expect(save.textContent).toBe("Save & test");
  expect(status.hidden).toBe(false);
  expect(status.textContent).toBe("Key verified & saved (laptop)");
  // The key is never shown back: the field is emptied, its placeholder says one is saved.
  expect(input.value).toBe("");
  expect(input.placeholder).toStartWith("Saved key");
  expect(last()).toBe("OpenRouter");
});

test("Clear while the first key is checked cancels the check in Go", async () => {
  const { root } = await open(settings({ engine: "openrouter" }));
  const input = root.byID("voice-openrouter-key"), save = root.byID("voice-key-test"), clear = root.byID("voice-key-clear");
  type(input, "sk-or-v1-abc");
  const check = Promise.withResolvers<VoiceSettings>();
  answers["Voice.SaveKey"] = () => check.promise;
  answers["Voice.ClearKey"] = async () => (current = settings({ engine: "openrouter" }));
  save.onclick!();
  await settle();
  clear.onclick!();
  await settle();
  expect(methods()).toContain("Voice.ClearKey");
  check.resolve(settings({ engine: "openrouter" }));
  await settle();
  expect(input.value).toBe("");
});

test("Enter in the key field submits it", async () => {
  const { root } = await open(settings({ engine: "openrouter" }));
  const input = root.byID("voice-openrouter-key");
  type(input, "sk-or-v1-abc");
  input.onkeydown!({ key: "Enter", preventDefault() {} });
  await settle();
  expect(methods()).toContain("Voice.SaveKey");
});

test("a key OpenRouter refuses shows Go's sentence and is not saved", async () => {
  const { root, last } = await open(settings({ engine: "openrouter" }));
  const input = root.byID("voice-openrouter-key");
  type(input, "sk-or-v1-bad");
  answers["Voice.SaveKey"] = () => Promise.reject(new Error("OpenRouter rejected this key. Check it and try again."));
  root.byID("voice-key-test").onclick!();
  await settle();
  const error = root.all().find(e => e.classList.contains("form-field-error"));
  expect(error?.textContent).toBe("OpenRouter rejected this key. Check it and try again.");
  expect(error?.hidden).toBe(false);
  expect(root.byID("voice-key-status").hidden).toBe(true);
  expect(root.byID("voice-key-test").textContent).toBe("Save & test");
  expect(input.value).toBe("sk-or-v1-bad");
  expect(last()).toBe("Needs key");
});

test("a stored key reads Saved key; Clear removes it", async () => {
  const { root, last } = await open(settings({ engine: "openrouter", keySaved: true, keyStore: "memory" }));
  const status = root.byID("voice-key-status"), clear = root.byID("voice-key-clear");
  expect(status.textContent).toBe("Saved key");
  expect(root.all().find(e => e.classList.contains("settings-voice-key-store"))?.textContent).toBe("Kept until herdrup quits: this computer has no keychain.");
  expect(clear.hidden).toBe(false);
  answers["Voice.ClearKey"] = async () => (current = settings({ engine: "openrouter" }));
  clear.onclick!();
  await settle();
  expect(methods()).toContain("Voice.ClearKey");
  expect(status.hidden).toBe(true);
  expect(clear.hidden).toBe(true);
  expect(last()).toBe("Needs key");
});

test("Clear with only a typed key empties the field without calling Go", async () => {
  const { root } = await open(settings({ engine: "openrouter" }));
  const input = root.byID("voice-openrouter-key"), clear = root.byID("voice-key-clear");
  expect(clear.hidden).toBe(true);
  type(input, "sk-or-v1-abc");
  expect(clear.hidden).toBe(false);
  clear.onclick!();
  await settle();
  expect(input.value).toBe("");
  expect(methods()).not.toContain("Voice.ClearKey");
});

test("a blank custom model ID restores the default model", async () => {
  const { root } = await open(settings({ engine: "openrouter", model: "google/gemini-3.8-flash" }));
  const model = () => root.byID("voice-openrouter-model");
  expect(root.byID("voice-custom-model-field").shown(root)).toBe(false);
  model().value = "__custom__"; model().onchange!();
  const custom = root.byID("voice-custom-model-field");
  expect(custom.shown(root)).toBe(true);
  expect(custom.value).toBe("google/gemini-3.8-flash");
  expect(root.all().some(e => e.textContent === "Blank restores google/gemini-3.5-flash-lite.")).toBe(true);

  answers["Voice.SetModel"] = async m => (current = settings({ engine: "openrouter", model: (m as string) || "google/gemini-3.5-flash-lite" }));
  custom.value = "   "; custom.onchange!();
  await settle();
  expect(calls).toContainEqual({ method: "Voice.SetModel", args: [""] });
  // Still editing a custom ID: the field stays blank and open.
  expect(custom.value).toBe("   ");
  expect(root.byID("voice-custom-model-field").shown(root)).toBe(true);
});

test("the Voice row's summary: On-device, OpenRouter, or Needs key", () => {
  expect(voiceSummary(null)).toBe("");
  expect(voiceSummary(settings())).toBe("On-device");
  expect(voiceSummary(settings({ engine: "openrouter", keySaved: true }))).toBe("OpenRouter");
  expect(voiceSummary(settings({ engine: "openrouter" }))).toBe("Needs key");
});

test("settings synced from the iPhone update the open page", async () => {
  const { root, openRouter, last } = await open(settings());
  for (const listener of listeners.get("voice-settings:changed") ?? []) listener(settings({ engine: "openrouter", keySaved: true, dictionary: "gitmoot" }));
  expect(openRouter()).toBe(true);
  expect(last()).toBe("OpenRouter");
  expect(root.byID("voice-dictionary").value).toBe("gitmoot");
});

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { FakeDocument, FakeElement } from "./fakeDom";
import { importPage } from "./importPage";
import type { ComposerDictation as DictationClass } from "../src/dictation";

type Listener = (payload: unknown) => void;
const listeners = new Map<string, Set<Listener>>();
const calls: { method: string; args: unknown[] }[] = [];
let startEngine = "openrouter";
let finishPromise: Promise<unknown> = Promise.resolve({ text: "", final: true });

const G = globalThis as Record<string, unknown>;
const saved: Record<string, unknown> = {};
let doc: FakeDocument;
let ComposerDictation: typeof DictationClass;
let mergeDictationDraft: (base: string, transcript: string) => string;

function emit(name: string, payload: unknown) {
  for (const listener of [...(listeners.get(name) ?? [])]) listener(payload);
}

async function flush() {
  await new Promise(resolve => setTimeout(resolve, 0));
}

beforeAll(async () => {
  doc = new FakeDocument();
  const create = doc.createElement.bind(doc);
  doc.createElement = ((tag: string) => {
    const el = create(tag);
    if (tag === "canvas") Reflect.set(el, "getContext", () => null);
    return el;
  }) as typeof doc.createElement;
  const globals: Record<string, unknown> = {
    window: globalThis,
    document: doc,
    navigator: { language: "en-US" },
    getComputedStyle: () => ({ getPropertyValue: () => "#000" }),
    HTMLElement: FakeElement,
    HTMLInputElement: FakeElement,
    Node: FakeElement,
    IntersectionObserver: class { observe() {} disconnect() {} },
    ResizeObserver: class { observe() {} disconnect() {} },
    mygo: {
      callWith(method: string, args: unknown[]) { return this.call(method, ...args); },
      on: (name: string, listener: Listener) => {
        if (!listeners.has(name)) listeners.set(name, new Set());
        listeners.get(name)!.add(listener);
        return () => listeners.get(name)?.delete(listener);
      },
      once: () => () => {},
      call: (method: string, ...args: unknown[]) => {
        calls.push({ method, args });
        if (method === "Dictation.Start") return Promise.resolve(startEngine);
        if (method === "Dictation.Finish") return finishPromise;
        return Promise.resolve(undefined);
      },
    },
  };
  for (const [key, value] of Object.entries(globals)) { saved[key] = G[key]; G[key] = value; }
  const mod = await importPage(() => import("../src/dictation"));
  ComposerDictation = mod.ComposerDictation;
  mergeDictationDraft = mod.mergeDictationDraft;
  // The module is shared by every test file in the run: voiceKey.test.ts leaves a word list that
  // reads its own, since removed, localStorage, and no dictation here would start.
  mod.setDictationTerms(() => []);
});

afterAll(() => {
  for (const [key, value] of Object.entries(saved)) G[key] = value;
});

beforeEach(() => {
  calls.length = 0;
  startEngine = "openrouter";
  finishPromise = Promise.resolve({ text: "", final: true });
});

/** Presses Escape at an element, as a browser does at the focused one (the body with none). */
function pressEscape(target: FakeElement) {
  const event = Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), { key: "Escape" });
  target.dispatchEvent(event);
  return event;
}

function makeComposer(initialDraft = "") {
  const input = doc.createElement("textarea");
  input.value = initialDraft;
  doc.body.append(input);
  let changes = 0;
  const dictation = new ComposerDictation(
    input as unknown as HTMLTextAreaElement,
    () => { changes++; },
    () => {},
  );
  doc.body.append(dictation.strip as unknown as typeof input, dictation.button as unknown as typeof input);
  return { input, dictation, changes: () => changes };
}

describe("mergeDictationDraft", () => {
  test("merges partials and finals after the existing draft without duplicating spaces", () => {
    expect(mergeDictationDraft("", "hello world")).toBe("hello world");
    expect(mergeDictationDraft("Hey", "check the logs")).toBe("Hey check the logs");
    expect(mergeDictationDraft("Hey ", "check the logs")).toBe("Hey check the logs");
    expect(mergeDictationDraft("Line 1\n", "line 2")).toBe("Line 1\nline 2");
    expect(mergeDictationDraft("Hey", "")).toBe("Hey");
    expect(mergeDictationDraft("Hey", "   ")).toBe("Hey");
    expect(mergeDictationDraft("", "  trimmed  ")).toBe("trimmed");
  });
});

describe("ComposerDictation live partials", () => {
  test("shows live partials while recording, updates as words arrive, and replaces with final while keeping draft", async () => {
    const { input, dictation } = makeComposer("Hey");
    dictation.start();
    await flush();
    const token = calls.find(c => c.method === "Dictation.Start")?.args[0] as string;
    expect(typeof token).toBe("string");

    emit("dictation:changed", { token, state: "recording", level: 0.4 });
    expect(input.hidden).toBe(false);
    expect(input.value).toBe("Hey");

    emit("dictation:changed", { token, state: "recording", text: "check the" });
    expect(input.value).toBe("Hey check the");

    emit("dictation:changed", { token, state: "recording", text: "check the logs" });
    expect(input.value).toBe("Hey check the logs");

    const finish = Promise.withResolvers<unknown>();
    finishPromise = finish.promise;
    dictation.button.click();
    await flush();

    emit("dictation:changed", { token, state: "transcribing" });
    expect(input.value).toBe("Hey check the logs");
    expect(dictation.button.getAttribute("aria-label")).toBe("Cancel transcription");

    // Late partial while finishing is ignored; final replaces the partial.
    emit("dictation:changed", { token, state: "recording", text: "stale partial" });
    expect(input.value).toBe("Hey check the logs");

    emit("dictation:changed", { token, state: "final", text: "Check the logs." });
    expect(input.value).toBe("Hey Check the logs.");

    emit("dictation:changed", { token, state: "stopped" });
    finish.resolve({ text: "Check the logs.", final: true });
    await flush();

    expect(dictation.busy).toBe(false);
    expect(input.value).toBe("Hey Check the logs.");
    dictation.dispose();
  });

  test("reveals an empty composer as soon as the first live partial arrives", async () => {
    const { input, dictation } = makeComposer("");
    dictation.start();
    await flush();
    const token = calls.find(c => c.method === "Dictation.Start")?.args[0] as string;

    emit("dictation:changed", { token, state: "recording", level: 0.2 });
    expect(input.hidden).toBe(true);

    emit("dictation:changed", { token, state: "recording", text: "hello" });
    expect(input.hidden).toBe(false);
    expect(input.value).toBe("hello");

    dictation.dispose();
  });

  test.each(["field", "microphone", "body"])("Escape at the %s cancels: the partial goes and the existing draft stays", async at => {
    const { input, dictation } = makeComposer("Keep this");
    dictation.start();
    await flush();
    const token = calls.find(c => c.method === "Dictation.Start")?.args[0] as string;

    emit("dictation:changed", { token, state: "recording", text: "temporary words" });
    expect(input.value).toBe("Keep this temporary words");

    pressEscape(at === "field" ? input : at === "microphone" ? dictation.button as unknown as FakeElement : doc.body);
    await flush();

    expect(dictation.busy).toBe(false);
    expect(input.value).toBe("Keep this");
    expect(calls.some(c => c.method === "Dictation.Stop" && c.args[0] === token)).toBe(true);
    dictation.dispose();
  });

  test("Escape that closes the Chat tools panel keeps the dictation and its words", async () => {
    const { ChatTools } = await importPage(() => import("../src/chatTools"));
    const { input, dictation } = makeComposer("Keep this");
    const root = doc.createElement("div");
    Reflect.set(root.style, "removeProperty", () => {});
    const tools = new ChatTools({
      changed() {}, jump() {}, latest() {}, reuse() {},
      earlier: async () => false,
      read: async () => { throw new Error("no file here"); },
      terminalView: { element: doc.createElement("div"), selectTerminal: async () => {} } as never,
    }, { token: "pane" } as never, root as unknown as HTMLElement);
    const panel = tools.element as unknown as FakeElement;
    doc.body.append(panel);
    tools.toggle();
    expect(panel.hidden).toBe(false);

    dictation.start();
    await flush();
    const token = calls.find(c => c.method === "Dictation.Start")?.args[0] as string;
    emit("dictation:changed", { token, state: "recording", text: "dictated words" });

    pressEscape(panel.querySelector("button")!);
    await flush();
    expect(panel.hidden).toBe(true);
    expect(dictation.busy).toBe(true);
    expect(input.value).toBe("Keep this dictated words");

    dictation.dispose();
    tools.dispose();
    panel.remove();
  });

  test("Escape with a modal dialog open is left to the dialog", async () => {
    const { input, dictation } = makeComposer("Keep this");
    const dialog = doc.createElement("dialog"), button = doc.createElement("button");
    dialog.append(button);
    doc.body.append(dialog);
    dialog.showModal();
    dictation.start();
    await flush();
    const token = calls.find(c => c.method === "Dictation.Start")?.args[0] as string;
    emit("dictation:changed", { token, state: "recording", text: "dictated words" });

    // The body has the focus once the dialog's focused control is disabled or removed. A browser
    // keeps a dialog open when the key is taken (preventDefault).
    for (const target of [button, doc.body]) expect(pressEscape(target).defaultPrevented).toBe(false);
    await flush();
    expect(dictation.busy).toBe(true);
    expect(input.value).toBe("Keep this dictated words");

    dictation.dispose();
    dialog.remove();
  });

  test("cancelling an OpenRouter upload in flight removes the unfinalized preview and keeps the draft", async () => {
    const { input, dictation } = makeComposer("Draft");
    dictation.start();
    await flush();
    const token = calls.find(c => c.method === "Dictation.Start")?.args[0] as string;

    emit("dictation:changed", { token, state: "recording", text: "live preview" });
    expect(input.value).toBe("Draft live preview");

    const finish = Promise.withResolvers<unknown>();
    finishPromise = finish.promise;
    dictation.button.click(); // ends capture -> transcribing
    await flush();
    emit("dictation:changed", { token, state: "transcribing" });

    dictation.button.click(); // cancels OpenRouter upload
    await flush();

    expect(dictation.busy).toBe(false);
    expect(input.value).toBe("Draft");
    finish.resolve({ text: "", final: false });
    await flush();
    dictation.dispose();
  });

  test("an OpenRouter error after live partials restores the existing draft", async () => {
    const { input, dictation } = makeComposer("Draft");
    dictation.start();
    await flush();
    const token = calls.find(c => c.method === "Dictation.Start")?.args[0] as string;

    emit("dictation:changed", { token, state: "recording", text: "live preview" });
    expect(input.value).toBe("Draft live preview");

    emit("dictation:changed", { token, state: "error", error: "Your OpenRouter account is out of credits." });
    await flush();

    expect(dictation.busy).toBe(false);
    expect(input.value).toBe("Draft");
    dictation.dispose();
  });
});

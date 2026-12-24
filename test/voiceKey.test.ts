// The voice key's command capture (src/voiceKey.ts) against a fake desktop runtime: what a
// capture decides comes from the speech helper's finished transcript, not its last partial.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { importPage } from "./importPage";
import type { AgentTarget, DictationResult } from "../src/mygo";

type Listener = (payload: unknown) => void;
type Opened = { target: AgentTarget; draft?: { text: string; send: boolean } };
const listeners = new Map<string, Set<Listener>>();
let finished: DictationResult = { text: "", final: false };
/** Resolved with the arguments of the next Dictation.Start call. */
let started = Promise.withResolvers<unknown[]>();
/** Resolved with what the host was asked to open next. */
let opened = Promise.withResolvers<Opened>();

const G = globalThis as Record<string, unknown>;
const saved: Record<string, unknown> = {};

function emit(name: string, payload: unknown) {
  for (const listener of listeners.get(name) ?? []) listener(payload);
}

beforeAll(async () => {
  const globals: Record<string, unknown> = {
    window: globalThis,
    document: { hasFocus: () => false, addEventListener() {}, removeEventListener() {} },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    mygo: {
      callWith(method: string, args: unknown[]) { return this.call(method, ...args); },
      on: (name: string, listener: Listener) => {
        if (!listeners.has(name)) listeners.set(name, new Set());
        listeners.get(name)!.add(listener);
        return () => listeners.get(name)!.delete(listener);
      },
      once: () => () => {},
      call: (method: string, ...args: unknown[]) => {
        if (method === "Dictation.Start") started.resolve(args);
        return Promise.resolve(method === "Dictation.Finish" ? finished : undefined);
      },
    },
  };
  for (const [key, value] of Object.entries(globals)) { saved[key] = G[key]; G[key] = value; }
  const voiceKey = await importPage(() => import("../src/voiceKey"));
  voiceKey.initVoiceKey({
    roster: () => ({ machineID: "m", session: "", agents: [{ paneID: "pane-alpha", name: "alpha", title: "" }] }),
    guest: () => false,
    open: (target, draft) => { opened.resolve({ target, draft }); },
  });
});

afterAll(() => {
  for (const [key, value] of Object.entries(saved)) G[key] = value;
});

/** One capture: the key pressed, the helper's last partial `partial`, the key pressed again with
 *  the helper finishing as `result`. */
async function capture(partial: string, result: DictationResult): Promise<Opened> {
  started = Promise.withResolvers();
  opened = Promise.withResolvers();
  emit("voiceKey:pressed", true);
  const [token] = await started.promise;
  expect(typeof token).toBe("string");
  emit("dictation:changed", { token, state: "recording", text: partial });
  finished = result;
  emit("voiceKey:pressed", true);
  return opened.promise;
}

const alpha: AgentTarget = { machineID: "m", session: "", paneID: "pane-alpha" };

test("Done decides on the speech said after the last partial, settled", async () => {
  // The helper's last partial lags the speech: "press enter" arrives only with its final.
  const result = await capture("tell alpha run the tests", { text: "tell alpha run the tests press enter", final: true });
  expect(result).toEqual({ target: alpha, draft: { text: "run the tests", send: true } });
});

test("a transcript the helper did not finish in time is never sent", async () => {
  const result = await capture("tell alpha run the tests", { text: "tell alpha run the tests press enter", final: false });
  expect(result).toEqual({ target: alpha, draft: { text: "run the tests", send: false } });
});

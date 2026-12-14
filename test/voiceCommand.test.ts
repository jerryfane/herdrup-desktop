// herdrup iOS HerdrKitTests (VoiceCommandParserTests, VoiceCommandDecisionTests,
// VoiceCommandFuzzTests, AgentNameMatcherTests) against the TypeScript port.
import { describe, expect, test } from "bun:test";
import {
  AgentNameMatcher, NO_AGENTS_NOTICE, VoiceAgentAliases, VoiceCommandDecider, VoiceCommandParser, composeDictation,
  decideVoiceKey, noticeText, resolveVoiceCommand, voiceAgent, voiceTellComposer,
  type AgentMatchResult, type AliasStorage, type VoiceCommand, type VoiceCommandAction, type VoiceCommandPolicy,
  type VoiceCommandResolution, type VoiceCommandScope, type VoiceCommandSurface,
} from "../src/voiceCommand";

const names = ["enyo", "jarvis", "fleetup", "herdr", "herdr-app", "shrincs", "noted", "phobos", "agy", "llm-opt", "agent-2", "agent-3"];

function rosterMatcher(aliases: Record<string, string[]> = {}) {
  return new AgentNameMatcher(names.map(name => voiceAgent(`pane-${name}`, name, aliases[name] ?? [])));
}
const twins = () => new AgentNameMatcher([voiceAgent("a", "agent-2"), voiceAgent("b", "agent-3")]);

function matched(result: AgentMatchResult, spoken: string) {
  if (result.kind !== "match") throw new Error(`${spoken} -> ${JSON.stringify(result)}`);
  return result.match;
}

describe("AgentNameMatcher", () => {
  function expectMatch(spoken: string, expected: string, matcher = rosterMatcher()) {
    const match = matched(matcher.match(spoken), spoken);
    expect(match.agent.name, spoken).toBe(expected);
    expect(match.score).toBeGreaterThanOrEqual(AgentNameMatcher.acceptThreshold);
  }
  function expectNoMatch(spoken: string) {
    expect(rosterMatcher().match(spoken), spoken).toEqual({ kind: "none" });
  }

  test("exact names ignoring case and separators", () => {
    expectMatch("Jarvis", "jarvis");
    expectMatch("HERDR", "herdr");
    expectMatch("herdr app", "herdr-app");
    expectMatch("herdr_app", "herdr-app");
    expectMatch("herdr.app", "herdr-app");
    expectMatch("LLM opt", "llm-opt");
  });

  test("speech-to-text misspellings", () => {
    expectMatch("Anio", "enyo");
    expectMatch("Enio", "enyo");
    expectMatch("Fleet up", "fleetup");
    expectMatch("Herder", "herdr");
    expectMatch("Herder app", "herdr-app");
    expectMatch("Shrinks", "shrincs");
    expectMatch("Noted", "noted");
    expectMatch("Fobos", "phobos");
    expectMatch("Phoebus", "phobos");
    expectMatch("a g y", "agy");
  });

  test("filler words, spelled letters and numbers", () => {
    expectMatch("the jarvis", "jarvis");
    expectMatch("jarvis agent", "jarvis");
    expectMatch("l l m opt", "llm-opt");
    expectMatch("agent two", "agent-2");
    expectMatch("agent 3", "agent-3");
    expectMatch("agent three", "agent-3");
  });

  test("diacritics fold and apostrophes join", () => {
    expectMatch("Énÿo", "enyo");
    expectMatch("jarvis\u2019s", "jarvis");
  });

  test("a user alias wins", () => {
    const withAlias = rosterMatcher({ fleetup: ["the fleet"], agy: ["antigravity"] });
    expectMatch("antigravity", "agy", withAlias);
    expectMatch("fleet", "fleetup", withAlias);
    expect(withAlias.score("antigravity", withAlias.agents[8]!)?.matchedForm).toBe("antigravity");
  });

  test("a federated bare name is a spoken form", () => {
    const matcher = new AgentNameMatcher([voiceAgent("p1", "studio/jarvis")]);
    expect(matched(matcher.match("jarvis"), "jarvis").agent.id).toBe("p1");
  });

  test("close candidates are ambiguous", () => {
    const result = twins().match("agent");
    if (result.kind !== "ambiguous") throw new Error(`expected ambiguity, got ${JSON.stringify(result)}`);
    expect(new Set(result.matches.map(match => match.agent.id))).toEqual(new Set(["a", "b"]));

    const sameName = new AgentNameMatcher([voiceAgent("local", "jarvis"), voiceAgent("remote", "studio/jarvis")]);
    expect(sameName.match("jarvis").kind).toBe("ambiguous");

    // A near tie, not an exact one: still too close to pick.
    const siblings = new AgentNameMatcher([voiceAgent("app", "herdr-app"), voiceAgent("ios", "herdr-ios")]);
    const near = siblings.match("herdr iop");
    if (near.kind !== "ambiguous") throw new Error(`a near tie must not guess, got ${JSON.stringify(near)}`);
    expect(new Set(near.matches.map(match => match.agent.id))).toEqual(new Set(["app", "ios"]));
    expect(near.matches[0]!.score).not.toBe(near.matches[1]!.score);
  });

  test("an ambiguity offers at most four candidates, best first then by name", () => {
    const many = new AgentNameMatcher(["agent-5", "agent-1", "agent-4", "agent-2", "agent-3"].map(name => voiceAgent(name, name)));
    const result = many.match("agent");
    if (result.kind !== "ambiguous") throw new Error(JSON.stringify(result));
    expect(result.matches.map(match => match.agent.name)).toEqual(["agent-1", "agent-2", "agent-3", "agent-4"]);
  });

  test("short names need an exact match", () => {
    const matcher = new AgentNameMatcher([voiceAgent("x", "ox"), voiceAgent("y", "agy")]);
    expect(matcher.score("ax", matcher.agents[0]!)?.score).toBe(0);
    expect(matched(matcher.match("ox"), "ox").agent.id).toBe("x");
  });

  test("three-letter names never match by sound", () => {
    for (const spoken of ["ago", "Aggie", "agee"]) expectNoMatch(spoken);
    expectMatch("Aggie", "agy", rosterMatcher({ agy: ["aggie"] }));
  });

  test("unrelated words stay below threshold", () => {
    for (const spoken of ["me about the bug", "the file", "banana", "settings", "", "the"]) expectNoMatch(spoken);
  });

  test("score is symmetric in case and bounded", () => {
    const agent = voiceAgent("p", "fleetup");
    const matcher = new AgentNameMatcher([agent]);
    for (const spoken of ["FLEETUP", "fleet up", "Fleet-Up", "zzz", ""]) {
      const score = matcher.score(spoken, agent)?.score ?? 0;
      expect(score, spoken).toBeGreaterThanOrEqual(0);
      expect(score, spoken).toBeLessThanOrEqual(1);
    }
    expect(matcher.score("FLEETUP", agent)?.score).toBe(1);
  });

  test("edit distance", () => {
    expect(AgentNameMatcher.editDistance("kitten", "sitting")).toBe(3);
    expect(AgentNameMatcher.editDistance("", "abc")).toBe(3);
    expect(AgentNameMatcher.editDistance("herdr", "herdr")).toBe(0);
  });
});

describe("VoiceCommandParser", () => {
  const dictation = (text: string): VoiceCommand => ({ kind: "dictation", text });
  const submit = (text: string): VoiceCommand => ({ kind: "submit", text });
  const open = (agentQuery: string): VoiceCommand => ({ kind: "open", agentQuery });
  const tell = (agentQuery: string, message: string, submits: boolean): VoiceCommand => ({ kind: "tell", agentQuery, message, submit: submits });
  const cancel: VoiceCommand = { kind: "cancel" };

  test("parser table", () => {
    const table: [string, VoiceCommand][] = [
      // Trailing "press enter" sends the dictation; nothing else does.
      ["fix the failing test press enter", submit("fix the failing test")],
      ["Fix the failing test. Press enter.", submit("Fix the failing test.")],
      ["ship it, PRESS ENTER!", submit("ship it")],
      ["press enter", submit("")],
      ["Press Enter.", submit("")],
      ["fix the failing test and send", dictation("fix the failing test and send")],
      ["fix the failing test hit enter", dictation("fix the failing test hit enter")],
      ["press enter to continue", dictation("press enter to continue")],
      ["then press enter twice", dictation("then press enter twice")],
      // Cancel is standalone only.
      ["cancel", cancel],
      ["Cancel.", cancel],
      ["clear", cancel],
      ["Clear that", cancel],
      ["never mind", cancel],
      ["okay cancel", cancel],
      ["cancel press enter", cancel],
      ["cancel the build", dictation("cancel the build")],
      ["clear the cache and rerun", dictation("clear the cache and rerun")],
      // Open.
      ["open jarvis", open("jarvis")],
      ["Open Herder app.", open("Herder app.")],
      ["okay, open the jarvis", open("the jarvis")],
      ["go to fleet up", open("fleet up")],
      ["switch to agent two", open("agent two")],
      ["show enyo", open("enyo")],
      ["open", dictation("open")],
      ["open the file in the left pane now", dictation("open the file in the left pane now")],
      ["go fleet up", dictation("go fleet up")],
      // Tell (first interpretation).
      ["tell jarvis to run the tests", tell("jarvis", "run the tests", false)],
      ["tell jarvis run the tests press enter", tell("jarvis", "run the tests", true)],
      ["Tell Jarvis, run the tests.", tell("Jarvis", "run the tests.", false)],
      ["ask enyo that the build is green", tell("enyo", "the build is green", false)],
      ["tell", dictation("tell")],
      ["tell jarvis", dictation("tell jarvis")],
      ["tell jarvis press enter", submit("tell jarvis")],
    ];
    for (const [input, expected] of table) expect(VoiceCommandParser.parse(input), input).toEqual(expected);
  });

  test("filler pairs and a trailing please are not part of the command", () => {
    expect(VoiceCommandParser.parse("could you open jarvis please")).toEqual(open("jarvis"));
    expect(VoiceCommandParser.parse("hey can you cancel")).toEqual(cancel);
    expect(VoiceCommandParser.parse("please")).toEqual(dictation("please"));
    expect(VoiceCommandParser.parse("")).toEqual(dictation(""));
  });

  test("tell offers every split with marker splits first", () => {
    const splits = VoiceCommandParser.interpretations("tell herder app to rebase now");
    expect(splits[0]).toEqual(tell("herder app", "rebase now", false));
    expect(splits).toContainEqual(tell("herder", "app to rebase now", false));
    expect(splits).not.toContainEqual(tell("herder app", "to rebase now", false));
    for (const split of splits) {
      if (split.kind !== "tell") continue;
      expect(split.agentQuery).not.toBe("");
      expect(split.message).not.toBe("");
    }
  });
});

describe("resolveVoiceCommand", () => {
  const matcher = rosterMatcher();
  const resolve = (transcript: string) => resolveVoiceCommand(transcript, matcher);
  function resolvedTell(transcript: string) {
    const resolution = resolve(transcript);
    if (resolution.kind !== "tell") throw new Error(`${transcript} -> ${JSON.stringify(resolution)}`);
    return resolution;
  }
  function resolvedOpen(transcript: string) {
    const resolution = resolve(transcript);
    if (resolution.kind !== "open") throw new Error(`${transcript} -> ${JSON.stringify(resolution)}`);
    return resolution.match;
  }

  test("open resolves fuzzy names", () => {
    expect(resolvedOpen("open herder app").agent.id).toBe("pane-herdr-app");
    expect(resolvedOpen("open l l m opt").agent.id).toBe("pane-llm-opt");
    expect(resolvedOpen("Open Anio.").agent.id).toBe("pane-enyo");
  });

  test("tell picks the split that names an agent", () => {
    const fleet = resolvedTell("tell fleet up rerun CI press enter");
    expect([fleet.match.agent.id, fleet.message, fleet.submit]).toEqual(["pane-fleetup", "rerun CI", true]);
    const agent2 = resolvedTell("tell agent two hello there");
    expect([agent2.match.agent.id, agent2.message, agent2.submit]).toEqual(["pane-agent-2", "hello there", false]);
  });

  test("tell keeps ignored name words in the message", () => {
    for (const [transcript, message, submits] of [
      ["tell Jarvis terminal crashed again press enter", "terminal crashed again", true],
      ["tell Jarvis chat is down press enter", "chat is down", true],
      ["ask jarvis now what failed", "now what failed", false],
    ] as const) {
      const resolution = resolvedTell(transcript);
      expect([resolution.match.agent.id, resolution.message, resolution.submit], transcript).toEqual(["pane-jarvis", message, submits]);
    }
  });

  test("a to/that marker split beats a shorter name", () => {
    for (const [transcript, message, submits] of [
      ["tell the jarvis agent to deploy press enter", "deploy", true],
      ["tell jarvis's agent to check press enter", "check", true],
      ["ask the jarvis agent that the build failed", "the build failed", false],
    ] as const) {
      const resolution = resolvedTell(transcript);
      expect([resolution.match.agent.id, resolution.message, resolution.submit], transcript).toEqual(["pane-jarvis", message, submits]);
    }
  });

  test("negatives stay dictation", () => {
    const cases: [string, VoiceCommandResolution][] = [
      ["tell me about the bug", { kind: "noAgent", query: "me" }],
      ["open the file", { kind: "noAgent", query: "the file" }],
      ["refactor the parser", { kind: "dictation", text: "refactor the parser" }],
      ["refactor the parser press enter", { kind: "submit", text: "refactor the parser" }],
      ["press enter", { kind: "submit", text: "" }],
      ["clear", { kind: "cancel" }],
      ["tell me a joke press enter", { kind: "noAgent", query: "me" }],
    ];
    for (const [transcript, expected] of cases) expect(resolve(transcript), transcript).toEqual(expected);
  });

  test("ambiguous never acts", () => {
    const resolution = resolveVoiceCommand("tell agent fix it press enter", twins());
    if (resolution.kind !== "ambiguous") throw new Error(JSON.stringify(resolution));
    expect(new Set(resolution.choices.map(choice => choice.match.agent.id))).toEqual(new Set(["a", "b"]));
    for (const choice of resolution.choices) expect(choice.intent).toEqual({ kind: "tell", message: "fix it", submit: true });
  });
});

describe("VoiceAgentAliases", () => {
  function memoryStorage(): AliasStorage & { items: Map<string, string> } {
    const items = new Map<string, string>();
    return { items, getItem: key => items.get(key) ?? null, setItem: (key, value) => { items.set(key, value); }, removeItem: key => { items.delete(key); } };
  }

  test("add rejects blank, duplicate and over-long aliases", () => {
    const aliases = new VoiceAgentAliases();
    expect(aliases.add(" the fleet ", "FleetUp")).toBe(true);
    expect(aliases.add("The Fleet", "fleetup")).toBe(false);
    expect(aliases.add("   ", "fleetup")).toBe(false);
    expect(aliases.add("a".repeat(VoiceAgentAliases.maxAliasLength + 1), "fleetup")).toBe(false);
    expect(aliases.aliases("fleetup")).toEqual(["the fleet"]);
    aliases.remove("THE FLEET", "fleetup");
    expect(aliases.byAgent.size).toBe(0);
  });

  test("an agent holds at most twelve aliases", () => {
    const aliases = new VoiceAgentAliases();
    for (let i = 0; i < VoiceAgentAliases.maxAliasesPerAgent; i++) expect(aliases.add(`name ${i}`, "jarvis")).toBe(true);
    expect(aliases.add("one more", "jarvis")).toBe(false);
  });

  test("persists per host", () => {
    const storage = memoryStorage();
    const aliases = new VoiceAgentAliases();
    aliases.add("antigravity", "agy");
    aliases.save(storage, "studio:7777");
    expect(VoiceAgentAliases.load(storage, "studio:7777").aliases("AGY")).toEqual(["antigravity"]);
    expect(VoiceAgentAliases.load(storage, "other:7777").byAgent.size).toBe(0);
    new VoiceAgentAliases().save(storage, "studio:7777");
    expect(storage.items.has(VoiceAgentAliases.storageKey("studio:7777"))).toBe(false);
    expect(VoiceAgentAliases.storageKey("")).toBe("voice.agentAliases.v1.local");
  });

  test("voice agents skip archived agents and carry aliases", () => {
    const live = { paneID: "p1", name: "agy", title: "agy · ~/src" };
    const archived = { paneID: "", name: "old", title: "old", archived: true };
    const unnamed = { paneID: "p2", name: "  ", title: "codex" };
    const aliases = new VoiceAgentAliases();
    aliases.add("antigravity", "agy");
    const agents = aliases.voiceAgents([live, archived, unnamed]);
    expect(agents).toEqual([voiceAgent("p1", "agy", ["antigravity"]), voiceAgent("p2", "codex")]);
    expect(VoiceAgentAliases.vocabulary([...agents, ...agents])).toEqual(["agy", "antigravity", "codex"]);
  });
});

describe("VoiceCommandDecider", () => {
  const studio: VoiceCommandScope = { host: "studio:7777", session: null };
  const matcher = rosterMatcher();
  const jarvis = voiceAgent("pane-jarvis", "jarvis");
  function decide(transcript: string, options: { final?: boolean; startedIn?: VoiceCommandScope; now?: VoiceCommandScope | null; surface?: VoiceCommandSurface; policy?: VoiceCommandPolicy; matcher?: AgentNameMatcher } = {}): VoiceCommandAction {
    const start = options.startedIn ?? studio;
    return VoiceCommandDecider.decide({
      capture: { id: "capture", scope: start }, transcript, transcriptIsFinal: options.final ?? true,
      matcher: options.matcher ?? matcher, currentScope: options.now === undefined ? start : options.now,
      surface: options.surface ?? "composer", policy: options.policy ?? "owner",
    });
  }
  const notice = (action: VoiceCommandAction) => action.kind === "notice" ? noticeText(action.notice) : action.kind;

  test("no agent never submits to the active composer", () => {
    expect(decide("tell me a joke press enter")).toEqual({ kind: "notice", notice: { kind: "noAgent", name: "me" } });
    expect(decide("open the file press enter")).toEqual({ kind: "notice", notice: { kind: "noAgent", name: "the file" } });
    expect(notice(decide("tell me a joke press enter", { surface: "commandCapture" }))).toBe("No agent named \u201Cme\u201D");
  });

  test("only a final transcript sends", () => {
    expect(decide("fix the build press enter")).toEqual({ kind: "submitToActive", text: "fix the build" });
    expect(decide("fix the build press enter", { final: false })).toEqual({ kind: "unsent", text: "fix the build" });
    expect(decide("tell jarvis run the tests press enter")).toEqual({ kind: "tell", agent: jarvis, message: "run the tests", send: true });
    expect(decide("tell jarvis run the tests press enter", { final: false })).toEqual({ kind: "tell", agent: jarvis, message: "run the tests", send: false });
    expect(decide("open jarvis", { final: false })).toEqual({ kind: "open", agent: jarvis });

    const action = decide("tell agent fix it press enter", { final: false, matcher: twins() });
    if (action.kind !== "picker") throw new Error("an ambiguous name must ask");
    for (const choice of action.picker.choices) expect(choice.intent).toEqual({ kind: "tell", message: "fix it", submit: false });
    const first = action.picker.choices[0]!;
    expect(VoiceCommandDecider.choose(first, action.picker, twins(), studio)).toEqual({ kind: "tell", agent: first.match.agent, message: "fix it", send: false });
  });

  test("a picker heard the first choice's words, and a final tell picked from it sends", () => {
    const action = decide("tell agent fix it press enter", { matcher: twins() });
    if (action.kind !== "picker") throw new Error("an ambiguous name must ask");
    expect(action.picker.heard).toBe("agent");
    const first = action.picker.choices[0]!;
    expect(VoiceCommandDecider.choose(first, action.picker, twins(), studio)).toEqual({ kind: "tell", agent: first.match.agent, message: "fix it", send: true });
  });

  test("a scope change acts on nothing", () => {
    const other: VoiceCommandScope = { host: "studio:7777", session: "work" };
    expect(notice(decide("tell jarvis run the tests press enter", { now: other }))).toBe("The session changed. Nothing was sent.");
    expect(notice(decide("open jarvis", { now: { host: "laptop:7777", session: null } }))).toBe("The session changed. Nothing was sent.");
    expect(notice(decide("fix it press enter", { now: null }))).toBe("The session changed. Nothing was sent.");

    const action = decide("open agent", { matcher: twins() });
    if (action.kind !== "picker") throw new Error("an ambiguous name must ask");
    expect(VoiceCommandDecider.choose(action.picker.choices[0]!, action.picker, twins(), other)).toEqual({ kind: "notice", notice: { kind: "scopeChanged" } });
  });

  test("a picked agent that left is not opened", () => {
    const action = decide("open agent", { matcher: twins() });
    if (action.kind !== "picker") throw new Error("an ambiguous name must ask");
    const gone = action.picker.choices.find(choice => choice.match.agent.id === "a")!;
    const after = new AgentNameMatcher([voiceAgent("b", "agent-3")]);
    const result = VoiceCommandDecider.choose(gone, action.picker, after, studio);
    expect(result).toEqual({ kind: "notice", notice: { kind: "agentGone", name: "agent-2" } });
    expect(notice(result)).toBe("agent-2 isn't connected anymore");
  });

  test("plain speech by surface", () => {
    expect(decide("refactor the parser")).toEqual({ kind: "draft", text: "refactor the parser" });
    expect(notice(decide("refactor the parser", { surface: "commandCapture" }))).toBe("Didn't catch a command");
    expect(notice(decide("refactor the parser press enter", { surface: "commandCapture" }))).toBe("Didn't catch a command");
    expect(notice(decide("cancel", { surface: "commandCapture" }))).toBe("Cancelled");
  });

  test("guest speech never reaches the owner's agents", () => {
    const elsewhere: VoiceCommandScope = { host: "laptop:7777", session: null };
    expect(decide("open jarvis", { policy: "guest" })).toEqual({ kind: "draft", text: "open jarvis" });
    expect(decide("tell jarvis run the tests press enter", { now: elsewhere, policy: "guest" })).toEqual({ kind: "submitToActive", text: "tell jarvis run the tests" });
    expect(decide("tell jarvis run the tests press enter", { final: false, policy: "guest" })).toEqual({ kind: "unsent", text: "tell jarvis run the tests" });
    expect(notice(decide("tell jarvis run the tests press enter", { final: false, policy: "guest" }))).toBe("unsent");
    expect(notice(decide("never mind", { policy: "guest" }))).toBe("Cancelled");
    expect(noticeText({ kind: "unsettled" })).toBe("Dictation didn't finish. Nothing was sent.");
  });
});

describe("the voice key", () => {
  test("a press starts, a second press finishes, and busy dictation is never touched", () => {
    expect(decideVoiceKey("none", true, true)).toEqual({ kind: "start", route: "composer" });
    expect(decideVoiceKey("none", true, false)).toEqual({ kind: "start", route: "composer" });
    expect(decideVoiceKey("none", false, true)).toEqual({ kind: "start", route: "commandCapture" });
    expect(decideVoiceKey("none", false, false)).toEqual({ kind: "drop", reason: "noAgents" });
    expect(decideVoiceKey("commandCaptureListening", true, true)).toEqual({ kind: "finish" });
    expect(decideVoiceKey("composerListening", false, false)).toEqual({ kind: "finish" });
    expect(decideVoiceKey("busy", true, true)).toEqual({ kind: "drop", reason: "busy" });
    expect(NO_AGENTS_NOTICE).toBe("Connect to a machine to use voice commands");
  });

  test("composer text joins the words before dictation as the composer does", () => {
    expect(composeDictation("", "fix it")).toBe("fix it");
    expect(composeDictation("draft", "fix it")).toBe("draft fix it");
    expect(composeDictation("draft", "")).toBe("draft");
  });

  test("a tell keeps the agent's typed draft and sends only from an empty composer", () => {
    expect(voiceTellComposer("", 0, "run the tests", true)).toEqual({ text: "run the tests", send: true });
    expect(voiceTellComposer("", 0, "run the tests", false)).toEqual({ text: "run the tests", send: false });
    // A typed draft stays, the message after it, and nothing is sent with it.
    expect(voiceTellComposer("half a thought", 0, "run the tests", true)).toEqual({ text: "half a thought run the tests", send: false });
    expect(voiceTellComposer("half a thought", 0, "run the tests", false)).toEqual({ text: "half a thought run the tests", send: false });
    // Staged attachments never go out with a spoken message.
    expect(voiceTellComposer("", 2, "run the tests", true)).toEqual({ text: "run the tests", send: false });
    expect(voiceTellComposer("draft", 0, "  ", true)).toBeNull();
  });
});

/** Numerical Recipes LCG: deterministic across platforms. Swift's `Int.random(in:using:)` maps
 *  its draws differently, so the utterances are not the iOS ones; the properties are. */
class LCG {
  private state: bigint;
  constructor(seed: bigint) { this.state = seed; }
  next(): bigint {
    this.state = (this.state * 6364136223846793005n + 1442695040888963407n) & 0xFFFF_FFFF_FFFF_FFFFn;
    return this.state;
  }
  /** 0..<bound, from the high bits (the low bits of a power-of-two LCG cycle quickly). */
  below(bound: number): number { return Number((this.next() >> 33n) % BigInt(bound)); }
  bool(): boolean { return this.below(2) === 1; }
  pick<T>(items: readonly T[]): T { return items[this.below(items.length)]!; }
}

test("generated utterances never act on a below-threshold agent", () => {
  const vocabulary = [
    "open", "tell", "ask", "go", "to", "switch", "show", "cancel", "clear", "press", "enter", "send",
    "the", "a", "please", "okay", "hey", "that", "run", "tests", "fix", "bug", "me", "about", "file",
    "jarvis", "Herder", "app", "Anio", "fleet", "up", "l", "m", "opt", "agent", "two", "3", "Phobos",
    "Agy", "Shrincs", "noted", ",", ".", "!", "-", "—", "é", "日本", "🙂", "", "  ", "x", "zz",
  ];
  const rng = new LCG(0xD11C0DE5EEDn);
  const matcher = rosterMatcher();
  const kinds = new Set<string>();
  for (let n = 0; n < 300; n++) {
    const words = Array.from({ length: rng.below(10) }, () => rng.pick(vocabulary));
    // Mutate a letter now and then, like a recogniser misspelling a name.
    if (words.length && rng.bool()) {
      const i = rng.below(words.length);
      const chars = [...words[i]!];
      if (chars.length) { chars[rng.below(chars.length)] = rng.pick([..."aeiouy"]); words[i] = chars.join(""); }
    }
    const transcript = words.join(" ");
    const resolution = resolveVoiceCommand(transcript, matcher);
    kinds.add(resolution.kind);
    switch (resolution.kind) {
      case "open":
      case "tell": {
        // Independently re-score: the acted-on agent must clear the threshold.
        const rescored = matcher.score(resolution.match.query, resolution.match.agent)?.score ?? 0;
        expect(rescored, transcript).toBeGreaterThanOrEqual(AgentNameMatcher.acceptThreshold);
        expect(rescored, transcript).toBeCloseTo(resolution.match.score, 9);
        if (resolution.kind === "tell") expect(resolution.message, transcript).not.toBe("");
        break;
      }
      case "ambiguous":
        expect(new Set(resolution.choices.map(choice => choice.match.agent.id)).size, transcript).toBeGreaterThan(1);
        for (const choice of resolution.choices) expect(choice.match.score, transcript).toBeGreaterThanOrEqual(AgentNameMatcher.acceptThreshold);
        break;
      case "submit":
        expect(resolution.text.toLowerCase().endsWith("press enter"), transcript).toBe(false);
        break;
    }
    // Plain cancel, however decorated with case and punctuation, always cancels.
    const decorated = (rng.bool() ? "Cancel" : "cancel") + rng.pick([".", "!", "", ","]);
    expect(resolveVoiceCommand(decorated, matcher), decorated).toEqual({ kind: "cancel" });
  }
  // The generator reaches the interesting outcomes, so the properties are exercised.
  for (const kind of ["tell", "dictation", "noAgent"]) expect(kinds.has(kind), kind).toBe(true);
});

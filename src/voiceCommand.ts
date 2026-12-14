// The voice command grammar of herdrup iOS (HerdrKit AgentNameMatcher.swift, VoiceCommand.swift,
// VoiceCommandDecision.swift, VoiceAgentAliases.swift, VoiceCaptureSource.swift), ported with the
// same rules and edge cases. Pure: no DOM, no Go bridge; voiceKey.ts drives it.

// MARK: - Agents and matching

/** An agent a spoken command can name: its pane, the label it is known by, and any user aliases. */
export interface VoiceAgent {
  /** The pane the command acts on. */
  readonly id: string;
  /** The agent's name as the roster shows it (its assigned name, else its display label). */
  readonly name: string;
  /** Extra spoken forms the user added for this agent. */
  readonly aliases: readonly string[];
}

export function voiceAgent(id: string, name: string, aliases: readonly string[] = []): VoiceAgent {
  return { id, name, aliases };
}

/** Every form the matcher compares a spoken query against: the name, the bare name of a
 *  federated agent ("studio/jarvis" -> "jarvis"), then the user aliases. */
export function spokenForms(agent: VoiceAgent): string[] {
  const forms = [agent.name];
  const slash = agent.name.lastIndexOf("/");
  if (slash >= 0) {
    const bare = agent.name.slice(slash + 1);
    if (bare) forms.push(bare);
  }
  return [...forms, ...agent.aliases];
}

/** One agent's best score against a spoken query. */
export interface AgentNameMatch {
  readonly agent: VoiceAgent;
  /** 0...1; 1 is an exact match after normalisation. */
  readonly score: number;
  /** The name or alias that produced `score`. */
  readonly matchedForm: string;
  /** The spoken words that were matched. */
  readonly query: string;
}

export type AgentMatchResult =
  | { kind: "match"; match: AgentNameMatch }
  | { kind: "ambiguous"; matches: AgentNameMatch[] }
  | { kind: "none" };

const LEADING_DROPS = new Set(["the", "a", "an", "my", "our", "to"]);
const TRAILING_DROPS = new Set(["agent", "pane", "terminal", "chat", "please", "now"]);
const NUMBER_WORDS: Record<string, string> = {
  zero: "0", one: "1", two: "2", three: "3", four: "4", five: "5", six: "6", seven: "7", eight: "8",
  nine: "9", ten: "10", eleven: "11", twelve: "12", thirteen: "13", fourteen: "14", fifteen: "15",
  sixteen: "16", seventeen: "17", eighteen: "18", nineteen: "19", twenty: "20",
  first: "1", second: "2", third: "3",
};
/** Foundation's CharacterSet.alphanumerics: letters, marks and numbers. */
const ALPHANUMERIC = /[\p{L}\p{M}\p{N}]/u;
const LETTER = /\p{L}/u;
const PHONETIC_REPLACEMENTS: [string, string][] = [
  ["ph", "f"], ["ck", "k"], ["sch", "sk"], ["sh", "x"], ["ch", "x"], ["th", "t"],
  ["qu", "kw"], ["q", "k"], ["x", "ks"], ["z", "s"], ["dg", "j"], ["gh", "g"],
  ["wr", "r"], ["kn", "n"], ["y", "i"], ["w", "u"],
];
const VOWELS = new Set(["a", "e", "i", "o", "u"]);

/** A spoken or written agent name reduced to comparable forms. */
export class SpokenName {
  /** Normalised words ("herdr app", "llm opt", "agent 2"). */
  readonly words: string[];
  /** The words joined without spaces: the form edit distance runs on. */
  readonly compact: string;
  /** A coarse sound key of `compact`. */
  readonly phonetic: string;
  constructor(readonly raw: string) {
    this.words = SpokenName.normalisedWords(raw);
    this.compact = this.words.join("");
    this.phonetic = SpokenName.phoneticKey(this.compact);
  }

  static normalisedWords(raw: string): string[] {
    const folded = raw.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
    let cleaned = "";
    for (const char of folded) {
      if (ALPHANUMERIC.test(char)) cleaned += char;
      // "jarvis's" -> "jarviss", not two words
      else if (char === "'" || char === "\u2019") continue;
      else cleaned += " ";
    }
    const tokens = cleaned.split(" ").filter(Boolean).map(token => NUMBER_WORDS[token] ?? token);
    // Merge spelled letters first, so the "a" of "a g y" is a letter, not an article.
    const words = mergeSpelledLetters(tokens);
    while (words.length > 1 && LEADING_DROPS.has(words[0]!)) words.shift();
    while (words.length > 1 && TRAILING_DROPS.has(words[words.length - 1]!)) words.pop();
    return words;
  }

  /** A small Metaphone-like key: similar-sounding spellings collapse together, vowels after the
   *  first sound drop, repeats fold. Deterministic; digits pass through. */
  static phoneticKey(compact: string): string {
    if (!compact) return "";
    let s = compact;
    for (const [from, to] of PHONETIC_REPLACEMENTS) s = s.split(from).join(to);
    const chars = [...s];
    let key = "";
    let last: string | null = null;
    for (let index = 0; index < chars.length; index++) {
      const char = chars[index]!;
      let mapped = char;
      if (char === "c") {
        const next = chars[index + 1];
        mapped = next === "e" || next === "i" ? "s" : "k";
      }
      if (VOWELS.has(mapped)) {
        // Only a leading vowel counts, and every leading vowel is the same sound.
        if (index === 0) mapped = "a";
        else { last = null; continue; }
      }
      if (mapped === last) continue;
      key += mapped;
      last = mapped;
    }
    return key;
  }
}

/** "l l m opt" -> "llm opt": runs of single letters spelled out by the recogniser become one word. */
function mergeSpelledLetters(words: string[]): string[] {
  const merged: string[] = [];
  let run = "";
  for (const word of words) {
    const chars = [...word];
    if (chars.length === 1 && LETTER.test(chars[0]!)) run += word;
    else {
      if (run) { merged.push(run); run = ""; }
      merged.push(word);
    }
  }
  if (run) merged.push(run);
  return merged;
}

/** Deterministic spoken-name matcher for the live agent list: each spoken form is normalised,
 *  then scored by edit distance on the space-free form, boosted when a simple phonetic key
 *  agrees. Names of three letters or fewer need an exact match. */
export class AgentNameMatcher {
  /** Minimum score that may open or message an agent. */
  static readonly acceptThreshold = 0.78;
  /** A runner-up this close to the best score (and itself above threshold) makes the result ambiguous. */
  static readonly ambiguityMargin = 0.08;
  /** At most this many candidates are offered in an ambiguity picker. */
  static readonly maxCandidates = 4;

  constructor(readonly agents: readonly VoiceAgent[]) {}

  /** Matches `query` against every agent and applies the threshold and ambiguity rules. */
  match(query: string): AgentMatchResult {
    const spoken = new SpokenName(query);
    if (!spoken.compact) return { kind: "none" };
    const ranked = this.agents
      .map(agent => this.best(agent, spoken))
      .filter((match): match is AgentNameMatch => match !== null && match.score >= AgentNameMatcher.acceptThreshold)
      // Ties by name in code point order, as Swift's String `<`.
      .sort((lhs, rhs) => lhs.score !== rhs.score ? rhs.score - lhs.score : lhs.agent.name < rhs.agent.name ? -1 : lhs.agent.name > rhs.agent.name ? 1 : 0);
    const top = ranked[0];
    if (!top) return { kind: "none" };
    const close = ranked.filter(match => match.score >= top.score - AgentNameMatcher.ambiguityMargin);
    if (close.length > 1) return { kind: "ambiguous", matches: close.slice(0, AgentNameMatcher.maxCandidates) };
    return { kind: "match", match: top };
  }

  /** The best score `agent` reaches for `query`, whatever the threshold (null for an empty query). */
  score(query: string, agent: VoiceAgent): AgentNameMatch | null {
    const spoken = new SpokenName(query);
    if (!spoken.compact) return null;
    return this.best(agent, spoken);
  }

  private best(agent: VoiceAgent, spoken: SpokenName): AgentNameMatch | null {
    let winner: AgentNameMatch | null = null;
    for (const form of spokenForms(agent)) {
      const candidate = new SpokenName(form);
      if (!candidate.compact) continue;
      const value = AgentNameMatcher.similarity(spoken, candidate);
      if (value > (winner?.score ?? -1)) winner = { agent, score: value, matchedForm: form, query: spoken.raw };
    }
    return winner;
  }

  /** Similarity of two normalised names, 0...1. */
  static similarity(a: SpokenName, b: SpokenName): number {
    if (a.compact === b.compact) return 1;
    const lengthA = [...a.compact].length, lengthB = [...b.compact].length;
    // Names of three letters or fewer must match exactly: common short words sound like short
    // names too often for a phonetic match to be safe; a user alias is the way to say them.
    const shortest = Math.min(lengthA, lengthB);
    if (shortest <= 3) return 0;
    const longest = Math.max(lengthA, lengthB);
    const distance = AgentNameMatcher.editDistance(a.compact, b.compact);
    const editScore = 1 - distance / longest;
    if (distance > maxEdits(shortest)) return phoneticBoost(a, b, editScore) ?? 0;
    return Math.max(editScore, phoneticBoost(a, b, editScore) ?? 0);
  }

  static editDistance(left: string, right: string): number {
    const a = [...left], b = [...right];
    if (!a.length) return b.length;
    if (!b.length) return a.length;
    let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
    let current = new Array<number>(b.length + 1).fill(0);
    for (let i = 1; i <= a.length; i++) {
      current[0] = i;
      for (let j = 1; j <= b.length; j++) {
        const cost = a[i - 1] === b[j - 1] ? 0 : 1;
        current[j] = Math.min(previous[j]! + 1, current[j - 1]! + 1, previous[j - 1]! + cost);
      }
      [previous, current] = [current, previous];
    }
    return previous[b.length]!;
  }
}

/** A phonetic agreement lifts an edit score that spelling alone leaves low ("Phobos"/"fobos",
 *  "Anio"/"enyo"). Short keys collide easily, so they also need some spelling overlap. */
function phoneticBoost(a: SpokenName, b: SpokenName, editScore: number): number | null {
  if (a.phonetic !== b.phonetic || !a.phonetic) return null;
  if ([...a.phonetic].length < 3 && editScore < 0.4) return null;
  return 0.8 + 0.15 * editScore;
}

function maxEdits(length: number): number {
  if (length <= 3) return 0;
  if (length <= 5) return 1;
  if (length <= 8) return 2;
  return 3;
}

// MARK: - Parsing

/** What a finished dictation asks for, before agent names are resolved. */
export type VoiceCommand =
  /** Plain dictation: the text stays in the composer. */
  | { kind: "dictation"; text: string }
  /** Dictation that ended with "press enter": send `text` (the words before the phrase). May be
   *  empty, which must never produce an empty send. */
  | { kind: "submit"; text: string }
  /** "open <agent>": switch to that agent. */
  | { kind: "open"; agentQuery: string }
  /** "tell <agent> <message> [press enter]": the agent's composer gets `message`, sent only
   *  when `submit` is true. */
  | { kind: "tell"; agentQuery: string; message: string; submit: boolean }
  /** "cancel" / "clear" on its own: discard the dictation, nothing is sent. */
  | { kind: "cancel" };

interface Token { readonly raw: string; readonly norm: string }
interface Reading { readonly command: VoiceCommand; readonly marked: boolean }
interface Split { readonly query: Token[]; readonly message: Token[]; readonly marked: boolean }

const LEADING_FILLER = new Set(["please", "hey", "hi", "okay", "ok", "um", "uh", "er", "erm", "so", "alright", "now"]);
const LEADING_FILLER_PAIRS = new Set(["can you", "could you", "would you"]);
const CANCEL_PHRASES = new Set(["cancel", "clear", "cancel that", "clear that", "cancel it", "clear it", "never mind", "nevermind"]);
const OPEN_VERBS = new Set(["open", "show"]);
const OPEN_VERBS_WITH_TO = new Set(["go", "switch", "jump"]);
const TELL_VERBS = new Set(["tell", "ask", "message"]);
const SPLIT_MARKERS = new Set(["to", "that"]);
const ALPHANUMERICS_GLOBAL = /[\p{L}\p{M}\p{N}]/gu;
/** ",;:-–—" and whitespace (CharacterSet.whitespacesAndNewlines) at either end. */
const TEXT_EDGES = /^[,;:\-–—\s]+|[,;:\-–—\s]+$/gu;

/** Turns a transcript into voice commands. Commands are recognised only at the start of the
 *  utterance (after filler such as "okay", "hey", "please"), except the send trigger, which is the
 *  exact trailing phrase "press enter" (case and punctuation insensitive). "send" and "hit enter"
 *  deliberately do not submit, so ordinary speech never sends by accident. */
export const VoiceCommandParser = {
  /** Longest agent name, in spoken words, a command may carry. */
  maxAgentWords: 4,

  /** The primary interpretation. */
  parse(transcript: string): VoiceCommand {
    return VoiceCommandParser.interpretations(transcript)[0] ?? { kind: "dictation", text: "" };
  },

  /** Every plausible interpretation, best first. Never empty. */
  interpretations(transcript: string): VoiceCommand[] {
    return readings(transcript).map(reading => reading.command);
  },

  tokens(transcript: string): Token[] {
    return transcript.split(/\s+/u).flatMap(raw => {
      const norm = (raw.toLowerCase().match(ALPHANUMERICS_GLOBAL) ?? []).join("");
      return norm ? [{ raw, norm }] : [];
    });
  },

  /** The tokens as text, without separators dangling at either end ("jarvis," -> "jarvis"). */
  text(tokens: readonly Token[]): string {
    return tokens.map(token => token.raw).join(" ").replace(TEXT_EDGES, "");
  },

  strippingSubmitPhrase(tokens: Token[]): [Token[], boolean] {
    const n = tokens.length;
    if (n < 2 || tokens[n - 2]!.norm !== "press" || tokens[n - 1]!.norm !== "enter") return [tokens, false];
    return [tokens.slice(0, n - 2), true];
  },

  /** Name/message splits for the words after a tell verb: "to"/"that" markers first (shortest
   *  name first), then plain splits shortest name first. A split never leaves an empty message. */
  tellSplits(rest: Token[]): Split[] {
    if (rest.length < 2) return [];
    const splits: Split[] = [];
    const limit = Math.min(VoiceCommandParser.maxAgentWords, rest.length - 1);
    for (let i = 1; i <= limit; i++) {
      if (i + 1 < rest.length && SPLIT_MARKERS.has(rest[i]!.norm)) splits.push({ query: rest.slice(0, i), message: rest.slice(i + 1), marked: true });
    }
    for (let k = 1; k <= limit; k++) {
      if (!SPLIT_MARKERS.has(rest[k]!.norm) || k + 1 >= rest.length) splits.push({ query: rest.slice(0, k), message: rest.slice(k), marked: false });
    }
    return splits.filter(split => VoiceCommandParser.text(split.message) !== "" && VoiceCommandParser.text(split.query) !== "");
  },
};

/** The interpretations with each split's marker flag, for the resolver's ranking. */
function readings(transcript: string): Reading[] {
  const { tokens, text, strippingSubmitPhrase, tellSplits, maxAgentWords } = VoiceCommandParser;
  const [spoken, submit] = strippingSubmitPhrase(tokens(transcript));
  const fallback: Reading = { command: submit ? { kind: "submit", text: text(spoken) } : { kind: "dictation", text: text(spoken) }, marked: false };

  const core = [...spoken];
  stripLeadingFiller(core);
  while (core.length > 1 && core[core.length - 1]!.norm === "please") core.pop();
  // "cancel" wins even with a trailing "press enter": a cancel must never send anything.
  if (CANCEL_PHRASES.has(core.map(token => token.norm).join(" "))) return [{ command: { kind: "cancel" }, marked: false }];
  const verb = core[0]?.norm;
  if (verb === undefined) return [fallback];

  if (OPEN_VERBS.has(verb) || (OPEN_VERBS_WITH_TO.has(verb) && core.length > 1 && core[1]!.norm === "to")) {
    const query = core.slice(OPEN_VERBS.has(verb) ? 1 : 2);
    if (query.length < 1 || query.length > maxAgentWords) return [fallback];
    return [{ command: { kind: "open", agentQuery: text(query) }, marked: false }];
  }

  if (TELL_VERBS.has(verb)) {
    const splits = tellSplits(core.slice(1));
    if (!splits.length) return [fallback];
    return splits.map(split => ({ command: { kind: "tell", agentQuery: text(split.query), message: text(split.message), submit }, marked: split.marked }));
  }
  return [fallback];
}

function stripLeadingFiller(tokens: Token[]) {
  while (tokens.length > 1) {
    if (LEADING_FILLER.has(tokens[0]!.norm)) tokens.shift();
    else if (tokens.length > 2 && LEADING_FILLER_PAIRS.has(`${tokens[0]!.norm} ${tokens[1]!.norm}`)) tokens.splice(0, 2);
    else return;
  }
}

// MARK: - Resolving

/** What a resolved "open" or "tell" does once its agent is chosen. */
export type VoiceCommandIntent = { kind: "open" } | { kind: "tell"; message: string; submit: boolean };

/** One candidate offered when a command's agent is ambiguous. */
export interface VoiceCommandChoice { readonly match: AgentNameMatch; readonly intent: VoiceCommandIntent }

/** A transcript resolved against the live agent list. */
export type VoiceCommandResolution =
  | { kind: "dictation"; text: string }
  | { kind: "submit"; text: string }
  | { kind: "cancel" }
  | { kind: "open"; match: AgentNameMatch }
  | { kind: "tell"; match: AgentNameMatch; message: string; submit: boolean }
  /** Several agents fit equally well: ask, never guess. */
  | { kind: "ambiguous"; choices: VoiceCommandChoice[] }
  /** The utterance looked like a command but names no agent above threshold. It never falls back
   *  to the active composer: "tell me a joke press enter" must not send anything. */
  | { kind: "noAgent"; query: string };

/** One agent a split names, with what ranks it against the other splits. */
interface Candidate {
  readonly choice: VoiceCommandChoice;
  /** Words of the name that count toward it ("jarvis terminal" is one). */
  readonly nameWords: number;
  /** The speaker drew the boundary with "to"/"that". */
  readonly marked: boolean;
  /** Words the split took from the utterance for the name. */
  readonly spokenWords: number;
  /** Position in the parser's order, which lists "to"/"that" splits first. */
  readonly order: number;
}

/** Best score first; then the name with more words that count; then a "to"/"that" split; then,
 *  between plain splits, the one that took fewer words; then the parser's order. */
function rankCandidates(lhs: Candidate, rhs: Candidate): number {
  if (lhs.choice.match.score !== rhs.choice.match.score) return rhs.choice.match.score - lhs.choice.match.score;
  if (lhs.nameWords !== rhs.nameWords) return rhs.nameWords - lhs.nameWords;
  if (lhs.marked !== rhs.marked) return lhs.marked ? -1 : 1;
  if (lhs.spokenWords !== rhs.spokenWords) return lhs.spokenWords - rhs.spokenWords;
  return lhs.order - rhs.order;
}

/** Combines the parser and the matcher. */
export function resolveVoiceCommand(transcript: string, matcher: AgentNameMatcher): VoiceCommandResolution {
  const candidates: Candidate[] = [];
  let firstQuery: string | null = null;
  for (const reading of readings(transcript)) {
    const command = reading.command;
    let query: string;
    let intent: VoiceCommandIntent;
    switch (command.kind) {
      case "cancel": return { kind: "cancel" };
      case "dictation": return { kind: "dictation", text: command.text };
      case "submit": return { kind: "submit", text: command.text };
      case "open": query = command.agentQuery; intent = { kind: "open" }; break;
      case "tell": query = command.agentQuery; intent = { kind: "tell", message: command.message, submit: command.submit }; break;
    }
    firstQuery ??= query;
    const result = matcher.match(query);
    const matches = result.kind === "match" ? [result.match] : result.kind === "ambiguous" ? result.matches : [];
    const nameWords = new SpokenName(query).words.length;
    const spokenWords = VoiceCommandParser.tokens(query).length;
    for (const match of matches) {
      candidates.push({ choice: { match, intent }, nameWords, marked: reading.marked, spokenWords, order: candidates.length });
    }
  }
  const ranked = candidates.sort(rankCandidates);
  const top = ranked[0];
  if (!top) return { kind: "noAgent", query: firstQuery ?? "" };
  const seen = new Set<string>();
  const close = ranked
    .filter(candidate => candidate.choice.match.score >= top.choice.match.score - AgentNameMatcher.ambiguityMargin)
    .map(candidate => candidate.choice)
    .filter(choice => !seen.has(choice.match.agent.id) && !!seen.add(choice.match.agent.id));
  if (close.length > 1) return { kind: "ambiguous", choices: close.slice(0, AgentNameMatcher.maxCandidates) };
  const choice = top.choice;
  return choice.intent.kind === "open"
    ? { kind: "open", match: choice.match }
    : { kind: "tell", match: choice.match, message: choice.intent.message, submit: choice.intent.submit };
}

// MARK: - Deciding

/** The session a voice capture belongs to: the owner's machine (`host`, the key its roster and
 *  aliases are stored under) and its session. A capture acts only in the scope it started in;
 *  null means no owner machine is connected. */
export interface VoiceCommandScope { readonly host: string; readonly session: string | null }

/** One dictation, from its start to the action taken on what it heard. */
export interface VoiceCapture { readonly id: string; readonly scope: VoiceCommandScope | null }

/** Where the transcript was dictated: a composer (plain speech is its text), or the island with no
 *  composer, where only commands act. */
export type VoiceCommandSurface = "composer" | "commandCapture";

/** What a surface's speech may do: the owner's own panes reach the owner's agents; a guest pane's
 *  speech is only ever its own text. */
export type VoiceCommandPolicy = "owner" | "guest";

/** A short line shown instead of acting. */
export type VoiceCommandNotice =
  | { kind: "cancelled" }
  /** "open"/"tell" named no agent: nothing is sent anywhere. */
  | { kind: "noAgent"; name: string }
  /** The connected machine or session changed while the capture ran or the picker was up. */
  | { kind: "scopeChanged" }
  /** Speech in a command capture that is not a command. */
  | { kind: "notACommand" }
  /** "press enter" ended a transcript that did not settle: the text stays, unsent. */
  | { kind: "unsettled" }
  /** The agent picked from the picker left the roster. */
  | { kind: "agentGone"; name: string };

export function noticeText(notice: VoiceCommandNotice): string {
  switch (notice.kind) {
    case "cancelled": return "Cancelled";
    case "noAgent": return `No agent named \u201C${notice.name}\u201D`;
    case "scopeChanged": return "The session changed. Nothing was sent.";
    case "notACommand": return "Didn't catch a command";
    case "unsettled": return "Dictation didn't finish. Nothing was sent.";
    case "agentGone": return `${notice.name} isn't connected anymore`;
  }
}

/** Several agents fit: the reader picks one. `choices` already carry whether a tell may send. */
export interface VoiceCommandPicker {
  readonly capture: VoiceCapture;
  readonly heard: string;
  readonly choices: VoiceCommandChoice[];
}

/** The one thing a finished capture does. */
export type VoiceCommandAction =
  /** Front the agent's page. */
  | { kind: "open"; agent: VoiceAgent }
  /** Front the agent's page with `message` in its composer, sending it only when `send`. */
  | { kind: "tell"; agent: VoiceAgent; message: string; send: boolean }
  /** Send `text` from the composer that dictated it. Only for a settled transcript. */
  | { kind: "submitToActive"; text: string }
  /** Leave `text` in the composer that dictated it, unsent. */
  | { kind: "draft"; text: string }
  /** "press enter" ended a transcript that never settled: `text` goes in the composer, unsent. */
  | { kind: "unsent"; text: string }
  | { kind: "picker"; picker: VoiceCommandPicker }
  | { kind: "notice"; notice: VoiceCommandNotice };

export function sameScope(a: VoiceCommandScope | null, b: VoiceCommandScope | null): boolean {
  return a === null || b === null ? a === b : a.host === b.host && a.session === b.session;
}

export interface VoiceDecisionInput {
  capture: VoiceCapture;
  transcript: string;
  transcriptIsFinal: boolean;
  matcher: AgentNameMatcher;
  currentScope: VoiceCommandScope | null;
  surface: VoiceCommandSurface;
  policy: VoiceCommandPolicy;
}

/** Decides what a finished capture does. Every send needs a settled (final) transcript, the scope
 *  the capture started in, and an agent that resolved without doubt; anything else leaves the
 *  text unsent or shows a notice. */
export const VoiceCommandDecider = {
  decide({ capture, transcript, transcriptIsFinal, matcher, currentScope, surface, policy }: VoiceDecisionInput): VoiceCommandAction {
    if (policy !== "owner") return plain(transcript, transcriptIsFinal, surface);
    if (!sameScope(capture.scope, currentScope)) return { kind: "notice", notice: { kind: "scopeChanged" } };
    const resolution = resolveVoiceCommand(transcript, matcher);
    switch (resolution.kind) {
      case "cancel": return { kind: "notice", notice: { kind: "cancelled" } };
      case "dictation": return surface === "composer" ? { kind: "draft", text: resolution.text } : { kind: "notice", notice: { kind: "notACommand" } };
      case "submit": return submitAction(resolution.text, transcriptIsFinal, surface);
      case "noAgent": return { kind: "notice", notice: { kind: "noAgent", name: resolution.query } };
      case "open": return { kind: "open", agent: resolution.match.agent };
      case "tell": return { kind: "tell", agent: resolution.match.agent, message: resolution.message, send: resolution.submit && transcriptIsFinal };
      case "ambiguous": {
        const settled = resolution.choices.map((choice): VoiceCommandChoice => choice.intent.kind === "tell"
          ? { match: choice.match, intent: { kind: "tell", message: choice.intent.message, submit: choice.intent.submit && transcriptIsFinal } }
          : choice);
        return { kind: "picker", picker: { capture, heard: resolution.choices[0]?.match.query ?? "", choices: settled } };
      }
    }
  },

  /** The reader picked `choice` from `picker`. The scope must still be the capture's and the agent
   *  still in the roster. */
  choose(choice: VoiceCommandChoice, picker: VoiceCommandPicker, matcher: AgentNameMatcher, currentScope: VoiceCommandScope | null): VoiceCommandAction {
    if (!sameScope(picker.capture.scope, currentScope)) return { kind: "notice", notice: { kind: "scopeChanged" } };
    const chosen = choice.match.agent;
    const agent = matcher.agents.find(candidate => candidate.id === chosen.id);
    if (!agent) return { kind: "notice", notice: { kind: "agentGone", name: chosen.name } };
    return choice.intent.kind === "open"
      ? { kind: "open", agent }
      : { kind: "tell", agent, message: choice.intent.message, send: choice.intent.submit };
  },
};

/** A guest's speech: its own text, sent only for a settled "press enter"; "cancel" still cancels. */
function plain(transcript: string, transcriptIsFinal: boolean, surface: VoiceCommandSurface): VoiceCommandAction {
  if (VoiceCommandParser.interpretations(transcript)[0]?.kind === "cancel") return { kind: "notice", notice: { kind: "cancelled" } };
  const [spoken, submits] = VoiceCommandParser.strippingSubmitPhrase(VoiceCommandParser.tokens(transcript));
  const text = VoiceCommandParser.text(spoken);
  if (!submits) return surface === "composer" ? { kind: "draft", text } : { kind: "notice", notice: { kind: "notACommand" } };
  return submitAction(text, transcriptIsFinal, surface);
}

function submitAction(text: string, transcriptIsFinal: boolean, surface: VoiceCommandSurface): VoiceCommandAction {
  if (surface !== "composer") return { kind: "notice", notice: { kind: "notACommand" } };
  return transcriptIsFinal ? { kind: "submitToActive", text } : { kind: "unsent", text };
}

// MARK: - Aliases

/** The storage `voiceAliases` reads and writes: localStorage in the app. */
export interface AliasStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** A roster agent as voice commands see it (a board Row). */
export interface VoiceRosterAgent { paneID: string; name: string; title: string; archived?: boolean }

const CONTROL_CHARACTERS = /\p{Cc}/gu;

/** User-added spoken aliases for agents, stored locally per connected host. Keyed by the agent's
 *  name (case-insensitive), not its pane id: a pane id changes when an agent restarts, its name
 *  does not. Never synced: aliases describe how one person pronounces names. */
export class VoiceAgentAliases {
  static readonly keyPrefix = "voice.agentAliases.v1.";
  static readonly maxAliasLength = 60;
  static readonly maxAliasesPerAgent = 12;

  /** Lowercased agent name -> aliases in the order they were added. */
  readonly byAgent = new Map<string, string[]>();

  /** The storage key for `host` ("local" for none). */
  static storageKey(host: string): string {
    return VoiceAgentAliases.keyPrefix + (host || "local");
  }

  static load(storage: AliasStorage, host: string): VoiceAgentAliases {
    const aliases = new VoiceAgentAliases();
    let decoded: unknown;
    try { decoded = JSON.parse(storage.getItem(VoiceAgentAliases.storageKey(host)) ?? "null"); }
    catch { return aliases; }
    if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) return aliases;
    const entries = Object.entries(decoded as Record<string, unknown>);
    // Decoded as a whole, as JSONDecoder's [String: [String]]: one malformed entry drops them all.
    if (!entries.every(([, list]) => Array.isArray(list) && list.every(alias => typeof alias === "string"))) return aliases;
    for (const [agent, list] of entries) for (const alias of list as string[]) aliases.add(alias, agent);
    return aliases;
  }

  save(storage: AliasStorage, host: string) {
    const key = VoiceAgentAliases.storageKey(host);
    const kept = [...this.byAgent].filter(([, list]) => list.length);
    if (!kept.length) { storage.removeItem(key); return; }
    storage.setItem(key, JSON.stringify(Object.fromEntries(kept)));
  }

  aliases(agentName: string): string[] {
    return [...(this.byAgent.get(VoiceAgentAliases.agentKey(agentName)) ?? [])];
  }

  /** Adds `alias` for `agentName`. False for a blank, over-long or duplicate (case insensitive)
   *  alias, or once the agent has maxAliasesPerAgent aliases. */
  add(alias: string, agentName: string): boolean {
    const cleaned = alias.replace(CONTROL_CHARACTERS, "").trim();
    const key = VoiceAgentAliases.agentKey(agentName);
    if (!cleaned || [...cleaned].length > VoiceAgentAliases.maxAliasLength || !key) return false;
    const list = this.byAgent.get(key) ?? [];
    const folded = cleaned.toLowerCase();
    if (list.length >= VoiceAgentAliases.maxAliasesPerAgent || list.some(existing => existing.toLowerCase() === folded)) return false;
    this.byAgent.set(key, [...list, cleaned]);
    return true;
  }

  remove(alias: string, agentName: string) {
    const key = VoiceAgentAliases.agentKey(agentName);
    const list = this.byAgent.get(key);
    if (!list) return;
    const folded = alias.toLowerCase();
    const kept = list.filter(existing => existing.toLowerCase() !== folded);
    if (kept.length) this.byAgent.set(key, kept); else this.byAgent.delete(key);
  }

  static agentKey(name: string): string {
    return name.trim().toLowerCase();
  }

  /** The spoken name of a roster agent: its assigned name, else its display label. */
  static spokenName(agent: VoiceRosterAgent): string {
    const name = agent.name.trim();
    return name || agent.title;
  }

  /** The agents a voice command may name: every live (non-archived) roster agent with its aliases. */
  voiceAgents(roster: readonly VoiceRosterAgent[]): VoiceAgent[] {
    return roster.filter(agent => !agent.archived).map(agent => {
      const name = VoiceAgentAliases.spokenName(agent);
      return voiceAgent(agent.paneID, name, this.aliases(name));
    });
  }

  /** Agent names and aliases, deduplicated case-insensitively, order kept: the words a recogniser
   *  should spell right. */
  static vocabulary(agents: readonly VoiceAgent[]): string[] {
    const seen = new Set<string>();
    const terms: string[] = [];
    for (const agent of agents) {
      for (const form of spokenForms(agent)) {
        const term = form.trim();
        const folded = term.toLowerCase();
        if (!term || seen.has(folded)) continue;
        seen.add(folded); terms.push(term);
      }
    }
    return terms;
  }
}

// MARK: - The global key

/** What runs when the voice key is pressed. */
export type VoiceKeyActivity =
  | "none"
  /** The island's command capture is listening: the press finishes it. */
  | "commandCaptureListening"
  /** A composer the key started is listening: the press finishes it. */
  | "composerListening"
  /** Dictation the key must not touch: a capture being transcribed, or a composer's own
   *  dictation started with its microphone button. */
  | "busy";

export type VoiceKeyDecision =
  | { kind: "start"; route: "composer" | "commandCapture" }
  | { kind: "finish" }
  | { kind: "drop"; reason: "busy" | "noAgents" };

/** The desktop's VoiceCaptureRequestPolicy for a press of the voice key: press once to listen,
 *  again to finish. The app is reachable from any app, so a press never waits for it. A
 *  composer with the keyboard in herdrup's window dictates, as its microphone would; otherwise
 *  the island listens for a command, and with no agents to command nothing starts. */
export function decideVoiceKey(running: VoiceKeyActivity, hasActiveComposer: boolean, hasAgents: boolean): VoiceKeyDecision {
  switch (running) {
    case "commandCaptureListening":
    case "composerListening": return { kind: "finish" };
    case "busy": return { kind: "drop", reason: "busy" };
    case "none": break;
  }
  if (hasActiveComposer) return { kind: "start", route: "composer" };
  if (hasAgents) return { kind: "start", route: "commandCapture" };
  return { kind: "drop", reason: "noAgents" };
}

/** "Connect to a machine to use voice commands": a press with no composer and no agents. */
export const NO_AGENTS_NOTICE = "Connect to a machine to use voice commands";

/** The composer text a composer-route action leaves, from the text before dictation (`base`):
 *  as the composer's own dictation joins them. */
export function composeDictation(base: string, text: string): string {
  return base ? (text ? base + " " + text : base) : text;
}

/** What a "tell" leaves in the agent's composer, which holds `field` and `attachments` staged
 *  files (HerdrApp.swift takeVoiceHandoff): the message after anything already typed, joined with
 *  a space. "press enter" (`send`) sends it at once only from an empty composer with nothing
 *  staged: the composer sends its whole field with its attachments, so a typed draft is never sent
 *  or lost and staged files never go with it; they wait in the composer for the user. Null: no
 *  message, the composer stays as it is. */
export function voiceTellComposer(field: string, attachments: number, message: string, send: boolean): { text: string; send: boolean } | null {
  const text = message.trim();
  if (!text) return null;
  return { text: field ? field + " " + text : text, send: send && !field && attachments === 0 };
}

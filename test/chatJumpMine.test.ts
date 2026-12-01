import { expect, test, vi } from "bun:test";
import { drawnTurns, isMine, previousMine, PROMPT_STAMP_SLOP_MS, PromptSeeker, promptSpot, replyPreview, type LoggedPrompt, type PromptChat } from "../src/chatJumpMine";
import { groupTranscript, type Entry } from "../src/interactionModel";

const user = (extra: Record<string, unknown> = {}) => ({ kind: "user", id: "u", ts_ms: 1, text: "hi", ...extra });

test("only prompts the owner sent count as mine", () => {
  expect(isMine(user())).toBe(true);
  expect(isMine(user({ author: "owner" }))).toBe(true);
  expect(isMine(user({ author: "guest", author_name: "nike" }))).toBe(false);
  expect(isMine(user({ origin: "other" }))).toBe(false);
  expect(isMine(user({ author: "owner", origin: "other" }))).toBe(false);
  expect(isMine({ kind: "reply", id: "r", ts_ms: 1, text: "hi" })).toBe(false);
});

test("each tap goes to the next prompt above the view and stops at the first", () => {
  const rows = [{ id: "a", top: 100 }, { id: "b", top: 900 }, { id: "c", top: 1800 }];
  expect(previousMine(rows, 2000)).toBe("c");
  // The tap left c at the top of the view (12 px margin): the next tap goes to b.
  expect(previousMine(rows, 1788)).toBe("b");
  expect(previousMine(rows, 1800)).toBe("b");
  expect(previousMine(rows, 888)).toBe("a");
  expect(previousMine(rows, 100)).toBeNull();
  expect(previousMine([], 5000)).toBeNull();
});

// Prompt history's Open: the transcript user entry a logged prompt is.
const T = 1_700_000_000_000;
const said = (id: string, ts_ms: number, text: string, kind = "user", extra: Record<string, unknown> = {}): Entry => ({ kind, id, ts_ms, text, ...extra });
const logged = (text: string | undefined, extra: Partial<LoggedPrompt> = {}): LoggedPrompt => ({ text, created_unix_ms: T, via: "chat", author: "owner", state: "working", ...extra });
const typed = (text: string | undefined, extra: Partial<LoggedPrompt> = {}) => logged(text, { via: "terminal", ...extra });

test("a logged prompt is the first prompt with its words stamped from its creation on", () => {
  const entries = [
    said("old", T - 5 * 60_000, "run the tests"), said("r0", T - 4 * 60_000, "done", "reply"),
    said("it", T + 2_000, "run the tests"), said("r1", T + 30_000, "done", "reply"),
    said("again", T + 10 * 60_000, "run the tests"),
  ];
  expect(promptSpot(entries, logged("run the tests"), false)).toEqual({ kind: "found", id: "it" });
  // Whitespace runs collapse on both sides; another prompt's words are not it.
  expect(promptSpot(entries, logged("  run the\n\ttests "), false)).toEqual({ kind: "found", id: "it" });
  expect(promptSpot(entries, logged("run the test"), false)).toEqual({ kind: "absent" });
  // A prompt queued while the agent worked lands when the agent takes it.
  expect(promptSpot([said("late", T + 9 * 60_000, "next")], logged("next"), false)).toEqual({ kind: "found", id: "late" });
  // herdr logs a terminal prompt once it detects it: the stamp may come a little before (likely
  // while its turn's end is not loaded).
  expect(promptSpot([said("typed", T - 30_000, "fix it")], typed("fix it"), false)).toEqual({ kind: "likely", id: "typed" });
  expect(promptSpot([said("typed", T - PROMPT_STAMP_SLOP_MS - 1, "fix it"), said("r", T + 1_000, "ok", "reply")], typed("fix it"), false)).toEqual({ kind: "absent" });
});

test("a chat prompt is never an earlier turn with its words; a terminal prompt may be", () => {
  // herdr logs a chat prompt as it sends it: the same words sent 20 s before are another turn.
  const entries = [said("first", T - 20_000, "run the tests"), said("r0", T - 10_000, "done", "reply"), said("second", T + 1_000, "run the tests")];
  expect(promptSpot(entries, logged("run the tests"), false)).toEqual({ kind: "found", id: "second" });
  expect(promptSpot(entries.slice(0, 2), logged("run the tests"), false)).toEqual({ kind: "absent" });
  // A chat prompt's history reaches back far enough once it reaches its creation.
  expect(promptSpot([said("before", T, "x"), said("second", T + 1_000, "run the tests")], logged("run the tests"), true)).toEqual({ kind: "found", id: "second" });
  expect(promptSpot(entries.slice(0, 2), typed("run the tests"), false)).toEqual({ kind: "likely", id: "first" });
});

test("a logged prompt is never the other author's prompt with its words", () => {
  const entries = [said("theirs", T + 1_000, "hi", "user", { author: "guest", author_name: "nike" }), said("mine", T + 2_000, "hi", "user", { author: "owner" })];
  expect(promptSpot(entries, logged("hi"), false)).toEqual({ kind: "found", id: "mine" });
  expect(promptSpot(entries, logged("hi", { author: "guest" }), false)).toEqual({ kind: "found", id: "theirs" });
  // A transcript without authors names neither.
  expect(promptSpot([said("plain", T + 1_000, "hi")], logged("hi", { author: "guest" }), false)).toEqual({ kind: "found", id: "plain" });
});

test("a truncated logged prompt matches the prompt its text starts", () => {
  const long = said("long", T + 1_000, `${"a".repeat(40)} tail`);
  expect(promptSpot([long], logged("a".repeat(40), { text_truncated: true }), false)).toEqual({ kind: "found", id: "long" });
  expect(promptSpot([long], logged("a".repeat(40)), false)).toEqual({ kind: "absent" });
});

test("a logged prompt without text is the prompt stamped nearest its creation", () => {
  const entries = [said("a", T - 50_000, "x"), said("b", T + 20_000, "y"), said("c", T + 200_000, "z")];
  expect(promptSpot(entries, typed(undefined), false)).toEqual({ kind: "found", id: "b" });
  expect(promptSpot(entries, typed(""), false)).toEqual({ kind: "found", id: "b" });
  expect(promptSpot([said("far", T + PROMPT_STAMP_SLOP_MS + 1, "z")], typed(undefined), false)).toEqual({ kind: "absent" });
});

test("history not reaching back to the prompt loads older pages first, a later match or not", () => {
  const later = [said("again", T + 10 * 60_000, "run the tests"), said("r", T + 11 * 60_000, "done", "reply")];
  expect(promptSpot(later, logged("run the tests"), true)).toEqual({ kind: "older" });
  expect(promptSpot([], logged("run the tests"), true)).toEqual({ kind: "older" });
  // Nothing older left: the match loaded is taken.
  expect(promptSpot(later, logged("run the tests"), false)).toEqual({ kind: "found", id: "again" });
  // Loaded back past the slop: no older page is needed.
  expect(promptSpot([said("before", T - PROMPT_STAMP_SLOP_MS, "x"), ...later], typed("other"), true)).toEqual({ kind: "absent" });
});

test("a prompt not in the transcript is absent; unstamped entries never count", () => {
  expect(promptSpot([said("u", T - 2 * 60_000, "x"), said("r", T - 60_000, "y", "reply")], logged("hello"), false)).toEqual({ kind: "absent" });
  expect(promptSpot([], logged("hello"), false)).toEqual({ kind: "absent" });
  expect(promptSpot([said("u", 0, "hello")], logged("hello"), false)).toEqual({ kind: "absent" });
  expect(promptSpot([said("u", 0, "hello"), said("r", T + 5_000, "hi", "reply")], logged("hello"), false)).toEqual({ kind: "absent" });
});

test("of a terminal prompt's repeats, the one whose turn still ran when herdr detected it", () => {
  const entries = [said("early", T - 50_000, "run the tests"), said("r0", T - 40_000, "done", "reply"), said("late", T - 500, "run the tests")];
  // Its turn's end not loaded: it, once the transcript is current.
  expect(promptSpot(entries, typed("run the tests"), false)).toEqual({ kind: "likely", id: "late" });
  // Detected while the first still ran: the first.
  expect(promptSpot(entries, typed("run the tests", { created_unix_ms: T - 45_000 }), false)).toEqual({ kind: "found", id: "early" });
  // Every match's turn had ended by the detection: none is told apart.
  const ended = [...entries, said("r1", T - 300, "done", "reply"), said("end", T - 200, "", "turn_end")];
  expect(promptSpot(ended, typed("run the tests"), false)).toEqual({ kind: "unsure" });
});

test("a finished prompt is never a repeat sent after its completion", () => {
  const entries = [said("r", T - 1_000, "x", "reply"), said("again", T + 120_000, "run the tests")];
  expect(promptSpot(entries, logged("run the tests", { state: "replied", replied_unix_ms: T + 60_000 }), false)).toEqual({ kind: "absent" });
  expect(promptSpot(entries, logged("run the tests"), false)).toEqual({ kind: "found", id: "again" });
});

// Open's search on an agent page (interaction.ts Detail.revealPrompt) over a chat stand-in.
class FakeChat implements PromptChat {
  shown: string[] = [];
  tails = 0;
  loads = 0;
  older = false;
  follows = true;
  gone = false;
  /** Whether a chat read is out (PromptChat.reading). */
  reads = false;
  /** Whether a live read landed (PromptChat.current). */
  live = true;
  /** The loaded transcript's session (PromptChat.session). */
  sid = "s1";
  private look: (() => void) | null = null;
  constructor(public loaded: Entry[] | null, private readonly load: () => Promise<boolean> = async () => false) {}
  /** Settles once the search next reads the entries; it then goes on, without awaiting, to its
   *  next wait (a chat read or an older page) or its end. */
  looked(): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>();
    this.look = resolve;
    return promise;
  }
  async prepare() {}
  entries() { this.look?.(); this.look = null; return this.loaded; }
  session() { return this.loaded ? this.sid : null; }
  hasOlder() { return this.older; }
  loadOlder() { this.loads++; return this.load(); }
  stale() { return this.gone; }
  following() { return this.follows; }
  reading() { return this.reads; }
  current() { return this.live; }
  showTail() { this.tails++; }
  show(id: string) { this.shown.push(id); }
}
/** A copy of entries that counts each scan of it (promptSpot's for…of); never spread it. */
const counted = (entries: Entry[], scans: { n: number }): Entry[] =>
  Object.assign([...entries], { [Symbol.iterator](this: Entry[]) { scans.n++; return Array.prototype.values.call(this); } });
/** Lets n microtasks run: a search still waiting has not moved by then. */
const ticks = async (n: number) => { for (let i = 0; i < n; i++) await null; };

test("a queued prompt that enters after a reply to the turn before it is still found", async () => {
  const seeker = new PromptSeeker(10);
  // Sent at T while the agent worked: the reply to the turn before lands first, past T.
  const chat = new FakeChat([said("prev", T - 30_000, "first"), said("r", T + 5_000, "done", "reply")]);
  const looked = chat.looked(), seeking = seeker.seek(chat, logged("next"));
  await looked;
  expect(chat.tails).toBe(1);
  expect(chat.shown).toEqual([]);
  // A read without it keeps the search on; the one that brings it shows it.
  const relooked = chat.looked(); seeker.readSettled();
  expect(await Promise.race([relooked.then(() => "looked"), seeking.then(() => "ended")])).toBe("looked");
  chat.loaded = [...chat.loaded!, said("q", T + 10_000, "next")];
  seeker.readSettled(); await seeking;
  expect(chat.shown).toEqual(["q"]);
  expect(chat.tails).toBe(1);
});

test("a finished prompt the transcript lacks, or one whose matches can't be told apart, shows the tail and is not sought on", async () => {
  const seeker = new PromptSeeker(10), replied = { state: "replied", replied_unix_ms: T + 60_000 } as const;
  const finished = new FakeChat([said("r", T + 5_000, "done", "reply")]);
  await seeker.seek(finished, logged("next", replied));
  expect([finished.tails, finished.shown]).toEqual([1, []]);
  const unsure = new FakeChat([said("a", T - 50_000, "go"), said("b", T - 500, "go"), said("end", T - 200, "", "turn_end")]);
  await seeker.seek(unsure, logged("go", { via: "terminal", ...replied }));
  expect([unsure.tails, unsure.shown]).toEqual([1, []]);
});

test("a terminal prompt's lone repeat whose turn ended before herdr detected it is not it: Open waits for its own turn", async () => {
  // The transcript lags: the one earlier run of the words ended 10 s before herdr detected the
  // prompt typed again, whose own turn a later read brings.
  const lagging = [said("prev", T - 40_000, "run the tests"), said("r0", T - 20_000, "done", "reply"), said("end", T - 10_000, "", "turn_end")];
  const refreshed = [...lagging, said("new", T - 2_000, "run the tests")];
  expect(promptSpot(lagging, typed("run the tests"), false)).toEqual({ kind: "unsure" });
  expect(promptSpot(refreshed, typed("run the tests"), false)).toEqual({ kind: "likely", id: "new" });
  // Working: sought at the tail through the reads until its turn enters, as are several repeats.
  const seeker = new PromptSeeker(10);
  for (const before of [lagging, [said("older", T - 50_000, "run the tests"), said("r", T - 45_000, "done", "reply"), ...lagging]]) {
    const chat = new FakeChat(before), looked = chat.looked(), seeking = seeker.seek(chat, typed("run the tests"));
    await looked;
    expect([chat.shown, chat.tails]).toEqual([[], 1]);
    chat.loaded = [...before, said("new", T - 2_000, "run the tests")];
    seeker.readSettled(); await seeking;
    expect([chat.shown, chat.tails]).toEqual([["new"], 1]);
  }
});

test("Open on a finished prompt the restored chat lacks waits at the tail for the read out, then outlines it or leaves the tail", async () => {
  const seeker = new PromptSeeker(10), finished = logged("next", { state: "replied", replied_unix_ms: T + 60_000 });
  // The chat as last read, drawn at once, ends before the prompt; its read is out.
  const restored = () => { const chat = new FakeChat([said("r", T - 5_000, "done", "reply")]); chat.reads = true; chat.live = false; return chat; };
  const chat = restored(), looked = chat.looked(), seeking = seeker.seek(chat, finished);
  await looked;
  expect([chat.shown, chat.tails]).toEqual([[], 1]);
  chat.loaded = [...chat.loaded!, said("q", T + 1_000, "next"), said("a", T + 50_000, "ok", "reply")]; chat.reads = false; chat.live = true;
  seeker.readSettled(); await seeking;
  expect([chat.shown, chat.tails]).toEqual([["q"], 1]);
  // A read that brings only a later repeat: past its completion, it is not the prompt; the tail.
  const later = restored(), laterLooked = later.looked(), laterSeeking = seeker.seek(later, finished);
  await laterLooked;
  later.loaded = [...later.loaded!, said("again", T + 120_000, "next")]; later.reads = false;
  seeker.readSettled(); await laterSeeking;
  expect([later.shown, later.tails]).toEqual([[], 1]);
  // A read that fails (the entries kept): the tail.
  const failed = restored(), failedLooked = failed.looked(), failedSeeking = seeker.seek(failed, finished);
  await failedLooked;
  failed.reads = false;
  seeker.readSettled(); await failedSeeking;
  expect([failed.shown, failed.tails]).toEqual([[], 1]);
});

test("a prompt sought at the tail stops being sought once the reader scrolls away", async () => {
  const seeker = new PromptSeeker(10);
  const chat = new FakeChat([said("r", T + 5_000, "done", "reply")]);
  const looked = chat.looked(), seeking = seeker.seek(chat, logged("next"));
  await looked;
  chat.follows = false;
  chat.loaded = [...chat.loaded!, said("q", T + 10_000, "next")];
  seeker.readSettled(); await seeking;
  expect(chat.shown).toEqual([]);
});

test("a later Open ends an earlier one still loading an older page", async () => {
  const seeker = new PromptSeeker(10);
  const page = Promise.withResolvers<boolean>();
  const chat = new FakeChat([said("z", T + 3_000_000, "zz"), said("b1", T + 3_600_000, "b")], () => page.promise);
  chat.older = true;
  const looked = chat.looked(), first = seeker.seek(chat, logged("a"));
  await looked;
  expect(chat.loads).toBe(1);
  await seeker.seek(chat, logged("b", { created_unix_ms: T + 3_600_000 }));
  expect(chat.shown).toEqual(["b1"]);
  // The older page lands with A's prompt on it: B stays shown.
  chat.loaded = [said("a1", T + 1_000, "a"), ...chat.loaded!]; chat.older = false;
  page.resolve(true); await first;
  expect(chat.shown).toEqual(["b1"]);
});

test("older pages spent before the prompt's range is searched outline no repeat", async () => {
  const seeker = new PromptSeeker(2);
  // An hour later the same words; the prompt itself is on a page not read.
  const chat = new FakeChat([said("again", T + 3_600_000, "run the tests")], async () => true);
  chat.older = true;
  await seeker.seek(chat, logged("run the tests"));
  expect(chat.loads).toBe(2);
  expect(chat.shown).toEqual([]);
  expect(chat.tails).toBe(1);
  // A page that fails leaves the tail too.
  const failing = new FakeChat([said("again", T + 3_600_000, "run the tests")]);
  failing.older = true;
  await new PromptSeeker(2).seek(failing, logged("run the tests"));
  expect([failing.loads, failing.shown.length, failing.tails]).toEqual([1, 0, 1]);
});

test("a search waiting on a read ends on cancel; with no read at all (a paused share) it waits, with no timer, for one", async () => {
  const seeker = new PromptSeeker(10);
  const chat = new FakeChat([said("r", T + 5_000, "done", "reply")]);
  const looked = chat.looked(), seeking = seeker.seek(chat, logged("next"));
  await looked;
  seeker.cancel();
  chat.loaded = [...chat.loaded!, said("q", T + 10_000, "next")];
  await seeking;
  expect(chat.shown).toEqual([]);
  vi.useFakeTimers();
  try {
    const paused = new FakeChat(null);
    const pausedLooked = paused.looked(), waiting = seeker.seek(paused, logged("next"));
    await pausedLooked;
    expect(vi.getTimerCount()).toBe(0);
    const relooked = paused.looked();
    vi.advanceTimersByTime(600_000);
    expect(await Promise.race([relooked.then(() => "looked"), waiting.then(() => "ended"), ticks(20).then(() => "waiting")])).toBe("waiting");
    paused.loaded = [said("q", T + 10_000, "next")];
    seeker.readSettled(); await waiting;
    expect([paused.shown, paused.tails]).toEqual([["q"], 0]);
  } finally {
    vi.useRealTimers();
  }
});

test("the chat leaving ends the search after the page it waited on", async () => {
  const seeker = new PromptSeeker(10);
  const page = Promise.withResolvers<boolean>();
  const chat = new FakeChat([], () => page.promise);
  chat.older = true;
  const looked = chat.looked(), seeking = seeker.seek(chat, logged("a"));
  await looked;
  chat.gone = true; chat.loaded = [said("a1", T + 1_000, "a")]; chat.older = false;
  page.resolve(true); await seeking;
  expect([chat.shown.length, chat.tails]).toEqual([0, 0]);
});

test("Open waits for the read out however long it runs, with no timer of its own, then outlines what it brings", async () => {
  vi.useFakeTimers();
  try {
    const seeker = new PromptSeeker(10), finished = logged("next", { state: "replied", replied_unix_ms: T + 60_000 });
    // The chat as last read ends before the prompt; its read is out and outlasts the bridge's minute.
    const chat = new FakeChat([said("r", T - 5_000, "done", "reply")]);
    chat.reads = true; chat.live = false;
    const looked = chat.looked(), seeking = seeker.seek(chat, finished);
    await looked;
    expect([vi.getTimerCount(), chat.tails, chat.shown]).toEqual([0, 1, []]);
    const relooked = chat.looked();
    vi.advanceTimersByTime(61_000);
    expect(await Promise.race([relooked.then(() => "looked"), seeking.then(() => "ended"), ticks(20).then(() => "waiting")])).toBe("waiting");
    chat.loaded = [...chat.loaded!, said("q", T + 1_000, "next"), said("a", T + 50_000, "ok", "reply")]; chat.reads = false; chat.live = true;
    seeker.readSettled(); await seeking;
    expect([chat.shown, chat.tails]).toEqual([["q"], 1]);
  } finally {
    vi.useRealTimers();
  }
});

test("a waiting Open scans the chat again only when its entries changed", async () => {
  const seeker = new PromptSeeker(10), scans = { n: 0 };
  const chat = new FakeChat(counted([said("r", T + 5_000, "done", "reply")], scans));
  const looked = chat.looked(), seeking = seeker.seek(chat, logged("next"));
  await looked;
  // Reads that bring nothing (one that failed keeps the entries as they were) wake it, unscanned.
  for (let i = 0; i < 3; i++) { const relooked = chat.looked(); seeker.readSettled(); await relooked; }
  expect([scans.n, chat.tails]).toEqual([1, 1]);
  chat.loaded = counted([said("r", T + 5_000, "done", "reply"), said("q", T + 10_000, "next")], scans);
  seeker.readSettled(); await seeking;
  expect([chat.shown, scans.n]).toEqual([["q"], 2]);
});

test("of identical terminal prompts, the requested turn is taken when loaded, a fast one too, and none is guessed", () => {
  const reply = "All 12 tests pass.", answered = typed("run the tests", { state: "replied", replied_unix_ms: T + 5_000, reply });
  // Two runs in the lookback window, an explicit end between them: herdr detected the second.
  const first = [said("first", T - 30_000, "run the tests"), said("r1", T - 25_000, reply, "reply"), said("end1", T - 20_000, "", "turn_end")];
  const two = [...first, said("second", T - 1_000, "run the tests"), said("r2", T + 4_000, reply, "reply"), said("end2", T + 5_000, "", "turn_end")];
  expect(promptSpot(two, answered, false)).toEqual({ kind: "found", id: "second" });
  // A fast turn whose end the agent stamped before herdr's detection, answered with the logged
  // reply and no turn started after it before the detection: the last such run, lone or not.
  const fast = [said("prev", T - 40_000, "lint"), said("r0", T - 35_000, "clean", "reply"), said("u", T - 900, "run the tests"), said("r", T - 300, reply, "reply"), said("end", T - 100, "", "turn_end")];
  expect(promptSpot(fast, answered, false)).toEqual({ kind: "likely", id: "u" });
  expect(promptSpot([...first, ...fast.slice(2)], answered, false)).toEqual({ kind: "likely", id: "u" });
  // Not told apart: another reply, progress for its last row, no reply logged (still working, the
  // transcript may lag), or another turn started before the detection.
  expect(promptSpot(fast, { ...answered, reply: "3 failed." }, false)).toEqual({ kind: "unsure" });
  expect(promptSpot(fast.map(entry => entry.id === "r" ? { ...entry, final: false } : entry), answered, false)).toEqual({ kind: "unsure" });
  expect(promptSpot(fast, typed("run the tests"), false)).toEqual({ kind: "unsure" });
  expect(promptSpot([...fast, said("other", T - 50, "fix lint")], answered, false)).toEqual({ kind: "unsure" });
  // A chat as last read that cut an earlier run off mid-turn: no end loaded, so only likely.
  expect(promptSpot([said("first", T - 30_000, "run the tests"), said("p1", T - 25_000, "Running the suite…", "reply")], answered, false)).toEqual({ kind: "likely", id: "first" });
});

test("Open outlines a likely turn only from a current transcript with no read out", async () => {
  const seeker = new PromptSeeker(10), reply = "All 12 tests pass.";
  const fast = [said("u", T - 900, "run the tests"), said("r", T - 300, reply, "reply"), said("end", T - 100, "", "turn_end")];
  const quick = typed("run the tests", { state: "replied", replied_unix_ms: T + 200, reply });
  // Live and idle: the fast turn.
  const live = new FakeChat(fast);
  await seeker.seek(live, quick);
  expect([live.shown, live.tails]).toEqual([["u"], 0]);
  // The chat as last read: the read out decides; one that fails leaves the tail.
  const failing = new FakeChat(fast);
  failing.reads = true; failing.live = false;
  const failingLooked = failing.looked(), failingSeeking = seeker.seek(failing, quick);
  await failingLooked;
  failing.reads = false;
  seeker.readSettled(); await failingSeeking;
  expect([failing.shown, failing.tails]).toEqual([[], 1]);
  // The chat as last read cut an earlier run off mid-turn: the read brings its end and the
  // requested turn.
  const answered = typed("run the tests", { state: "replied", replied_unix_ms: T + 5_000, reply });
  const stale = new FakeChat([said("first", T - 30_000, "run the tests"), said("p1", T - 25_000, "Running the suite…", "reply")]);
  stale.reads = true; stale.live = false;
  const staleLooked = stale.looked(), staleSeeking = seeker.seek(stale, answered);
  await staleLooked;
  expect([stale.shown, stale.tails]).toEqual([[], 1]);
  stale.loaded = [...stale.loaded!, said("r1", T - 25_000, reply, "reply"), said("end1", T - 20_000, "", "turn_end"),
    said("second", T - 1_000, "run the tests"), said("r2", T + 4_000, reply, "reply"), said("end2", T + 5_000, "", "turn_end")];
  stale.reads = false; stale.live = true;
  seeker.readSettled(); await staleSeeking;
  expect([stale.shown, stale.tails]).toEqual([["second"], 1]);
});

test("a completed prompt is never outlined at a repeat sent after its completion, whichever read brings it", async () => {
  const seeker = new PromptSeeker(10), finished = logged("next", { state: "replied", replied_unix_ms: T + 60_000 });
  const chat = new FakeChat([said("r", T - 5_000, "done", "reply")]);
  chat.reads = true; chat.live = false;
  const looked = chat.looked(), seeking = seeker.seek(chat, finished);
  await looked;
  // A Refresh supersedes the read out (Detail drops that one's settling) and lands a page of the
  // same session holding only the words sent again after the completion.
  chat.loaded = [said("again", T + 120_000, "next"), said("a2", T + 130_000, "ok", "reply")]; chat.reads = false; chat.live = true;
  seeker.readSettled(); await seeking;
  expect([chat.shown, chat.tails]).toEqual([[], 1]);
  seeker.readSettled();
  await ticks(20);
  expect(chat.shown).toEqual([]);
});

test("Open on a gone prompt stops with no read out, and ends at the tail when a session begun after it replaces the chat", async () => {
  const seeker = new PromptSeeker(10), gone = logged("deploy", { state: "gone" });
  // No read out: nothing can bring it, so the search stops rather than staying armed.
  const idle = new FakeChat([said("r", T - 5_000, "done", "reply")]);
  await seeker.seek(idle, gone);
  expect([idle.shown, idle.tails]).toEqual([[], 1]);
  // The chat as last read (session s1) ends before the prompt; the read out lands session s2,
  // begun after the agent ran again, with the words sent again.
  const restored = () => { const chat = new FakeChat([said("r", T - 5_000, "done", "reply")]); chat.reads = true; chat.live = false; return chat; };
  const chat = restored(), looked = chat.looked(), seeking = seeker.seek(chat, gone);
  await looked;
  chat.sid = "s2"; chat.loaded = [said("hello", T + 600_000, "hi"), said("again", T + 660_000, "deploy")]; chat.reads = false; chat.live = true;
  seeker.readSettled(); await seeking;
  expect([chat.shown, chat.tails]).toEqual([[], 1]);
  // A session that already ran when the prompt was sent can hold its turn.
  const held = restored(), heldLooked = held.looked(), heldSeeking = seeker.seek(held, gone);
  await heldLooked;
  held.sid = "s2"; held.loaded = [said("old", T - 50_000, "lint"), said("q", T + 1_000, "deploy")]; held.reads = false; held.live = true;
  seeker.readSettled(); await heldSeeking;
  expect([held.shown, held.tails]).toEqual([["q"], 1]);
});

test("the reader leaving the tail while Open waits ends it, a finished prompt's wait as an open one's", async () => {
  const seeker = new PromptSeeker(10), finished = logged("next", { state: "replied", replied_unix_ms: T + 60_000 });
  // Finished: the reader scrolled up while the read out ran; its arrival with the prompt moves nothing.
  const chat = new FakeChat([said("r", T - 5_000, "done", "reply")]);
  chat.reads = true; chat.live = false;
  const looked = chat.looked(), seeking = seeker.seek(chat, finished);
  await looked;
  chat.follows = false;
  chat.loaded = [...chat.loaded!, said("q", T + 1_000, "next")]; chat.reads = false; chat.live = true;
  seeker.readSettled(); await seeking;
  expect([chat.shown, chat.tails]).toEqual([[], 1]);
  // Open: the reader's scroll away ends it at once, even if they are back at the tail when the
  // prompt enters.
  const open = new FakeChat([said("r", T + 5_000, "done", "reply")]);
  const openLooked = open.looked(), openSeeking = seeker.seek(open, logged("next"));
  await openLooked;
  seeker.readerMoved(); await openSeeking;
  open.loaded = [...open.loaded!, said("q", T + 10_000, "next")];
  seeker.readSettled();
  await ticks(20);
  expect([open.shown, open.tails]).toEqual([[], 1]);
  // Not yet waiting at the tail (an older page loading): a scroll does not end it.
  const page = Promise.withResolvers<boolean>();
  const loading = new FakeChat([said("z", T + 3_000_000, "zz")], () => page.promise);
  loading.older = true;
  const loadingLooked = loading.looked(), loadingSeeking = seeker.seek(loading, logged("a"));
  await loadingLooked;
  seeker.readerMoved();
  loading.loaded = [said("a1", T + 1_000, "a"), ...loading.loaded!]; loading.older = false;
  page.resolve(true); await loadingSeeking;
  expect(loading.shown).toEqual(["a1"]);
});

// Prompt history's auto-read: a logged reply is shown once a reply row the chat draws has herdr's
// preview of it, in a turn whose prompt could be the entry's.
const done = (text: string | undefined, reply: string | undefined, extra: Partial<LoggedPrompt> = {}): LoggedPrompt =>
  ({ ...logged(text), reply, replied_unix_ms: T + 60_000, ...extra });
/** The entry ids of the rows Chat draws when it draws every row of entries. */
const drawnOf = (entries: readonly Entry[]) =>
  new Set(groupTranscript([...entries], null).flatMap(row => row.kind === "entry" ? [row.id] : []));
const shown = (entries: readonly Entry[], prompt: LoggedPrompt, drawn = drawnOf(entries)) => drawnTurns(entries, prompt, drawn).length > 0;

test("a loaded reply above the drawn window shows once the window reveals it", () => {
  const entries = [said("it", T + 2_000, "run the tests"), said("r", T + 30_000, "All green.", "reply"), said("next", T + 90_000, "now lint")];
  const prompt = done("run the tests", "All green.");
  // Only the newest row drawn: the reply is loaded, its turn known, but not on the page.
  expect(shown(entries, prompt, new Set(["next"]))).toBe(false);
  expect(shown(entries, prompt, new Set(["r", "next"]))).toBe(true);
});

test("a logged reply shows once a rendered reply in its prompt's turn has its exact preview", () => {
  const reply = "\n All green:\n  12 passed, 0 failed.\n";
  const entries = [said("it", T + 2_000, "run the tests"), said("r", T + 30_000, reply, "reply")];
  expect(shown(entries, done("run the tests", "All green:\n  12 passed, 0 failed."))).toBe(true);
  // No preview (stopped, or an agent that reports none), another reply's words, a short reply
  // that only begins this one (herdr keeps a short reply whole), or the same words indented
  // otherwise (code): not shown.
  for (const other of [undefined, "Two tests failed.", "All green:", "All green: 12 passed, 0 failed."]) {
    expect(shown(entries, done("run the tests", other)), String(other)).toBe(false);
  }
  // The transcript still loading the turn's reply shows nothing yet.
  expect(shown(entries.slice(0, 1), done("run the tests", "All green:\n  12 passed, 0 failed."))).toBe(false);
  // A long reply proves itself by its first 512 bytes, cut as herdr cuts it.
  const long = `${"é".repeat(255)}€ and the rest`;
  expect(replyPreview(long)).toBe("é".repeat(255));
  expect(shown([entries[0]!, said("r", T + 30_000, long, "reply")], done("run the tests", "é".repeat(255)))).toBe(true);
  // A leading U+FEFF is no whitespace to herdr: it stays in the preview and takes its 3 bytes.
  const bom = `\ufeff${"a".repeat(509)}bcd`;
  expect(replyPreview(bom)).toBe(`\ufeff${"a".repeat(509)}`);
  const bomEntries = [entries[0]!, said("r", T + 30_000, bom, "reply")];
  expect(shown(bomEntries, done("run the tests", `\ufeff${"a".repeat(509)}`))).toBe(true);
  expect(shown(bomEntries, done("run the tests", "a".repeat(509)))).toBe(false);
  // A reply the chat doesn't render (no visible text) proves nothing, whatever herdr kept of it.
  expect(shown([entries[0]!, said("r", T + 30_000, "\ufeff", "reply")], done("run the tests", "\ufeff"))).toBe(false);
  // A padded reply previews by its ends: the run between its words stays whole.
  expect(replyPreview(`a${" ".repeat(32_000)}b `)).toBe(`a${" ".repeat(511)}`);
});

test("a reply preview is herdr's: trimmed, cut on a char boundary at 512 bytes, over 500 seeded replies", () => {
  let seed = 0x512;
  const rand = (n: number) => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
  const parts = ["a", " ", "\n", "é", "€", "😀", "\u00a0", "\u3000", "\u0085", "\ufeff"];
  const bytes = (text: string) => new TextEncoder().encode(text).length;
  for (let round = 0; round < 500; round++) {
    let reply = "";
    for (let i = rand(400); i > 0; i--) reply += parts[rand(parts.length)]!;
    // Rust's str::trim strips Unicode White_Space: U+0085 too, never U+FEFF.
    const space = "[\\t\\n\\v\\f\\r \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]+";
    const trimmed = reply.replace(new RegExp(`^${space}|${space}$`, "g"), ""), preview = replyPreview(reply);
    expect(trimmed.startsWith(preview), reply).toBe(true);
    expect(bytes(preview)).toBeLessThanOrEqual(512);
    // Nothing more fits: the next whole char would pass 512 bytes.
    const next = String.fromCodePoint(trimmed.codePointAt(preview.length) ?? 0);
    expect(preview === trimmed || bytes(preview + next) > 512, reply).toBe(true);
  }
});

test("a reply after a handover, compaction or turn end is not the prompt's", () => {
  for (const boundary of [
    said("relay", T + 20_000, "from the topic", "relay", { direction: "to_inbox" }),
    said("summary", T + 20_000, "compacted", "summary"),
    said("stop", T + 20_000, "", "turn_end", { status: "stopped" }),
  ]) {
    const entries = [said("it", T + 2_000, "run the tests"), boundary, said("r", T + 25_000, "done", "reply")];
    expect(shown(entries, done("run the tests", "done")), boundary.kind).toBe(false);
  }
});

test("a log newer than the transcript marks nothing the transcript doesn't show", () => {
  // Two prompts queued with the same words. The transcript holds only the first answer; the log
  // already reports the second finished (stopped: no preview), or answered in other words.
  const entries = [said("first", T + 1_000, "run the tests"), said("r1", T + 30_000, "All green.", "reply")];
  const second = { created_unix_ms: T + 500, replied_unix_ms: T + 63_000 };
  expect(shown(entries, done("run the tests", undefined, second))).toBe(false);
  expect(shown(entries, done("run the tests", "Two tests failed.", second))).toBe(false);
  // A repeated terminal prompt borrows nothing either: the preview is its own run's.
  const terminal = [said("one", T - 45_000, "cargo test"), said("r", T - 40_000, "ok", "reply"), said("two", T + 20_000, "cargo test")];
  expect(shown(terminal, { ...typed("cargo test"), reply: "3 failed", replied_unix_ms: T + 30_000 })).toBe(false);
});

test("a repeat that starts after the entry finished leaves its seen reply readable", () => {
  const entries = [
    said("first", T + 1_000, "run the tests"), said("r1", T + 20_000, "All green.", "reply"),
    said("again", T + 240_000, "run the tests"), said("r2", T + 250_000, "Two tests failed.", "reply"),
  ];
  expect(shown(entries, done("run the tests", "All green.", { replied_unix_ms: T + 30_000 }))).toBe(true);
  // A turn started after the entry finished is never its turn, even with matching words.
  expect(shown(entries, done("run the tests", "Two tests failed.", { replied_unix_ms: T + 30_000 }))).toBe(false);
});

// Seeded property pass: auto-read marks a prompt only when its own reply's words are on screen
// in a turn of its prompt's words started by its completion.
test("auto-read only marks a reply whose content the chat shows, over 2000 seeded transcripts", () => {
  let seed = 0x2768;
  // mulberry32: every bit of the 32-bit state mixes into each draw.
  const rand = (n: number) => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
  // Short replies herdr keeps whole, some beginning others, some differing only in indentation.
  const words = ["run the tests", "go"];
  const answers = ["Done.", "Done. Only the unit tests ran.", "if x:\n    y()\nz()", "if x:\n    y()\n    z()"];
  let marked = 0;
  for (let round = 0; round < 2_000; round++) {
    const entries: Entry[] = [], prompts: LoggedPrompt[] = [];
    let ts = T, n = 0;
    for (let turn = 0; turn < 1 + rand(8); turn++) {
      // Queued prompts follow each other within seconds; others minutes apart.
      ts += 1_000 + rand(rand(2) ? 5_000 : 120_000);
      const kind = ["user", "user", "user", "relay", "summary"][rand(5)]!, text = words[rand(words.length)]!;
      entries.push(said(`e${n++}`, ts, kind === "user" ? text : "handover", kind));
      const start = ts;
      if (rand(2)) entries.push(said(`e${n++}`, ts += 500, "step", "step"));
      let reply: string | undefined;
      if (rand(5) === 0) entries.push(said(`e${n++}`, ts += 500, "", "turn_end", { status: "stopped" }));
      else if (rand(4)) {
        reply = rand(4) ? answers[rand(answers.length)]! : `answer ${round}.${turn}`;
        entries.push(said(`e${n++}`, ts += 500, reply, "reply"));
      }
      if (kind !== "user") continue;
      // Terminal logs land anywhere in the slop either way; a chat prompt is logged as sent and may
      // wait queued for minutes, behind earlier prompts with the same words.
      const terminal = rand(2) === 0;
      const base: LoggedPrompt = terminal
        ? { text: rand(4) === 0 ? undefined : text, created_unix_ms: start - 59_000 + rand(118_000), via: "terminal", author: "owner", state: "replied" }
        : { text, created_unix_ms: start - (rand(3) === 0 ? rand(240_000) : rand(5_000)), via: "chat", author: "owner", state: "replied" };
      prompts.push({ ...base, reply, replied_unix_ms: ts + rand(3_000) });
    }
    // A window of the transcript: older pages not loaded, newer turns not read yet (a log ahead).
    const from = rand(entries.length), loaded = entries.slice(from, from + 1 + rand(entries.length - from));
    // Chat groups every loaded entry, then draws one window of those rows: the newest, or more
    // revealed above them. Every prompt is checked against the same drawn replies.
    const rows = groupTranscript([...loaded], null);
    const drawn = new Set(rows.slice(rand(rows.length)).flatMap(row => row.kind === "entry" && row.entry.kind === "reply" ? [row.id] : []));
    for (const prompt of prompts) {
      if (!shown(loaded, prompt, drawn)) continue;
      marked++;
      // The proof: a rendered reply that is the preview, after a prompt with the entry's words (or,
      // textless, stamped within the slop) that started by the entry's completion, same turn.
      let start: Entry | null = null, proven = false;
      for (const entry of loaded) {
        if (["user", "relay", "summary", "turn_end"].includes(entry.kind)) start = entry;
        else if (entry.kind === "reply" && drawn.has(entry.id) && start?.kind === "user" && start.ts_ms <= prompt.replied_unix_ms!
          && (prompt.text ? start.text === prompt.text : Math.abs(start.ts_ms - prompt.created_unix_ms) <= PROMPT_STAMP_SLOP_MS)
          && entry.text === prompt.reply) proven = true;
      }
      expect(proven, JSON.stringify({ round, prompt, loaded: loaded.map(entry => [entry.id, entry.kind, entry.ts_ms, entry.text]) })).toBe(true);
    }
  }
  // The pass proves something only if answered prompts do get marked.
  expect(marked).toBeGreaterThan(50);
});

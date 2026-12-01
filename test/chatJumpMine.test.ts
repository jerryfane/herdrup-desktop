import { expect, test, vi } from "bun:test";
import { isMine, previousMine, PROMPT_STAMP_SLOP_MS, PromptSeeker, promptSpot, replyShown, type LoggedPrompt, type PromptChat } from "../src/chatJumpMine";
import type { Entry } from "../src/interactionModel";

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
const logged = (text: string | undefined, extra: Partial<LoggedPrompt> = {}): LoggedPrompt => ({ text, created_unix_ms: T, via: "chat", author: "owner", ...extra });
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
  // herdr logs a terminal prompt once it detects it: the stamp may come a little before.
  expect(promptSpot([said("typed", T - 30_000, "fix it")], typed("fix it"), false)).toEqual({ kind: "found", id: "typed" });
  expect(promptSpot([said("typed", T - PROMPT_STAMP_SLOP_MS - 1, "fix it"), said("r", T + 1_000, "ok", "reply")], typed("fix it"), false)).toEqual({ kind: "absent" });
});

test("a chat prompt is never an earlier turn with its words; a terminal prompt may be", () => {
  // herdr logs a chat prompt as it sends it: the same words sent 20 s before are another turn.
  const entries = [said("first", T - 20_000, "run the tests"), said("r0", T - 10_000, "done", "reply"), said("second", T + 1_000, "run the tests")];
  expect(promptSpot(entries, logged("run the tests"), false)).toEqual({ kind: "found", id: "second" });
  expect(promptSpot(entries.slice(0, 2), logged("run the tests"), false)).toEqual({ kind: "absent" });
  // A chat prompt's history reaches back far enough once it reaches its creation.
  expect(promptSpot([said("before", T, "x"), said("second", T + 1_000, "run the tests")], logged("run the tests"), true)).toEqual({ kind: "found", id: "second" });
  expect(promptSpot(entries.slice(0, 2), typed("run the tests"), false)).toEqual({ kind: "found", id: "first" });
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

// Open's search on an agent page (interaction.ts Detail.revealPrompt) over a chat stand-in.
class FakeChat implements PromptChat {
  shown: string[] = [];
  tails = 0;
  loads = 0;
  older = false;
  follows = true;
  gone = false;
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
  hasOlder() { return this.older; }
  loadOlder() { this.loads++; return this.load(); }
  stale() { return this.gone; }
  following() { return this.follows; }
  showTail() { this.tails++; }
  show(id: string) { this.shown.push(id); }
}
const LONG = 60_000;

test("a queued prompt that enters after a reply to the turn before it is still found", async () => {
  const seeker = new PromptSeeker(10, LONG);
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

test("a prompt sought at the tail stops being sought once the reader scrolls away", async () => {
  const seeker = new PromptSeeker(10, LONG);
  const chat = new FakeChat([said("r", T + 5_000, "done", "reply")]);
  const looked = chat.looked(), seeking = seeker.seek(chat, logged("next"));
  await looked;
  chat.follows = false;
  chat.loaded = [...chat.loaded!, said("q", T + 10_000, "next")];
  seeker.readSettled(); await seeking;
  expect(chat.shown).toEqual([]);
});

test("a later Open ends an earlier one still loading an older page", async () => {
  const seeker = new PromptSeeker(10, LONG);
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
  const seeker = new PromptSeeker(2, LONG);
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
  await new PromptSeeker(2, LONG).seek(failing, logged("run the tests"));
  expect([failing.loads, failing.shown.length, failing.tails]).toEqual([1, 0, 1]);
});

test("a search waiting on a read ends on cancel, looks again after its wait, and drops its timer on a read", async () => {
  const seeker = new PromptSeeker(10, LONG);
  const chat = new FakeChat([said("r", T + 5_000, "done", "reply")]);
  const looked = chat.looked(), seeking = seeker.seek(chat, logged("next"));
  await looked;
  seeker.cancel();
  chat.loaded = [...chat.loaded!, said("q", T + 10_000, "next")];
  await seeking;
  expect(chat.shown).toEqual([]);
  vi.useFakeTimers();
  try {
    // No read at all (a paused share): the wait runs out and the search looks again.
    const paused = new FakeChat(null);
    const pausedLooked = paused.looked(), waiting = seeker.seek(paused, logged("next"));
    await pausedLooked;
    paused.loaded = [said("q", T + 10_000, "next")];
    vi.advanceTimersByTime(LONG);
    await waiting;
    expect([paused.shown, paused.tails]).toEqual([["q"], 0]);
    // A read that settles the wait clears its timer.
    const read = new FakeChat([said("r", T + 5_000, "done", "reply")]);
    const readLooked = read.looked(), reading = seeker.seek(read, logged("next"));
    await readLooked;
    expect(vi.getTimerCount()).toBe(1);
    read.loaded = [...read.loaded!, said("q", T + 10_000, "next")];
    seeker.readSettled(); await reading;
    expect([read.shown, vi.getTimerCount()]).toEqual([["q"], 0]);
  } finally {
    vi.useRealTimers();
  }
});

test("the chat leaving ends the search after the page it waited on", async () => {
  const seeker = new PromptSeeker(10, LONG);
  const page = Promise.withResolvers<boolean>();
  const chat = new FakeChat([], () => page.promise);
  chat.older = true;
  const looked = chat.looked(), seeking = seeker.seek(chat, logged("a"));
  await looked;
  chat.gone = true; chat.loaded = [said("a1", T + 1_000, "a")]; chat.older = false;
  page.resolve(true); await seeking;
  expect([chat.shown.length, chat.tails]).toEqual([0, 0]);
});

test("a logged reply shows only when its own prompt's turn is loaded with a reply in it", () => {
  const later = [said("next", T + 60_000, "and the docs"), said("r-next", T + 90_000, "docs done", "reply")];
  // The prompt's turn is on an unloaded older page: a later turn's reply is not its reply.
  expect(replyShown(later, logged("run the tests"), true)).toBe(false);
  expect(replyShown(later, logged("run the tests"), false)).toBe(false);
  const own = [said("it", T + 2_000, "run the tests"), said("r-it", T + 30_000, "done", "reply"), ...later];
  expect(replyShown(own, logged("run the tests"), false)).toBe(true);
  // Its turn is loaded but unanswered (empty reply text, then the next prompt): still not shown.
  const unanswered = [said("it", T + 2_000, "run the tests"), said("r-empty", T + 3_000, " ", "reply"), ...later];
  expect(replyShown(unanswered, logged("run the tests"), false)).toBe(false);
});

test("auto-read leaves a stopped prompt unread when the next topic handover gets the answer", () => {
  const entries = [
    said("it", T + 2_000, "run the tests"), said("stop", T + 3_000, "", "turn_end", { status: "stopped" }),
    said("relay", T + 20_000, "from the topic", "relay", { direction: "to_inbox" }), said("r", T + 25_000, "done", "reply"),
  ];
  expect(replyShown(entries, logged("run the tests"), false)).toBe(false);
  // Without the turn end, the handover still starts a new turn.
  expect(replyShown(entries.filter(entry => entry.id !== "stop"), logged("run the tests"), false)).toBe(false);
});

test("auto-read leaves a repeated terminal prompt unread rather than borrow the first run's reply", () => {
  const entries = [
    said("one", T - 20_000, "cargo test"), said("r1", T - 10_000, "ok", "reply"),
    said("two", T + 10_000, "cargo test"),
  ];
  expect(replyShown(entries, typed("cargo test"), false)).toBe(false);
  expect(replyShown(entries, typed("cargo test", { created_unix_ms: T + 10_000 }), false)).toBe(false);
  // Alone in its window, the same prompt with its own reply shows.
  expect(replyShown(entries.slice(0, 2), typed("cargo test"), false)).toBe(true);
});

// Seeded property pass: auto-read never marks a prompt whose own turn has no reply (or isn't loaded).
test("auto-read only ever proves a prompt's own turn answered, over 400 seeded transcripts", () => {
  let seed = 0x2765;
  // mulberry32: every bit of the 32-bit state mixes into each draw.
  const rand = (n: number) => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
  const words = ["run the tests", "fix it", "go"];
  let shown = 0;
  for (let round = 0; round < 400; round++) {
    const entries: Entry[] = [], prompts: { logged: LoggedPrompt; id: string; answered: boolean }[] = [];
    let ts = T, n = 0, open: { logged: LoggedPrompt; id: string; answered: boolean } | null = null;
    for (let turn = 0; turn < 1 + rand(8); turn++) {
      ts += 1_000 + rand(120_000);
      const kind = ["user", "user", "user", "relay", "summary"][rand(5)]!, id = `e${n++}`;
      const text = words[rand(words.length)]!;
      entries.push(said(id, ts, kind === "user" ? text : "handover", kind));
      open = null;
      if (kind === "user") {
        const terminal = rand(2) === 0;
        // Terminal logs land anywhere in the slop either way; a chat prompt is logged as sent and may
        // wait queued for minutes, behind earlier prompts with the same words.
        const logged: LoggedPrompt = terminal
          ? { text: rand(4) === 0 ? undefined : text, created_unix_ms: ts - 59_000 + rand(118_000), via: "terminal", author: "owner" }
          : { text, created_unix_ms: ts - (rand(3) === 0 ? rand(240_000) : rand(5_000)), via: "chat", author: "owner" };
        open = { logged, id, answered: false };
        prompts.push(open);
      }
      if (rand(2)) entries.push(said(`e${n++}`, ts += 500, "step", "step"));
      if (rand(5) === 0) entries.push(said(`e${n++}`, ts += 500, "", "turn_end", { status: "stopped" }));
      else if (rand(4)) {
        const blank = rand(4) === 0;
        entries.push(said(`e${n++}`, ts += 500, blank ? " " : "answer", "reply"));
        if (open && !blank) open.answered = true;
      }
    }
    // A never-sent chat prompt with an old prompt's words.
    prompts.push({ logged: { text: words[0], created_unix_ms: ts + 1_000, via: "chat", author: "owner" }, id: "none", answered: false });
    const start = rand(entries.length), loaded = entries.slice(start), hasOlder = start > 0;
    for (const prompt of prompts) {
      if (!replyShown(loaded, prompt.logged, hasOlder)) continue;
      shown++;
      const context = JSON.stringify({ round, prompt, loaded: loaded.map(entry => [entry.id, entry.kind, entry.ts_ms, entry.text]) });
      expect(prompt.answered, context).toBe(true);
      expect(loaded.some(entry => entry.id === prompt.id), context).toBe(true);
    }
  }
  // The pass proves something only if answered prompts do get marked.
  expect(shown).toBeGreaterThan(50);
});

test("auto-read leaves ambiguous prompts unread under the log entry's own bounds, not 60 s after the first match", () => {
  // A terminal log at T: identical prompts at T-45 s (answered) and T+20 s (stopped) both fit it.
  const terminal = [
    said("first", T - 45_000, "cargo test"), said("r1", T - 40_000, "ok", "reply"),
    said("second", T + 20_000, "cargo test"), said("stop", T + 21_000, "", "turn_end", { status: "stopped" }),
  ];
  expect(replyShown(terminal, typed("cargo test"), false)).toBe(false);
  // Two chat prompts queued with the same words: the first runs at T+1 s and answers, the second
  // at T+62 s and stops. The second's log entry could be either.
  const queued = [
    said("first", T + 1_000, "run the tests"), said("r1", T + 30_000, "done", "reply"),
    said("second", T + 62_000, "run the tests"), said("stop", T + 63_000, "", "turn_end", { status: "stopped" }),
  ];
  expect(replyShown(queued, logged("run the tests", { created_unix_ms: T + 500 }), false)).toBe(false);
  expect(replyShown(queued, logged("run the tests"), false)).toBe(false);
});

import { expect, test, vi } from "bun:test";
import { drawnTurns, isMine, outlineTarget, previousMine, PROMPT_STAMP_SLOP_MS, PromptSeeker, promptSpot, replyPreview, type LoggedPrompt, type OlderPage, type PromptChat } from "../src/chatJumpMine";
import { groupTranscript, readLive, type Entry, type TranscriptPage } from "../src/interactionModel";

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
// A prompt sent from the app that replied: its completion, by default hours after any turn here,
// and herdr's preview of its turn's reply, "done" by default.
const logged = (text: string | undefined, extra: Partial<LoggedPrompt> = {}): LoggedPrompt =>
  ({ text, created_unix_ms: T, via: "chat", author: "owner", state: "replied", replied_unix_ms: T + 4 * 3_600_000, reply: "done", ...extra });
const typed = (text: string | undefined, extra: Partial<LoggedPrompt> = {}) => logged(text, { via: "terminal", ...extra });
/** Sent from the app, no completion recorded yet. */
const open = (text: string, state: "queued" | "working") => logged(text, { state, replied_unix_ms: undefined });
/** promptSpot on the target Open outlines the prompt at. */
const spot = (entries: readonly Entry[], prompt: LoggedPrompt, hasOlder: boolean) => promptSpot(entries, outlineTarget(prompt)!, hasOlder);

test("Open outlines only a prompt sent from the app that replied with its completion recorded", () => {
  const replied = { state: "replied", replied_unix_ms: T + 60_000 } as const;
  for (const prompt of [logged("hi"), logged("hi", replied), logged("hi", { author: "guest", ...replied })]) expect(outlineTarget(prompt)).not.toBeNull();
  // Queued or working (no completion yet), typed in the terminal (resolved or not), interrupted,
  // gone, a completion not recorded, no words.
  for (const prompt of [open("hi", "queued"), open("hi", "working"), typed("hi"), typed("hi", replied), typed(undefined), logged("hi", { state: "stopped", replied_unix_ms: T + 60_000 }),
    logged("hi", { state: "stopped" }), logged("hi", { state: "gone" }), logged("hi", { replied_unix_ms: undefined }), logged(undefined), logged(" \n ")]) expect(outlineTarget(prompt)).toBeNull();
});

test("a logged prompt is the prompt with its words stamped from its send to its completion", () => {
  const entries = [
    said("old", T - 5 * 60_000, "run the tests"), said("r0", T - 4 * 60_000, "done", "reply"),
    said("it", T + 2_000, "run the tests"), said("r1", T + 30_000, "done", "reply"),
    said("again", T + 10 * 60_000, "run the tests"),
  ];
  const finished = { replied_unix_ms: T + 60_000 };
  expect(spot(entries, logged("run the tests", finished), false)).toEqual({ kind: "found", id: "it" });
  // With the repeat inside its window too, its reply tells them apart: the repeat has none loaded.
  expect(spot(entries, logged("run the tests"), false)).toEqual({ kind: "found", id: "it" });
  // Whitespace runs collapse on both sides; another prompt's words are not it.
  expect(spot(entries, logged("  run the\n\ttests ", finished), false)).toEqual({ kind: "found", id: "it" });
  expect(spot(entries, logged("run the test"), false)).toEqual({ kind: "absent" });
  // A prompt queued while the agent worked lands when the agent takes it.
  expect(spot([said("prev", T - 60_000, "x"), said("late", T + 9 * 60_000, "next"), said("lr", T + 10 * 60_000, "done", "reply")], logged("next"), false)).toEqual({ kind: "found", id: "late" });
});

test("a sent prompt is never an earlier turn with its words", () => {
  // herdr logs a chat prompt as it sends it: the same words sent 20 s before are another turn.
  const entries = [said("first", T - 20_000, "run the tests"), said("r0", T - 10_000, "done", "reply"), said("second", T + 1_000, "run the tests"), said("r1", T + 9_000, "done", "reply")];
  expect(spot(entries, logged("run the tests"), false)).toEqual({ kind: "found", id: "second" });
  expect(spot(entries.slice(0, 2), logged("run the tests"), false)).toEqual({ kind: "absent" });
  // Its history reaches back far enough once it reaches its creation.
  expect(spot([said("before", T, "x"), said("second", T + 1_000, "run the tests"), said("r1", T + 9_000, "done", "reply")], logged("run the tests"), true)).toEqual({ kind: "found", id: "second" });
});

test("a logged prompt is never the other author's prompt with its words", () => {
  const prev = said("prev", T - 60_000, "x", "reply");
  const entries = [prev, said("theirs", T + 1_000, "hi", "user", { author: "guest", author_name: "nike" }), said("rt", T + 1_500, "done", "reply"),
    said("mine", T + 2_000, "hi", "user", { author: "owner" }), said("rm", T + 3_000, "done", "reply")];
  expect(spot(entries, logged("hi"), false)).toEqual({ kind: "found", id: "mine" });
  expect(spot(entries, logged("hi", { author: "guest" }), false)).toEqual({ kind: "found", id: "theirs" });
  // A transcript without authors names neither.
  expect(spot([prev, said("plain", T + 1_000, "hi"), said("rp", T + 2_000, "done", "reply")], logged("hi", { author: "guest" }), false)).toEqual({ kind: "found", id: "plain" });
});

test("a truncated logged prompt matches the prompt its text starts", () => {
  const prev = said("prev", T - 60_000, "x", "reply"), long = said("long", T + 1_000, `${"a".repeat(40)} tail`), reply = said("rl", T + 2_000, "done", "reply");
  expect(spot([prev, long, reply], logged("a".repeat(40), { text_truncated: true }), false)).toEqual({ kind: "found", id: "long" });
  expect(spot([prev, long, reply], logged("a".repeat(40)), false)).toEqual({ kind: "absent" });
});

test("history not reaching back to the prompt loads older pages first, a later match or not", () => {
  const later = [said("again", T + 10 * 60_000, "run the tests"), said("r", T + 11 * 60_000, "done", "reply")];
  expect(spot(later, logged("run the tests"), true)).toEqual({ kind: "older" });
  expect(spot([], logged("run the tests"), true)).toEqual({ kind: "older" });
  // Nothing older left: its match loaded, by its completion, is taken.
  expect(spot(later, logged("run the tests", { replied_unix_ms: T + 20 * 60_000 }), false)).toEqual({ kind: "found", id: "again" });
  // Loaded back past the send: no older page is needed.
  expect(spot([said("before", T - 1, "x"), ...later], logged("other"), true)).toEqual({ kind: "absent" });
});

test("Open's matcher finds nothing for a prompt that is not an outline target, whatever the caller checked", () => {
  // Each could be matched by its words and stamp: the session ran before the send.
  const entries = [said("before", T - 60_000, "x"), said("u", T + 1_000, "deploy"), said("r", T + 5_000, "done", "reply"), said("again", T + 600_000, "deploy")];
  for (const prompt of [open("deploy", "queued"), open("deploy", "working"), typed("deploy"), logged("deploy", { state: "gone" }), logged("deploy", { state: "stopped" })]) {
    expect(promptSpot(entries, prompt as never, false)).toEqual({ kind: "absent" });
    expect(outlineTarget(prompt)).toBeNull();
  }
  expect(spot(entries, logged("deploy", { replied_unix_ms: T + 5_000 }), false)).toEqual({ kind: "found", id: "u" });
});

test("a prompt not in the transcript is absent; unstamped entries never count", () => {
  expect(spot([said("u", T - 2 * 60_000, "x"), said("r", T - 60_000, "y", "reply")], logged("hello"), false)).toEqual({ kind: "absent" });
  expect(spot([], logged("hello"), false)).toEqual({ kind: "absent" });
  expect(spot([said("u", 0, "hello")], logged("hello"), false)).toEqual({ kind: "absent" });
  expect(spot([said("u", 0, "hello"), said("r", T + 5_000, "hi", "reply")], logged("hello"), false)).toEqual({ kind: "absent" });
});

test("a finished prompt is never a repeat sent after its completion", () => {
  const entries = [said("r", T - 1_000, "x", "reply"), said("again", T + 120_000, "run the tests"), said("ra", T + 130_000, "done", "reply")];
  expect(spot(entries, logged("run the tests", { replied_unix_ms: T + 60_000 }), false)).toEqual({ kind: "absent" });
  expect(spot(entries, logged("run the tests"), false)).toEqual({ kind: "found", id: "again" });
});

// Two sends with the same words queued while the agent worked (#792 round 3): the earlier one
// lands inside the later one's send..completion window, so only the replies tell them apart.
const queuedTwice: Entry[] = [said("prev", T - 30_000, "lint"), said("r0", T + 3_000, "linted", "reply"),
  said("a", T + 5_000, "deploy"), said("ra", T + 20_000, "Deployed to staging.", "reply"),
  said("b", T + 21_000, "deploy"), said("rb", T + 40_000, "\nDeployed to prod.\n", "reply")];
const firstSend = (reply?: string) => logged("deploy", { replied_unix_ms: T + 20_000, reply });
const secondSend = (reply?: string) => logged("deploy", { created_unix_ms: T + 1_000, replied_unix_ms: T + 40_000, reply });

test("two identical queued sends outline the requested one only when its reply preview tells it apart", () => {
  // The first send's window holds its turn alone.
  expect(spot(queuedTwice, firstSend("Deployed to staging."), false)).toEqual({ kind: "found", id: "a" });
  // Its turn alone, though, is outlined only by its reply too: no preview or another one.
  expect(spot(queuedTwice, firstSend(), false)).toEqual({ kind: "unsure" });
  expect(spot(queuedTwice, firstSend("Deployed to prod."), false)).toEqual({ kind: "unsure" });
  // The second's holds both turns: the one whose final reply is its preview is it.
  expect(spot(queuedTwice, secondSend("Deployed to prod."), false)).toEqual({ kind: "found", id: "b" });
  // No preview, one neither turn ends with, a progress row as b's last loaded reply, or both
  // turns ending with it: never picked by position.
  expect(spot(queuedTwice, secondSend(), false)).toEqual({ kind: "unsure" });
  expect(spot(queuedTwice, secondSend("Deployed."), false)).toEqual({ kind: "unsure" });
  const progress = queuedTwice.map(entry => entry.id === "rb" ? { ...entry, final: false } : entry);
  expect(spot(progress, secondSend("Deployed to prod."), false)).toEqual({ kind: "unsure" });
  const alike = queuedTwice.map(entry => entry.id === "ra" ? { ...entry, text: "Deployed to prod." } : entry);
  expect(spot(alike, secondSend("Deployed to prod."), false)).toEqual({ kind: "unsure" });
});

test("Open on the later of two identical queued sends outlines it by its reply, else leaves the tail", async () => {
  const seeker = new PromptSeeker(10);
  const cases: [LoggedPrompt, string[], number][] = [[secondSend("Deployed to prod."), ["b"], 0], [secondSend(), [], 1], [secondSend("Deployed."), [], 1]];
  for (const [prompt, shown, tails] of cases) {
    const chat = new FakeChat(queuedTwice);
    await seeker.seek(chat, prompt);
    expect([chat.shown, chat.tails]).toEqual([shown, tails]);
  }
});

test("a transcript lagging the log, holding only the earlier identical send, outlines nothing until the requested turn lands", async () => {
  const seeker = new PromptSeeker(10);
  // The log already has the second send replied; the transcript holds the first send's turn alone.
  const chat = new FakeChat(queuedTwice.slice(0, 4));
  chat.reads = true;
  const looked = chat.looked(), seeking = seeker.seek(chat, secondSend("Deployed to prod."));
  await looked;
  expect([chat.shown, chat.tails]).toEqual([[], 1]);
  // The read brings the requested turn and its reply: it is outlined.
  chat.loaded = queuedTwice; chat.reads = false;
  seeker.readSettled(); await seeking;
  expect([chat.shown, chat.tails]).toEqual([["b"], 1]);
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
  private look: (() => void) | null = null;
  constructor(public loaded: Entry[] | null, private readonly load: () => Promise<OlderPage> = async () => "none") {}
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
  reading() { return this.reads; }
  showTail() { this.tails++; }
  show(id: string) { this.shown.push(id); }
}
/** A copy of entries that counts each scan of it (promptSpot's for…of); never spread it. */
const counted = (entries: Entry[], scans: { n: number }): Entry[] =>
  Object.assign([...entries], { [Symbol.iterator](this: Entry[]) { scans.n++; return Array.prototype.values.call(this); } });
/** Lets n microtasks run: a search still waiting has not moved by then. */
const ticks = async (n: number) => { for (let i = 0; i < n; i++) await null; };

test("Open on a prompt still queued or working, typed in the terminal, interrupted or gone shows the tail once, looking for nothing", async () => {
  const seeker = new PromptSeeker(10), replied = { state: "replied", replied_unix_ms: T + 5_000 } as const;
  // Each could be matched: a terminal run before the detection, a chat run after the send.
  const entries = [said("prev", T - 60_000, "lint"), said("u", T - 500, "run the tests"), said("r", T + 400, "All pass.", "reply"), said("end", T + 500, "", "turn_end"),
    said("c", T + 1_000, "run the tests"), said("r2", T + 4_000, "All pass.", "reply")];
  for (const prompt of [open("run the tests", "queued"), open("run the tests", "working"), typed("run the tests", replied), typed("run the tests"), typed(undefined),
    logged("run the tests", { state: "stopped", replied_unix_ms: T + 5_000 }), logged("run the tests", { state: "gone" }), logged(undefined)]) {
    // A read out and older history: neither is waited for nor loaded.
    const chat = new FakeChat(entries, async () => "loaded");
    chat.reads = true; chat.older = true;
    await seeker.seek(chat, prompt);
    expect([chat.shown, chat.tails, chat.loads]).toEqual([[], 1, 0]);
  }
});

test("a queued send the agent drops is never outlined at a later repeat in the same session", async () => {
  const seeker = new PromptSeeker(10);
  // The row as clicked, queued; the session resumed with its pre-send history and the same words
  // sent again later, the selected turn absent.
  const chat = new FakeChat([said("old", T - 50_000, "lint"), said("r", T - 40_000, "done", "reply"), said("again", T + 600_000, "deploy")]);
  chat.reads = true;
  await seeker.seek(chat, open("deploy", "queued"));
  expect([chat.shown, chat.tails]).toEqual([[], 1]);
  // Nothing waits on: a read that lands later moves nothing.
  chat.loaded = [...chat.loaded!, said("more", T + 700_000, "deploy")]; chat.reads = false;
  seeker.readSettled();
  await ticks(20);
  expect([chat.shown, chat.tails]).toEqual([[], 1]);
});

test("a replied prompt queued while the agent worked, entering after a reply to the turn before it, is found", async () => {
  const seeker = new PromptSeeker(10);
  // Sent at T while the agent worked: the reply to the turn before lands first, past T.
  const chat = new FakeChat([said("prev", T - 30_000, "first"), said("r", T + 5_000, "done", "reply")]);
  chat.reads = true;
  const looked = chat.looked(), seeking = seeker.seek(chat, logged("next"));
  await looked;
  expect(chat.tails).toBe(1);
  expect(chat.shown).toEqual([]);
  // A read settling while another is out keeps the search on; the one that brings it shows it.
  const relooked = chat.looked(); seeker.readSettled();
  expect(await Promise.race([relooked.then(() => "looked"), seeking.then(() => "ended")])).toBe("looked");
  chat.loaded = [...chat.loaded!, said("q", T + 10_000, "next"), said("qr", T + 12_000, "done", "reply")]; chat.reads = false;
  seeker.readSettled(); await seeking;
  expect(chat.shown).toEqual(["q"]);
  expect(chat.tails).toBe(1);
});

test("a finished prompt the transcript lacks shows the tail and is not sought on", async () => {
  const seeker = new PromptSeeker(10);
  const finished = new FakeChat([said("r", T + 5_000, "done", "reply")]);
  await seeker.seek(finished, logged("next", { state: "replied", replied_unix_ms: T + 60_000 }));
  expect([finished.tails, finished.shown]).toEqual([1, []]);
});

test("Open on a finished prompt the restored chat lacks waits at the tail for the read out, then outlines it or leaves the tail", async () => {
  const seeker = new PromptSeeker(10), finished = logged("next", { state: "replied", replied_unix_ms: T + 60_000 });
  // The chat as last read, drawn at once, ends before the prompt; its read is out.
  const restored = () => { const chat = new FakeChat([said("r", T - 5_000, "done", "reply")]); chat.reads = true; return chat; };
  const chat = restored(), looked = chat.looked(), seeking = seeker.seek(chat, finished);
  await looked;
  expect([chat.shown, chat.tails]).toEqual([[], 1]);
  chat.loaded = [...chat.loaded!, said("q", T + 1_000, "next"), said("a", T + 50_000, "done", "reply")]; chat.reads = false;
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
  const chat = new FakeChat([said("prev", T - 5_000, "x"), said("r", T + 5_000, "done", "reply")]);
  chat.reads = true;
  const looked = chat.looked(), seeking = seeker.seek(chat, logged("next"));
  await looked;
  chat.follows = false;
  chat.loaded = [...chat.loaded!, said("q", T + 10_000, "next"), said("qr", T + 12_000, "done", "reply")];
  seeker.readSettled(); await seeking;
  expect(chat.shown).toEqual([]);
});

test("a later Open ends an earlier one still loading an older page", async () => {
  const seeker = new PromptSeeker(10);
  const page = Promise.withResolvers<OlderPage>();
  const chat = new FakeChat([said("z", T + 3_000_000, "zz"), said("b1", T + 3_600_000, "b"), said("rb", T + 3_700_000, "done", "reply")], () => page.promise);
  chat.older = true;
  const looked = chat.looked(), first = seeker.seek(chat, logged("a"));
  await looked;
  expect(chat.loads).toBe(1);
  await seeker.seek(chat, logged("b", { created_unix_ms: T + 3_600_000 }));
  expect(chat.shown).toEqual(["b1"]);
  // The older page lands with A's prompt on it: B stays shown.
  chat.loaded = [said("a1", T + 1_000, "a"), said("ra", T + 2_000, "done", "reply"), ...chat.loaded!]; chat.older = false;
  page.resolve("loaded"); await first;
  expect(chat.shown).toEqual(["b1"]);
});

test("older pages spent before the prompt's range is searched outline no repeat", async () => {
  const seeker = new PromptSeeker(2);
  // An hour later the same words; the prompt itself is on a page not read.
  const chat = new FakeChat([said("again", T + 3_600_000, "run the tests")], async () => "loaded");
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

test("an older page whose cursor expired is looked at again once the newest page read in its place settles", async () => {
  const seeker = new PromptSeeker(10), prompt = logged("run the tests", { replied_unix_ms: T + 60_000 });
  // The older page's cursor expired: the chat reads its newest page instead, and pages none until
  // that read lands.
  let restarted = false;
  const chat = new FakeChat([said("again", T + 3_600_000, "run the tests")], async () => {
    if (!restarted) { restarted = true; chat.reads = true; return "restarting"; }
    if (chat.reads) return "restarting";
    chat.loaded = [said("prev", T - 60_000, "lint"), said("it", T + 1_000, "run the tests"), said("ri", T + 30_000, "done", "reply"), ...chat.loaded!]; chat.older = false;
    return "loaded";
  });
  chat.older = true;
  const seeking = seeker.seek(chat, prompt);
  expect(await Promise.race([seeking.then(() => "ended"), ticks(20).then(() => "waiting")])).toBe("waiting");
  expect([chat.loads, chat.shown, chat.tails]).toEqual([1, [], 0]);
  // The newest page lands, history over again from a new cursor: its older page holds the prompt.
  chat.loaded = [said("again", T + 3_600_000, "run the tests"), said("r", T + 3_700_000, "done", "reply")]; chat.reads = false;
  seeker.readSettled(); await seeking;
  expect([chat.loads, chat.shown, chat.tails]).toEqual([2, ["it"], 0]);
});

test("an older page a Refresh superseded has the current transcript looked at again, the Refresh already landed or not", async () => {
  const seeker = new PromptSeeker(10);
  const later = [said("again", T + 3_600_000, "run the tests"), said("r", T + 3_700_000, "done", "reply")];
  const refreshed = [said("prev", T - 60_000, "lint"), said("it", T + 1_000, "run the tests"), said("a", T + 50_000, "ok", "reply"), ...later];
  // Refresh drew the prompt and settled before the older page returned, dropped: no read is out.
  const landed = new FakeChat(later, async () => { landed.loaded = refreshed; landed.older = false; return "superseded"; });
  landed.older = true;
  await seeker.seek(landed, logged("run the tests", { replied_unix_ms: T + 60_000, reply: "ok" }));
  expect([landed.loads, landed.shown, landed.tails]).toEqual([1, ["it"], 0]);
  // Refresh's read still out when the page was dropped: looked at again once it settles.
  const pending = new FakeChat(later, async () => { pending.reads = true; return "superseded"; });
  pending.older = true;
  const seeking = seeker.seek(pending, logged("run the tests", { replied_unix_ms: T + 60_000, reply: "ok" }));
  expect(await Promise.race([seeking.then(() => "ended"), ticks(20).then(() => "waiting")])).toBe("waiting");
  expect([pending.loads, pending.shown, pending.tails]).toEqual([1, [], 0]);
  pending.loaded = refreshed; pending.older = false; pending.reads = false;
  seeker.readSettled(); await seeking;
  expect([pending.loads, pending.shown, pending.tails]).toEqual([1, ["it"], 0]);
});

test("an older page superseded after Refresh drew the prompt outlines it at once, though a poll started since", async () => {
  const seeker = new PromptSeeker(10);
  const later = [said("again", T + 3_600_000, "run the tests"), said("r", T + 3_700_000, "done", "reply")];
  const refreshed = [said("prev", T - 60_000, "lint"), said("it", T + 1_000, "run the tests"), said("a", T + 50_000, "ok", "reply"), ...later];
  // Refresh drew the prompt and settled; the next poll is out when the older page is dropped.
  const chat = new FakeChat(later, async () => { chat.loaded = refreshed; chat.older = false; chat.reads = true; return "superseded"; });
  chat.older = true;
  const seeking = seeker.seek(chat, logged("run the tests", { reply: "ok" }));
  expect(await Promise.race([seeking.then(() => "ended"), ticks(20).then(() => "waiting")])).toBe("ended");
  expect([chat.loads, chat.shown, chat.tails]).toEqual([1, ["it"], 0]);
});

test("a search waiting on a read ends on cancel; before the chat's first read lands it waits, with no timer, for it", async () => {
  const seeker = new PromptSeeker(10);
  const chat = new FakeChat([said("prev", T - 5_000, "x"), said("r", T + 5_000, "done", "reply")]);
  chat.reads = true;
  const looked = chat.looked(), seeking = seeker.seek(chat, logged("next"));
  await looked;
  seeker.cancel();
  chat.loaded = [...chat.loaded!, said("q", T + 10_000, "next"), said("qr", T + 12_000, "done", "reply")];
  await seeking;
  expect(chat.shown).toEqual([]);
  vi.useFakeTimers();
  try {
    const paused = new FakeChat(null);
    paused.reads = true;
    const pausedLooked = paused.looked(), waiting = seeker.seek(paused, logged("next"));
    await pausedLooked;
    expect(vi.getTimerCount()).toBe(0);
    const relooked = paused.looked();
    vi.advanceTimersByTime(600_000);
    expect(await Promise.race([relooked.then(() => "looked"), waiting.then(() => "ended"), ticks(20).then(() => "waiting")])).toBe("waiting");
    paused.loaded = [said("prev", T - 5_000, "x"), said("q", T + 10_000, "next"), said("qr", T + 12_000, "done", "reply")];
    seeker.readSettled(); await waiting;
    expect([paused.shown, paused.tails]).toEqual([["q"], 0]);
  } finally {
    vi.useRealTimers();
  }
});

test("the chat leaving ends the search after the page it waited on", async () => {
  const seeker = new PromptSeeker(10);
  const page = Promise.withResolvers<OlderPage>();
  const chat = new FakeChat([], () => page.promise);
  chat.older = true;
  const looked = chat.looked(), seeking = seeker.seek(chat, logged("a"));
  await looked;
  chat.gone = true; chat.loaded = [said("a1", T + 1_000, "a"), said("ra", T + 2_000, "done", "reply")]; chat.older = false;
  page.resolve("loaded"); await seeking;
  expect([chat.shown.length, chat.tails]).toEqual([0, 0]);
});

test("Open waits for the read out however long it runs, with no timer of its own, then outlines what it brings", async () => {
  vi.useFakeTimers();
  try {
    const seeker = new PromptSeeker(10), finished = logged("next", { state: "replied", replied_unix_ms: T + 60_000 });
    // The chat as last read ends before the prompt; its read is out and outlasts the bridge's minute.
    const chat = new FakeChat([said("r", T - 5_000, "done", "reply")]);
    chat.reads = true;
    const looked = chat.looked(), seeking = seeker.seek(chat, finished);
    await looked;
    expect([vi.getTimerCount(), chat.tails, chat.shown]).toEqual([0, 1, []]);
    const relooked = chat.looked();
    vi.advanceTimersByTime(61_000);
    expect(await Promise.race([relooked.then(() => "looked"), seeking.then(() => "ended"), ticks(20).then(() => "waiting")])).toBe("waiting");
    chat.loaded = [...chat.loaded!, said("q", T + 1_000, "next"), said("a", T + 50_000, "done", "reply")]; chat.reads = false;
    seeker.readSettled(); await seeking;
    expect([chat.shown, chat.tails]).toEqual([["q"], 1]);
  } finally {
    vi.useRealTimers();
  }
});

test("a waiting Open scans the chat again only when its entries changed", async () => {
  const seeker = new PromptSeeker(10), scans = { n: 0 };
  const chat = new FakeChat(counted([said("r", T - 5_000, "done", "reply")], scans));
  chat.reads = true;
  const looked = chat.looked(), seeking = seeker.seek(chat, logged("next"));
  await looked;
  // Reads that bring nothing (one that failed keeps the entries as they were) wake it, unscanned.
  for (let i = 0; i < 3; i++) { const relooked = chat.looked(); seeker.readSettled(); await relooked; }
  expect([scans.n, chat.tails]).toEqual([1, 1]);
  chat.loaded = counted([said("r", T - 5_000, "done", "reply"), said("q", T + 10_000, "next"), said("qr", T + 12_000, "done", "reply")], scans);
  seeker.readSettled(); await seeking;
  expect([chat.shown, scans.n]).toEqual([["q"], 2]);
});

test("a successful empty poll keeps the chat's entries, so a waiting Open does not scan them again", async () => {
  const seeker = new PromptSeeker(10), kinds = { n: 0 };
  // Every scan reads the first entry's kind; the live read itself never does.
  const first = Object.defineProperty(said("r", T - 5_000, "done", "reply"), "kind", { get: () => { kinds.n++; return "reply"; }, enumerable: true });
  const held: TranscriptPage = { after: "a1", session_id: "s1", entries: [first] };
  const chat = new FakeChat([first]);
  // One poll as Detail.refreshChat makes it: readLive merges the after page into the entries.
  const poll = async (page: TranscriptPage) => {
    const live = await readLive(held, () => ({ entries: chat.loaded!, hasOlder: false }), async () => page, () => true);
    chat.loaded = live!.entries;
    seeker.readSettled();
  };
  chat.reads = true;
  const looked = chat.looked(), seeking = seeker.seek(chat, logged("next"));
  await looked;
  const scanned = kinds.n;
  expect(scanned).toBeGreaterThan(0);
  for (let i = 0; i < 3; i++) { const relooked = chat.looked(); await poll({ after: "a1", session_id: "s1", entries: [], resent: [] }); await relooked; }
  expect([kinds.n, chat.tails, chat.shown]).toEqual([scanned, 1, []]);
  await poll({ after: "a2", session_id: "s1", entries: [said("q", T + 10_000, "next"), said("qr", T + 12_000, "done", "reply")], resent: [] }); await seeking;
  expect(chat.shown).toEqual(["q"]);
});

test("a completed prompt is never outlined at a repeat sent after its completion, whichever read brings it", async () => {
  const seeker = new PromptSeeker(10), finished = logged("next", { state: "replied", replied_unix_ms: T + 60_000 });
  const chat = new FakeChat([said("r", T - 5_000, "done", "reply")]);
  chat.reads = true;
  const looked = chat.looked(), seeking = seeker.seek(chat, finished);
  await looked;
  // A Refresh supersedes the read out (Detail drops that one's settling) and lands a page of the
  // same session holding only the words sent again after the completion.
  chat.loaded = [said("again", T + 120_000, "next"), said("a2", T + 130_000, "ok", "reply")]; chat.reads = false;
  seeker.readSettled(); await seeking;
  expect([chat.shown, chat.tails]).toEqual([[], 1]);
  seeker.readSettled();
  await ticks(20);
  expect(chat.shown).toEqual([]);
});

test("the reader leaving the tail while Open waits ends it, even back at the tail when the prompt enters", async () => {
  const seeker = new PromptSeeker(10), finished = logged("next", { replied_unix_ms: T + 60_000 });
  // Finished: the reader scrolled up while the read out ran; its arrival with the prompt moves nothing.
  const chat = new FakeChat([said("r", T - 5_000, "done", "reply")]);
  chat.reads = true;
  const looked = chat.looked(), seeking = seeker.seek(chat, finished);
  await looked;
  chat.follows = false;
  chat.loaded = [...chat.loaded!, said("q", T + 1_000, "next"), said("qr", T + 2_000, "done", "reply")]; chat.reads = false;
  seeker.readSettled(); await seeking;
  expect([chat.shown, chat.tails]).toEqual([[], 1]);
  // The reader's scroll away ends it at once, even if they are back at the tail when the prompt
  // enters.
  const back = new FakeChat([said("prev", T - 5_000, "x"), said("r", T + 5_000, "done", "reply")]);
  back.reads = true;
  const backLooked = back.looked(), backSeeking = seeker.seek(back, logged("next"));
  await backLooked;
  seeker.readerMoved(); await backSeeking;
  back.loaded = [...back.loaded!, said("q", T + 10_000, "next"), said("qr", T + 12_000, "done", "reply")]; back.reads = false;
  seeker.readSettled();
  await ticks(20);
  expect([back.shown, back.tails]).toEqual([[], 1]);
  // Not yet waiting at the tail (an older page loading): a scroll does not end it.
  const page = Promise.withResolvers<OlderPage>();
  const loading = new FakeChat([said("z", T + 3_000_000, "zz")], () => page.promise);
  loading.older = true;
  const loadingLooked = loading.looked(), loadingSeeking = seeker.seek(loading, logged("a"));
  await loadingLooked;
  seeker.readerMoved();
  loading.loaded = [said("p", T - 1_000, "x"), said("a1", T + 1_000, "a"), said("ra", T + 2_000, "done", "reply"), ...loading.loaded!]; loading.older = false;
  page.resolve("loaded"); await loadingSeeking;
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

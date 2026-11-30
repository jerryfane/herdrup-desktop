import { expect, test } from "bun:test";
import { isMine, previousMine, PROMPT_STAMP_SLOP_MS, promptSpot } from "../src/chatJumpMine";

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
const said = (id: string, ts_ms: number, text: string, kind = "user") => ({ kind, id, ts_ms, text });
const logged = (text: string | undefined, extra: { text_truncated?: boolean; created_unix_ms?: number } = {}) => ({ text, created_unix_ms: T, ...extra });

test("a logged prompt is the first prompt with its words stamped from its creation on", () => {
  const entries = [
    said("old", T - 5 * 60_000, "run the tests"), said("r0", T - 4 * 60_000, "done", "reply"),
    said("it", T + 2_000, "run the tests"), said("r1", T + 30_000, "done", "reply"),
    said("again", T + 10 * 60_000, "run the tests"),
  ];
  expect(promptSpot(entries, logged("run the tests"), false)).toEqual({ kind: "found", id: "it" });
  // Whitespace runs collapse on both sides; another prompt's words are not it.
  expect(promptSpot(entries, logged("  run the\n\ttests "), false)).toEqual({ kind: "found", id: "it" });
  expect(promptSpot(entries, logged("run the test"), false)).toEqual({ kind: "none" });
  // A prompt queued while the agent worked lands when the agent takes it.
  expect(promptSpot([said("late", T + 9 * 60_000, "next")], logged("next"), false)).toEqual({ kind: "found", id: "late" });
  // herdr logs a terminal prompt once it detects it: the stamp may come a little before.
  expect(promptSpot([said("typed", T - 30_000, "fix it")], logged("fix it"), false)).toEqual({ kind: "found", id: "typed" });
  expect(promptSpot([said("typed", T - PROMPT_STAMP_SLOP_MS - 1, "fix it"), said("r", T + 1_000, "ok", "reply")], logged("fix it"), false)).toEqual({ kind: "none" });
});

test("a truncated logged prompt matches the prompt its text starts", () => {
  const long = said("long", T + 1_000, `${"a".repeat(40)} tail`);
  expect(promptSpot([long], logged("a".repeat(40), { text_truncated: true }), false)).toEqual({ kind: "found", id: "long" });
  expect(promptSpot([long], logged("a".repeat(40)), false)).toEqual({ kind: "none" });
});

test("a logged prompt without text is the prompt stamped nearest its creation", () => {
  const entries = [said("a", T - 50_000, "x"), said("b", T + 20_000, "y"), said("c", T + 200_000, "z")];
  expect(promptSpot(entries, logged(undefined), false)).toEqual({ kind: "found", id: "b" });
  expect(promptSpot(entries, logged(""), false)).toEqual({ kind: "found", id: "b" });
  expect(promptSpot([said("far", T + PROMPT_STAMP_SLOP_MS + 1, "z")], logged(undefined), false)).toEqual({ kind: "none" });
});

test("history not reaching back to the prompt loads older pages first, a later match or not", () => {
  const later = [said("again", T + 10 * 60_000, "run the tests"), said("r", T + 11 * 60_000, "done", "reply")];
  expect(promptSpot(later, logged("run the tests"), true)).toEqual({ kind: "older" });
  expect(promptSpot([], logged("run the tests"), true)).toEqual({ kind: "older" });
  // Nothing older left (or the pages Open reads are spent): the match loaded is taken.
  expect(promptSpot(later, logged("run the tests"), false)).toEqual({ kind: "found", id: "again" });
  // Loaded back past the slop: no older page is needed.
  expect(promptSpot([said("before", T - PROMPT_STAMP_SLOP_MS, "x"), ...later], logged("other"), true)).toEqual({ kind: "none" });
});

test("a tail that ends before the prompt was sent waits for a read; unstamped entries never count", () => {
  expect(promptSpot([said("u", T - 2 * 60_000, "x"), said("r", T - 60_000, "y", "reply")], logged("hello"), false)).toEqual({ kind: "newer" });
  expect(promptSpot([], logged("hello"), false)).toEqual({ kind: "newer" });
  expect(promptSpot([said("u", 0, "hello")], logged("hello"), false)).toEqual({ kind: "newer" });
  expect(promptSpot([said("u", 0, "hello"), said("r", T + 5_000, "hi", "reply")], logged("hello"), false)).toEqual({ kind: "none" });
});

import { describe, expect, test } from "bun:test";
import { canAnswer, chooser, guestQuestion, opensAgentDetails, opensOwnerDetails, promptByline, refusesResize, typesInTerminal, unsupportedResize, waitingForOwner, withheldFromCaller } from "../src/guestAnswersModel";

// herdrup f2df68b ChatView.swift (ChatAskCard) and GuestPaneView.swift (noteRow, showsMenuKeys).
const single = (answerable: boolean, options = ["Yes", "No"], multi = false) =>
  ({ id: "a1", answerable, questions: [{ question: "Proceed?", options, multi }] });
const guest = { guest: true as const, me: "nike", owner: "Jerry" };

describe("guest answers", () => {
  test("a guest answers like the owner until the host refuses", () => {
    expect(canAnswer(single(true), waitingForOwner(guest, false))).toBe(true);
    expect(canAnswer(single(true), waitingForOwner(guest, true))).toBe(false);
    // The owner never waits for anyone, even after a refusal.
    expect(waitingForOwner({ guest: false }, true)).toBeNull();
  });

  test("only a withheld single-select question marks an older host", () => {
    expect(withheldFromCaller(single(false))).toBe(true);
    expect(withheldFromCaller(single(true))).toBe(false);
    expect(withheldFromCaller(single(false, ["a", "b"], true))).toBe(false);
    expect(withheldFromCaller(single(false, []))).toBe(false);
    expect(withheldFromCaller({ id: "a2", answerable: false, questions: [single(false).questions[0]!, single(false).questions[0]!] })).toBe(false);
    // An HTML form's answerable is always false and its one-question fallback looks withheld;
    // form_answerable says whether this caller may answer.
    expect(withheldFromCaller({ ...single(false), form: { fields: [] }, form_answerable: true })).toBe(false);
  });

  test("an answer is credited as native does", () => {
    expect(chooser({ guest: false }, null)).toBe("You chose ");
    expect(chooser(guest, null)).toBe("Chosen: ");
    expect(chooser(guest, "Jerry")).toBe("Jerry chose ");
  });

  test("menu keys show only on the terminal while the agent waits and the host lets the guest answer", () => {
    expect(guestQuestion("docs", "Jerry", "needsYou", false, true)).toEqual({ banner: "docs is asking a question · answer with the keys below", tone: "waiting", menuKeys: true, label: null });
    expect(guestQuestion("docs", "Jerry", "needsYou", false, false)).toEqual({ banner: "docs is asking a question", tone: "waiting", menuKeys: false, label: null });
    expect(guestQuestion("docs", "Jerry", "needsYou", true, true)).toEqual({ banner: "docs is asking a question only Jerry can answer", tone: "waiting", menuKeys: false, label: "needs Jerry" });
  });

  test("otherwise the line is the view-only reminder, never a resize error", () => {
    expect(guestQuestion("docs", "Jerry", "working", false, true).banner).toBe("Terminal is view-only · send messages below");
    expect(guestQuestion("docs", "Jerry", "idle", false, false, true)).toEqual({ banner: "View-only · this host doesn't support guest resizing", tone: "faint", menuKeys: false, label: null });
    expect(guestQuestion("docs", "Jerry", "stopped", false, true).banner).toBeNull();
  });

  test("a page that types into the terminal is not told it is view-only", () => {
    expect(guestQuestion("docs", "Jerry", "working", false, true, false, true).banner).toBeNull();
    expect(guestQuestion("docs", "Jerry", "needsYou", false, true, false, true).menuKeys).toBe(true);
  });
});

// PR #308 review P2-2, P3-3: a web owner's grant scope decides terminal input, and its refusals of
// a resize go the way a guest's do.
describe("web owner terminal", () => {
  test("only the owner's own page and a terminal-scope web owner's type into the terminal", () => {
    expect(typesInTerminal({ guest: false }, undefined)).toBe(true);
    expect(typesInTerminal({ guest: true }, { ownerScope: "terminal" })).toBe(true);
    expect(typesInTerminal({ guest: true }, { ownerScope: "chat" })).toBe(false);
    expect(typesInTerminal({ guest: true }, {})).toBe(false);
    expect(typesInTerminal({ guest: true }, undefined)).toBe(false);
  });

  test("a resize refused for a guest or for an owner's scope keeps the host's grid; anything else is an error", () => {
    expect(refusesResize("Error: herdr: guest_forbidden: guests can't resize")).toBe(true);
    expect(refusesResize("Error: herdr: owner_forbidden: not in this scope")).toBe(true);
    expect(refusesResize("Error: herdr: pane_not_found: gone")).toBe(false);
    expect(unsupportedResize("Error: herdr 0.9.5 does not know pane.set_pty_size")).toBe(true);
    expect(unsupportedResize("Error: this herdr does not support pane.set_pty_size (no cap)")).toBe(true);
    expect(unsupportedResize("Error: herdr: pane_not_found: gone")).toBe(false);
  });

  test("only the owner on desktop or a web owner link opens owner detail sheets", () => {
    expect(opensOwnerDetails(false, undefined)).toBe(true);
    expect(opensOwnerDetails(true, "chat")).toBe(true);
    expect(opensOwnerDetails(true, "terminal")).toBe(true);
    expect(opensOwnerDetails(true, undefined)).toBe(false);
  });

  test("per-agent details open for guests only when guest_tools is advertised", () => {
    expect(opensAgentDetails(false, undefined, false)).toBe(true);
    expect(opensAgentDetails(true, "chat", false)).toBe(true);
    expect(opensAgentDetails(true, undefined, false)).toBe(false);
    expect(opensAgentDetails(true, undefined, true)).toBe(true);
  });
});

// Owner report 2026-11-03: Chat did not say when a shared user sent a prompt. ChatView.swift's
// byline names a prompt that is not the reader's own; herdr reports author and author_name.
describe("prompt byline", () => {
  test("the owner sees who of the guests wrote a prompt", () => {
    expect(promptByline({ guest: false }, "guest", "nike")).toBe("nike · guest");
    expect(promptByline({ guest: false }, "guest", undefined)).toBe("Guest · guest");
    expect(promptByline({ guest: false }, "owner", undefined)).toBeNull();
  });
  test("a guest sees the owner's and other guests' prompts named, never their own", () => {
    expect(promptByline(guest, "owner", undefined)).toBe("Jerry");
    expect(promptByline(guest, undefined, undefined)).toBe("Jerry");
    expect(promptByline(guest, "guest", "nike")).toBeNull();
    expect(promptByline(guest, "guest", "jerry-2")).toBe("jerry-2 · guest");
    expect(promptByline({ ...guest, owner: "" }, "owner", undefined)).toBeNull();
  });
});

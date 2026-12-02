import { describe, expect, test } from "bun:test";
import { hostEditorView, moreSummary, signInOf } from "../src/hostEditor";

describe("host editor view", () => {
  test("adding with the switch on connects: Save & Connect, password field only for password sign-in", () => {
    expect(hostEditorView({ editing: false, signIn: "key", connect: true })).toEqual({ passwordField: false, connectSwitch: true, submit: "Save & Connect", connects: true });
    expect(hostEditorView({ editing: false, signIn: "password", connect: true }).passwordField).toBe(true);
  });

  test("adding with the switch off only saves, and asks no password", () => {
    expect(hostEditorView({ editing: false, signIn: "password", connect: false })).toEqual({ passwordField: false, connectSwitch: true, submit: "Save", connects: false });
  });

  test("an edit saves without connecting and offers no switch, whatever the switch holds", () => {
    expect(hostEditorView({ editing: true, signIn: "password", connect: true })).toEqual({ passwordField: false, connectSwitch: false, submit: "Save", connects: false });
  });

  test("a saved host without a key file signs in with a password; a new one starts on the key file", () => {
    expect(signInOf("", true)).toBe("password");
    expect(signInOf("  ", true)).toBe("password");
    expect(signInOf("~/.ssh/id", true)).toBe("key");
    expect(signInOf("", false)).toBe("key");
    expect(signInOf(undefined, false)).toBe("key");
  });

  test("More options reads back only what differs from the defaults", () => {
    expect(moreSummary("22", "")).toBe("");
    expect(moreSummary("", " ")).toBe("");
    expect(moreSummary("2222", "")).toBe("port 2222");
    expect(moreSummary("22", "work")).toBe("session work");
    expect(moreSummary(" 2222 ", " work ")).toBe("port 2222 · session work");
  });
});

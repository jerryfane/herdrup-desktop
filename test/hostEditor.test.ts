import { describe, expect, test } from "bun:test";
import { hostEditorView, keyPathOf, moreSummary, parsePort, signInOf } from "../src/hostEditor";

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

  test("a saved or prefilled host without a key file signs in with a password; a blank Add starts on the key file", () => {
    expect(signInOf({ keyPath: "" })).toBe("password");
    expect(signInOf({ keyPath: "  " })).toBe("password");
    expect(signInOf({ keyPath: "~/.ssh/id" })).toBe("key");
    // The account fallback's prefill of a known password host (hosts.ts pairSynced).
    expect(signInOf({ host: "h", user: "u", port: 22, keyPath: "" })).toBe("password");
    expect(signInOf(undefined)).toBe("key");
  });

  test("the port is a whole number from 1 to 65535; only an empty field means 22", () => {
    expect(parsePort("")).toBe(22);
    expect(parsePort("  ")).toBe(22);
    expect(parsePort("2222")).toBe(2222);
    expect(parsePort(" 1 ")).toBe(1);
    expect(parsePort("65535")).toBe(65535);
    for (const bad of ["0", "70000", "65536", "-1", "22.5", "2e3", "abc", "0x16"]) expect(parsePort(bad)).toBeNull();
  });

  test("the key path is the trimmed value the save writes; whitespace alone is none", () => {
    expect(keyPathOf("key", "  ~/.ssh/id  ")).toBe("~/.ssh/id");
    expect(keyPathOf("key", "   ")).toBe("");
    expect(keyPathOf("password", "~/.ssh/id")).toBe("");
  });

  test("More options reads back only what differs from the defaults, from the parsed port", () => {
    expect(moreSummary(22, "")).toBe("");
    expect(moreSummary(22, " ")).toBe("");
    expect(moreSummary(2222, "")).toBe("port 2222");
    expect(moreSummary(22, "work")).toBe("session work");
    expect(moreSummary(2222, " work ")).toBe("port 2222 · session work");
    expect(moreSummary(parsePort("0"), "")).toBe("");
  });
});

import { describe, expect, test } from "bun:test";
import { boardAfter, boardOf, connectionChanged, ownerWrites } from "../src/shellModel";

describe("offline demo mode shell isolation", () => {
  const realState = { demo: false, guest: undefined };
  const demoState = { demo: true, guest: undefined };
  const realBoard = { machineID: "alice@real.example:22" };
  const demoBoard = { machineID: "demo" };

  test("connectionChanged detects switching into and out of demo mode", () => {
    expect(connectionChanged(realState, demoState)).toBe(true);
    expect(connectionChanged(demoState, realState)).toBe(true);
    expect(connectionChanged(demoState, demoState)).toBe(false);
  });

  test("boardOf strictly isolates demo board from real machines", () => {
    expect(boardOf(demoState, demoBoard)).toBe(true);
    expect(boardOf(demoState, realBoard)).toBe(false);
    expect(boardOf(realState, realBoard)).toBe(true);
    expect(boardOf(realState, demoBoard)).toBe(false);
  });

  test("boardAfter drops previous board when switching between demo and real", () => {
    expect(boardAfter(realState, demoState, realBoard)).toBeNull();
    expect(boardAfter(demoState, realState, demoBoard)).toBeNull();
    expect(boardAfter(demoState, demoState, demoBoard)).toBe(demoBoard);
  });

  test("ownerWrites is disabled in demo mode", () => {
    expect(ownerWrites(demoState, false)).toBe(false);
    expect(ownerWrites(realState, false)).toBe(true);
  });
});

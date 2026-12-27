import { expect, test } from "bun:test";
import { agyHarness, chatAvailableFor, chatHarness, claudeHarness, codexHarness, externalChatHarness, ompHarness } from "../src/topicsModel";

test("agyHarness, claudeHarness, and codexHarness match plain or named builds and stay distinct", () => {
  expect(["agy", "AGY", "agy-cli", "agy 1.5", "agyx", "omp", "claude", ""].map(agyHarness)).toEqual([
    true, true, true, true, false, false, false, false,
  ]);
  expect(["claude", "CLAUDE", "claude-code", "claude 2", "claudex", "omp", "codex", ""].map(claudeHarness)).toEqual([
    true, true, true, true, false, false, false, false,
  ]);
  expect(["codex", "CODEX", "codex-cli", "codex 1", "codexx", "omp", "claude", ""].map(codexHarness)).toEqual([
    true, true, true, true, false, false, false, false,
  ]);
  expect(ompHarness("agy")).toBe(false);
  expect(ompHarness("claude")).toBe(false);
  expect(ompHarness("codex")).toBe(false);
  expect(chatHarness("omp")).toBe(true);
  expect(chatHarness("agy")).toBe(true);
  expect(chatHarness("claude")).toBe(true);
  expect(chatHarness("codex")).toBe(true);
  expect(chatHarness("gemini")).toBe(false);
  expect(externalChatHarness("claude")).toBe(true);
  expect(externalChatHarness("codex")).toBe(true);
  expect(externalChatHarness("omp")).toBe(false);
  expect(externalChatHarness("agy")).toBe(false);
});

test("chatAvailableFor gates agy, claude, and codex on their server capabilities for desktop and web/guest views", () => {
  // Desktop owner view (guest: false)
  expect(chatAvailableFor("omp", false, {}, undefined)).toBe(true);
  expect(chatAvailableFor("agy", false, {}, undefined)).toBe(false);
  expect(chatAvailableFor("agy", false, undefined, undefined)).toBe(false);
  expect(chatAvailableFor("agy", false, { transcriptAgy: true }, undefined)).toBe(true);
  expect(chatAvailableFor("claude", false, {}, undefined)).toBe(false);
  expect(chatAvailableFor("claude", false, { transcriptAgy: true, transcriptCodex: true }, undefined)).toBe(false);
  expect(chatAvailableFor("claude", false, { transcriptClaude: true }, undefined)).toBe(true);
  expect(chatAvailableFor("claude-code", false, { transcriptClaude: true }, undefined)).toBe(true);
  expect(chatAvailableFor("codex", false, {}, undefined)).toBe(false);
  expect(chatAvailableFor("codex", false, { transcriptAgy: true, transcriptClaude: true }, undefined)).toBe(false);
  expect(chatAvailableFor("codex", false, { transcriptCodex: true }, undefined)).toBe(true);
  expect(chatAvailableFor("gemini", false, { transcriptAgy: true, transcriptClaude: true, transcriptCodex: true }, undefined)).toBe(false);

  // Web / guest view (guest: true)
  expect(chatAvailableFor("omp", true, {}, { available: true })).toBe(true);
  expect(chatAvailableFor("omp", true, {}, { available: false })).toBe(false);
  expect(chatAvailableFor("agy", true, {}, { available: true })).toBe(false);
  expect(chatAvailableFor("agy", true, {}, { available: false, transcriptAgy: true })).toBe(false);
  expect(chatAvailableFor("agy", true, {}, { available: true, transcriptAgy: true })).toBe(true);
  expect(chatAvailableFor("agy", true, {}, null)).toBe(false);
  expect(chatAvailableFor("claude", true, {}, { available: true })).toBe(false);
  expect(chatAvailableFor("claude", true, {}, { available: false, transcriptClaude: true })).toBe(false);
  expect(chatAvailableFor("claude", true, {}, { available: true, transcriptCodex: true })).toBe(false);
  expect(chatAvailableFor("claude", true, {}, { available: true, transcriptClaude: true })).toBe(true);
  expect(chatAvailableFor("claude", true, {}, null)).toBe(false);
  expect(chatAvailableFor("codex", true, {}, { available: true })).toBe(false);
  expect(chatAvailableFor("codex", true, {}, { available: false, transcriptCodex: true })).toBe(false);
  expect(chatAvailableFor("codex", true, {}, { available: true, transcriptClaude: true })).toBe(false);
  expect(chatAvailableFor("codex", true, {}, { available: true, transcriptCodex: true })).toBe(true);
  expect(chatAvailableFor("codex", true, {}, null)).toBe(false);
  expect(chatAvailableFor("gemini", true, {}, { available: true, transcriptAgy: true, transcriptClaude: true, transcriptCodex: true })).toBe(false);
});

import { describe, expect, test } from "bun:test";
import { agentToolKey } from "../src/chatToolsModel";
import { ChatToolsMemory } from "../src/chatToolsMemory";

describe("ChatToolsMemory", () => {
 const m1A = agentToolKey({ machineID: "m1", session: "", paneID: "p1" });
 const m1B = agentToolKey({ machineID: "m1", session: "", paneID: "p2" });
 const m2A = agentToolKey({ machineID: "m2", session: "", paneID: "p1" });

 test("remembers open tab and terminal per agent, isolated by machine and pane", () => {
  const mem = new ChatToolsMemory();
  mem.rememberOpen(m1A, "terminal");
  mem.rememberTerminal(m1A, "shell-1");

  expect(mem.planRestore(m1A, { hasPendingRequest: false, narrow: false })).toEqual({
   kind: "open",
   tab: "terminal",
   terminalID: "shell-1",
  });
  expect(mem.planRestore(m1B, { hasPendingRequest: false, narrow: false })).toEqual({ kind: "none" });
  expect(mem.planRestore(m2A, { hasPendingRequest: false, narrow: false })).toEqual({ kind: "none" });
 });

 test("forget clears remembered state on explicit user close", () => {
  const mem = new ChatToolsMemory();
  mem.rememberOpen(m1A, "files");
  mem.forget(m1A);
  expect(mem.get(m1A)).toBeUndefined();
  expect(mem.planRestore(m1A, { hasPendingRequest: false, narrow: false })).toEqual({ kind: "none" });
 });

 test("narrow layout restores nothing visible but primes remembered terminal and tab", () => {
  const mem = new ChatToolsMemory();
  mem.rememberOpen(m1A, "terminal", { terminalID: "shell-2" });
  expect(mem.planRestore(m1A, { hasPendingRequest: false, narrow: true })).toEqual({
   kind: "prime_only",
   tab: "terminal",
   terminalID: "shell-2",
  });
  // Entry is still retained for when layout widens or user opens toolbar.
  expect(mem.planRestore(m1A, { hasPendingRequest: false, narrow: false })).toEqual({
   kind: "open",
   tab: "terminal",
   terminalID: "shell-2",
  });
 });

 test("pending agent request wins over restored tab", () => {
  const mem = new ChatToolsMemory();
  mem.rememberOpen(m1A, "terminal", { terminalID: "shell-1" });
  expect(mem.planRestore(m1A, { hasPendingRequest: true, narrow: false })).toEqual({ kind: "none" });
 });

 test("preview restores open machine file, but skips restoring empty preview", () => {
  const mem = new ChatToolsMemory();
  mem.rememberOpen(m1A, "preview");
  expect(mem.planRestore(m1A, { hasPendingRequest: false, narrow: false })).toEqual({ kind: "none" });

  mem.rememberPreview(m1A, "/work/readme.md");
  expect(mem.planRestore(m1A, { hasPendingRequest: false, narrow: false })).toEqual({
   kind: "open",
   tab: "preview",
   previewPath: "/work/readme.md",
  });

  // Attachment or cleared preview drops previewPath.
  mem.rememberPreview(m1A, undefined);
  expect(mem.planRestore(m1A, { hasPendingRequest: false, narrow: false })).toEqual({ kind: "none" });
 });

 test("prune forgets gone agents only within the matching machine and session", () => {
  const mem = new ChatToolsMemory();
  mem.rememberOpen(m1A, "prompts");
  mem.rememberOpen(m1B, "files");
  mem.rememberOpen(m2A, "terminal", { terminalID: "shell-m2" });

  mem.prune({ machineID: "m1", session: "default" }, new Set(["p2"]));
  expect(mem.get(m1A)).toBeUndefined();
  expect(mem.get(m1B)?.tab).toBe("files");
  expect(mem.get(m2A)?.terminalID).toBe("shell-m2");
 });

 test("stays bounded by LRU eviction", () => {
  const mem = new ChatToolsMemory(2);
  const k1 = agentToolKey({ machineID: "m1", paneID: "p1" });
  const k2 = agentToolKey({ machineID: "m1", paneID: "p2" });
  const k3 = agentToolKey({ machineID: "m1", paneID: "p3" });

  mem.rememberOpen(k1, "files");
  mem.rememberOpen(k2, "prompts");
  // Touch k1 so k2 becomes oldest.
  mem.rememberOpen(k1, "terminal");
  mem.rememberOpen(k3, "files");

  expect(mem.size).toBe(2);
  expect(mem.get(k2)).toBeUndefined();
  expect(mem.get(k1)?.tab).toBe("terminal");
  expect(mem.get(k3)?.tab).toBe("files");
 });
});

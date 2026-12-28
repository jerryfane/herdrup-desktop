import { describe, expect, test } from "bun:test";
import {
 directoryContains,
 isBroadDirectory,
 normalizeScopePath,
 orderToolTerminals,
 type ScopedTerminal,
 type TerminalScopeContext,
} from "../src/chatToolTerminalsScope";

interface Case {
 name: string;
 context: TerminalScopeContext;
 terminals: ScopedTerminal[];
 expectedOrder: string[];
}

const CASES: Case[] = [
 {
  name: "1. exact directory match prioritized before others",
  context: { machineID: "m1", agentDirs: ["/a/b"] },
  terminals: [
   { paneID: "p1", machineID: "m1", cwd: "/x/y" },
   { paneID: "p2", machineID: "m1", cwd: "/a/b" },
  ],
  expectedOrder: ["p2", "p1"],
 },
 {
  name: "2. subdirectory match prioritized before parent and unrelated dirs",
  context: { machineID: "m1", agentDirs: ["/a/b"] },
  terminals: [
   { paneID: "p1", machineID: "m1", cwd: "/a" },
   { paneID: "p2", machineID: "m1", cwd: "/a/b/sub/dir" },
   { paneID: "p3", machineID: "m1", cwd: "/z" },
  ],
  expectedOrder: ["p2", "p1", "p3"],
 },
 {
  name: "3. sibling prefix is not prioritized",
  context: { machineID: "m1", agentDirs: ["/a/b"] },
  terminals: [
   { paneID: "p1", machineID: "m1", cwd: "/a/bc" },
   { paneID: "p2", machineID: "m1", cwd: "/a/b" },
  ],
  expectedOrder: ["p2", "p1"],
 },
 {
  name: "4. trailing slashes normalized while preserving server order",
  context: { machineID: "m1", agentDirs: ["/a/b///"] },
  terminals: [
   { paneID: "p1", machineID: "m1", cwd: "/x/y" },
   { paneID: "p2", machineID: "m1", cwd: "/a/b/" },
   { paneID: "p3", machineID: "m1", cwd: "/a/b/c/" },
  ],
  expectedOrder: ["p2", "p3", "p1"],
 },
 {
  name: "5. root directory never matches and preserves server order",
  context: { machineID: "m1", agentDirs: ["/"] },
  terminals: [
   { paneID: "p1", machineID: "m1", cwd: "/a/b" },
   { paneID: "p2", machineID: "m1", cwd: "/" },
  ],
  expectedOrder: ["p1", "p2"],
 },
 {
  name: "6. home directory /root never matches",
  context: { machineID: "m1", agentDirs: ["/root"] },
  terminals: [
   { paneID: "p1", machineID: "m1", cwd: "/other" },
   { paneID: "p2", machineID: "m1", cwd: "/root/proj" },
   { paneID: "p3", machineID: "m1", cwd: "/root" },
  ],
  expectedOrder: ["p1", "p2", "p3"],
 },
 {
  name: "7. home directory /Users/alice never matches",
  context: { machineID: "m1", agentDirs: ["/Users/alice"] },
  terminals: [
   { paneID: "p1", machineID: "m1", cwd: "/tmp" },
   { paneID: "p2", machineID: "m1", cwd: "/Users/alice/proj" },
  ],
  expectedOrder: ["p1", "p2"],
 },
 {
  name: "8. home directory /home/alice never matches",
  context: { machineID: "m1", agentDirs: ["/home/alice"] },
  terminals: [
   { paneID: "p1", machineID: "m1", cwd: "/tmp" },
   { paneID: "p2", machineID: "m1", cwd: "/home/alice/proj" },
  ],
  expectedOrder: ["p1", "p2"],
 },
 {
  name: "9. explicit custom homeDir never matches",
  context: { machineID: "m1", agentDirs: ["/srv/me"], homeDir: "/srv/me" },
  terminals: [
   { paneID: "p1", machineID: "m1", cwd: "/tmp" },
   { paneID: "p2", machineID: "m1", cwd: "/srv/me/app" },
  ],
  expectedOrder: ["p1", "p2"],
 },
 {
  name: "10. unknown / empty agent directory preserves server order",
  context: { machineID: "m1", agentDirs: [""] },
  terminals: [
   { paneID: "p1", machineID: "m1", cwd: "/a/b" },
   { paneID: "p2", machineID: "m1", cwd: "/c/d" },
  ],
  expectedOrder: ["p1", "p2"],
 },
 {
  name: "11. other machine is not prioritized even with same cwd",
  context: { machineID: "m1", agentDirs: ["/a/b"] },
  terminals: [
   { paneID: "p1", machineID: "m2", cwd: "/a/b" },
   { paneID: "p2", machineID: "m1", cwd: "/a/b" },
  ],
  expectedOrder: ["p2", "p1"],
 },
 {
  name: "12. HerdrUp folder sibling agent dirs prioritized while preserving server order in each group",
  context: { machineID: "m1", agentDirs: ["/a/b", "/c/d"] },
  terminals: [
   { paneID: "p1", machineID: "m1", cwd: "/e/f" },
   { paneID: "p2", machineID: "m1", cwd: "/c/d/sub" },
   { paneID: "p3", machineID: "m1", cwd: "/g/h" },
   { paneID: "p4", machineID: "m1", cwd: "/a/b" },
  ],
  expectedOrder: ["p2", "p4", "p1", "p3"],
 },
 {
  name: "13. older server without cwd on any terminal preserves server order",
  context: { machineID: "m1", agentDirs: ["/a/b"] },
  terminals: [
   { paneID: "p1", machineID: "m1", cwd: "" },
   { paneID: "p2", machineID: "m1" },
  ],
  expectedOrder: ["p1", "p2"],
 },
 {
  name: "14. empty terminal list",
  context: { machineID: "m1", agentDirs: ["/a/b"] },
  terminals: [],
  expectedOrder: [],
 },
 {
  name: "15. terminal without cwd stays visible after matching terminals",
  context: { machineID: "m1", agentDirs: ["/a/b"] },
  terminals: [
   { paneID: "p1", machineID: "m1", cwd: "" },
   { paneID: "p2", machineID: "m1", cwd: "/a/b" },
  ],
  expectedOrder: ["p2", "p1"],
 },
 {
  name: "16. cwd matches even after cd moved foregroundCwd elsewhere",
  context: { machineID: "m1", agentDirs: ["/a/b"] },
  terminals: [
   { paneID: "p1", machineID: "m1", cwd: "/x/y", foregroundCwd: "/z" },
   { paneID: "p2", machineID: "m1", cwd: "/a/b", foregroundCwd: "/tmp" },
  ],
  expectedOrder: ["p2", "p1"],
 },
 {
  name: "17. foregroundCwd matches when cwd is elsewhere",
  context: { machineID: "m1", agentDirs: ["/a/b"] },
  terminals: [
   { paneID: "p1", machineID: "m1", cwd: "/x/y", foregroundCwd: "/z" },
   { paneID: "p2", machineID: "m1", cwd: "/tmp", foregroundCwd: "/a/b/sub" },
  ],
  expectedOrder: ["p2", "p1"],
 },
 {
  name: "18. neither cwd nor foregroundCwd matches preserves server order",
  context: { machineID: "m1", agentDirs: ["/a/b"] },
  terminals: [
   { paneID: "p1", machineID: "m1", cwd: "/tmp", foregroundCwd: "/x/y" },
   { paneID: "p2", machineID: "m1", cwd: "/var", foregroundCwd: "/opt" },
  ],
  expectedOrder: ["p1", "p2"],
 },
 {
  name: "19. foregroundCwd alone prioritizes matching terminals",
  context: { machineID: "m1", agentDirs: ["/a/b"] },
  terminals: [
   { paneID: "p1", machineID: "m1", foregroundCwd: "/x/y" },
   { paneID: "p2", machineID: "m1", foregroundCwd: "/a/b" },
  ],
  expectedOrder: ["p2", "p1"],
 },
];

describe("orderToolTerminals", () => {
 for (const tc of CASES) {
  test(tc.name, () => {
   const got = orderToolTerminals(tc.terminals, tc.context);
   expect(got.map(t => t.paneID)).toEqual(tc.expectedOrder);
  });
 }

 test("path helpers handle normalization and broad directories", () => {
  expect(normalizeScopePath("  /a//b/  ")).toBe("/a/b");
  expect(normalizeScopePath("/")).toBe("/");
  expect(normalizeScopePath("   ")).toBeNull();
  expect(isBroadDirectory("/root")).toBe(true);
  expect(isBroadDirectory("/root/herdr")).toBe(false);
  expect(isBroadDirectory("/Users/alice/herdr")).toBe(false);
  expect(directoryContains("/a/b", "/a/bc")).toBe(false);
  expect(directoryContains("/a/b/", "/a/b/sub")).toBe(true);
 });
});

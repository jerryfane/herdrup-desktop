import { describe, expect, test } from "bun:test";
import {
 directoryContains,
 isBroadDirectory,
 normalizeScopePath,
 scopeToolTerminals,
 type ScopedTerminal,
 type TerminalScopeContext,
} from "../src/chatToolTerminalsScope";

interface Case {
 name: string;
 context: TerminalScopeContext;
 terminals: ScopedTerminal[];
 pinned?: string[];
 showAll?: boolean;
 expectedVisible: string[];
 expectedHiddenCount: number;
 expectedScopingActive: boolean;
 expectedNoneBelong: boolean;
}

const CASES: Case[] = [
 {
  name: "1. exact directory match",
  context: { machineID: "m1", agentDirs: ["/a/b"] },
  terminals: [
   { paneID: "p1", machineID: "m1", cwd: "/a/b" },
   { paneID: "p2", machineID: "m1", cwd: "/x/y" },
  ],
  expectedVisible: ["p1"],
  expectedHiddenCount: 1,
  expectedScopingActive: true,
  expectedNoneBelong: false,
 },
 {
  name: "2. subdirectory match",
  context: { machineID: "m1", agentDirs: ["/a/b"] },
  terminals: [
   { paneID: "p1", machineID: "m1", cwd: "/a/b/sub/dir" },
   { paneID: "p2", machineID: "m1", cwd: "/a" },
  ],
  expectedVisible: ["p1"],
  expectedHiddenCount: 1,
  expectedScopingActive: true,
  expectedNoneBelong: false,
 },
 {
  name: "3. sibling prefix rejected",
  context: { machineID: "m1", agentDirs: ["/a/b"] },
  terminals: [
   { paneID: "p1", machineID: "m1", cwd: "/a/bc" },
   { paneID: "p2", machineID: "m1", cwd: "/a/b" },
  ],
  expectedVisible: ["p2"],
  expectedHiddenCount: 1,
  expectedScopingActive: true,
  expectedNoneBelong: false,
 },
 {
  name: "4. trailing slashes normalized",
  context: { machineID: "m1", agentDirs: ["/a/b///"] },
  terminals: [
   { paneID: "p1", machineID: "m1", cwd: "/a/b/" },
   { paneID: "p2", machineID: "m1", cwd: "/a/b/c/" },
  ],
  expectedVisible: ["p1", "p2"],
  expectedHiddenCount: 0,
  expectedScopingActive: true,
  expectedNoneBelong: false,
 },
 {
  name: "5. root directory never matches",
  context: { machineID: "m1", agentDirs: ["/"] },
  terminals: [
   { paneID: "p1", machineID: "m1", cwd: "/a/b" },
   { paneID: "p2", machineID: "m1", cwd: "/" },
  ],
  expectedVisible: [],
  expectedHiddenCount: 2,
  expectedScopingActive: true,
  expectedNoneBelong: true,
 },
 {
  name: "6. home directory /root never matches",
  context: { machineID: "m1", agentDirs: ["/root"] },
  terminals: [
   { paneID: "p1", machineID: "m1", cwd: "/root/proj" },
   { paneID: "p2", machineID: "m1", cwd: "/root" },
  ],
  expectedVisible: [],
  expectedHiddenCount: 2,
  expectedScopingActive: true,
  expectedNoneBelong: true,
 },
 {
  name: "7. home directory /Users/alice never matches",
  context: { machineID: "m1", agentDirs: ["/Users/alice"] },
  terminals: [{ paneID: "p1", machineID: "m1", cwd: "/Users/alice/proj" }],
  expectedVisible: [],
  expectedHiddenCount: 1,
  expectedScopingActive: true,
  expectedNoneBelong: true,
 },
 {
  name: "8. home directory /home/alice never matches",
  context: { machineID: "m1", agentDirs: ["/home/alice"] },
  terminals: [{ paneID: "p1", machineID: "m1", cwd: "/home/alice/proj" }],
  expectedVisible: [],
  expectedHiddenCount: 1,
  expectedScopingActive: true,
  expectedNoneBelong: true,
 },
 {
  name: "9. explicit custom homeDir never matches",
  context: { machineID: "m1", agentDirs: ["/srv/me"], homeDir: "/srv/me" },
  terminals: [{ paneID: "p1", machineID: "m1", cwd: "/srv/me/app" }],
  expectedVisible: [],
  expectedHiddenCount: 1,
  expectedScopingActive: true,
  expectedNoneBelong: true,
 },
 {
  name: "10. unknown / empty agent directory",
  context: { machineID: "m1", agentDirs: [""] },
  terminals: [{ paneID: "p1", machineID: "m1", cwd: "/a/b" }],
  expectedVisible: [],
  expectedHiddenCount: 1,
  expectedScopingActive: true,
  expectedNoneBelong: true,
 },
 {
  name: "11. other machine rejected even with same cwd",
  context: { machineID: "m1", agentDirs: ["/a/b"] },
  terminals: [
   { paneID: "p1", machineID: "m2", cwd: "/a/b" },
   { paneID: "p2", machineID: "m1", cwd: "/a/b" },
  ],
  expectedVisible: ["p2"],
  expectedHiddenCount: 1,
  expectedScopingActive: true,
  expectedNoneBelong: false,
 },
 {
  name: "12. selected outsider stays visible in original order",
  context: { machineID: "m1", agentDirs: ["/a/b"] },
  terminals: [
   { paneID: "p1", machineID: "m1", cwd: "/x/y" },
   { paneID: "p2", machineID: "m1", cwd: "/a/b" },
   { paneID: "p3", machineID: "m1", cwd: "/z" },
  ],
  pinned: ["p1"],
  expectedVisible: ["p1", "p2"],
  expectedHiddenCount: 1,
  expectedScopingActive: true,
  expectedNoneBelong: false,
 },
 {
  name: "13. showAll reveals hidden in original order and keeps hiddenCount",
  context: { machineID: "m1", agentDirs: ["/a/b"] },
  terminals: [
   { paneID: "p1", machineID: "m1", cwd: "/x/y" },
   { paneID: "p2", machineID: "m1", cwd: "/a/b" },
   { paneID: "p3", machineID: "m1", cwd: "/z" },
  ],
  showAll: true,
  expectedVisible: ["p1", "p2", "p3"],
  expectedHiddenCount: 2,
  expectedScopingActive: true,
  expectedNoneBelong: false,
 },
 {
  name: "14. HerdrUp folder sibling agent dir matches",
  context: { machineID: "m1", agentDirs: ["/a/b", "/c/d"] },
  terminals: [
   { paneID: "p1", machineID: "m1", cwd: "/a/b" },
   { paneID: "p2", machineID: "m1", cwd: "/c/d/sub" },
   { paneID: "p3", machineID: "m1", cwd: "/e/f" },
  ],
  expectedVisible: ["p1", "p2"],
  expectedHiddenCount: 1,
  expectedScopingActive: true,
  expectedNoneBelong: false,
 },
 {
  name: "15. older server without cwd on any terminal shows everything with no control",
  context: { machineID: "m1", agentDirs: ["/a/b"] },
  terminals: [
   { paneID: "p1", machineID: "m1", cwd: "" },
   { paneID: "p2", machineID: "m1" },
  ],
  expectedVisible: ["p1", "p2"],
  expectedHiddenCount: 0,
  expectedScopingActive: false,
  expectedNoneBelong: false,
 },
 {
  name: "16. empty terminal list",
  context: { machineID: "m1", agentDirs: ["/a/b"] },
  terminals: [],
  expectedVisible: [],
  expectedHiddenCount: 0,
  expectedScopingActive: false,
  expectedNoneBelong: false,
 },
 {
  name: "17. terminal without cwd mixed with modern terminals is hidden unless pinned",
  context: { machineID: "m1", agentDirs: ["/a/b"] },
  terminals: [
   { paneID: "p1", machineID: "m1", cwd: "/a/b" },
   { paneID: "p2", machineID: "m1", cwd: "" },
  ],
  expectedVisible: ["p1"],
  expectedHiddenCount: 1,
  expectedScopingActive: true,
  expectedNoneBelong: false,
 },
 {
  name: "18. cwd matches even after cd moved foregroundCwd elsewhere",
  context: { machineID: "m1", agentDirs: ["/a/b"] },
  terminals: [
   { paneID: "p1", machineID: "m1", cwd: "/a/b", foregroundCwd: "/tmp" },
   { paneID: "p2", machineID: "m1", cwd: "/x/y", foregroundCwd: "/z" },
  ],
  expectedVisible: ["p1"],
  expectedHiddenCount: 1,
  expectedScopingActive: true,
  expectedNoneBelong: false,
 },
 {
  name: "19. foregroundCwd matches when cwd is elsewhere",
  context: { machineID: "m1", agentDirs: ["/a/b"] },
  terminals: [
   { paneID: "p1", machineID: "m1", cwd: "/tmp", foregroundCwd: "/a/b/sub" },
   { paneID: "p2", machineID: "m1", cwd: "/x/y", foregroundCwd: "/z" },
  ],
  expectedVisible: ["p1"],
  expectedHiddenCount: 1,
  expectedScopingActive: true,
  expectedNoneBelong: false,
 },
 {
  name: "20. neither cwd nor foregroundCwd matches",
  context: { machineID: "m1", agentDirs: ["/a/b"] },
  terminals: [{ paneID: "p1", machineID: "m1", cwd: "/tmp", foregroundCwd: "/x/y" }],
  expectedVisible: [],
  expectedHiddenCount: 1,
  expectedScopingActive: true,
  expectedNoneBelong: true,
 },
 {
  name: "21. foregroundCwd alone activates scoping and matches",
  context: { machineID: "m1", agentDirs: ["/a/b"] },
  terminals: [
   { paneID: "p1", machineID: "m1", foregroundCwd: "/a/b" },
   { paneID: "p2", machineID: "m1", foregroundCwd: "/x/y" },
  ],
  expectedVisible: ["p1"],
  expectedHiddenCount: 1,
  expectedScopingActive: true,
  expectedNoneBelong: false,
 },
];

describe("scopeToolTerminals", () => {
 for (const tc of CASES) {
  test(tc.name, () => {
   const got = scopeToolTerminals(tc.terminals, tc.context, {
    pinnedPaneIDs: tc.pinned ? new Set(tc.pinned) : undefined,
    showAll: tc.showAll,
   });
   expect(got.visible.map(t => t.paneID)).toEqual(tc.expectedVisible);
   expect(got.hiddenCount).toBe(tc.expectedHiddenCount);
   expect(got.scopingActive).toBe(tc.expectedScopingActive);
   expect(got.noneBelong).toBe(tc.expectedNoneBelong);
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

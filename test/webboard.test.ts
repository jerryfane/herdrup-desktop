import { expect, test } from "bun:test";
import { buildBoard, displayName, senderFace, type AgentInfo, type BoardView } from "../src/web/board";
import { nameFace } from "../src/agentPresentation";
import plain from "../internal/herdr/testdata/web_board_cases.json";
import viewed from "../internal/herdr/testdata/web_board_view_cases.json";
import golden from "../internal/herdr/testdata/web_board.golden.json";

// internal/herdr/board_web_test.go writes the golden from Go's BuildBoard and DisplayName: the
// plain cases with View{} (a guest's board), then the view cases with their folders, stars, open
// folders and search (an owner's); the browser's board must be the same JSON, fields Go omits
// omitted too.
const herds = viewed.herds as Record<string, AgentInfo[]>;
const cases: { name: string; agents: AgentInfo[]; view?: BoardView }[] = [
 ...plain.map((c) => ({ name: c.name, agents: c.agents as AgentInfo[] })),
 ...viewed.cases.map((c) => ({ name: c.name, agents: herds[c.herd]!, view: c.view as BoardView })),
];

test("the golden covers every fixture", () => {
 expect(golden.map((c) => c.name)).toEqual(cases.map((c) => c.name));
});

for (const [i, c] of cases.entries()) {
 test(`board as Go builds it: ${c.name}`, () => {
  const want = golden[i]!;
  expect(JSON.parse(JSON.stringify(buildBoard(c.agents, c.view)))).toStrictEqual(want.board);
  expect(c.agents.map(displayName)).toEqual(want.displayNames);
 });
}

test("a Gram sender naming a roster agent takes its row's initial and tint (desk_gram.go GramSenderAvatar)", () => {
 const agent = { pane_id: "p2", name: "8195/scout", machine_id: "8195", machine_label: "Studio" } as AgentInfo;
 expect(senderFace("8195/scout", [agent])).toEqual({ avatar: { kind: "initial" }, ...nameFace("Studio/scout") });
 expect(senderFace("nova", [agent])).toEqual({ avatar: { kind: "initial" }, ...nameFace("nova") });
});

test("background_work populates non-working row.backgroundWork and section.backgroundWorkCount", () => {
 const idleBusy: AgentInfo = {
  pane_id: "p-idle-bg",
  name: "idle-bg",
  agent_status: "idle",
  background_work: { subagents: 0, reviews: 1, ci_checks: 2 },
 };
 const idleNull: AgentInfo = {
  pane_id: "p-idle-null",
  name: "idle-null",
  agent_status: "idle",
  background_work: null,
 };
 const workingBusy: AgentInfo = {
  pane_id: "p-working-bg",
  name: "working-bg",
  agent_status: "working",
  background_work: { subagents: 2, reviews: 1, ci_checks: 1 },
 };

 const board = buildBoard([idleBusy, idleNull, workingBusy]);
 const byKey = Object.fromEntries(board.sections.map((s) => [s.key, s]));

 expect(byKey.idle!.agentCount).toBe(2);
 expect(byKey.idle!.backgroundWorkCount).toBe(1);
 const idleBgRow = byKey.idle!.items.find((it) => it.kind === "agent" && it.row?.id === "p-idle-bg")?.row;
 const idleNullRow = byKey.idle!.items.find((it) => it.kind === "agent" && it.row?.id === "p-idle-null")?.row;
 expect(idleBgRow?.backgroundWork).toBe(3);
 expect(idleNullRow?.backgroundWork).toBeUndefined();
 expect("backgroundWork" in idleNullRow!).toBe(false);

 expect(byKey.working!.agentCount).toBe(1);
 expect(byKey.working!.backgroundWorkCount).toBeUndefined();
 expect("backgroundWorkCount" in byKey.working!).toBe(false);
 const workingRow = byKey.working!.items[0]?.row;
 expect(workingRow?.backgroundWork).toBeUndefined();
 expect("backgroundWork" in workingRow!).toBe(false);
});

test("background_work tallies idle folder members (open and closed) and omits zero counts", () => {
 const agents: AgentInfo[] = [
  { pane_id: "p-busy", name: "busy", agent_status: "working", background_work: { subagents: 1, reviews: 0, ci_checks: 0 } },
  { pane_id: "p-mixed-idle", name: "mixed-idle", agent_status: "idle", background_work: { subagents: 1, reviews: 1, ci_checks: 1 } },
  { pane_id: "p-quiet", name: "quiet", agent_status: "idle", background_work: null },
  { pane_id: "p-loose-bg", name: "loose-bg", agent_status: "idle", background_work: { subagents: 0, reviews: 2, ci_checks: 0 } },
  { pane_id: "p-docs-bg", name: "docs-bg", agent_status: "idle", background_work: { subagents: 0, reviews: 0, ci_checks: 1 } },
  { pane_id: "p-docs-plain", name: "docs-plain", agent_status: "idle", background_work: { subagents: 0, reviews: 0, ci_checks: 0 } },
 ];
 const groups = {
  revision: 1,
  stars: [],
  folders: [
   { id: "f-mixed", name: "Mixed", order: 0, members: ["busy", "mixed-idle"] },
   { id: "f-docs", name: "Docs", order: 1, members: ["docs-bg", "docs-plain"] },
  ],
 };

 for (const open of [undefined, { "f-mixed": true, "f-docs": true }]) {
  const board = buildBoard(agents, { groups, open });
  const byKey = Object.fromEntries(board.sections.map((s) => [s.key, s]));
  // Idle: quiet, loose-bg and the closed-or-open Docs folder's two; background: loose-bg, docs-bg.
  expect(byKey.idle!.agentCount).toBe(4);
  expect(byKey.idle!.backgroundWorkCount).toBe(2);
  // Working holds the Mixed folder (busy + mixed-idle): busy is working (excluded), mixed-idle is idle with 3 (counted).
  expect(byKey.working!.agentCount).toBe(2);
  expect(byKey.working!.backgroundWorkCount).toBe(1);
 }

 const quietOnly = buildBoard([{ pane_id: "p-null", name: "null", agent_status: "idle", background_work: null }]);
 expect(quietOnly.sections[0]!.backgroundWorkCount).toBeUndefined();
 expect("backgroundWorkCount" in quietOnly.sections[0]!).toBe(false);
});

test("folder sums subagents, reviews and ci_checks across its visible non-archived members (open and closed)", () => {
 const agents: AgentInfo[] = [
  // Folder "agy": agent A (2 subagents + 1 review) + agent B (2 CI checks) => 5 total.
  { pane_id: "p-a", name: "agy-a", agent_status: "idle", background_work: { subagents: 2, reviews: 1, ci_checks: 0 } },
  { pane_id: "p-b", name: "agy-b", agent_status: "blocked", background_work: { subagents: 0, reviews: 0, ci_checks: 2 } },
  // Archived agent claiming same folder name must NOT be summed.
  { pane_id: "p-arch", name: "agy-archived", agent_status: "idle", archived: { at: "2026-12-10T10:00:00Z", by: "owner" }, background_work: { subagents: 4, reviews: 0, ci_checks: 0 } },
  // Other folder and loose agents must NOT leak into "agy".
  { pane_id: "p-other", name: "other-a", agent_status: "idle", background_work: { subagents: 3, reviews: 0, ci_checks: 0 } },
  { pane_id: "p-loose", name: "loose-a", agent_status: "idle", background_work: { subagents: 0, reviews: 2, ci_checks: 0 } },
  // Quiet folder: all members null / 0 -> omitted.
  { pane_id: "p-q1", name: "quiet-1", agent_status: "idle", background_work: null },
  { pane_id: "p-q2", name: "quiet-2", agent_status: "idle", background_work: { subagents: 0, reviews: 0, ci_checks: 0 } },
 ];
 const groups = {
  revision: 1,
  stars: [],
  folders: [
   { id: "f-agy", name: "agy", order: 0, members: ["agy-a", "agy-b", "agy-archived"] },
   { id: "f-other", name: "other", order: 1, members: ["other-a"] },
   { id: "f-quiet", name: "quiet", order: 2, members: ["quiet-1", "quiet-2"] },
  ],
 };

 type FolderWithBg = {
  id: string;
  open: boolean;
  backgroundWork?: number;
  backgroundWorkBreakdown?: { subagents: number; reviews: number; ci_checks: number };
 };
 const findFolder = (board: ReturnType<typeof buildBoard>, id: string): FolderWithBg | undefined => {
  for (const s of board.sections) {
   for (const it of s.items) {
    if (it.kind === "folder" && it.folder?.id === id) return it.folder as FolderWithBg;
   }
  }
  return undefined;
 };

 for (const open of [undefined, { "f-agy": true, "f-other": true, "f-quiet": true }]) {
  const board = buildBoard(agents, { groups, open });
  const agy = findFolder(board, "f-agy")!;
  expect(agy).toBeDefined();
  expect(agy.open).toBe(Boolean(open?.["f-agy"]));
  expect(agy.backgroundWork).toBe(5);
  expect(agy.backgroundWorkBreakdown).toEqual({ subagents: 2, reviews: 1, ci_checks: 2 });

  const other = findFolder(board, "f-other")!;
  expect(other.backgroundWork).toBe(3);
  expect(other.backgroundWorkBreakdown).toEqual({ subagents: 3, reviews: 0, ci_checks: 0 });

  const quiet = findFolder(board, "f-quiet")!;
  expect(quiet.backgroundWork).toBeUndefined();
  expect("backgroundWork" in quiet).toBe(false);
  expect(quiet.backgroundWorkBreakdown).toBeUndefined();
  expect("backgroundWorkBreakdown" in quiet).toBe(false);
 }
});

test("the row shows the folder an agent moved to, not the one its pane started in (board.go WorkingDirectory)", () => {
 const agent = { pane_id: "p1", agent_status: "idle", cwd: "/home/dev/api", foreground_cwd: "/home/dev/web" } as AgentInfo;
 expect(buildBoard([agent]).sections.flatMap(s => s.rows).map(r => r.preview)).toEqual(["web"]);
});

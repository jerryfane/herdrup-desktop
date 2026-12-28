import { expect, test } from "bun:test";
import { oneIdleAgent, revealStep, rosterEmptyLine, rosterEntries, type Entry } from "../src/folders";
import type { Board, Folder, Row } from "../src/mygo";

const row = (id: string): Row =>
  ({ id, title: id, agent: "", status: "", badge: "none", preview: "", initial: "A", tint: 0, match: [id], name: id, starred: false }) as Row;
const folder = (id: string): Folder => ({ id, name: id, open: false, waiting: 0, stopped: 0, count: "1 agent", summary: "idle", picture: [] });

const board: Board = {
  sections: [
    { key: "needsYou", label: "", collapsed: false, rows: [row("a")], agentCount: 1, items: [{ kind: "agent", row: row("a") }] },
    {
      key: "idle",
      label: "",
      collapsed: true,
      rows: [row("b")],
      // One loose agent and a folder of three: the disclosure counts four.
      agentCount: 4,
      items: [
        { kind: "folder", folder: folder("f") },
        { kind: "agent", row: row("b") },
      ],
    },
  ],
  archived: [row("z")],
  needsYou: 1,
  total: 5,
  emptyFolders: [folder("e")],
};

const names = (es: Entry[]) =>
  es.map((e) => (e.kind === "folder" ? `[${e.folder.id}]` : e.kind === "disclosure" ? `${e.title} ${e.count}` : e.kind === "archived" ? `~${e.row.id}` : e.row.id));

test("idle sits behind its disclosure, which counts the agents in its folders", () => {
  expect(names(rosterEntries(board, { idle: false, archived: false }, false))).toEqual(["a", "Idle 4", "[e]", "Archived 1"]);
});

test("only a single idle agent counts as one idle agent", () => {
  const idle = (n: number) => ({ ...board.sections[1]!, agentCount: n });
  const only = (...sections: Board["sections"]): Board => ({ ...board, sections });
  expect(oneIdleAgent(only(idle(1)))).toBe(true);
  expect(oneIdleAgent(only(idle(2)))).toBe(false);
  expect(oneIdleAgent(only())).toBe(false);
  expect(oneIdleAgent(only(board.sections[0]!))).toBe(false);
  expect(oneIdleAgent(only(board.sections[0]!, idle(1)))).toBe(false);
});

test("open disclosures show their items, empty folders after the sections", () => {
  expect(names(rosterEntries(board, { idle: true, archived: true }, false))).toEqual(["a", "Idle 4", "[f]", "b", "[e]", "Archived 1", "~z"]);
});

test("a search shows every item with no disclosure, empty folder or archived agent", () => {
  expect(names(rosterEntries(board, { idle: false, archived: true }, true))).toEqual(["a", "[f]", "b"]);
});

// #1052 review P1: Idle's rows include an idle agent whose folder sits under Working; the
// disclosure's background count is Go's post-layout one, not a count of the section's rows.
test("the idle disclosure's background count is the section's laid-out count", () => {
  const idle = board.sections[1];
  const withBg = (n: number, count?: number): Board => ({
    ...board,
    sections: [board.sections[0], { ...idle, rows: [{ ...row("b"), backgroundWork: n }, row("m")], backgroundWorkCount: count }],
  });
  const bg = (b: Board) => rosterEntries(b, { idle: false, archived: false }, false).find((e) => e.kind === "disclosure" && e.key === "idle");
  expect(bg(withBg(3, 0))).toMatchObject({ backgroundCount: 0 });
  expect(bg(withBg(3))).toMatchObject({ backgroundCount: 0 });
  expect(bg(withBg(0, 2))).toMatchObject({ backgroundCount: 2 });
});

// #34: every agent gone but a saved folder left: the folder is drawn, so it
// can still be opened, renamed or deleted, instead of "no agents".
test("an empty roster with a saved empty folder draws the folder", () => {
  const empty: Board = { sections: [], archived: [], needsYou: 0, total: 0, emptyFolders: [folder("e")] };
  expect(rosterEmptyLine(empty, empty, false)).toBeNull();
  expect(names(rosterEntries(empty, { idle: false, archived: false }, false))).toEqual(["[e]"]);
  const none: Board = { ...empty, emptyFolders: [] };
  expect(rosterEmptyLine(none, none, false)).toBe("no agents");
  // A search hides empty folders, so it finds nothing.
  expect(rosterEmptyLine(empty, none, true)).toBe("no matches");
});

// Prompt history's Open on an agent inside a closed folder: the section's rows carry no folder id
// (Go sets it only on the items' copies of an open folder's members) and the closed folder draws
// no member row, so the reveal must open the agent without a row instead of waiting for one.
test("opening an agent with no row drawn: disclosures open, a closed folder's member opens anyway", () => {
  const filed: Board = {
    ...board,
    sections: [{ key: "done", label: "", collapsed: false, rows: [row("enyo")], agentCount: 1, items: [{ kind: "folder", folder: folder("f") }] }, board.sections[1]!],
  };
  expect(revealStep(filed, "enyo", { idle: false, archived: false })).toBe("select");
  expect(revealStep(filed, "b", { idle: false, archived: false })).toBe("idle");
  expect(revealStep(filed, "b", { idle: true, archived: false })).toBe("select");
  expect(revealStep(filed, "z", { idle: false, archived: false })).toBe("archived");
  expect(revealStep(filed, "z", { idle: false, archived: true })).toBe("select");
  expect(revealStep(filed, "gone", { idle: true, archived: true })).toBe("absent");
});

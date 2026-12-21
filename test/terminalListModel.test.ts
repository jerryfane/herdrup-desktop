import { expect, test } from "bun:test";
import { nextFreeTerminalLabel, plainTerminalPanes, terminalDisplayLabel } from "../src/terminalListModel";

test("plainTerminalPanes keeps only non-agent panes in server order with label fallback", () => {
  const result = plainTerminalPanes([
    { pane_id: "p2", terminal_id: "t2", workspace_id: "w1", tab_id: "tab1", label: "Build logs" },
    { pane_id: "p-agent", terminal_id: "ta", workspace_id: "w1", tab_id: "tab1", label: "Claude", agent: "claude" },
    { pane_id: "p-session", terminal_id: "ts", workspace_id: "w1", tab_id: "tab1", label: "Session", agent_session: { agent: "omp", kind: "id", source: "cli", value: "s1" } },
    { pane_id: "p1", terminal_id: "t1", workspace_id: "w2", tab_id: "tab2", agent: "", agent_session: null },
    { pane_id: "p3", terminal_id: "t3", workspace_id: "w2", tab_id: "tab3", label: "   " },
  ]);
  expect(result).toEqual([
    { paneID: "p2", terminalID: "t2", label: "Build logs", workspaceID: "w1", tabID: "tab1" },
    { paneID: "p1", terminalID: "t1", label: "Terminal", workspaceID: "w2", tabID: "tab2" },
    { paneID: "p3", terminalID: "t3", label: "Terminal", workspaceID: "w2", tabID: "tab3" },
  ]);
});

test("terminalDisplayLabel falls back to Terminal when empty or whitespace", () => {
  expect(terminalDisplayLabel(undefined)).toBe("Terminal");
  expect(terminalDisplayLabel(null)).toBe("Terminal");
  expect(terminalDisplayLabel("")).toBe("Terminal");
  expect(terminalDisplayLabel("   ")).toBe("Terminal");
  expect(terminalDisplayLabel("  dev shell  ")).toBe("dev shell");
});

test("nextFreeTerminalLabel picks the lowest free Terminal N across all pane labels", () => {
  expect(nextFreeTerminalLabel([])).toBe("Terminal 1");
  expect(nextFreeTerminalLabel([{ pane_id: "p1", label: "Terminal 1" }, { pane_id: "p2", label: "Terminal 3", agent: "claude" }])).toBe("Terminal 2");
  expect(nextFreeTerminalLabel([{ pane_id: "p1", label: "Terminal 1" }, { pane_id: "p2", label: "Terminal 2" }])).toBe("Terminal 3");
});

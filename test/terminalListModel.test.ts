import { expect, test } from "bun:test";
import { nextFreeTerminalLabel, plainTerminalPanes, terminalDisplayLabel, TerminalListCache } from "../src/terminalListModel";

test("plainTerminalPanes keeps only non-agent panes in server order with label fallback", () => {
  const result = plainTerminalPanes([
    { pane_id: "p2", label: "Build logs" },
    { pane_id: "p-agent", label: "Claude", agent: "claude" },
    { pane_id: "p-session", label: "Session", agent_session: { agent: "omp", kind: "id", source: "cli", value: "s1" } },
    { pane_id: "p1", agent: "", agent_session: null },
    { pane_id: "p3", label: "   " },
  ]);
  expect(result).toEqual([
    { paneID: "p2", label: "Build logs" },
    { paneID: "p1", label: "Terminal" },
    { paneID: "p3", label: "Terminal" },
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

test("TerminalListCache skips repeat fetches for same listedAt and refreshes on new listedAt or force", async () => {
  let calls = 0;
  let serverPanes = [{ paneID: "p1", label: "Terminal 1" }];
  const cache = new TerminalListCache(async () => {
    calls++;
    return { panes: serverPanes, supported: true };
  });
  const scope = { machineID: "m1", session: "" };
  await cache.refresh(scope, { listedAt: "t1" });
  await cache.refresh(scope, { listedAt: "t1" });
  expect(calls).toBe(1);
  expect(cache.isSupported(scope)).toBe(true);

  serverPanes = [{ paneID: "p1", label: "Terminal 1" }, { paneID: "p2", label: "From other device" }];
  await cache.refresh(scope, { listedAt: "t2" });
  expect(calls).toBe(2);
  expect(cache.peek(scope)?.panes).toEqual(serverPanes);

  await cache.refresh(scope, { listedAt: "t2", force: true });
  expect(calls).toBe(3);
});

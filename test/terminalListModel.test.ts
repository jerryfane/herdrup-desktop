import { expect, test } from "bun:test";
import { nextFreeTerminalLabel, plainTerminalPanes, terminalDisplayLabel, TerminalListCache } from "../src/terminalListModel";

test("plainTerminalPanes keeps only non-agent panes in server order with label fallback", () => {
  const result = plainTerminalPanes([
    { pane_id: "p2", label: "Build logs", cwd: " /a/b ", foreground_cwd: " /tmp " },
    { pane_id: "p-agent", label: "Claude", agent: "claude" },
    { pane_id: "p-session", label: "Session", agent_session: { agent: "omp", kind: "id", source: "cli", value: "s1" } },
    { pane_id: "p1", agent: "", agent_session: null },
    { pane_id: "p3", label: "   " },
  ]);
  expect(result).toEqual([
    { paneID: "p2", label: "Build logs", cwd: "/a/b", foregroundCwd: "/tmp" },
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

test("TerminalListCache refetches on every refresh, including two updates in the same second (#1243)", async () => {
  let calls = 0;
  let serverPanes = [{ paneID: "p1", label: "Terminal 1" }];
  const cache = new TerminalListCache(async () => {
    calls++;
    return { panes: serverPanes, supported: true };
  }, 0);
  const scope = { machineID: "m1", session: "" };
  await cache.refresh(scope);
  expect(cache.isSupported(scope)).toBe(true);
  serverPanes = [{ paneID: "p1", label: "Terminal 1" }, { paneID: "p2", label: "From other device" }];
  await cache.refresh(scope);
  expect(calls).toBe(2);
  expect(cache.peek(scope)?.panes).toEqual(serverPanes);
});

test("TerminalListCache runs one fetch at a time and folds a burst into one rerun whose answer is applied (#1246)", async () => {
  const answers: ((panes: { paneID: string; label: string }[]) => void)[] = [];
  const cache = new TerminalListCache(() => new Promise(resolve => {
    answers.push(panes => resolve({ panes, supported: true }));
  }), 0);
  const scope = { machineID: "m1", session: "" };
  const first = cache.refresh(scope);
  const burst = [cache.refresh(scope), cache.refresh(scope), cache.refresh(scope)];
  expect(answers.length).toBe(1);
  answers[0]!([{ paneID: "p1", label: "Terminal 1" }]);
  await Bun.sleep(0);
  expect(cache.peek(scope)?.panes.map(p => p.paneID)).toEqual(["p1"]);
  expect(answers.length).toBe(2);
  answers[1]!([{ paneID: "p1", label: "Terminal 1" }, { paneID: "p2", label: "Terminal 2" }]);
  await Promise.all([first, ...burst]);
  expect(answers.length).toBe(2);
  expect(cache.peek(scope)?.panes.map(p => p.paneID)).toEqual(["p1", "p2"]);
});

test("TerminalListCache spaces board-driven reruns by minGapMs but not forced ones", async () => {
  const starts: number[] = [];
  const cache = new TerminalListCache(async () => {
    starts.push(Date.now());
    return { panes: [], supported: true };
  }, 300);
  const scope = { machineID: "m1", session: "" };
  await cache.refresh(scope);
  await cache.refresh(scope);
  expect(starts[1]! - starts[0]!).toBeGreaterThanOrEqual(290);
  await cache.refresh(scope, { force: true });
  expect(starts[2]! - starts[1]!).toBeLessThan(250);

  // A forced refresh that arrives while the loop sleeps out the gap wakes it.
  const sleeping = cache.refresh(scope);
  await Bun.sleep(20);
  const forcedAt = Date.now();
  await Promise.all([sleeping, cache.refresh(scope, { force: true })]);
  expect(starts.length).toBe(4);
  expect(starts[3]! - forcedAt).toBeLessThan(200);
});

test("TerminalListCache settles refreshes and tells later listeners when a listener throws (#1255)", async () => {
  const cache = new TerminalListCache(async () => ({ panes: [{ paneID: "p1", label: "Terminal 1" }], supported: true }), 0);
  const scope = { machineID: "m1", session: "" };
  const seen: string[] = [];
  cache.onChange(() => { throw new Error("listener broke"); });
  cache.onChange(change => { seen.push(change.snapshot.panes.map(p => p.paneID).join(",")); });
  const origError = console.error;
  console.error = () => {};
  try {
    const snapshot = await Promise.race([cache.refresh(scope, { force: true }), Bun.sleep(500).then(() => "pending")]);
    expect(snapshot).not.toBe("pending");
  } finally {
    console.error = origError;
  }
  expect(seen).toEqual(["p1"]);
});

test("TerminalListCache settles a refresh after the first fetch that starts after it, even while updates keep coming (#1251)", async () => {
  const answers: (() => void)[] = [];
  const cache = new TerminalListCache(() => new Promise(resolve => {
    answers.push(() => resolve({ panes: [], supported: true }));
  }), 0);
  const scope = { machineID: "m1", session: "" };
  void cache.refresh(scope);
  let forcedDone = false;
  void cache.refresh(scope, { force: true }).then(() => { forcedDone = true; });
  answers[0]!();
  await Bun.sleep(0);
  expect(answers.length).toBe(2);
  void cache.refresh(scope);
  answers[1]!();
  await Bun.sleep(0);
  expect(forcedDone).toBe(true);
  expect(answers.length).toBe(3);
  answers[2]!();
});

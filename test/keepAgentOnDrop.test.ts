// Regression tests for keeping the open agent page across an unrequested transient connection
// drop (same machine/session, automatic reconnect running) and canceling restore on explicit
// disconnect, machine switch, permanent error, absent agent, or user navigation while down.
import { expect, setDefaultTimeout, test } from "bun:test";
import { resolve } from "node:path";

const runner = resolve(import.meta.dir, "keepAgentOnDropRunner.ts");
const repoRoot = resolve(import.meta.dir, "..");

// Each scenario starts its own Bun process and loads the whole shell; a cold start can take over 5 s.
setDefaultTimeout(60_000);

function runShellScenario(scenario: string) {
  const proc = Bun.spawnSync(
    [process.execPath, "--loader", ".svg:file", runner, scenario],
    { cwd: repoRoot, stdout: "pipe", stderr: "pipe" },
  );
  if (proc.exitCode !== 0) {
    const out = proc.stdout.toString().trim();
    const err = proc.stderr.toString().trim();
    throw new Error(`shell scenario "${scenario}" failed (exit ${proc.exitCode}):\n${err || out}`);
  }
  expect(proc.exitCode).toBe(0);
}

test("drop + reconnect keeps the open agent page with Reconnecting…, preserves draft, and rebuilds on same agent", () => {
  runShellScenario("drop-reconnect-chat");
});

test("user navigating back to the list while down cancels restore", () => {
  runShellScenario("drop-navigated-back");
});

test("user switching to Gram while down cancels restore", () => {
  runShellScenario("drop-navigated-gram");
});

test("switching to another machine while down cancels restore", () => {
  runShellScenario("drop-machine-switched");
});

test("explicit disconnect cancels restore", () => {
  runShellScenario("drop-explicit-disconnect");
});

test("final connection error closes the page and cancels restore", () => {
  runShellScenario("drop-final-error");
});

test("absent agent after reconnect falls back to the list", () => {
  runShellScenario("drop-agent-gone");
});

test("a send that fails after the drop leaves Send disabled and gives the text back", () => {
  runShellScenario("drop-while-sending");
});

test("pressing the suspended agent's own row keeps its restore", () => {
  runShellScenario("drop-same-row-pressed");
});

test("a Gram alert left for the hosts screen does not open Gram when its share is opened later (#1389)", () => {
  runShellScenario("gram-alert-left");
});

test("a Gram alert left for Settings does not open Gram when its share is opened later (#1418)", () => {
  runShellScenario("gram-alert-left-settings");
});

test("a plain terminal is restored when its list did not change", () => {
  runShellScenario("drop-plain-terminal");
});

test.each([
  "idle-one-opened",
  "idle-one-left",
  "idle-one-closed",
  "idle-one-works-and-rests",
  "idle-one-notification-works-and-rests",
  "idle-one-opened-while-working",
])("a single idle agent's row: %s", scenario => {
  runShellScenario(scenario);
});

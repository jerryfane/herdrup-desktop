// Full-shell behavioral tests for option D background work indicator on agent rows and Idle disclosure.
// Runs src/main.ts in an isolated Bun subprocess so module-level singletons never leak across tests.
import { expect, test } from "bun:test";
import { resolve } from "node:path";

const runner = resolve(import.meta.dir, "backgroundWorkRowRunner.ts");
const repoRoot = resolve(import.meta.dir, "..");

function runScenario(scenario: string) {
  const proc = Bun.spawnSync(
    [process.execPath, "--loader", ".svg:file", runner, scenario],
    { cwd: repoRoot, stdout: "pipe", stderr: "pipe" },
  );
  if (proc.exitCode !== 0) {
    const out = proc.stdout.toString().trim();
    const err = proc.stderr.toString().trim();
    throw new Error(`background-work scenario "${scenario}" failed (exit ${proc.exitCode}):\n${err || out}`);
  }
  expect(proc.exitCode).toBe(0);
}

test("rows and Idle disclosure render background work indicator per option D contract", () => {
  runScenario("rows-and-disclosure");
});

test("in-place row updates and zero-busy disclosure clear or update background work indicator", () => {
  runScenario("in-place-update");
});

test("folder rows render summed background work with breakdown tooltip across collapsed/expanded and live updates", () => {
  runScenario("folder-background-work");
});

test("folder member photos retry after a transient fetch failure without remounting the folder", () => {
  runScenario("folder-photo-retry");
});

test("folder chevron recovers after a failed first icon render while keeping container mounted", () => {
  runScenario("folder-chevron-recovery");
});

test("a folder row is reused only on its own board: another session's folder with the same id gets a new row", () => {
  runScenario("folder-board-switch");
});

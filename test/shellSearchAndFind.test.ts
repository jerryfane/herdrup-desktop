// Full-shell behavioral regression tests for Cmd/Ctrl+F surface routing (compact vs split layout)
// and Needs You pill restoration after dismissing sidebar Search. Each scenario runs src/main.ts
// in an isolated Bun subprocess so module-level timers/singletons never leak into other tests.
import { expect, test } from "bun:test";
import { resolve } from "node:path";

const runner = resolve(import.meta.dir, "shellSearchAndFindRunner.ts");
const repoRoot = resolve(import.meta.dir, "..");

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

test("compact layout Ctrl-F opens visible agent Find when covered roster row retains focus", () => {
  runShellScenario("compact-ctrl-f");
});

test("Needs You pill is restored after Search query clear and Escape dismissal", () => {
  runShellScenario("needs-you-after-search-dismiss");
});

test("Escape on the focused sidebar resizer resets its width and leaves agent Find open (#950)", () => {
  runShellScenario("find-escape-resizer");
});

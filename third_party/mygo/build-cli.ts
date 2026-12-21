import { chmod, copyFile, cp, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import upstream from "./upstream.json";

// Builds the pinned mygo CLI from its verified Go module source with this
// repository's vendored internal/update bsdiff/suffix patches applied, so
// `mygo build` (via MYGO_CLI_BINARY) generates deltas in linear time instead
// of running the unpatched prebuilt npm binary.
const outArg = process.argv[2];
if (!outArg) {
  throw new Error("Usage: bun run third_party/mygo/build-cli.ts <output-binary-path>");
}
const outPath = resolve(outArg);
const root = resolve(import.meta.dir, "../..");
const vendoredUpdate = join(root, "vendor", upstream.module, "internal/update");

function run(command: string[], cwd = root): string {
  const result = Bun.spawnSync(command, { cwd, stdout: "pipe", stderr: "inherit" });
  if (result.exitCode !== 0) throw new Error(`${command.join(" ")} failed (${result.exitCode})`);
  return new TextDecoder().decode(result.stdout);
}

const source = JSON.parse(run(["go", "mod", "download", "-json", `${upstream.module}@${upstream.version}`]));
if (source.Sum !== upstream.sum || !source.Dir || (source.Origin?.Hash && source.Origin.Hash !== upstream.commit)) {
  throw new Error("Downloaded MyGo source does not match the reviewed upstream base");
}

// The Go module cache is read-only, and cp keeps its modes: open the copy up so
// the patched files can replace their originals and the folder can be removed.
async function makeWritable(dir: string): Promise<void> {
  await chmod(dir, 0o755);
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) await makeWritable(path);
    else if (entry.isFile()) await chmod(path, 0o644);
  }
}

const work = await mkdtemp(join(tmpdir(), "mygo-cli-build-"));
try {
  // Copy only what cmd/mygo needs from the verified upstream module cache.
  for (const rel of [
    "go.mod",
    "go.sum",
    "cmd/mygo",
    "i18n",
    "internal/download",
    "internal/i18ngen",
    "internal/i18nlink",
    "internal/l10n",
    "internal/nsis",
    "internal/uimigrate",
    "internal/uivet",
    "internal/update",
    "internal/webview2",
  ]) {
    const dst = join(work, rel);
    await mkdir(dirname(dst), { recursive: true });
    await cp(join(source.Dir, rel), dst, { recursive: true });
  }
  await makeWritable(work);
  for (const file of ["suffix.go", "bsdiff.go"]) {
    await copyFile(join(vendoredUpdate, file), join(work, "internal/update", file));
  }
  await mkdir(dirname(outPath), { recursive: true });
  run(["go", "build", "-o", outPath, "./cmd/mygo"], work);
  console.log(`Built patched mygo CLI at ${outPath}`);
} finally {
  await rm(work, { recursive: true, force: true });
}

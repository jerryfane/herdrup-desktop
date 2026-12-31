import { chmod, cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import patchesManifest from "./patches.json";
import upstream from "./upstream.json";

// Builds the pinned mygo CLI from its verified Go module source with our
// cmd/mygo patches applied:
//   - delta-prerelease-bases.patch: generate deltas against both the latest
//     stable release and the highest-version prerelease.
//   - linux-gtk4-updates.patch + linux-gtk4-installscript.patch: isolate Linux
//     GTK 4 (MyGo 1.x) update manifests under update-linux-gtk4-<arch>.json so
//     installed MyGo 0.7.1 (GTK 3) Linux builds on Debian 12 / Ubuntu 22.04
//     never self-update into a GTK 4.14+ binary they cannot start.
//   - android-notification-icon.patch: emit monochrome drawable-*/ic_stat_notification.png
//     and FCM default_notification_icon meta-data when resources/android-notification-icon.png
//     is present.
//   - android-popup-menu-at-touch.patch: open a menu without a point where the screen was
//     last touched; Android put it in the window's top left corner.
//   - android-web-process-window.patch, android-web-process-host.patch: a window whose page's process
//     ended gets a new web view, as Android never uses the old one again, and that process can be ended.
const outArg = process.argv[2];
if (!outArg) {
  throw new Error("Usage: bun run third_party/mygo/build-cli.ts <output-binary-path>");
}
const outPath = resolve(outArg);
const root = resolve(import.meta.dir, "../..");

function sha256Hex(data: Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(data).digest("hex");
}

// Strict zero-fuzz unified-diff applier in pure TS so Windows release runners
// do not depend on a `patch` binary.
function applyUnifiedPatch(original: string, patchText: string, label: string): string {
  const trailingNewline = original.endsWith("\n");
  const origLines = (trailingNewline ? original.slice(0, -1) : original).split("\n");
  const patchLines = patchText.replaceAll("\r\n", "\n").split("\n");
  const out: string[] = [];
  let cursor = 0;
  let hunks = 0;

  for (let i = 0; i < patchLines.length; ) {
    const line = patchLines[i];
    if (!line.startsWith("@@ ")) {
      i++;
      continue;
    }
    const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (!match) {
      throw new Error(`Invalid hunk header in ${label}: ${line}`);
    }
    const oldStart = Number(match[1]);
    const oldCount = match[2] === undefined ? 1 : Number(match[2]);
    const newCount = match[4] === undefined ? 1 : Number(match[4]);
    const targetIndex = oldStart - 1;
    if (targetIndex < cursor || targetIndex > origLines.length) {
      throw new Error(`Hunk start out of range in ${label}: ${line}`);
    }
    out.push(...origLines.slice(cursor, targetIndex));
    cursor = targetIndex;
    i++;

    let seenOld = 0;
    let seenNew = 0;
    while (seenOld < oldCount || seenNew < newCount) {
      if (i >= patchLines.length) {
        throw new Error(`Unexpected end of patch in ${label} inside ${line}`);
      }
      const p = patchLines[i++];
      const op = p[0];
      const text = p.slice(1);
      if (op === " ") {
        if (origLines[cursor] !== text) {
          throw new Error(`Patch context mismatch in ${label} at line ${cursor + 1}`);
        }
        out.push(origLines[cursor++]);
        seenOld++;
        seenNew++;
      } else if (op === "-") {
        if (origLines[cursor] !== text) {
          throw new Error(`Patch removal mismatch in ${label} at line ${cursor + 1}`);
        }
        cursor++;
        seenOld++;
      } else if (op === "+") {
        out.push(text);
        seenNew++;
      } else {
        throw new Error(`Unsupported patch line in ${label}: ${p}`);
      }
    }
    hunks++;
  }
  if (hunks === 0) {
    throw new Error(`No hunks found in ${label}`);
  }
  out.push(...origLines.slice(cursor));
  return out.join("\n") + (trailingNewline ? "\n" : "");
}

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
  for (const rel of patchesManifest.copyPaths) {
    const dst = join(work, rel);
    await mkdir(dirname(dst), { recursive: true });
    await cp(join(source.Dir, rel), dst, { recursive: true });
  }
  await makeWritable(work);
  for (const entry of patchesManifest.files) {
    const filePath = join(work, entry.path);
    const origBytes = await readFile(filePath);
    const actualSha256 = sha256Hex(origBytes);
    if (actualSha256 !== entry.sha256) {
      throw new Error(
        `Upstream ${entry.path} sha256 mismatch (got ${actualSha256}, expected ${entry.sha256}); review and update ${entry.patches.join(", ")}`,
      );
    }
    let content = new TextDecoder().decode(origBytes);
    for (const patchName of entry.patches) {
      const patchText = await readFile(join(import.meta.dir, patchName), "utf8");
      content = applyUnifiedPatch(content, patchText, `third_party/mygo/${patchName}`);
    }
    await writeFile(filePath, content, "utf8");
  }
  run(["go", "vet", "./cmd/mygo"], work);
  await mkdir(dirname(outPath), { recursive: true });
  run(["go", "build", "-o", outPath, "./cmd/mygo"], work);
  console.log(`Built patched mygo CLI at ${outPath}`);
} finally {
  await rm(work, { recursive: true, force: true });
}

import { chmod, cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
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
const outArg = process.argv[2];
if (!outArg) {
  throw new Error("Usage: bun run third_party/mygo/build-cli.ts <output-binary-path>");
}
const outPath = resolve(outArg);
const root = resolve(import.meta.dir, "../..");
const updatesPatch = join(import.meta.dir, "delta-prerelease-bases.patch");
const linuxGTK4UpdatesPatch = join(import.meta.dir, "linux-gtk4-updates.patch");
const linuxGTK4InstallPatch = join(import.meta.dir, "linux-gtk4-installscript.patch");
const androidNotificationIconPatch = join(import.meta.dir, "android-notification-icon.patch");
const androidNotificationHostPatch = join(import.meta.dir, "android-notification-icon-host.patch");
const androidNotificationServicePatch = join(import.meta.dir, "android-notification-icon-service.patch");
const expectedUpdatesSha256 = "29708311a3df358a451e656f01d0e2ba4bbf4b91db41f4a09c2e0d3c40e0d251";
const expectedInstallScriptSha256 = "b062ea4c4d7c1485ac4c2adb33975ca79dbad48363e50388282192f83296f729";
const expectedAndroidSha256 = "c82860755f262ef527077e20e141d4296025f898962960c5d0058cf806f56f78";
const expectedAndroidHostSha256 = "8a590fee633bbfc43126e5d73307f5b53ab676fc846bafabc48faf85f8d1ae73";
const expectedAndroidServiceSha256 = "145c461affe81dc3d275d9fe86db7999f478ba1d0dd92600023488df7736258a";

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
  for (const rel of [
    "go.mod",
    "go.sum",
    "cmd/mygo",
    "i18n",
    "internal/download",
    "internal/i18ngen",
    "internal/i18nlink",
    "internal/l10n",
    "internal/mobile",
    "internal/nativegen",
    "internal/nativelib",
    "internal/nsis",
    "internal/squashfs",
    "internal/uimigrate",
    "internal/uivet",
    "internal/update",
    "internal/wait",
    "internal/webview2",
    "locales",
  ]) {
    const dst = join(work, rel);
    await mkdir(dirname(dst), { recursive: true });
    await cp(join(source.Dir, rel), dst, { recursive: true });
  }
  await makeWritable(work);
  const updatesPath = join(work, "cmd/mygo/updates.go");
  const updatesBytes = await readFile(updatesPath);
  const actualSha256 = sha256Hex(updatesBytes);
  if (actualSha256 !== expectedUpdatesSha256) {
    throw new Error(
      `Upstream cmd/mygo/updates.go sha256 mismatch (got ${actualSha256}, expected ${expectedUpdatesSha256}); review and update third_party/mygo/delta-prerelease-bases.patch`,
    );
  }
  const patchText = await readFile(updatesPatch, "utf8");
  let patchedUpdates = applyUnifiedPatch(
    new TextDecoder().decode(updatesBytes),
    patchText,
    "third_party/mygo/delta-prerelease-bases.patch",
  );
  const linuxUpdatesPatchText = await readFile(linuxGTK4UpdatesPatch, "utf8");
  patchedUpdates = applyUnifiedPatch(
    patchedUpdates,
    linuxUpdatesPatchText,
    "third_party/mygo/linux-gtk4-updates.patch",
  );
  await writeFile(updatesPath, patchedUpdates, "utf8");

  const installScriptPath = join(work, "cmd/mygo/installscript.go");
  const installScriptBytes = await readFile(installScriptPath);
  const actualInstallSha256 = sha256Hex(installScriptBytes);
  if (actualInstallSha256 !== expectedInstallScriptSha256) {
    throw new Error(
      `Upstream cmd/mygo/installscript.go sha256 mismatch (got ${actualInstallSha256}, expected ${expectedInstallScriptSha256}); review and update third_party/mygo/linux-gtk4-installscript.patch`,
    );
  }
  const linuxInstallPatchText = await readFile(linuxGTK4InstallPatch, "utf8");
  const patchedInstallScript = applyUnifiedPatch(
    new TextDecoder().decode(installScriptBytes),
    linuxInstallPatchText,
    "third_party/mygo/linux-gtk4-installscript.patch",
  );
  await writeFile(installScriptPath, patchedInstallScript, "utf8");

  const androidPath = join(work, "cmd/mygo/android.go");
  const androidBytes = await readFile(androidPath);
  const actualAndroidSha256 = sha256Hex(androidBytes);
  if (actualAndroidSha256 !== expectedAndroidSha256) {
    throw new Error(
      `Upstream cmd/mygo/android.go sha256 mismatch (got ${actualAndroidSha256}, expected ${expectedAndroidSha256}); review and update third_party/mygo/android-notification-icon.patch`,
    );
  }
  const androidIconPatchText = await readFile(androidNotificationIconPatch, "utf8");
  const patchedAndroid = applyUnifiedPatch(
    new TextDecoder().decode(androidBytes),
    androidIconPatchText,
    "third_party/mygo/android-notification-icon.patch",
  );
  await writeFile(androidPath, patchedAndroid, "utf8");

  for (const [rel, expectedSha, patchFile, label] of [
    [
      "internal/mobile/android/mygo/src/main/java/dev/mygo/HostImpl.kt",
      expectedAndroidHostSha256,
      androidNotificationHostPatch,
      "third_party/mygo/android-notification-icon-host.patch",
    ],
    [
      "internal/mobile/android/mygo/src/main/java/dev/mygo/KeepRunningService.kt",
      expectedAndroidServiceSha256,
      androidNotificationServicePatch,
      "third_party/mygo/android-notification-icon-service.patch",
    ],
  ] as const) {
    const filePath = join(work, rel);
    const bytes = await readFile(filePath);
    const actualSha = sha256Hex(bytes);
    if (actualSha !== expectedSha) {
      throw new Error(`Upstream ${rel} sha256 mismatch (got ${actualSha}, expected ${expectedSha}); review and update ${label}`);
    }
    const patch = await readFile(patchFile, "utf8");
    const patched = applyUnifiedPatch(new TextDecoder().decode(bytes), patch, label);
    await writeFile(filePath, patched, "utf8");
  }
  run(["go", "vet", "./cmd/mygo"], work);
  await mkdir(dirname(outPath), { recursive: true });
  run(["go", "build", "-o", outPath, "./cmd/mygo"], work);
  console.log(`Built patched mygo CLI at ${outPath}`);
} finally {
  await rm(work, { recursive: true, force: true });
}

import { mkdir, copyFile, appendFile, rm } from "node:fs/promises";
import { createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { resolve, join } from "node:path";

// The pinned whisper.cpp commit (v1.9.4) and tinyasr commit, which release.yml and ci.yml check out (.github/actions/speech).
const revision = (await Bun.file(join(import.meta.dir, "whisper.rev")).text()).trim();
const tinyasrRevision = (await Bun.file(join(import.meta.dir, "tinyasr.rev")).text()).trim();
const modelHash = "be07e048e1e599ad46341c8d2a135645097a538221678b7acdd1b1919c6e1b21";
const platform = process.argv[2];
if (!["linux/amd64", "linux/arm64", "windows/amd64", "darwin/universal"].includes(platform ?? "")) throw new Error("Usage: bun speech/build.ts linux/amd64|linux/arm64|windows/amd64|darwin/universal");
// Linux builds natively on the runner of its architecture (release.yml), so the engine is built
// for the host and named by the platform.
const windows = platform === "windows/amd64";
if (windows && process.platform !== "win32") throw new Error("Build Windows speech on Windows with Visual Studio and a current Windows SDK. Ubuntu MinGW headers lack required thread power-throttling APIs.");
if (!process.env.WHISPER_SOURCE || !process.env.TINYASR_SOURCE || !process.env.HERDRUP_SPEECH_RESOURCES) throw new Error("Set WHISPER_SOURCE and TINYASR_SOURCE to the pinned checkouts and HERDRUP_SPEECH_RESOURCES to an owned build-scratch directory.");
const source = resolve(process.env.WHISPER_SOURCE);
const tinyasrSource = resolve(process.env.TINYASR_SOURCE);
const output = resolve(process.env.HERDRUP_SPEECH_RESOURCES);
async function run(args: string[], env?: Record<string, string | undefined>) {
  const child = Bun.spawn(args, { stdout: "inherit", stderr: "inherit", env: env ? { ...process.env, ...env } : undefined });
  if (await child.exited !== 0) throw new Error(`Command failed: ${args.join(" ")}`);
}
async function verifyRevision(repo: string, expected: string, label: string) {
  const head = Bun.spawn(["git", "-C", repo, "rev-parse", "HEAD"], { stdout: "pipe", stderr: "inherit" });
  const actual = (await new Response(head.stdout).text()).trim();
  if (await head.exited !== 0 || actual !== expected) throw new Error(`${label} must be at ${expected}, got ${actual}`);
}
await verifyRevision(source, revision, "whisper.cpp");
await verifyRevision(tinyasrSource, tinyasrRevision, "tinyasr");
await mkdir(output, { recursive: true });
const model = join(output, "ggml-tiny.bin");
if (!(await Bun.file(model).exists())) {
  if (process.env.HERDRUP_SPEECH_MODEL) await copyFile(process.env.HERDRUP_SPEECH_MODEL, model);
  else {
    // The host answers 504 or drops the connection now and then; that must not fail a release.
    for (let attempt = 1; ; attempt++) {
      try {
        const response = await fetch("https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-tiny.bin");
        if (!response.ok) throw new Error(`Model download failed: HTTP ${response.status}`);
        // Bun 1.3.14 on Linux stalls when its Response-to-file fast path consumes
        // this redirected download. Stream it with backpressure instead.
        await pipeline(response.body!, createWriteStream(model));
        break;
      } catch (error) {
        await rm(model, { force: true });
        if (attempt === 5) throw error;
        console.warn(`Speech model download attempt ${attempt} failed, trying again: ${error}`);
        await Bun.sleep(attempt * 15_000);
      }
    }
  }
}
const hash = new Bun.CryptoHasher("sha256");
for await (const chunk of Bun.file(model).stream()) hash.update(chunk);
if (hash.digest("hex") !== modelHash) throw new Error("Speech model checksum mismatch; remove the invalid model before retrying.");
const executable = `herdrup-speech${windows ? ".exe" : ""}`;
const rustTargets: Record<string, string> = {
  "linux/amd64:amd64": "x86_64-unknown-linux-gnu",
  "linux/arm64:arm64": "aarch64-unknown-linux-gnu",
  "windows/amd64:amd64": "x86_64-pc-windows-msvc",
  "darwin/universal:arm64": "aarch64-apple-darwin",
  "darwin/universal:x86_64": "x86_64-apple-darwin",
};
const arches = platform === "darwin/universal" ? ["arm64", "x86_64"] : [platform!.split("/")[1]!];
const cargoTargetDir = join(output, "tinyasr-target");
const binaries: string[] = [];
for (const arch of arches) {
  const rustTarget = rustTargets[`${platform}:${arch}`];
  if (!rustTarget) throw new Error(`No Rust target configured for ${platform} (${arch})`);
  await run(["rustup", "target", "add", rustTarget]);
  // Portable CPU baseline; TinyASR dispatches SIMD at runtime. Match CMake's static CRT (/MT) on Windows.
  const rustFlags = windows ? "-C target-feature=+crt-static" : "";
  await run(
    ["cargo", "build", "--release", "--manifest-path", join(tinyasrSource, "Cargo.toml"), "--features", "c-api", "--target", rustTarget],
    { CARGO_TARGET_DIR: cargoTargetDir, RUSTFLAGS: rustFlags },
  );
  const tinyasrLib = join(cargoTargetDir, rustTarget, "release", windows ? "tinyasr.lib" : "libtinyasr.a");
  const build = join(output, `build-${platform!.replace("/", "-")}-${arch}`);
  const flags: string[] = [];
  if (windows) flags.push("-A", "x64");
  if (platform === "darwin/universal") flags.push(`-DCMAKE_OSX_ARCHITECTURES=${arch}`, `-DCMAKE_SYSTEM_PROCESSOR=${arch}`);
  await run([
    "cmake", "-S", resolve("speech"), "-B", build,
    `-DWHISPER_SOURCE=${source}`,
    `-DTINYASR_SOURCE=${tinyasrSource}`,
    `-DTINYASR_LIB=${tinyasrLib}`,
    "-DCMAKE_BUILD_TYPE=Release",
    ...flags,
  ]);
  await run(["cmake", "--build", build, "--config", "Release", "--target", "herdrup-speech", "-j", "4"]);
  const binary = join(build, executable);
  binaries.push(await Bun.file(binary).exists() ? binary : join(build, "Release", executable));
}
if (binaries.length === 2) await run(["lipo", "-create", ...binaries, "-output", join(output, executable)]);
else await copyFile(binaries[0]!, join(output, executable));
// Preserve the upstream engine licenses in every installer.
await copyFile(join(source, "LICENSE"), join(output, "whisper-LICENSE"));
const audioHeader = await Bun.file(join(source, "examples/miniaudio.h")).text();
const licenseStart = audioHeader.lastIndexOf("\nALTERNATIVE 1 - Public Domain");
if (licenseStart < 0) throw new Error("Pinned miniaudio license notice is missing");
const tinyasrLicense = await Bun.file(join(tinyasrSource, "LICENSE")).text();
await Bun.write(
  join(output, "speech-LICENSES"),
  await Bun.file("speech/THIRD-PARTY-LICENSES").text() + "\n" + audioHeader.slice(licenseStart) + "\n\n" + tinyasrLicense,
);
if (process.env.GITHUB_ENV) await appendFile(process.env.GITHUB_ENV, `HERDRUP_SPEECH_RESOURCES=${output}\n`);
console.log(`Offline speech resources ready: ${output}`);

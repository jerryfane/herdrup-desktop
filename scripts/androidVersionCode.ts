// Computes a strictly monotonic Google Play Android versionCode from a semver
// string in package.json (e.g. "0.1.2-preview.29" -> 102029, "0.1.2" -> 102999).
// MyGo's default formula ignores prerelease numbers (mapping every 0.1.2-preview.*
// to 102), which causes Google Play to reject subsequent internal/closed uploads.
export function androidVersionCode(version: string): number {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-preview\.(\d+))?$/.exec(version.trim());
  if (!m) {
    throw new Error(`Unsupported package.json version for Android versionCode: ${version}`);
  }
  const major = Number(m[1]);
  const minor = Number(m[2]);
  const patch = Number(m[3]);
  const preview = m[4] === undefined ? 999 : Number(m[4]);
  if (major > 200 || minor > 99 || patch > 99 || preview < 0 || preview > 999) {
    throw new Error(`Version component out of range for Android versionCode: ${version}`);
  }
  if (m[4] !== undefined && preview >= 999) {
    throw new Error(`Preview number must be < 999 for Android versionCode: ${version}`);
  }
  const code = (major * 10000 + minor * 100 + patch) * 1000 + preview;
  if (code <= 0 || code > 2_100_000_000) {
    throw new Error(`Computed Android versionCode out of Play range: ${code}`);
  }
  return code;
}

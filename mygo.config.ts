import { defineConfig } from "mygo-cli";
import pkg from "./package.json" with { type: "json" };
import desktop from "./internal/mygosecrets/desktop.json" with { type: "json" };
import speechResources from "./speech/resources.json" with { type: "json" };
import { androidVersionCode } from "./scripts/androidVersionCode";
import { join } from "node:path";
import { existsSync } from "node:fs";

const speech = process.env.HERDRUP_SPEECH_RESOURCES;
// The helper as packaged, flat among the resources: its name is also the key
// of its entitlements below. speech/resources.json lists the speech files
// once, for this and the Microsoft Store package (packaging/msix).
const speechHelper = speech
  ? existsSync(join(speech, `${speechResources.helper}.exe`)) ? `${speechResources.helper}.exe` : speechResources.helper
  : undefined;
const speechFiles = speech && speechHelper
  ? [speechHelper, ...speechResources.files].map((name) => join(speech, name))
  : [];

const mcpDir = process.env.HERDRUP_MCP_RESOURCES;
const mcpHelper = mcpDir
  ? existsSync(join(mcpDir, "herdrup-mcp.exe")) ? "herdrup-mcp.exe" : existsSync(join(mcpDir, "herdrup-mcp")) ? "herdrup-mcp" : undefined
  : undefined;
const mcpFiles = mcpDir && mcpHelper ? [join(mcpDir, mcpHelper)] : [];

// The public key that app updates are signed with: mygo-update.pub of
// `mygo keygen` (README.md, "Signing app updates"). Until it is committed
// here builds have no updates, and Settings says the app can't update
// itself; the release workflow's MYGO_UPDATER_PRIVATE_KEY signs them once
// it is.
const updatePublicKey = process.env.HERDRUP_UPDATE_PUBLIC_KEY ?? "6bVRDAXyyLFOskNDICgizAF54eXdwHrxUED3XW5m0EQ=";

const signingIdentity = process.env.HERDRUP_SIGNING_IDENTITY;

export default defineConfig(({ command }) => ({
  // The name users see, lower case as herdrup's (project.yml CFBundleDisplayName); slug keeps
  // the files, identifier the preferences and keychain.
  name: desktop.name,
  slug: desktop.name,
  // Fixed after the first release: the OS ties preferences and keychain
  // items to it.
  identifier: desktop.identifier,
  version: pkg.version,
  urlSchemes: ["herdrup"],
  copyright: "© 2026 Jerry Fane",
  // `mygo dev` runs devCommand and loads devUrl; `mygo build` runs
  // buildCommand and embeds frontendDist into the app.
  devUrl: "http://localhost:5173",
  devCommand: "bun run dev:web",
  buildCommand: "bun run build:web",
  frontendDist: "dist",
  // The Go app (package main) lives in app/; mygo generate reads it for the bindings.
  main: "./app",
  bindings: "src/mygo.ts",
  out: "build",
  resources: [...speechFiles, ...mcpFiles],
  // Signed updates from this repository's releases, which the app checks,
  // previews included (desk_updates_app.go). mygo build rejects updates
  // without a public key, so there are none until it is known.
  // `third_party/mygo/delta-prerelease-bases.patch` (built via
  // third_party/mygo/build-cli.ts in release.yml) includes the highest-version
  // prerelease alongside the latest stable release as delta bases so
  // preview-to-preview and preview-to-stable updates get deltas within
  // `deltas: 2`. `linux-gtk4-updates.patch` + `linux-gtk4-installscript.patch`
  // isolate Linux GTK 4 manifests under `update-linux-gtk4-<arch>.json` so
  // installed MyGo 0.7.1 (GTK 3) Linux builds on Debian 12 / Ubuntu 22.04
  // never self-update into a GTK 4.14+ binary they cannot start.
  updates: updatePublicKey
    ? { publicKey: updatePublicKey, github: "jerryfane/herdrup-desktop", deltas: 2 }
    : undefined,
  linux: {
    maintainer: "Jerry Fane <jerryfane@users.noreply.github.com>",
    comment: "Answer your herdr coding agents from the desktop",
    categories: ["Development"],
  },
  android: {
    // Android package names cannot contain hyphens; keep desktop's identifier
    // unchanged and give Android a valid Play Store application ID.
    identifier: "com.jerryfane.herdrup",
    versionCode: androidVersionCode(pkg.version),
    permissions: ["CAMERA", "RECORD_AUDIO", "POST_NOTIFICATIONS"],
    // Agents' sites are served to the panel by a proxy on 127.0.0.1.
    cleartextLocalhost: true,
    keystore: process.env.HERDRUP_ANDROID_KEYSTORE,
    keyAlias: process.env.HERDRUP_ANDROID_KEY_ALIAS,
  },
  // Developer ID signing and notarization, off until the owner sets them up
  // (see "Signing macOS builds" in docs/DESIGN.md): the release workflow sets
  // these variables only when the repository variable
  // MACOS_SIGNING_IDENTITY exists. Without them the app is signed ad hoc.
  macos: {
    infoPlist: {
      NSCameraUsageDescription: "Scan the one-time pairing code shown by herdr on your computer.",
      NSMicrophoneUsageDescription: "herdrup uses the microphone while you dictate to turn your speech into text in the message field. On-device dictation stays on this computer; if you enable OpenRouter in Settings › Voice with your own API key, recorded audio is sent to OpenRouter for transcription.",
    },
    // The app holds audio-input too: herdrup-speech is its child, and under
    // the hardened runtime macOS checks the microphone entitlement of the
    // responsible process, the app, as well as asking with its usage text.
    // A Developer ID build also shares the iPhone app's iCloud Keychain item,
    // the OpenRouter key (app/voice_key_icloud_darwin.go): its
    // keychain-access-groups are restricted entitlements, which only the
    // embedded profile authorizes. Without the profile macOS refuses to
    // launch an app that claims them, so ad hoc builds, and `mygo dev`, which
    // signs ad hoc, keep the plain entitlements and the computer's keychain.
    ...(signingIdentity && command === "build"
      ? {
        entitlements: "resources/app.signed.entitlements.plist",
        provisioningProfile: "resources/herdrup-desktop.provisionprofile",
      }
      : { entitlements: "resources/app.entitlements.plist" }),
    // mygo refuses entitlements for code that isn't among the resources, so
    // only builds with the speech resources name the helper, by the file
    // name they package.
    helperEntitlements: speechHelper
      ? { [speechHelper]: "resources/speech.entitlements.plist" }
      : undefined,
    signingIdentity,
    notarize: process.env.HERDRUP_NOTARY_KEYCHAIN
      ? { keychainProfile: "notary", keychain: process.env.HERDRUP_NOTARY_KEYCHAIN }
      : undefined,
  },
}));

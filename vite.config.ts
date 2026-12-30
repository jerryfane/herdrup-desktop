import { defineConfig } from "vite";
import { katexFonts } from "./scripts/katexFonts.ts";
import { noLookbehind } from "./scripts/noLookbehind.ts";
import { pdfjsAssets } from "./scripts/pdfjsAssets.ts";
import { uiTypography } from "./scripts/uiTypography.ts";

export default defineConfig({
  css: { postcss: { plugins: [uiTypography()] } },
  plugins: [katexFonts(), pdfjsAssets("/"), noLookbehind()],
  build: {
    // The page's font-src 'self' refuses a data: font, so fonts stay files however small (some
    // of KaTeX's are under the 4 KB inline limit).
    assetsInlineLimit: file => /\.(?:woff2?|ttf|otf)$/.test(file) ? false : undefined,
    // Two pages: the main window's, and the voice key's island (app/voice_key.go). Preserve
    // `/*! @license ... */` third-party notices (e.g. 0kzh/glisse MIT) in shipped bundles.
    rolldownOptions: { input: { main: "index.html", island: "voice-island.html" }, output: { comments: { legal: true } } },
  },
  server: {
    // The app loads this address during `mygo dev` (devUrl in mygo.json).
    port: 5173,
    strictPort: true,
    // The development app and the packaged builds are not the page's.
    watch: { ignored: ["**/.mygo/**", "**/build/**"] },
  },
});

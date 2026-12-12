import { defineConfig } from "vite";
import { katexFonts } from "./scripts/katexFonts.ts";
import { uiTypography } from "./scripts/uiTypography.ts";

export default defineConfig({
  css: { postcss: { plugins: [uiTypography()] } },
  plugins: [katexFonts()],
  build: {
    // KaTeX's smallest fonts are under the 4 KB inline limit; the page's font-src 'self' refuses
    // a data: font, so they stay files.
    assetsInlineLimit: file => /[\\/]katex[\\/]dist[\\/]fonts[\\/]/.test(file) ? false : undefined,
    // Preserve `/*! @license ... */` third-party notices (e.g. 0kzh/glisse MIT) in shipped bundles.
    rolldownOptions: { output: { comments: { legal: true } } },
  },
  server: {
    // The app loads this address during `mygo dev` (devUrl in mygo.json).
    port: 5173,
    strictPort: true,
    // The development app and the packaged builds are not the page's.
    watch: { ignored: ["**/.mygo/**", "**/build/**"] },
  },
});

import { defineConfig } from "vite";
import { uiTypography } from "./scripts/uiTypography.ts";

export default defineConfig({
  css: { postcss: { plugins: [uiTypography()] } },
  build: {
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

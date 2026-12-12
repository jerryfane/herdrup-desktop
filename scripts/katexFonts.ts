import type { Plugin } from "vite";

// KaTeX's stylesheet names each font three times (woff2, woff, truetype); every browser the app
// and the web guest run in takes woff2, so the build drops the other two rather than ship about
// 900 KB of files nothing loads. The woff2 files stay bundled under hashed names: the page's
// font-src 'self' allows them, and no font is fetched from elsewhere.
const katexStylesheet = /[\\/]node_modules[\\/]katex[\\/]dist[\\/]katex(?:\.min)?\.css$/;
const legacyFont = /,\s*url\([^)]*\.(?:woff|ttf)\)\s*format\("(?:woff|truetype)"\)/g;

export function katexFonts(): Plugin {
  return {
    name: "herdrup-katex-fonts",
    enforce: "pre",
    transform(code, id) {
      if (!katexStylesheet.test(id.split("?", 1)[0]!)) return null;
      const css = code.replace(legacyFont, "");
      if (/\.(?:woff|ttf)\)/.test(css)) throw new Error("katexFonts: KaTeX's stylesheet still names a woff or truetype font");
      return { code: css, map: null };
    },
  };
}

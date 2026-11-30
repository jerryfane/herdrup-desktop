// Run alone (`bun test/webBuildDesk.ts`), never imported by a test: src/shellModel.ts against the
// browser build's Desk, as vite.web.config.ts's browserBridge swaps it in (./mygo and ../mygo are
// src/web/mygo.ts, mygo-runtime src/web/runtime.ts). Bun's runtime plugins don't resolve relative
// imports, so the swap rewrites each src module's import specifiers as it loads. src/web/mygo.ts
// reads the page's location and storages as it loads and starts its account sync, so it runs in a
// process of its own, with stand-ins for those, and prints what the shell's gates answer as JSON.
import { plugin } from "bun";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

const src = resolve(import.meta.dir, "../src");
const swapped = new Map([[resolve(src, "mygo.ts"), resolve(src, "web/mygo.ts")]]);
plugin({
 name: "herdrup-guest-web-bridge",
 setup(build) {
  build.onLoad({ filter: /\.ts$/ }, ({ path }) => {
   const text = readFileSync(path, "utf8");
   // The browser's mygo.ts takes Go's types from ../mygo itself (type imports, erased).
   if (!path.startsWith(src + "/") || path === resolve(src, "web/mygo.ts")) return { contents: text, loader: "ts" };
   const contents = text.replace(/(from\s+|import\s*\(\s*)(["'])(mygo-runtime|\.\.?\/mygo(?:\.ts)?)\2/g, (whole, lead: string, quote: string, spec: string) => {
    const to = spec === "mygo-runtime" ? resolve(src, "web/runtime.ts") : swapped.get(resolve(dirname(path), spec).replace(/\.ts$/, "") + ".ts");
    return to === undefined ? whole : `${lead}${quote}${to}${quote}`;
   });
   return { contents, loader: "ts" };
  });
 },
});

function memoryStorage(): Storage {
 const items = new Map<string, string>();
 return {
  get length() { return items.size; },
  key: (i: number) => [...items.keys()][i] ?? null,
  getItem: (k: string) => items.get(k) ?? null,
  setItem: (k: string, v: string) => { items.set(k, v); },
  removeItem: (k: string) => { items.delete(k); },
  clear: () => items.clear(),
 };
}
const location = Object.assign(new URL("https://guest.herdrup.app/web/"), { assign() {} });
Object.assign(globalThis, {
 location, history: { state: null, replaceState() {} }, sessionStorage: memoryStorage(), localStorage: memoryStorage(),
 // The account service is not there: the page's account reads fail as offline.
 fetch: () => Promise.reject(new Error("offline")),
});

// Imported only now: static imports would load before the bridge plugin and the stand-ins above.
const { deskOffers, promptLogOffered } = await import("../src/shellModel");
// machineStatuses (saved SSH machines) is the desktop's alone: false says the browser's Desk is in.
console.log(JSON.stringify({ promptLogOffered: promptLogOffered(), savedMachines: deskOffers("machineStatuses") }));
process.exit(0);

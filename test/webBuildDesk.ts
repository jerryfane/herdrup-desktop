// Run alone (`bun test/webBuildDesk.ts`), never imported by a test: src/shellModel.ts against the
// browser build's Desk, loaded by Vite with vite.web.config.ts itself, whose browserBridge swaps it
// in (./mygo and ../mygo are src/web/mygo.ts, mygo-runtime src/web/runtime.ts). src/web/mygo.ts
// reads the page's location and storages as it loads and starts its account sync, so it runs in a
// process of its own, with stand-ins for those, and prints what the shell's gates answer as JSON.
import { resolve } from "node:path";
import { createServer } from "vite";
// Types only (erased): the module itself is Vite's to load, below.
import type * as ShellModel from "../src/shellModel";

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

const root = resolve(import.meta.dir, "..");
// No dev server listens: Vite only resolves and transforms the modules, as the build's config says.
const vite = await createServer({
 configFile: resolve(root, "vite.web.config.ts"), logLevel: "error", appType: "custom",
 server: { middlewareMode: true, hmr: false, ws: false }, optimizeDeps: { noDiscovery: true, include: [] },
});
const { deskOffers, promptLogOffered } = await vite.ssrLoadModule(resolve(root, "src/shellModel.ts")) as typeof ShellModel;
// machineStatuses (saved SSH machines) is the desktop's alone: false says the browser's Desk is in.
// activateAgent: prompt history's Open (main.ts openAgent) activates its agent on this Desk.
console.log(JSON.stringify({ promptLogOffered: promptLogOffered(), activateAgent: deskOffers("activateAgent"), savedMachines: deskOffers("machineStatuses") }));
process.exit(0);

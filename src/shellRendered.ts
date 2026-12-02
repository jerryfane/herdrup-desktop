// The shell's first render (main.ts init, once its first screen is drawn): from then on Settings,
// built before it, opens from that screen. What must wait until the person can reach Settings
// waits on firstRender (the browser's usage count, web/usagePing.ts). A startup that fails or
// stalls never resolves it: the fallback screen it gets instead (startup.ts) may have no Settings.

const first = Promise.withResolvers<void>();
/** Resolves at the shell's first render. */
export const firstRender: Promise<void> = first.promise;
/** main.ts init, at its first render. */
export function markFirstRender(): void { first.resolve(); }

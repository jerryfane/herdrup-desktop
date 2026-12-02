// The page's modules subscribe to Go's events as they load (create.ts, topicsView.ts), and Bun
// loads a module once for all the test files it runs: only the fake runtime (globalThis.mygo) of
// the file that loads a module first would hear from it. importPage hands every file's runtime
// the subscriptions a fresh page load would make, whichever file loaded the modules.
type Listener = (payload: unknown) => void;
type Runtime = { on(name: string, listener: Listener): () => void };
/** The page's globals, where each test file puts its fake runtime (globalThis's type has no mygo). */
const page = globalThis as { mygo?: Runtime };
/** Each subscription a module made as it loaded, with the runtime it was made under. */
const subscribed: { name: string; listener: Listener; runtime: Runtime }[] = [];

/** Runs load (the page's dynamic imports) under the fake runtime in globalThis.mygo: it gets the
 *  subscriptions of the modules an earlier runtime saw load, and those of the modules loading now
 *  are kept for later runtimes. */
export async function importPage<T>(load: () => Promise<T>): Promise<T> {
  const runtime = page.mygo;
  if (!runtime) throw new Error("importPage: no fake runtime in globalThis.mygo");
  for (const s of subscribed) if (s.runtime !== runtime) runtime.on(s.name, s.listener);
  const on = runtime.on;
  runtime.on = (name, listener) => { subscribed.push({ name, listener, runtime }); return on.call(runtime, name, listener); };
  try { return await load(); } finally { runtime.on = on; }
}

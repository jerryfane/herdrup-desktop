// The page's modules subscribe to Go's events as they load (create.ts, topicsView.ts), and Bun
// loads a module once for all the test files it runs: only the fake runtime (globalThis.mygo) of
// the file that loads a module first would hear from it. importPage hands every file's runtime
// the subscriptions a fresh page load would make, whichever file loaded the modules.
type Listener = (payload: unknown) => void;
type Runtime = { on(name: string, listener: Listener): () => void };
/** The page's globals, where each test file puts its fake runtime (globalThis's type has no mygo). */
const page = globalThis as { mygo?: Runtime };
/** Each subscription a module made as it loaded. */
type Subscription = { name: string; listener: Listener };
const subscribed: Subscription[] = [];
/** The subscriptions each runtime already holds, made under it or replayed to it: a runtime
 *  hears each once, however many times its file calls importPage. */
const holds = new WeakMap<Runtime, Set<Subscription>>();

/** Runs load (the page's dynamic imports) under the fake runtime in globalThis.mygo: it gets the
 *  subscriptions of the modules an earlier runtime saw load, and those of the modules loading now
 *  are kept for later runtimes. */
export async function importPage<T>(load: () => Promise<T>): Promise<T> {
  const runtime = page.mygo;
  if (!runtime) throw new Error("importPage: no fake runtime in globalThis.mygo");
  let held = holds.get(runtime);
  if (!held) holds.set(runtime, held = new Set());
  for (const s of subscribed) {
    if (held.has(s)) continue;
    // Held once on succeeds: a refused registration is tried again on the next import.
    runtime.on(s.name, s.listener);
    held.add(s);
  }
  const on = runtime.on;
  runtime.on = (name, listener) => {
    const off = on.call(runtime, name, listener);
    const s = { name, listener };
    subscribed.push(s); held.add(s);
    return off;
  };
  try {
    const loaded = await load();
    // A fresh page remembers no chats and no machine list; an earlier file's list would refuse this one's chats.
    (await import("../src/chatMemory")).forgetChats();
    return loaded;
  } finally { runtime.on = on; }
}

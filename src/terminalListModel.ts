// Shared server-backed terminal list logic for desktop and web: plain shell pane filtering,
// display label fallback, lowest free "Terminal N" naming from pane.list, and per-scope caching.

import type { TerminalList, TerminalPane } from "./mygo";

export interface RawPaneInfo {
  pane_id?: string | null;
  label?: string | null;
  cwd?: string | null;
  foreground_cwd?: string | null;
  agent?: string | null;
  agent_session?: {
    agent?: string | null;
    kind?: string | null;
    source?: string | null;
    value?: string | null;
  } | null;
}

export interface TerminalScope {
  machineID: string;
  session: string;
}

export interface TerminalCacheSnapshot {
  panes: TerminalPane[];
  supported: boolean;
  loaded: boolean;
  error: unknown | null;
}

export interface TerminalCacheChange {
  scope: TerminalScope;
  snapshot: TerminalCacheSnapshot;
  supportedChanged: boolean;
  listChanged: boolean;
}

export function isPlainTerminalPane(pane: RawPaneInfo): boolean {
  if (typeof pane.agent === "string" && pane.agent.trim() !== "") return false;
  const session = pane.agent_session;
  if (session && typeof session === "object") {
    const hasSession = [session.agent, session.kind, session.source, session.value].some(
      value => typeof value === "string" && value.trim() !== "",
    );
    if (hasSession) return false;
  }
  return typeof pane.pane_id === "string" && pane.pane_id.trim() !== "";
}

export function terminalDisplayLabel(label?: string | null): string {
  const trimmed = typeof label === "string" ? label.trim() : "";
  return trimmed !== "" ? trimmed : "Terminal";
}

export function terminalDisplayCwd(pane: Pick<RawPaneInfo, "cwd" | "foreground_cwd">): string {
  const fg = typeof pane.foreground_cwd === "string" ? pane.foreground_cwd.trim() : "";
  if (fg !== "") return fg;
  const cwd = typeof pane.cwd === "string" ? pane.cwd.trim() : "";
  return cwd;
}

export function plainTerminalPanes(panes: readonly RawPaneInfo[]): TerminalPane[] {
  const result: TerminalPane[] = [];
  for (const pane of panes) {
    if (!isPlainTerminalPane(pane)) continue;
    const cwd = terminalDisplayCwd(pane);
    result.push({
      paneID: pane.pane_id!,
      label: terminalDisplayLabel(pane.label),
      ...(cwd ? { cwd } : {}),
    });
  }
  return result;
}

export function nextFreeTerminalLabel(panes: readonly RawPaneInfo[]): string {
  const used = new Set<number>();
  for (const pane of panes) {
    const label = typeof pane.label === "string" ? pane.label.trim() : "";
    if (!label.startsWith("Terminal ")) continue;
    const digits = label.slice("Terminal ".length);
    if (/^[+-]?\d+$/.test(digits) && Number(digits) > 0) used.add(Number(digits));
  }
  let n = 1;
  while (used.has(n)) n++;
  return `Terminal ${n}`;
}

function normSession(value: string): string {
  return value === "default" ? "" : value;
}

export function terminalScopeKey(scope: TerminalScope): string {
  return `${scope.machineID}\0${normSession(scope.session)}`;
}

function panesEqual(a: readonly TerminalPane[], b: readonly TerminalPane[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i]!.paneID !== b[i]!.paneID || a[i]!.label !== b[i]!.label || (a[i]!.cwd ?? "") !== (b[i]!.cwd ?? "")) return false;
  }
  return true;
}

interface PendingFetch {
  promise: Promise<TerminalCacheSnapshot>;
  resolve: (snapshot: TerminalCacheSnapshot) => void;
}

interface CacheEntry extends TerminalCacheSnapshot {
  /** The refreshes asked for since the last fetch started; the next fetch settles them. */
  next: PendingFetch | null;
  /** One of them was forced (create/rename/close): fetch without the gap. */
  nextForced: boolean;
  /** Whether the fetch loop runs for this scope. */
  looping: boolean;
  /** Ends the loop's gap sleep early, for a forced refresh. */
  wake: (() => void) | null;
  /** When the last fetch started (ms). */
  lastStart: number;
  gen: number;
}

/** Per-scope cache of server-backed plain shell terminals, so roster redraws never wait on a
 *  machine round trip. Every agent-list update asks for a refresh; one pane.list runs at a time
 *  per scope, and updates that arrive meanwhile fold into one more fetch after it, at most one
 *  per minGapMs. Each answer is applied in order, so bursts of updates still show the list.
 *  create/rename/close force a refresh, which skips the gap. */
export class TerminalListCache {
  private readonly entries = new Map<string, CacheEntry>();
  private readonly listeners = new Set<(change: TerminalCacheChange) => void>();

  constructor(
    private readonly fetchList: (machineID: string, session: string) => Promise<TerminalList>,
    private readonly minGapMs = 1000,
  ) {}

  peek(scope: TerminalScope): TerminalCacheSnapshot | undefined {
    return this.entries.get(terminalScopeKey(scope));
  }

  isSupported(scope: TerminalScope | null | undefined): boolean {
    if (!scope) return false;
    return this.entries.get(terminalScopeKey(scope))?.supported === true;
  }

  onChange(listener: (change: TerminalCacheChange) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  clear(): void {
    for (const entry of this.entries.values()) entry.gen++;
    this.entries.clear();
  }

  /** Asks for scope's list to be fetched again. The returned promise settles once the first
   *  fetch that starts after this call has been applied (or the cache was cleared meanwhile),
   *  never later, however many refreshes follow. */
  refresh(scope: TerminalScope, opts: { force?: boolean } = {}): Promise<TerminalCacheSnapshot> {
    const key = terminalScopeKey(scope);
    let entry = this.entries.get(key);
    if (!entry) {
      entry = { panes: [], supported: false, loaded: false, error: null, next: null, nextForced: false, looping: false, wake: null, lastStart: 0, gen: 0 };
      this.entries.set(key, entry);
    }
    if (!entry.next) {
      let resolve!: (snapshot: TerminalCacheSnapshot) => void;
      const promise = new Promise<TerminalCacheSnapshot>(r => { resolve = r; });
      entry.next = { promise, resolve };
    }
    const { promise } = entry.next;
    if (opts.force) {
      entry.nextForced = true;
      entry.wake?.();
    }
    if (!entry.looping) void this.fetchLoop(key, scope, entry);
    return promise;
  }

  /** Fetches while refreshes are pending: one pane.list at a time, at most one per minGapMs
   *  unless forced. Each fetch settles the refreshes asked for before it started. */
  private async fetchLoop(key: string, scope: TerminalScope, entry: CacheEntry): Promise<void> {
    const gen = entry.gen;
    const live = () => entry.gen === gen && this.entries.get(key) === entry;
    entry.looping = true;
    try {
      while (entry.next && live()) {
        const wait = entry.nextForced ? 0 : entry.lastStart + this.minGapMs - Date.now();
        if (wait > 0) {
          await new Promise<void>(resolve => {
            const timer = setTimeout(resolve, wait);
            entry.wake = () => { clearTimeout(timer); resolve(); };
          });
          entry.wake = null;
          if (!live()) break;
        }
        const batch = entry.next;
        entry.next = null;
        entry.nextForced = false;
        entry.lastStart = Date.now();
        try {
          await this.fetchOnce(scope, entry, live);
        } finally {
          batch.resolve(entry);
        }
      }
    } finally {
      entry.looping = false;
      // Cleared meanwhile (or the loop failed): settle what is left; the next refresh starts a new loop.
      entry.next?.resolve(entry);
      entry.next = null;
    }
  }

  private async fetchOnce(scope: TerminalScope, entry: CacheEntry, live: () => boolean): Promise<void> {
    const prevPanes = entry.panes;
    const prevSupported = entry.supported;
    const prevError = entry.error;
    const wasLoaded = entry.loaded;
    try {
      const result = await this.fetchList(scope.machineID, scope.session);
      if (!live()) return;
      entry.panes = result.supported ? result.panes : [];
      entry.supported = result.supported;
      entry.loaded = true;
      entry.error = null;
    } catch (error) {
      if (!live()) return;
      entry.loaded = true;
      entry.error = error;
    }
    const supportedChanged = !wasLoaded || prevSupported !== entry.supported;
    const listChanged = !wasLoaded || !panesEqual(prevPanes, entry.panes) || prevError !== entry.error || prevSupported !== entry.supported;
    if (supportedChanged || listChanged) {
      const snapshot: TerminalCacheSnapshot = { panes: entry.panes, supported: entry.supported, loaded: entry.loaded, error: entry.error };
      const change: TerminalCacheChange = { scope: { machineID: scope.machineID, session: normSession(scope.session) }, snapshot, supportedChanged, listChanged };
      for (const listener of this.listeners) {
        // One failing listener must not keep the others, or the refreshes waiting on this fetch, from their answer.
        try {
          listener(change);
        } catch (error) {
          console.error("terminal list listener failed", error);
        }
      }
    }
  }
}

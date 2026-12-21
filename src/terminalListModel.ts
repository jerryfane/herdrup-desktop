// Shared server-backed terminal list logic for desktop and web: plain shell pane filtering,
// display label fallback, lowest free "Terminal N" naming from pane.list, and per-scope caching.

import type { TerminalList, TerminalPane } from "./mygo";

export interface RawPaneInfo {
  pane_id?: string | null;
  label?: string | null;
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

export function plainTerminalPanes(panes: readonly RawPaneInfo[]): TerminalPane[] {
  const result: TerminalPane[] = [];
  for (const pane of panes) {
    if (!isPlainTerminalPane(pane)) continue;
    result.push({
      paneID: pane.pane_id!,
      label: terminalDisplayLabel(pane.label),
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
    if (a[i]!.paneID !== b[i]!.paneID || a[i]!.label !== b[i]!.label) return false;
  }
  return true;
}

interface CacheEntry extends TerminalCacheSnapshot {
  /** The board update the cached list was fetched for. */
  lastBoard: object | undefined;
  /** The board update the running fetch is for. */
  inflightBoard: object | undefined;
  inflight: Promise<TerminalCacheSnapshot> | null;
  gen: number;
}

/** Per-scope cache of server-backed plain shell terminals, refreshed once per agent-list update
 *  and invalidated after create/rename/close so roster redraws never wait on a machine round
 *  trip. Updates are told apart by identity, not by their listedAt: listedAt has whole seconds,
 *  so two updates in one second (a relist after pane_created right after a live patch) share it. */
export class TerminalListCache {
  private readonly entries = new Map<string, CacheEntry>();
  private readonly listeners = new Set<(change: TerminalCacheChange) => void>();

  constructor(private readonly fetchList: (machineID: string, session: string) => Promise<TerminalList>) {}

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

  invalidate(scope: TerminalScope): void {
    const entry = this.entries.get(terminalScopeKey(scope));
    if (entry) entry.lastBoard = undefined;
  }

  clear(): void {
    for (const entry of this.entries.values()) entry.gen++;
    this.entries.clear();
  }

  /** Refreshes scope's list for board, a board update: once per update, joining a fetch already
   *  running for the same one. A newer update starts its own fetch, and the older fetch's answer
   *  is dropped, since it may predate the change the newer update reports. */
  async refresh(scope: TerminalScope, opts: { board?: object; force?: boolean } = {}): Promise<TerminalCacheSnapshot> {
    const key = terminalScopeKey(scope);
    let entry = this.entries.get(key);
    if (!entry) {
      entry = { panes: [], supported: false, loaded: false, error: null, lastBoard: undefined, inflightBoard: undefined, inflight: null, gen: 0 };
      this.entries.set(key, entry);
    }
    const board = opts.board;
    if (!opts.force) {
      if (board !== undefined && entry.loaded && entry.error === null && entry.lastBoard === board) {
        return entry;
      }
      if (entry.inflight && (board === undefined || entry.inflightBoard === board)) return entry.inflight;
    }
    const gen = ++entry.gen;
    entry.inflightBoard = board;
    const run = (async (): Promise<TerminalCacheSnapshot> => {
      const prevPanes = entry.panes;
      const prevSupported = entry.supported;
      const prevError = entry.error;
      const wasLoaded = entry.loaded;
      try {
        const result = await this.fetchList(scope.machineID, scope.session);
        if (entry.gen !== gen || this.entries.get(key) !== entry) return entry;
        entry.panes = result.supported ? result.panes : [];
        entry.supported = result.supported;
        entry.loaded = true;
        entry.error = null;
        if (board !== undefined) entry.lastBoard = board;
      } catch (error) {
        if (entry.gen !== gen || this.entries.get(key) !== entry) return entry;
        entry.loaded = true;
        entry.error = error;
      }
      const supportedChanged = !wasLoaded || prevSupported !== entry.supported;
      const listChanged = !wasLoaded || !panesEqual(prevPanes, entry.panes) || prevError !== entry.error || prevSupported !== entry.supported;
      if (supportedChanged || listChanged) {
        const snapshot: TerminalCacheSnapshot = { panes: entry.panes, supported: entry.supported, loaded: entry.loaded, error: entry.error };
        for (const listener of this.listeners) {
          listener({ scope: { machineID: scope.machineID, session: normSession(scope.session) }, snapshot, supportedChanged, listChanged });
        }
      }
      return entry;
    })().finally(() => {
      if (entry.inflight === run) entry.inflight = null;
    });
    entry.inflight = run;
    return run;
  }
}

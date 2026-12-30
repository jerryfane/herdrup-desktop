// Pure history state machine for the Live Browser tab (no DOM, no timers).
//
// Single source of truth:
// - Document loads come ONLY from the proxy's committing top-frame document report
//   (onDocLoad(path, loadId)). Helper 'load' messages only mark the helper alive.
// - App-initiated loads (open, typed, reload, back, forward) set `pending` for their
//   target entry; the first proxy report replaces that entry's path (handling redirects
//   and percent-encoding) and clears `pending`.
// - Every entry loaded through the proxy becomes kind "doc" in startProxyLoad.
// - SPA transitions (push, replace, hash, pop) come only from the helper, tagged with
//   the document's loadId so stale messages from previous documents are ignored.
// - Back uses helper history.back() ONLY when leaving an "spa" entry whose previous
//   entry belongs to the exact same currently-loaded document (matching loadId) with
//   the helper alive; otherwise Back loads through the proxy.
// - The proxy cannot tell a load of the top frame from one of a frame inside the page. While the
//   current page has a live helper, a reported load therefore only waits as a candidate, however
//   long its body takes: the helper of the new page or the old page leaving confirms it, a frame
//   inside the page reporting it as its own removes it. No timers.

/** Entries kept for one tab; a page may call pushState without end, the oldest go first. */
export const MAX_HISTORY_ENTRIES = 200;
/** Helper messages come from the page and may lie. Only the proxy advances the load numbers; a helper
 *  message may be this far ahead of it (it can overtake the proxy's own report), not more. */
const MAX_HELPER_LEAD = 16;
const MAX_EARLY_SPA_EVENTS = 50;
const MAX_IN_FLIGHT_LOADS = 64;

export type HistoryEntryKind = "doc" | "spa";

export interface HistoryEntry {
  path: string;
  kind: HistoryEntryKind;
  loadId: number | null;
}

export interface PendingLoad {
  index: number;
  requestedPath: string;
}

export type SpaEventKind = "push" | "replace" | "hash" | "pop";

export type NavigationAction =
  | { action: "none" }
  | { action: "proxy"; path: string }
  | { action: "helper_back"; path: string; loadId: number };

export function normalizeSitePath(raw: string): string {
  return raw.startsWith("/") && !raw.startsWith("//") ? raw : "/";
}

export function stripHash(path: string): string {
  const i = path.indexOf("#");
  return i >= 0 ? path.slice(0, i) || "/" : path;
}

export class SiteHistory {
  entries: HistoryEntry[] = [];
  index = -1;
  pending: PendingLoad | null = null;
  activeLoadId: number | null = null;
  helperLoadId: number | null = null;

  /** Reported loads that nothing has confirmed yet, by load number. */
  private candidates = new Map<number, string>();
  // An outer load settles one visit, not which response belonged to it.
  // Keep the other responses until late iframe reports resolve that visit.
  private finishedResponses = new Map<number, { visit: HistoryEntry; path: string }>();
  /** Visits whose page a late frame report changed. */
  private corrected = new WeakSet<HistoryEntry>();
  /** The full path the live helper reported at its start; only it knows the part after '#'. */
  private helperPath = "";
  private maxSeenLoadId = 0;
  private minValidLoadId = 1;
  private confirmedTopLoadId = 0;
  // pagehide says the old document left, not which response replaced it. Keep
  // the previous list until the new helper or the outer frame confirms a load.
  private awaitingReplacement = false;
  private finishedLoadId: number | null = null;
  private priorFinishedLoadId: number | null = null;
  private provisionalSlot: { entries: HistoryEntry[]; index: number; baseActiveLoadId: number | null } | null = null;
  private ignoredLoads = new Set<number>();
  private leftLoads = new Set<number>();
  private confirmedTopLoads = new Set<number>();
  private earlySpaEvents = new Map<number, Array<{ kind: SpaEventKind; path: string }>>();
  private truncatedByLoad = new Map<number, HistoryEntry[]>();

  currentPath(): string {
    if (this.index >= 0 && this.index < this.entries.length) {
      return this.entries[this.index]!.path;
    }
    return "/";
  }

  canGoBack(): boolean {
    return this.previousStop() >= 0;
  }

  /** Where Back leads, or -1. A visit that a late frame report corrected can turn out to be the page
   *  next to it: the two are one stop. Both stay listed, as a later report can correct it again. */
  private previousStop(): number {
    let at = this.index - 1;
    for (; at >= 0; at--) {
      const older = this.entries[at]!, newer = this.entries[at + 1]!;
      if (older.path !== newer.path || !(this.corrected.has(older) || this.corrected.has(newer))) break;
    }
    return at;
  }

  /** Puts `entry` in place of the one at `at`; the same page loaded again stays a corrected visit. */
  private replaceEntry(at: number, entry: HistoryEntry): void {
    const old = this.entries[at];
    if (old && this.corrected.has(old) && old.path === entry.path) this.corrected.add(entry);
    this.entries[at] = entry;
  }

  isHelperAlive(): boolean {
    return (
      this.activeLoadId !== null &&
      this.helperLoadId !== null &&
      this.helperLoadId === this.activeLoadId
    );
  }

  /** Whether a load number sent by the page can be a real, still current load. */
  private plausibleHelperLoad(loadId: number): boolean {
    return (
      Number.isInteger(loadId) &&
      loadId > 0 &&
      loadId <= Math.max(this.maxSeenLoadId, this.minValidLoadId) + MAX_HELPER_LEAD
    );
  }

  /** Drops what lies ahead of the current entry and adds one, within MAX_HISTORY_ENTRIES. */
  private pushEntry(entry: HistoryEntry): void {
    this.entries = this.entries.slice(Math.max(0, this.index + 2 - MAX_HISTORY_ENTRIES), this.index + 1);
    this.entries.push(entry);
    this.index = this.entries.length - 1;
  }

  private startProxyLoad(targetIndex: number, path: string): NavigationAction {
    const clean = normalizeSitePath(path);
    this.replaceEntry(targetIndex, { path: clean, kind: "doc", loadId: null });
    this.index = targetIndex;
    this.pending = { index: targetIndex, requestedPath: clean };
    this.activeLoadId = null;
    this.helperLoadId = null;
    this.awaitingReplacement = false;
    this.finishedLoadId = null;
    this.priorFinishedLoadId = null;
    this.provisionalSlot = null;
    this.confirmedTopLoadId = 0;
    this.minValidLoadId = this.maxSeenLoadId + 1;
    this.truncatedByLoad.clear();
    this.candidates.clear();
    this.finishedResponses.clear();
    this.pruneBookkeeping();
    return { action: "proxy", path: clean };
  }

  open(initialPath = "/"): NavigationAction {
    const clean = normalizeSitePath(initialPath);
    this.entries = [{ path: clean, kind: "doc", loadId: null }];
    this.maxSeenLoadId = 0;
    this.finishedLoadId = null;
    this.priorFinishedLoadId = null;
    this.minValidLoadId = 1;
    this.confirmedTopLoadId = 0;
    this.awaitingReplacement = false;
    this.provisionalSlot = null;
    this.ignoredLoads.clear();
    this.leftLoads.clear();
    this.confirmedTopLoads.clear();
    this.earlySpaEvents.clear();
    return this.startProxyLoad(0, clean);
  }

  /** Resets proxy load tracking when reattaching to a new TabProxy while keeping visited history. */
  resetForNewProxy(): NavigationAction {
    if (this.index < 0 || this.entries.length === 0) {
      return this.open("/");
    }
    for (let i = 0; i < this.entries.length; i++) {
      this.entries[i] = { path: this.entries[i]!.path, kind: "doc", loadId: null };
    }
    this.maxSeenLoadId = 0;
    this.finishedLoadId = null;
    this.priorFinishedLoadId = null;
    this.minValidLoadId = 1;
    this.confirmedTopLoadId = 0;
    this.awaitingReplacement = false;
    this.provisionalSlot = null;
    this.ignoredLoads.clear();
    this.leftLoads.clear();
    this.confirmedTopLoads.clear();
    this.earlySpaEvents.clear();
    return this.startProxyLoad(this.index, this.entries[this.index]!.path);
  }

  navigateTyped(rawPath: string): NavigationAction {
    const clean = normalizeSitePath(rawPath);
    if (this.index >= 0 && this.entries[this.index]!.path === clean) {
      return this.startProxyLoad(this.index, clean);
    }
    this.pushEntry({ path: clean, kind: "doc", loadId: null });
    return this.startProxyLoad(this.index, clean);
  }

  reload(): NavigationAction {
    if (this.index < 0 || this.index >= this.entries.length) {
      return { action: "none" };
    }
    return this.startProxyLoad(this.index, this.entries[this.index]!.path);
  }

  back(): NavigationAction {
    const targetIndex = this.previousStop();
    if (targetIndex < 0) {
      return { action: "none" };
    }
    const leaving = this.entries[this.index]!;
    const target = this.entries[targetIndex]!;
    if (
      leaving.kind === "spa" &&
      leaving.loadId !== null &&
      target.loadId === leaving.loadId &&
      this.pending === null &&
      this.activeLoadId === leaving.loadId &&
      this.helperLoadId === leaving.loadId
    ) {
      this.index = targetIndex;
      return { action: "helper_back", path: target.path, loadId: leaving.loadId };
    }
    return this.startProxyLoad(targetIndex, target.path);
  }

  /** Advances the minimum accepted loadId (e.g. from RenewStartURL's gen param) to drop stale in-flight reports. */
  setMinValidLoadId(minLoadId: number): void {
    if (Number.isInteger(minLoadId) && minLoadId > this.minValidLoadId) {
      this.minValidLoadId = minLoadId;
      this.pruneBookkeeping();
    }
  }

  /** Keeps per-load tracking maps and sets bounded as history advances. */
  private pruneBookkeeping(): void {
    const retiredBefore = Math.max(this.minValidLoadId, this.confirmedTopLoadId);
    const recentFloor = Math.max(this.minValidLoadId, this.maxSeenLoadId - MAX_IN_FLIGHT_LOADS);

    for (const id of this.ignoredLoads) {
      if (id < retiredBefore) this.ignoredLoads.delete(id);
    }
    while (this.ignoredLoads.size > MAX_IN_FLIGHT_LOADS) {
      const oldest = this.ignoredLoads.values().next().value;
      if (oldest === undefined) break;
      this.ignoredLoads.delete(oldest);
    }

    for (const id of this.leftLoads) {
      if (id < retiredBefore) this.leftLoads.delete(id);
    }
    while (this.leftLoads.size > MAX_IN_FLIGHT_LOADS) {
      const oldest = this.leftLoads.values().next().value;
      if (oldest === undefined) break;
      this.leftLoads.delete(oldest);
    }

    for (const id of this.candidates.keys()) {
      if (id < this.minValidLoadId) this.candidates.delete(id);
    }
    while (this.candidates.size > MAX_IN_FLIGHT_LOADS) {
      const oldest = this.candidates.keys().next().value;
      if (oldest === undefined) break;
      this.candidates.delete(oldest);
    }

    for (const id of this.earlySpaEvents.keys()) {
      if (id < this.minValidLoadId) this.earlySpaEvents.delete(id);
    }
    while (this.earlySpaEvents.size > MAX_IN_FLIGHT_LOADS) {
      const oldest = this.earlySpaEvents.keys().next().value;
      if (oldest === undefined) break;
      this.earlySpaEvents.delete(oldest);
    }

    for (const id of this.truncatedByLoad.keys()) {
      if (id < recentFloor || this.confirmedTopLoads.has(id)) {
        this.truncatedByLoad.delete(id);
      }
    }
    while (this.truncatedByLoad.size > MAX_IN_FLIGHT_LOADS) {
      const oldest = this.truncatedByLoad.keys().next().value;
      if (oldest === undefined) break;
      this.truncatedByLoad.delete(oldest);
    }

    if (this.confirmedTopLoads.size > MAX_HISTORY_ENTRIES + MAX_IN_FLIGHT_LOADS) {
      const retained = new Set<number>();
      for (const e of this.entries) {
        if (e.loadId !== null) retained.add(e.loadId);
      }
      for (const id of this.confirmedTopLoads) {
        if (id < recentFloor && !retained.has(id)) {
          this.confirmedTopLoads.delete(id);
        }
      }
    }
  }

  /** Records a committing top-frame document load reported by the proxy. */
  onDocLoad(rawPath: string, loadId: number): boolean {
    if (!Number.isInteger(loadId) || loadId <= 0) return false;
    if (this.ignoredLoads.has(loadId)) return false;
    if (loadId < this.minValidLoadId) return false;
    this.sealFinishedPage(loadId);
    const effectiveActive = this.provisionalSlot
      ? this.provisionalSlot.baseActiveLoadId
      : this.activeLoadId;
    if (effectiveActive !== null && loadId < effectiveActive) return false;

    if (loadId > this.maxSeenLoadId) {
      this.maxSeenLoadId = loadId;
    }
    const clean = normalizeSitePath(rawPath);
    if (this.pending === null && this.isHelperAlive() && loadId !== this.activeLoadId) {
      this.candidates.set(loadId, clean);
      if (this.candidates.size > MAX_IN_FLIGHT_LOADS) this.pruneBookkeeping();
      return false;
    }
    if (this.pending === null && this.awaitingReplacement) {
      this.candidates.set(loadId, clean);
      if (this.candidates.size > MAX_IN_FLIGHT_LOADS) this.pruneBookkeeping();
      const newest = Math.max(...this.candidates.keys());
      if (this.provisionalSlot && this.activeLoadId === newest) {
        return false;
      }
      this.revertProvisionalSlot();
      this.applyProvisionalSlot(newest, this.candidates.get(newest)!);
      return true;
    }
    this.commitDocLoad(clean, loadId);
    return true;
  }

  private applyProvisionalSlot(loadId: number, clean: string): void {
    this.provisionalSlot = { entries: this.entries, index: this.index, baseActiveLoadId: this.activeLoadId };
    this.keepFinishedCandidateBefore(loadId);
    // pushEntry creates the new list and handles the history cap. A reload
    // replaces the current entry without losing the forward entries.
    if (this.entries[this.index]?.path === clean) {
      this.entries = this.entries.slice();
      this.replaceEntry(this.index, { path: clean, kind: "doc", loadId });
    } else {
      this.pushEntry({ path: clean, kind: "doc", loadId });
    }
    this.activeLoadId = loadId;
  }

  // An outer load among several candidates is evidence of a visit, not
  // proof of which frame responded. Keep it inside the reversible slot
  // until a later helper confirms the next visit or an earlier one wins.
  private keepFinishedCandidateBefore(loadId: number, settled = false): void {
    const id = this.finishedLoadId;
    if (id === null || id >= loadId) return;
    const path = this.candidates.get(id);
    if (path === undefined || this.entries[this.index]?.path === path) return;
    const visit: HistoryEntry = { path, kind: "doc", loadId: id };
    this.pushEntry(visit);
    if (!settled) return;
    for (const [key, response] of this.candidates) {
      if (key <= id) this.finishedResponses.set(key, { visit, path: response });
    }
    while (this.finishedResponses.size > MAX_IN_FLIGHT_LOADS) {
      this.finishedResponses.delete(this.finishedResponses.keys().next().value!);
    }
    this.activeLoadId = id;
  }

  private revertProvisionalSlot(): void {
    const slot = this.provisionalSlot;
    if (!slot) return;
    this.entries = slot.entries;
    this.index = slot.index;
    this.activeLoadId = slot.baseActiveLoadId;
    this.provisionalSlot = null;
  }

  // A frame load can overtake its helper's message. Keep the previous helperless
  // page in history once a later response arrives, but only retire older load
  // IDs after a subsequent outer frame load completes.
  private sealFinishedPage(loadId: number): void {
    if (this.finishedLoadId === null || this.finishedLoadId !== this.activeLoadId ||
        loadId <= this.finishedLoadId || this.isHelperAlive()) return;
    if (this.provisionalSlot && this.candidates.size > 1) return;
    this.priorFinishedLoadId = this.finishedLoadId;
    this.awaitingReplacement = false;
    this.provisionalSlot = null;
    this.finishedLoadId = null;
  }

  /** A finished outer frame can navigate again without any helper (e.g. plain HTML). */
  onFrameLoad(): void {
    if (this.activeLoadId === null || this.leftLoads.has(this.activeLoadId)) return;
    // Only the previous visit is settled. Rebase the provisional slot on it:
    // the latest response may still be a child of the new document.
    const previous = this.finishedLoadId;
    if (this.provisionalSlot && previous !== null && this.activeLoadId > previous) {
      const current = this.activeLoadId;
      const candidate = this.currentPath();
      this.revertProvisionalSlot();
      this.keepFinishedCandidateBefore(current, true);
      this.priorFinishedLoadId = previous;
      this.finishedLoadId = null;
      this.applyProvisionalSlot(current, candidate);
    }
    if (this.priorFinishedLoadId !== null && this.activeLoadId > this.priorFinishedLoadId) {
      this.minValidLoadId = Math.max(this.minValidLoadId, this.priorFinishedLoadId + 1);
      this.priorFinishedLoadId = null;
      this.pruneBookkeeping();
    }
    this.finishedLoadId = this.activeLoadId;
  }

  private commitDocLoad(clean: string, loadId: number): void {
    for (const key of this.candidates.keys()) {
      if (key <= loadId) this.candidates.delete(key);
    }
    for (const key of this.earlySpaEvents.keys()) {
      if (key < loadId) this.earlySpaEvents.delete(key);
    }
    this.awaitingReplacement = false;
    this.provisionalSlot = null;

    if (this.pending !== null) {
      const { index: targetIdx, requestedPath } = this.pending;
      this.pending = null;
      const finalPath =
        requestedPath.includes("#") && stripHash(requestedPath) === clean
          ? requestedPath
          : clean;
      if (targetIdx >= 0 && targetIdx < this.entries.length) {
        this.replaceEntry(targetIdx, { path: finalPath, kind: "doc", loadId });
        this.index = targetIdx;
      } else {
        this.entries = [{ path: finalPath, kind: "doc", loadId }];
        this.index = 0;
      }
    } else if (this.index >= 0 && this.entries[this.index]!.path === clean) {
      this.replaceEntry(this.index, { path: clean, kind: "doc", loadId });
    } else {
      const truncated = this.entries.slice(this.index + 1);
      if (truncated.length > 0) {
        this.truncatedByLoad.set(loadId, truncated);
      }
      this.pushEntry({ path: clean, kind: "doc", loadId });
    }

    this.activeLoadId = loadId;
    this.addHelperHash();

    const queued = this.earlySpaEvents.get(loadId);
    if (queued) {
      this.earlySpaEvents.delete(loadId);
      for (const ev of queued) {
        this.applySpaEvent(ev.kind, ev.path, loadId);
      }
    }
    this.pruneBookkeeping();
  }

  /** Marks the top-frame helper as alive for loadId, which confirms that load. `rawPath` is the
   *  page's full path when it started. Returns whether the history changed. */
  onHelperAlive(loadId: number, rawPath = ""): boolean {
    if (!this.plausibleHelperLoad(loadId)) return false;
    if (this.ignoredLoads.has(loadId) || loadId < this.minValidLoadId || this.leftLoads.has(loadId)) {
      return false;
    }

    if (loadId < this.confirmedTopLoadId) return false;
    this.sealFinishedPage(loadId);
    const waiting = this.candidates.get(loadId);
    if (this.awaitingReplacement) {
      this.revertProvisionalSlot();
      this.keepFinishedCandidateBefore(loadId, true);
      this.finishedLoadId = null;
      this.awaitingReplacement = false;
    }

    // Before the parent's first helper message, fast child documents can be
    // mistaken for successive top-level loads. Restore the parent in-place.
    let restored = false;
    if (this.activeLoadId !== null && loadId < this.activeLoadId) {
      if (this.confirmedTopLoads.has(this.activeLoadId)) return false;
      const target = this.entries.findLastIndex(e => e.loadId === loadId);
      if (target < 0 || target >= this.index || this.finishedLoadId === loadId) return false;
      while (this.index > target) {
        const child = this.entries[this.index]!;
        if (child.loadId === null) return false;
        this.candidates.set(child.loadId, stripHash(child.path));
        this.removeCommittedLoad(child.loadId);
      }
      this.pruneBookkeeping();
      restored = true;
    }

    this.confirmedTopLoads.add(loadId);
    this.confirmedTopLoadId = loadId;
    this.priorFinishedLoadId = null;
    this.truncatedByLoad.delete(loadId);
    if (loadId !== this.helperLoadId || rawPath) this.helperPath = rawPath;
    this.helperLoadId = loadId;
    if (waiting !== undefined) {
      this.commitDocLoad(waiting, loadId);
      return true;
    }
    return this.addHelperHash() || restored;
  }

  /** Gives the entry of the current page the part after '#', which never reaches the proxy. */
  private addHelperHash(): boolean {
    const entry = this.entries[this.index];
    if (!entry || !this.isHelperAlive() || entry.loadId !== this.activeLoadId) return false;
    // Only once: a later step to the page without '#' is a place of its own.
    const full = this.helperPath;
    this.helperPath = "";
    if (!full.includes("#") || entry.path !== stripHash(full)) return false;
    entry.path = full;
    return true;
  }

  /** Make the latest candidate visible until the replacement document identifies itself. */
  onLeaving(loadId: number): boolean {
    if (this.helperLoadId !== loadId) return false;
    this.helperLoadId = null;
    this.leftLoads.add(loadId);
    this.finishedLoadId = null;
    this.priorFinishedLoadId = null;
    if (this.activeLoadId !== loadId) return false;
    this.awaitingReplacement = true;
    if (this.candidates.size === 0) return false;
    const newest = Math.max(...this.candidates.keys());
    this.applyProvisionalSlot(newest, this.candidates.get(newest)!);
    return true;
  }

  /** A frame inside the page finished loading `rawPath`, which may have no helper of its own. */
  onNestedPath(rawPath: string): boolean {
    const clean = stripHash(normalizeSitePath(rawPath));
    // The same file can have loaded in an earlier visit too: the report is about the newest load.
    let newest = 0;
    for (const [loadId, path] of this.candidates) {
      if (path === clean) newest = Math.max(newest, loadId);
    }
    for (const [loadId, response] of this.finishedResponses) {
      if (response.path === clean) newest = Math.max(newest, loadId);
    }
    for (let i = this.index; i >= 0; i--) {
      const entry = this.entries[i]!;
      if (entry.loadId === null) break;
      if (this.confirmedTopLoads.has(entry.loadId) || this.leftLoads.has(entry.loadId)) break;
      if (entry.kind === "doc" && stripHash(entry.path) === clean) newest = Math.max(newest, entry.loadId);
    }
    return newest > 0 && this.onNestedLoad(newest);
  }

  /** Records an in-document SPA transition reported by the top-frame helper. */
  onSpaEvent(kind: SpaEventKind, rawPath: string, loadId: number): boolean {
    if (!this.plausibleHelperLoad(loadId)) return false;
    if (this.ignoredLoads.has(loadId) || loadId < this.minValidLoadId || this.leftLoads.has(loadId)) {
      return false;
    }

    if (loadId < this.confirmedTopLoadId) return false;
    const clean = normalizeSitePath(rawPath);
    const restored = this.onHelperAlive(loadId);
    if (this.activeLoadId === null || loadId > this.activeLoadId) {
      // Helper SPA event arrived before the proxy's onDocLoad for the same loadId:
      // buffer it so the final state is independent of event order.
      const list = this.earlySpaEvents.get(loadId) ?? [];
      if (list.length < MAX_EARLY_SPA_EVENTS) list.push({ kind, path: clean });
      this.earlySpaEvents.set(loadId, list);
      return false;
    }

    if (loadId !== this.activeLoadId) {
      // Stale SPA message from a previous document.
      return false;
    }

    return this.applySpaEvent(kind, clean, loadId) || restored;
  }

  private removeCommittedLoad(loadId: number): boolean {
    let removed = false;
    for (let i = this.entries.length - 1; i >= 0; i--) {
      if (this.entries[i]!.loadId === loadId) {
        const restored = this.truncatedByLoad.get(loadId);
        this.truncatedByLoad.delete(loadId);
        if (restored && restored.length > 0) {
          this.entries.splice(i, 1, ...restored);
        } else {
          this.entries.splice(i, 1);
        }
        if (this.index >= i) {
          this.index = this.entries.length > 0 ? Math.max(0, this.index - 1) : -1;
        }
        removed = true;
      }
    }
    if (removed) {
      if (this.pending && this.pending.index >= this.entries.length) {
        this.pending = null;
      }
      this.activeLoadId = this.index >= 0 ? this.entries[this.index]!.loadId : null;
      if (
        this.activeLoadId !== null &&
        this.confirmedTopLoads.has(this.activeLoadId) &&
        !this.leftLoads.has(this.activeLoadId)
      ) {
        this.helperLoadId = this.activeLoadId;
        this.addHelperHash();
      }
    }
    return removed;
  }

  /** Ignores or removes a loadId reported as belonging to a nested iframe. */
  onNestedLoad(loadId: number): boolean {
    if (!this.plausibleHelperLoad(loadId)) return false;
    if (this.confirmedTopLoads.has(loadId)) return false;
    this.ignoredLoads.add(loadId);
    this.earlySpaEvents.delete(loadId);
    this.candidates.delete(loadId);
    const visit = this.finishedResponses.get(loadId)?.visit;
    this.finishedResponses.delete(loadId);
    if (this.ignoredLoads.size > MAX_IN_FLIGHT_LOADS) this.pruneBookkeeping();
    if (this.finishedLoadId === loadId) {
      this.finishedLoadId = null;
      for (const id of this.candidates.keys()) {
        if (id < loadId && id > (this.finishedLoadId ?? 0)) this.finishedLoadId = id;
      }
    }

    // Correct the base first. Otherwise a later helper can roll back to the
    // removed child even though it disappeared from the visible list.
    const rebuild = this.provisionalSlot !== null &&
      (this.entries.some(e => e.loadId === loadId) ||
       this.provisionalSlot.entries.some(e => e.loadId === loadId));
    if (rebuild) this.revertProvisionalSlot();
    let replacement = 0;
    if (visit?.loadId === loadId) {
      for (const [id, response] of this.finishedResponses) {
        if (response.visit === visit && id > replacement) replacement = id;
      }
      if (replacement) {
        visit.loadId = replacement;
        visit.path = this.finishedResponses.get(replacement)!.path;
        this.corrected.add(visit);
        if (this.activeLoadId === loadId) this.activeLoadId = replacement;
      }
    }
    const changed = replacement !== 0 || this.removeCommittedLoad(loadId);
    if (rebuild && this.candidates.size > 0) {
      const newest = Math.max(...this.candidates.keys());
      this.applyProvisionalSlot(newest, this.candidates.get(newest)!);
    }
    return rebuild || changed;
  }

  private applySpaEvent(kind: SpaEventKind, clean: string, loadId: number): boolean {
    if (kind === "replace") {
      if (this.index >= 0 && this.index < this.entries.length) {
        this.entries[this.index] = {
          path: clean,
          kind: this.entries[this.index]!.kind,
          loadId,
        };
      } else {
        this.entries = [{ path: clean, kind: "doc", loadId }];
        this.index = 0;
      }
      return true;
    }

    if (kind === "push" || kind === "hash") {
      if (this.index >= 0 && this.entries[this.index]!.path === clean) {
        return false;
      }
      this.pushEntry({ path: clean, kind: "spa", loadId });
      return true;
    }

    // kind === "pop"
    if (this.index >= 0 && this.entries[this.index]!.path === clean) {
      return false;
    }
    if (
      this.index > 0 &&
      this.entries[this.index - 1]!.loadId === loadId &&
      this.entries[this.index - 1]!.path === clean
    ) {
      this.index -= 1;
      return true;
    }
    if (
      this.index + 1 < this.entries.length &&
      this.entries[this.index + 1]!.loadId === loadId &&
      this.entries[this.index + 1]!.path === clean
    ) {
      this.index += 1;
      return true;
    }
    // Search within the same document's entries before pushing.
    for (let i = this.index - 1; i >= 0 && this.entries[i]!.loadId === loadId; i--) {
      if (this.entries[i]!.path === clean) {
        this.index = i;
        return true;
      }
    }
    for (let i = this.index + 1; i < this.entries.length && this.entries[i]!.loadId === loadId; i++) {
      if (this.entries[i]!.path === clean) {
        this.index = i;
        return true;
      }
    }
    this.pushEntry({ path: clean, kind: "spa", loadId });
    return true;
  }
}

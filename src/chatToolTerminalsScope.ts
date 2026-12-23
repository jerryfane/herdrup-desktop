/** Pure terminal-toolbar scoping rule shared by desktop and web.
 *
 *  Belongs = same machine AND terminal directory equals or is below any
 *  non-broad directory in `agentDirs` (the current agent's cwd plus the cwds
 *  of sibling agents in its HerdrUp folder, if any).
 *
 *  We scope by directory rather than herdr `workspace_id` because local agents
 *  commonly share one workspace, so workspace matching would include nearly
 *  every plain terminal on the machine. */

export interface ScopedTerminal {
 paneID: string;
 machineID?: string | null;
 cwd?: string | null;
 foregroundCwd?: string | null;
}

export interface TerminalScopeContext {
 machineID?: string | null;
 agentDirs: readonly (string | null | undefined)[];
 homeDir?: string | null;
}

export interface ScopeToolTerminalsOptions {
 pinnedPaneIDs?: ReadonlySet<string>;
 showAll?: boolean;
}

export interface ScopedTerminalResult<T extends ScopedTerminal> {
 visible: T[];
 hiddenCount: number;
 scopingActive: boolean;
 noneBelong: boolean;
}

/** Normalizes a POSIX/Windows-style directory path for whole-component prefix
 *  comparison: trims whitespace, converts `\` to `/`, collapses repeated `/`,
 *  and strips trailing `/` except for `"/"`. Returns null when empty. */
export function normalizeScopePath(raw: string | null | undefined): string | null {
 if (typeof raw !== "string") return null;
 const trimmed = raw.trim();
 if (!trimmed) return null;
 const unified = trimmed.replace(/\\/g, "/").replace(/\/+/g, "/");
 if (unified === "/") return "/";
 return unified.endsWith("/") ? unified.slice(0, -1) : unified;
}

/** Returns true when a normalized directory is too broad to identify an agent's
 *  own terminals: unknown/empty, root `"/"`, `"~"`, `"/root"`, `"/home/<user>"`,
 *  `"/Users/<user>"`, or an explicitly provided `homeDir`. */
export function isBroadDirectory(normPath: string | null, homeDir?: string | null): boolean {
 if (!normPath) return true;
 if (normPath === "/" || normPath === "~" || normPath === "/root") return true;
 const normHome = normalizeScopePath(homeDir);
 if (normHome && normPath === normHome) return true;
 const parts = normPath.split("/").filter(Boolean);
 if (parts.length === 2 && (parts[0] === "home" || parts[0] === "Users")) return true;
 return false;
}

/** Whole-component containment check: true when `terminalDir` equals or is
 *  strictly below `agentDir`. Always false when `agentDir` is broad or either
 *  path is empty. */
export function directoryContains(
 agentDir: string | null | undefined,
 terminalDir: string | null | undefined,
 homeDir?: string | null,
): boolean {
 const normAgent = normalizeScopePath(agentDir);
 if (isBroadDirectory(normAgent, homeDir)) return false;
 const normTerm = normalizeScopePath(terminalDir);
 if (!normTerm) return false;
 return normTerm === normAgent || normTerm.startsWith(`${normAgent}/`);
}

function sameMachine(agentMachineID?: string | null, terminalMachineID?: string | null): boolean {
 const a = typeof agentMachineID === "string" ? agentMachineID.trim() : "";
 const t = typeof terminalMachineID === "string" ? terminalMachineID.trim() : "";
 if (!a || !t) return true;
 return a === t;
}

function terminalBelongs(terminal: ScopedTerminal, context: TerminalScopeContext): boolean {
 if (!sameMachine(context.machineID, terminal.machineID)) return false;
 for (const dir of context.agentDirs) {
  if (
   directoryContains(dir, terminal.cwd, context.homeDir)
   || directoryContains(dir, terminal.foregroundCwd, context.homeDir)
  ) {
   return true;
  }
 }
 return false;
}

/** Filters plain shell terminals for the current agent's terminal toolbar while
 *  preserving server order. Older servers that omit `cwd` on every terminal
 *  leave scoping inactive so all terminals stay visible with no toggle. */
export function scopeToolTerminals<T extends ScopedTerminal>(
 terminals: readonly T[],
 context: TerminalScopeContext,
 opts: ScopeToolTerminalsOptions = {},
): ScopedTerminalResult<T> {
 if (terminals.length === 0) {
  return { visible: [], hiddenCount: 0, scopingActive: false, noneBelong: false };
 }
 const hasAnyCwd = terminals.some(
  t => normalizeScopePath(t.cwd) !== null || normalizeScopePath(t.foregroundCwd) !== null,
 );
 if (!hasAnyCwd) {
  return { visible: [...terminals], hiddenCount: 0, scopingActive: false, noneBelong: false };
 }

 const pinned = opts.pinnedPaneIDs;
 const showAll = opts.showAll === true;
 const filtered: T[] = [];
 let belongingCount = 0;

 for (const terminal of terminals) {
  const belongs = terminalBelongs(terminal, context);
  if (belongs) belongingCount++;
  if (belongs || pinned?.has(terminal.paneID)) {
   filtered.push(terminal);
  }
 }

 const hiddenCount = terminals.length - filtered.length;
 return {
  visible: showAll ? [...terminals] : filtered,
  hiddenCount,
  scopingActive: true,
  noneBelong: belongingCount === 0,
 };
}

/** Pure terminal-toolbar ordering rule shared by desktop and web.
 *
 *  Prioritized = same machine AND terminal directory equals or is below any
 *  non-broad directory in `agentDirs` (the current agent's cwd plus the cwds
 *  of sibling agents in its HerdrUp folder, if any).
 *
 *  Every authorized terminal stays visible; matching project/folder terminals
 *  appear before other session terminals while preserving server order within
 *  each group. */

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

/** Orders plain shell terminals for the current agent's terminal strip:
 *  matching current project/folder terminals first, then all other session
 *  terminals, preserving server order within each group. Never hides terminals. */
export function orderToolTerminals<T extends ScopedTerminal>(
 terminals: readonly T[],
 context: TerminalScopeContext,
): T[] {
 if (terminals.length <= 1) return [...terminals];

 const matching: T[] = [];
 const others: T[] = [];

 for (const terminal of terminals) {
  if (terminalBelongs(terminal, context)) {
   matching.push(terminal);
  } else {
   others.push(terminal);
  }
 }

 return [...matching, ...others];
}

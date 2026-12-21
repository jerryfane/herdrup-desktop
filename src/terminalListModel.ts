// Shared server-backed terminal list logic for desktop and web: plain shell pane filtering,
// display label fallback, and lowest free "Terminal N" naming from pane.list.

import type { TerminalPane } from "./mygo";

export interface RawPaneInfo {
  pane_id?: string | null;
  terminal_id?: string | null;
  workspace_id?: string | null;
  tab_id?: string | null;
  label?: string | null;
  agent?: string | null;
  agent_session?: {
    agent?: string | null;
    kind?: string | null;
    source?: string | null;
    value?: string | null;
  } | null;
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
      terminalID: pane.terminal_id ?? "",
      label: terminalDisplayLabel(pane.label),
      workspaceID: pane.workspace_id ?? "",
      tabID: pane.tab_id ?? "",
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

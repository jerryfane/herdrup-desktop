import type {
  MCPAgentTarget,
  MCPConnectMachineAgents,
  MCPConnectSelection,
  MCPConnection,
  MCPConnectionMachine,
  MCPGrantSummary,
} from "./mygo";

export const MCP_REMOTE_URL = "https://mcp.herdrup.app/mcp";
export const MCP_SEARCH_THRESHOLD = 8;

export interface McpPickerAgent {
  terminalId: string;
  name: string;
  title?: string;
  agent?: string;
  asleep?: boolean;
  gone?: boolean;
}

export interface McpPickerMachine {
  key: string;
  machineLabel: string;
  agents: readonly McpPickerAgent[];
  /** Agents that must be woken before they can be shared; they are not in `agents`. */
  asleep?: number;
  offline?: boolean;
  revoked?: boolean;
  unavailable?: boolean;
  statusLabel?: string;
  statusNote?: string;
  unchangeableCount?: number;
}

const HUMAN_CODE_RE = /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/;

export function normalizeHumanCode(raw: string): string {
  return raw.toUpperCase().replace(/[\s-]+/g, "");
}

export function isCompleteHumanCode(raw: string): boolean {
  return HUMAN_CODE_RE.test(normalizeHumanCode(raw));
}

export function agentSelectionKey(machineId: string, terminalId: string): string {
  return `${machineId}\0${terminalId}`;
}

export function canApproveMcp(state: {
  code: string;
  label: string;
  selectedCount: number;
  busy: boolean;
  ended: boolean;
}): boolean {
  return (
    !state.busy &&
    !state.ended &&
    isCompleteHumanCode(state.code) &&
    state.label.trim().length > 0 &&
    state.selectedCount > 0
  );
}

export function wrongCodeMessage(attemptsLeft: number): string {
  if (attemptsLeft <= 0) {
    return "Too many wrong codes. This connection request was denied.";
  }
  if (attemptsLeft === 1) {
    return "Wrong code. 1 attempt left.";
  }
  return `Wrong code. ${attemptsLeft} attempts left.`;
}

/** One machine of `mcpConnectListAgents` as the picker shows it. */
export function pickerMachine(m: MCPConnectMachineAgents): McpPickerMachine {
  const machine = { key: m.machineId, machineLabel: m.machineLabel, agents: m.agents, asleep: m.asleep };
  switch (m.unavailable) {
    case "update_herdr":
      return {
        ...machine,
        unavailable: true,
        statusLabel: "Update herdr",
        statusNote: `${m.machineLabel}: update herdr on it to share its agents`,
      };
    case "unreachable":
      return {
        ...machine,
        unavailable: true,
        statusLabel: "Offline",
        statusNote: `${m.machineLabel} is not reachable`,
      };
  }
  return machine;
}

export function selectionPayload(
  machines: readonly MCPConnectMachineAgents[],
  selected: ReadonlySet<string>,
): MCPConnectSelection[] {
  const out: MCPConnectSelection[] = [];
  for (const m of machines) {
    const agents: string[] = [];
    for (const a of m.agents) {
      if (selected.has(agentSelectionKey(m.machineId, a.terminalId))) {
        agents.push(a.terminalId);
      }
    }
    if (agents.length > 0) {
      out.push({ machineId: m.machineId, agents });
    }
  }
  return out;
}

export function filterPickerMachines(
  machines: readonly McpPickerMachine[],
  query: string,
): McpPickerMachine[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...machines];
  const out: McpPickerMachine[] = [];
  for (const m of machines) {
    if (m.machineLabel.toLowerCase().includes(q)) {
      out.push(m);
      continue;
    }
    if (m.offline || m.revoked || m.unavailable) continue;
    const matched = m.agents.filter(
      a =>
        a.name.toLowerCase().includes(q) ||
        (a.title ?? "").toLowerCase().includes(q) ||
        (a.agent ?? "").toLowerCase().includes(q) ||
        a.terminalId.toLowerCase().includes(q),
    );
    if (matched.length > 0) {
      out.push({ ...m, agents: matched, asleep: 0 });
    }
  }
  return out;
}

export function effectiveConnectionMachines(
  machines: readonly MCPConnectionMachine[],
  liveCounts: Readonly<Record<string, MCPGrantSummary>>,
): MCPConnectionMachine[] {
  return machines.map(m => {
    const live = liveCounts[m.grant_id];
    if (!live) return m;
    return {
      ...m,
      agent_count: live.revoked ? 0 : live.agentCount,
    };
  });
}

export function sameTerminalSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const setA = new Set(a);
  if (setA.size !== b.length) return false;
  for (const id of b) {
    if (!setA.has(id)) return false;
  }
  return true;
}

/** Builds the mcp.grant.update target list for one machine: keeps existing
 *  targets verbatim (preserving agentSession pins and order) for every
 *  terminal that stays selected, and appends bare targets for newly ticked
 *  terminals. */
export function mergeGrantTargets(
  existing: readonly MCPAgentTarget[],
  selectedTerminalIds: readonly string[],
): MCPAgentTarget[] {
  const selected = new Set(selectedTerminalIds);
  const out: MCPAgentTarget[] = [];
  const covered = new Set<string>();
  for (const t of existing) {
    if (selected.has(t.terminalId)) {
      out.push(
        t.agentSession
          ? { terminalId: t.terminalId, agentSession: t.agentSession }
          : { terminalId: t.terminalId },
      );
      covered.add(t.terminalId);
    }
  }
  for (const tid of selectedTerminalIds) {
    if (!covered.has(tid)) {
      covered.add(tid);
      out.push({ terminalId: tid });
    }
  }
  return out;
}

export function formatConnectionMachines(machines: readonly MCPConnectionMachine[]): string {
  if (machines.length === 0) return "No machines";
  const totalAgents = machines.reduce((sum, m) => sum + (m.agent_count || 0), 0);
  const agentPart = `${totalAgents} ${totalAgents === 1 ? "agent" : "agents"}`;
  if (machines.length === 1) {
    return `${machines[0]!.machine_label} · ${agentPart}`;
  }
  return `${machines.length} machines · ${agentPart}`;
}

export function formatRelativeTime(timestampMs: number, nowMs = Date.now()): string {
  if (!timestampMs || timestampMs <= 0) return "Never";
  const diff = Math.max(0, nowMs - timestampMs);
  const sec = Math.floor(diff / 1000);
  if (sec < 60) return "Just now";
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hrs = Math.floor(min / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  if (days < 30) return `${days}d ago`;
  const d = new Date(timestampMs);
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

export function formatEndReason(reason?: string): string {
  switch (reason) {
    case "revoked_by_client":
      return "Revoked by app";
    case "refresh_reused":
      return "Ended (token reused)";
    case "idle":
      return "Expired (inactive)";
    case "redemption_failed":
      return "Failed to connect";
    case "expired_unredeemed":
      return "Expired before connecting";
    case "too_many_connections":
      return "Connection limit reached";
    default:
      return "Ended";
  }
}

export function sortConnections(conns: readonly MCPConnection[]): MCPConnection[] {
  return [...conns].sort((a, b) => {
    const aEnded = a.ended_ms != null;
    const bEnded = b.ended_ms != null;
    if (aEnded !== bEnded) return aEnded ? 1 : -1;
    const aTime = aEnded ? (a.ended_ms ?? a.last_used_ms) : a.last_used_ms;
    const bTime = bEnded ? (b.ended_ms ?? b.last_used_ms) : b.last_used_ms;
    return bTime - aTime;
  });
}

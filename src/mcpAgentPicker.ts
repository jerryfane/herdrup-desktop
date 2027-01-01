import {
  MCP_SEARCH_THRESHOLD,
  agentSelectionKey,
  filterPickerMachines,
  type McpPickerMachine,
} from "./mcpConnectModel";

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  cls = "",
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

export interface McpAgentPickerOptions {
  machines: readonly McpPickerMachine[];
  initialSelected?: ReadonlySet<string>;
  emptyMessage?: string;
  onChange?: () => void;
}

/** Shared agent picker used by both the MCP approval dialog and Settings -> AI apps -> Agents.
 *  Shows a search field when there are more than 8 agents, preserves ticks across filtering,
 *  displays the ticked count, and scrolls inside `.mcp-connect-machines`. */
export class McpAgentPicker {
  readonly root = el("div", "mcp-connect-field mcp-picker");
  private readonly countEl = el("span", "mcp-picker-count", "");
  private readonly searchInput: HTMLInputElement | null;
  private readonly listEl = el("div", "mcp-connect-machines");
  private machines: McpPickerMachine[];
  private readonly selected: Set<string>;
  private readonly emptyMessage: string;
  private readonly onChange?: () => void;
  private query = "";
  private disabled = false;

  constructor(options: McpAgentPickerOptions) {
    this.machines = [...options.machines];
    this.selected = new Set(options.initialSelected ?? []);
    this.emptyMessage =
      options.emptyMessage ??
      "No reachable machines support AI app connections yet. Update herdr on your machines.";
    this.onChange = options.onChange;

    const header = el("div", "mcp-picker-header");
    header.append(el("span", "mcp-connect-field-label", "Agents"), this.countEl);
    this.root.append(header);

    const totalAgents = this.totalAgentCount();
    if (totalAgents > MCP_SEARCH_THRESHOLD) {
      const input = el("input", "mcp-connect-text-input mcp-picker-search");
      input.type = "search";
      input.placeholder = "Search agents or machines";
      input.setAttribute("aria-label", "Search agents or machines");
      input.oninput = () => {
        this.query = input.value;
        this.renderList();
      };
      this.searchInput = input;
      this.root.append(input);
    } else {
      this.searchInput = null;
    }

    this.root.append(this.listEl);
    this.render();
  }

  private totalAgentCount(): number {
    return this.machines.reduce((sum, m) => sum + m.agents.length, 0);
  }

  private countSelectedFor(m: McpPickerMachine): number {
    let n = 0;
    for (const a of m.agents) {
      if (this.selected.has(agentSelectionKey(m.key, a.terminalId))) n++;
    }
    return n;
  }

  selectedCount(): number {
    let n = 0;
    for (const m of this.machines) {
      if (m.offline || m.revoked || m.unavailable) continue;
      n += this.countSelectedFor(m);
    }
    return n;
  }

  selectedFor(machineKey: string): string[] {
    const m = this.machines.find(item => item.key === machineKey);
    if (!m || m.offline || m.revoked || m.unavailable) return [];
    const out: string[] = [];
    for (const a of m.agents) {
      if (this.selected.has(agentSelectionKey(m.key, a.terminalId))) {
        out.push(a.terminalId);
      }
    }
    return out;
  }

  selectedSet(): ReadonlySet<string> {
    return this.selected;
  }

  setDisabled(disabled: boolean): void {
    this.disabled = disabled;
    if (this.searchInput) this.searchInput.disabled = disabled;
    for (const cb of this.listEl.querySelectorAll("input")) {
      (cb as HTMLInputElement).disabled = disabled;
    }
  }

  /** Marks a machine revoked in place (e.g. if mcp.grant.update reports guest_revoked). */
  markMachineRevoked(machineKey: string, note: string): void {
    const idx = this.machines.findIndex(m => m.key === machineKey);
    if (idx < 0) return;
    const prev = this.machines[idx]!;
    for (const a of prev.agents) {
      this.selected.delete(agentSelectionKey(prev.key, a.terminalId));
    }
    this.machines[idx] = {
      ...prev,
      agents: [],
      revoked: true,
      statusNote: note,
    };
    this.render();
  }

  private syncCount(): void {
    const n = this.selectedCount();
    this.countEl.textContent = `${n} selected`;
  }

  private render(): void {
    this.syncCount();
    this.renderList();
  }

  private renderList(): void {
    this.listEl.replaceChildren();

    if (this.machines.length === 0) {
      const card = el("div", "mcp-connect-machine");
      card.append(el("div", "mcp-connect-empty", this.emptyMessage));
      this.listEl.append(card);
      return;
    }

    const filtered = filterPickerMachines(this.machines, this.query);
    if (filtered.length === 0) {
      const card = el("div", "mcp-connect-machine");
      card.append(el("div", "mcp-connect-empty", "No matching agents."));
      this.listEl.append(card);
      return;
    }

    for (const m of filtered) {
      const fullMachine = this.machines.find(item => item.key === m.key) ?? m;
      const card = el("div", "mcp-connect-machine");
      const head = el("div", "mcp-connect-machine-head");
      const rightLabel = el("span", "mcp-connect-machine-count", "");

      const updateMachineCount = () => {
        if (m.offline) {
          const c = m.unchangeableCount;
          const status = m.statusLabel || "Offline";
          rightLabel.textContent =
            c != null
              ? `${status} · ${c} ${c === 1 ? "agent" : "agents"} unchanged`
              : `${status} · unchanged`;
        } else if (m.revoked) {
          rightLabel.textContent = "Revoked";
        } else if (m.unavailable) {
          rightLabel.textContent = m.statusLabel || "Unavailable";
        } else {
          const sel = this.countSelectedFor(fullMachine);
          const tot = fullMachine.agents.length;
          rightLabel.textContent = tot > 0 ? `${sel} of ${tot} selected` : "";
        }
      };
      updateMachineCount();

      head.append(el("span", "", m.machineLabel), rightLabel);
      card.append(head);

      if (m.offline) {
        card.append(
          el(
            "div",
            "mcp-connect-empty",
            m.statusNote || "Offline. Current agents unchanged.",
          ),
        );
      } else if (m.revoked) {
        card.append(
          el(
            "div",
            "mcp-connect-empty",
            m.statusNote || "This connection was revoked on this machine.",
          ),
        );
      } else if (m.unavailable) {
        card.append(
          el(
            "div",
            "mcp-connect-empty",
            m.statusNote || "Unavailable.",
          ),
        );
      } else if (m.agents.length === 0 && !m.asleep) {
        card.append(el("div", "mcp-connect-empty", "No active agents on this machine."));
      } else {
        for (const a of m.agents) {
          const row = el("label", "mcp-connect-agent");
          const cb = el("input");
          cb.type = "checkbox";
          const key = agentSelectionKey(m.key, a.terminalId);
          cb.checked = this.selected.has(key);
          cb.disabled = this.disabled;
          cb.onchange = () => {
            if (cb.checked) this.selected.add(key);
            else this.selected.delete(key);
            this.syncCount();
            updateMachineCount();
            this.onChange?.();
          };
          const meta = el("span", "mcp-connect-agent-meta");
          meta.append(el("span", "mcp-connect-agent-name", a.name));
          if (a.gone) {
            meta.append(
              el("span", "mcp-connect-agent-sub", "No longer running · untick to remove"),
            );
          } else if (a.asleep) {
            meta.append(el("span", "mcp-connect-agent-sub", "Asleep"));
          } else {
            const sub = [a.agent, a.title && a.title !== a.name ? a.title : ""]
              .filter(Boolean)
              .join(" · ");
            if (sub) meta.append(el("span", "mcp-connect-agent-sub", sub));
          }
          row.append(cb, meta);
          card.append(row);
        }
        if (m.asleep) {
          card.append(
            el("div", "mcp-connect-empty", `${m.asleep} asleep. Wake ${m.asleep === 1 ? "it" : "them"} to share.`),
          );
        }
      }

      this.listEl.append(card);
    }
  }
}

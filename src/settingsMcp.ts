import { Desk, events } from "./mygo";
import type {
  MCPConfig,
  MCPConnectSelection,
  MCPConnection,
  MCPConnectionEditView,
  MCPConnectionMachine,
  MCPGrantAgentUpdate,
  MCPGrantSummary,
  MCPGrantUpdateResult,
} from "./mygo";
import { errorText } from "./errors";
import { mcpAppNames } from "./guestMessage";
import { isAndroidApp } from "./platform";
import { showMcpEditAgentsDialog } from "./mcpConnect";
import {
  MCP_REMOTE_URL,
  effectiveConnectionMachines,
  formatConnectionMachines,
  formatEndReason,
  formatRelativeTime,
  sortConnections,
} from "./mcpConnectModel";

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  cls = "",
  text = "",
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text) node.textContent = text;
  return node;
}

function group(heading: string, rows: HTMLElement[]): HTMLElement {
  const section = el("section", "settings-section");
  if (heading) section.append(el("h2", "settings-section-label", heading));
  const box = el("div", "settings-group");
  box.append(...rows);
  section.append(box);
  return section;
}

export interface McpSettingsApi {
  mcpConfig(): Promise<MCPConfig>;
  accountState(): Promise<{ signedIn: boolean; displayHint?: string }>;
  mcpConnectionsOffered(): Promise<boolean>;
  mcpConnectionsList(): Promise<MCPConnection[]>;
  mcpConnectionGrantCounts?(): Promise<Record<string, MCPGrantSummary>>;
  mcpConnectionEditState?(machines: MCPConnectionMachine[]): Promise<MCPConnectionEditView>;
  mcpConnectionUpdateAgents?(updates: MCPGrantAgentUpdate[]): Promise<MCPGrantUpdateResult[]>;
  mcpConnectionAddMachines?(cid: string, devicePub: string, selections: MCPConnectSelection[]): Promise<void>;
  mcpConnectionRemoveMachine?(cid: string, machine: MCPConnectionMachine): Promise<void>;
  mcpConnectionRename(cid: string, label: string): Promise<void>;
  mcpConnectionRevoke(cid: string, machines: MCPConnectionMachine[]): Promise<void>;
  copyText(text: string): Promise<void>;
  onAccountChanged?(cb: (signedIn: boolean) => void): () => void;
}

const defaultApi: McpSettingsApi = {
  mcpConfig: () => Desk.mcpConfig(),
  accountState: () => Desk.accountState(),
  mcpConnectionsOffered: () => Desk.mcpConnectionsOffered(),
  mcpConnectionsList: () => Desk.mcpConnectionsList(),
  mcpConnectionGrantCounts: () => Desk.mcpConnectionGrantCounts(),
  mcpConnectionEditState: machines => Desk.mcpConnectionEditState(machines),
  mcpConnectionUpdateAgents: updates => Desk.mcpConnectionUpdateAgents(updates),
  mcpConnectionAddMachines: (cid, devicePub, selections) => Desk.mcpConnectionAddMachines(cid, devicePub, selections),
  mcpConnectionRemoveMachine: (cid, machine) => Desk.mcpConnectionRemoveMachine(cid, machine),
  mcpConnectionRename: (cid, label) => Desk.mcpConnectionRename(cid, label),
  mcpConnectionRevoke: (cid, machines) => Desk.mcpConnectionRevoke(cid, machines),
  copyText: text => Desk.gramCopyText(text),
  onAccountChanged: cb => events.accountChanged.on(s => cb(s.signedIn === true)),
};

/** Settings -> MCP: remote "Connect an AI app" (gated on mcp_connections) above
 *  the local bundled herdrup-mcp snippet. */
export class McpSettings {
  readonly root = el("div", "settings-mcp");
  private readonly remoteContainer = el("div", "settings-mcp-remote");
  private readonly remoteGroup: HTMLElement;
  private readonly connsSection: HTMLElement;
  private readonly signedOutGroup: HTMLElement;
  private readonly offlineGroup: HTMLElement;
  private readonly unavailableGroup: HTMLElement;
  private readonly connectionsBox = el("div", "settings-mcp-connections");
  private readonly copyRemoteBtn: HTMLButtonElement;
  private readonly code = el("pre", "settings-mcp-code", "");
  private readonly binaryNote = el("p", "settings-voice-footer", "");
  private readonly copyConfigBtn: HTMLButtonElement;
  private readonly copyPathBtn: HTMLButtonElement;
  private readonly localOffered: boolean;
  private current: MCPConfig | null = null;
  private connections: MCPConnection[] = [];
  private liveCounts: Record<string, MCPGrantSummary> = {};
  private readonly metaByCid = new Map<string, HTMLElement>();
  private editingCid: string | null = null;
  private readonly busyCids = new Set<string>();
  private refreshSeq = 0;
  private listEpoch = 0;
  private accountHint: string | undefined = undefined;
  private readonly report: (error: unknown) => void;
  private readonly api: McpSettingsApi;
  private readonly openAccount: () => void;

  constructor(
    report: (error: unknown) => void,
    api: McpSettingsApi = defaultApi,
    openAccount: () => void = () => {},
    localOffered = !isAndroidApp(),
  ) {
    this.report = report;
    this.api = api;
    this.openAccount = openAccount;
    this.localOffered = localOffered;

    // Remote AI app section (above local snippet; hidden until feature check succeeds).
    const urlRow = el("div", "settings-mcp-url-row");
    const urlText = el("code", "settings-mcp-url", MCP_REMOTE_URL);
    this.copyRemoteBtn = el("button", "settings-mcp-inline-btn", "Copy");
    this.copyRemoteBtn.type = "button";
    this.copyRemoteBtn.onclick = () => {
      void this.api.copyText(MCP_REMOTE_URL).then(() => {
        this.copyRemoteBtn.textContent = "Copied";
        window.setTimeout(() => {
          this.copyRemoteBtn.textContent = "Copy";
        }, 2000);
      }).catch(this.report);
    };
    urlRow.append(urlText, this.copyRemoteBtn);

    const howTo = el(
      "p",
      "settings-mcp-howto",
      "Add as a custom connector in Claude or ChatGPT, then approve in HerdrUp when asked.",
    );

    this.remoteGroup = group("CONNECT AN AI APP", [urlRow, howTo]);
    this.connsSection = el("section", "settings-section");
    this.connsSection.append(
      el("h2", "settings-section-label", "CONNECTED AI APPS"),
      this.connectionsBox,
      el("p", "settings-mcp-howto", "Apps of people you share with are also under Shared."),
    );

    const signedOutRow = el("div", "settings-mcp-url-row");
    const signedOutHint = el(
      "span",
      "settings-mcp-conn-client",
      "Sign in to your HerdrUp account to connect Claude, Grok or ChatGPT.",
    );
    const signInBtn = el("button", "settings-mcp-inline-btn", "Sign in");
    signInBtn.type = "button";
    signInBtn.onclick = () => {
      this.openAccount();
    };
    signedOutRow.append(signedOutHint, signInBtn);
    this.signedOutGroup = group("CONNECT AN AI APP", [signedOutRow]);

    const offlineRow = el("div", "settings-mcp-url-row");
    const offlineHint = el("span", "settings-mcp-conn-client", "Couldn't reach HerdrUp.");
    const retryBtn = el("button", "settings-mcp-inline-btn", "Retry");
    retryBtn.type = "button";
    retryBtn.onclick = () => {
      void this.refreshRemote();
    };
    offlineRow.append(offlineHint, retryBtn);
    this.offlineGroup = group("CONNECT AN AI APP", [offlineRow]);

    const unavailableRow = el("div", "settings-mcp-url-row");
    unavailableRow.append(
      el("span", "settings-mcp-conn-client", "AI app connections are not available right now."),
    );
    this.unavailableGroup = group("CONNECT AN AI APP", [unavailableRow]);

    this.remoteContainer.hidden = true;

    // Existing local bundled herdrup-mcp snippet.
    const intro = el(
      "p",
      "settings-latency-hint",
      "For local MCP clients. Reaches all machines and shares.",
    );

    const codeWrap = el("div", "settings-mcp-snippet");
    codeWrap.append(this.code);

    this.copyConfigBtn = el("button", "settings-plain-row action", "Copy MCP config");
    this.copyConfigBtn.type = "button";
    this.copyConfigBtn.onclick = () => {
      if (!this.current) return;
      void this.api.copyText(this.current.configJson).then(() => {
        this.copyConfigBtn.textContent = "Copied";
        window.setTimeout(() => {
          this.copyConfigBtn.textContent = "Copy MCP config";
        }, 2000);
      }).catch(this.report);
    };

    this.copyPathBtn = el("button", "settings-plain-row action", "Copy binary path");
    this.copyPathBtn.type = "button";
    this.copyPathBtn.onclick = () => {
      if (!this.current) return;
      void this.api.copyText(this.current.binaryPath).then(() => {
        this.copyPathBtn.textContent = "Copied";
        window.setTimeout(() => {
          this.copyPathBtn.textContent = "Copy binary path";
        }, 2000);
      }).catch(this.report);
    };

    this.binaryNote.hidden = true;
    if (this.localOffered) {
      this.root.append(
        this.remoteContainer,
        intro,
        group("MCP CONFIGURATION", [codeWrap, this.copyConfigBtn, this.copyPathBtn]),
        this.binaryNote,
      );
    } else {
      this.root.append(this.remoteContainer);
    }

    this.api.onAccountChanged?.(() => {
      void this.refreshRemote();
    });
  }

  private formatConnectionMeta(conn: MCPConnection, now: number): string {
    const ended = conn.ended_ms != null;
    return [
      formatConnectionMachines(effectiveConnectionMachines(conn.machines, this.liveCounts)),
      ended
        ? `Ended ${formatRelativeTime(conn.ended_ms ?? conn.last_used_ms, now)}`
        : `Last used ${formatRelativeTime(conn.last_used_ms || conn.created_ms, now)}`,
    ].join(" · ");
  }

  private updateConnectionMeta(): void {
    const now = Date.now();
    for (const conn of this.connections) {
      const metaEl = this.metaByCid.get(conn.cid);
      if (metaEl) metaEl.textContent = this.formatConnectionMeta(conn, now);
    }
  }

  private renderConnections(problem = ""): void {
    this.metaByCid.clear();
    const box = el("div", "settings-group");
    if (problem) {
      box.append(el("div", "settings-mcp-conn-empty", problem));
      this.connectionsBox.replaceChildren(box);
      return;
    }
    const sorted = sortConnections(this.connections);
    if (sorted.length === 0) {
      box.append(el("div", "settings-mcp-conn-empty", "No AI apps connected yet."));
      this.connectionsBox.replaceChildren(box);
      return;
    }

    const now = Date.now();
    for (const conn of sorted) {
      const ended = conn.ended_ms != null;
      const busy = this.busyCids.has(conn.cid);
      const row = el("div", "settings-mcp-conn-row");

      const main = el("div", "settings-mcp-conn-main");
      const top = el("div", "settings-mcp-conn-top");

      if (this.editingCid === conn.cid) {
        const input = el("input", "settings-mcp-rename-input");
        input.type = "text";
        input.value = conn.label;
        input.maxLength = 64;
        input.disabled = busy;

        const saveBtn = el("button", "settings-mcp-inline-btn", busy ? "Saving…" : "Save");
        saveBtn.type = "button";
        saveBtn.disabled = busy;
        const cancelBtn = el("button", "settings-mcp-inline-btn", "Cancel");
        cancelBtn.type = "button";
        cancelBtn.disabled = busy;

        const commit = async () => {
          const next = input.value.trim();
          if (!next) return;
          await this.change(conn, () => this.api.mcpConnectionRename(conn.cid, next));
        };
        saveBtn.onclick = () => {
          void commit();
        };
        cancelBtn.onclick = () => {
          this.editingCid = null;
          this.renderConnections();
        };
        input.onkeydown = e => {
          if (e.key === "Enter") {
            e.preventDefault();
            void commit();
          } else if (e.key === "Escape") {
            e.preventDefault();
            this.editingCid = null;
            this.renderConnections();
          }
        };

        const editRow = el("div", "settings-mcp-rename-row");
        editRow.append(input, saveBtn, cancelBtn);
        main.append(editRow);
      } else {
        const title = el("span", "settings-mcp-conn-label", conn.label);
        top.append(title);
        if (conn.client_name && conn.client_name !== conn.label) {
          top.append(el("span", "settings-mcp-conn-client", conn.client_name));
        }

        const pill = el("span", "settings-mcp-pill");
        const dot = el(
          "span",
          `settings-mcp-pill-dot ${ended ? "ended" : "active"}`,
        );
        dot.setAttribute("aria-hidden", "true");
        pill.append(
          dot,
          document.createTextNode(ended ? formatEndReason(conn.end_reason) : "Active"),
        );
        top.append(pill);
        main.append(top);
      }

      const metaEl = el("div", "settings-mcp-conn-meta", this.formatConnectionMeta(conn, now));
      this.metaByCid.set(conn.cid, metaEl);
      main.append(metaEl);

      const actions = el("div", "settings-mcp-conn-actions");
      if (this.editingCid !== conn.cid) {
        if (!ended) {
          if (this.api.mcpConnectionEditState && this.api.mcpConnectionUpdateAgents) {
            const agentsBtn = el("button", "settings-mcp-inline-btn", "Agents");
            agentsBtn.type = "button";
            agentsBtn.disabled = busy;
            agentsBtn.onclick = () => {
              void this.openEditAgents(conn);
            };
            actions.append(agentsBtn);
          }

          const renameBtn = el("button", "settings-mcp-inline-btn", "Rename");
          renameBtn.type = "button";
          renameBtn.disabled = busy;
          renameBtn.onclick = () => {
            this.editingCid = conn.cid;
            this.renderConnections();
          };
          actions.append(renameBtn);
        }

        const revokeBtn = el(
          "button",
          "settings-mcp-inline-btn danger",
          busy ? "Revoking…" : ended ? "Remove" : "Revoke",
        );
        revokeBtn.type = "button";
        revokeBtn.disabled = busy;
        revokeBtn.onclick = () => {
          void this.revokeConnection(conn);
        };
        actions.append(revokeBtn);
      }

      row.append(main, actions);
      box.append(row);
    }
    this.connectionsBox.replaceChildren(box);
  }

  private clearConnections(endScope: boolean): void {
    if (endScope) {
      this.listEpoch++;
      this.busyCids.clear();
      this.accountHint = undefined;
    }
    this.connections = [];
    this.liveCounts = {};
    this.metaByCid.clear();
    this.editingCid = null;
    this.connectionsBox.replaceChildren();
  }

  private openEditAgents(conn: MCPConnection): Promise<HTMLDialogElement> {
    return showMcpEditAgentsDialog(
      conn,
      {
        editState: machines => this.api.mcpConnectionEditState!(machines),
        updateAgents: updates => this.api.mcpConnectionUpdateAgents!(updates),
        addMachines: (cid, devicePub, selections) => this.api.mcpConnectionAddMachines!(cid, devicePub, selections),
        removeMachine: (cid, machine) => this.api.mcpConnectionRemoveMachine!(cid, machine),
        revoke: (cid, machines) => this.api.mcpConnectionRevoke(cid, machines),
      },
      {
        onUpdated: results => {
          for (const r of results) {
            this.liveCounts[r.grantId] = {
              grantId: r.grantId,
              agentCount: r.revoked ? 0 : r.agentCount,
              revoked: r.revoked,
            };
          }
          this.updateConnectionMeta();
        },
        onMachinesChanged: () => {
          void this.refreshRemote();
        },
        onRevoked: () => {
          void this.refreshRemote();
        },
      },
    );
  }

  private revokeConnection(conn: MCPConnection): Promise<void> {
    return this.change(conn, () => this.api.mcpConnectionRevoke(conn.cid, conn.machines));
  }

  /** One rename or revoke: its row is busy until the call answers, however often the page
   *  refreshes or briefly goes offline meanwhile. Only sign-out, account change, or the feature
   *  turning off (`clearConnections(true)`) drops the outcome. */
  private async change(conn: MCPConnection, call: () => Promise<unknown>): Promise<void> {
    const list = this.listEpoch;
    this.busyCids.add(conn.cid);
    this.renderConnections();
    let failure: { error: unknown } | null = null;
    try { await call(); } catch (error) { failure = { error }; }
    if (list !== this.listEpoch) return;
    this.busyCids.delete(conn.cid);
    if (failure) {
      this.report(failure.error);
      this.renderConnections();
      return;
    }
    if (this.editingCid === conn.cid) this.editingCid = null;
    // A new refresh, so a list read before the change cannot land after it.
    await this.refreshRemote();
  }

  private async refreshConnections(seq: number): Promise<void> {
    try {
      const list = await this.api.mcpConnectionsList();
      if (seq !== this.refreshSeq) return;
      // A share link nobody opened never was an AI app.
      this.connections = list.filter(conn => conn.end_reason !== "expired_unredeemed" || conn.client_name);
      this.renderConnections();
      mcpAppNames.markRefreshNeeded();
      if (list.length > 0 && this.api.mcpConnectionGrantCounts) {
        void this.api.mcpConnectionGrantCounts().then(counts => {
          if (seq !== this.refreshSeq) return;
          this.liveCounts = counts;
          this.updateConnectionMeta();
        }).catch(() => {});
      }
    } catch (error) {
      if (seq !== this.refreshSeq) return;
      this.renderConnections(`Couldn't load connections: ${errorText(error)}`);
    }
  }

  async refreshRemote(): Promise<void> {
    const seq = ++this.refreshSeq;
    const [acctResult, offeredResult] = await Promise.allSettled([
      this.api.accountState(),
      this.api.mcpConnectionsOffered(),
    ]);
    if (seq !== this.refreshSeq) return;

    if (offeredResult.status === "rejected") {
      this.clearConnections(false);
      this.remoteContainer.replaceChildren(this.offlineGroup);
      this.remoteContainer.hidden = false;
      return;
    }

    if (offeredResult.value !== true) {
      this.clearConnections(true);
      if (this.localOffered) {
        this.remoteContainer.replaceChildren();
        this.remoteContainer.hidden = true;
      } else {
        this.remoteContainer.replaceChildren(this.unavailableGroup);
        this.remoteContainer.hidden = false;
      }
      return;
    }

    if (acctResult.status === "rejected") {
      this.clearConnections(false);
      this.remoteContainer.replaceChildren(this.offlineGroup);
      this.remoteContainer.hidden = false;
      return;
    }

    if (acctResult.value.signedIn !== true) {
      this.clearConnections(true);
      this.remoteContainer.replaceChildren(this.signedOutGroup);
      this.remoteContainer.hidden = false;
      return;
    }

    const nextHint = acctResult.value.displayHint;
    if (this.accountHint !== undefined && nextHint !== undefined && this.accountHint !== nextHint) {
      this.listEpoch++;
      this.busyCids.clear();
    }
    if (nextHint !== undefined) this.accountHint = nextHint;

    this.remoteContainer.replaceChildren(this.remoteGroup, this.connsSection);
    this.remoteContainer.hidden = false;
    await this.refreshConnections(seq);
  }

  async refresh(): Promise<void> {
    if (!this.localOffered) {
      await this.refreshRemote();
      return;
    }
    const localPromise = this.api.mcpConfig().then(cfg => {
      const unavailable = !!cfg.unavailable;
      this.current = unavailable ? null : cfg;
      this.copyConfigBtn.disabled = unavailable;
      this.copyPathBtn.disabled = unavailable;
      this.code.textContent = cfg.configJson;
      if (unavailable) {
        this.binaryNote.textContent = cfg.unavailable!;
        this.binaryNote.hidden = false;
      } else if (!cfg.binaryPresent) {
        this.binaryNote.textContent = `Binary not found at ${cfg.binaryPath} in this dev build. Build cmd/herdrup-mcp or use a packaged release.`;
        this.binaryNote.hidden = false;
      } else {
        this.binaryNote.hidden = true;
      }
    }).catch(this.report);

    await Promise.all([localPromise, this.refreshRemote()]);
  }
}

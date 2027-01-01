import "./mcpConnect.css";
import { Desk, events } from "./mygo";
import type {
  MCPAgentTarget,
  MCPConnectApproveResult,
  MCPConnectLink,
  MCPConnectMachineAgents,
  MCPConnectRequest,
  MCPConnectSelection,
  MCPConnection,
  MCPConnectionEditView,
  MCPConnectionMachine,
  MCPGrantAgentUpdate,
  MCPGrantUpdateResult,
  MCPMachineGrantEditState,
} from "./mygo";
import { errorText } from "./errors";
import { showToast } from "./notices";
import { dialogPanel, openModal } from "./overlay";
import { webGuest } from "./platform";
import { McpAgentPicker } from "./mcpAgentPicker";
import {
  agentSelectionKey,
  canApproveMcp,
  mergeGrantTargets,
  normalizeHumanCode,
  pickerMachine,
  sameTerminalSet,
  selectionPayload,
  wrongCodeMessage,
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

export interface McpConnectApi {
  accountState(): Promise<{ signedIn: boolean }>;
  getRequest(gateway: string, requestId: string): Promise<MCPConnectRequest>;
  listAgents(): Promise<MCPConnectMachineAgents[]>;
  approve(
    gateway: string,
    requestId: string,
    code: string,
    label: string,
    devicePub: string,
    selections: MCPConnectSelection[],
  ): Promise<MCPConnectApproveResult>;
  deny(gateway: string, requestId: string): Promise<void>;
}

const defaultApi: McpConnectApi = {
  accountState: () => Desk.accountState(),
  getRequest: (g, r) => Desk.mcpConnectGetRequest(g, r),
  listAgents: () => Desk.mcpConnectListAgents(),
  approve: (g, r, c, l, p, s) => Desk.mcpConnectApprove(g, r, c, l, p, s),
  deny: (g, r) => Desk.mcpConnectDeny(g, r),
};

let activeDialog: HTMLDialogElement | null = null;

/** Initializes the herdrup://mcp-connect deep link listener (desktop only). */
export function initMcpConnect(openSignIn: () => void, onApproved?: () => void): void {
  if (webGuest) return;
  async function openPending(): Promise<void> {
    try {
      const link = await Desk.takeMCPConnectLink();
      if (link) void showMcpConnectSheet(link, openSignIn, defaultApi, onApproved);
    } catch (error) {
      showToast({ title: errorText(error), tone: "died", urgent: true });
    }
  }
  events.mcpConnectLinkOpened.on(() => {
    void openPending();
  });
  void openPending();
}

/** Opens the "Connect an AI app" approval sheet for a deep-linked OAuth request. */
export async function showMcpConnectSheet(
  link: MCPConnectLink,
  openSignIn: () => void,
  api: McpConnectApi = defaultApi,
  onApproved?: () => void,
): Promise<HTMLDialogElement> {
  if (activeDialog?.isConnected) {
    activeDialog.close();
  }

  const dialog = el("dialog", "overlay-dialog mcp-connect");
  const panel = dialogPanel(dialog);
  activeDialog = dialog;
  dialog.addEventListener("close", () => {
    if (activeDialog === dialog) activeDialog = null;
    dialog.remove();
  }, { once: true });

  const heading = el("h2", "", "Connect AI app");
  const statusLead = el("p", "mcp-connect-lead", "Loading connection request…");
  panel.append(heading, statusLead);
  openModal(dialog, { kind: "dialog", title: heading, description: statusLead });

  // Require signed-in HerdrUp account before fetching the request.
  let signedIn = false;
  try {
    const acct = await api.accountState();
    signedIn = acct.signedIn === true;
  } catch {
    signedIn = false;
  }
  if (!dialog.isConnected) return dialog;

  if (!signedIn) {
    heading.textContent = "Sign in to connect an AI app";
    statusLead.textContent =
      "Sign in to your HerdrUp account first, then open the connection link again.";
    const buttons = el("div", "buttons");
    const cancelBtn = el("button", "button-secondary", "Cancel");
    cancelBtn.type = "button";
    cancelBtn.onclick = () => dialog.close();
    const signInBtn = el("button", "primary", "Sign in");
    signInBtn.type = "button";
    signInBtn.onclick = () => {
      dialog.close();
      openSignIn();
    };
    buttons.append(cancelBtn, signInBtn);
    panel.append(buttons);
    signInBtn.focus();
    return dialog;
  }

  let req: MCPConnectRequest;
  let machines: MCPConnectMachineAgents[];
  try {
    [req, machines] = await Promise.all([
      api.getRequest(link.gateway, link.requestId),
      api.listAgents(),
    ]);
  } catch (error) {
    if (!dialog.isConnected) return dialog;
    heading.textContent = "Couldn't open connection request";
    statusLead.textContent = errorText(error);
    const buttons = el("div", "buttons");
    const closeBtn = el("button", "primary", "Close");
    closeBtn.type = "button";
    closeBtn.onclick = () => dialog.close();
    buttons.append(closeBtn);
    panel.append(buttons);
    closeBtn.focus();
    return dialog;
  }
  if (!dialog.isConnected) return dialog;

  panel.replaceChildren();
  heading.textContent = `Connect ${req.clientName || "AI app"}?`;

  const hostLine = el("p", "mcp-connect-host", "Redirects to");
  hostLine.append(el("code", "", req.redirectHost || "unknown host"));

  const form = el("div", "mcp-connect-form");

  // Code field
  const codeField = el("label", "mcp-connect-field");
  codeField.append(el("span", "mcp-connect-field-label", "Code from the AI app's page"));
  const codeInput = el("input", "mcp-connect-code-input");
  codeInput.type = "text";
  codeInput.autocomplete = "one-time-code";
  codeInput.spellcheck = false;
  codeInput.placeholder = "ABCD-2345";
  codeInput.maxLength = 16;
  codeField.append(codeInput);

  // Label field (default client_name)
  const labelField = el("label", "mcp-connect-field");
  labelField.append(el("span", "mcp-connect-field-label", "Connection name"));
  const labelInput = el("input", "mcp-connect-text-input");
  labelInput.type = "text";
  labelInput.value = req.clientName || "AI app";
  labelInput.maxLength = 64;
  labelField.append(labelInput);

  // Agent checklist grouped by machine (shared picker, all unticked by default)
  const picker = new McpAgentPicker({
    machines: machines.map(pickerMachine),
    onChange: () => syncButtons(),
  });

  const scopeNote = el(
    "p",
    "mcp-connect-note",
    "Selected agents can be read and sent messages.",
  );

  const problemLine = el("p", "mcp-connect-problem", "");
  problemLine.hidden = true;

  form.append(codeField, labelField, picker.root, scopeNote, problemLine);

  const buttons = el("div", "buttons");
  const denyBtn = el("button", "button-secondary", "Deny");
  denyBtn.type = "button";
  const approveBtn = el("button", "primary", "Approve");
  approveBtn.type = "button";
  buttons.append(denyBtn, approveBtn);

  panel.append(heading, hostLine, form, buttons);

  let busy = false;
  let ended = false;

  function setProblem(msg: string): void {
    problemLine.textContent = msg;
    problemLine.hidden = !msg;
  }

  function syncButtons(): void {
    approveBtn.disabled = !canApproveMcp({
      code: codeInput.value,
      label: labelInput.value,
      selectedCount: picker.selectedCount(),
      busy,
      ended,
    });
    denyBtn.disabled = busy;
    codeInput.disabled = busy || ended;
    labelInput.disabled = busy || ended;
    picker.setDisabled(busy || ended);
  }

  codeInput.oninput = () => {
    setProblem("");
    syncButtons();
  };
  labelInput.oninput = () => {
    setProblem("");
    syncButtons();
  };

  denyBtn.onclick = async () => {
    if (ended) {
      dialog.close();
      return;
    }
    busy = true;
    setProblem("");
    syncButtons();
    try {
      await api.deny(req.gateway, req.requestId);
      dialog.close();
    } catch (error) {
      busy = false;
      setProblem(errorText(error));
      syncButtons();
    }
  };

  approveBtn.onclick = async () => {
    const selections = selectionPayload(machines, picker.selectedSet());
    if (selections.length === 0) return;
    busy = true;
    approveBtn.textContent = "Approving…";
    setProblem("");
    syncButtons();
    try {
      const res = await api.approve(
        req.gateway,
        req.requestId,
        normalizeHumanCode(codeInput.value),
        labelInput.value.trim(),
        req.devicePub,
        selections,
      );
      if (res.approved) {
        showToast({ title: `Connected ${labelInput.value.trim()}`, tone: "done" });
        onApproved?.();
        dialog.close();
        return;
      }
      busy = false;
      approveBtn.textContent = "Approve";
      if (res.wrongCode) {
        const left = res.attemptsLeft ?? 0;
        if (res.denied || left <= 0) {
          ended = true;
          denyBtn.textContent = "Close";
        }
        const msg = wrongCodeMessage(left);
        setProblem(res.problem ? `${msg} (${res.problem})` : msg);
        syncButtons();
        if (!ended) {
          codeInput.focus();
          codeInput.select();
        }
        return;
      }
      if (res.notPending) {
        ended = true;
        denyBtn.textContent = "Close";
        setProblem(res.problem || "This connection request is no longer pending.");
        syncButtons();
        return;
      }
      setProblem(res.problem || "Couldn't approve this connection.");
      syncButtons();
    } catch (error) {
      busy = false;
      approveBtn.textContent = "Approve";
      setProblem(errorText(error));
      syncButtons();
    }
  };

  syncButtons();
  codeInput.focus();
  return dialog;
}

export interface McpEditAgentsApi {
  editState(machines: MCPConnectionMachine[]): Promise<MCPConnectionEditView>;
  updateAgents(updates: MCPGrantAgentUpdate[]): Promise<MCPGrantUpdateResult[]>;
  addMachines(cid: string, devicePub: string, selections: MCPConnectSelection[]): Promise<void>;
  removeMachine(cid: string, machine: MCPConnectionMachine): Promise<void>;
  revoke?(cid: string, machines: MCPConnectionMachine[]): Promise<void>;
}

const defaultEditApi: McpEditAgentsApi = {
  editState: machines => Desk.mcpConnectionEditState(machines),
  updateAgents: updates => Desk.mcpConnectionUpdateAgents(updates),
  addMachines: (cid, devicePub, selections) => Desk.mcpConnectionAddMachines(cid, devicePub, selections),
  removeMachine: (cid, machine) => Desk.mcpConnectionRemoveMachine(cid, machine),
  revoke: (cid, machines) => Desk.mcpConnectionRevoke(cid, machines),
};

export interface McpEditAgentsCallbacks {
  onUpdated?: (results: MCPGrantUpdateResult[]) => void;
  onMachinesChanged?: () => void;
  onRevoked?: () => void;
}

function editMachineKey(s: MCPMachineGrantEditState): string {
  return `${s.hostId}:${s.grantId}`;
}

/** Opens the Edit Agents dialog for an existing AI app connection, reusing McpAgentPicker:
 *  its own machines first, then the others, which ticking an agent adds. */
export async function showMcpEditAgentsDialog(
  conn: MCPConnection,
  api: McpEditAgentsApi = defaultEditApi,
  callbacks: McpEditAgentsCallbacks = {},
): Promise<HTMLDialogElement> {
  if (activeDialog?.isConnected) {
    activeDialog.close();
  }

  const dialog = el("dialog", "overlay-dialog mcp-connect");
  const panel = dialogPanel(dialog);
  activeDialog = dialog;
  dialog.addEventListener("close", () => {
    if (activeDialog === dialog) activeDialog = null;
    dialog.remove();
  }, { once: true });

  let busy = false;
  dialog.addEventListener("cancel", event => {
    if (busy) event.preventDefault();
  });

  const heading = el("h2", "", `Agents · ${conn.label}`);
  const statusLead = el("p", "mcp-connect-lead", "Loading agents from machines…");
  panel.append(heading, statusLead);
  openModal(dialog, {
    kind: "dialog",
    title: heading,
    description: statusLead,
    dismissible: () => !busy,
  });

  let view: MCPConnectionEditView;
  try {
    view = await api.editState(conn.machines);
  } catch (error) {
    if (!dialog.isConnected) return dialog;
    heading.textContent = `Couldn't load agents · ${conn.label}`;
    statusLead.textContent = errorText(error);
    const buttons = el("div", "buttons");
    const closeBtn = el("button", "primary", "Close");
    closeBtn.type = "button";
    closeBtn.onclick = () => dialog.close();
    buttons.append(closeBtn);
    panel.append(buttons);
    closeBtn.focus();
    return dialog;
  }
  if (!dialog.isConnected) return dialog;
  const states = view.machines;
  const devicePub = conn.device_pub || view.devicePub || "";
  const others = conn.can_edit_machines && devicePub ? view.others : [];

  panel.replaceChildren();
  heading.textContent = `Agents · ${conn.label}`;

  // If every machine's grant was revoked meanwhile, show revoked state clearly.
  const allRevoked = states.length > 0 && states.every(s => s.revoked);
  if (allRevoked) {
    statusLead.textContent = `${conn.label} was revoked on your machines.`;
    const buttons = el("div", "buttons");
    const closeBtn = el("button", "button-secondary", "Close");
    closeBtn.type = "button";
    closeBtn.onclick = () => dialog.close();
    buttons.append(closeBtn);
    if (api.revoke) {
      const removeBtn = el("button", "primary", "Remove");
      removeBtn.type = "button";
      removeBtn.onclick = async () => {
        if (busy) return;
        busy = true;
        removeBtn.disabled = true;
        closeBtn.disabled = true;
        removeBtn.textContent = "Removing…";
        try {
          await api.revoke!(conn.cid, conn.machines);
          busy = false;
          callbacks.onRevoked?.();
          if (dialog.isConnected) dialog.close();
        } catch (error) {
          busy = false;
          if (!dialog.isConnected) {
            showToast({ title: `Couldn't remove ${conn.label}: ${errorText(error)}`, tone: "died", urgent: true });
            return;
          }
          removeBtn.disabled = false;
          closeBtn.disabled = false;
          removeBtn.textContent = "Remove";
          statusLead.textContent = errorText(error);
        }
      };
      buttons.append(removeBtn);
    }
    panel.append(heading, statusLead, buttons);
    return dialog;
  }

  const initialSelected = new Set<string>();
  const baseline = new Map<string, string[]>();
  const baselineTargets = new Map<string, MCPAgentTarget[]>();
  const editableByKey = new Map<string, MCPMachineGrantEditState>();
  const pickerMachines: McpPickerMachine[] = [];

  for (const s of states) {
    if (s.inOthers && others.length > 0) continue;
    const key = editMachineKey(s);
    const editable = !s.offline && !s.revoked && !!s.machineId;
    if (editable) {
      editableByKey.set(key, s);
      const targets: MCPAgentTarget[] = s.grantedTargets
        ? s.grantedTargets.map(t => (t.agentSession ? { terminalId: t.terminalId, agentSession: t.agentSession } : { terminalId: t.terminalId }))
        : s.grantedTerminalIds.map(terminalId => ({ terminalId }));
      baselineTargets.set(key, targets);
      baseline.set(key, [...s.grantedTerminalIds]);
      for (const tid of s.grantedTerminalIds) {
        initialSelected.add(agentSelectionKey(key, tid));
      }
    }
    pickerMachines.push({
      key,
      machineLabel: s.machineLabel,
      agents: s.agents,
      asleep: s.asleep,
      offline: s.offline,
      revoked: s.revoked,
      statusLabel: s.unavailable === "update_herdr" ? "Update herdr" : undefined,
      statusNote: !s.offline
        ? s.error
        : s.unavailable === "update_herdr"
          ? `${s.machineLabel}: update herdr on it to change its agents`
          : "Offline. Current agents unchanged.",
      unchangeableCount: s.offline ? s.gatewayAgentCount : undefined,
    });
  }
  pickerMachines.push(...others.map(pickerMachine));

  const hasOffline = states.some(s => s.offline);
  const form = el("div", "mcp-connect-form");
  const picker = new McpAgentPicker({
    machines: pickerMachines,
    initialSelected,
    emptyMessage: "This connection has no machines.",
    onChange: () => syncButtons(),
  });

  const emptySelectionNote = el(
    "p",
    "mcp-connect-note",
    "Saving removes access to all agents.",
  );
  emptySelectionNote.hidden = true;

  const problemLine = el("p", "mcp-connect-problem", "");
  problemLine.hidden = true;

  form.append(picker.root);
  if (conn.can_edit_machines && !devicePub && view.others.length > 0) {
    form.append(
      el("p", "mcp-connect-note", "To add a machine, use the AI app once or bring one of these machines online."),
    );
  }
  form.append(emptySelectionNote, problemLine);

  const buttons = el("div", "buttons");
  const cancelBtn = el("button", "button-secondary", "Cancel");
  cancelBtn.type = "button";
  const revokeBtn = el("button", "button-secondary", "Revoke");
  revokeBtn.type = "button";
  revokeBtn.hidden = true;
  const saveBtn = el("button", "primary", "Save");
  saveBtn.type = "button";
  buttons.append(cancelBtn, revokeBtn, saveBtn);

  panel.append(heading, form, buttons);

  function setProblem(msg: string): void {
    problemLine.textContent = msg;
    problemLine.hidden = !msg;
  }

  function syncButtons(): void {
    const editableCount = editableByKey.size;
    const selCount = picker.selectedCount();
    const showEmptyHint = editableCount > 0 && selCount === 0 && !hasOffline;
    emptySelectionNote.hidden = !showEmptyHint;
    revokeBtn.hidden = !(showEmptyHint && api.revoke);

    saveBtn.disabled = busy || (editableCount === 0 && selCount === 0);
    cancelBtn.disabled = busy;
    revokeBtn.disabled = busy;
    picker.setDisabled(busy);
  }

  cancelBtn.onclick = () => {
    if (!busy) dialog.close();
  };

  revokeBtn.onclick = async () => {
    if (!api.revoke || busy) return;
    busy = true;
    revokeBtn.textContent = "Revoking…";
    setProblem("");
    syncButtons();
    try {
      await api.revoke(conn.cid, conn.machines);
      busy = false;
      showToast({ title: `Revoked ${conn.label}`, tone: "done" });
      callbacks.onRevoked?.();
      if (dialog.isConnected) dialog.close();
    } catch (error) {
      busy = false;
      if (!dialog.isConnected) {
        showToast({ title: `Couldn't revoke ${conn.label}: ${errorText(error)}`, tone: "died", urgent: true });
        return;
      }
      revokeBtn.textContent = "Revoke";
      setProblem(errorText(error));
      syncButtons();
    }
  };

  function saveFailed(msg: string): void {
    busy = false;
    if (!dialog.isConnected) {
      showToast({ title: msg, tone: "died", urgent: true });
      return;
    }
    saveBtn.textContent = "Save";
    setProblem(msg);
    syncButtons();
  }

  // Access on the connection's own machines first, then the new ones, and the ones to take off
  // last, when others are there for sure: a failure leaves a selection that Save can finish.
  saveBtn.onclick = async () => {
    if (busy) return;

    const additions = selectionPayload(others, picker.selectedSet());
    const keepsOthers = hasOffline || picker.selectedCount() > 0;
    const removals: MCPConnectionMachine[] = [];
    const updates: Array<{ key: string; req: MCPGrantAgentUpdate & { targets: MCPAgentTarget[] } }> = [];
    for (const [key, s] of editableByKey) {
      const next = picker.selectedFor(key);
      const prev = baseline.get(key) ?? [];
      const machine = conn.machines.find(m => m.grant_id === s.grantId);
      if (conn.can_edit_machines && keepsOthers && machine && next.length === 0 && prev.length > 0) {
        removals.push(machine);
      } else if (!sameTerminalSet(next, prev)) {
        const targets = mergeGrantTargets(baselineTargets.get(key) ?? [], next);
        updates.push({
          key,
          req: {
            machineId: s.machineId!,
            machineLabel: s.machineLabel,
            grantId: s.grantId,
            agents: next,
            targets,
          },
        });
      }
    }

    if (updates.length === 0 && additions.length === 0 && removals.length === 0) {
      dialog.close();
      return;
    }

    busy = true;
    saveBtn.textContent = "Saving…";
    setProblem("");
    syncButtons();

    let results: MCPGrantUpdateResult[] = [];
    try {
      if (updates.length > 0) results = await api.updateAgents(updates.map(u => u.req));
    } catch (error) {
      saveFailed(`Couldn't update agents for ${conn.label}: ${errorText(error)}`);
      return;
    }

    const succeeded: MCPGrantUpdateResult[] = [];
    const failed: MCPGrantUpdateResult[] = [];
    for (let i = 0; i < results.length; i++) {
      const r = results[i]!;
      const upd = updates[i];
      if (r.ok) {
        succeeded.push(r);
        if (upd) {
          baseline.set(upd.key, [...upd.req.agents]);
          baselineTargets.set(upd.key, upd.req.targets.map(t => ({ ...t })));
        }
      } else {
        failed.push(r);
        if (r.revoked && upd) {
          editableByKey.delete(upd.key);
          if (dialog.isConnected) {
            picker.markMachineRevoked(
              upd.key,
              r.error || "This connection was revoked on this machine.",
            );
          }
        }
      }
    }

    if (succeeded.length > 0 || failed.some(f => f.revoked)) {
      callbacks.onUpdated?.(results.filter(r => r.ok || r.revoked));
    }

    const saved = succeeded.length > 0 ? `Saved on ${succeeded.map(s => s.machineLabel).join(", ")}. ` : "";
    if (failed.length > 0) {
      const failParts = failed.map(f => `${f.machineLabel}: ${f.error || "update failed"}`);
      saveFailed(`${saved}Couldn't update ${failParts.join("; ")}.`);
      return;
    }

    if (additions.length > 0) {
      try {
        await api.addMachines(conn.cid, devicePub, additions);
      } catch (error) {
        const labels = others.filter(m => additions.some(a => a.machineId === m.machineId)).map(m => m.machineLabel);
        saveFailed(`${saved}Couldn't add ${labels.join(", ")}: ${errorText(error)}`);
        return;
      }
    }
    for (const [i, machine] of removals.entries()) {
      try {
        await api.removeMachine(conn.cid, machine);
      } catch (error) {
        const msg = `${saved}Couldn't remove ${machine.machine_label}: ${errorText(error)}`;
        if (additions.length === 0 && i === 0) {
          saveFailed(msg);
          return;
        }
        // The connection has other machines by now than this dialog shows.
        busy = false;
        callbacks.onMachinesChanged?.();
        showToast({ title: msg, tone: "died", urgent: true });
        if (dialog.isConnected) dialog.close();
        return;
      }
    }

    busy = false;
    if (additions.length > 0 || removals.length > 0) callbacks.onMachinesChanged?.();
    showToast({ title: `Updated agents for ${conn.label}`, tone: "done" });
    if (dialog.isConnected) dialog.close();
  };

  syncButtons();
  return dialog;
}

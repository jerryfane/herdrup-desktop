import "./mcpConnect.css";
import { Desk, events } from "./mygo";
import type {
  MCPConnectApproveResult,
  MCPConnectLink,
  MCPConnectMachineAgents,
  MCPConnectRequest,
  MCPConnectSelection,
} from "./mygo";
import { errorText } from "./errors";
import { showToast } from "./notices";
import { dialogPanel, openModal } from "./overlay";
import { webGuest } from "./platform";
import {
  agentSelectionKey,
  canApproveMcp,
  normalizeHumanCode,
  selectionPayload,
  wrongCodeMessage,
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
  codeField.append(
    codeInput,
    el("p", "mcp-connect-hint", "Enter the 8-character code shown in your browser."),
  );

  // Label field (default client_name)
  const labelField = el("label", "mcp-connect-field");
  labelField.append(el("span", "mcp-connect-field-label", "Connection name"));
  const labelInput = el("input", "mcp-connect-text-input");
  labelInput.type = "text";
  labelInput.value = req.clientName || "AI app";
  labelInput.maxLength = 64;
  labelField.append(labelInput);

  // Agent checklist grouped by machine (all unticked by default)
  const agentsField = el("div", "mcp-connect-field");
  agentsField.append(el("span", "mcp-connect-field-label", "Agents"));
  const machinesList = el("div", "mcp-connect-machines");
  const selected = new Set<string>();
  const checkboxes: HTMLInputElement[] = [];

  if (machines.length === 0) {
    const card = el("div", "mcp-connect-machine");
    card.append(
      el(
        "div",
        "mcp-connect-empty",
        "No reachable machines support AI app connections yet. Update herdr on your machines.",
      ),
    );
    machinesList.append(card);
  } else {
    for (const m of machines) {
      const card = el("div", "mcp-connect-machine");
      const head = el("div", "mcp-connect-machine-head");
      head.append(
        el("span", "", m.machineLabel),
        el("span", "", `${m.agents.length} ${m.agents.length === 1 ? "agent" : "agents"}`),
      );
      card.append(head);
      if (m.agents.length === 0) {
        card.append(el("div", "mcp-connect-empty", "No active agents on this machine."));
      } else {
        for (const a of m.agents) {
          const row = el("label", "mcp-connect-agent");
          const cb = el("input");
          cb.type = "checkbox";
          cb.checked = false;
          const key = agentSelectionKey(m.machineId, a.terminalId);
          cb.onchange = () => {
            if (cb.checked) selected.add(key);
            else selected.delete(key);
            syncButtons();
          };
          checkboxes.push(cb);
          const meta = el("span", "mcp-connect-agent-meta");
          meta.append(el("span", "mcp-connect-agent-name", a.name));
          const sub = [a.agent, a.title && a.title !== a.name ? a.title : ""]
            .filter(Boolean)
            .join(" · ");
          if (sub) meta.append(el("span", "mcp-connect-agent-sub", sub));
          row.append(cb, meta);
          card.append(row);
        }
      }
      machinesList.append(card);
    }
  }
  agentsField.append(machinesList);

  const scopeNote = el(
    "p",
    "mcp-connect-note",
    "Selected agents can be read and sent messages.",
  );

  const problemLine = el("p", "mcp-connect-problem", "");
  problemLine.hidden = true;

  form.append(codeField, labelField, agentsField, scopeNote, problemLine);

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
      selectedCount: selected.size,
      busy,
      ended,
    });
    denyBtn.disabled = busy;
    codeInput.disabled = busy || ended;
    labelInput.disabled = busy || ended;
    for (const cb of checkboxes) cb.disabled = busy || ended;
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
    const selections = selectionPayload(machines, selected);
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

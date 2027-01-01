import { afterEach, expect, test } from "bun:test";
import {
  MCP_REMOTE_URL,
  agentSelectionKey,
  canApproveMcp,
  formatConnectionMachines,
  formatEndReason,
  formatRelativeTime,
  isCompleteHumanCode,
  normalizeHumanCode,
  selectionPayload,
  sortConnections,
  wrongCodeMessage,
} from "../src/mcpConnectModel";
import { McpSettings, type McpSettingsApi } from "../src/settingsMcp";
import { showMcpConnectSheet, showMcpEditAgentsDialog, type McpConnectApi, type McpEditAgentsApi } from "../src/mcpConnect";
import { FakeDocument, type FakeElement } from "./fakeDom";
import type { MCPConnectMachineAgents, MCPConnection, MCPConnectionEditView } from "../src/mygo";

const G = globalThis as { document?: unknown; window?: unknown; ResizeObserver?: unknown };
const savedDoc = G.document;
const savedWin = G.window;
const savedRO = G.ResizeObserver;
/** The fake documents this file installed. Their toasts keep a 5 s dismiss timer that reads
 *  `document`; emptying each body disconnects them, so the timer returns early instead of
 *  throwing in whichever test file runs 5 s later. */
const installedDocs: FakeDocument[] = [];

afterEach(() => {
  for (const doc of installedDocs.splice(0)) doc.body.replaceChildren();
  G.document = savedDoc;
  G.window = savedWin;
  G.ResizeObserver = savedRO;
});

function installFakeDom(): FakeDocument {
  const doc = new FakeDocument();
  installedDocs.push(doc);
  G.document = doc;
  G.window = { setTimeout, clearTimeout, matchMedia: () => ({ matches: false }) };
  G.ResizeObserver = class {
    observe() {}
    disconnect() {}
  };
  return doc;
}

function allText(node: FakeElement): string {
  const parts: string[] = [];
  const walk = (n: unknown) => {
    if (!n || typeof n !== "object") return;
    const el = n as FakeElement & { data?: string };
    if (typeof el.textContent === "string" && (!el.children || el.children.length === 0)) {
      parts.push(el.textContent);
    }
    if (Array.isArray(el.children)) {
      for (const c of el.children) walk(c);
    }
  };
  walk(node);
  return parts.join(" ");
}

function findAll(node: FakeElement, pred: (el: FakeElement) => boolean): FakeElement[] {
  const out: FakeElement[] = [];
  const walk = (el: FakeElement) => {
    if (pred(el)) out.push(el);
    for (const c of el.children) walk(c);
  };
  walk(node);
  return out;
}

test("mcpConnectModel validates human codes, approval readiness, selections, and formatting", () => {
  expect(normalizeHumanCode("abcd-2345")).toBe("ABCD2345");
  expect(isCompleteHumanCode("abcd 2345")).toBe(true);
  expect(isCompleteHumanCode("ABCD-234")).toBe(false);
  expect(isCompleteHumanCode("ABCD-01IO")).toBe(false); // 0, 1, I, O excluded from alphabet

  expect(
    canApproveMcp({ code: "ABCD-2345", label: "Claude", selectedCount: 1, busy: false, ended: false }),
  ).toBe(true);
  expect(
    canApproveMcp({ code: "ABCD-2345", label: "Claude", selectedCount: 0, busy: false, ended: false }),
  ).toBe(false);
  expect(
    canApproveMcp({ code: "ABCD", label: "Claude", selectedCount: 1, busy: false, ended: false }),
  ).toBe(false);
  expect(
    canApproveMcp({ code: "ABCD-2345", label: "  ", selectedCount: 1, busy: false, ended: false }),
  ).toBe(false);

  expect(wrongCodeMessage(3)).toBe("Wrong code. 3 attempts left.");
  expect(wrongCodeMessage(1)).toBe("Wrong code. 1 attempt left.");
  expect(wrongCodeMessage(0)).toBe("Too many wrong codes. This connection request was denied.");

  const machines: MCPConnectMachineAgents[] = [
    {
      machineId: "m1",
      machineLabel: "Work Mac",
      agents: [
        { terminalId: "t1", name: "Builder" },
        { terminalId: "t2", name: "Reviewer" },
      ],
    },
    {
      machineId: "m2",
      machineLabel: "Linux Box",
      agents: [{ terminalId: "t3", name: "Deploy" }],
    },
  ];
  const chosen = new Set([agentSelectionKey("m1", "t2"), agentSelectionKey("m2", "t3")]);
  expect(selectionPayload(machines, chosen)).toEqual([
    { machineId: "m1", agents: ["t2"] },
    { machineId: "m2", agents: ["t3"] },
  ]);

  expect(
    formatConnectionMachines([
      { host_id: "h1", machine_label: "Work Mac", grant_id: "g1", agent_count: 1 },
    ]),
  ).toBe("Work Mac · 1 agent");
  expect(
    formatConnectionMachines([
      { host_id: "h1", machine_label: "Work Mac", grant_id: "g1", agent_count: 2 },
      { host_id: "h2", machine_label: "Linux", grant_id: "g2", agent_count: 1 },
    ]),
  ).toBe("2 machines · 3 agents");

  const now = 1_700_000_000_000;
  expect(formatRelativeTime(now - 20_000, now)).toBe("Just now");
  expect(formatRelativeTime(now - 5 * 60_000, now)).toBe("5m ago");
  expect(formatRelativeTime(now - 3 * 3_600_000, now)).toBe("3h ago");
  expect(formatEndReason("revoked_by_client")).toBe("Revoked by app");
  expect(formatEndReason("expired_unredeemed")).toBe("Expired before connecting");

  const sorted = sortConnections([
    { cid: "e1", label: "Ended", client_name: "ChatGPT", machines: [], created_ms: 1, last_used_ms: 100, ended_ms: 200, end_reason: "idle" },
    { cid: "a1", label: "Older Active", client_name: "Claude", machines: [], created_ms: 1, last_used_ms: 50 },
    { cid: "a2", label: "Newer Active", client_name: "Claude", machines: [], created_ms: 1, last_used_ms: 300 },
  ]);
  expect(sorted.map(c => c.cid)).toEqual(["a2", "a1", "e1"]);
});

test("McpSettings gates remote section on mcp_connections + signed-in and supports rename/revoke", async () => {
  installFakeDom();

  let signedIn = false;
  let offered = true;
  let offeredError: Error | null = null;
  let accountChangedCb: ((signedIn: boolean) => void) | null = null;
  let conns: MCPConnection[] = [
    {
      cid: "c1",
      label: "Claude Desktop",
      client_name: "Claude",
      machines: [{ host_id: "h1", machine_label: "Work Mac", grant_id: "g1", agent_count: 2 }],
      created_ms: 1000,
      last_used_ms: Date.now() - 60_000,
    },
  ];
  const renamed: Array<{ cid: string; label: string }> = [];
  const revoked: Array<{ cid: string; grants: string[] }> = [];
  let openedAccount = 0;

  const api: McpSettingsApi = {
    mcpConfig: async () => ({ binaryPath: "/bin/herdrup-mcp", binaryPresent: true, configJson: "{}" }),
    accountState: async () => ({ signedIn }),
    mcpConnectionsOffered: async () => {
      if (offeredError) throw offeredError;
      return offered;
    },
    mcpConnectionsList: async () => conns,
    mcpConnectionRename: async (cid, label) => {
      renamed.push({ cid, label });
      conns = conns.map(c => (c.cid === cid ? { ...c, label } : c));
    },
    mcpConnectionRevoke: async (cid, machines) => {
      revoked.push({ cid, grants: machines.map(m => m.grant_id) });
      conns = conns.filter(c => c.cid !== cid);
    },
    copyText: async () => {},
    onAccountChanged: cb => {
      accountChangedCb = cb;
      return () => { accountChangedCb = null; };
    },
  };

  const settings = new McpSettings(() => {}, api, () => { openedAccount++; });
  const root = settings.root as unknown as FakeElement;

  // Local config intro clarifies it is for local MCP clients and reaches all machines and shares.
  const rootText = allText(root);
  expect(rootText).toContain("For local MCP clients.");
  expect(rootText).toContain("Reaches all machines and shares.");

  // Signed out + offered: shows CONNECT AN AI APP with sign-in hint & button, no URL or connections.
  await settings.refresh();
  const remote = findAll(root, el => el.className === "settings-mcp-remote")[0]!;
  expect(remote.hidden).toBe(false);
});

test("McpSettings stops copying a missing Store launcher and recovers when it returns", async () => {
  installFakeDom();
  const binaryPath = String.raw`C:\Users\Test User\AppData\Local\Microsoft\WindowsApps\HerdrupCI_test\herdrup-mcp.exe`;
  const configJson = JSON.stringify({ mcpServers: { herdrup: { command: binaryPath } } });
  let available = true;
  const copied: string[] = [];
  const settings = new McpSettings(() => {}, {
    mcpConfig: async () => available
      ? { binaryPath, binaryPresent: true, configJson }
      : { binaryPath: "", binaryPresent: false, configJson: "", unavailable: "Check App execution aliases." },
    accountState: async () => ({ signedIn: false }),
    mcpConnectionsOffered: async () => false,
    mcpConnectionsList: async () => [],
    mcpConnectionRename: async () => {},
    mcpConnectionRevoke: async () => {},
    copyText: async text => { copied.push(text); },
  });
  const root = settings.root as unknown as FakeElement;
  await settings.refresh();
  const buttons = findAll(root, el => el.textContent === "Copy MCP config" || el.textContent === "Copy binary path");
  available = false;
  await settings.refresh();
  expect(allText(root)).toContain("App execution aliases");
  expect(allText(root)).not.toContain("herdrup-mcp.exe");
  for (const button of buttons) button.click();
  expect(copied).toEqual([]);
  available = true;
  await settings.refresh();
  for (const button of buttons) button.click();
  expect(copied).toEqual([configJson, binaryPath]);
});

test("McpSettings on Android (localOffered=false) hides local config/binary and skips mcpConfig()", async () => {
  installFakeDom();
  let mcpConfigCalls = 0;
  let offered = true;
  const api: McpSettingsApi = {
    mcpConfig: async () => { mcpConfigCalls++; return { binaryPath: "/data/user/0/herdrup-mcp", binaryPresent: false, configJson: "{}" }; },
    accountState: async () => ({ signedIn: false }),
    mcpConnectionsOffered: async () => offered,
    mcpConnectionsList: async () => [],
    mcpConnectionRename: async () => {},
    mcpConnectionRevoke: async () => {},
    copyText: async () => {},
  };
  const settings = new McpSettings(() => {}, api, () => {}, false);
  const root = settings.root as unknown as FakeElement;
  await settings.refresh();
  expect(mcpConfigCalls).toBe(0);
  const text = allText(root);
  expect(text).toContain("CONNECT AN AI APP");
  expect(text).not.toContain("MCP CONFIGURATION");
  expect(text).not.toContain("Binary not found");
  expect(text).not.toContain("For local MCP clients.");

  // Even if remote MCP is not offered yet, Android shows a clean fallback rather than an empty page.
  offered = false;
  await settings.refresh();
  const remote = findAll(root, el => el.className === "settings-mcp-remote")[0]!;
  expect(remote.hidden).toBe(false);
  expect(allText(root)).toContain("not available");
});

test("McpSettings gates remote section on mcp_connections + signed-in (full flow)", async () => {
  installFakeDom();

  let signedIn = false;
  let offered = true;
  let offeredError: Error | null = null;
  let accountChangedCb: ((signedIn: boolean) => void) | null = null;
  let conns: MCPConnection[] = [
    {
      cid: "c1",
      label: "Claude Desktop",
      client_name: "Claude",
      machines: [{ host_id: "h1", machine_label: "Work Mac", grant_id: "g1", agent_count: 2 }],
      created_ms: 1000,
      last_used_ms: Date.now() - 60_000,
    },
  ];
  const renamed: Array<{ cid: string; label: string }> = [];
  const revoked: Array<{ cid: string; grants: string[] }> = [];
  let openedAccount = 0;

  const api: McpSettingsApi = {
    mcpConfig: async () => ({ binaryPath: "/bin/herdrup-mcp", binaryPresent: true, configJson: "{}" }),
    accountState: async () => ({ signedIn }),
    mcpConnectionsOffered: async () => {
      if (offeredError) throw offeredError;
      return offered;
    },
    mcpConnectionsList: async () => conns,
    mcpConnectionRename: async (cid, label) => {
      renamed.push({ cid, label });
      conns = conns.map(c => (c.cid === cid ? { ...c, label } : c));
    },
    mcpConnectionRevoke: async (cid, machines) => {
      revoked.push({ cid, grants: machines.map(m => m.grant_id) });
      conns = conns.filter(c => c.cid !== cid);
    },
    copyText: async () => {},
    onAccountChanged: cb => {
      accountChangedCb = cb;
      return () => { accountChangedCb = null; };
    },
  };

  const settings = new McpSettings(() => {}, api, () => { openedAccount++; });
  const root = settings.root as unknown as FakeElement;
  await settings.refresh();
  const remote = findAll(root, el => el.className === "settings-mcp-remote")[0]!;
  expect(remote.hidden).toBe(false);
  expect(allText(remote)).toContain("CONNECT AN AI APP");
  expect(allText(remote)).toContain("Sign in to your HerdrUp account to connect Claude, Grok or ChatGPT.");
  expect(allText(remote)).not.toContain(MCP_REMOTE_URL);
  expect(allText(remote)).not.toContain("CONNECTED AI APPS");
  expect(allText(remote)).not.toContain("Claude Desktop");

  const signInBtn = findAll(remote, el => el.tagName.toLowerCase() === "button" && el.textContent === "Sign in")[0]!;
  signInBtn.onclick?.({} as MouseEvent);
  expect(openedAccount).toBe(1);

  // Offered check fails (offline): shows unreachable message with Retry, recovers on Retry.
  offeredError = new Error("offline");
  await settings.refreshRemote();
  expect(remote.hidden).toBe(false);
  expect(allText(remote)).toContain("Couldn't reach HerdrUp");
  expect(allText(remote)).not.toContain(MCP_REMOTE_URL);
  const retryBtn = findAll(remote, el => el.tagName.toLowerCase() === "button" && el.textContent === "Retry")[0]!;
  offeredError = null;
  retryBtn.onclick?.({} as MouseEvent);
  await new Promise(r => setTimeout(r, 10));
  expect(allText(remote)).toContain("Sign in to your HerdrUp account to connect Claude, Grok or ChatGPT.");

  // Feature absent: stays hidden whether signed out or signed in.
  offered = false;
  await settings.refresh();
  expect(remote.hidden).toBe(true);
  signedIn = true;
  await settings.refresh();
  expect(remote.hidden).toBe(true);

  // Signing in via onAccountChanged updates page at once when offered.
  offered = true;
  signedIn = false;
  await settings.refresh();
  expect(allText(remote)).toContain("Sign in to your HerdrUp account to connect Claude, Grok or ChatGPT.");

  signedIn = true;
  accountChangedCb?.(true);
  await new Promise(r => setTimeout(r, 10));
  expect(remote.hidden).toBe(false);
  expect(allText(remote)).toContain(MCP_REMOTE_URL);
  expect(allText(remote)).toContain("Claude Desktop");

  // Signing out via onAccountChanged goes back to hint and drops listed connections.
  signedIn = false;
  accountChangedCb?.(false);
  await new Promise(r => setTimeout(r, 10));
  expect(remote.hidden).toBe(false);
  expect(allText(remote)).toContain("Sign in to your HerdrUp account to connect Claude, Grok or ChatGPT.");
  expect(allText(remote)).not.toContain(MCP_REMOTE_URL);
  expect(allText(remote)).not.toContain("Claude Desktop");

  // Sign back in and trigger Revoke button -> calls mcpConnectionRevoke with machines.
  signedIn = true;
  await settings.refresh();
  expect(allText(remote)).toContain("Claude Desktop");
  const revokeBtn = findAll(remote, el => el.tagName.toLowerCase() === "button" && el.textContent === "Revoke")[0]!;
  revokeBtn.onclick?.({} as MouseEvent);
  await new Promise(r => setTimeout(r, 10));
  expect(revoked).toEqual([{ cid: "c1", grants: ["g1"] }]);
  expect(allText(remote)).toContain("No AI apps connected yet.");
});

test("McpSettings ignores stale slow refresh after newer account state", async () => {
  installFakeDom();

  let resolveSlowList: ((conns: MCPConnection[]) => void) | null = null;
  let resolveSlowAcct: ((state: { signedIn: boolean }) => void) | null = null;
  let acctCall = 0;

  const api: McpSettingsApi = {
    mcpConfig: async () => ({ binaryPath: "/bin/herdrup-mcp", binaryPresent: true, configJson: "{}" }),
    accountState: () => {
      acctCall++;
      if (acctCall === 1) return Promise.resolve({ signedIn: true });
      if (acctCall === 2) return Promise.resolve({ signedIn: false });
      if (acctCall === 3) return new Promise(r => { resolveSlowAcct = r; });
      return Promise.resolve({ signedIn: false });
    },
    mcpConnectionsOffered: async () => true,
    mcpConnectionsList: () => new Promise(r => { resolveSlowList = r; }),
    mcpConnectionRename: async () => {},
    mcpConnectionRevoke: async () => {},
    copyText: async () => {},
  };

  const settings = new McpSettings(() => {}, api);
  const root = settings.root as unknown as FakeElement;
  const remote = findAll(root, el => el.className === "settings-mcp-remote")[0]!;

  // Case 1: Refresh #1 is signed-in and waiting on slow mcpConnectionsList;
  // Refresh #2 signs out and finishes first. Late list resolution must not resurrect connections.
  const r1 = settings.refreshRemote();
  await new Promise(r => setTimeout(r, 5));
  const r2 = settings.refreshRemote();
  await r2;
  expect(allText(remote)).toContain("Sign in to your HerdrUp account to connect Claude, Grok or ChatGPT.");
  expect(allText(remote)).not.toContain(MCP_REMOTE_URL);

  resolveSlowList?.([
    {
      cid: "stale-1",
      label: "Stale Claude",
      client_name: "Claude",
      machines: [],
      created_ms: 1000,
      last_used_ms: 1000,
    },
  ]);
  await r1;
  expect(allText(remote)).toContain("Sign in to your HerdrUp account to connect Claude, Grok or ChatGPT.");
  expect(allText(remote)).not.toContain("Stale Claude");
  expect(allText(remote)).not.toContain(MCP_REMOTE_URL);

  // Case 2: Refresh #3 is slow on accountState (resolves signedIn: true);
  // Refresh #4 resolves signedIn: false first. Late Refresh #3 must not overwrite Refresh #4.
  const r3 = settings.refreshRemote();
  const r4 = settings.refreshRemote();
  await r4;
  expect(allText(remote)).toContain("Sign in to your HerdrUp account to connect Claude, Grok or ChatGPT.");

  resolveSlowAcct?.({ signedIn: true });
  await r3;
  expect(allText(remote)).toContain("Sign in to your HerdrUp account to connect Claude, Grok or ChatGPT.");
  expect(allText(remote)).not.toContain(MCP_REMOTE_URL);
});

test("showMcpConnectSheet prompts sign-in when signed out and keeps sheet open on wrong_code", async () => {
  installFakeDom();

  let signInOpened = false;
  const signedOutApi: McpConnectApi = {
    accountState: async () => ({ signedIn: false }),
    getRequest: async () => { throw new Error("should not fetch while signed out"); },
    listAgents: async () => [],
    approve: async () => ({ approved: false }),
    deny: async () => {},
  };

  const dlg1 = (await showMcpConnectSheet(
    { gateway: "https://mcp.herdrup.app", requestId: "req-1" },
    () => { signInOpened = true; },
    signedOutApi,
  )) as unknown as FakeElement;
  expect(allText(dlg1)).toContain("Sign in to connect an AI app");
  const signInBtn = findAll(dlg1, el => el.tagName.toLowerCase() === "button" && el.textContent === "Sign in")[0]!;
  signInBtn.onclick?.({} as MouseEvent);
  expect(signInOpened).toBe(true);

  // Signed in + wrong_code keeps sheet open with attempts left, sends normalized code,
  // and surfaces any rollback cleanup warning.
  const sentCodes: string[] = [];
  let approveOutcome: { approved: boolean; wrongCode?: boolean; attemptsLeft?: number; problem?: string } = {
    approved: false,
    wrongCode: true,
    attemptsLeft: 4,
    problem: "cleanup failed: couldn't revoke grant g1 on Work Mac (dropped)",
  };
  const signedInApi: McpConnectApi = {
    accountState: async () => ({ signedIn: true }),
    getRequest: async () => ({
      gateway: "https://mcp.herdrup.app",
      requestId: "req-2",
      clientName: "Claude",
      redirectHost: "claude.ai",
      devicePub: "pub123",
      expiresMs: Date.now() + 600_000,
    }),
    listAgents: async () => [
      {
        machineId: "m1",
        machineLabel: "Work Mac",
        agents: [{ terminalId: "t1", name: "Builder", agent: "omp" }],
      },
    ],
    approve: async (_g, _r, code) => {
      sentCodes.push(code);
      return approveOutcome;
    },
    deny: async () => {},
  };

  let onApprovedCount = 0;
  const dlg2 = (await showMcpConnectSheet(
    { gateway: "https://mcp.herdrup.app", requestId: "req-2" },
    () => {},
    signedInApi,
    () => { onApprovedCount++; },
  )) as unknown as FakeElement;
  expect(allText(dlg2)).toContain("Connect Claude?");
  expect(allText(dlg2)).toContain("claude.ai");
  expect(allText(dlg2)).toContain("Selected agents can be read and sent messages.");

  const codeInput = findAll(dlg2, el => el.className === "mcp-connect-code-input")[0]!;
  const checkbox = findAll(dlg2, el => el.tagName.toLowerCase() === "input" && el.type === "checkbox")[0]!;
  const approveBtn = findAll(dlg2, el => el.tagName.toLowerCase() === "button" && el.textContent === "Approve")[0]!;

  // Unticked by default -> Approve disabled.
  expect(checkbox.checked).toBe(false);
  expect(approveBtn.disabled).toBe(true);

  // Type lowercase code with dash and tick agent -> Approve enabled and sends normalized form.
  codeInput.value = "abcd-2345";
  codeInput.oninput?.({} as Event);
  checkbox.checked = true;
  checkbox.onchange?.({} as Event);
  expect(approveBtn.disabled).toBe(false);

  approveBtn.onclick?.({} as MouseEvent);
  await new Promise(r => setTimeout(r, 10));
  expect(sentCodes).toEqual(["ABCD2345"]);
  expect(allText(dlg2)).toContain("Wrong code. 4 attempts left.");
  expect(allText(dlg2)).toContain("couldn't revoke grant g1 on Work Mac");
  expect(onApprovedCount).toBe(0);

  // Next attempt succeeds with spaced lowercase code -> sends normalized code and invokes onApproved.
  approveOutcome = { approved: true };
  codeInput.value = "wxyz 6789";
  codeInput.oninput?.({} as Event);
  approveBtn.onclick?.({} as MouseEvent);
  await new Promise(r => setTimeout(r, 10));
  expect(sentCodes).toEqual(["ABCD2345", "WXYZ6789"]);
  expect(onApprovedCount).toBe(1);
});

test("a rename or revoke still settles when the page refreshes while it is in flight", async () => {
  installFakeDom();
  let list = [{ cid: "c1", label: "Work Claude", client_name: "Claude", machines: [{ id: "m1", name: "Mac" }], status: "active", created_ms: 1, last_used_ms: 1 }];
  let pending = Promise.withResolvers<void>();
  const reports: unknown[] = [];
  const settings = new McpSettings(error => reports.push(error), {
    mcpConfig: async () => ({ binaryPath: "", binaryPresent: true, configJson: "" }),
    accountState: async () => ({ signedIn: true }),
    mcpConnectionsOffered: async () => true,
    mcpConnectionsList: async () => list,
    mcpConnectionRename: () => pending.promise,
    mcpConnectionRevoke: () => pending.promise,
    copyText: async () => {},
  } as never);
  const root = settings.root as unknown as FakeElement;
  const buttons = () => findAll(root, el => el.className.includes("settings-mcp-inline-btn"));
  const settle = () => new Promise(r => setTimeout(r, 5));
  await settings.refreshRemote();

  // A failed revoke is reported and gives the row back.
  buttons().find(b => b.textContent === "Revoke")!.onclick!({} as never);
  await settings.refreshRemote();
  expect(allText(root)).toContain("Revoking…");
  pending.reject(new Error("Work Mac unreachable"));
  await settle();
  expect(reports.map(String)).toEqual(["Error: Work Mac unreachable"]);
  expect(buttons().filter(b => b.textContent !== "Copy").map(b => [b.textContent, !!b.disabled])).toEqual([["Rename", false], ["Revoke", false]]);

  // A successful one takes its row away without another visit to the page.
  pending = Promise.withResolvers<void>();
  buttons().find(b => b.textContent === "Revoke")!.onclick!({} as never);
  await settings.refreshRemote();
  list = [];
  pending.resolve();
  await settle();
  expect(allText(root)).not.toContain("Work Claude");
});

test("a second row's revoke leaves the first one busy until its own answer", async () => {
  installFakeDom();
  const row = (cid: string, label: string) => ({ cid, label, client_name: "Claude", machines: [{ id: "m1", name: "Mac" }], status: "active", created_ms: 1, last_used_ms: 1 });
  const pending = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  let asked = 0;
  const settings = new McpSettings(() => {}, {
    mcpConfig: async () => ({ binaryPath: "", binaryPresent: true, configJson: "" }),
    accountState: async () => ({ signedIn: true }),
    mcpConnectionsOffered: async () => true,
    mcpConnectionsList: async () => [row("c1", "Work"), row("c2", "Home")],
    mcpConnectionRename: async () => {},
    mcpConnectionRevoke: () => pending[asked++]!.promise,
    copyText: async () => {},
  } as never);
  const root = settings.root as unknown as FakeElement;
  const free = () => findAll(root, el => el.className.includes("settings-mcp-inline-btn")).filter(b => b.textContent === "Revoke" && !b.disabled);
  await settings.refreshRemote();
  free()[0]!.onclick!({} as never);
  free()[0]!.onclick!({} as never);
  expect(free()).toHaveLength(0);
  pending[1]!.reject(new Error("unreachable"));
  await new Promise(r => setTimeout(r, 5));
  expect(free()).toHaveLength(1);
});

test("a brief offline refresh during an in-flight revoke keeps busy state and settles when it finishes", async () => {
  installFakeDom();
  let list = [{ cid: "c1", label: "Work Claude", client_name: "Claude", machines: [{ id: "m1", name: "Mac" }], status: "active", created_ms: 1, last_used_ms: 1 }];
  let offline = false;
  let pending = Promise.withResolvers<void>();
  const reports: unknown[] = [];
  const settings = new McpSettings(error => reports.push(error), {
    mcpConfig: async () => ({ binaryPath: "", binaryPresent: true, configJson: "" }),
    accountState: async () => {
      if (offline) throw new Error("network down");
      return { signedIn: true };
    },
    mcpConnectionsOffered: async () => true,
    mcpConnectionsList: async () => list,
    mcpConnectionRename: () => pending.promise,
    mcpConnectionRevoke: () => pending.promise,
    copyText: async () => {},
  } as never);
  const root = settings.root as unknown as FakeElement;
  const buttons = () => findAll(root, el => el.className.includes("settings-mcp-inline-btn"));
  const settle = () => new Promise(r => setTimeout(r, 5));
  await settings.refreshRemote();

  // Start revoke, then go briefly offline and come back online while revoke is still in flight.
  buttons().find(b => b.textContent === "Revoke")!.onclick!({} as never);
  offline = true;
  await settings.refreshRemote();
  offline = false;
  await settings.refreshRemote();
  expect(allText(root)).toContain("Revoking…");

  // When revoke succeeds, the list is re-read and the revoked row disappears.
  list = [];
  pending.resolve();
  await settle();
  expect(allText(root)).not.toContain("Work Claude");

  // Also verify a failed revoke after a brief offline blip is still reported.
  list = [{ cid: "c2", label: "Home Claude", client_name: "Claude", machines: [{ id: "m1", name: "Mac" }], status: "active", created_ms: 1, last_used_ms: 1 }];
  await settings.refreshRemote();
  pending = Promise.withResolvers<void>();
  buttons().find(b => b.textContent === "Revoke")!.onclick!({} as never);
  offline = true;
  await settings.refreshRemote();
  offline = false;
  await settings.refreshRemote();
  pending.reject(new Error("still unreachable"));
  await settle();
  expect(reports.map(String)).toEqual(["Error: still unreachable"]);
});

test("showMcpConnectSheet shows search above 8 agents and keeps ticks across filter", async () => {
  installFakeDom();

  const makeApi = (count: number): McpConnectApi => ({
    accountState: async () => ({ signedIn: true }),
    getRequest: async () => ({
      gateway: "https://mcp.herdrup.app",
      requestId: "req-search",
      clientName: "Claude",
      redirectHost: "claude.ai",
      devicePub: "pub123",
      expiresMs: Date.now() + 600_000,
    }),
    listAgents: async () => [
      {
        machineId: "m1",
        machineLabel: "Work Mac",
        agents: Array.from({ length: count }, (_, i) => ({
          terminalId: `t${i + 1}`,
          name: i === 0 ? "Alpha Builder" : i === 9 ? "Zeta Deploy" : `Agent ${i + 1}`,
          agent: "omp",
        })),
      },
    ],
    approve: async () => ({ approved: true }),
    deny: async () => {},
  });

  // 8 agents -> no search input, ticked count visible.
  const dlg8 = (await showMcpConnectSheet(
    { gateway: "https://mcp.herdrup.app", requestId: "req-search" },
    () => {},
    makeApi(8),
  )) as unknown as FakeElement;
  expect(findAll(dlg8, el => el.tagName.toLowerCase() === "input" && el.type === "search").length).toBe(0);
  expect(allText(dlg8)).toContain("0 selected");

  // 10 agents (> 8) -> search input shown; ticking Alpha, filtering to Zeta, ticking Zeta,
  // clearing filter keeps both Alpha and Zeta ticked and shows "2 selected".
  const dlg10 = (await showMcpConnectSheet(
    { gateway: "https://mcp.herdrup.app", requestId: "req-search" },
    () => {},
    makeApi(10),
  )) as unknown as FakeElement;
  const search = findAll(dlg10, el => el.tagName.toLowerCase() === "input" && el.type === "search")[0]!;
  expect(search).toBeDefined();

  // Tick Alpha Builder (first checkbox).
  const initialCbs = findAll(dlg10, el => el.tagName.toLowerCase() === "input" && el.type === "checkbox");
  expect(initialCbs.length).toBe(10);
  initialCbs[0]!.checked = true;
  initialCbs[0]!.onchange?.({} as Event);
  expect(allText(dlg10)).toContain("1 selected");

  // Filter to "Zeta" -> only 1 checkbox visible, unticked; overall count still "1 selected".
  search.value = "zeta";
  search.oninput?.({} as Event);
  const filteredCbs = findAll(dlg10, el => el.tagName.toLowerCase() === "input" && el.type === "checkbox");
  expect(filteredCbs.length).toBe(1);
  expect(filteredCbs[0]!.checked).toBe(false);
  expect(allText(dlg10)).toContain("1 selected");

  // Tick Zeta -> "2 selected".
  filteredCbs[0]!.checked = true;
  filteredCbs[0]!.onchange?.({} as Event);
  expect(allText(dlg10)).toContain("2 selected");

  // Clear filter -> both Alpha (index 0) and Zeta (index 9) remain ticked.
  search.value = "";
  search.oninput?.({} as Event);
  const restoredCbs = findAll(dlg10, el => el.tagName.toLowerCase() === "input" && el.type === "checkbox");
  expect(restoredCbs.length).toBe(10);
  expect(restoredCbs[0]!.checked).toBe(true);
  expect(restoredCbs[9]!.checked).toBe(true);
  expect(allText(dlg10)).toContain("2 selected");
});

test("McpSettings shows real agent counts and edits agents across all states", async () => {
  const doc = installFakeDom();
  const settle = () => new Promise(r => setTimeout(r, 10));

  let conns: MCPConnection[] = [
    {
      cid: "c1",
      label: "Claude Desktop",
      client_name: "Claude",
      machines: [
        { host_id: "h1", machine_label: "Work Mac", grant_id: "g1", agent_count: 99 },
        { host_id: "h2", machine_label: "Linux Box", grant_id: "g2", agent_count: 50 },
        { host_id: "h3", machine_label: "Offline Mac", grant_id: "g3", agent_count: 2 },
      ],
      created_ms: 1000,
      last_used_ms: Date.now() - 60_000,
    },
  ];
  const sentUpdates: Array<Array<{ machineId: string; grantId: string; agents: string[] }>> = [];
  let failM2 = true;
  let revokedCount = 0;

  const api: McpSettingsApi = {
    mcpConfig: async () => ({ binaryPath: "/bin/herdrup-mcp", binaryPresent: true, configJson: "{}" }),
    accountState: async () => ({ signedIn: true }),
    mcpConnectionsOffered: async () => true,
    mcpConnectionsList: async () => conns,
    mcpConnectionGrantCounts: async () => ({
      g1: { grantId: "g1", agentCount: 2 },
      g2: { grantId: "g2", agentCount: 1 },
      // g3 offline -> omitted, falls back to gateway's 2
    }),
    mcpConnectionEditState: async () => ({ others: [], machines: [
      {
        hostId: "h1",
        grantId: "g1",
        machineId: "m1",
        machineLabel: "Work Mac",
        agents: [
          { terminalId: "t1", name: "Builder", agent: "omp" },
          { terminalId: "t2", name: "Reviewer", agent: "omp" },
          { terminalId: "t-gone", name: "t-gone", gone: true },
        ],
        grantedTerminalIds: ["t1", "t-gone"],
        gatewayAgentCount: 99,
      },
      {
        hostId: "h2",
        grantId: "g2",
        machineId: "m2",
        machineLabel: "Linux Box",
        agents: [
          { terminalId: "t3", name: "Deploy", agent: "omp" },
          { terminalId: "t4", name: "Monitor", agent: "omp" },
        ],
        grantedTerminalIds: ["t3"],
        gatewayAgentCount: 50,
      },
      {
        hostId: "h3",
        grantId: "g3",
        machineLabel: "Offline Mac",
        agents: [],
        grantedTerminalIds: [],
        gatewayAgentCount: 2,
        offline: true,
        error: "Machine is offline.",
      },
    ] }),
    mcpConnectionUpdateAgents: async updates => {
      sentUpdates.push(updates.map(u => ({ machineId: u.machineId, grantId: u.grantId, agents: u.agents })));
      return updates.map(u => {
        if (u.machineId === "m2" && failM2) {
          return {
            machineId: u.machineId,
            machineLabel: u.machineLabel || "Linux Box",
            grantId: u.grantId,
            ok: false,
            agentCount: 0,
            error: "ssh timeout",
          };
        }
        return {
          machineId: u.machineId,
          machineLabel: u.machineLabel || "Work Mac",
          grantId: u.grantId,
          ok: true,
          agentCount: u.agents.length,
        };
      });
    },
    mcpConnectionRename: async () => {},
    mcpConnectionRevoke: async cid => {
      revokedCount++;
      conns = conns.filter(c => c.cid !== cid);
    },
    copyText: async () => {},
  };

  const settings = new McpSettings(() => {}, api);
  const root = settings.root as unknown as FakeElement;
  await settings.refresh();
  await settle();

  // Real count from machines (2 + 1 + 2 = 5 agents), NOT gateway's stale 99 + 50 + 2 = 151.
  expect(allText(root)).toContain("3 machines · 5 agents");
  expect(allText(root)).not.toContain("151 agents");

  // Click "Agents" button to open the edit dialog.
  const agentsBtn = findAll(root, el => el.tagName.toLowerCase() === "button" && el.textContent === "Agents")[0]!;
  expect(agentsBtn).toBeDefined();
  agentsBtn.onclick?.({} as MouseEvent);
  await settle();

  const dlg = doc.body.querySelector("dialog")!;
  expect(dlg).not.toBeNull();
  expect(allText(dlg)).toContain("No longer running · untick to remove");
  expect(allText(dlg)).toContain("Offline. Current agents unchanged.");
  expect(allText(dlg)).toContain("3 selected");

  // Untick gone agent (index 2 on m1), tick Reviewer (index 1 on m1), tick Monitor (index 4 on m2).
  const cbs = findAll(dlg, el => el.tagName.toLowerCase() === "input" && el.type === "checkbox");
  expect(cbs.length).toBe(5);
  expect(cbs[0]!.checked).toBe(true); // t1
  expect(cbs[1]!.checked).toBe(false); // t2
  expect(cbs[2]!.checked).toBe(true); // t-gone
  expect(cbs[3]!.checked).toBe(true); // t3
  expect(cbs[4]!.checked).toBe(false); // t4

  cbs[2]!.checked = false;
  cbs[2]!.onchange?.({} as Event);
  cbs[1]!.checked = true;
  cbs[1]!.onchange?.({} as Event);
  cbs[4]!.checked = true;
  cbs[4]!.onchange?.({} as Event);

  // Save: m1 succeeds, m2 fails -> dialog stays open, names both, offline m3 not sent,
  // and m1 is not re-sent on retry!
  const saveBtn = findAll(dlg, el => el.tagName.toLowerCase() === "button" && el.textContent === "Save")[0]!;
  saveBtn.onclick?.({} as MouseEvent);
  await settle();

  expect(sentUpdates.length).toBe(1);
  expect(sentUpdates[0]).toEqual([
    { machineId: "m1", grantId: "g1", agents: ["t1", "t2"] },
    { machineId: "m2", grantId: "g2", agents: ["t3", "t4"] },
  ]);
  expect(dlg.open).toBe(true);
  expect(allText(dlg)).toContain("Saved on Work Mac");
  expect(allText(dlg)).toContain("Linux Box: ssh timeout");

  // Retry Save after m2 recovers -> only m2 is sent, dialog closes, settings shows updated count (2 + 2 + 2 = 6).
  failM2 = false;
  saveBtn.onclick?.({} as MouseEvent);
  await settle();
  expect(sentUpdates.length).toBe(2);
  expect(sentUpdates[1]).toEqual([{ machineId: "m2", grantId: "g2", agents: ["t3", "t4"] }]);
  expect(allText(root)).toContain("3 machines · 6 agents");

  // Empty selection on single-machine connection offers Revoke while keeping Save enabled.
  api.mcpConnectionEditState = async () => ({ others: [], machines: [
    {
      hostId: "h1",
      grantId: "g1",
      machineId: "m1",
      machineLabel: "Work Mac",
      agents: [{ terminalId: "t1", name: "Builder", agent: "omp" }],
      grantedTerminalIds: ["t1"],
      gatewayAgentCount: 1,
    },
  ] });
  const agentsBtn2 = findAll(root, el => el.tagName.toLowerCase() === "button" && el.textContent === "Agents")[0]!;
  agentsBtn2.onclick?.({} as MouseEvent);
  await settle();

  const dlgEmpty = doc.body.querySelector("dialog")!;
  const cbOnly = findAll(dlgEmpty, el => el.tagName.toLowerCase() === "input" && el.type === "checkbox")[0]!;
  cbOnly.checked = false;
  cbOnly.onchange?.({} as Event);
  expect(allText(dlgEmpty)).toContain("Saving removes access to all agents.");
  const revokeInDlg = findAll(dlgEmpty, el => el.tagName.toLowerCase() === "button" && el.textContent === "Revoke")[0]!;
  expect(revokeInDlg.hidden).toBe(false);
  const saveInDlg = findAll(dlgEmpty, el => el.tagName.toLowerCase() === "button" && el.textContent === "Save")[0]!;
  expect(saveInDlg.disabled).toBe(false);

  // Clicking Revoke in empty-selection state revokes the connection.
  revokeInDlg.onclick?.({} as MouseEvent);
  await settle();
  expect(revokedCount).toBe(1);

  // Connection revoked meanwhile (all machines revoked on load) shows revoked message + Remove.
  conns = [
    {
      cid: "c2",
      label: "Revoked Claude",
      client_name: "Claude",
      machines: [{ host_id: "h1", machine_label: "Work Mac", grant_id: "g-rev", agent_count: 1 }],
      created_ms: 1000,
      last_used_ms: Date.now() - 60_000,
    },
  ];
  api.mcpConnectionEditState = async () => ({ others: [], machines: [
    {
      hostId: "h1",
      grantId: "g-rev",
      machineLabel: "Work Mac",
      agents: [],
      grantedTerminalIds: [],
      gatewayAgentCount: 1,
      revoked: true,
      error: "This connection was revoked on this machine.",
    },
  ] });
  await settings.refresh();
  await settle();
  const agentsBtnRev = findAll(root, el => el.tagName.toLowerCase() === "button" && el.textContent === "Agents")[0]!;
  agentsBtnRev.onclick?.({} as MouseEvent);
  await settle();
  const dlgRev = doc.body.querySelector("dialog")!;
  expect(allText(dlgRev)).toContain("Revoked Claude was revoked on your machines.");
  const removeBtn = findAll(dlgRev, el => el.tagName.toLowerCase() === "button" && el.textContent === "Remove")[0]!;
  expect(removeBtn).toBeDefined();
});

test("late live agent counts update count text without erasing an active rename", async () => {
  const doc = installFakeDom();
  const settle = () => new Promise(r => setTimeout(r, 10));
  const countsDeferred = Promise.withResolvers<Record<string, { grantId: string; agentCount: number }>>();

  const api: McpSettingsApi = {
    mcpConfig: async () => ({ binaryPath: "/bin/herdrup-mcp", binaryPresent: true, configJson: "{}" }),
    accountState: async () => ({ signedIn: true }),
    mcpConnectionsOffered: async () => true,
    mcpConnectionsList: async () => [
      {
        cid: "c1",
        label: "Claude",
        client_name: "Claude",
        machines: [{ host_id: "h1", machine_label: "Work Mac", grant_id: "g1", agent_count: 1 }],
        created_ms: 1000,
        last_used_ms: Date.now() - 60_000,
      },
    ],
    mcpConnectionGrantCounts: () => countsDeferred.promise,
    mcpConnectionRename: async () => {},
    mcpConnectionRevoke: async () => {},
    copyText: async () => {},
  };

  const settings = new McpSettings(() => {}, api);
  const root = settings.root as unknown as FakeElement;
  doc.body.append(root);
  await settings.refresh();
  await settle();

  // Start renaming before live counts settle.
  const renameBtn = findAll(root, el => el.tagName.toLowerCase() === "button" && el.textContent === "Rename")[0]!;
  renameBtn.onclick?.({} as MouseEvent);
  const input = findAll(root, el => el.tagName.toLowerCase() === "input" && el.className === "settings-mcp-rename-input")[0]!;
  expect(input).toBeDefined();
  input.focus();
  input.value = "Claude Personal";

  // Live counts arrive late.
  countsDeferred.resolve({ g1: { grantId: "g1", agentCount: 4 } });
  await settle();

  const inputAfter = findAll(root, el => el.tagName.toLowerCase() === "input" && el.className === "settings-mcp-rename-input")[0]!;
  expect(inputAfter).toBe(input);
  expect(inputAfter.value).toBe("Claude Personal");
  expect(doc.activeElement).toBe(input);
  expect(allText(root)).toContain("Work Mac · 4 agents");
});

test("edit agents dialog blocks scrim and Escape while saving and reports failure if closed programmatically", async () => {
  const doc = installFakeDom();
  const settle = () => new Promise(r => setTimeout(r, 10));
  const saveDeferred = Promise.withResolvers<Array<{
    machineId: string;
    machineLabel: string;
    grantId: string;
    ok: boolean;
    agentCount: number;
    error?: string;
  }>>();

  const api: McpSettingsApi = {
    mcpConfig: async () => ({ binaryPath: "/bin/herdrup-mcp", binaryPresent: true, configJson: "{}" }),
    accountState: async () => ({ signedIn: true }),
    mcpConnectionsOffered: async () => true,
    mcpConnectionsList: async () => [
      {
        cid: "c1",
        label: "Claude",
        client_name: "Claude",
        machines: [
          { host_id: "h1", machine_label: "Work Mac", grant_id: "g1", agent_count: 1 },
          { host_id: "h2", machine_label: "Linux Box", grant_id: "g2", agent_count: 1 },
        ],
        created_ms: 1000,
        last_used_ms: Date.now() - 60_000,
      },
    ],
    mcpConnectionEditState: async () => ({ others: [], machines: [
      {
        hostId: "h1",
        grantId: "g1",
        machineId: "m1",
        machineLabel: "Work Mac",
        agents: [
          { terminalId: "t1", name: "Builder", agent: "omp" },
          { terminalId: "t2", name: "Reviewer", agent: "omp" },
        ],
        grantedTerminalIds: ["t1"],
        gatewayAgentCount: 1,
      },
      {
        hostId: "h2",
        grantId: "g2",
        machineId: "m2",
        machineLabel: "Linux Box",
        agents: [
          { terminalId: "t3", name: "Deploy", agent: "omp" },
        ],
        grantedTerminalIds: ["t3"],
        gatewayAgentCount: 1,
      },
    ] }),
    mcpConnectionUpdateAgents: () => saveDeferred.promise,
    mcpConnectionRename: async () => {},
    mcpConnectionRevoke: async () => {},
    copyText: async () => {},
  };

  const settings = new McpSettings(() => {}, api);
  const root = settings.root as unknown as FakeElement;
  await settings.refresh();
  await settle();

  const agentsBtn = findAll(root, el => el.tagName.toLowerCase() === "button" && el.textContent === "Agents")[0]!;
  agentsBtn.onclick?.({} as MouseEvent);
  await settle();

  const dlg = doc.body.querySelector("dialog")!;
  const cbs = findAll(dlg, el => el.tagName.toLowerCase() === "input" && el.type === "checkbox");
  cbs[1]!.checked = true;
  cbs[1]!.onchange?.({} as Event);
  cbs[2]!.checked = false;
  cbs[2]!.onchange?.({} as Event);

  const saveBtn = findAll(dlg, el => el.tagName.toLowerCase() === "button" && el.textContent === "Save")[0]!;
  saveBtn.onclick?.({} as MouseEvent);

  // Backdrop click while saving must not close the dialog.
  const pd = new Event("pointerdown");
  Object.assign(pd, { clientX: -10, clientY: -10 });
  dlg.dispatchEvent(pd);
  const clk = new Event("click");
  Object.assign(clk, { clientX: -10, clientY: -10 });
  dlg.dispatchEvent(clk);
  expect(dlg.open).toBe(true);
  expect(dlg.isConnected).toBe(true);

  // Escape (cancel event) while saving must be prevented.
  const cancelEvt = new Event("cancel", { cancelable: true });
  dlg.dispatchEvent(cancelEvt);
  expect(cancelEvt.defaultPrevented).toBe(true);
  expect(dlg.open).toBe(true);

  // Even if closed programmatically while Save is in flight, results still update
  // the Settings row and a failure toast is shown.
  dlg.close();
  expect(dlg.isConnected).toBe(false);
  saveDeferred.resolve([
    { machineId: "m1", machineLabel: "Work Mac", grantId: "g1", ok: true, agentCount: 2 },
    { machineId: "m2", machineLabel: "Linux Box", grantId: "g2", ok: false, agentCount: 0, error: "ssh refused" },
  ]);
  await settle();

  // Settings row reflects m1's updated count (2 + 1 = 3 agents).
  expect(allText(root)).toContain("2 machines · 3 agents");
  // A toast reports the failed machine update.
  expect(allText(doc.body)).toContain("Linux Box: ssh refused");
});

test("edit agents preserves session pins on unchanged agents when saving", async () => {
  const doc = installFakeDom();
  const settle = () => new Promise(r => setTimeout(r, 10));
  const sentTargets: Array<Array<{ terminalId: string; agentSession?: string }> | undefined> = [];

  const api: McpSettingsApi = {
    mcpConfig: async () => ({ binaryPath: "/bin/herdrup-mcp", binaryPresent: true, configJson: "{}" }),
    accountState: async () => ({ signedIn: true }),
    mcpConnectionsOffered: async () => true,
    mcpConnectionsList: async () => [
      {
        cid: "c1",
        label: "Claude",
        client_name: "Claude",
        machines: [{ host_id: "h1", machine_label: "Work Mac", grant_id: "g1", agent_count: 2 }],
        created_ms: 1000,
        last_used_ms: Date.now() - 60_000,
      },
    ],
    mcpConnectionEditState: async () => ({ others: [], machines: [
      {
        hostId: "h1",
        grantId: "g1",
        machineId: "m1",
        machineLabel: "Work Mac",
        agents: [
          { terminalId: "t1", name: "Pinned", agent: "omp" },
          { terminalId: "t2", name: "Unpinned", agent: "omp" },
          { terminalId: "t3", name: "New Agent", agent: "omp" },
        ],
        grantedTerminalIds: ["t1", "t2"],
        grantedTargets: [
          { terminalId: "t1", agentSession: "sess-pin-1" },
          { terminalId: "t1", agentSession: "sess-pin-2" },
          { terminalId: "t2" },
        ],
        gatewayAgentCount: 2,
      },
    ] }),
    mcpConnectionUpdateAgents: async updates => {
      sentTargets.push(updates[0]!.targets);
      return updates.map(u => ({
        machineId: u.machineId,
        machineLabel: u.machineLabel || "Work Mac",
        grantId: u.grantId,
        ok: true,
        agentCount: (u.targets ?? u.agents).length,
      }));
    },
    mcpConnectionRename: async () => {},
    mcpConnectionRevoke: async () => {},
    copyText: async () => {},
  };

  const settings = new McpSettings(() => {}, api);
  const root = settings.root as unknown as FakeElement;
  await settings.refresh();
  await settle();

  const agentsBtn = findAll(root, el => el.tagName.toLowerCase() === "button" && el.textContent === "Agents")[0]!;
  agentsBtn.onclick?.({} as MouseEvent);
  await settle();

  const dlg = doc.body.querySelector("dialog")!;
  const cbs = findAll(dlg, el => el.tagName.toLowerCase() === "input" && el.type === "checkbox");
  // Tick t3 (new), leave t1 (pinned) and t2 (unpinned) untouched.
  cbs[2]!.checked = true;
  cbs[2]!.onchange?.({} as Event);

  const saveBtn = findAll(dlg, el => el.tagName.toLowerCase() === "button" && el.textContent === "Save")[0]!;
  saveBtn.onclick?.({} as MouseEvent);
  await settle();

  expect(sentTargets).toEqual([
    [
      { terminalId: "t1", agentSession: "sess-pin-1" },
      { terminalId: "t1", agentSession: "sess-pin-2" },
      { terminalId: "t2" },
      { terminalId: "t3" },
    ],
  ]);
});

const editConn: MCPConnection = {
  cid: "c1", label: "Claude", client_name: "Claude", created_ms: 1, last_used_ms: 1, can_edit_machines: true,
  machines: [{ host_id: "h1", machine_label: "Work Mac", grant_id: "g1", agent_count: 1 }],
};
const editView: MCPConnectionEditView = {
  devicePub: "key-1",
  machines: [{
    hostId: "h1", grantId: "g1", machineId: "m1", machineLabel: "Work Mac", gatewayAgentCount: 1, asleep: 1,
    agents: [{ terminalId: "t1", name: "Builder" }], grantedTerminalIds: ["t1"],
  }],
  others: [
    { machineId: "hub/box", machineLabel: "Linux Box", agents: [{ terminalId: "b1", name: "Reviewer" }] },
    { machineId: "m3", machineLabel: "Studio", agents: [], asleep: 2 },
    { machineId: "m4", machineLabel: "Old Box", agents: [], unavailable: "update_herdr" },
  ],
};

/** The edit dialog of a connection, with the calls it makes in order. */
async function openEdit(conn: MCPConnection, view: MCPConnectionEditView, overrides: Partial<McpEditAgentsApi> = {}) {
  installFakeDom();
  const calls: unknown[][] = [];
  const dialog = await showMcpEditAgentsDialog(conn, {
    editState: async () => view,
    updateAgents: async updates => {
      calls.push(["update", ...updates.map(u => [u.grantId, u.agents])]);
      return updates.map(u => ({ machineId: u.machineId, machineLabel: u.machineLabel ?? "", grantId: u.grantId, ok: true, agentCount: u.agents.length }));
    },
    addMachines: async (cid, devicePub, selections) => { calls.push(["add", cid, devicePub, selections]); },
    removeMachine: async (cid, machine) => { calls.push(["remove", cid, machine.grant_id]); },
    ...overrides,
  }, { onMachinesChanged: () => calls.push(["refresh"]) });
  const root = dialog as unknown as FakeElement;
  const boxes = () => findAll(root, el => el.tagName.toLowerCase() === "input" && el.type === "checkbox");
  return {
    calls, root, boxes,
    tick(index: number, checked: boolean) {
      const box = boxes()[index]!;
      box.checked = checked;
      box.onchange?.({} as Event);
    },
    async save() {
      await findAll(root, el => el.tagName.toLowerCase() === "button" && el.textContent === "Save")[0]!.onclick?.({} as MouseEvent);
    },
  };
}

test("edit agents adds a machine the connection does not have yet", async () => {
  const { calls, root, boxes, tick, save } = await openEdit(editConn, editView);
  const text = allText(root);
  expect(text.indexOf("Work Mac")).toBeLessThan(text.indexOf("Linux Box"));
  expect(boxes().map(b => b.checked)).toEqual([true, false]);
  expect(text).toContain("1 asleep. Wake it to share.");
  expect(text).toContain("2 asleep. Wake them to share.");
  expect(text).toContain("Old Box: update herdr on it to share its agents");
  tick(1, true);
  await save();
  expect(calls).toEqual([["add", "c1", "key-1", [{ machineId: "hub/box", agents: ["b1"] }]], ["refresh"]]);
  expect(root.open).toBe(false);
});

test("edit agents keeps the choice when a machine couldn't be added, and Save tries again", async () => {
  let refuse = true;
  const added: unknown[] = [];
  const { calls, root, boxes, tick, save } = await openEdit(editConn, editView, {
    addMachines: async (_cid, _key, selections) => {
      if (refuse) throw new Error("This connection has ended.");
      added.push(selections);
    },
  });
  tick(0, false);
  tick(1, true);
  await save();
  // The old machine is only taken off once the new one is there.
  expect(calls).toEqual([]);
  expect(root.open).toBe(true);
  expect(allText(root)).toContain("Couldn't add Linux Box: This connection has ended.");
  expect(boxes().map(b => b.checked)).toEqual([false, true]);
  refuse = false;
  await save();
  expect(added).toHaveLength(1);
  expect(calls).toEqual([["remove", "c1", "g1"], ["refresh"]]);
});

test("edit agents offers no other machine where it cannot be added", async () => {
  const old = await openEdit({ ...editConn, can_edit_machines: undefined }, editView);
  expect(allText(old.root)).not.toContain("Linux Box");
  // Without another machine there is nothing to keep the connection for: access is emptied as before.
  old.tick(0, false);
  await old.save();
  expect(old.calls).toEqual([["update", ["g1", []]]]);

  const unused = await openEdit(editConn, { ...editView, devicePub: undefined });
  expect(allText(unused.root)).not.toContain("Linux Box");
  expect(allText(unused.root)).toContain("To add a machine, use the AI app once");
});

test("edit agents shows a machine whose access was revoked once, to be added again", async () => {
  const revoked = { ...editView.machines[0]!, grantId: "g2", hostId: "h2", machineId: "hub/box", machineLabel: "Linux Box", agents: [], grantedTerminalIds: [], asleep: 0, revoked: true, inOthers: true };
  const { root } = await openEdit(editConn, { ...editView, machines: [...editView.machines, revoked] });
  expect(allText(root).split("Linux Box")).toHaveLength(2);
});

test("showMcpConnectSheet shows update-herdr and unreachable lines for unavailable machines", async () => {
  installFakeDom();

  const api: McpConnectApi = {
    accountState: async () => ({ signedIn: true }),
    getRequest: async () => ({
      gateway: "https://mcp.herdrup.app",
      requestId: "req-unavail",
      clientName: "Claude",
      redirectHost: "claude.ai",
      devicePub: "pub123",
      expiresMs: Date.now() + 600_000,
    }),
    listAgents: async () => [
      {
        machineId: "alice@hub.local:22/old-box",
        machineLabel: "Old Box",
        agents: [],
        unavailable: "update_herdr",
      },
      {
        machineId: "alice@offline.local:22",
        machineLabel: "Offline Mac",
        agents: [],
        unavailable: "unreachable",
      },
      {
        machineId: "alice@hub.local:22/box-b",
        machineLabel: "Server B",
        agents: [{ terminalId: "tb1", name: "Builder", agent: "omp" }],
      },
    ],
    approve: async () => ({ approved: true }),
    deny: async () => {},
  };

  const dlg = (await showMcpConnectSheet(
    { gateway: "https://mcp.herdrup.app", requestId: "req-unavail" },
    () => {},
    api,
  )) as unknown as FakeElement;

  const text = allText(dlg);
  expect(text).toContain("Old Box: update herdr on it to share its agents");
  expect(text).toContain("Offline Mac is not reachable");
  expect(text).toContain("Server B");
  expect(text).toContain("Builder");
});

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
import { showMcpConnectSheet, type McpConnectApi } from "../src/mcpConnect";
import { FakeDocument, type FakeElement } from "./fakeDom";
import type { MCPConnectMachineAgents, MCPConnection } from "../src/mygo";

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

  // Local config intro clarifies it is for apps on this computer and reaches all saved machines.
  const rootText = allText(root);
  expect(rootText).toContain("apps running on this computer");
  expect(rootText).toContain("all your saved machines");

  // Signed out + offered: shows CONNECT AN AI APP with sign-in hint & button, no URL or connections.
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

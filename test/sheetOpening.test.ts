// The desktop's sheet openings (src/sheetOpening.ts): every Desk call goes through the Desk the page
// passes in (runAgentAction included), and an opening ends with the connection it was opened in,
// even one still waiting on a lookup with no dialog mounted. The page's own Switch harness sheet
// (agentActions.ts) runs in the shared fake document (fakeDom.ts) against a fake Go runtime.
import { afterEach, expect, test } from "bun:test";
import { SHEET_STALE } from "../src/agentActionsModel";
import * as agentActions from "../src/agentActions";
const { closeAgentActionDialogs, initAgentActions } = agentActions;
// A namespace import: the exports this change adds are read off it, so the lookup regression below
// still runs (and fails behaviorally) against code that lacks them.
import * as sheetOpening from "../src/sheetOpening";
import type { SheetDesk } from "../src/sheetOpening";
import { FakeDocument, FakeElement } from "./fakeDom";

const saved: Record<string, unknown> = {};
const G = globalThis as Record<string, unknown>;
const install = (values: Record<string, unknown>) => {
  for (const [k, v] of Object.entries(values)) { if (!(k in saved)) saved[k] = G[k]; G[k] = v; }
};
let selectedDesktop = false;
/** The desktop's openings are the module's default, unless another test file's import of the browser
 *  Desk put its own in place (the same process runs every file): then they are selected for the test. */
const useDesktopOpenings = () => {
  if (!sheetOpening.desktopOpenings) return;
  sheetOpening.setSheetOpenings(sheetOpening.desktopOpenings);
  selectedDesktop = true;
};
afterEach(async () => {
  if (selectedDesktop) {
    selectedDesktop = false;
    // Dynamic on purpose: a static import would put the browser's openings in place for this whole
    // file; only a test that replaced them gives them back.
    sheetOpening.setSheetOpenings((await import("../src/web/agentActionsDesk")).browserOpenings);
  }
  for (const [k, v] of Object.entries(saved)) G[k] = v;
  for (const k of Object.keys(saved)) delete saved[k];
});

const origin = { machineID: "m1", session: "default", linkID: 1, sessionGen: 1 };
const settle = async () => { for (let i = 0; i < 200; i++) await Promise.resolve(); };

/** The page's Switch harness sheet on a fake Go runtime: the accounts lookup is held until released,
 *  and every Desk call Go receives is recorded. */
function harness() {
  const doc = new FakeDocument();
  install({ document: doc, HTMLElement: FakeElement, innerWidth: 1000, innerHeight: 800,
    ResizeObserver: class { observe() {} disconnect() {} } });
  const calls: string[] = [];
  const accounts = Promise.withResolvers<string>();
  const topics = Promise.withResolvers<string>();
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  install({
    mygo: {
      callWith(method: string, args: unknown[]) { return this.call(method, ...args); },
      on: (name: string, listener: (payload: unknown) => void) => {
        const set = listeners.get(name) ?? new Set();
        listeners.set(name, set.add(listener));
        return () => { set.delete(listener); };
      },
      call: (method: string) => {
        calls.push(method);
        if (method === "Desk.TransferAccounts") return accounts.promise;
        if (method === "Desk.TopicsSetEnabled") return topics.promise;
        if (method === "Desk.TransferAgentInfo") return Promise.resolve(JSON.stringify({ agent: { terminal_id: "t1", agent_status: "idle" } }));
        return Promise.reject(new Error(`unexpected ${method}`));
      },
    },
  });
  useDesktopOpenings();
  initAgentActions({
    row: () => undefined, tile: () => { throw new Error("no tile"); }, badge: () => null, placeInitials: async () => {},
    symbol: async () => doc.createElement("span") as unknown as HTMLElement,
  });
  const choose = () => {
    for (const listener of listeners.get("agentActionRequested") ?? []) {
      listener({ kind: "transfer", paneID: "p1", origin, title: "herdr-app", name: "herdr-app", agent: "omp", terminalID: "t1",
        source: "omp", target: { id: "claude", displayName: "Claude Code" } });
    }
  };
  const sheets = () => doc.body.children.filter((c) => c.tagName === "dialog" && c.open && c.className.includes("agent-sheet"));
  /** A busy agent's Topics switch from its menu, confirmed with "Switch now". */
  const switchTopicsNow = async () => {
    for (const listener of listeners.get("agentActionRequested") ?? []) {
      listener({ kind: "topics", paneID: "p1", origin, title: "herdr-app", enable: true, busy: true, whenIdleSupported: false });
    }
    await settle();
    const confirm = doc.body.all().find((c) => c.tagName === "dialog" && c.open && c.className.includes("agent-action-confirm"));
    confirm!.all().find((c) => c.tagName === "button" && c.textContent === "Switch now")!.click();
    await settle();
  };
  const banners = () => doc.body.all().filter((c) => c.className.includes("topics-switch-banner") && c.isConnected).map((c) => c.text());
  return { calls, accounts, topics, choose, sheets, switchTopicsNow, banners };
}

test("a Topics switch whose result arrives after another agent is opened on the same connection and session still shows it", async () => {
  const h = harness();
  await h.switchTopicsNow();
  expect(h.calls).toEqual(["Desk.TopicsSetEnabled"]);
  expect(h.banners()).toEqual(["Restarting herdr-app with topics…"]);
  // Opening an agent from prompt history on the same connection (main.ts openAgent).
  closeAgentActionDialogs();
  h.topics.reject(new Error("agent is not omp"));
  await settle();
  expect(h.banners()).toEqual(["Couldn't turn on topics: agent is not omp"]);
});

test("a Topics switch whose connection or session ended shows nothing of its late result", async () => {
  const h = harness();
  await h.switchTopicsNow();
  expect(h.banners()).toEqual(["Restarting herdr-app with topics…"]);
  agentActions.endAgentActionScope();
  expect(h.banners()).toEqual([]);
  h.topics.reject(new Error("agent is not omp"));
  await settle();
  expect(h.banners()).toEqual([]);
});

test("a Switch harness opening with no switch meanwhile reads the agent and shows its dialog", async () => {
  const h = harness();
  h.choose();
  await settle();
  h.accounts.resolve(JSON.stringify({ accounts: [] }));
  await settle();
  expect(h.calls).toEqual(["Desk.TransferAccounts", "Desk.TransferAgentInfo"]);
  expect(h.sheets().length).toBe(1);
  h.sheets()[0]!.close();
});

test("a Switch harness opening whose accounts lookup is held across a connection or session switch reads nothing more and shows no dialog", async () => {
  const h = harness();
  h.choose();
  await settle();
  expect(h.calls).toEqual(["Desk.TransferAccounts"]);
  // The page switched connection or session (main.ts): no dialog is mounted yet to close.
  closeAgentActionDialogs();
  h.accounts.resolve(JSON.stringify({ accounts: [] }));
  await settle();
  expect(h.calls).toEqual(["Desk.TransferAccounts"]);
  expect(h.sheets().length).toBe(0);
});

test("a desktop opening makes its confirmed writes through the Desk it is given, with its menu's origin, until its connection ends", async () => {
  const seen: unknown[][] = [];
  const desk = { runAgentAction: async (...args: unknown[]) => { seen.push(args); return "{}"; } } as unknown as SheetDesk;
  useDesktopOpenings();
  const opening = sheetOpening.openSheet(desk, "transfer", { paneID: "p1", origin });
  await opening.restartAgent("a2");
  await opening.prepareSessionTransfer("claude", "a1");
  await opening.confirmSessionTransfer("claude", "a1", "x1");
  expect(seen).toEqual([
    ["p1", origin, { kind: "restart", accountID: "a2" }],
    ["p1", origin, { kind: "transfer-prepare", to: "claude", accountID: "a1" }],
    ["p1", origin, { kind: "transfer-confirm", to: "claude", accountID: "a1", transferID: "x1" }],
  ]);
  expect(opening.show()).toBe(true);
  sheetOpening.endSheetOpenings();
  expect(opening.show()).toBe(false);
  await expect(opening.restartAgent("")).rejects.toThrow(SHEET_STALE);
  await expect(opening.confirmSessionTransfer("claude", "a1", "x1")).rejects.toThrow(SHEET_STALE);
  expect(seen.length).toBe(3);
  // An opening of the new connection is live.
  expect(sheetOpening.openSheet(desk, "restart", { paneID: "p1", origin }).show()).toBe(true);
});

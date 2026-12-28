import { describe, expect, test } from "bun:test";
import { agentToolKey } from "../src/chatToolsModel";
import { ChatToolsMemory, clearToolMemory, defaultToolMemory, TOOL_MEMORY_STORAGE_KEY } from "../src/chatToolsMemory";
import { pruneChatMachines } from "../src/chatMemory";
import { FakeDocument } from "./fakeDom";

describe("ChatToolsMemory", () => {
 const m1A = agentToolKey({ machineID: "m1", session: "", paneID: "p1" });
 const m1B = agentToolKey({ machineID: "m1", session: "", paneID: "p2" });
 const m2A = agentToolKey({ machineID: "m2", session: "", paneID: "p1" });

 test("remembers open tab and terminal per agent, isolated by machine and pane", () => {
  const mem = new ChatToolsMemory();
  mem.rememberOpen(m1A, "terminal");
  mem.rememberTerminal(m1A, "shell-1");

  expect(mem.planRestore(m1A, { hasPendingRequest: false, narrow: false })).toEqual({
   kind: "open",
   tab: "terminal",
   terminalID: "shell-1",
  });
  expect(mem.planRestore(m1B, { hasPendingRequest: false, narrow: false })).toEqual({ kind: "none" });
  expect(mem.planRestore(m2A, { hasPendingRequest: false, narrow: false })).toEqual({ kind: "none" });
 });

 test("forget clears remembered state on explicit user close", () => {
  const mem = new ChatToolsMemory();
  mem.rememberOpen(m1A, "files");
  mem.forget(m1A);
  expect(mem.get(m1A)).toBeUndefined();
  expect(mem.planRestore(m1A, { hasPendingRequest: false, narrow: false })).toEqual({ kind: "none" });
 });

 test("narrow layout restores nothing visible but primes remembered terminal and tab", () => {
  const mem = new ChatToolsMemory();
  mem.rememberOpen(m1A, "terminal", { terminalID: "shell-2" });
  expect(mem.planRestore(m1A, { hasPendingRequest: false, narrow: true })).toEqual({
   kind: "prime_only",
   tab: "terminal",
   terminalID: "shell-2",
  });
  // Entry is still retained for when layout widens or user opens toolbar.
  expect(mem.planRestore(m1A, { hasPendingRequest: false, narrow: false })).toEqual({
   kind: "open",
   tab: "terminal",
   terminalID: "shell-2",
  });
 });

 test("pending agent request wins over restored tab", () => {
  const mem = new ChatToolsMemory();
  mem.rememberOpen(m1A, "terminal", { terminalID: "shell-1" });
  expect(mem.planRestore(m1A, { hasPendingRequest: true, narrow: false })).toEqual({ kind: "none" });
 });

 test("preview restores open machine file, but skips restoring empty preview", () => {
  const mem = new ChatToolsMemory();
  mem.rememberOpen(m1A, "preview");
  expect(mem.planRestore(m1A, { hasPendingRequest: false, narrow: false })).toEqual({ kind: "none" });

  mem.rememberPreview(m1A, "/work/readme.md");
  expect(mem.planRestore(m1A, { hasPendingRequest: false, narrow: false })).toEqual({
   kind: "open",
   tab: "preview",
   previewPath: "/work/readme.md",
  });

  // Attachment or cleared preview drops previewPath.
  mem.rememberPreview(m1A, undefined);
  expect(mem.planRestore(m1A, { hasPendingRequest: false, narrow: false })).toEqual({ kind: "none" });
 });

 test("stays bounded by LRU eviction", () => {
  const mem = new ChatToolsMemory(2);
  const k1 = agentToolKey({ machineID: "m1", paneID: "p1" });
  const k2 = agentToolKey({ machineID: "m1", paneID: "p2" });
  const k3 = agentToolKey({ machineID: "m1", paneID: "p3" });

  mem.rememberOpen(k1, "files");
  mem.rememberOpen(k2, "prompts");
  // Touch k1 so k2 becomes oldest.
  mem.rememberOpen(k1, "terminal");
  mem.rememberOpen(k3, "files");

  expect(mem.size).toBe(2);
  expect(mem.get(k2)).toBeUndefined();
  expect(mem.get(k1)?.tab).toBe("terminal");
  expect(mem.get(k3)?.tab).toBe("files");
 });

 test("remembers open tabs, width, expanded state, and scroll positions per agent", () => {
  const mem = new ChatToolsMemory();
  mem.rememberOpen(m1A, "preview", {
   activeTabId: "file:r1",
   openTabs: [
    { kind: "tool", tool: "terminal" },
    { kind: "preview", path: "/shop/report.pdf" },
   ],
   width: 540,
   expanded: true,
  });
  mem.rememberScroll(m1A, "start", 180);
  mem.rememberWidth(m1B, 420);

  const planA = mem.planRestore(m1A, { hasPendingRequest: false, narrow: false });
  expect(planA.kind).toBe("open");
  if (planA.kind === "open") {
   expect(planA.activeTabId).toBe("file:r1");
   expect(planA.openTabs?.length).toBe(2);
   expect(planA.width).toBe(540);
   expect(planA.expanded).toBe(true);
   expect(planA.scrollPositions).toEqual({ start: 180 });
  }
  expect(mem.get(m1B)?.width).toBe(420);
  expect(mem.planRestore(m1B, { hasPendingRequest: false, narrow: false })).toEqual({ kind: "none" });
 });

 test("persists across reopen, enforces entry/tab/byte bounds, strips secrets/tokens/query strings, survives corrupt data, and clears on sign-out or machine removal", () => {
  const backing = new Map<string, string>();
  const storage = {
   getItem: (k: string) => backing.get(k) ?? null,
   setItem: (k: string, v: string) => { backing.set(k, v); },
   removeItem: (k: string) => { backing.delete(k); },
  };

  // Corrupt JSON does not throw and starts clean.
  backing.set("herdrup.chatToolsMemory.v1", "{not-json");
  const mem1 = new ChatToolsMemory(64, { storage, maxTabs: 3, maxBytes: 4096 });
  expect(mem1.size).toBe(0);

  mem1.rememberOpen(m1A, "preview", {
   width: 480,
   activeTabId: "file:r1",
   openTabs: [
    { kind: "file", file: { id: "r1", title: "Report", path: "/work/report.pdf", kind: "pdf", mime: "application/pdf", namedAt: 1000, exists: true, paneId: "p1", hostId: "m1", viewToken: "secret-tok" } },
    { kind: "file", file: { id: "s1", title: ".env", path: "/work/.env", kind: "text", mime: "text/plain", namedAt: 1000, exists: true, paneId: "p1", hostId: "m1" } },
    { kind: "tool", tool: "terminal" },
    { kind: "tool", tool: "prompts" },
    { kind: "site", port: 3000, label: "App" },
   ],
  });
  mem1.rememberOpen(m2A, "files", { width: 510 });

  // Raw persisted JSON must not contain viewToken, .env, or exceed maxBytes/maxTabs.
  const raw = backing.get("herdrup.chatToolsMemory.v1") ?? "";
  expect(raw.length).toBeGreaterThan(0);
  expect(raw).not.toContain("secret-tok");
  expect(raw).not.toContain("/work/.env");

  // Reopen in a fresh instance: restores per-agent state, width, tabs (capped to maxTabs=3).
  const mem2 = new ChatToolsMemory(64, { storage, maxTabs: 3, maxBytes: 4096 });
  const restoredA = mem2.get(m1A);
  expect(restoredA?.open).toBe(true);
  expect(restoredA?.width).toBe(480);
  expect(restoredA?.openTabs?.length).toBeLessThanOrEqual(3);
  expect(restoredA?.openTabs?.some(t => t.kind === "site" && t.port === 3000)).toBe(true);
  expect(mem2.get(m2A)?.width).toBe(510);

  // Removing machine m1 clears m1 entries from memory and storage, leaving m2 intact.
  mem2.removeMachine("m1");
  expect(mem2.get(m1A)).toBeUndefined();
  expect(mem2.get(m2A)?.width).toBe(510);
  const mem3 = new ChatToolsMemory(64, { storage, maxTabs: 3, maxBytes: 4096 });
  expect(mem3.get(m1A)).toBeUndefined();
  expect(mem3.get(m2A)?.width).toBe(510);

  // Byte cap evicts oldest entries first.
  const tinyBacking = new Map<string, string>();
  const tinyStorage = {
   getItem: (k: string) => tinyBacking.get(k) ?? null,
   setItem: (k: string, v: string) => { tinyBacking.set(k, v); },
   removeItem: (k: string) => { tinyBacking.delete(k); },
  };
  const memTiny = new ChatToolsMemory(64, { storage: tinyStorage, maxTabs: 16, maxBytes: 320 });
  for (let i = 0; i < 10; i++) {
   memTiny.rememberOpen(agentToolKey({ machineID: "m1", paneID: `pane-${i}` }), "preview", {
    previewPath: `/work/very-long-directory-name/file-${i}.pdf`,
    width: 400 + i,
   });
  }
  const tinyRaw = tinyBacking.get("herdrup.chatToolsMemory.v1") ?? "";
  expect(new TextEncoder().encode(tinyRaw).length).toBeLessThanOrEqual(320);
  expect(memTiny.get(agentToolKey({ machineID: "m1", paneID: "pane-0" }))).toBeUndefined();
  expect(memTiny.get(agentToolKey({ machineID: "m1", paneID: "pane-9" }))).toBeDefined();

  // Clear (sign-out) wipes storage completely.
  mem3.clear();
  expect(backing.has("herdrup.chatToolsMemory.v1")).toBe(false);
 });

 test("scope-aware pruneMachines only prunes its own scope and keeps owner and guest tabs isolated", () => {
  const backing = new Map<string, string>();
  const storage = {
   getItem: (k: string) => backing.get(k) ?? null,
   setItem: (k: string, v: string) => { backing.set(k, v); },
   removeItem: (k: string) => { backing.delete(k); },
  };
  const mem = new ChatToolsMemory(64, { storage });
  const ownerDesktop = agentToolKey({ machineID: "m1", session: "", paneID: "p1" });
  const ownerWeb = agentToolKey({ machineID: "owner:h1", session: "", paneID: "p1" });
  const guestShare1 = agentToolKey({ machineID: "guest:h1/g1", session: "", paneID: "p1" });
  const guestShare2 = agentToolKey({ machineID: "guest:h1/g2", session: "", paneID: "p1" });

  mem.rememberOpen(ownerDesktop, "files", { width: 460 });
  mem.rememberOpen(ownerWeb, "terminal", { width: 500 });
  mem.rememberOpen(guestShare1, "prompts", { width: 420 });
  mem.rememberOpen(guestShare2, "files", { width: 430 });

  // Pruning guest scope with empty set (e.g. hosts.ts refresh with no shares) must NOT wipe owner or web-owner entries.
  mem.pruneMachines(new Set([guestShare1.split("\0")[0]!]), "guest");
  expect(mem.get(ownerDesktop)?.width).toBe(460);
  expect(mem.get(ownerWeb)?.width).toBe(500);
  expect(mem.get(guestShare1)?.width).toBe(420);
  expect(mem.get(guestShare2)).toBeUndefined();

  // Pruning owner scope with empty set must NOT wipe guest or web-owner entries.
  mem.pruneMachines(new Set(), "owner");
  expect(mem.get(ownerDesktop)).toBeUndefined();
  expect(mem.get(ownerWeb)?.width).toBe(500);
  expect(mem.get(guestShare1)?.width).toBe(420);

  // A guest never sees an owner's remembered tabs (disjoint keys).
  expect(mem.get(agentToolKey({ machineID: "guest:h1/other", session: "", paneID: "p1" }))).toBeUndefined();
 });

 test("hosts.ts double pruneChatMachines (owner then guest) and production initHosts on second start and reconnect preserve remembered tabs", async () => {
  const ownerKey = agentToolKey({ machineID: "m-prod", session: "", paneID: "p-1" });
  const guestKey = agentToolKey({ machineID: "guest:h1/g1", session: "", paneID: "p-2" });

  // Direct double-prune check against defaultToolMemory (exact order in hosts.ts:571-572).
  clearToolMemory();
  defaultToolMemory.rememberOpen(ownerKey, "files", { width: 470, scrollPositions: { files: 90 } });
  defaultToolMemory.rememberOpen(guestKey, "prompts", { width: 410 });
  pruneChatMachines("owner", new Set(["m-prod"]));
  pruneChatMachines("guest", new Set(["guest:h1/g1"]));
  expect(defaultToolMemory.get(ownerKey)?.width).toBe(470);
  expect(defaultToolMemory.get(ownerKey)?.scrollPositions).toEqual({ files: 90 });
  expect(defaultToolMemory.get(guestKey)?.width).toBe(410);

  // Production initHosts check: second start + reconnect (state:changed connected).
  const G = globalThis as Record<string, unknown>;
  const doc = new FakeDocument();
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  const backing = new Map<string, string>();
  const savedKeys = ["document", "window", "mygo", "localStorage", "HTMLElement", "HTMLButtonElement", "HTMLInputElement", "Node", "matchMedia", "requestAnimationFrame", "cancelAnimationFrame"];
  const saved: Record<string, unknown> = {};
  for (const k of savedKeys) saved[k] = G[k];
  try {
   G.document = doc;
   G.window = Object.assign(doc.defaultView, { setTimeout, clearTimeout, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) });
   G.localStorage = {
    getItem: (k: string) => backing.get(k) ?? null,
    setItem: (k: string, v: string) => { backing.set(k, v); },
    removeItem: (k: string) => { backing.delete(k); },
   };
   G.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
   G.requestAnimationFrame = (cb: () => void) => setImmediate(cb);
   G.cancelAnimationFrame = (id: ReturnType<typeof setImmediate>) => clearImmediate(id);
   G.mygo = {
    callWith(method: string, args: unknown[]) { return this.call(method, ...args); },
    call: async (method: string) => {
     if (method === "Desk.Machines") return [{ id: "m-prod", nickname: "Box", host: "box.example", port: 22, user: "u", active: false }];
     if (method === "Desk.SharedConnections") return [];
     if (method === "Desk.AccountState") return { signedIn: false, persistent: false };
     if (method === "Desk.AccountProviders") return [];
     if (method === "Desk.SyncedMachines") return [];
     if (method === "Desk.SyncedShares") return [];
     if (method === "Desk.HasGuestInvitationClipboardText") return false;
     if (method === "Desk.WelcomeShown") return true;
     return undefined;
    },
    on: (name: string, cb: (payload: unknown) => void) => {
     let set = listeners.get(name);
     if (!set) { set = new Set(); listeners.set(name, set); }
     set.add(cb);
     return () => { set?.delete(cb); };
    },
    once: () => () => {},
   };

   const { initHosts } = await import("../src/hosts");
   const container = doc.createElement("div");
   doc.body.append(container);
   const form = doc.createElement("form");
   form.id = "connect-form";
   const controls = ["user", "host", "keyPath", "password", "session", "port"].map(name => {
    const input = doc.createElement("input");
    input.name = name;
    return input;
   });
   form.append(...controls);
   Object.assign(form, { elements: { namedItem: (name: string) => controls.find(c => c.name === name) ?? null } });

   // Simulate second start: remembered owner tab already present in defaultToolMemory before initHosts runs.
   defaultToolMemory.rememberOpen(ownerKey, "files", { width: 470, scrollPositions: { files: 90 } });
   initHosts(container as unknown as HTMLElement, form as unknown as HTMLFormElement, () => {}, async () => doc.createElement("span") as unknown as HTMLElement, () => {}, () => {});
   for (let i = 0; i < 10; i++) await new Promise<void>(r => setImmediate(r));

   expect(defaultToolMemory.get(ownerKey)?.open).toBe(true);
   expect(defaultToolMemory.get(ownerKey)?.width).toBe(470);
   expect(defaultToolMemory.get(ownerKey)?.scrollPositions).toEqual({ files: 90 });

   // Simulate reconnect: state:changed -> connected triggers hosts refresh.
   for (const cb of listeners.get("state:changed") ?? []) cb({ phase: "connected", machine: "Box" });
   for (let i = 0; i < 10; i++) await new Promise<void>(r => setImmediate(r));

   expect(defaultToolMemory.get(ownerKey)?.open).toBe(true);
   expect(defaultToolMemory.get(ownerKey)?.width).toBe(470);
   expect(TOOL_MEMORY_STORAGE_KEY).toBe("herdrup.chatToolsMemory.v1");
  } finally {
   clearToolMemory();
   for (const k of savedKeys) {
    if (saved[k] === undefined) delete G[k];
    else G[k] = saved[k];
   }
  }
 });
});

import { describe, expect, test } from "bun:test";
import { agentToolKey, ChatToolRouter, decodePaneToolRequest } from "../src/chatToolsModel";

describe("decodePaneToolRequest", () => {
 test("decodes valid preview, terminal, files, and prompts events (snake_case and camelCase)", () => {
  expect(decodePaneToolRequest({
   pane_id: "w1:p1",
   tool: "preview",
   path: "/tmp/demo.mp4",
   requested_at_ms: 1700000000123,
  })).toEqual({
   paneID: "w1:p1",
   tool: "preview",
   path: "/tmp/demo.mp4",
   requestedAtMs: 1700000000123,
  });

  expect(decodePaneToolRequest({
   paneID: "w1:p2",
   tool: "terminal",
   terminalID: "w1:p9",
   requestedAtMs: 42,
  })).toEqual({
   paneID: "w1:p2",
   tool: "terminal",
   terminalID: "w1:p9",
   requestedAtMs: 42,
  });

  expect(decodePaneToolRequest({
   pane_id: "w1:p2",
   tool: "terminal",
   requested_at_ms: 43,
  })).toEqual({
   paneID: "w1:p2",
   tool: "terminal",
   requestedAtMs: 43,
  });

  expect(decodePaneToolRequest({
   pane_id: "w1:p3",
   tool: "files",
   requested_at_ms: 100,
  })).toEqual({
   paneID: "w1:p3",
   tool: "files",
   requestedAtMs: 100,
  });

  expect(decodePaneToolRequest({
   pane_id: "w1:p4",
   tool: "prompts",
   requested_at_ms: 101,
  })).toEqual({
   paneID: "w1:p4",
   tool: "prompts",
   requestedAtMs: 101,
  });
 });

 test("ignores unknown tool values", () => {
  expect(decodePaneToolRequest({ pane_id: "w1:p1", tool: "browser", requested_at_ms: 1 })).toBeNull();
  expect(decodePaneToolRequest({ pane_id: "w1:p1", tool: "", requested_at_ms: 1 })).toBeNull();
  expect(decodePaneToolRequest({ pane_id: "w1:p1", tool: 123, requested_at_ms: 1 })).toBeNull();
 });

 test("rejects missing or invalid fields", () => {
  expect(decodePaneToolRequest(null)).toBeNull();
  expect(decodePaneToolRequest("preview")).toBeNull();
  expect(decodePaneToolRequest([])).toBeNull();
  expect(decodePaneToolRequest({ tool: "files", requested_at_ms: 1 })).toBeNull();
  expect(decodePaneToolRequest({ pane_id: "   ", tool: "files", requested_at_ms: 1 })).toBeNull();
  // preview requires an absolute path
  expect(decodePaneToolRequest({ pane_id: "w1:p1", tool: "preview", requested_at_ms: 1 })).toBeNull();
  expect(decodePaneToolRequest({ pane_id: "w1:p1", tool: "preview", path: "relative/file.md", requested_at_ms: 1 })).toBeNull();
  // bad timestamp or terminal_id types
  expect(decodePaneToolRequest({ pane_id: "w1:p1", tool: "files", requested_at_ms: -5 })).toBeNull();
  expect(decodePaneToolRequest({ pane_id: "w1:p1", tool: "files", requested_at_ms: "123" })).toBeNull();
  expect(decodePaneToolRequest({ pane_id: "w1:p1", tool: "terminal", terminal_id: 99, requested_at_ms: 1 })).toBeNull();
 });
});

describe("ChatToolRouter", () => {
 const scope = { machineID: "m1", session: "default" };
 const agentA = agentToolKey({ machineID: "m1", session: "", paneID: "w1:p1" });
 const agentB = agentToolKey({ machineID: "m1", session: "", paneID: "w1:p2" });

 test("capability absent does nothing and remembers nothing", () => {
  const router = new ChatToolRouter();
  const out = router.route(
   { pane_id: "w1:p1", tool: "files", requested_at_ms: 10 },
   scope,
   { capable: false, activeAgentKey: agentA, chatOnScreen: true },
  );
  expect(out).toEqual({ kind: "ignored", reason: "unsupported" });
  expect(router.take(agentA)).toBeNull();
 });

 test("on-screen agent in Chat opens immediately", () => {
  const router = new ChatToolRouter();
  const out = router.route(
   { pane_id: "w1:p1", tool: "preview", path: "/work/report.md", requested_at_ms: 20 },
   scope,
   { capable: true, activeAgentKey: agentA, chatOnScreen: true },
  );
  expect(out).toEqual({
   kind: "open_now",
   key: agentA,
   request: { paneID: "w1:p1", tool: "preview", path: "/work/report.md", requestedAtMs: 20 },
  });
  expect(router.take(agentA)).toBeNull();
 });

 test("other agent is remembered without switching and consumed when its Chat opens", () => {
  const router = new ChatToolRouter();
  const out = router.route(
   { pane_id: "w1:p2", tool: "terminal", terminal_id: "w1:p9", requested_at_ms: 30 },
   scope,
   { capable: true, activeAgentKey: agentA, chatOnScreen: true },
  );
  expect(out.kind).toBe("remembered");
  expect(router.peek(agentA)).toBeNull();
  expect(router.take(agentB)).toEqual({
   paneID: "w1:p2",
   tool: "terminal",
   terminalID: "w1:p9",
   requestedAtMs: 30,
  });
  // Consumed once
  expect(router.take(agentB)).toBeNull();
 });

 test("active agent in Terminal mode is remembered until Chat is shown", () => {
  const router = new ChatToolRouter();
  const out = router.route(
   { pane_id: "w1:p1", tool: "prompts", requested_at_ms: 40 },
   scope,
   { capable: true, activeAgentKey: agentA, chatOnScreen: false },
  );
  expect(out.kind).toBe("remembered");
  expect(router.take(agentA)).toEqual({
   paneID: "w1:p1",
   tool: "prompts",
   requestedAtMs: 40,
  });
 });

 test("replaces older remembered request with newer one and ignores stale out-of-order events", () => {
  const router = new ChatToolRouter();
  router.route(
   { pane_id: "w1:p2", tool: "files", requested_at_ms: 100 },
   scope,
   { capable: true, activeAgentKey: agentA, chatOnScreen: true },
  );
  const stale = router.route(
   { pane_id: "w1:p2", tool: "prompts", requested_at_ms: 50 },
   scope,
   { capable: true, activeAgentKey: agentA, chatOnScreen: true },
  );
  expect(stale).toEqual({ kind: "ignored", reason: "stale" });

  router.route(
   { pane_id: "w1:p2", tool: "preview", path: "/work/clip.mp3", requested_at_ms: 200 },
   scope,
   { capable: true, activeAgentKey: agentA, chatOnScreen: true },
  );
  expect(router.take(agentB)).toEqual({
   paneID: "w1:p2",
   tool: "preview",
   path: "/work/clip.mp3",
   requestedAtMs: 200,
  });
 });

 test("clear drops remembered requests on disconnect", () => {
  const router = new ChatToolRouter();
  router.route(
   { pane_id: "w1:p2", tool: "files", requested_at_ms: 10 },
   scope,
   { capable: true, activeAgentKey: agentA, chatOnScreen: true },
  );
  router.clear();
  expect(router.take(agentB)).toBeNull();
 });
});

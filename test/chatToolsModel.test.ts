import { describe, expect, test } from "bun:test";
import {
 agentToolKey,
 ChatToolRouter,
 decodePaneToolRequest,
 extractChatFilesFromEntries,
 formatChatFileSubtitle,
} from "../src/chatToolsModel";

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
  expect(decodePaneToolRequest({ pane_id: "w1:p1", tool: "debugger", requested_at_ms: 1 })).toBeNull();
  expect(decodePaneToolRequest({ pane_id: "w1:p1", tool: "browser", url: "http://localhost:5173", requested_at_ms: 1 })).toEqual({
   paneID: "w1:p1",
   tool: "browser",
   url: "http://localhost:5173",
   requestedAtMs: 1,
  });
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

describe("extractChatFilesFromEntries", () => {
 test("extracts agent reply files only, deduplicates newest-first, and skips thinking/tools/users/secrets", () => {
  const now = Date.UTC(2026, 11, 27, 15, 0, 0);
  const files = extractChatFilesFromEntries(
   [
    { kind: "user", id: "u1", ts_ms: now - 5000, text: "Look at /user/upload.pdf and [mine](/user/a.csv)" },
    { kind: "thinking", id: "th1", ts_ms: now - 4000, text: "Plan to edit /tmp/scratch.md" },
    { kind: "step", id: "s1", ts_ms: now - 3000, tool: "read", detail: "/etc/tool-output.txt" },
    {
     kind: "reply",
     id: "r1",
     ts_ms: now - 2000,
     text: "Created [Shop report](/shop/report.pdf), ![Chart](/shop/chart.png), and https://example.com/nope.pdf.\n```sh\ncp /shop/inside-fence.csv /tmp/out.csv\n```\nAlso ignore /shop/.env and /shop/server.pem.",
    },
    {
     kind: "reply",
     id: "r2",
     ts_ms: now - 1000,
     text: "Updated /shop/report.pdf and added [Orders December](/shop/orders.xlsx) plus /shop/site/index.html.",
    },
   ],
   { paneId: "p1", hostId: "m1" },
   [{ path: "/shop/studio.mp4", namedAt: now - 500, title: "Studio video" }],
  );

  expect(files.map(f => ({ path: f.path, title: f.title, kind: f.kind }))).toEqual([
   { path: "/shop/studio.mp4", title: "Studio video", kind: "video" },
   { path: "/shop/site/index.html", title: "Index", kind: "page" },
   { path: "/shop/orders.xlsx", title: "Orders December", kind: "sheet" },
   { path: "/shop/report.pdf", title: "Shop report", kind: "pdf" },
   { path: "/shop/chart.png", title: "Chart", kind: "image" },
  ]);
  expect(files[0]?.id).toBe("chatfile:p1:/shop/studio.mp4");
 });

 test("formatChatFileSubtitle renders kind and relative day", () => {
  const now = new Date(2026, 11, 27, 15, 0, 0);
  const today = new Date(2026, 11, 27, 10, 0, 0).getTime();
  const yesterday = new Date(2026, 11, 26, 10, 0, 0).getTime();
  expect(formatChatFileSubtitle({ kind: "pdf", namedAt: today }, now)).toBe("PDF, today");
  expect(formatChatFileSubtitle({ kind: "sheet", namedAt: yesterday }, now)).toBe("Table, yesterday");
  expect(formatChatFileSubtitle({ kind: "page", namedAt: today }, now)).toBe("Web page, today");
 });
});
